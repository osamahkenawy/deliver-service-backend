/**
 * promise-rules.js: the pure rules of a merchant's Performance tab (release 1.8f-d; docs/release-1.8f-2026-11/DESIGN-d.md
 * R3 to R5, R8, R10, R11, R14 to R17; D170 to D173 as recommended; Figma Merchants M8 229:1268).
 *
 *  - A promise is { kind: 'same_day' | 'next_day', by: 'HH:MM' } on the company's 24 hour clock, stored as normalised JSON
 *    text. No default promise exists anywhere: with none, nothing is measured against a guess.
 *  - The on time aim is one company number, a whole number 50 to 100, else 95. A figure is below it when the rounded figure
 *    people read is under it.
 *  - The due day of an order, on the company calendar: the When day, else a run sheet day picked ahead of time, else the
 *    promise day (came in day, plus one for next day, plus one more when it came in after the cut off minute). Every calendar
 *    day counts. On time = delivered before the company midnight that ends the due day.
 *  - Why an order was late: the first recorded reason that happened by the end of its due day, in a fixed order.
 * Nothing here reads the database. Its only import is report-period.js. A bad or empty zone is UTC here, never
 * validTimeZone's fallback, except planZone: the day an assignment picked a run sheet day is read in the zone planDay
 * (order-status.js) stamped it with.
 */
import { dayIndex, DAY_MS, validTimeZone } from './report-period.js';

export class PerformanceError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}

export const KINDS = ['same_day', 'next_day'];
export const GOAL = { def: 95, min: 50, max: 100 };
export const MIN_WEEK = 5; // a week shows its percent from 5 delivered orders
export const LATE_KEYS = ['pickup_failed', 'first_try', 'hub', 'later_pickup', 'road', 'other'];
export const REASON_KEYS = ['no_answer', 'wrong_address', 'refused', 'not_available', 'damaged', 'reschedule', 'incomplete_address', 'security_issue'];

const BAD_PROMISE = 'Choose same day or next day and a time written as HH:MM';
const BAD_GOAL = 'The on time aim is a whole number from 50 to 100, or empty for 95';
const badPromise = () => new PerformanceError(400, 'BAD_PROMISE', BAD_PROMISE);
const badGoal = () => new PerformanceError(400, 'BAD_GOAL', BAD_GOAL);

/* ── Days and zones ─────────────────────────────────────────────── */

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A real calendar day written YYYY-MM-DD ('0000-00-00' and '2026-02-30' are not) */
export function isDay(key) {
  const m = DAY_RE.exec(typeof key === 'string' ? key : '');
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
  if (y < 1000) return false;
  const t = new Date(Date.UTC(y, mo, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo && t.getUTCDate() === d;
}
/** The day key n days after `key` (pure calendar arithmetic, no zone) */
export const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

// One formatter per zone (tzOffsetMs in report-period.js builds one per call)
const FORMATS = new Map();
function formatter(tz) {
  let f = FORMATS.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    FORMATS.set(tz, f);
  }
  return f;
}
/** Wall clock in `tz` minus UTC, in ms, at the instant `ms` */
function offsetMs(tz, ms) {
  const parts = formatter(tz).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find(p => p.type === type)?.value || 0);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return wall - Math.floor(ms / 1000) * 1000;
}

/** The company's zone when it is a non empty name Intl accepts, else 'UTC' */
export function safeZone(tz) {
  if (typeof tz !== 'string' || tz === '') return 'UTC';
  try { formatter(tz); return tz; } catch { return 'UTC'; }
}

/**
 * The zone planDay (order-status.js) writes a run sheet day in (orders.delivery_date and its 'Assigned to driver: …
 * (YYYY-MM-DD)' log): validTimeZone of the company's zone, an empty or missing one as '' so it gets validTimeZone's own
 * fallback, as planDay's does. Only to read the day of an assignment the way it was written (the picked ahead test).
 */
export const planZone = (tz) => validTimeZone(tz || '');

/** The company day (YYYY-MM-DD) of the instant `ms` */
export function localDay(tz, ms) {
  const zone = safeZone(tz);
  return new Date(ms + offsetMs(zone, ms)).toISOString().slice(0, 10);
}

