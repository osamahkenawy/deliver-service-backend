/**
 * merchant-signup.js: merchants who sign up through a company's link wait for the company's OK (release 1.8e;
 * docs/simplify-2026-11/RULES-1.8E.md D141 to D155, decision D28 approved Nov 9; Figma Merchants M6 222:875; the rules R1
 * to R28 in docs/release-1.8e-2026-11/DESIGN.md).
 *
 *  - Only the sign up through the link (POST /client-portal/auth/register) writes approval 'pending'. Merchants the team
 *    adds (the M6 sheet, the New order sheet, imports) and every merchant made before 1.8e are 'approved', the default.
 *  - The team hears once, when the sign up first confirms its email (tellCompany): a bell and an email to the merchant
 *    team (admins, and dispatchers whose role holds Merchants) in the company's language, plus a WhatsApp from
 *    Traseallo's number once that is switched on. At most 20 alerts a company in any 24 hours; later ones still show in
 *    the list.
 *  - One check at every sign in door (merchantAccess): declined, then not active, then email not confirmed. A confirmed
 *    waiting merchant signs in, but sends no orders: merchant-pause.js assertTakingOrders reads approval first.
 *  - OK (approveMerchant) sets what they sell and their price type and switches them and their login on; Decline
 *    (declineMerchant) switches them and their login off, with a reason only the team sees. Both claim the row with one
 *    conditional UPDATE, so two clicks act once and email once. Nothing is deleted; each step is in the audit log
 *    (merchant.signup_confirmed, merchant.approve, merchant.decline).
 *  - The M6 fields: business_kind (the seven chips; they set clients.type), pickup_plan (days and a window for the main
 *    pickup address, informs only until phase 8) and payout_method (where the Pay sheet starts).
 * Columns on clients (added at startup and on first use; VARCHAR, never ENUM; nothing dropped): approval, approval_at
 * (UTC, as paused_at), approval_by, decline_reason, signup_lang, business_kind, pickup_plan, payout_method, and
 * auth_mail_count, auth_mail_since (how many confirm or reset emails went to the row in its 15 minute window).
 * This file never imports merchant-pause.js: that one imports ensureSignupColumns from here.
 */
import pool, { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { config } from '../config.js';
import { createInAppNotification } from './notify.js';
import { sendNotificationEmail, getTenantBranding } from './email.js';
import { emailKit, esc, ltr } from './email-kit.js';
import { merchantTeam } from './role-areas.js';
import { signupWhatsAppReady, sendMerchantSignupAlert, companyWhatsAppNumber } from './platform-whatsapp.js';
import { signupText, pickLang, RTL_LANGS } from './merchant-signup-strings.js';

export const BUSINESS_KINDS = ['online_shop', 'shop', 'restaurant', 'pharmacy', 'marketplace', 'documents', 'individual'];
// The chip people see, and the price type pricing reads (every value is in PRICING_CLIENT_TYPES, lib/pricing.js)
export const KIND_TO_TYPE = { online_shop: 'ecommerce', marketplace: 'ecommerce', shop: 'business', pharmacy: 'business',
  restaurant: 'restaurant', documents: 'corporate', individual: 'individual' };
export const PAYOUT_METHODS = ['bank_transfer', 'cash', 'other'];
export const APPROVALS = ['approved', 'pending', 'declined'];
const PICKUP_DAYS = ['every_day', 'some_days', 'on_request'];
const ALERTS_PER_DAY = 20; // D143: a flood of sign ups can't flood the team
const REASON_MAX = 300;

export class SignupError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}

