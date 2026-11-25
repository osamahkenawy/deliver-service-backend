/**
 * The Drivers list's facts per driver (release 1.9a, D1; docs/drivers-1.9a-2026-11/SPEC.md):
 * the customers' rating (average and count of rated orders, the 30 day average, low ratings this week),
 * jobs in hand, done of given today (company's calendar), on time over 30 days (the Reports rule:
 * delivered by its due time), cash held against the company's limit, and papers (driver_documents).
 * Each part is read on its own, so one that fails (an old database) leaves the rest.
 */
import { query } from './database.js';
import { tenantTimeZone } from './tenant-time.js';
import { localDate, localMidnight } from './report-period.js';
import { driversCash } from './driver-cash.js';
import { LOW_STARS } from './driver-ratings.js';

const IN_HAND = "'assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery'";
// The Reports on time rule (routes/reports-v2.js): due = estimated, else scheduled, else 3 hours after pick up (or creation)
const DEADLINE = 'COALESCE(o.estimated_delivery_at, o.scheduled_at, COALESCE(o.picked_up_at, o.created_at) + INTERVAL 3 HOUR)';
export const PAPERS_SOON_DAYS = 30;
export const LOW_RATING_DAYS = 7;

const num = (v) => Number(v) || 0;
const round2 = (n) => Math.round(n * 100) / 100;
const soft = (p) => p.catch((err) => { console.error('[driver-health]', err.message); return null; });

