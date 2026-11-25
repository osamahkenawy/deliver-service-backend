/**
 * pickup-assignment.js — one driver collects an order from the merchant, another delivers it.
 *
 * An order gets its own pickup driver only when the team picks one (Dispatch › Pickups, the
 * Orders bulk bar): orders.pickup_driver_explicit = 1. Until that driver has collected it the
 * order is "split open": only the pickup driver can do the pickup, and a delivery driver chosen
 * early doesn't see it, isn't timed out on it and isn't told about it yet. Many older orders
 * carry a pickup_driver_id copied from their delivery driver (the assign route filled it in);
 * those keep the old rule, where either driver may collect.
 *
 * The released driver app (1.6.4) knows nothing about roles, so the pickup driver's open pickups
 * are listed in My Orders as "accepted" (which offers "Pick up from client"), and the delivery
 * driver gets the order once it's picked up (lib/order-lifecycle.js onOrderPickedUp).
 *
 * This module must not import order-lifecycle.js (the lifecycle imports it).
 */
import { query, execute } from './database.js';
import { assertNotHeld, CreditError } from './merchant-credit.js';
import { createInAppNotification, notifyOrderStatus } from './notify.js';
import { dispatchOrderWebhooks } from './webhook-dispatcher.js';
import { sendPushToUser } from './push.js';
import { sendFCMToUser } from './firebase.js';
import { generateAWB } from './awb.js';
import { assertLicenceOk, LicenceError } from './driver-licence.js';
import { createInvoiceFromOrder } from '../routes/invoices.js';
import { appStatus, statusOnPickupAssign, statusOnPickupClear, planDay, orderStepsReady } from './order-status.js';

const reply = (status, body) => ({ status, body });
const CLOSED = ['delivered', 'failed', 'returned', 'cancelled'];
const EARLY = ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned'];

/* ── Rules (SQL and JS say the same thing) ─────────────────────── */

/** SQL: the order waits for its own pickup driver, and its delivery (if chosen) is someone else's. Never NULL. */
export function splitOpenSql(a = 'o') {
  return `(${a}.pickup_driver_explicit = 1 AND ${a}.pickup_driver_id IS NOT NULL
    AND (${a}.driver_id IS NULL OR ${a}.driver_id <> ${a}.pickup_driver_id)
    AND COALESCE(${a}.pickup_status, 'none') <> 'picked_up'
    AND ${a}.status IN ('pending','confirmed','assigned','accepted','pickup_assigned'))`;
}

/** SQL: a split-open order still to be collected by the driver given once as ? (a failed pickup waits for the team) */
export function myOpenPickupSql(a = 'o') {
  return `(${splitOpenSql(a)} AND COALESCE(${a}.pickup_status, 'none') <> 'pickup_failed' AND ${a}.pickup_driver_id = ?)`;
}

/** SQL: the driver may do this order's pickup. Takes the driver id three times (canPickupParams). */
export function canPickupSql(a = 'o') {
  return `(CASE WHEN ${a}.pickup_driver_explicit = 1 THEN ${a}.pickup_driver_id = ?
    ELSE (${a}.pickup_driver_id = ? OR ${a}.driver_id = ?) END)`;
}
export const canPickupParams = (driverId) => [driverId, driverId, driverId];

const same = (a, b) => a != null && b != null && Number(a) === Number(b);

export function isSplitOpen(o) {
  return !!o && Number(o.pickup_driver_explicit) === 1 && o.pickup_driver_id != null
    && (o.driver_id == null || !same(o.driver_id, o.pickup_driver_id))
    && (o.pickup_status || 'none') !== 'picked_up'
    && EARLY.includes(o.status);
}

export function canDoPickup(o, driverId) {
  if (!o || !driverId) return false;
  if (Number(o.pickup_driver_explicit) === 1) return same(o.pickup_driver_id, driverId);
  return same(o.pickup_driver_id, driverId) || same(o.driver_id, driverId);
}

/**
 * The order as this driver should see it in the released app: the pickup driver of a split-open
 * order sees "accepted" (→ "Pick up from client"), the delivery driver waiting for that pickup
 * sees "pending" (no buttons); Out for delivery and an order waiting in a warehouse are shown as
 * steps the app knows (appStatus). order_status keeps the real status, driver_role says which
 * part is theirs.
 */
