import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/pricing
router.get('/', async (req, res) => {
  try {
    const rules = await query(
      `SELECT p.*, z.name as zone_name FROM pricing_rules p
       LEFT JOIN zones z ON p.zone_id = z.id
       WHERE p.tenant_id = ? ORDER BY p.name`,
      [req.tenantId]
    );
    return res.json({ success: true, data: rules });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch pricing rules' });
  }
});

// POST /api/pricing
router.post('/', async (req, res) => {
  try {
    const {
      name, zone_id, client_type = 'all', base_price = 15, price_per_km = 0,
      price_per_kg = 0, min_price = 10, max_price = 500, cod_fee_pct = 0,
      express_surcharge = 10
    } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Name required' });
    const result = await execute(
      `INSERT INTO pricing_rules (tenant_id, name, zone_id, client_type, base_price, price_per_km,
        price_per_kg, min_price, max_price, cod_fee_pct, express_surcharge)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, name, zone_id || null, client_type, base_price, price_per_km,
       price_per_kg, min_price, max_price, cod_fee_pct, express_surcharge]
    );
    const [rule] = await query('SELECT * FROM pricing_rules WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: rule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to create pricing rule' });
  }
});

// GET /api/pricing/:id
router.get('/:id', async (req, res) => {
  try {
    const [rule] = await query(
      `SELECT p.*, z.name as zone_name FROM pricing_rules p
       LEFT JOIN zones z ON p.zone_id = z.id
       WHERE p.id = ? AND p.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!rule) return res.status(404).json({ success: false, message: 'Pricing rule not found' });
    return res.json({ success: true, data: rule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch pricing rule' });
  }
});

// PUT /api/pricing/:id
router.put('/:id', async (req, res) => {
  try {
    const {
      name, zone_id, client_type, base_price, price_per_km, price_per_kg,
      min_price, max_price, cod_fee_pct, express_surcharge, is_active
    } = req.body;
    await execute(
      `UPDATE pricing_rules SET name=?, zone_id=?, client_type=?, base_price=?, price_per_km=?,
       price_per_kg=?, min_price=?, max_price=?, cod_fee_pct=?, express_surcharge=?, is_active=?
       WHERE id = ? AND tenant_id = ?`,
      [name, zone_id || null, client_type || 'all', base_price, price_per_km, price_per_kg,
       min_price, max_price, cod_fee_pct, express_surcharge,
       is_active !== undefined ? is_active : true, req.params.id, req.tenantId]
    );
    const [rule] = await query('SELECT * FROM pricing_rules WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: rule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update pricing rule' });
  }
});

// DELETE /api/pricing/:id
router.delete('/:id', async (req, res) => {
  try {
    await execute('DELETE FROM pricing_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Pricing rule deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete pricing rule' });
  }
});

