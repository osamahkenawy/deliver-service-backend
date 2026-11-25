/**
 * order-lifecycle.js — what follows an order when its status moves.
 *
 * Every path that marks an order delivered (dashboard status change, driver app, multi-stop,
 * package scans, warehouse scans) calls onOrderDelivered(), so the invoice, the driver's
 * earning, the COD ledger and the order's packages and stops follow the order the same way
 * whichever screen or device moved it. Before this each path did its own subset: an order
 * delivered from the dashboard kept its packages at "Created" and its stop at "pending", and
 * no delivery wrote the wallet ledger at all.
 *
 * Every step is idempotent (a repeat call changes nothing) and none of them throws: the order
 * has already moved and the caller's response must not fail here.
 */
import { query, execute } from './database.js';
import { recordDriverEarning, recordPickupEarning } from './financial.js';
import { createInvoiceFromOrder, backfillInvoiceDueDates, applyFailedDeliveryBilling } from '../routes/invoices.js';
import { ensureReturnsTable } from '../routes/returns.js';
import { dispatchReturnWebhook, dispatchOrderWebhooks } from './webhook-dispatcher.js';
import { syncReturnsFromOrders } from './return-orders.js';
import { generateAWB } from './awb.js';
import { tellDriver, tellDispatchers, afterDeliveryDriverChange } from './pickup-assignment.js';
import { statusOnDeliveryUnassign } from './order-status.js';
import { codCashSql } from './cod-cash.js';
import { feePaidAtTheDoor } from './senders.js';
import { tellCashLimitCrossed } from './cash-limit.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

/* ── Packages ──────────────────────────────────────────────────────
   An order status moves the order's packages that are still behind it; packages further
   along or finished (delivered, failed, returned, cancelled) keep their own status. */
const PACKAGE_FROM = {
  assigned:   ['created', 'warehouse_in'],
  picked_up:  ['created', 'warehouse_in', 'assigned'],
  in_transit: ['created', 'warehouse_in', 'assigned', 'picked_up', 'out_for_delivery'],
  out_for_delivery: ['created', 'warehouse_in', 'assigned', 'picked_up', 'in_transit'],
  delivered:  ['created', 'warehouse_in', 'assigned', 'picked_up', 'in_transit', 'out_for_delivery'],
  failed:     ['created', 'warehouse_in', 'assigned', 'picked_up', 'in_transit', 'out_for_delivery'],
  returned:   ['created', 'warehouse_in', 'assigned', 'picked_up', 'in_transit', 'out_for_delivery', 'failed'],
  cancelled:  ['created', 'warehouse_in', 'assigned'],
};
const PACKAGE_STAMPS = {
  picked_up:  'picked_up_at = COALESCE(picked_up_at, NOW())',
  in_transit: 'in_transit_at = COALESCE(in_transit_at, NOW()), picked_up_at = COALESCE(picked_up_at, NOW())',
  out_for_delivery: 'in_transit_at = COALESCE(in_transit_at, NOW()), picked_up_at = COALESCE(picked_up_at, NOW())',
  delivered:  'delivered_at = COALESCE(delivered_at, NOW())',
  failed:     'failed_at = COALESCE(failed_at, NOW())',
  returned:   'returned_at = COALESCE(returned_at, NOW())',
};

/** Keep orders.total_packages / delivered_packages ("0/1 delivered") in step with the packages */
export async function syncOrderPackageCounts(orderId) {
  try {
    await execute(
      `UPDATE orders o SET
         o.total_packages = (SELECT COUNT(*) FROM packages p WHERE p.order_id = o.id),
         o.delivered_packages = (SELECT COUNT(*) FROM packages p WHERE p.order_id = o.id AND p.status = 'delivered')
       WHERE o.id = ?`,
      [orderId]
    );
  } catch (err) {
    console.error(`[OrderLifecycle] package counts for order ${orderId}:`, err.message);
  }
}

