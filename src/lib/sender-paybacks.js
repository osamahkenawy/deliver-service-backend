/**
 * Cash owed back to senders who aren't merchants, and Pay back (release 2.1s-b; SENDERS.md D88, D89;
 * Figma S3 329:11063 and S2 329:10707).
 *
 * A person's order (orders.sender_type = 'person', release 2.1s-a) with cash to collect at the door holds the item
 * price for the sender. Once the cash is collected it is owed to the sender:
 *   with the driver  delivered, the driver took the cash and hasn't handed it in yet (cod_collected = 1)
 *   ready            handed in (cod_collected = 2): it can be paid back
 * What is paid back: the cash taken at the door (lib/cod-cash.js codCashSql) less the delivery fee when it comes out of it:
 *   the receiver pays the fee: the fee in the cash (the cash planned less the item price) comes out first, so when the
 *     receiver paid less the sender gets less ("the receiver didn't pay it, taken from the sender's cash");
 *   the sender pays the fee and hasn't yet: the fee invoice's total comes out, and the invoice is paid at Pay back (D87);
 *   the sender paid it already (at the counter): nothing comes out.
 * Pay back (admins) records one payback for one order, or several of one sender: in cash at a hub (it leaves the cash box,
 * lib/cash-box.js) or by bank transfer (it never touches the box). Either way it leaves the wallet balance as a
 * 'sender_payback' entry, as a merchant payout does. The receipt goes on WhatsApp from the dashboard (a link with the
 * message written). Orders are marked (orders.sender_payback_id) so nothing is paid back twice.
 * Orders made before senders were recorded (sender_type empty) are never owed: their cash was handled outside (D90).
 */
import pool, { query, execute } from './database.js';
import { codCashSql, ensureCodCollectedAmountColumn } from './cod-cash.js';
import { ensureSenderSchema, feeTotal, markFeePaid, phoneTail } from './senders.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
export const PAYBACK_METHODS = ['cash', 'bank_transfer'];
export const paybackNumber = (id) => `SPAY-${id}`;
const MAX_ORDERS = 50;