// POST /api/pricing/calculate — estimate delivery price
router.post('/calculate', async (req, res) => {
  try {
    const { zone_id, order_type, weight_kg, cod_amount, client_type, distance_km, order_subtotal } = req.body;
    const rules = await query(
      `SELECT * FROM pricing_rules WHERE tenant_id = ? AND is_active = TRUE
       AND (zone_id = ? OR zone_id IS NULL)
       AND (client_type = ? OR client_type = 'all')
       ORDER BY zone_id DESC LIMIT 1`,
      [req.tenantId, zone_id || null, client_type || 'other']
    );
    if (!rules.length) {
      return res.json({ success: true, data: { estimated_fee: 15, breakdown: { base: 15 } } });
    }
    const rule = rules[0];
    let fee = parseFloat(rule.base_price);
    const breakdown = { base: fee };

    // #64 — Distance-based pricing (if distance provided)
    if (distance_km && distance_km > 0 && parseFloat(rule.price_per_km) > 0) {
      const distFee = distance_km * parseFloat(rule.price_per_km);
      fee += distFee;
      breakdown.distance = distFee;
      breakdown.distance_km = distance_km;
    }

    if (weight_kg) {
      const wFee = weight_kg * rule.price_per_kg;
      fee += wFee;
      breakdown.weight = wFee;
    }
    if (order_type === 'express') {
      fee += parseFloat(rule.express_surcharge);
      breakdown.express_surcharge = parseFloat(rule.express_surcharge);
    }
    if (cod_amount > 0) {
      const codFee = (cod_amount * rule.cod_fee_pct) / 100;
      fee += codFee;
      breakdown.cod_fee = codFee;
    }

    // #63 — Surge pricing multiplier
    let surgeMultiplier = 1;
    try {
      const now = new Date();
      const dayOfWeek = now.getDay(); // 0=Sun
      const hour = now.getHours();
      const surgeRules = await query(
        `SELECT multiplier FROM surge_rules
         WHERE tenant_id = ? AND is_active = TRUE
           AND (day_of_week IS NULL OR day_of_week = ?)
           AND start_hour <= ? AND end_hour >= ?
           AND (zone_id IS NULL OR zone_id = ?)
         ORDER BY multiplier DESC LIMIT 1`,
        [req.tenantId, dayOfWeek, hour, hour, zone_id || 0]
      );
      if (surgeRules.length) {
        surgeMultiplier = parseFloat(surgeRules[0].multiplier) || 1;
        if (surgeMultiplier > 1) {
          breakdown.surge_multiplier = surgeMultiplier;
          fee *= surgeMultiplier;
        }
      }
    } catch (e) { /* surge table may not exist yet */ }

    fee = Math.max(parseFloat(rule.min_price), Math.min(fee, parseFloat(rule.max_price)));

    // #65 — Free delivery rules (if order subtotal >= threshold)
    let freeDelivery = false;
    try {
      const [setting] = await query(
        "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'free_delivery_min_order'",
        [req.tenantId]
      );
      if (setting && order_subtotal) {
        const threshold = parseFloat(setting.value) || 0;
        if (threshold > 0 && parseFloat(order_subtotal) >= threshold) {
          freeDelivery = true;
          breakdown.free_delivery = true;
          breakdown.free_delivery_threshold = threshold;
          fee = 0;
        }
      }
    } catch (e) { /* ignore */ }

    return res.json({ success: true, data: { estimated_fee: Math.round(fee * 100) / 100, breakdown, free_delivery: freeDelivery } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to calculate price' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #63 — SURGE PRICING CRUD
// ═══════════════════════════════════════════════════════════════

// GET /api/pricing/surge — list surge rules
router.get('/surge', async (req, res) => {
  try {
    const rules = await query(
      `SELECT s.*, z.name as zone_name FROM surge_rules s
       LEFT JOIN zones z ON s.zone_id = z.id
       WHERE s.tenant_id = ? ORDER BY s.day_of_week, s.start_hour`,
      [req.tenantId]
    );
    return res.json({ success: true, data: rules });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch surge rules' });
  }
});

// POST /api/pricing/surge — create surge rule
router.post('/surge', async (req, res) => {
  try {
    const { name, day_of_week, start_hour = 0, end_hour = 23, multiplier = 1.5, zone_id } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Name required' });
    if (multiplier < 1 || multiplier > 5) return res.status(400).json({ success: false, message: 'Multiplier must be 1-5' });

    const result = await execute(
      `INSERT INTO surge_rules (tenant_id, name, day_of_week, start_hour, end_hour, multiplier, zone_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, name, day_of_week ?? null, start_hour, end_hour, multiplier, zone_id || null]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'surge_rule.create', entityType: 'surge_rule', entityId: result.insertId, newValue: req.body });
    const [rule] = await query('SELECT * FROM surge_rules WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: rule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to create surge rule' });
  }
});

// PUT /api/pricing/surge/:id — update surge rule
router.put('/surge/:id', async (req, res) => {
  try {
    const { name, day_of_week, start_hour, end_hour, multiplier, zone_id, is_active } = req.body;
    await execute(
      `UPDATE surge_rules SET name=?, day_of_week=?, start_hour=?, end_hour=?, multiplier=?, zone_id=?, is_active=?
       WHERE id = ? AND tenant_id = ?`,
      [name, day_of_week ?? null, start_hour ?? 0, end_hour ?? 23, multiplier ?? 1.5,
       zone_id || null, is_active !== undefined ? is_active : 1, req.params.id, req.tenantId]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'surge_rule.update', entityType: 'surge_rule', entityId: parseInt(req.params.id), newValue: req.body });
    const [rule] = await query('SELECT * FROM surge_rules WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: rule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update surge rule' });
  }
});

// DELETE /api/pricing/surge/:id
router.delete('/surge/:id', async (req, res) => {
  try {
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'surge_rule.delete', entityType: 'surge_rule', entityId: parseInt(req.params.id) });
    await execute('DELETE FROM surge_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Surge rule deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete surge rule' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #64 — DISTANCE CALCULATION HELPER
// ═══════════════════════════════════════════════════════════════

// POST /api/pricing/distance — calculate distance between two points (Haversine)
router.post('/distance', async (req, res) => {
  try {
    const { pickup_lat, pickup_lng, delivery_lat, delivery_lng } = req.body;
    if (!pickup_lat || !pickup_lng || !delivery_lat || !delivery_lng) {
      return res.status(400).json({ success: false, message: 'pickup and delivery lat/lng required' });
    }
    const R = 6371; // Earth radius in km
    const dLat = (delivery_lat - pickup_lat) * Math.PI / 180;
    const dLng = (delivery_lng - pickup_lng) * Math.PI / 180;
    const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
              Math.cos(pickup_lat * Math.PI / 180) * Math.cos(delivery_lat * Math.PI / 180) *
              Math.sin(dLng/2) * Math.sin(dLng/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    const distance_km = Math.round(R * c * 100) / 100;
    // Apply road factor (1.3x straight line ≈ real road distance)
    const road_distance_km = Math.round(distance_km * 1.3 * 100) / 100;
    return res.json({ success: true, data: { straight_line_km: distance_km, estimated_road_km: road_distance_km } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to calculate distance' });
  }
});

export default router;