/** The instant of a wall clock time on a company day, by the two pass method (local midnight, DST safe) */
function wallInstant(tz, key, h = 0, mi = 0) {
  const [y, m, d] = key.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, h, mi);
  const first = wall - offsetMs(tz, wall);
  const at = wall - offsetMs(tz, first); // the second pass settles days the clocks change
  const dayAt = (s) => new Date(s * 1000 + offsetMs(tz, s * 1000)).toISOString().slice(0, 10);
  if (dayAt(Math.floor(at / 1000)) >= key) return at;
  // The clocks jumped over the start of the day (America/Santiago 2026-09-06: 00:00 became 01:00), so the second pass
  // landed on the day before: step forward to the first second whose local day is the key
  let lo = Math.floor(at / 1000);
  let hi = lo + 3600;
  while (dayAt(hi) < key && hi - lo < 86400) hi += 3600;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayAt(mid) < key) lo = mid; else hi = mid;
  }
  return hi * 1000;
}

/** The instant a company day starts (the calendar's own midnight; a bad or empty zone is UTC) */
export const dayStart = (tz, key) => wallInstant(safeZone(tz), key);

/**
 * The company calendar of one request, from `fromKey` to `toKey` (both included): every day's midnight and, with `by`,
 * its cut off instant, worked out once. Days outside the range are worked out on their own (and kept).
 *   keys, starts (midnights, ms), end (the midnight after toKey)
 *   index(ms)        the day of the range that holds ms, or -1
 *   dayOf(ms)        the company day of ms (any instant)
 *   midnight(key)    the instant the day starts
 *   cutoff(key, by)  the instant of by (HH:MM) on that day
 */
export function makeCalendar(tz, fromKey, toKey, by = null) {
  const zone = safeZone(tz);
  if (!isDay(fromKey) || !isDay(toKey) || fromKey > toKey) throw new Error('makeCalendar: bad range');
  const keys = [];
  for (let k = fromKey; k <= toKey && keys.length <= 400; k = addDays(k, 1)) keys.push(k);
  const starts = keys.map(k => wallInstant(zone, k));
  const end = wallInstant(zone, addDays(keys[keys.length - 1], 1));
  const at = new Map(keys.map((k, i) => [k, i]));
  const calBy = typeof by === 'string' && /^\d{2}:\d{2}$/.test(by) ? by : null;
  const hm = (v) => v.split(':').map(Number);
  const cuts = calBy ? keys.map(k => wallInstant(zone, k, ...hm(calBy))) : null;
  const extra = new Map();
  return {
    tz: zone, keys, starts, end,
    index: (ms) => dayIndex(starts, end, ms),
    dayOf(ms) {
      const i = dayIndex(starts, end, ms);
      return i >= 0 ? keys[i] : localDay(zone, ms);
    },
    midnight(key) {
      const i = at.get(key);
      if (i != null) return starts[i];
      if (key === addDays(keys[keys.length - 1], 1)) return end;
      let v = extra.get(key);
      if (v == null) { v = wallInstant(zone, key); extra.set(key, v); }
      return v;
    },
    cutoff(key, hhmmText = calBy) {
      if (!hhmmText) return null;
      const i = at.get(key);
      if (i != null && hhmmText === calBy) return cuts[i];
      return wallInstant(zone, key, ...hm(hhmmText));
    },
  };
}

/** The 9 Mondays of the weeks card, oldest first: the last 8 full Monday to Sunday weeks and this week */
export function weekMondays(todayKey) {
  const wd = (new Date(Date.parse(`${todayKey}T00:00:00Z`)).getUTCDay() + 6) % 7; // Monday = 0
  const monday = addDays(todayKey, -wd);
  return Array.from({ length: 9 }, (_, i) => addDays(monday, (i - 8) * 7));
}

/* ── The promise and the aim ────────────────────────────────────── */

const hhmm = (v) => { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };

/**
 * A promise as sent: undefined when the key wasn't sent; null to clear (null, '', or the JSON text null); else the
 * normalised JSON text {"kind","by"}. A known kind and a time H:MM or HH:MM (0 to 23, two digit minutes; '9:05' becomes
 * '09:05'). Anything else (24:00, '14', 18:00:00, no time, another kind, text that isn't JSON, an array): 400 BAD_PROMISE.
 */
export function cleanPromise(value) {
  if (value === undefined) return undefined;
  if (value === null || (typeof value === 'string' && !value.trim())) return null;
  let p = value;
  if (typeof p === 'string') {
    try { p = JSON.parse(p); } catch { throw badPromise(); }
    if (p === null) return null;
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw badPromise();
  const kind = typeof p.kind === 'string' ? p.kind.trim() : '';
  if (!KINDS.includes(kind)) throw badPromise();
  const by = typeof p.by === 'string' ? hhmm(p.by.trim()) : null;
  if (!by) throw badPromise();
  return JSON.stringify({ kind, by });
}

/** A stored promise (text or object) as { kind, by }, or null (empty, 'null', unreadable or invalid). Never throws */
export function parsePromise(v) {
  try {
    const clean = cleanPromise(v);
    return clean ? JSON.parse(clean) : null;
  } catch { return null; }
}

/**
 * The on time aim as sent: undefined when the key wasn't sent; '' to clear (null or ''); a whole number 50 to 100, or its
 * digits as text, as a number. Anything else (49, 101, 95.5, 'abc', true): 400 BAD_GOAL.
 */
export function cleanGoal(v) {
  if (v === undefined) return undefined;
  if (v === null || (typeof v === 'string' && !v.trim())) return '';
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\d{1,3}$/.test(v.trim())) n = Number(v.trim());
  if (n == null || !Number.isInteger(n) || n < GOAL.min || n > GOAL.max) throw badGoal();
  return n;
}

