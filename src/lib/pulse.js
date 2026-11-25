/**
 * Pulse (owner, Nov 13 2026: the number cards leave the pages and gather on one sidebar page; docs/pulse-2026-11/CONTRACT.md
 * section 1, card inventory docs/pulse-2026-11/INVENTORY.md). GET /api/stats/pulse answers every section in one call.
 *
 * Every number is the one its page shows: the same lib function, or the same SQL where the page sums a list in the
 * browser (Dispatch's board, Drivers, Returns). Nothing here writes: the Invoices tab issues the invoices that are due
 * before it counts (lib/period-invoices.js periodInvoices), Returns brings returns in step with their pickup orders
 * (lib/return-orders.js syncReturnsFromOrders); Pulse reads the same rows and works the same results out without either.
 *
 *   right_now  Dispatch's numbers (routes/dispatch.js GET /, fe Dispatch.jsx), every warehouse the person can see
 *   drivers    Drivers.jsx: every driver, statuses of the active ones, the deactivated apart
 *   money      Orders page cash to collect, Driver cash, Hub cash, Merchant payouts, Invoices, Driver pay
 *   merchants  the Merchants list summary (lib/merchant-health.js), open money claims (lib/merchant-cases.js claimRows)
 *   last_30    Reports' numbers for 30 days with the 30 days before (routes/reports-v2.js, the same totals)
 *   returns    Returns.jsx's counts
 *   setup      zones and pricing rules (admins)
 *
 * Who sees what (lib/role-areas.js; an impersonating platform owner sees all): right_now and drivers for Dispatch or
 * Drivers; money for Cashflow ('cod' or 'wallet'), each part only for the module its page needs ('cod': driver cash and
 * merchant payouts, 'wallet': hub cash and driver pay, 'invoices': invoices, Dispatch: the Orders page's cash); merchants
 * for Merchants, owe_you only with Cashflow; last_30 for Reports; returns for Dispatch; setup for admins. A section left
 * out is absent and named in `hidden`; a money part left out is null and named in `hidden` as money.<part> (and
 * merchants.owe_you likewise).
 * Each section is worked out on its own: one that fails is null and named in `failed` (a money part that fails is null and
 * named as money.<part>). Days are the company's (tenants.timezone; none or an invalid one is UTC), money is in the
 * company's currency ('' when none). Answers are kept 30 seconds per company, set of sections and warehouse scope.
 */
import { query } from './database.js';
import { ROLE_AREAS, canSeeCashflow, canOpenMerchants, canRecordCash, canWorkCases } from './role-areas.js';
import { localDate, localMidnight, dayKey, resolvePeriod } from './report-period.js';
import { warehouseFilter, scopeOf } from './user-warehouses.js';
import { orderStepsReady } from './order-status.js';
import { atWarehouseSql, ensureWarehouseSchema } from './warehouses.js';
import { companyClock, stageRange, pageCounts } from './orders-page.js';
import { tryStates } from './delivery-tries.js';
import { driversCash } from './driver-cash.js';
import { hubCash } from './hub-cash.js';
import { payoutsSummary, nextPayoutCover } from './merchant-payouts.js';
import { balancesWithControls } from './payout-controls.js';
import { ensurePeriodInvoiceSchema } from './period-invoices.js';
import { weekView } from './driver-pay.js';
import { merchantsList } from './merchant-health.js';
import { ensureReturnColumns } from './return-orders.js';
import { reportContext, reportTabs } from '../routes/reports-v2.js';
import { COUNTRY_DEFAULTS } from './country-defaults.js';

const CACHE_MS = 30 * 1000;
const num = (v) => Number(v) || 0;
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const sec = (ms) => Math.floor(ms / 1000);
/** The company's time zone: none or an invalid one is UTC (never Dubai) */
const companyTz = (tz) => {
  if (!tz) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; }
};
const parseList = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : null);

/* ── Who sees what ─────────────────────────────────────────────────────── */

