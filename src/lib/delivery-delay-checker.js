/**
 * delivery-delay-checker.js — Driver Delivery Delay Monitor
 *
 * Runs a periodic cron job (every 30 minutes) that:
 *  1. Finds orders that are assigned/accepted/picked_up/in_transit but not yet delivered
 *  2. Checks if the order has exceeded the expected delivery window:
 *     - If `estimated_delivery_at` is set and past → overdue
 *     - If `scheduled_at` is set and past → overdue
 *     - If order has been in_transit or picked_up for more than a configurable threshold (default: 3 hours) → delayed
 *     - If order has been assigned/accepted for more than a configurable threshold (default: 6 hours) without pickup → delayed
 *     (Settings › Automation › "Late order alerts", lib/automation.js: switched off per company, or other hours)
 *  3. Sends in-app + push notifications to the driver and tenant admin/ops team
 *  4. Tracks which orders have already been notified to avoid duplicate alerts
 */

import cron from 'node-cron';
import { query, execute } from './database.js';
import { createInAppNotification } from './notify.js';
import { sendPushToUser, sendPushToTenant } from './push.js';
import { sendFCMToUser } from './firebase.js';
import { getIO } from './socket.js';
import { isSplitOpen } from './pickup-assignment.js';
import { getAutomationByTenant, AUTOMATION_DEFAULTS } from './automation.js';
import { setOffSql } from './order-status.js';
import { atWarehouseSql } from './warehouses.js';

// Who collects the order, when it isn't its delivery driver (lib/pickup-assignment.js)
const PICKUP_COLS = `o.pickup_driver_id, o.pickup_driver_explicit, o.pickup_status,
           pd.full_name as pickup_driver_name, pd.user_id as pickup_driver_user_id`;

let cronJob = null;
let isRunning = false; // re-entry guard — if a tick is still running, skip the next

// Hard caps to keep memory + DB pressure bounded under load
const MAX_ORDERS_PER_TICK = 500;     // never process more than this in one cron run
const HISTORY_CHUNK_SIZE  = 200;     // chunk size for `WHERE order_id IN (...)`
const ADMIN_CACHE_TTL_MS  = 5 * 60_000; // cache admin lookup per tenant for 5 min
const tenantAdminCache = new Map();  // Map<tenantId, { ids:number[], at:number }>

/**
 * Start the delay-checker cron (every 30 minutes)
 */
export function startDeliveryDelayChecker() {
  if (cronJob) return;

  cronJob = cron.schedule('*/30 * * * *', async () => {
    if (isRunning) {
      console.warn('[DelayChecker] Previous run still in progress — skipping this tick.');
      return;
    }
    isRunning = true;
    const startedAt = Date.now();
    console.log('[DelayChecker] Running delivery delay check…');
    try {
      await checkDeliveryDelays();
    } catch (err) {
      console.error('[DelayChecker] Error:', err.message);
    } finally {
      isRunning = false;
      console.log(`[DelayChecker] Tick finished in ${Date.now() - startedAt}ms`);
    }
  });

  console.log('[DelayChecker] Cron scheduled — every 30 minutes');
}

/**
 * Core logic — find delayed orders and send notifications
 */