/** The company's today as UTC 'YYYY-MM-DD HH:MM:SS' bounds (the database keeps UTC) */
async function todayBounds(tenantId, nowMs) {
  const tz = await tenantTimeZone(tenantId);
  const d = localDate(tz, nowMs);
  const start = localMidnight(tz, d.y, d.m, d.d);
  const sql = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const today = `${d.y}-${String(d.m + 1).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  return { tz, from: sql(start), to: sql(localMidnight(tz, d.y, d.m, d.d + 1)), today };
}

/**
 * Papers state of one driver's documents: none | ok | expiring | expired (rejected ones do not count).
 * A renewed paper replaces the old one: per type the latest end date counts, and a paper of that type without an end date
 * means that type does not end (release 1.9c-b). Each 'other' paper is its own. licence_ended: the licence's end date when
 * it has ended (the same rule as lib/driver-licence.js, which stops new orders); expired_other: other papers that ended.
 */
export function papersState(docs, todayStr) {
  const live = docs.filter(x => x.status !== 'rejected');
  if (!live.length) return { state: 'none', count: 0, next: null, licence_ended: null, expired_other: 0, next_other: null };
  const dayOf = (v) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
  const daysTo = (exp) => Math.round((Date.UTC(+exp.slice(0, 4), +exp.slice(5, 7) - 1, +exp.slice(8, 10))
    - Date.UTC(+todayStr.slice(0, 4), +todayStr.slice(5, 7) - 1, +todayStr.slice(8, 10))) / 86400000);
  const byType = new Map();
  live.forEach((x, i) => {
    const key = x.doc_type === 'other' ? `other:${x.id ?? i}` : x.doc_type;
    const exp = x.expiry_date ? dayOf(x.expiry_date) : null;
    if (!byType.has(key)) byType.set(key, { doc_type: x.doc_type, exp });
    else { const cur = byType.get(key); if (cur.exp !== null) cur.exp = exp === null ? null : (exp > cur.exp ? exp : cur.exp); }
  });
  const dated = [...byType.values()].filter(x => x.exp).map(x => ({ doc_type: x.doc_type, expiry_date: x.exp, days: daysTo(x.exp) }))
    .sort((a, b) => a.days - b.days);
  const next = dated[0] || null;
  const state = !next ? 'ok' : next.days < 0 ? 'expired' : next.days <= PAPERS_SOON_DAYS ? 'expiring' : 'ok';
  const lic = dated.find(x => x.doc_type === 'license' && x.days < 0);
  const others = dated.filter(x => x.doc_type !== 'license');
  return { state, count: live.length, next, licence_ended: lic ? lic.expiry_date : null,
    expired_other: others.filter(x => x.days < 0).length, next_other: others[0] || null };
}

/**
 * { currency, cash_limit, today, drivers: { [id]: facts }, attention: [ ... most urgent first ] }
 * facts: rating { avg, count, avg_30d, count_30d, low_7d, last_low }, in_hand, done_today, given_today,
 *        on_time { pct, on_time, delivered }, cash { held, over, pct }, papers { state, count, next }, attention []
 */
export async function driversHealth(tenantId, { nowMs = Date.now() } = {}) {
  const { from, to, today } = await todayBounds(tenantId, nowMs);
  const [all, ratings, low, work, onTime, cash, docs] = await Promise.all([
    // every driver of the company, so one with no orders yet still answers (rating New, papers None yet)
    soft(query('SELECT id FROM drivers WHERE tenant_id = ?', [tenantId])),
    soft(query(
      `SELECT driver_id, AVG(driver_rating) AS avg, COUNT(*) AS n,
              AVG(CASE WHEN driver_rated_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY THEN driver_rating END) AS avg30,
              SUM(driver_rated_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY) AS n30,
              SUM(driver_rating <= ${LOW_STARS} AND driver_rated_at >= UTC_TIMESTAMP() - INTERVAL ${LOW_RATING_DAYS} DAY) AS low7
       FROM orders WHERE tenant_id = ? AND driver_id IS NOT NULL AND driver_rating IS NOT NULL
       GROUP BY driver_id`, [tenantId])),
    soft(query(
      `SELECT o.driver_id, o.id AS order_id, o.order_number, o.driver_rating AS stars, o.review_comment AS comment, o.driver_rated_at AS rated_at
       FROM orders o
       WHERE o.tenant_id = ? AND o.driver_id IS NOT NULL AND o.driver_rating <= ${LOW_STARS}
         AND o.driver_rated_at >= UTC_TIMESTAMP() - INTERVAL ${LOW_RATING_DAYS} DAY
       ORDER BY o.driver_rated_at DESC`, [tenantId])),
    soft(query(
      `SELECT driver_id,
              SUM(status IN (${IN_HAND})) AS in_hand,
              SUM(status = 'delivered' AND delivered_at >= ? AND delivered_at < ?) AS done_today,
              SUM(status IN ('failed','returned') AND updated_at >= ? AND updated_at < ?) AS failed_today
       FROM orders WHERE tenant_id = ? AND driver_id IS NOT NULL
         AND (status IN (${IN_HAND}) OR (delivered_at >= ? AND delivered_at < ?) OR (status IN ('failed','returned') AND updated_at >= ?))
       GROUP BY driver_id`, [from, to, from, to, tenantId, from, to, from])),
    soft(query(
      `SELECT o.driver_id, COUNT(*) AS delivered, SUM(o.delivered_at <= ${DEADLINE}) AS on_time
       FROM orders o
       WHERE o.tenant_id = ? AND o.driver_id IS NOT NULL AND o.status = 'delivered'
         AND o.delivered_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY
       GROUP BY o.driver_id`, [tenantId])),
    soft(driversCash(tenantId, { nowMs })),
    soft(query('SELECT id, driver_id, doc_type, expiry_date, status FROM driver_documents WHERE tenant_id = ?', [tenantId])),
  ]);

  const out = {};
  const of = (id) => (out[id] ||= {
    rating: { avg: null, count: 0, avg_30d: null, count_30d: 0, low_7d: 0, last_low: null },
    in_hand: 0, done_today: 0, given_today: 0,
    on_time: { pct: null, on_time: 0, delivered: 0 },
    cash: { held: 0, over: false, pct: null },
    papers: { state: docs ? 'none' : null, count: 0, next: null, licence_ended: null, expired_other: 0, next_other: null },
    attention: [],
  });

  for (const d of all || []) of(d.id);
  for (const r of ratings || []) {
    const f = of(r.driver_id);
    f.rating = {
      avg: round2(num(r.avg)), count: num(r.n),
      avg_30d: r.avg30 != null ? round2(num(r.avg30)) : null, count_30d: num(r.n30),
      low_7d: num(r.low7), last_low: null,
    };
  }
  for (const l of low || []) {
    const f = of(l.driver_id);
    if (!f.rating.last_low) f.rating.last_low = { order_id: l.order_id, order_number: l.order_number, stars: num(l.stars), comment: l.comment || null, rated_at: l.rated_at };
  }
  for (const w of work || []) {
    const f = of(w.driver_id);
    f.in_hand = num(w.in_hand);
    f.done_today = num(w.done_today);
    f.given_today = num(w.done_today) + num(w.failed_today) + num(w.in_hand);
  }
  for (const o of onTime || []) {
    const f = of(o.driver_id);
    const d = num(o.delivered);
    f.on_time = { pct: d ? Math.round((num(o.on_time) / d) * 100) : null, on_time: num(o.on_time), delivered: d };
  }
  for (const c of cash?.rows || []) {
    const f = of(c.driver_id);
    f.cash = { held: c.held, over: !!c.over, pct: c.pct, orders: c.orders, oldest_days: c.oldest_days };
  }
  if (docs) {
    const by = new Map();
    for (const x of docs) { if (!by.has(x.driver_id)) by.set(x.driver_id, []); by.get(x.driver_id).push(x); }
    for (const [id, list] of by) of(id).papers = papersState(list, today);
  }

  const daysAgo = (exp) => (Date.UTC(+exp.slice(0, 4), +exp.slice(5, 7) - 1, +exp.slice(8, 10)) - Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10))) / 86400000;
  // Needs attention, most urgent first: cash over the limit, papers expired, papers expiring, a low rating this week
  const attention = [];
  for (const [id, f] of Object.entries(out)) {
    const driverId = Number(id);
    if (f.cash.over) { f.attention.push('cash'); attention.push({ driver_id: driverId, kind: 'cash', rank: 0, weight: f.cash.held }); }
    // The licence ended: no new orders until a new one is added (release 1.9c-b); its own line, not also "papers expired"
    if (f.papers.licence_ended) { f.attention.push('licence_ended'); attention.push({ driver_id: driverId, kind: 'licence_ended', rank: 0.5, weight: -daysAgo(f.papers.licence_ended) }); }
    if (f.papers.state === 'expired' && (!f.papers.licence_ended || f.papers.expired_other > 0)) { f.attention.push('papers_expired'); attention.push({ driver_id: driverId, kind: 'papers_expired', rank: 1, weight: -f.papers.next.days }); }
    if (f.papers.state === 'expiring') { f.attention.push('papers_expiring'); attention.push({ driver_id: driverId, kind: 'papers_expiring', rank: 2, weight: -f.papers.next.days }); }
    if (f.rating.low_7d > 0) { f.attention.push('low_rating'); attention.push({ driver_id: driverId, kind: 'low_rating', rank: 3, weight: f.rating.low_7d }); }
  }
  attention.sort((a, b) => a.rank - b.rank || b.weight - a.weight);

  return {
    currency: cash?.currency || null, cash_limit: cash?.limit ?? null, today,
    papers_known: !!docs, drivers: out,
    attention: attention.map(({ rank, weight, ...a }) => a),
  };
}
