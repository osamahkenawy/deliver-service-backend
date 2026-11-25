/*
 * Reports v2 — the data behind the redesigned Reports page (Figma "Reports", 27 Oct 2026).
 *
 *   GET /api/reports/v2/options       filter choices: merchants, drivers, zones
 *   GET /api/reports/v2/export/csv    one row per order in the period, same filters
 *   GET /api/reports/v2/:tab          overview | deliveries | drivers | merchants | zones | finance
 *
 * Query: range=7d|30d|90d|12m|custom (custom adds from/to as YYYY-MM-DD), compare=0|1 and the
 * filters client_id, driver_id, zone_id, order_type, payment_method (comma lists).
 * Periods follow the company's calendar and the plan's report history (lib/report-period.js).
 * Orders belong to the day they were created. Times in replies are epoch ms; day keys are
 * YYYY-MM-DD on the company's calendar. Highlights and checks are rule ids with their numbers,
 * so the page words them in each language.
 */
import express from 'express';
import { query } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { PLAN_FEATURES } from '../middleware/plan-gate.js';
import { getFinancialConfig } from '../lib/financial.js';
import { buildReportPdf } from '../lib/report-pdf.js';
import {
  ensureScheduleTables, refreshSchedule, stopSchedule, executeSchedule, nextRunAt, SECTION_KEYS, parseJson, parseList,
} from '../lib/scheduled-reports.js';
import {
  validTimeZone, localDate, localMidnight, dayKey, sec, weekdayOf,
  resolvePeriod, dayIndex, parseFilters, filterSql, ORDER_TYPES,
} from '../lib/report-period.js';
import { codCashSql, codHeldSql, codSettledSql, codTakenSql } from '../lib/cod-cash.js';
import { ensureSignupColumns } from '../lib/merchant-signup.js';
import { ORDER_PAY_METHODS } from '../lib/payment-methods.js';

const router = express.Router();

const num = (v) => Number(v) || 0;
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const pct = (part, whole) => (whole > 0 ? round1((part / whole) * 100) : null);

// "Late" follows the delivery-delay checker: the promised time, else the scheduled time,
// else three hours after pickup (or creation). On time = delivered by that moment.
const DEADLINE = 'COALESCE(o.estimated_delivery_at, o.scheduled_at, COALESCE(o.picked_up_at, o.created_at) + INTERVAL 3 HOUR)';
const DELIVERED_TIMED = "o.status = 'delivered' AND o.delivered_at IS NOT NULL";
// Pickup to drop off; orders picked up without a scan count from creation
const DELIVERY_MIN = 'TIMESTAMPDIFF(MINUTE, COALESCE(o.picked_up_at, o.created_at), o.delivered_at)';
const REVENUE = "CASE WHEN o.status = 'delivered' THEN o.delivery_fee - COALESCE(o.discount, 0) END";
// Cash states as on the COD page and Home (lib/cod-cash.js): with drivers = delivered, not settled yet
// (it used to count only state 1, so cash never recorded by the driver went missing from Reports)
const COD_WITH_DRIVER = codHeldSql('o');
const COD_COLLECTED = codTakenSql('o');
const COD_SETTLED = codSettledSql('o');

const merchantName = (r) => r.company_name || r.full_name || null;
const zoneArea = (r) => r.city || r.emirate || null;
// Grades as on the old Performance page: success rate from 85% excellent, from 60% good
const grade = (successRate) => (successRate == null ? null : successRate >= 85 ? 'excellent' : successRate >= 60 ? 'good' : 'poor');

/** Runs a query that may hit a table some installs lack (wallets, invoices, driver_earnings) */
async function optional(sql, params, fallback = []) {
  try { return await query(sql, params); } catch { return fallback; }
}

async function context(req) {
  const tenantId = req.tenantId;
  const [tenant] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [tenantId]);
  const tz = validTimeZone(tenant?.timezone || 'Asia/Dubai');
  const planSlug = req.subscription?.plan || 'trial';
  const historyDays = req.subscription?.features?.data_retention_days
    || PLAN_FEATURES[planSlug]?.data_retention_days || 30;
  const period = resolvePeriod(req.query, tz, historyDays);
  const filters = parseFilters(req.query);
  const f = filterSql(filters);
  const compare = req.query.compare !== '0' && period.compare !== 'none';
  return { tenantId, tz, currency: tenant?.currency || 'AED', period, filters, f, compare, now: Date.now() };
}

/** WHERE for orders created in [from, to) with the active filters */
function win(ctx, from, to) {
  return {
    sql: `o.tenant_id = ? AND o.created_at >= FROM_UNIXTIME(?) AND o.created_at < FROM_UNIXTIME(?)${ctx.f.sql}`,
    params: [ctx.tenantId, sec(from), sec(to), ...ctx.f.params],
  };
}
const cur = (ctx) => win(ctx, ctx.period.start, ctx.period.end);
const prev = (ctx) => win(ctx, Math.max(ctx.period.prevStart, ctx.period.earliest), ctx.period.prevEnd);

function meta(ctx, tab) {
  const p = ctx.period;
  return {
    tab, range: p.kind, timezone: ctx.tz, currency: ctx.currency, generated_at: ctx.now,
    from: p.start, to: Math.min(p.end, ctx.now), prev_from: p.prevStart, prev_to: p.prevEnd,
    days: p.days.map(ms => dayKey(localDate(ctx.tz, ms))),
    compare: ctx.compare ? p.compare : 'none',
    clamped: p.clamped, history_days: p.historyDays, filtered: ctx.f.active, filters: ctx.filters,
  };
}

/* ── Totals ───────────────────────────────────────────────────────────── */
async function totals(ctx, w) {
  const [r] = await query(
    `SELECT COUNT(*) AS orders,
            SUM(o.status = 'delivered') AS delivered,
            SUM(o.status = 'failed') AS failed,
            SUM(o.status = 'returned') AS returned,
            SUM(o.status = 'cancelled') AS cancelled,
            SUM(${DELIVERED_TIMED}) AS timed,
            SUM(${DELIVERED_TIMED} AND o.delivered_at <= ${DEADLINE}) AS on_time,
            AVG(CASE WHEN ${DELIVERED_TIMED} THEN ${DELIVERY_MIN} END) AS avg_min,
            COALESCE(SUM(${REVENUE}), 0) AS revenue,
            COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.delivery_fee END), 0) AS fees,
            COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN COALESCE(o.discount, 0) END), 0) AS discounts,
            COALESCE(SUM(CASE WHEN ${COD_COLLECTED} THEN ${codCashSql('o')} END), 0) AS cod_collected,
            SUM(${COD_COLLECTED}) AS cod_collected_n,
            COALESCE(SUM(CASE WHEN ${COD_SETTLED} THEN ${codCashSql('o')} END), 0) AS cod_settled,
            SUM(${COD_SETTLED}) AS cod_settled_n,
            COALESCE(SUM(CASE WHEN ${COD_WITH_DRIVER} THEN ${codCashSql('o')} END), 0) AS cod_with_drivers,
            SUM(${COD_WITH_DRIVER}) AS cod_with_drivers_n,
            COUNT(DISTINCT CASE WHEN ${COD_WITH_DRIVER} THEN o.driver_id END) AS cod_drivers,
            MAX(CASE WHEN ${COD_WITH_DRIVER} THEN TIMESTAMPDIFF(DAY, o.delivered_at, NOW()) END) AS cod_oldest_days,
            COUNT(DISTINCT o.driver_id) AS drivers,
            COUNT(DISTINCT o.client_id) AS merchants,
            COUNT(DISTINCT o.zone_id) AS zones
     FROM orders o WHERE ${w.sql}`,
    w.params
  );
  const orders = num(r?.orders);
  const delivered = num(r?.delivered);
  const failed = num(r?.failed);
  const returned = num(r?.returned);
  const cancelled = num(r?.cancelled);
  const finished = delivered + failed + returned;
  return {
    orders, delivered, failed, returned, cancelled,
    in_progress: Math.max(0, orders - delivered - failed - returned - cancelled),
    finished,
    success_rate: pct(delivered, finished),
    on_time_rate: pct(num(r?.on_time), num(r?.timed)),
    avg_delivery_min: r?.avg_min == null ? null : Math.round(num(r.avg_min)),
    revenue: round2(r?.revenue), fees: round2(r?.fees), discounts: round2(r?.discounts),
    cod: {
      collected: round2(r?.cod_collected), collected_count: num(r?.cod_collected_n),
      settled: round2(r?.cod_settled), settled_count: num(r?.cod_settled_n),
      with_drivers: round2(r?.cod_with_drivers), with_drivers_count: num(r?.cod_with_drivers_n),
      drivers: num(r?.cod_drivers), oldest_days: r?.cod_oldest_days == null ? null : num(r.cod_oldest_days),
    },
    drivers: num(r?.drivers), merchants: num(r?.merchants), zones: num(r?.zones),
  };
}

