/**
 * driver-pay.js: Cashflow › Driver pay, the week (release 2.1f-a; docs/simplify-2026-11/DRIVERPAY.md D108 to D117,
 * approved Nov 11; Figma "Simplify · Cashflow" C7 188:1497).
 *
 *  - D108: pay goes by the week, Monday to Sunday on the company's calendar, paid on the company's pay day (settings key
 *    driver_pay_day, 0 = Sunday … 6 = Saturday; Sunday, the week's last day, until set). A week can be closed from its
 *    pay day on. The page opens on the latest week whose pay day has come.
 *  - D109: a week's row and its closing take what is open and dated in or before the week (lib/driver-settlements.js
 *    openItems with until/untilDay): earnings, bonuses, expenses the driver paid, credits, shorts, fines, advances and
 *    what was carried from the last closing. The COD the driver holds stays with Driver cash unless the admin takes it.
 *  - D117: earnings from before closings started (Nov 2) are shown on the driver's row and closing, and paid only when
 *    the admin includes them, or marked paid outside the system.
 * Each row: jobs (deliveries and pickups), earned, what was added and taken (with their kinds), to pay or owed, the cash
 * held, and the week's closing once made.
 * Release 2.1f-b (D111 to D114): the rules add a rate per km for each vehicle type and a weekly bonus; each line shows the
 * rule it was paid by; the Expense claims card counts the claims waiting for an admin; Advances still owed is what is
 * left of every advance (a repay plan takes a part each week).
 */
import { query, execute } from './database.js';
import { ensureDriverSettlementSchema, openItems, closeDriver, pendingClaims, ruleOf as earningRule, SettlementError } from './driver-settlements.js';
import { getFinancialConfig } from './financial.js';
import { validTimeZone, localDate, localMidnight, dayKey } from './report-period.js';
import { codCashSql, CASH_PAID_SQL } from './cod-cash.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const PAY_DAY_KEY = 'driver_pay_day';
/**
 * When a driver's pay is settled (owner, Nov 21 2026: "make it a setting, the system won't be right if a customer
 * wants it weekly or daily or deducted at the hand in"). Settings › Cashflow rules › the drivers' money.
 *   weekly       Monday to Sunday, paid on the company's pay day (what every company had until now)
 *   daily        one day at a time, closable from the end of that day
 *   on_handover  settled while the cash is handed in (lib/driver-cash.js); the page still shows a day at a time,
 *                so an admin can see and close anything the hand in left open
 * Each one closes through the same closeDriver, so there is no second money path.
 */
const CYCLE_KEY = 'driver_pay_cycle';
export const PAY_CYCLES = ['weekly', 'daily', 'on_handover'];
const CUTOVER = '2026-11-02-driver-closings';
const JOB_TYPES = ['delivery', 'pickup'];
const ADDED_EARNINGS = ['bonus', 'incentive', 'extra', 'tip'];

const addDays = (day, n) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const weekStart = (day) => { const [y, m, d] = day.split('-').map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return addDays(day, -((wd + 6) % 7)); };
const startSec = (tz, day) => { const [y, m, d] = day.split('-').map(Number); return Math.floor(localMidnight(tz, y, m - 1, d) / 1000); };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (v) => DAY_RE.test(String(v || '')) && addDays(String(v), 0) === String(v);
const MAX_RANGE_DAYS = 366;

async function companyOf(tenantId) {
  const [t] = await query('SELECT name, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = t?.timezone && validTimeZone(t.timezone) === t.timezone ? t.timezone : 'UTC';
  return { name: t?.name || '', currency: t?.currency || '', tz };
}

/** How this company settles driver pay; weekly until it sets one, so nothing changes for anybody by itself */
export async function payCycleOf(tenantId) {
  const [row] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, CYCLE_KEY]).catch(() => []);
  const v = String(row?.value ?? '').replace(/"/g, '').trim();
  return PAY_CYCLES.includes(v) ? v : 'weekly';
}

/** The pay day: 0 (Sunday) to 6 (Saturday); Sunday until the company sets one */
export async function payDayOf(tenantId) {
  const [row] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, PAY_DAY_KEY]).catch(() => []);
  const n = parseInt(row?.value, 10);
  return Number.isInteger(n) && n >= 0 && n <= 6 ? n : 0;
}

/** The week a day falls in: Monday to Sunday, its pay day (the first pay day weekday on or after its Sunday) */
export function weekOf(day, payDay) {
  const from = weekStart(day);
  const to = addDays(from, 6); // a Sunday
  return { from, to, pay_day: addDays(to, (payDay + 7) % 7) };
}