/** Move the order's packages to `toStatus`, one package_status_logs row each. Returns how many moved. */
export async function cascadeOrderPackages(orderId, tenantId, toStatus, { changedBy = null, note = null, lat = null, lng = null } = {}) {
  const from = PACKAGE_FROM[toStatus];
  if (!from) return 0;
  try {
    const inList = from.map(() => '?').join(', ');
    const stamp = PACKAGE_STAMPS[toStatus] ? `, ${PACKAGE_STAMPS[toStatus]}` : '';
    const pkgs = await query(
      `SELECT id FROM packages WHERE order_id = ? AND tenant_id = ? AND status IN (${inList})`,
      [orderId, tenantId, ...from]
    );
    let moved = 0;
    for (const pkg of pkgs) {
      // Status re-checked so a package changed since the SELECT is not overwritten
      const result = await execute(
        `UPDATE packages SET status = ?${stamp} WHERE id = ? AND tenant_id = ? AND status IN (${inList})`,
        [toStatus, pkg.id, tenantId, ...from]
      );
      if (!result.affectedRows) continue;
      moved++;
      await execute(
        `INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note, lat, lng)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [pkg.id, orderId, tenantId, toStatus, changedBy, note, lat, lng]
      ).catch(e => console.error('[OrderLifecycle] package status log:', e.message));
    }
    if (moved) await syncOrderPackageCounts(orderId);
    return moved;
  } catch (err) {
    console.error(`[OrderLifecycle] packages of order ${orderId} to ${toStatus}:`, err.message);
    return 0;
  }
}

/** A delivered order's open stops are completed (the dashboard's "Delivered" left them "pending") */
async function completeOpenStops(orderId, tenantId) {
  try {
    const done = await execute(
      `UPDATE order_stops SET status = 'completed', completed_at = COALESCE(completed_at, NOW())
       WHERE order_id = ? AND tenant_id = ? AND status IN ('pending', 'arrived')`,
      [orderId, tenantId]
    );
    if (done.affectedRows) {
      await execute(
        `UPDATE orders o SET o.completed_stops = (SELECT COUNT(*) FROM order_stops s WHERE s.order_id = o.id AND s.status = 'completed')
         WHERE o.id = ?`,
        [orderId]
      ).catch(() => {});
    }
  } catch (err) {
    console.error(`[OrderLifecycle] stops of order ${orderId}:`, err.message);
  }
}

/* ── Wallet ledger ─────────────────────────────────────────────────
   COD pending = cash on delivery the drivers have collected and not yet handed in.
   Delivery → cod_collected (+COD pending); driver settlement → cod_settled (COD pending → balance). */
export async function ensureWallet(tenantId) {
  let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [tenantId]);
  if (!wallet) {
    await execute('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
    [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [tenantId]);
  }
  return wallet;
}

/**
 * Ledger entry for the cash a driver collected on a delivered COD order: what they said they took
 * (orders.cod_collected_amount, lib/cod-cash.js), else the planned cod_amount. Returns the amount, or null.
 */
export async function postCodCollected({ tenantId, orderId, userId = null }) {
  try {
    const [order] = await query(
      `SELECT o.id, o.order_number, o.payment_method, ${codCashSql('o')} AS cash, o.cod_collected FROM orders o WHERE o.id = ? AND o.tenant_id = ?`,
      [orderId, tenantId]
    );
    const amount = round2(order?.cash);
    if (!order || order.payment_method !== 'cod' || !(Number(order.cod_collected) >= 1) || amount <= 0) return null;

    const [already] = await query(
      "SELECT id FROM wallet_transactions WHERE tenant_id = ? AND order_id = ? AND type = 'cod_collected' LIMIT 1",
      [tenantId, orderId]
    );
    if (already) return null;

    const wallet = await ensureWallet(tenantId);
    if (!wallet) return null;
    await execute('UPDATE wallets SET cod_pending = COALESCE(cod_pending, 0) + ? WHERE id = ?', [amount, wallet.id]);
    await execute(
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_by)
       VALUES (?, ?, 'cod_collected', ?, ?, ?, ?, ?, ?, ?)`,
      [wallet.id, tenantId, amount, wallet.balance || 0, wallet.balance || 0, orderId,
       `COD-${order.order_number}`, `COD collected for ${order.order_number}`, userId]
    );
    return amount;
  } catch (err) {
    console.error(`[OrderLifecycle] COD ledger for order ${orderId}:`, err.message);
    return null;
  }
}

/**
 * Cash a driver handed in (COD Reconciliation › Settle): each order's collected COD moves from
 * COD pending into the available balance. Only orders the ledger holds as COD pending move (older
 * orders delivered before the ledger was written have no entry to move), never more than COD
 * pending holds (Wallet › Settle COD may already have moved it by hand).
 */
export async function postCodSettled({ tenantId, orderIds, reference = null, userId = null }) {
  if (!Array.isArray(orderIds) || !orderIds.length) return 0;
  try {
    const rows = await query(
      `SELECT c.order_id, c.amount, o.order_number
       FROM wallet_transactions c
       JOIN orders o ON o.id = c.order_id
       WHERE c.tenant_id = ? AND c.type = 'cod_collected' AND c.order_id IN (?)
         -- not handed in yet, or handed in and then sent back by a rejected settlement
         AND (SELECT COUNT(*) FROM wallet_transactions s
              WHERE s.tenant_id = c.tenant_id AND s.order_id = c.order_id AND s.type = 'cod_settled')
          <= (SELECT COUNT(*) FROM wallet_transactions u
              WHERE u.tenant_id = c.tenant_id AND u.order_id = c.order_id AND u.type = 'cod_unsettled')`,
      [tenantId, orderIds]
    );
    if (!rows.length) return 0;

    const wallet = await ensureWallet(tenantId);
    if (!wallet) return 0;
    let pending = round2(wallet.cod_pending);
    let balance = round2(wallet.balance);
    let moved = 0;
    for (const r of rows) {
      // Capped by COD pending, so cash an earlier amount-only settle already moved into the balance
      // isn't counted twice. Such an order still gets its row (0.00), so every hand-in shows in the
      // ledger and the order isn't settled again later.
      const amount = Math.max(0, Math.min(round2(r.amount), pending));
      await execute(
        `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_by)
         VALUES (?, ?, 'cod_settled', ?, ?, ?, ?, ?, ?, ?)`,
        [wallet.id, tenantId, amount, balance, round2(balance + amount), r.order_id,
         reference, amount > 0 ? `COD handed in for ${r.order_number}` : `COD handed in for ${r.order_number} (already in the balance)`, userId]
      );
      pending = round2(pending - amount);
      balance = round2(balance + amount);
      moved = round2(moved + amount);
    }
    if (moved > 0) {
      await execute(
        'UPDATE wallets SET balance = COALESCE(balance, 0) + ?, cod_pending = GREATEST(0, COALESCE(cod_pending, 0) - ?) WHERE id = ?',
        [moved, moved, wallet.id]
      );
    }
    return moved;
  } catch (err) {
    console.error('[OrderLifecycle] COD settlement ledger:', err.message);
    return 0;
  }
}

/** A rejected settlement (COD Reconciliation › Settlements › Reject): its cash goes back to COD pending */
export async function postCodUnsettled({ tenantId, reference, userId = null }) {
  if (!reference) return 0;
  try {
    const rows = await query(
      `SELECT s.order_id, s.amount, o.order_number
       FROM wallet_transactions s
       LEFT JOIN orders o ON o.id = s.order_id
       WHERE s.tenant_id = ? AND s.type = 'cod_settled' AND s.reference = ?
         AND NOT EXISTS (SELECT 1 FROM wallet_transactions u
                         WHERE u.tenant_id = s.tenant_id AND u.type = 'cod_unsettled' AND u.reference = s.reference AND u.order_id <=> s.order_id)`,
      [tenantId, reference]
    );
    if (!rows.length) return 0;
    const wallet = await ensureWallet(tenantId);
    if (!wallet) return 0;
    let balance = round2(wallet.balance);
    let moved = 0;
    for (const r of rows) {
      const amount = round2(r.amount);
      await execute(
        `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_by)
         VALUES (?, ?, 'cod_unsettled', ?, ?, ?, ?, ?, ?, ?)`,
        [wallet.id, tenantId, amount, balance, round2(balance - amount), r.order_id, reference,
         `Settlement rejected: COD for ${r.order_number || 'order'} back to pending`, userId]
      );
      balance = round2(balance - amount);
      moved = round2(moved + amount);
    }
    await execute(
      'UPDATE wallets SET balance = COALESCE(balance, 0) - ?, cod_pending = COALESCE(cod_pending, 0) + ? WHERE id = ?',
      [moved, moved, wallet.id]
    );
    return moved;
  } catch (err) {
    console.error('[OrderLifecycle] COD settlement reversal:', err.message);
    return 0;
  }
}

/**
 * Everything a delivery sets off, for whichever path delivered the order.
 *
 * @param {object} p
 * @param {number} p.tenantId
 * @param {number} p.orderId
 * @param {number} [p.userId]        who delivered it (dashboard user or the driver's user)
 * @param {boolean} [p.codCollected] false when the driver says the cash was NOT collected;
 *                                   otherwise a COD order counts as collected (as before)
 */
export async function onOrderDelivered({ tenantId, orderId, userId = null, codCollected } = {}) {
  let order;
  try {
    [order] = await query(
      'SELECT id, driver_id, payment_method, cod_amount, cod_collected, delivery_fee, order_type FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, tenantId]
    );
  } catch (err) {
    console.error(`[OrderLifecycle] delivered order ${orderId}:`, err.message);
    return;
  }
  if (!order) return;

  // Delivered means collected: a pickup never recorded (a driver who went straight to the
  // delivery, or "Delivered" chosen from Accepted) is recorded now, with its pickup commission
  await onOrderPickedUp({ tenantId, orderId, userId, implied: true });

  // COD stage flag + time (0 → 1 only: a settled order (2) stays settled)
  if (order.payment_method === 'cod' && codCollected !== false) {
    await execute(
      `UPDATE orders SET cod_collected = IF(COALESCE(cod_collected, 0) = 0, 1, cod_collected),
              cod_collected_at = COALESCE(cod_collected_at, NOW())
       WHERE id = ? AND tenant_id = ?`,
      [orderId, tenantId]
    ).catch(e => console.error('[OrderLifecycle] COD flag:', e.message));
    // The team's bell when this delivery takes the driver over the company's cash limit (release 2.1b, F6)
    await tellCashLimitCrossed(tenantId, orderId);
  }

  // A person's order whose receiver pays the fee: it was paid at the door with the cash (release 2.1s-a, D87)
  await feePaidAtTheDoor(tenantId, orderId, { codCollected, userId });
  await createInvoiceFromOrder(orderId, tenantId, userId).catch(e => console.error('[OrderLifecycle] invoice:', e.message));

  if (order.driver_id) {
    await recordDriverEarning({
      tenantId, driverId: order.driver_id, orderId,
      deliveryFee: parseFloat(order.delivery_fee) || 0,
      codAmount: parseFloat(order.cod_amount) || 0,
    }).catch(e => console.error('[OrderLifecycle] earning:', e.message));
  }

  await postCodCollected({ tenantId, orderId, userId });
  await cascadeOrderPackages(orderId, tenantId, 'delivered', { changedBy: userId, note: 'Order delivered' });
  await syncOrderPackageCounts(orderId);
  await completeOpenStops(orderId, tenantId);
  // A return's pickup order delivered to the merchant: the return is Received
  if (order.order_type === 'return') {
    await syncReturnsFromOrders(tenantId, { orderId }).catch(e => console.error('[OrderLifecycle] return sync:', e.message));
  }
}

/**
 * A returned order gets its entry in Returns (multi-stop orders already got one per failed stop),
 * so the parcel on its way back to the sender is followed there. It starts as Picked up: the
 * courier already holds it, and the next step is Received (back with the merchant).
 */
export async function onOrderReturned({ tenantId, orderId, userId = null, reason = null } = {}) {
  // Billed like a failed delivery (the company's failed-delivery charge, if any)
  await applyFailedDeliveryBilling(tenantId, { orderId, userId });
  try {
    await ensureReturnsTable();
    const [order] = await query('SELECT id, order_number, failure_reason FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
    if (!order) return null;
    const [open] = await query(
      "SELECT id FROM returns_requests WHERE tenant_id = ? AND order_id = ? AND status NOT IN ('rejected','cancelled') LIMIT 1",
      [tenantId, orderId]
    );
    if (open) return null;
    const why = String(reason || order.failure_reason || 'Returned to sender').trim().slice(0, 100);
    const result = await execute(
      `INSERT INTO returns_requests (tenant_id, order_id, order_number, reason, notes, status, created_by)
       VALUES (?, ?, ?, ?, ?, 'picked_up', ?)`,
      [tenantId, orderId, order.order_number || '', why, 'Created automatically when the order was marked Returned', userId]
    );
    if (!result.affectedRows || !result.insertId) return null;
    dispatchReturnWebhook(tenantId, result.insertId, 'return.created'); // once per return actually created
    return result.insertId;
  } catch (err) {
    console.error(`[OrderLifecycle] return for order ${orderId}:`, err.message);
    return null;
  }
}

/**
 * A failed delivery, whichever path marked it (dashboard, driver app, multi-stop, package scans):
 * its packages Failed (with history), and its invoice brought to the company's failed-delivery
 * charge (routes/invoices.js applyFailedDeliveryBilling). The driver app's fail left the packages
 * on their way and the full fee invoiced.
 */
export async function onOrderFailed({ tenantId, orderId, userId = null, reason = null } = {}) {
  await cascadeOrderPackages(orderId, tenantId, 'failed', { changedBy: userId, note: reason ? `Delivery failed: ${reason}` : null });
  await applyFailedDeliveryBilling(tenantId, { orderId, userId });
}

/**
 * A cancelled order's unpaid invoice is voided, so the merchant isn't billed for a delivery that
 * never happened. One with a payment on it stays for the team to credit by hand.
 */
export async function voidUnpaidOrderInvoices(orderId, tenantId) {
  try {
    const r = await execute(
      `UPDATE invoices SET voided_at = IF(status = 'draft', NULL, NOW()), status = 'void'
       WHERE order_id = ? AND tenant_id = ? AND status IN ('draft','sent','overdue') AND COALESCE(amount_paid, 0) = 0
         AND COALESCE(invoice_type, 'invoice') <> 'credit_note'`,
      [orderId, tenantId]
    );
    return r.affectedRows || 0;
  } catch (err) {
    console.error(`[OrderLifecycle] void invoice of order ${orderId}:`, err.message);
    return 0;
  }
}

/** The driver goes back to Available when this was their last open order (not when Offline or on a break) */
export async function releaseDriverIfIdle(driverId, exceptOrderId) {
  if (!driverId) return;
  try {
    const [busy] = await query(
      "SELECT id FROM orders WHERE driver_id = ? AND id <> ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') LIMIT 1",
      [driverId, exceptOrderId || 0]
    );
    if (!busy) await execute("UPDATE drivers SET status = 'available' WHERE id = ? AND status = 'busy'", [driverId]);
  } catch (err) {
    console.error(`[OrderLifecycle] release driver ${driverId}:`, err.message);
  }
}

/**
 * Takes the delivery driver off an order (Dispatch's Unassign, a driver's zone move). A collected
 * order waits for a new delivery driver (Delivery assigned goes back to its warehouse or Picked up);
 * Pickup assigned keeps its pickup driver; else back to the queue. Returns the new status.
 */
export async function unassignDeliveryDriver({ tenantId, order, userId = null, reason = null }) {
  const newStatus = statusOnDeliveryUnassign(order);

  await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order.id]);
  await execute(
    "UPDATE orders SET driver_id = NULL, status = ? WHERE id = ? AND tenant_id = ?",
    [newStatus, order.id, tenantId]
  );
  await afterDeliveryDriverChange({ tenantId, orderId: order.id, oldDriverId: order.driver_id, newDriverId: null });
  await execute(
    'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
    [order.id, newStatus, userId, reason || 'Driver unassigned']
  );

  // ── Cascade: reset packages back to 'created' if they were only 'assigned' ──
  if (newStatus === 'confirmed') {
    await execute(
      `UPDATE packages SET status = 'created'
       WHERE order_id = ? AND tenant_id = ? AND status = 'assigned'`,
      [order.id, tenantId]
    ).catch(() => {});
  }

  await releaseDriverIfIdle(order.driver_id, order.id);
  if (order.status !== newStatus) dispatchOrderWebhooks({ tenantId, orderId: order.id, status: newStatus });
  return newStatus;
}

