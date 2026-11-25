/**
 * merchant-pause.js: pause new orders from a merchant (release 1.8d-b1; docs/simplify-2026-11/RULES-1.8D.md D126 to
 * D130, approved Nov 12; Figma Merchants M5 221:727, gap G19).
 *
 *  - Admins and dispatchers pause a merchant with a reason, and can pick a day new orders open again (resume_on, the
 *    company's calendar). Resume by hand, or the hourly job resumes them on that day.
 *  - While paused, orders the merchant sends are refused (ORDERS_PAUSED): the portal one by one and by upload, and the
 *    API when the order names them. Orders the company's team makes for them still go through (the dashboard warns).
 *  - Everything already made keeps going: pickups, deliveries, returns, cash, statements, invoices, payouts. Nothing is
 *    cancelled or deleted. Each pause and resume is in the audit log with the reason.
 *  - The reason is for the team: the merchant sees that new orders are paused and the day they open again, not why.
 *  - Release 1.8e (R8): before the pause comes the company's OK. A merchant who signed up through the company link and
 *    isn't OK'd yet (clients.approval, lib/merchant-signup.js) sends no orders, and the team can't make orders for them.
 * Columns on clients (added once, on first use): orders_paused, paused_reason, paused_at, paused_by, resume_on.
 */
import cron from 'node-cron';
import { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { localDate, dayKey, DAY_MS, zoneOr } from './report-period.js';
// One way only: merchant-signup.js never imports this file
import { ensureSignupColumns, notApprovedMessage } from './merchant-signup.js';

export class PauseError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}

