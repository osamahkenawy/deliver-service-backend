/**
 * OSRM Routing Service
 * Wraps self-hosted OSRM server for route, distance-matrix, and trip-optimization calls.
 * Uses in-memory cache with TTL to reduce duplicate requests.
 */

// Self-hosted osrm-routed (car profile). Unset means no routing service: calls fail fast rather than
// sending coordinates to whatever else listens on a default port.
const OSRM_BASE = (process.env.OSRM_URL || '').replace(/\/+$/, '');
function osrmBase() {
  if (!OSRM_BASE) throw new Error('OSRM_URL is not set');
  return OSRM_BASE;
}
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
// OSRM snaps each point to the nearest road on its map. A point far off the map (another country)
// snaps that far away and gives a meaningless route, so more than this counts as no route.
const MAX_SNAP_M = 2000;
// OSRM answers that mean these points can't be routed (as opposed to a bad request or setup);
// InvalidValue is an impossible coordinate
const UNROUTABLE_CODES = ['NoRoute', 'NoSegment', 'NoMatch', 'InvalidValue'];
const CACHE_MAX = 1000;  // routes carry full geometries: keep memory bounded

// The routing map covers the Gulf states and Iraq (Geofabrik gcc-states + iraq, since 2026-10-27;
// /opt/osrm/build-gulf.sh on the server). Points elsewhere throw an error with unroutable = true
// rather than return a meaningless route; routes/routing.js answers those with 422.
const unroutableError = (msg) => Object.assign(new Error(msg), { unroutable: true });

/** Throws unroutable when OSRM couldn't route the points or snapped any of them too far (off its map) */
function checkRoutable(data, snapped = data?.waypoints) {
  if (UNROUTABLE_CODES.includes(data?.code)) throw unroutableError(`OSRM: ${data.code}`);
  if (Array.isArray(snapped) && snapped.some(w => w && w.distance > MAX_SNAP_M)) {
    throw unroutableError('OSRM: point is off the routing map');
  }
}
const cache = new Map();

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) { cache.delete(key); return null; }
  return entry.data;
}

