/**
 * merchant-performance.js: a merchant's Performance tab and their delivery promise (release 1.8f-d;
 * docs/release-1.8f-2026-11/DESIGN-d.md R2, R4, R6, R7, R9 to R21; D159, D161, D170 to D173 as recommended; Figma Merchants
 * M8 229:1268). The pure rules live in promise-rules.js.
 *
 *  - The promise that applies: the merchant's own (clients.promise, added here), else the company's (settings
 *    delivery_promise), else none. Only admins change a merchant's own (PUT /clients/:id/promise), each real change audited
 *    as client.promise; the company's and the on time aim (settings goal_on_time) through PUT /api/settings, checked before
 *    any write and audited as settings.delivery_promise. The promise never reaches the merchant portal.
 *  - Measured orders: this merchant's, not cancelled, not customer return trips, not imported history. On time over
 *    delivered orders created in the last 30 company days; the last 8 full Monday to Sunday weeks and this week so far;
 *    why the late ones were late (recorded reasons only) and one tip; open orders past their due day.
 *  - Delivered first try (one helper, also the Overview's) and Came back (the Merchants list's own rule, for one merchant).
 *  - Reads only SELECT and fail closed: a column they need that can't be ensured answers 503 NOT_READY. No new table, index,
 *    orders column or ENUM; nothing backfilled or deleted. A bad or empty company zone is UTC.
 * Never imports merchant-profile.js or merchant-health.js (merchant-profile.js imports this file).
 */
import pool, { query } from './database.js';
import { logAudit } from './audit.js';
import {
  PerformanceError, LATE_KEYS, REASON_KEYS, MIN_WEEK, safeZone, cleanPromise, parsePromise, cleanGoal, readGoal, pct, belowGoal,
  makeCalendar, dueDay, weekMondays, lateReason, pickTip, addDays, localDay, planZone,
} from './promise-rules.js';
import { ensureOrderSourceColumns } from './order-source.js';
import { ensureOutForDeliveryStatus } from './order-status.js';
import { ensureWarehouseSchema } from './warehouses.js';

export { PerformanceError } from './promise-rules.js';

/** An order whose delivery failed at least once (a 'failed' status log); the Overview reads it too */
export const FAILED_BEFORE = "EXISTS (SELECT 1 FROM order_status_logs l WHERE l.order_id = o.id AND l.status = 'failed')";
const NOT_RETURN = "COALESCE(o.order_type, 'standard') <> 'return'";
const NOT_IMPORTED = "COALESCE(o.created_via, '') <> 'import_history'";
// The profile's open statuses (MerchantProfile.jsx OPEN)
const OPEN = ['pending', 'confirmed', 'pickup_assigned', 'assigned', 'accepted', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
const CHUNK = 1000;

const notReady = () => new PerformanceError(503, 'NOT_READY', 'This isn’t ready yet. Try again in a minute.');
const notFound = () => new PerformanceError(404, 'NOT_FOUND', 'Merchant not found');
/** A merchant id from the address: digits only, else 0 (answered as not found) */
const toId = (v) => {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
  if (!/^\d{1,10}$/.test(s)) return 0;
  const n = Number(s);
  return n > 0 && n <= 2147483647 ? n : 0;
};
/** Epoch ms from UNIX_TIMESTAMP, or null */
const ms = (ts) => {
  if (ts == null) return null;
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : null;
};
const chunks = (ids) => {
  const out = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(ids.slice(i, i + CHUNK));
  return out;
};

/* ── Schema ─────────────────────────────────────────────────────── */

let columnReady = null;
/**
 * clients.promise (the merchant's own promise as JSON text; NULL = the company's), once at startup and again on first use.
 * The ALTER runs on a connection of its own that waits at most 5 s for the table's lock, so a long open transaction never
 * makes every clients query queue behind it: it fails, the reads answer 503 NOT_READY and the next request tries again.
 */
export function ensurePromiseColumn() {
  columnReady ||= (async () => {
    const cols = new Set((await query('SHOW COLUMNS FROM clients')).map(c => c.Field));
    if (!cols.has('promise')) {
      const conn = await pool.getConnection();
      try {
        await conn.query('SET SESSION lock_wait_timeout = 5');
        await conn.query('ALTER TABLE clients ADD COLUMN `promise` VARCHAR(40) NULL DEFAULT NULL')
          .catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; });
      } finally {
        // Back to the server's wait before the connection returns to the pool; one that can't be reset is closed
        await conn.query('SET SESSION lock_wait_timeout = DEFAULT').then(() => conn.release(), () => conn.destroy());
      }
    }
    return true;
  })().catch((e) => { columnReady = null; throw e; });
  return columnReady;
}
async function needColumn() {
  try { await ensurePromiseColumn(); } catch (e) {
    console.error('[MerchantPerformance] column:', e.message);
    throw notReady();
  }
}

