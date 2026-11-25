/**
 * Senders who aren't merchants (release 2.1s-a; SENDERS.md, decisions D85 to D90, approved Nov 11 2026).
 *
 * A person can send a parcel without a merchant account. The order keeps:
 *   sender_type     'person' (merchants' orders leave it empty)
 *   fee_payer       'sender' | 'receiver'  who pays the delivery fee (D86)
 *   fee_paid_via    'counter' (the sender paid at the company's counter when the order was made) |
 *                   'door' (the receiver paid it at the door with the cash collected) |
 *                   'payback' (it came off the cash paid back to the sender, release 2.1s-b)
 *   fee_paid_at, fee_paid_amount   when, and how much (the fee invoice's total)
 *   item_price      what the receiver pays for the item, for the sender (release 2.1s-b); the cash at the door is the
 *                   item price plus the fee when the receiver pays it
 * The fee invoice is paid the moment the fee is taken (D87): at once when it already exists, else when it is made.
 * People are kept in a sender book by phone (D85), apart from merchants, so a repeat sender is found again.
 * Old delivered orders with no merchant get their open fee invoices marked paid once (D90); nothing is deleted.
 * Cash owed back to senders and Pay back (D88, D89) are in lib/sender-paybacks.js (release 2.1s-b); the fee paid to the
 * driver at pickup comes with the driver app (2.1s-c).
 */
import { query, execute } from './database.js';
import { addInvoicePayment } from './invoice-payments.js';
import { getFinancialConfig } from './financial.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
export const FEE_PAYERS = ['sender', 'receiver'];
const OLD_FIX = 'senders-old-no-merchant-invoices-paid';

let ready = null;
const addColumn = (sql) => execute(sql).catch((err) => { if (err.code !== 'ER_DUP_FIELDNAME') throw err; });