/** The stored aim: a whole number 50 to 100, else 95 (empty, missing, unreadable or out of range) */
export function readGoal(raw) {
  const s = raw == null ? '' : String(raw).trim();
  if (!/^\d{1,3}$/.test(s)) return GOAL.def;
  const n = Number(s);
  return n >= GOAL.min && n <= GOAL.max ? n : GOAL.def;
}

/** One decimal percent, or null when there is nothing to divide */
export const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

/** Below the aim when the rounded figure people read is under it (94.5 shows 95% and meets 95; 94.4 is below) */
export const belowGoal = (value, goal) => (value == null ? null : Math.round(value) < goal);

/* ── The due day ────────────────────────────────────────────────── */

/**
 * The due day of one order (R10). order: { created (ms), when ('YYYY-MM-DD' of scheduled_at or null), run (delivery_date or
 * null), assigned (ms of the assignment that decides; undefined or null when it has none or it wasn't looked up),
 * assignedDay (optional: that assignment's day as planDay wrote the run sheet day, planZone; else its company day),
 * named (optional: true when it is the first 'Assigned to driver: … (<run day>)' log, which must then also be on or before
 * the promise day; else it is the latest assignment, today's rule) }.
 *   1. came in: the company day of created
 *   2. in by: created before the end of the `by` minute that day (the cut off instant plus 60 s)
 *   3. promise day: came in day, plus 1 for next_day, plus 1 more when not in by
 *   4. due day: the When day when set and not earlier than the came in day; else the run sheet day when it is later than the
 *      promise day and was picked ahead (later than the day of the assignment that picked it, made by the end of the promise
 *      day); else the promise day
 *   5. due end: the company midnight that ends the due day
 * runLater: the run sheet day is later than the promise day and no When day applies (so its assignment decides).
 */
export function dueDay(order, promise, cal) {
  const cameKey = cal.dayOf(order.created);
  const cut = cal.cutoff(cameKey, promise.by);
  const inBy = order.created < cut + 60000;
  const promiseKey = addDays(cameKey, (promise.kind === 'next_day' ? 1 : 0) + (inBy ? 0 : 1));
  let dueKey = promiseKey;
  let source = 'promise';
  let runLater = false;
  if (isDay(order.when) && order.when >= cameKey) {
    dueKey = order.when;
    source = 'when';
  } else if (isDay(order.run) && order.run > promiseKey) {
    runLater = true;
    const a = order.assigned;
    if (a != null && Number.isFinite(a)) {
      const aDay = isDay(order.assignedDay) ? order.assignedDay : cal.dayOf(a);
      if (order.run > aDay && (!order.named || cal.dayOf(a) <= promiseKey)) {
        dueKey = order.run;
        source = 'run';
      }
    }
  }
  return { cameKey, promiseKey, dueKey, dueEnd: cal.midnight(addDays(dueKey, 1)), source, inBy, runLater };
}

/* ── Why late ───────────────────────────────────────────────────── */

const REASON_MAP = {
  no_answer: 'no_answer', wrong_address: 'wrong_address', refused: 'refused', not_available: 'not_available',
  damaged: 'damaged', reschedule: 'reschedule', incomplete_address: 'incomplete_address', security_issue: 'security_issue',
  // The dashboard's failure dialog stores its English labels (FailureReasonModal.jsx)
  'no answer / unreachable': 'no_answer', 'wrong address': 'wrong_address', 'customer refused': 'refused',
  'customer not available': 'not_available', 'package damaged': 'damaged', 'requested reschedule': 'reschedule',
  'incomplete address': 'incomplete_address', 'security / access issue': 'security_issue',
  // The driver app's keys, as release 1.8f-b reads them
  customer_refused: 'refused', recipient_absent: 'not_available', unreachable: 'security_issue',
  area_unreachable: 'security_issue', package_damaged: 'damaged',
};
/** A recorded failure reason as one of REASON_KEYS, or null (free text, 'other', package and stop roll ups). Pure */
export function reasonGroup(raw) {
  if (raw == null) return null;
  let s = String(raw).trim().toLowerCase();
  if (s.startsWith('delivery failed: ')) s = s.slice('delivery failed: '.length).trim();
  return Object.prototype.hasOwnProperty.call(REASON_MAP, s) ? REASON_MAP[s] : null;
}

