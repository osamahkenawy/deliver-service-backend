import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { revokeUserSessions } from '../lib/auth-sessions.js';
import { sendNotificationEmail } from '../lib/email.js';
import { config } from '../config.js';
import { generateTempPassword } from '../lib/passwords.js';
import { validatePassword } from '../lib/validation.js';
import { logAudit } from '../lib/audit.js';
import { applyFailedDeliveryBilling } from './invoices.js';
import { merchantStatement, statementCsv, statementStem, StatementError } from '../lib/merchant-statement.js';
import { disposition } from '../lib/download-name.js';
import { buildMerchantStatementPdf } from '../lib/merchant-statement-pdf.js';
import { makeStatementLinks } from '../lib/statement-links.js';
import { merchantsList } from '../lib/merchant-health.js';
import { merchantOverview } from '../lib/merchant-profile.js';
import { merchantCustomers, merchantCustomer, CustomerError } from '../lib/merchant-customers.js';
import { merchantPrices, setMerchantCharges, copyMerchantFees, MerchantPriceError } from '../lib/merchant-prices.js';
import { setMerchantDiscount, MerchantDiscountError } from '../lib/merchant-discount.js';
import { createNotice, updateNotice, sendNotice, cancelNotice, PriceNoticeError } from '../lib/merchant-price-notices.js';
import { merchantPickups, addPlace, updatePlace, removePlace, PickupPlaceError } from '../lib/merchant-pickups.js';
import { pauseMerchant, resumeMerchant, PauseError } from '../lib/merchant-pause.js';
import { creditState, setCredit, okAllHolds, CreditError } from '../lib/merchant-credit.js';
import { merchantRules, setMerchantRules, TriesError } from '../lib/delivery-tries.js';
import { merchantPerformance, promiseState, setMerchantPromise, PerformanceError } from '../lib/merchant-performance.js';
import { canSeeCashflow, canOpenMerchants, canWorkCases } from '../lib/role-areas.js';
import { ensureSignupColumns, approveMerchant, declineMerchant, notApprovedReply, cleanKind, cleanPickupPlan, cleanPayoutMethod,
  KIND_TO_TYPE, SignupError } from '../lib/merchant-signup.js';
import { esc } from '../lib/email-kit.js';
import { ensureFeePayerSchema, merchantFeePayerState, setMerchantFeePayer, companyFeePayer } from '../lib/fee-payer.js';

const router = express.Router();
router.use(authMiddleware);

/* The merchant's portal login (a `users` row with role 'client', linked by clients.user_id).
   users.email is unique across the platform, so a client login of this company with the same email
   is reused only when no merchant uses it yet (release 1.8e, R14: two merchants on one login would
   let the portal pick either), and a merchant with only a phone gets an internal address (they sign
   in with their mobile). Returns { userId } or { reason: 'email_in_use' }. */
async function ensurePortalUser({ tenantId, clientId, fullName, email, phone }) {
  const [client] = await query('SELECT user_id FROM clients WHERE id = ?', [clientId]);
  if (client?.user_id) return { userId: client.user_id };

  const loginEmail = email || `client_${clientId}@merchant.local`;
  let userId;
  const [existingUser] = await query('SELECT id, role, tenant_id FROM users WHERE email = ?', [loginEmail]);
  if (existingUser) {
    if (existingUser.role !== 'client' || existingUser.tenant_id !== tenantId) return { reason: 'email_in_use' };
    const [linked] = await query('SELECT id FROM clients WHERE user_id = ? AND tenant_id = ? AND id <> ? LIMIT 1', [existingUser.id, tenantId, clientId]);
    if (linked) return { reason: 'email_in_use' };
    userId = existingUser.id; // a login no merchant uses: safe to reuse
  } else {
    const placeholder = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 12);
    const userRes = await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role, is_active, is_owner)
       VALUES (?, ?, ?, ?, ?, ?, 'client', 1, 0)`,
      [tenantId, fullName, `client_${clientId}`, loginEmail, phone || null, placeholder]
    );
    userId = userRes.insertId;
  }
  await execute('UPDATE clients SET user_id = ? WHERE id = ?', [userId, clientId]);
  return { userId };
}

/* The courier sets a merchant's portal password (new account or a reset). With mustChange the
   merchant chooses their own at first sign-in (the portal refuses everything else until then).
   Throws { status, code, message } for the route to answer. */
async function setPortalPassword({ tenantId, client, password, mustChange }) {
  if (!client.email && !client.phone) {
    throw { status: 400, code: 'NO_LOGIN', message: 'Add an email or mobile number first: the merchant signs in with it.' };
  }
  const portal = await ensurePortalUser({ tenantId, clientId: client.id, fullName: client.full_name, email: client.email, phone: client.phone });
  if (!portal.userId) {
    throw { status: 409, code: 'EMAIL_IN_USE', message: 'That email is already linked to another account on the platform' };
  }
  const hashed = await bcrypt.hash(password, 12);
  const upd = await execute(
    `UPDATE users SET password = ?, is_active = 1 WHERE id = ? AND tenant_id = ? AND role = 'client'`,
    [hashed, portal.userId, tenantId]
  );
  if (upd.affectedRows) await revokeUserSessions(portal.userId); // the merchant's old sign ins end with the new password
  if (!upd.affectedRows) {
    throw { status: 409, code: 'LOGIN_NOT_CLIENT', message: 'This merchant is linked to a user account that is not a merchant login.' };
  }
  // Pre-verified (the courier vouches for them); any pending invite or verification link stops working
  await execute(
    `UPDATE clients SET password_hash = ?, must_change_password = ?, is_verified = 1,
       reset_token = NULL, reset_token_expires = NULL, verification_token = NULL, verification_expires = NULL
     WHERE id = ? AND tenant_id = ?`,
    [hashed, mustChange ? 1 : 0, client.id, tenantId]
  );
}

// { password } typed by the courier, or generated when none is given
function portalPasswordFrom(body) {
  const typed = String(body?.password ?? body?.portal_password ?? '').trim();
  if (!typed || body?.generate === true || body?.portal_generate === true) return { password: generateTempPassword(), generated: true };
  const pw = validatePassword(typed);
  if (!pw.ok) throw { status: 400, code: 'WEAK_PASSWORD', message: pw.message };
  return { password: typed, generated: false };
}

/* ──────────────────────────────────────────────────────────────
 * Portal access provisioning
 *
 * When an admin creates (or invites) a merchant, we give them access
 * to the merchant portal by:
 *   1. Creating a linked `users` row (role='client') for JWT auth
 *   2. Marking the merchant pre-verified (admin vouches for them)
 *   3. Generating an invite token (stored in clients.reset_token)
 *   4. Emailing a branded "Set up your account" link
 *
 * The merchant clicks the link → lands on /merchant/reset-password?invite=1
 * → sets a password (reuses the existing reset-password endpoint) → logs in.
 *
 * link (the M6 sheet only, release 1.8e R22): the link comes back once, for the team to send on
 * WhatsApp, so a merchant with only a phone is invited too (their login gets the internal address).
 *
 * Never throws — a provisioning failure must not block merchant creation.
 * Returns { invited: boolean, reason?: string }, and with link { invited: true, emailed, link }.
 * ────────────────────────────────────────────────────────────── */
async function provisionPortalAccess({ tenantId, clientId, fullName, companyName, email, phone, link = false }) {
  try {
    if (!email && !link) return { invited: false, reason: 'no_email' };

    // Fetch tenant for branding + portal slug
    const [tenant] = await query(
      'SELECT id, name, slug FROM tenants WHERE id = ?', [tenantId]
    );
    if (!tenant) return { invited: false, reason: 'no_tenant' };

    // Resolve / create the linked users row (a collision with another company's or role's
    // account means the email is taken — surface softly)
    const user = await ensurePortalUser({ tenantId, clientId, fullName, email, phone });
    if (!user.userId) return { invited: false, reason: 'email_in_use' };

    // Generate invite token (7-day window) — stored in reset_token columns.
    const inviteToken = crypto.randomBytes(32).toString('hex');
    const inviteExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await execute(
      `UPDATE clients SET is_verified = 1, reset_token = ?, reset_token_expires = ? WHERE id = ? AND tenant_id = ?`,
      [inviteToken, inviteExpires, clientId, tenantId]
    );

    // Build invite link → merchant portal reset-password page in invite mode
    const slugQuery = tenant.slug ? `&tenant=${encodeURIComponent(tenant.slug)}` : '';
    const inviteUrl = `${config.frontendUrl}/merchant/reset-password?token=${inviteToken}&invite=1${slugQuery}`;

    // Names typed in the dashboard go into the HTML escaped
    const displayName = esc(fullName || companyName || 'there');
    if (email) {
      sendNotificationEmail({
        to: email,
        tenantId,
        subject: `You're invited to the ${tenant.name || 'Traseallo'} merchant portal`,
        title: 'Welcome aboard!',
        body: `
          <p>Hi <strong>${displayName}</strong>,</p>
          <p><strong>${esc(tenant.name || 'Your courier')}</strong> has set up a merchant account for you on their delivery portal.</p>
          <p>From your portal you can create orders, track deliveries in real time, manage your addresses and view invoices, all in one place.</p>
          <p>Click the button below to set your password and activate your account.</p>
        `,
        ctaText: 'Set Up My Account',
        ctaUrl: inviteUrl,
        copyLink: inviteUrl,
        expiryNote: '7 days',
      }).catch(err => console.error('[Clients] Invite email error:', err.message));
    }

    return link ? { invited: true, emailed: !!email, link: inviteUrl } : { invited: true };
  } catch (err) {
    console.error('[Clients] provisionPortalAccess error:', err.message);
    return { invited: false, reason: 'error' };
  }
}

