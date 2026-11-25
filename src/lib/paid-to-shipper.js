/**
 * paid-to-shipper.js — the customer paid the shipper directly (owner, Nov 21 2026: "the customer transferred the amount to
 * the shipper"; "if the shipper has no balance, the delivery fee goes on their account as a minus").
 *
 * A delivered cash order where the driver took no cash (orders.cod_collected = 0, no cod_collected ledger row: it sits in
 * Finance › All activity › COD uncollected) can be marked "paid to the shipper". The order then reads like a prepaid order
 * whose shipper pays the delivery fee, the path every money screen already knows:
 *   - payment_method 'prepaid', cod_amount 0 (packages too), no goods price, the shipper pays the fee (fee_payer NULL);
 *     cod_paid_by = 'merchant' keeps how it was paid, and the audit log keeps the cash it had;
 *   - nothing reaches the wallet, the drivers' cash or the hubs (no cash was taken);
 *   - the shipper's next payout takes the order's fee invoice from their other cash (lib/merchant-payouts.js nets the
 *     invoices of delivered non-cash orders); with no cash it waits, and their statement shows the invoice as a minus.
 * Refused: an order that is not a delivered cash order (404), a shipper-less or person sender's order (400 NO_SHIPPER),
 * cash already recorded for it (409 CASH_RECORDED), already in a payout (409 PAID_OUT), or a merchant case paid the
 * shipper for it (409 CASE_CREDIT_PAID). One transaction with the order row locked, so two clicks do it once.
 */
import pool from './database.js';
import { ensureSenderSchema } from './senders.js';
import { ensurePaidByColumn } from './driver-cash.js';
import { codCashReady } from './cod-cash.js';
import { caseLinksReady } from './merchant-case-schema.js';
import { liveCaseCredits } from './case-money.js';

const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

export class PaidToShipperError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

/** Marks a delivered cash order with no cash taken as paid to the shipper. Returns { order_id, order_number, cash, fee_owed } */
export async function markPaidToShipper({ tenantId, orderId, userId = null }) {
  await ensureSenderSchema();   // orders.fee_payer, orders.item_price
  await ensurePaidByColumn();   // orders.cod_paid_by
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[o]] = await conn.query(
      `SELECT id, order_number, client_id, sender_type, payment_method, status, cod_amount, cod_collected, merchant_payout_id,
              fee_payer, item_price, delivery_fee, discount, vat_amount
       FROM orders WHERE id = ? AND tenant_id = ? FOR UPDATE`, [orderId, tenantId]);
    if (!o || o.status !== 'delivered' || o.payment_method !== 'cod') {
      throw new PaidToShipperError(404, 'NOT_FOUND', 'Delivered cash on delivery order not found');
    }
    if (!o.client_id || o.sender_type === 'person') {
      throw new PaidToShipperError(400, 'NO_SHIPPER', `${o.order_number} has no shipper to have been paid`);
    }
    const [[tx]] = await conn.query(
      "SELECT id FROM wallet_transactions WHERE tenant_id = ? AND order_id = ? AND type = 'cod_collected' LIMIT 1", [tenantId, o.id]);
    if (Number(o.cod_collected) !== 0 || tx) {
      throw new PaidToShipperError(409, 'CASH_RECORDED', `Cash is already recorded for ${o.order_number}`);
    }
    if (o.merchant_payout_id != null) throw new PaidToShipperError(409, 'PAID_OUT', `${o.order_number} is already in a payout`);
    if (await caseLinksReady()) {
      const credits = (await liveCaseCredits(tenantId, [o.id], { conn, lock: true })).get(Number(o.id)) || [];
      if (credits.length) {
        throw new PaidToShipperError(409, 'CASE_CREDIT_PAID', `Case ${credits[0].case_number} paid the shipper for ${o.order_number}. Ask an admin.`,
          { case: { number: credits[0].case_number } });
      }
    }
    const cash = r2(o.cod_amount);
    const feeOwed = r2(Math.max(0, r2(o.delivery_fee) - r2(o.discount)) + Math.max(0, r2(o.vat_amount)));
    await conn.query(
      `UPDATE orders SET payment_method = 'prepaid', cod_amount = 0, fee_payer = NULL, item_price = NULL, cod_paid_by = 'merchant'
         ${codCashReady() ? ', cod_collected_amount = NULL' : ''}
       WHERE id = ? AND tenant_id = ?`, [o.id, tenantId]);
    await conn.query("UPDATE packages SET cod_amount = 0, payment_method = 'prepaid' WHERE order_id = ? AND tenant_id = ?", [o.id, tenantId])
      .catch(() => conn.query('UPDATE packages SET cod_amount = 0 WHERE order_id = ? AND tenant_id = ?', [o.id, tenantId]));
    await conn.query(
      `INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, old_value, new_value)
       VALUES (?, ?, 'order.paid_to_shipper', 'order', ?, ?, ?)`,
      [tenantId, userId, o.id,
        JSON.stringify({ payment_method: 'cod', cod_amount: cash, fee_payer: o.fee_payer || null, item_price: o.item_price == null ? null : r2(o.item_price) }),
        JSON.stringify({ payment_method: 'prepaid', cod_amount: 0, cod_paid_by: 'merchant', fee_owed: feeOwed })]);
    await conn.commit();
    return { order_id: Number(o.id), order_number: o.order_number, cash, fee_owed: feeOwed };
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (err?.code === 'ER_LOCK_DEADLOCK' || err?.code === 'ER_LOCK_WAIT_TIMEOUT') {
      throw new PaidToShipperError(409, 'LOCKED', 'Someone changed this just now. Try again.');
    }
    throw err;
  } finally {
    conn.release();
  }
}