/**
 * The first try's reason: the first 'failed' log's note, else (when that gives none and the order failed exactly once)
 * the order's failure_reason; else null ("no reason given"). Free text never comes back.
 */
export function firstTryReason(logs, failureReason) {
  const failed = (logs || []).filter(l => l.status === 'failed');
  if (!failed.length) return null;
  const first = reasonGroup(failed[0].note);
  if (first) return first;
  return failed.length === 1 ? reasonGroup(failureReason) : null;
}

/**
 * Why one late order was late (R15): the first that matches, counted only when it happened at or before the due end.
 * order: { delivered, picked, out, warehouseAt (ms or null), estMin (the zone's usual minutes), failureReason }
 * facts: { logs: [{ status, note, warehouse_id, ms }] oldest first, pickupFails: [ms] }
 * -> { key } or { key: 'first_try', reason }
 */
export function lateReason(order, facts, dueEnd) {
  const logs = facts?.logs || [];
  const happened = (ms) => ms != null && Number.isFinite(ms) && ms <= dueEnd;
  // 1. A failed pickup (its pickup_requests row or its log)
  if ((facts?.pickupFails || []).some(happened)
    || logs.some(l => /^pickup failed:/i.test(String(l.note || '')) && happened(l.ms))) return { key: 'pickup_failed' };
  // 2. Not delivered first try: its first failed try was by the end of the due day
  const firstFailed = logs.find(l => l.status === 'failed');
  if (firstFailed && happened(firstFailed.ms)) return { key: 'first_try', reason: firstTryReason(logs, order.failureReason) };
  // 3. Still at a hub when the due day ended: in at a hub by then, out (else delivered) after it
  for (let i = 0; i < logs.length; i++) {
    const l = logs[i];
    if (l.status !== 'in_transit' || l.warehouse_id == null || !happened(l.ms)) continue;
    const out = logs.slice(i + 1).find(x => x.status === 'out_for_delivery');
    const left = out ? out.ms : order.delivered;
    if (left != null && left > dueEnd) return { key: 'hub' };
  }
  // 4. Collected after the due day ended
  if (order.picked != null && order.picked > dueEnd) return { key: 'later_pickup' };
  // 5. Longer on the road than the zone's usual time, from a set off before the due end
  const setOff = order.out != null ? order.out : (order.warehouseAt == null ? order.picked : null);
  const minutes = Number(order.estMin);
  if (setOff != null && setOff < dueEnd && minutes > 0 && order.delivered != null && order.delivered - setOff > minutes * 60000) {
    return { key: 'road' };
  }
  return { key: 'other' };
}

const TIP_GROUP = { wrong_address: 'address', incomplete_address: 'address', no_answer: 'phone', not_available: 'phone' };
/**
 * One tip (R17), by the kind with the most late orders: at least 3, strictly more than every other kind, not 'other'.
 * rows: [{ key, n }]; firstTryReasons: the first_try row's by_reason [{ reason, n }]. For first_try, reasons group as
 * address (wrong_address, incomplete_address), phone (no_answer, not_available), no reason given (null) and each other key
 * alone; address or phone when it strictly leads every other group, no reason given included, else the plain first_try tip.
 * -> { key, reason: 'address' | 'phone' | null } | null
 */
export function pickTip(rows, firstTryReasons = []) {
  const list = (rows || []).filter(r => r && Number(r.n) > 0);
  if (!list.length) return null;
  const top = list.reduce((a, b) => (Number(b.n) > Number(a.n) ? b : a));
  const n = Number(top.n);
  if (top.key === 'other' || n < 3 || list.some(r => r !== top && Number(r.n) >= n)) return null;
  let reason = null;
  if (top.key === 'first_try') {
    const groups = new Map();
    for (const r of firstTryReasons || []) {
      if (!r) continue;
      const g = r.reason == null ? null : TIP_GROUP[r.reason] || r.reason; // no reason given is a group of its own
      groups.set(g, (groups.get(g) || 0) + (Number(r.n) || 0));
    }
    for (const g of ['address', 'phone']) {
      const v = groups.get(g) || 0;
      if (v > 0 && [...groups].every(([k, c]) => k === g || c < v)) reason = g;
    }
  }
  return { key: top.key, reason };
}
