import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { sendSMS, interpolate } from '../lib/sms.js';
import { notifyOrderStatus, notifyCODCollected } from '../lib/notify.js';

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
    let statusFilter = "('assigned','accepted','picked_up','in_transit')"; // active by default
    if (filterStatus === 'completed') statusFilter = "('delivered')";
    else if (filterStatus === 'failed')    statusFilter = "('failed','returned','cancelled')";
    else if (filterStatus === 'all')       statusFilter = "('assigned','accepted','picked_up','in_transit','delivered','failed','returned','cancelled')";

    const orders = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.master_tracking, o.status, o.order_type,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area,
              o.recipient_emirate, o.recipient_lat, o.recipient_lng,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.pickup_status, o.pickup_confirmed_at,
              o.is_multi_stop, o.total_stops, o.completed_stops,
              o.payment_method, o.cod_amount, o.delivery_fee,
              o.category, o.weight_kg, o.special_instructions, o.notes,
              o.total_packages, o.delivered_packages,
              o.picked_up_at, o.delivered_at, o.failed_at, o.in_transit_at,
              o.proof_of_delivery_url, o.signature_url,
              o.created_at, z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.driver_id = ? AND o.tenant_id = ? AND o.status IN ${statusFilter}
       ORDER BY FIELD(o.status, 'in_transit','picked_up','assigned','delivered','failed','returned','cancelled'), o.created_at DESC`,
      [driver.id, req.tenantId]
    );

    // Attach package list and stops to each order
    for (const order of orders) {
      try {
        order.packages = await query(
          'SELECT id, barcode, tracking_number, sequence, recipient_name, recipient_phone, address, area, status, cod_amount, cod_collected FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
          [order.id, req.tenantId]
        );
      } catch (_) { order.packages = []; }
      try {
        order.stops = await query(
          'SELECT id, sequence_number, stop_type, contact_name, contact_phone, address, area, emirate, lat, lng, status, cod_amount, cod_collected, special_instructions, package_id, arrived_at, completed_at, failed_at, failure_reason, proof_photo_url FROM order_stops WHERE order_id = ? AND tenant_id = ? ORDER BY sequence_number ASC',
          [order.id, req.tenantId]
        );
      } catch (_) { order.stops = []; }
    }

    // Quick stats — today (active = all current, delivered/failed/revenue = today by delivered_at/failed_at)
    const [statsRow] = await query(
      `SELECT
        SUM(CASE WHEN status IN ('assigned','accepted','picked_up','in_transit') THEN 1 ELSE 0 END) as active,
        SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN 1 ELSE 0 END) as delivered_today,
        SUM(CASE WHEN status = 'failed' AND DATE(failed_at) = CURDATE() THEN 1 ELSE 0 END) as failed_today,
        SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN delivery_fee ELSE 0 END) as revenue_today
       FROM orders WHERE driver_id = ? AND tenant_id = ?`,
      [driver.id, req.tenantId]
    );

    // Use driver_earnings for accurate today revenue if available
    let todayEarnings = 0;
    try {
      const [earnRow] = await query(
        `SELECT COALESCE(SUM(net_amount), 0) as total FROM driver_earnings WHERE driver_id = ? AND tenant_id = ? AND DATE(created_at) = CURDATE()`,
        [driver.id, req.tenantId]
      );
      if (parseFloat(earnRow?.total) > 0) todayEarnings = parseFloat(earnRow.total);
    } catch (_) {}
    if (todayEarnings > 0) statsRow.revenue_today = todayEarnings;

    // All-time stats
    const [allTime] = await query(
      `SELECT
        COUNT(*) as total_orders,
        SUM(status = 'delivered') as total_delivered,
        SUM(status = 'failed') as total_failed,
        SUM(CASE WHEN status = 'delivered' THEN delivery_fee ELSE 0 END) as total_revenue
       FROM orders WHERE driver_id = ? AND tenant_id = ?`,
      [driver.id, req.tenantId]
    );

    // Use driver_earnings for accurate all-time revenue if available
    try {
      const [allEarn] = await query(
        `SELECT COALESCE(SUM(net_amount), 0) as total FROM driver_earnings WHERE driver_id = ? AND tenant_id = ?`,
        [driver.id, req.tenantId]
      );
      if (parseFloat(allEarn?.total) > 0) allTime.total_revenue = parseFloat(allEarn.total);
    } catch (_) {}

    // Tab counts — all-time counts matching actually displayed orders per tab
    const [tabCounts] = await query(
      `SELECT
        SUM(status IN ('assigned','accepted','picked_up','in_transit')) as active,
        SUM(status = 'delivered') as delivered,
        SUM(status IN ('failed','returned','cancelled')) as failed
       FROM orders WHERE driver_id = ? AND tenant_id = ?`,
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
        tabCounts: {
          active:    parseInt(tabCounts?.active || 0),
          delivered: parseInt(tabCounts?.delivered || 0),
          failed:    parseInt(tabCounts?.failed || 0),
        },
        allTimeStats: {
          total_orders:    parseInt(allTime?.total_orders || 0),
          total_delivered: parseInt(allTime?.total_delivered || 0),
          total_failed:    parseInt(allTime?.total_failed || 0),
          total_revenue:   parseFloat(allTime?.total_revenue || 0),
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
              o.recipient_address, o.recipient_area, o.recipient_emirate,
              o.recipient_lat, o.recipient_lng, o.scheduled_at,
              o.picked_up_at, o.delivered_at,
              o.payment_method, o.cod_amount, o.delivery_fee,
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

    // Include packages
    let packages = [];
    try {
      packages = await query(
        `SELECT p.barcode, p.tracking_number, p.sequence, p.description, p.weight, p.dimensions,
                p.recipient_name, p.status
         FROM packages p JOIN orders o2 ON p.order_id = o2.id
         WHERE o2.tracking_token = ? ORDER BY p.sequence ASC`,
        [req.params.token]
      );
    } catch (_) {}

    return res.json({ success: true, data: { ...order, status_logs: statusLogs, driver_location: driverLocation, packages } });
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
// Supports BOTH order tracking tokens AND package barcodes
router.get('/:token/order', authMiddleware, async (req, res) => {
  try {
    const token = req.params.token;
    let scannedPackageId = null;

    // 1. Try order tracking_token first
    let [order] = await query(
      `SELECT o.*,
              d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
              z.name as zone_name,
              c.full_name as client_name
       FROM orders o
       LEFT JOIN drivers d  ON o.driver_id  = d.id
       LEFT JOIN zones   z  ON o.zone_id    = z.id
       LEFT JOIN clients c  ON o.client_id  = c.id
       WHERE o.tracking_token = ? AND o.tenant_id = ?`,
      [token, req.tenantId]
    );

    // 2. If not found, try package barcode lookup
    if (!order) {
      const [pkg] = await query(
        `SELECT p.*, o2.tracking_token as order_token
         FROM packages p JOIN orders o2 ON p.order_id = o2.id
         WHERE p.barcode = ? AND p.tenant_id = ?`,
        [token, req.tenantId]
      );
      if (pkg) {
        scannedPackageId = pkg.id;
        [order] = await query(
          `SELECT o.*,
                  d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
                  z.name as zone_name,
                  c.full_name as client_name
           FROM orders o
           LEFT JOIN drivers d  ON o.driver_id  = d.id
           LEFT JOIN zones   z  ON o.zone_id    = z.id
           LEFT JOIN clients c  ON o.client_id  = c.id
           WHERE o.id = ? AND o.tenant_id = ?`,
          [pkg.order_id, req.tenantId]
        );
      }
    }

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
    const packages = await query(
      'SELECT id, barcode, tracking_number, sequence, description, weight, dimensions, recipient_name, recipient_phone, address, area, status, cod_amount, cod_collected FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
      [order.id, req.tenantId]
    ).catch(() => []);

    // Fetch order_stops (multi-stop delivery points)
    const stops = await query(
      'SELECT * FROM order_stops WHERE order_id = ? AND tenant_id = ? ORDER BY sequence_number ASC',
      [order.id, req.tenantId]
    ).catch(() => []);

    return res.json({
      success: true,
      data: { ...order, items, status_logs: statusLogs, scan_logs: scanLogs, packages, stops },
      scanned_package_id: scannedPackageId,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

// POST /api/tracking/:token/scan — log a scan event (driver/warehouse)
// Supports BOTH order tracking tokens AND package barcodes
router.post('/:token/scan', authMiddleware, async (req, res) => {
  try {
    const { scan_type = 'driver_scan', lat, lng, note } = req.body;
    const token = req.params.token.trim();

    // 1. Try order lookup first
    let [order] = await query(
      'SELECT id, tenant_id, order_number, status, recipient_phone, recipient_name FROM orders WHERE tracking_token = ? AND tenant_id = ?',
      [token, req.tenantId]
    );

    // 2. If not an order token, try package barcode lookup
    let pkg = null;
    if (!order) {
      const upperToken = token.toUpperCase();
      [pkg] = await query(
        `SELECT p.*, o.id as parent_order_id, o.order_number, o.status as order_status,
                o.recipient_phone as order_recipient_phone, o.recipient_name as order_recipient_name
         FROM packages p
         JOIN orders o ON p.order_id = o.id
         WHERE (p.barcode = ? OR p.tracking_number = ?) AND p.tenant_id = ?`,
        [upperToken, upperToken, req.tenantId]
      );
      if (pkg) {
        // Synthesize order reference from package's parent order
        order = {
          id: pkg.parent_order_id,
          tenant_id: req.tenantId,
          order_number: pkg.order_number,
          status: pkg.order_status,
          recipient_phone: pkg.order_recipient_phone,
          recipient_name: pkg.order_recipient_name,
        };
      }
    }

    if (!order) return res.status(404).json({ success: false, message: 'Order or package not found for this barcode' });

    // Log the scan — include package_id if this was a package scan
    await execute(
      `INSERT INTO order_scan_logs (order_id, package_id, tenant_id, scanned_by, scan_type, lat, lng, note, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [order.id, pkg?.id || null, req.tenantId, req.user?.id || null, scan_type, lat || null, lng || null, note || null]
    ).catch(() => {});

    // Auto-status transitions on certain scan types
    let newOrderStatus = null;
    let newPkgStatus = null;
    const autoTransitions = {
      warehouse_in:   { from: ['pending'],              to: 'confirmed'  },
      pickup_scan:    { from: ['assigned','confirmed'], to: 'picked_up'  },
      delivery_scan:  { from: ['picked_up','in_transit'], to: 'delivered' },
    };
    const pkgAutoTransitions = {
      warehouse_in:  { from: ['created'],                              to: 'warehouse_in' },
      pickup_scan:   { from: ['created', 'warehouse_in', 'assigned'],  to: 'picked_up'    },
      delivery_scan: { from: ['in_transit', 'out_for_delivery'],       to: 'delivered'    },
    };

    // If scanned a package barcode, update package status
    if (pkg && pkgAutoTransitions[scan_type]) {
      const t = pkgAutoTransitions[scan_type];
      if (t.from.includes(pkg.status)) {
        newPkgStatus = t.to;
        const pkgSets = ['status = ?'];
        const pkgVals = [newPkgStatus];
        if (newPkgStatus === 'picked_up')  pkgSets.push('picked_up_at = NOW()');
        if (newPkgStatus === 'delivered')  { pkgSets.push('delivered_at = NOW()'); if (pkg.cod_amount > 0) pkgSets.push('cod_collected = 1'); }
        if (newPkgStatus === 'returned')   pkgSets.push('returned_at = NOW()');
        pkgVals.push(pkg.id);
        await execute(`UPDATE packages SET ${pkgSets.join(', ')} WHERE id = ?`, pkgVals);

        // Log package status change
        await execute(
          'INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [pkg.id, order.id, req.tenantId, newPkgStatus, req.user?.id || null, `Auto-updated via ${scan_type}`, lat || null, lng || null]
        ).catch(() => {});

        // Sync order package counters
        await execute(
          'UPDATE orders SET delivered_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ? AND status = "delivered"), total_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ?) WHERE id = ?',
          [order.id, order.id, order.id]
        ).catch(() => {});

        // Evaluate if all packages delivered → auto-complete order
        const allPkgs = await query('SELECT status FROM packages WHERE order_id = ?', [order.id]);
        if (allPkgs.length > 0) {
          const allDelivered = allPkgs.every(p => p.status === 'delivered');
          if (allDelivered && order.status !== 'delivered') {
            newOrderStatus = 'delivered';
          }
        }
      }
    }

    // Order-level auto-transitions (for order token scans, or cascaded from package completion)
    if (!pkg && autoTransitions[scan_type]) {
      const t = autoTransitions[scan_type];
      if (t.from.includes(order.status)) {
        newOrderStatus = t.to;
      }
    }

    if (newOrderStatus) {
      const timestamps = {};
      if (newOrderStatus === 'picked_up')  timestamps.picked_up_at = new Date();
      if (newOrderStatus === 'delivered')  timestamps.delivered_at = new Date();
      const setClause = ['status = ?', ...Object.keys(timestamps).map(k => `${k} = ?`)].join(', ');
      const vals = [newOrderStatus, ...Object.values(timestamps), order.id, req.tenantId];
      await execute(`UPDATE orders SET ${setClause} WHERE id = ? AND tenant_id = ?`, vals);
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
        [order.id, newOrderStatus, req.user?.id || null, pkg ? `All packages delivered via ${scan_type}` : `Auto-updated via ${scan_type}`]
      );
    }

    return res.json({
      success: true,
      data: {
        order_id: order.id,
        order_number: order.order_number,
        scan_type,
        new_status: newOrderStatus,
        package: pkg ? { id: pkg.id, barcode: pkg.barcode, sequence: pkg.sequence, new_status: newPkgStatus } : null,
      },
      message: pkg
        ? (newPkgStatus ? `Package ${pkg.barcode} scanned – status updated to ${newPkgStatus}` : `Package ${pkg.barcode} scan logged`)
        : (newOrderStatus ? `Scanned – status updated to ${newOrderStatus}` : 'Scan logged'),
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
  assigned:   ['picked_up', 'in_transit', 'cancelled'],
  picked_up:  ['in_transit', 'failed', 'returned'],
  in_transit: ['delivered', 'failed', 'returned'],
  delivered:  [],
  failed:     ['returned', 'confirmed'],
  returned:   [],
  cancelled:  [],
};

// PATCH /api/tracking/:token/status — DRIVER: update status by token (authenticated)
// Supports BOTH order tracking tokens AND package barcodes
router.patch('/:token/status', authMiddleware, async (req, res) => {
  try {
    const { status, note, lat, lng, cod_collected_amount } = req.body;
    const validStatuses = ['confirmed','assigned','accepted','picked_up','in_transit','delivered','failed','returned','cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const token = req.params.token.trim();

    // 1. Try order lookup first
    let [order] = await query(
      `SELECT o.*, c.email AS client_email
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tracking_token = ? AND o.tenant_id = ?`,
      [token, req.tenantId]
    );

    // 2. If not found, try package barcode → update that package and cascade to order
    let targetPkg = null;
    if (!order) {
      const upperToken = token.toUpperCase();
      const [pkg] = await query(
        `SELECT p.*, o.id as parent_order_id, o.tenant_id as order_tenant_id
         FROM packages p JOIN orders o ON p.order_id = o.id
         WHERE (p.barcode = ? OR p.tracking_number = ?) AND p.tenant_id = ?`,
        [upperToken, upperToken, req.tenantId]
      );
      if (pkg) {
        targetPkg = pkg;
        // Map order-level status to package-level status
        const ORDER_TO_PKG_STATUS = {
          confirmed: 'warehouse_in', assigned: 'assigned', picked_up: 'picked_up',
          in_transit: 'in_transit', delivered: 'delivered', failed: 'failed',
          returned: 'returned', cancelled: 'cancelled',
        };
        const pkgStatus = ORDER_TO_PKG_STATUS[status] || status;

        // Update the package status
        const pkgSets = ['status = ?'];
        const pkgVals = [pkgStatus];
        if (pkgStatus === 'picked_up')  pkgSets.push('picked_up_at = NOW()');
        if (pkgStatus === 'in_transit') pkgSets.push('in_transit_at = NOW()');
        if (pkgStatus === 'delivered')  { pkgSets.push('delivered_at = NOW()'); if (pkg.cod_amount > 0) pkgSets.push('cod_collected = 1'); }
        if (pkgStatus === 'failed')     pkgSets.push('failed_at = NOW()');
        if (pkgStatus === 'returned')   pkgSets.push('returned_at = NOW()');
        if (cod_collected_amount != null && parseFloat(cod_collected_amount) > 0) { pkgSets.push('cod_collected = 1'); }
        pkgVals.push(pkg.id);
        await execute(`UPDATE packages SET ${pkgSets.join(', ')} WHERE id = ?`, pkgVals);

        // Log package status
        await execute(
          'INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [pkg.id, pkg.order_id, req.tenantId, pkgStatus, req.user?.id || null, note || `Package status → ${pkgStatus}`, lat || null, lng || null]
        ).catch(() => {});

        // Sync order package counters
        await execute(
          'UPDATE orders SET delivered_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ? AND status = "delivered"), total_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ?) WHERE id = ?',
          [pkg.order_id, pkg.order_id, pkg.order_id]
        ).catch(() => {});

        // Evaluate if all packages reached terminal state → auto-update order
        const allPkgs = await query('SELECT status FROM packages WHERE order_id = ?', [pkg.order_id]);
        const allDelivered = allPkgs.every(p => p.status === 'delivered');
        const allTerminal = allPkgs.every(p => ['delivered', 'failed', 'returned', 'cancelled'].includes(p.status));

        // Load the parent order for further processing
        [order] = await query(
          `SELECT o.*, c.email AS client_email FROM orders o LEFT JOIN clients c ON o.client_id = c.id WHERE o.id = ? AND o.tenant_id = ?`,
          [pkg.order_id, req.tenantId]
        );

        if (allDelivered && order && order.status !== 'delivered') {
          // Override: mark order delivered since all packages are delivered
          await execute(
            "UPDATE orders SET status = 'delivered', delivered_at = NOW() WHERE id = ? AND tenant_id = ?",
            [order.id, req.tenantId]
          );
          await execute(
            "INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, 'delivered', ?, 'All packages delivered')",
            [order.id, req.user?.id || null]
          );
          // Release driver back to available
          if (order.driver_id) {
            const stillActive = await query(
              "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','picked_up','in_transit') LIMIT 1",
              [order.driver_id, order.id]
            );
            if (!stillActive.length) {
              await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
              await execute('DELETE FROM driver_locations WHERE driver_id = ?', [order.driver_id]).catch(() => {});
            }
          }
          // Increment driver total deliveries
          if (order.driver_id) {
            await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]).catch(() => {});
          }
          return res.json({
            success: true,
            message: `Package ${pkg.barcode} delivered — all packages complete, order marked as delivered`,
            new_status: 'delivered',
            package: { id: pkg.id, barcode: pkg.barcode, status: pkgStatus },
          });
        } else if (allTerminal && !allDelivered && order) {
          const hasFailed = allPkgs.some(p => p.status === 'failed');
          const terminalStatus = hasFailed ? 'failed' : 'returned';
          const deliveredCount = allPkgs.filter(p => p.status === 'delivered').length;
          await execute(
            `UPDATE orders SET status = ? WHERE id = ? AND tenant_id = ? AND status NOT IN ('delivered','cancelled')`,
            [terminalStatus, order.id, req.tenantId]
          );
          await execute(
            'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
            [order.id, terminalStatus, req.user?.id || null, `Partial delivery: ${deliveredCount}/${allPkgs.length} packages delivered`]
          );
          // Release driver back to available on terminal status
          if (order.driver_id) {
            const stillActive = await query(
              "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','picked_up','in_transit') LIMIT 1",
              [order.driver_id, order.id]
            );
            if (!stillActive.length) {
              await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
              await execute('DELETE FROM driver_locations WHERE driver_id = ?', [order.driver_id]).catch(() => {});
            }
          }
        }

        return res.json({
          success: true,
          message: `Package ${pkg.barcode} marked as ${pkgStatus}`,
          new_status: order?.status || status,
          package: { id: pkg.id, barcode: pkg.barcode, status: pkgStatus },
        });
      }
    }

    if (!order) return res.status(404).json({ success: false, message: 'Order or package not found' });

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
    if (status === 'in_transit') {
      timestamps.in_transit_at = new Date();
      // If jumping from assigned straight to in_transit, also stamp picked_up_at
      if (order.status === 'assigned' || order.status === 'confirmed') {
        timestamps.picked_up_at = new Date();
      }
    }
    if (status === 'delivered')  timestamps.delivered_at  = new Date();
    if (status === 'failed')     timestamps.failed_at     = new Date();
    if (status === 'returned')   timestamps.returned_at   = new Date();
    if (status === 'cancelled')  timestamps.cancelled_at  = new Date();

    // Handle COD collection on delivery
    const extraFields = {};
    if (status === 'delivered' && order.payment_method === 'cod') {
      // Mark COD as collected by driver (1 = collected, 2 = settled with admin)
      extraFields.cod_collected = 1;
      if (cod_collected_amount != null && parseFloat(cod_collected_amount) > 0) {
        extraFields.cod_amount = parseFloat(cod_collected_amount);
      }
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

    // ── Cascade order-level status to all packages ──
    const ORDER_TO_PKG_CASCADE = {
      assigned:   'assigned',
      picked_up:  'picked_up',
      in_transit: 'in_transit',
      delivered:  'delivered',
      failed:     'failed',
      returned:   'returned',
      cancelled:  'cancelled',
    };
    if (ORDER_TO_PKG_CASCADE[status]) {
      const pkgStatus = ORDER_TO_PKG_CASCADE[status];
      const timestampCol = {
        picked_up: 'picked_up_at', in_transit: 'in_transit_at',
        delivered: 'delivered_at', failed: 'failed_at', returned: 'returned_at',
      }[pkgStatus];
      const extraSet = timestampCol ? `, ${timestampCol} = NOW()` : '';
      const codSet = pkgStatus === 'delivered' ? ', cod_collected = IF(cod_amount > 0, 1, cod_collected)' : '';

      // Only advance packages that are behind the target status
      const allowedFromStatuses = {
        assigned:   "('created','warehouse_in')",
        picked_up:  "('created','warehouse_in','assigned')",
        in_transit: "('created','warehouse_in','assigned','picked_up')",
        delivered:  "('created','warehouse_in','assigned','picked_up','in_transit','out_for_delivery')",
        failed:     "('created','warehouse_in','assigned','picked_up','in_transit','out_for_delivery')",
        returned:   "('failed')",
        cancelled:  "('created','warehouse_in','assigned')",
      };
      const fromStatuses = allowedFromStatuses[pkgStatus] || "('created')";

      await execute(
        `UPDATE packages SET status = ?${extraSet}${codSet} WHERE order_id = ? AND tenant_id = ? AND status IN ${fromStatuses}`,
        [pkgStatus, order.id, req.tenantId]
      ).catch(() => {});

      // Sync package counts
      await execute(
        'UPDATE orders SET delivered_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ? AND status = "delivered"), total_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ?) WHERE id = ?',
        [order.id, order.id, order.id]
      ).catch(() => {});
    }

    // If delivered, increment driver delivery count
    if (status === 'delivered' && order.driver_id) {
      await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]);
    }

    // Release driver back to available when order reaches terminal status
    if (['delivered','failed','returned','cancelled'].includes(status) && order.driver_id) {
      const stillActive = await query(
        "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','picked_up','in_transit') LIMIT 1",
        [order.driver_id, order.id]
      );
      if (!stillActive.length) {
        await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
        // Auto-cleanup GPS tracking data when driver has no more active orders
        await execute('DELETE FROM driver_locations WHERE driver_id = ?', [order.driver_id]).catch(() => {});
      }
    }

    // ── Unified notifications: SMS + Email + Push + Socket.io ──
    let enrichedOrder = { ...order };
    if (order.driver_id) {
      const [driverInfo] = await query('SELECT full_name, phone FROM drivers WHERE id = ?', [order.driver_id]).catch(() => []);
      if (driverInfo) {
        enrichedOrder.driver_name = driverInfo.full_name;
        enrichedOrder.driver_phone = driverInfo.phone;
      }
    }
    notifyOrderStatus({
      order: enrichedOrder, status, tenantId: req.tenantId, changedBy: req.user?.id,
    }).catch(e => console.error('[Notify] Error:', e.message));

    // COD collection notification
    if (status === 'delivered' && cod_collected_amount != null && parseFloat(cod_collected_amount) > 0) {
      notifyCODCollected({
        order: enrichedOrder, amount: cod_collected_amount, tenantId: req.tenantId,
      }).catch(() => {});
    }

    return res.json({ success: true, message: `Order marked as ${status}`, new_status: status });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Status update failed' });
  }
});

