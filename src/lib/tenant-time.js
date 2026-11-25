/**
 * tenant-time.js — dates on the company's clock (Settings › General › Time zone).
 *
 * The server runs on UTC, so a date taken from `new Date()` is yesterday's for a Dubai company
 * between midnight and 04:00 (an order created at 01:39 on 1 Nov was numbered TRS-20261031-…).
 */
import { query } from './database.js';
import { validTimezone } from './country-defaults.js';
import { orderPrefix, FALLBACK_PREFIX } from './order-prefix.js';

const DEFAULT_TZ = 'Asia/Dubai';
const TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // tenantId → { tz, at }

/** The tenant's IANA time zone (cached for a few minutes) */
export async function tenantTimeZone(tenantId) {
  const hit = cache.get(tenantId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.tz;
  let tz = DEFAULT_TZ;
  try {
    const [row] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
    tz = validTimezone(row?.timezone) || DEFAULT_TZ;
  } catch { /* keep the default */ }
  cache.set(tenantId, { tz, at: Date.now() });
  return tz;
}

/** { year: '2026', month: '11', day: '01' } for `date` in `timeZone` */
export function localDateParts(date = new Date(), timeZone = DEFAULT_TZ) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  }
  const get = (type) => parts.find(p => p.type === type)?.value;
  return { year: get('year'), month: get('month'), day: get('day') };
}

/**
 * A free order number for today on the company's clock: <PREFIX>-YYYYMMDD-NNNN, the prefix being the company's own
 * (lib/order-prefix.js, Nov 16 2026: VEL for Velora; orders made before keep their TRS numbers). Order numbers are
 * unique across every company (the column's UNIQUE key), and companies can share a prefix, so a taken number is
 * skipped, and six digits are used if four keep colliding.
 */
export async function uniqueOrderNumber(tenantId, at = new Date()) {
  // `at`: the order's day (past orders imported keep theirs); default today
  const { year, month, day } = localDateParts(at, await tenantTimeZone(tenantId));
  let prefix = FALLBACK_PREFIX;
  try { prefix = await orderPrefix(tenantId); } catch (e) { console.error('[order number] prefix:', e.message); }
  for (let attempt = 0; attempt < 8; attempt++) {
    const digits = attempt < 5 ? 4 : 6;
    const candidate = `${prefix}-${year}${month}${day}-${Math.floor(Math.random() * 9 * 10 ** (digits - 1)) + 10 ** (digits - 1)}`;
    const [taken] = await query('SELECT id FROM orders WHERE order_number = ? LIMIT 1', [candidate]).catch(() => []);
    if (!taken) return candidate;
  }
  return `${prefix}-${year}${month}${day}-${String(Date.now()).slice(-8)}`;
}
