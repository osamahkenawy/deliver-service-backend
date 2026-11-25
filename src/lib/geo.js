/**
 * Pure geometry helpers for zones (no DB access).
 * Points are [lat, lng] pairs in degrees — the format zones.polygon is stored in and
 * lib/zone-detect.js reads.
 */

const EARTH_RADIUS_M = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

/** Haversine distance in metres between two lat/lng points. */
export function distanceMeters(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Read a stored/submitted polygon into [[lat, lng], ...] numbers.
 * Accepts a JSON string, [[lat, lng], ...] or [{ lat, lng }, ...]. Returns null when the
 * shape isn't a list of points (it does not range-check — see validateZonePayload).
 */
export function readPolygonPoints(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  let poly = raw;
  if (typeof raw === 'string') {
    try { poly = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(poly)) return null;
  const num = (v) => (typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN));
  const out = [];
  for (const p of poly) {
    if (Array.isArray(p) && p.length >= 2) out.push([num(p[0]), num(p[1])]);
    else if (p && typeof p === 'object' && 'lat' in p && ('lng' in p || 'lon' in p)) out.push([num(p.lat), num(p.lng ?? p.lon)]);
    else return null;
  }
  return out;
}

/** Project points to metres on a local equirectangular plane (fine at city/region scale). */
function project(points) {
  const lat0 = points.reduce((s, p) => s + p[0], 0) / points.length;
  const kx = EARTH_RADIUS_M * Math.cos(toRad(lat0));
  return points.map(([lat, lng]) => [toRad(lng) * kx, toRad(lat) * EARTH_RADIUS_M]);
}

/** Polygon area in square metres (shoelace on the local projection). */
export function polygonAreaM2(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  const xy = project(points);
  let sum = 0;
  for (let i = 0, j = xy.length - 1; i < xy.length; j = i++) {
    sum += xy[j][0] * xy[i][1] - xy[i][0] * xy[j][1];
  }
  return Math.abs(sum) / 2;
}

/** Area-weighted centroid as [lat, lng]; falls back to the vertex average for degenerate shapes. */
export function polygonCentroid(points) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    // Work in degrees (lng as x, lat as y); good enough for zone-sized shapes.
    const [yj, xj] = points[j];
    const [yi, xi] = points[i];
    const f = xj * yi - xi * yj;
    a += f;
    cx += (xj + xi) * f;
    cy += (yj + yi) * f;
  }
  if (Math.abs(a) < 1e-12) {
    const n = points.length;
    return [points.reduce((s, p) => s + p[0], 0) / n, points.reduce((s, p) => s + p[1], 0) / n];
  }
  a *= 0.5;
  return [cy / (6 * a), cx / (6 * a)];
}

/** True when two non-adjacent edges of the ring cross (a figure-8 / bow-tie shape). */
export function polygonSelfIntersects(points) {
  const n = points.length;
  if (n < 4) return false;
  const orient = (p, q, r) => {
    const v = (q[1] - p[1]) * (r[0] - q[0]) - (q[0] - p[0]) * (r[1] - q[1]);
    return Math.abs(v) < 1e-15 ? 0 : (v > 0 ? 1 : 2);
  };
  const onSeg = (p, q, r) => Math.min(p[0], r[0]) <= q[0] && q[0] <= Math.max(p[0], r[0])
    && Math.min(p[1], r[1]) <= q[1] && q[1] <= Math.max(p[1], r[1]);
  const cross = (p1, q1, p2, q2) => {
    const o1 = orient(p1, q1, p2), o2 = orient(p1, q1, q2), o3 = orient(p2, q2, p1), o4 = orient(p2, q2, q1);
    if (o1 !== o2 && o3 !== o4) return true;
    return (o1 === 0 && onSeg(p1, p2, q1)) || (o2 === 0 && onSeg(p1, q2, q1))
      || (o3 === 0 && onSeg(p2, p1, q2)) || (o4 === 0 && onSeg(p2, q1, q2));
  };
  for (let i = 0; i < n; i++) {
    const a1 = points[i], a2 = points[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      // skip the edge itself and edges sharing a vertex with it
      if (j === i || (j + 1) % n === i || (i + 1) % n === j) continue;
      if (cross(a1, a2, points[j], points[(j + 1) % n])) return true;
    }
  }
  return false;
}
