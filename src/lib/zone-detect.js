/**
 * Auto-detect zone from coordinates using point-in-circle matching.
 *
 * Given recipient_lat / recipient_lng, finds the closest matching zone
 * (active zone whose center is within its radius of the point).
 * If multiple zones match, returns the one with the smallest radius (most specific).
 */
import { query } from './database.js';

/**
 * Haversine distance in meters between two lat/lng points.
 */
function haversineMeters(lat1, lng1, lat2, lng2) {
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
    `SELECT id, center_lat, center_lng, radius
     FROM zones
     WHERE tenant_id = ? AND is_active = 1
       AND center_lat IS NOT NULL AND center_lng IS NOT NULL`,
    [tenantId]
  );

  let bestZone = null;
  let bestRadius = Infinity;

  for (const z of zones) {
    const dist = haversineMeters(lat, lng, parseFloat(z.center_lat), parseFloat(z.center_lng));
    const rad = parseFloat(z.radius) || 5000;
    if (dist <= rad && rad < bestRadius) {
      bestZone = z.id;
      bestRadius = rad;
    }
  }

  return bestZone;
}