const COLUMNS = [
  // MySQL fills the default into every existing row, so every merchant made before 1.8e is approved (Q6)
  ['approval', "VARCHAR(10) NOT NULL DEFAULT 'approved'"],
  ['approval_at', 'DATETIME NULL DEFAULT NULL'],
  ['approval_by', 'INT NULL DEFAULT NULL'],
  ['decline_reason', 'VARCHAR(300) NULL DEFAULT NULL'],
  ['signup_lang', 'VARCHAR(8) NULL DEFAULT NULL'],
  ['business_kind', 'VARCHAR(20) NULL DEFAULT NULL'],
  ['pickup_plan', 'VARCHAR(120) NULL DEFAULT NULL'],
  ['payout_method', 'VARCHAR(20) NULL DEFAULT NULL'],
  // The confirm and reset emails sent to this row in its 15 minute window (D154): the limit holds per inbox even when
  // the address is typed with accents or invisible characters that MySQL matches to the same row (client-auth.js)
  ['auth_mail_count', 'TINYINT UNSIGNED NOT NULL DEFAULT 0'],
  ['auth_mail_since', 'DATETIME NULL DEFAULT NULL'],
];
let ready = null;
/** The columns above, once (memoised). Rejects when they can't be added: the caller's request then fails closed */
export function ensureSignupColumns() {
  ready ||= (async () => {
    const cols = new Set((await query('SHOW COLUMNS FROM clients')).map(c => c.Field));
    for (const [name, type] of COLUMNS) {
      if (!cols.has(name)) await execute(`ALTER TABLE clients ADD COLUMN ${name} ${type}`).catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// Names and lines that go into emails, subjects and template values: one line, cut by characters (not halves of one)
const oneLine = (v, max) => Array.from(String(v ?? '').replace(/\s+/g, ' ').trim()).slice(0, max).join('');
const nameOf = (c) => oneLine(c?.company_name || c?.full_name || c?.name || '', 120);
const utcIso = (v) => (v ? `${String(v).replace(' ', 'T').slice(0, 19)}Z` : null);
const appUrl = () => String(config.frontendUrl || '').replace(/\/+$/, '');
// A real inbox only: never a phone only merchant's internal login address
const isPlainEmail = (v) => typeof v === 'string' && v.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v) && !/@merchant\.local$/i.test(v);
// Left to right isolate for links in plain text Arabic and Urdu
const LRI = String.fromCodePoint(0x2066);
const PDI = String.fromCodePoint(0x2069);

/* ── The M6 fields ─────────────────────────────────────────────────────── */

/** What they sell: one of the seven chips, or null when none was given (SignupError 400 BAD_KIND when required) */
export function cleanKind(value, { required = false } = {}) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) {
    if (required) throw new SignupError(400, 'BAD_KIND', 'Choose what they sell');
    return null;
  }
  if (!BUSINESS_KINDS.includes(v)) {
    throw new SignupError(400, 'BAD_KIND', 'Choose what they sell: online shop, shop, restaurant, pharmacy, marketplace seller, business documents or individual');
  }
  return v;
}

const hhmm = (v) => { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };

/**
 * Pickup days and window: undefined when the key wasn't sent (keep what is saved), null to clear, else the normalised
 * JSON text {"days","weekdays","from","to"}. days every_day | some_days | on_request; weekdays 0 (Sunday) to 6, at least
 * one for some_days, [] otherwise; the window is both times or neither (HH:MM, company time, start before end) and is
 * dropped for on_request. Anything else: SignupError 400 BAD_PICKUP_PLAN.
 */
export function cleanPickupPlan(value) {
  if (value === undefined) return undefined;
  if (value === null || (typeof value === 'string' && !value.trim())) return null;
  const bad = (message) => new SignupError(400, 'BAD_PICKUP_PLAN', message);
  let p = value;
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch { throw bad('Pickup times are not readable'); } }
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw bad('Pickup times are not readable');
  const days = String(p.days ?? '').trim();
  if (!PICKUP_DAYS.includes(days)) throw bad('Choose every day, some days or when they ask');
  let weekdays = [];
  if (days === 'some_days') {
    if (!Array.isArray(p.weekdays)) throw bad('Pick the days they want a pickup');
    const picked = new Set();
    for (const d of p.weekdays) {
      const n = typeof d === 'string' && d.trim() !== '' ? Number(d) : d;
      if (!Number.isInteger(n) || n < 0 || n > 6) throw bad('Days go from 0 (Sunday) to 6 (Saturday)');
      picked.add(n);
    }
    if (!picked.size) throw bad('Pick at least one day');
    weekdays = [...picked].sort((a, b) => a - b);
  }
  let from = null;
  let to = null;
  if (days !== 'on_request') { // "when they ask" has no window
    const f = String(p.from ?? '').trim();
    const t = String(p.to ?? '').trim();
    if (f || t) {
      if (!f || !t) throw bad('Give the pickup window a start and an end');
      from = hhmm(f);
      to = hhmm(t);
      if (!from || !to) throw bad('Write the times as HH:MM, for example 15:00');
      if (from >= to) throw bad('The pickup window has to start before it ends');
    }
  }
  return JSON.stringify({ days, weekdays, from, to });
}