/**
 * What a cancel means, whichever path cancelled the order (the dashboard's status menu, the
 * archive, the merchant portal, the API): packages Cancelled, the unpaid invoice voided, the
 * driver freed. Only the dashboard's menu did any of it; elsewhere packages stayed "Created" and
 * the invoice stayed open.
 */
export async function onOrderCancelled({ tenantId, orderId, userId = null, note = null, driverId = null } = {}) {
  await cascadeOrderPackages(orderId, tenantId, 'cancelled', { changedBy: userId, note });
  await voidUnpaidOrderInvoices(orderId, tenantId);
  if (driverId) await releaseDriverIfIdle(driverId, orderId);
  await cancelOpenPickup({ tenantId, orderId, deliveryDriverId: driverId });
  // A return's pickup order cancelled: the return goes back to Approved for a new pickup
  await syncReturnsFromOrders(tenantId, { orderId }).catch(e => console.error('[OrderLifecycle] return sync:', e.message));
}

/* ── Pickup ─────────────────────────────────────────────────────── */

const EARLY_STATUSES = ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned'];
const sameId = (a, b) => a != null && b != null && Number(a) === Number(b);

/**
 * The order has been collected, whichever path said so (driver app pickup confirm, Dispatch ›
 * Pickups, the status menu, a pickup scan, the driver app's deliver moving on from Accepted).
 * Once per order (guarded on pickup_status): the order goes to Picked up (from pending…accepted),
 * the driver who collected it is recorded and earns the pickup commission, its packages follow,
 * its pickup request is closed, a return's pickup moves the return on, and the delivery driver
 * is told the parcel is ready (or the team that it needs a delivery driver).
 *
 * @param {number} [p.driverId]  the driver who collected it (the app's driver); otherwise the
 *                               explicit pickup driver, else the delivery driver
 * @param {object} [p.request]   { barcode, proofUrl, signatureUrl, notes } for the pickup request
 * @param {boolean} [p.log]      false when the caller already wrote the status log row
 * @param {boolean} [p.webhook]  false when the caller already sent the status webhook
 * @param {boolean} [p.implied]  from onOrderDelivered: only the pickup record and commission
 * @returns {Promise<{done: boolean, statusChanged?: boolean, pickedBy?: number|null}>}
 */
