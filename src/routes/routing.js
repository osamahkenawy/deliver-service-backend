/**
 * Routing API — backend proxy for OSRM
 * All route/distance requests go through here so frontend never hits OSRM directly.
 */
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { staffOnly } from '../middleware/driver-scope.js';
import { getRoute, getRouteMulti, getDistanceMatrix, optimizeStops, getRoadDistance } from '../lib/routing.js';

// Points outside the routing map (lib/routing.js: Gulf states and Iraq) get 422 with unroutable,
// so the app can say routing isn't available there yet; anything else is the service being down.
function routingError(res, err) {
  if (err?.unroutable) {
    return res.status(422).json({ success: false, unroutable: true, message: 'Route planning is not available for this area yet' });
  }
  return res.status(502).json({ success: false, message: 'Routing service unavailable' });
}
import { query } from '../lib/database.js';
import { optimizeStopsPickupFirst, saveStopSequence } from './multi-stop.js';

const router = express.Router();
router.use(authMiddleware);
// Driver privacy (2026-11-14): optimising a driver's whole route (their stops and customers) is staff work

// POST /api/routing/route — single A→B route
router.post('/route', async (req, res) => {
  try {
    const { from_lat, from_lng, to_lat, to_lng } = req.body;
    if (!from_lat || !from_lng || !to_lat || !to_lng) {
      return res.status(400).json({ success: false, message: 'from_lat, from_lng, to_lat, to_lng required' });
    }
    const result = await getRoute(
      parseFloat(from_lat), parseFloat(from_lng),
      parseFloat(to_lat), parseFloat(to_lng)
    );
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Routing] route error:', err.message);
    return routingError(res, err);
  }
});

// POST /api/routing/route-multi — multi-waypoint route (in order)
router.post('/route-multi', async (req, res) => {
  try {
    const { waypoints } = req.body;
    if (!Array.isArray(waypoints) || waypoints.length < 2) {
      return res.status(400).json({ success: false, message: 'waypoints array (min 2) required, each {lat, lng}' });
    }
    const parsed = waypoints.map(w => ({ lat: parseFloat(w.lat), lng: parseFloat(w.lng) }));
    if (parsed.some(w => isNaN(w.lat) || isNaN(w.lng))) {
      return res.status(400).json({ success: false, message: 'Invalid coordinates in waypoints' });
    }
    const result = await getRouteMulti(parsed);
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Routing] route-multi error:', err.message);
    return routingError(res, err);
  }
});

// POST /api/routing/distance — road distance between two points
router.post('/distance', async (req, res) => {
  try {
    const { from_lat, from_lng, to_lat, to_lng } = req.body;
    if (!from_lat || !from_lng || !to_lat || !to_lng) {
      return res.status(400).json({ success: false, message: 'from_lat, from_lng, to_lat, to_lng required' });
    }
    const result = await getRoadDistance(
      parseFloat(from_lat), parseFloat(from_lng),
      parseFloat(to_lat), parseFloat(to_lng)
    );
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Routing] distance error:', err.message);
    return routingError(res, err);
  }
});

// POST /api/routing/matrix — distance matrix for dispatch scoring
router.post('/matrix', async (req, res) => {
  try {
    const { origins, destinations } = req.body;
    if (!Array.isArray(origins) || !Array.isArray(destinations) || !origins.length || !destinations.length) {
      return res.status(400).json({ success: false, message: 'origins and destinations arrays required' });
    }
    if (origins.length * destinations.length > 100) {
      return res.status(400).json({ success: false, message: 'Matrix too large (max 100 cells)' });
    }
    const o = origins.map(p => ({ lat: parseFloat(p.lat), lng: parseFloat(p.lng) }));
    const d = destinations.map(p => ({ lat: parseFloat(p.lat), lng: parseFloat(p.lng) }));
    const result = await getDistanceMatrix(o, d);
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Routing] matrix error:', err.message);
    return routingError(res, err);
  }
});

// POST /api/routing/optimize — TSP stop optimization
router.post('/optimize', async (req, res) => {
  try {
    const { driver_lat, driver_lng, stops } = req.body;
    if (!driver_lat || !driver_lng) {
      return res.status(400).json({ success: false, message: 'driver_lat, driver_lng required' });
    }
    if (!Array.isArray(stops) || !stops.length) {
      return res.status(400).json({ success: false, message: 'stops array required' });
    }
    if (stops.length > 25) {
      return res.status(400).json({ success: false, message: 'Max 25 stops for optimization' });
    }
    const driverPos = { lat: parseFloat(driver_lat), lng: parseFloat(driver_lng) };
    const parsedStops = stops.map(s => ({
      ...s,
      lat: parseFloat(s.lat),
      lng: parseFloat(s.lng),
    }));
    const result = await optimizeStops(driverPos, parsedStops);
    // optimized_order = the request's stop ids in visit order (what the driver app maps);
    // optimized_stops = the full stop objects
    return res.json({
      success: true,
      data: { ...result, optimized_order: result.optimized_order.map(s => s.id), optimized_stops: result.optimized_order },
    });
  } catch (err) {
    console.error('[Routing] optimize error:', err.message);
    return routingError(res, err);
  }
});

