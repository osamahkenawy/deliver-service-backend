import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { onOrderPickedUp, onPickupFailed } from '../lib/order-lifecycle.js';
import { assignPickupDriver, canPickupSql, canPickupParams, canDoPickup, tellDriver } from '../lib/pickup-assignment.js';
import { orderStepsReady } from '../lib/order-status.js';
import { driverStepRefusal } from '../lib/driver-steps.js';
import { cityFilter } from '../lib/order-city.js';

const router = express.Router();
router.use(authMiddleware);

/* ══════════════════════════════════════════════════════════════
   MODULE R — Order Pickup Workflow
   The team's routes (Dispatch › Pickups) are staff only. A driver signed in to the dashboard
   (DriverDashboard) uses my-pickups / arrived / confirm / fail, on their own pickups only; the
   driver app has its own routes (routes/driver-app.js). An explicitly chosen pickup driver
   splits the order: lib/pickup-assignment.js.
   ══════════════════════════════════════════════════════════════ */

const staff = requireRole('admin', 'dispatcher');
const CLOSED = ['delivered', 'failed', 'returned', 'cancelled'];

/** The order, if the caller may act on its pickup: { order } or { error: [httpStatus, body] } */
async function pickupOrder(req, columns = '') {
  const [order] = await query(
    `SELECT id, status, pickup_status, pickup_driver_id, pickup_driver_explicit, driver_id${columns ? ', ' + columns : ''}
     FROM orders WHERE id = ? AND tenant_id = ?`,
    [req.params.orderId, req.tenantId]
  );
  if (!order) return { error: [404, { success: false, message: 'Order not found' }] };
  let driver = null;
  if (req.user.role === 'driver') {
    [driver] = await query('SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?', [req.user.id, req.tenantId]);
    if (!driver || !canDoPickup(order, driver.id)) {
      return { error: [403, { success: false, code: 'NOT_YOUR_PICKUP', message: 'This pickup is not assigned to you' }] };
    }
  }
  if (CLOSED.includes(order.status)) {
    return { error: [409, { success: false, code: 'ORDER_CLOSED', order_status: order.status, message: `This order is ${order.status}, so there is nothing to collect` }] };
  }
  return { order, driver };
}
const refuse = (res, chk) => res.status(chk.error[0]).json(chk.error[1]);

/**
 * GET /api/pickup/pending
 * Every pickup still to happen (waiting, scheduled, on the way, failed) for Dispatch › Pickups
 */
router.get('/pending', staff, async (req, res) => {
  try {
    const cf = cityFilter(req.query.city, 'o'); // Dispatch's city filter (Nov 16 2026, lib/order-city.js): where the order goes
    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status, o.client_id,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.recipient_name, o.recipient_phone, o.recipient_address,
              o.recipient_area, o.recipient_emirate,
              o.pickup_status, o.pickup_scheduled_at, o.pickup_scheduled_end,
              o.pickup_driver_id, o.pickup_driver_explicit, o.pickup_confirmed_at, o.pickup_notes,
              o.driver_id, o.is_multi_stop,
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
         AND o.pickup_status IN ('pending_pickup', 'pickup_scheduled', 'en_route_to_pickup', 'driver_arrived', 'pickup_failed')
         AND o.status IN ('pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned')${cf.sql}
       ORDER BY
         CASE o.pickup_status
           WHEN 'pickup_failed' THEN 0
           WHEN 'pending_pickup' THEN 1
           WHEN 'pickup_scheduled' THEN 2
           ELSE 3
         END,
         o.pickup_scheduled_at ASC,
         o.created_at ASC`,
      [req.tenantId, ...cf.params]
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
router.get('/stats', staff, async (req, res) => {
  try {
    const cf = cityFilter(req.query.city, 'o');
    const [stats] = await query(
      `SELECT
         COUNT(CASE WHEN pickup_status = 'pending_pickup' THEN 1 END) AS pending_pickup,
         COUNT(CASE WHEN pickup_status = 'pickup_scheduled' THEN 1 END) AS scheduled,
         COUNT(CASE WHEN pickup_status IN ('en_route_to_pickup','driver_arrived') THEN 1 END) AS in_progress,
         COUNT(CASE WHEN pickup_status = 'pickup_failed' THEN 1 END) AS failed,
         COUNT(CASE WHEN pickup_status = 'picked_up' AND DATE(pickup_confirmed_at) = CURDATE() THEN 1 END) AS picked_up_today,
         COUNT(CASE WHEN pickup_status IN ('pending_pickup','pickup_scheduled') THEN 1 END) AS total_awaiting
       FROM orders o
       WHERE o.tenant_id = ?
         AND o.pickup_status != 'none'
         AND o.status NOT IN ('cancelled','delivered','returned')${cf.sql}`,
      [req.tenantId, ...cf.params]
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
router.post('/:orderId/request', staff, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { notes } = req.body;

    const chk = await pickupOrder(req);
    if (chk.error) return refuse(res, chk);
    if (chk.order.pickup_status === 'picked_up') {
      return res.status(400).json({ success: false, message: 'Order already picked up' });
    }

    // A request sent without notes (Dispatch's "Request pickup" button) keeps the ones on the order
    await execute(
      `UPDATE orders SET pickup_status = 'pending_pickup', pickup_notes = COALESCE(?, pickup_notes) WHERE id = ? AND tenant_id = ?`,
      [notes || null, orderId, req.tenantId]
    );

    // One open request per order (a second click doesn't add another)
    const [open] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [orderId, req.tenantId]
    );
    if (!open) {
      await execute(
        `INSERT INTO pickup_requests (tenant_id, order_id, driver_id, status, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [req.tenantId, orderId, chk.order.pickup_driver_explicit ? chk.order.pickup_driver_id : null,
         chk.order.pickup_driver_explicit ? 'driver_assigned' : 'pending', notes || null, req.user.id]
      );
    }

    return res.json({ success: true, message: 'Pickup request created' });
  } catch (err) {
    console.error('[Pickup] request error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create pickup request' });
  }
});