const COLUMNS = [
  ['orders_paused', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['paused_reason', 'VARCHAR(300) NULL DEFAULT NULL'],
  ['paused_at', 'DATETIME NULL DEFAULT NULL'],
  ['paused_by', 'INT NULL DEFAULT NULL'],
  ['resume_on', 'DATE NULL DEFAULT NULL'],
];
let ready = null;
export function ensurePauseColumns() {
  ready ||= (async () => {
    const cols = new Set((await query('SHOW COLUMNS FROM clients')).map(c => c.Field));
    for (const [name, type] of COLUMNS) {
      if (!cols.has(name)) await execute(`ALTER TABLE clients ADD COLUMN ${name} ${type}`).catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

async function companyToday(tenantId, nowMs = Date.now()) {
  const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = zoneOr(t?.timezone);
  return dayKey(localDate(tz, nowMs));
}
const dayOf = (v) => (v ? String(v).slice(0, 10) : null);

/** What the team sees: paused or not, since when, by whom, why, and the day it ends */
export function pauseOut(c) {
  // The company's name and phone go into the WhatsApp text the team can send
  const company = { company: c?.company_name_t || null, company_phone: c?.company_phone || null };
  if (!c || !Number(c.orders_paused)) return { paused: false, ...company };
  return {
    ...company, paused: true, reason: c.paused_reason || null, since: c.paused_at ? `${String(c.paused_at).replace(' ', 'T').slice(0, 19)}Z` : null,
    by: c.paused_by_name || null, resume_on: dayOf(c.resume_on),
  };
}

async function merchantRow(tenantId, clientId) {
  await ensurePauseColumns();
  const [c] = await query(
    `SELECT c.id, c.full_name, c.company_name, c.phone, c.orders_paused, c.paused_reason, c.paused_at, c.paused_by, c.resume_on,
            u.full_name AS paused_by_name, t.name AS company_name_t, t.phone AS company_phone
     FROM clients c JOIN tenants t ON t.id = c.tenant_id LEFT JOIN users u ON u.id = c.paused_by WHERE c.id = ? AND c.tenant_id = ?`, [clientId, tenantId]);
  if (!c) throw new PauseError(404, 'NOT_FOUND', 'Merchant not found');
  return c;
}

export async function merchantPause(tenantId, clientId) {
  return pauseOut(await merchantRow(tenantId, clientId));
}

/** Staff: pause new orders from a merchant (again: the reason and the day are replaced) */
export async function pauseMerchant({ tenantId, clientId, userId = null, reason, resumeOn = null, nowMs = Date.now() }) {
  const c = await merchantRow(tenantId, clientId);
  const why = String(reason ?? '').trim().slice(0, 300);
  if (!why) throw new PauseError(400, 'NO_REASON', 'Say why new orders are paused');
  let day = null;
  if (resumeOn != null && String(resumeOn).trim() !== '') {
    day = String(resumeOn).trim().slice(0, 10);
    const today = await companyToday(tenantId, nowMs);
    const latest = new Date(Date.parse(`${today}T00:00:00Z`) + 366 * DAY_MS).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || day <= today || day > latest) {
      throw new PauseError(400, 'BAD_DATE', 'Pick a day after today, within a year', { today });
    }
  }
  const was = pauseOut(c);
  await execute(
    // MySQL sets left to right: paused_at and paused_by read the old orders_paused, so they come first
    'UPDATE clients SET paused_at = IF(orders_paused = 1, paused_at, UTC_TIMESTAMP()), paused_by = IF(orders_paused = 1, paused_by, ?), orders_paused = 1, paused_reason = ?, resume_on = ? WHERE id = ? AND tenant_id = ?',
    [userId, why, day, c.id, tenantId]);
  await logAudit({ tenantId, userId, action: 'merchant.pause', entityType: 'client', entityId: c.id,
    oldValue: was.paused ? { reason: was.reason, resume_on: was.resume_on } : { paused: false }, newValue: { reason: why, resume_on: day } });
  return merchantPause(tenantId, c.id);
}

/** Staff (or the job on the resume day): new orders open again */
export async function resumeMerchant({ tenantId, clientId, userId = null, auto = false }) {
  const c = await merchantRow(tenantId, clientId);
  if (!Number(c.orders_paused)) throw new PauseError(409, 'NOT_PAUSED', 'New orders from this merchant are not paused');
  await execute('UPDATE clients SET orders_paused = 0, paused_reason = NULL, paused_at = NULL, paused_by = NULL, resume_on = NULL WHERE id = ? AND tenant_id = ?', [c.id, tenantId]);
  await logAudit({ tenantId, userId, action: 'merchant.resume', entityType: 'client', entityId: c.id,
    oldValue: { reason: c.paused_reason, since: c.paused_at, resume_on: dayOf(c.resume_on) }, newValue: { paused: false, by: auto ? 'resume_on' : 'staff' } });
  return { paused: false };
}

/**
 * New orders for a merchant: refused until the company OKs their sign up (release 1.8e, R8), then while paused.
 * who 'merchant' (portal one by one and upload): 403 MERCHANT_PENDING or MERCHANT_DECLINED; 'api' (API v1): 403
 * MERCHANT_NOT_APPROVED; 'team' (the dashboard's own orders): 409 MERCHANT_NOT_APPROVED, and the pause never stops the
 * team (D126). Each refusal carries { company, phone, name, approval }. `client` may be the clients row already loaded;
 * it is read again when it lacks the approval or the pause.
 */
export async function assertTakingOrders(tenantId, clientIdOrRow, { who = 'merchant' } = {}) {
  if (!clientIdOrRow) return;
  await ensurePauseColumns();
  await ensureSignupColumns();
  let c = typeof clientIdOrRow === 'object' ? clientIdOrRow : null;
  if (!c || c.orders_paused === undefined || c.approval === undefined) {
    [c] = await query('SELECT id, full_name, company_name, approval, orders_paused, resume_on FROM clients WHERE id = ? AND tenant_id = ?', [typeof clientIdOrRow === 'object' ? clientIdOrRow.id : clientIdOrRow, tenantId]);
  }
  if (!c) return;
  if (c.approval !== 'approved') {
    const [n] = await query(
      'SELECT c.full_name, c.company_name, t.name, t.phone FROM clients c JOIN tenants t ON t.id = c.tenant_id WHERE c.id = ? AND c.tenant_id = ?', [c.id, tenantId]);
    const extra = { company: n?.name || null, phone: n?.phone || null, name: n?.company_name || n?.full_name || null, approval: c.approval || null };
    const declined = c.approval === 'declined';
    if (who === 'team') throw new PauseError(409, 'MERCHANT_NOT_APPROVED', notApprovedMessage('team', c.approval, { name: extra.name, context: 'order' }), extra);
    if (who === 'api') throw new PauseError(403, 'MERCHANT_NOT_APPROVED', notApprovedMessage('api', c.approval), extra);
    throw new PauseError(403, declined ? 'MERCHANT_DECLINED' : 'MERCHANT_PENDING', notApprovedMessage('merchant', c.approval, extra), extra);
  }
  if (who === 'team' || !Number(c.orders_paused)) return;
  const [t] = await query('SELECT name, phone FROM tenants WHERE id = ?', [tenantId]);
  throw new PauseError(403, 'ORDERS_PAUSED',
    `${t?.name || 'Your courier'} paused new orders from this merchant${t?.phone ? `. Call them on ${t.phone}` : ''}`,
    { company: t?.name || null, phone: t?.phone || null, resume_on: dayOf(c.resume_on) });
}

/** For the merchant's own portal: paused or not, and the day it ends (never the team's reason) */
export async function portalPause(tenantId, client) {
  await ensurePauseColumns();
  if (!client || !Number(client.orders_paused)) return { paused: false };
  const [t] = await query('SELECT name, phone FROM tenants WHERE id = ?', [tenantId]);
  return { paused: true, resume_on: dayOf(client.resume_on), company: t?.name || null, phone: t?.phone || null };
}

/** The hourly job: merchants whose resume day came (the company's calendar) take orders again */
let running = false;
export async function runAutoResume(nowMs = Date.now()) {
  if (running) return { resumed: 0 };
  running = true;
  let resumed = 0;
  try {
    await ensurePauseColumns();
    const due = await query(
      `SELECT c.id, c.tenant_id, c.resume_on, t.timezone FROM clients c JOIN tenants t ON t.id = c.tenant_id
       WHERE c.orders_paused = 1 AND c.resume_on IS NOT NULL AND c.resume_on <= ?`,
      [new Date(nowMs + 15 * 3600e3).toISOString().slice(0, 10)]); // no company is more than 14 hours ahead of UTC
    for (const c of due) {
      const tz = zoneOr(c.timezone);
      if (dayOf(c.resume_on) > dayKey(localDate(tz, nowMs))) continue;
      try { await resumeMerchant({ tenantId: c.tenant_id, clientId: c.id, auto: true }); resumed++; }
      catch (err) { if (err.code !== 'NOT_PAUSED') console.error(`[MerchantPause] resume ${c.id}:`, err.message); }
    }
  } finally { running = false; }
  return { resumed };
}

let job = null;
export function startMerchantPause() {
  if (job) return;
  job = cron.schedule('3 * * * *', () => { runAutoResume().catch(err => console.error('[MerchantPause] run:', err.message)); });
  setTimeout(() => { runAutoResume().catch(err => console.error('[MerchantPause] first run:', err.message)); }, 75000);
}
