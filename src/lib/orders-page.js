/**
 * The Orders page (owner, Nov 12 2026: "orders it should be different than the dispatch, make it nice and catchy same as
 * shipday"; Figma RMbNWDCmzpG8aAZkVjf0zA, page "Simplify · Orders": O1 347:6, O3 350:287, Read me 350:499). Orders is its
 * own page again, apart from Dispatch (this reverses release 1.4a, where /orders opened Dispatch's List view).
 *
 * Its tabs, on the company's calendar (the tenant's time zone):
 *   current     open orders for today or earlier (not planned for a later day)
 *   scheduled   open orders planned for a later day: When (orders.scheduled_at, typed as the company's wall clock) or a
 *               later run sheet day (orders.delivery_date)
 *   completed   delivered, by the day it was delivered (today unless dates are picked)
 *   incomplete  failed, returned or cancelled, by the day that happened (today unless dates are picked)
 *   history     every order, by the day it was placed (the last 30 days unless dates are picked)
 * The number cards on Current: no driver yet, with drivers, at the warehouse (each open order is in one of the three)
 * and cash to collect (open cash on delivery orders). Each one filters the list (`card`).
 *
 * GET /orders, /orders/export (stage, card, from, to) and /orders/page-counts use these.
 */
import { query } from './database.js';
import { companyToday } from './order-status.js';
import { localMidnight } from './report-period.js';

export const STAGES = ['current', 'scheduled', 'completed', 'incomplete', 'history'];
export const CARDS = ['no_driver', 'with_driver', 'at_warehouse', 'cash'];
const CLOSED = ['delivered', 'completed', 'failed', 'returned', 'cancelled'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 366;

const safeTz = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; } };
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const realDay = (v) => {
  const s = String(v || '');
  if (!DAY.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
};
const sqlUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const midnightOf = (tz, day) => localMidnight(tz, Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));

/** The company's time zone, today on its calendar, and its currency */
export async function companyClock(tenantId) {
  const [t] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [tenantId]);
  const tz = safeTz(t?.timezone || 'UTC');
  return { tz, today: companyToday(tz), currency: t?.currency || '' };
}

/**
 * The days a dated tab covers: ?from= and ?to= (YYYY-MM-DD, the company's days), else today (Completed, Incomplete) or
 * the last 30 days (History). At most a year. { from, to, fromUtc, toUtc } (toUtc is the start of the day after `to`),
 * or null for a tab without dates. With a search (?search=) and no days picked: every day, { all: true } (from, to null).
 */
export function stageRange(stage, q, clock) {
  if (!['completed', 'incomplete', 'history'].includes(stage)) return null;
  let from = realDay(q?.from), to = realDay(q?.to);
  // A search looks at every day unless days are picked (Nov 24 2026): an order delivered last week was found on no tab
  if (!from && !to && String(q?.search ?? '').trim()) return { from: null, to: null, all: true, fromUtc: null, toUtc: null };
  if (!from && !to) { to = clock.today; from = stage === 'history' ? addDays(clock.today, -29) : clock.today; }
  else if (!to) to = from > clock.today ? from : clock.today;
  else if (!from) from = to;
  if (from > to) [from, to] = [to, from];
  if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > MAX_DAYS * 86400000) from = addDays(to, -MAX_DAYS);
  return { from, to, fromUtc: sqlUtc(midnightOf(clock.tz, from)), toUtc: sqlUtc(midnightOf(clock.tz, addDays(to, 1))) };
}

// When a closed order closed: delivered, failed, returned or cancelled (updated_at for older rows without the column)
const CLOSED_AT = "(CASE o.status WHEN 'delivered' THEN COALESCE(o.delivered_at, o.updated_at) WHEN 'completed' THEN COALESCE(o.delivered_at, o.updated_at)"
  + " WHEN 'failed' THEN COALESCE(o.failed_at, o.updated_at) WHEN 'returned' THEN COALESCE(o.returned_at, o.updated_at)"
  + ' ELSE COALESCE(o.cancelled_at, o.updated_at) END)';

