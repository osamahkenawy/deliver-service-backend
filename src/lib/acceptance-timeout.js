/**
 * acceptance-timeout.js — Auto-unassign orders not accepted within timeout
 *
 * Runs every 5 minutes. For each tenant:
 *  1. Reads Settings › Automation (lib/automation.js): switched off → nothing; else the limit
 *     `order_accept_timeout_minutes` (default 30)
 *  2. Finds orders in 'assigned' status older than the timeout, due today or earlier
 *  3. Un-assigns the driver, returns order to 'pending'
 *  4. Notifies tenant admins via in-app notification + socket
 *
 * Due: orders.delivery_date (the company's day the order is planned for, set when it's assigned) is
 * today or earlier where the company is, or not set. An order planned for a later day stays with its
 * driver until that day. On the day, one assigned before the day began counts from when the driver's
 * app first sent a location that day (driver_locations), so tomorrow's run isn't taken back at
 * midnight or before the driver starts; with no location that day it waits, and goes back once the
 * day has passed.
 */

import cron from 'node-cron';
import { query, execute } from './database.js';
import { createInAppNotification } from './notify.js';
import { getIO } from './socket.js';
import { dispatchOrderWebhooks } from './webhook-dispatcher.js';
import { splitOpenSql, afterDeliveryDriverChange } from './pickup-assignment.js';
import { getAutomation } from './automation.js';
import { companyToday, ensureOutForDeliveryStatus } from './order-status.js';
import { validTimeZone, localMidnight } from './report-period.js';

let cronJob = null;

export function startAcceptanceTimeout() {
  if (cronJob) return;

  cronJob = cron.schedule('*/5 * * * *', async () => {
    try {
      await checkStaleAssignments();
    } catch (err) {
      console.error('[AcceptTimeout] Error:', err.message);
    }
  });

  console.log('[AcceptTimeout] Cron started — checking every 5 minutes');
}

// (exported so a test can run one pass without the cron)
export async function checkStaleAssignments() {
  const tenants = await query('SELECT id, name, timezone FROM tenants WHERE is_active = TRUE');
  // orders.delivery_date comes with the order steps (lib/order-status.js)
  const withDays = await ensureOutForDeliveryStatus();

  for (const tenant of tenants) {
    try {
      await processTenantsStaleOrders(tenant, withDays);
    } catch (err) {
      console.error(`[AcceptTimeout] tenant ${tenant.id}:`, err.message);
    }
  }
}

async function processTenantsStaleOrders(tenant, withDays) {
  // Settings › Automation › "Take back orders a driver doesn't accept"
  const { acceptTimeout } = await getAutomation(tenant.id);
  if (!acceptTimeout.enabled) return;
  const timeoutMin = acceptTimeout.minutes;

  // Due today or earlier on the company's clock (see the top of this file). Times are counted back
  // from the database's NOW(), so they hold whatever time zone the database runs in.
  const tz = validTimeZone(tenant.timezone || 'Asia/Dubai');
  const today = companyToday(tz);
  let dueSql = '';
  const dueParams = [];
  if (withDays) {
    const [y, m, d] = today.split('-').map(Number);
    const sinceDayStart = Math.max(0, Math.round((Date.now() - localMidnight(tz, y, m - 1, d)) / 1000));
    dueSql = `
       AND (o.delivery_date IS NULL OR o.delivery_date <= ?)
       AND NOT (
         o.delivery_date = ? AND COALESCE(oa.assigned_at, o.updated_at) < DATE_SUB(NOW(), INTERVAL ? SECOND)
         AND NOT EXISTS (SELECT 1 FROM driver_locations dl
                         WHERE dl.driver_id = o.driver_id
                           AND dl.recorded_at >= DATE_SUB(NOW(), INTERVAL ? SECOND)
                           AND dl.recorded_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
       )`;
    dueParams.push(today, today, sinceDayStart, sinceDayStart, timeoutMin);
  }

  // Find assigned orders that have exceeded the timeout
  // Use order_assignments.assigned_at for accurate timing
  const staleOrders = await query(
    `SELECT o.id, o.order_number, o.driver_id, d.full_name as driver_name,
            oa.assigned_at${withDays ? ', o.delivery_date' : ''}
     FROM orders o
     JOIN drivers d ON d.id = o.driver_id
     LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.is_current = TRUE
     WHERE o.tenant_id = ? AND o.status = 'assigned'
       -- not while another driver's pickup is open: the delivery driver gets the order when it's picked up
       AND NOT ${splitOpenSql('o')}
       AND (
         (oa.assigned_at IS NOT NULL AND oa.assigned_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
         OR
         (oa.assigned_at IS NULL AND o.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
       )${dueSql}`,
    [tenant.id, timeoutMin, timeoutMin, ...dueParams]
  );

  if (!staleOrders.length) return;

  console.log(`[AcceptTimeout] tenant ${tenant.id}: ${staleOrders.length} stale assigned order(s)`);

  for (const order of staleOrders) {
    const driverId = order.driver_id;
    // An order whose planned day has passed: said so, the timeout isn't what took it back
    const day = order.delivery_date ? String(order.delivery_date).slice(0, 10) : null;
    const why = day && day < today ? `did not accept by the end of its delivery day (${day})` : `did not accept within ${timeoutMin} min`;

    // Un-assign driver, return to pending
    const unassigned = await execute(
      "UPDATE orders SET driver_id = NULL, status = 'pending' WHERE id = ? AND status = 'assigned'",
      [order.id]
    );
    // No event for pending, but reported so a re-assignment soon after is still sent
    if (unassigned.affectedRows) dispatchOrderWebhooks({ tenantId: tenant.id, orderId: order.id, status: 'pending' });
    // A pickup left over from this driver goes with them
    if (unassigned.affectedRows) await afterDeliveryDriverChange({ tenantId: tenant.id, orderId: order.id, oldDriverId: driverId, newDriverId: null });

    // Mark assignment as no longer current
    await execute(
      'UPDATE order_assignments SET is_current = FALSE WHERE order_id = ? AND is_current = TRUE',
      [order.id]
    );

    // Log the timeout
    await execute(
      "INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, 'pending', NULL, ?)",
      [order.id, `Auto-unassigned: driver ${order.driver_name} ${why}`]
    );

    // Release driver if no other active orders
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')",
      [driverId]
    );
    if (!activeCount?.cnt || activeCount.cnt === 0) {
      await execute("UPDATE drivers SET status = 'available' WHERE id = ? AND status = 'busy'", [driverId]);
    }

    // Notify tenant admins
    const admins = await query(
      "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher') AND is_active = TRUE",
      [tenant.id]
    );
    for (const admin of admins) {
      await createInAppNotification({
        tenantId: tenant.id,
        userId: admin.id,
        title: 'Order auto-unassigned',
        body: day && day < today
          ? `Order ${order.order_number} was unassigned from ${order.driver_name}: not accepted on its delivery day (${day})`
          : `Order ${order.order_number} was unassigned from ${order.driver_name} — no response within ${timeoutMin} min`,
        type: 'warning',
        icon: '⏰',
        link: `/orders`,
        orderId: order.id,
      });
    }

    // Broadcast via socket so Live Map updates immediately
    const io = getIO();
    if (io) {
      io.to(`tenant:${tenant.id}`).emit('order:status-changed', {
        orderId: order.id,
        orderNumber: order.order_number,
        status: 'pending',
        reason: 'acceptance_timeout',
      });
    }

    console.log(`[AcceptTimeout] Order ${order.order_number} unassigned from ${order.driver_name} (${day && day < today ? `delivery day ${day} passed` : `${timeoutMin}min timeout`})`);
  }
}