/** The saved pickup_plan as { days, weekdays, from, to }, or null (empty or unreadable). Never throws */
export function parsePickupPlan(text) {
  if (text == null || text === '') return null;
  try { const clean = cleanPickupPlan(text); return clean ? JSON.parse(clean) : null; } catch { return null; }
}

/** Paid by: undefined when not sent, null to clear, else bank_transfer | cash | other (SignupError 400 BAD_PAYOUT_METHOD) */
export function cleanPayoutMethod(value) {
  if (value === undefined) return undefined;
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return null;
  if (!PAYOUT_METHODS.includes(v)) throw new SignupError(400, 'BAD_PAYOUT_METHOD', 'Paid by is bank transfer, cash or other');
  return v;
}

/** One of the 12 languages: `value` when it fits, else `fallback`, else 'en' */
export function signupLang(value, fallback) {
  return pickLang(value) || pickLang(fallback) || 'en';
}

/* ── The company ───────────────────────────────────────────────────────── */

/** The company's name, phone, link slug and language (Settings default_language, read as lib/extra-charges.js does).
    Also its country, for the dial code of a local phone. */
export async function companyContact(tenantId) {
  const [[t], [set]] = await Promise.all([
    query('SELECT name, phone, slug, country FROM tenants WHERE id = ?', [tenantId]),
    query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'default_language' LIMIT 1", [tenantId]).catch(() => []),
  ]);
  return {
    name: t?.name || null,
    phone: String(t?.phone || '').trim() || null,
    slug: t?.slug || null,
    lang: signupLang(set?.value, 'en'),
    country: t?.country || null,
  };
}

/* ── Refusals ──────────────────────────────────────────────────────────── */

/**
 * The words of a refusal for a merchant that isn't approved. who: 'merchant' (their portal), 'api' (the company's API
 * key) or 'team' (the dashboard); `context` 'order' words the team's refusal for a new order. merchant-pause.js uses it too.
 */
export function notApprovedMessage(who, approval, { company = null, phone = null, name = null, context = null } = {}) {
  const declined = approval === 'declined';
  if (who === 'merchant') {
    return declined
      ? `${company || 'Your courier'} didn’t open a merchant account for you.${phone ? ` Call them on ${phone} if you have a question.` : ''}`
      : `Waiting for ${company ? `${company}’s` : 'your courier’s'} OK. You can send orders once they OK you.`;
  }
  if (who === 'api') {
    return declined
      ? 'You declined this merchant’s sign up. OK them in Merchants before sending their orders.'
      : 'This merchant signed up through your link and waits for your OK. OK them in Merchants before sending their orders.';
  }
  if (context === 'order') return `OK ${name || 'this merchant'} first in Merchants.`;
  return declined
    ? `You declined ${name ? `${name}’s` : 'this'} sign up. OK them first.`
    : `OK or decline ${name ? `${name}’s` : 'this'} sign up first.`;
}

/**
 * R8 / R14: answers for a row that isn't approved. 409 MERCHANT_NOT_APPROVED for the team, 403 MERCHANT_NOT_APPROVED for
 * the API, 403 MERCHANT_PENDING or MERCHANT_DECLINED for the merchant; each with { code, approval, name }. `extra` adds
 * fields (the merchant's answer reads { company, phone } from it) or replaces the message; extra.context 'order' words
 * the team's answer for a new order ('OK {name} first in Merchants.') and isn't sent.
 */
export function notApprovedReply(res, client, who = 'team', extra = {}) {
  const { context = null, ...fields } = extra || {};
  const approval = client?.approval || 'pending';
  const declined = approval === 'declined';
  const name = nameOf(client) || null;
  if (who === 'merchant') {
    const company = fields.company ?? null;
    const phone = fields.phone ?? null;
    return res.status(403).json({
      success: false, code: declined ? 'MERCHANT_DECLINED' : 'MERCHANT_PENDING',
      message: notApprovedMessage('merchant', approval, { company, phone }), approval, name, company, phone, ...fields,
    });
  }
  const status = who === 'api' ? 403 : 409;
  return res.status(status).json({
    success: false, code: 'MERCHANT_NOT_APPROVED', message: notApprovedMessage(who, approval, { name, context }), approval, name, ...fields,
  });
}