/* Cash with drivers is what they hold NOW, whatever the period (release 1.1, N2): counting only orders
   created in the period hid older cash, and the oldest days with it. The filters still apply. */
const heldWin = (ctx) => ({ sql: `o.tenant_id = ?${ctx.f.sql}`, params: [ctx.tenantId, ...ctx.f.params] });
async function codHeldNow(ctx) {
  const w = heldWin(ctx);
  const [r] = await query(
    `SELECT COALESCE(SUM(${codCashSql('o')}), 0) AS amount, COUNT(*) AS n, COUNT(DISTINCT o.driver_id) AS drivers,
            MAX(TIMESTAMPDIFF(DAY, o.delivered_at, NOW())) AS oldest_days
     FROM orders o WHERE ${w.sql} AND ${COD_WITH_DRIVER}`, w.params);
  return { with_drivers: round2(r?.amount), with_drivers_count: num(r?.n), drivers: num(r?.drivers),
           oldest_days: r?.oldest_days == null ? null : num(r.oldest_days) };
}

async function totalsPair(ctx) {
  const [now, before, held] = await Promise.all([totals(ctx, cur(ctx)), ctx.compare ? totals(ctx, prev(ctx)) : null, codHeldNow(ctx)]);
  Object.assign(now.cod, held);
  return { cur: now, prev: before };
}

/* ── Per-day series, busiest hours, speed by weekday ──────────────────────
 * Half-hour buckets keep the rows few and still land on the right local day and hour
 * for whole- and half-hour time zones. */
async function buckets(ctx, w) {
  return query(
    `SELECT FLOOR(UNIX_TIMESTAMP(o.created_at) / 1800) AS b,
            COUNT(*) AS total,
            SUM(o.status = 'delivered') AS delivered,
            SUM(o.status IN ('failed','returned')) AS failed,
            COALESCE(SUM(${REVENUE}), 0) AS revenue,
            COALESCE(SUM(CASE WHEN ${DELIVERED_TIMED} THEN ${DELIVERY_MIN} END), 0) AS min_sum,
            SUM(${DELIVERED_TIMED}) AS min_n
     FROM orders o WHERE ${w.sql} GROUP BY b`,
    w.params
  );
}

function shapeSeries(ctx, rows, prevRows) {
  const p = ctx.period;
  const out = p.days.map((ms) => ({
    date: dayKey(localDate(ctx.tz, ms)), total: 0, delivered: 0, failed: 0, other: 0, revenue: 0,
    prev_total: ctx.compare ? 0 : null, prev_revenue: ctx.compare ? 0 : null,
  }));
  const weekdays = p.days.map(ms => weekdayOf(ctx.tz, ms));
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
  const wdMin = Array.from({ length: 7 }, () => ({ sum: 0, n: 0 }));
  for (const r of rows) {
    const ms = num(r.b) * 1800000;
    const i = dayIndex(p.days, p.end, ms);
    if (i < 0) continue;
    const o = out[i];
    o.total += num(r.total); o.delivered += num(r.delivered); o.failed += num(r.failed);
    o.revenue += num(r.revenue);
    const hour = Math.min(23, Math.max(0, Math.floor((ms - p.days[i]) / 3600000)));
    heat[weekdays[i]][hour] += num(r.total);
    wdMin[weekdays[i]].sum += num(r.min_sum); wdMin[weekdays[i]].n += num(r.min_n);
  }
  for (const r of prevRows || []) {
    const ms = num(r.b) * 1800000;
    const i = dayIndex(p.prevDays, p.prevEnd, ms);
    if (i < 0 || i >= out.length) continue;
    out[i].prev_total += num(r.total); out[i].prev_revenue += num(r.revenue);
  }
  for (const o of out) { o.other = Math.max(0, o.total - o.delivered - o.failed); o.revenue = round2(o.revenue); if (o.prev_revenue != null) o.prev_revenue = round2(o.prev_revenue); }
  let peak = null;
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h += 2) {
    const v = heat[d][h] + heat[d][h + 1];
    if (v > 0 && (!peak || v > peak.orders)) peak = { weekday: d, hour: h, orders: v };
  }
  const weekdayAvg = wdMin.map(x => (x.n ? { avg_min: Math.round(x.sum / x.n), delivered: x.n } : { avg_min: null, delivered: 0 }));
  return { series: out, heatmap: { cells: heat, peak }, weekdayAvg };
}

async function seriesPack(ctx) {
  const [rows, prevRows] = await Promise.all([buckets(ctx, cur(ctx)), ctx.compare ? buckets(ctx, prev(ctx)) : []]);
  return shapeSeries(ctx, rows, prevRows);
}

/* ── Breakdowns ───────────────────────────────────────────────────────── */
async function failureReasons(ctx, limit = 8) {
  const w = cur(ctx);
  const rows = await query(
    `SELECT LEFT(COALESCE(NULLIF(TRIM(o.failure_reason), ''), 'unspecified'), 120) AS reason, COUNT(*) AS n
     FROM orders o WHERE ${w.sql} AND o.status IN ('failed','returned')
     GROUP BY reason ORDER BY n DESC LIMIT ${Number(limit) | 0}`,
    w.params
  );
  return rows.map(r => ({ reason: r.reason, count: num(r.n) }));
}

async function merchants(ctx, limit) {
  const w = cur(ctx);
  const [rows, [count]] = await Promise.all([
    query(
      `SELECT o.client_id AS id, c.company_name, c.full_name, COUNT(*) AS orders,
              SUM(o.status = 'delivered') AS delivered,
              SUM(o.status IN ('failed','returned')) AS failed,
              COALESCE(SUM(${REVENUE}), 0) AS revenue,
              COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.delivery_fee END), 0) AS fees,
              COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN COALESCE(o.discount, 0) END), 0) AS discounts,
              COALESCE(SUM(CASE WHEN ${COD_COLLECTED} THEN ${codCashSql('o')} END), 0) AS cod_collected,
              COALESCE(SUM(CASE WHEN ${COD_WITH_DRIVER} THEN ${codCashSql('o')} END), 0) AS cod_due
       FROM orders o LEFT JOIN clients c ON c.id = o.client_id
       WHERE ${w.sql}
       GROUP BY o.client_id, c.company_name, c.full_name
       ORDER BY orders DESC, revenue DESC LIMIT ${Number(limit) | 0}`,
      w.params
    ),
    query(`SELECT COUNT(DISTINCT o.client_id) AS n, COUNT(*) AS orders FROM orders o WHERE ${w.sql}`, w.params),
  ]);
  const total = num(count?.orders);
  return {
    total: num(count?.n),
    rows: rows.map(r => {
      const delivered = num(r.delivered);
      const finished = delivered + num(r.failed);
      return {
        id: r.id, name: merchantName(r), orders: num(r.orders), share: pct(num(r.orders), total),
        delivered, failed: num(r.failed), success_rate: pct(delivered, finished),
        revenue: round2(r.revenue), fees: round2(r.fees), discounts: round2(r.discounts),
        cod_collected: round2(r.cod_collected), cod_due: round2(r.cod_due),
      };
    }),
  };
}

