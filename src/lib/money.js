/**
 * money.js: amounts in the company's own currency decimals (Kuwait trial K1, Nov 26 2026).
 *
 * KWD, BHD, OMR, JOD, TND and LYD have 3 decimals (1 KWD = 1000 fils); every other currency keeps the 2 decimals
 * the system has always used (never fewer, so 0 decimal currencies such as JPY are unchanged too).
 *
 * The one rule that keeps every existing AED company exactly as it was: round and format with the company's
 * `dp`, never with a literal 2. With dp 2, roundMoney(x, 2) is Math.round(x * 100) / 100 (the old round2, bit for
 * bit) and toMoneyString(x, 2) is Number(x).toFixed(2).
 *
 *   const dp = await tenantDecimals(tenantId);   // 2 or 3
 *   const fee = roundMoney(km * perKm, dp);
 *   const label = `${currency} ${toMoneyString(fee, dp)}`;
 *   if (Math.abs(diff) > moneyTolerance(dp, 0.004)) ...   // 0.004 stays 0.004 for dp 2, 0.0004 for dp 3
 */
import { query } from './database.js';

const dpCache = new Map(); // currency code → 2 | 3

/** 3 for currencies whose ISO minor unit is 3 (KWD, BHD, OMR, JOD, TND, LYD), 2 for everything else */
export function currencyDecimals(currency) {
  const code = String(currency || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return 2;
  if (dpCache.has(code)) return dpCache.get(code);
  let dp = 2;
  try {
    const max = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits;
    if (max >= 3) dp = 3;
  } catch { /* unknown code: keep 2 */ }
  dpCache.set(code, dp);
  return dp;
}

/** Math.round(v * 10^dp) / 10^dp: with dp 2 exactly the old round2 (NaN in, NaN out, like the original) */
export function roundMoney(value, dp = 2) {
  const f = dp === 3 ? 1000 : 100;
  return Math.round(Number(value) * f) / f;
}

/**
 * A fee rounded to the company's "Round delivery fees to" step (K3, M4, off by default): the nearest multiple of
 * `step` (0.25, 0.5, 1 in AED; 0.050, 0.100, 0.250 in KWD), then roundMoney at dp. No step (empty, 0, off) is
 * roundMoney alone, so a company that never set it gets exactly the old fee.
 * Worked in whole units of the currency (fils, cents), so a half step rounds up: 0.150 on 0.100 is 0.200, 1.375 on 0.250
 * is 1.500 (fee / step in floats gave 1.4999999999999998 and 0.100).
 * roundFee(2.386, 0.25, 3) = 2.5; roundFee(2.386, null, 3) = 2.386
 */
export function roundFee(fee, step, dp = 2) {
  const s = Number(step);
  if (!(s > 0)) return roundMoney(fee, dp);
  const f = dp === 3 ? 1000 : 100; // roundMoney's factor
  const su = Math.round(s * f);
  if (!(su > 0)) return roundMoney(fee, dp);
  return roundMoney(Math.round(Math.round(Number(fee) * f) / su) * su / f, dp);
}

/** roundMoney for the `Math.round((Number(n) || 0) * 100) / 100` copies: a missing or bad value counts as 0 */
export function roundMoneyOr0(value, dp = 2) {
  return roundMoney(Number(value) || 0, dp);
}

/** Number(v).toFixed(dp): for every `toFixed(2)` on an amount (CSV, PDF, email and WhatsApp text, API strings) */
export function toMoneyString(value, dp = 2) {
  return Number(value).toFixed(dp === 3 ? 3 : 2);
}

/** A tolerance written for 2 decimals (0.004, 0.005, 0.01...), scaled to the currency: unchanged for dp 2 */
export function moneyTolerance(dp, toleranceAt2) {
  return dp === 3 ? toleranceAt2 / 10 : toleranceAt2;
}

/** 0.01 or 0.001: the smallest amount in this currency */
export function moneyUnit(dp = 2) {
  return dp === 3 ? 0.001 : 0.01;
}

/** "AED 1,234.50" / "KWD 1,234.125": the plain en-US form the backend already prints in PDFs and emails */
export function formatMoney(value, currency, dp = currencyDecimals(currency)) {
  const n = Number(value) || 0;
  const text = n.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return currency ? `${currency} ${text}` : text;
}

const TTL_MS = 5 * 60 * 1000;
const tenantCache = new Map(); // tenantId → { currency, dp, at }

/** { currency, dp } of a company (cached for a few minutes, like tenantTimeZone) */
export async function tenantMoney(tenantId) {
  const key = Number(tenantId) || 0;
  const hit = tenantCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return { currency: hit.currency, dp: hit.dp };
  let currency = 'AED';
  try {
    const [row] = await query('SELECT currency FROM tenants WHERE id = ?', [key]);
    if (row?.currency) currency = String(row.currency).toUpperCase();
  } catch { /* keep the column default */ }
  const dp = currencyDecimals(currency);
  tenantCache.set(key, { currency, dp, at: Date.now() });
  return { currency, dp };
}

/** The company's decimals: 2 or 3 */
export async function tenantDecimals(tenantId) {
  return (await tenantMoney(tenantId)).dp;
}

/** Call after Settings changes a company's currency */
export function forgetTenantMoney(tenantId) {
  tenantCache.delete(Number(tenantId) || 0);
}