async function checkDeliveryDelays() {
  const now = new Date();

  // Per company: alerts on or off, and after how many hours (assigned not picked up / not delivered).
  // The queries use the shortest limit any company has; each order is then held to its own company's.
  const automation = await getAutomationByTenant();
  const alertsFor = (tenantId) => (automation.get(tenantId) || AUTOMATION_DEFAULTS).lateAlerts;
  const switchedOn = [...automation.values()].map(c => c.lateAlerts).filter(a => a.enabled);
  const minAssignedHours = Math.min(AUTOMATION_DEFAULTS.lateAlerts.assignedHours, ...switchedOn.map(a => a.assignedHours));
  const minTransitHours = Math.min(AUTOMATION_DEFAULTS.lateAlerts.transitHours, ...switchedOn.map(a => a.transitHours));

  // ── 1. Orders past their estimated_delivery_at or scheduled_at ──
  const overdueOrders = await query(`
    SELECT o.id, o.order_number, o.tenant_id, o.driver_id, o.status,
           o.recipient_name, o.recipient_address, o.scheduled_at,
           o.estimated_delivery_at, o.created_at, o.picked_up_at,
           d.full_name as driver_name, d.user_id as driver_user_id,
           ${PICKUP_COLS}
    FROM orders o
    LEFT JOIN drivers d ON o.driver_id = d.id
    LEFT JOIN drivers pd ON o.pickup_driver_id = pd.id
    WHERE o.status IN ('assigned', 'accepted', 'pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery')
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
           ${PICKUP_COLS},
           TIMESTAMPDIFF(HOUR, COALESCE(
             (SELECT MAX(osl.created_at) FROM order_status_logs osl WHERE osl.order_id = o.id),
             o.created_at
           ), NOW()) as hours_since_last_update
    FROM orders o
    LEFT JOIN drivers d ON o.driver_id = d.id
    LEFT JOIN drivers pd ON o.pickup_driver_id = pd.id
    WHERE o.status IN ('assigned', 'accepted', 'pickup_assigned')
      AND o.estimated_delivery_at IS NULL
      AND o.scheduled_at IS NULL
      AND TIMESTAMPDIFF(HOUR, COALESCE(
        (SELECT MAX(osl.created_at) FROM order_status_logs osl WHERE osl.order_id = o.id),
        o.created_at
      ), NOW()) >= ?
  `, [minAssignedHours]);

  // (on its way: a parcel waiting in a warehouse is not late; Out for delivery counts from when it left)
  const stuckInTransit = await query(`
    SELECT o.id, o.order_number, o.tenant_id, o.driver_id, o.status,
           o.recipient_name, o.recipient_address, o.scheduled_at,
           o.estimated_delivery_at, o.created_at, o.picked_up_at,
           d.full_name as driver_name, d.user_id as driver_user_id,
           TIMESTAMPDIFF(HOUR, ${setOffSql('o')}, NOW()) as hours_in_transit
    FROM orders o
    LEFT JOIN drivers d ON o.driver_id = d.id
    WHERE o.status IN ('picked_up', 'in_transit', 'out_for_delivery') AND NOT ${atWarehouseSql('o')}
      AND o.estimated_delivery_at IS NULL
      AND o.scheduled_at IS NULL
      AND TIMESTAMPDIFF(HOUR, ${setOffSql('o')}, NOW()) >= ?
  `, [minTransitHours]);

  // Merge all delayed orders, deduplicate by order id
  const allDelayed = new Map();
  for (const o of overdueOrders) {
    if (!alertsFor(o.tenant_id).enabled) continue;
    allDelayed.set(o.id, { ...o, reason: 'overdue', detail: `Past ${o.estimated_delivery_at ? 'estimated' : 'scheduled'} delivery time` });
  }
  for (const o of stuckAssigned) {
    const alerts = alertsFor(o.tenant_id);
    if (!alerts.enabled || o.hours_since_last_update < alerts.assignedHours) continue;
    if (!allDelayed.has(o.id)) {
      allDelayed.set(o.id, { ...o, reason: 'no_pickup', detail: `Assigned ${o.hours_since_last_update}h ago — not yet picked up` });
    }
  }
  for (const o of stuckInTransit) {
    const alerts = alertsFor(o.tenant_id);
    if (!alerts.enabled || o.hours_in_transit < alerts.transitHours) continue;
    if (!allDelayed.has(o.id)) {
      allDelayed.set(o.id, { ...o, reason: 'slow_transit', detail: `In transit for ${o.hours_in_transit}h — not yet delivered` });
    }
  }

  if (allDelayed.size === 0) {
    console.log('[DelayChecker] No delayed orders found.');
    return;
  }

  // ── N2: Stop alerting on stale orders (> MAX_AGE_HOURS old).
  //        These are abandoned/lost — not "delayed". Should be cleaned up
  //        by the stale-order job, not flooded into the inbox.
  const MAX_AGE_HOURS = 48;
  for (const [orderId, order] of [...allDelayed]) {
    const ageHours = (Date.now() - new Date(order.created_at).getTime()) / 36e5;
    if (ageHours > MAX_AGE_HOURS) {
      allDelayed.delete(orderId);
    }
  }

  if (allDelayed.size === 0) {
    console.log('[DelayChecker] All delayed orders are stale (>48h) — skipping.');
    return;
  }

  console.log(`[DelayChecker] Found ${allDelayed.size} delayed order(s). Applying escalation…`);

  // Hard cap: never process more than MAX_ORDERS_PER_TICK in a single tick.
  // Anything truncated will be picked up next run.
  if (allDelayed.size > MAX_ORDERS_PER_TICK) {
    console.warn(`[DelayChecker] Capping ${allDelayed.size} orders → ${MAX_ORDERS_PER_TICK} for this tick.`);
    const trimmed = new Map();
    let i = 0;
    for (const [id, o] of allDelayed) {
      if (i++ >= MAX_ORDERS_PER_TICK) break;
      trimmed.set(id, o);
    }
    allDelayed.clear();
    for (const [id, o] of trimmed) allDelayed.set(id, o);
  }

  // ── N1: Escalation backoff. Notify once, then 4h, 12h, 24h, then stop.
  //        Look up how many alerts already exist per order and the latest
  //        timestamp; only fire if the required gap has elapsed.
  const orderIds = [...allDelayed.keys()];
  // Map<orderId, { count, lastNotifiedMs }>
  const history = new Map();
  try {
    // Chunk the IN() to keep prepared-statement param count + plan size sane.
    for (let i = 0; i < orderIds.length; i += HISTORY_CHUNK_SIZE) {
      const chunk = orderIds.slice(i, i + HISTORY_CHUNK_SIZE);
      const rows = await query(
        `SELECT order_id, COUNT(*) AS cnt, MAX(created_at) AS last_at
           FROM user_notifications
          WHERE type = 'delivery_delay'
            AND order_id IN (${chunk.map(() => '?').join(',')})
          GROUP BY order_id`,
        chunk
      );
      for (const r of rows) {
        history.set(r.order_id, {
          count: Number(r.cnt) || 0,
          lastNotifiedMs: r.last_at ? new Date(r.last_at).getTime() : 0,
        });
      }
    }
  } catch (_) { /* table may not have type column — proceed anyway */ }

  // Required gap (ms) before sending the Nth+1 alert
  const ESCALATION_GAPS_MS = [
    0,             // 1st alert: send immediately
    4  * 3600_000, // 2nd alert: 4h after 1st
    12 * 3600_000, // 3rd alert: 12h after 2nd
    24 * 3600_000, // 4th alert: 24h after 3rd
  ];
  const MAX_ALERTS_PER_ORDER = ESCALATION_GAPS_MS.length;

  let notifiedCount = 0;
  let suppressedDup = 0;
  let suppressedMax = 0;

  for (const [orderId, order] of allDelayed) {
    const h = history.get(orderId) || { count: 0, lastNotifiedMs: 0 };

    if (h.count >= MAX_ALERTS_PER_ORDER) {
      suppressedMax++;
      continue;
    }
    const requiredGap = ESCALATION_GAPS_MS[h.count];
    if (h.lastNotifiedMs && (Date.now() - h.lastNotifiedMs) < requiredGap) {
      suppressedDup++;
      continue;
    }

    try {
      await notifyDelay(order);
      notifiedCount++;
    } catch (err) {
      console.error(`[DelayChecker] Failed to notify for order ${order.order_number}:`, err.message);
    }
  }

  console.log(
    `[DelayChecker] Notified ${notifiedCount} | suppressed (within backoff) ${suppressedDup} | suppressed (max alerts reached) ${suppressedMax}`
  );
}

