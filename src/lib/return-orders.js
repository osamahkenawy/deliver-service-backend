/**
 * Customer returns that move: a return used to be a status list someone clicked through. It got no
 * driver, never reached Dispatch, moved no money, and its order still read Delivered.
 *
 *  - Schedule pickup creates the return order: a 'return' order from the customer back to the
 *    merchant, Confirmed, so it waits in Dispatch for a driver like any other order. It is priced
 *    by the pricing rules and billed to the merchant (invoice when it gets its driver).
 *  - The return follows that order: picked up when the driver collects it, Received when it is
 *    delivered to the merchant, back to Approved if the pickup order is cancelled.
 *  - Refunded records the refund and who paid it. The merchant refunding the customer is only
 *    recorded. The courier paying the customer cash (a COD order) leaves the wallet balance and is
 *    recovered from the merchant's next payout (lib/merchant-payouts.js).
 * Orders marked Returned (to sender) keep their automatic return (lib/order-lifecycle.js): the
 * courier already holds that parcel, so no pickup order is made for it.
 */
import { query, execute } from './database.js';
import { ensureReturnsTable } from '../routes/returns.js';
import { priceDelivery } from './pricing.js';
import { merchantReturnFee } from './merchant-prices.js';
import { getFinancialConfig, computeOrderFinancials } from './financial.js';
import { uniqueOrderNumber } from './tenant-time.js';
import { dispatchOrderWebhooks, dispatchReturnWebhook } from './webhook-dispatcher.js';
import crypto from 'crypto';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };

export class ReturnError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let columnsReady = null;
/** The return's pickup order and refund (added to returns_requests once) */
export function ensureReturnColumns() {
  if (!columnsReady) {
    columnsReady = (async () => {
      await ensureReturnsTable();
      const have = new Set((await query('SHOW COLUMNS FROM returns_requests')).map(c => c.Field));
      const add = [
        ['return_order_id', 'INT NULL DEFAULT NULL'],
        ['refund_amount', 'DECIMAL(12,2) NULL DEFAULT NULL'],
        ['refund_by', "VARCHAR(20) NULL DEFAULT NULL"],     // 'merchant' | 'courier'
        ['refunded_at', 'DATETIME NULL DEFAULT NULL'],
        ['refunded_by_user', 'INT NULL DEFAULT NULL'],
        ['refund_payout_id', 'INT NULL DEFAULT NULL'],      // the merchant payout that recovered a courier refund
      ];
      for (const [col, def] of add) {
        if (!have.has(col)) await execute(`ALTER TABLE returns_requests ADD COLUMN ${col} ${def}`);
      }
      if (!have.has('return_order_id')) {
        await execute('ALTER TABLE returns_requests ADD INDEX idx_return_order (return_order_id)').catch(() => {});
      }
    })().catch((err) => { columnsReady = null; throw err; });
  }
  return columnsReady;
}


/**
 * Schedule pickup: the return order from the customer to the merchant (once per return; a
 * cancelled one is replaced). Returns { id, order_number, created }.
 */