/* ── The promise ────────────────────────────────────────────────── */

async function loadMerchant(tenantId, id) {
  try {
    const [c] = await query('SELECT id, company_name, full_name, `promise` FROM clients WHERE id = ? AND tenant_id = ?', [id, tenantId]);
    return c || null;
  } catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR') { columnReady = null; throw notReady(); } // the column went away: ensure it again
    throw e;
  }
}

/** The stored aim for the audit: the number stored, else null */
const storedGoal = (raw) => {
  const s = raw == null ? '' : String(raw).trim();
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : null;
};
async function companySettings(tenantId) {
  const rows = await query("SELECT `key`, `value` FROM settings WHERE tenant_id = ? AND `key` IN ('delivery_promise', 'goal_on_time')", [tenantId]);
  const get = (k) => rows.find(r => r.key === k)?.value;
  return { promise: parsePromise(get('delivery_promise')), goal: readGoal(get('goal_on_time')), storedGoal: storedGoal(get('goal_on_time')) };
}

function stateOf(c, co) {
  const own = parsePromise(c.promise);
  const company = co.promise;
  const promise = own ? { ...own, source: 'merchant' } : company ? { ...company, source: 'company' } : null;
  return { promise, own, company, goal: co.goal };
}

/** The promise that applies to a merchant, theirs, the company's and the aim -> { promise, own, company, goal } (404 NOT_FOUND) */
export async function promiseState(tenantId, clientId) {
  const id = toId(clientId);
  if (!id) throw notFound();
  await needColumn();
  const [c, co] = await Promise.all([loadMerchant(tenantId, id), companySettings(tenantId)]);
  if (!c) throw notFound();
  return stateOf(c, co);
}

/**
 * A merchant's own promise ({ kind, by }, its JSON text, or null for the company's). Checks: 400 BAD_PROMISE, then 503
 * NOT_READY, then 404 NOT_FOUND; nothing is written on any of them. One transaction: the old value read under a row lock,
 * the column written only when its text changes, and one client.promise audit row only when the promise really changed
 * (an unreadable old value counts as null), so changes made together each audit what they really replaced.
 */
export async function setMerchantPromise({ tenantId, clientId, userId = null, promise }) {
  if (promise === undefined) throw new PerformanceError(400, 'BAD_PROMISE', 'Choose same day or next day and a time written as HH:MM');
  const next = cleanPromise(promise);
  await needColumn();
  const id = toId(clientId);
  if (!id) throw notFound();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[c]] = await conn.query('SELECT id, `promise` FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [id, tenantId])
      .catch((e) => { if (e.code === 'ER_BAD_FIELD_ERROR') { columnReady = null; throw notReady(); } throw e; });
    if (!c) throw notFound();
    const before = parsePromise(c.promise);
    const after = next ? JSON.parse(next) : null;
    const stored = c.promise == null ? null : String(c.promise);
    if (stored !== next) await conn.query('UPDATE clients SET `promise` = ? WHERE id = ? AND tenant_id = ?', [next, id, tenantId]);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await conn.query(
        `INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, old_value, new_value)
         VALUES (?, ?, 'client.promise', 'client', ?, ?, ?)`,
        [tenantId, userId || null, id, JSON.stringify({ promise: before }), JSON.stringify({ promise: after })]);
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  return promiseState(tenantId, id);
}

/**
 * PUT /api/settings: the company promise (delivery_promise) and the on time aim (goal_on_time), checked before any write.
 * Normalises them in `settings` in place (the promise as { kind, by } or null, stored as json; the aim as a number, or ''
 * when cleared). Throws PerformanceError 400 BAD_PROMISE or BAD_GOAL with `field`. Returns { audit(userId) } when either
 * really changes (one settings.delivery_promise row, old and new { promise, goal }), else null.
 */