// SQL fragment computing a merchant's portal access status.
const PORTAL_STATUS_SQL = `
  CASE
    WHEN c.password_hash IS NOT NULL AND c.user_id IS NOT NULL AND c.must_change_password = 1 THEN 'temporary'
    WHEN c.password_hash IS NOT NULL AND c.user_id IS NOT NULL THEN 'active'
    WHEN c.user_id IS NOT NULL THEN 'invited'
    ELSE 'none'
  END AS portal_status`;

// Strip sensitive auth columns before returning a client to the dispatch UI.
const SENSITIVE_CLIENT_FIELDS = [
  'password_hash', 'reset_token', 'reset_token_expires',
  'verification_token', 'verification_expires',
  // Their delivery promise (release 1.8f-d): only through GET /:id/promise and /:id/performance, which check Merchants
  'promise',
];
function sanitizeClient(row) {
  if (!row) return row;
  const clean = { ...row };
  for (const f of SENSITIVE_CLIENT_FIELDS) delete clean[f];
  return clean;
}

// A sign up through the company link that waits for OK or Decline, or was declined (release 1.8e, R14). Activate, the
// switch, delete, the portal invite and Set portal password would let them in with no OK and no audit, so those answer
// 409 MERCHANT_NOT_APPROVED (notApprovedReply) and change nothing. Other edits work.
const notApproved = (c) => !!c && c.approval != null && c.approval !== 'approved';
const isOn = (v) => v === true || v === 'true' || Number(v) === 1;
// OK, Decline, Add (with its set password link), the invite and Set portal password check the role here too, not only
// in roleAreaGate (release 1.8e review): a dispatcher whose role leaves out Merchants gets 403. canOpenMerchants fails
// closed; an impersonating platform owner passes, as in the gate
async function merchantsRefused(req, res) {
  if (req.impersonatedBy || await canOpenMerchants(req.user)) return false;
  res.status(403).json({ success: false, code: 'ROLE_PAGE_HIDDEN', area: 'merchants',
    message: 'Your role doesn’t include this page. An admin can add it in Settings › Team and roles.' });
  return true;
}

/* Who already has this phone (any merchant of the company, spaces, dashes and brackets aside) or this email (a sign
   up that waits or was declined; approved merchants may share one, as before). Release 1.8e, R22: the Add answers
   with who it is instead of a bare 409. -> { code, existing } or null */
const PHONE_DIGITS_SQL = "REPLACE(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '(', ''), ')', '')";
async function takenBy(tenantId, { phone, email }) {
  const cols = 'id, full_name, company_name, approval, is_verified, UNIX_TIMESTAMP(created_at) AS created_ts';
  const [byPhone] = await query(
    `SELECT ${cols} FROM clients WHERE tenant_id = ? AND (phone = ? OR ${PHONE_DIGITS_SQL} = ?)
     ORDER BY FIELD(approval, 'approved', 'pending', 'declined'), id LIMIT 1`,
    [tenantId, phone, String(phone).replace(/[\s\-()]/g, '')]);
  const [byEmail] = byPhone || !email ? [] : await query(
    `SELECT ${cols} FROM clients WHERE tenant_id = ? AND email = ? AND approval IN ('pending', 'declined') ORDER BY id LIMIT 1`,
    [tenantId, email]);
  const row = byPhone || byEmail;
  if (!row) return null;
  return {
    code: byPhone ? 'PHONE_TAKEN' : 'EMAIL_TAKEN',
    existing: {
      id: row.id, name: row.company_name || row.full_name, approval: row.approval || 'approved',
      email_confirmed: Number(row.is_verified) === 1,
      signed_up_at: row.created_ts ? new Date(Number(row.created_ts) * 1000).toISOString() : null,
    },
  };
}
function takenMessage({ code, existing: ex }) {
  const what = code === 'EMAIL_TAKEN' ? 'this email' : 'this phone number';
  if (ex.approval === 'declined') return `You declined ${ex.name}’s sign up, which has ${what}.`;
  if (ex.approval === 'pending') return `${ex.name} signed up with ${what} and waits for your OK.`;
  return `${ex.name} already has ${what}.`;
}