async function zones(ctx, limit, w = cur(ctx)) {
  const [rows, [count]] = await Promise.all([
    query(
      `SELECT o.zone_id AS id, z.name, z.city, z.emirate, COUNT(*) AS orders,
              SUM(o.status = 'delivered') AS delivered,
              SUM(o.status IN ('failed','returned')) AS failed,
              AVG(CASE WHEN ${DELIVERED_TIMED} THEN ${DELIVERY_MIN} END) AS avg_min,
              SUM(${DELIVERED_TIMED}) AS timed,
              SUM(${DELIVERED_TIMED} AND o.delivered_at <= ${DEADLINE}) AS on_time,
              COALESCE(SUM(${REVENUE}), 0) AS revenue
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id
       WHERE ${w.sql}
       GROUP BY o.zone_id, z.name, z.city, z.emirate
       ORDER BY orders DESC LIMIT ${Number(limit) | 0}`,
      w.params
    ),
    query(`SELECT COUNT(DISTINCT o.zone_id) AS n, COUNT(*) AS orders, SUM(o.zone_id IS NULL) AS no_zone FROM orders o WHERE ${w.sql}`, w.params),
  ]);
  const total = num(count?.orders);
  const list = rows.map(r => {
    const delivered = num(r.delivered);
    return {
      id: r.id, name: r.name || null, area: zoneArea(r), orders: num(r.orders), share: pct(num(r.orders), total),
      delivered, failed: num(r.failed), success_rate: pct(delivered, delivered + num(r.failed)),
      on_time_rate: pct(num(r.on_time), num(r.timed)),
      avg_delivery_min: r.avg_min == null ? null : Math.round(num(r.avg_min)), revenue: round2(r.revenue),
    };
  });
  const shown = list.reduce((s, z) => s + z.orders, 0);
  const noZone = num(count?.no_zone);
  const noZoneShown = list.some(z => z.id == null);
  const hiddenZones = Math.max(0, num(count?.n) - list.filter(z => z.id != null).length);
  return {
    total: num(count?.n), orders: total, other_orders: Math.max(0, total - shown), rows: list,
    hidden_zones: hiddenZones, hidden_orders: Math.max(0, total - shown - (noZoneShown ? 0 : noZone)), no_zone_orders: noZoneShown ? 0 : noZone,
  };
}

async function drivers(ctx, limit) {
  const w = cur(ctx);
  const rows = await query(
    `SELECT o.driver_id AS id, d.full_name AS name, COUNT(*) AS orders,
            SUM(o.status = 'delivered') AS delivered,
            SUM(o.status IN ('failed','returned')) AS failed,
            SUM(${DELIVERED_TIMED}) AS timed,
            SUM(${DELIVERED_TIMED} AND o.delivered_at <= ${DEADLINE}) AS on_time,
            AVG(CASE WHEN ${DELIVERED_TIMED} THEN ${DELIVERY_MIN} END) AS avg_min
     FROM orders o JOIN drivers d ON d.id = o.driver_id AND d.tenant_id = o.tenant_id
     WHERE ${w.sql} AND o.driver_id IS NOT NULL
     GROUP BY o.driver_id, d.full_name
     ORDER BY delivered DESC, orders DESC LIMIT ${Number(limit) | 0}`,
    w.params
  );
  if (!rows.length) return { total: 0, rows: [] };
  const ids = rows.map(r => r.id);
  const inIds = `o.driver_id IN (${ids.map(() => '?').join(', ')})`;
  const [zoneRows, codRows, earnRows, [count]] = await Promise.all([
    query(
      `SELECT o.driver_id AS id, z.name AS zone, COUNT(*) AS n
       FROM orders o JOIN zones z ON z.id = o.zone_id
       WHERE ${w.sql} AND ${inIds} GROUP BY o.driver_id, z.name ORDER BY n DESC`,
      [...w.params, ...ids]
    ),
    query(
      `SELECT o.driver_id AS id, COALESCE(SUM(${codCashSql('o')}), 0) AS amount, COUNT(*) AS n
       FROM orders o WHERE ${heldWin(ctx).sql} AND ${COD_WITH_DRIVER} AND ${inIds} GROUP BY o.driver_id`,
      [...heldWin(ctx).params, ...ids]
    ),
    optional(
      `SELECT de.driver_id AS id, COALESCE(SUM(COALESCE(de.net_amount, de.amount)), 0) AS amount
       FROM driver_earnings de JOIN orders o ON o.id = de.order_id AND o.tenant_id = de.tenant_id
       WHERE ${earnWinCur(ctx).sql} AND ${inIds.replace('o.driver_id', 'de.driver_id')}
       GROUP BY de.driver_id`,
      [...earnWinCur(ctx).params, ...ids]
    ),
    query(`SELECT COUNT(DISTINCT o.driver_id) AS n FROM orders o WHERE ${w.sql} AND o.driver_id IS NOT NULL`, w.params),
  ]);
  const zonesBy = new Map();
  for (const z of zoneRows) { const list = zonesBy.get(z.id) || []; if (list.length < 2) list.push(z.zone); zonesBy.set(z.id, list); }
  const codBy = new Map(codRows.map(r => [r.id, { amount: round2(r.amount), orders: num(r.n) }]));
  const earnBy = new Map(earnRows.map(r => [r.id, round2(r.amount)]));
  return {
    total: num(count?.n),
    rows: rows.map(r => {
      const delivered = num(r.delivered);
      const failed = num(r.failed);
      const success = pct(delivered, delivered + failed);
      return {
        id: r.id, name: r.name, zones: zonesBy.get(r.id) || [], orders: num(r.orders), delivered, failed,
        success_rate: success, on_time_rate: pct(num(r.on_time), num(r.timed)),
        avg_delivery_min: r.avg_min == null ? null : Math.round(num(r.avg_min)),
        cod_held: codBy.get(r.id)?.amount || 0, earnings: earnBy.get(r.id) ?? null, grade: grade(success),
      };
    }),
  };
}

async function deliveryTimeBuckets(ctx) {
  const w = cur(ctx);
  const [r] = await query(
    `SELECT SUM(m < 30) AS b0, SUM(m >= 30 AND m < 60) AS b1, SUM(m >= 60 AND m < 120) AS b2,
            SUM(m >= 120 AND m < 240) AS b3, SUM(m >= 240) AS b4, COUNT(*) AS n
     FROM (SELECT ${DELIVERY_MIN} AS m FROM orders o WHERE ${w.sql} AND ${DELIVERED_TIMED}) t`,
    w.params
  );
  const keys = ['under_30', '30_60', '60_120', '120_240', 'over_240'];
  const n = num(r?.n);
  return {
    delivered: n,
    within_hour: pct(num(r?.b0) + num(r?.b1), n),
    buckets: keys.map((key, i) => ({ key, count: num(r?.[`b${i}`]), share: pct(num(r?.[`b${i}`]), n) })),
  };
}

async function orderTypes(ctx) {
  const w = cur(ctx);
  const rows = await query(
    `SELECT o.order_type AS type, COUNT(*) AS orders, SUM(o.status = 'delivered') AS delivered,
            SUM(o.status IN ('failed','returned')) AS failed,
            AVG(CASE WHEN ${DELIVERED_TIMED} THEN ${DELIVERY_MIN} END) AS avg_min
     FROM orders o WHERE ${w.sql} GROUP BY o.order_type ORDER BY orders DESC`,
    w.params
  );
  const total = rows.reduce((s, r) => s + num(r.orders), 0);
  return rows.map(r => ({
    type: ORDER_TYPES.includes(r.type) ? r.type : 'standard', orders: num(r.orders), share: pct(num(r.orders), total),
    delivered: num(r.delivered), success_rate: pct(num(r.delivered), num(r.delivered) + num(r.failed)),
    avg_delivery_min: r.avg_min == null ? null : Math.round(num(r.avg_min)),
  }));
}

