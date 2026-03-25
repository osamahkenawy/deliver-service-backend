import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/zones
router.get('/', async (req, res) => {
  try {
    const zones = await query(
      `SELECT z.*,
              COUNT(DISTINCT d.id) as driver_count,
              COUNT(DISTINCT o.id) as order_count
       FROM zones z
       LEFT JOIN drivers d ON d.zone_id = z.id
       LEFT JOIN orders o ON o.zone_id = z.id
       WHERE z.tenant_id = ?
       GROUP BY z.id ORDER BY z.emirate, z.name`,
      [req.tenantId]
    );
    return res.json({ success: true, data: zones });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch zones' });
  }
});

// GET /api/zones/:id
router.get('/:id', async (req, res) => {
  try {
    const [zone] = await query('SELECT * FROM zones WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!zone) return res.status(404).json({ success: false, message: 'Zone not found' });
    return res.json({ success: true, data: zone });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch zone' });
  }
});

// POST /api/zones
router.post('/', async (req, res) => {
  try {
    const { name, emirate, city, polygon, radius, center_lat, center_lng, color, notes,
            base_delivery_fee, extra_km_fee, max_weight_kg, estimated_minutes, is_active } = req.body;
    if (!name || !emirate) return res.status(400).json({ success: false, message: 'Name and emirate required' });
    const lat = center_lat !== undefined && center_lat !== null && center_lat !== '' ? parseFloat(center_lat) : null;
    const lng = center_lng !== undefined && center_lng !== null && center_lng !== '' ? parseFloat(center_lng) : null;
    if (lat === null || lng === null || isNaN(lat) || isNaN(lng)) {
      return res.status(400).json({ success: false, message: 'Zone center coordinates are required. Set a location on the map.' });
    }
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ success: false, message: 'Invalid coordinates. Latitude must be -90 to 90, longitude -180 to 180.' });
    }
    const rad = radius ? parseFloat(radius) : 5000;
    if (rad < 0) {
      return res.status(400).json({ success: false, message: 'Radius cannot be negative' });
    }
    const result = await execute(
      `INSERT INTO zones (tenant_id, name, emirate, city, base_delivery_fee, extra_km_fee,
        max_weight_kg, estimated_minutes, polygon, radius, center_lat, center_lng, color, notes, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, name, emirate, city || null,
       base_delivery_fee || 0, extra_km_fee || 0,
       max_weight_kg || null, estimated_minutes || null,
       polygon ? JSON.stringify(polygon) : null,
       rad, lat, lng,
       color || '#3B82F6', notes || null, is_active !== false]
    );
    const [zone] = await query('SELECT * FROM zones WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: zone });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to create zone' });
  }
});

// PUT /api/zones/:id
router.put('/:id', async (req, res) => {
  try {
    const { name, emirate, city, polygon, radius, center_lat, center_lng, color, notes,
            base_delivery_fee, extra_km_fee, max_weight_kg, estimated_minutes, is_active } = req.body;
    const lat = center_lat !== undefined && center_lat !== null && center_lat !== '' ? parseFloat(center_lat) : null;
    const lng = center_lng !== undefined && center_lng !== null && center_lng !== '' ? parseFloat(center_lng) : null;
    const rad = radius ? parseFloat(radius) : 5000;
    await execute(
      `UPDATE zones SET name=?, emirate=?, city=?, base_delivery_fee=?, extra_km_fee=?,
        max_weight_kg=?, estimated_minutes=?, polygon=?, radius=?, center_lat=?, center_lng=?,
        color=?, notes=?, is_active=? WHERE id = ? AND tenant_id = ?`,
      [name, emirate, city || null,
       base_delivery_fee || 0, extra_km_fee || 0,
       max_weight_kg || null, estimated_minutes || null,
       polygon ? JSON.stringify(polygon) : null,
       rad, lat, lng,
       color || '#3B82F6', notes || null,
       is_active !== undefined ? is_active : true, req.params.id, req.tenantId]
    );
    const [zone] = await query('SELECT * FROM zones WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: zone });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to update zone' });
  }
});

// DELETE /api/zones/:id
router.delete('/:id', async (req, res) => {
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
      'SELECT COUNT(*) as cnt FROM drivers WHERE zone_id = ?',
      [req.params.id]
    );
    if (driverRef && driverRef.cnt > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete zone — ${driverRef.cnt} driver(s) are assigned to it. Reassign them first.`
      });
    }

    // Safe to delete — also clean up pricing_rules referencing this zone
    await execute('DELETE FROM pricing_rules WHERE zone_id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    await execute('DELETE FROM zones WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Zone deleted' });
  } catch (err) {
    console.error('Zone delete error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete zone' });
  }
});

export default router;