// POST /api/routing/batch-routes — batch multiple A→B route requests
router.post('/batch-routes', async (req, res) => {
  try {
    const { routes } = req.body;
    if (!Array.isArray(routes) || !routes.length) {
      return res.status(400).json({ success: false, message: 'routes array required' });
    }
    if (routes.length > 50) {
      return res.status(400).json({ success: false, message: 'Max 50 routes per batch' });
    }
    const results = await Promise.allSettled(
      routes.map(r => getRoute(
        parseFloat(r.from_lat), parseFloat(r.from_lng),
        parseFloat(r.to_lat), parseFloat(r.to_lng)
      ))
    );
    const data = results.map((r, i) => ({
      id: routes[i].id || i,
      success: r.status === 'fulfilled',
      ...(r.status === 'fulfilled' ? r.value : { error: r.reason?.message }),
    }));
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[Routing] batch error:', err.message);
    return routingError(res, err);
  }
});

// POST /api/routing/optimize-driver/:driverId — dispatcher-side route optimization
// Gathers all active stops for a driver, runs TSP, persists optimized sequence
router.post('/optimize-driver/:driverId', staffOnly, async (req, res) => {
  try {
    const driverId = parseInt(req.params.driverId, 10);
    if (!driverId) return res.status(400).json({ success: false, message: 'Invalid driver ID' });

    // Get driver latest GPS
    // Only this company's driver (release 1.1, N7)
    const [loc] = await query(
      `SELECT dl.lat, dl.lng FROM driver_locations dl JOIN drivers d ON d.id = dl.driver_id AND d.tenant_id = ?
       WHERE dl.driver_id = ? ORDER BY dl.id DESC LIMIT 1`,
      [req.tenantId, driverId]
    );
    if (!loc || !loc.lat || !loc.lng) {
      return res.status(400).json({ success: false, message: 'Driver has no GPS location' });
    }

    // Gather multi-stop order stops
    const stops = await query(
      `SELECT s.id, s.order_id, s.lat, s.lng, s.sequence_number, s.stop_type, s.contact_name, s.address
       FROM order_stops s
       JOIN orders o ON s.order_id = o.id
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
         AND s.status IN ('pending','arrived')
         AND s.lat IS NOT NULL AND s.lng IS NOT NULL`,
      [driverId, req.tenantId]
    );

    // Also include single-stop order destinations
    const singleOrders = await query(
      `SELECT o.id as order_id, o.recipient_lat as lat, o.recipient_lng as lng,
              o.recipient_name as contact_name, o.recipient_address as address
       FROM orders o
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND (o.is_multi_stop = 0 OR o.is_multi_stop IS NULL)
         AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
         AND o.recipient_lat IS NOT NULL AND o.recipient_lng IS NOT NULL`,
      [driverId, req.tenantId]
    );

    const allStops = [
      ...stops.map(s => ({ ...s, type: 'multi', lat: parseFloat(s.lat), lng: parseFloat(s.lng) })),
      ...singleOrders.map(s => ({ ...s, type: 'single', id: `order-${s.order_id}`, lat: parseFloat(s.lat), lng: parseFloat(s.lng) })),
    ];

    if (allStops.length < 2) {
      return res.json({ success: true, optimized: false, message: 'Not enough stops to optimize (need 2+)' });
    }

    const driverPos = { lat: parseFloat(loc.lat), lng: parseFloat(loc.lng) };
    const result = await optimizeStopsPickupFirst(driverPos, allStops);

    // Persist optimized sequence for multi-stop entries (numbered per order)
    await saveStopSequence(result.optimized_order, req.tenantId);

    return res.json({
      success: true,
      optimized: true,
      data: {
        stops_count: allStops.length,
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
        polyline: result.polyline || [],
        // false where the road map can't route these stops: the order and the line are by straight line distance
        road: result.road !== false,
        straight_line_km: result.straight_line_km ?? null,
      },
    });
  } catch (err) {
    console.error('[Routing] optimize-driver error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to optimize driver route' });
  }
});

export default router;
