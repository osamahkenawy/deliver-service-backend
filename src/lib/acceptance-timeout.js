/**
 * acceptance-timeout.js — Auto-unassign orders not accepted within timeout
 *
 * Runs every 5 minutes. For each tenant:
 *  1. Reads `order_accept_timeout_minutes` from settings (default: 30)
 *  2. Finds orders in 'assigned' status older than the timeout
 *  3. Un-assigns the driver, returns order to 'pending'
 *  4. Notifies tenant admins via in-app notification + socket
 */

import cron from 'node-cron';
import { query, execute } from './database.js';
import { createInAppNotification } from './notify.js';
import { getIO } from './socket.js';

const DEFAULT_TIMEOUT_MINUTES = 30;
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

async function checkStaleAssignments() {
  const tenants = await query('SELECT id, name FROM tenants WHERE is_active = TRUE');

  for (const tenant of tenants) {
    try {
      await processTenantsStaleOrders(tenant);
    } catch (err) {
      console.error(`[AcceptTimeout] tenant ${tenant.id}:`, err.message);
    }
  }
}

async function processTenantsStaleOrders(tenant) {
  // Read per-tenant timeout (or use default)
  const [setting] = await query(
    "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'order_accept_timeout_minutes'",
    [tenant.id]
  );
  const timeoutMin = parseInt(setting?.value, 10) || DEFAULT_TIMEOUT_MINUTES;

  // 0 means disabled
  if (timeoutMin <= 0) return;

  // Find assigned orders that have exceeded the timeout
  // Use order_assignments.assigned_at for accurate timing
  const staleOrders = await query(
    `SELECT o.id, o.order_number, o.driver_id, d.full_name as driver_name,
            oa.assigned_at
     FROM orders o
     JOIN drivers d ON d.id = o.driver_id
     LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.is_current = TRUE
     WHERE o.tenant_id = ? AND o.status = 'assigned'
       AND (
         (oa.assigned_at IS NOT NULL AND oa.assigned_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
         OR
         (oa.assigned_at IS NULL AND o.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
       )`,
    [tenant.id, timeoutMin, timeoutMin]
  );

  if (!staleOrders.length) return;

  console.log(`[AcceptTimeout] tenant ${tenant.id}: ${staleOrders.length} stale assigned order(s)`);

  for (const order of staleOrders) {
    const driverId = order.driver_id;

    // Un-assign driver, return to pending
    await execute(
      "UPDATE orders SET driver_id = NULL, status = 'pending' WHERE id = ? AND status = 'assigned'",
      [order.id]
    );

    // Mark assignment as no longer current
    await execute(
      'UPDATE order_assignments SET is_current = FALSE WHERE order_id = ? AND is_current = TRUE',
      [order.id]
    );

    // Log the timeout
    await execute(
      "INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, 'pending', NULL, ?)",
      [order.id, `Auto-unassigned: driver ${order.driver_name} did not accept within ${timeoutMin} min`]
    );

    // Release driver if no other active orders
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','picked_up','in_transit')",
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
        body: `Order ${order.order_number} was unassigned from ${order.driver_name} — no response within ${timeoutMin} min`,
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

    console.log(`[AcceptTimeout] Order ${order.order_number} unassigned from ${order.driver_name} (${timeoutMin}min timeout)`);
  }
}