function cacheSet(key, data) {
  cache.delete(key); // re-insert so insertion order is age order
  cache.set(key, { data, ts: Date.now() });
  // Map iterates oldest first: drop expired entries, then the oldest beyond CACHE_MAX
  const now = Date.now();
  for (const [k, v] of cache) {
    if (cache.size <= CACHE_MAX && now - v.ts <= CACHE_TTL) break;
    cache.delete(k);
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

  const url = `${osrmBase()}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const data = await resp.json().catch(() => null);
  checkRoutable(data);
  if (!resp.ok) throw new Error(`OSRM route error: ${resp.status}`);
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

  const url = `${osrmBase()}/route/v1/driving/${coords}?overview=full&geometries=geojson`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const data = await resp.json().catch(() => null);
  checkRoutable(data);
  if (!resp.ok) throw new Error(`OSRM multi-route error: ${resp.status}`);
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

  const url = `${osrmBase()}/table/v1/driving/${coords}?sources=${srcIndices}&destinations=${dstIndices}&annotations=distance,duration`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
  const data = await resp.json().catch(() => null);
  checkRoutable(data, [...(data?.sources || []), ...(data?.destinations || [])]);
  if (!resp.ok) throw new Error(`OSRM table error: ${resp.status}`);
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
    return { optimized_order: stops, total_distance_km: r.distance_km, total_duration_min: r.duration_min, polyline: r.polyline, road: true };
  }

  const allPoints = [driverPos, ...stops];
  const coords = allPoints.map(p => `${p.lng},${p.lat}`).join(';');
  // source=first (driver pos), roundtrip=false, keep driver as start
  const url = `${osrmBase()}/trip/v1/driving/${coords}?source=first&roundtrip=false&geometries=geojson&overview=full`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
  const data = await resp.json().catch(() => null);
  checkRoutable(data);
  if (!resp.ok) throw new Error(`OSRM trip error: ${resp.status}`);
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
    road: true,
  };
}

/** Straight line distance in km between two { lat, lng } points */
function straightKm(a, b) {
  const R = 6371, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The straight line from the driver through the stops in this order: { polyline [[lat,lng],...], km } */
export function straightPath(driverPos, stops) {
  const pts = [driverPos, ...stops];
  let km = 0;
  for (let i = 1; i < pts.length; i++) km += straightKm(pts[i - 1], pts[i]);
  return { polyline: pts.map(p => [p.lat, p.lng]), km: Math.round(km * 100) / 100 };
}

const STRAIGHT_EXACT_MAX = 12; // up to this many stops every order is weighed (Held-Karp, at most ~0.6 million steps)

/**
 * The stop order by straight line distance, for stops the road map can't route: it covers the Gulf states and Iraq only, so
 * companies anywhere else got "Failed to optimize" (Nov 22 2026). Up to 12 stops: the shortest order there is (Held-Karp,
 * open path from the driver). More: the nearest stop first, then 2-opt (reverse a stretch) and or-opt (move a stretch of 1 to
 * 3 stops elsewhere) while they shorten the path. The driver stays first. Same shape as optimizeStops, with road: false, no
 * road distance or time, and the straight line's km.
 */
export function optimizeStopsStraight(driverPos, stops) {
  if (!stops.length) return { optimized_order: [], total_distance_km: null, total_duration_min: null, polyline: [], road: false, straight_line_km: 0 };
  const pts = [driverPos, ...stops];
  const n = stops.length;
  const dist = pts.map(a => pts.map(b => straightKm(a, b)));
  const d = (i, j) => dist[i][j];
  let path;
  if (n <= STRAIGHT_EXACT_MAX) {
    // cost[mask][j]: the shortest path from the driver through the stops in mask, ending at stop j (stop j = bit j - 1)
    const full = (1 << n) - 1;
    const cost = Array.from({ length: 1 << n }, () => new Float64Array(n + 1).fill(Infinity));
    const from = Array.from({ length: 1 << n }, () => new Int8Array(n + 1).fill(-1));
    for (let j = 1; j <= n; j++) cost[1 << (j - 1)][j] = d(0, j);
    for (let mask = 1; mask <= full; mask++) {
      for (let j = 1; j <= n; j++) {
        const c = cost[mask][j];
        if (c === Infinity || !(mask & (1 << (j - 1)))) continue;
        for (let k = 1; k <= n; k++) {
          if (mask & (1 << (k - 1))) continue;
          const next = mask | (1 << (k - 1)), x = c + d(j, k);
          if (x < cost[next][k]) { cost[next][k] = x; from[next][k] = j; }
        }
      }
    }
    let end = 1;
    for (let j = 2; j <= n; j++) if (cost[full][j] < cost[full][end]) end = j;
    path = [];
    for (let mask = full, j = end; j > 0;) { path.unshift(j); const p = from[mask][j]; mask &= ~(1 << (j - 1)); j = p; }
    path.unshift(0);
  } else {
    // from the driver to `first`, then always the nearest stop left
    const nearestFrom = (first) => {
      const left = new Set(stops.map((_, i) => i + 1));
      left.delete(first);
      const p = [0, first];
      while (left.size) {
        const cur = p[p.length - 1];
        let best = null, bestKm = Infinity;
        for (const j of left) { const x = d(cur, j); if (x < bestKm) { bestKm = x; best = j; } }
        p.push(best);
        left.delete(best);
      }
      return p;
    };
    const lengthOf = (p) => p.reduce((s, x, i) => (i ? s + d(p[i - 1], x) : 0), 0);
    // a few starts (the 8 stops nearest the driver first), each improved; the shortest is kept
    const firsts = stops.map((_, i) => i + 1).sort((a, b) => d(0, a) - d(0, b)).slice(0, 8);
    let bestPath = null, bestKm = Infinity;
    for (const first of firsts) {
      path = nearestFrom(first);
      improve();
      const L = lengthOf(path);
      if (L < bestKm - 1e-9) { bestKm = L; bestPath = path; }
    }
    path = bestPath;
  }
  function improve() {
    for (let pass = 0, improved = true; improved && pass < 50; pass++) {
      improved = false;
      // 2-opt: reverse path[i..k]
      for (let i = 1; i < path.length - 1; i++) {
        for (let k = i + 1; k < path.length; k++) {
          const a = path[i - 1], b = path[i], c = path[k], e = path[k + 1];
          const now = d(a, b) + (e === undefined ? 0 : d(c, e));
          const swapped = d(a, c) + (e === undefined ? 0 : d(b, e));
          if (swapped < now - 1e-9) { path.splice(i, k - i + 1, ...path.slice(i, k + 1).reverse()); improved = true; }
        }
      }
      // or-opt: move a stretch of 1 to 3 stops (either way round) to the place where it saves the most
      for (let len = 1; len <= 3; len++) {
        for (let i = 1; i + len <= path.length; i++) {
          const seg = path.slice(i, i + len);
          const prev = path[i - 1], next = path[i + len];
          // what taking the stretch out saves
          const gain = d(prev, seg[0]) + (next === undefined ? 0 : d(seg[len - 1], next) - d(prev, next));
          const rest = [...path.slice(0, i), ...path.slice(i + len)];
          let bestAt = -1, bestRev = false, bestCost = gain - 1e-9;
          for (let at = 1; at <= rest.length; at++) {
            if (at === i) continue; // its own place
            const a = rest[at - 1], b = rest[at];
            for (const rev of [false, true]) {
              const f = rev ? seg[len - 1] : seg[0], l = rev ? seg[0] : seg[len - 1];
              const cost = d(a, f) + (b === undefined ? 0 : d(l, b) - d(a, b));
              if (cost < bestCost) { bestCost = cost; bestAt = at; bestRev = rev; }
            }
          }
          if (bestAt > 0) {
            path = [...rest.slice(0, bestAt), ...(bestRev ? [...seg].reverse() : seg), ...rest.slice(bestAt)];
            improved = true;
          }
        }
      }
    }
  }
  const order = path.slice(1).map(i => stops[i - 1]);
  const line = straightPath(driverPos, order);
  return { optimized_order: order, total_distance_km: null, total_duration_min: null, polyline: line.polyline, road: false, straight_line_km: line.km };
}

/**
 * Get road distance between two points (simple wrapper for dispatch/pricing).
 * Returns { distance_km, duration_min }. Throws when there is no route; the error has
 * unroutable = true when OSRM answered but can't route these points (off its map, no road),
 * as opposed to the service being unreachable.
 */
export async function getRoadDistance(fromLat, fromLng, toLat, toLng, { timeoutMs = 10000 } = {}) {
  const key = `dist:${roundCoord(fromLng)},${roundCoord(fromLat)};${roundCoord(toLng)},${roundCoord(toLat)}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = `${osrmBase()}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=false`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const data = await resp.json().catch(() => null);
  // Only these codes are about the points; any other (InvalidUrl, TooBig, ...) or no JSON at all is
  // the service or its setup, which callers treat as the service being down
  if (UNROUTABLE_CODES.includes(data?.code)) throw unroutableError(`OSRM: ${data.code}`);
  if (!resp.ok || !data || data.code !== 'Ok' || !data.routes?.[0]) {
    throw new Error(`OSRM distance error: ${resp.status} ${data?.code || ''}`.trim());
  }
  checkRoutable(data);

  const result = {
    distance_km: Math.round(data.routes[0].distance / 10) / 100,
    duration_min: Math.round(data.routes[0].duration / 6) / 10,
  };
  cacheSet(key, result);
  return result;
}