export function projectForDriver(o, driverId) {
  if (!o) return o;
  const out = { ...o, order_status: o.status, status: appStatus(o) };
  // The cash the driver collects (Cashflow D17): collect_amount, as cod_amount. Beside it the order's total with the
  // delivery fee (owner, Nov 13 2026: "it should show the total with delivery fee and the normal total"), the
  // dashboard's Order total (pages/OrdersPage.jsx moneyOf): the cash, the fee after its discount, the VAT; for a person
  // sender the item price, or the cash less the fee and VAT when the receiver pays them (they are in the cash then).
  // The released app (1.6.x) shows total_amount as its "Total" (Home card, order screen, Copy, Share) beside its
  // Delivery fee and COD lines, so total_amount is that order total; order_total names it for the next app.
  // orders.total_amount itself is unchanged.
  const money = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
  const r2 = (n) => Math.round(n * 100) / 100;
  const collect = o.payment_method === 'cod' ? r2(Math.max(0, money(o.cod_amount))) : 0;
  const fee = Math.max(0, r2(money(o.delivery_fee) - money(o.discount)));
  const vat = Math.max(0, r2(money(o.vat_amount)));
  let goods = collect;
  // A merchant order where the customer pays the fee (docs/fee-payer-2026-11) holds the goods price apart too
  if (o.sender_type === 'person' || o.fee_payer === 'receiver') {
    const item = o.item_price == null || o.item_price === '' ? NaN : parseFloat(o.item_price);
    goods = Number.isFinite(item) && item >= 0 ? item : o.fee_payer === 'receiver' ? Math.max(0, r2(collect - fee - vat)) : collect;
  }
  out.collect_amount = collect;
  out.order_total = r2(goods + fee + vat);
  out.total_amount = out.order_total;
  // The team's own note (the order sheet's "Internal note (your team only)", orders.notes) stays with
  // the team; the note for the driver is special_instructions
  delete out.notes;
  if (isSplitOpen(o) && same(o.pickup_driver_id, driverId)) {
    out.status = 'accepted';
    out.driver_role = 'pickup';
  } else if (isSplitOpen(o) && same(o.driver_id, driverId)) {
    out.status = 'pending';
    out.driver_role = 'delivery_waiting';
  } else if (same(o.driver_id, driverId)) {
    out.driver_role = 'delivery';
  } else if (same(o.pickup_driver_id, driverId)) {
    out.driver_role = 'pickup';
  }
  return out;
}

/** The pickup step the released pickup screen understands (its "status") */
export function pickupStep(pickupStatus) {
  if (pickupStatus === 'en_route_to_pickup') return 'en_route';
  if (pickupStatus === 'driver_arrived') return 'arrived';
  if (pickupStatus === 'picked_up') return 'picked_up';
  if (pickupStatus === 'pickup_failed') return 'pickup_failed';
  return 'pending';
}

/* ── Notifications ─────────────────────────────────────────────── */

/**
 * Push (Web Push + FCM) and a bell entry for a driver. A pickup push carries screen=MyPickups and
 * no order_id: the released app opens an order's delivery screen for pushes with an order_id.
 */
export async function tellDriver({ tenantId, driver, title, body, orderId = null, data = {}, tag }) {
  if (!driver?.user_id) return;
  const payload = { title, body, url: '/driver/orders', tag: tag || `order-${orderId || 'x'}`, data };
  try { await sendPushToUser(driver.user_id, payload); } catch (e) { /* non-blocking */ }
  await sendFCMToUser(driver.user_id, payload).catch(e => console.error('[Pickup] FCM:', e.message));
  await createInAppNotification({
    tenantId, userId: driver.user_id, title, body,
    type: 'assignment', icon: 'assignment', link: '/driver/orders', orderId,
  }).catch(() => {});
}

/** Bell entry for the team (admins, managers, dispatchers) */
export async function tellDispatchers({ tenantId, title, body, orderId = null, link = '/dispatch' }) {
  try {
    const staff = await query(
      "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher')",
      [tenantId]
    );
    for (const u of staff) {
      await createInAppNotification({ tenantId, userId: u.id, title, body, type: 'pickup', icon: 'assignment', link, orderId }).catch(() => {});
    }
  } catch (e) {
    console.error('[Pickup] team notice:', e.message);
  }
}

/* ── Assign / clear the pickup driver ──────────────────────────── */

/**
 * Give an order its own pickup driver, or clear it (driverId null: the delivery driver collects
 * it again). Refused for finished, already collected and multi-stop orders. A new driver starts
 * the pickup from the beginning (a scheduled pickup keeps its time). The order moves to Pickup
 * assigned (cleared: Assigned when it has a delivery driver, else Confirmed); pickupDate is the day
 * of the pickup (YYYY-MM-DD, default today). Returns { status, body }.
 */
