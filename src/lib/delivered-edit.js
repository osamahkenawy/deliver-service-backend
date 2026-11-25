/**
 * delivered-edit.js: editing the money of a delivered order (owner, Nov 22 2026: "تعديل الطلبات بعد التسليم علشان تقفيل
 * الحساب"; they chose "money follows"). Edit order on a delivered order could always change its fee, discount, cash and
 * payment method, but only the order row moved: its fee invoice, the cash recorded for the driver and the shipper's
 * statement kept the old numbers (Athar ATH-20261121-1934, Nov 22: switched to bank transfer with 90 cash still recorded).
 *
 * Now, on a delivered order (PUT /orders/:id):
 *  - money changes are for admins only (ADMIN_ONLY);
 *  - they stop once the order is in a shipper payout (PAID_OUT) or its fee invoice has a payment (INVOICE_PAID) or a
 *    credit note (INVOICE_CREDITED): a credit note is the way then;
 *  - its cash can't change once the driver handed it in (CASH_HANDED_IN), nor when the driver recorded taking a different
 *    amount than planned (CASH_TAKEN_DIFFERS);
 *  - otherwise the change follows: who pays the fee and the goods price (item_price) after the cash total, the cash
 *    package, the cash recorded for the driver (orders.cod_collected_amount, the wallet's COD pending and the order's
 *    'cod_collected' ledger row, so the hand in moves the new amount), and the fee invoice (fee, discount, VAT, total,
 *    lines; Zoho Books and QuickBooks send the change on their next sync, as for any changed invoice).
 * Driver pay is not changed (it was worked out at delivery). Every change is in the audit log.
 *
 *   deliveredSnapshot(tenantId, orderId)       the order's money before the edit, or null when it isn't delivered
 *   deliveredEditLock({ before, intended, role, tenantId })   null, or { status, code, message, data }
 *   followDeliveredEdit({ tenantId, orderId, before, intended, cashIsTotal, userId })   the rest follows the order
 */
import pool, { query } from './database.js';
import { extrasLock, syncInvoiceExtras } from './extra-charges.js';
import { ensureFeePayerSchema } from './fee-payer.js';
import { logAudit } from './audit.js';

const DELIVERED = ['delivered', 'completed'];
const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const near = (a, b) => Math.abs(r2(a) - r2(b)) < 0.005;
const LIVE_INVOICE = `SELECT id, invoice_number, status, amount_paid, tax_rate, discount_amount, total_amount FROM invoices
  WHERE order_id = ? AND tenant_id = ? AND COALESCE(invoice_type, 'invoice') = 'invoice' AND status NOT IN ('void', 'cancelled')
  ORDER BY id DESC LIMIT 1`;

export class DeliveredEditError extends Error {
  constructor(status, code, message, data = null) { super(message); this.status = status; this.code = code; this.data = data; }
}

// A column once there stays (startup adds them); only a "yes" is kept, so a column added later is still seen
const seen = new Set();
async function hasColumn(table, column) {
  const key = `${table}.${column}`;
  if (seen.has(key)) return true;
  const rows = await query(`SHOW COLUMNS FROM ${table} LIKE ?`, [column]).catch(() => []);
  if (rows.length > 0) seen.add(key);
  return rows.length > 0;
}

/** The order's money before the edit, or null when it isn't delivered */
export async function deliveredSnapshot(tenantId, orderId) {
  await ensureFeePayerSchema();
  const [payout, taken, paidBy] = await Promise.all([hasColumn('orders', 'merchant_payout_id'), hasColumn('orders', 'cod_collected_amount'),
    hasColumn('orders', 'cod_paid_by')]);
  const [o] = await query(
    `SELECT id, order_number, status, sender_type, payment_method, cod_amount, delivery_fee, discount, vat_amount, fee_payer, item_price,
            COALESCE(cod_collected, 0) AS cod_collected, ${taken ? 'cod_collected_amount' : 'NULL AS cod_collected_amount'},
            ${payout ? 'merchant_payout_id' : 'NULL AS merchant_payout_id'}, ${paidBy ? 'cod_paid_by' : 'NULL AS cod_paid_by'}
     FROM orders WHERE id = ? AND tenant_id = ?`, [orderId, tenantId]);
  if (!o || !DELIVERED.includes(o.status)) return null;
  return o;
}

const cashOf = (method, cod) => (method === 'cod' ? r2(cod) : 0);

/** What an edit changes of a delivered order's money: { method, fee, discount, payer, cash } (true when it changes) */
export function moneyChanges(before, intended) {
  const merchantOrder = before.sender_type !== 'person';
  return {
    method: (before.payment_method || 'cod') !== intended.method,
    fee: !near(before.delivery_fee, intended.fee),
    discount: !near(before.discount, intended.discount),
    payer: merchantOrder && (before.fee_payer === 'receiver') !== (intended.payer === 'receiver'),
    cash: !near(cashOf(before.payment_method, before.cod_amount), intended.cash),
  };
}

