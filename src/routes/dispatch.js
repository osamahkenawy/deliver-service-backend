import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { notifyDriverAssigned } from '../lib/notify.js';
import { createInvoiceFromOrder } from './invoices.js';
import { getRoadDistance, getDistanceMatrix, getRoute } from '../lib/routing.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/dispatch — unassigned orders + available drivers
router.get('/', async (req, res) => {
  try {
    const unassigned = await query(
      `SELECT o.*, o.recipient_lat, o.recipient_lng,
              o.total_packages, o.delivered_packages,
              c.full_name as client_name, z.name as zone_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ? AND o.status IN ('pending','confirmed') AND o.driver_id IS NULL
       ORDER BY o.scheduled_at ASC, o.created_at ASC
       LIMIT 500`,
      [req.tenantId]
    );
    const drivers = await query(
      `SELECT d.*, z.name as zone_name,
              dl.lat as last_lat, dl.lng as last_lng,
              (SELECT COUNT(*) FROM orders WHERE driver_id = d.id AND status IN ('assigned','accepted','picked_up','in_transit')) as active_orders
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
    // All active drivers (any status) — used for the assignment dropdown
    const allDrivers = await query(
      `SELECT d.id, d.full_name, d.phone, d.vehicle_type, d.vehicle_plate, d.status,
              z.name as zone_name,
              (SELECT COUNT(*) FROM orders WHERE driver_id = d.id AND status IN ('assigned','accepted','picked_up','in_transit')) as active_orders
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       WHERE d.tenant_id = ? AND d.is_active = TRUE
       ORDER BY FIELD(d.status, 'available', 'busy', 'offline'), d.full_name`,
      [req.tenantId]
    );
    const active = await query(
      `SELECT o.*, o.recipient_lat, o.recipient_lng,
              o.total_packages, o.delivered_packages,
              d.full_name as driver_name, d.phone as driver_phone,
              z.name as zone_name, c.full_name as client_name
       FROM orders o
       JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ? AND o.status IN ('assigned','accepted','picked_up','in_transit')
       ORDER BY o.updated_at DESC
       LIMIT 500`,
      [req.tenantId]
    );
    // ── Completed / delivered / failed orders updated today ──
    const completed = await query(
      `SELECT o.id, o.order_number, o.status, o.recipient_name, o.recipient_address,
              o.recipient_area, o.recipient_emirate, o.payment_method, o.cod_amount,
              o.total_packages, o.delivered_packages, o.updated_at, o.created_at,
              d.full_name as driver_name,
              z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ? AND o.status IN ('delivered','completed','failed','cancelled','returned')
         AND DATE(o.updated_at) = CURDATE()
       ORDER BY o.updated_at DESC
       LIMIT 100`,
      [req.tenantId]
    );
    // ── Fetch packages + stops for all orders (unassigned + active) ──
    const allOrderIds = [...unassigned, ...active].map(o => o.id);
    let packagesByOrder = {};
    let stopsByOrder = {};
    if (allOrderIds.length > 0) {
      const [pkgs, stops] = await Promise.all([
        query(
          `SELECT id, order_id, barcode, sequence, status, recipient_name,
                  recipient_phone, address, area, emirate, lat, lng,
                  weight_kg, cod_amount, description
           FROM packages
           WHERE order_id IN (?) AND tenant_id = ?
           ORDER BY order_id, sequence ASC`,
          [allOrderIds, req.tenantId]
        ),
        query(
          `SELECT id, order_id, package_id, sequence_number, stop_type,
                  contact_name, contact_phone, address, area, emirate,
                  lat, lng, special_instructions, cod_amount, cod_collected,
                  status, arrived_at, completed_at, failure_reason, notes
           FROM order_stops
           WHERE order_id IN (?) AND tenant_id = ?
           ORDER BY order_id, sequence_number ASC`,
          [allOrderIds, req.tenantId]
        ),
      ]);
      pkgs.forEach(p => {
        if (!packagesByOrder[p.order_id]) packagesByOrder[p.order_id] = [];
        packagesByOrder[p.order_id].push(p);
      });
      stops.forEach(s => {
        if (!stopsByOrder[s.order_id]) stopsByOrder[s.order_id] = [];
        stopsByOrder[s.order_id].push(s);
      });
    }
    // Attach packages + stops to each order
    const attachData = (orders) => orders.map(o => ({
      ...o,
      packages: packagesByOrder[o.id] || [],
      stops: stopsByOrder[o.id] || [],
    }));

    return res.json({ success: true, data: {
      unassigned: attachData(unassigned),
      available_drivers: drivers,
      all_drivers: allDrivers,
      active_deliveries: attachData(active),
      completed_today: completed,
    }});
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

    // ── Cascade: mark all packages of this order as 'assigned' ──
    await execute(
      `UPDATE packages SET status = 'assigned'
       WHERE order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in')`,
      [order_id, req.tenantId]
    ).catch(() => {});

    // ✨ AUTO-GENERATE INVOICE if order was pending/confirmed and doesn't have one yet ✨
    if (['pending', 'confirmed'].includes(order.status)) {
      try {
        const invoice = await createInvoiceFromOrder(order_id, req.tenantId, req.user?.id);
        if (invoice) {
          console.log(`✅ Invoice ${invoice.invoice_number} auto-created via dispatch assign for order ${order.order_number}`);
        }
      } catch (invoiceErr) {
        console.error('⚠️ Failed to auto-create invoice on dispatch assign:', invoiceErr.message);
      }
    }

    // ── Notify: driver assigned (SMS + Email + Push to driver & recipient) ──
    notifyDriverAssigned({
      order, driver, tenantId: req.tenantId,
    }).catch(e => console.error('[Notify] Assign error:', e.message));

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

    // ── Cascade: reset packages back to 'created' if they were only 'assigned' ──
    await execute(
      `UPDATE packages SET status = 'created'
       WHERE order_id = ? AND tenant_id = ? AND status = 'assigned'`,
      [order_id, req.tenantId]
    ).catch(() => {});

    if (order.driver_id) {
      const stillHasOrders = await query(
        "SELECT id FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','picked_up','in_transit') LIMIT 1",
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

/* ─────────────────────────────────────────────────────────────────
   Haversine distance (km) between two lat/lng points
───────────────────────────────────────────────────────────────── */
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
            Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180) * Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/* ─────────────────────────────────────────────────────────────────
   Per-tenant auto-assign configuration
   Reads from `settings` (key-value); all values optional.
     max_orders_per_driver       INT   default 5
     min_driver_rating           FLOAT default 0   (0 = disabled)
     max_assign_distance_km      FLOAT default 0   (0 = unlimited)
     enforce_vehicle_capacity    BOOL  default true
───────────────────────────────────────────────────────────────── */
async function loadAssignmentConfig(tenantId) {
  const rows = await query(
    "SELECT `key`, `value` FROM settings WHERE tenant_id = ? AND `key` IN " +
      "('max_orders_per_driver','min_driver_rating','max_assign_distance_km','enforce_vehicle_capacity')",
    [tenantId]
  );
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const num = (v, def) => {
    const n = parseFloat(v);
    return isNaN(n) ? def : n;
  };
  const bool = (v, def) => {
    if (v == null) return def;
    const s = String(v).toLowerCase();
    return s === 'true' || s === '1' || s === 'yes';
  };
  return {
    maxOrdersPerDriver: Math.max(1, parseInt(num(map.max_orders_per_driver, 5), 10)),
    minRating: Math.max(0, num(map.min_driver_rating, 0)),
    maxDistanceKm: Math.max(0, num(map.max_assign_distance_km, 0)),
    enforceVehicleCapacity: bool(map.enforce_vehicle_capacity, true),
  };
}

/* Pick the minimum vehicle class an order requires based on weight.
   Heavier parcels exclude smaller vehicles. */
function allowedVehicleTypes(order) {
  const w = parseFloat(order.weight_kg) || 0;
  if (w > 200) return ['truck'];
  if (w > 50)  return ['van', 'truck'];
  if (w > 20)  return ['car', 'van', 'truck'];
  return ['motorcycle', 'car', 'van', 'truck'];
}

// POST /api/dispatch/auto-assign
// Assigns the nearest available driver to a single order
router.post('/auto-assign', async (req, res) => {
  try {
    const { order_id } = req.body;
    if (!order_id) return res.status(400).json({ success: false, message: 'order_id required' });

    const [order] = await query(
      'SELECT * FROM orders WHERE id = ? AND tenant_id = ? AND status IN (\'pending\',\'confirmed\') AND driver_id IS NULL',
      [order_id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found or already assigned' });

    const cfg = await loadAssignmentConfig(req.tenantId);
    const allowedVehicles = cfg.enforceVehicleCapacity ? allowedVehicleTypes(order) : null;

    // Get available drivers with their last known GPS location
    const drivers = await query(
      `SELECT d.id, d.full_name, d.zone_id, d.rating, d.vehicle_type,
              dl.lat as last_lat, dl.lng as last_lng,
              (SELECT COUNT(*) FROM orders WHERE driver_id = d.id AND status IN ('assigned','accepted','picked_up','in_transit')) as active_orders
       FROM drivers d
       LEFT JOIN (
         SELECT driver_id, lat, lng FROM driver_locations
         WHERE id IN (SELECT MAX(id) FROM driver_locations GROUP BY driver_id)
       ) dl ON dl.driver_id = d.id
       WHERE d.tenant_id = ? AND d.is_active = TRUE AND d.status = 'available'`,
      [req.tenantId]
    );

    if (!drivers.length) {
      return res.status(409).json({ success: false, message: 'No available drivers at this time' });
    }

    // Apply hard filters: capacity, min rating, max active-orders cap
    const rejected = { capacity: 0, rating: 0, capped: 0 };
    const eligibleDrivers = drivers.filter(d => {
      if (allowedVehicles && !allowedVehicles.includes(d.vehicle_type)) { rejected.capacity++; return false; }
      if (cfg.minRating > 0 && parseFloat(d.rating || 0) < cfg.minRating) { rejected.rating++; return false; }
      if (d.active_orders >= cfg.maxOrdersPerDriver) { rejected.capped++; return false; }
      return true;
    });
    if (!eligibleDrivers.length) {
      return res.status(409).json({
        success: false,
        message: 'No eligible drivers (filtered by capacity / rating / load cap)',
        data: { rejected, total_available: drivers.length },
      });
    }

    // Use pickup coords for distance (driver goes to pickup first), fallback to recipient
    const pickupLat = parseFloat(order.sender_lat || order.pickup_lat) || parseFloat(order.recipient_lat);
    const pickupLng = parseFloat(order.sender_lng || order.pickup_lng) || parseFloat(order.recipient_lng);
    const hasCoords = !isNaN(pickupLat) && !isNaN(pickupLng);

    // Score each driver using road distance from OSRM
    const driversWithGPS = eligibleDrivers.filter(d => d.last_lat && d.last_lng);
    let scored;

    if (hasCoords && driversWithGPS.length > 0) {
      // Use OSRM distance matrix for accurate road-distance scoring
      try {
        const origins = driversWithGPS.map(d => ({ lat: parseFloat(d.last_lat), lng: parseFloat(d.last_lng) }));
        const destinations = [{ lat: pickupLat, lng: pickupLng }];
        const matrix = await getDistanceMatrix(origins, destinations);

        scored = driversWithGPS.map((d, i) => {
          const roadKm = matrix.distances_km[i]?.[0] ?? 999;
          const etaMin = matrix.durations_min[i]?.[0] ?? 999;
          return { ...d, distKm: roadKm, etaMin, score: d.active_orders * 10 + roadKm };
        });
      } catch (osrmErr) {
        console.warn('[Dispatch] OSRM matrix failed, fallback haversine:', osrmErr.message);
        scored = eligibleDrivers.map(d => {
          let distKm = 999;
          if (hasCoords && d.last_lat && d.last_lng) {
            distKm = haversineKm(parseFloat(d.last_lat), parseFloat(d.last_lng), pickupLat, pickupLng);
          } else if (order.zone_id && d.zone_id === order.zone_id) {
            distKm = 0;
          }
          return { ...d, distKm, etaMin: null, score: d.active_orders * 10 + distKm };
        });
      }
    } else {
      // No GPS or no order coords — use haversine/zone fallback
      scored = eligibleDrivers.map(d => {
        let distKm = 999;
        if (hasCoords && d.last_lat && d.last_lng) {
          distKm = haversineKm(parseFloat(d.last_lat), parseFloat(d.last_lng), pickupLat, pickupLng);
        } else if (order.zone_id && d.zone_id === order.zone_id) {
          distKm = 0;
        }
        return { ...d, distKm, etaMin: null, score: d.active_orders * 10 + distKm };
      });
      // Add drivers without GPS that weren't scored via matrix
      const matrixIds = new Set(scored.map(s => s.id));
      const noGPS = eligibleDrivers.filter(d => !matrixIds.has(d.id));
      noGPS.forEach(d => {
        const distKm = (order.zone_id && d.zone_id === order.zone_id) ? 0 : 999;
        scored.push({ ...d, distKm, etaMin: null, score: d.active_orders * 10 + distKm });
      });
    }

    // Apply max-distance filter (only when we actually have a real distance)
    if (cfg.maxDistanceKm > 0) {
      const within = scored.filter(s => s.distKm <= cfg.maxDistanceKm);
      if (!within.length) {
        return res.status(409).json({
          success: false,
          message: `No drivers within ${cfg.maxDistanceKm} km of pickup`,
          data: { closest_km: scored.length ? Math.min(...scored.map(s => s.distKm)).toFixed(2) : null },
        });
      }
      scored = within;
    }

    scored.sort((a, b) => a.score - b.score);
    const best = scored[0];

    // Assign
    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order_id]);
    await execute(
      'INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)',
      [order_id, best.id, req.user.id]
    );
    await execute(
      "UPDATE orders SET driver_id = ?, status = 'assigned' WHERE id = ? AND tenant_id = ?",
      [best.id, order_id, req.tenantId]
    );

    // Store driver-to-pickup ETA
    if (best.etaMin && best.etaMin < 999) {
      await execute('UPDATE orders SET driver_eta_min = ? WHERE id = ?', [best.etaMin, order_id]).catch(() => {});
    }
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order_id, 'assigned', req.user.id, `Auto-assigned to ${best.full_name} (${best.distKm < 999 ? best.distKm.toFixed(1) + ' km / ' + (best.etaMin ? best.etaMin.toFixed(0) + ' min' : '?') + ' away' : 'same zone'})`]
    );
    await execute("UPDATE drivers SET status = 'busy' WHERE id = ?", [best.id]);

    // Cascade: mark all packages as 'assigned'
    await execute(
      `UPDATE packages SET status = 'assigned'
       WHERE order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in')`,
      [order_id, req.tenantId]
    ).catch(() => {});

    // Compute and store pickup→delivery route
    try {
      const pLat = parseFloat(order.sender_lat || order.pickup_lat);
      const pLng = parseFloat(order.sender_lng || order.pickup_lng);
      const dLat = parseFloat(order.recipient_lat);
      const dLng = parseFloat(order.recipient_lng);
      if (!isNaN(pLat) && !isNaN(pLng) && !isNaN(dLat) && !isNaN(dLng)) {
        const routeData = await getRoute(pLat, pLng, dLat, dLng);
        await execute(
          'UPDATE orders SET route_distance_km = ?, route_duration_min = ?, route_polyline = ? WHERE id = ?',
          [routeData.distance_km, routeData.duration_min, JSON.stringify(routeData.polyline), order_id]
        );
      }
    } catch { /* route storage is best-effort */ }

    // Notify driver (email + push + in-app + SMS to recipient)
    notifyDriverAssigned({
      order, driver: best, tenantId: req.tenantId,
    }).catch(e => console.error('[Notify] Auto-assign error:', e.message));

    return res.json({
      success: true,
      message: `Auto-assigned to ${best.full_name}`,
      data: { driver_id: best.id, driver_name: best.full_name, distance_km: best.distKm < 999 ? best.distKm.toFixed(2) : null, eta_min: best.etaMin || null }
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Auto-assign failed' });
  }
});

// POST /api/dispatch/auto-assign-all
// Auto-assigns all unassigned pending/confirmed orders to nearest available drivers
router.post('/auto-assign-all', async (req, res) => {
  try {
    const cfg = await loadAssignmentConfig(req.tenantId);
    const maxOrdersPerDriver = cfg.maxOrdersPerDriver;

    const unassigned = await query(
      "SELECT * FROM orders WHERE tenant_id = ? AND status IN ('pending','confirmed') AND driver_id IS NULL ORDER BY created_at ASC",
      [req.tenantId]
    );
    if (!unassigned.length) return res.json({ success: true, message: 'No unassigned orders', assigned: 0 });

    const drivers = await query(
      `SELECT d.id, d.full_name, d.zone_id, d.rating, d.vehicle_type,
              dl.lat as last_lat, dl.lng as last_lng,
              (SELECT COUNT(*) FROM orders WHERE driver_id = d.id AND status IN ('assigned','accepted','picked_up','in_transit')) as active_orders
       FROM drivers d
       LEFT JOIN (
         SELECT driver_id, lat, lng FROM driver_locations
         WHERE id IN (SELECT MAX(id) FROM driver_locations GROUP BY driver_id)
       ) dl ON dl.driver_id = d.id
       WHERE d.tenant_id = ? AND d.is_active = TRUE AND d.status = 'available'`,
      [req.tenantId]
    );
    if (!drivers.length) return res.status(409).json({ success: false, message: 'No available drivers' });

    // Pre-filter by min rating (vehicle capacity is per-order, applied below)
    const ratingOk = cfg.minRating > 0
      ? drivers.filter(d => parseFloat(d.rating || 0) >= cfg.minRating)
      : drivers;
    if (!ratingOk.length) {
      return res.status(409).json({ success: false, message: `No drivers meet min rating ${cfg.minRating}` });
    }

    // Pre-compute OSRM distance matrix: all drivers → all order pickup/recipient locations
    const driversWithGPS = ratingOk.filter(d => d.last_lat && d.last_lng);
    const orderCoords = unassigned.map(o => {
      const lat = parseFloat(o.sender_lat || o.pickup_lat) || parseFloat(o.recipient_lat);
      const lng = parseFloat(o.sender_lng || o.pickup_lng) || parseFloat(o.recipient_lng);
      return { lat, lng, valid: !isNaN(lat) && !isNaN(lng) };
    });

    // Build distance lookup: distMatrix[driverIdx][orderIdx] = km
    let distMatrix = null;
    if (driversWithGPS.length > 0 && orderCoords.some(c => c.valid)) {
      try {
        const validOrders = orderCoords.filter(c => c.valid);
        const origins = driversWithGPS.map(d => ({ lat: parseFloat(d.last_lat), lng: parseFloat(d.last_lng) }));
        const destinations = validOrders.map(c => ({ lat: c.lat, lng: c.lng }));
        const matrix = await getDistanceMatrix(origins, destinations);
        distMatrix = { matrix, driverMap: driversWithGPS, orderIndices: [] };
        // Map original order indices to matrix column indices
        let colIdx = 0;
        orderCoords.forEach((c, i) => {
          distMatrix.orderIndices[i] = c.valid ? colIdx++ : -1;
        });
      } catch (err) {
        console.warn('[Dispatch] Batch OSRM matrix failed, fallback haversine:', err.message);
      }
    }

    // Track active orders per driver in-memory during batch — seed with EXISTING active orders
    // so the cap is enforced across both pre-existing and newly-assigned work.
    const driverLoad = {};
    ratingOk.forEach(d => { driverLoad[d.id] = parseInt(d.active_orders, 10) || 0; });

    let assigned = 0;
    const skipped = [];
    const results = [];

    for (let oi = 0; oi < unassigned.length; oi++) {
      const order = unassigned[oi];
      const oCoord = orderCoords[oi];
      const allowedVehicles = cfg.enforceVehicleCapacity ? allowedVehicleTypes(order) : null;

      const available = ratingOk.filter(d => {
        if (driverLoad[d.id] >= maxOrdersPerDriver) return false;
        if (allowedVehicles && !allowedVehicles.includes(d.vehicle_type)) return false;
        return true;
      });
      if (!available.length) {
        skipped.push({ order_id: order.id, order_number: order.order_number, reason: 'no_eligible_driver' });
        continue;
      }

      let scored = available.map(d => {
        let distKm = 999;
        // Try OSRM matrix first
        if (distMatrix && oCoord.valid) {
          const driverIdx = distMatrix.driverMap.findIndex(dm => dm.id === d.id);
          const orderCol = distMatrix.orderIndices[oi];
          if (driverIdx >= 0 && orderCol >= 0) {
            const rd = distMatrix.matrix.distances_km[driverIdx]?.[orderCol];
            if (rd != null) distKm = rd;
          }
        }
        // Fallback to haversine
        if (distKm === 999 && oCoord.valid && d.last_lat && d.last_lng) {
          distKm = haversineKm(parseFloat(d.last_lat), parseFloat(d.last_lng), oCoord.lat, oCoord.lng);
        } else if (distKm === 999 && order.zone_id && d.zone_id === order.zone_id) {
          distKm = 0;
        }
        return { ...d, distKm, score: driverLoad[d.id] * 10 + distKm };
      });

      // Apply max-distance filter
      if (cfg.maxDistanceKm > 0) {
        const within = scored.filter(s => s.distKm <= cfg.maxDistanceKm);
        if (!within.length) {
          skipped.push({ order_id: order.id, order_number: order.order_number, reason: 'out_of_range' });
          continue;
        }
        scored = within;
      }

      scored.sort((a, b) => a.score - b.score);
      const best = scored[0];

      await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order.id]);
      await execute(
        'INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)',
        [order.id, best.id, req.user.id]
      );
      await execute(
        "UPDATE orders SET driver_id = ?, status = 'assigned' WHERE id = ?",
        [best.id, order.id]
      );

      // Store driver-to-pickup ETA from OSRM matrix
      if (distMatrix && oCoord.valid) {
        const driverIdx = distMatrix.driverMap.findIndex(dm => dm.id === best.id);
        const orderCol = distMatrix.orderIndices[oi];
        if (driverIdx >= 0 && orderCol >= 0) {
          const etaMin = distMatrix.matrix.durations_min[driverIdx]?.[orderCol];
          if (etaMin != null && etaMin < 999) {
            await execute('UPDATE orders SET driver_eta_min = ? WHERE id = ?', [etaMin, order.id]).catch(() => {});
          }
        }
      }

      // Compute and store pickup→delivery route
      try {
        const pLat = parseFloat(order.sender_lat || order.pickup_lat);
        const pLng = parseFloat(order.sender_lng || order.pickup_lng);
        const dLat = parseFloat(order.recipient_lat);
        const dLng = parseFloat(order.recipient_lng);
        if (!isNaN(pLat) && !isNaN(pLng) && !isNaN(dLat) && !isNaN(dLng)) {
          const routeData = await getRoute(pLat, pLng, dLat, dLng);
          await execute(
            'UPDATE orders SET route_distance_km = ?, route_duration_min = ?, route_polyline = ? WHERE id = ?',
            [routeData.distance_km, routeData.duration_min, JSON.stringify(routeData.polyline), order.id]
          );
        }
      } catch { /* route storage is best-effort */ }
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
        [order.id, 'assigned', req.user.id, `Batch auto-assigned to ${best.full_name}`]
      );

      // Cascade: mark all packages as 'assigned'
      await execute(
        `UPDATE packages SET status = 'assigned'
         WHERE order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in')`,
        [order.id, req.tenantId]
      ).catch(() => {});

      driverLoad[best.id]++;
      assigned++;
      results.push({
        order_id: order.id,
        order_number: order.order_number,
        driver: best.full_name,
        distance_km: best.distKm < 999 ? Number(best.distKm.toFixed(2)) : null,
      });

      // Notify each driver per assignment
      notifyDriverAssigned({
        order, driver: best, tenantId: req.tenantId,
      }).catch(() => {});
    }

    // Mark drivers busy if they ended the batch carrying any active work
    for (const [driverId, load] of Object.entries(driverLoad)) {
      if (load > 0) await execute("UPDATE drivers SET status = 'busy' WHERE id = ?", [driverId]);
    }

    return res.json({
      success: true,
      message: `Auto-assigned ${assigned} orders` + (skipped.length ? `, ${skipped.length} skipped` : ''),
      assigned,
      skipped_count: skipped.length,
      results,
      skipped,
      config: cfg,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Batch auto-assign failed' });
  }
});

export default router;
