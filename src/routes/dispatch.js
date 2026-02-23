import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/dispatch — unassigned orders + available drivers
router.get('/', async (req, res) => {
  try {
    const unassigned = await query(
      `SELECT o.*, o.recipient_lat, o.recipient_lng,
              c.full_name as client_name, z.name as zone_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ? AND o.status IN ('pending','confirmed') AND o.driver_id IS NULL
       ORDER BY o.scheduled_at ASC, o.created_at ASC`,
      [req.tenantId]
    );
    const drivers = await query(
      `SELECT d.*, z.name as zone_name,
              dl.lat as last_lat, dl.lng as last_lng,
              (SELECT COUNT(*) FROM orders WHERE driver_id = d.id AND status IN ('assigned','picked_up','in_transit')) as active_orders
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       LEFT JOIN (
         SELECT driver_id, lat, lng FROM driver_locations
         WHERE id IN (SELECT MAX(id) FROM driver_locations GROUP BY driver_id)
       ) dl ON dl.driver_id = d.id
       WHERE d.tenant_id = ? AND d.is_active = TRUE AND d.status = 'available'
       ORDER BY d.full_name`,
      [req.tenantId]
    );
    const active = await query(
      `SELECT o.*, o.recipient_lat, o.recipient_lng,
              d.full_name as driver_name, d.phone as driver_phone
       FROM orders o
       JOIN drivers d ON o.driver_id = d.id
       WHERE o.tenant_id = ? AND o.status IN ('assigned','picked_up','in_transit')
       ORDER BY o.updated_at DESC`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { unassigned, available_drivers: drivers, active_deliveries: active } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to load dispatch board' });
  }
});

// POST /api/dispatch/assign — assign driver to order
router.post('/assign', async (req, res) => {
  try {
    const { order_id, driver_id } = req.body;
    if (!order_id || !driver_id) {
      return res.status(400).json({ success: false, message: 'order_id and driver_id required' });
    }

    const [order] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [order_id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const [driver] = await query('SELECT * FROM drivers WHERE id = ? AND tenant_id = ?', [driver_id, req.tenantId]);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    // Deactivate previous assignments
    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order_id]);

    // New assignment
    await execute(
      'INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)',
      [order_id, driver_id, req.user.id]
    );

    // Update order
    await execute(
      "UPDATE orders SET driver_id = ?, status = 'assigned' WHERE id = ? AND tenant_id = ?",
      [driver_id, order_id, req.tenantId]
    );

    // Log status change
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order_id, 'assigned', req.user.id, `Assigned to driver: ${driver.full_name}`]
    );

    // Update driver status
    await execute("UPDATE drivers SET status = 'busy' WHERE id = ?", [driver_id]);

    return res.json({ success: true, message: `Order assigned to ${driver.full_name}` });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to assign order' });
  }
});

// POST /api/dispatch/unassign
router.post('/unassign', async (req, res) => {
  try {
    const { order_id, reason } = req.body;
    const [order] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [order_id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order_id]);
    await execute(
      "UPDATE orders SET driver_id = NULL, status = 'confirmed' WHERE id = ? AND tenant_id = ?",
      [order_id, req.tenantId]
    );
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order_id, 'confirmed', req.user.id, reason || 'Driver unassigned']
    );

    if (order.driver_id) {
      const stillHasOrders = await query(
        "SELECT id FROM orders WHERE driver_id = ? AND status IN ('assigned','picked_up','in_transit') LIMIT 1",
        [order.driver_id]
      );
      if (!stillHasOrders.length) {
        await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
      }
    }
    return res.json({ success: true, message: 'Order unassigned' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to unassign order' });
  }
});

export default router;
