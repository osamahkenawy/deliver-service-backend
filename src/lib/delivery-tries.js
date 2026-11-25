/**
 * delivery-tries.js: tries and days at the hub per merchant (release 1.8d-c; docs/simplify-2026-11/RULES-1.8D.md D136 to D140,
 * approved Nov 12; D36 approved Nov 9: 2 tries and 7 days by default; Figma Merchants M5 221:727).
 *
 *  - A try is each time the order is marked Failed delivery (order_status_logs 'failed'); failed pickups don't change the
 *    order's status and customer return orders don't count (D136).
 *  - The company's numbers in Settings (delivery_max_tries, delivery_hub_days; 2 and 7), a merchant's own on their profile
 *    (clients.max_tries, clients.hub_days; empty = the company's). The merchant sees theirs in the portal (D137).
 *  - A failed order whose last try used up the tries becomes To return: no more tries (back to Confirmed is refused,
 *    TRIES_USED_UP), it shows under To return in Dispatch, the merchant is told (the portal, and a line in their failed
 *    delivery email). An admin can allow one more try (audited). It is never marked Returned here (D138).
 *  - A failed order kept longer than the days (from its last try, the company's calendar) becomes To return the same way;
 *    the hourly job tells the merchant once (D139).
 *  - The rules start the day they first run for a company (settings delivery_rules_from): earlier tries count, but an order
 *    whose tries ran out before shows Tries used up for the team to decide, and the days count from that day (D140).
 * The state is worked out when asked (so a changed number applies at once); order_tries keeps the extra tries and which
 * merchant notice went out.
 */
import cron from 'node-cron';
import { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { localDate, dayKey, zoneOr } from './report-period.js';

export const DEFAULT_TRIES = 2;
export const DEFAULT_HUB_DAYS = 7;
const TRIES = { min: 1, max: 10 };
const DAYS = { min: 1, max: 60 };

export class TriesError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}

let ready = null;
export function ensureTriesSchema() {
  ready ||= (async () => {
    const cols = new Set((await query('SHOW COLUMNS FROM clients')).map(c => c.Field));
    if (!cols.has('max_tries')) await execute('ALTER TABLE clients ADD COLUMN max_tries TINYINT NULL DEFAULT NULL').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    if (!cols.has('hub_days')) await execute('ALTER TABLE clients ADD COLUMN hub_days SMALLINT NULL DEFAULT NULL').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
    await execute(`CREATE TABLE IF NOT EXISTS order_tries (
      order_id INT NOT NULL PRIMARY KEY,
      tenant_id INT NOT NULL,
      extra INT NOT NULL DEFAULT 0,
      notified_reason VARCHAR(20) NULL DEFAULT NULL,
      notified_at DATETIME NULL DEFAULT NULL,
      clock_from DATETIME NULL DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_order_tries_tenant (tenant_id)
    )`);
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

const clamp = (v, r, def) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= r.min && n <= r.max ? n : def; };
const utcMs = (s) => (s ? Date.parse(`${String(s).replace(' ', 'T').slice(0, 19)}Z`) : null);
const iso = (ms) => (ms ? new Date(ms).toISOString().slice(0, 19) + 'Z' : null);

/** The company's numbers, its time zone and the day the rules started (set the first time they run) */
export async function companyRules(tenantId) {
  await ensureTriesSchema();
  const [rows, [t]] = await Promise.all([
    query("SELECT `key`, `value` FROM settings WHERE tenant_id = ? AND `key` IN ('delivery_max_tries', 'delivery_hub_days', 'delivery_rules_from')", [tenantId]),
    query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]),
  ]);
  const get = (k) => rows.find(r => r.key === k)?.value;
  let from = utcMs(get('delivery_rules_from'));
  if (!from) {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await execute("INSERT IGNORE INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, 'delivery_rules_from', ?, 'string')", [tenantId, now]);
    const [r] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'delivery_rules_from'", [tenantId]);
    from = utcMs(r?.value) || Date.now();
  }
  return {
    tries: clamp(get('delivery_max_tries'), TRIES, DEFAULT_TRIES),
    hub_days: clamp(get('delivery_hub_days'), DAYS, DEFAULT_HUB_DAYS),
    from, tz: zoneOr(t?.timezone),
  };
}

