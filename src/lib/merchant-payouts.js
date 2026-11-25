/**
 * merchant-payouts.js — paying merchants the cash on delivery collected for them, less the delivery
 * fees they owe.
 *
 * The COD belongs to the merchant; the delivery fee belongs to the courier company and is invoiced
 * to the merchant. A payout settles both at once, the way couriers usually work: the COD the company
 * has received for the merchant pays the merchant's open delivery-fee invoices first (oldest first),
 * and the rest is paid to the merchant. Those invoices are marked paid ("cod_netting"), the fees stay
 * in the company's wallet balance as its revenue, and the payout leaves the balance.
 *
 * Only COD the company has received counts (the driver handed it in: cod_collected = 2). COD handed
 * in before payouts were tracked (2026-11-01) was paid out outside Traseallo and is marked so
 * (merchant_payout_id = 0); otherwise every past order would show as owed.
 *
 * The merchant is paid the cash the driver took (lib/cod-cash.js codCashSql: the amount typed at the
 * door, else the planned cod_amount), not the planned amount: a short stays between the company and the
 * driver (decision D17, release 1.6a). Each payout keeps the cash it paid per order (order_cash), so a
 * statement shows what was paid; payouts made before keep the planned amount they paid.
 *
 * Fees a payout settles: the invoices of the COD orders in it, and of the merchant's other (non-COD)
 * orders delivered since payouts are tracked. Older invoices stay for Invoices › Record payment,
 * since they may have been settled outside Traseallo.
 *
 * Refunds the courier paid a returning customer in cash (Returns › Refunded, lib/return-orders.js)
 * come off the payout too, oldest first, each whole: one the COD left can't cover waits for the next.
 *
 * Failed delivery charges (failed or returned orders since payouts are tracked) are settled like the
 * fees. Credit the company owes the merchant on an invoice (paid, then credited or overpaid) is added
 * to the cash the payout uses, so a payout can also run on credit alone. Every invoice amount a payout
 * settles or pays back is a dated row in invoice_payments (lib/invoice-payments.js).
 *
 * Balances brought from the previous system (merchant_adjustments, Import › Opening balances; + =
 * owed to the merchant) are settled too: what is owed to the merchant is added to the cash, what the
 * merchant owes is taken from what is left after fees and refunds, each whole, oldest first.
 *
 * Invoices paid from the merchant's balance (lib/balance-pay.js, Velora Nov 19 2026) leave a merchant_adjustments row of
 * kind 'balance_pay' (amount < 0) that the payout takes like any debt; it is named "Invoice X paid from the balance"
 * (lines of kind 'balance_pay', summary.balance_pay), never "Balance from the previous system".
 *
 * Case credits (release 1.8f-f, R22): a merchant case pays what the company owes on a parcel as a merchant_adjustments row
 * of kind 'case' (amount > 0), which the payout pays like any amount owed to the merchant, so payout amounts never change.
 * It is named "Case N: title" everywhere (lines of kind 'case', summary.cases), never "Balance from the previous system";
 * summary.previous keeps the other kinds. The split reads the kind column (there since the table was made); the case and
 * order of each credit (case_id, order_id, lib/case-money.js caseNames) only once caseLinksReady() says the case tables
 * and columns exist, else they are null and the credit's English note names it.
 *
 * Part payments (owner, Nov 22 2026: "if i want to make payout for shippers i put 50 AED the system make it all the money"):
 * Pay with an amount below what is ready records a part payment (merchant_payouts.part = 1): the amount only, nothing else
 * settled, and a merchant_adjustments row of kind 'part_paid' (−amount, source_payout_id = it) that the next payout takes
 * like any debt, so the rest is paid net of it (lines of kind 'part_paid', summary.part_paid).
 * Undo (voidPayout, admins, with a reason): the payout is marked voided and everything it wrote is opened again; it is as
 * if it never happened in every money view, and stays in the history marked undone. "Only part was paid" also records a
 * part payment of that amount at the payout's own time, method and hub. Refused when something later depends on it.
 * docs/payout-part-undo-2026-11-22/DESIGN.md.
 *
 * Pay shippers by day (Athar, Nov 24 2026: "today's orders come to 2,000, he pays that today; tomorrow is another amount"):
 * a company setting (settings key merchant_payout_by_day, off = everything open as before). Every open item gets a day on
 * the company's calendar: a COD order and its fee the day it was delivered, a failed delivery charge the day it was issued,
 * a refund the day it was paid, a credit the day it arose, a balance the day it happened (a part payment made from a day:
 * that day). dayRowsOf adds each shipper's items up per day (cash, fees, VAT, other, net); a day whose net is not above 0
 * (the shipper owes, or nothing to pay) is carried into the next day of that shipper, so the sum of the days' nets is the
 * whole balance's (to pay less owed) and nothing is counted twice or lost. Paying a day (payMerchant with day) settles exactly
 * the items of that day and of the days carried into it, with the same rules as a whole payout (merchant_payouts.pay_day,
 * pay_from). docs/pay-by-day-2026-11-24/NOTES.md.
 */
import pool, { query, execute } from './database.js';
import { caseLinksReady } from './merchant-case-schema.js';
import { caseNames } from './case-money.js';
import { runOnce } from './order-lifecycle.js';
import { ensureReturnColumns } from './return-orders.js';
import { ensureInvoiceLedgerSchema, addInvoicePayment } from './invoice-payments.js';
import { codCashSql, ensureCodCollectedAmountColumn } from './cod-cash.js';
import { ensureOrderSourceColumns } from './order-source.js';
import { attachExtras } from './extra-charges.js';
import { ensureSignupColumns } from './merchant-signup.js';
import { financeAfterClose, ensureCloseSchema } from './order-close.js';
import { hubContext } from './cash-box.js';
import { localDate, dayKey, zoneOr, localMidnight } from './report-period.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const CUTOVER = '2026-11-01-merchant-payouts';