/**
 * R6: may this merchant login sign in? `client` is their clients row (approval, is_active, is_verified, tenant_id; it is
 * read again by id when any is missing). null when they may; else { status: 403, code, message } in this order:
 * MERCHANT_DECLINED (with the company's name and phone), MERCHANT_INACTIVE, EMAIL_NOT_VERIFIED. No row: MERCHANT_INACTIVE.
 * Callers check the password first, so none of this is shown to someone who hasn't proven it.
 */
export async function merchantAccess(client) {
  await ensureSignupColumns();
  let c = client || null;
  if (c?.id && ['approval', 'is_active', 'is_verified', 'tenant_id'].some(k => c[k] === undefined)) {
    [c] = await query('SELECT id, tenant_id, approval, is_active, is_verified FROM clients WHERE id = ?', [c.id]);
  }
  const inactive = { status: 403, code: 'MERCHANT_INACTIVE', message: 'Account is deactivated. Contact support.' };
  if (!c) return inactive;
  if (c.approval === 'declined') {
    const { name, phone } = await companyContact(c.tenant_id);
    return { status: 403, code: 'MERCHANT_DECLINED', message: notApprovedMessage('merchant', 'declined', { company: name, phone }), company: name, phone };
  }
  if (!Number(c.is_active)) return inactive;
  if (!Number(c.is_verified)) return { status: 403, code: 'EMAIL_NOT_VERIFIED', message: 'Please verify your email first. Check your inbox.' };
  return null;
}

/* ── The sign up confirms its email ────────────────────────────────────── */

/** R5: the merchant confirmed their email (verify link or reset link). True only when this call flipped it, so the
    team is told once even when the link is opened twice at the same time */
export async function markEmailConfirmed(clientId) {
  const id = Number(clientId);
  if (!Number.isInteger(id) || id <= 0) return false;
  const r = await execute('UPDATE clients SET is_verified = 1 WHERE id = ? AND (is_verified = 0 OR is_verified IS NULL)', [id]);
  return r.affectedRows > 0;
}

// D143's count: the confirmations of the company alerted, or being alerted, in the last 24 hours. Capped ones don't count,
// so a steady flow still gets 20 alerts in any 24 hours instead of none after the first 20
const ALERTED_SQL = `SELECT COUNT(*) AS n FROM audit_logs WHERE tenant_id = ? AND action = 'merchant.signup_confirmed'
  AND created_at > NOW() - INTERVAL 24 HOUR AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(new_value, '$.whatsapp')), '') <> 'capped'`;

/** Takes this confirmation's place in the company's 20 before anything slow: the count and its audit row (whatsapp
    'pending' until tellCompany fills it in) under one lock per company, so confirmations that arrive together can't all
    read the same count. Without the lock (10 s) it counts as capped: the sign up still shows in the list.
    -> { auditId, capped } */
async function reserveAlert(tenantId, clientId) {
  const conn = await pool.getConnection();
  const lockName = "CONCAT('signup-alert-', DATABASE(), '-', ?)";
  let locked = false;
  try {
    const [[l]] = await conn.query(`SELECT GET_LOCK(${lockName}, 10) AS ok`, [tenantId]);
    locked = Number(l?.ok) === 1;
    const [[n]] = await conn.query(ALERTED_SQL, [tenantId]);
    const capped = !locked || Number(n?.n) >= ALERTS_PER_DAY;
    const [r] = await conn.query(
      "INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, new_value) VALUES (?, NULL, 'merchant.signup_confirmed', 'client', ?, ?)",
      [tenantId, clientId, JSON.stringify({ told: false, whatsapp: capped ? 'capped' : 'pending' })]);
    return { auditId: r.insertId, capped };
  } finally {
    if (locked) await conn.query(`SELECT RELEASE_LOCK(${lockName})`, [tenantId]).catch(() => {});
    conn.release();
  }
}

/**
 * R5 and R24: tell the company about a sign up that just confirmed its email and still waits for an OK. A bell for each
 * person on the merchant team, an email to each who has one (Traseallo look, the company's language), and the WhatsApp
 * to the company phone when it is switched on; at most 20 alerts a company in any 24 hours (the confirmations past that
 * still show in the list). Audit merchant.signup_confirmed { told, whatsapp }. Never throws; resolves to { told, whatsapp }
 * where whatsapp is sendMerchantSignupAlert's answer, 'capped' (over the 20) or 'skipped' (not a waiting sign up).
 */