export async function onOrderPickedUp({
  tenantId, orderId, userId = null, driverId = null, note = null, lat = null, lng = null,
  request = {}, log = true, webhook = true, implied = false,
} = {}) {
  let order;
  try {
    [order] = await query(
      `SELECT id, order_number, status, pickup_status, pickup_driver_id, pickup_driver_explicit, driver_id,
              order_type, awb_number, recipient_name
       FROM orders WHERE id = ? AND tenant_id = ?`,
      [orderId, tenantId]
    );
  } catch (err) {
    console.error(`[OrderLifecycle] pickup of order ${orderId}:`, err.message);
    return { done: false };
  }
  if (!order || order.pickup_status === 'picked_up') return { done: false };
  if (['cancelled', 'returned'].includes(order.status)) return { done: false };
  if (!implied && ['delivered', 'failed'].includes(order.status)) return { done: false };

  const explicit = Number(order.pickup_driver_explicit) === 1;
  const pickedBy = driverId || (explicit ? order.pickup_driver_id : (order.driver_id || order.pickup_driver_id)) || null;
  const statusChanged = EARLY_STATUSES.includes(order.status);

  try {
    const r = await execute(
      `UPDATE orders SET
         pickup_status = 'picked_up',
         pickup_confirmed_at = COALESCE(pickup_confirmed_at, NOW()),
         pickup_driver_id = COALESCE(?, pickup_driver_id),
         picked_up_at = COALESCE(picked_up_at, NOW()),
         status = CASE WHEN status IN ('pending','confirmed','assigned','accepted','pickup_assigned') THEN 'picked_up' ELSE status END
       WHERE id = ? AND tenant_id = ? AND COALESCE(pickup_status, 'none') <> 'picked_up'`,
      [pickedBy, orderId, tenantId]
    );
    if (!r.affectedRows) return { done: false }; // another path recorded it first
  } catch (err) {
    console.error(`[OrderLifecycle] pickup of order ${orderId}:`, err.message);
    return { done: false };
  }

  let who = null;
  if (pickedBy) {
    [who] = await query('SELECT id, user_id, full_name FROM drivers WHERE id = ?', [pickedBy]).catch(() => []);
  }

  if (!implied) {
    if (log) {
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [orderId, statusChanged ? 'picked_up' : order.status, userId,
         note || (who ? `Picked up by ${who.full_name}` : 'Picked up'), lat || null, lng || null]
      ).catch(e => console.error('[OrderLifecycle] pickup log:', e.message));
    }
    await cascadeOrderPackages(orderId, tenantId, 'picked_up', { changedBy: userId, note: note || 'Picked up', lat, lng });
  }

  // The pickup request (the latest open one) is done
  try {
    const [req] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [orderId, tenantId]
    );
    if (req) {
      await execute(
        `UPDATE pickup_requests SET status = 'picked_up', picked_up_at = NOW(), driver_id = COALESCE(?, driver_id),
           barcode_scanned = COALESCE(?, barcode_scanned), proof_photo_url = COALESCE(?, proof_photo_url),
           signature_url = COALESCE(?, signature_url), notes = COALESCE(?, notes), lat = COALESCE(?, lat), lng = COALESCE(?, lng)
         WHERE id = ?`,
        [pickedBy, request.barcode || null, request.proofUrl || null, request.signatureUrl || null, request.notes || null,
         lat || null, lng || null, req.id]
      );
    }
  } catch (err) {
    console.error(`[OrderLifecycle] pickup request of order ${orderId}:`, err.message);
  }

  // Collected straight from Pending/Confirmed (a pickup driver came first): billed and given its AWB
  if (!implied && ['pending', 'confirmed'].includes(order.status)) {
    await createInvoiceFromOrder(orderId, tenantId, userId).catch(e => console.error('[OrderLifecycle] invoice:', e.message));
    if (!order.awb_number) {
      try {
        const awb = await generateAWB(tenantId);
        await execute('UPDATE orders SET awb_number = ? WHERE id = ? AND tenant_id = ? AND awb_number IS NULL', [awb, orderId, tenantId]);
      } catch (e) {
        console.error('[OrderLifecycle] AWB:', e.message);
      }
    }
  }

  if (pickedBy) {
    await recordPickupEarning({ tenantId, driverId: pickedBy, orderId })
      .catch(e => console.error('[OrderLifecycle] pickup earning:', e.message));
  }

  if (implied) return { done: true, statusChanged: false, pickedBy };

  // A return's pickup order collected from the customer: the return is Picked up
  if (order.order_type === 'return') {
    await syncReturnsFromOrders(tenantId, { orderId }).catch(e => console.error('[OrderLifecycle] return sync:', e.message));
  }

  const by = who ? ` by ${who.full_name}` : '';
  if (order.driver_id && !sameId(order.driver_id, pickedBy)) {
    // The delivery driver chosen while the pickup was open now has the order (and is busy)
    await execute("UPDATE drivers SET status = 'busy' WHERE id = ? AND tenant_id = ? AND status = 'available'", [order.driver_id, tenantId])
      .catch(() => {});
    const [dd] = await query('SELECT id, user_id FROM drivers WHERE id = ?', [order.driver_id]).catch(() => []);
    tellDriver({
      tenantId, driver: dd, orderId,
      title: 'Ready to deliver',
      body: `Order ${order.order_number} was picked up${by}. Deliver it to ${order.recipient_name || 'the customer'}`,
      data: { order_id: orderId, type: 'ready_to_deliver' },
      tag: `deliver-${orderId}`,
    }).catch(() => {});
  } else if (!order.driver_id) {
    tellDispatchers({
      tenantId, orderId,
      title: 'Needs a delivery driver',
      body: `Order ${order.order_number} was picked up${by} and has no delivery driver yet`,
    }).catch(() => {});
  }

  if (webhook && statusChanged) dispatchOrderWebhooks({ tenantId, orderId, status: 'picked_up' });
  return { done: true, statusChanged, pickedBy };
}