export class PayoutError extends Error {
  constructor(status, code, message, extra = null) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

let schemaReady = null;
export function ensureMerchantPayoutSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await execute(`
        CREATE TABLE IF NOT EXISTS merchant_payouts (
          id           INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id    INT NOT NULL,
          client_id    INT NOT NULL,
          cod_total    DECIMAL(12,2) NOT NULL DEFAULT 0,
          fees_applied DECIMAL(12,2) NOT NULL DEFAULT 0,
          amount       DECIMAL(12,2) NOT NULL DEFAULT 0,
          order_ids    JSON,
          invoice_ids  JSON,
          method       VARCHAR(50),
          reference    VARCHAR(100),
          notes        TEXT,
          created_by   INT,
          created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_mp_tenant (tenant_id),
          INDEX idx_mp_client (tenant_id, client_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      const payoutCols = new Set((await query('SHOW COLUMNS FROM merchant_payouts')).map(c => c.Field));
      if (!payoutCols.has('refunds_applied')) await execute('ALTER TABLE merchant_payouts ADD COLUMN refunds_applied DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER fees_applied');
      if (!payoutCols.has('refund_ids')) await execute('ALTER TABLE merchant_payouts ADD COLUMN refund_ids JSON NULL AFTER invoice_ids');
      if (!payoutCols.has('credits_applied')) await execute('ALTER TABLE merchant_payouts ADD COLUMN credits_applied DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER refunds_applied');
      if (!payoutCols.has('credit_invoice_ids')) await execute('ALTER TABLE merchant_payouts ADD COLUMN credit_invoice_ids JSON NULL AFTER refund_ids');
      if (!payoutCols.has('adjustments_applied')) await execute('ALTER TABLE merchant_payouts ADD COLUMN adjustments_applied DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER credits_applied');
      if (!payoutCols.has('adjustment_ids')) await execute('ALTER TABLE merchant_payouts ADD COLUMN adjustment_ids JSON NULL AFTER credit_invoice_ids');
      // The cash paid per order, { "<order id>": amount } (release 1.6a); NULL on payouts made before, which paid cod_amount
      if (!payoutCols.has('order_cash')) await execute('ALTER TABLE merchant_payouts ADD COLUMN order_cash JSON NULL AFTER order_ids');
      // Part payments and undo (owner, Nov 22 2026; docs/payout-part-undo-2026-11-22/DESIGN.md)
      if (!payoutCols.has('part')) await execute('ALTER TABLE merchant_payouts ADD COLUMN part TINYINT(1) NOT NULL DEFAULT 0 AFTER amount');
      if (!payoutCols.has('balance_before')) await execute('ALTER TABLE merchant_payouts ADD COLUMN balance_before DECIMAL(12,2) NULL AFTER part');
      if (!payoutCols.has('voided_at')) await execute('ALTER TABLE merchant_payouts ADD COLUMN voided_at DATETIME NULL');
      if (!payoutCols.has('voided_by')) await execute('ALTER TABLE merchant_payouts ADD COLUMN voided_by INT NULL');
      if (!payoutCols.has('void_reason')) await execute('ALTER TABLE merchant_payouts ADD COLUMN void_reason VARCHAR(300) NULL');
      if (!payoutCols.has('void_detail')) await execute('ALTER TABLE merchant_payouts ADD COLUMN void_detail JSON NULL');
      if (!payoutCols.has('replaced_by')) await execute('ALTER TABLE merchant_payouts ADD COLUMN replaced_by INT NULL');
      if (!payoutCols.has('replaces')) await execute('ALTER TABLE merchant_payouts ADD COLUMN replaces INT NULL');
      // Pay shippers by day (Nov 24 2026): the day a payout paid, and the first day it covered (days carried into it)
      if (!payoutCols.has('pay_day')) await execute('ALTER TABLE merchant_payouts ADD COLUMN pay_day DATE NULL');
      if (!payoutCols.has('pay_from')) await execute('ALTER TABLE merchant_payouts ADD COLUMN pay_from DATE NULL');
      await ensureCodCollectedAmountColumn();
      await execute(`
        CREATE TABLE IF NOT EXISTS merchant_adjustments (
          id           INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id    INT NOT NULL,
          client_id    INT NOT NULL,
          kind         VARCHAR(20) NOT NULL DEFAULT 'opening',
          amount       DECIMAL(12,2) NOT NULL,
          happened_at  DATETIME NOT NULL,
          notes        VARCHAR(500) NULL,
          payout_id    INT NULL,
          created_by   INT NULL,
          created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          voided_at    DATETIME NULL,
          voided_by    INT NULL,
          INDEX idx_ma_client (tenant_id, client_id),
          INDEX idx_ma_payout (tenant_id, payout_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      // The payout a row came from: a part payment's own part_paid row (Nov 22 2026)
      if (!(await query("SHOW COLUMNS FROM merchant_adjustments LIKE 'source_payout_id'")).length) {
        await execute('ALTER TABLE merchant_adjustments ADD COLUMN source_payout_id INT NULL');
        await execute('ALTER TABLE merchant_adjustments ADD INDEX idx_ma_source (tenant_id, source_payout_id)').catch(() => {});
      }
      // The day a part payment made from a day row belongs to (Nov 24 2026), so it comes off that day
      if (!(await query("SHOW COLUMNS FROM merchant_adjustments LIKE 'pay_day'")).length) {
        await execute('ALTER TABLE merchant_adjustments ADD COLUMN pay_day DATE NULL');
      }
      await ensureReturnColumns();
      const cols = await query("SHOW COLUMNS FROM orders LIKE 'merchant_payout_id'");
      if (!cols.length) {
        await execute('ALTER TABLE orders ADD COLUMN merchant_payout_id INT NULL DEFAULT NULL');
        await execute('ALTER TABLE orders ADD INDEX idx_orders_merchant_payout (tenant_id, client_id, merchant_payout_id)').catch(() => {});
      }
      await runOnce(CUTOVER, async () => {
        // Handed in before payouts were tracked = paid out outside Traseallo. Orders settled since the
        // ledger started (a cod_settled entry) stay open: their cash is in the wallet balance.
        const r = await execute(
          `UPDATE orders o SET o.merchant_payout_id = 0
           WHERE o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_collected >= 2 AND o.merchant_payout_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM wallet_transactions t
                             WHERE t.tenant_id = o.tenant_id AND t.order_id = o.id AND t.type = 'cod_settled')`
        );
        console.log(`[MerchantPayouts] ${r.affectedRows} order(s) handed in before payouts were tracked: marked as paid outside Traseallo`);
      });
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

async function cutoverAt() {
  const [row] = await query('SELECT ran_at FROM app_migrations WHERE name = ?', [CUTOVER]);
  return row?.ran_at || '9999-12-31 00:00:00';
}

// COD orders a payout to the merchant would include. closedOnly: the company's "Finance waits for Closed" (lib/order-close.js,
// Velora Nov 19 2026): only orders the team closed
const openCod = (closedOnly = false) => `o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_collected >= 2
  AND o.cod_amount > 0 AND o.merchant_payout_id IS NULL${closedOnly ? ' AND o.closed_at IS NOT NULL' : ''}`;
/** The company's "Finance waits for Closed", with orders.closed_at made when it is on */
async function closedOnlyOf(tenantId) {
  if (!(await financeAfterClose(tenantId))) return false;
  await ensureCloseSchema();
  return true;
}

// Open fee invoices a payout would settle, oldest first (credit notes against an invoice reduce it):
// the fees of the COD orders in it, of other orders delivered since payouts are tracked, and the
// failed delivery charges of orders that failed or came back since then (params: tenant, [client], cutover, cutover)
const nettableSql = (closedOnly = false) => `
  SELECT i.id, i.client_id, i.invoice_number, i.total_amount, COALESCE(i.amount_paid, 0) AS amount_paid,
         COALESCE(i.invoice_type, 'invoice') AS invoice_type, o.id AS order_id, o.order_number, o.status AS order_status,
         o.order_type, o.payment_method AS order_payment, UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts,
         UNIX_TIMESTAMP(i.created_at) AS issued_ts, COALESCE(i.tax_amount, 0) AS tax_amount,
         (SELECT COALESCE(SUM(cn.total_amount), 0) FROM invoices cn
          WHERE cn.tenant_id = i.tenant_id AND cn.original_invoice_id = i.id AND cn.invoice_type = 'credit_note'
            AND cn.status NOT IN ('void', 'cancelled')) AS credited
  FROM invoices i
  JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
  WHERE i.tenant_id = ? AND i.client_id IS NOT NULL /*CLIENT*/
    AND i.status IN ('sent', 'partially_paid', 'overdue')
    AND ((COALESCE(i.invoice_type, 'invoice') = 'invoice'
          AND ((${openCod(closedOnly)}) OR (o.payment_method <> 'cod' AND o.status = 'delivered' AND o.delivered_at >= ?)))
      OR (i.invoice_type = 'failed_charge' AND o.status IN ('failed', 'returned') AND i.created_at >= ?))
  ORDER BY i.created_at, i.id`;

// Credit the company owes back: issued fee invoices whose payments and credit notes come to more than
// the invoice; credit notes and payments are summed once each (params: tenant, tenant, tenant, [client])
const OPEN_CREDITS = `
  SELECT i.id, i.client_id, i.invoice_number, i.total_amount, COALESCE(p.paid, 0) AS paid, COALESCE(c.credited, 0) AS credited,
         UNIX_TIMESTAMP(GREATEST(COALESCE(c.at, i.created_at), COALESCE(p.at, i.created_at))) AS ts
  FROM invoices i
  LEFT JOIN (SELECT original_invoice_id AS id, SUM(-total_amount) AS credited, MAX(created_at) AS at FROM invoices
             WHERE tenant_id = ? AND invoice_type = 'credit_note' AND status NOT IN ('void', 'cancelled') AND original_invoice_id IS NOT NULL
             GROUP BY original_invoice_id) c ON c.id = i.id
  LEFT JOIN (SELECT invoice_id, SUM(amount) AS paid, MAX(created_at) AS at FROM invoice_payments WHERE tenant_id = ? GROUP BY invoice_id) p ON p.invoice_id = i.id
  WHERE i.tenant_id = ? AND i.client_id IS NOT NULL /*CLIENT*/
    AND COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge')
    AND i.status NOT IN ('draft', 'void', 'cancelled')
    AND (c.id IS NOT NULL OR p.paid > i.total_amount)
    AND COALESCE(p.paid, 0) + COALESCE(c.credited, 0) > i.total_amount + 0.004
  ORDER BY i.id`;
const creditOf = (c) => round2(parseFloat(c.paid) + parseFloat(c.credited) - parseFloat(c.total_amount));

const remainingOf = (inv) => Math.max(0, round2(parseFloat(inv.total_amount) - parseFloat(inv.amount_paid) + parseFloat(inv.credited)));

// Customer refunds the courier paid and hasn't recovered from the merchant yet, oldest first
const OPEN_REFUNDS = `
  SELECT r.id, o.client_id, r.refund_amount
  FROM returns_requests r
  JOIN orders o ON o.id = r.order_id AND o.tenant_id = r.tenant_id
  WHERE r.tenant_id = ? AND r.refund_by = 'courier' AND r.refund_payout_id IS NULL AND r.refund_amount > 0
    AND o.client_id IS NOT NULL /*CLIENT*/
  ORDER BY r.refunded_at, r.id`;

// Balances from the previous system and case credits not settled yet (+ = owed to the merchant), oldest first. kind splits
// case credits from the rest (release 1.8f-f); case_id and order_id are read only once the case links exist (no join, so the
// /*CLIENT*/ replace and FOR UPDATE work as before)
const openAdjustmentsSql = (links) => `
  SELECT id, client_id, amount, kind, notes, source_payout_id, UNIX_TIMESTAMP(happened_at) AS ts, DATE_FORMAT(pay_day, '%Y-%m-%d') AS pay_day${links ? ', case_id, order_id' : ''} FROM merchant_adjustments
  WHERE tenant_id = ? AND voided_at IS NULL AND payout_id IS NULL /*CLIENT*/
  ORDER BY happened_at, id`;
const debtsOf = (adjustments) => adjustments.filter(a => parseFloat(a.amount) < 0).map(a => ({ id: a.id, refund_amount: -parseFloat(a.amount) }));
/** A part payment's own row (Nov 22 2026): what the shipper was paid ahead, which the next payout takes */
export const PART_KIND = 'part_paid';
const isPartPaid = (a) => a?.kind === PART_KIND;

/** A case credit (release 1.8f-f): a merchant_adjustments row of kind 'case', owed to the merchant */
export const isCaseCredit = (a) => a?.kind === 'case' && round2(a?.amount) > 0;

/**
 * Names the case credits among rows (merchant_adjustments rows with kind, and case_id and order_id once the links exist):
 * sets case_id, case_number, case_kind, order_id and order_number on each (null when unknown). Display only: a failing
 * read leaves them null and the credit's note names it. Returns rows.
 */
export async function nameCaseRows(tenantId, rows) {
  const list = (rows || []).filter(isCaseCredit);
  for (const a of list) {
    a.case_id = a.case_id ?? null; a.order_id = a.order_id ?? null;
    a.case_number = null; a.case_kind = null; a.order_number = null;
  }
  if (!list.length || !(await caseLinksReady())) return rows;
  const ids = [...new Set(list.map(a => Number(a.case_id)).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) return rows;
  let names;
  try { names = await caseNames(tenantId, ids); } catch (err) {
    console.error('[MerchantPayouts] case names:', err.message);
    return rows;
  }
  for (const a of list) {
    const n = names.get(Number(a.case_id));
    if (!n) continue;
    a.case_number = n.number ?? null;
    a.case_kind = n.kind ?? null;
    a.order_number = n.order_number ?? null;
    if (a.order_id == null && n.order_id != null) a.order_id = n.order_id;
  }
  return rows;
}

/** The refunds (or debts) a payout with `left` to pay takes back: each whole, oldest first */
function applyRefunds(left, refunds) {
  const applied = [];
  let rest = round2(left);
  for (const r of refunds) {
    const amount = round2(r.refund_amount);
    if (amount > 0 && amount <= rest) { applied.push({ id: r.id, amount }); rest = round2(rest - amount); }
  }
  return { applied, left: rest, total: round2(applied.reduce((sum, a) => sum + a.amount, 0)) };
}

/** What each merchant is owed: COD received, fees it settles, COD still with drivers, last payout */
export async function merchantBalances(tenantId, clientId = null) {
  await ensureMerchantPayoutSchema();
  await ensureInvoiceLedgerSchema();
  const cutover = await cutoverAt();
  const closedOnly = await closedOnlyOf(tenantId);
  const shut = closedOnly ? ' AND o.closed_at IS NOT NULL' : '';
  const one = clientId ? ' AND o.client_id = ?' : '';
  const cod = await query(
    `SELECT o.client_id,
            COALESCE(SUM(CASE WHEN o.cod_collected >= 2${shut} THEN ${codCashSql('o')} END), 0) AS cod_received,
            SUM(o.cod_collected >= 2${shut}) AS received_orders,
            ${closedOnly ? `COALESCE(SUM(CASE WHEN o.cod_collected >= 2 AND o.closed_at IS NULL THEN ${codCashSql('o')} END), 0)` : '0'} AS cod_waiting_close,
            ${closedOnly ? 'SUM(o.cod_collected >= 2 AND o.closed_at IS NULL)' : '0'} AS waiting_close_orders,
            COALESCE(SUM(CASE WHEN o.cod_collected >= 1 AND o.cod_collected < 2 THEN ${codCashSql('o')} END), 0) AS cod_with_drivers,
            SUM(o.cod_collected >= 1 AND o.cod_collected < 2) AS with_driver_orders
     FROM orders o
     WHERE o.tenant_id = ? AND o.client_id IS NOT NULL AND o.status = 'delivered' AND o.payment_method = 'cod'
       AND o.cod_amount > 0 AND o.merchant_payout_id IS NULL${one}
     GROUP BY o.client_id`,
    clientId ? [tenantId, clientId] : [tenantId]
  );
  const invoices = await query(
    nettableSql(closedOnly).replace('/*CLIENT*/', clientId ? 'AND i.client_id = ?' : ''),
    clientId ? [tenantId, clientId, cutover, cutover] : [tenantId, cutover, cutover]
  );
  const credits = await query(
    OPEN_CREDITS.replace('/*CLIENT*/', clientId ? 'AND i.client_id = ?' : ''),
    clientId ? [tenantId, tenantId, tenantId, clientId] : [tenantId, tenantId, tenantId]
  );
  const refunds = await query(
    OPEN_REFUNDS.replace('/*CLIENT*/', clientId ? 'AND o.client_id = ?' : ''),
    clientId ? [tenantId, clientId] : [tenantId]
  );
  const adjustments = await query(
    openAdjustmentsSql(await caseLinksReady()).replace('/*CLIENT*/', clientId ? 'AND client_id = ?' : ''),
    clientId ? [tenantId, clientId] : [tenantId]
  );
  const byClient = new Map();
  const row = (id) => {
    if (!byClient.has(id)) byClient.set(id, { client_id: id, cod_received: 0, received_orders: 0, cod_waiting_close: 0, waiting_close_orders: 0, cod_with_drivers: 0, with_driver_orders: 0, fees_due: 0, open_invoices: 0, credits_due: 0, adjustments_owed: 0, cases_owed: 0, cases_count: 0, balance_paid_due: 0, part_paid_due: 0, part_paid_count: 0, refunds: [], adjustments: [] });
    return byClient.get(id);
  };
  for (const r of refunds) row(r.client_id).refunds.push(r);
  for (const a of adjustments) {
    const r = row(a.client_id);
    r.adjustments.push(a);
    if (parseFloat(a.amount) > 0) r.adjustments_owed = round2(r.adjustments_owed + round2(a.amount));
    // Case credits not paid out yet (release 1.8f-f): part of adjustments_owed, named apart
    if (isCaseCredit(a)) { r.cases_owed = round2(r.cases_owed + round2(a.amount)); r.cases_count += 1; }
    // Invoices paid from the balance, not taken by a payout yet (Velora, Nov 19 2026): part of adjustments_due, named apart
    if (a.kind === 'balance_pay') r.balance_paid_due = round2(r.balance_paid_due - round2(a.amount));
    // Part payments made since the last payout (Nov 22 2026): part of adjustments_due, named apart
    if (isPartPaid(a)) { r.part_paid_due = round2(r.part_paid_due - round2(a.amount)); r.part_paid_count += 1; }
  }
  for (const c of cod) {
    Object.assign(row(c.client_id), {
      cod_received: round2(c.cod_received), received_orders: Number(c.received_orders) || 0,
      cod_waiting_close: round2(c.cod_waiting_close), waiting_close_orders: Number(c.waiting_close_orders) || 0,
      cod_with_drivers: round2(c.cod_with_drivers), with_driver_orders: Number(c.with_driver_orders) || 0,
    });
  }
  for (const inv of invoices) {
    const left = remainingOf(inv);
    if (left <= 0) continue;
    const r = row(inv.client_id);
    r.fees_due = round2(r.fees_due + left);
    r.open_invoices += 1;
  }
  for (const c of credits) {
    const r = row(c.client_id);
    r.credits_due = round2(r.credits_due + creditOf(c));
  }
  const ids = [...byClient.keys()];
  if (!ids.length) return [];
  const [clients, last] = await Promise.all([
    query('SELECT id, full_name, company_name, phone FROM clients WHERE tenant_id = ? AND id IN (?)', [tenantId, ids]),
    query('SELECT client_id, MAX(created_at) AS at FROM merchant_payouts WHERE tenant_id = ? AND client_id IN (?) AND voided_at IS NULL GROUP BY client_id', [tenantId, ids]),
  ]);
  const clientById = new Map(clients.map(c => [c.id, c]));
  const lastById = new Map(last.map(l => [l.client_id, l.at]));
  return ids.map((id) => {
    const { refunds: openRefunds, adjustments: openAdjustments, ...r } = byClient.get(id);
    const c = clientById.get(id) || {};
    // what a payout pays from: the COD received, credit owed and balances from before owed to the merchant
    const cash = round2(r.cod_received + r.credits_due + r.adjustments_owed);
    const fees = Math.min(r.fees_due, cash); // a payout never settles more than the cash it pays from
    const refundsDue = round2(openRefunds.reduce((sum, x) => sum + round2(x.refund_amount), 0));
    const back = applyRefunds(cash - fees, openRefunds); // as payMerchant applies them
    const debts = debtsOf(openAdjustments);
    const debtsDue = round2(debts.reduce((sum, x) => sum + round2(x.refund_amount), 0));
    const taken = applyRefunds(back.left, debts);
    const balanceIds = new Set(openAdjustments.filter(a => a.kind === 'balance_pay').map(a => a.id));
    const partIds = new Set(openAdjustments.filter(isPartPaid).map(a => a.id));
    return {
      ...r,
      balance_paid_applied: round2(taken.applied.filter(a => balanceIds.has(a.id)).reduce((s, a) => s + a.amount, 0)),
      part_paid_applied: round2(taken.applied.filter(a => partIds.has(a.id)).reduce((s, a) => s + a.amount, 0)),
      name: c.full_name || null, company_name: c.company_name || null, phone: c.phone || null,
      fees_settled: round2(fees),
      refunds_due: refundsDue, open_refunds: openRefunds.length,
      refunds_applied: back.total,
      adjustments_due: debtsDue,
      adjustments_applied: round2(r.adjustments_owed - taken.total),
      payable: taken.left,
      // fees left for Invoices once the cash is used, and refunds and balances from before waiting for the next payout
      owes: round2(Math.max(0, r.fees_due - cash) + (refundsDue - back.total) + (debtsDue - taken.total)),
      last_payout_at: lastById.get(id) || null,
    };
  }).sort((a, b) => b.payable - a.payable || b.fees_due - a.fees_due);
}

/**
 * Per open fee invoice id, what the next payout to its merchant takes from their cash (release 2.1e-a, D101): the
 * merchant's fees_settled spread over their nettable invoices oldest first, as computePayout applies it.
 */
export async function nextPayoutCover(tenantId, clientId = null) {
  const balances = await merchantBalances(tenantId, clientId);
  const room = new Map(balances.filter(b => b.fees_settled > 0).map(b => [Number(b.client_id), b.fees_settled]));
  const out = new Map();
  if (!room.size) return out;
  const cutover = await cutoverAt();
  const invoices = await query(
    nettableSql(await closedOnlyOf(tenantId)).replace('/*CLIENT*/', clientId ? 'AND i.client_id = ?' : ''),
    clientId ? [tenantId, clientId, cutover, cutover] : [tenantId, cutover, cutover]
  );
  for (const inv of invoices) {
    const left = remainingOf(inv);
    const r = room.get(Number(inv.client_id)) || 0;
    if (left <= 0 || r <= 0) continue;
    const take = round2(Math.min(left, r));
    out.set(Number(inv.id), take);
    room.set(Number(inv.client_id), round2(r - take));
  }
  return out;
}

/**
 * The payout a merchant is due now, item by item: what payMerchant pays and what the statement sheet and its
 * PDF show (release 1.6b), from one place. q is a connection or the pool (both answer [rows]); lock = FOR UPDATE,
 * inside payMerchant's transaction.
 */
async function computePayout(q, { tenantId, clientId, cutover, lock = false, links = false, closedOnly = false }) {
  return planOf(await loadOpen(q, { tenantId, clientId, cutover, lock, links, closedOnly }));
}

/**
 * Every open item a payout reads, of one shipper (clientId) or of all (null): COD orders handed in, credit owed back,
 * balances, fee invoices, refunds. q is a connection or the pool; lock = FOR UPDATE. With tz (pay shippers by day, Nov 24
 * 2026) each row gets its day on the company's calendar (YYYY-MM-DD): an order and its fee invoice the day it was
 * delivered, a failed delivery charge the day it was issued (as the statement dates it), a credit the day it arose, a
 * refund the day it was paid, a balance the day it happened (a part payment made from a day row: that day).
 */
async function loadOpen(q, { tenantId, clientId = null, cutover, lock = false, links = false, closedOnly = false, tz = null }) {
  const LOCK = lock ? ' FOR UPDATE' : '';
  const ref = (await ensureOrderSourceColumns()) ? 'o.reference_id' : 'NULL';
  const one = (col) => (clientId ? `AND ${col} = ?` : '');
  const who = clientId ? [clientId] : [];
  const [orders] = await q.query(
    `SELECT o.id, o.client_id, o.order_number, ${ref} AS reference_id, o.recipient_name, o.recipient_phone, o.recipient_area, o.cod_amount,
            ${codCashSql('o')} AS cash, UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts
     FROM orders o
     WHERE o.tenant_id = ? ${clientId ? 'AND o.client_id = ?' : 'AND o.client_id IS NOT NULL'} AND ${openCod(closedOnly)}${LOCK}`,
    [tenantId, ...who]
  );
  const [creditRows] = await q.query(OPEN_CREDITS.replace('/*CLIENT*/', one('i.client_id')), [tenantId, tenantId, tenantId, ...who]);
  const [adjustmentRows] = await q.query(openAdjustmentsSql(links).replace('/*CLIENT*/', one('client_id')) + LOCK, [tenantId, ...who]);
  const [invoices] = await q.query(nettableSql(closedOnly).replace('/*CLIENT*/', one('i.client_id')) + LOCK, [tenantId, ...who, cutover, cutover]);
  const [openRefunds] = await q.query(
    OPEN_REFUNDS.replace('SELECT r.id, o.client_id, r.refund_amount', 'SELECT r.id, o.client_id, r.refund_amount, o.id AS order_id, o.order_number, UNIX_TIMESTAMP(r.refunded_at) AS ts, UNIX_TIMESTAMP(COALESCE(r.refunded_at, r.updated_at, r.created_at)) AS day_ts')
      .replace('/*CLIENT*/', one('o.client_id')) + LOCK, [tenantId, ...who]);
  if (tz) {
    // A missing time (never expected) still gives a real date, the earliest, so the item is carried, never stuck
    const dk = (ts) => (ts == null || !Number.isFinite(Number(ts)) ? '1970-01-01' : dayKey(localDate(tz, Number(ts) * 1000)));
    for (const o of orders) o.day = dk(o.ts);
    for (const c of creditRows) c.day = dk(c.ts);
    for (const a of adjustmentRows) a.day = a.pay_day || dk(a.ts);
    for (const i of invoices) i.day = dk(i.invoice_type === 'failed_charge' ? i.issued_ts : i.ts);
    for (const r of openRefunds) r.day = dk(r.day_ts ?? r.ts);
    // A part payment made while the company paid everything open (no pay_day) paid the balance ahead, oldest first: it comes
    // off the shipper's oldest open day (review, Nov 24 2026), not the day it was made, so no earlier day is paid twice for a while
    const oldest = new Map();
    const seen = (c, d) => { const k = Number(c); if (!oldest.has(k) || d < oldest.get(k)) oldest.set(k, d); };
    for (const r of [...orders, ...creditRows, ...invoices, ...openRefunds]) seen(r.client_id, r.day);
    for (const a of adjustmentRows) if (!(isPartPaid(a) && !a.pay_day)) seen(a.client_id, a.day);
    for (const a of adjustmentRows) {
      const o = oldest.get(Number(a.client_id));
      if (isPartPaid(a) && !a.pay_day && o && o < a.day) a.day = o;
    }
  }
  return { orders, creditRows, adjustmentRows, invoices, openRefunds };
}

/** Every refund (or debt) of the list taken back whole, whatever is left (a day's statement shows all of a day's items) */
function takeAll(left, list) {
  const applied = list.map(r => ({ id: r.id, amount: round2(r.refund_amount) })).filter(a => a.amount > 0);
  const total = round2(applied.reduce((sum, a) => sum + a.amount, 0));
  return { applied, left: round2(left - total), total };
}

/**
 * The payout of the items loaded (loadOpen), item by item: what payMerchant pays and what the statement sheet and its PDF
 * show (release 1.6b), from one place. keep(day): only the items of those days (a day payout, Nov 24 2026). uncapped: every
 * fee, refund and debt is taken even past the cash (a day the shipper owes, shown, never paid).
 */
function planOf(raw, keep = null, { uncapped = false } = {}) {
  const pick = (rows) => (keep ? rows.filter(r => keep(r.day)) : rows);
  const orders = pick(raw.orders);
  // The cash the drivers took, not the planned COD (D17)
  const codTotal = round2(orders.reduce((sum, o) => sum + round2(o.cash), 0));
  const orderCash = Object.fromEntries(orders.map(o => [String(o.id), round2(o.cash)]));
  // Credit owed back on invoices (paid, then credited or overpaid) is paid with it
  const credits = pick(raw.creditRows).map(c => ({ id: c.id, invoice_number: c.invoice_number, amount: creditOf(c) })).filter(c => c.amount > 0);
  const creditsTotal = round2(credits.reduce((sum, c) => sum + c.amount, 0));
  // Balances from the previous system and case credits: owed to the merchant join the cash, owed by them come off it
  const adjustmentRows = pick(raw.adjustmentRows);
  const owedToMerchant = adjustmentRows.filter(a => parseFloat(a.amount) > 0);
  const extraTotal = round2(owedToMerchant.reduce((sum, a) => sum + round2(a.amount), 0));
  // Case credits are always paid whole (every amount owed to the merchant is): the part of extraTotal that is cases
  const casesTotal = round2(owedToMerchant.filter(isCaseCredit).reduce((sum, a) => sum + round2(a.amount), 0));

  const invoices = pick(raw.invoices);
  let left = round2(codTotal + creditsTotal + extraTotal);
  const applied = [];
  const waiting = []; // fees the cash can't cover: left for the next payout or Invoices
  for (const inv of invoices) {
    const remaining = remainingOf(inv);
    if (remaining <= 0) continue;
    const pay = uncapped ? remaining : Math.min(remaining, Math.max(0, left));
    if (pay > 0) {
      applied.push({ id: inv.id, invoice_number: inv.invoice_number, invoice_type: inv.invoice_type, order_id: inv.order_id, order_number: inv.order_number,
        order_status: inv.order_status, order_type: inv.order_type, order_payment: inv.order_payment, ts: inv.ts,
        pay: round2(pay), paidTotal: round2(parseFloat(inv.amount_paid) + pay), full: pay >= remaining });
      left = round2(left - pay);
    }
    if (pay < remaining) waiting.push({ id: inv.id, invoice_number: inv.invoice_number, order_number: inv.order_number, amount: round2(remaining - pay) });
  }
  const feesApplied = round2(codTotal + creditsTotal + extraTotal - left);
  // Customer refunds the courier paid for this merchant come back from what is left
  const openRefunds = pick(raw.openRefunds);
  const back = (uncapped ? takeAll : applyRefunds)(left, openRefunds);
  const taken = (uncapped ? takeAll : applyRefunds)(back.left, debtsOf(adjustmentRows));
  // The debts taken, by kind: part payments made since the last payout and invoices paid from the balance (named apart)
  const kindOf = new Map(adjustmentRows.map(a => [a.id, a.kind]));
  const takenOf = (kind) => round2(taken.applied.filter(a => kindOf.get(a.id) === kind).reduce((s, a) => s + a.amount, 0));
  return {
    orders, codTotal, orderCash, credits, creditsTotal, adjustmentRows, owedToMerchant, extraTotal, casesTotal, invoices, applied, waiting, feesApplied,
    openRefunds, back, taken, amount: taken.left, adjustmentsApplied: round2(extraTotal - taken.total),
    partTaken: takenOf(PART_KIND), balanceTaken: takenOf('balance_pay'),
    adjustmentIds: [...owedToMerchant.map(a => a.id), ...taken.applied.map(a => a.id)],
  };
}

/* ════════ Pay shippers by day (Athar, Nov 24 2026; docs/pay-by-day-2026-11-24) ════════ */
export const BY_DAY_KEY = 'merchant_payout_by_day';
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day written YYYY-MM-DD (2026-13-40 is not one) */
export const validDay = (k) => {
  const v = String(k ?? '');
  if (!DAY_RE.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
/** Whether the company pays shippers one day at a time (Settings, Pay shippers: day by day); off = everything open */
export async function payByDay(tenantId) {
  const [row] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ? LIMIT 1', [tenantId, BY_DAY_KEY]).catch(() => []);
  const v = String(row?.value ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'day';
}
/** The company's zone for its days (as the Dates filter, payoutRange) */
async function companyZone(tenantId) {
  const [company] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  return zoneOr(company?.timezone, 'Asia/Dubai');
}

/**
 * One shipper's open items (loadOpen with tz) added up per day, oldest first. Each day: orders and cash collected, fees
 * (delivery fees and return trips, VAT apart), failed delivery charges, refunds, credits, balances owed to them, debts
 * (part payments among them), other (= credits + owed − failed − refunds − debts), net (= cash − fees − VAT + other).
 * A day whose net, with what earlier days carried, is not above 0 is carried into the shipper's next day (status 'owes'
 * or 'zero', carried_to = that day, null while there is none): the next day pays it with its own (carried, from = the first
 * day carried). So the days' nets add up to the whole balance, and a day paid pays exactly its items and those carried.
 */
function dayRowsOf(raw) {
  const by = new Map();
  const row = (day) => {
    if (!by.has(day)) by.set(day, { day, orders: 0, cash: 0, fees: 0, vat: 0, failed: 0, refunds: 0, credits: 0, owed: 0, debts: 0, part_paid: 0, items: 0 });
    return by.get(day);
  };
  for (const o of raw.orders) { const r = row(o.day); r.orders += 1; r.cash = round2(r.cash + round2(o.cash)); r.items += 1; }
  for (const c of raw.creditRows) {
    const amount = creditOf(c);
    if (!(amount > 0)) continue;
    const r = row(c.day); r.credits = round2(r.credits + amount); r.items += 1;
  }
  for (const a of raw.adjustmentRows) {
    const v = round2(a.amount);
    if (!v) continue;
    const r = row(a.day);
    if (v > 0) r.owed = round2(r.owed + v);
    else { r.debts = round2(r.debts - v); if (isPartPaid(a)) r.part_paid = round2(r.part_paid - v); }
    r.items += 1;
  }
  for (const inv of raw.invoices) {
    const rem = remainingOf(inv);
    if (rem <= 0) continue;
    const r = row(inv.day);
    const tax = round2(inv.tax_amount), total = round2(inv.total_amount);
    const vat = tax > 0 && total > 0 ? Math.min(rem, round2((rem * tax) / total)) : 0;
    r.vat = round2(r.vat + vat);
    if (inv.invoice_type === 'failed_charge') r.failed = round2(r.failed + rem - vat);
    else r.fees = round2(r.fees + rem - vat);
    r.items += 1;
  }
  for (const rf of raw.openRefunds) {
    const amount = round2(rf.refund_amount);
    if (!(amount > 0)) continue;
    const r = row(rf.day); r.refunds = round2(r.refunds + amount); r.items += 1;
  }
  const days = [...by.values()].filter(r => r.items > 0).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  let carry = 0, from = null, pending = [];
  for (const r of days) {
    r.other = round2(r.credits + r.owed - r.failed - r.refunds - r.debts);
    r.net = round2(r.cash - r.fees - r.vat + r.other);
    r.carried = round2(carry);
    r.from = from || r.day;
    r.pay = round2(r.net + carry);
    r.carried_to = null;
    if (r.pay > 0.004) {
      r.status = 'ready';
      for (const p of pending) p.carried_to = r.day;
      carry = 0; from = null; pending = [];
    } else {
      r.status = r.pay < -0.004 ? 'owes' : 'zero';
      carry = r.pay; from = r.from; pending.push(r);
    }
  }
  return days;
}
const inRange = (from, to) => (k) => k >= from && k <= to;

/** COD of delivered orders not paid yet that a payout can't take yet, per shipper and day: still with drivers, and (Finance
    waits for Closed) handed in but not closed. Map client_id → Map day → { with_drivers, with_driver_orders, waiting_close, waiting_close_orders } */
async function notReadyByDay(tenantId, { clientId = null, closedOnly = false, tz }) {
  const rows = await query(
    `SELECT o.client_id, ${codCashSql('o')} AS cash, UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts, o.cod_collected >= 2 AS handed
     FROM orders o
     WHERE o.tenant_id = ? ${clientId ? 'AND o.client_id = ?' : 'AND o.client_id IS NOT NULL'} AND o.status = 'delivered' AND o.payment_method = 'cod'
       AND o.cod_amount > 0 AND o.merchant_payout_id IS NULL
       AND ((o.cod_collected >= 1 AND o.cod_collected < 2)${closedOnly ? ' OR (o.cod_collected >= 2 AND o.closed_at IS NULL)' : ''})`,
    clientId ? [tenantId, clientId] : [tenantId]);
  const out = new Map();
  for (const o of rows) {
    const day = o.ts == null ? '1970-01-01' : dayKey(localDate(tz, Number(o.ts) * 1000));
    if (!out.has(o.client_id)) out.set(o.client_id, new Map());
    const m = out.get(o.client_id);
    if (!m.has(day)) m.set(day, { with_drivers: 0, with_driver_orders: 0, waiting_close: 0, waiting_close_orders: 0 });
    const x = m.get(day);
    if (Number(o.handed)) { x.waiting_close = round2(x.waiting_close + round2(o.cash)); x.waiting_close_orders += 1; }
    else { x.with_drivers = round2(x.with_drivers + round2(o.cash)); x.with_driver_orders += 1; }
  }
  return out;
}

/**
 * Shipper payouts by day (GET /cod/merchants/days): one row per shipper and day with open money, newest day first:
 * { tz, rows: [{ client_id, name, company_name, phone, day, from, orders, cash, fees, vat, failed, refunds, credits, owed, debts,
 *   part_paid, other, net, carried, pay, status: ready | owes | zero | drivers, carried_to, with_drivers, with_driver_orders,
 *   waiting_close, waiting_close_orders }] }. A row with nothing payable yet but cash still with drivers is 'drivers'.
 */
export async function merchantDays(tenantId, { clientId = null } = {}) {
  await ensureMerchantPayoutSchema();
  await ensureInvoiceLedgerSchema();
  const cutover = await cutoverAt();
  const closedOnly = await closedOnlyOf(tenantId);
  const tz = await companyZone(tenantId);
  const raw = await loadOpen(pool, { tenantId, clientId, cutover, links: await caseLinksReady(), closedOnly, tz });
  const byClient = new Map();
  const of = (id) => {
    if (!byClient.has(id)) byClient.set(id, { orders: [], creditRows: [], adjustmentRows: [], invoices: [], openRefunds: [] });
    return byClient.get(id);
  };
  for (const k of ['orders', 'creditRows', 'adjustmentRows', 'invoices', 'openRefunds']) for (const r of raw[k]) of(Number(r.client_id))[k].push(r);
  const notReady = await notReadyByDay(tenantId, { clientId, closedOnly, tz });
  const ids = [...new Set([...byClient.keys(), ...[...notReady.keys()].map(Number)])];
  if (!ids.length) return { tz, rows: [] };
  const clients = await query('SELECT id, full_name, company_name, phone FROM clients WHERE tenant_id = ? AND id IN (?)', [tenantId, ids]);
  const clientById = new Map(clients.map(c => [Number(c.id), c]));
  const rows = [];
  const blank = { with_drivers: 0, with_driver_orders: 0, waiting_close: 0, waiting_close_orders: 0 };
  for (const id of ids) {
    const c = clientById.get(id) || {};
    const who = { client_id: id, name: c.full_name || null, company_name: c.company_name || null, phone: c.phone || null };
    const days = byClient.has(id) ? dayRowsOf(byClient.get(id)) : [];
    const waits = notReady.get(id) || new Map();
    for (const d of days) {
      const { items, ...r } = d;
      rows.push({ ...who, ...r, ...(waits.get(d.day) || blank) });
    }
    for (const [day, w] of waits) {
      if (days.some(d => d.day === day)) continue;
      rows.push({ ...who, day, from: day, orders: 0, cash: 0, fees: 0, vat: 0, failed: 0, refunds: 0, credits: 0, owed: 0, debts: 0, part_paid: 0,
        other: 0, net: 0, carried: 0, pay: 0, status: 'drivers', carried_to: null, ...w });
    }
  }
  const name = (r) => String(r.company_name || r.name || '').toLowerCase();
  rows.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0) || name(a).localeCompare(name(b)) || a.client_id - b.client_id);
  return { tz, rows };
}

/** One shipper's day row, as merchantDays makes it (null when nothing of that day is open) */
export async function merchantDayRow(tenantId, clientId, day) {
  if (!validDay(day)) return null;
  const { rows } = await merchantDays(tenantId, { clientId });
  return rows.find(r => r.day === day && Number(r.client_id) === Number(clientId)) || null;
}

/** Whether merchant_payouts has the hub column (lib/cash-box.js adds it): a part payment made by an undo keeps the hub */
let hubCol = null;
const hasHubColumn = async (q) => {
  if (hubCol == null) hubCol = (await q.query("SHOW COLUMNS FROM merchant_payouts LIKE 'warehouse_id'"))[0].length > 0;
  return hubCol;
};

/**
 * A part payment on the caller's connection (Nov 22 2026): `amount` of the `ready` balance paid now, nothing settled; the
 * part_paid row the next payout takes. at / hub / replaces / createdBy: an undo's "only part was paid" (the payout it
 * replaces: its time, hub and payer). Returns the payout id.
 */
async function insertPartPayment(conn, { tenantId, client, amount, ready, method, reference, notes, userId, atTs = null, hub = null, replaces = null, payDay = null, payFrom = null }) {
  const at = atTs != null && Number.isFinite(Number(atTs)) ? Number(atTs) : null; // epoch seconds, written with FROM_UNIXTIME
  const withHub = hub != null && (await hasHubColumn(conn));
  // A part payment made from a day row (Nov 24 2026): it and its part_paid row belong to that day, so it comes off that day
  const day = payDay && validDay(payDay) ? String(payDay) : null;
  const [ins] = await conn.query(
    `INSERT INTO merchant_payouts (tenant_id, client_id, cod_total, fees_applied, refunds_applied, credits_applied, adjustments_applied, amount, part, balance_before,
       order_ids, order_cash, invoice_ids, refund_ids, credit_invoice_ids, adjustment_ids, method, reference, notes, created_by, replaces${at ? ', created_at' : ''}${withHub ? ', warehouse_id' : ''}${day ? ', pay_day, pay_from' : ''})
     VALUES (?, ?, 0, 0, 0, 0, 0, ?, 1, ?, '[]', '{}', '[]', '[]', '[]', '[]', ?, ?, ?, ?, ?${at ? ', FROM_UNIXTIME(?)' : ''}${withHub ? ', ?' : ''}${day ? ', ?, ?' : ''})`,
    [tenantId, client.id, amount, ready, method ? String(method).slice(0, 50) : null, reference ? String(reference).slice(0, 100) : null, notes || null, userId, replaces,
      ...(at ? [at] : []), ...(withHub ? [hub] : []), ...(day ? [day, payFrom && validDay(payFrom) ? String(payFrom) : day] : [])]
  );
  const payoutId = ins.insertId;
  await conn.query(
    `INSERT INTO merchant_adjustments (tenant_id, client_id, kind, amount, happened_at, notes, created_by, source_payout_id${day ? ', pay_day' : ''})
     VALUES (?, ?, ?, ?, ${at ? 'FROM_UNIXTIME(?)' : 'NOW()'}, ?, ?, ?${day ? ', ?' : ''})`,
    [tenantId, client.id, PART_KIND, -amount, ...(at ? [at] : []), payoutNumber(payoutId), userId, payoutId, ...(day ? [day] : [])]
  );
  await conn.query('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
  const [[wallet]] = await conn.query('SELECT id, balance FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
  const before = round2(wallet.balance);
  const after = round2(before - amount);
  await conn.query('UPDATE wallets SET balance = ? WHERE id = ?', [after, wallet.id]);
  const name = client.company_name || client.full_name;
  await conn.query(
    `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by, earning_type)
     VALUES (?, ?, 'merchant_payout', ?, ?, ?, ?, ?, ?, 'payout')`,
    [wallet.id, tenantId, amount, before, after, payoutNumber(payoutId),
     `Part payment to ${name}: ${amount.toFixed(2)} of ${round2(ready).toFixed(2)} ready${day ? ` for ${day}` : ''}; the rest stays for the next payout`, userId]
  );
  return payoutId;
}

/** The amount typed for a payout: null when none was given, else a number (NaN when it isn't one) */
export const amountOf = (v) => {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? round2(n) : NaN;
};

/**
 * Pay a merchant everything received for them: settles their open fee invoices from the COD and
 * records the rest as paid to them. One transaction with the rows locked, so a double click or two
 * dispatchers can't pay the same COD twice.
 * amount (Nov 22 2026): below what is ready, a part payment of that much (nothing else settled; the next payout takes it);
 * equal to it, the usual payout; above it or not above 0, refused.
 */
export async function payMerchant({ tenantId, clientId, userId = null, method = null, reference = null, notes = null, checkHold = false, amount: wanted = null, day = null, expect = null }) {
  const want = amountOf(wanted);
  if (want != null && !(want > 0)) throw new PayoutError(400, 'BAD_AMOUNT', 'Type an amount above 0');
  // One day (pay shippers by day, Nov 24 2026): that day's items and the days carried into it, nothing else
  const payDay = day == null || String(day).trim() === '' ? null : String(day).trim();
  if (payDay != null && !validDay(payDay)) throw new PayoutError(400, 'BAD_DAY', 'The day must be YYYY-MM-DD');
  if (payDay && !(await payByDay(tenantId))) throw new PayoutError(409, 'NOT_BY_DAY', 'This company pays shippers everything open at once');
  const tz = payDay ? await companyZone(tenantId) : null;
  await ensureMerchantPayoutSchema();
  await ensureInvoiceLedgerSchema();
  const cutover = await cutoverAt();
  const links = await caseLinksReady();
  const closedOnly = await closedOnlyOf(tenantId); // Finance waits for Closed: closed orders only
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[client]] = await conn.query('SELECT id, full_name, company_name FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [clientId, tenantId]);
    if (!client) throw new PayoutError(404, 'NOT_FOUND', 'Merchant not found');
    // Review Nov 13: a hold made while this payout waited on the merchant's lock (a case's Hold, Cashflow's Hold) wins.
    // Holds lock the same clients row first, so this read sees it. The callers (payout-controls.js) made the holds table.
    if (checkHold) {
      const [[hold]] = await conn.query('SELECT id FROM merchant_payout_holds WHERE tenant_id = ? AND client_id = ? AND released_at IS NULL LIMIT 1', [tenantId, clientId]);
      if (hold) throw new PayoutError(409, 'ON_HOLD', 'This merchant’s payouts are on hold');
    }

    let plan, dayRow = null;
    if (payDay) {
      const raw = await loadOpen(conn, { tenantId, clientId, cutover, lock: true, links, closedOnly, tz });
      dayRow = dayRowsOf(raw).find(r => r.day === payDay) || null;
      if (!dayRow) throw new PayoutError(409, 'DAY_NOTHING', `Nothing is open for ${payDay}`, { day: payDay });
      if (!(dayRow.pay > 0.004)) {
        throw new PayoutError(409, 'DAY_OWES', dayRow.pay < -0.004 ? `The shipper owes ${round2(-dayRow.pay).toFixed(2)} for ${payDay}: it comes off their next day`
          : `Nothing to pay for ${payDay}`, { day: payDay, owes: round2(Math.max(0, -dayRow.pay)), next: dayRow.carried_to });
      }
      // The amount the admin saw (the page sends it): something of that day came in or went since, so it is not paid blind
      const seen = amountOf(expect);
      if (seen != null && Number.isFinite(seen) && Math.abs(seen - dayRow.pay) > 0.004) {
        throw new PayoutError(409, 'DAY_CHANGED', `${payDay} comes to ${dayRow.pay.toFixed(2)} now, not ${seen.toFixed(2)}: look at it again`, { day: payDay, pay: dayRow.pay });
      }
      plan = planOf(raw, inRange(dayRow.from, payDay));
      // The day's payout pays its row's amount, cent for cent (dayRowsOf and planOf add up the same items; a safety net)
      if (Math.abs(plan.amount - dayRow.pay) > 0.01) {
        console.error(`[MerchantPayouts] day ${payDay} of client ${clientId}: plan ${plan.amount} vs row ${dayRow.pay}`);
        throw new PayoutError(409, 'DAY_CHANGED', 'The day’s amount changed while paying: open it again', { day: payDay, pay: dayRow.pay });
      }
    } else {
      plan = await computePayout(conn, { tenantId, clientId, cutover, lock: true, links, closedOnly });
    }
    const { orders, codTotal, orderCash, credits, creditsTotal, extraTotal, casesTotal, applied, feesApplied, back, amount, adjustmentsApplied, adjustmentIds, partTaken } = plan;
    // The wallet note names case credits and part payments apart from the previous system's balance (release 1.8f-f, R22)
    const previousApplied = round2(adjustmentsApplied - casesTotal + partTaken);
    if (codTotal <= 0 && creditsTotal <= 0 && extraTotal <= 0) throw new PayoutError(400, 'NOTHING_RECEIVED', 'No cash on delivery has been handed in for this merchant yet');
    if (want != null && want > amount + 0.004) {
      throw new PayoutError(400, 'TOO_MUCH', amount > 0.004 ? `Only ${amount.toFixed(2)} is ready to pay` : 'Nothing is ready to pay', { ready: amount });
    }
    if (want != null && want < amount - 0.004) {
      // A part payment: this much now, the rest stays for the next payout
      const payoutId = await insertPartPayment(conn, { tenantId, client, amount: want, ready: amount, method, reference, notes, userId,
        payDay, payFrom: dayRow?.from || null });
      await conn.commit();
      return {
        id: payoutId, client_id: clientId, part: true, amount: want, balance_before: amount, left: round2(amount - want), day: payDay, from: dayRow?.from || null,
        cod_total: 0, fees_applied: 0, refunds_applied: 0, credits_applied: 0, adjustments_applied: 0, orders: 0, invoices: [], credits: [],
      };
    }
    const orderIds = orders.map(o => o.id);

    const [ins] = await conn.query(
      `INSERT INTO merchant_payouts (tenant_id, client_id, cod_total, fees_applied, refunds_applied, credits_applied, adjustments_applied, amount, order_ids, order_cash, invoice_ids, refund_ids, credit_invoice_ids, adjustment_ids, method, reference, notes, created_by${payDay ? ', pay_day, pay_from' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${payDay ? ', ?, ?' : ''})`,
      [tenantId, clientId, codTotal, feesApplied, back.total, creditsTotal, adjustmentsApplied, amount, JSON.stringify(orderIds), JSON.stringify(orderCash), JSON.stringify(applied.map(a => a.id)),
       JSON.stringify(back.applied.map(a => a.id)), JSON.stringify(credits.map(c => c.id)), JSON.stringify(adjustmentIds),
       method ? String(method).slice(0, 50) : null, reference ? String(reference).slice(0, 100) : null, notes || null, userId, ...(payDay ? [payDay, dayRow.from] : [])]
    );
    const payoutId = ins.insertId;
    if (orderIds.length) await conn.query('UPDATE orders SET merchant_payout_id = ? WHERE tenant_id = ? AND id IN (?)', [payoutId, tenantId, orderIds]);
    for (const c of credits) {
      await addInvoicePayment(conn, { tenantId, invoiceId: c.id, source: 'credit_payout', amount: -c.amount, payoutId, userId, method: 'payout', notes: `Credit paid back in payout MPAY-${payoutId}` });
      await conn.query('UPDATE invoices SET amount_paid = GREATEST(0, COALESCE(amount_paid, 0) - ?) WHERE id = ? AND tenant_id = ?', [c.amount, c.id, tenantId]);
    }
    if (back.applied.length) {
      await conn.query('UPDATE returns_requests SET refund_payout_id = ? WHERE tenant_id = ? AND id IN (?)', [payoutId, tenantId, back.applied.map(a => a.id)]);
    }
    if (adjustmentIds.length) {
      await conn.query('UPDATE merchant_adjustments SET payout_id = ? WHERE tenant_id = ? AND id IN (?)', [payoutId, tenantId, adjustmentIds]);
    }
    for (const a of applied) {
      await conn.query(
        `UPDATE invoices SET amount_paid = ?, status = ?, payment_method = 'cod_netting', paid_at = ${a.full ? 'NOW()' : 'paid_at'}
         WHERE id = ? AND tenant_id = ?`,
        [a.paidTotal, a.full ? 'paid' : 'partially_paid', a.id, tenantId]
      );
      await addInvoicePayment(conn, { tenantId, invoiceId: a.id, source: 'payout', amount: a.pay, payoutId, userId, method: 'cod_netting' });
    }

    // Wallet: the payout leaves the balance; the fees settled stay in it as the company's revenue
    if (amount > 0) {
      await conn.query('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
      const [[wallet]] = await conn.query('SELECT id, balance FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
      const before = round2(wallet.balance);
      const after = round2(before - amount);
      await conn.query('UPDATE wallets SET balance = ? WHERE id = ?', [after, wallet.id]);
      const name = client.company_name || client.full_name;
      await conn.query(
        `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by, earning_type)
         VALUES (?, ?, 'merchant_payout', ?, ?, ?, ?, ?, ?, 'payout')`,
        [wallet.id, tenantId, amount, before, after, `MPAY-${payoutId}`,
         `Paid to ${name}${payDay ? ` for ${dayRow.from !== payDay ? `${dayRow.from} to ` : ''}${payDay}` : ''}: COD ${codTotal.toFixed(2)} less delivery fees ${feesApplied.toFixed(2)}`
           + (back.total > 0 ? ` and customer refunds ${back.total.toFixed(2)}` : '')
           + (creditsTotal > 0 ? `, plus credit ${creditsTotal.toFixed(2)}` : '')
           + (casesTotal > 0 ? `, plus case credits ${casesTotal.toFixed(2)}` : '')
           + (partTaken > 0 ? `, less part payments made before ${partTaken.toFixed(2)}` : '')
           + (previousApplied ? `, ${previousApplied > 0 ? 'plus' : 'less'} balance from the previous system ${Math.abs(previousApplied).toFixed(2)}` : ''), userId]
      );
    }
    await conn.commit();
    return {
      id: payoutId, client_id: clientId, part: false, day: payDay, from: dayRow?.from || null,
      cod_total: codTotal, fees_applied: feesApplied, refunds_applied: back.total, credits_applied: creditsTotal,
      adjustments_applied: adjustmentsApplied, part_paid_applied: partTaken, amount,
      orders: orderIds.length, invoices: applied.map(a => ({ id: a.id, invoice_number: a.invoice_number, paid: a.pay, settled: a.full })),
      credits: credits.map(c => ({ id: c.id, invoice_number: c.invoice_number, amount: c.amount })),
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/* ════════ Undo a payout (owner, Nov 22 2026: MPAY-7 recorded AED 3,025 when 50 was paid) ════════ */
const REASON_MIN = 3, REASON_MAX = 300;
const sameIds = (rows) => [...new Set(rows.map(r => Number(r)).filter(Boolean))];

/**
 * Undoes a payout (admins, with a reason): everything payMerchant wrote is opened again and the payout is marked voided,
 * so every money view leaves it out (it stays in the history, marked undone). partAmount: "only part was paid": a part
 * payment of that much is recorded in its place at its own time, by its method, from its hub, made by the same person.
 * Refused (409) when something later depends on it (DESIGN.md). One transaction, the shipper's row locked first, like Pay.
 * -> { id, number, amount, reopened: { orders, invoices, refunds, adjustments }, replacement: null | { id, number, amount, left } }
 */
export async function voidPayout({ tenantId, payoutId, userId = null, reason, partAmount = null }) {
  await ensureMerchantPayoutSchema();
  await ensureInvoiceLedgerSchema();
  const why = String(reason ?? '').trim().replace(/\s+/g, ' ');
  if (why.length < REASON_MIN) throw new PayoutError(400, 'REASON_NEEDED', 'Say why this payout is undone');
  if (why.length > REASON_MAX) throw new PayoutError(400, 'REASON_TOO_LONG', `Keep the reason to ${REASON_MAX} characters`);
  const part = amountOf(partAmount);
  if (part != null && !(part > 0)) throw new PayoutError(400, 'BAD_AMOUNT', 'Type the amount that was paid, above 0');
  const id = Number(payoutId);
  if (!Number.isInteger(id) || id <= 0) throw new PayoutError(404, 'NOT_FOUND', 'Payout not found');
  const [pre] = await query('SELECT client_id FROM merchant_payouts WHERE id = ? AND tenant_id = ?', [id, tenantId]);
  if (!pre) throw new PayoutError(404, 'NOT_FOUND', 'Payout not found');
  const [company] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = zoneOr(company?.timezone);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // The shipper's row first, as Pay and the holds lock it, then the payout
    const [[client]] = await conn.query('SELECT id, full_name, company_name FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [pre.client_id, tenantId]);
    if (!client) throw new PayoutError(404, 'NOT_FOUND', 'Shipper not found');
    const [[p]] = await conn.query(
      `SELECT *, UNIX_TIMESTAMP(created_at) AS ts, DATE_FORMAT(pay_day, '%Y-%m-%d') AS pay_day_s, DATE_FORMAT(pay_from, '%Y-%m-%d') AS pay_from_s
       FROM merchant_payouts WHERE id = ? AND tenant_id = ? FOR UPDATE`, [id, tenantId]);
    if (!p) throw new PayoutError(404, 'NOT_FOUND', 'Payout not found');
    if (p.voided_at) throw new PayoutError(409, 'ALREADY_UNDONE', `${payoutNumber(id)} was undone already`);
    const amount = round2(p.amount);
    if (part != null && part > amount - 0.004) {
      throw new PayoutError(400, 'BAD_AMOUNT', `The amount paid must be less than ${amount.toFixed(2)}; for the whole of it, keep the payout`);
    }
    // 1. A newer payout to the same shipper was worked out with this one made. A day's payout (Nov 24 2026) settled its own
    //    day's items only, so a newer payout of another day doesn't hang on it: only a newer whole balance payout or one of the
    //    same day does (the
    //    checks below still refuse when an item it settled changed since)
    const [[newer]] = await conn.query(
      `SELECT id FROM merchant_payouts WHERE tenant_id = ? AND client_id = ? AND voided_at IS NULL AND id <> ?${p.pay_day_s ? ' AND (pay_day IS NULL OR pay_day = ?)' : ''}
         AND (UNIX_TIMESTAMP(created_at) > ? OR (UNIX_TIMESTAMP(created_at) = ? AND id > ?)) ORDER BY created_at, id LIMIT 1`,
      [tenantId, p.client_id, id, ...(p.pay_day_s ? [p.pay_day_s] : []), Number(p.ts), Number(p.ts), id]);
    if (newer) throw new PayoutError(409, 'NEWER_PAYOUT', `${payoutNumber(newer.id)} came after it: undo that one first`, { number: payoutNumber(newer.id) });
    // A part payment's own row, unless a payout took it (that payout is newer, so this is a safety net)
    const [ownRows] = await conn.query(
      'SELECT id, payout_id FROM merchant_adjustments WHERE tenant_id = ? AND source_payout_id = ? AND voided_at IS NULL FOR UPDATE', [tenantId, id]);
    const takenBy = ownRows.find(r => r.payout_id != null);
    if (takenBy) throw new PayoutError(409, 'NEWER_PAYOUT', `${payoutNumber(takenBy.payout_id)} took this part payment: undo that one first`, { number: payoutNumber(takenBy.payout_id) });
    // 2. Its orders must still be delivered cash orders handed in, paid by it
    const orderIds = sameIds(parseJson(p.order_ids, []));
    const [orders] = orderIds.length ? await conn.query(
      `SELECT id, order_number, status, payment_method, cod_collected, merchant_payout_id FROM orders WHERE tenant_id = ? AND id IN (?) FOR UPDATE`,
      [tenantId, orderIds]) : [[]];
    const changed = orders.find(o => Number(o.merchant_payout_id) !== id || o.status !== 'delivered' || o.payment_method !== 'cod' || Number(o.cod_collected) < 2);
    if (changed || orders.length !== orderIds.length) {
      throw new PayoutError(409, 'ORDER_CHANGED', `${changed?.order_number || 'An order'} in this payout changed since: undo can't put it back`, { order: changed?.order_number || null });
    }
    // 3. A merchant case on one of its orders, open, or made or closed after it
    if (orderIds.length) {
      const [cases] = await conn.query(
        `SELECT number FROM merchant_cases WHERE tenant_id = ? AND order_id IN (?)
           AND (status = 'open' OR UNIX_TIMESTAMP(created_at) > ? OR UNIX_TIMESTAMP(closed_at) > ?) LIMIT 1`,
        [tenantId, orderIds, Number(p.ts), Number(p.ts)]).catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR') return [[]]; throw e; });
      if (cases.length) throw new PayoutError(409, 'CASE_ON_ORDER', `Case ${cases[0].number} is about an order in this payout: finish it first`, { case: cases[0].number });
    }
    // 4. The fees it settled and the credit it paid back: no payment or credit note on those invoices since, none voided
    const [rows] = await conn.query(
      `SELECT ip.id, ip.invoice_id, ip.source, ip.amount, i.invoice_number, COALESCE(i.invoice_type, 'invoice') AS invoice_type, i.order_id,
              o.order_number, o.status AS order_status, o.order_type, o.payment_method AS order_payment, UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts
       FROM invoice_payments ip
       JOIN invoices i ON i.id = ip.invoice_id AND i.tenant_id = ip.tenant_id
       LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
       WHERE ip.tenant_id = ? AND ip.payout_id = ? AND ip.source IN ('payout', 'credit_payout')`, [tenantId, id]);
    const invoiceIds = sameIds(rows.map(r => r.invoice_id));
    let invoices = [];
    if (invoiceIds.length) {
      [invoices] = await conn.query(
        `SELECT id, invoice_number, status, total_amount, COALESCE(amount_paid, 0) AS amount_paid, payment_method, due_date < CURDATE() AS late
         FROM invoices WHERE tenant_id = ? AND id IN (?) FOR UPDATE`, [tenantId, invoiceIds]);
      const gone = invoices.find(i => ['void', 'cancelled'].includes(i.status));
      if (gone) throw new PayoutError(409, 'INVOICE_CHANGED', `${gone.invoice_number} was voided since: undo can't reopen it`, { invoice: gone.invoice_number });
      const maxRow = Math.max(...rows.map(r => Number(r.id)));
      const [[later]] = await conn.query(
        `SELECT i.invoice_number FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id AND i.tenant_id = ip.tenant_id
         WHERE ip.tenant_id = ? AND ip.invoice_id IN (?) AND ip.id > ? AND (ip.payout_id IS NULL OR ip.payout_id <> ?) LIMIT 1`,
        [tenantId, invoiceIds, maxRow, id]);
      if (later) throw new PayoutError(409, 'INVOICE_CHANGED', `${later.invoice_number} was paid again since: undo can't reopen it`, { invoice: later.invoice_number });
      const [[noted]] = await conn.query(
        `SELECT o.invoice_number FROM invoices cn JOIN invoices o ON o.id = cn.original_invoice_id AND o.tenant_id = cn.tenant_id
         WHERE cn.tenant_id = ? AND cn.original_invoice_id IN (?) AND cn.invoice_type = 'credit_note' AND UNIX_TIMESTAMP(cn.created_at) > ? LIMIT 1`,
        [tenantId, invoiceIds, Number(p.ts)]);
      if (noted) throw new PayoutError(409, 'INVOICE_CHANGED', `${noted.invoice_number} got a credit note since: undo can't reopen it`, { invoice: noted.invoice_number });
    }
    // 5. Cash: the hub's day it left must still be open (a closed day is final, lib/hub-cash.js)
    if (String(p.method || '').toLowerCase() === 'cash' && amount > 0) {
      const ctx = await hubContext(tenantId);
      const hub = ctx.hubOf(p.warehouse_id);
      const day = dayKey(localDate(tz, Number(p.ts) * 1000));
      const [[closed]] = await conn.query(
        'SELECT DATE_FORMAT(MAX(day), \'%Y-%m-%d\') AS last FROM cash_box_closings WHERE tenant_id = ? AND hub_key = ?', [tenantId, hub])
        .catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return [[{ last: null }]]; throw e; });
      const [[box]] = await conn.query(
        "SELECT UNIX_TIMESTAMP(MIN(created_at)) AS ts FROM cash_box_entries WHERE tenant_id = ? AND kind = 'opening' AND voided_at IS NULL", [tenantId])
        .catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return [[{ ts: null }]]; throw e; });
      const inBox = box?.ts != null && Number(p.ts) >= Number(box.ts);
      if (inBox && closed?.last && closed.last >= day) {
        throw new PayoutError(409, 'DAY_CLOSED', `The cash for ${day} at that hub was counted and closed: undo can't change it`, { day });
      }
    }

    // Everything checked: open it all again
    if (orderIds.length) await conn.query('UPDATE orders SET merchant_payout_id = NULL WHERE tenant_id = ? AND merchant_payout_id = ?', [tenantId, id]);
    const byInvoice = new Map();
    for (const r of rows) byInvoice.set(Number(r.invoice_id), round2((byInvoice.get(Number(r.invoice_id)) || 0) + round2(r.amount)));
    if (invoiceIds.length) {
      const [cn] = await conn.query(
        `SELECT original_invoice_id AS id, COALESCE(SUM(ABS(total_amount)), 0) AS credited FROM invoices
         WHERE tenant_id = ? AND original_invoice_id IN (?) AND invoice_type = 'credit_note' AND status NOT IN ('void', 'cancelled') GROUP BY original_invoice_id`,
        [tenantId, invoiceIds]);
      const creditedOf = new Map(cn.map(c => [Number(c.id), round2(c.credited)]));
      for (const inv of invoices) {
        const paidNow = round2(Math.max(0, round2(inv.amount_paid) - (byInvoice.get(Number(inv.id)) || 0)));
        const due = round2(round2(inv.total_amount) - (creditedOf.get(Number(inv.id)) || 0));
        const status = paidNow >= due - 0.004 && paidNow > 0.004 ? 'paid' : paidNow > 0.004 ? 'partially_paid' : (Number(inv.late) ? 'overdue' : 'sent');
        await conn.query(
          `UPDATE invoices SET amount_paid = ?, status = ?, payment_method = ?, paid_at = ${status === 'paid' ? 'paid_at' : 'NULL'} WHERE id = ? AND tenant_id = ?`,
          [paidNow, status, paidNow > 0.004 ? inv.payment_method : (inv.payment_method === 'cod_netting' ? null : inv.payment_method), inv.id, tenantId]);
      }
      await conn.query("DELETE FROM invoice_payments WHERE tenant_id = ? AND payout_id = ? AND source IN ('payout', 'credit_payout')", [tenantId, id]);
    }
    const [refunds] = await conn.query('SELECT id FROM returns_requests WHERE tenant_id = ? AND refund_payout_id = ?', [tenantId, id]);
    if (refunds.length) await conn.query('UPDATE returns_requests SET refund_payout_id = NULL WHERE tenant_id = ? AND refund_payout_id = ?', [tenantId, id]);
    const [adjusted] = await conn.query('SELECT id FROM merchant_adjustments WHERE tenant_id = ? AND payout_id = ?', [tenantId, id]);
    if (adjusted.length) await conn.query('UPDATE merchant_adjustments SET payout_id = NULL WHERE tenant_id = ? AND payout_id = ?', [tenantId, id]);
    if (ownRows.length) {
      await conn.query('UPDATE merchant_adjustments SET voided_at = NOW(), voided_by = ? WHERE tenant_id = ? AND source_payout_id = ? AND voided_at IS NULL AND payout_id IS NULL',
        [userId, tenantId, id]);
    }
    // The money comes back into the wallet balance
    if (amount > 0) {
      await conn.query('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
      const [[wallet]] = await conn.query('SELECT id, balance FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
      const before = round2(wallet.balance);
      await conn.query('UPDATE wallets SET balance = ? WHERE id = ?', [round2(before + amount), wallet.id]);
      await conn.query(
        `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
         VALUES (?, ?, 'merchant_payout_void', ?, ?, ?, ?, ?, ?)`,
        [wallet.id, tenantId, amount, before, round2(before + amount), payoutNumber(id),
         `${payoutNumber(id)} to ${client.company_name || client.full_name} undone: ${why}`.slice(0, 1000), userId]);
    }
    const detail = {
      orders: orderIds, refunds: refunds.map(r => r.id), adjustments: adjusted.map(a => a.id),
      fees: rows.filter(r => r.source === 'payout').map(r => ({ pay: round2(r.amount), invoice_id: r.invoice_id, invoice_number: r.invoice_number, invoice_type: r.invoice_type,
        order_id: r.order_id, order_number: r.order_number, order_status: r.order_status, order_type: r.order_type, order_payment: r.order_payment, ts: r.ts })),
      credits: rows.filter(r => r.source === 'credit_payout').map(r => ({ invoice_number: r.invoice_number, amount: -round2(r.amount) })),
      // the invoice payments removed, for the accounting app (lib/integrations/books-undo.js)
      payments: rows.map(r => ({ id: Number(r.id), invoice_id: Number(r.invoice_id), amount: round2(r.amount), source: r.source })),
    };
    await conn.query('UPDATE merchant_payouts SET voided_at = NOW(), voided_by = ?, void_reason = ?, void_detail = ? WHERE id = ? AND tenant_id = ?',
      [userId, why, JSON.stringify(detail), id, tenantId]);

    // "Only part was paid": that much, at the payout's own time, by its method, from its hub, by the same person
    let replacement = null;
    if (part != null) {
      const opts = { tenantId, clientId: p.client_id, cutover: await cutoverAt(), lock: true, links: await caseLinksReady(), closedOnly: await closedOnlyOf(tenantId) };
      // A day's payout (Nov 24 2026): the part paid belongs to that day, out of what that day has once it is undone
      let ready;
      if (p.pay_day_s) {
        const row = dayRowsOf(await loadOpen(conn, { ...opts, tz: await companyZone(tenantId) })).find(r => r.day === p.pay_day_s);
        ready = round2(Math.max(0, row?.pay || 0));
      } else ready = (await computePayout(conn, opts)).amount;
      if (part > ready + 0.004) throw new PayoutError(409, 'TOO_MUCH', `Only ${ready.toFixed(2)} is ready once it is undone`, { ready });
      const newId = await insertPartPayment(conn, { tenantId, client, amount: part, ready, method: p.method, reference: p.reference, notes: p.notes,
        userId: p.created_by, atTs: Number(p.ts), hub: p.warehouse_id ?? null, replaces: id, payDay: p.pay_day_s || null, payFrom: p.pay_from_s || null });
      await conn.query('UPDATE merchant_payouts SET replaced_by = ? WHERE id = ? AND tenant_id = ?', [newId, id, tenantId]);
      replacement = { id: newId, number: payoutNumber(newId), amount: part, left: round2(ready - part) };
    }
    await conn.commit();
    return {
      id, number: payoutNumber(id), client_id: p.client_id, amount, method: p.method || null, day: p.pay_day_s || null,
      reopened: { orders: orderIds.length, invoices: invoiceIds.length, refunds: refunds.length, adjustments: adjusted.length },
      replacement,
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Payout history, newest first. live: leave undone payouts out (the shipper portal); else they come marked (voided_at) */
/**
 * The days a payouts list covers (owner, Nov 22 2026: a date filter on Finance › Shipper payouts), in the company's time:
 * { from, to, start, end } (epoch seconds, end not included), null for no days, or { error }. Either end may be left out.
 */
export async function payoutRange(tenantId, { from = null, to = null } = {}) {
  if (!from && !to) return null;
  const day = (v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
    if (!m) return null;
    const d = { y: Number(m[1]), m: Number(m[2]) - 1, d: Number(m[3]) };
    return d.m >= 0 && d.m < 12 && d.d >= 1 && d.d <= 31 ? d : null;
  };
  const f = from ? day(from) : null;
  const t = to ? day(to) : null;
  if ((from && !f) || (to && !t)) return { error: 'Dates must be YYYY-MM-DD' };
  if (f && t && dayKey(f) > dayKey(t)) return { error: 'The period ends before it starts' };
  const [company] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = zoneOr(company?.timezone, 'Asia/Dubai');
  return {
    from: f ? dayKey(f) : null, to: t ? dayKey(t) : null,
    start: f ? Math.floor(localMidnight(tz, f.y, f.m, f.d) / 1000) : null,
    end: t ? Math.floor(localMidnight(tz, t.y, t.m, t.d + 1) / 1000) : null,
  };
}
const daysSql = (days) => ({
  sql: `${days?.start != null ? ' AND UNIX_TIMESTAMP(p.created_at) >= ?' : ''}${days?.end != null ? ' AND UNIX_TIMESTAMP(p.created_at) < ?' : ''}`,
  params: [...(days?.start != null ? [days.start] : []), ...(days?.end != null ? [days.end] : [])],
});

/** The payouts in those days: how many and how much (undone ones left out, and counted apart) */
export async function payoutRangeTotals(tenantId, days, { clientId = null } = {}) {
  await ensureMerchantPayoutSchema();
  const w = daysSql(days);
  const [r] = await query(
    `SELECT COALESCE(SUM(p.voided_at IS NULL), 0) AS count, COALESCE(SUM(CASE WHEN p.voided_at IS NULL THEN p.amount ELSE 0 END), 0) AS amount,
            COALESCE(SUM(p.voided_at IS NOT NULL), 0) AS undone
     FROM merchant_payouts p WHERE p.tenant_id = ?${clientId ? ' AND p.client_id = ?' : ''}${w.sql}`,
    [tenantId, ...(clientId ? [clientId] : []), ...w.params]
  );
  return { from: days?.from || null, to: days?.to || null, count: Number(r?.count) || 0, amount: round2(r?.amount), undone: Number(r?.undone) || 0 };
}

export async function listPayouts(tenantId, { clientId = null, limit = 50, live = false, days = null } = {}) {
  await ensureMerchantPayoutSchema();
  const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const w = daysSql(days);
  // case_credits_applied (release 1.8f-f): the case credits each payout paid, part of adjustments_applied (idx_ma_payout);
  // part_paid_applied (Nov 22 2026): the part payments made before that it took
  const rows = await query(
    `SELECT p.id, p.client_id, p.cod_total, p.fees_applied, p.refunds_applied, p.credits_applied, p.adjustments_applied, p.amount, p.method, p.reference, p.notes, p.created_at,
            p.part, p.balance_before, p.voided_at, p.void_reason, p.replaced_by, p.replaces,
            DATE_FORMAT(p.pay_day, '%Y-%m-%d') AS pay_day, DATE_FORMAT(p.pay_from, '%Y-%m-%d') AS pay_from,
            JSON_LENGTH(p.order_ids) AS order_count, JSON_LENGTH(p.invoice_ids) AS invoice_count,
            (SELECT COALESCE(SUM(a.amount), 0) FROM merchant_adjustments a
             WHERE a.tenant_id = p.tenant_id AND a.payout_id = p.id AND a.kind = 'case' AND a.voided_at IS NULL) AS case_credits_applied,
            (SELECT COALESCE(SUM(-a.amount), 0) FROM merchant_adjustments a
             WHERE a.tenant_id = p.tenant_id AND a.payout_id = p.id AND a.kind = '${PART_KIND}' AND a.voided_at IS NULL) AS part_paid_applied,
            c.full_name, c.company_name, u.full_name AS created_by_name, v.full_name AS voided_by_name
     FROM merchant_payouts p
     LEFT JOIN clients c ON c.id = p.client_id
     LEFT JOIN users u ON u.id = p.created_by
     LEFT JOIN users v ON v.id = p.voided_by
     WHERE p.tenant_id = ?${clientId ? ' AND p.client_id = ?' : ''}${live ? ' AND p.voided_at IS NULL' : ''}${w.sql}
     ORDER BY p.created_at DESC, p.id DESC LIMIT ${lim}`,
    [tenantId, ...(clientId ? [clientId] : []), ...w.params]
  );
  return rows.map(r => ({ ...r, part: !!Number(r.part), balance_before: r.balance_before == null ? null : round2(r.balance_before),
    case_credits_applied: round2(r.case_credits_applied), part_paid_applied: round2(r.part_paid_applied) }));
}

/* ════════ Payout statements (release 1.6b, Figma Cashflow C4 and C5, COURIER-CLIENT-GAP C9) ════════ */
const parseJson = (v, fallback) => {
  if (v == null) return fallback;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};
export const payoutNumber = (id) => `MPAY-${id}`;
const EXTRA_KINDS = ['cod', 'fee', 'return']; // payout lines whose fee can hold extra charges
const clientOut = (c) => ({
  id: c.id, name: c.full_name || null, company_name: c.company_name || null, phone: c.phone || null,
  address: [c.address_line1, c.area, c.city].filter(Boolean).join(', ') || null,
});

/**
 * The lines of a payout statement, newest first, and its summary. A COD order is one line (its cash, its own delivery
 * fee, the net); the other fees settled (prepaid deliveries, failed delivery charges, return trips), refunds, credit
 * paid back, case credits (kind 'case', release 1.8f-f) and balances from the previous system are lines of their own.
 */
function payoutLines({ orders, fees, refunds, credits, adjustments }) {
  const codIds = new Set(orders.map(o => o.id));
  const feeOf = new Map();
  const lines = [];
  const summary = {
    cod: { amount: 0, orders: 0 }, fees: { amount: 0, orders: 0 }, failed: { amount: 0, orders: 0 }, returns: { amount: 0, orders: 0 },
    refunds: { amount: 0, count: 0 }, credits: 0, cases: { amount: 0, count: 0 }, previous: 0, balance_pay: { amount: 0, count: 0 },
    part_paid: { amount: 0, count: 0 },
  };
  for (const f of fees) {
    const pay = round2(f.pay);
    if (pay <= 0) continue;
    const kind = f.invoice_type === 'failed_charge' ? 'failed' : f.order_type === 'return' ? 'return' : 'fee';
    const bucket = summary[kind === 'failed' ? 'failed' : kind === 'return' ? 'returns' : 'fees'];
    bucket.amount = round2(bucket.amount + pay);
    bucket.orders += 1;
    if (kind === 'fee' && codIds.has(f.order_id)) feeOf.set(f.order_id, round2((feeOf.get(f.order_id) || 0) + pay));
    else lines.push({ ts: Number(f.ts) || null, kind, order_id: f.order_id || null, order_number: f.order_number || null, invoice_number: f.invoice_number || null,
      order_status: f.order_status || null, cod: 0, fee: pay, net: -pay });
  }
  for (const o of orders) {
    const cash = round2(o.cash), fee = round2(feeOf.get(o.id) || 0);
    summary.cod.amount = round2(summary.cod.amount + cash);
    summary.cod.orders += 1;
    lines.push({ ts: Number(o.ts) || null, kind: 'cod', order_id: o.id, order_number: o.order_number, reference_id: o.reference_id || null,
      recipient_name: o.recipient_name || null, recipient_phone: o.recipient_phone || null, area: o.recipient_area || null,
      cod: cash, fee, net: round2(cash - fee), ...(cash < round2(o.cod_amount) - 0.004 ? { planned: round2(o.cod_amount) } : {}) });
  }
  for (const r of refunds) {
    const amount = round2(r.amount);
    summary.refunds.amount = round2(summary.refunds.amount + amount);
    summary.refunds.count += 1;
    lines.push({ ts: Number(r.ts) || null, kind: 'refund', order_id: r.order_id || null, order_number: r.order_number || null, cod: 0, fee: 0, net: -amount, amount });
  }
  for (const c of credits) {
    summary.credits = round2(summary.credits + round2(c.amount));
    lines.push({ ts: null, kind: 'credit', invoice_number: c.invoice_number || null, cod: 0, fee: 0, net: round2(c.amount), amount: round2(c.amount) });
  }
  for (const a of adjustments) {
    if (isCaseCredit(a)) {
      // A case credit, named by its case and order (nameCaseRows); positive like a credit
      const amount = round2(a.amount);
      summary.cases.amount = round2(summary.cases.amount + amount);
      summary.cases.count += 1;
      lines.push({ ts: a.ts != null ? Number(a.ts) || null : null, kind: 'case', case_id: a.case_id ?? null, case_number: a.case_number ?? null,
        case_kind: a.case_kind ?? null, order_id: a.order_id ?? null, order_number: a.order_number ?? null, notes: a.notes || null,
        cod: 0, fee: 0, net: amount, amount });
      continue;
    }
    if (a.kind === 'balance_pay') {
      // An invoice paid from the balance (Velora, Nov 19 2026): notes hold its number; negative like a refund
      const amount = round2(-a.amount);
      summary.balance_pay.amount = round2(summary.balance_pay.amount + amount);
      summary.balance_pay.count += 1;
      lines.push({ ts: a.ts != null ? Number(a.ts) || null : null, kind: 'balance_pay', invoice_number: a.notes || null, cod: 0, fee: 0, net: -amount, amount });
      continue;
    }
    if (isPartPaid(a)) {
      // A part payment made before this payout (Nov 22 2026): paid ahead, so it comes off here; negative like a refund
      const amount = round2(-a.amount);
      summary.part_paid.amount = round2(summary.part_paid.amount + amount);
      summary.part_paid.count += 1;
      lines.push({ ts: a.ts != null ? Number(a.ts) || null : null, kind: 'part_paid', payout_number: a.source_payout_id ? payoutNumber(Number(a.source_payout_id)) : (a.notes || null),
        cod: 0, fee: 0, net: -amount, amount });
      continue;
    }
    summary.previous = round2(summary.previous + round2(a.amount));
    lines.push({ ts: null, kind: 'previous', notes: a.notes || null, cod: 0, fee: 0, net: round2(a.amount), amount: round2(a.amount) });
  }
  lines.sort((a, b) => (b.ts || 0) - (a.ts || 0) || String(b.order_number || '').localeCompare(String(a.order_number || '')));
  return { lines, summary };
}

/** COD of a merchant's delivered orders still with drivers (not handed in yet) */
async function withDrivers(tenantId, clientId) {
  const [d] = await query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(${codCashSql('o')}), 0) AS amount FROM orders o
     WHERE o.tenant_id = ? AND o.client_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0
       AND o.cod_collected >= 1 AND o.cod_collected < 2 AND o.merchant_payout_id IS NULL`,
    [tenantId, clientId]
  );
  return { amount: round2(d?.amount), orders: Number(d?.n) || 0 };
}

/** The next payout of a merchant, line by line, as Pay would make it now (nothing saved): the statement sheet. The
    client carries their Paid by (release 1.8e, R21), where the Pay sheet starts */
export async function payoutPreview(tenantId, clientId, { day = null } = {}) {
  await ensureMerchantPayoutSchema();
  await ensureInvoiceLedgerSchema();
  await ensureSignupColumns();
  const cutover = await cutoverAt();
  const [client] = await query('SELECT id, full_name, company_name, phone, address_line1, area, city, payout_method FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!client) throw new PayoutError(404, 'NOT_FOUND', 'Merchant not found');
  // One day (pay shippers by day, Nov 24 2026): that day's items and those carried into it, every one of them shown
  const oneDay = day == null || String(day).trim() === '' ? null : String(day).trim();
  if (oneDay != null && !validDay(oneDay)) throw new PayoutError(400, 'BAD_DAY', 'The day must be YYYY-MM-DD');
  let plan, dayRow = null;
  if (oneDay) {
    const closedOnly = await closedOnlyOf(tenantId);
    const tz = await companyZone(tenantId);
    const raw = await loadOpen(pool, { tenantId, clientId, cutover, links: await caseLinksReady(), closedOnly, tz });
    dayRow = dayRowsOf(raw).find(r => r.day === oneDay) || null;
    const waits = (await notReadyByDay(tenantId, { clientId, closedOnly, tz })).get(Number(clientId))?.get(oneDay)
      || { with_drivers: 0, with_driver_orders: 0, waiting_close: 0, waiting_close_orders: 0 };
    if (!dayRow && !(waits.with_drivers > 0.004 || waits.waiting_close > 0.004)) throw new PayoutError(404, 'DAY_NOTHING', `Nothing is open for ${oneDay}`, { day: oneDay });
    if (dayRow) { const { items, ...r } = dayRow; dayRow = { ...r, ...waits }; }
    else dayRow = { day: oneDay, from: oneDay, orders: 0, cash: 0, fees: 0, vat: 0, failed: 0, refunds: 0, credits: 0, owed: 0, debts: 0, part_paid: 0, other: 0, net: 0,
      carried: 0, pay: 0, status: 'drivers', carried_to: null, ...waits };
    plan = planOf(raw, inRange(dayRow.from, oneDay), { uncapped: true });
  } else {
    plan = await computePayout(pool, { tenantId, clientId, cutover, links: await caseLinksReady(), closedOnly: await closedOnlyOf(tenantId) });
  }
  const refundOf = new Map(plan.openRefunds.map(r => [r.id, r]));
  const refunds = plan.back.applied.map(a => ({ ...refundOf.get(a.id), amount: a.amount }));
  await nameCaseRows(tenantId, plan.owedToMerchant); // case credits named "Case N: title" (release 1.8f-f)
  const adjustments = [
    ...plan.owedToMerchant.map(a => (isCaseCredit(a) ? a : { id: a.id, amount: round2(a.amount) })),
    ...plan.taken.applied.map(a => {
      const row = plan.adjustmentRows.find(x => x.id === a.id);
      return { id: a.id, amount: -a.amount, kind: row?.kind || null, notes: row?.notes || null, ts: row?.ts ?? null, source_payout_id: row?.source_payout_id ?? null };
    }),
  ];
  const { lines, summary } = payoutLines({ orders: plan.orders, fees: plan.applied, refunds, credits: plan.credits, adjustments });
  await attachExtras(tenantId, lines, EXTRA_KINDS); // each order's extra charges, named under it (release 1.6c)
  const [last] = await query('SELECT id, amount, method, reference, part, created_at FROM merchant_payouts WHERE tenant_id = ? AND client_id = ? AND voided_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1', [tenantId, clientId]);
  const appliedRefunds = new Set(plan.back.applied.map(a => a.id));
  const takenDebts = new Set(plan.taken.applied.map(a => a.id));
  const sum = (xs) => round2(xs.reduce((s, x) => s + round2(x), 0));
  return {
    status: 'preview',
    client: { ...clientOut(client), payout_method: client.payout_method || null },
    payout: null,
    last_payout: last ? { id: last.id, number: payoutNumber(last.id), amount: round2(last.amount), method: last.method || null, reference: last.reference || null, at: last.created_at,
      part: !!Number(last.part) } : null,
    lines,
    summary: {
      ...summary,
      to_pay: dayRow ? dayRow.pay : plan.amount,
      can_pay: dayRow ? dayRow.status === 'ready' : plan.codTotal > 0 || plan.creditsTotal > 0 || plan.extraTotal > 0,
      // what this payout can't take yet: fees the cash doesn't cover, refunds and debts too big for what is left
      left_over: dayRow ? 0 : round2(sum(plan.waiting.map(w => w.amount))
        + sum(plan.openRefunds.filter(r => !appliedRefunds.has(r.id)).map(r => r.refund_amount))
        + sum(debtsOf(plan.adjustmentRows).filter(d => !takenDebts.has(d.id)).map(d => d.refund_amount))),
      with_drivers: dayRow ? { amount: dayRow.with_drivers, orders: dayRow.with_driver_orders } : await withDrivers(tenantId, clientId),
    },
    // The day this sheet is for, and its row (status ready | owes | zero | drivers, carried, carried_to, from)
    day: dayRow,
  };
}

/** A payout made, line by line, as it was paid: its PDF (C9) and its sheet */
export async function payoutDocument(tenantId, payoutId) {
  await ensureMerchantPayoutSchema();
  await ensureInvoiceLedgerSchema();
  const [p] = await query(
    `SELECT p.*, DATE_FORMAT(p.pay_day, '%Y-%m-%d') AS pay_day_s, DATE_FORMAT(p.pay_from, '%Y-%m-%d') AS pay_from_s,
            u.full_name AS created_by_name, v.full_name AS voided_by_name FROM merchant_payouts p LEFT JOIN users u ON u.id = p.created_by
     LEFT JOIN users v ON v.id = p.voided_by
     WHERE p.id = ? AND p.tenant_id = ?`, [payoutId, tenantId]);
  if (!p) throw new PayoutError(404, 'NOT_FOUND', 'Payout not found');
  // An undone payout (Nov 22 2026) reopened what it settled: its fees and credit come from what the undo kept
  const undone = p.voided_at ? (parseJson(p.void_detail, {}) || {}) : null;
  const [client] = await query('SELECT id, full_name, company_name, phone, address_line1, area, city FROM clients WHERE id = ? AND tenant_id = ?', [p.client_id, tenantId]);
  const ref = (await ensureOrderSourceColumns()) ? 'o.reference_id' : 'NULL';
  const ids = parseJson(p.order_ids, []).map(Number).filter(Boolean);
  const cashMap = parseJson(p.order_cash, {}) || {};
  const orders = ids.length ? await query(
    `SELECT o.id, o.order_number, ${ref} AS reference_id, o.recipient_name, o.recipient_phone, o.recipient_area, o.cod_amount,
            UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts
     FROM orders o WHERE o.tenant_id = ? AND o.id IN (?)`, [tenantId, ids]) : [];
  // Payouts made before release 1.6a paid the planned amount
  for (const o of orders) o.cash = cashMap[String(o.id)] != null ? round2(cashMap[String(o.id)]) : round2(o.cod_amount);
  const fees = undone ? (Array.isArray(undone.fees) ? undone.fees : []) : await query(
    `SELECT ip.amount AS pay, i.invoice_number, COALESCE(i.invoice_type, 'invoice') AS invoice_type, o.id AS order_id, o.order_number,
            o.status AS order_status, o.order_type, o.payment_method AS order_payment, UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts
     FROM invoice_payments ip
     JOIN invoices i ON i.id = ip.invoice_id AND i.tenant_id = ip.tenant_id
     LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     WHERE ip.tenant_id = ? AND ip.payout_id = ? AND ip.source = 'payout'`, [tenantId, p.id]);
  const refundIds = undone ? (undone.refunds || []).map(Number).filter(Boolean) : null;
  const refunds = refundIds && !refundIds.length ? [] : await query(
    `SELECT r.id, r.refund_amount AS amount, o.id AS order_id, o.order_number, UNIX_TIMESTAMP(r.refunded_at) AS ts
     FROM returns_requests r JOIN orders o ON o.id = r.order_id AND o.tenant_id = r.tenant_id
     WHERE r.tenant_id = ? AND ${refundIds ? 'r.id IN (?)' : 'r.refund_payout_id = ?'}`, [tenantId, refundIds || p.id]);
  const credits = undone ? (Array.isArray(undone.credits) ? undone.credits : []) : (await query(
    `SELECT ip.amount, i.invoice_number FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id AND i.tenant_id = ip.tenant_id
     WHERE ip.tenant_id = ? AND ip.payout_id = ? AND ip.source = 'credit_payout'`, [tenantId, p.id]))
    .map(c => ({ invoice_number: c.invoice_number, amount: -round2(c.amount) }));
  // kind splits case credits from the previous system's balance; their case and order once the links exist (release 1.8f-f)
  const links = await caseLinksReady();
  const adjustmentIds = undone ? (undone.adjustments || []).map(Number).filter(Boolean) : null;
  const adjustments = adjustmentIds && !adjustmentIds.length ? [] : await query(
    `SELECT id, amount, notes, kind, source_payout_id, UNIX_TIMESTAMP(happened_at) AS ts${links ? ', case_id, order_id' : ''}
     FROM merchant_adjustments WHERE tenant_id = ? AND ${adjustmentIds ? 'id IN (?)' : 'payout_id = ? AND voided_at IS NULL'}`, [tenantId, adjustmentIds || p.id]);
  await nameCaseRows(tenantId, adjustments);
  const { lines, summary } = payoutLines({ orders, fees, refunds, credits, adjustments });
  await attachExtras(tenantId, lines, EXTRA_KINDS);
  const part = !!Number(p.part);
  // The payout an undo made in its place, or the one this part payment replaces (Nov 22 2026)
  const [other] = p.replaced_by || p.replaces
    ? await query('SELECT id, amount FROM merchant_payouts WHERE id = ? AND tenant_id = ?', [p.replaced_by || p.replaces, tenantId]) : [];
  return {
    status: 'paid',
    client: client ? clientOut(client) : { id: p.client_id },
    payout: { id: p.id, number: payoutNumber(p.id), amount: round2(p.amount), method: p.method || null, reference: p.reference || null, notes: p.notes || null,
      at: p.created_at, by: p.created_by_name || null, cod_total: round2(p.cod_total), fees_applied: round2(p.fees_applied),
      part, balance_before: p.balance_before == null ? null : round2(p.balance_before),
      // the day it paid (pay shippers by day, Nov 24 2026) and the first day it covered; null for a whole balance payout
      day: p.pay_day_s || null, from: p.pay_from_s || null,
      left: part && p.balance_before != null ? round2(round2(p.balance_before) - round2(p.amount)) : null,
      undone: p.voided_at ? { at: p.voided_at, by: p.voided_by_name || null, reason: p.void_reason || null } : null,
      replaced_by: p.replaced_by && other ? { id: other.id, number: payoutNumber(other.id), amount: round2(other.amount) } : null,
      replaces: p.replaces && other && !p.replaced_by ? { id: other.id, number: payoutNumber(other.id), amount: round2(other.amount) } : null },
    last_payout: null,
    lines,
    summary: { ...summary, to_pay: round2(p.amount), can_pay: false },
  };
}

/** The payout days of the company (Settings › Cashflow rules; 0 = Sunday), Tuesday and Thursday by default (D20) */
export async function payoutDays(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'merchant_payout_days'", [tenantId]);
  const days = parseJson(row?.value, null);
  return Array.isArray(days) && days.length ? [...new Set(days.map(Number).filter(d => d >= 0 && d <= 6))].sort() : [2, 4];
}

/** The numbers on top of Merchant payouts and Dispatch's Owed to merchants card */
export async function payoutsSummary(tenantId) {
  const rows = await merchantBalances(tenantId);
  const ready = rows.filter(r => r.payable > 0.004);
  const sum = (xs) => round2(xs.reduce((s, x) => s + round2(x), 0));
  const [paid] = await query('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM merchant_payouts WHERE tenant_id = ? AND created_at >= NOW() - INTERVAL 30 DAY AND voided_at IS NULL', [tenantId]);
  const readyAmount = sum(ready.map(r => r.payable));
  const drivers = sum(rows.map(r => r.cod_with_drivers));
  return {
    owed: round2(readyAmount + drivers),
    merchants: rows.filter(r => r.payable > 0.004 || r.cod_with_drivers > 0.004).length,
    ready: readyAmount, ready_merchants: ready.length,
    with_drivers: drivers, with_driver_orders: rows.reduce((s, r) => s + (Number(r.with_driver_orders) || 0), 0),
    owes_you: rows.filter(r => r.owes > 0.004).length,
    paid_30d: { amount: round2(paid?.amount), count: Number(paid?.n) || 0 },
    payout_days: await payoutDays(tenantId),
    pay_by_day: await payByDay(tenantId), // Pay shippers: day by day (Nov 24 2026)
  };
}
