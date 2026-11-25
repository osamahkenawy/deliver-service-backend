/**
 * order-city.js: the city filter (owner, Nov 16 2026: "filter the city everywhere"). One query parameter, ?city=, on the
 * lists built from orders: the Orders page and Dispatch's List view (GET /orders, /orders/list-counts, /orders/page-counts,
 * /orders/export), the Dispatch board and the Live map (GET /dispatch, POST /dispatch/auto-assign-all), Reports (every tab,
 * the CSV and PDF files and the emailed schedules: lib/report-period.js), and Cashflow (Driver cash, Merchant payouts,
 * the COD orders list). The dashboard's one CityFilter component lists GET /orders/cities.
 *
 * The city is the order's region field (orders.recipient_emirate, Nov 13 2026: the emirate in the UAE, the country's own
 * division where Traseallo lists them, else the city typed), and for an order without one, its zone's (zones.emirate, else
 * zones.city).
 * Matching follows the column's collation, so 'dubai' finds 'Dubai'.
 *
 *   citySql(alias)           the SQL of an order's city (NULL when it has none)
 *   parseCities(value)       'Dubai,Sharjah' (or an array) -> ['Dubai', 'Sharjah']; NO_CITY stands for "no city"
 *   cityFilter(value, alias) { sql: ' AND (...)', params, cities } to add to a WHERE
 *   orderCities(tenantId)    { cities: [{ name, orders }], none } the company's cities, most orders first
 */
import { query } from './database.js';

export const NO_CITY = '__none';
const MAX_CITIES = 30;
const MAX_LEN = 100;

export const citySql = (a = 'o') =>
  `COALESCE(NULLIF(TRIM(${a}.recipient_emirate), ''), (SELECT COALESCE(NULLIF(TRIM(cz.emirate), ''), NULLIF(TRIM(cz.city), '')) FROM zones cz WHERE cz.id = ${a}.zone_id))`;

/** The cities asked for: a comma list or an array, trimmed, without repeats, at most 30 */
export function parseCities(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  return [...new Set(list.map(s => String(s ?? '').trim().slice(0, MAX_LEN)).filter(Boolean))].slice(0, MAX_CITIES);
}

/** " AND (<city> IN (?, ?) OR <city> IS NULL)" for the cities asked for; empty when none */
export function cityFilter(value, alias = 'o') {
  const cities = parseCities(value);
  if (!cities.length) return { sql: '', params: [], cities };
  const named = cities.filter(c => c !== NO_CITY);
  const parts = [];
  if (named.length) parts.push(`${citySql(alias)} IN (${named.map(() => '?').join(', ')})`);
  if (named.length < cities.length) parts.push(`${citySql(alias)} IS NULL`);
  return { sql: ` AND (${parts.join(' OR ')})`, params: named, cities };
}

/** The company's cities on its orders, most orders first (at most 300), and how many orders have none */
export async function orderCities(tenantId) {
  const rows = await query(
    `SELECT ${citySql('o')} AS city, COUNT(*) AS n FROM orders o WHERE o.tenant_id = ?
     GROUP BY city ORDER BY n DESC LIMIT 301`, [tenantId]);
  let none = 0;
  const cities = [];
  for (const r of rows) {
    if (r.city == null || r.city === '') none += Number(r.n) || 0;
    else if (cities.length < 300) cities.push({ name: String(r.city), orders: Number(r.n) || 0 });
  }
  return { cities, none };
}