/**
 * A pickup that didn't happen (merchant closed, parcel not ready…): the order waits for the team
 * to reschedule or reassign it. An explicit pickup driver stays on the order (so the team sees
 * who tried); a pickup driver left over from the delivery driver is dropped, as before.
 */
export async function onPickupFailed({ tenantId, orderId, userId = null, reason = null, lat = null, lng = null } = {}) {
  let order;
  try {
    [order] = await query(
      'SELECT id, order_number, status, pickup_status, pickup_driver_id, driver_id FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, tenantId]
    );
    if (!order || order.pickup_status === 'picked_up') return false;
    const why = String(reason || 'Pickup failed').trim().slice(0, 500);
    // Who tried: the driver reporting it, else the order's pickup driver, else its delivery driver
    // (read before the update below drops a left-over pickup driver)
    const [reporter] = userId ? await query('SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?', [userId, tenantId]) : [];
    const triedBy = reporter?.id || order.pickup_driver_id || order.driver_id || null;
    const r = await execute(
      `UPDATE orders SET pickup_status = 'pickup_failed', pickup_notes = ?,
         pickup_driver_id = CASE WHEN pickup_driver_explicit = 1 THEN pickup_driver_id ELSE NULL END
       WHERE id = ? AND tenant_id = ? AND COALESCE(pickup_status, 'none') <> 'picked_up'`,
      [why, orderId, tenantId]
    );
    if (!r.affectedRows) return false;
    // Logged under the order's current status (a failed pickup doesn't move the order back)
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [orderId, order.status, userId, `Pickup failed: ${why}`, lat || null, lng || null]
    ).catch(() => {});
    const [req] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [orderId, tenantId]
    );
    if (req) {
      await execute(
        "UPDATE pickup_requests SET status = 'failed', failed_at = NOW(), failure_reason = ?, lat = ?, lng = ? WHERE id = ?",
        [why, lat || null, lng || null, req.id]
      );
    } else {
      // No open request (the delivery driver collects it): the attempt is still recorded with its
      // driver, for the driver statements and the pickup history
      await execute(
        `INSERT INTO pickup_requests (tenant_id, order_id, driver_id, status, failed_at, failure_reason, lat, lng, created_by)
         VALUES (?, ?, ?, 'failed', NOW(), ?, ?, ?, ?)`,
        [tenantId, orderId, triedBy, why, lat || null, lng || null, userId]
      );
    }
    tellDispatchers({ tenantId, orderId, title: 'Pickup failed', body: `Order ${order.order_number}: ${why}` }).catch(() => {});
    return true;
  } catch (err) {
    console.error(`[OrderLifecycle] failed pickup of order ${orderId}:`, err.message);
    return false;
  }
}