/** The week the page opens on: this week from its pay day on, else last week */
export function defaultWeek(today, payDay) {
  const now = weekOf(today, payDay);
  return today >= now.pay_day ? now : weekOf(addDays(now.from, -1), payDay);
}

/**
 * Any dates (Nov 18 2026, owner: "driver pay with any date from and to, not only weekly"): from and to, company days,
 * instead of a week. It pays the same way (everything open dated in or before it) and can be closed once its last day
 * has come. A period never takes days another closing of the driver already took (closeWeek checks).
 */
export function rangeOf(from, to) {
  if (from == null && to == null) return null;
  const f = String(from || ''), t = String(to || '');
  if (!realDay(f) || !realDay(t) || f > t) throw new SettlementError(400, 'BAD_RANGE', 'Choose a From day on or before the To day');
  if (addDays(f, MAX_RANGE_DAYS) < t) throw new SettlementError(400, 'RANGE_TOO_LONG', 'Choose a period of a year or less');
  return { from: f, to: t };
}

async function resolveWeek(tenantId, week, nowMs, range = null) {
  const { tz, currency, name } = await companyOf(tenantId);
  const today = dayKey(localDate(tz, nowMs));
  const [payDay, cycle] = await Promise.all([payDayOf(tenantId), payCycleOf(tenantId)]);
  const of = (w) => ({ tz, currency, company: name, today, payDay, cycle, week: w });
  if (range) {
    const { from, to } = range;
    return of({ from, to, pay_day: to, until: startSec(tz, addDays(to, 1)), can_close: today >= to, current: today >= from && today <= to, custom: true });
  }
  // A day at a time when the company settles daily or at the hand in: the same period machinery, one day wide
  if (cycle !== 'weekly') {
    const d = week && DAY_RE.test(String(week)) ? String(week) : today;
    return of({ from: d, to: d, pay_day: d, until: startSec(tz, addDays(d, 1)), can_close: today >= d, current: d === today, daily: true });
  }
  const w = week && DAY_RE.test(String(week)) ? weekOf(String(week), payDay) : defaultWeek(today, payDay);
  return of({ ...w, until: startSec(tz, addDays(w.to, 1)), can_close: today >= w.pay_day, current: today >= w.from && today <= w.to });
}

// The closing of the page's days: a week's by its last day (as before); a period's or a day's by both its days,
// so a day never answers to a week that happened to end on it
const closedOn = (w) => (w.custom || w.daily ? { sql: 'period_from = ? AND period_to = ?', params: [w.from, w.to] } : { sql: 'period_to = ?', params: [w.to] });

/** A closing of the driver that took some of these days (a period never takes days twice) */
async function overlapOf(tenantId, driverId, w) {
  const [o] = await query(
    `SELECT id, DATE_FORMAT(period_from, '%Y-%m-%d') AS f, DATE_FORMAT(period_to, '%Y-%m-%d') AS t FROM driver_settlements
     WHERE tenant_id = ? AND driver_id = ? AND status = 'closed' AND period_from IS NOT NULL AND period_to IS NOT NULL AND period_from <= ? AND period_to >= ?
     ORDER BY period_to DESC, id DESC LIMIT 1`, [tenantId, driverId, w.to, w.from]);
  return o ? { id: o.id, number: `DS-${o.id}`, from: o.f, to: o.t, next_day: addDays(o.t, 1) } : null;
}

const scopeOf = (w, { takeCash = false, withEarlier = false } = {}) => ({ until: w.until, untilDay: w.to, withCash: !!takeCash, withEarlier: !!withEarlier });