/** A dispatcher's module list the way lib/role-areas.js reads it: the role_id row, else the company's 'dispatcher' row;
    null = no limit, [] opens nothing */
async function moduleList(user) {
  const [row] = user.role_id
    ? await query('SELECT modules FROM roles WHERE id = ? AND tenant_id = ?', [user.role_id, user.tenant_id])
    : await query("SELECT modules FROM roles WHERE tenant_id = ? AND slug = 'dispatcher' LIMIT 1", [user.tenant_id]);
  const list = row ? parseList(row.modules) : null;
  return Array.isArray(list) ? list : null;
}

/** The sections (and money parts) this person can open */
export async function accessOf(req) {
  const u = req.user || {};
  const all = ['admin', 'superadmin', 'super_admin'].includes(u.role) || !!u.permissions?.platform_owner || !!req.impersonatedBy;
  let has = () => all;
  if (!all && u.role === 'dispatcher') {
    let modules;
    try { modules = await moduleList(u); } catch { modules = []; } // fails closed
    has = (m) => !modules || modules.includes(m);
  }
  const dispatch = ROLE_AREAS.dispatch.some(has);
  const cod = all || await canSeeCashflow(u);
  const wallet = all || await canRecordCash(u);
  const a = {
    right_now: dispatch || has('drivers'),
    drivers: dispatch || has('drivers'),
    money: cod || wallet,
    cod, wallet, invoices: has('invoices'), orders: dispatch,
    merchants: all || await canOpenMerchants(u),
    cases: all || await canWorkCases(u),
    last_30: has('reports') || has('performance'),
    returns: dispatch,
    setup: all,
    // Driver pay is admins only in the menu and the Cashflow overview (review Nov 13): its week total and claims too
    admin: all,
  };
  a.sig = Object.keys(a).map(k => `${k}:${a[k] ? 1 : 0}`).join(',');
  return a;
}

/* ── Right now: Dispatch's numbers ─────────────────────────────────────────
 * The board's lists (routes/dispatch.js GET /) counted with the browser's rules (Dispatch.jsx): open = waiting for a
 * driver + picked up without a delivery driver + on the way; unassigned = the first two; unpriced = open with no delivery
 * fee, returns aside; waiting_ok = waiting for an OK over a credit limit; to_return = failed orders out of tries or kept
 * too long (lib/delivery-tries.js); closed today = delivered, failed, returned and cancelled orders last changed today
 * (the board reads the server's day, Pulse the company's); avg = pickup (or creation) to delivery of today's deliveries,
 * those under a day. The board caps each list at 500 rows (closed today at 100); Pulse counts them all. */
const UNASSIGNED = "o.status IN ('pending','confirmed','pickup_assigned') AND o.driver_id IS NULL";
const AWAITING = "o.status IN ('picked_up','in_transit','out_for_delivery') AND o.driver_id IS NULL";
const ACTIVE = "o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') AND o.driver_id IS NOT NULL AND EXISTS (SELECT 1 FROM drivers d WHERE d.id = o.driver_id)";
const UNPRICED = "NOT (COALESCE(o.delivery_fee, 0) > 0) AND COALESCE(o.order_type, '') <> 'return'";
const BOARD_STATUSES = "('pending','confirmed','pickup_assigned','assigned','accepted','picked_up','in_transit','delivery_assigned','out_for_delivery')";
const CLOSED_STATUSES = "('delivered','completed','failed','cancelled','returned')";
const TO_DOOR_SEC = 'TIMESTAMPDIFF(SECOND, COALESCE(o.picked_up_at, o.created_at), o.delivered_at)';

