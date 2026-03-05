import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

/* ══════════════════════════════════════════════════════════════
   MODULE R — Order Pickup Workflow
   ══════════════════════════════════════════════════════════════ */

/**
 * GET /api/pickup/pending
 * List all orders with pending pickups for this tenant
 * Used by Dispatch "Pickups" tab
 */
router.get('/pending', async (req, res) => {
  try {
    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.recipient_name, o.recipient_phone, o.recipient_address,
              o.recipient_area, o.recipient_emirate,
              o.pickup_status, o.pickup_scheduled_at, o.pickup_scheduled_end,
              o.pickup_driver_id, o.pickup_confirmed_at, o.pickup_notes,
              o.order_type, o.category, o.payment_method, o.cod_amount, o.delivery_fee,
              o.weight_kg, o.created_at,
              c.full_name AS client_name, c.phone AS client_phone,
              z.name AS zone_name,
              pd.full_name AS pickup_driver_name, pd.phone AS pickup_driver_phone,
              dd.full_name AS delivery_driver_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN drivers pd ON o.pickup_driver_id = pd.id
       LEFT JOIN drivers dd ON o.driver_id = dd.id
       WHERE o.tenant_id = ?
         AND o.pickup_status IN ('pending_pickup', 'pickup_scheduled')
         AND o.status NOT IN ('cancelled', 'delivered', 'returned')
       ORDER BY
         CASE o.pickup_status
           WHEN 'pending_pickup' THEN 1
           WHEN 'pickup_scheduled' THEN 2
           ELSE 3
         END,
         o.pickup_scheduled_at ASC,
         o.created_at ASC`,
      [req.tenantId]
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[Pickup] pending error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load pending pickups' });
  }
});

/**
 * GET /api/pickup/stats
 * Pickup KPI stats for the dispatch dashboard
 */
router.get('/stats', async (req, res) => {
  try {
    const [stats] = await query(
      `SELECT
         COUNT(CASE WHEN pickup_status = 'pending_pickup' THEN 1 END) AS pending_pickup,
         COUNT(CASE WHEN pickup_status = 'pickup_scheduled' THEN 1 END) AS scheduled,
         COUNT(CASE WHEN pickup_status = 'picked_up' AND DATE(pickup_confirmed_at) = CURDATE() THEN 1 END) AS picked_up_today,
         COUNT(CASE WHEN pickup_status IN ('pending_pickup','pickup_scheduled') THEN 1 END) AS total_awaiting
       FROM orders
       WHERE tenant_id = ?
         AND pickup_status != 'none'
         AND status NOT IN ('cancelled','delivered','returned')`,
      [req.tenantId]
    );
    return res.json({ success: true, data: stats });
  } catch (err) {
    console.error('[Pickup] stats error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load pickup stats' });
  }
});

/**
 * POST /api/pickup/:orderId/request
 * Create/initiate a pickup request for an order.
 * Sets pickup_status = 'pending_pickup'
 */
router.post('/:orderId/request', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { notes } = req.body;

    const [order] = await query(
      'SELECT id, pickup_status, status FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (order.pickup_status === 'picked_up') {
      return res.status(400).json({ success: false, message: 'Order already picked up' });
    }

    await execute(
      `UPDATE orders SET pickup_status = 'pending_pickup', pickup_notes = ? WHERE id = ? AND tenant_id = ?`,
      [notes || null, orderId, req.tenantId]
    );

    // Create pickup_request record
    await execute(
      `INSERT INTO pickup_requests (tenant_id, order_id, status, notes, created_by)
       VALUES (?, ?, 'pending', ?, ?)`,
      [req.tenantId, orderId, notes || null, req.user.id]
    );

    return res.json({ success: true, message: 'Pickup request created' });
  } catch (err) {
    console.error('[Pickup] request error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create pickup request' });
  }
});

/**
 * POST /api/pickup/:orderId/schedule
 * Schedule a pickup time window and optionally assign a pickup driver
 */
router.post('/:orderId/schedule', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { scheduled_at, scheduled_end, driver_id, notes } = req.body;

    if (!scheduled_at) {
      return res.status(400).json({ success: false, message: 'scheduled_at is required' });
    }

    const [order] = await query(
      'SELECT id, pickup_status, status FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Validate driver belongs to tenant
    if (driver_id) {
      const [driver] = await query(
        'SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?',
        [driver_id, req.tenantId]
      );
      if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });
    }

    await execute(
      `UPDATE orders
       SET pickup_status = 'pickup_scheduled',
           pickup_scheduled_at = ?,
           pickup_scheduled_end = ?,
           pickup_driver_id = ?,
           pickup_notes = COALESCE(?, pickup_notes)
       WHERE id = ? AND tenant_id = ?`,
      [scheduled_at, scheduled_end || null, driver_id || null, notes || null, orderId, req.tenantId]
    );

    // Update or create pickup_request record
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status IN ('pending','scheduled') ORDER BY id DESC LIMIT 1`,
      [orderId, req.tenantId]
    );
    if (existingReq) {
      await execute(
        `UPDATE pickup_requests SET status = ?, scheduled_at = ?, scheduled_end = ?, driver_id = ?, notes = COALESCE(?, notes)
         WHERE id = ?`,
        [driver_id ? 'driver_assigned' : 'scheduled', scheduled_at, scheduled_end || null, driver_id || null, notes || null, existingReq.id]
      );
    } else {
      await execute(
        `INSERT INTO pickup_requests (tenant_id, order_id, driver_id, status, scheduled_at, scheduled_end, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [req.tenantId, orderId, driver_id || null, driver_id ? 'driver_assigned' : 'scheduled', scheduled_at, scheduled_end || null, notes || null, req.user.id]
      );
    }

    return res.json({ success: true, message: 'Pickup scheduled' });
  } catch (err) {
    console.error('[Pickup] schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to schedule pickup' });
  }
});

/**
 * POST /api/pickup/:orderId/assign-driver
 * Assign a driver specifically for pickup (can differ from delivery driver)
 */
router.post('/:orderId/assign-driver', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { driver_id } = req.body;

    if (!driver_id) return res.status(400).json({ success: false, message: 'driver_id required' });

    const [order] = await query(
      'SELECT id, pickup_status FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const [driver] = await query(
      'SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?',
      [driver_id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    const newStatus = order.pickup_status === 'none' ? 'pending_pickup' : order.pickup_status;

    await execute(
      `UPDATE orders SET pickup_driver_id = ?, pickup_status = ? WHERE id = ? AND tenant_id = ?`,
      [driver_id, newStatus, orderId, req.tenantId]
    );

    // Update pickup request
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [orderId, req.tenantId]
    );
    if (existingReq) {
      await execute(`UPDATE pickup_requests SET driver_id = ?, status = 'driver_assigned' WHERE id = ?`, [driver_id, existingReq.id]);
    }

    return res.json({ success: true, message: `Pickup assigned to ${driver.full_name}` });
  } catch (err) {
    console.error('[Pickup] assign-driver error:', err);
    return res.status(500).json({ success: false, message: 'Failed to assign pickup driver' });
  }
});

/**
 * POST /api/pickup/:orderId/confirm
 * Driver confirms package collected (pickup completed).
 * Optionally accepts barcode scan value and proof photo.
 */
router.post('/:orderId/confirm', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { barcode_scanned, notes, lat, lng } = req.body;

    const [order] = await query(
      'SELECT id, pickup_status, pickup_driver_id, status, tracking_token FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (order.pickup_status === 'picked_up') {
      return res.status(400).json({ success: false, message: 'Order already picked up' });
    }

    const now = new Date();

    // Update order: mark as picked up
    await execute(
      `UPDATE orders
       SET pickup_status = 'picked_up',
           pickup_confirmed_at = ?,
           pickup_notes = COALESCE(?, pickup_notes)
       WHERE id = ? AND tenant_id = ?`,
      [now, notes || null, orderId, req.tenantId]
    );

    // If order status is still pending/confirmed/assigned, advance to picked_up
    if (['pending', 'confirmed', 'assigned'].includes(order.status)) {
      await execute(
        `UPDATE orders SET status = 'picked_up', picked_up_at = ? WHERE id = ? AND tenant_id = ?`,
        [now, orderId, req.tenantId]
      );
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [orderId, 'picked_up', req.user.id, 'Pickup confirmed by driver', lat || null, lng || null]
      );
    }

    // Update pickup_request record
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [orderId, req.tenantId]
    );
    if (existingReq) {
      await execute(
        `UPDATE pickup_requests SET status = 'picked_up', picked_up_at = ?, barcode_scanned = ?, lat = ?, lng = ?, notes = COALESCE(?, notes) WHERE id = ?`,
        [now, barcode_scanned || null, lat || null, lng || null, notes || null, existingReq.id]
      );
    }

    return res.json({ success: true, message: 'Pickup confirmed' });
  } catch (err) {
    console.error('[Pickup] confirm error:', err);
    return res.status(500).json({ success: false, message: 'Failed to confirm pickup' });
  }
});

/**
 * POST /api/pickup/:orderId/arrived
 * Driver marks arrival at pickup location
 */
router.post('/:orderId/arrived', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { lat, lng } = req.body;

    const [order] = await query(
      'SELECT id, pickup_status FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Update pickup_request record
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [orderId, req.tenantId]
    );
    if (existingReq) {
      await execute(
        `UPDATE pickup_requests SET status = 'arrived', arrived_at = NOW(), lat = ?, lng = ? WHERE id = ?`,
        [lat || null, lng || null, existingReq.id]
      );
    }

    return res.json({ success: true, message: 'Arrival confirmed at pickup location' });
  } catch (err) {
    console.error('[Pickup] arrived error:', err);
    return res.status(500).json({ success: false, message: 'Failed to confirm arrival' });
  }
});

/**
 * POST /api/pickup/:orderId/fail
 * Mark pickup as failed
 */
router.post('/:orderId/fail', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { reason, lat, lng } = req.body;

    const [order] = await query(
      'SELECT id, pickup_status FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    await execute(
      `UPDATE orders SET pickup_status = 'pickup_failed', pickup_notes = ? WHERE id = ? AND tenant_id = ?`,
      [reason || 'Pickup failed', orderId, req.tenantId]
    );

    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [orderId, req.tenantId]
    );
    if (existingReq) {
      await execute(
        `UPDATE pickup_requests SET status = 'failed', failed_at = NOW(), failure_reason = ?, lat = ?, lng = ? WHERE id = ?`,
        [reason || null, lat || null, lng || null, existingReq.id]
      );
    }

    return res.json({ success: true, message: 'Pickup marked as failed' });
  } catch (err) {
    console.error('[Pickup] fail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to mark pickup as failed' });
  }
});

/**
 * GET /api/pickup/driver/my-pickups
 * Driver sees their assigned pickups
 */
router.get('/driver/my-pickups', async (req, res) => {
  try {
    // Find driver profile for this user
    const [driver] = await query(
      'SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'No driver profile found' });

    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.recipient_name, o.recipient_address, o.recipient_area, o.recipient_emirate,
              o.pickup_status, o.pickup_scheduled_at, o.pickup_scheduled_end,
              o.pickup_notes, o.pickup_confirmed_at,
              o.order_type, o.category, o.payment_method, o.cod_amount,
              o.weight_kg, o.description, o.special_instructions,
              c.full_name AS client_name, c.phone AS client_phone,
              z.name AS zone_name,
              pr.status AS request_status, pr.arrived_at, pr.barcode_scanned
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN pickup_requests pr ON pr.order_id = o.id
         AND pr.id = (SELECT MAX(id) FROM pickup_requests WHERE order_id = o.id)
       WHERE o.tenant_id = ?
         AND o.pickup_driver_id = ?
         AND o.pickup_status IN ('pending_pickup', 'pickup_scheduled')
         AND o.status NOT IN ('cancelled', 'delivered', 'returned')
       ORDER BY o.pickup_scheduled_at ASC, o.created_at ASC`,
      [req.tenantId, driver.id]
    );

    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[Pickup] my-pickups error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load pickups' });
  }
});

/**
 * GET /api/pickup/history
 * Pickup history for admin view
 */
router.get('/history', async (req, res) => {
  try {
    const { page = 1, limit = 25 } = req.query;
    const offset = (page - 1) * limit;

    const rows = await query(
      `SELECT pr.*, o.order_number, o.sender_name, o.sender_address,
              d.full_name AS driver_name
       FROM pickup_requests pr
       JOIN orders o ON pr.order_id = o.id
       LEFT JOIN drivers d ON pr.driver_id = d.id
       WHERE pr.tenant_id = ?
       ORDER BY pr.created_at DESC
       LIMIT ? OFFSET ?`,
      [req.tenantId, parseInt(limit), parseInt(offset)]
    );

    const [countRow] = await query(
      'SELECT COUNT(*) AS total FROM pickup_requests WHERE tenant_id = ?',
      [req.tenantId]
    );

    return res.json({
      success: true,
      data: rows,
      pagination: { page: parseInt(page), limit: parseInt(limit), total: countRow.total }
    });
  } catch (err) {
    console.error('[Pickup] history error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load pickup history' });
  }
});

export default router;