export async function companyPromiseChange(tenantId, settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const sent = (k) => Object.prototype.hasOwnProperty.call(settings, k) && settings[k] !== undefined;
  const hasPromise = sent('delivery_promise');
  const hasGoal = sent('goal_on_time');
  if (!hasPromise && !hasGoal) return null;
  let promiseText;
  let goal;
  if (hasPromise) {
    try { promiseText = cleanPromise(settings.delivery_promise); } catch (e) { if (e instanceof PerformanceError) e.field = 'delivery_promise'; throw e; }
  }
  if (hasGoal) {
    try { goal = cleanGoal(settings.goal_on_time); } catch (e) { if (e instanceof PerformanceError) e.field = 'goal_on_time'; throw e; }
  }
  const nextPromise = promiseText ? JSON.parse(promiseText) : null;
  if (hasPromise) settings.delivery_promise = nextPromise;
  if (hasGoal) settings.goal_on_time = goal;
  const co = await companySettings(tenantId);
  const before = { promise: co.promise, goal: co.storedGoal };
  const after = { promise: hasPromise ? nextPromise : before.promise, goal: hasGoal ? (goal === '' ? null : goal) : before.goal };
  if (JSON.stringify(before) === JSON.stringify(after)) return null;
  return {
    audit: (userId) => logAudit({ tenantId, userId, action: 'settings.delivery_promise', entityType: 'tenant', entityId: tenantId,
      oldValue: before, newValue: after }),
  };
}

/* ── First try and came back ────────────────────────────────────── */

/**
 * Delivered first try (R12): delivered with no 'failed' log over delivered + failed + returned, of this merchant's orders
 * created since `sinceSec`, without cancelled, customer return trips and imported history. strict (the Performance tab):
 * 503 NOT_READY when created_via can't be ensured; else (the Overview) the import filter is left out then.
 */
export async function firstTryNumbers(tenantId, clientId, { sinceSec, strict = false } = {}) {
  const bySource = await ensureOrderSourceColumns();
  if (!bySource && strict) throw notReady();
  const [r] = await query(
    `SELECT COALESCE(SUM(o.status = 'delivered' AND NOT ${FAILED_BEFORE}), 0) AS first_try,
            COALESCE(SUM(o.status IN ('delivered', 'failed', 'returned')), 0) AS finished
     FROM orders o
     WHERE o.tenant_id = ? AND o.client_id = ? AND o.status <> 'cancelled' AND o.created_at >= FROM_UNIXTIME(?)
       AND ${NOT_RETURN}${bySource ? ` AND ${NOT_IMPORTED}` : ''}`,
    [tenantId, clientId, sinceSec]);
  const firstTry = Number(r?.first_try) || 0;
  const finished = Number(r?.finished) || 0;
  return { pct: pct(firstTry, finished), first_try: firstTry, finished };
}

/** Came back (R13): returned over non cancelled orders created in the last 30 days, every order type (the list's rule) */
export async function cameBackNumbers(tenantId, clientId) {
  const [r] = await query(
    `SELECT COUNT(*) AS orders, COALESCE(SUM(status = 'returned'), 0) AS returned FROM orders
     WHERE tenant_id = ? AND client_id = ? AND status <> 'cancelled' AND created_at >= NOW() - INTERVAL 30 DAY`,
    [tenantId, clientId]);
  const orders = Number(r?.orders) || 0;
  const returned = Number(r?.returned) || 0;
  return { pct: pct(returned, orders), returned, orders };
}

/* ── The reads behind the tab ───────────────────────────────────── */

/** Delivered and open orders of the merchant created since `sinceSec` (R9, R20.2), one row each */
function measuredOrders(tenantId, clientId, sinceSec) {
  return query(
    `SELECT o.id, o.status, UNIX_TIMESTAMP(o.created_at) AS created_ts, UNIX_TIMESTAMP(o.delivered_at) AS delivered_ts,
            UNIX_TIMESTAMP(o.picked_up_at) AS picked_ts, UNIX_TIMESTAMP(o.out_for_delivery_at) AS out_ts,
            UNIX_TIMESTAMP(o.warehouse_at) AS warehouse_ts,
            DATE_FORMAT(o.scheduled_at, '%Y-%m-%d') AS when_day, DATE_FORMAT(o.delivery_date, '%Y-%m-%d') AS run_day,
            o.failure_reason, z.estimated_minutes AS est_min
     FROM orders o LEFT JOIN zones z ON z.id = o.zone_id AND z.tenant_id = o.tenant_id
     WHERE o.tenant_id = ? AND o.client_id = ? AND o.created_at >= FROM_UNIXTIME(?)
       AND o.status IN (?) AND ${NOT_RETURN} AND ${NOT_IMPORTED}`,
    [tenantId, clientId, sinceSec, ['delivered', ...OPEN]]);
}

/**
 * When each order's run sheet day was picked: the first 'Assigned to driver: … (<run day>)' log (both manual paths write the
 * day they set, routes/orders.js and routes/dispatch.js), by order -> ms. orders: [{ id, run }] of this merchant's own rows
 */