/* ── Revenue projection: a straight line through the last 90 days ────────── */
async function projection(ctx) {
  const today = localDate(ctx.tz, ctx.now);
  const todayStart = localMidnight(ctx.tz, today.y, today.m, today.d);
  const from = Math.max(localMidnight(ctx.tz, today.y, today.m, today.d - 90), ctx.period.earliest);
  const days = [];
  for (let i = 0; ; i++) { const s = localDate(ctx.tz, from); const ms = localMidnight(ctx.tz, s.y, s.m, s.d + i); if (ms >= todayStart) break; days.push(ms); }
  if (!days.length) return { enough: false, days_with_orders: 0 };
  const w = win(ctx, days[0], todayStart);
  const rows = await query(
    `SELECT FLOOR(UNIX_TIMESTAMP(o.created_at) / 1800) AS b, COALESCE(SUM(${REVENUE}), 0) AS revenue
     FROM orders o WHERE ${w.sql} GROUP BY b`,
    w.params
  );
  const daily = days.map(() => 0);
  for (const r of rows) { const i = dayIndex(days, todayStart, num(r.b) * 1800000); if (i >= 0) daily[i] += num(r.revenue); }
  const first = daily.findIndex(v => v > 0);
  const pts = first < 0 ? [] : daily.slice(first);
  const withOrders = pts.filter(v => v > 0).length;
  if (withOrders < 7) return { enough: false, days_with_orders: withOrders };
  const n = pts.length;
  const mx = (n - 1) / 2;
  const my = pts.reduce((s, v) => s + v, 0) / n;
  let sxy = 0; let sxx = 0;
  pts.forEach((v, i) => { sxy += (i - mx) * (v - my); sxx += (i - mx) ** 2; });
  const slope = sxx ? sxy / sxx : 0;
  const next = Array.from({ length: 30 }, (_, k) => round2(Math.max(0, my + slope * (n + k - mx))));
  const past = daily.slice(-30).map(round2);
  const total = round2(next.reduce((s, v) => s + v, 0));
  const last30 = past.reduce((s, v) => s + v, 0);
  return { enough: true, days_with_orders: withOrders, total, last_30: round2(last30), change_pct: last30 > 0 ? round1(((total - last30) / last30) * 100) : null, past, next };
}

/* ── Rule-based highlights (Overview) ─────────────────────────────────── */
async function highlights(ctx, t, pack, merchantRows) {
  const out = [];
  const { cur: c, prev: p } = t;
  const change = (a, b) => (b > 0 ? round1(((a - b) / b) * 100) : null);
  if (c.cod.with_drivers > 0) {
    out.push({ id: 'cod_unsettled', tone: 'warning', rank: 1, params: { amount: c.cod.with_drivers, orders: c.cod.with_drivers_count, drivers: c.cod.drivers, oldest_days: c.cod.oldest_days } });
  }
  const failPct = pct(c.failed + c.returned, c.finished);
  if (c.finished >= 30 && failPct != null && failPct > 5) {
    out.push({ id: failPct > 15 ? 'failure_rate_high' : 'failure_rate', tone: failPct > 15 ? 'danger' : 'warning', rank: failPct > 15 ? 2 : 9, params: { pct: failPct, failed: c.failed + c.returned } });
  }
  if (ctx.compare && p) {
    // The zone whose failed deliveries grew the most
    const [zc, zp] = await Promise.all([
      query(`SELECT o.zone_id AS id, z.name, COUNT(*) AS n FROM orders o JOIN zones z ON z.id = o.zone_id WHERE ${cur(ctx).sql} AND o.status IN ('failed','returned') GROUP BY o.zone_id, z.name`, cur(ctx).params),
      query(`SELECT o.zone_id AS id, COUNT(*) AS n FROM orders o WHERE ${prev(ctx).sql} AND o.status IN ('failed','returned') AND o.zone_id IS NOT NULL GROUP BY o.zone_id`, prev(ctx).params),
    ]);
    const before = new Map(zp.map(r => [r.id, num(r.n)]));
    let worst = null;
    for (const z of zc) {
      const now = num(z.n); const was = before.get(z.id) || 0;
      if (now >= 10 && now >= was * 1.5 && (!worst || now - was > worst.now - worst.was)) worst = { id: z.id, zone: z.name, now, was };
    }
    if (worst) {
      const [top] = await query(
        `SELECT LEFT(COALESCE(NULLIF(TRIM(o.failure_reason), ''), 'unspecified'), 120) AS reason, COUNT(*) AS n
         FROM orders o WHERE ${cur(ctx).sql} AND o.status IN ('failed','returned') AND o.zone_id = ?
         GROUP BY reason ORDER BY n DESC LIMIT 1`,
        [...cur(ctx).params, worst.id]
      );
      out.push({ id: 'zone_failures_up', tone: 'warning', rank: 3, params: { zone: worst.zone, failed: worst.now, prev: worst.was, reason: top?.reason || null } });
    }
    const oc = change(c.orders, p.orders);
    if (p.orders >= 20 && oc != null && Math.abs(oc) >= 10) out.push({ id: oc > 0 ? 'orders_up' : 'orders_down', tone: oc > 0 ? 'success' : 'warning', rank: oc > 0 ? 7 : 4, params: { pct: oc, orders: c.orders, prev: p.orders } });
    if (c.on_time_rate != null && p.on_time_rate != null && c.on_time_rate <= p.on_time_rate - 5) out.push({ id: 'on_time_down', tone: 'warning', rank: 5, params: { rate: c.on_time_rate, prev: p.on_time_rate } });
    const rc = change(c.revenue, p.revenue);
    if (p.revenue > 0 && rc != null && Math.abs(rc) >= 10) out.push({ id: rc > 0 ? 'revenue_up' : 'revenue_down', tone: rc > 0 ? 'success' : 'warning', rank: rc > 0 ? 8 : 6, params: { pct: rc, revenue: c.revenue, prev: p.revenue } });
  }
  // The slowest weekday, when it is clearly slower than the rest
  const overall = c.avg_delivery_min;
  if (overall) {
    let slow = null;
    pack.weekdayAvg.forEach((w, d) => { if (w.delivered >= 20 && w.avg_min >= overall * 1.2 && (!slow || w.avg_min > slow.avg_min)) slow = { weekday: d, avg_min: w.avg_min }; });
    if (slow) out.push({ id: 'slow_weekday', tone: 'info', rank: 7, params: { weekday: slow.weekday, avg_min: slow.avg_min, overall_min: overall } });
  }
  const top = merchantRows[0];
  if (top && c.revenue > 0 && merchantRows.length > 1) {
    const share = pct(top.revenue, c.revenue);
    if (share >= 50) out.push({ id: 'concentration', tone: 'brand', rank: 10, params: { merchant: top.name, pct: share } });
  }
  return out.sort((a, b) => a.rank - b.rank).slice(0, 4).map(({ rank, ...h }) => h);
}

/* ── Finance pieces ───────────────────────────────────────────────────── */
/* Driver pay counts on the day it was earned (driver_earnings.created_at), not the day the order was
   created (release 1.1, N3), like the Driver earnings page. The filters (merchant, zone...) still apply. */
function earnWin(ctx, from, to) {
  return {
    sql: `de.tenant_id = ? AND de.status <> 'cancelled' AND de.created_at >= FROM_UNIXTIME(?) AND de.created_at < FROM_UNIXTIME(?)${ctx.f.sql}`,
    params: [ctx.tenantId, sec(from), sec(to), ...ctx.f.params],
  };
}
const earnWinCur = (ctx) => earnWin(ctx, ctx.period.start, ctx.period.end);
const earnWinPrev = (ctx) => earnWin(ctx, Math.max(ctx.period.prevStart, ctx.period.earliest), ctx.period.prevEnd);