export class SenderPaybackError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let ready = null;
/** The paybacks table and orders.sender_payback_id (once per process, again on first use if that failed) */
export function ensureSenderPaybackSchema() {
  ready ||= (async () => {
    await ensureSenderSchema();
    await ensureCodCollectedAmountColumn();
    await execute(
      `CREATE TABLE IF NOT EXISTS sender_paybacks (
         id           INT AUTO_INCREMENT PRIMARY KEY,
         tenant_id    INT NOT NULL,
         sender_id    INT NULL,
         sender_name  VARCHAR(255) NULL,
         sender_phone VARCHAR(50) NULL,
         order_ids    JSON,
         order_cash   JSON,
         cash_total   DECIMAL(12,2) NOT NULL DEFAULT 0,
         fees_applied DECIMAL(12,2) NOT NULL DEFAULT 0,
         amount       DECIMAL(12,2) NOT NULL DEFAULT 0,
         method       VARCHAR(20) NOT NULL,
         reference    VARCHAR(100) NULL,
         notes        VARCHAR(500) NULL,
         created_by   INT NULL,
         created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         INDEX idx_spb_tenant (tenant_id, created_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await execute('ALTER TABLE orders ADD COLUMN sender_payback_id INT NULL DEFAULT NULL')
      .catch((err) => { if (err.code !== 'ER_DUP_FIELDNAME') throw err; });
  })().catch((err) => { ready = null; throw err; });
  return ready;
}

// Delivered person orders whose cash was taken and not paid back yet (params: tenant)
const OWED = `o.tenant_id = ? AND o.sender_type = 'person' AND o.status = 'delivered' AND o.payment_method = 'cod'
  AND o.cod_amount > 0 AND o.cod_collected >= 1 AND o.sender_payback_id IS NULL`;
const COLUMNS = () => `o.id, o.order_number, o.client_id, o.sender_name, o.sender_phone, o.fee_payer, o.fee_paid_via, o.fee_paid_at,
  o.fee_paid_amount, o.item_price, o.cod_amount, o.delivery_fee, o.discount, o.cod_collected, ${codCashSql('o')} AS cash, o.delivered_at`;

/** One order's money for the sender: the item price, the fee and whether it comes out of the cash, what is paid back */
async function lineOf(tenantId, o) {
  const cod = round2(o.cod_amount);
  const cash = round2(o.cash);
  const receiverPays = o.fee_payer === 'receiver';
  const feeInCash = Math.max(0, round2(o.delivery_fee) - round2(o.discount)); // what the sheet added for the receiver
  let item = o.item_price != null ? round2(o.item_price) : receiverPays ? Math.max(0, round2(cod - feeInCash)) : cod;
  item = Math.min(item, cod);
  let fee;
  if (receiverPays) {
    const amount = round2(cod - item);
    fee = { payer: 'receiver', state: cash + 0.004 >= cod ? 'door' : 'receiver_short', amount, from_cash: amount };
  } else if (o.fee_paid_at) {
    fee = { payer: 'sender', state: o.fee_paid_via || 'counter', amount: round2(o.fee_paid_amount), from_cash: 0 };
  } else {
    const amount = await feeTotal(tenantId, o);
    fee = { payer: 'sender', state: 'not_paid', amount, from_cash: amount };
  }
  return {
    order_id: o.id, order_number: o.order_number, delivered_at: o.delivered_at,
    sender: { name: o.sender_name || null, phone: o.sender_phone || null },
    item_price: item, cash, cod_amount: cod, fee,
    to_pay_back: Math.max(0, round2(cash - fee.from_cash)),
    status: Number(o.cod_collected) >= 2 ? 'ready' : 'with_driver',
  };
}

/** The sender book's entries for these phones, by the last 8 digits: { tail: { id, orders } } */
async function bookOf(tenantId, phones) {
  const tails = [...new Set(phones.map(phoneTail).filter(t => t.length >= 7))];
  if (!tails.length) return new Map();
  const rows = await query('SELECT id, phone_tail, orders FROM senders WHERE tenant_id = ? AND phone_tail IN (?) ORDER BY orders DESC', [tenantId, tails]);
  const map = new Map();
  for (const r of rows) if (!map.has(r.phone_tail)) map.set(r.phone_tail, { id: r.id, orders: Number(r.orders) || 0 });
  return map;
}

/**
 * Everything owed to senders now: one row per order (ready ones first, then still with drivers; newest first in each)
 * and the totals for Merchant payouts' Senders part and the Overview's senders line.
 */
export async function sendersOwed(tenantId) {
  await ensureSenderPaybackSchema();
  const orders = await query(`SELECT ${COLUMNS()} FROM orders o WHERE ${OWED} ORDER BY o.delivered_at DESC, o.id DESC LIMIT 500`, [tenantId]);
  const book = await bookOf(tenantId, orders.map(o => o.sender_phone));
  const rows = [];
  for (const o of orders) {
    const line = await lineOf(tenantId, o);
    const known = book.get(phoneTail(o.sender_phone));
    line.sender.id = known?.id || null;
    line.sender.orders = known?.orders || 0;
    rows.push(line);
  }
  rows.sort((a, b) => (a.status === b.status ? 0 : a.status === 'ready' ? -1 : 1));
  const sum = (xs) => round2(xs.reduce((s, r) => s + r.to_pay_back, 0));
  const senders = (xs) => new Set(xs.map(r => phoneTail(r.sender.phone) || `#${r.order_id}`)).size;
  const readyRows = rows.filter(r => r.status === 'ready');
  const driverRows = rows.filter(r => r.status === 'with_driver');
  return {
    rows,
    summary: {
      total: sum(rows), orders: rows.length, senders: senders(rows),
      ready: sum(readyRows), ready_orders: readyRows.length, ready_senders: senders(readyRows),
      with_drivers: sum(driverRows), with_driver_orders: driverRows.length,
    },
  };
}

/**
 * Pays a sender back (admins): one order, or several orders of the same sender, handed in and not paid back yet.
 * method 'cash' (at a hub: out of the cash box) or 'bank_transfer'. Records it; the cash or transfer itself is the
 * company's. A fee the sender still owed comes off and its invoice is paid.
 */
export async function payBackSender({ tenantId, orderIds, method, reference = null, notes = null, userId = null }) {
  if (!PAYBACK_METHODS.includes(method)) throw new SenderPaybackError(400, 'BAD_METHOD', 'Choose cash at a hub or bank transfer');
  const ids = [...new Set((Array.isArray(orderIds) ? orderIds : [orderIds]).map(v => parseInt(v, 10)).filter(Number.isInteger))];
  if (!ids.length || ids.length > MAX_ORDERS) throw new SenderPaybackError(400, 'BAD_ORDERS', 'Choose the orders to pay back');
  await ensureSenderPaybackSchema();
  const conn = await pool.getConnection();
  let result;
  const feesToMark = [];
  try {
    await conn.beginTransaction();
    const [orders] = await conn.query(
      `SELECT ${COLUMNS()} FROM orders o WHERE ${OWED} AND o.cod_collected >= 2 AND o.id IN (?) ORDER BY o.delivered_at, o.id FOR UPDATE`,
      [tenantId, ids]);
    if (!orders.length) throw new SenderPaybackError(400, 'NOTHING_READY', 'Nothing to pay back: the cash isn’t handed in yet, or it was paid back already');
    const tails = new Set(orders.map(o => phoneTail(o.sender_phone)));
    if (tails.size > 1) throw new SenderPaybackError(400, 'ONE_SENDER', 'Pay back one sender at a time');
    const lines = [];
    for (const o of orders) lines.push(await lineOf(tenantId, o));
    const cashTotal = round2(lines.reduce((s, l) => s + l.cash, 0));
    const feesApplied = round2(lines.reduce((s, l) => s + (l.cash - l.to_pay_back), 0));
    const amount = round2(lines.reduce((s, l) => s + l.to_pay_back, 0));
    const first = orders[orders.length - 1]; // the newest name and phone
    const book = await bookOf(tenantId, [first.sender_phone]);
    const senderId = book.get(phoneTail(first.sender_phone))?.id || null;
    const orderCash = Object.fromEntries(lines.map(l => [String(l.order_id), l.to_pay_back]));

    const [ins] = await conn.query(
      `INSERT INTO sender_paybacks (tenant_id, sender_id, sender_name, sender_phone, order_ids, order_cash, cash_total, fees_applied, amount, method, reference, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tenantId, senderId, first.sender_name || null, first.sender_phone || null, JSON.stringify(lines.map(l => l.order_id)), JSON.stringify(orderCash),
       cashTotal, feesApplied, amount, method, reference ? String(reference).trim().slice(0, 100) || null : null,
       notes ? String(notes).trim().slice(0, 500) || null : null, userId]);
    const id = ins.insertId;
    await conn.query('UPDATE orders SET sender_payback_id = ? WHERE tenant_id = ? AND id IN (?)', [id, tenantId, lines.map(l => l.order_id)]);

    // Wallet: the cash paid back leaves the balance, as a merchant payout does
    if (amount > 0) {
      await conn.query('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
      const [[wallet]] = await conn.query('SELECT id, balance FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
      const before = round2(wallet.balance);
      const after = round2(before - amount);
      await conn.query('UPDATE wallets SET balance = ? WHERE id = ?', [after, wallet.id]);
      await conn.query(
        `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by, earning_type)
         VALUES (?, ?, 'sender_payback', ?, ?, ?, ?, ?, ?, 'payout')`,
        [wallet.id, tenantId, amount, before, after, paybackNumber(id),
         `Paid back to ${first.sender_name || first.sender_phone || 'a sender'}: ${lines.map(l => l.order_number).join(', ')}`
           + (feesApplied > 0 ? `, less delivery fees ${feesApplied.toFixed(2)}` : ''), userId]);
    }
    await conn.commit();
    for (const l of lines) if (l.fee.state === 'not_paid' && l.fee.amount > 0) feesToMark.push(l.order_id);
    result = {
      id, number: paybackNumber(id), amount, cash_total: cashTotal, fees_applied: feesApplied, method,
      reference: reference ? String(reference).trim().slice(0, 100) || null : null,
      sender: { id: senderId, name: first.sender_name || null, phone: first.sender_phone || null },
      orders: lines.map(l => ({ order_id: l.order_id, order_number: l.order_number, item_price: l.item_price, fee_from_cash: l.fee.from_cash, paid_back: l.to_pay_back })),
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  // The fee the sender still owed came off the cash: its invoice is paid now (D87)
  for (const orderId of feesToMark) {
    await markFeePaid(tenantId, orderId, 'payback', userId).catch(err => console.error('[Senders] fee at pay back:', err.message));
  }
  return result;
}