/** A merchant's numbers: their own, else the company's */
export async function merchantRules(tenantId, clientId, company = null) {
  const co = company || await companyRules(tenantId);
  const [c] = await query('SELECT id, max_tries, hub_days FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new TriesError(404, 'NOT_FOUND', 'Merchant not found');
  return {
    tries: c.max_tries != null ? Number(c.max_tries) : co.tries, hub_days: c.hub_days != null ? Number(c.hub_days) : co.hub_days,
    own_tries: c.max_tries != null ? Number(c.max_tries) : null, own_hub_days: c.hub_days != null ? Number(c.hub_days) : null,
    company: { tries: co.tries, hub_days: co.hub_days },
  };
}

/** Staff: a merchant's own numbers (null = the company's) */
export async function setMerchantRules({ tenantId, clientId, userId = null, tries, hubDays }) {
  await ensureTriesSchema();
  const [c] = await query('SELECT id, max_tries, hub_days FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new TriesError(404, 'NOT_FOUND', 'Merchant not found');
  const read = (v, r, code) => {
    if (v === null || v === '' || v === undefined) return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < r.min || n > r.max) throw new TriesError(400, code, `A whole number from ${r.min} to ${r.max}`, { min: r.min, max: r.max });
    return n;
  };
  const next = {
    tries: tries === undefined ? (c.max_tries != null ? Number(c.max_tries) : null) : read(tries, TRIES, 'BAD_TRIES'),
    hub_days: hubDays === undefined ? (c.hub_days != null ? Number(c.hub_days) : null) : read(hubDays, DAYS, 'BAD_DAYS'),
  };
  const before = { tries: c.max_tries != null ? Number(c.max_tries) : null, hub_days: c.hub_days != null ? Number(c.hub_days) : null };
  if (before.tries !== next.tries || before.hub_days !== next.hub_days) {
    await execute('UPDATE clients SET max_tries = ?, hub_days = ? WHERE id = ? AND tenant_id = ?', [next.tries, next.hub_days, c.id, tenantId]);
    await logAudit({ tenantId, userId, action: 'client.delivery_rules', entityType: 'client', entityId: c.id, oldValue: before, newValue: next });
  }
  return merchantRules(tenantId, c.id);
}

/**
 * The tries of some orders, by id. For a failed order: state to_return (reason tries or hub_days), used_up (its tries ran out
 * before the rules started: the team decides) or can_retry (tries_left, days_left). For an order on its way again after a
 * failure: on_try (try n of allowed, last_try when it is the last). Orders without a failure, delivered or closed, and
 * customer return orders get nothing.
 */
export async function tryStates(tenantId, orders, { nowMs = Date.now() } = {}) {
  const list = (orders || []).filter(o => o && o.id && o.order_type !== 'return' && !['delivered', 'returned', 'cancelled'].includes(o.status));
  const out = new Map();
  if (!list.length) return out;
  const co = await companyRules(tenantId);
  const ids = list.map(o => Number(o.id));
  const clientIds = [...new Set(list.map(o => o.client_id).filter(Boolean))];
  const [logs, extras, clients] = await Promise.all([
    query(`SELECT order_id, COUNT(*) AS n, MAX(created_at) AS last FROM order_status_logs WHERE order_id IN (?) AND status = 'failed' GROUP BY order_id`, [ids]),
    query('SELECT order_id, extra, notified_reason, clock_from FROM order_tries WHERE tenant_id = ? AND order_id IN (?)', [tenantId, ids]),
    clientIds.length ? query('SELECT id, max_tries, hub_days FROM clients WHERE tenant_id = ? AND id IN (?)', [tenantId, clientIds]) : [],
  ]);
  const logBy = new Map(logs.map(l => [Number(l.order_id), l]));
  const extraBy = new Map(extras.map(e => [Number(e.order_id), e]));
  const clientBy = new Map(clients.map(c => [c.id, c]));
  const today = dayKey(localDate(co.tz, nowMs));
  const dayOf = (ms) => dayKey(localDate(co.tz, ms));
  const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  for (const o of list) {
    const l = logBy.get(Number(o.id));
    const tries = Number(l?.n) || 0;
    if (!tries) continue;
    const c = clientBy.get(o.client_id);
    const ot = extraBy.get(Number(o.id));
    const extra = Number(ot?.extra) || 0;
    const restarted = utcMs(ot?.clock_from) || 0;
    const base = c?.max_tries != null ? Number(c.max_tries) : co.tries;
    const hubDays = c?.hub_days != null ? Number(c.hub_days) : co.hub_days;
    const allowed = base + extra;
    const last = utcMs(l.last);
    if (o.status !== 'failed') {
      out.set(Number(o.id), { state: 'on_try', try_no: tries + 1, allowed, last_try: tries + 1 >= allowed, extra });
      continue;
    }
    const s = { tries, allowed, extra, hub_days: hubDays, last_try_at: iso(last) };
    if (tries >= allowed) {
      out.set(Number(o.id), last < co.from ? { ...s, state: 'used_up' } : { ...s, state: 'to_return', reason: 'tries' });
      continue;
    }
    const clockDay = dayOf(Math.max(last, co.from, restarted));
    const kept = daysBetween(clockDay, today);
    if (kept >= hubDays) out.set(Number(o.id), { ...s, state: 'to_return', reason: 'hub_days', days_kept: kept });
    else out.set(Number(o.id), { ...s, state: 'can_retry', tries_left: allowed - tries, days_left: hubDays - kept });
  }
  return out;
}

/** One order's state (or null) */
export async function tryState(tenantId, orderId) {
  const [o] = await query('SELECT id, status, order_type, client_id FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
  if (!o) return null;
  return (await tryStates(tenantId, [o])).get(Number(o.id)) || null;
}

/** Back to Confirmed for another try: refused when the order is to return */
export async function assertCanRetry(tenantId, orderId) {
  const s = await tryState(tenantId, orderId);
  if (s?.state === 'to_return') {
    throw new TriesError(409, 'TRIES_USED_UP', s.reason === 'hub_days'
      ? `This order was kept ${s.days_kept} days after its last try, so it goes back to the merchant. An admin can allow one more try.`
      : `This order used its ${s.allowed} tries, so it goes back to the merchant. An admin can allow one more try.`, { reason: s.reason });
  }
}

/** Admins: one more try for an order to return (or whose tries ran out before the rules) */
export async function allowOneMore({ tenantId, orderId, userId = null }) {
  const s = await tryState(tenantId, orderId);
  if (!s || !['to_return', 'used_up'].includes(s.state)) throw new TriesError(409, 'NOT_TO_RETURN', 'This order isn’t waiting to go back');
  // Tries used up: allowed becomes one more than the tries made. Kept too long: the days start again from now. Either way
  // the merchant can be told again later.
  const extra = s.reason === 'hub_days' ? s.extra : s.tries + 1 - (s.allowed - s.extra);
  await execute(
    `INSERT INTO order_tries (order_id, tenant_id, extra, notified_reason, notified_at, clock_from) VALUES (?, ?, ?, NULL, NULL, UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE extra = VALUES(extra), notified_reason = NULL, notified_at = NULL, clock_from = UTC_TIMESTAMP()`, [orderId, tenantId, extra]);
  await logAudit({ tenantId, userId, action: 'order.extra_try', entityType: 'order', entityId: Number(orderId),
    oldValue: { state: s.state, reason: s.reason || null, tries: s.tries, allowed: s.allowed }, newValue: { allowed: s.reason === 'hub_days' ? s.allowed : s.tries + 1, days_from: 'now' } });
  return tryState(tenantId, orderId);
}

/** Marks that the merchant was told about this order; false when they already were (one more try clears it) */
async function markTold(tenantId, orderId, reason) {
  await execute('INSERT IGNORE INTO order_tries (order_id, tenant_id) VALUES (?, ?)', [orderId, tenantId]);
  const r = await execute('UPDATE order_tries SET notified_reason = ?, notified_at = UTC_TIMESTAMP() WHERE order_id = ? AND tenant_id = ? AND notified_at IS NULL',
    [reason, orderId, tenantId]);
  return r.affectedRows > 0;
}

/**
 * The merchant's failed delivery email: when this failure used up the tries, the line to add (once per order).
 * Returns { note } or null.
 */
export async function lastTryNote(tenantId, orderId) {
  const s = await tryState(tenantId, orderId);
  if (s?.state !== 'to_return' || s.reason !== 'tries') return null;
  if (!(await markTold(tenantId, orderId, 'tries'))) return null;
  return { note: `That was the last of its ${s.allowed} tries, so it is coming back to you.` };
}

/**
 * The hourly job (D139): failed orders kept longer than the days become To return; each merchant is told once.
 * `send(order, state)` sends the email (lib/notify.js); returns how many were told.
 */
let running = false;
export async function runHubDays(send, { nowMs = Date.now(), tenantId = null } = {}) {
  if (running) return { told: 0 };
  running = true;
  let told = 0;
  try {
    await ensureTriesSchema();
    const rows = await query(
      `SELECT o.id, o.tenant_id, o.status, o.order_type, o.client_id FROM orders o
       LEFT JOIN order_tries ot ON ot.order_id = o.id
       WHERE o.status = 'failed' AND COALESCE(o.order_type, 'standard') <> 'return' AND o.client_id IS NOT NULL
         AND ot.notified_at IS NULL${tenantId ? ' AND o.tenant_id = ?' : ''}
       ORDER BY o.tenant_id, o.id LIMIT 2000`, tenantId ? [tenantId] : []);
    const byTenant = new Map();
    for (const r of rows) { if (!byTenant.has(r.tenant_id)) byTenant.set(r.tenant_id, []); byTenant.get(r.tenant_id).push(r); }
    for (const [tid, orders] of byTenant) {
      const states = await tryStates(tid, orders, { nowMs });
      for (const o of orders) {
        const s = states.get(Number(o.id));
        if (s?.state !== 'to_return' || s.reason !== 'hub_days') continue;
        if (!(await markTold(tid, o.id, 'hub_days'))) continue;
        try { await send?.(tid, o.id, s); } catch (e) { console.error(`[DeliveryTries] notice ${o.id}:`, e.message); }
        told++;
      }
    }
  } finally { running = false; }
  return { told };
}

let job = null;
export function startDeliveryTries(send) {
  if (job) return;
  job = cron.schedule('9 * * * *', () => { runHubDays(send).catch(err => console.error('[DeliveryTries] run:', err.message)); });
  setTimeout(() => { runHubDays(send).catch(err => console.error('[DeliveryTries] first run:', err.message)); }, 105000);
}