/**
 * POST /api/pickup/:orderId/schedule
 * Schedule a pickup time window, optionally with a pickup driver (no driver_id keeps the one
 * the order has; it used to clear it)
 */
router.post('/:orderId/schedule', staff, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { scheduled_at, scheduled_end, driver_id, notes } = req.body;

    if (!scheduled_at) {
      return res.status(400).json({ success: false, message: 'scheduled_at is required' });
    }

    const chk = await pickupOrder(req, 'order_number, sender_name, sender_address');
    if (chk.error) return refuse(res, chk);
    const { order } = chk;
    if (order.pickup_status === 'picked_up') return res.status(400).json({ success: false, message: 'Order already picked up' });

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
           pickup_notes = COALESCE(?, pickup_notes)
       WHERE id = ? AND tenant_id = ?`,
      [scheduled_at, scheduled_end || null, notes || null, orderId, req.tenantId]
    );
    // The pickup's day (run sheets) is the scheduled one (a company wall clock time)
    const day = /^\d{4}-\d{2}-\d{2}/.exec(String(scheduled_at))?.[0] || null;
    if (day && orderStepsReady()) await execute('UPDATE orders SET pickup_date = ? WHERE id = ? AND tenant_id = ?', [day, orderId, req.tenantId]);

    // Update or create the open pickup request
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [orderId, req.tenantId]
    );
    const hasDriver = !!order.pickup_driver_explicit && !!order.pickup_driver_id;
    if (existingReq) {
      await execute(
        `UPDATE pickup_requests SET status = ?, scheduled_at = ?, scheduled_end = ?, notes = COALESCE(?, notes)
         WHERE id = ?`,
        [hasDriver ? 'driver_assigned' : 'scheduled', scheduled_at, scheduled_end || null, notes || null, existingReq.id]
      );
    } else {
      await execute(
        `INSERT INTO pickup_requests (tenant_id, order_id, driver_id, status, scheduled_at, scheduled_end, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [req.tenantId, orderId, hasDriver ? order.pickup_driver_id : null, hasDriver ? 'driver_assigned' : 'scheduled',
         scheduled_at, scheduled_end || null, notes || null, req.user.id]
      );
    }

    // A driver given here becomes the order's pickup driver (and is told)
    let told = false;
    if (driver_id) {
      const r = await assignPickupDriver({ tenantId: req.tenantId, orderId: order.id, driverId: driver_id, userId: req.user.id, pickupDate: day });
      if (r.status !== 200) return res.status(r.status).json(r.body);
      told = !r.body.unchanged;
    }
    // The pickup driver already on the order hears about the new time
    if (!told && hasDriver) {
      const [pd] = await query('SELECT id, user_id FROM drivers WHERE id = ?', [order.pickup_driver_id]);
      tellDriver({
        tenantId: req.tenantId, driver: pd, orderId: order.id,
        title: 'Pickup scheduled',
        body: `Collect order ${order.order_number} from ${order.sender_name || order.sender_address || 'the merchant'} at the scheduled time`,
        data: { screen: 'MyPickups', type: 'pickup_scheduled' },
        tag: `pickup-${order.id}`,
      }).catch(() => {});
    }

    return res.json({ success: true, message: 'Pickup scheduled' });
  } catch (err) {
    console.error('[Pickup] schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to schedule pickup' });
  }
});

