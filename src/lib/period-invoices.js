/**
 * period-invoices.js: one invoice per merchant per week or month (release 2.1e-a; docs/simplify-2026-11/INVOICES.md,
 * decisions D99 to D103 and D107, approved Nov 11; Figma "Simplify · Cashflow" C6 188:1014).
 *
 * Each order's fee invoice stays as it is and becomes a LINE (invoices.period_invoice_id); a period invoice groups a
 * merchant's lines of a week (Monday to Sunday, the default) or a month (set per merchant, merchant_invoice_cycles).
 *  - A line belongs to the day its order was delivered (failed or returned: the day it ended; a failed delivery charge
 *    or a line without an order: the day it was issued). A line waits while its order is still on the way.
 *  - Period invoices are issued by themselves the day after the period ends (an hourly job, and when the page loads),
 *    for every merchant with lines in it, due after the company's invoice days (invoice_due_days, 15). Grouping gives
 *    each line the period invoice's due date. "New invoice" issues a merchant's lines now, mid period, with an
 *    optional one off charge (D100).
 *  - The invoices made before stay as they are (D103): only lines from the first Monday after this release (settings
 *    key period_invoices_from, set on first use for each company) are grouped.
 *  - Nothing is stored on the period invoice but its period, number and due date: its amount, what was paid and what
 *    payouts took from COD come from its lines (credit notes and invoice_payments). Merchant payouts keep netting the
 *    lines (D101): a period invoice they paid shows "Taken from COD"; one the next payout covers asks for nothing.
 *  - Recording a payment on it pays its lines oldest first; part payments are allowed (D102).
 *  - The label under each merchant (D107): COD merchant when payouts take their fees from COD, Monthly credit when
 *    monthly, else Prepaid orders.
 * Release 2.1e-b (D104): reminders by email, sent by the same hourly job from 09:00 company time: 3 days before the
 * due date, on the day, then every 7 days while overdue (one per stage, a missed day caught up the next run; a stage a
 * person already emailed in is skipped). Only invoices that ask to be paid, to merchants with an email. On until the
 * company switches it off (settings key invoice_reminders = '0'). The first email a merchant gets for an invoice is the
 * invoice itself. Every reminder is in period_invoice_reminders (a failed one is tried again, three times at most).
 */
import cron from 'node-cron';
import pool, { query, execute } from './database.js';
// orders.reference_id — the merchant's own order number, on the invoice too (owner, Nov 21 2026)
import { ensureOrderSourceColumns } from './order-source.js';
import { ensureInvoiceLedgerSchema, addInvoicePayment, invoiceMoney } from './invoice-payments.js';
import { validTimeZone, localDate, localMidnight, dayKey, tzOffsetMs } from './report-period.js';
import { nextPayoutCover } from './merchant-payouts.js';
import { BALANCE_METHOD, balanceRoom, checkBalance, addBalanceDebt, BalancePayError } from './balance-pay.js';
import { getFinancialConfig } from './financial.js';
import { logAudit } from './audit.js';
import { buildPeriodInvoicePdf, invoiceEmailParts } from './period-invoice-pdf.js';
import { ensureSignupColumns } from './merchant-signup.js';
import { floorOf } from './number-floors.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
export const CYCLES = ['week', 'month'];
export const PAY_METHODS = ['bank_transfer', 'cash', 'card', 'cheque', 'other'];
const SWITCH_KEY = 'period_invoices_from';
const DEFAULT_DUE_DAYS = 15;

export class PeriodInvoiceError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