async function driverEarnings(ctx, ew) {
  const [r] = await optional(
    `SELECT COALESCE(SUM(COALESCE(de.net_amount, de.amount)), 0) AS amount,
            COALESCE(SUM(CASE WHEN de.status = 'pending' THEN COALESCE(de.net_amount, de.amount) END), 0) AS unpaid
     FROM driver_earnings de JOIN orders o ON o.id = de.order_id AND o.tenant_id = de.tenant_id
     WHERE ${ew.sql}`,
    ew.params, [{}]
  );
  return { amount: round2(r?.amount), unpaid: round2(r?.unpaid) };
}

async function earningsBuckets(ctx, ew) {
  return optional(
    `SELECT FLOOR(UNIX_TIMESTAMP(de.created_at) / 1800) AS b, COALESCE(SUM(COALESCE(de.net_amount, de.amount)), 0) AS amount
     FROM driver_earnings de JOIN orders o ON o.id = de.order_id AND o.tenant_id = de.tenant_id
     WHERE ${ew.sql} GROUP BY b`,
    ew.params
  );
}

async function codHolders(ctx, limit = 5) {
  const w = heldWin(ctx); // what drivers hold now, whatever the period (N2)
  const rows = await query(
    `SELECT o.driver_id AS id, d.full_name AS name, COALESCE(SUM(${codCashSql('o')}), 0) AS amount, COUNT(*) AS n,
            MAX(TIMESTAMPDIFF(DAY, o.delivered_at, NOW())) AS oldest_days
     FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id
     WHERE ${w.sql} AND ${COD_WITH_DRIVER}
     GROUP BY o.driver_id, d.full_name ORDER BY amount DESC`,
    w.params
  );
  const list = rows.map(r => ({ id: r.id, name: r.name || null, amount: round2(r.amount), orders: num(r.n), oldest_days: num(r.oldest_days) }));
  const rest = list.slice(limit);
  return { rows: list.slice(0, limit), rest: { drivers: rest.length, amount: round2(rest.reduce((s, r) => s + r.amount, 0)), orders: rest.reduce((s, r) => s + r.orders, 0) } };
}

async function paymentMethods(ctx) {
  const w = cur(ctx);
  const rows = await query(`SELECT o.payment_method AS method, COUNT(*) AS n FROM orders o WHERE ${w.sql} GROUP BY o.payment_method ORDER BY n DESC`, w.params);
  const total = rows.reduce((s, r) => s + num(r.n), 0);
  return rows.map(r => ({ method: r.method || 'unknown', orders: num(r.n), share: pct(num(r.n), total) }));
}

/** The money checks the old Discrepancies report ran, as rule ids */
async function moneyChecks(ctx) {
  const checks = [];
  const [wallet] = await optional('SELECT balance FROM wallets WHERE tenant_id = ?', [ctx.tenantId]);
  if (wallet) {
    const [tx] = await optional(
      `SELECT COALESCE(SUM(CASE WHEN type IN ('topup','cod_settled','prepaid_settled','driver_settlement_in','driver_advance_void') THEN amount ELSE 0 END), 0) AS credits,
              COALESCE(SUM(CASE WHEN type IN ('withdrawal','driver_settlement_out','driver_advance') THEN ABS(amount) ELSE 0 END), 0) AS debits
       FROM wallet_transactions WHERE tenant_id = ?`, [ctx.tenantId], [{}]);
    const expected = num(tx?.credits) - num(tx?.debits);
    const actual = num(wallet.balance);
    if (tx && Math.abs(expected - actual) > 0.01) checks.push({ id: 'wallet_mismatch', tone: 'danger', params: { actual: round2(actual), expected: round2(expected), diff: round2(actual - expected) } });
  }
  // Invoice and payout checks look at the orders of the chosen period and filters (release 1.1, N4);
  // the wallet check above is the whole ledger, so it stays company wide
  const w = cur(ctx);
  const invoices = await optional(
    `SELECT i.invoice_number, i.total_amount AS invoice_total, o.order_number, o.total_amount AS order_total
     FROM invoices i JOIN orders o ON i.order_id = o.id AND o.tenant_id = i.tenant_id
     WHERE ${w.sql} AND ABS(i.total_amount - o.total_amount) > 0.01 ORDER BY i.id DESC LIMIT 3`, w.params);
  for (const m of invoices) checks.push({ id: 'invoice_mismatch', tone: 'warning', params: { invoice: m.invoice_number, order: m.order_number, invoice_total: round2(m.invoice_total), order_total: round2(m.order_total) } });
  const negative = await optional(`SELECT o.order_number, o.net_payable FROM orders o WHERE ${w.sql} AND o.net_payable < 0 ORDER BY o.id DESC LIMIT 3`, w.params);
  for (const n of negative) checks.push({ id: 'negative_payout', tone: 'warning', params: { order: n.order_number, amount: round2(n.net_payable) } });
  return checks;
}

async function vatSummary(ctx) {
  let config = { vatEnabled: false, vatRate: 0 };
  try { config = await getFinancialConfig(ctx.tenantId); } catch { /* defaults */ }
  if (!config?.vatEnabled) return { enabled: false };
  const w = cur(ctx);
  const [r] = await optional(`SELECT COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.vat_amount END), 0) AS vat FROM orders o WHERE ${w.sql}`, w.params, [{}]);
  return { enabled: true, rate: num(config.vatRate), amount: round2(r?.vat) };
}

/* ── Drivers follow ups ───────────────────────────────────────────────── */
async function followUps(ctx, rows, overallMin) {
  const out = [];
  const weak = rows.filter(r => r.delivered + r.failed >= 20 && r.success_rate != null && r.success_rate < 85).sort((a, b) => b.failed - a.failed);
  for (const r of weak.slice(0, 2)) out.push({ id: 'driver_low_success', tone: 'warning', params: { driver: r.name, failed: r.failed, finished: r.delivered + r.failed, rate: r.success_rate } });
  const most = [...rows].sort((a, b) => b.failed - a.failed)[0];
  if (most && most.failed >= 10 && !out.some(o => o.params.driver === most.name)) out.push({ id: 'driver_most_failures', tone: 'warning', params: { driver: most.name, failed: most.failed, zone: most.zones[0] || null } });
  if (overallMin) {
    const slow = rows.filter(r => r.delivered >= 20 && r.avg_delivery_min >= overallMin * 1.3).sort((a, b) => b.avg_delivery_min - a.avg_delivery_min)[0];
    if (slow) out.push({ id: 'driver_slow', tone: 'info', params: { driver: slow.name, avg_min: slow.avg_delivery_min, overall_min: overallMin } });
  }
  if (!ctx.filters.driver_id.length) {
    const w = cur(ctx);
    const idle = await query(
      `SELECT d.full_name AS name,
              (SELECT UNIX_TIMESTAMP(MAX(x.delivered_at)) FROM orders x WHERE x.driver_id = d.id AND x.tenant_id = d.tenant_id) AS last_ts
       FROM drivers d
       WHERE d.tenant_id = ? AND d.is_active = 1
         AND NOT EXISTS (SELECT 1 FROM orders o WHERE ${w.sql} AND o.driver_id = d.id)
       ORDER BY d.full_name LIMIT 50`,
      [ctx.tenantId, ...w.params]
    );
    if (idle.length) out.push({ id: 'drivers_idle', tone: 'info', params: { count: idle.length, names: idle.slice(0, 4).map(r => r.name), last_delivery: Math.max(0, ...idle.map(r => num(r.last_ts))) * 1000 || null } });
  }
  return out.slice(0, 4);
}