async function rightNow(req, tenantId, tz, nowMs) {
  const wf = await warehouseFilter(req, null);
  const t = localDate(tz, nowMs);
  const dayFrom = sec(localMidnight(tz, t.y, t.m, t.d));
  const dayTo = sec(localMidnight(tz, t.y, t.m, t.d + 1));
  const [[board], [closed], [fleet], held, toReturn] = await Promise.all([
    query(
      `SELECT COALESCE(SUM(${UNASSIGNED}), 0) AS unassigned, COALESCE(SUM(${AWAITING}), 0) AS awaiting,
              COALESCE(SUM(${ACTIVE}), 0) AS active,
              COALESCE(SUM(((${UNASSIGNED}) OR (${AWAITING}) OR (${ACTIVE})) AND ${UNPRICED}), 0) AS unpriced
       FROM orders o WHERE o.tenant_id = ?${wf.sql} AND o.status IN ${BOARD_STATUSES}`, [tenantId, ...wf.params]),
    query(
      `SELECT COUNT(*) AS closed, COALESCE(SUM(o.status IN ('delivered','completed')), 0) AS delivered,
              AVG(CASE WHEN o.status = 'delivered' AND o.delivered_at IS NOT NULL AND ${TO_DOOR_SEC} >= 0 AND ${TO_DOOR_SEC} < 86400
                       THEN ${TO_DOOR_SEC} END) AS avg_sec
       FROM orders o WHERE o.tenant_id = ?${wf.sql} AND o.status IN ${CLOSED_STATUSES}
         AND o.updated_at >= FROM_UNIXTIME(?) AND o.updated_at < FROM_UNIXTIME(?)`, [tenantId, ...wf.params, dayFrom, dayTo]),
    // Every active driver (the board's all_drivers); available = status Available (with or without a location)
    query(`SELECT COUNT(*) AS active, COALESCE(SUM(status = 'available'), 0) AS available FROM drivers WHERE tenant_id = ? AND is_active = TRUE`, [tenantId]),
    // Waiting for an OK over the merchant's credit limit (lib/merchant-credit.js waitingHolds); 0 when holds can't be read
    query(
      `SELECT COUNT(DISTINCT o.id) AS n FROM orders o JOIN order_holds h ON h.order_id = o.id AND h.tenant_id = o.tenant_id AND h.ok_at IS NULL
       WHERE o.tenant_id = ?${wf.sql} AND ${UNASSIGNED}`, [tenantId, ...wf.params]).then(r => num(r[0]?.n)).catch(() => 0),
    // To return: as the board, the 500 newest failed orders through tryStates; 0 on any error (the board shows none then)
    (async () => {
      const failedNow = await query(
        `SELECT o.id, o.status, o.order_type, o.client_id FROM orders o WHERE o.tenant_id = ?${wf.sql} AND o.status = 'failed' ORDER BY o.id DESC LIMIT 500`,
        [tenantId, ...wf.params]);
      const states = await tryStates(tenantId, failedNow);
      return failedNow.filter(o => ['to_return', 'used_up'].includes(states.get(Number(o.id))?.state)).length;
    })().catch((e) => { console.error('[Pulse] to return:', e.message); return 0; }),
  ]);
  const unassigned = num(board?.unassigned), awaiting = num(board?.awaiting), active = num(board?.active);
  return {
    open: unassigned + awaiting + active,
    unassigned: unassigned + awaiting,
    in_progress: active,
    unpriced: num(board?.unpriced),
    waiting_ok: held,
    to_return: toReturn,
    drivers_available: num(fleet?.available),
    drivers_active: num(fleet?.active),
    closed_today: num(closed?.closed),
    delivered_today: num(closed?.delivered),
    avg_delivery_min: closed?.avg_sec == null ? null : Math.round(Number(closed.avg_sec) / 60),
  };
}