// GET /api/clients
router.get('/', async (req, res) => {
  await ensureFeePayerSchema().catch(() => {}); // clients.fee_payer, the New order sheet's default (docs/fee-payer-2026-11)
  try {
    const { search, type, emirate, page = 1, limit = 50, active, lite, ids } = req.query;
    const pg = parseInt(page, 10) || 1;
    // Exports ask for every merchant (export=1); lists and pickers stay capped
    const lim = Math.min(parseInt(limit, 10) || 50, req.query.export === '1' ? 50000 : 1000);
    const offset = (pg - 1) * lim;
    let where = 'WHERE c.tenant_id = ?';
    const params = [req.tenantId];

    // type = the merchant type the list shows (ecommerce, restaurant, corporate, individual, other);
    // category = the business category (retail, food, ...)
    if (type) { where += ' AND c.type = ?'; params.push(type); }
    if (req.query.category) { where += ' AND c.client_category = ?'; params.push(req.query.category); }
    if (emirate) { where += ' AND c.emirate = ?'; params.push(emirate); }
    if (active === '1' || active === 'true') where += ' AND c.is_active = 1';
    if (active === '0' || active === 'false') where += ' AND c.is_active = 0';
    const idList = String(ids || '').split(',').map(n => parseInt(n, 10)).filter(n => n > 0).slice(0, 50);
    if (idList.length) { where += ` AND c.id IN (${idList.map(() => '?').join(',')})`; params.push(...idList); }
    // Pickers list approved merchants only (release 1.8e, R9): a sign up isn't a customer until the company OKs it.
    // ids= (the New order sheet's ?merchant=) still finds one in any state, with its approval
    if (lite === '1' || lite === 'true') {
      await ensureSignupColumns();
      if (!idList.length) where += " AND c.approval = 'approved'";
    } else {
      // A sign up that never confirmed its email shows nowhere for the team (R4): not in this list, its CSV export or
      // the Orders page's merchant filter. Its profile link, the top search and the Add sheet's 409 still find it
      await ensureSignupColumns();
      where += " AND NOT (c.approval = 'pending' AND COALESCE(c.is_verified, 0) = 0)";
    }
    if (search) {
      // A phone typed as 050 222 3344 also finds +971502223344
      const digits = String(search).replace(/\D/g, '').replace(/^0+/, '');
      where += ` AND (c.full_name LIKE ? OR c.phone LIKE ? OR c.company_name LIKE ? OR c.email LIKE ?${digits.length >= 4 ? " OR REPLACE(REPLACE(REPLACE(c.phone, ' ', ''), '-', ''), '+', '') LIKE ?" : ''})`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
      if (digits.length >= 4) params.push(`%${digits}%`);
    }

    const [{ total }] = await query(`SELECT COUNT(*) as total FROM clients c ${where}`, params);

    // Pickers (merchant search on New Order, the merchant filter): no order counts, names that
    // start with what was typed first
    if (lite === '1' || lite === 'true') {
      const rows = await query(
        `SELECT c.*, z.name as zone_name
         FROM clients c
         LEFT JOIN zones z ON c.zone_id = z.id
         ${where} ORDER BY ${search ? '(c.full_name LIKE ? OR c.company_name LIKE ?) DESC, ' : ''}c.full_name ASC LIMIT ${lim} OFFSET ${offset}`,
        search ? [...params, `${search}%`, `${search}%`] : params
      );
      // Who pays the delivery fee on their orders: their own setting, else the company's (the New order sheet's default)
      const company = await companyFeePayer(req.tenantId).catch(() => 'sender');
      return res.json({ success: true, data: rows.map(sanitizeClient).map(c => ({ ...c, fee_payer_effective: ['sender', 'receiver'].includes(c.fee_payer) ? c.fee_payer : company })),
        pagination: { total, page: pg, limit: lim } });
    }

    const clients = await query(
      `SELECT c.*, z.name as zone_name,
              ${PORTAL_STATUS_SQL},
              COUNT(o.id) as total_orders,
              SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered_orders
       FROM clients c
       LEFT JOIN zones z ON c.zone_id = z.id
       LEFT JOIN orders o ON o.client_id = c.id
       ${where} GROUP BY c.id ORDER BY c.full_name ASC LIMIT ${lim} OFFSET ${offset}`,
      params
    );
    return res.json({ success: true, data: clients.map(sanitizeClient), pagination: { total, page: pg, limit: lim } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch clients' });
  }
});

// GET /api/clients/stats  — aggregate KPIs for the tenant
router.get('/stats', async (req, res) => {
  try {
    const [counts] = await query(
      `SELECT
         COUNT(*) as total,
         SUM(is_active = 1) as active,
         SUM(is_active = 0) as inactive,
         SUM(type = 'corporate')  as corporate,
         SUM(type = 'ecommerce')  as ecommerce,
         SUM(type = 'restaurant') as restaurant,
         SUM(type = 'individual') as individual
       FROM clients WHERE tenant_id = ?`,
      [req.tenantId]
    );
    const [orderStats] = await query(
      `SELECT COUNT(o.id) as total_orders,
              SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered,
              SUM(CASE WHEN o.status = 'failed'    THEN 1 ELSE 0 END) as failed
       FROM orders o
       INNER JOIN clients c ON o.client_id = c.id
       WHERE c.tenant_id = ?`,
      [req.tenantId]
    );
    const topClients = await query(
      `SELECT c.id, c.full_name, c.company_name, c.type,
              COUNT(o.id) as total_orders,
              SUM(CASE WHEN o.status='delivered' THEN 1 ELSE 0 END) as delivered_orders
       FROM clients c
       LEFT JOIN orders o ON o.client_id = c.id
       WHERE c.tenant_id = ? AND c.is_active = 1
       GROUP BY c.id ORDER BY total_orders DESC LIMIT 5`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { ...counts, ...orderStats, top_clients: topClients } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

// GET /api/clients/health: the Merchants list with health (release 1.8a, Figma M1, D34): one tab of merchants with
// orders in 30 days, delivered, returns, money, price list, portal and health, the tab counts, numbers and alerts.
// ?tab=all|attention|new|inactive&type=&price=custom|standard&search=&page=&limit=
// Release 1.8f-f (R24): open claims (rows' claim, health 'claim', the claim alert) only for people who work on cases
// (Merchants or Cashflow; an impersonating platform owner too); the payout hold inside money for Cashflow
router.get('/health', async (req, res) => {
  try {
    const money = await canSeeCashflow(req.user);
    const cases = !!req.impersonatedBy || await canWorkCases(req.user);
    return res.json({ success: true, data: await merchantsList(req.tenantId, req.query, { money, cases }) });
  } catch (err) {
    console.error('[Clients] health:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the merchants' });
  }
});

// GET /api/clients/:id/overview: one merchant's profile, its Overview tab (release 1.8b, Figma M2): the numbers, orders
// per day for 30 days, where the orders go, recent orders, why orders didn't arrive first time, contact, saved pickup
// addresses and the money (only for people who can open Cashflow). Read only. Release 1.8f-a (D159): can_merchants and
// their customers' count only for people who can open Merchants (an impersonating platform owner too, as merchantsRefused)
// Release 1.8f-f (R25): can_cases and the open cases count for Merchants or Cashflow
// POST /api/clients/statements/links { client_ids, from, to, lang, labels }: a link to each shipper's statement PDF for the
// period, to send on WhatsApp (lib/statement-links.js; Velora, Nov 19 2026). Before the '/:id' routes.
router.post('/statements/links', async (req, res) => {
  try {
    if (await statementRefused(req, res)) return;
    await applyFailedDeliveryBilling(req.tenantId);
    const b = req.body || {};
    const links = await makeStatementLinks(req.tenantId, {
      clientIds: b.client_ids, from: b.from, to: b.to, lang: String(b.lang || 'en').slice(0, 8),
      labels: b.labels && typeof b.labels === 'object' ? b.labels : {}, userId: req.user?.id || null,
    });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'client.statements_linked', entityType: 'client', entityId: null,
      newValue: { count: links.length, from: links[0]?.period?.from || b.from || null, to: links[0]?.period?.to || b.to || null, clients: links.map(l => l.client_id) } });
    return res.json({ success: true, data: links });
  } catch (err) { return statementFailed(res, err); }
});

router.get('/:id/overview', async (req, res) => {
  try {
    const money = await canSeeCashflow(req.user);
    const merchants = !!req.impersonatedBy || await canOpenMerchants(req.user);
    const cases = merchants || money;
    const data = await merchantOverview(req.tenantId, req.params.id, { money, merchants, cases });
    if (!data) return res.status(404).json({ success: false, message: 'Merchant not found' });
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[Clients] overview:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the merchant' });
  }
});

// One merchant's prices, the profile's Prices tab (release 1.8c-a, Figma M3, D29). Changing prices is for admins (as
// Pricing is); the profit is only for people who can open Cashflow.
const isPriceAdmin = (u) => ['admin', 'superadmin', 'super_admin'].includes(u?.role) || !!u?.permissions?.platform_owner;
const priceFailed = (res, err, what) => {
  if (err instanceof MerchantPriceError || err instanceof PriceNoticeError || err instanceof MerchantDiscountError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[Clients] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};

// GET /api/clients/:id/prices: the price list against your standard per area, their own charges, the extras, the profit
router.get('/:id/prices', async (req, res) => {
  try {
    const data = await merchantPrices(req.tenantId, req.params.id, { money: await canSeeCashflow(req.user) });
    if (!data) return res.status(404).json({ success: false, message: 'Merchant not found' });
    return res.json({ success: true, data: { ...data, can_edit: isPriceAdmin(req.user) } });
  } catch (err) { return priceFailed(res, err, 'prices'); }
});

// PUT /api/clients/:id/charges { failed_pct, return_fee } (admins): their own failed delivery charge and return trip fee
router.put('/:id/charges', async (req, res) => {
  if (!isPriceAdmin(req.user)) return res.status(403).json({ success: false, code: 'ADMINS_ONLY', message: 'Only admins change a merchant’s prices' });
  try {
    const body = req.body || {};
    const data = await setMerchantCharges({ tenantId: req.tenantId, clientId: req.params.id, userId: req.user?.id,
      failedPct: 'failed_pct' in body ? body.failed_pct : undefined, returnFee: 'return_fee' in body ? body.return_fee : undefined });
    return res.json({ success: true, data });
  } catch (err) { return priceFailed(res, err, 'charges'); }
});

// PUT /api/clients/:id/discount { type, value, until, note } (admins): their standing discount, a share of
// the delivery fee or a fixed amount off it, on every order they send. type 'none' (or a blank value) takes
// it off. The discount is its own line on the order, so their invoice shows what they saved.
router.put('/:id/discount', async (req, res) => {
  if (!isPriceAdmin(req.user)) return res.status(403).json({ success: false, code: 'ADMINS_ONLY', message: 'Only admins change a shipper’s prices' });
  try {
    const b = req.body || {};
    const data = await setMerchantDiscount({ tenantId: req.tenantId, clientId: req.params.id, userId: req.user?.id,
      type: b.type, value: b.value, until: b.until, note: b.note });
    return res.json({ success: true, data });
  } catch (err) { return priceFailed(res, err, 'discount'); }
});

// POST /api/clients/:id/prices/copy { from_id } (admins): their prices become the other merchant's
router.post('/:id/prices/copy', async (req, res) => {
  if (!isPriceAdmin(req.user)) return res.status(403).json({ success: false, code: 'ADMINS_ONLY', message: 'Only admins change a merchant’s prices' });
  try {
    const fromId = parseInt(req.body?.from_id, 10) || 0, toId = parseInt(req.params.id, 10) || 0;
    const data = await copyMerchantFees({ tenantId: req.tenantId, fromId, toId, userId: req.user?.id });
    // Whose prices they got, recorded where the copy really happened (release 1.8e, R27; the Add sheet and the Prices tab)
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'client.prices_copy', entityType: 'client', entityId: toId,
      newValue: { from_id: fromId, from_name: data?.copied_from || null, changed: Number(data?.changed) || 0 }, ip: req.ip });
    return res.json({ success: true, data });
  } catch (err) { return priceFailed(res, err, 'copy prices'); }
});

// Price change notices (release 1.8c-b, D29), admins: a draft with the start day (14 days ahead at least) and the new
// fees per area, changed while a draft, sent (the email the admin reviewed; WhatsApp from the dashboard), or cancelled
// before the start day. The hourly job applies sent ones on their day.
const adminOnlyPrices = (req, res) => {
  if (isPriceAdmin(req.user)) return false;
  res.status(403).json({ success: false, code: 'ADMINS_ONLY', message: 'Only admins change a merchant’s prices' });
  return true;
};
router.post('/:id/price-notices', async (req, res) => {
  if (adminOnlyPrices(req, res)) return;
  try {
    const b = req.body || {};
    const data = await createNotice({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, userId: req.user?.id, startsOn: b.starts_on, changes: b.changes, note: b.note });
    return res.json({ success: true, data });
  } catch (err) { return priceFailed(res, err, 'price notice'); }
});
router.put('/:id/price-notices/:nid', async (req, res) => {
  if (adminOnlyPrices(req, res)) return;
  try {
    const b = req.body || {};
    const data = await updateNotice({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, id: parseInt(req.params.nid, 10) || 0, userId: req.user?.id,
      startsOn: 'starts_on' in b ? b.starts_on : undefined, changes: 'changes' in b ? b.changes : undefined, note: 'note' in b ? b.note : undefined });
    return res.json({ success: true, data });
  } catch (err) { return priceFailed(res, err, 'price notice'); }
});
router.post('/:id/price-notices/:nid/send', async (req, res) => {
  if (adminOnlyPrices(req, res)) return;
  try {
    const b = req.body || {};
    const data = await sendNotice({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, id: parseInt(req.params.nid, 10) || 0, userId: req.user?.id,
      title: b.title, body: b.body, lang: typeof b.lang === 'string' ? b.lang.slice(0, 8) : null });
    return res.json({ success: true, data });
  } catch (err) { return priceFailed(res, err, 'send price notice'); }
});
router.post('/:id/price-notices/:nid/cancel', async (req, res) => {
  if (adminOnlyPrices(req, res)) return;
  try {
    const data = await cancelNotice({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, id: parseInt(req.params.nid, 10) || 0, userId: req.user?.id });
    return res.json({ success: true, data });
  } catch (err) { return priceFailed(res, err, 'cancel price notice'); }
});

// One merchant's pickups, the profile's Pickups tab (release 1.8d-a, Figma M4): the pickup places (their address book,
// which staff can now keep), the next pickups and the last 14 days.
const pickupFailed = (res, err, what) => {
  if (err instanceof PickupPlaceError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[Clients] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
router.get('/:id/pickups', async (req, res) => {
  try { return res.json({ success: true, data: await merchantPickups(req.tenantId, parseInt(req.params.id, 10) || 0) }); }
  catch (err) { return pickupFailed(res, err, 'pickups'); }
});
router.post('/:id/pickup-places', async (req, res) => {
  try { return res.json({ success: true, data: await addPlace({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, userId: req.user?.id, body: req.body || {} }) }); }
  catch (err) { return pickupFailed(res, err, 'add pickup place'); }
});
router.put('/:id/pickup-places/:pid', async (req, res) => {
  try { return res.json({ success: true, data: await updatePlace({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, id: parseInt(req.params.pid, 10) || 0, userId: req.user?.id, body: req.body || {} }) }); }
  catch (err) { return pickupFailed(res, err, 'change pickup place'); }
});
router.delete('/:id/pickup-places/:pid', async (req, res) => {
  try { return res.json({ success: true, data: await removePlace({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, id: parseInt(req.params.pid, 10) || 0, userId: req.user?.id }) }); }
  catch (err) { return pickupFailed(res, err, 'remove pickup place'); }
});

// Their customers, the profile's Customers tab (release 1.8f-a, Figma M7 228:1272, D159 to D163; lib/merchant-customers.js).
// Read only. The role gate lets every GET under /api/clients through, so both reads check Merchants here first, before
// anything is read: a 403 even for a merchant that doesn't exist, so the answer never tells whether one does (R3).
// Then 404 MERCHANT_NOT_FOUND, then 400 for the input, 503 CUSTOMERS_BUSY when the list can't run now.
const customersFailed = (res, err, what) => {
  if (err instanceof CustomerError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[Clients] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
// GET /api/clients/:id/customers?search=&after= : the book, 25 a page, newest first; the three numbers on the first page
router.get('/:id/customers', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    return res.json({ success: true, data: await merchantCustomers(req.tenantId, req.params.id, { search: req.query.search, after: req.query.after }) });
  } catch (err) { return customersFailed(res, err, 'customers'); }
});
// GET /api/clients/:id/customers/:key : one customer's card (key = the last 7 or 8 digits of their phone)
router.get('/:id/customers/:key', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    return res.json({ success: true, data: await merchantCustomer(req.tenantId, req.params.id, req.params.key) });
  } catch (err) { return customersFailed(res, err, 'customer'); }
});

// Pause new orders (release 1.8d-b1, D126 to D130): orders the merchant sends are refused until resumed or the day set
const pauseFailed = (res, err, what) => {
  if (err instanceof PauseError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.today ? { today: err.today } : {}) });
  console.error(`[Clients] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
router.post('/:id/pause', async (req, res) => {
  try {
    return res.json({ success: true, data: await pauseMerchant({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, userId: req.user?.id,
      reason: req.body?.reason, resumeOn: req.body?.resume_on }) });
  } catch (err) { return pauseFailed(res, err, 'pause'); }
});
router.post('/:id/resume', async (req, res) => {
  try { return res.json({ success: true, data: await resumeMerchant({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, userId: req.user?.id }) }); }
  catch (err) { return pauseFailed(res, err, 'resume'); }
});

// The credit limit (release 1.8d-b2, D131 to D135): the state (?fee= adds a new order's fee, for the New order sheet),
// the limit and the switch (whoever can edit merchants, as the merchant form), and OK every order of theirs that waits.
// The money (owed, on the way, used, left) only for people who see Cashflow.
const creditFailed = (res, err, what) => {
  if (err instanceof CreditError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[Clients] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
const creditOut = (s, money) => (money ? { ...s, can_money: true }
  : { hold_on: s.hold_on, limit: s.limit, over: s.over, waiting: s.waiting, can_money: false });
router.get('/:id/credit', async (req, res) => {
  try {
    const fee = Number(req.query.fee);
    const s = await creditState(req.tenantId, parseInt(req.params.id, 10) || 0, { extraFee: Number.isFinite(fee) && fee > 0 ? fee : 0 });
    return res.json({ success: true, data: creditOut(s, await canSeeCashflow(req.user)) });
  } catch (err) { return creditFailed(res, err, 'credit'); }
});
router.put('/:id/credit', async (req, res) => {
  try {
    const s = await setCredit({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, userId: req.user?.id, limit: req.body?.limit, hold: req.body?.hold });
    return res.json({ success: true, data: creditOut(s, await canSeeCashflow(req.user)) });
  } catch (err) { return creditFailed(res, err, 'set credit'); }
});
router.post('/:id/holds/ok', async (req, res) => {
  try { return res.json({ success: true, data: await okAllHolds({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, userId: req.user?.id }) }); }
  catch (err) { return creditFailed(res, err, 'ok all holds'); }
});

// Tries and days at the hub (release 1.8d-c, D137): the merchant's own numbers, else the company's (null = the company's)
const triesFailed = (res, err, what) => {
  if (err instanceof TriesError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.min ? { min: err.min, max: err.max } : {}) });
  console.error(`[Clients] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
router.get('/:id/delivery-rules', async (req, res) => {
  try { return res.json({ success: true, data: await merchantRules(req.tenantId, parseInt(req.params.id, 10) || 0) }); }
  catch (err) { return triesFailed(res, err, 'delivery rules'); }
});
router.put('/:id/delivery-rules', async (req, res) => {
  try {
    return res.json({ success: true, data: await setMerchantRules({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, userId: req.user?.id,
      tries: req.body?.tries, hubDays: req.body?.hub_days }) });
  } catch (err) { return triesFailed(res, err, 'set delivery rules'); }
});

// The Performance tab and the delivery promise (release 1.8f-d, Figma M8, D159, D170 to D173; lib/merchant-performance.js).
// Reads need Merchants, checked here (every dispatcher can read GETs under /api/clients); only admins and platform owners
// change a merchant's promise. A non numeric id, an unknown one or another company's answers 404; 503 NOT_READY while a
// column the read needs can't be added. Nothing here sends a message to anyone.
const performanceFailed = (res, err, what, message = 'Something went wrong. Please try again.') => {
  if (err instanceof PerformanceError) {
    return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.field ? { field: err.field } : {}) });
  }
  console.error(`[Clients] ${what}:`, err);
  return res.status(500).json({ success: false, message });
};
// Who pays the delivery fee on this merchant's orders (docs/fee-payer-2026-11): the company's default (Settings), the
// merchant from their cash, or the customer at the door (the driver collects the goods price, the fee and its VAT). Reads
// need Merchants; only admins change it ({ fee_payer: 'company' | 'sender' | 'receiver' }). A change applies to new orders
// and to open ones not picked up yet; it answers how many changed.
router.get('/:id/fee-payer', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    const data = await merchantFeePayerState(req.tenantId, parseInt(req.params.id, 10) || 0);
    if (!data) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Merchant not found' });
    return res.json({ success: true, data: { ...data, can_edit: isPriceAdmin(req.user) } });
  } catch (err) { console.error('[Clients] fee payer:', err); return res.status(500).json({ success: false, message: 'Failed to load' }); }
});
router.put('/:id/fee-payer', async (req, res) => {
  if (!isPriceAdmin(req.user)) return res.status(403).json({ success: false, code: 'ADMINS_ONLY', message: 'Only admins change who pays the delivery fee' });
  try {
    const data = await setMerchantFeePayer(req.tenantId, parseInt(req.params.id, 10) || 0, req.body?.fee_payer);
    return res.json({ success: true, data: { ...data, can_edit: true } });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[Clients] set fee payer:', err); return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

// GET /api/clients/:id/performance: on time to the promise, first try, came back, the weeks, why late, past their due day
router.get('/:id/performance', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    const data = await merchantPerformance(req.tenantId, req.params.id, { canEdit: isPriceAdmin(req.user) });
    if (!data) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Merchant not found' });
    return res.json({ success: true, data });
  } catch (err) { return performanceFailed(res, err, 'performance', 'Failed to load the performance'); }
});
// GET /api/clients/:id/promise: the promise that applies, their own, the company's and the aim (the Settings tab card)
router.get('/:id/promise', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    const data = await promiseState(req.tenantId, req.params.id);
    return res.json({ success: true, data: { ...data, can_edit: isPriceAdmin(req.user) } });
  } catch (err) { return performanceFailed(res, err, 'promise', 'Failed to load the promise'); }
});
// PUT /api/clients/:id/promise { promise: { kind, by } | null } (admins): their own promise, null = the company's
router.put('/:id/promise', async (req, res) => {
  if (!isPriceAdmin(req.user)) return res.status(403).json({ success: false, code: 'ADMINS_ONLY', message: 'Only admins change a merchant’s promise' });
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  if (!Object.prototype.hasOwnProperty.call(body, 'promise')) {
    return res.status(400).json({ success: false, code: 'BAD_PROMISE', message: 'Choose same day or next day and a time written as HH:MM' });
  }
  try {
    const data = await setMerchantPromise({ tenantId: req.tenantId, clientId: req.params.id, userId: req.user?.id, promise: body.promise });
    return res.json({ success: true, data: { ...data, can_edit: true } });
  } catch (err) { return performanceFailed(res, err, 'set promise'); }
});

