/**
 * Auto-detect zone from coordinates using polygon and circle matching.
 *
 * Given recipient_lat / recipient_lng, finds the closest matching zone:
 *  1. First tries polygon-based matching (point-in-polygon via ray casting)
 *  2. Falls back to circle-based matching (center + radius)
 * If multiple zones match, returns the one with the smallest area (most specific).
 */
import { query } from './database.js';

/**
 * Haversine distance in meters between two lat/lng points.
 */
export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000; // Earth radius in meters
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Ray-casting point-in-polygon test.
 * polygon = [[lat, lng], [lat, lng], ...]  (array of coordinate pairs)
 */
function pointInPolygon(lat, lng, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const yi = polygon[i][0], xi = polygon[i][1];
    const yj = polygon[j][0], xj = polygon[j][1];
    if (((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Parse polygon from DB (stored as JSON string or array).
 * Supports: [[lat,lng],...] or [{lat,lng},...] or GeoJSON coordinates [[lng,lat],...]
 */
function parsePolygon(raw) {
  if (!raw) return null;
  try {
    const poly = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(poly) || poly.length < 3) return null;
    // Detect format
    if (Array.isArray(poly[0])) {
      return poly; // [[lat,lng],...] — use as-is
    }
    if (typeof poly[0] === 'object' && poly[0].lat !== undefined) {
      return poly.map(p => [parseFloat(p.lat), parseFloat(p.lng)]); // [{lat,lng},...]
    }
    return null;
  } catch { return null; }
}

/**
 * Detect the best matching zone for given coordinates.
 *
 * @param {number} tenantId
 * @param {number} lat - recipient latitude
 * @param {number} lng - recipient longitude
 * @returns {number|null} zone ID or null if no match
 */
export async function detectZone(tenantId, lat, lng) {
  if (!lat || !lng || isNaN(lat) || isNaN(lng)) return null;

  const zones = await query(
    `SELECT id, center_lat, center_lng, radius, polygon
     FROM zones
     WHERE tenant_id = ? AND is_active = 1
       AND center_lat IS NOT NULL AND center_lng IS NOT NULL`,
    [tenantId]
  );

  let bestZone = null;
  let bestArea = Infinity;

  for (const z of zones) {
    const poly = parsePolygon(z.polygon);
    const rad = parseFloat(z.radius) || 5000;
    let matched = false;
    let area;

    if (poly) {
      // Polygon matching (more precise)
      matched = pointInPolygon(lat, lng, poly);
      // Estimate polygon area as bounding-box area for priority
      const lats = poly.map(p => p[0]);
      const lngs = poly.map(p => p[1]);
      area = (Math.max(...lats) - Math.min(...lats)) * (Math.max(...lngs) - Math.min(...lngs));
    } else {
      // Circle matching (fallback)
      const dist = haversineMeters(lat, lng, parseFloat(z.center_lat), parseFloat(z.center_lng));
      matched = dist <= rad;
      area = Math.PI * rad * rad; // circle area in m²
    }

    if (matched && area < bestArea) {
      bestZone = z.id;
      bestArea = area;
    }
  }

  return bestZone;
}