let ready = null;
export function ensurePeriodInvoiceSchema() {
  if (!ready) {
    ready = (async () => {
      await ensureInvoiceLedgerSchema();
      await execute(`
        CREATE TABLE IF NOT EXISTS period_invoices (
          id           INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id    INT NOT NULL,
          client_id    INT NOT NULL,
          number       VARCHAR(30) NOT NULL,
          period_kind  VARCHAR(10) NOT NULL DEFAULT 'week',
          period_from  DATE NOT NULL,
          period_to    DATE NOT NULL,
          auto_key     VARCHAR(40) NULL,
          issued_at    DATETIME NOT NULL,
          due_date     DATE NOT NULL,
          created_by   INT NULL,
          emailed_at   DATETIME NULL,
          emailed_to   VARCHAR(190) NULL,
          reminded_at  DATETIME NULL,
          created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_pi_number (tenant_id, number),
          UNIQUE KEY uq_pi_auto (tenant_id, client_id, auto_key),
          INDEX idx_pi_client (tenant_id, client_id),
          INDEX idx_pi_due (tenant_id, due_date)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await execute(`
        CREATE TABLE IF NOT EXISTS merchant_invoice_cycles (
          tenant_id   INT NOT NULL,
          client_id   INT NOT NULL,
          cycle       VARCHAR(10) NOT NULL DEFAULT 'week',
          updated_by  INT NULL,
          updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (tenant_id, client_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      // When a person last emailed it (Send or Remind on the page): a reminder stage they emailed in is skipped (2.1e-b)
      const piCols = new Set((await query(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'period_invoices'"
      )).map(c => c.COLUMN_NAME));
      if (!piCols.has('manual_sent_at')) await execute('ALTER TABLE period_invoices ADD COLUMN manual_sent_at DATETIME NULL');
      // The reminders sent by themselves (release 2.1e-b, D104): one row per invoice and stage
      await execute(`
        CREATE TABLE IF NOT EXISTS period_invoice_reminders (
          id                 INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id          INT NOT NULL,
          period_invoice_id  INT NOT NULL,
          stage              VARCHAR(20) NOT NULL,
          day                DATE NOT NULL,
          email              VARCHAR(190) NULL,
          status             VARCHAR(10) NOT NULL DEFAULT 'sending',
          attempts           INT NOT NULL DEFAULT 1,
          error              VARCHAR(255) NULL,
          sent_at            DATETIME NULL,
          created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_pir_stage (tenant_id, period_invoice_id, stage),
          INDEX idx_pir_tenant (tenant_id, day)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      // The PDF and email words in the language of whoever last sent one (the reminders of release 2.1e-b use them)
      await execute(`
        CREATE TABLE IF NOT EXISTS invoice_doc_words (
          tenant_id   INT NOT NULL PRIMARY KEY,
          lang        VARCHAR(8) NOT NULL DEFAULT 'en',
          labels      MEDIUMTEXT NULL,
          updated_by  INT NULL,
          updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const cols = new Set((await query(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices'"
      )).map(c => c.COLUMN_NAME));
      if (!cols.has('period_invoice_id')) await execute('ALTER TABLE invoices ADD COLUMN period_invoice_id INT NULL');
      if (!(await query("SHOW INDEX FROM invoices WHERE Key_name = 'idx_inv_period'")).length) {
        await execute('ALTER TABLE invoices ADD INDEX idx_inv_period (tenant_id, period_invoice_id)');
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/* ── Days on the company's calendar ─────────────────────────────────────── */

const addDays = (day, n) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const weekStart = (day) => { const [y, m, d] = day.split('-').map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return addDays(day, -((wd + 6) % 7)); };
const monthStart = (day) => `${day.slice(0, 7)}-01`;
const monthEnd = (day) => { const [y, m] = day.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const startSec = (tz, day) => { const [y, m, d] = day.split('-').map(Number); return Math.floor(localMidnight(tz, y, m - 1, d) / 1000); };
const dayOfTs = (tz, ts) => dayKey(localDate(tz, Number(ts) * 1000));
/** The period a day falls in: { from, to, key } */
function periodOf(cycle, day) {
  if (cycle === 'month') { const from = monthStart(day); return { from, to: monthEnd(day), key: `month:${from}` }; }
  const from = weekStart(day);
  return { from, to: addDays(from, 6), key: `week:${from}` };
}
const nextPeriod = (cycle, p) => periodOf(cycle, addDays(p.to, 1));

async function companyOf(tenantId) {
  const [t] = await query('SELECT name, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = t?.timezone && validTimeZone(t.timezone) === t.timezone ? t.timezone : 'UTC';
  return { name: t?.name || '', currency: t?.currency || '', tz };
}

async function dueDaysOf(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'invoice_due_days'", [tenantId]).catch(() => []);
  const n = parseInt(row?.value, 10);
  return Number.isInteger(n) && n >= 0 && n <= 365 ? n : DEFAULT_DUE_DAYS;
}

/**
 * The first day period invoices cover (D103): the Monday after the first time this ran for the company, kept in
 * settings so it never moves. Lines before it stay per order invoices.
 */
export async function switchDay(tenantId, tz, nowMs = Date.now()) {
  const [row] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, SWITCH_KEY]);
  if (row && /^\d{4}-\d{2}-\d{2}$/.test(String(row.value))) return String(row.value);
  const today = dayKey(localDate(tz, nowMs));
  const day = addDays(weekStart(today), 7);
  await execute("INSERT IGNORE INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, 'string')", [tenantId, SWITCH_KEY, day]);
  const [again] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, SWITCH_KEY]);
  return /^\d{4}-\d{2}-\d{2}$/.test(String(again?.value)) ? String(again.value) : day;
}

/* ── Merchants: weekly or monthly ───────────────────────────────────────── */

async function cyclesOf(tenantId) {
  const rows = await query('SELECT client_id, cycle FROM merchant_invoice_cycles WHERE tenant_id = ?', [tenantId]);
  return new Map(rows.map(r => [Number(r.client_id), CYCLES.includes(r.cycle) ? r.cycle : 'week']));
}

export async function merchantCycle(tenantId, clientId) {
  await ensurePeriodInvoiceSchema();
  const [row] = await query('SELECT cycle FROM merchant_invoice_cycles WHERE tenant_id = ? AND client_id = ?', [tenantId, clientId]);
  return CYCLES.includes(row?.cycle) ? row.cycle : 'week';
}

export async function setMerchantCycle(tenantId, clientId, cycle, userId = null) {
  if (!CYCLES.includes(cycle)) throw new PeriodInvoiceError('BAD_CYCLE', 'Choose weekly or monthly');
  await ensurePeriodInvoiceSchema();
  const [c] = await query('SELECT id FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new PeriodInvoiceError('NOT_FOUND', 'Merchant not found', 404);
  await execute(
    `INSERT INTO merchant_invoice_cycles (tenant_id, client_id, cycle, updated_by) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE cycle = VALUES(cycle), updated_by = VALUES(updated_by)`,
    [tenantId, clientId, cycle, userId]
  );
  return cycle;
}

/* ── Lines ──────────────────────────────────────────────────────────────── */

// The day a line belongs to (a UTC timestamp): its order's delivery, or the end of a failed or returned order; a
// failed delivery charge or a line without an order: the day it was issued
const LINE_TS = `UNIX_TIMESTAMP(CASE WHEN i.order_id IS NULL OR o.id IS NULL OR i.invoice_type = 'failed_charge'
    THEN COALESCE(i.issued_at, i.created_at) ELSE COALESCE(o.delivered_at, o.updated_at) END)`;
// A merchant's fee invoice that can be a line: issued, not voided, its order done (or none)
const LINE_OK = `i.client_id IS NOT NULL AND COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge')
    AND i.status NOT IN ('draft', 'void', 'cancelled')`;
const ORDER_DONE = `(i.order_id IS NULL OR o.id IS NULL OR i.invoice_type = 'failed_charge' OR o.status IN ('delivered', 'failed', 'returned'))`;

/** Lines not on a period invoice yet whose day is on or after the switch day (one merchant, or all) */
async function waitingLines(tenantId, fromSec, clientId = null) {
  return query(
    `SELECT i.id, i.client_id, i.total_amount, i.order_id, ${LINE_TS} AS ts
     FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     WHERE i.tenant_id = ? AND ${LINE_OK} AND i.period_invoice_id IS NULL AND ${ORDER_DONE}
       ${clientId ? 'AND i.client_id = ?' : ''}
     HAVING ts >= ?
     ORDER BY ts, i.id`,
    clientId ? [tenantId, clientId, fromSec] : [tenantId, fromSec]
  );
}

/** The next number for an invoice issued on `day`: INV-2611-001, one sequence per company per month */
async function nextNumber(conn, tenantId, day) {
  const prefix = `INV-${day.slice(2, 4)}${day.slice(5, 7)}-`;
  const [[row]] = await conn.query(
    'SELECT MAX(CAST(SUBSTRING(number, ?) AS UNSIGNED)) AS n FROM period_invoices WHERE tenant_id = ? AND number LIKE ?',
    [prefix.length + 1, tenantId, `${prefix}%`]
  );
  // Never below the company's floor for the month (a company that started fresh, lib/company-reset.js)
  const n = Math.max(Number(row?.n) || 0, await floorOf(tenantId, prefix, conn));
  return `${prefix}${String(n + 1).padStart(3, '0')}`;
}

/**
 * Issues one period invoice for these lines (a transaction; lines another issue took first are left out). Returns
 * { id, number } or null (nothing left to group, or that period was issued already).
 */
async function issueGroup(tenantId, { clientId, kind, from, to, autoKey = null, lineIds, issueDay, dueDay, userId = null }) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [free] = await conn.query(
        'SELECT id FROM invoices WHERE tenant_id = ? AND id IN (?) AND period_invoice_id IS NULL FOR UPDATE', [tenantId, lineIds]
      );
      if (!free.length) { await conn.rollback(); return null; }
      const number = await nextNumber(conn, tenantId, issueDay);
      const [r] = await conn.query(
        `INSERT INTO period_invoices (tenant_id, client_id, number, period_kind, period_from, period_to, auto_key, issued_at, due_date, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?)`,
        [tenantId, clientId, number, kind, from, to, autoKey, dueDay, userId]
      );
      // Each line is due with its period invoice (an overdue one is not overdue any more)
      await conn.query(
        `UPDATE invoices SET period_invoice_id = ?, due_date = ?, status = IF(status = 'overdue', 'sent', status)
         WHERE tenant_id = ? AND id IN (?) AND period_invoice_id IS NULL`,
        [r.insertId, dueDay, tenantId, free.map(f => f.id)]
      );
      await conn.commit();
      return { id: r.insertId, number };
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (err.code === 'ER_DUP_ENTRY' && String(err.message).includes('uq_pi_auto')) return null;
      if (err.code !== 'ER_DUP_ENTRY' || attempt >= 5) throw err;
    } finally {
      conn.release();
    }
  }
  return null;
}

/**
 * Issues the period invoices that are due (D100): for every merchant, the lines of each period that ended before today
 * go on that period's invoice. A line whose period was issued already (it came late) goes on the next period not
 * issued yet. Safe to run any time and twice. Returns the invoices issued.
 */
export async function issueDue(tenantId, { nowMs = Date.now() } = {}) {
  await ensurePeriodInvoiceSchema();
  const { tz } = await companyOf(tenantId);
  const from = await switchDay(tenantId, tz, nowMs);
  const today = dayKey(localDate(tz, nowMs));
  if (from >= today) return [];
  const lines = await waitingLines(tenantId, startSec(tz, from));
  if (!lines.length) return [];
  const cycles = await cyclesOf(tenantId);
  const issued = new Set((await query(
    'SELECT client_id, auto_key FROM period_invoices WHERE tenant_id = ? AND auto_key IS NOT NULL', [tenantId]
  )).map(r => `${r.client_id}|${r.auto_key}`));
  const groups = new Map(); // client|key → { clientId, cycle, period, ids }
  for (const l of lines) {
    const clientId = Number(l.client_id);
    const cycle = cycles.get(clientId) || 'week';
    let p = periodOf(cycle, dayOfTs(tz, l.ts));
    while (issued.has(`${clientId}|${p.key}`)) p = nextPeriod(cycle, p);
    if (p.to >= today) continue; // its period is still open
    const k = `${clientId}|${p.key}`;
    if (!groups.has(k)) groups.set(k, { clientId, cycle, period: p, ids: [] });
    groups.get(k).ids.push(l.id);
  }
  if (!groups.size) return [];
  const dueDay = addDays(today, await dueDaysOf(tenantId));
  const out = [];
  for (const g of groups.values()) {
    // The first period starts on the switch day (a month that began before it)
    const periodFrom = g.period.from < from ? from : g.period.from;
    const made = await issueGroup(tenantId, { clientId: g.clientId, kind: g.cycle, from: periodFrom, to: g.period.to, autoKey: g.period.key,
      lineIds: g.ids, issueDay: today, dueDay });
    if (made) out.push(made);
  }
  if (out.length) console.log(`[PeriodInvoices] tenant ${tenantId}: issued ${out.map(o => o.number).join(', ')}`);
  return out;
}

/**
 * New invoice (D100): a merchant's lines not invoiced yet, now, mid period (all of them, or none with only a one off
 * charge: extraLineIds, made by the route). Returns { id, number }.
 */
export async function issueNow(tenantId, clientId, { userId = null, includeWaiting = true, extraLineIds = [], nowMs = Date.now() } = {}) {
  await ensurePeriodInvoiceSchema();
  const [c] = await query('SELECT id FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new PeriodInvoiceError('NOT_FOUND', 'Merchant not found', 404);
  const { tz } = await companyOf(tenantId);
  const switchFrom = await switchDay(tenantId, tz, nowMs);
  const today = dayKey(localDate(tz, nowMs));
  const lines = includeWaiting ? await waitingLines(tenantId, startSec(tz, switchFrom), clientId) : [];
  const ids = [...lines.map(l => l.id), ...extraLineIds];
  if (!ids.length) throw new PeriodInvoiceError('NOTHING', 'This merchant has no orders to invoice yet');
  const days = lines.map(l => dayOfTs(tz, l.ts)).sort();
  const from = days[0] && days[0] < today ? days[0] : today;
  const made = await issueGroup(tenantId, { clientId, kind: 'now', from, to: today, lineIds: ids, issueDay: today,
    dueDay: addDays(today, await dueDaysOf(tenantId)), userId });
  if (!made) throw new PeriodInvoiceError('NOTHING', 'This merchant has no orders to invoice yet');
  return made;
}

/* ── Figures ────────────────────────────────────────────────────────────── */

/** Per period invoice id: lines, totals, credit notes, payments by source and the newest payment */
async function figuresOf(tenantId, ids) {
  const out = new Map(ids.map(id => [Number(id), {
    lines: 0, orders: 0, cod_orders: 0, subtotal: 0, discount: 0, tax: 0, total: 0, credited: 0,
    netted: 0, paid_other: 0, paid: 0, last_paid_at: null, last_method: null, line_ids: [],
  }]));
  if (!ids.length) return out;
  const [lines, credits, pays] = await Promise.all([
    query(
      `SELECT i.id, i.period_invoice_id AS pid, i.order_id, o.payment_method AS order_payment, i.subtotal, COALESCE(i.discount_amount, 0) AS discount,
              COALESCE(i.tax_amount, 0) AS tax, i.total_amount
       FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
       WHERE i.tenant_id = ? AND i.period_invoice_id IN (?) AND i.status NOT IN ('void', 'cancelled')`, [tenantId, ids]),
    query(
      `SELECT l.period_invoice_id AS pid, COALESCE(SUM(-cn.total_amount), 0) AS credited
       FROM invoices cn JOIN invoices l ON l.id = cn.original_invoice_id AND l.tenant_id = cn.tenant_id
       WHERE cn.tenant_id = ? AND cn.invoice_type = 'credit_note' AND cn.status NOT IN ('void', 'cancelled') AND l.period_invoice_id IN (?)
       GROUP BY l.period_invoice_id`, [tenantId, ids]),
    query(
      `SELECT l.period_invoice_id AS pid, p.source, p.method, p.amount, p.paid_at
       FROM invoice_payments p JOIN invoices l ON l.id = p.invoice_id AND l.tenant_id = p.tenant_id
       WHERE p.tenant_id = ? AND l.period_invoice_id IN (?) ORDER BY p.paid_at, p.id`, [tenantId, ids]),
  ]);
  for (const l of lines) {
    const f = out.get(Number(l.pid));
    if (!f) continue;
    f.lines += 1;
    f.line_ids.push(Number(l.id));
    if (l.order_id) { f.orders += 1; if (l.order_payment === 'cod') f.cod_orders += 1; }
    f.subtotal = round2(f.subtotal + round2(l.subtotal));
    f.discount = round2(f.discount + round2(l.discount));
    f.tax = round2(f.tax + round2(l.tax));
    f.total = round2(f.total + round2(l.total_amount));
  }
  for (const c of credits) { const f = out.get(Number(c.pid)); if (f) f.credited = round2(c.credited); }
  for (const p of pays) {
    const f = out.get(Number(p.pid));
    if (!f) continue;
    const a = round2(p.amount);
    f.paid = round2(f.paid + a);
    if (p.source === 'payout') f.netted = round2(f.netted + a);
    else {
      f.paid_other = round2(f.paid_other + a);
      if (a > 0) { f.last_method = p.method || null; }
    }
    if (a > 0) f.last_paid_at = p.paid_at;
  }
  return out;
}

/** The status of a period invoice from its figures (dates are company days) */
function statusOf(f, dueDate, today, cover) {
  const amount = round2(Math.max(0, f.total - f.credited));
  const left = round2(Math.max(0, amount - f.paid));
  const covered = round2(Math.min(left, cover));
  const ask = round2(left - covered);
  let status;
  let overdueDays = 0;
  if (left <= 0.004) status = f.netted > 0.004 && f.paid_other <= 0.004 ? 'cod' : 'paid';
  else if (ask <= 0.004) status = 'cod_next';
  else if (dueDate < today) { status = 'overdue'; overdueDays = daysBetween(dueDate, today); }
  else if (f.paid > 0.004 || covered > 0.004) status = 'part';
  else status = 'issued';
  return { amount, left, covered, ask, status, overdue_days: overdueDays };
}

const merchantLabel = (f, cycle) => (f.netted > 0.004 || f.covered > 0.004 || (f.cod_orders > 0 && f.cod_orders * 2 >= f.orders) ? 'cod'
  : cycle === 'month' ? 'credit' : 'prepaid');

/** What the next payout to each merchant takes, per line (empty when payouts can't be read) */
async function coverByLine(tenantId) {
  try { return await nextPayoutCover(tenantId); } catch (err) {
    console.error('[PeriodInvoices] payout cover:', err.message);
    return new Map();
  }
}

/**
 * The Invoices tab (C6): the period invoices (newest first) with their figures and status, the cards, the rules,
 * the earlier per order invoices still open and the fees waiting for the next invoices.
 */
export async function periodInvoices(tenantId, { nowMs = Date.now(), clientId = null, limit = 300 } = {}) {
  await ensurePeriodInvoiceSchema();
  await issueDue(tenantId, { nowMs }).catch(err => console.error('[PeriodInvoices] issue:', err.message));
  const { currency, tz } = await companyOf(tenantId);
  const from = await switchDay(tenantId, tz, nowMs);
  const today = dayKey(localDate(tz, nowMs));
  const monthFromSec = startSec(tz, monthStart(today));
  const rows = await query(
    `SELECT pi.id, pi.client_id, pi.number, pi.period_kind, DATE_FORMAT(pi.period_from, '%Y-%m-%d') AS period_from,
            DATE_FORMAT(pi.period_to, '%Y-%m-%d') AS period_to, pi.issued_at, DATE_FORMAT(pi.due_date, '%Y-%m-%d') AS due_date,
            pi.emailed_at, pi.emailed_to, pi.reminded_at, pi.manual_sent_at, c.full_name, c.company_name, c.email, c.phone
     FROM period_invoices pi LEFT JOIN clients c ON c.id = pi.client_id AND c.tenant_id = pi.tenant_id
     WHERE pi.tenant_id = ? ${clientId ? 'AND pi.client_id = ?' : ''}
     ORDER BY pi.issued_at DESC, pi.id DESC LIMIT ?`,
    clientId ? [tenantId, clientId, limit] : [tenantId, limit]
  );
  const figs = await figuresOf(tenantId, rows.map(r => r.id));
  const cover = await coverByLine(tenantId);
  const cycles = await cyclesOf(tenantId);
  const list = rows.map((r) => {
    const f = figs.get(Number(r.id));
    const c = f.line_ids.reduce((s, id) => s + (cover.get(id) || 0), 0);
    const st = statusOf(f, r.due_date, today, c);
    const cycle = cycles.get(Number(r.client_id)) || 'week';
    return {
      id: r.id, number: r.number, client_id: r.client_id, merchant: r.company_name || r.full_name || null, contact: r.company_name && r.full_name ? r.full_name : null,
      email: r.email || null, phone: r.phone || null, label: merchantLabel({ ...f, covered: st.covered }, cycle), cycle,
      period_kind: r.period_kind, period_from: r.period_from, period_to: r.period_to, issued_at: r.issued_at, due_date: r.due_date,
      orders: f.orders, lines: f.lines, fees: round2(f.subtotal - f.discount), vat: f.tax, credited: f.credited,
      netted: f.netted, paid_other: f.paid_other, last_paid_at: f.last_paid_at, paid_by: f.last_method,
      emailed_at: r.emailed_at, emailed_to: r.emailed_to, reminded_at: r.reminded_at, manual_sent_at: r.manual_sent_at,
      ...st,
    };
  });

  // The per order invoices from before (D103) still open, and the fees waiting for the next invoices
  const earlierRows = await query(
    `SELECT i.id, GREATEST(0, i.total_amount - COALESCE(i.amount_paid, 0)) AS left_amount, DATE_FORMAT(i.due_date, '%Y-%m-%d') AS due
     FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     WHERE i.tenant_id = ? AND ${LINE_OK} AND i.period_invoice_id IS NULL AND i.status IN ('sent', 'partially_paid', 'overdue')
       AND ${ORDER_DONE} AND ${LINE_TS} < ? ${clientId ? 'AND i.client_id = ?' : ''}`,
    [tenantId, startSec(tz, from), ...(clientId ? [clientId] : [])]
  );
  // What they ask for: less what the next payout takes from COD (as for period invoices)
  const earlier = { n: 0, amount: 0, ask_n: 0, ask: 0, overdue_n: 0, overdue: 0 };
  for (const e of earlierRows) {
    const left = round2(e.left_amount);
    if (left <= 0.004) continue;
    const ask = round2(left - Math.min(left, cover.get(Number(e.id)) || 0));
    earlier.n += 1; earlier.amount = round2(earlier.amount + left);
    if (ask <= 0.004) continue;
    earlier.ask_n += 1; earlier.ask = round2(earlier.ask + ask);
    if (e.due && e.due < today) { earlier.overdue_n += 1; earlier.overdue = round2(earlier.overdue + ask); }
  }
  const waiting = await waitingLines(tenantId, startSec(tz, from), clientId);
  const pending = {
    amount: round2(waiting.reduce((s, l) => s + round2(l.total_amount), 0)), lines: waiting.length,
    orders: waiting.filter(l => l.order_id).length, merchants: new Set(waiting.map(l => Number(l.client_id))).size,
  };

  // Cards: unpaid and overdue (what invoices ask for, earlier ones too), paid and taken from COD this month
  const asking = list.filter(r => ['issued', 'part', 'overdue'].includes(r.status));
  const overdue = list.filter(r => r.status === 'overdue');
  const [month] = await query(
    `SELECT COALESCE(SUM(CASE WHEN p.source = 'payout' THEN p.amount END), 0) AS netted,
            COALESCE(SUM(CASE WHEN p.source <> 'payout' THEN p.amount END), 0) AS paid
     FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id
     WHERE p.tenant_id = ? AND p.paid_at >= FROM_UNIXTIME(?) AND ${LINE_OK} ${clientId ? 'AND i.client_id = ?' : ''}`,
    [tenantId, monthFromSec, ...(clientId ? [clientId] : [])]
  );
  let vat = { enabled: false, rate: 0 };
  try { const fc = await getFinancialConfig(tenantId); vat = { enabled: !!fc.vatEnabled && fc.applyVatOnDeliveryFee !== false, rate: Number(fc.vatRate) || 0 }; } catch { /* none */ }
  return {
    currency, timezone: tz, today, switch_day: from, first_issue_day: firstIssueDay(from),
    rules: { due_days: await dueDaysOf(tenantId), vat, reminders: await remindersOn(tenantId) },
    words_lang: await wordsLang(tenantId),
    cards: {
      unpaid: round2(asking.reduce((s, r) => s + r.ask, 0) + earlier.ask), unpaid_count: asking.length + earlier.ask_n,
      overdue: round2(overdue.reduce((s, r) => s + r.ask, 0) + earlier.overdue), overdue_count: overdue.length + earlier.overdue_n,
      paid_month: round2(month?.paid), netted_month: round2(month?.netted),
    },
    earlier: { count: earlier.n, amount: earlier.amount, overdue_count: earlier.overdue_n },
    pending,
    rows: list,
  };
}

/** The first period invoices are issued the day after the first week (D103) */
const firstIssueDay = (from) => addDays(from, 7);

/** The count beside Cashflow's Invoices tab: invoices that ask to be paid (period ones and earlier ones) */
export async function invoicesToChase(tenantId) {
  const d = await periodInvoices(tenantId, { limit: 1000 });
  return d.cards.unpaid_count;
}

/** One period invoice: its figures, every line, credit notes and payments */
export async function periodInvoice(tenantId, id, { nowMs = Date.now() } = {}) {
  await ensurePeriodInvoiceSchema();
  const [r] = await query(
    `SELECT pi.*, DATE_FORMAT(pi.period_from, '%Y-%m-%d') AS pf, DATE_FORMAT(pi.period_to, '%Y-%m-%d') AS pt, DATE_FORMAT(pi.due_date, '%Y-%m-%d') AS dd,
            c.full_name, c.company_name, c.email, c.phone, c.address_line1, c.area, c.city, u.full_name AS created_by_name
     FROM period_invoices pi
     LEFT JOIN clients c ON c.id = pi.client_id AND c.tenant_id = pi.tenant_id
     LEFT JOIN users u ON u.id = pi.created_by
     WHERE pi.tenant_id = ? AND pi.id = ?`, [tenantId, id]);
  if (!r) throw new PeriodInvoiceError('NOT_FOUND', 'Invoice not found', 404);
  const { currency, tz } = await companyOf(tenantId);
  const today = dayKey(localDate(tz, nowMs));
  const f = (await figuresOf(tenantId, [r.id])).get(Number(r.id));
  const cover = await coverByLine(tenantId);
  const st = statusOf(f, r.dd, today, f.line_ids.reduce((s, x) => s + (cover.get(x) || 0), 0));
  const cycle = await merchantCycle(tenantId, r.client_id);
  const refs = await ensureOrderSourceColumns().then(() => true, () => false);
  const lines = await query(
    `SELECT i.id, i.invoice_number, COALESCE(i.invoice_type, 'invoice') AS invoice_type, i.order_id, i.subtotal, COALESCE(i.discount_amount, 0) AS discount,
            COALESCE(i.tax_amount, 0) AS tax, i.total_amount, i.status, o.order_number, ${refs ? 'o.reference_id' : 'NULL'} AS reference_id,
            o.recipient_name, o.recipient_area, o.payment_method AS order_payment,
            (SELECT GROUP_CONCAT(ii.description SEPARATOR ' · ') FROM invoice_items ii WHERE ii.invoice_id = i.id AND ii.item_type = 'custom') AS custom,
            ${LINE_TS} AS ts
     FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     WHERE i.tenant_id = ? AND i.period_invoice_id = ? AND i.status NOT IN ('void', 'cancelled')
     ORDER BY ts, i.id`, [tenantId, r.id]);
  const ids = lines.map(l => l.id);
  const credits = ids.length ? await query(
    `SELECT cn.id, cn.invoice_number, cn.original_invoice_id, cn.total_amount, cn.notes, cn.created_at
     FROM invoices cn WHERE cn.tenant_id = ? AND cn.invoice_type = 'credit_note' AND cn.status NOT IN ('void', 'cancelled') AND cn.original_invoice_id IN (?)
     ORDER BY cn.created_at, cn.id`, [tenantId, ids]) : [];
  const pays = ids.length ? await query(
    `SELECT p.source, p.method, p.reference, p.payout_id, p.paid_at, SUM(p.amount) AS amount, MAX(u.full_name) AS by_name
     FROM invoice_payments p LEFT JOIN users u ON u.id = p.created_by
     WHERE p.tenant_id = ? AND p.invoice_id IN (?)
     GROUP BY p.source, p.method, p.reference, p.payout_id, p.paid_at
     ORDER BY p.paid_at`, [tenantId, ids]) : [];
  const money = await invoiceMoney(tenantId, ids);
  const reminders = await reminderInfo(tenantId, { id: r.id, status: st.status, ask: st.ask, email: r.email, due_date: r.dd,
    manual_sent_at: r.manual_sent_at }, { tz, today });
  return {
    id: r.id, number: r.number, client_id: r.client_id, currency, timezone: tz, reminders,
    merchant: { name: r.company_name || r.full_name || null, contact: r.company_name && r.full_name ? r.full_name : null, email: r.email || null,
      phone: r.phone || null, address: [r.address_line1, r.area, r.city].filter(Boolean).join(', ') || null },
    label: merchantLabel({ ...f, covered: st.covered }, cycle), cycle,
    period_kind: r.period_kind, period_from: r.pf, period_to: r.pt, issued_at: r.issued_at, due_date: r.dd, created_by_name: r.created_by_name || null,
    emailed_at: r.emailed_at, emailed_to: r.emailed_to, reminded_at: r.reminded_at,
    orders: f.orders, fees: round2(f.subtotal - f.discount), vat: f.tax, total: f.total, credited: f.credited, netted: f.netted, paid_other: f.paid_other,
    paid: f.paid, last_paid_at: f.last_paid_at, paid_by: f.last_method, ...st,
    lines: lines.map((l) => {
      const m = money.get(Number(l.id)) || { paid: 0, credited: 0 };
      return {
        id: l.id, invoice_number: l.invoice_number, kind: l.invoice_type === 'failed_charge' ? 'failed' : l.order_id ? 'fee' : 'charge',
        order_id: l.order_id, order_number: l.order_number || null, order_reference: l.reference_id || null,
        recipient_name: l.recipient_name || null, area: l.recipient_area || null,
        cod: l.order_payment === 'cod', description: l.custom || null, ts: Number(l.ts) || null,
        fee: round2(round2(l.subtotal) - round2(l.discount)), vat: round2(l.tax), total: round2(l.total_amount),
        paid: m.paid, credited: m.credited, left: round2(Math.max(0, round2(l.total_amount) - m.paid - m.credited)),
      };
    }),
    credit_notes: credits.map(c => ({ id: c.id, number: c.invoice_number, line_id: c.original_invoice_id, amount: round2(-c.total_amount), reason: c.notes || null, at: c.created_at })),
    payments: pays.filter(p => Math.abs(round2(p.amount)) > 0.004).map(p => ({
      source: p.source, method: p.method || null, reference: p.reference || null, payout: p.payout_id ? `MPAY-${p.payout_id}` : null,
      at: p.paid_at, amount: round2(p.amount), by: p.by_name || null,
    })),
  };
}

/**
 * Record a payment on a period invoice (D102): it pays the lines oldest first, at most what is left; part payments
 * allowed. Returns the invoice after it. method 'balance' (Velora, Nov 19 2026): paid from the merchant's balance, at
 * most what it holds; the next payout takes it (lib/balance-pay.js).
 */
export async function recordPeriodPayment(tenantId, id, { amount, method = null, reference = null, notes = null, userId = null }) {
  await ensurePeriodInvoiceSchema();
  const pay = round2(amount);
  if (!(pay > 0)) throw new PeriodInvoiceError('BAD_AMOUNT', 'Enter an amount more than 0');
  const fromBalance = method === BALANCE_METHOD;
  if (method && !fromBalance && !PAY_METHODS.includes(method)) throw new PeriodInvoiceError('BAD_METHOD', 'Choose how it was paid');
  const [pi] = await query('SELECT id, number, client_id FROM period_invoices WHERE tenant_id = ? AND id = ?', [tenantId, id]);
  if (!pi) throw new PeriodInvoiceError('NOT_FOUND', 'Invoice not found', 404);
  // Read once before the transaction: the tables it needs are made then, never while the lines are locked
  if (fromBalance) await balanceRoom(tenantId, pi.client_id, []);
  const conn = await pool.getConnection();
  let paidLines = 0;
  try {
    await conn.beginTransaction();
    // Lock the lines (payouts lock them too), then read them oldest first
    await conn.query(
      "SELECT id FROM invoices WHERE tenant_id = ? AND period_invoice_id = ? AND status NOT IN ('void', 'cancelled', 'draft') FOR UPDATE", [tenantId, id]);
    const [lines] = await conn.query(
      `SELECT i.id, i.total_amount, COALESCE(i.amount_paid, 0) AS amount_paid, i.status
       FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
       WHERE i.tenant_id = ? AND i.period_invoice_id = ? AND i.status NOT IN ('void', 'cancelled', 'draft')
       ORDER BY ${LINE_TS}, i.id`, [tenantId, id]);
    const money = await invoiceMoney(tenantId, lines.map(l => l.id));
    const open = lines.map(l => {
      const m = money.get(Number(l.id)) || { paid: 0, credited: 0 };
      return { ...l, left: round2(Math.max(0, round2(l.total_amount) - m.paid - m.credited)) };
    }).filter(l => l.left > 0.004);
    const left = round2(open.reduce((s, l) => s + l.left, 0));
    if (left <= 0.004) throw new PeriodInvoiceError('PAID', 'This invoice is paid already');
    if (pay > left + 0.004) throw new PeriodInvoiceError('TOO_MUCH', `Only ${left.toFixed(2)} is left to pay on this invoice`);
    // From the merchant's balance: one at a time per merchant, never more than it holds
    if (fromBalance) {
      try { await checkBalance(conn, { tenantId, clientId: pi.client_id, invoiceIds: open.map(l => l.id), amount: pay }); } catch (e) {
        if (e instanceof BalancePayError) throw new PeriodInvoiceError(e.code, e.message, e.status);
        throw e;
      }
    }
    const [[{ now }]] = await conn.query('SELECT NOW() AS now');
    let rest = pay;
    for (const l of open) {
      if (rest <= 0.004) break;
      const a = round2(Math.min(l.left, rest));
      const full = a >= l.left - 0.004;
      await addInvoicePayment(conn, { tenantId, invoiceId: l.id, source: fromBalance ? 'balance' : 'payment', amount: a, method, reference,
        notes: notes || `Invoice ${pi.number}`, userId, paidAt: now });
      await conn.query(
        `UPDATE invoices SET amount_paid = COALESCE(amount_paid, 0) + ?, status = ?, payment_method = COALESCE(?, payment_method), paid_at = ${full ? 'NOW()' : 'paid_at'}
         WHERE id = ? AND tenant_id = ?`, [a, full ? 'paid' : 'partially_paid', method, l.id, tenantId]);
      rest = round2(rest - a);
      paidLines += 1;
    }
    // What the merchant now owes for it: the next payout takes it from their cash
    if (fromBalance) await addBalanceDebt(conn, { tenantId, clientId: pi.client_id, amount: pay, number: pi.number, userId });
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  return { lines: paidLines, invoice: await periodInvoice(tenantId, id) };
}

/** New invoice: the active merchants, each with the orders not invoiced yet (from the switch day) and weekly or monthly.
    Only merchants the company OK'd: a sign up through its link that waits for the OK isn't invoiced (release 1.8e, R9) */
export async function merchantsForNew(tenantId, { nowMs = Date.now() } = {}) {
  await ensurePeriodInvoiceSchema();
  await ensureSignupColumns();
  const { tz } = await companyOf(tenantId);
  const from = await switchDay(tenantId, tz, nowMs);
  const [clients, waiting, cycles] = await Promise.all([
    query(`SELECT id, full_name, company_name, email FROM clients WHERE tenant_id = ? AND is_active = 1 AND approval = 'approved'
           ORDER BY COALESCE(NULLIF(company_name, ''), full_name)`, [tenantId]),
    waitingLines(tenantId, startSec(tz, from)),
    cyclesOf(tenantId),
  ]);
  const by = new Map();
  for (const l of waiting) {
    const k = Number(l.client_id);
    if (!by.has(k)) by.set(k, { orders: 0, lines: 0, amount: 0 });
    const w = by.get(k);
    w.lines += 1; if (l.order_id) w.orders += 1; w.amount = round2(w.amount + round2(l.total_amount));
  }
  return clients.map(c => ({
    client_id: c.id, name: c.company_name || c.full_name || `#${c.id}`, contact: c.company_name && c.full_name ? c.full_name : null, email: c.email || null,
    cycle: cycles.get(Number(c.id)) || 'week', waiting: by.get(Number(c.id)) || { orders: 0, lines: 0, amount: 0 },
  }));
}

/** Keeps the words of a PDF or email sent from the page (labels in `lang`) for the reminders sent by themselves */
export async function saveDocWords(tenantId, { labels, lang, userId = null }) {
  if (!labels || typeof labels !== 'object') return;
  const json = JSON.stringify(labels);
  if (json.length > 200000) return;
  await ensurePeriodInvoiceSchema();
  await execute(
    `INSERT INTO invoice_doc_words (tenant_id, lang, labels, updated_by) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE lang = VALUES(lang), labels = VALUES(labels), updated_by = VALUES(updated_by)`,
    [tenantId, String(lang || 'en').slice(0, 8), json, userId]
  );
}

export async function docWords(tenantId) {
  await ensurePeriodInvoiceSchema();
  const [r] = await query('SELECT lang, labels FROM invoice_doc_words WHERE tenant_id = ?', [tenantId]);
  let labels = {};
  try { labels = r?.labels ? JSON.parse(r.labels) : {}; } catch { labels = {}; }
  return { lang: r?.lang || 'en', labels };
}

/** Sent or reminded by email: when and to whom (the reminder job of release 2.1e-b reads it) */
export async function markEmailed(tenantId, id, { to, remind = false, manual = false }) {
  await execute(
    `UPDATE period_invoices SET ${remind ? 'reminded_at = NOW()' : 'emailed_at = NOW()'}${manual ? ', manual_sent_at = NOW()' : ''}, emailed_to = ? WHERE tenant_id = ? AND id = ?`,
    [String(to || '').slice(0, 190) || null, tenantId, id]
  );
}

/**
 * The merchant portal's invoices (GET /client-portal/invoices): its period invoices as invoices ("p" + id), in place of
 * the order lines they group, and the credit notes on those lines left out (the period invoice counts them).
 */
export async function portalPeriodRows(tenantId, clientId, { nowMs = Date.now() } = {}) {
  await ensurePeriodInvoiceSchema();
  const d = await periodInvoices(tenantId, { nowMs, clientId });
  return d.rows.map(r => ({
    id: `p${r.id}`, invoice_number: r.number, client_id: r.client_id, order_id: null, invoice_type: 'invoice',
    subtotal: r.fees, tax_amount: r.vat, total_amount: r.amount, amount_paid: round2(r.amount - r.left), currency: d.currency,
    status: r.left <= 0.004 ? 'paid' : r.status === 'overdue' ? 'overdue' : r.amount - r.left > 0.004 ? 'partially_paid' : 'sent',
    due_date: r.due_date, created_at: r.issued_at, original_number: null, period_from: r.period_from, period_to: r.period_to,
  }));
}

/* ── Reminders (release 2.1e-b, D104) ───────────────────────────────────── */

const REMIND_KEY = 'invoice_reminders';
const REMIND_FROM_HOUR = 9;      // company time: no email at night
const REMIND_TRIES = 3;

/** Reminders by email are on until the company switches them off */
export async function remindersOn(tenantId) {
  const [row] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, REMIND_KEY]).catch(() => []);
  return !(row && ['0', 'false', 'off'].includes(String(row.value).trim().toLowerCase()));
}

async function wordsLang(tenantId) {
  const [r] = await query('SELECT lang FROM invoice_doc_words WHERE tenant_id = ?', [tenantId]).catch(() => []);
  return r?.lang || null;
}

/**
 * The reminder stage of a day for a due date (company days): 'before' from 3 days before it, 'due' from the day itself,
 * then 'overdue-1', 'overdue-2'… every 7 days; null before that. Each stage is sent once.
 */
export function reminderStage(dueDate, today) {
  const d = daysBetween(dueDate, today);
  if (d < -3) return null;
  if (d < 0) return 'before';
  if (d < 7) return 'due';
  return `overdue-${Math.floor(d / 7)}`;
}

/** The first day of a stage */
export function stageStart(dueDate, stage) {
  if (stage === 'before') return addDays(dueDate, -3);
  if (stage === 'due') return dueDate;
  return addDays(dueDate, 7 * Number(String(stage).split('-')[1] || 1));
}

/** The next reminder an invoice will get: { day, stage } (today when the current stage isn't sent yet), or null */
function nextReminder(dueDate, today, sentStages) {
  const now = reminderStage(dueDate, today);
  if (now && !sentStages.has(now)) return { day: today, stage: now };
  const d = daysBetween(dueDate, today);
  if (d < -3) return { day: addDays(dueDate, -3), stage: 'before' };
  if (d < 0) return { day: dueDate, stage: 'due' };
  const n = Math.floor(d / 7) + 1;
  return { day: addDays(dueDate, 7 * n), stage: `overdue-${n}` };
}

/** What a period invoice's PDF and email need: the invoice, the company (VAT number) and its default bank account */
export async function invoiceDocParts(tenantId, id, known = null) {
  const document = known || await periodInvoice(tenantId, id);
  const [t] = await query('SELECT name, phone, email, currency, timezone, logo_url, address FROM tenants WHERE id = ?', [tenantId]);
  let vatNumber = '';
  try { vatNumber = (await getFinancialConfig(tenantId)).vatNumber || ''; } catch { /* none */ }
  const [bank] = await query('SELECT account_holder, bank_name, iban, swift_code FROM bank_accounts WHERE tenant_id = ? ORDER BY is_default DESC, id LIMIT 1', [tenantId]).catch(() => []);
  return {
    document,
    company: { name: t?.name || '', phone: t?.phone || '', email: t?.email || '', address: t?.address || '', logo_url: t?.logo_url || '',
      currency: t?.currency || document.currency, timezone: t?.timezone || document.timezone, vat_number: vatNumber },
    bank: bank || null,
  };
}

/**
 * Emails a period invoice with its PDF (Send, Remind and the reminders sent by themselves). remind: a reminder's
 * words. Returns { ok, error }. Marks it emailed or reminded when it went.
 */
export async function emailPeriodInvoice(tenantId, parts, { to, labels, lang, remind, manual = false }) {
  const pdf = await buildPeriodInvoicePdf({ ...parts, labels, lang });
  const mail = invoiceEmailParts({ ...parts, labels, lang, remind });
  const { sendNotificationEmail } = await import('./email.js');
  const sent = await sendNotificationEmail({ to, subject: mail.subject, title: mail.title, body: mail.body, preheader: mail.preheader, tenantId, lang,
    attachments: [{ filename: `${parts.document.number}.pdf`, content: pdf, contentType: 'application/pdf' }] });
  if (sent === false || sent?.success === false) return { ok: false, error: String(sent?.error || 'not sent').slice(0, 250) };
  await markEmailed(tenantId, parts.document.id, { to, remind, manual });
  return { ok: true };
}

const localHour = (tz, ms) => new Date(ms + tzOffsetMs(tz, ms)).getUTCHours();
const tsDay = (tz, at) => {
  const ms = Date.parse(String(at || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(at || '')) ? '' : 'Z'));
  return Number.isFinite(ms) ? dayKey(localDate(tz, ms)) : null;
};

/**
 * The reminders due now for one company (D104), from 09:00 company time: every invoice that asks to be paid, to a
 * merchant with an email, gets its stage's email once. A stage someone already emailed the invoice in is skipped; a
 * failed send is tried again on the next runs (three times). Returns [{ id, number, stage, status }].
 */
export async function sendDueReminders(tenantId, { nowMs = Date.now() } = {}) {
  await ensurePeriodInvoiceSchema();
  if (!(await remindersOn(tenantId))) return [];
  const { tz } = await companyOf(tenantId);
  if (localHour(tz, nowMs) < REMIND_FROM_HOUR) return [];
  const today = dayKey(localDate(tz, nowMs));
  const [{ n } = {}] = await query('SELECT COUNT(*) AS n FROM period_invoices WHERE tenant_id = ? AND due_date <= ?', [tenantId, addDays(today, 3)]);
  if (!Number(n)) return [];
  const d = await periodInvoices(tenantId, { nowMs, limit: 2000 });
  const asking = d.rows.filter(r => ['issued', 'part', 'overdue'].includes(r.status) && r.ask > 0.004 && r.email && reminderStage(r.due_date, today));
  if (!asking.length) return [];
  const words = await docWords(tenantId);
  const out = [];
  for (const r of asking) {
    const stage = reminderStage(r.due_date, today);
    // Emailed by someone in this stage already (Send or Remind on the page): that was the reminder
    const last = tsDay(tz, r.manual_sent_at);
    if (last && last >= stageStart(r.due_date, stage)) continue;
    // Claim the stage: a new row, or a failed one with tries left
    let claimed = false;
    try {
      await execute(
        `INSERT INTO period_invoice_reminders (tenant_id, period_invoice_id, stage, day, email, status) VALUES (?, ?, ?, ?, ?, 'sending')`,
        [tenantId, r.id, stage, today, r.email]);
      claimed = true;
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
      const res = await execute(
        `UPDATE period_invoice_reminders SET status = 'sending', attempts = attempts + 1, day = ?, email = ?
         WHERE tenant_id = ? AND period_invoice_id = ? AND stage = ? AND status = 'failed' AND attempts < ?`,
        [today, r.email, tenantId, r.id, stage, REMIND_TRIES]);
      claimed = res.affectedRows === 1;
    }
    if (!claimed) continue;
    let result;
    try {
      const parts = await invoiceDocParts(tenantId, r.id);
      // The first email a merchant gets for an invoice is the invoice itself
      result = await emailPeriodInvoice(tenantId, parts, { to: r.email, labels: words.labels, lang: words.lang, remind: !!(r.emailed_at || r.reminded_at) });
    } catch (err) {
      result = { ok: false, error: String(err.message || err).slice(0, 250) };
    }
    await execute(
      `UPDATE period_invoice_reminders SET status = ?, error = ?, sent_at = ${result.ok ? 'NOW()' : 'sent_at'}
       WHERE tenant_id = ? AND period_invoice_id = ? AND stage = ?`,
      [result.ok ? 'sent' : 'failed', result.ok ? null : result.error, tenantId, r.id, stage]);
    if (result.ok) {
      await logAudit({ tenantId, userId: null, action: 'period_invoice.reminded_auto', entityType: 'period_invoice', entityId: r.id,
        newValue: { number: r.number, email: r.email, stage } }).catch(() => {});
    }
    out.push({ id: r.id, number: r.number, stage, status: result.ok ? 'sent' : 'failed', error: result.ok ? undefined : result.error });
  }
  if (out.length) console.log(`[PeriodInvoices] tenant ${tenantId}: reminders ${out.map(o => `${o.number} ${o.stage} ${o.status}`).join(', ')}`);
  return out;
}

/** An invoice's reminders: sent and failed ones, and the next one (null when none will go, with why) */
async function reminderInfo(tenantId, r, { tz, today }) {
  const rows = await query(
    `SELECT stage, DATE_FORMAT(day, '%Y-%m-%d') AS day, email, status, attempts, error, sent_at
     FROM period_invoice_reminders WHERE tenant_id = ? AND period_invoice_id = ? ORDER BY id`, [tenantId, r.id]);
  const on = await remindersOn(tenantId);
  const asks = ['issued', 'part', 'overdue'].includes(r.status) && r.ask > 0.004;
  let next = null, why = null;
  if (!asks) why = 'not_asking';
  else if (!on) why = 'off';
  else if (!r.email) why = 'no_email';
  else {
    const sent = new Set(rows.filter(x => x.status === 'sent' || (x.status === 'failed' && x.attempts >= REMIND_TRIES) || x.status === 'sending').map(x => x.stage));
    // A stage someone emailed it in counts as sent
    const last = tsDay(tz, r.manual_sent_at);
    const nowStage = reminderStage(r.due_date, today);
    if (nowStage && last && last >= stageStart(r.due_date, nowStage)) sent.add(nowStage);
    next = nextReminder(r.due_date, today, sent);
  }
  return { on, why, next, sent: rows };
}

/* ── The hourly job ─────────────────────────────────────────────────────── */

let job = null;
let running = false;
/** Every company: its switch day (first run), then the period invoices due. */
export async function runPeriodInvoices(nowMs = Date.now()) {
  if (running) return;
  running = true;
  try {
    await ensurePeriodInvoiceSchema();
    const tenants = await query('SELECT id FROM tenants');
    for (const t of tenants) {
      try { await issueDue(t.id, { nowMs }); } catch (err) { console.error(`[PeriodInvoices] tenant ${t.id}:`, err.message); }
      try { await sendDueReminders(t.id, { nowMs }); } catch (err) { console.error(`[PeriodInvoices] reminders, tenant ${t.id}:`, err.message); }
    }
  } finally {
    running = false;
  }
}

export function startPeriodInvoices() {
  if (job) return;
  job = cron.schedule('7 * * * *', () => { runPeriodInvoices().catch(err => console.error('[PeriodInvoices] run:', err.message)); });
  setTimeout(() => { runPeriodInvoices().catch(err => console.error('[PeriodInvoices] first run:', err.message)); }, 60000);
}