/* ── Tabs ─────────────────────────────────────────────────────────────── */
const TABS = {
  async overview(ctx) {
    const [t, pack, reasons, merch, drv, zn, proj] = await Promise.all([
      totalsPair(ctx), seriesPack(ctx), failureReasons(ctx, 6), merchants(ctx, 5), drivers(ctx, 5), zones(ctx, 6), projection(ctx),
    ]);
    return {
      kpis: t, series: pack.series, heatmap: pack.heatmap, reasons,
      merchants: merch, drivers: drv, zones: zn, projection: proj,
      highlights: await highlights(ctx, t, pack, merch.rows),
    };
  },

  async deliveries(ctx) {
    const [t, pack, reasons, types, times] = await Promise.all([
      totalsPair(ctx), seriesPack(ctx), failureReasons(ctx, 10), orderTypes(ctx), deliveryTimeBuckets(ctx),
    ]);
    return { kpis: t, series: pack.series, heatmap: pack.heatmap, weekday_speed: pack.weekdayAvg, reasons, order_types: types, delivery_time: times };
  },

  async drivers(ctx) {
    const [t, list, times, zn, [team]] = await Promise.all([
      totalsPair(ctx), drivers(ctx, 200), deliveryTimeBuckets(ctx), zones(ctx, 12),
      query('SELECT COUNT(*) AS n FROM drivers WHERE tenant_id = ? AND is_active = 1', [ctx.tenantId]),
    ]);
    const speed = zn.rows.filter(z => z.id != null && z.avg_delivery_min != null && z.delivered >= 5).sort((a, b) => a.avg_delivery_min - b.avg_delivery_min).slice(0, 8);
    return {
      kpis: t, team: num(team?.n), leaderboard: list, delivery_time: times,
      speed_by_zone: speed.map(z => ({ id: z.id, name: z.name, area: z.area, avg_delivery_min: z.avg_delivery_min, delivered: z.delivered })),
      follow_ups: await followUps(ctx, list.rows, t.cur.avg_delivery_min),
    };
  },

  async merchants(ctx) {
    const [t, list] = await Promise.all([totalsPair(ctx), merchants(ctx, 200)]);
    return { kpis: t, merchants: list };
  },

  async zones(ctx) {
    const [t, list] = await Promise.all([totalsPair(ctx), zones(ctx, 200)]);
    return { kpis: t, zones: list };
  },

  async finance(ctx) {
    const [t, rows, prevRows, earnRows, earn, earnPrev, holders, methods, merch, zn, checks, vat] = await Promise.all([
      totalsPair(ctx), buckets(ctx, cur(ctx)), ctx.compare ? buckets(ctx, prev(ctx)) : [],
      earningsBuckets(ctx, earnWinCur(ctx)), driverEarnings(ctx, earnWinCur(ctx)), ctx.compare ? driverEarnings(ctx, earnWinPrev(ctx)) : null,
      codHolders(ctx, 5), paymentMethods(ctx), merchants(ctx, 8), zones(ctx, 50), moneyChecks(ctx), vatSummary(ctx),
    ]);
    const pack = shapeSeries(ctx, rows, prevRows);
    const p = ctx.period;
    const series = pack.series.map(s => ({ date: s.date, revenue: s.revenue, driver_earnings: 0, prev_revenue: s.prev_revenue }));
    for (const r of earnRows) { const i = dayIndex(p.days, p.end, num(r.b) * 1800000); if (i >= 0) series[i].driver_earnings += num(r.amount); }
    for (const s of series) s.driver_earnings = round2(s.driver_earnings);
    const kept = (rev, e) => round2(rev - (e?.amount || 0));
    const byRevenue = [...zn.rows].sort((a, b) => b.revenue - a.revenue).filter(z => z.revenue > 0);
    const totalRev = t.cur.revenue;
    return {
      kpis: t,
      earnings: { cur: earn, prev: earnPrev },
      margin: { cur: kept(t.cur.revenue, earn), prev: t.prev ? kept(t.prev.revenue, earnPrev) : null, cur_pct: pct(kept(t.cur.revenue, earn), t.cur.revenue), prev_pct: t.prev ? pct(kept(t.prev.revenue, earnPrev), t.prev.revenue) : null },
      series,
      statement: { fees: t.cur.fees, discounts: t.cur.discounts, revenue: t.cur.revenue, driver_earnings: earn.amount, kept: kept(t.cur.revenue, earn), vat },
      cod: { ...t.cur.cod, holders },
      payment_methods: methods,
      merchants: merch,
      revenue_by_zone: byRevenue.slice(0, 6).map(z => ({ id: z.id, name: z.name, area: z.area, revenue: z.revenue, share: pct(z.revenue, totalRev) })),
      checks,
    };
  },
};

// GET /api/reports/v2/options — what the filter menus list
router.get('/options', authMiddleware, async (req, res) => {
  try {
    const t = req.tenantId;
    // Merchants the company OK'd (release 1.8e, R9), and any merchant with orders: a sign up waiting for the OK or
    // declined isn't a merchant to report on (the Reports filter and the Scheduled reports editor read this list)
    await ensureSignupColumns();
    const [clients, drv, zn] = await Promise.all([
      query(`SELECT id, company_name, full_name FROM clients WHERE tenant_id = ?
               AND (approval = 'approved' OR EXISTS (SELECT 1 FROM orders o WHERE o.client_id = clients.id AND o.tenant_id = clients.tenant_id))
             ORDER BY COALESCE(NULLIF(company_name, ''), full_name) LIMIT 500`, [t]),
      query('SELECT id, full_name AS name, is_active FROM drivers WHERE tenant_id = ? ORDER BY full_name LIMIT 500', [t]),
      query('SELECT id, name, city, emirate FROM zones WHERE tenant_id = ? ORDER BY name LIMIT 500', [t]),
    ]);
    return res.json({ success: true, data: {
      merchants: clients.map(c => ({ id: c.id, name: merchantName(c) })),
      drivers: drv.map(d => ({ id: d.id, name: d.name, active: !!d.is_active })),
      zones: zn.map(z => ({ id: z.id, name: z.name, area: zoneArea(z) })),
      order_types: ORDER_TYPES,
      payment_methods: ORDER_PAY_METHODS,
    } });
  } catch (err) {
    console.error('Reports v2 options error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load report filters' });
  }
});

/* ── CSV export: one row per order ────────────────────────────────────── */
const BOM = String.fromCharCode(0xfeff); // Excel reads the file as UTF-8 only with it
const CSV_COLUMNS = ['order_number', 'created', 'status', 'merchant', 'driver', 'zone', 'order_type', 'payment_method',
  'delivery_fee', 'discount', 'cod_amount', 'cod_status', 'picked_up', 'delivered', 'delivery_minutes', 'on_time',
  'failure_reason', 'recipient_area', 'recipient_emirate'];