/**
 * Send delay notifications for a single order
 */
async function notifyDelay(order) {
  // Still waiting for another driver's pickup: the delay is the pickup driver's to answer
  if (isSplitOpen(order)) {
    order = {
      ...order,
      driver_user_id: order.pickup_driver_user_id, driver_name: order.pickup_driver_name,
      detail: `${order.detail} (pickup by ${order.pickup_driver_name || 'the pickup driver'})`,
    };
  }
  const { tenant_id: tenantId, driver_user_id: driverUserId, order_number: orderNumber, driver_name: driverName } = order;

  // N12: plain titles (no emoji) — UI renders the icon separately.
  const driverTitle = 'Delivery Delayed';
  const driverBody = `Order ${orderNumber} to ${order.recipient_name || 'customer'} is delayed. ${order.detail}. Please update the status or contact dispatch.`;

  const adminTitle = 'Delivery Delay Alert';
  const adminBody = `Order ${orderNumber} — ${driverName || 'Unassigned driver'}: ${order.detail}`;

  // ── Notify driver (in-app + push + FCM) ──
  if (driverUserId) {
    await createInAppNotification({
      tenantId,
      userId: driverUserId,
      title: driverTitle,
      body: driverBody,
      type: 'delivery_delay',
      icon: 'clock',
      link: '/driver/orders',
      orderId: order.id,
    }).catch(() => {});

    await sendPushToUser(driverUserId, {
      title: driverTitle,
      body: driverBody,
      url: '/driver/orders',
      tag: `delay-${order.id}`,
      data: { orderId: order.id, orderNumber, route: 'OrderDetails', type: 'delivery_delay' },
    }).catch(() => {});

    await sendFCMToUser(driverUserId, {
      title: driverTitle,
      body: driverBody,
      url: '/driver/orders',
      tag: `delay-${order.id}`,
      data: { orderId: String(order.id), orderNumber, route: 'OrderDetails', type: 'delivery_delay' },
    }).catch(() => {});
  }

  // ── Notify tenant admin/ops team (in-app + push + FCM) ──
  // N6: limit to admin + manager only. Dispatchers also see live alerts via
  //     the Socket.io tenant room emit at the bottom of this function, so
  //     they don't need a personal notification row each.
  // Cache admin lookup per tenant to avoid repeating the same SELECT for
  // every delayed order in a busy tenant.
  const cached = tenantAdminCache.get(tenantId);
  let admins;
  if (cached && (Date.now() - cached.at) < ADMIN_CACHE_TTL_MS) {
    admins = cached.ids.map(id => ({ id }));
  } else {
    admins = await query(
      "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin', 'manager')",
      [tenantId]
    );
    tenantAdminCache.set(tenantId, { ids: admins.map(a => a.id), at: Date.now() });
  }

  for (const admin of admins) {
    await createInAppNotification({
      tenantId,
      userId: admin.id,
      title: adminTitle,
      body: adminBody,
      type: 'delivery_delay',
      icon: 'warning',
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