/** Why this edit can't change the money of a delivered order, or null (nothing changes, or it may) */
export async function deliveredEditLock({ tenantId, before, intended, role }) {
  if (!before) return null;
  const ch = moneyChanges(before, intended);
  if (!Object.values(ch).some(Boolean)) return null;
  if (role !== 'admin') {
    return { status: 403, code: 'ADMIN_ONLY', message: 'Only an admin can change the money of a delivered order' };
  }
  const lock = await extrasLock(tenantId, { id: before.id, status: before.status, merchant_payout_id: before.merchant_payout_id });
  if (lock === 'PAID_OUT') {
    return { status: 409, code: 'PAID_OUT', message: 'This order is in a shipper payout, so its money can’t change. Make a credit note instead.' };
  }
  if (lock === 'INVOICE_PAID') {
    return { status: 409, code: 'INVOICE_PAID', message: 'This order’s fee invoice has a payment, so its money can’t change. Make a credit note instead.' };
  }
  const [inv] = await query(LIVE_INVOICE, [before.id, tenantId]);
  if (inv) {
    const [cn] = await query(
      `SELECT id FROM invoices WHERE tenant_id = ? AND original_invoice_id = ? AND COALESCE(invoice_type, 'invoice') = 'credit_note'
         AND status NOT IN ('void', 'cancelled') LIMIT 1`, [tenantId, inv.id]).catch(() => []);
    if (cn) return { status: 409, code: 'INVOICE_CREDITED', message: 'This order’s fee invoice has a credit note, so its money can’t change.' };
  }
  if (ch.cash || ch.method) {
    const stage = Number(before.cod_collected) || 0;
    if (stage >= 2 && (ch.cash || before.payment_method === 'cod')) {
      return { status: 409, code: 'CASH_HANDED_IN', message: 'The driver handed this order’s cash in already, so its cash and payment method can’t change. Its fee can.' };
    }
    const taken = before.cod_collected_amount == null ? null : r2(before.cod_collected_amount);
    if (stage === 1 && taken != null && !near(taken, before.cod_amount)) {
      return { status: 409, code: 'CASH_TAKEN_DIFFERS', message: `The driver recorded ${taken.toFixed(2)} taken, not ${r2(before.cod_amount).toFixed(2)}, so this order’s cash can’t change here.`,
        data: { taken, planned: r2(before.cod_amount) } };
    }
  }
  return null;
}

/**
 * After the order row is written: who pays the fee and the goods, the cash package, the cash recorded for the driver
 * and the fee invoice follow. One transaction with the order row locked. intended: { method, fee, discount, payer, cash }.
 * Returns what changed ({ invoice, cash_delta }) or null when nothing did.
 */