/** What a driver's open items come to, in the page's words: jobs, earned, added and taken (each with its kind), net */
function summarise(items) {
  const earned = { jobs: 0, amount: 0 };
  const added = [];
  const taken = [];
  for (const e of items.earnings.rows) {
    const type = e.earning_type || 'delivery';
    const amt = round2(e.net_amount);
    // The order a bonus or fine was added for (release 2.1f-c): it is shown beside the amount
    const ord = e.order_number || null;
    if (JOB_TYPES.includes(type)) { earned.jobs += 1; earned.amount = round2(earned.amount + amt); }
    else if (type === 'penalty') taken.push({ kind: 'fine', amount: Math.abs(amt), note: e.notes || null, order_number: ord });
    else if (amt >= 0) added.push({ kind: ADDED_EARNINGS.includes(type) ? type : 'extra', amount: amt, note: e.notes || null, order_number: ord, rule: earningRule(e.rule) });
    else taken.push({ kind: 'fine', amount: Math.abs(amt), note: e.notes || null, order_number: ord });
  }
  for (const x of items.expenses.rows) added.push({ kind: 'expense', category: x.category, amount: round2(x.amount), note: x.notes || null, photo_url: x.photo_url || null });
  for (const a of items.adjustments.rows) {
    if (a.kind === 'credit') added.push({ kind: 'credit', amount: round2(a.amount), note: a.notes || null });
    else taken.push({ kind: a.kind === 'advance' ? 'advance' : /^Short at/i.test(a.notes || '') ? 'short' : 'deduction', amount: round2(a.amount), note: a.notes || null, ...(a.repay ? { repay: a.repay } : {}) });
  }
  if (items.carried > 0) taken.push({ kind: 'carried', amount: items.carried });
  else if (items.carried < 0) added.push({ kind: 'carried', amount: -items.carried });
  if (items.cod.total > 0) taken.push({ kind: 'cash', amount: items.cod.total, orders: items.cod.orders.length });
  const sum = (list) => round2(list.reduce((s, x) => s + x.amount, 0));
  const biggest = (list) => [...list].sort((a, b) => b.amount - a.amount)[0] || null;
  return {
    jobs: earned.jobs, earned: earned.amount,
    added: { total: sum(added), items: added, main: biggest(added) },
    taken: { total: sum(taken), items: taken, main: biggest(taken) },
    net: items.net, to_pay: round2(Math.max(0, -items.net)), owes: round2(Math.max(0, items.net)),
  };
}

const ruleOf = (d, cfg) => {
  if (d.pay_type && d.pay_rate != null) {
    return { type: d.pay_type, rate: round2(d.pay_rate), pickup: d.pay_pickup != null ? round2(d.pay_pickup) : round2(cfg.driverPickupEarning), own: true };
  }
  // Per km for the driver's vehicle when the company set a rate for it (D111)
  const km = d.vehicle_type ? cfg.driverKmRates?.[d.vehicle_type] : null;
  return km ? { type: 'km', rate: km, vehicle: d.vehicle_type, pickup: round2(cfg.driverPickupEarning), own: false }
    : { type: cfg.driverEarningType || 'fixed', rate: round2(cfg.driverEarningRate), pickup: round2(cfg.driverPickupEarning), own: false };
};

/** The company's pay rules for the chips and the rules dialog */
async function rulesOf(tenantId, payDay, cycle = 'weekly') {
  let cfg = {};
  try { cfg = await getFinancialConfig(tenantId); } catch { cfg = {}; }
  return {
    cfg,
    rules: { type: cfg.driverEarningType || 'fixed', rate: round2(cfg.driverEarningRate), pickup: round2(cfg.driverPickupEarning), cod_pct: round2(cfg.driverEarningCodPct), pay_day: payDay,
      cycle, km_rates: cfg.driverKmRates || {}, weekly_bonus: cfg.driverWeeklyBonus || null },
  };
}

