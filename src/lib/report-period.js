/*
 * Report periods and filters, shared by the Reports page (routes/reports-v2.js) and the
 * scheduled report emails (lib/scheduled-reports.js).
 *
 * A period follows the company's calendar (tenants.timezone), is clamped to the report history
 * the plan keeps, and is compared with the same number of days just before it. Orders belong to
 * the period they were created in, like the old reports and the CSV export.
 */
import { parseCities, cityFilter } from './order-city.js';
import { ORDER_PAY_METHODS } from './payment-methods.js';

export const DAY_MS = 86400000;
export const RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90, '12m': 365 };
export const ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];
export const PAYMENT_METHODS = ORDER_PAY_METHODS;

export const validTimeZone = (tz) => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'Asia/Dubai'; }
};
/** The company's zone when it is a real one, else the fallback (UTC). validTimeZone() never says no (it answers Asia/Dubai for a
 *  bad zone), so `validTimeZone(tz) ? tz : 'UTC'` let a NULL or blank zone through and those pages answered 500 (Nov 13 2026) */
export const zoneOr = (tz, fallback = 'UTC') => (tz && validTimeZone(tz) === tz ? tz : fallback);

/** Wall-clock time in `tz` minus UTC, in ms, at the instant `ms` */
export function tzOffsetMs(tz, ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find(p => p.type === type)?.value || 0);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return wall - Math.floor(ms / 1000) * 1000;
}

/** { y, m (0-based), d } of the instant `ms` on the company's calendar */
export function localDate(tz, ms) {
  const d = new Date(ms + tzOffsetMs(tz, ms));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() };
}

/** Epoch ms of local midnight on y-m-d (day/month overflow allowed, e.g. d = 0) */
export function localMidnight(tz, y, m, d) {
  const wall = Date.UTC(y, m, d);
  const first = wall - tzOffsetMs(tz, wall);
  return wall - tzOffsetMs(tz, first); // second pass settles DST days
}

export const dayKey = ({ y, m, d }) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
export const sec = (ms) => Math.floor(ms / 1000);

/** Monday = 0 … Sunday = 6 for a local day start */
export function weekdayOf(tz, dayStartMs) {
  const { y, m, d } = localDate(tz, dayStartMs + 12 * 3600000);
  return (new Date(Date.UTC(y, m, d)).getUTCDay() + 6) % 7;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
function parseDay(s) {
  const m = DAY_RE.exec(String(s || ''));
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo, d));
  if (t.getUTCMonth() !== mo || t.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

/** Local midnights of `count` days starting on the local day of `ms` */
function dayStarts(tz, ms, count) {
  const s = localDate(tz, ms);
  return Array.from({ length: count }, (_, i) => localMidnight(tz, s.y, s.m, s.d + i));
}

/**
 * The reporting window.
 *   range: 7d | 30d | 90d | 12m | custom (with from/to as YYYY-MM-DD, both days included)
 * Returns epoch ms: start/end (end exclusive, at most now), the matching previous window,
 * the local day starts of both, and whether the plan's history cut either of them short.
 */
export function resolvePeriod({ range, from, to } = {}, tz, historyDays = 30, now = Date.now()) {
  const today = localDate(tz, now);
  const keep = Math.max(1, Math.round(Number(historyDays) || 30));
  const earliest = localMidnight(tz, today.y, today.m, today.d - (keep - 1));
  const endNow = now + 1000;
  let kind = RANGE_DAYS[range] ? range : range === 'custom' ? 'custom' : '30d';
  let start;
  let end;
  if (kind === 'custom') {
    const f = parseDay(from);
    const t = parseDay(to);
    if (f && t && dayKey(f) <= dayKey(t)) {
      start = localMidnight(tz, f.y, f.m, f.d);
      end = Math.min(endNow, localMidnight(tz, t.y, t.m, t.d + 1));
    } else kind = '30d';
  }
  if (kind !== 'custom') {
    start = localMidnight(tz, today.y, today.m, today.d - (RANGE_DAYS[kind] - 1));
    end = endNow;
  }
  const clamped = start < earliest;
  if (clamped) start = earliest;
  if (end <= start) end = start + 1000;

  // Whole local days in the window (the last one may be today, still running)
  const count = Math.min(400, Math.max(1, Math.ceil((end - start - 1000) / DAY_MS + 0.0001)));
  const days = dayStarts(tz, start, count).filter(ms => ms < end);
  // The previous window has as many days and the same length, ending where this one starts
  const s = localDate(tz, start);
  const prevStart = localMidnight(tz, s.y, s.m, s.d - days.length);
  const prevEnd = Math.min(start, prevStart + (end - start));
  const prevDays = dayStarts(tz, prevStart, days.length);
  const compare = prevEnd <= earliest ? 'none' : prevStart < earliest ? 'partial' : 'full';
  return { kind, start, end, prevStart, prevEnd, days, prevDays, clamped, compare, historyDays: keep, earliest };
}

/** Index of the local day that contains `ms` (binary search), or -1 outside the window */
export function dayIndex(dayStartsMs, endMs, ms) {
  if (!dayStartsMs.length || ms < dayStartsMs[0] || ms >= endMs) return -1;
  let lo = 0;
  let hi = dayStartsMs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (dayStartsMs[mid] <= ms) lo = mid; else hi = mid - 1;
  }
  return lo;
}

const ids = (v) => [...new Set(String(v ?? '').split(',').map(s => parseInt(s, 10)).filter(n => Number.isInteger(n) && n > 0))].slice(0, 50);
const oneOf = (v, allowed) => [...new Set(String(v ?? '').split(',').map(s => s.trim()).filter(s => allowed.includes(s)))];

/** Filters from a query string (or a saved schedule). Unknown values are dropped. city: the order's emirate or city
    (lib/order-city.js, Nov 16 2026), names as the orders hold them */
export function parseFilters(q = {}) {
  return {
    client_id: ids(q.client_id),
    driver_id: ids(q.driver_id),
    zone_id: ids(q.zone_id),
    order_type: oneOf(q.order_type, ORDER_TYPES),
    payment_method: oneOf(q.payment_method, PAYMENT_METHODS),
    city: parseCities(q.city),
  };
}

/** " AND o.client_id IN (?, ?) …" plus its parameters; `active` when any filter is set */
export function filterSql(filters, alias = 'o') {
  const parts = [];
  const params = [];
  for (const col of ['client_id', 'driver_id', 'zone_id', 'order_type', 'payment_method']) {
    const vals = filters?.[col] || [];
    if (!vals.length) continue;
    parts.push(`${alias}.${col} IN (${vals.map(() => '?').join(', ')})`);
    params.push(...vals);
  }
  const cf = cityFilter(filters?.city, alias);
  if (cf.sql) { parts.push(cf.sql.replace(/^ AND /, '')); params.push(...cf.params); }
  return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', params, active: parts.length > 0 };
}