// OK or Decline a merchant who signed up through the company link (release 1.8e, R12 and R13, D146 and D147). Admins and
// dispatchers whose role holds Merchants (the /api/clients change gate). The email is the text the dashboard wrote in
// their sign up language; the reason of a decline stays with the team.
const signupFailed = (res, err, what) => {
  if (err instanceof SignupError) {
    return res.status(err.status).json({ success: false, code: err.code, message: err.message,
      ...(err.code === 'ALREADY_APPROVED' ? { by: err.by ?? null, at: err.at ?? null } : {}),
      ...(err.code === 'NOT_PENDING' ? { approval: err.approval ?? null } : {}) });
  }
  console.error(`[Clients] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
// POST /api/clients/:id/approve { business_kind, email?: { subject, text, button } }
router.post('/:id/approve', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    const b = req.body || {};
    return res.json({ success: true, data: await approveMerchant({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, user: req.user,
      businessKind: b.business_kind, email: b.email }) });
  } catch (err) { return signupFailed(res, err, 'approve'); }
});
// POST /api/clients/:id/decline { reason?, email?: { subject, text } }
router.post('/:id/decline', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    const b = req.body || {};
    return res.json({ success: true, data: await declineMerchant({ tenantId: req.tenantId, clientId: parseInt(req.params.id, 10) || 0, user: req.user,
      reason: typeof b.reason === 'string' ? b.reason : null, email: b.email }) });
  } catch (err) { return signupFailed(res, err, 'decline'); }
});

// PATCH /api/clients/:id/toggle — activate / deactivate
router.patch('/:id/toggle', async (req, res) => {
  try {
    await ensureSignupColumns();
    const [client] = await query('SELECT id, is_active, full_name, company_name, approval FROM clients WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]);
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });
    if (notApproved(client)) return notApprovedReply(res, client, 'team');
    await execute('UPDATE clients SET is_active = ? WHERE id = ? AND tenant_id = ?',
      [!client.is_active, req.params.id, req.tenantId]);
    return res.json({ success: true, data: { is_active: !client.is_active } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to toggle client status' });
  }
});

// GET /api/clients/:id (with the sign up and M6 columns of release 1.8e: approval, business_kind, pickup_plan as stored, ...)
router.get('/:id', async (req, res) => {
  try {
    await ensureSignupColumns();
    const [client] = await query(
      `SELECT c.*, z.name as zone_name, ${PORTAL_STATUS_SQL} FROM clients c
       LEFT JOIN zones z ON c.zone_id = z.id
       WHERE c.id = ? AND c.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });

    const [orderStats] = await query(
      `SELECT COUNT(*) as total_orders,
              SUM(CASE WHEN status='delivered' THEN 1 ELSE 0 END) as delivered_orders,
              SUM(CASE WHEN status='failed'    THEN 1 ELSE 0 END) as failed_orders,
              SUM(CASE WHEN payment_method='cod' AND status='delivered' THEN COALESCE(cod_amount,0) ELSE 0 END) as credit_used
       FROM orders WHERE client_id = ?`,
      [req.params.id]
    );
    const orders = await query(
      `SELECT id, order_number, status, delivery_fee, total_amount, cod_amount, payment_method, created_at
       FROM orders WHERE client_id = ? ORDER BY created_at DESC LIMIT 20`,
      [req.params.id]
    );
    return res.json({ success: true, data: { ...sanitizeClient(client), ...orderStats, orders } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch client' });
  }
});