/** A cancelled order's open pickup request is called off, and its own pickup driver is told */
async function cancelOpenPickup({ tenantId, orderId, deliveryDriverId = null }) {
  try {
    const [o] = await query(
      'SELECT order_number, pickup_status, pickup_driver_id, pickup_driver_explicit FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, tenantId]
    );
    await execute(
      `UPDATE pickup_requests SET status = 'cancelled', cancelled_at = NOW()
       WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled')`,
      [orderId, tenantId]
    );
    if (o && Number(o.pickup_driver_explicit) === 1 && o.pickup_driver_id && !sameId(o.pickup_driver_id, deliveryDriverId)
        && !['picked_up', 'pickup_failed'].includes(o.pickup_status)) {
      const [pd] = await query('SELECT id, user_id FROM drivers WHERE id = ?', [o.pickup_driver_id]);
      tellDriver({
        tenantId, driver: pd, orderId,
        title: 'Pickup cancelled',
        body: `Order ${o.order_number} was cancelled, so there's nothing to collect`,
        data: { screen: 'MyPickups', type: 'pickup_cancelled' },
        tag: `pickup-${orderId}`,
      }).catch(() => {});
    }
  } catch (err) {
    console.error(`[OrderLifecycle] pickup of cancelled order ${orderId}:`, err.message);
  }
}

