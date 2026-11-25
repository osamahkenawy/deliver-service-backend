/**
 * Multi-Stop Delivery Routes
 * 
 * Handles:
 *  1. Creating orders with multiple stops
 *  2. Managing individual stop status (arrived → completed/failed/skipped)
 *  3. Driver route: aggregated view of all pending stops across assigned orders
 *  4. Reordering stops within an order
 *  5. Adding/removing stops from an existing order
 *
 * Mounted at: /api/orders (embedded in orders context)
 * Standalone: /api/multi-stop
 */
import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { staffOnly, ownOrder, orderOf } from '../middleware/driver-scope.js';
import { optimizeStops, getRouteMulti, optimizeStopsStraight, straightPath } from '../lib/routing.js';
import { notifyStatusChange } from '../lib/notify.js';
import { dispatchOrderWebhooks, dispatchReturnWebhook } from '../lib/webhook-dispatcher.js';
import { onOrderDelivered, onOrderFailed } from '../lib/order-lifecycle.js';
import { driverStepRefusal, stepName } from '../lib/driver-steps.js';

const router = express.Router();
router.use(authMiddleware);
// Driver privacy (2026-11-14, middleware/driver-scope.js): a driver reads, completes and reorders only the stops of their
// own orders; adding, editing and deleting stops is staff work.

/* ═══════════════════════════════════════════════════════════════
   ENSURE SCHEMA — idempotent table creation on startup
   ═══════════════════════════════════════════════════════════════ */