export async function tellCompany(tenantId, clientId) {
  let told = false;
  let whatsapp = 'skipped';
  try {
    await ensureSignupColumns();
    const [c] = await query(
      'SELECT id, full_name, company_name, email, phone, approval, is_verified FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
    // An OK can come before the email is confirmed: then there is nobody to tell
    if (!c || c.approval !== 'pending' || !Number(c.is_verified)) return { told, whatsapp };
    const name = nameOf(c);
    // Its place in the 20 first: the audit row is written now and holds what went out once it went
    const slot = await reserveAlert(tenantId, c.id);
    if (slot.capped) {
      whatsapp = 'capped';
      return { told, whatsapp };
    }
    const [company, team] = await Promise.all([companyContact(tenantId), merchantTeam(tenantId)]);
    for (const u of team) {
      await createInAppNotification({
        tenantId, userId: u.id, type: 'merchant_signup', icon: 'user', link: `/clients/${c.id}`,
        title: signupText(u.lang, 'bell_title').slice(0, 255), body: signupText(u.lang, 'bell_body', { name }),
      });
    }
    told = team.length > 0;
    whatsapp = await sendMerchantSignupAlert({ to: company.phone, lang: company.lang, name, country: company.country });
    await execute('UPDATE audit_logs SET new_value = ? WHERE id = ?', [JSON.stringify({ told, whatsapp }), slot.auditId]);

    const url = `${appUrl()}/clients/${c.id}`;
    for (const u of team) {
      if (!isPlainEmail(u.email)) continue;
      const lang = signupLang(u.lang);
      const T = (key, vars) => signupText(lang, key, vars);
      // The phone and the email read left to right inside Arabic and Urdu
      const keepLtr = (v) => (RTL_LANGS.has(lang) ? ltr(v).__html : esc(v));
      const details = [
        c.full_name ? esc(oneLine(c.full_name, 120)) : '',
        c.phone ? keepLtr(oneLine(c.phone, 50)) : '',
        isPlainEmail(c.email) ? keepLtr(c.email) : '',
      ].filter(Boolean).join(esc(T('list_sep')));
      const gap = ['ja', 'zh'].includes(lang) ? '' : ' ';
      const body = `<p>${[
        esc(T('team_body', { name })),
        details ? esc(T('team_contact', { details: '%%DETAILS%%' })).replace('%%DETAILS%%', () => details) : '',
        esc(T('team_phone_note')),
      ].filter(Boolean).join(gap)}</p>`;
      const sent = await sendNotificationEmail({
        to: u.email, tenantId, brand: 'traseallo', lang,
        subject: oneLine(T('team_subject', { name }), 200), title: T('team_title', { name }), preheader: T('team_body', { name }),
        body, ctaText: T('team_button'), ctaUrl: url,
      }).catch(e => ({ success: false, error: e.message }));
      if (sent === false || sent?.success === false) console.error(`[MerchantSignup] team email to ${u.email} not sent:`, sent?.error || 'unknown');
    }
  } catch (err) {
    console.error(`[MerchantSignup] tell company ${tenantId}/${clientId}:`, err.message);
  }
  return { told, whatsapp };
}

/* ── OK and Decline ────────────────────────────────────────────────────── */

async function signupRow(tenantId, clientId) {
  await ensureSignupColumns();
  const id = Number(clientId);
  const [c] = Number.isInteger(id) && id > 0 ? await query(
    `SELECT c.id, c.tenant_id, c.user_id, c.full_name, c.company_name, c.email, c.approval, c.approval_at, c.approval_by,
            c.decline_reason, c.is_verified, c.is_active, c.signup_lang, u.full_name AS approval_by_name
     FROM clients c LEFT JOIN users u ON u.id = c.approval_by WHERE c.id = ? AND c.tenant_id = ?`, [id, tenantId]) : [];
  if (!c) throw new SignupError(404, 'NOT_FOUND', 'Merchant not found');
  return c;
}

const alreadyApproved = (c) => new SignupError(409, 'ALREADY_APPROVED', `${c.approval_by_name || 'Someone on your team'} already OK’d this merchant`,
  { by: c.approval_by_name || null, at: utcIso(c.approval_at) });

// Everyone's bell about this sign up turns read once someone decides
async function readBells(tenantId, clientId) {
  await execute("UPDATE user_notifications SET is_read = TRUE, read_at = NOW() WHERE tenant_id = ? AND type = 'merchant_signup' AND link = ? AND is_read = FALSE",
    [tenantId, `/clients/${clientId}`]).catch(e => console.error('[MerchantSignup] bells read:', e.message));
}

/**
 * The OK or decline email: the subject and text the dashboard wrote in their sign up language, escaped, under the company's
 * brand (as a price notice, lib/merchant-price-notices.js sendNotice), with an "Open your portal" button for the OK.
 * 'none' when nothing was asked or they have no inbox, else 'sent' or 'failed'.
 */
async function emailMerchant(tenantId, c, email, { portalButton = false } = {}) {
  if (!email || typeof email !== 'object' || !isPlainEmail(c.email)) return 'none';
  const subject = oneLine(email.subject, 200);
  const text = String(email.text ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 4000);
  if (!subject || !text) return 'none';
  try {
    const [company, brand] = await Promise.all([companyContact(tenantId), getTenantBranding(tenantId)]);
    const lang = signupLang(c.signup_lang, company.lang);
    const loginUrl = `${appUrl()}/merchant/login${company.slug ? `?tenant=${encodeURIComponent(company.slug)}` : ''}`;
    const sent = await sendNotificationEmail({
      to: c.email, tenantId, lang, subject, title: subject, body: `<p>${esc(text).replace(/\n/g, '<br>')}</p>`,
      ...(portalButton ? { ctaText: oneLine(email.button, 60) || signupText(lang, 'portal_button'), ctaUrl: loginUrl } : {}),
      footerLines: brand?.name ? [signupText(lang, 'sent_by', { company: brand.name })] : undefined,
    });
    return sent === false || sent?.success === false ? 'failed' : 'sent';
  } catch (e) {
    console.error(`[MerchantSignup] email to merchant ${c.id}:`, e.message);
    return 'failed';
  }
}

/**
 * R12: OK a sign up (pending or declined). businessKind is required (it sets their price type). Sets approval, when and
 * who, clears a decline reason, switches them on and counts their email as confirmed (the team vouches, as an invite
 * does), and opens their login. email { subject, text, button } is sent after the claim, so two clicks send once.
 * -> { approval: 'approved', at, by, type, emailed: 'sent' | 'failed' | 'none' }.
 * SignupError 404 NOT_FOUND (also another company's id), 400 BAD_KIND, 409 ALREADY_APPROVED { by, at }.
 */
export async function approveMerchant({ tenantId, clientId, user, businessKind, email } = {}) {
  const c = await signupRow(tenantId, clientId);
  const kind = cleanKind(businessKind, { required: true });
  if (c.approval === 'approved') throw alreadyApproved(c);
  const type = KIND_TO_TYPE[kind];
  const userId = user?.id || null;
  // Claim first, from the state just read: two clicks, or two people, OK once, and a decline that lands in between is
  // never overwritten (the audit's `from` is the state that was OK'd)
  const claim = await execute(
    `UPDATE clients SET approval = 'approved', approval_at = UTC_TIMESTAMP(), approval_by = ?, decline_reason = NULL,
       is_active = 1, is_verified = 1, business_kind = ?, type = ?
     WHERE id = ? AND tenant_id = ? AND approval = ?`,
    [userId, kind, type, c.id, tenantId, c.approval]);
  if (!claim.affectedRows) {
    const now = await signupRow(tenantId, c.id);
    if (now.approval === 'approved') throw alreadyApproved(now);
    throw new SignupError(409, 'NOT_PENDING', 'This sign up changed just now. Look at it again before you OK them', { approval: now.approval });
  }
  // A decline switched their login off
  if (c.user_id) await execute("UPDATE users SET is_active = 1 WHERE id = ? AND tenant_id = ? AND role = 'client'", [c.user_id, tenantId]);
  await logAudit({
    tenantId, userId, action: 'merchant.approve', entityType: 'client', entityId: c.id,
    oldValue: { approval: c.approval, ...(c.decline_reason ? { decline_reason: c.decline_reason } : {}) },
    newValue: { from: c.approval, business_kind: kind, type },
  });
  await readBells(tenantId, c.id);
  const emailed = await emailMerchant(tenantId, c, email, { portalButton: true });
  const [now] = await query('SELECT approval_at FROM clients WHERE id = ?', [c.id]);
  return { approval: 'approved', at: utcIso(now?.approval_at), by: user?.full_name || user?.name || user?.username || null, type, emailed };
}

/**
 * R13: decline a sign up that waits (pending only). An optional reason, up to 300 characters, only the team sees. Switches
 * them off and their login too (every open session ends), unless an approved merchant row shares that login. The email
 * goes only when they had confirmed their email, and never carries the reason. Nothing is deleted.
 * -> { approval: 'declined', at, emailed }. SignupError 404 NOT_FOUND, 400 REASON_TOO_LONG, 409 NOT_PENDING.
 */
export async function declineMerchant({ tenantId, clientId, user, reason, email } = {}) {
  const c = await signupRow(tenantId, clientId);
  const why = String(reason ?? '').trim();
  if (Array.from(why).length > REASON_MAX) throw new SignupError(400, 'REASON_TOO_LONG', `Keep the reason to ${REASON_MAX} characters`);
  const notPending = (approval) => new SignupError(409, 'NOT_PENDING', 'Only a sign up that waits for your OK can be declined', { approval });
  if (c.approval !== 'pending') throw notPending(c.approval);
  const userId = user?.id || null;
  const claim = await execute(
    `UPDATE clients SET approval = 'declined', approval_at = UTC_TIMESTAMP(), approval_by = ?, decline_reason = ?, is_active = 0
     WHERE id = ? AND tenant_id = ? AND approval = 'pending'`,
    [userId, why || null, c.id, tenantId]);
  if (!claim.affectedRows) throw notPending((await signupRow(tenantId, c.id)).approval);
  // Their login goes off in one statement tied to the row's state: an OK that lands at the same moment always ends with
  // the login on, and a login an approved merchant row shares stays on
  if (c.user_id) {
    await execute(
      `UPDATE users SET is_active = 0 WHERE id = ? AND tenant_id = ? AND role = 'client'
         AND EXISTS (SELECT 1 FROM clients WHERE id = ? AND tenant_id = ? AND approval = 'declined')
         AND NOT EXISTS (SELECT 1 FROM clients WHERE user_id = ? AND tenant_id = ? AND approval = 'approved')`,
      [c.user_id, tenantId, c.id, tenantId, c.user_id, tenantId]);
  }
  await logAudit({ tenantId, userId, action: 'merchant.decline', entityType: 'client', entityId: c.id, oldValue: { approval: 'pending' }, newValue: { reason: why || null } });
  await readBells(tenantId, c.id);
  const emailed = Number(c.is_verified) ? await emailMerchant(tenantId, c, email) : 'none';
  const [now] = await query('SELECT approval_at FROM clients WHERE id = ?', [c.id]);
  return { approval: 'declined', at: utcIso(now?.approval_at), emailed };
}

/* ── The M6 box ────────────────────────────────────────────────────────── */

/** Sign ups waiting for the OK (email confirmed): the count, the three oldest, how the team hears of new ones, and the
    company's name and phone (the list's OK and Decline dialogs write them into the merchant's message, as the profile) */
export async function signupsSummary(tenantId) {
  await ensureSignupColumns();
  const waiting = "tenant_id = ? AND approval = 'pending' AND is_verified = 1";
  const [[n], oldest, [t]] = await Promise.all([
    query(`SELECT COUNT(*) AS n FROM clients WHERE ${waiting}`, [tenantId]),
    query(`SELECT id, full_name, company_name FROM clients WHERE ${waiting} ORDER BY created_at ASC, id ASC LIMIT 3`, [tenantId]),
    query('SELECT name, phone, country FROM tenants WHERE id = ?', [tenantId]),
  ]);
  return {
    count: Number(n?.n) || 0,
    names: oldest.map(r => ({ id: r.id, name: nameOf(r) })),
    // The M6 line may say WhatsApp only when one really goes out (R18)
    notice: { bell: true, email: true, whatsapp: signupWhatsAppReady() && !!companyWhatsAppNumber(t?.phone, t?.country) },
    company: { name: t?.name || null, phone: String(t?.phone || '').trim() || null },
  };
}

/* ── The confirm email (R3) ────────────────────────────────────────────── */

/**
 * The email a merchant gets after signing up through the link, in their sign up language, under the company's brand.
 * `company` is the company's name, or { name, logoUrl } with an absolute logo address (getTenantBranding's ownLogoUrl
 * works too). Names are escaped. -> { subject, html, text }; client-auth.js sends it (register and resend).
 * approved: the company OK'd them already (a sign up from before 1.8e asking for the link again), so it doesn't say
 * that the company checks them next.
 */
export function signupConfirmEmail({ lang, name, company, link, approved = false } = {}) {
  const l = signupLang(lang);
  const T = (key, vars) => signupText(l, key, vars);
  const brand = company && typeof company === 'object' ? company : { name: company };
  const companyName = oneLine(brand.name, 120) || 'Traseallo';
  const logoUrl = [brand.logoUrl, brand.ownLogoUrl].find(u => /^https?:\/\//i.test(String(u || ''))) || null;
  const who = oneLine(name, 120);
  const url = String(link || '');
  const k = emailKit(l);
  const subject = oneLine(T('confirm_subject', { company: companyName }), 200);
  const bodyKey = approved ? 'confirm_body_ready' : 'confirm_body';
  const body = [
    k.h1(T('confirm_title')),
    who ? k.p(T('hi', { name: who })) : '',
    k.p(T(bodyKey, { company: companyName })),
    url ? k.buttons([{ text: T('confirm_button'), url }]) : '',
    k.small(T('confirm_expiry'), { pad: 0 }),
  ].filter(Boolean).join('\n');
  const html = k.page({
    title: subject, header: k.headerCompany({ name: companyName, logoUrl }), body,
    footer: k.footerCompany([T('sent_by', { company: companyName })]),
  });
  const text = [
    T('confirm_title'),
    who ? T('hi', { name: who }) : '',
    T(bodyKey, { company: companyName }),
    url ? `${T('confirm_button')}:\n${RTL_LANGS.has(l) ? `${LRI}${url}${PDI}` : url}` : '',
    T('confirm_expiry'),
    T('sent_by', { company: companyName }),
  ].filter(Boolean).join('\n\n');
  return { subject, html, text: `${text}\n` };
}

/**
 * The password reset email (Forgot password on the sign in page), in the language they signed up in (D153: a reset link
 * also confirms a sign up's email, R5), under the company's brand. Merchants with no sign up language get English, as
 * before. `company` as in signupConfirmEmail; names are escaped. -> { subject, html, text }; client-auth.js sends it.
 */
export function resetPasswordEmail({ lang, name, company, link } = {}) {
  const l = signupLang(lang);
  const T = (key, vars) => signupText(l, key, vars);
  const brand = company && typeof company === 'object' ? company : { name: company };
  const companyName = oneLine(brand.name, 120) || 'Traseallo';
  const logoUrl = [brand.logoUrl, brand.ownLogoUrl].find(u => /^https?:\/\//i.test(String(u || ''))) || null;
  const who = oneLine(name, 120);
  const url = String(link || '');
  const k = emailKit(l);
  const subject = oneLine(T('reset_subject'), 200);
  const body = [
    k.h1(T('reset_title')),
    who ? k.p(T('hi', { name: who })) : '',
    k.p(T('reset_body')),
    k.p(T('reset_action')),
    url ? k.buttons([{ text: T('reset_button'), url }]) : '',
    k.small(T('reset_expiry')),
    k.small(T('reset_ignore'), { pad: 0 }),
  ].filter(Boolean).join('\n');
  const html = k.page({
    title: subject, header: k.headerCompany({ name: companyName, logoUrl }), body,
    footer: k.footerCompany([T('sent_by', { company: companyName })]),
  });
  const text = [
    T('reset_title'),
    who ? T('hi', { name: who }) : '',
    T('reset_body'),
    T('reset_action'),
    url ? `${T('reset_button')}:\n${RTL_LANGS.has(l) ? `${LRI}${url}${PDI}` : url}` : '',
    T('reset_expiry'),
    T('reset_ignore'),
    T('sent_by', { company: companyName }),
  ].filter(Boolean).join('\n\n');
  return { subject, html, text: `${text}\n` };
}