/* ── Startup: one-off data changes and ledger repair ───────────────── */

/** Runs `fn` once per database, remembered in app_migrations */
export async function runOnce(name, fn) {
  await execute(
    `CREATE TABLE IF NOT EXISTS app_migrations (
       name VARCHAR(100) PRIMARY KEY,
       ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
  const [done] = await query('SELECT name FROM app_migrations WHERE name = ?', [name]);
  if (done) return false;
  await fn();
  await execute('INSERT IGNORE INTO app_migrations (name) VALUES (?)', [name]);
  return true;
}

/**
 * COD the drivers still hold, posted for orders delivered before deliveries wrote the ledger
 * (2026-11-01), so Wallet › COD pending matches COD Reconciliation. Only collected and not yet
 * handed in (cod_collected = 1): settled orders (2) are cash the company received and paid out
 * long ago, and posting them would inflate the balance. An order that already has its entry is
 * skipped, so this also repairs a delivery whose entry failed to post. Dated when the cash was
 * collected.
 */
export async function backfillCodLedger() {
  const rows = await query(
    `SELECT o.id, o.tenant_id, o.order_number, ${codCashSql('o')} AS cod_amount,
            COALESCE(o.cod_collected_at, o.delivered_at, NOW()) AS at
     FROM orders o
     WHERE o.status = 'delivered' AND o.payment_method = 'cod'
       AND o.cod_collected >= 1 AND o.cod_collected < 2 AND o.cod_amount > 0
       AND NOT EXISTS (SELECT 1 FROM wallet_transactions t
                       WHERE t.tenant_id = o.tenant_id AND t.order_id = o.id AND t.type = 'cod_collected')
     ORDER BY o.tenant_id, o.id`
  );
  const byTenant = new Map();
  for (const r of rows) {
    if (!byTenant.has(r.tenant_id)) byTenant.set(r.tenant_id, []);
    byTenant.get(r.tenant_id).push(r);
  }
  for (const [tenantId, list] of byTenant) {
    try {
      const wallet = await ensureWallet(tenantId);
      if (!wallet) continue;
      let total = 0;
      for (let i = 0; i < list.length; i += 200) {
        const chunk = list.slice(i, i + 200);
        await execute(
          `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_at)
           VALUES ${chunk.map(() => "(?, ?, 'cod_collected', ?, ?, ?, ?, ?, ?, ?)").join(', ')}`,
          chunk.flatMap(r => [wallet.id, tenantId, round2(r.cod_amount), wallet.balance || 0, wallet.balance || 0, r.id,
            `COD-${r.order_number}`, `COD collected for ${r.order_number} (recorded from the order history)`, r.at])
        );
        total = round2(total + chunk.reduce((sum, r) => sum + round2(r.cod_amount), 0));
      }
      await execute('UPDATE wallets SET cod_pending = COALESCE(cod_pending, 0) + ? WHERE id = ?', [total, wallet.id]);
      console.log(`[OrderLifecycle] COD ledger: tenant ${tenantId}, ${list.length} order(s) with drivers, ${total.toFixed(2)} added to COD pending`);
    } catch (err) {
      console.error(`[OrderLifecycle] COD ledger backfill, tenant ${tenantId}:`, err.message);
    }
  }
}

/**
 * Driver earnings: an empty payout rate used to mean "the driver earns the whole delivery fee";
 * it now means no automatic earning (lib/financial.js). Companies that already had earnings
 * recorded that way get the rule written in their settings (100% of the fee), so nothing changes
 * for them silently and they can see and edit it in Settings › Delivery › Driver Earnings.
 */
async function keepFullFeeEarningsExplicit() {
  const tenants = await query(
    `SELECT DISTINCT de.tenant_id
     FROM driver_earnings de
     WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.tenant_id = de.tenant_id AND s.\`key\` = 'driver_earning_rate'
                         AND TRIM(COALESCE(s.\`value\`, '')) NOT IN ('', '0'))`
  );
  for (const { tenant_id: tenantId } of tenants) {
    await execute(
      `INSERT INTO settings (tenant_id, \`key\`, \`value\`, \`type\`) VALUES (?, 'driver_earning_type', 'percentage', 'string')
       ON DUPLICATE KEY UPDATE \`value\` = 'percentage', \`type\` = 'string'`,
      [tenantId]
    );
    await execute(
      `INSERT INTO settings (tenant_id, \`key\`, \`value\`, \`type\`) VALUES (?, 'driver_earning_rate', '100', 'number')
       ON DUPLICATE KEY UPDATE \`value\` = '100', \`type\` = 'number'`,
      [tenantId]
    );
    console.log(`[OrderLifecycle] tenant ${tenantId}: driver earnings kept at 100% of the delivery fee (now explicit in Settings)`);
  }
}