// POST /api/clients
/**
 * Create one merchant (Clients › Add, and the merchant import): the same checks, duplicate rule and
 * portal access either way. checkOnly: stop after the checks (an import's dry run). Returns
 * { status, body } for the route to send.
 */
export async function createClientRecord({ tenantId, userId = null, ip = null, body = {}, checkOnly = false }) {
  const reply = (status, payload) => ({ status, body: payload });
  const {
    full_name: fullNameSent, company_name: companySent, email, phone, phone_alt, type = 'individual',
    client_category = 'other', address_line1, address_line2, area, city,
    emirate: rawEmirate, zone_id, latitude, longitude, credit_limit, notes
  } = body;
  // A business name with no contact person is the merchant's name, as the New order sheet saves it (release 1.8e, M6)
  const businessOnly = !String(fullNameSent ?? '').trim() && !!String(companySent ?? '').trim();
  const full_name = businessOnly ? companySent : fullNameSent;
  const company_name = businessOnly ? null : companySent;
  const emirate = rawEmirate ? String(rawEmirate).slice(0, 100) : null;
  if (!full_name || !phone) {
    return reply(400, { success: false, message: 'Name and phone required' });
  }
  // Phone format validation
  const phoneClean = phone.replace(/[\s\-()]/g, '');
  if (!/^\+?\d{7,20}$/.test(phoneClean)) {
    return reply(400, { success: false, message: 'Invalid phone number format' });
  }
  // Email format (if provided)
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return reply(400, { success: false, message: 'Invalid email format' });
  }
  // Credit limit bounds
  if (credit_limit !== undefined && credit_limit !== null && Number(credit_limit) < 0) {
    return reply(400, { success: false, message: 'Credit limit cannot be negative' });
  }
  // Coordinate bounds
  if (latitude !== undefined && latitude !== null && latitude !== '') {
    const lat = parseFloat(latitude);
    if (isNaN(lat) || lat < -90 || lat > 90) {
      return reply(400, { success: false, message: 'Latitude must be between -90 and 90' });
    }
  }
  if (longitude !== undefined && longitude !== null && longitude !== '') {
    const lng = parseFloat(longitude);
    if (isNaN(lng) || lng < -180 || lng > 180) {
      return reply(400, { success: false, message: 'Longitude must be between -180 and 180' });
    }
  }
  // The M6 fields (release 1.8e, R19 to R21): what they sell sets the price type, pickup days and window, Paid by
  let kind, plan, payoutMethod;
  try {
    kind = cleanKind(body.business_kind);
    plan = cleanPickupPlan(body.pickup_plan);
    payoutMethod = cleanPayoutMethod(body.payout_method);
  } catch (e) {
    if (e instanceof SignupError) return reply(e.status, { success: false, code: e.code, message: e.message });
    throw e;
  }
  // Duplicate check: says who has the phone or email (R22). Approval is left to the column's default, approved: the
  // team vouches for merchants it adds (R2)
  await ensureSignupColumns();
  const taken = await takenBy(tenantId, { phone, email });
  if (taken) {
    return reply(409, { success: false, code: taken.code, message: takenMessage(taken), existing: taken.existing });
  }
  if (checkOnly) return reply(200, { success: true, check: true });
  const result = await execute(
    `INSERT INTO clients (tenant_id, full_name, company_name, email, phone, phone_alt, type,
      client_category, address_line1, address_line2, area, city, emirate, zone_id,
      latitude, longitude, credit_limit, notes, business_kind, pickup_plan, payout_method)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tenantId, full_name, company_name || null, email || null, phone, phone_alt || null,
     kind ? KIND_TO_TYPE[kind] : type, client_category, address_line1 || null, address_line2 || null, area || null,
     city || null, emirate, zone_id || null, latitude || null, longitude || null,
     credit_limit || 0, notes || null, kind, plan ?? null, payoutMethod ?? null]
  );
  // Merchant-portal access: portal_access 'password' sets a password now (typed, or generated
  // when none is given; works with only a phone), otherwise an invite email goes out when an
  // email is supplied (`invite` defaults to true; invite:false opts out).
  let portal = { invited: false, reason: 'no_email' };
  let credentials = null;
  if (body.portal_access === 'password') {
    try {
      const { password, generated } = portalPasswordFrom(body);
      const mustChange = body.must_change !== false;
      await setPortalPassword({ tenantId: tenantId, client: { id: result.insertId, full_name, email, phone }, password, mustChange });
      credentials = { login: email || phone, password: generated ? password : undefined, must_change_password: mustChange };
      portal = { invited: false, reason: 'password_set' };
      logAudit({ tenantId: tenantId, userId: userId, action: 'client.portal_password_set', entityType: 'client',
        entityId: result.insertId, newValue: { generated, must_change: mustChange, on_create: true }, ip: ip });
    } catch (e) {
      if (!e?.status) throw e;
      portal = { invited: false, reason: e.code };
    }
  } else {
    const wantInvite = body.invite !== false && body.send_invite !== false;
    // The M6 sheet also asks for the link (invite_link), so a merchant with only a phone is invited on WhatsApp.
    // Imports and the old form never get one
    const wantLink = wantInvite && body.invite_link === true;
    if ((email || wantLink) && wantInvite) {
      portal = await provisionPortalAccess({
        tenantId: tenantId, clientId: result.insertId,
        fullName: full_name, companyName: company_name, email, phone, link: wantLink,
      });
    }
  }
  // Who added which merchant, and that a set password link was handed out (release 1.8e, R27); never the link itself
  if (portal.link) {
    await logAudit({ tenantId, userId, action: 'client.invite_link', entityType: 'client', entityId: result.insertId,
      newValue: { emailed: !!portal.emailed, expires_in_days: 7 }, ip });
  }
  // A price copy is audited by the copy itself (client.prices_copy), so this row only says what was added
  await logAudit({ tenantId, userId, action: 'client.create', entityType: 'client', entityId: result.insertId,
    newValue: { business_kind: kind, invite: credentials ? 'password' : portal.link ? 'link' : portal.invited ? 'email' : 'none' }, ip });

  const [client] = await query(
    `SELECT c.*, ${PORTAL_STATUS_SQL} FROM clients c WHERE c.id = ?`, [result.insertId]
  );
  return reply(201, {
    success: true,
    data: sanitizeClient(client),
    invite: portal,
    ...(credentials ? { credentials } : {}),
  });
}

router.post('/', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    const r = await createClientRecord({ tenantId: req.tenantId, userId: req.user?.id, ip: req.ip, body: req.body || {} });
    // A password or the set password link is in this answer only
    if (r.body?.credentials || r.body?.invite?.link) res.set('Cache-Control', 'no-store');
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to create client' });
  }
});

// POST /api/clients/:id/invite — (re)send the merchant portal invitation
router.post('/:id/invite', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    await ensureSignupColumns();
    const [client] = await query(
      'SELECT id, full_name, company_name, email, phone, password_hash, approval FROM clients WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!client) return res.status(404).json({ success: false, message: 'Merchant not found' });
    if (notApproved(client)) return notApprovedReply(res, client, 'team');
    if (!client.email) {
      return res.status(400).json({ success: false, message: 'Add an email to this merchant before sending an invite' });
    }
    if (client.password_hash) {
      return res.status(409).json({ success: false, message: 'This merchant has already activated their portal account' });
    }

    const portal = await provisionPortalAccess({
      tenantId: req.tenantId, clientId: client.id,
      fullName: client.full_name, companyName: client.company_name,
      email: client.email, phone: client.phone,
    });

    if (!portal.invited) {
      const msg = portal.reason === 'email_in_use'
        ? 'That email is already linked to another account on the platform'
        : 'Could not send the invite. Please try again.';
      return res.status(409).json({ success: false, message: msg, reason: portal.reason });
    }
    return res.json({ success: true, message: `Invitation sent to ${client.email}` });
  } catch (err) {
    console.error('[Clients] Invite error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send invite' });
  }
});

// POST /api/clients/:id/portal-password — set or reset the merchant's portal password.
// Body: { password } or { generate: true }; must_change (default true) has the merchant choose their
// own at first sign-in. Creates the portal login when there is none. A generated password is only in
// this response (never stored in plain text or logged).
router.post('/:id/portal-password', async (req, res) => {
  if (await merchantsRefused(req, res)) return;
  try {
    res.set('Cache-Control', 'no-store');
    await ensureSignupColumns();
    const [client] = await query(
      'SELECT id, full_name, company_name, email, phone, approval FROM clients WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!client) return res.status(404).json({ success: false, message: 'Merchant not found' });
    if (notApproved(client)) return notApprovedReply(res, client, 'team');
    const { password, generated } = portalPasswordFrom(req.body);
    const mustChange = req.body?.must_change !== false;
    await setPortalPassword({ tenantId: req.tenantId, client, password, mustChange });
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'client.portal_password_set', entityType: 'client',
      entityId: client.id, newValue: { generated, must_change: mustChange }, ip: req.ip });
    return res.json({
      success: true,
      data: { login: client.email || client.phone, login_phone: client.phone || null, password: generated ? password : undefined, must_change_password: mustChange },
    });
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[Clients] Portal password error:', err);
    return res.status(500).json({ success: false, message: 'Failed to set the password' });
  }
});

// PUT /api/clients/:id
router.put('/:id', async (req, res) => {
  try {
    await ensureSignupColumns();
    // Fetch existing record so partial updates don't null-out required fields
    const [existing] = await query('SELECT * FROM clients WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Client not found' });
    // Only OK and Decline switch a sign up on or off (R14); approval in the body is never read. is_active is true or
    // false (1, 0, '1', '0', 'true', 'false'); null or left out keeps it, anything else is 400 and changes nothing
    const sent = req.body || {};
    let activeWant;
    if (sent.is_active !== undefined && sent.is_active !== null) {
      if (![true, false, 1, 0, '1', '0', 'true', 'false'].includes(sent.is_active)) {
        return res.status(400).json({ success: false, code: 'BAD_IS_ACTIVE', message: 'is_active must be true or false' });
      }
      activeWant = isOn(sent.is_active) ? 1 : 0;
    }
    if (notApproved(existing) && activeWant !== undefined && activeWant !== (isOn(existing.is_active) ? 1 : 0)) {
      return notApprovedReply(res, existing, 'team');
    }

    const {
      full_name = existing.full_name,
      company_name = existing.company_name,
      email = existing.email,
      phone = existing.phone,
      phone_alt = existing.phone_alt,
      type = existing.type,
      client_category = existing.client_category,
      address_line1 = existing.address_line1,
      address_line2 = existing.address_line2,
      area = existing.area,
      city = existing.city,
      emirate = existing.emirate,
      zone_id = existing.zone_id,
      latitude = existing.latitude,
      longitude = existing.longitude,
      credit_limit = existing.credit_limit,
      notes = existing.notes,
    } = req.body;

    // Validate phone format if changed
    if (req.body.phone) {
      const pClean = phone.replace(/[\s\-()]/g, '');
      if (!/^\+?\d{7,20}$/.test(pClean)) {
        return res.status(400).json({ success: false, message: 'Invalid phone number format' });
      }
    }
    // Validate email format if changed
    if (req.body.email && email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }
    // Credit limit bounds
    if (req.body.credit_limit !== undefined && Number(credit_limit) < 0) {
      return res.status(400).json({ success: false, message: 'Credit limit cannot be negative' });
    }
    // Coordinate bounds
    if (req.body.latitude !== undefined && latitude !== null && latitude !== '') {
      const lat = parseFloat(latitude);
      if (isNaN(lat) || lat < -90 || lat > 90) {
        return res.status(400).json({ success: false, message: 'Latitude must be between -90 and 90' });
      }
    }
    if (req.body.longitude !== undefined && longitude !== null && longitude !== '') {
      const lng = parseFloat(longitude);
      if (isNaN(lng) || lng < -180 || lng > 180) {
        return res.status(400).json({ success: false, message: 'Longitude must be between -180 and 180' });
      }
    }
    // What they sell, pickup days and Paid by (release 1.8e, R19 to R21): left out keeps them, null clears them. Here
    // the kind doesn't change the price type (the type field does)
    const kind = 'business_kind' in sent ? cleanKind(sent.business_kind) : (existing.business_kind ?? null);
    const plan = cleanPickupPlan(sent.pickup_plan);
    const payoutMethod = cleanPayoutMethod(sent.payout_method);

    await execute(
      `UPDATE clients SET full_name=?, company_name=?, email=?, phone=?, phone_alt=?, type=?,
       client_category=?, address_line1=?, address_line2=?, area=?, city=?, emirate=?, zone_id=?,
       latitude=?, longitude=?, credit_limit=?, notes=?, is_active=?, business_kind=?, pickup_plan=?, payout_method=?
       WHERE id = ? AND tenant_id = ?`,
      [full_name, company_name || null, email || null, phone, phone_alt || null,
       type || 'individual', client_category || 'other', address_line1 || null,
       address_line2 || null, area || null, city || null,
       emirate ? String(emirate).slice(0, 100) : (existing.emirate || null),
       zone_id || null, latitude || null, longitude || null, credit_limit || 0,
       notes || null, activeWant !== undefined ? activeWant : existing.is_active,
       kind, plan === undefined ? (existing.pickup_plan ?? null) : plan,
       payoutMethod === undefined ? (existing.payout_method ?? null) : payoutMethod, req.params.id, req.tenantId]
    );
    const [client] = await query(
      `SELECT c.*, ${PORTAL_STATUS_SQL} FROM clients c WHERE c.id = ?`, [req.params.id]
    );
    return res.json({ success: true, data: sanitizeClient(client) });
  } catch (err) {
    if (err instanceof SignupError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[Clients] Update error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update client' });
  }
});

// DELETE /api/clients/:id
router.delete('/:id', async (req, res) => {
  try {
    await ensureSignupColumns();
    const [client] = await query('SELECT id, full_name, company_name, approval FROM clients WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]);
    if (notApproved(client)) return notApprovedReply(res, client, 'team');
    await execute('UPDATE clients SET is_active = FALSE WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Client deactivated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to deactivate client' });
  }
});

// ── Statement of account (lib/merchant-statement.js): the merchant's lines for a period ──
const statementFailed = (res, err) => {
  if (err instanceof StatementError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error('[Clients] statement:', err.message);
  return res.status(500).json({ success: false, message: 'Failed to load the statement' });
};

// The statement is the merchant's money: people who can open Cashflow only (release 1.8f-f, D189 bug 4, R32), checked
// before anything is billed. An impersonating platform owner passes, as in the role gate
async function statementRefused(req, res) {
  if (req.impersonatedBy || await canSeeCashflow(req.user)) return false;
  res.status(403).json({ success: false, code: 'ROLE_PAGE_HIDDEN', area: 'cashflow',
    message: 'Your role doesn’t include this page. An admin can add it in Settings › Team and roles.' });
  return true;
}

// GET /api/clients/:id/statement?from&to[&format=csv]
router.get('/:id/statement', async (req, res) => {
  try {
    if (await statementRefused(req, res)) return;
    await applyFailedDeliveryBilling(req.tenantId); // failed deliveries billed as the company charges them
    const st = await merchantStatement({ tenantId: req.tenantId, clientId: req.params.id, from: req.query.from, to: req.query.to });
    if (req.query.format === 'csv') {
      const csv = statementCsv(st);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', disposition(statementStem(st), 'csv', csv.name.replace(/\.csv$/, '')));
      return res.send(csv.content);
    }
    return res.json({ success: true, data: st });
  } catch (err) { return statementFailed(res, err); }
});

// POST /api/clients/:id/statement/pdf?from&to { labels, lang } — the page sends the words in the user's language
router.post('/:id/statement/pdf', async (req, res) => {
  try {
    if (await statementRefused(req, res)) return;
    await applyFailedDeliveryBilling(req.tenantId);
    const st = await merchantStatement({ tenantId: req.tenantId, clientId: req.params.id, from: req.query.from, to: req.query.to });
    const labels = req.body?.labels && typeof req.body.labels === 'object' ? req.body.labels : {};
    const pdf = await buildMerchantStatementPdf({ statement: st, labels, lang: String(req.body?.lang || 'en').slice(0, 8) });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', disposition(statementStem(st), 'pdf', statementCsv(st).name.replace(/\.csv$/, '')));
    return res.send(pdf);
  } catch (err) { return statementFailed(res, err); }
});

export default router;
