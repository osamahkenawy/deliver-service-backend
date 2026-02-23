import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();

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

export default router;
