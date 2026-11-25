/**
 * balance-pay.js: an invoice paid from the shipper's balance (Velora, Nov 19 2026: "Mark an invoice paid from the
 * merchant's available balance, cash or bank transfer").
 *
 * The shipper's balance is what the next payout would pay them now (lib/merchant-payouts.js merchantBalances: payable,
 * the COD received for them plus credit and balances owed to them, less the fees, refunds and debts a payout takes).
 * Paying an invoice from it:
 *  - pays the invoice (a period invoice: its lines oldest first; an order invoice: itself) with invoice_payments rows of
 *    source 'balance', method 'balance', like any payment: the invoice shows paid, reminders stop;
 *  - leaves what the shipper now owes for it as a merchant_adjustments row of kind 'balance_pay' (amount < 0, notes =
 *    the invoice number), which the next payout takes from their cash like any debt (each whole, oldest first);
 *  - the statement shows both (the payment, then "Taken from the balance"), so the shipper's balance stays right; the
 *    payout names it "Invoice paid from the balance";
 *  - Zoho Books: the payment is a customer payment into the COD clearing account, like fees taken from COD at a payout
 *    (books-sync.js), and the payout that takes the debt empties it (books-cash.js).
 * Never more than the balance: an invoice the next payout would cover anyway can always be paid from it.
 */
import { query } from './database.js';
import { merchantBalances, nextPayoutCover } from './merchant-payouts.js';

export const BALANCE_METHOD = 'balance';
export const BALANCE_KIND = 'balance_pay';
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

export class BalancePayError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/**
 * What a shipper can pay these invoices (ids of invoice rows: an order invoice, or a period invoice's lines) with from
 * their balance now: what the next payout would pay them, plus what it would take for these invoices anyway.
 */
export async function balanceRoom(tenantId, clientId, invoiceIds = []) {
  if (!clientId) return 0;
  const [b] = await merchantBalances(tenantId, clientId);
  if (!b) return 0;
  const ids = new Set(invoiceIds.map(Number));
  let covered = 0;
  if (ids.size && round2(b.fees_settled) > 0) {
    const cover = await nextPayoutCover(tenantId, clientId);
    for (const [id, amount] of cover) if (ids.has(Number(id))) covered = round2(covered + round2(amount));
  }
  return round2(Math.max(0, round2(b.payable) + covered));
}

/**
 * In the payment's transaction, before anything is written: one balance payment at a time per shipper (their row),
 * then the room, read after the lock. Throws NO_BALANCE when the amount is more than the room.
 */
export async function checkBalance(conn, { tenantId, clientId, invoiceIds, amount }) {
  if (!clientId) throw new BalancePayError(400, 'NO_SHIPPER', 'This invoice has no shipper to take it from');
  await conn.query('SELECT id FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [clientId, tenantId]);
  const room = await balanceRoom(tenantId, clientId, invoiceIds);
  if (round2(amount) > room + 0.004) {
    throw new BalancePayError(400, 'NO_BALANCE', room > 0.004
      ? `Only ${room.toFixed(2)} is in the shipper's balance` : 'The shipper has no balance to pay it from');
  }
  return room;
}

/** The debt a balance payment leaves (in its transaction): the next payout takes it from the shipper's cash */
export async function addBalanceDebt(conn, { tenantId, clientId, amount, number, userId = null }) {
  const [r] = await conn.query(
    `INSERT INTO merchant_adjustments (tenant_id, client_id, kind, amount, happened_at, notes, created_by)
     VALUES (?, ?, ?, ?, NOW(), ?, ?)`, [tenantId, clientId, BALANCE_KIND, -round2(amount), String(number || '').slice(0, 500), userId]);
  return r?.insertId || null;
}

/** The balance payments a payout took (its merchant_adjustments of kind balance_pay), as a positive amount */
export async function balancePaidIn(tenantId, payoutId) {
  const [r] = await query(
    "SELECT COALESCE(SUM(-amount), 0) AS b FROM merchant_adjustments WHERE tenant_id = ? AND payout_id = ? AND kind = 'balance_pay' AND voided_at IS NULL",
    [tenantId, payoutId]).catch(() => []);
  return round2(r?.b);
}