/** The order columns and the sender book (once per process) */
export function ensureSenderSchema() {
  ready ||= (async () => {
    await addColumn('ALTER TABLE orders ADD COLUMN sender_type VARCHAR(10) NULL DEFAULT NULL');
    await addColumn('ALTER TABLE orders ADD COLUMN fee_payer VARCHAR(10) NULL DEFAULT NULL');
    await addColumn('ALTER TABLE orders ADD COLUMN fee_paid_via VARCHAR(12) NULL DEFAULT NULL');
    await addColumn('ALTER TABLE orders ADD COLUMN fee_paid_at DATETIME NULL DEFAULT NULL');
    await addColumn('ALTER TABLE orders ADD COLUMN fee_paid_amount DECIMAL(12,2) NULL DEFAULT NULL');
    await addColumn('ALTER TABLE orders ADD COLUMN item_price DECIMAL(12,2) NULL DEFAULT NULL');
    await execute(
      `CREATE TABLE IF NOT EXISTS senders (
         id INT AUTO_INCREMENT PRIMARY KEY,
         tenant_id INT NOT NULL,
         phone VARCHAR(50) NOT NULL,
         phone_tail VARCHAR(8) NOT NULL,
         name VARCHAR(255) NULL,
         address TEXT NULL,
         lat DECIMAL(10,7) NULL,
         lng DECIMAL(10,7) NULL,
         orders INT NOT NULL DEFAULT 0,
         last_order_at DATETIME NULL,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
         UNIQUE KEY uq_sender_phone (tenant_id, phone),
         KEY idx_sender_tail (tenant_id, phone_tail)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })().catch((err) => { ready = null; throw err; });
  return ready;
}

/** The last 8 digits: a number typed the local way (050 210 4433) finds one saved with its code (+971502104433) */
export const phoneTail = (phone) => String(phone || '').replace(/\D/g, '').slice(-8);
const digits = (phone) => String(phone || '').replace(/\D/g, '');

/** A sender of this company found by phone (the best match of the same last 8 digits), or null */
export async function findSender(tenantId, phone) {
  const tail = phoneTail(phone);
  if (tail.length < 7) return null;
  await ensureSenderSchema();
  const rows = await query('SELECT * FROM senders WHERE tenant_id = ? AND phone_tail = ? ORDER BY last_order_at DESC LIMIT 5', [tenantId, tail]);
  if (!rows.length) return null;
  const typed = digits(phone).replace(/^0+/, '');
  const best = rows.find(r => digits(r.phone).endsWith(typed)) || rows[0];
  return { id: best.id, name: best.name, phone: best.phone, address: best.address, lat: best.lat != null ? Number(best.lat) : null,
    lng: best.lng != null ? Number(best.lng) : null, orders: Number(best.orders) || 0, last_order_at: best.last_order_at };
}

/** Keeps the sender in the book (a new one, or the same phone with today's name and address) and counts the order */
export async function saveSender(tenantId, { name, phone, address = null, lat = null, lng = null }) {
  if (!phone || phoneTail(phone).length < 7) return null;
  await ensureSenderSchema();
  const known = await findSender(tenantId, phone);
  if (known) {
    await execute(
      `UPDATE senders SET name = COALESCE(?, name), address = COALESCE(?, address), lat = COALESCE(?, lat), lng = COALESCE(?, lng),
              orders = orders + 1, last_order_at = NOW() WHERE id = ? AND tenant_id = ?`,
      [name || null, address || null, lat ?? null, lng ?? null, known.id, tenantId]);
    return known.id;
  }
  const r = await execute(
    `INSERT INTO senders (tenant_id, phone, phone_tail, name, address, lat, lng, orders, last_order_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
    [tenantId, String(phone).trim(), phoneTail(phone), name || null, address || null, lat ?? null, lng ?? null]);
  return r.insertId;
}

/** The fee as the invoice bills it: the delivery fee less the discount, with VAT when the company charges it */
export async function feeTotal(tenantId, order) {
  const base = Math.max(0, round2(order.delivery_fee) - round2(order.discount));
  let rate = 0;
  try {
    const cfg = await getFinancialConfig(tenantId);
    if (cfg.vatEnabled && order.client_id) {
      const [c] = await query('SELECT tax_exempt FROM clients WHERE id = ? AND tenant_id = ?', [order.client_id, tenantId]);
      rate = c?.tax_exempt === 1 ? 0 : (cfg.vatRate || 0);
    } else if (cfg.vatEnabled) rate = cfg.vatRate || 0;
  } catch { rate = 0; }
  return round2(base + (rate > 0 ? Math.round(base * (rate / 100) * 100) / 100 : 0));
}

/** Pays an open fee invoice of the order in full (D87): the fee was taken at the counter or at the door */
async function payFeeInvoice(tenantId, orderId, via, userId) {
  const [inv] = await query(
    `SELECT id, total_amount, COALESCE(amount_paid, 0) AS paid FROM invoices
     WHERE tenant_id = ? AND order_id = ? AND COALESCE(invoice_type, 'invoice') = 'invoice' AND status NOT IN ('void', 'cancelled', 'draft')
     ORDER BY id DESC LIMIT 1`, [tenantId, orderId]);
  if (!inv) return null;
  const left = round2(round2(inv.total_amount) - round2(inv.paid));
  if (left <= 0.004) return inv.id;
  await execute(
    `UPDATE invoices SET amount_paid = total_amount, status = 'paid', paid_at = COALESCE(paid_at, NOW()), payment_method = ?
     WHERE id = ? AND tenant_id = ?`, [`fee_${via}`, inv.id, tenantId]);
  await addInvoicePayment(null, { tenantId, invoiceId: inv.id, source: 'payment', amount: left, method: `fee_${via}`, userId,
    notes: via === 'counter' ? 'Delivery fee paid by the sender at the counter'
      : via === 'payback' ? 'Delivery fee taken from the cash paid back to the sender' : 'Delivery fee paid by the receiver at the door' });
  return inv.id;
}

/** The fee is taken now (D87): recorded on the order once, and its invoice paid if it exists already */
export async function markFeePaid(tenantId, orderId, via, userId = null) {
  if (!['counter', 'door', 'payback'].includes(via)) throw new Error(`Unknown way the fee was paid: ${via}`);
  await ensureSenderSchema();
  const [o] = await query('SELECT id, client_id, delivery_fee, discount, fee_paid_at FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
  if (!o) return null;
  if (!o.fee_paid_at) {
    const amount = await feeTotal(tenantId, o);
    await execute('UPDATE orders SET fee_paid_via = ?, fee_paid_at = NOW(), fee_paid_amount = ? WHERE id = ? AND tenant_id = ? AND fee_paid_at IS NULL',
      [via, amount, orderId, tenantId]);
  }
  await payFeeInvoice(tenantId, orderId, via, userId);
  return true;
}

/** A new fee invoice for an order whose fee was taken already is paid at once (called by createInvoiceFromOrder) */
export async function payNewInvoiceIfFeeTaken(tenantId, orderId, userId = null) {
  try {
    await ensureSenderSchema();
    const [o] = await query('SELECT fee_paid_at, fee_paid_via FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
    if (o?.fee_paid_at) await payFeeInvoice(tenantId, orderId, o.fee_paid_via || 'counter', userId);
  } catch (err) { console.error('[Senders] new invoice paid:', err.message); }
}

/** Delivered with the cash taken: a person's order whose receiver pays the fee has its fee paid at the door (D86, D87) */
export async function feePaidAtTheDoor(tenantId, orderId, { codCollected, userId = null } = {}) {
  if (codCollected === false) return false;
  try {
    await ensureSenderSchema();
    const [o] = await query('SELECT sender_type, fee_payer, payment_method, fee_paid_at FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
    if (!o || o.sender_type !== 'person' || o.fee_payer !== 'receiver' || o.payment_method !== 'cod' || o.fee_paid_at) return false;
    await markFeePaid(tenantId, orderId, 'door', userId);
    return true;
  } catch (err) { console.error('[Senders] fee at the door:', err.message); return false; }
}

/**
 * D90, once: delivered orders with no merchant made before this release have open fee invoices nobody will pay
 * (the fee was paid in cash). Each is marked paid ("paid in cash, before senders") with a dated payment line.
 * Nothing is deleted; orders not delivered keep their invoices as they are.
 */
export async function markOldNoMerchantInvoicesPaid() {
  await ensureSenderSchema();
  await execute(`CREATE TABLE IF NOT EXISTS app_migrations (name VARCHAR(100) PRIMARY KEY, ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [done] = await query('SELECT name FROM app_migrations WHERE name = ?', [OLD_FIX]);
  if (done) return 0;
  const open = await query(
    `SELECT i.id, i.tenant_id, i.total_amount, COALESCE(i.amount_paid, 0) AS paid
     FROM invoices i JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     WHERE i.client_id IS NULL AND o.client_id IS NULL AND o.status = 'delivered'
       AND COALESCE(i.invoice_type, 'invoice') = 'invoice' AND i.status IN ('sent', 'partially_paid', 'overdue')
       AND i.total_amount - COALESCE(i.amount_paid, 0) > 0.004`);
  for (const inv of open) {
    const left = round2(round2(inv.total_amount) - round2(inv.paid));
    await execute(
      `UPDATE invoices SET amount_paid = total_amount, status = 'paid', paid_at = COALESCE(paid_at, NOW()), payment_method = 'cash_before_senders'
       WHERE id = ? AND tenant_id = ?`, [inv.id, inv.tenant_id]);
    await addInvoicePayment(null, { tenantId: inv.tenant_id, invoiceId: inv.id, source: 'payment', amount: left, method: 'cash_before_senders',
      notes: 'Paid in cash before senders were recorded (one time, release 2.1s-a)' });
  }
  await execute('INSERT IGNORE INTO app_migrations (name) VALUES (?)', [OLD_FIX]);
  console.log(`[Senders] ${open.length} fee invoices of delivered orders with no merchant marked paid (cash, before senders)`);
  return open.length;
}