export async function followDeliveredEdit({ tenantId, orderId, before, intended, cashIsTotal = true, userId = null }) {
  if (!before) return null;
  const ch = moneyChanges(before, intended);
  if (!Object.values(ch).some(Boolean)) return null;
  const [taken, ledgerReady] = await Promise.all([hasColumn('orders', 'cod_collected_amount'), hasColumn('wallets', 'cod_pending')]);
  const conn = await pool.getConnection();
  const out = { invoice: null, cash_delta: 0 };
  try {
    await conn.beginTransaction();
    const [[o]] = await conn.query(
      `SELECT id, order_number, sender_type, payment_method, cod_amount, delivery_fee, discount, vat_amount, fee_payer, item_price,
              COALESCE(cod_collected, 0) AS cod_collected${taken ? ', cod_collected_amount' : ''}
       FROM orders WHERE id = ? AND tenant_id = ? FOR UPDATE`, [orderId, tenantId]);
    if (!o) { await conn.rollback(); return null; }

    // Who pays the fee, and the goods inside the cash (docs/fee-payer-2026-11): lib/fee-payer.js leaves delivered orders
    // alone, so it is done here. The cash is the total the customer paid; the goods are what is left after the fee and VAT
    let cod = r2(o.cod_amount);
    if (o.sender_type !== 'person') {
      const [[{ n: stops } = { n: 1 }]] = await conn.query(
        'SELECT COUNT(DISTINCT COALESCE(stop_seq, 1)) AS n FROM packages WHERE order_id = ? AND tenant_id = ?', [orderId, tenantId]);
      const receiver = intended.payer === 'receiver' && Number(stops) <= 1;
      const feeNet = Math.max(0, r2(r2(o.delivery_fee) - r2(o.discount)));
      const vat = Math.max(0, r2(o.vat_amount));
      if (receiver && !cashIsTotal && o.payment_method === 'cod') cod = r2(cod + feeNet + vat); // an API edit sends the goods
      const goods = receiver ? Math.max(0, r2(cod - feeNet - vat)) : null;
      await conn.query('UPDATE orders SET fee_payer = ?, item_price = ?, cod_amount = ? WHERE id = ? AND tenant_id = ?',
        [receiver ? 'receiver' : null, goods, cod, orderId, tenantId]);
    }
    // The package with the cash (else the first) carries the order's cash less the other packages'
    const [pkgs] = await conn.query(
      'SELECT id, cod_amount FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY (COALESCE(cod_amount, 0) > 0) DESC, sequence ASC, id ASC',
      [orderId, tenantId]);
    if (pkgs.length) {
      const others = r2(pkgs.slice(1).reduce((a, p) => a + r2(p.cod_amount), 0));
      const pkgCash = o.payment_method === 'cod' ? Math.max(0, r2(cod - others)) : 0;
      if (!near(pkgs[0].cod_amount, pkgCash)) await conn.query('UPDATE packages SET cod_amount = ? WHERE id = ?', [pkgCash, pkgs[0].id]);
    }

    // The cash recorded for the driver (cod_collected = 1: taken, not handed in; the lock refused the other cases)
    const oldCash = cashOf(before.payment_method, before.cod_amount);
    const newCash = cashOf(o.payment_method, cod);
    if (!near(oldCash, newCash) && Number(o.cod_collected) === 1) {
      const [[row]] = await conn.query(
        "SELECT id, amount FROM wallet_transactions WHERE tenant_id = ? AND order_id = ? AND type = 'cod_collected' ORDER BY id LIMIT 1 FOR UPDATE",
        [tenantId, orderId]);
      const was = row ? r2(row.amount) : oldCash;
      const note = ` · changed after delivery: ${was.toFixed(2)} to ${newCash.toFixed(2)}`;
      if (newCash > 0) {
        if (taken) await conn.query('UPDATE orders SET cod_collected_amount = IF(cod_collected_amount IS NULL, NULL, ?) WHERE id = ? AND tenant_id = ?', [newCash, orderId, tenantId]);
        if (row) await conn.query('UPDATE wallet_transactions SET amount = ?, description = CONCAT(COALESCE(description, \'\'), ?) WHERE id = ?', [newCash, note, row.id]);
      } else {
        // No cash any more (a bank transfer, card, prepaid): the order has no cash taken, as if none was recorded
        await conn.query(`UPDATE orders SET cod_collected = 0, cod_collected_at = NULL${taken ? ', cod_collected_amount = NULL' : ''} WHERE id = ? AND tenant_id = ?`,
          [orderId, tenantId]);
        if (row) {
          await conn.query("UPDATE wallet_transactions SET type = 'cod_collected_void', amount = 0, description = CONCAT(COALESCE(description, ''), ?) WHERE id = ?",
            [note, row.id]);
        }
      }
      if (row && ledgerReady) {
        const delta = r2(newCash - was);
        await conn.query('UPDATE wallets SET cod_pending = GREATEST(COALESCE(cod_pending, 0) + ?, 0) WHERE tenant_id = ?', [delta, tenantId]);
        out.cash_delta = delta;
      }
    }

    // The fee invoice (unpaid: the lock refused the others): its fee, discount, VAT, total and lines follow the order
    const [[inv]] = await conn.query(LIVE_INVOICE, [orderId, tenantId]);
    if (inv && (ch.fee || ch.discount || ch.method)) {
      const disc = Math.max(0, r2(o.discount));
      await conn.query('UPDATE invoices SET discount_amount = ?, payment_method = ? WHERE id = ? AND tenant_id = ?',
        [disc, o.payment_method || 'cod', inv.id, tenantId]);
      await conn.query("DELETE FROM invoice_items WHERE invoice_id = ? AND item_type = 'discount'", [inv.id]);
      if (disc > 0) {
        await conn.query(
          "INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total, discount) VALUES (?, 'discount', 'Discount', 1, 0, ?, ?)",
          [inv.id, -disc, disc]);
      }
      await syncInvoiceExtras(tenantId, inv.id, orderId, { totals: true, q: conn });
      const [[after]] = await conn.query('SELECT total_amount FROM invoices WHERE id = ?', [inv.id]);
      out.invoice = { id: inv.id, number: inv.invoice_number, was: r2(inv.total_amount), now: r2(after?.total_amount) };
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  await logAudit({ tenantId, userId, action: 'order.money_after_delivery', entityType: 'order', entityId: orderId,
    oldValue: { payment_method: before.payment_method, delivery_fee: r2(before.delivery_fee), discount: r2(before.discount),
      fee_payer: before.fee_payer || 'sender', cash: cashOf(before.payment_method, before.cod_amount) },
    newValue: { ...intended, ...(out.invoice ? { invoice: out.invoice } : {}), ...(out.cash_delta ? { cash_delta: out.cash_delta } : {}) } });
  return out;
}
