/**
 * number-floors.js: the lowest number a company's invoices may take next, kept when a company starts fresh (lib/company-reset.js,
 * Nov 23 2026). Invoice numbers come from the highest one in the table (routes/invoices.js getNextInvoiceNumber: INV-0042;
 * lib/period-invoices.js nextNumber: INV-2611-007), so with the old invoices gone they would start at 1 again, and an
 * accounting app that already has INV-0001 (Zoho Books finds invoices by number) would mix the new one with the old.
 *
 * settings key 'number_floors' (JSON): { inv: 42, period: { 'INV-2611-': 7 } }. Read on each number; none means 0.
 *   floorOf(tenantId, key, q)      the floor for 'inv', or for a period prefix ('INV-2611-')
 *   numberFloorsNow(tenantId, q)   the floors a company's invoices have now (the reset keeps them)
 */
import { query } from './database.js';

const KEY = 'number_floors';
const parse = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(String(v)) || {}; } catch { return {}; } };

/** The floor for a numbering: 'inv' (order invoices), or a period invoice prefix such as 'INV-2611-'. q: a query function or a connection */
export async function floorOf(tenantId, key, q = query) {
  try {
    const run = typeof q === 'function' ? q : async (sql, args) => (await q.query(sql, args))[0];
    const [row] = await run('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ? LIMIT 1', [tenantId, KEY]);
    const f = parse(row?.value);
    const n = key === 'inv' ? f.inv : f.period?.[key];
    return Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : 0;
  } catch {
    return 0;
  }
}

/** The highest numbers a company's invoices have now, joined with any floors it had: what a reset keeps */
export async function numberFloorsNow(tenantId, q = query) {
  const run = typeof q === 'function' ? q : async (sql, args) => (await q.query(sql, args))[0];
  const [old] = await run('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ? LIMIT 1', [tenantId, KEY]).catch(() => []);
  const f = parse(old?.value);
  const [inv] = await run(
    "SELECT MAX(CAST(SUBSTRING(invoice_number, 5) AS UNSIGNED)) AS n FROM invoices WHERE tenant_id = ? AND invoice_number REGEXP '^INV-[0-9]+$'", [tenantId]).catch(() => []);
  const per = await run(
    "SELECT SUBSTRING(number, 1, 9) AS p, MAX(CAST(SUBSTRING(number, 10) AS UNSIGNED)) AS n FROM period_invoices WHERE tenant_id = ? AND number REGEXP '^INV-[0-9]{4}-[0-9]+$' GROUP BY p",
    [tenantId]).catch(() => []);
  const period = { ...(f.period || {}) };
  for (const r of per) period[r.p] = Math.max(Number(period[r.p]) || 0, Number(r.n) || 0);
  return { inv: Math.max(Number(f.inv) || 0, Number(inv?.n) || 0), period };
}

export const NUMBER_FLOORS_KEY = KEY;