const csvCell = (v) => {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never let a spreadsheet run a cell as a formula
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One row per order in the period, with the filters (route below and scheduled emails) */
async function ordersCsv(ctx) {
  const w = cur(ctx);
  const rows = await query(
    `SELECT o.order_number, UNIX_TIMESTAMP(o.created_at) AS created_ts, o.status,
            c.company_name, c.full_name AS client_name, d.full_name AS driver_name, z.name AS zone_name,
            o.order_type, o.payment_method, o.delivery_fee, o.discount, o.cod_amount, o.cod_collected,
            UNIX_TIMESTAMP(o.picked_up_at) AS picked_ts, UNIX_TIMESTAMP(o.delivered_at) AS delivered_ts,
            CASE WHEN ${DELIVERED_TIMED} THEN ${DELIVERY_MIN} END AS minutes,
            CASE WHEN ${DELIVERED_TIMED} THEN (o.delivered_at <= ${DEADLINE}) END AS on_time,
            o.failure_reason, o.recipient_area, o.recipient_emirate
     FROM orders o
     LEFT JOIN clients c ON c.id = o.client_id
     LEFT JOIN drivers d ON d.id = o.driver_id
     LEFT JOIN zones z ON z.id = o.zone_id
     WHERE ${w.sql}
     ORDER BY o.created_at, o.id LIMIT 50000`,
    w.params
  );
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: ctx.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const at = (ts) => (ts ? fmt.format(new Date(num(ts) * 1000)).replace(', ', ' ') : '');
  const codStatus = (r) => (r.payment_method !== 'cod' ? '' : num(r.cod_collected) === 2 ? 'settled' : num(r.cod_collected) === 1 ? 'with_driver' : 'not_collected');
  const lines = [CSV_COLUMNS.join(',')];
  for (const r of rows) {
    lines.push([
      r.order_number, at(r.created_ts), r.status, r.company_name || r.client_name || '', r.driver_name || '', r.zone_name || '',
      r.order_type, r.payment_method, round2(r.delivery_fee).toFixed(2), round2(r.discount).toFixed(2), round2(r.cod_amount).toFixed(2), codStatus(r),
      at(r.picked_ts), at(r.delivered_ts), r.minutes == null ? '' : num(r.minutes), r.on_time == null ? '' : (num(r.on_time) ? 'yes' : 'no'),
      r.failure_reason || '', r.recipient_area || '', r.recipient_emirate || '',
    ].map(csvCell).join(','));
  }
  const p = ctx.period;
  return {
    name: `orders-${dayKey(localDate(ctx.tz, p.start))}-to-${dayKey(localDate(ctx.tz, Math.min(p.end, ctx.now) - 1))}.csv`,
    content: BOM + lines.join('\r\n') + '\r\n',
    truncated: rows.length >= 50000,
  };
}

/** The CSV outside a request (scheduled emails) */
export async function reportCsv(tenantId, queryObj = {}, subscription) {
  return ordersCsv(await context({ tenantId, query: queryObj, subscription }));
}

router.get('/export/csv', authMiddleware, async (req, res) => {
  try {
    const csv = await ordersCsv(await context(req));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${csv.name}"`);
    if (csv.truncated) res.set('X-Truncated', '50000');
    return res.send(csv.content);
  } catch (err) {
    console.error('Reports v2 CSV error:', err);
    return res.status(500).json({ success: false, message: 'Failed to export orders' });
  }
});

/* Money (Finance: margin and driver pay) is for admins only, like /driver-earnings and /api/financial;
   dispatchers can open every other tab (release 1.0, Q13). */
const canSeeMoney = req => req.user?.role === 'admin' || !!req.user?.permissions?.platform_owner;
const moneyRefusal = { success: false, code: 'MONEY_ROLE_REQUIRED', message: 'Only admins can see Finance' };
const withoutMoney = (req) => {
  if (!canSeeMoney(req) && req.body && Array.isArray(req.body.sections)) {
    req.body.sections = req.body.sections.filter(k => k !== 'finance');
  }
};

// POST /api/reports/v2/export/pdf?tab=…&<period and filters>  body: { labels, lang }
// The page sends the words in the user's language (reportLabels.js), so the PDF matches the screen.
router.post('/export/pdf', authMiddleware, async (req, res) => {
  try {
    const tab = Object.prototype.hasOwnProperty.call(TABS, req.query.tab) ? req.query.tab : 'overview';
    if (tab === 'finance' && !canSeeMoney(req)) return res.status(403).json(moneyRefusal);
    const ctx = await context(req);
    const data = { meta: meta(ctx, tab), ...(await TABS[tab](ctx)) };
    const [tenant] = await query('SELECT name FROM tenants WHERE id = ?', [ctx.tenantId]);
    const labels = req.body?.labels && typeof req.body.labels === 'object' ? req.body.labels : {};
    const lang = String(req.body?.lang || 'en').slice(0, 8);
    const pdf = await buildReportPdf({ company: tenant?.name, sections: [{ tab, data }], labels, lang, currency: ctx.currency, timeZone: ctx.tz, generatedAt: ctx.now });
    const p = ctx.period;
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="report-${tab}-${dayKey(localDate(ctx.tz, p.start))}-to-${dayKey(localDate(ctx.tz, Math.min(p.end, ctx.now) - 1))}.pdf"`);
    return res.send(pdf);
  } catch (err) {
    console.error('Reports v2 PDF error:', err);
    return res.status(500).json({ success: false, message: 'Failed to make the PDF' });
  }
});

/** Report data for one tab outside a request (scheduled emails) */
export async function reportData(tenantId, tab, queryObj = {}, subscription) {
  const ctx = await context({ tenantId, query: queryObj, subscription });
  return { ctx, data: { meta: meta(ctx, tab), ...(await TABS[tab](ctx)) } };
}

/* ── Scheduled report emails ───────────────────────────────────────────
 * Schedules made here send the chosen reports at a day and time on the company's clock, as a PDF
 * and/or CSV (lib/scheduled-reports.js). `labels` are the page's words in the language of whoever
 * set the schedule up, so the email and PDF read in that language. */
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]{2,}$/;
const CLASSIC_NAMES = { daily: 'Daily summary', weekly: 'Weekly summary' };

function shapeSchedule(row, tz) {
  const v2 = !!row.sections;
  const filters = parseJson(row.filters, {});
  return {
    id: row.id,
    name: row.name || CLASSIC_NAMES[row.frequency] || 'Summary',
    classic: !v2,
    sections: v2 ? parseList(row.sections) : ['overview'],
    frequency: row.frequency,
    send_time: row.send_time || (/^(\d+) (\d+) /.test(row.cron_expression || '') ? (() => { const [m, h] = row.cron_expression.split(' '); return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`; })() : '07:00'),
    send_day: row.send_day == null ? (row.frequency === 'weekly' ? 0 : null) : Number(row.send_day),
    format: v2 ? row.format || 'pdf' : 'none',
    recipients: parseJson(row.recipients, []),
    filters: parseFilters(Object.fromEntries(Object.entries(filters || {}).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v]))),
    lang: row.lang || null,
    is_active: !!row.is_active,
    last_sent: row.last_sent_ts ? num(row.last_sent_ts) * 1000 : null,
    last_status: row.last_status || (row.last_sent_ts ? 'sent' : null),
    next_run: v2 ? nextRunAt({ ...row, is_active: !!row.is_active }, tz) : null,
  };
}

/** Validates a schedule from the page; returns { values } or { error } */
function readSchedule(body = {}, { partial = false } = {}) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  if (!partial || has('name')) {
    const name = String(body.name ?? '').trim().slice(0, 120);
    if (!name) return { error: 'Give the schedule a name' };
    out.name = name;
  }
  if (!partial || has('sections')) {
    const list = (Array.isArray(body.sections) ? body.sections : []).filter(k => SECTION_KEYS.includes(k));
    if (!list.length) return { error: 'Pick at least one report' };
    out.sections = [...new Set(list)].join(',');
  }
  if (!partial || has('frequency')) {
    if (!['daily', 'weekly', 'monthly'].includes(body.frequency)) return { error: 'Choose how often to send' };
    out.frequency = body.frequency;
  }
  if (!partial || has('send_time')) {
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(String(body.send_time || ''))) return { error: 'Choose a time' };
    out.send_time = body.send_time;
  }
  if (!partial || has('send_day') || has('frequency')) {
    const freq = out.frequency || body.frequency;
    const day = Number(body.send_day);
    if (freq === 'weekly') { if (!Number.isInteger(day) || day < 0 || day > 6) return { error: 'Choose a day of the week' }; out.send_day = day; }
    else if (freq === 'monthly') { if (!Number.isInteger(day) || day < 1 || day > 28) return { error: 'Choose a day of the month from 1 to 28' }; out.send_day = day; }
    else if (freq) out.send_day = null;
  }
  if (!partial || has('format')) {
    if (!['pdf', 'csv', 'both'].includes(body.format)) return { error: 'Choose a format' };
    out.format = body.format;
  }
  if (!partial || has('recipients')) {
    const list = [...new Set((Array.isArray(body.recipients) ? body.recipients : []).map(e => String(e).trim().toLowerCase()).filter(Boolean))];
    if (!list.length) return { error: 'Add at least one email address' };
    if (list.length > 10) return { error: 'Up to 10 email addresses' };
    const bad = list.find(e => !EMAIL_RE.test(e) || e.length > 190);
    if (bad) return { error: `Check this email address: ${bad}` };
    out.recipients = JSON.stringify(list);
  }
  if (!partial || has('filters')) {
    const f = body.filters && typeof body.filters === 'object' ? body.filters : {};
    out.filters = JSON.stringify(parseFilters(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v]))));
  }
  if (has('lang')) out.lang = /^[a-z]{2}(-[A-Za-z]{2})?$/.test(String(body.lang || '')) ? body.lang : null;
  if (has('labels')) {
    const json = JSON.stringify(body.labels && typeof body.labels === 'object' ? body.labels : {});
    if (json.length > 60000) return { error: 'Labels are too large' };
    out.labels = json;
  }
  if (has('is_active')) out.is_active = body.is_active ? 1 : 0;
  return { values: out };
}