/* ── Drivers: Drivers.jsx's cards (every driver; statuses of the active ones) ── */
async function driversSection(tenantId) {
  const [r] = await query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(COALESCE(is_active, 1) = 0), 0) AS deactivated,
            COALESCE(SUM(COALESCE(is_active, 1) <> 0 AND status = 'available'), 0) AS available,
            COALESCE(SUM(COALESCE(is_active, 1) <> 0 AND status = 'busy'), 0) AS busy,
            COALESCE(SUM(COALESCE(is_active, 1) <> 0 AND status = 'on_break'), 0) AS on_break,
            COALESCE(SUM(COALESCE(is_active, 1) <> 0 AND status = 'offline'), 0) AS offline
     FROM drivers WHERE tenant_id = ?`, [tenantId]);
  return {
    total: num(r?.total), deactivated: num(r?.deactivated), available: num(r?.available),
    busy: num(r?.busy), on_break: num(r?.on_break), offline: num(r?.offline),
  };
}

/* ── Money ─────────────────────────────────────────────────────────────── */

/** The Orders page's "Cash to collect" (GET /orders/page-counts cash): open cash on delivery orders, the person's warehouses */
async function cashToCollect(req, tenantId) {
  const wf = await warehouseFilter(req, null);
  await ensureWarehouseSchema();
  const clock = await companyClock(tenantId);
  const range = stageRange('completed', {}, clock);
  const c = await pageCounts(`WHERE o.tenant_id = ?${wf.sql}`, [tenantId, ...wf.params], clock, range,
    { stepsReady: orderStepsReady(), atWarehouse: atWarehouseSql('o') });
  return { cod_to_collect: { amount: c.cash.amount, orders: c.cash.orders } };
}

/** Driver cash's cards (GET /cod/drivers-cash summary) */
async function driverCash(tenantId, nowMs) {
  const dc = await driversCash(tenantId, { nowMs });
  const s = dc.summary;
  const oldest = s.oldest_days == null ? null : dc.rows.find(r => r.oldest_days === s.oldest_days) || null;
  // How many drivers handed cash in today (the page counts the hand ins; both are given)
  const t = localDate(dc.timezone, nowMs);
  const [h] = await query(
    `SELECT COUNT(DISTINCT driver_id) AS n FROM cod_settlements
     WHERE tenant_id = ? AND status IN ('completed', 'approved') AND UNIX_TIMESTAMP(settled_at) >= ?`,
    [tenantId, sec(localMidnight(dc.timezone, t.y, t.m, t.d))]);
  return {
    with_drivers: { amount: s.with_drivers, drivers: s.drivers },
    over_limit: { drivers: s.over_limit, limit: dc.limit ?? null },
    oldest_cash: oldest ? { days: s.oldest_days, driver: oldest.name, amount: oldest.held } : null,
    handed_today: { amount: s.handed_in_today, drivers: num(h?.n), handovers: s.handed_in_today_count },
  };
}

/** Hub cash's cards (GET /wallet/hub-cash summary); null while the cash box isn't started */
async function hubsCash(tenantId, nowMs) {
  const hc = await hubCash(tenantId, { nowMs });
  if (!hc.started) return { in_hubs: null, hubs_not_closed: null };
  return { in_hubs: { amount: hc.summary.in_hubs, hubs: hc.hubs.length }, hubs_not_closed: hc.summary.not_closed };
}

/** Merchant payouts' Owed and Ready to pay (GET /cod/merchants/summary: owed, and ready without holds and waiting payouts) */
async function owedMerchants(tenantId) {
  const [s, { controls: c }] = await Promise.all([payoutsSummary(tenantId), balancesWithControls(tenantId)]);
  return { owed_merchants: { amount: s.owed, ready: c.ready.amount, merchants: s.merchants } };
}

/* Fee invoices as the Invoices tab's Unpaid and Overdue cards count them (lib/period-invoices.js periodInvoices): the
 * period invoices (the newest 300) that still ask to be paid once the next payout's COD netting is taken off, plus the
 * per order invoices from before the switch day. Read only: that page first issues the period invoices that are due and
 * stores the switch day on its first visit; Pulse does neither (a period that just ended waits in neither number until
 * the hourly job or the page issues it; the switch day it would store is used). */
const LINE_TS = `UNIX_TIMESTAMP(CASE WHEN i.order_id IS NULL OR o.id IS NULL OR i.invoice_type = 'failed_charge'
    THEN COALESCE(i.issued_at, i.created_at) ELSE COALESCE(o.delivered_at, o.updated_at) END)`;
const LINE_OK = `i.client_id IS NOT NULL AND COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge')
    AND i.status NOT IN ('draft', 'void', 'cancelled')`;
const ORDER_DONE = `(i.order_id IS NULL OR o.id IS NULL OR i.invoice_type = 'failed_charge' OR o.status IN ('delivered', 'failed', 'returned'))`;
const addDays = (day, n) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const weekStart = (day) => { const [y, m, d] = day.split('-').map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return addDays(day, -((wd + 6) % 7)); };
const startSec = (tz, day) => { const [y, m, d] = day.split('-').map(Number); return sec(localMidnight(tz, y, m - 1, d)); };

async function feeInvoices(tenantId, tz, nowMs) {
  await ensurePeriodInvoiceSchema();
  const today = dayKey(localDate(tz, nowMs));
  const [sw] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'period_invoices_from'", [tenantId]);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(sw?.value ?? '')) ? String(sw.value) : addDays(weekStart(today), 7);
  const rows = await query(
    `SELECT pi.id, DATE_FORMAT(pi.due_date, '%Y-%m-%d') AS due_date FROM period_invoices pi
     WHERE pi.tenant_id = ? ORDER BY pi.issued_at DESC, pi.id DESC LIMIT 300`, [tenantId]);
  const ids = rows.map(r => r.id);
  const figs = new Map(ids.map(id => [Number(id), { total: 0, credited: 0, paid: 0, netted: 0, line_ids: [] }]));
  if (ids.length) {
    const [lines, credits, pays] = await Promise.all([
      query(`SELECT i.id, i.period_invoice_id AS pid, i.total_amount FROM invoices i
             WHERE i.tenant_id = ? AND i.period_invoice_id IN (?) AND i.status NOT IN ('void', 'cancelled')`, [tenantId, ids]),
      query(`SELECT l.period_invoice_id AS pid, COALESCE(SUM(-cn.total_amount), 0) AS credited
             FROM invoices cn JOIN invoices l ON l.id = cn.original_invoice_id AND l.tenant_id = cn.tenant_id
             WHERE cn.tenant_id = ? AND cn.invoice_type = 'credit_note' AND cn.status NOT IN ('void', 'cancelled') AND l.period_invoice_id IN (?)
             GROUP BY l.period_invoice_id`, [tenantId, ids]),
      query(`SELECT l.period_invoice_id AS pid, p.source, p.amount
             FROM invoice_payments p JOIN invoices l ON l.id = p.invoice_id AND l.tenant_id = p.tenant_id
             WHERE p.tenant_id = ? AND l.period_invoice_id IN (?) ORDER BY p.paid_at, p.id`, [tenantId, ids]),
    ]);
    for (const l of lines) { const f = figs.get(Number(l.pid)); if (f) { f.line_ids.push(Number(l.id)); f.total = round2(f.total + round2(l.total_amount)); } }
    for (const c of credits) { const f = figs.get(Number(c.pid)); if (f) f.credited = round2(c.credited); }
    for (const p of pays) { const f = figs.get(Number(p.pid)); if (f) f.paid = round2(f.paid + round2(p.amount)); }
  }
  let cover = new Map();
  try { cover = await nextPayoutCover(tenantId); } catch (err) { console.error('[Pulse] payout cover:', err.message); }
  // statusOf: asks to be paid (issued, part or overdue) when something is left after what the next payout covers
  const asking = [];
  for (const r of rows) {
    const f = figs.get(Number(r.id));
    const c = f.line_ids.reduce((s, id) => s + (cover.get(id) || 0), 0);
    const amount = round2(Math.max(0, f.total - f.credited));
    const left = round2(Math.max(0, amount - f.paid));
    const ask = round2(left - round2(Math.min(left, c)));
    if (left <= 0.004 || ask <= 0.004) continue;
    asking.push({ ask, overdue: r.due_date < today });
  }
  const earlierRows = await query(
    `SELECT i.id, GREATEST(0, i.total_amount - COALESCE(i.amount_paid, 0)) AS left_amount, DATE_FORMAT(i.due_date, '%Y-%m-%d') AS due
     FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     WHERE i.tenant_id = ? AND ${LINE_OK} AND i.period_invoice_id IS NULL AND i.status IN ('sent', 'partially_paid', 'overdue')
       AND ${ORDER_DONE} AND ${LINE_TS} < ?`, [tenantId, startSec(tz, from)]);
  const earlier = { ask_n: 0, ask: 0, overdue_n: 0, overdue: 0 };
  for (const e of earlierRows) {
    const left = round2(e.left_amount);
    if (left <= 0.004) continue;
    const ask = round2(left - Math.min(left, cover.get(Number(e.id)) || 0));
    if (ask <= 0.004) continue;
    earlier.ask_n += 1; earlier.ask = round2(earlier.ask + ask);
    if (e.due && e.due < today) { earlier.overdue_n += 1; earlier.overdue = round2(earlier.overdue + ask); }
  }
  const overdue = asking.filter(a => a.overdue);
  return {
    unpaid_invoices: { amount: round2(asking.reduce((s, a) => s + a.ask, 0) + earlier.ask), count: asking.length + earlier.ask_n },
    overdue_invoices: { amount: round2(overdue.reduce((s, a) => s + a.ask, 0) + earlier.overdue), count: overdue.length + earlier.overdue_n },
  };
}

/** Driver pay's week (GET /driver-settlements/week, the week the page opens on): To pay and the claims waiting */
async function driverPay(tenantId, nowMs) {
  const v = await weekView(tenantId, { nowMs });
  return {
    driver_pay: { amount: v.cards.to_pay, drivers: v.cards.drivers, week: { from: v.week.from, to: v.week.to, pay_day: v.week.pay_day } },
    expense_claims: { count: v.cards.claims.count, amount: v.cards.claims.amount },
  };
}

const MONEY_PARTS = [
  { keys: ['cod_to_collect'], can: a => a.orders, run: (c) => cashToCollect(c.req, c.tenantId) },
  { keys: ['with_drivers', 'over_limit', 'oldest_cash', 'handed_today'], can: a => a.cod, run: (c) => driverCash(c.tenantId, c.nowMs) },
  { keys: ['in_hubs', 'hubs_not_closed'], can: a => a.wallet, run: (c) => hubsCash(c.tenantId, c.nowMs) },
  { keys: ['owed_merchants'], can: a => a.cod, run: (c) => owedMerchants(c.tenantId) },
  { keys: ['unpaid_invoices', 'overdue_invoices'], can: a => a.invoices, run: (c) => feeInvoices(c.tenantId, c.tz, c.nowMs) },
  { keys: ['driver_pay', 'expense_claims'], can: a => a.wallet && a.admin, run: (c) => driverPay(c.tenantId, c.nowMs) },
];

/** The money section: each part on its own; a part the role can't open is null (and in hidden), one that fails is null (and in failed) */
async function moneySection(c, access, hidden, failed) {
  const money = {};
  const order = MONEY_PARTS.flatMap(p => p.keys);
  await Promise.all(MONEY_PARTS.map(async (p) => {
    if (!p.can(access)) { for (const k of p.keys) { money[k] = null; hidden.push(`money.${k}`); } return; }
    try {
      const out = await p.run(c);
      for (const k of p.keys) money[k] = out[k] ?? null;
    } catch (err) {
      console.error(`[Pulse] money ${p.keys[0]}:`, err.message);
      for (const k of p.keys) { money[k] = null; failed.push(`money.${k}`); }
    }
  }));
  return Object.fromEntries(order.map(k => [k, money[k]]));
}

/* ── Merchants: the Merchants list's summary (GET /clients/health) ── */
async function merchantsSection(tenantId, access) {
  const money = access.cod;
  const list = await merchantsList(tenantId, { limit: 1000 }, { money, cases: access.cases });
  const s = list.summary;
  const rows = list.rows; // every merchant the list shows (the first 1,000)
  return {
    active: s.active, total: s.total, orders_30d: s.orders_30d, trend: s.trend,
    merchants_30d: rows.filter(r => r.orders_30d > 0).length,
    owe_you: money ? { amount: s.they_owe, merchants: rows.filter(r => (r.money?.they_owe || 0) > 0.004).length } : null,
    // Open money cases (missing cash, damaged, lost, wrong price) of the merchants the list flags; 0 when cases aren't ready
    open_claims: rows.reduce((n, r) => n + (r.claim?.open || 0), 0),
  };
}

/* ── Last 30 days: Reports' totals (the KPI row) for 30 days, compared with the 30 days before when the plan keeps them ── */
async function last30(req, tenantId, tz, currency) {
  const ctx = await reportContext({ tenantId, query: { range: '30d' }, subscription: req.subscription });
  if (ctx.tz !== tz) { // Reports falls back to Dubai for a missing zone; Pulse uses UTC
    ctx.tz = tz;
    ctx.period = resolvePeriod({ range: '30d' }, tz, ctx.period.historyDays);
    ctx.compare = ctx.period.compare !== 'none';
  }
  ctx.currency = currency;
  const { kpis } = await reportTabs.merchants(ctx);
  const c = kpis.cur, p = kpis.prev;
  return {
    orders: c.orders, orders_prev: p ? p.orders : null,
    delivered: c.delivered, delivered_prev: p ? p.delivered : null, success_rate: c.success_rate,
    on_time_pct: c.on_time_rate, on_time_prev: p ? p.on_time_rate : null,
    avg_delivery_min: c.avg_delivery_min, avg_delivery_prev: p ? p.avg_delivery_min : null,
    revenue: c.revenue, revenue_prev: p ? p.revenue : null,
    compare: ctx.compare ? ctx.period.compare : 'none',
  };
}

/* ── Returns: Returns.jsx's counts, with each return in step with its pickup order (what the page's sync would set) ── */
async function returnsSection(tenantId) {
  await ensureReturnColumns();
  const [r] = await query(
    `SELECT COUNT(*) AS total, COALESCE(SUM(st = 'requested'), 0) AS requested,
            COALESCE(SUM(st IN ('approved', 'pickup_scheduled', 'picked_up')), 0) AS in_progress,
            COALESCE(SUM(st IN ('received', 'refunded')), 0) AS completed,
            COALESCE(SUM(st IN ('rejected', 'cancelled')), 0) AS rejected
     FROM (SELECT CASE WHEN r.status IN ('pickup_scheduled', 'picked_up') AND ro.id IS NOT NULL THEN
                    CASE WHEN ro.status = 'delivered' THEN 'received'
                         WHEN ro.status = 'cancelled' THEN 'approved'
                         WHEN ro.status IN ('picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery') THEN 'picked_up'
                         ELSE r.status END
                  ELSE r.status END AS st
           FROM returns_requests r LEFT JOIN orders ro ON ro.id = r.return_order_id AND ro.tenant_id = r.tenant_id
           WHERE r.tenant_id = ?) x`, [tenantId]);
  return { total: num(r?.total), requested: num(r?.requested), in_progress: num(r?.in_progress), completed: num(r?.completed), rejected: num(r?.rejected) };
}

/* ── Setup: zones (Zones.jsx) and pricing rules (GET /pricing/stats) ── */
async function setupSection(tenantId) {
  const [r] = await query(
    `SELECT (SELECT COUNT(*) FROM zones WHERE tenant_id = ?) AS zones,
            (SELECT COUNT(*) FROM zones WHERE tenant_id = ? AND COALESCE(is_active, 0) <> 0) AS zones_active,
            (SELECT COUNT(*) FROM pricing_rules WHERE tenant_id = ?) AS rules,
            (SELECT COUNT(*) FROM pricing_rules WHERE tenant_id = ? AND is_active = 1) AS rules_active`,
    [tenantId, tenantId, tenantId, tenantId]);
  return { zones: num(r?.zones), zones_active: num(r?.zones_active), rules: num(r?.rules), rules_active: num(r?.rules_active) };
}

/* ── The answer ────────────────────────────────────────────────────────── */
const SECTIONS = ['right_now', 'drivers', 'money', 'merchants', 'last_30', 'returns', 'setup'];

/** The currency of a company's country: tenants.country holds the English name Settings saves (or an ISO code) */
function countryCurrency(country) {
  const v = String(country || '').trim();
  if (!v) return '';
  const byCode = /^[A-Za-z]{2}$/.test(v) ? COUNTRY_DEFAULTS[v.toUpperCase()] : null;
  if (byCode) return byCode.currency || '';
  const low = v.toLowerCase();
  const hit = Object.values(COUNTRY_DEFAULTS).find(c => String(c.name || '').toLowerCase() === low);
  return hit?.currency || '';
}

async function build(req, access) {
  const tenantId = req.tenantId;
  const nowMs = Date.now();
  const [tenant] = await query('SELECT timezone, currency, country FROM tenants WHERE id = ?', [tenantId]);
  const tz = companyTz(tenant?.timezone);
  // The company's currency; when Settings has none, its own country's (owner Nov 13: a blank currency showed bare amounts).
  // Never a fixed default: no country either means ''
  const currency = tenant?.currency || countryCurrency(tenant?.country) || '';
  const hidden = SECTIONS.filter(k => !access[k]);
  const failed = [];
  const c = { req, tenantId, tz, currency, nowMs };
  const run = {
    right_now: () => rightNow(req, tenantId, tz, nowMs),
    drivers: () => driversSection(tenantId),
    money: () => moneySection(c, access, hidden, failed),
    merchants: async () => {
      const m = await merchantsSection(tenantId, access);
      if (!access.cod) hidden.push('merchants.owe_you');
      return m;
    },
    last_30: () => last30(req, tenantId, tz, currency),
    returns: () => returnsSection(tenantId),
    setup: () => setupSection(tenantId),
  };
  const shown = SECTIONS.filter(k => access[k]);
  const results = await Promise.allSettled(shown.map(k => run[k]()));
  const data = {
    currency, timezone: tz, today: dayKey(localDate(tz, nowMs)), generated_at: new Date(nowMs).toISOString(),
    hidden, failed,
  };
  shown.forEach((k, i) => {
    const r = results[i];
    if (r.status === 'fulfilled') data[k] = r.value;
    else { console.error(`[Pulse] ${k}:`, r.reason?.message || r.reason); data[k] = null; failed.unshift(k); }
  });
  return data;
}

// Answers kept 30 seconds: company + the sections this person sees + their warehouses. The promise is kept, so calls
// that arrive together share one build.
const cache = new Map();
export async function pulseFor(req) {
  const access = await accessOf(req);
  const scope = await scopeOf(req);
  const key = `${req.tenantId}|${access.sig}|${scope ? scope.join('.') : '*'}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.promise;
  if (cache.size > 500) for (const [k, v] of cache) if (now - v.at >= CACHE_MS) cache.delete(k);
  const promise = build(req, access);
  cache.set(key, { at: now, promise });
  promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
  // An answer with a failed part is not kept (review Nov 13: Retry got the same failure back for 30 seconds)
  promise.then((d) => { if (d?.failed?.length && cache.get(key)?.promise === promise) cache.delete(key); }, () => {});
  return promise;
}