// POST /api/tracking/start-trip — DRIVER: batch-start all assigned orders (assigned → in_transit)
router.post('/start-trip', authMiddleware, async (req, res) => {
  try {
    const [driver] = await query(
      'SELECT id, full_name FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'No driver profile' });

    const assignedOrders = await query(
      "SELECT id, order_number, tracking_token, recipient_phone, recipient_name, driver_id " +
      "FROM orders WHERE driver_id = ? AND tenant_id = ? AND status = 'assigned'",
      [driver.id, req.tenantId]
    );
    if (!assignedOrders.length) {
      return res.json({ success: true, message: 'No assigned orders to start', started: 0 });
    }

    const now = new Date();
    const { lat, lng } = req.body || {};

    for (const order of assignedOrders) {
      await execute(
        "UPDATE orders SET status = 'picked_up', picked_up_at = ?, pickup_status = 'picked_up', pickup_confirmed_at = ? WHERE id = ? AND tenant_id = ?",
        [now, now, order.id, req.tenantId]
      );
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [order.id, 'picked_up', req.user.id, 'Batch start trip — pickup confirmed', lat || null, lng || null]
      );

      // Cascade to packages: advance all packages to picked_up
      await execute(
        `UPDATE packages SET status = 'picked_up', picked_up_at = NOW()
         WHERE order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in','assigned')`,
        [order.id, req.tenantId]
      ).catch(() => {});
      // Log package status changes
      const pkgsToUpdate = await query(
        "SELECT id FROM packages WHERE order_id = ? AND tenant_id = ? AND status = 'picked_up'",
        [order.id, req.tenantId]
      ).catch(() => []);
      for (const p of pkgsToUpdate) {
        await execute(
          'INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note) VALUES (?, ?, ?, ?, ?, ?)',
          [p.id, order.id, req.tenantId, 'picked_up', req.user.id, 'Batch start trip']
        ).catch(() => {});
      }

      // Fire notification
      notifyOrderStatus({
        order: { ...order, driver_name: driver.full_name },
        status: 'picked_up', tenantId: req.tenantId, changedBy: req.user.id,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: `Pickup confirmed! ${assignedOrders.length} order(s) picked up`,
      started: assignedOrders.length,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to start trip' });
  }
});

export default router;
