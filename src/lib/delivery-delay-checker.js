/**
 * delivery-delay-checker.js — Driver Delivery Delay Monitor
 *
 * Runs a periodic cron job (every 30 minutes) that:
 *  1. Finds orders that are assigned/accepted/picked_up/in_transit but not yet delivered
 *  2. Checks if the order has exceeded the expected delivery window:
 *     - If `estimated_delivery_at` is set and past → overdue
 *     - If `scheduled_at` is set and past → overdue
 *     - If order has been in_transit or picked_up for more than a configurable threshold (default: 3 hours) → delayed
 *     - If order has been assigned/accepted for more than 6 hours without pickup → delayed
 *  3. Sends in-app + push notifications to the driver and tenant admin/ops team
 *  4. Tracks which orders have already been notified to avoid duplicate alerts
 */

import cron from 'node-cron';
import { query, execute } from './database.js';
import { createInAppNotification } from './notify.js';
import { sendPushToUser, sendPushToTenant } from './push.js';
import { sendFCMToUser } from './firebase.js';
import { getIO } from './socket.js';

let cronJob = null;

// Thresholds (in hours)
const DELAY_THRESHOLDS = {
  assigned_no_pickup: 6,    // Assigned/accepted but not picked up after 6h
  in_transit_too_long: 3,   // Picked up / in transit but not delivered after 3h
};

/**
 * Start the delay-checker cron (every 30 minutes)
 */
export function startDeliveryDelayChecker() {
  if (cronJob) return;

  cronJob = cron.schedule('*/30 * * * *', async () => {
    console.log('[DelayChecker] Running delivery delay check…');
    try {
      await checkDeliveryDelays();
    } catch (err) {
      console.error('[DelayChecker] Error:', err.message);
    }
  });

  console.log('[DelayChecker] Cron scheduled — every 30 minutes');
}

/**
 * Core logic — find delayed orders and send notifications
 */
async function checkDeliveryDelays() {
  const now = new Date();

  // ── 1. Orders past their estimated_delivery_at or scheduled_at ──
  const overdueOrders = await query(`
    SELECT o.id, o.order_number, o.tenant_id, o.driver_id, o.status,
           o.recipient_name, o.recipient_address, o.scheduled_at,
           o.estimated_delivery_at, o.created_at, o.picked_up_at,
           d.full_name as driver_name, d.user_id as driver_user_id
    FROM orders o
    LEFT JOIN drivers d ON o.driver_id = d.id
    WHERE o.status IN ('assigned', 'accepted', 'picked_up', 'in_transit')
      AND (
        (o.estimated_delivery_at IS NOT NULL AND o.estimated_delivery_at < NOW())
        OR (o.scheduled_at IS NOT NULL AND o.scheduled_at < NOW())
      )
  `);

  // ── 2. Orders stuck too long without progress ──
  const stuckAssigned = await query(`
    SELECT o.id, o.order_number, o.tenant_id, o.driver_id, o.status,
           o.recipient_name, o.recipient_address, o.scheduled_at,
           o.estimated_delivery_at, o.created_at, o.picked_up_at,
           d.full_name as driver_name, d.user_id as driver_user_id,
           TIMESTAMPDIFF(HOUR, COALESCE(
             (SELECT MAX(osl.created_at) FROM order_status_logs osl WHERE osl.order_id = o.id),
             o.created_at
           ), NOW()) as hours_since_last_update
    FROM orders o
    LEFT JOIN drivers d ON o.driver_id = d.id
    WHERE o.status IN ('assigned', 'accepted')
      AND o.estimated_delivery_at IS NULL
      AND o.scheduled_at IS NULL
      AND TIMESTAMPDIFF(HOUR, COALESCE(
        (SELECT MAX(osl.created_at) FROM order_status_logs osl WHERE osl.order_id = o.id),
        o.created_at
      ), NOW()) >= ?
  `, [DELAY_THRESHOLDS.assigned_no_pickup]);

  const stuckInTransit = await query(`
    SELECT o.id, o.order_number, o.tenant_id, o.driver_id, o.status,
           o.recipient_name, o.recipient_address, o.scheduled_at,
           o.estimated_delivery_at, o.created_at, o.picked_up_at,
           d.full_name as driver_name, d.user_id as driver_user_id,
           TIMESTAMPDIFF(HOUR, COALESCE(o.picked_up_at, o.created_at), NOW()) as hours_in_transit
    FROM orders o
    LEFT JOIN drivers d ON o.driver_id = d.id
    WHERE o.status IN ('picked_up', 'in_transit')
      AND o.estimated_delivery_at IS NULL
      AND o.scheduled_at IS NULL
      AND TIMESTAMPDIFF(HOUR, COALESCE(o.picked_up_at, o.created_at), NOW()) >= ?
  `, [DELAY_THRESHOLDS.in_transit_too_long]);

  // Merge all delayed orders, deduplicate by order id
  const allDelayed = new Map();
  for (const o of overdueOrders) {
    allDelayed.set(o.id, { ...o, reason: 'overdue', detail: `Past ${o.estimated_delivery_at ? 'estimated' : 'scheduled'} delivery time` });
  }
  for (const o of stuckAssigned) {
    if (!allDelayed.has(o.id)) {
      allDelayed.set(o.id, { ...o, reason: 'no_pickup', detail: `Assigned ${o.hours_since_last_update}h ago — not yet picked up` });
    }
  }
  for (const o of stuckInTransit) {
    if (!allDelayed.has(o.id)) {
      allDelayed.set(o.id, { ...o, reason: 'slow_transit', detail: `In transit for ${o.hours_in_transit}h — not yet delivered` });
    }
  }

  if (allDelayed.size === 0) {
    console.log('[DelayChecker] No delayed orders found.');
    return;
  }

  console.log(`[DelayChecker] Found ${allDelayed.size} delayed order(s). Sending notifications…`);

  // ── Check which orders were already notified recently (within last 2 hours) ──
  const orderIds = [...allDelayed.keys()];
  let recentlyNotified = new Set();
  try {
    const recent = await query(
      `SELECT DISTINCT order_id FROM user_notifications
       WHERE type = 'delivery_delay' AND order_id IN (${orderIds.map(() => '?').join(',')})
         AND created_at > DATE_SUB(NOW(), INTERVAL 2 HOUR)`,
      orderIds
    );
    recentlyNotified = new Set(recent.map(r => r.order_id));
  } catch (_) { /* table may not have type column — proceed anyway */ }

  let notifiedCount = 0;

  for (const [orderId, order] of allDelayed) {
    if (recentlyNotified.has(orderId)) continue;

    try {
      await notifyDelay(order);
      notifiedCount++;
    } catch (err) {
      console.error(`[DelayChecker] Failed to notify for order ${order.order_number}:`, err.message);
    }
  }

  console.log(`[DelayChecker] Sent delay notifications for ${notifiedCount} order(s).`);
}