async function ensureOrderStopsTable() {
  await execute(`
    CREATE TABLE IF NOT EXISTS order_stops (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      order_id INT NOT NULL,
      sequence_number INT NOT NULL DEFAULT 1,
      stop_type ENUM('pickup','delivery','return') DEFAULT 'delivery',
      contact_name VARCHAR(255),
      contact_phone VARCHAR(50),
      address TEXT NOT NULL,
      area VARCHAR(100),
      emirate VARCHAR(100) DEFAULT 'Dubai',
      lat DECIMAL(10,8) DEFAULT NULL,
      lng DECIMAL(11,8) DEFAULT NULL,
      special_instructions TEXT,
      cod_amount DECIMAL(10,2) DEFAULT 0.00,
      cod_collected TINYINT DEFAULT 0,
      status ENUM('pending','arrived','completed','failed','skipped') DEFAULT 'pending',
      arrived_at TIMESTAMP NULL DEFAULT NULL,
      completed_at TIMESTAMP NULL DEFAULT NULL,
      failed_at TIMESTAMP NULL DEFAULT NULL,
      failure_reason VARCHAR(500),
      signature_url VARCHAR(500),
      proof_photo_url VARCHAR(500),
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_order_stops_order (order_id),
      INDEX idx_order_stops_tenant (tenant_id),
      INDEX idx_order_stops_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}
ensureOrderStopsTable().catch(e => console.error('order_stops schema:', e.message));


/* ═══════════════════════════════════════════════════════════════
   1. GET /api/multi-stop/orders/:orderId/stops
      Fetch all stops for an order (sorted by sequence)
   ═══════════════════════════════════════════════════════════════ */
router.get('/orders/:orderId/stops', ownOrder(orderOf.param('orderId')), async (req, res) => {
  try {
    const stops = await query(
      `SELECT * FROM order_stops
       WHERE order_id = ? AND tenant_id = ?
       ORDER BY sequence_number ASC`,
      [req.params.orderId, req.tenantId]
    );
    // Also get the parent order summary
    const [order] = await query(
      `SELECT id, order_number, status, is_multi_stop, total_stops, completed_stops,
              sender_name, sender_phone, sender_address, sender_lat, sender_lng,
              driver_id, cod_amount, delivery_fee
       FROM orders WHERE id = ? AND tenant_id = ?`,
      [req.params.orderId, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    return res.json({ success: true, data: { order, stops } });
  } catch (err) {
    console.error('Get order stops error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch stops' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   2. POST /api/multi-stop/orders/:orderId/stops
      Add one or more stops to an order
      Body: { stops: [{ contact_name, contact_phone, address, ... }] }
   ═══════════════════════════════════════════════════════════════ */
router.post('/orders/:orderId/stops', staffOnly, async (req, res) => {
  try {
    const { stops } = req.body;
    if (!Array.isArray(stops) || !stops.length) {
      return res.status(400).json({ success: false, message: 'stops array is required' });
    }

    // Plan gate: check multi-stop feature
    if (req.subscription && !req.subscription.bypass) {
      const multiAllowed = req.subscription.features?.multi_stop;
      if (!multiAllowed) {
        return res.status(403).json({
          success: false,
          upgrade_required: true,
          feature: 'multi_stop',
          current_plan: req.subscription.plan,
          message: 'Multi-stop orders require the Growth plan or higher.',
        });
      }
    }

    const [order] = await query(
      'SELECT id, tenant_id FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.orderId, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Get current max sequence
    const [maxSeq] = await query(
      'SELECT COALESCE(MAX(sequence_number), 0) as maxSeq FROM order_stops WHERE order_id = ?',
      [req.params.orderId]
    );
    let seq = maxSeq.maxSeq;

    const insertedIds = [];
    for (const stop of stops) {
      if (!stop.address) continue;
      seq++;
      const result = await execute(
        `INSERT INTO order_stops
         (tenant_id, order_id, sequence_number, stop_type, contact_name, contact_phone,
          address, area, emirate, lat, lng, special_instructions, cod_amount, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.tenantId, req.params.orderId, seq,
          stop.stop_type || 'delivery',
          stop.contact_name || null, stop.contact_phone || null,
          stop.address, stop.area || null, stop.emirate || 'Dubai',
          stop.lat || null, stop.lng || null,
          stop.special_instructions || null,
          parseFloat(stop.cod_amount) || 0,
          stop.notes || null
        ]
      );
      insertedIds.push(result.insertId);
    }

    // Update order multi-stop flags
    const [countRow] = await query(
      'SELECT COUNT(*) as cnt FROM order_stops WHERE order_id = ?', [req.params.orderId]
    );
    const totalStops = countRow.cnt;
    await execute(
      'UPDATE orders SET is_multi_stop = ?, total_stops = ? WHERE id = ?',
      [totalStops > 1 ? 1 : 0, totalStops, req.params.orderId]
    );

    // If all stops were skipped (no address), return early
    if (insertedIds.length === 0) {
      return res.status(201).json({ success: true, data: [], total_stops: totalStops });
    }
    const newStops = await query(
      'SELECT * FROM order_stops WHERE id IN (?) ORDER BY sequence_number',
      [insertedIds]
    );
    return res.status(201).json({ success: true, data: newStops, total_stops: totalStops });
  } catch (err) {
    console.error('Add stops error:', err);
    return res.status(500).json({ success: false, message: 'Failed to add stops' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   3a. PUT /api/multi-stop/orders/:orderId/stops/reorder
       Reorder stops: { stop_ids: [3, 1, 2] }  — new sequence
       ⚠ MUST be registered BEFORE :stopId params
   ═══════════════════════════════════════════════════════════════ */
router.put('/orders/:orderId/stops/reorder', staffOnly, async (req, res) => {
  try {
    const { stop_ids } = req.body;
    if (!Array.isArray(stop_ids) || !stop_ids.length) {
      return res.status(400).json({ success: false, message: 'stop_ids array is required' });
    }

    // Verify all IDs belong to this order
    const existing = await query(
      'SELECT id FROM order_stops WHERE order_id = ? AND tenant_id = ?',
      [req.params.orderId, req.tenantId]
    );
    const existingIds = new Set(existing.map(s => s.id));
    for (const id of stop_ids) {
      if (!existingIds.has(id)) {
        return res.status(400).json({ success: false, message: `Stop ${id} does not belong to this order` });
      }
    }

    // Update sequences
    for (let i = 0; i < stop_ids.length; i++) {
      await execute(
        'UPDATE order_stops SET sequence_number = ? WHERE id = ? AND order_id = ?',
        [i + 1, stop_ids[i], req.params.orderId]
      );
    }

    const stops = await query(
      'SELECT * FROM order_stops WHERE order_id = ? ORDER BY sequence_number ASC',
      [req.params.orderId]
    );
    return res.json({ success: true, data: stops });
  } catch (err) {
    console.error('Reorder stops error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reorder stops' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   3b. PUT /api/multi-stop/orders/:orderId/stops/:stopId
       Update a single stop (address, instructions, etc.)
   ═══════════════════════════════════════════════════════════════ */
router.put('/orders/:orderId/stops/:stopId', staffOnly, async (req, res) => {
  try {
    const [stop] = await query(
      'SELECT * FROM order_stops WHERE id = ? AND order_id = ? AND tenant_id = ?',
      [req.params.stopId, req.params.orderId, req.tenantId]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });
    if (stop.status !== 'pending') {
      return res.status(400).json({ success: false, message: 'Can only edit pending stops' });
    }

    const {
      contact_name, contact_phone, address, area, emirate,
      lat, lng, special_instructions, cod_amount, stop_type, notes
    } = req.body;

    await execute(
      `UPDATE order_stops SET
        contact_name = COALESCE(?, contact_name),
        contact_phone = COALESCE(?, contact_phone),
        address = COALESCE(?, address),
        area = COALESCE(?, area),
        emirate = COALESCE(?, emirate),
        lat = COALESCE(?, lat),
        lng = COALESCE(?, lng),
        special_instructions = COALESCE(?, special_instructions),
        cod_amount = COALESCE(?, cod_amount),
        stop_type = COALESCE(?, stop_type),
        notes = COALESCE(?, notes)
       WHERE id = ?`,
      [
        contact_name ?? null, contact_phone ?? null, address ?? null,
        area ?? null, emirate ?? null, lat ?? null, lng ?? null,
        special_instructions ?? null,
        cod_amount != null ? parseFloat(cod_amount) : null,
        stop_type ?? null, notes ?? null,
        req.params.stopId
      ]
    );

    const [updated] = await query('SELECT * FROM order_stops WHERE id = ?', [req.params.stopId]);
    return res.json({ success: true, data: updated });
  } catch (err) {
    console.error('Update stop error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update stop' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   4. DELETE /api/multi-stop/orders/:orderId/stops/:stopId
      Remove a pending stop
   ═══════════════════════════════════════════════════════════════ */
router.delete('/orders/:orderId/stops/:stopId', staffOnly, async (req, res) => {
  try {
    const [stop] = await query(
      'SELECT * FROM order_stops WHERE id = ? AND order_id = ? AND tenant_id = ?',
      [req.params.stopId, req.params.orderId, req.tenantId]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });
    if (stop.status !== 'pending') {
      return res.status(400).json({ success: false, message: 'Can only delete pending stops' });
    }

    await execute('DELETE FROM order_stops WHERE id = ?', [req.params.stopId]);

    // Re-sequence the remaining stops
    const remaining = await query(
      'SELECT id FROM order_stops WHERE order_id = ? ORDER BY sequence_number ASC',
      [req.params.orderId]
    );
    for (let i = 0; i < remaining.length; i++) {
      await execute('UPDATE order_stops SET sequence_number = ? WHERE id = ?', [i + 1, remaining[i].id]);
    }

    // Update order multi-stop flags
    const totalStops = remaining.length;
    await execute(
      'UPDATE orders SET is_multi_stop = ?, total_stops = ? WHERE id = ?',
      [totalStops > 1 ? 1 : 0, totalStops, req.params.orderId]
    );

    return res.json({ success: true, message: 'Stop removed', total_stops: totalStops });
  } catch (err) {
    console.error('Delete stop error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete stop' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   5. PATCH /api/multi-stop/orders/:orderId/stops/:stopId/status
      Driver updates a stop: arrived → completed / failed / skipped
      Body: { status, failure_reason?, notes?, lat?, lng?, signature_url?, proof_photo_url? }
   ═══════════════════════════════════════════════════════════════ */
const STOP_TRANSITIONS = {
  pending:   ['arrived', 'skipped'],
  arrived:   ['completed', 'failed', 'skipped'],
  completed: [],
  failed:    ['pending'],  // allow retry
  skipped:   ['pending'],  // allow retry
};

router.patch('/orders/:orderId/stops/:stopId/status', ownOrder(orderOf.param('orderId')), async (req, res) => {
  try {
    const { status, failure_reason, notes, lat, lng, signature_url, proof_photo_url } = req.body;
    if (!status) return res.status(400).json({ success: false, message: 'status is required' });

    const [stop] = await query(
      'SELECT * FROM order_stops WHERE id = ? AND order_id = ? AND tenant_id = ?',
      [req.params.stopId, req.params.orderId, req.tenantId]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });

    // Validate transition
    const allowed = STOP_TRANSITIONS[stop.status] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change stop from "${stop.status}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`
      });
    }

    // Next step only (owner, Nov 13 2026; lib/driver-steps.js): a delivery stop is Completed only when its order can be
    // Delivered now (Out for Delivery, or In Transit not in a hub) and Failed only when the order can be Failed (it is
    // collected); the order's own step comes first. A closed order's stops may still catch up.
    const orderStep = (!stop.stop_type || stop.stop_type === 'delivery') ? { completed: 'delivered', failed: 'failed' }[status] : null;
    if (orderStep) {
      const [ord] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [req.params.orderId, req.tenantId]);
      const why = ord && !['delivered', 'failed', 'returned', 'cancelled'].includes(ord.status) ? driverStepRefusal(ord, orderStep) : null;
      if (why) {
        const message = why.next
          ? `The order is ${stepName(ord.status)}. Next step is ${stepName(why.next)}, then ${status === 'completed' ? 'complete' : 'fail'} the stop`
          : (status === 'completed'
            ? `The order is ${stepName(ord.status)}: this stop can't be completed now`
            : `The order is ${stepName(ord.status)}: a stop can be marked failed once the order is picked up`);
        return res.status(400).json({ ...why, code: 'ORDER_STEP_FIRST', message, stop_status: stop.status });
      }
    }

    // Build the update
    const sets = ['status = ?'];
    const vals = [status];

    if (status === 'arrived') {
      sets.push('arrived_at = NOW()');
    }
    if (status === 'completed') {
      sets.push('completed_at = NOW()');
      if (stop.cod_amount > 0) {
        sets.push('cod_collected = 1');
      }
    }
    if (status === 'failed') {
      sets.push('failed_at = NOW()');
      if (failure_reason) { sets.push('failure_reason = ?'); vals.push(failure_reason); }
    }
    if (status === 'pending') {
      // Retry — clear timestamps
      sets.push('arrived_at = NULL, completed_at = NULL, failed_at = NULL, failure_reason = NULL');
    }
    if (signature_url) { sets.push('signature_url = ?'); vals.push(signature_url); }
    if (proof_photo_url) { sets.push('proof_photo_url = ?'); vals.push(proof_photo_url); }
    if (notes) { sets.push('notes = ?'); vals.push(notes); }

    vals.push(req.params.stopId);
    await execute(`UPDATE order_stops SET ${sets.join(', ')} WHERE id = ?`, vals);

    // Update order completed_stops counter
    const [completedRow] = await query(
      "SELECT COUNT(*) as cnt FROM order_stops WHERE order_id = ? AND status = 'completed'",
      [req.params.orderId]
    );
    await execute(
      'UPDATE orders SET completed_stops = ? WHERE id = ?',
      [completedRow.cnt, req.params.orderId]
    );

    // Check if ALL stops are now in terminal state (completed/failed/skipped) → auto-finalize the order
    const [totalRow] = await query(
      'SELECT COUNT(*) as total FROM order_stops WHERE order_id = ?',
      [req.params.orderId]
    );
    const [pendingRow] = await query(
      "SELECT COUNT(*) as cnt FROM order_stops WHERE order_id = ? AND status NOT IN ('completed','failed','skipped')",
      [req.params.orderId]
    );

    let orderAutoCompleted = false;
    if (pendingRow.cnt === 0 && totalRow.total > 0) {
      // All stops are terminal — determine final order status
      const [failedRow] = await query(
        "SELECT COUNT(*) as cnt FROM order_stops WHERE order_id = ? AND status = 'failed'",
        [req.params.orderId]
      );
      const allFailed = failedRow.cnt === totalRow.total;

      const [order] = await query('SELECT * FROM orders WHERE id = ?', [req.params.orderId]);
      // The order is finished only when that is its next step (lib/driver-steps.js); else its stops wait for it
      if (order && !['delivered','failed','cancelled','returned'].includes(order.status)
          && !driverStepRefusal(order, allFailed ? 'failed' : 'delivered')) {
        if (allFailed) {
          // ALL stops failed → mark order as failed
          await execute(
            "UPDATE orders SET status = 'failed', failed_at = NOW(), failure_reason = 'All delivery stops failed' WHERE id = ?",
            [req.params.orderId]
          );

          // Log
          await execute(
            'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
            [req.params.orderId, 'failed', req.user?.id || null, 'All stops failed — order auto-failed', lat || null, lng || null]
          );
          await onOrderFailed({ tenantId: req.tenantId, orderId: Number(req.params.orderId), userId: req.user?.id || null, reason: 'All delivery stops failed' });
          notifyStatusChange({ orderId: req.params.orderId, status: 'failed', tenantId: req.tenantId, changedBy: req.user?.id || null });
          dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'failed' });
        } else {
          // Some completed, some failed → partial delivery, mark as delivered
          const orderSets = ["status = 'delivered'", 'delivered_at = NOW()', 'completed_stops = ?'];
          const orderVals = [completedRow.cnt];

          // Mark COD as collected by driver
          if (order.payment_method === 'cod' && parseFloat(order.cod_amount) > 0) {
            orderSets.push('cod_collected = 1');
            orderSets.push("payment_status = 'paid'");
          }

          orderVals.push(req.params.orderId);
          await execute(
            `UPDATE orders SET ${orderSets.join(', ')} WHERE id = ?`,
            orderVals
          );

          // Log
          await execute(
            'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
            [req.params.orderId, 'delivered', req.user?.id || null, `Partial delivery: ${completedRow.cnt} completed, ${failedRow.cnt} failed`, lat || null, lng || null]
          );
          notifyStatusChange({ orderId: req.params.orderId, status: 'delivered', tenantId: req.tenantId, changedBy: req.user?.id || null });
          dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'delivered' });
          await onOrderDelivered({ tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null });
        }

        // Cascade to packages: mark non-terminal packages based on their stop status
        await execute(
          `UPDATE packages SET status = 'delivered', delivered_at = NOW(),
             cod_collected = IF(cod_amount > 0, 1, cod_collected)
           WHERE order_id = ? AND tenant_id = ?
             AND status IN ('created','warehouse_in','assigned','picked_up','in_transit','out_for_delivery')`,
          [req.params.orderId, req.tenantId]
        ).catch(() => {});

        // Sync package counters
        await execute(
          'UPDATE orders SET delivered_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ? AND status = "delivered"), total_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ?) WHERE id = ?',
          [req.params.orderId, req.params.orderId, req.params.orderId]
        ).catch(() => {});

        // Auto-create return requests for failed stops
        if (failedRow.cnt > 0) {
          const failedStops = await query(
            "SELECT * FROM order_stops WHERE order_id = ? AND status = 'failed'",
            [req.params.orderId]
          );
          for (const fs of failedStops) {
            const ret = await execute(
              `INSERT IGNORE INTO returns_requests (tenant_id, order_id, order_number, reason, notes, status, created_by)
               VALUES (?, ?, ?, ?, ?, 'requested', ?)`,
              [req.tenantId, req.params.orderId, order.order_number || '',
               fs.failure_reason || 'Delivery failed',
               `Auto-created: Stop #${fs.sequence_number} (${fs.contact_name || 'N/A'}) failed`,
               req.user?.id || null]
            ).catch(() => null);
            if (ret?.affectedRows) dispatchReturnWebhook(req.tenantId, ret.insertId, 'return.created');
          }
        }

        // Release driver back to available
        if (order.driver_id) {
          const stillActive = await query(
            "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') LIMIT 1",
            [order.driver_id, req.params.orderId]
          );
          if (!stillActive.length) {
            await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
          }
          // Increment driver total deliveries (only if partial/full success)
          if (!allFailed) {
            await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]).catch(() => {});
          }
        }

        orderAutoCompleted = true;
      }
    }

    const [updated] = await query('SELECT * FROM order_stops WHERE id = ?', [req.params.stopId]);
    return res.json({
      success: true,
      data: updated,
      order_auto_completed: orderAutoCompleted,
      progress: { completed: completedRow.cnt, total: totalRow.total }
    });
  } catch (err) {
    console.error('Update stop status error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update stop status' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   7. GET /api/multi-stop/driver/route
      Driver's full route — all pending/arrived stops across all
      assigned orders, sorted by sequence within each order.
      
      The mobile app uses this to show the driver's full route.
   ═══════════════════════════════════════════════════════════════ */
router.get('/driver/route', async (req, res) => {
  try {
    // Find the driver_id for the authenticated user
    const [driver] = await query(
      'SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    // --- Multi-stop orders: fetch remaining stops ---
    const multiStopOrders = await query(
      `SELECT o.id as order_id, o.order_number, o.status as order_status,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.payment_method, o.cod_amount as order_cod_amount,
              o.is_multi_stop, o.total_stops, o.completed_stops,
              o.client_id
       FROM orders o
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND o.is_multi_stop = 1
         AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
       ORDER BY o.created_at ASC`,
      [driver.id, req.tenantId]
    );

    const multiStopRoute = [];
    for (const order of multiStopOrders) {
      const stops = await query(
        `SELECT s.*, p.barcode as package_barcode, p.tracking_number as package_tracking,
                p.status as package_status, p.sequence as package_sequence
         FROM order_stops s
         LEFT JOIN packages p ON s.package_id = p.id
         WHERE s.order_id = ? AND s.tenant_id = ? AND s.status IN ('pending','arrived')
         ORDER BY s.sequence_number ASC`,
        [order.order_id, req.tenantId]
      );
      // Also fetch all packages for the order
      const packages = await query(
        'SELECT id, barcode, tracking_number, sequence, recipient_name, status, cod_amount, cod_collected FROM packages WHERE order_id = ? ORDER BY sequence ASC',
        [order.order_id]
      ).catch(() => []);
      multiStopRoute.push({
        ...order,
        stops,
        packages,
        next_stop: stops[0] || null,
      });
    }

    // --- Single-stop orders: treat the order itself as the stop ---
    const singleStopOrders = await query(
      `SELECT o.id as order_id, o.order_number, o.status as order_status,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area,
              o.recipient_emirate, o.recipient_lat, o.recipient_lng,
              o.payment_method, o.cod_amount, o.delivery_fee,
              o.special_instructions, o.is_multi_stop, o.client_id,
              1 as total_stops, 0 as completed_stops
       FROM orders o
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND (o.is_multi_stop = 0 OR o.is_multi_stop IS NULL)
         AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
       ORDER BY o.created_at ASC`,
      [driver.id, req.tenantId]
    );

    // Build a flat list of all stops for the route (for map rendering)
    const allStops = [];
    let stopIndex = 1;

    for (const order of singleStopOrders) {
      // Fetch packages for single-stop orders too
      const packages = await query(
        'SELECT id, barcode, tracking_number, sequence, recipient_name, status, cod_amount, cod_collected FROM packages WHERE order_id = ? ORDER BY sequence ASC',
        [order.order_id]
      ).catch(() => []);

      allStops.push({
        index: stopIndex++,
        type: 'single_order',
        order_id: order.order_id,
        order_number: order.order_number,
        order_status: order.order_status,
        stop_id: null,
        stop_type: 'delivery',
        status: 'pending',
        contact_name: order.recipient_name,
        contact_phone: order.recipient_phone,
        address: order.recipient_address,
        area: order.recipient_area,
        emirate: order.recipient_emirate,
        lat: order.recipient_lat,
        lng: order.recipient_lng,
        cod_amount: order.cod_amount,
        special_instructions: order.special_instructions,
        payment_method: order.payment_method,
        packages,
      });
    }

    for (const order of multiStopRoute) {
      for (const stop of order.stops) {
        allStops.push({
          index: stopIndex++,
          type: 'multi_stop',
          order_id: order.order_id,
          order_number: order.order_number,
          order_status: order.order_status,
          stop_id: stop.id,
          stop_type: stop.stop_type,
          status: stop.status,
          sequence_number: stop.sequence_number,
          contact_name: stop.contact_name,
          contact_phone: stop.contact_phone,
          address: stop.address,
          area: stop.area,
          emirate: stop.emirate,
          lat: stop.lat,
          lng: stop.lng,
          cod_amount: stop.cod_amount,
          special_instructions: stop.special_instructions,
          payment_method: order.payment_method,
          package_barcode: stop.package_barcode || null,
          package_tracking: stop.package_tracking || null,
          package_status: stop.package_status || null,
          package_sequence: stop.package_sequence || null,
          packages: order.packages || [],
        });
      }
    }

    return res.json({
      success: true,
      data: {
        total_orders: singleStopOrders.length + multiStopRoute.length,
        total_stops: allStops.length,
        single_stop_orders: singleStopOrders,
        multi_stop_orders: multiStopRoute,
        route: allStops,  // flat list for map navigation
      }
    });
  } catch (err) {
    console.error('Driver route error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch driver route' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   8. GET /api/multi-stop/driver/route/summary
      Quick summary for the driver dashboard card
   ═══════════════════════════════════════════════════════════════ */
router.get('/driver/route/summary', async (req, res) => {
  try {
    const [driver] = await query(
      'SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    // Count all active orders
    const [orderCount] = await query(
      `SELECT COUNT(*) as cnt FROM orders
       WHERE driver_id = ? AND tenant_id = ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')`,
      [driver.id, req.tenantId]
    );

    // Count multi-stop remaining stops
    const [multiStopCount] = await query(
      `SELECT COUNT(*) as cnt FROM order_stops s
       JOIN orders o ON s.order_id = o.id
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
         AND s.status IN ('pending','arrived')`,
      [driver.id, req.tenantId]
    );

    // Count single-stop orders (treated as 1 stop each)
    const [singleCount] = await query(
      `SELECT COUNT(*) as cnt FROM orders
       WHERE driver_id = ? AND tenant_id = ?
         AND (is_multi_stop = 0 OR is_multi_stop IS NULL)
         AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')`,
      [driver.id, req.tenantId]
    );

    // Today's completed
    const [todayCompleted] = await query(
      `SELECT COUNT(*) as cnt FROM orders
       WHERE driver_id = ? AND tenant_id = ? AND status = 'delivered' AND DATE(delivered_at) = CURDATE()`,
      [driver.id, req.tenantId]
    );

    // Total COD to collect across all active stops
    const [codSingle] = await query(
      `SELECT COALESCE(SUM(cod_amount), 0) as amt FROM orders
       WHERE driver_id = ? AND tenant_id = ? AND payment_method = 'cod'
         AND (is_multi_stop = 0 OR is_multi_stop IS NULL)
         AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')`,
      [driver.id, req.tenantId]
    );
    const [codMulti] = await query(
      `SELECT COALESCE(SUM(s.cod_amount), 0) as amt FROM order_stops s
       JOIN orders o ON s.order_id = o.id
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
         AND s.status IN ('pending','arrived')`,
      [driver.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        active_orders: orderCount.cnt,
        remaining_stops: singleCount.cnt + multiStopCount.cnt,
        completed_today: todayCompleted.cnt,
        total_cod_to_collect: parseFloat(codSingle.amt) + parseFloat(codMulti.amt),
      }
    });
  } catch (err) {
    console.error('Driver route summary error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch route summary' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   Optimize helpers — shared with routes/routing.js (optimize-driver)
   ═══════════════════════════════════════════════════════════════ */

/**
 * OSRM TSP, then each order's pickup stops are put back ahead of its other stops (the solver
 * knows nothing about stop_type). Only the positions an order already holds in the trip are
 * refilled, so orders stay interleaved as optimized. If that moved anything the line and totals
 * are re-fetched for the final order; if that fails no line is returned rather than a wrong one.
 * stops = [{ id, order_id, stop_type?, lat, lng, ... }]
 */
export async function optimizeStopsPickupFirst(driverPos, stops) {
  // Off the road map (it covers the Gulf states and Iraq): the order by straight line distance instead of an error (Nov 22 2026)
  let result;
  try {
    result = await optimizeStops(driverPos, stops);
  } catch (err) {
    if (!err.unroutable) throw err;
    result = optimizeStopsStraight(driverPos, stops);
  }
  const trip = result.optimized_order;
  const slotsByOrder = new Map();
  trip.forEach((s, i) => {
    if (!slotsByOrder.has(s.order_id)) slotsByOrder.set(s.order_id, []);
    slotsByOrder.get(s.order_id).push(i);
  });
  const ordered = [...trip];
  for (const slots of slotsByOrder.values()) {
    const own = slots.map(i => trip[i]);
    const pickupFirst = [...own.filter(s => s.stop_type === 'pickup'), ...own.filter(s => s.stop_type !== 'pickup')];
    pickupFirst.forEach((s, k) => { ordered[slots[k]] = s; });
  }
  if (ordered.some((s, i) => s !== trip[i])) {
    result.optimized_order = ordered;
    if (result.road === false) {
      const line = straightPath(driverPos, ordered);
      result.polyline = line.polyline;
      result.straight_line_km = line.km;
      return result;
    }
    try {
      const r = await getRouteMulti([driverPos, ...ordered]);
      result.total_distance_km = r.distance_km;
      result.total_duration_min = r.duration_min;
      result.polyline = r.polyline;
    } catch {
      // The trip's totals were for its own order: don't report them for this one
      result.polyline = [];
      result.total_distance_km = null;
      result.total_duration_min = null;
    }
  }
  return result;
}

/**
 * Persist an optimized trip as per-order stop sequence numbers (1..n within each order).
 * The trip's stops fill the places they held in their order, in trip order; the order's other
 * stops (done, or without GPS) keep their place. Entries not of type 'multi' are skipped.
 */
export async function saveStopSequence(trip, tenantId) {
  const tripIds = new Map(); // order_id -> stop ids in trip order
  for (const s of trip) {
    if (s.type !== 'multi') continue;
    if (!tripIds.has(s.order_id)) tripIds.set(s.order_id, []);
    tripIds.get(s.order_id).push(s.id);
  }
  if (!tripIds.size) return;

  const rows = await query(
    `SELECT id, order_id, sequence_number FROM order_stops
     WHERE order_id IN (?) AND tenant_id = ?
     ORDER BY order_id, sequence_number ASC, id ASC`,
    [[...tripIds.keys()], tenantId]
  );
  for (const [orderId, tripOrder] of tripIds) {
    const own = rows.filter(r => r.order_id === orderId);
    const current = new Map(own.map(r => [r.id, r.sequence_number]));
    const ids = tripOrder.filter(id => current.has(id));
    const inTrip = new Set(ids);
    let k = 0;
    const final = own.map(r => (inTrip.has(r.id) ? ids[k++] : r.id));
    for (let i = 0; i < final.length; i++) {
      if (current.get(final[i]) !== i + 1) {
        await execute('UPDATE order_stops SET sequence_number = ? WHERE id = ?', [i + 1, final[i]]);
      }
    }
  }
}


/* ═══════════════════════════════════════════════════════════════
   9. POST /api/multi-stop/orders/:orderId/stops/optimize
      Auto-optimize stop order using OSRM TSP solver.
      Requires driver's current GPS position.
      Body: { driver_lat, driver_lng }
   ═══════════════════════════════════════════════════════════════ */
router.post('/orders/:orderId/stops/optimize', ownOrder(orderOf.param('orderId')), async (req, res) => {
  try {
    const { driver_lat, driver_lng } = req.body;
    if (!driver_lat || !driver_lng) {
      return res.status(400).json({ success: false, message: 'driver_lat and driver_lng required' });
    }

    const pendingStops = await query(
      `SELECT * FROM order_stops
       WHERE order_id = ? AND tenant_id = ? AND status IN ('pending','arrived')
         AND lat IS NOT NULL AND lng IS NOT NULL
       ORDER BY sequence_number ASC`,
      [req.params.orderId, req.tenantId]
    );
    if (pendingStops.length < 2) {
      return res.json({ success: true, message: 'Not enough stops to optimize', optimized: false });
    }

    const driverPos = { lat: parseFloat(driver_lat), lng: parseFloat(driver_lng) };
    const stops = pendingStops.map(s => ({
      id: s.id,
      order_id: s.order_id,
      stop_type: s.stop_type,
      type: 'multi',
      lat: parseFloat(s.lat),
      lng: parseFloat(s.lng),
    }));

    const result = await optimizeStopsPickupFirst(driverPos, stops);

    // Update sequence_number according to optimized order (finished stops keep their place)
    await saveStopSequence(result.optimized_order, req.tenantId);

    const updatedStops = await query(
      'SELECT * FROM order_stops WHERE order_id = ? AND tenant_id = ? ORDER BY sequence_number ASC',
      [req.params.orderId, req.tenantId]
    );

    return res.json({
      success: true,
      optimized: true,
      data: {
        stops: updatedStops,
        total_distance_km: result.total_distance_km,
        total_duration_min: result.total_duration_min,
        polyline: result.polyline,
        road: result.road !== false,
        straight_line_km: result.straight_line_km ?? null,
      }
    });
  } catch (err) {
    console.error('Optimize stops error:', err);
    return res.status(500).json({ success: false, message: 'Failed to optimize stops' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   10. POST /api/multi-stop/driver/optimize-all
       Auto-optimize ALL pending stops across all active orders.
       Flattens all stops into one TSP, then re-sequences them.
       Body: { driver_lat, driver_lng }
   ═══════════════════════════════════════════════════════════════ */
router.post('/driver/optimize-all', async (req, res) => {
  try {
    const { driver_lat, driver_lng } = req.body;
    if (!driver_lat || !driver_lng) {
      return res.status(400).json({ success: false, message: 'driver_lat and driver_lng required' });
    }

    const [driver] = await query(
      'SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    // Gather all pending stops with GPS across all active orders
    const stops = await query(
      `SELECT s.id, s.order_id, s.lat, s.lng, s.sequence_number, s.stop_type, s.contact_name, s.address
       FROM order_stops s
       JOIN orders o ON s.order_id = o.id
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
         AND s.status IN ('pending','arrived')
         AND s.lat IS NOT NULL AND s.lng IS NOT NULL`,
      [driver.id, req.tenantId]
    );

    // Also include single-stop orders as "virtual stops"
    const singleOrders = await query(
      `SELECT o.id as order_id, o.recipient_lat as lat, o.recipient_lng as lng,
              o.recipient_name as contact_name, o.recipient_address as address
       FROM orders o
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND (o.is_multi_stop = 0 OR o.is_multi_stop IS NULL)
         AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
         AND o.recipient_lat IS NOT NULL AND o.recipient_lng IS NOT NULL`,
      [driver.id, req.tenantId]
    );

    const allStops = [
      ...stops.map(s => ({ ...s, type: 'multi', lat: parseFloat(s.lat), lng: parseFloat(s.lng) })),
      ...singleOrders.map(s => ({ ...s, type: 'single', id: `order-${s.order_id}`, lat: parseFloat(s.lat), lng: parseFloat(s.lng) })),
    ];

    if (allStops.length < 2) {
      return res.json({ success: true, message: 'Not enough stops to optimize', optimized: false });
    }

    const driverPos = { lat: parseFloat(driver_lat), lng: parseFloat(driver_lng) };
    const result = await optimizeStopsPickupFirst(driverPos, allStops);

    // Re-sequence the multi-stop entries based on optimized order (numbered per order)
    await saveStopSequence(result.optimized_order, req.tenantId);

    return res.json({
      success: true,
      optimized: true,
      data: {
        optimized_route: result.optimized_order.map((s, i) => ({
          index: i + 1,
          id: s.id,
          order_id: s.order_id,
          type: s.type,
          contact_name: s.contact_name,
          address: s.address,
          lat: s.lat,
          lng: s.lng,
        })),
        total_distance_km: result.total_distance_km,
        total_duration_min: result.total_duration_min,
        polyline: result.polyline,
        road: result.road !== false,
        straight_line_km: result.straight_line_km ?? null,
      }
    });
  } catch (err) {
    console.error('Optimize all stops error:', err);
    return res.status(500).json({ success: false, message: 'Failed to optimize route' });
  }
});


export default router;