/** The Driver pay tab (C7): the week, its cards, the pay rules and one row per driver with something in it */
export async function weekView(tenantId, { week = null, from = null, to = null, nowMs = Date.now() } = {}) {
  await ensureDriverSettlementSchema();
  const ctx = await resolveWeek(tenantId, week, nowMs, rangeOf(from, to));
  const shut = closedOn(ctx.week);
  const { cfg, rules } = await rulesOf(tenantId, ctx.payDay, ctx.cycle);
  const [drivers, cash, closings, advances, claims] = await Promise.all([
    query(`SELECT id, full_name, phone, vehicle_type, is_active, pay_type, pay_rate, pay_pickup FROM drivers WHERE tenant_id = ? ORDER BY full_name`, [tenantId]),
    query(
      `SELECT o.driver_id, COUNT(*) AS n, SUM(${codCashSql('o')}) AS total FROM orders o
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_collected = 1 AND o.cod_amount > 0 AND o.driver_id IS NOT NULL
         AND ${CASH_PAID_SQL('o')}
       GROUP BY o.driver_id`, [tenantId]),
    query(
      `SELECT id, driver_id, amount_received, method, created_at FROM driver_settlements
       WHERE tenant_id = ? AND status = 'closed' AND ${shut.sql} ORDER BY id`, [tenantId, ...shut.params]),
    // What is left of every advance (D114): its amount less the parts closings took
    query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(a.amount - (SELECT COALESCE(SUM(r.amount), 0) FROM driver_advance_repayments r WHERE r.advance_id = a.id)), 0) AS total
       FROM driver_adjustments a
       WHERE a.tenant_id = ? AND a.kind = 'advance' AND a.settlement_id IS NULL AND a.voided_at IS NULL`, [tenantId]),
    pendingClaims(tenantId, { limit: 200 }),
  ]);
  const cashBy = new Map(cash.map(c => [Number(c.driver_id), { orders: Number(c.n) || 0, total: round2(c.total) }]));
  const closedBy = new Map(closings.map(c => [Number(c.driver_id), { id: c.id, number: `DS-${c.id}`, amount_received: round2(c.amount_received), method: c.method, created_at: c.created_at }]));
  const rows = [];
  // Each driver's open items for the week (a few at a time)
  for (let i = 0; i < drivers.length; i += 8) {
    const part = await Promise.all(drivers.slice(i, i + 8).map(async (d) => ({ d, items: await openItems(null, tenantId, d.id, scopeOf(ctx.week)) })));
    for (const { d, items } of part) {
      const closed = closedBy.get(Number(d.id)) || null;
      const earlier = items.earlier_earnings;
      if (items.empty && !closed && !earlier.count) continue;
      rows.push({
        driver_id: d.id, name: d.full_name, phone: d.phone, vehicle_type: d.vehicle_type, active: !!d.is_active,
        rule: ruleOf(d, cfg), ...summarise(items), cash_held: cashBy.get(Number(d.id)) || { orders: 0, total: 0 },
        earlier: { count: earlier.count, total: round2(earlier.total) }, closed,
      });
    }
  }
  rows.sort((a, b) => (!!a.closed - !!b.closed) || (b.to_pay - a.to_pay) || String(a.name).localeCompare(String(b.name)));
  const open = rows.filter(r => !r.closed);
  const expenses = open.flatMap(r => r.added.items.filter(x => x.kind === 'expense'));
  const waiting = new Map();
  for (const c of claims) waiting.set(Number(c.driver_id), (waiting.get(Number(c.driver_id)) || 0) + 1);
  for (const r of rows) r.claims_waiting = waiting.get(Number(r.driver_id)) || 0;
  return {
    currency: ctx.currency, timezone: ctx.tz, today: ctx.today, week: ctx.week, rules,
    cards: {
      to_pay: round2(open.reduce((s, r) => s + r.to_pay, 0)), drivers: open.filter(r => r.to_pay > 0.004 || r.owes > 0.004).length,
      // The claims waiting for an admin (D113); the approved expenses in the week's pay are `expenses`
      claims: { count: claims.length, amount: round2(claims.reduce((s, x) => s + x.amount, 0)) },
      expenses: { count: expenses.length, amount: round2(expenses.reduce((s, x) => s + x.amount, 0)) },
      advances: { count: Number(advances[0]?.n) || 0, amount: round2(advances[0]?.total) },
      closed: rows.length - open.length,
    },
    claims,
    rows,
  };
}

/** One driver's week (the Close the week panel): every line, the totals, the cash held and the token to close with */
export async function weekDriver(tenantId, driverId, { week = null, from = null, to = null, takeCash = false, withEarlier = false, nowMs = Date.now() } = {}) {
  await ensureDriverSettlementSchema();
  const [d] = await query('SELECT id, full_name, phone, vehicle_type, is_active, pay_type, pay_rate, pay_pickup FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  if (!d) throw new SettlementError(404, 'NOT_FOUND', 'Driver not found');
  const ctx = await resolveWeek(tenantId, week, nowMs, rangeOf(from, to));
  const shut = closedOn(ctx.week);
  const { cfg } = await rulesOf(tenantId, ctx.payDay);
  const items = await openItems(null, tenantId, d.id, scopeOf(ctx.week, { takeCash, withEarlier }));
  const [cash] = await query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(${codCashSql('o')}), 0) AS total FROM orders o
     WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_collected = 1 AND o.cod_amount > 0
       AND ${CASH_PAID_SQL('o')}`, [tenantId, d.id]);
  const [closed] = await query(
    `SELECT id FROM driver_settlements WHERE tenant_id = ? AND driver_id = ? AND status = 'closed' AND ${shut.sql} ORDER BY id DESC LIMIT 1`, [tenantId, d.id, ...shut.params]);
  const [earlier] = withEarlier ? await query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(net_amount), 0) AS total FROM driver_earnings
     WHERE tenant_id = ? AND driver_id = ? AND status = 'pending' AND settlement_id IS NULL
       AND created_at < COALESCE((SELECT ran_at FROM app_migrations WHERE name = ?), '1970-01-01')`, [tenantId, d.id, CUTOVER]) : [items.earlier_earnings];
  // Lines from before the week (open earlier weeks) are named
  const weekStartSec = startSec(ctx.tz, ctx.week.from);
  const before = items.earnings.rows.filter(e => Date.parse(String(e.created_at).replace(' ', 'T') + 'Z') / 1000 < weekStartSec).length
    + items.expenses.rows.filter(x => String(x.spent_on).slice(0, 10) < ctx.week.from).length
    + items.adjustments.rows.filter(a => String(a.happened_on).slice(0, 10) < ctx.week.from).length;
  return {
    currency: ctx.currency, timezone: ctx.tz, today: ctx.today, week: ctx.week,
    driver: { id: d.id, name: d.full_name, phone: d.phone, vehicle_type: d.vehicle_type, rule: ruleOf(d, cfg) },
    ...summarise(items), lines: items.lines, last_closing: items.last_closing, before_week: before,
    cash_held: { orders: Number(cash?.n) || 0, total: round2(cash?.total) }, take_cash: !!takeCash,
    earlier: { count: Number(earlier?.n ?? earlier?.count) || 0, total: round2(earlier?.total) }, with_earlier: !!withEarlier,
    closed: closed ? { id: closed.id, number: `DS-${closed.id}` } : null,
    // Some of these days are in another closing already: closing waits for dates after it
    overlap: closed ? null : await overlapOf(tenantId, d.id, ctx.week),
    claims_waiting: await pendingClaims(tenantId, { driverId: d.id, limit: 50 }),
    // Expenses the company paid for this driver in the week: shown beside the pay, never in it (the previous module did too)
    company_expenses: (await query(
      `SELECT id, category, amount, DATE_FORMAT(spent_on, '%Y-%m-%d') AS spent_on, notes, photo_url FROM driver_expenses
       WHERE tenant_id = ? AND driver_id = ? AND paid_by = 'company' AND voided_at IS NULL AND (status IS NULL OR status = 'approved')
         AND spent_on >= ? AND spent_on <= ? ORDER BY spent_on, id`, [tenantId, d.id, ctx.week.from, ctx.week.to]).catch(() => [])).map((x) => ({ ...x, amount: round2(x.amount) })),
    empty: items.empty, token: items.token,
  };
}

/** Close a driver's week (D108, D109): from its pay day on, by an admin (the route checks) */
export async function closeWeek(tenantId, driverId, { week, from = null, to = null, takeCash = false, withEarlier = false, amountReceived, method, reference, notes, token, userId = null, nowMs = Date.now() }) {
  await ensureDriverSettlementSchema();
  const range = rangeOf(from, to);
  if (!range && (!week || !DAY_RE.test(String(week)))) throw new SettlementError(400, 'NO_WEEK', 'Choose the week to close');
  const ctx = await resolveWeek(tenantId, week, nowMs, range);
  if (!ctx.week.can_close) throw new SettlementError(400, 'NOT_YET', `${range ? 'These dates' : 'This week'} can be closed from ${ctx.week.pay_day}`);
  const over = await overlapOf(tenantId, driverId, ctx.week);
  if (over) throw new SettlementError(409, 'OVERLAP', `${over.from} to ${over.to} is in closing ${over.number} already. Choose dates from ${over.next_day}.`);
  return closeDriver({ tenantId, driverId, userId, amountReceived, method, reference, notes, token,
    week: { from: ctx.week.from, to: ctx.week.to, until: ctx.week.until, takeCash, withEarlier } });
}

/** D117: earnings from before closings started, marked paid outside the system (they leave every closing) */
export async function dismissEarlier(tenantId, driverId) {
  await ensureDriverSettlementSchema();
  const res = await execute(
    `UPDATE driver_earnings SET status = 'paid', paid_at = NOW(), notes = CONCAT(COALESCE(notes, ''), IF(COALESCE(notes, '') = '', '', ' · '), 'Paid outside the system')
     WHERE tenant_id = ? AND driver_id = ? AND status = 'pending' AND settlement_id IS NULL
       AND created_at < COALESCE((SELECT ran_at FROM app_migrations WHERE name = ?), '1970-01-01')`,
    [tenantId, driverId, CUTOVER]
  );
  return { count: res.affectedRows || 0 };
}

/** The count beside Cashflow's Driver pay tab: drivers with pay waiting in the page's week */
export async function driversToPay(tenantId) {
  const v = await weekView(tenantId);
  return v.cards.drivers;
}