async function tenantZone(tenantId) {
  const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  return validTimeZone(t?.timezone || 'Asia/Dubai');
}
const SCHEDULE_COLS = 's.*, UNIX_TIMESTAMP(s.last_sent) AS last_sent_ts';

// GET /api/reports/v2/schedules — schedules plus the latest sends
router.get('/schedules', authMiddleware, async (req, res) => {
  try {
    await ensureScheduleTables();
    const tz = await tenantZone(req.tenantId);
    const [rows, sends] = await Promise.all([
      query(`SELECT ${SCHEDULE_COLS} FROM report_schedules s WHERE s.tenant_id = ? ORDER BY s.created_at DESC`, [req.tenantId]),
      query(
        `SELECT x.id, x.schedule_id, UNIX_TIMESTAMP(x.sent_at) AS sent_ts, x.status, x.recipients, x.failed, s.name, s.frequency
         FROM report_schedule_sends x LEFT JOIN report_schedules s ON s.id = x.schedule_id
         WHERE x.tenant_id = ? ORDER BY x.sent_at DESC, x.id DESC LIMIT 10`,
        [req.tenantId]
      ),
    ]);
    return res.json({ success: true, data: {
      timezone: tz,
      schedules: rows.map(r => shapeSchedule(r, tz)),
      sends: sends.map(x => ({ id: x.id, schedule_id: x.schedule_id, name: x.name || CLASSIC_NAMES[x.frequency] || null, sent_at: num(x.sent_ts) * 1000, status: x.status, recipients: num(x.recipients), failed: parseJson(x.failed, []) })),
    } });
  } catch (err) {
    console.error('Reports v2 schedules error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load scheduled reports' });
  }
});

// POST /api/reports/v2/schedules
router.post('/schedules', authMiddleware, async (req, res) => {
  try {
    withoutMoney(req);
    await ensureScheduleTables();
    const { values, error } = readSchedule(req.body);
    if (error) return res.status(400).json({ success: false, message: error });
    const [{ n }] = await query('SELECT COUNT(*) AS n FROM report_schedules WHERE tenant_id = ?', [req.tenantId]);
    if (num(n) >= 20) return res.status(400).json({ success: false, message: 'Up to 20 scheduled reports' });
    values.is_active = values.is_active ?? 1;
    const cols = Object.keys(values);
    const result = await query(
      `INSERT INTO report_schedules (tenant_id, created_by, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})`,
      [req.tenantId, req.user?.id || null, ...cols.map(k => values[k])]
    );
    const tz = await tenantZone(req.tenantId);
    const [row] = await query(`SELECT ${SCHEDULE_COLS} FROM report_schedules s WHERE s.id = ?`, [result.insertId]);
    refreshSchedule({ ...row, timezone: tz });
    return res.json({ success: true, data: shapeSchedule(row, tz) });
  } catch (err) {
    console.error('Reports v2 create schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to save the schedule' });
  }
});

// POST /api/reports/v2/schedules/test — sends a draft once to the signed-in user, saves nothing
router.post('/schedules/test', authMiddleware, async (req, res) => {
  try {
    withoutMoney(req);
    const to = req.user?.email;
    if (!to || !EMAIL_RE.test(to)) return res.status(400).json({ success: false, message: 'Your account has no email address to send the test to' });
    const { values, error } = readSchedule({ ...req.body, recipients: [to] });
    if (error) return res.status(400).json({ success: false, message: error });
    const result = await executeSchedule({ id: null, tenant_id: req.tenantId, ...values }, { to });
    if (result.status !== 'sent') return res.status(502).json({ success: false, message: 'The test email could not be sent', data: result });
    return res.json({ success: true, data: { to } });
  } catch (err) {
    console.error('Reports v2 test schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send the test' });
  }
});

// PUT /api/reports/v2/schedules/:id — any subset of fields (is_active pauses or resumes)
router.put('/schedules/:id', authMiddleware, async (req, res) => {
  try {
    withoutMoney(req);
    await ensureScheduleTables();
    const [existing] = await query('SELECT * FROM report_schedules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Schedule not found' });
    // A classic schedule becomes a Reports-page one once edited here
    const partial = !!existing.sections || Object.keys(req.body || {}).every(k => k === 'is_active');
    const { values, error } = readSchedule(req.body, { partial });
    if (error) return res.status(400).json({ success: false, message: error });
    const cols = Object.keys(values);
    if (!cols.length) return res.status(400).json({ success: false, message: 'Nothing to update' });
    await query(`UPDATE report_schedules SET ${cols.map(k => `${k} = ?`).join(', ')} WHERE id = ? AND tenant_id = ?`, [...cols.map(k => values[k]), req.params.id, req.tenantId]);
    const tz = await tenantZone(req.tenantId);
    const [row] = await query(`SELECT ${SCHEDULE_COLS} FROM report_schedules s WHERE s.id = ?`, [req.params.id]);
    refreshSchedule({ ...row, timezone: tz });
    return res.json({ success: true, data: shapeSchedule(row, tz) });
  } catch (err) {
    console.error('Reports v2 update schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update the schedule' });
  }
});

// DELETE /api/reports/v2/schedules/:id
router.delete('/schedules/:id', authMiddleware, async (req, res) => {
  try {
    const result = await query('DELETE FROM report_schedules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!result.affectedRows) return res.status(404).json({ success: false, message: 'Schedule not found' });
    stopSchedule(Number(req.params.id));
    return res.json({ success: true });
  } catch (err) {
    console.error('Reports v2 delete schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete the schedule' });
  }
});

// POST /api/reports/v2/schedules/:id/send-now
router.post('/schedules/:id/send-now', authMiddleware, async (req, res) => {
  try {
    const [row] = await query('SELECT * FROM report_schedules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!row) return res.status(404).json({ success: false, message: 'Schedule not found' });
    const result = await executeSchedule(row);
    return res.json({ success: result.status !== 'failed', data: result });
  } catch (err) {
    console.error('Reports v2 send now error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send the report' });
  }
});

// GET /api/reports/v2/:tab
router.get('/:tab', authMiddleware, async (req, res) => {
  if (req.params.tab === 'finance' && !canSeeMoney(req)) return res.status(403).json(moneyRefusal);
  const build = Object.prototype.hasOwnProperty.call(TABS, req.params.tab) ? TABS[req.params.tab] : null;
  if (!build) return res.status(404).json({ success: false, message: 'Unknown report' });
  try {
    if (!req.tenantId) return res.status(400).json({ success: false, message: 'Tenant context required' });
    const ctx = await context(req);
    const data = await build(ctx);
    return res.json({ success: true, data: { meta: meta(ctx, req.params.tab), ...data } });
  } catch (err) {
    console.error(`Reports v2 ${req.params.tab} error:`, err);
    return res.status(500).json({ success: false, message: 'Failed to generate report' });
  }
});

export { context as reportContext, TABS as reportTabs };
export default router;
