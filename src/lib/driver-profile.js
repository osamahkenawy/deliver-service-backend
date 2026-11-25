/**
 * One driver's profile (release 1.9b, D2; docs/drivers-1.9b-2026-11/SPEC.md): the 1.9a facts for this driver, 56 days per
 * day on the company's calendar (delivered, on time, failed), first try, the areas, recent jobs, today (done, given, in
 * hand, km, next stop), this week's pay (the Driver pay week, release 2.1f) with the weekly bonus progress, and the papers.
 * Reads only. Each part is read on its own, so one that fails leaves the rest.
 */
import { query } from './database.js';
import { tenantTimeZone } from './tenant-time.js';
import { localDate, localMidnight, dayKey } from './report-period.js';
import { driversHealth, papersState } from './driver-health.js';
import { weekDriver } from './driver-pay.js';
import { getFinancialConfig } from './financial.js';

const DAYS = 56;
const IN_HAND = ['assigned', 'accepted', 'pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
const DEADLINE = 'COALESCE(o.estimated_delivery_at, o.scheduled_at, COALESCE(o.picked_up_at, o.created_at) + INTERVAL 3 HOUR)';
const soft = (p) => p.catch((err) => { console.error('[driver-profile]', err.message); return null; });
const num = (v) => Number(v) || 0;
const round2 = (n) => Math.round(n * 100) / 100;
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const msOf = (v) => (v ? Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z')) : NaN);

export class ProfileError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export async function driverProfile(tenantId, driverId, { nowMs = Date.now() } = {}) {
  const id = Number.parseInt(driverId, 10);
  const [d] = Number.isInteger(id) ? await query('SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?', [id, tenantId]) : [];
  if (!d) throw new ProfileError(404, 'NOT_FOUND', 'Driver not found');

  const tz = await tenantTimeZone(tenantId);
  const t = localDate(tz, nowMs);
  const todayKey = dayKey(t);
  const todayStart = localMidnight(tz, t.y, t.m, t.d);
  const tomorrowStart = localMidnight(tz, t.y, t.m, t.d + 1);
  const firstDay = localMidnight(tz, t.y, t.m, t.d - (DAYS - 1));
  const since30 = localMidnight(tz, t.y, t.m, t.d - 29);

  const [health, rows, failedRows, areas, recent, km, next, papers, pay, cfg] = await Promise.all([
    soft(driversHealth(tenantId, { nowMs })),
    // Delivered in the window, with on time (the Reports rule) and whether it ever failed before (first try)
    soft(query(
      `SELECT o.delivered_at, o.delivered_at <= ${DEADLINE} AS on_time,
              EXISTS (SELECT 1 FROM order_status_logs l WHERE l.order_id = o.id AND l.status = 'failed') AS tried_before
       FROM orders o
       WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status = 'delivered' AND o.delivered_at >= ? AND o.delivered_at < ?`,
      [tenantId, id, sqlTime(firstDay), sqlTime(tomorrowStart)])),
    // Failed or returned in the window (the day it happened)
    soft(query(
      `SELECT o.status, COALESCE(o.failed_at, o.returned_at, o.updated_at) AS at
       FROM orders o
       WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status IN ('failed', 'returned')
         AND COALESCE(o.failed_at, o.returned_at, o.updated_at) >= ? AND COALESCE(o.failed_at, o.returned_at, o.updated_at) < ?`,
      [tenantId, id, sqlTime(firstDay), sqlTime(tomorrowStart)])),
    // Where they deliver: delivered in 30 days by area (else zone)
    soft(query(
      `SELECT COALESCE(NULLIF(TRIM(o.recipient_area), ''), z.name) AS area, COUNT(*) AS n
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id AND z.tenant_id = o.tenant_id
       WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status = 'delivered' AND o.delivered_at >= ?
       GROUP BY area ORDER BY n DESC`,
      [tenantId, id, sqlTime(since30)])),
    soft(query(
      `SELECT o.id, o.order_number, o.status, o.recipient_area, o.recipient_name, o.delivered_at, o.failure_reason,
              COALESCE(o.delivered_at, o.failed_at, o.returned_at, o.updated_at, o.created_at) AS at
       FROM orders o WHERE o.tenant_id = ? AND o.driver_id = ?
       ORDER BY COALESCE(o.delivered_at, o.failed_at, o.returned_at, o.updated_at, o.created_at) DESC, o.id DESC LIMIT 6`,
      [tenantId, id])),
    soft(query(
      `SELECT COALESCE(SUM(o.calculated_distance_km), 0) AS km, SUM(o.calculated_distance_km IS NOT NULL) AS n
       FROM orders o WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status = 'delivered' AND o.delivered_at >= ? AND o.delivered_at < ?`,
      [tenantId, id, sqlTime(todayStart), sqlTime(tomorrowStart)])),
    // Next stop: out for delivery first, then on the way, then waiting to be picked up; the earliest promise first
    soft(query(
      `SELECT o.id, o.order_number, o.status, o.recipient_area, COALESCE(o.estimated_delivery_at, o.scheduled_at) AS due
       FROM orders o WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status IN (${IN_HAND.map(() => '?').join(',')})
       ORDER BY FIELD(o.status, 'out_for_delivery', 'in_transit', 'delivery_assigned', 'picked_up', 'accepted', 'pickup_assigned', 'assigned'),
                COALESCE(o.estimated_delivery_at, o.scheduled_at, o.created_at) ASC LIMIT 1`,
      [tenantId, id, ...IN_HAND])),
    soft(query(
      `SELECT id, doc_type, expiry_date, status, file_url, file_name, created_at FROM driver_documents
       WHERE tenant_id = ? AND driver_id = ? ORDER BY expiry_date IS NULL, expiry_date ASC, id DESC`, [tenantId, id])),
    soft(weekDriver(tenantId, id, { week: todayKey, nowMs })),
    soft(getFinancialConfig(tenantId)),
  ]);

  // 56 days on the company's calendar
  const days = [];
  const index = new Map();
  for (let i = DAYS - 1; i >= 0; i--) {
    const key = dayKey(localDate(tz, localMidnight(tz, t.y, t.m, t.d - i) + 12 * 3600e3));
    index.set(key, days.length);
    days.push({ date: key, delivered: 0, on_time: 0, late: 0, failed: 0 });
  }
  let d30 = 0, firstTry30 = 0, onTime30 = 0, failed30 = 0, returned30 = 0;
  for (const r of rows || []) {
    const ms = msOf(r.delivered_at);
    const i = index.get(dayKey(localDate(tz, ms)));
    if (i == null) continue;
    days[i].delivered += 1;
    if (num(r.on_time)) days[i].on_time += 1; else days[i].late += 1;
    if (ms >= since30) { d30 += 1; if (!num(r.tried_before)) firstTry30 += 1; if (num(r.on_time)) onTime30 += 1; }
  }
  for (const r of failedRows || []) {
    const ms = msOf(r.at);
    const i = index.get(dayKey(localDate(tz, ms)));
    if (i == null) continue;
    days[i].failed += 1;
    if (ms >= since30) { if (r.status === 'returned') returned30 += 1; else failed30 += 1; }
  }
  const last30 = days.slice(-30);
  const best = last30.reduce((b, x) => (x.delivered > (b?.delivered || 0) ? x : b), null);

  const facts = health?.drivers?.[id] || null;
  const areaRows = (areas || []).map(a => ({ name: a.area || null, n: num(a.n) }));
  const topAreas = areaRows.slice(0, 5);
  const otherN = areaRows.slice(5).reduce((s, a) => s + a.n, 0);

  // This week's pay (Monday to Sunday) and the weekly bonus: delivered this week against its target
  let payOut = null;
  if (pay) {
    const bonus = cfg?.driverWeeklyBonus || null;
    let deliveredWeek = null;
    if (bonus && pay.week?.from) {
      const [y, m, dd] = String(pay.week.from).split('-').map(Number);
      const from = localMidnight(tz, y, m - 1, dd);
      const [c] = await query(
        `SELECT COUNT(*) AS n FROM orders o WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status = 'delivered' AND o.delivered_at >= ? AND o.delivered_at < ?`,
        [tenantId, id, sqlTime(from), sqlTime(tomorrowStart)]).catch(() => [null]);
      deliveredWeek = c ? num(c.n) : null;
    }
    payOut = {
      week: pay.week ? { from: pay.week.from, to: pay.week.to, pay_day: pay.week.pay_day } : null,
      jobs: pay.jobs, earned: pay.earned, added: pay.added?.total || 0, taken: pay.taken?.total || 0,
      to_pay: pay.to_pay, owes: pay.owes, rule: pay.driver?.rule || null,
      bonus: bonus ? { amount: bonus.amount, deliveries: bonus.deliveries, done: deliveredWeek } : null,
      closed: pay.closed || null,
    };
  }

  const docs = (papers || []).map((p) => {
    const st = papersState([p], todayKey);
    return { id: p.id, doc_type: p.doc_type, expiry_date: p.expiry_date ? String(p.expiry_date instanceof Date ? p.expiry_date.toISOString() : p.expiry_date).slice(0, 10) : null,
      days: st.next ? st.next.days : null, state: p.status === 'rejected' ? 'rejected' : st.state, status: p.status,
      file_url: p.file_url, file_name: p.file_name || null, created_at: p.created_at };
  });

  return {
    currency: health?.currency || null, timezone: tz, today: todayKey, cash_limit: health?.cash_limit ?? null,
    facts,
    days,
    month: {
      delivered: d30, on_time: onTime30, on_time_pct: d30 ? Math.round((onTime30 / d30) * 100) : null,
      first_try: firstTry30, first_try_pct: d30 ? Math.round((firstTry30 / d30) * 100) : null,
      failed: failed30, returned: returned30, best_day: best && best.delivered > 0 ? { date: best.date, delivered: best.delivered } : null,
      active_days: last30.filter(x => x.delivered > 0).length,
    },
    areas: { top: topAreas, other: otherN },
    recent: (recent || []).map(r => ({ id: r.id, order_number: r.order_number, status: r.status, area: r.recipient_area || null,
      at: r.at, failure_reason: r.failure_reason || null })),
    today_card: {
      done: facts?.done_today ?? 0, given: facts?.given_today ?? 0, in_hand: facts?.in_hand ?? 0,
      km: km?.[0] && num(km[0].n) > 0 ? round2(num(km[0].km)) : null,
      next: next?.[0] ? { id: next[0].id, order_number: next[0].order_number, status: next[0].status, area: next[0].recipient_area || null, due: next[0].due || null } : null,
    },
    pay: payOut,
    papers: docs,
  };
}
