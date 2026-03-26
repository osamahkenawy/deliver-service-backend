/**
 * OSRM Routing Service
 * Wraps self-hosted OSRM server for route, distance-matrix, and trip-optimization calls.
 * Uses in-memory cache with TTL to reduce duplicate requests.
 */

const OSRM_BASE = process.env.OSRM_URL || 'http://localhost:5000';
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const cache = new Map();

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) { cache.delete(key); return null; }
  return entry.data;
}

function cacheSet(key, data) {
  cache.set(key, { data, ts: Date.now() });
  // Periodic cleanup: keep cache under 5000 entries
  if (cache.size > 5000) {
    const now = Date.now();
    for (const [k, v] of cache) {
      if (now - v.ts > CACHE_TTL) cache.delete(k);
    }
  }
}

/**
 * Round coords to ~11m precision for cache key dedup
 */
function roundCoord(v) {
  return parseFloat(parseFloat(v).toFixed(4));
}

/**
 * Get a route between two points.
 * Returns { distance_km, duration_min, geometry (GeoJSON coords [[lng,lat],...]), polyline ([[lat,lng],...]) }
 */
export async function getRoute(fromLat, fromLng, toLat, toLng) {
  const key = `route:${roundCoord(fromLng)},${roundCoord(fromLat)};${roundCoord(toLng)},${roundCoord(toLat)}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = `${OSRM_BASE}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!resp.ok) throw new Error(`OSRM route error: ${resp.status}`);
  const data = await resp.json();
  if (data.code !== 'Ok' || !data.routes?.[0]) throw new Error(`OSRM: ${data.code || 'no route'}`);

  const route = data.routes[0];
  const result = {
    distance_km: Math.round(route.distance / 10) / 100,  // 2 decimals
    duration_min: Math.round(route.duration / 6) / 10,    // 1 decimal
    geometry: route.geometry.coordinates,                   // [[lng,lat],...]
    polyline: route.geometry.coordinates.map(c => [c[1], c[0]]), // [[lat,lng],...] for Leaflet
  };
  cacheSet(key, result);
  return result;
}

/**
 * Get a route through multiple waypoints (in order).
 * waypoints = [{lat, lng}, ...]  (at least 2)
 * Returns { distance_km, duration_min, geometry, polyline }
 */
export async function getRouteMulti(waypoints) {
  if (waypoints.length < 2) throw new Error('At least 2 waypoints required');
  const coords = waypoints.map(w => `${w.lng},${w.lat}`).join(';');
  const key = `routeM:${waypoints.map(w => `${roundCoord(w.lng)},${roundCoord(w.lat)}`).join(';')}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = `${OSRM_BASE}/route/v1/driving/${coords}?overview=full&geometries=geojson`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`OSRM multi-route error: ${resp.status}`);
  const data = await resp.json();
  if (data.code !== 'Ok' || !data.routes?.[0]) throw new Error(`OSRM: ${data.code || 'no route'}`);

  const route = data.routes[0];
  const result = {
    distance_km: Math.round(route.distance / 10) / 100,
    duration_min: Math.round(route.duration / 6) / 10,
    geometry: route.geometry.coordinates,
    polyline: route.geometry.coordinates.map(c => [c[1], c[0]]),
  };
  cacheSet(key, result);
  return result;
}

/**
 * Distance matrix via OSRM /table endpoint.
 * origins = [{lat,lng},...], destinations = [{lat,lng},...]
 * Returns { distances_km[][], durations_min[][] }
 */
export async function getDistanceMatrix(origins, destinations) {
  const allPoints = [...origins, ...destinations];
  const coords = allPoints.map(p => `${p.lng},${p.lat}`).join(';');
  const srcIndices = origins.map((_, i) => i).join(';');
  const dstIndices = destinations.map((_, i) => i + origins.length).join(';');

  const url = `${OSRM_BASE}/table/v1/driving/${coords}?sources=${srcIndices}&destinations=${dstIndices}&annotations=distance,duration`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!resp.ok) throw new Error(`OSRM table error: ${resp.status}`);
  const data = await resp.json();
  if (data.code !== 'Ok') throw new Error(`OSRM table: ${data.code}`);

  return {
    distances_km: data.distances.map(row => row.map(d => d !== null ? Math.round(d / 10) / 100 : null)),
    durations_min: data.durations.map(row => row.map(d => d !== null ? Math.round(d / 6) / 10 : null)),
  };
}

/**
 * Optimize stop order via OSRM /trip endpoint (TSP solver).
 * driverPos = {lat,lng}, stops = [{lat,lng,id,...},...]
 * Returns { optimized_order: [...stops in optimal sequence], total_distance_km, total_duration_min, polyline }
 */
export async function optimizeStops(driverPos, stops) {
  if (!stops.length) return { optimized_order: [], total_distance_km: 0, total_duration_min: 0, polyline: [] };
  if (stops.length === 1) {
    const r = await getRoute(driverPos.lat, driverPos.lng, stops[0].lat, stops[0].lng);
    return { optimized_order: stops, total_distance_km: r.distance_km, total_duration_min: r.duration_min, polyline: r.polyline };
  }

  const allPoints = [driverPos, ...stops];
  const coords = allPoints.map(p => `${p.lng},${p.lat}`).join(';');
  // source=first (driver pos), roundtrip=false, keep driver as start
  const url = `${OSRM_BASE}/trip/v1/driving/${coords}?source=first&roundtrip=false&geometries=geojson&overview=full`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!resp.ok) throw new Error(`OSRM trip error: ${resp.status}`);
  const data = await resp.json();
  if (data.code !== 'Ok' || !data.trips?.[0]) throw new Error(`OSRM trip: ${data.code || 'no trip'}`);

  const trip = data.trips[0];
  // waypoints[0] is driver — re-order the stops according to OSRM waypoint_index
  const waypointOrder = data.waypoints
    .slice(1) // skip driver position
    .sort((a, b) => a.waypoint_index - b.waypoint_index)
    .map(wp => stops[wp.trips_index !== undefined ? wp.waypoint_index - 1 : data.waypoints.indexOf(wp) - 1]);

  // More reliable: use waypoint indices directly
  const sortedWps = data.waypoints.slice(1).map((wp, origIdx) => ({
    origIdx,
    wpIdx: wp.waypoint_index,
  }));
  sortedWps.sort((a, b) => a.wpIdx - b.wpIdx);
  const optimizedStops = sortedWps.map(w => stops[w.origIdx]);

  return {
    optimized_order: optimizedStops,
    total_distance_km: Math.round(trip.distance / 10) / 100,
    total_duration_min: Math.round(trip.duration / 6) / 10,
    polyline: trip.geometry.coordinates.map(c => [c[1], c[0]]),
  };
}

/**
 * Get road distance between two points (simple wrapper for dispatch/pricing).
 * Returns { distance_km, duration_min }
 */
export async function getRoadDistance(fromLat, fromLng, toLat, toLng) {
  const key = `dist:${roundCoord(fromLng)},${roundCoord(fromLat)};${roundCoord(toLng)},${roundCoord(toLat)}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = `${OSRM_BASE}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=false`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!resp.ok) throw new Error(`OSRM distance error: ${resp.status}`);
  const data = await resp.json();
  if (data.code !== 'Ok' || !data.routes?.[0]) throw new Error(`OSRM: ${data.code || 'no route'}`);

  const result = {
    distance_km: Math.round(data.routes[0].distance / 10) / 100,
    duration_min: Math.round(data.routes[0].duration / 6) / 10,
  };
  cacheSet(key, result);
  return result;
}