/**
 * POST /api/pickup/:orderId/assign-driver { driver_id, pickup_date? }
 * The driver who collects the order (can differ from the delivery driver) and the day. driver_id
 * null clears it: the delivery driver collects it again.
 */
router.post('/:orderId/assign-driver', staff, async (req, res) => {
  try {
    const raw = req.body?.driver_id;
    if (raw === undefined || raw === '') return res.status(400).json({ success: false, message: 'driver_id required' });
    const r = await assignPickupDriver({
      tenantId: req.tenantId, orderId: req.params.orderId, driverId: raw === null ? null : raw, userId: req.user.id,
      pickupDate: req.body?.pickup_date,
    });
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error('[Pickup] assign-driver error:', err);
    return res.status(500).json({ success: false, message: 'Failed to assign pickup driver' });
  }
});

/**
 * POST /api/pickup/:orderId/confirm
 * Package collected (pickup completed), from Dispatch or a driver's own dashboard.
 * Optionally accepts barcode scan value.
 */
router.post('/:orderId/confirm', async (req, res) => {
  try {
    const { barcode_scanned, notes, lat, lng } = req.body;

    const chk = await pickupOrder(req);
    if (chk.error) return refuse(res, chk);
    const { order, driver } = chk;
    if (order.pickup_status === 'picked_up') {
      return res.status(400).json({ success: false, message: 'Order already picked up' });
    }
    // Next step only (owner, Nov 13 2026; lib/driver-steps.js): an order not collected yet moves to Picked Up only from a
    // step whose next step it is, so a Pending order is confirmed by the team first. Orders already further on (the
    // pickup recorded late) keep their status, as before.
    if (['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned'].includes(order.status)) {
      const why = driverStepRefusal(order, 'picked_up');
      if (why) return res.status(400).json(why.next === 'confirmed'
        ? { ...why, message: 'Next step is Confirmed: the team confirms this order before it is collected' } : why);
    }

    if (notes) {
      await execute('UPDATE orders SET pickup_notes = ? WHERE id = ? AND tenant_id = ?', [notes, order.id, req.tenantId]);
    }
    // Picked up: the order and its packages, the pickup request, the pickup commission, and the
    // delivery driver told the parcel is ready (or the team that it needs one)
    await onOrderPickedUp({
      tenantId: req.tenantId, orderId: order.id, userId: req.user.id, driverId: driver?.id || null,
      note: driver ? 'Pickup confirmed by driver' : 'Pickup confirmed', lat, lng,
      request: { barcode: barcode_scanned, notes },
    });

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
    const { lat, lng } = req.body;

    const chk = await pickupOrder(req);
    if (chk.error) return refuse(res, chk);
    const { order } = chk;
    if (order.pickup_status === 'picked_up') {
      return res.status(400).json({ success: false, message: 'Order already picked up' });
    }

    await execute(
      "UPDATE orders SET pickup_status = 'driver_arrived' WHERE id = ? AND tenant_id = ? AND COALESCE(pickup_status, 'none') <> 'picked_up'",
      [order.id, req.tenantId]
    );
    // Update pickup_request record
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [order.id, req.tenantId]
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
 * Mark pickup as failed (the team gets a bell to reschedule or reassign it)
 */
router.post('/:orderId/fail', async (req, res) => {
  try {
    const { reason, lat, lng } = req.body;

    const chk = await pickupOrder(req);
    if (chk.error) return refuse(res, chk);
    const { order } = chk;
    if (order.pickup_status === 'picked_up') {
      return res.status(400).json({ success: false, message: 'Order already picked up' });
    }

    await onPickupFailed({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id, reason: reason || 'Pickup failed', lat, lng });

    return res.json({ success: true, message: 'Pickup marked as failed' });
  } catch (err) {
    console.error('[Pickup] fail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to mark pickup as failed' });
  }
});

/**
 * GET /api/pickup/driver/my-pickups
 * Driver sees their assigned pickups (a pickup given to another driver is not theirs)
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
         AND ${canPickupSql('o')}
         AND o.pickup_status IN ('pending_pickup', 'pickup_scheduled', 'en_route_to_pickup', 'driver_arrived')
         AND o.status IN ('pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned')
       ORDER BY o.pickup_scheduled_at ASC, o.created_at ASC`,
      [req.tenantId, ...canPickupParams(driver.id)]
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
router.get('/history', staff, async (req, res) => {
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