async function runDayPicks(orders) {
  const runOf = new Map(orders.map(o => [o.id, o.run]));
  const out = new Map();
  for (const part of chunks([...runOf.keys()])) {
    const rows = await query(
      `SELECT order_id, note, UNIX_TIMESTAMP(created_at) AS ts FROM order_status_logs
       WHERE order_id IN (?) AND note LIKE 'Assigned to driver:%' ORDER BY created_at, id`, [part]);
    for (const r of rows) {
      const k = Number(r.order_id);
      if (out.has(k) || !String(r.note || '').includes(`(${runOf.get(k)})`)) continue;
      const at = ms(r.ts);
      if (at != null) out.set(k, at);
    }
  }
  return out;
}

/** The latest assignment instant of each order (ids from this merchant's own rows) */
async function latestAssignments(ids) {
  const out = new Map();
  for (const part of chunks(ids)) {
    const rows = await query('SELECT order_id, UNIX_TIMESTAMP(MAX(assigned_at)) AS ts FROM order_assignments WHERE order_id IN (?) GROUP BY order_id', [part]);
    for (const r of rows) out.set(Number(r.order_id), ms(r.ts));
  }
  return out;
}

/** The late orders' failed, hub and out logs and failed pickup notes, oldest first, by order */
async function lateLogs(ids) {
  const out = new Map();
  for (const part of chunks(ids)) {
    const rows = await query(
      `SELECT id, order_id, status, note, warehouse_id, UNIX_TIMESTAMP(created_at) AS ts FROM order_status_logs
       WHERE order_id IN (?) AND (status IN ('failed', 'in_transit', 'out_for_delivery') OR note LIKE 'Pickup failed:%')
       ORDER BY created_at, id`, [part]);
    for (const r of rows) {
      const k = Number(r.order_id);
      if (!out.has(k)) out.set(k, []);
      out.get(k).push({ status: r.status, note: r.note, warehouse_id: r.warehouse_id == null ? null : Number(r.warehouse_id), ms: ms(r.ts) });
    }
  }
  return out;
}

/** When the late orders' pickups failed (pickup_requests, this company's rows), by order */
async function failedPickups(tenantId, ids) {
  const out = new Map();
  for (const part of chunks(ids)) {
    const rows = await query(
      `SELECT order_id, UNIX_TIMESTAMP(failed_at) AS ts FROM pickup_requests
       WHERE tenant_id = ? AND order_id IN (?) AND status = 'failed' AND failed_at IS NOT NULL`, [tenantId, part])
      .catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; });
    for (const r of rows) {
      const k = Number(r.order_id);
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(ms(r.ts));
    }
  }
  return out;
}

/**
 * The Performance tab (6.1): the cards, the weeks, why late, the tip and open orders past their due day, measured against
 * the promise that applies. With no promise: promise, cards.on_time, weeks, late and overdue_open are null. Null when the
 * merchant isn't this company's (or the id isn't a number). 503 NOT_READY when a column it needs can't be ensured.
 */