export async function createReturnPickupOrder({ tenantId, returnId, userId = null, pickupDate = null }) {
  await ensureReturnColumns();
  const [ret] = await query('SELECT * FROM returns_requests WHERE id = ? AND tenant_id = ?', [returnId, tenantId]);
  if (!ret) throw new ReturnError(404, 'NOT_FOUND', 'Return not found');
  if (ret.return_order_id) {
    const [existing] = await query('SELECT id, order_number, status FROM orders WHERE id = ? AND tenant_id = ?', [ret.return_order_id, tenantId]);
    if (existing && existing.status !== 'cancelled') return { id: existing.id, order_number: existing.order_number, created: false };
  }
  const [orig] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [ret.order_id, tenantId]);
  if (!orig) throw new ReturnError(404, 'ORDER_NOT_FOUND', 'The returned order no longer exists');
  const [client] = orig.client_id
    ? await query('SELECT id, full_name, company_name, phone, address_line1, area, city, emirate, latitude, longitude FROM clients WHERE id = ? AND tenant_id = ?', [orig.client_id, tenantId])
    : [null];
  const [tenant] = await query('SELECT name, phone, address, area, city, emirate, company_lat, company_lng FROM tenants WHERE id = ?', [tenantId]);

  // From the customer: the return's pickup address, else where the order was delivered
  const pickupAddress = String(ret.pickup_address || '').trim() || orig.recipient_address;
  const samePlace = !String(ret.pickup_address || '').trim()
    || String(ret.pickup_address).trim().toLowerCase() === String(orig.recipient_address || '').trim().toLowerCase();
  const pickupLat = samePlace ? num(orig.recipient_lat) : null;
  const pickupLng = samePlace ? num(orig.recipient_lng) : null;
  // To the merchant: who sent the order (its sender), else the merchant's or the company's address
  const back = {
    name: orig.sender_name || client?.company_name || client?.full_name || tenant?.name || 'Sender',
    phone: orig.sender_phone || client?.phone || tenant?.phone || '',
    address: orig.sender_address || [client?.address_line1, client?.area, client?.city].filter(Boolean).join(', ')
      || [tenant?.address, tenant?.area, tenant?.city].filter(Boolean).join(', ') || '',
    emirate: client?.emirate || tenant?.emirate || null,
    lat: num(orig.sender_lat) ?? num(client?.latitude) ?? num(tenant?.company_lat),
    lng: num(orig.sender_lng) ?? num(client?.longitude) ?? num(tenant?.company_lng),
  };
  if (!back.address) throw new ReturnError(400, 'NO_RETURN_ADDRESS', 'The order has no sender address to return the parcel to');

  const quote = await priceDelivery(tenantId, {
    client_id: orig.client_id || null, order_type: 'return',
    weight_kg: num(orig.weight_kg), cod_amount: 0, payment_method: 'prepaid',
    pickup_lat: pickupLat, pickup_lng: pickupLng, delivery_lat: back.lat, delivery_lng: back.lng,
  }).catch(() => ({ fee: null, zone_id: null, source: 'none' }));
  // The merchant's own return trip fee (release 1.8c-a, D29) wins over the priced fee
  const ownReturnFee = orig.client_id ? await merchantReturnFee(tenantId, orig.client_id).catch(() => null) : null;
  if (ownReturnFee != null) quote.source = 'merchant';
  const fee = round2(ownReturnFee ?? quote.fee ?? 0);
  let finConfig;
  try { finConfig = await getFinancialConfig(tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0 }; }
  const fin = computeOrderFinancials({ deliveryFee: fee, discount: 0, codAmount: 0, config: finConfig });

  const date = String(pickupDate || ret.pickup_date || '').slice(0, 10);
  const scheduledAt = /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date} 09:00:00` : null;
  const orderNumber = await uniqueOrderNumber(tenantId);
  const token = crypto.randomBytes(6).toString('hex').toUpperCase();
  const retLabel = `RET-${String(ret.id).padStart(4, '0')}`;

  const result = await execute(
    `INSERT INTO orders (tenant_id, order_number, client_id, zone_id, order_type, category,
      sender_name, sender_phone, sender_address, sender_lat, sender_lng,
      recipient_name, recipient_phone, recipient_address, recipient_area, recipient_emirate,
      recipient_lat, recipient_lng, weight_kg, description, special_instructions,
      scheduled_at, payment_method, cod_amount, delivery_fee, discount, total_amount,
      commission_rate, commission_amount, vat_rate, vat_amount, platform_fee, net_payable,
      status, tracking_token, notes)
     VALUES (?, ?, ?, ?, 'return', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepaid', 0, ?, 0, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
    [tenantId, orderNumber, orig.client_id || null, quote.zone_id || null, orig.category || 'parcel',
     orig.recipient_name, orig.recipient_phone, pickupAddress, pickupLat, pickupLng,
     back.name, back.phone, back.address, client?.area || null, back.emirate,
     back.lat, back.lng, num(orig.weight_kg), `Return of ${orig.order_number}`,
     `Collect the return of ${orig.order_number} from the customer (${ret.reason}) and bring it back to the sender.`,
     scheduledAt, fee, fin.totalAmount,
     fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
     token, `${retLabel}: return of ${orig.order_number}`]
  );
  const orderId = result.insertId;
  const barcode = `${token}-1`;
  try {
    await execute(
      `INSERT INTO packages (tenant_id, order_id, barcode, tracking_number, sequence,
        recipient_name, recipient_phone, address, area, emirate, lat, lng, weight_kg, category, description, cod_amount, delivery_fee)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [tenantId, orderId, barcode, barcode, back.name, back.phone, back.address, client?.area || null, back.emirate || 'Dubai',
       back.lat, back.lng, num(orig.weight_kg), orig.category || 'parcel', `Return of ${orig.order_number}`, fee]
    );
    await execute("UPDATE packages SET payment_method = 'prepaid', order_type = 'return', zone_id = ?, stop_seq = 1 WHERE order_id = ?", [quote.zone_id || null, orderId]).catch(() => {});
    await execute('UPDATE orders SET master_tracking = ?, total_packages = 1 WHERE id = ?', [token, orderId]);
  } catch (err) {
    console.error('[Returns] pickup order package:', err.message);
  }
  await execute(
    'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
    [orderId, 'pending', userId, `Return pickup for ${orig.order_number} (${retLabel})`, orderId, 'confirmed', userId, 'Waiting for a driver']
  );
  await execute('UPDATE returns_requests SET return_order_id = ? WHERE id = ? AND tenant_id = ?', [orderId, ret.id, tenantId]);
  dispatchOrderWebhooks({ tenantId, orderId, status: 'confirmed', created: true });
  return { id: orderId, order_number: orderNumber, created: true, fee, fee_source: quote.source };
}

// The return status a pickup order's status means (only ever forward, except a cancelled pickup)
const FROM_ORDER = {
  picked_up: 'picked_up', in_transit: 'picked_up', delivery_assigned: 'picked_up', out_for_delivery: 'picked_up', delivered: 'received', cancelled: 'approved',
};
const RETURN_RANK = { requested: 0, approved: 1, pickup_scheduled: 2, picked_up: 3, received: 4, refunded: 5 };

/**
 * Bring returns in step with their pickup orders (one order, or all of a tenant's open returns).
 * Called when an order is delivered or cancelled, and before returns are read, so a pickup moved
 * by the driver app, Dispatch or the tracking scan shows without each of those knowing about returns.
 */
export async function syncReturnsFromOrders(tenantId, { orderId = null } = {}) {
  await ensureReturnColumns();
  const rows = await query(
    `SELECT r.id, r.status, o.status AS order_status
     FROM returns_requests r JOIN orders o ON o.id = r.return_order_id AND o.tenant_id = r.tenant_id
     WHERE r.tenant_id = ? AND r.status IN ('pickup_scheduled', 'picked_up')${orderId ? ' AND r.return_order_id = ?' : ''}`,
    orderId ? [tenantId, orderId] : [tenantId]
  );
  for (const r of rows) {
    const to = FROM_ORDER[r.order_status];
    if (!to || to === r.status) continue;
    if (to === 'approved') {
      // Pickup cancelled: back to Approved, so Schedule pickup makes a new pickup order
      await execute("UPDATE returns_requests SET status = 'approved', return_order_id = NULL WHERE id = ? AND status = ?", [r.id, r.status]);
      continue;
    }
    if (RETURN_RANK[to] <= RETURN_RANK[r.status]) continue;
    const upd = await execute('UPDATE returns_requests SET status = ? WHERE id = ? AND status = ?', [to, r.id, r.status]);
    if (upd.affectedRows) dispatchReturnWebhook(tenantId, r.id, to === 'received' ? 'return.received' : 'return.picked_up');
  }
}

/**
 * Refunded: amount and who paid the customer. A courier refund needs a cash on delivery order (the
 * cash the courier holds is what it pays back) and can't be more than its COD.
 */
export async function recordReturnRefund({ tenantId, returnId, amount, refundBy, userId = null }) {
  await ensureReturnColumns();
  const value = round2(amount);
  if (!(value > 0) || value > 99999999) throw new ReturnError(400, 'INVALID_AMOUNT', 'Enter the amount refunded to the customer');
  if (!['merchant', 'courier'].includes(refundBy)) throw new ReturnError(400, 'INVALID_REFUND_BY', 'Choose who refunded the customer');
  const [ret] = await query(
    `SELECT r.*, o.order_number AS orig_number, o.payment_method, o.cod_amount, o.client_id
     FROM returns_requests r JOIN orders o ON o.id = r.order_id AND o.tenant_id = r.tenant_id
     WHERE r.id = ? AND r.tenant_id = ?`,
    [returnId, tenantId]
  );
  if (!ret) throw new ReturnError(404, 'NOT_FOUND', 'Return not found');
  if (ret.status !== 'received') throw new ReturnError(400, 'INVALID_TRANSITION', 'A return is refunded once the parcel is back (Received)');
  if (refundBy === 'courier') {
    if (ret.payment_method !== 'cod') throw new ReturnError(400, 'COURIER_REFUND_NOT_COD', 'The courier can only refund cash on delivery orders. The merchant refunds prepaid orders.');
    if (value > round2(ret.cod_amount)) throw new ReturnError(400, 'REFUND_ABOVE_COD', `The courier can refund up to the order's COD (${round2(ret.cod_amount).toFixed(2)})`);
    if (!ret.client_id) throw new ReturnError(400, 'NO_MERCHANT', 'This order has no merchant to recover the refund from');
  }
  const upd = await execute(
    `UPDATE returns_requests SET status = 'refunded', refund_amount = ?, refund_by = ?, refunded_at = NOW(),
       refunded_by_user = ?, resolved_at = NOW()
     WHERE id = ? AND tenant_id = ? AND status = 'received'`,
    [value, refundBy, userId, returnId, tenantId]
  );
  if (!upd.affectedRows) throw new ReturnError(409, 'CHANGED', 'The return changed meanwhile. Reload and try again.');

  if (refundBy === 'courier') {
    // The cash paid to the customer leaves the balance; the merchant's next payout gives it back
    await execute('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
    const [wallet] = await query('SELECT id, balance FROM wallets WHERE tenant_id = ?', [tenantId]);
    const before = round2(wallet?.balance);
    await execute('UPDATE wallets SET balance = COALESCE(balance, 0) - ? WHERE id = ?', [value, wallet.id]);
    await execute(
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_by)
       VALUES (?, ?, 'customer_refund', ?, ?, ?, ?, ?, ?, ?)`,
      [wallet.id, tenantId, value, before, round2(before - value), ret.order_id, `RET-${String(ret.id).padStart(4, '0')}`,
       `Refund paid to the customer for ${ret.orig_number}, recovered from the merchant's next payout`, userId]
    );
  }
  dispatchReturnWebhook(tenantId, ret.id, 'return.refunded');
  return { id: ret.id, refund_amount: value, refund_by: refundBy };
}