export async function assignPickupDriver({ tenantId, orderId, driverId = null, userId = null, pickupDate = null }) {
  const [order] = await query(
    `SELECT id, order_number, status, pickup_status, pickup_driver_id, pickup_driver_explicit, driver_id,
            awb_number, is_multi_stop, sender_name, sender_address
     FROM orders WHERE id = ? AND tenant_id = ?`,
    [orderId, tenantId]
  );
  if (!order) return reply(404, { success: false, message: 'Order not found' });
  // Waiting for an OK over the merchant's credit limit (release 1.8d-b2): no pickup driver either
  try { await assertNotHeld(tenantId, order.id); } catch (e) { if (e instanceof CreditError) return reply(e.status, { success: false, code: e.code, message: e.message }); throw e; }
  if (CLOSED.includes(order.status)) {
    return reply(409, {
      success: false, code: 'ORDER_CLOSED', order_status: order.status,
      message: `This order is ${order.status.replace('_', ' ')}, so it has no pickup to assign`,
    });
  }
  if (order.pickup_status === 'picked_up' || ['picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'].includes(order.status)) {
    return reply(409, { success: false, code: 'ALREADY_PICKED_UP', order_status: order.status, message: 'Already picked up' });
  }
  if (Number(order.is_multi_stop) === 1) {
    return reply(409, {
      success: false, code: 'MULTI_STOP', order_status: order.status,
      message: 'A multi-stop order is collected by its delivery driver (the pickup stops are part of the route)',
    });
  }

  let driver = null;
  if (driverId) {
    [driver] = await query('SELECT id, user_id, full_name FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
    if (!driver) return reply(404, { success: false, message: 'Driver not found' });
    // The driving licence has ended (release 1.9c-b, D43; lib/driver-licence.js): no new orders until a new licence is added
    if (Number(order.pickup_driver_id) !== Number(driver.id)) {
      try { await assertLicenceOk(tenantId, driver); } catch (e) { if (e instanceof LicenceError) return reply(e.status, e.body()); throw e; }
    }
  }
  let day = null;
  if (driver && orderStepsReady()) {
    const plan = await planDay(tenantId, pickupDate);
    if (plan.error) return reply(400, { success: false, code: 'BAD_DATE', message: plan.error });
    day = plan.day;
  }

  const explicit = Number(order.pickup_driver_explicit) === 1;
  const previous = explicit ? order.pickup_driver_id : null;
  // The same driver again changes nothing but the day, unless their pickup failed (then it's a retry)
  if (driver && explicit && same(previous, driver.id) && order.pickup_status !== 'pickup_failed') {
    if (day) await execute('UPDATE orders SET pickup_date = ? WHERE id = ? AND tenant_id = ?', [day, orderId, tenantId]);
    return reply(200, { success: true, unchanged: true, message: `Pickup already with ${driver.full_name}`, pickup_driver_id: driver.id, pickup_date: day });
  }
  if (!driver && !explicit && !order.pickup_driver_id) {
    return reply(200, { success: true, unchanged: true, message: 'This order has no pickup driver', pickup_driver_id: null });
  }

  const newStatus = driver ? statusOnPickupAssign(order.status) : statusOnPickupClear(order);
  if (driver) {
    await execute(
      `UPDATE orders SET pickup_driver_id = ?, pickup_driver_explicit = 1, status = ?${day ? ', pickup_date = ?' : ''},
         pickup_status = CASE WHEN pickup_status = 'pickup_scheduled' THEN 'pickup_scheduled' ELSE 'pending_pickup' END
       WHERE id = ? AND tenant_id = ?`,
      [driver.id, newStatus, ...(day ? [day] : []), orderId, tenantId]
    );
  } else {
    // Back to the usual rule: the delivery driver collects it (a started or failed pickup starts again)
    await execute(
      `UPDATE orders SET pickup_driver_id = NULL, pickup_driver_explicit = 0, status = ?,
         pickup_status = CASE WHEN pickup_status IN ('en_route_to_pickup','driver_arrived','pickup_failed') THEN 'pending_pickup' ELSE pickup_status END
       WHERE id = ? AND tenant_id = ?`,
      [newStatus, orderId, tenantId]
    );
  }

  // The pickup request follows (a new one when the last was failed or none exists)
  const [openReq] = await query(
    `SELECT id, scheduled_at FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
    [orderId, tenantId]
  );
  if (openReq) {
    await execute('UPDATE pickup_requests SET driver_id = ?, status = ? WHERE id = ?',
      [driver ? driver.id : null, driver ? 'driver_assigned' : (openReq.scheduled_at ? 'scheduled' : 'pending'), openReq.id]);
  } else if (driver) {
    await execute(
      `INSERT INTO pickup_requests (tenant_id, order_id, driver_id, status, scheduled_at, scheduled_end, notes, created_by)
       SELECT tenant_id, id, ?, 'driver_assigned', pickup_scheduled_at, pickup_scheduled_end, pickup_notes, ? FROM orders WHERE id = ? AND tenant_id = ?`,
      [driver.id, userId, orderId, tenantId]
    );
  }

  await execute(
    'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
    [orderId, newStatus, userId, driver ? `Pickup assigned to driver: ${driver.full_name}${day ? ` (${day})` : ''}` : 'Pickup driver removed (the delivery driver collects it)']
  ).catch(e => console.error('[Pickup] log:', e.message));
  if (newStatus !== order.status) {
    // The team's screens and integrations hear about the new step (the recipient gets nothing for it)
    notifyOrderStatus({ order: { id: order.id }, status: newStatus, tenantId, changedBy: userId }).catch(e => console.error('[Pickup] notify:', e.message));
    dispatchOrderWebhooks({ tenantId, orderId: order.id, status: newStatus });
  }

  // The pickup is the first work on the order: it's billed and gets its AWB, as when a delivery driver is assigned
  if (driver && ['pending', 'confirmed'].includes(order.status)) {
    await createInvoiceFromOrder(orderId, tenantId, userId).catch(e => console.error('[Pickup] invoice:', e.message));
    if (!order.awb_number) {
      try {
        const awb = await generateAWB(tenantId);
        await execute('UPDATE orders SET awb_number = ? WHERE id = ? AND tenant_id = ? AND awb_number IS NULL', [awb, orderId, tenantId]);
      } catch (e) {
        console.error('[Pickup] AWB:', e.message);
      }
    }
  }

  const from = order.sender_name || order.sender_address || 'the merchant';
  if (driver) {
    tellDriver({
      tenantId, driver, orderId,
      title: 'New pickup',
      body: `Collect order ${order.order_number} from ${from}`,
      data: { screen: 'MyPickups', type: 'pickup_assigned' },
      tag: `pickup-${orderId}`,
    }).catch(() => {});
  }
  if (previous && !same(previous, driver?.id)) {
    const [old] = await query('SELECT id, user_id FROM drivers WHERE id = ? AND tenant_id = ?', [previous, tenantId]);
    tellDriver({
      tenantId, driver: old, orderId,
      title: 'Pickup reassigned',
      body: `Order ${order.order_number} no longer needs collecting by you`,
      data: { screen: 'MyPickups', type: 'pickup_removed' },
      tag: `pickup-${orderId}`,
    }).catch(() => {});
  }

  return reply(200, {
    success: true,
    message: driver ? `Pickup assigned to ${driver.full_name}` : 'Pickup driver removed',
    pickup_driver_id: driver ? driver.id : null,
    status: newStatus,
    ...(day ? { pickup_date: day } : {}),
  });
}

/**
 * A status change removed the pickup driver (Pickup assigned → Confirmed from the status menu; the
 * order row is already updated): the open pickup request loses its driver, and the driver is told.
 */
export async function afterPickupCleared({ tenantId, orderId, orderNumber, previousDriverId }) {
  try {
    await execute(
      `UPDATE pickup_requests SET driver_id = NULL, status = CASE WHEN scheduled_at IS NULL THEN 'pending' ELSE 'scheduled' END
       WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled')`,
      [orderId, tenantId]
    );
    if (!previousDriverId) return;
    const [old] = await query('SELECT id, user_id FROM drivers WHERE id = ? AND tenant_id = ?', [previousDriverId, tenantId]);
    if (old) {
      tellDriver({
        tenantId, driver: old, orderId,
        title: 'Pickup reassigned',
        body: `Order ${orderNumber || orderId} no longer needs collecting by you`,
        data: { screen: 'MyPickups', type: 'pickup_removed' },
        tag: `pickup-${orderId}`,
      }).catch(() => {});
    }
  } catch (e) {
    console.error('[Pickup] after clear:', e.message);
  }
}

/**
 * After the delivery driver changes: a pickup driver left over from the old delivery driver
 * (the assign route used to copy it, not an explicit pickup assignment) is dropped, so the old
 * driver no longer sees or does the pickup. Orders with an explicit pickup driver keep it.
 */
export async function afterDeliveryDriverChange({ tenantId, orderId, oldDriverId, newDriverId }) {
  if (!oldDriverId || same(oldDriverId, newDriverId)) return;
  // A pickup the old driver had started starts again (SET runs left to right, so the second
  // CASE sees the pickup driver already dropped)
  await execute(
    `UPDATE orders SET
       pickup_driver_id = CASE WHEN pickup_driver_id = ? THEN NULL ELSE pickup_driver_id END,
       pickup_status = CASE WHEN pickup_status IN ('en_route_to_pickup','driver_arrived') AND pickup_driver_id IS NULL
                            THEN 'pending_pickup' ELSE pickup_status END
     WHERE id = ? AND tenant_id = ? AND pickup_driver_explicit = 0 AND COALESCE(pickup_status, 'none') <> 'picked_up'`,
    [oldDriverId, orderId, tenantId]
  ).catch(e => console.error('[Pickup] leftover pickup driver:', e.message));
}
