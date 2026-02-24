import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { sendSMS, interpolate } from '../lib/sms.js';

const router = express.Router();

// GET /api/tracking/my-orders — DRIVER: my assigned orders (authenticated)
router.get('/my-orders', authMiddleware, async (req, res) => {
  try {
    // Find driver record linked to this user
    const [driver] = await query(
      'SELECT id, full_name, status FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (!driver) {
      return res.status(404).json({ success: false, message: 'No driver profile linked to your account' });
    }

    const { status: filterStatus } = req.query;
    let statusFilter = "('assigned','picked_up','in_transit')"; // active by default
    if (filterStatus === 'completed') statusFilter = "('delivered')";
    else if (filterStatus === 'failed')    statusFilter = "('failed','returned','cancelled')";
    else if (filterStatus === 'all')       statusFilter = "('assigned','picked_up','in_transit','delivered','failed','returned','cancelled')";

    const orders = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status, o.order_type,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area,
              o.recipient_emirate, o.recipient_lat, o.recipient_lng,
              o.sender_name, o.payment_method, o.cod_amount, o.delivery_fee,
              o.category, o.weight_kg, o.special_instructions, o.notes,
              o.picked_up_at, o.delivered_at, o.failed_at, o.in_transit_at,
              o.created_at, z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.driver_id = ? AND o.tenant_id = ? AND o.status IN ${statusFilter}
       ORDER BY FIELD(o.status, 'in_transit','picked_up','assigned','delivered','failed','returned','cancelled'), o.created_at DESC`,
      [driver.id, req.tenantId]
    );

    // Quick stats
    const [statsRow] = await query(
      `SELECT
        SUM(status IN ('assigned','picked_up','in_transit')) as active,
        SUM(status = 'delivered') as delivered_today,
        SUM(status = 'failed') as failed_today,
        SUM(CASE WHEN status = 'delivered' THEN delivery_fee ELSE 0 END) as revenue_today
       FROM orders WHERE driver_id = ? AND tenant_id = ? AND DATE(created_at) = CURDATE()`,
      [driver.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        driver: { id: driver.id, name: driver.full_name, status: driver.status },
        orders,
        stats: {
          active:    parseInt(statsRow?.active || 0),
          delivered: parseInt(statsRow?.delivered_today || 0),
          failed:    parseInt(statsRow?.failed_today || 0),
          revenue:   parseFloat(statsRow?.revenue_today || 0),
        },
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to load driver orders' });
  }
});

// GET /api/tracking/:token — PUBLIC (no auth needed for customers)
router.get('/:token', async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.order_number, o.status, o.order_type, o.recipient_name,
              o.recipient_address, o.recipient_emirate, o.scheduled_at,
              o.picked_up_at, o.delivered_at,
              d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE o.tracking_token = ?`,
      [req.params.token]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Tracking token not found' });

    const statusLogs = await query(
      'SELECT status, note, lat, lng, created_at FROM order_status_logs WHERE order_id = (SELECT id FROM orders WHERE tracking_token = ?) ORDER BY created_at ASC',
      [req.params.token]
    );

    // Get latest driver location if order is in transit
    let driverLocation = null;
    if (order.status === 'in_transit' || order.status === 'picked_up') {
      const [loc] = await query(
        `SELECT dl.lat, dl.lng, dl.recorded_at FROM driver_locations dl
         JOIN orders oo ON oo.driver_id = dl.driver_id
         WHERE oo.tracking_token = ? ORDER BY dl.recorded_at DESC LIMIT 1`,
        [req.params.token]
      );
      driverLocation = loc || null;
    }

    return res.json({ success: true, data: { ...order, status_logs: statusLogs, driver_location: driverLocation } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Tracking failed' });
  }
});

// GET /api/tracking — search by order number (authenticated)
router.get('/', authMiddleware, async (req, res) => {
  try {
    const { order_number } = req.query;
    if (!order_number) return res.status(400).json({ success: false, message: 'order_number required' });
    const [order] = await query(
      'SELECT id, order_number, tracking_token, status FROM orders WHERE order_number = ? AND tenant_id = ?',
      [order_number, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    return res.json({ success: true, data: order });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Search failed' });
  }
});

// GET /api/tracking/:token/order — DRIVER: full order data (authenticated)
router.get('/:token/order', authMiddleware, async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.*,
              d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
              z.name as zone_name,
              c.full_name as client_name
       FROM orders o
       LEFT JOIN drivers d  ON o.driver_id  = d.id
       LEFT JOIN zones   z  ON o.zone_id    = z.id
       LEFT JOIN clients c  ON o.client_id  = c.id
       WHERE o.tracking_token = ? AND o.tenant_id = ?`,
      [req.params.token, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const items = await query('SELECT * FROM order_items WHERE order_id = ?', [order.id]);
    const statusLogs = await query(
      'SELECT sl.*, u.full_name as changed_by_name FROM order_status_logs sl LEFT JOIN users u ON sl.changed_by = u.id WHERE sl.order_id = ? ORDER BY sl.created_at ASC',
      [order.id]
    );
    const scanLogs = await query(
      'SELECT * FROM order_scan_logs WHERE order_id = ? ORDER BY scanned_at DESC LIMIT 20',
      [order.id]
    ).catch(() => []);

    return res.json({ success: true, data: { ...order, items, status_logs: statusLogs, scan_logs: scanLogs } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

// POST /api/tracking/:token/scan — log a scan event (driver/warehouse)
router.post('/:token/scan', authMiddleware, async (req, res) => {
  try {
    const { scan_type = 'driver_scan', lat, lng, note } = req.body;
    // Valid scan_types: driver_scan, warehouse_in, warehouse_out, pickup_scan, delivery_scan
    const [order] = await query(
      'SELECT id, tenant_id, order_number, status, recipient_phone, recipient_name FROM orders WHERE tracking_token = ? AND tenant_id = ?',
      [req.params.token, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Log the scan (table created if exists, silently skip if not)
    await execute(
      `INSERT INTO order_scan_logs (order_id, tenant_id, scanned_by, scan_type, lat, lng, note, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [order.id, req.tenantId, req.user?.id || null, scan_type, lat || null, lng || null, note || null]
    ).catch(() => {}); // non-blocking if table missing

    // Auto-status transitions on certain scan types
    let newStatus = null;
    const autoTransitions = {
      warehouse_in:   { from: ['pending'],           to: 'confirmed'  },
      pickup_scan:    { from: ['assigned','confirmed'], to: 'picked_up' },
      delivery_scan:  { from: ['picked_up','in_transit'], to: 'delivered' },
    };
    if (autoTransitions[scan_type]) {
      const t = autoTransitions[scan_type];
      if (t.from.includes(order.status)) {
        newStatus = t.to;
      }
    }

    if (newStatus) {
      const timestamps = {};
      if (newStatus === 'picked_up') timestamps.picked_up_at = new Date();
      if (newStatus === 'delivered') timestamps.delivered_at = new Date();
      const setClause = ['status = ?', ...Object.keys(timestamps).map(k => `${k} = ?`)].join(', ');
      const vals = [newStatus, ...Object.values(timestamps), order.id, req.tenantId];
      await execute(`UPDATE orders SET ${setClause} WHERE id = ? AND tenant_id = ?`, vals);
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
        [order.id, newStatus, req.user?.id || null, `Auto-updated via ${scan_type}`]
      );
    }

    return res.json({
      success: true,
      data: { order_id: order.id, order_number: order.order_number, scan_type, new_status: newStatus },
      message: newStatus ? `Scanned – status updated to ${newStatus}` : 'Scan logged',
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Scan failed' });
  }
});

/* ── Status transition map (driver-side) ──────────────────────── */
const DRIVER_TRANSITIONS = {
  pending:    ['confirmed', 'cancelled'],
  confirmed:  ['picked_up', 'cancelled'],
  assigned:   ['picked_up', 'cancelled'],
  picked_up:  ['in_transit', 'failed', 'returned'],
  in_transit: ['delivered', 'failed', 'returned'],
  delivered:  [],
  failed:     ['returned', 'confirmed'],
  returned:   [],
  cancelled:  [],
};

// PATCH /api/tracking/:token/status — DRIVER: update status by token (authenticated)
router.patch('/:token/status', authMiddleware, async (req, res) => {
  try {
    const { status, note, lat, lng, cod_collected_amount } = req.body;
    const validStatuses = ['confirmed','assigned','picked_up','in_transit','delivered','failed','returned','cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const [order] = await query(
      'SELECT * FROM orders WHERE tracking_token = ? AND tenant_id = ?',
      [req.params.token, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Validate status transition
    const allowed = DRIVER_TRANSITIONS[order.status] || [];
    if (order.status !== status && !allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change from "${order.status}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`,
      });
    }

    const timestamps = {};
    if (status === 'picked_up')  timestamps.picked_up_at  = new Date();
    if (status === 'in_transit') timestamps.in_transit_at = new Date();
    if (status === 'delivered')  timestamps.delivered_at  = new Date();
    if (status === 'failed')     timestamps.failed_at     = new Date();
    if (status === 'returned')   timestamps.returned_at   = new Date();
    if (status === 'cancelled')  timestamps.cancelled_at  = new Date();

    // Handle COD collection on delivery
    const extraFields = {};
    if (status === 'delivered' && cod_collected_amount != null && parseFloat(cod_collected_amount) > 0) {
      extraFields.cod_amount = parseFloat(cod_collected_amount);
      extraFields.payment_status = 'paid';
    }

    const allFields = { ...timestamps, ...extraFields };
    const setClause = ['status = ?', ...Object.keys(allFields).map(k => `${k} = ?`)].join(', ');
    await execute(
      `UPDATE orders SET ${setClause} WHERE id = ? AND tenant_id = ?`,
      [status, ...Object.values(allFields), order.id, req.tenantId]
    );
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, status, req.user?.id || null, note || null, lat || null, lng || null]
    );

    // If delivered, increment driver delivery count
    if (status === 'delivered' && order.driver_id) {
      await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]);
    }

    // Release driver back to available when order reaches terminal status
    if (['delivered','failed','returned','cancelled'].includes(status) && order.driver_id) {
      const stillActive = await query(
        "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','picked_up','in_transit') LIMIT 1",
        [order.driver_id, order.id]
      );
      if (!stillActive.length) {
        await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
      }
    }

    // SMS notification on key status changes
    const smsTemplates = {
      picked_up:   'Your order {order_number} has been picked up and is on its way!',
      in_transit:  'Your order {order_number} is out for delivery. Expected shortly.',
      delivered:   'Hi {recipient_name}, your order {order_number} has been delivered. Thank you!',
      failed:      'We were unable to deliver order {order_number}. We will contact you to reschedule.',
    };
    if (smsTemplates[status] && order.recipient_phone) {
      const body = interpolate(smsTemplates[status], { recipient_name: order.recipient_name, order_number: order.order_number });
      const smsResult = await sendSMS(order.recipient_phone, body);
      await execute(
        `INSERT INTO notifications (tenant_id, type, recipient_phone, message, order_id, status, sent_at)
         VALUES (?, 'sms', ?, ?, ?, ?, NOW())`,
        [req.tenantId, order.recipient_phone, body, order.id, smsResult.success ? 'sent' : 'failed']
      ).catch(() => {});
    }

    return res.json({ success: true, message: `Order marked as ${status}`, new_status: status });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Status update failed' });
  }
});

export default router;