export async function merchantPerformance(tenantId, clientId, { canEdit = false, nowMs = Date.now() } = {}) {
  const id = toId(clientId);
  if (!id) return null;
  await needColumn();
  const ready = await Promise.all([ensureOrderSourceColumns(), ensureOutForDeliveryStatus(), ensureWarehouseSchema()])
    .catch((e) => { console.error('[MerchantPerformance] order columns:', e.message); return [false]; });
  if (ready.some(ok => ok !== true)) throw notReady();

  const [c, [t], co] = await Promise.all([
    loadMerchant(tenantId, id),
    query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]),
    companySettings(tenantId),
  ]);
  if (!c) return null;
  const tz = safeZone(t?.timezone);
  const runTz = planZone(t?.timezone); // the zone the run sheet days were written in (order-status.js planDay)
  const today = localDay(tz, nowMs);
  const from = addDays(today, -29); // 30 company days with today
  const mondays = weekMondays(today);
  const state = stateOf(c, co);
  const { promise, goal } = state;
  const cal = makeCalendar(tz, mondays[0], addDays(today, 1), promise?.by || null);
  const windowStart = cal.midnight(from);

  const [firstTry, cameBack, rows] = await Promise.all([
    firstTryNumbers(tenantId, id, { sinceSec: Math.floor(windowStart / 1000), strict: true }),
    cameBackNumbers(tenantId, id),
    promise ? measuredOrders(tenantId, id, Math.floor(cal.starts[0] / 1000)) : null,
  ]);
  const out = {
    merchant: { id: Number(c.id), name: c.company_name || c.full_name || null },
    timezone: tz,
    today,
    window: { from, to: today },
    promise,
    own_promise: state.own,
    company_promise: state.company,
    goal,
    can_edit_promise: !!canEdit,
    cards: { on_time: null, first_try: firstTry, came_back: cameBack },
    weeks: null,
    late: null,
    overdue_open: null,
  };
  if (!promise) return out; // nothing is worked out from a guessed promise (R19)

  // The due day of each order; a run sheet day later than the promise day counts only when it was picked ahead: by the
  // first assignment log naming that day, made by the end of the promise day; without one, by the latest assignment
  const orders = [];
  for (const r of rows) {
    const created = ms(r.created_ts);
    if (created == null) continue;
    const o = {
      id: Number(r.id), status: r.status, created, delivered: ms(r.delivered_ts), picked: ms(r.picked_ts), out: ms(r.out_ts),
      warehouseAt: ms(r.warehouse_ts), when: r.when_day || null, run: r.run_day || null, failureReason: r.failure_reason,
      estMin: r.est_min == null ? null : Number(r.est_min),
    };
    o.due = dueDay(o, promise, cal);
    orders.push(o);
  }
  const runLater = orders.filter(o => o.due.runLater);
  if (runLater.length) {
    const picks = await runDayPicks(runLater);
    const rest = runLater.filter(o => !picks.has(o.id)).map(o => o.id);
    const assigned = rest.length ? await latestAssignments(rest) : new Map();
    for (const o of runLater) {
      o.named = picks.has(o.id);
      o.assigned = (o.named ? picks.get(o.id) : assigned.get(o.id)) ?? null;
      if (o.assigned == null) continue;
      o.assignedDay = localDay(runTz, o.assigned);
      o.due = dueDay(o, promise, cal);
    }
  }

  // On time (R11) for the card and the weeks (R14); open orders past their due day (R18)
  const weeks = mondays.map(monday => ({ monday, delivered: 0, on_time: 0 }));
  let delivered = 0;
  let onTime = 0;
  let overdue = 0;
  const late = [];
  for (const o of orders) {
    if (o.status !== 'delivered') {
      if (o.due.dueEnd <= nowMs) overdue++;
      continue;
    }
    if (o.delivered == null) continue; // counts in first try, not in on time
    const ok = o.delivered < o.due.dueEnd;
    const day = cal.index(o.created);
    const w = day >= 0 ? Math.floor(day / 7) : -1;
    if (w >= 0 && w < weeks.length) {
      weeks[w].delivered++;
      if (ok) weeks[w].on_time++;
    }
    if (o.created >= windowStart) {
      delivered++;
      if (ok) onTime++;
      else late.push(o);
    }
  }
  const onTimePct = pct(onTime, delivered);
  out.cards.on_time = { pct: onTimePct, on_time: onTime, delivered, below_goal: belowGoal(onTimePct, goal) };
  out.weeks = weeks.map((w, i) => {
    const enough = w.delivered >= MIN_WEEK;
    const p = enough ? pct(w.on_time, w.delivered) : null;
    return { monday: w.monday, delivered: w.delivered, on_time: w.on_time, pct: p, enough, below_goal: belowGoal(p, goal), current: i === weeks.length - 1 };
  });
  out.overdue_open = overdue;

  // Why late (R15, R16): one reason each, first match wins
  const ids = late.map(o => o.id);
  const [logs, pickups] = ids.length ? await Promise.all([lateLogs(ids), failedPickups(tenantId, ids)]) : [new Map(), new Map()];
  const counts = new Map();
  const reasons = new Map();
  for (const o of late) {
    const r = lateReason(o, { logs: logs.get(o.id) || [], pickupFails: pickups.get(o.id) || [] }, o.due.dueEnd);
    counts.set(r.key, (counts.get(r.key) || 0) + 1);
    if (r.key === 'first_try') reasons.set(r.reason ?? null, (reasons.get(r.reason ?? null) || 0) + 1);
  }
  // By count, ties in the order of the kinds (and of the reason keys, no reason given last); sort is stable
  const byReason = [...REASON_KEYS, null].filter(k => reasons.get(k)).map(k => ({ reason: k, n: reasons.get(k) }))
    .sort((a, b) => b.n - a.n);
  const kinds = LATE_KEYS.filter(k => counts.get(k)).map(k => (k === 'first_try' ? { key: k, n: counts.get(k), by_reason: byReason } : { key: k, n: counts.get(k) }))
    .sort((a, b) => b.n - a.n);
  out.late = { total: late.length, reasons: kinds, tip: pickTip(kinds, byReason) };
  return out;
}