/**
 * Bell notifications written while the dashboard's assign sent a partial order read "assigned to
 * order undefined" (lib/notify.js withRow). They get the order number they were about.
 */
async function repairUndefinedOrderNumbers() {
  const r = await execute(
    `UPDATE user_notifications n JOIN orders o ON o.id = n.order_id
     SET n.body = REPLACE(REPLACE(n.body, 'order undefined', CONCAT('order ', o.order_number)),
                          'Order undefined', CONCAT('Order ', o.order_number))
     WHERE n.body LIKE '%rder undefined%' AND o.order_number IS NOT NULL`
  );
  if (r.affectedRows) console.log(`[OrderLifecycle] ${r.affectedRows} notification(s) given their order number`);
}

/**
 * Settings › Delivery had "Driver Commission %" next to "Platform Commission %", and the order
 * commission silently used the driver one when the platform one was never saved. Driver pay is
 * Settings › Driver Earnings, so the field is gone; a company relying on it gets its value as the
 * platform commission, which keeps every order's commission the same.
 */
async function oneCommissionField() {
  const rows = await query(
    `SELECT d.tenant_id, d.\`value\`, d.\`type\` FROM settings d
     WHERE d.\`key\` = 'driver_commission_percent'
       AND NOT EXISTS (SELECT 1 FROM settings p WHERE p.tenant_id = d.tenant_id AND p.\`key\` = 'platform_commission_percent')`
  );
  for (const r of rows) {
    await execute(
      "INSERT IGNORE INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, 'platform_commission_percent', ?, ?)",
      [r.tenant_id, r.value, r.type || 'string']
    );
    console.log(`[OrderLifecycle] tenant ${r.tenant_id}: commission ${r.value}% moved to Platform Commission`);
  }
}

/** Startup work for the order flows (called by index.js once the server listens) */
export async function runFinanceStartupTasks() {
  try {
    await runOnce('2026-11-01-driver-earning-explicit-full-fee', keepFullFeeEarningsExplicit);
  } catch (err) {
    console.error('[OrderLifecycle] driver earning default:', err.message);
  }
  try {
    await runOnce('2026-11-01-notification-order-numbers', repairUndefinedOrderNumbers);
  } catch (err) {
    console.error('[OrderLifecycle] notification repair:', err.message);
  }
  try {
    await runOnce('2026-11-01-one-commission-field', oneCommissionField);
  } catch (err) {
    console.error('[OrderLifecycle] commission field:', err.message);
  }
  try {
    await runOnce('2026-11-01-invoice-due-dates', backfillInvoiceDueDates);
  } catch (err) {
    console.error('[OrderLifecycle] invoice due dates:', err.message);
  }
  try {
    await backfillCodLedger();
  } catch (err) {
    console.error('[OrderLifecycle] COD ledger backfill:', err.message);
  }
}
