import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { validateZonePayload } from '../lib/validation.js';
import { readPolygonPoints } from '../lib/geo.js';
import { moveDrivers } from '../lib/driver-zones.js';

// 'polygon' when the zone has a usable polygon (>= 3 points), else 'circle' — lets the UI pick the editor.
const withShape = (z) => (z ? { ...z, shape: (readPolygonPoints(z.polygon)?.length || 0) >= 3 ? 'polygon' : 'circle' } : z);

const router = express.Router();
router.use(authMiddleware);

// /api/zones is mounted for admin and dispatcher (dispatchers choose zones for drivers and orders):
// creating, editing and deleting a zone stays with admins.
const adminOnly = requireRole('admin');

// Bad values that slip past validation (e.g. a column still at its legacy ENUM type)
// surface as a 400 with a readable message instead of a bare 500.
const ZONE_DATA_ERRORS = ['WARN_DATA_TRUNCATED', 'ER_TRUNCATED_WRONG_VALUE', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
  'ER_DATA_TOO_LONG', 'ER_WARN_DATA_OUT_OF_RANGE', 'ER_BAD_NULL_ERROR'];
function zoneDbError(err) {
  if (!ZONE_DATA_ERRORS.includes(err?.code)) return null;
  const col = /column '([^']+)'/i.exec(err.sqlMessage || '')?.[1];
  return col ? `Invalid value for ${col.replace(/_/g, ' ')}` : 'Invalid zone data';
}

// GET /api/zones
router.get('/', async (req, res) => {
  try {
    const zones = await query(
      `SELECT z.*,
              COUNT(DISTINCT d.id) as driver_count,
              COUNT(DISTINCT o.id) as order_count
       FROM zones z
       LEFT JOIN drivers d ON d.zone_id = z.id AND d.is_active = 1
       LEFT JOIN orders o ON o.zone_id = z.id
       WHERE z.tenant_id = ?
       GROUP BY z.id ORDER BY z.emirate, z.name`,
      [req.tenantId]
    );
    // Drivers who have the zone as one of their other zones count too (several zones per driver, Nov 17 2026)
    try {
      const extra = await query(
        `SELECT dz.zone_id, COUNT(DISTINCT dz.driver_id) AS n FROM driver_zones dz
         JOIN drivers d ON d.id = dz.driver_id AND d.tenant_id = dz.tenant_id AND d.is_active = 1
           AND d.zone_id IS NOT NULL AND d.zone_id <> dz.zone_id
         WHERE dz.tenant_id = ? GROUP BY dz.zone_id`, [req.tenantId]);
      const more = new Map(extra.map(r => [r.zone_id, Number(r.n)]));
      zones.forEach(z => { if (more.has(z.id)) z.driver_count = Number(z.driver_count) + more.get(z.id); });
    } catch (e) { console.error('[Zones] other zones count:', e.message); }
    return res.json({ success: true, data: zones.map(withShape) });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch zones' });
  }
});

// GET /api/zones/:id
router.get('/:id', async (req, res) => {
  try {
    const [zone] = await query('SELECT * FROM zones WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!zone) return res.status(404).json({ success: false, message: 'Zone not found' });
    return res.json({ success: true, data: withShape(zone) });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch zone' });
  }
});

// POST /api/zones
router.post('/', adminOnly, async (req, res) => {
  try {
    // emirate is optional (free-text region, falls back to city); center is required.
    const v = validateZonePayload(req.body, { requireCenter: true });
    if (!v.ok) return res.status(400).json({ success: false, message: v.message });
    const z = v.value;
    const result = await execute(
      `INSERT INTO zones (tenant_id, name, emirate, city, base_delivery_fee, extra_km_fee,
        max_weight_kg, estimated_minutes, polygon, radius, center_lat, center_lng, color, notes, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, z.name, z.emirate, z.city,
       z.base_delivery_fee, z.extra_km_fee,
       z.max_weight_kg, z.estimated_minutes,
       z.polygon,
       z.radius, z.center_lat, z.center_lng,
       z.color, z.notes, z.is_active]
    );
    const [zone] = await query('SELECT * FROM zones WHERE id = ? AND tenant_id = ?', [result.insertId, req.tenantId]);
    return res.status(201).json({ success: true, data: withShape(zone), message: 'Zone created' });
  } catch (err) {
    console.error(err);
    const msg = zoneDbError(err);
    if (msg) return res.status(400).json({ success: false, message: msg });
    return res.status(500).json({ success: false, message: 'Failed to create zone' });
  }
});

// PUT /api/zones/:id
router.put('/:id', adminOnly, async (req, res) => {
  try {
    // Same rules as create, except legacy zones may still have no center.
    const v = validateZonePayload(req.body, { requireCenter: false });
    if (!v.ok) return res.status(400).json({ success: false, message: v.message });
    const z = v.value;
    await execute(
      `UPDATE zones SET name=?, emirate=?, city=?, base_delivery_fee=?, extra_km_fee=?,
        max_weight_kg=?, estimated_minutes=?, polygon=?, radius=?, center_lat=?, center_lng=?,
        color=?, notes=?, is_active=? WHERE id = ? AND tenant_id = ?`,
      [z.name, z.emirate, z.city,
       z.base_delivery_fee, z.extra_km_fee,
       z.max_weight_kg, z.estimated_minutes,
       z.polygon,
       z.radius, z.center_lat, z.center_lng,
       z.color, z.notes,
       z.is_active, req.params.id, req.tenantId]
    );
    const [zone] = await query('SELECT * FROM zones WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!zone) return res.status(404).json({ success: false, message: 'Zone not found' });
    return res.json({ success: true, data: withShape(zone), message: 'Zone updated' });
  } catch (err) {
    console.error(err);
    const msg = zoneDbError(err);
    if (msg) return res.status(400).json({ success: false, message: msg });
    return res.status(500).json({ success: false, message: 'Failed to update zone' });
  }
});

// DELETE /api/zones/:id
router.delete('/:id', adminOnly, async (req, res) => {
  try {
    // Check for references before deleting
    const [orderRef] = await query(
      'SELECT COUNT(*) as cnt FROM orders WHERE zone_id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (orderRef && orderRef.cnt > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete zone — it is referenced by ${orderRef.cnt} order(s). Remove the zone from those orders first.`
      });
    }

    const [driverRef] = await query(
      'SELECT COUNT(*) as cnt FROM drivers WHERE zone_id = ? AND tenant_id = ? AND is_active = 1',
      [req.params.id, req.tenantId]
    );
    if (driverRef && driverRef.cnt > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete zone — ${driverRef.cnt} driver(s) are assigned to it. Reassign them first.`
      });
    }

    // Deactivated drivers don't hold a zone back, but must not come back pointing at it
    const inactive = await query('SELECT id FROM drivers WHERE zone_id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (inactive.length) {
      await moveDrivers({ tenantId: req.tenantId, driverIds: inactive.map(d => d.id), toZoneId: null, reason: 'Zone deleted', movedBy: req.user.id });
    }

    // Safe to delete — also clean up pricing_rules referencing this zone
    await execute('DELETE FROM pricing_rules WHERE zone_id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    // Drivers who had it as one of their other zones keep their main zone and the rest
    await execute('DELETE FROM driver_zones WHERE zone_id = ? AND tenant_id = ?', [req.params.id, req.tenantId])
      .catch(e => console.error('[Zones] other zones on delete:', e.message));
    await execute('DELETE FROM zones WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Zone deleted' });
  } catch (err) {
    console.error('Zone delete error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete zone' });
  }
});

export default router;