/** SQL (" AND …") and its params for a tab. stepsReady: orders.delivery_date exists (lib/order-status.js) */
export function stageSql(stage, clock, range, { stepsReady = false } = {}) {
  const closed = CLOSED.map(() => '?').join(',');
  const later = `((o.scheduled_at IS NOT NULL AND DATE(o.scheduled_at) > ?)${stepsReady ? ' OR (o.delivery_date IS NOT NULL AND o.delivery_date > ?)' : ''})`;
  const laterP = stepsReady ? [clock.today, clock.today] : [clock.today];
  if (stage === 'current') return { sql: ` AND o.status NOT IN (${closed}) AND NOT ${later}`, params: [...CLOSED, ...laterP] };
  if (stage === 'scheduled') return { sql: ` AND o.status NOT IN (${closed}) AND ${later}`, params: [...CLOSED, ...laterP] };
  if (stage === 'completed' && range?.all) return { sql: " AND o.status IN ('delivered', 'completed')", params: [] };
  if (stage === 'incomplete' && range?.all) return { sql: " AND o.status IN ('failed', 'returned', 'cancelled')", params: [] };
  if (stage === 'history' && range?.all) return { sql: '', params: [] };
  if (stage === 'completed') return { sql: ` AND o.status IN ('delivered', 'completed') AND ${CLOSED_AT} >= ? AND ${CLOSED_AT} < ?`, params: [range.fromUtc, range.toUtc] };
  if (stage === 'incomplete') return { sql: ` AND o.status IN ('failed', 'returned', 'cancelled') AND ${CLOSED_AT} >= ? AND ${CLOSED_AT} < ?`, params: [range.fromUtc, range.toUtc] };
  if (stage === 'history') return { sql: ' AND o.created_at >= ? AND o.created_at < ?', params: [range.fromUtc, range.toUtc] };
  return { sql: '', params: [] };
}

/** A number card's filter on the Current tab (atWarehouse: lib/warehouses.js atWarehouseSql('o')) */
export function cardSql(card, atWarehouse) {
  const hasDriver = '(o.driver_id IS NOT NULL OR o.pickup_driver_id IS NOT NULL)';
  if (card === 'no_driver') return ` AND NOT ${hasDriver} AND NOT ${atWarehouse}`;
  if (card === 'with_driver') return ` AND ${hasDriver} AND NOT ${atWarehouse}`;
  if (card === 'at_warehouse') return ` AND ${atWarehouse}`;
  if (card === 'cash') return " AND o.payment_method = 'cod' AND COALESCE(o.cod_amount, 0) > 0";
  return '';
}

/** The list's order for a tab: the soonest planned first on Scheduled, the latest first on the others */
export function stageOrder(stage, { stepsReady = false } = {}) {
  if (stage === 'scheduled') return `COALESCE(o.scheduled_at, ${stepsReady ? 'o.delivery_date' : 'NULL'}) ASC, o.id ASC`;
  if (stage === 'completed' || stage === 'incomplete') return `${CLOSED_AT} DESC, o.id DESC`;
  if (stage === 'current' || stage === 'history') return 'o.created_at DESC, o.id DESC';
  return null;
}

/**
 * The tab counts and the number cards in one query, with the page's other filters (`where`, `params` from the list's
 * filters without a tab). Completed and Incomplete count the days picked (today unless dates are picked; every day for a
 * search without days).
 */
export async function pageCounts(where, params, clock, range, { stepsReady = false, atWarehouse = 'FALSE' } = {}) {
  const cur = stageSql('current', clock, null, { stepsReady });
  const sch = stageSql('scheduled', clock, null, { stepsReady });
  const comp = stageSql('completed', clock, range);
  const inc = stageSql('incomplete', clock, range);
  const parts = [
    ['current', cur.sql, cur.params],
    ['scheduled', sch.sql, sch.params],
    ['completed', comp.sql, comp.params],
    ['incomplete', inc.sql, inc.params],
    ['no_driver', cur.sql + cardSql('no_driver', atWarehouse), cur.params],
    ['with_driver', cur.sql + cardSql('with_driver', atWarehouse), cur.params],
    ['at_warehouse', cur.sql + cardSql('at_warehouse', atWarehouse), cur.params],
    ['cash_orders', cur.sql + cardSql('cash', atWarehouse), cur.params],
  ];
  const select = parts.map(([k, s]) => `COALESCE(SUM(1 = 1${s}), 0) AS ${k}`).join(', ');
  const cashSql = `COALESCE(SUM(CASE WHEN 1 = 1${cur.sql}${cardSql('cash', atWarehouse)} THEN o.cod_amount ELSE 0 END), 0) AS cash_amount`;
  const [r] = await query(`SELECT ${select}, ${cashSql} FROM orders o ${where}`, [...parts.flatMap(p => p[2]), ...cur.params, ...params]);
  const n = (k) => Number(r?.[k]) || 0;
  return {
    current: n('current'), scheduled: n('scheduled'), completed: n('completed'), incomplete: n('incomplete'),
    no_driver: n('no_driver'), with_driver: n('with_driver'), at_warehouse: n('at_warehouse'),
    cash: { orders: n('cash_orders'), amount: Math.round(n('cash_amount') * 100) / 100 },
  };
}