/**
 * Send delay notifications for a single order
 */
async function notifyDelay(order) {
  const { tenant_id: tenantId, driver_user_id: driverUserId, order_number: orderNumber, driver_name: driverName } = order;

  const driverTitle = '⏰ Delivery Delayed';
  const driverBody = `Order ${orderNumber} to ${order.recipient_name || 'customer'} is delayed. ${order.detail}. Please update the status or contact dispatch.`;

  const adminTitle = '⚠️ Delivery Delay Alert';
  const adminBody = `Order ${orderNumber} — ${driverName || 'Unassigned driver'}: ${order.detail}`;

  // ── Notify driver (in-app + push + FCM) ──
  if (driverUserId) {
    await createInAppNotification({
      tenantId,
      userId: driverUserId,
      title: driverTitle,
      body: driverBody,
      type: 'delivery_delay',
      icon: '⏰',
      link: '/driver/orders',
      orderId: order.id,
    }).catch(() => {});

    await sendPushToUser(driverUserId, {
      title: driverTitle,
      body: driverBody,
      url: '/driver/orders',
      tag: `delay-${order.id}`,
      data: { orderId: order.id, orderNumber },
    }).catch(() => {});

    await sendFCMToUser(driverUserId, {
      title: driverTitle,
      body: driverBody,
      url: '/driver/orders',
      tag: `delay-${order.id}`,
      data: { orderId: order.id, orderNumber },
    }).catch(() => {});
  }

  // ── Notify tenant admin/ops team (in-app + push + FCM) ──
  const admins = await query(
    "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin', 'manager', 'dispatcher')",
    [tenantId]
  );

  for (const admin of admins) {
    await createInAppNotification({
      tenantId,
      userId: admin.id,
      title: adminTitle,
      body: adminBody,
      type: 'delivery_delay',
      icon: '⚠️',
      link: `/orders`,
      orderId: order.id,
    }).catch(() => {});

    await sendPushToUser(admin.id, {
      title: adminTitle,
      body: adminBody,
      url: '/orders',
      tag: `admin-delay-${order.id}`,
      data: { orderId: order.id, orderNumber },
    }).catch(() => {});

    await sendFCMToUser(admin.id, {
      title: adminTitle,
      body: adminBody,
      url: '/orders',
      tag: `admin-delay-${order.id}`,
      data: { orderId: order.id, orderNumber },
    }).catch(() => {});
  }

  // ── Socket.io real-time event to tenant dashboard ──
  try {
    const io = getIO();
    io.to(`tenant:${tenantId}`).emit('order:delivery-delayed', {
      orderId: order.id,
      orderNumber,
      driverName: driverName || null,
      reason: order.reason,
      detail: order.detail,
      timestamp: new Date().toISOString(),
    });
  } catch (_) {}
}

/**
 * Manual trigger for testing
 */
export async function runDelayCheckNow() {
  return checkDeliveryDelays();
}
