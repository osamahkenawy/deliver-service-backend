/**
 * Price change notices (release 1.8c-b, Figma Merchants M3 219:500, decision D29: "price change notices 14 days ahead
 * with a start date").
 *
 * An admin writes a notice for one merchant: one or more areas (or every area) with the new fee, and the day it starts,
 * at least 14 days after the day it is sent (company calendar). A blank new fee means back to your standard price.
 * - Draft: saved, nothing sent; it can be changed or cancelled.
 * - Send: the merchant gets the email the admin reviewed (title and text from the dashboard, in the company's email
 *   design); the dashboard opens WhatsApp with the same text on the team's own phone (a message started by the system
 *   needs a template Meta approved, so WhatsApp isn't sent from the server). A failed email is recorded, the notice is
 *   still sent (WhatsApp is the other way).
 * - On the start day, the hourly job (minute 17) sets the new fees with the same code as Delivery fees per area
 *   (saveMerchantFees), and the notice is Applied. A notice can be cancelled until then.
 * Everything is in the audit log. Notices are never deleted.
 */
import cron from 'node-cron';
import { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { merchantFeeTable, saveMerchantFees } from '../routes/pricing.js';
import { localDate, dayKey, DAY_MS, zoneOr } from './report-period.js';

export const NOTICE_DAYS = 14;
const FEE_MAX = 99999;
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const STATUSES = ['draft', 'sent', 'applied', 'cancelled'];

export class PriceNoticeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let ready = null;
export function ensurePriceNoticeSchema() {
  ready ||= execute(`CREATE TABLE IF NOT EXISTS merchant_price_notices (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      client_id INT NOT NULL,
      status VARCHAR(12) NOT NULL DEFAULT 'draft',
      starts_on DATE NOT NULL,
      changes JSON NOT NULL,
      note VARCHAR(500) NULL,
      message_title VARCHAR(200) NULL,
      message_body TEXT NULL,
      created_by INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      sent_at DATETIME NULL,
      sent_by INT NULL,
      email_to VARCHAR(255) NULL,
      email_status VARCHAR(12) NULL,
      email_error VARCHAR(255) NULL,
      applied_at DATETIME NULL,
      apply_error VARCHAR(255) NULL,
      cancelled_at DATETIME NULL,
      cancelled_by INT NULL,
      INDEX idx_mpn_client (tenant_id, client_id, status),
      INDEX idx_mpn_due (status, starts_on)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch((e) => { ready = null; throw e; });
  return ready;
}

async function companyToday(tenantId, nowMs = Date.now()) {
  const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = zoneOr(t?.timezone);
  return { tz, today: dayKey(localDate(tz, nowMs)), earliest: dayKey(localDate(tz, nowMs + NOTICE_DAYS * DAY_MS)) };
}

const parseJson = (v) => { if (v == null) return []; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return []; } };
const dayOf = (v) => (v == null ? null : typeof v === 'string' ? v.slice(0, 10) : new Date(v).toISOString().slice(0, 10));

/** Check and price the changes against what the merchant pays now: [{ zone_id|null, zone, from, to }] */
async function readChanges(tenantId, clientId, changes) {
  if (!Array.isArray(changes) || !changes.length) throw new PriceNoticeError(400, 'NO_CHANGES', 'Add at least one price that changes');
  const table = await merchantFeeTable(tenantId, clientId);
  if (!table) throw new PriceNoticeError(404, 'NOT_FOUND', 'Merchant not found');
  const zones = new Map(table.zones.map(z => [z.zone_id, z]));
  const seen = new Set();
  const out = [];
  for (const c of changes) {
    const zid = c?.zone_id == null || c.zone_id === '' ? null : parseInt(c.zone_id, 10);
    if (zid != null && !zones.has(zid)) throw new PriceNoticeError(400, 'BAD_ZONE', 'Unknown area');
    const key = zid == null ? 'all' : String(zid);
    if (seen.has(key)) throw new PriceNoticeError(400, 'DUPLICATE_AREA', 'Each area once');
    seen.add(key);
    let to = null;
    if (!(c?.fee === '' || c?.fee == null)) {
      const n = Number(c.fee);
      if (!Number.isFinite(n) || n < 0 || n > FEE_MAX) throw new PriceNoticeError(400, 'BAD_FEE', `Fees go from 0 to ${FEE_MAX}`);
      to = round2(n);
    }
    const z = zid == null ? null : zones.get(zid);
    // What they pay there now: their own fee for the area, else their fee for every area, else your standard
    const ownNow = zid == null ? (table.all_zones ? round2(table.all_zones.fee) : null) : (z.merchant ? round2(z.merchant.fee) : null);
    const from = zid == null ? ownNow : (z.merchant ? round2(z.merchant.fee) : table.all_zones ? round2(table.all_zones.fee) : (z.standard.fee == null ? null : round2(z.standard.fee)));
    const standard = zid == null ? null : (z.standard.fee == null ? null : round2(z.standard.fee));
    if (to == null && ownNow == null) throw new PriceNoticeError(400, 'NO_CHANGE', 'That area is already at your standard price');
    if (to != null && ownNow != null && to === ownNow) throw new PriceNoticeError(400, 'NO_CHANGE', 'That is already their price');
    out.push({ zone_id: zid, zone: zid == null ? null : z.zone_name, from, to, standard });
  }
  return out;
}

const blankDay = (v) => !/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

/** Admins: a draft notice */
export async function createNotice({ tenantId, clientId, userId = null, startsOn, changes, note = null }) {
  await ensurePriceNoticeSchema();
  const { earliest } = await companyToday(tenantId);
  if (blankDay(startsOn)) throw new PriceNoticeError(400, 'BAD_DATE', 'Choose the day the new prices start');
  if (startsOn < earliest) throw new PriceNoticeError(400, 'TOO_SOON', `New prices can start ${NOTICE_DAYS} days after the notice at the earliest (${earliest})`);
  const list = await readChanges(tenantId, clientId, changes);
  const r = await execute(
    'INSERT INTO merchant_price_notices (tenant_id, client_id, status, starts_on, changes, note, created_by) VALUES (?, ?, \'draft\', ?, ?, ?, ?)',
    [tenantId, Number(clientId), startsOn, JSON.stringify(list), note ? String(note).slice(0, 500) : null, userId]);
  await logAudit({ tenantId, userId, action: 'price_notice.create', entityType: 'price_notice', entityId: r.insertId, newValue: { client_id: Number(clientId), starts_on: startsOn, changes: list } });
  return getNotice(tenantId, clientId, r.insertId);
}

async function noticeRow(tenantId, clientId, id) {
  await ensurePriceNoticeSchema();
  const [n] = await query('SELECT * FROM merchant_price_notices WHERE id = ? AND tenant_id = ? AND client_id = ?', [id, tenantId, clientId]);
  if (!n) throw new PriceNoticeError(404, 'NOTICE_NOT_FOUND', 'Notice not found');
  return n;
}

const shape = (n) => ({
  id: n.id,
  status: n.status,
  starts_on: dayOf(n.starts_on),
  changes: parseJson(n.changes),
  note: n.note || null,
  message_title: n.message_title || null,
  message_body: n.message_body || null,
  created_at: n.created_at,
  sent_at: n.sent_at || null,
  email_to: n.email_to || null,
  email_status: n.email_status || null,
  applied_at: n.applied_at || null,
  apply_error: n.apply_error || null,
  cancelled_at: n.cancelled_at || null,
  created_by_name: n.created_by_name || null,
});

export async function getNotice(tenantId, clientId, id) {
  await ensurePriceNoticeSchema();
  const [n] = await query(
    `SELECT n.*, u.full_name AS created_by_name FROM merchant_price_notices n LEFT JOIN users u ON u.id = n.created_by
     WHERE n.id = ? AND n.tenant_id = ? AND n.client_id = ?`, [id, tenantId, clientId]);
  if (!n) throw new PriceNoticeError(404, 'NOTICE_NOT_FOUND', 'Notice not found');
  return shape(n);
}

/** A merchant's notices: open ones (draft, sent) first, then the last applied or cancelled, at most 10 */
export async function listNotices(tenantId, clientId) {
  await ensurePriceNoticeSchema();
  const rows = await query(
    `SELECT n.*, u.full_name AS created_by_name FROM merchant_price_notices n LEFT JOIN users u ON u.id = n.created_by
     WHERE n.tenant_id = ? AND n.client_id = ?
     ORDER BY (n.status IN ('draft', 'sent')) DESC, n.starts_on ASC, n.id DESC LIMIT 10`, [tenantId, clientId]);
  return rows.map(shape);
}

/** Admins: change a draft (its day, its prices, its note) */
export async function updateNotice({ tenantId, clientId, id, userId = null, startsOn, changes, note }) {
  const n = await noticeRow(tenantId, clientId, id);
  if (n.status !== 'draft') throw new PriceNoticeError(409, 'NOT_DRAFT', 'Only a draft can be changed');
  const { earliest } = await companyToday(tenantId);
  const day = startsOn === undefined ? dayOf(n.starts_on) : startsOn;
  if (blankDay(day)) throw new PriceNoticeError(400, 'BAD_DATE', 'Choose the day the new prices start');
  if (day < earliest) throw new PriceNoticeError(400, 'TOO_SOON', `New prices can start ${NOTICE_DAYS} days after the notice at the earliest (${earliest})`);
  const list = changes === undefined ? parseJson(n.changes) : await readChanges(tenantId, clientId, changes);
  await execute('UPDATE merchant_price_notices SET starts_on = ?, changes = ?, note = ? WHERE id = ?',
    [day, JSON.stringify(list), note === undefined ? n.note : (note ? String(note).slice(0, 500) : null), n.id]);
  await logAudit({ tenantId, userId, action: 'price_notice.update', entityType: 'price_notice', entityId: n.id, oldValue: { starts_on: dayOf(n.starts_on), changes: parseJson(n.changes) }, newValue: { starts_on: day, changes: list } });
  return getNotice(tenantId, clientId, n.id);
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Admins: send a draft. title and body are the text the admin reviewed (in the dashboard's language); the email goes to
 * the merchant's email when they have one. The start day must still be 14 days away. Returns the notice and the text
 * for WhatsApp.
 */
export async function sendNotice({ tenantId, clientId, id, userId = null, title, body, lang = null }) {
  const n = await noticeRow(tenantId, clientId, id);
  if (n.status !== 'draft') throw new PriceNoticeError(409, 'NOT_DRAFT', 'This notice was already sent or cancelled');
  const { earliest } = await companyToday(tenantId);
  if (dayOf(n.starts_on) < earliest) throw new PriceNoticeError(400, 'TOO_SOON', `The start day must be at least ${NOTICE_DAYS} days away. Change the draft first.`);
  const t = String(title || '').trim().slice(0, 200);
  const b = String(body || '').trim().slice(0, 4000);
  if (!t || !b) throw new PriceNoticeError(400, 'NO_MESSAGE', 'The notice needs its title and text');
  const [c] = await query('SELECT email FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  // Claim the draft first, so two clicks send once
  const claim = await execute("UPDATE merchant_price_notices SET status = 'sent', sent_at = NOW(), sent_by = ?, message_title = ?, message_body = ? WHERE id = ? AND status = 'draft'",
    [userId, t, b, n.id]);
  if (!claim.affectedRows) throw new PriceNoticeError(409, 'NOT_DRAFT', 'This notice was already sent or cancelled');
  let emailStatus = 'none';
  let emailError = null;
  if (c?.email) {
    try {
      const { sendNotificationEmail } = await import('./email.js');
      const html = escapeHtml(b).replace(/\r?\n/g, '<br>');
      const sent = await sendNotificationEmail({ to: c.email, subject: t, title: t, body: `<p>${html}</p>`, tenantId, lang: lang || undefined });
      if (sent === false || sent?.success === false) { emailStatus = 'failed'; emailError = String(sent?.error || 'not sent').slice(0, 250); } else emailStatus = 'sent';
    } catch (e) { emailStatus = 'failed'; emailError = String(e.message || e).slice(0, 250); }
  }
  await execute('UPDATE merchant_price_notices SET email_to = ?, email_status = ?, email_error = ? WHERE id = ?', [c?.email || null, emailStatus, emailError, n.id]);
  await logAudit({ tenantId, userId, action: 'price_notice.send', entityType: 'price_notice', entityId: n.id, newValue: { email_to: c?.email || null, email_status: emailStatus, starts_on: dayOf(n.starts_on) } });
  return { notice: await getNotice(tenantId, clientId, n.id), whatsapp_text: b };
}

/** Admins: cancel a draft or a sent notice before its start day comes */
export async function cancelNotice({ tenantId, clientId, id, userId = null }) {
  const n = await noticeRow(tenantId, clientId, id);
  if (!['draft', 'sent'].includes(n.status)) throw new PriceNoticeError(409, 'NOT_OPEN', n.status === 'applied' ? 'These prices already started' : 'This notice was already cancelled');
  const r = await execute("UPDATE merchant_price_notices SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = ? WHERE id = ? AND status IN ('draft', 'sent')", [userId, n.id]);
  if (!r.affectedRows) throw new PriceNoticeError(409, 'NOT_OPEN', 'This notice changed. Look again.');
  await logAudit({ tenantId, userId, action: 'price_notice.cancel', entityType: 'price_notice', entityId: n.id, oldValue: { status: n.status } });
  return getNotice(tenantId, clientId, n.id);
}

/** One company: every sent notice whose start day has come gets its new fees (oldest first). Returns [{ id, status }]. */
export async function applyDueNotices(tenantId, { nowMs = Date.now() } = {}) {
  await ensurePriceNoticeSchema();
  const { today } = await companyToday(tenantId, nowMs);
  const due = await query(
    "SELECT * FROM merchant_price_notices WHERE tenant_id = ? AND status = 'sent' AND starts_on <= ? ORDER BY starts_on, id", [tenantId, today]);
  const out = [];
  for (const n of due) {
    const list = parseJson(n.changes);
    const zones = list.filter(c => c.zone_id != null).map(c => ({ zone_id: c.zone_id, fee: c.to == null ? '' : c.to }));
    const all = list.find(c => c.zone_id == null);
    try {
      const r = await saveMerchantFees({ tenantId, userId: n.sent_by, clientId: n.client_id, zones, allZones: all ? (all.to == null ? '' : all.to) : undefined });
      if (r.status !== 200) throw new Error(r.body?.message || `status ${r.status}`);
      const u = await execute("UPDATE merchant_price_notices SET status = 'applied', applied_at = NOW(), apply_error = NULL WHERE id = ? AND status = 'sent'", [n.id]);
      if (u.affectedRows) {
        await logAudit({ tenantId, userId: n.sent_by, action: 'price_notice.apply', entityType: 'price_notice', entityId: n.id, newValue: { client_id: n.client_id, changes: list } });
        out.push({ id: n.id, status: 'applied' });
      }
    } catch (e) {
      await execute('UPDATE merchant_price_notices SET apply_error = ? WHERE id = ?', [String(e.message || e).slice(0, 250), n.id]);
      out.push({ id: n.id, status: 'error', error: String(e.message || e) });
    }
  }
  return out;
}

let job = null;
let running = false;
/** Every company with a sent notice that may be due (company days run up to a day ahead of the server's) */
export async function runPriceNotices(nowMs = Date.now()) {
  if (running) return;
  running = true;
  try {
    await ensurePriceNoticeSchema();
    const soon = new Date(nowMs + DAY_MS).toISOString().slice(0, 10);
    const tenants = await query("SELECT DISTINCT tenant_id FROM merchant_price_notices WHERE status = 'sent' AND starts_on <= ?", [soon]);
    for (const t of tenants) {
      try { await applyDueNotices(t.tenant_id, { nowMs }); } catch (err) { console.error(`[PriceNotices] tenant ${t.tenant_id}:`, err.message); }
    }
  } finally {
    running = false;
  }
}

export function startPriceNotices() {
  if (job) return;
  job = cron.schedule('17 * * * *', () => { runPriceNotices().catch(err => console.error('[PriceNotices] run:', err.message)); });
  setTimeout(() => { runPriceNotices().catch(err => console.error('[PriceNotices] first run:', err.message)); }, 90000);
}

export { STATUSES as PRICE_NOTICE_STATUSES };
