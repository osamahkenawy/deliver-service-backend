import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { getRoadDistance } from '../lib/routing.js';

const router = express.Router();
router.use(authMiddleware);

// Valid client types (expanded to match all B2B/B2C use cases)
const VALID_CLIENT_TYPES = ['all', 'individual', 'business', 'vip', 'ecommerce', 'restaurant', 'corporate'];

// ═══════════════════════════════════════════════════════════════
// #63 — SURGE PRICING CRUD  (MUST be before /:id to avoid param capture)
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
    console.error('Surge GET error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch surge rules' });
  }
});

// POST /api/pricing/surge — create surge rule
router.post('/surge', async (req, res) => {
  try {
    const { name, day_of_week, start_hour = 0, end_hour = 23, multiplier = 1.5, zone_id } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Name required' });
    const mult = parseFloat(multiplier) || 1.5;
    if (mult < 1 || mult > 5) return res.status(400).json({ success: false, message: 'Multiplier must be between 1.0 and 5.0' });
    const sHour = Math.max(0, Math.min(23, parseInt(start_hour) || 0));
    const eHour = Math.max(0, Math.min(23, parseInt(end_hour) || 23));
    if (sHour > eHour) return res.status(400).json({ success: false, message: 'Start hour must be ≤ end hour' });

    const result = await execute(
      `INSERT INTO surge_rules (tenant_id, name, day_of_week, start_hour, end_hour, multiplier, zone_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, name, day_of_week ?? null, sHour, eHour, mult, zone_id || null]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'surge_rule.create', entityType: 'surge_rule', entityId: result.insertId, newValue: req.body });
    const [rule] = await query('SELECT * FROM surge_rules WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: rule });
  } catch (err) {
    console.error('Surge POST error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create surge rule' });
  }
});

// PUT /api/pricing/surge/:id — update surge rule
router.put('/surge/:id', async (req, res) => {
  try {
    const { name, day_of_week, start_hour, end_hour, multiplier, zone_id, is_active } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Name required' });
    const mult = parseFloat(multiplier) || 1.5;
    if (mult < 1 || mult > 5) return res.status(400).json({ success: false, message: 'Multiplier must be between 1.0 and 5.0' });
    const sHour = Math.max(0, Math.min(23, parseInt(start_hour) || 0));
    const eHour = Math.max(0, Math.min(23, parseInt(end_hour) || 23));

    const [existing] = await query('SELECT * FROM surge_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Surge rule not found' });

    await execute(
      `UPDATE surge_rules SET name=?, day_of_week=?, start_hour=?, end_hour=?, multiplier=?, zone_id=?, is_active=?
       WHERE id = ? AND tenant_id = ?`,
      [name, day_of_week ?? null, sHour, eHour, mult,
       zone_id || null, is_active !== undefined ? is_active : 1, req.params.id, req.tenantId]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'surge_rule.update', entityType: 'surge_rule', entityId: parseInt(req.params.id), oldValue: existing, newValue: req.body });
    const [rule] = await query('SELECT * FROM surge_rules WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: rule });
  } catch (err) {
    console.error('Surge PUT error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update surge rule' });
  }
});

// DELETE /api/pricing/surge/:id
router.delete('/surge/:id', async (req, res) => {
  try {
    const [existing] = await query('SELECT * FROM surge_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Surge rule not found' });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'surge_rule.delete', entityType: 'surge_rule', entityId: parseInt(req.params.id), oldValue: existing });
    await execute('DELETE FROM surge_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Surge rule deleted' });
  } catch (err) {
    console.error('Surge DELETE error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete surge rule' });
  }
});

// ═══════════════════════════════════════════════════════════════
// PRICE CALCULATOR  (before /:id to avoid param capture)
// ═══════════════════════════════════════════════════════════════

// POST /api/pricing/calculate — estimate delivery price
router.post('/calculate', async (req, res) => {
  try {
    const { zone_id, order_type, weight_kg, cod_amount, client_type, distance_km,
            order_subtotal, pickup_lat, pickup_lng, delivery_lat, delivery_lng } = req.body;
    const rules = await query(
      `SELECT * FROM pricing_rules WHERE tenant_id = ? AND is_active = TRUE
       AND (zone_id = ? OR zone_id IS NULL)
       AND (client_type = ? OR client_type = 'all')
       ORDER BY zone_id DESC, client_type DESC LIMIT 1`,
      [req.tenantId, zone_id || null, client_type || 'all']
    );
    if (!rules.length) {
      return res.json({ success: true, data: { estimated_fee: 15, breakdown: { base: 15 }, rule_name: 'Default', free_delivery: false } });
    }
    const rule = rules[0];
    let fee = parseFloat(rule.base_price) || 0;
    const breakdown = { base: fee };

    // Distance-based pricing: use provided distance_km, or compute via OSRM
    let dist = parseFloat(distance_km) || 0;
    let etaMin = null;
    if (dist === 0 && pickup_lat && pickup_lng && delivery_lat && delivery_lng) {
      try {
        const rd = await getRoadDistance(
          parseFloat(pickup_lat), parseFloat(pickup_lng),
          parseFloat(delivery_lat), parseFloat(delivery_lng)
        );
        dist = rd.distance_km;
        etaMin = rd.duration_min;
      } catch { /* fallback: dist stays 0 */ }
    }
    const pkm = parseFloat(rule.price_per_km) || 0;
    if (dist > 0 && pkm > 0) {
      const distFee = Math.round(dist * pkm * 100) / 100;
      fee += distFee;
      breakdown.distance = distFee;
      breakdown.distance_km = dist;
    }

    // Weight-based pricing
    const wkg = parseFloat(weight_kg) || 0;
    const ppkg = parseFloat(rule.price_per_kg) || 0;
    if (wkg > 0 && ppkg > 0) {
      const wFee = Math.round(wkg * ppkg * 100) / 100;
      fee += wFee;
      breakdown.weight = wFee;
      breakdown.weight_kg = wkg;
    }

    // Express surcharge
    if (order_type === 'express' || order_type === 'same_day') {
      const surcharge = parseFloat(rule.express_surcharge) || 0;
      if (surcharge > 0) {
        fee += surcharge;
        breakdown.express_surcharge = surcharge;
      }
    }

    // COD fee
    const cod = parseFloat(cod_amount) || 0;
    const codPct = parseFloat(rule.cod_fee_pct) || 0;
    if (cod > 0 && codPct > 0) {
      const codFee = Math.round(cod * codPct / 100 * 100) / 100;
      fee += codFee;
      breakdown.cod_fee = codFee;
    }

    // Surge pricing multiplier
    let surgeMultiplier = 1;
    try {
      const now = new Date();
      const dayOfWeek = now.getDay();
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
          const preSurge = fee;
          fee *= surgeMultiplier;
          breakdown.surge_addition = Math.round((fee - preSurge) * 100) / 100;
        }
      }
    } catch (e) { /* surge table may not exist yet */ }

    // Apply min/max bounds
    const minP = parseFloat(rule.min_price) || 0;
    const maxP = parseFloat(rule.max_price) || 999999;
    fee = Math.max(minP, Math.min(fee, maxP));
    if (fee === minP && fee !== parseFloat(rule.base_price)) breakdown.min_applied = true;
    if (fee === maxP) breakdown.max_applied = true;

    // Free delivery rules (if order subtotal >= threshold)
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
          breakdown.original_fee = fee;
          fee = 0;
        }
      }
    } catch (e) { /* ignore */ }

    return res.json({
      success: true,
      data: {
        estimated_fee: Math.round(fee * 100) / 100,
        breakdown,
        free_delivery: freeDelivery,
        rule_name: rule.name,
        rule_id: rule.id,
        eta_min: etaMin,
      }
    });
  } catch (err) {
    console.error('Calculate error:', err);
    return res.status(500).json({ success: false, message: 'Failed to calculate price' });
  }
});

// ═══════════════════════════════════════════════════════════════
// DISTANCE CALCULATION HELPER  (before /:id)
// ═══════════════════════════════════════════════════════════════

// POST /api/pricing/distance — calculate road distance between two points (OSRM)
router.post('/distance', async (req, res) => {
  try {
    const { pickup_lat, pickup_lng, delivery_lat, delivery_lng } = req.body;
    if (!pickup_lat || !pickup_lng || !delivery_lat || !delivery_lng) {
      return res.status(400).json({ success: false, message: 'pickup and delivery lat/lng required' });
    }
    // Haversine straight-line (always available)
    const R = 6371;
    const dLat = (delivery_lat - pickup_lat) * Math.PI / 180;
    const dLng = (delivery_lng - pickup_lng) * Math.PI / 180;
    const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
              Math.cos(pickup_lat * Math.PI / 180) * Math.cos(delivery_lat * Math.PI / 180) *
              Math.sin(dLng/2) * Math.sin(dLng/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    const straight_line_km = Math.round(R * c * 100) / 100;

    // Try OSRM for real road distance & ETA
    let road_distance_km = Math.round(straight_line_km * 1.3 * 100) / 100;
    let eta_min = null;
    try {
      const rd = await getRoadDistance(
        parseFloat(pickup_lat), parseFloat(pickup_lng),
        parseFloat(delivery_lat), parseFloat(delivery_lng)
      );
      road_distance_km = rd.distance_km;
      eta_min = rd.duration_min;
    } catch {
      // OSRM unavailable — keep the 1.3x haversine estimate
    }
    return res.json({ success: true, data: { straight_line_km, road_distance_km: road_distance_km, eta_min } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to calculate distance' });
  }
});

// ═══════════════════════════════════════════════════════════════
// BULK OPERATIONS  (before /:id)
// ═══════════════════════════════════════════════════════════════

// POST /api/pricing/bulk-toggle — activate/deactivate multiple rules
router.post('/bulk-toggle', async (req, res) => {
  try {
    const { ids, is_active } = req.body;
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ success: false, message: 'ids array required' });
    const placeholders = ids.map(() => '?').join(',');
    await execute(
      `UPDATE pricing_rules SET is_active = ? WHERE id IN (${placeholders}) AND tenant_id = ?`,
      [is_active ? 1 : 0, ...ids, req.tenantId]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'pricing_rule.bulk_toggle', entityType: 'pricing_rule', newValue: { ids, is_active } });
    return res.json({ success: true, message: `${ids.length} rules updated`, count: ids.length });
  } catch (err) {
    console.error('Bulk toggle error:', err);
    return res.status(500).json({ success: false, message: 'Failed to bulk update rules' });
  }
});

// POST /api/pricing/duplicate/:id — duplicate a pricing rule
router.post('/duplicate/:id', async (req, res) => {
  try {
    const [original] = await query(
      'SELECT * FROM pricing_rules WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!original) return res.status(404).json({ success: false, message: 'Pricing rule not found' });

    const newName = `${original.name} (Copy)`;
    const result = await execute(
      `INSERT INTO pricing_rules (tenant_id, name, zone_id, client_type, base_price, price_per_km,
        price_per_kg, min_price, max_price, cod_fee_pct, express_surcharge, is_active, priority, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [req.tenantId, newName, original.zone_id, original.client_type, original.base_price,
       original.price_per_km, original.price_per_kg, original.min_price, original.max_price,
       original.cod_fee_pct, original.express_surcharge, original.priority || 0, original.description || null]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'pricing_rule.duplicate', entityType: 'pricing_rule', entityId: result.insertId, newValue: { source_id: original.id } });
    const [rule] = await query('SELECT * FROM pricing_rules WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: rule });
  } catch (err) {
    console.error('Duplicate error:', err);
    return res.status(500).json({ success: false, message: 'Failed to duplicate pricing rule' });
  }
});

// GET /api/pricing/history — pricing changes audit log
router.get('/history', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;
    const rows = await query(
      `SELECT a.*, u.full_name as user_name
       FROM audit_logs a LEFT JOIN users u ON a.user_id = u.id
       WHERE a.tenant_id = ? AND a.entity_type IN ('pricing_rule', 'surge_rule')
       ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
      [req.tenantId, limit, offset]
    );
    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM audit_logs
       WHERE tenant_id = ? AND entity_type IN ('pricing_rule', 'surge_rule')`,
      [req.tenantId]
    );
    return res.json({ success: true, data: rows, total, page, limit });
  } catch (err) {
    console.error('History error:', err);
    return res.json({ success: true, data: [], total: 0, page: 1, limit: 20 });
  }
});

// GET /api/pricing/stats — pricing overview statistics
router.get('/stats', async (req, res) => {
  try {
    const [ruleStats] = await query(
      `SELECT COUNT(*) as total_rules,
              SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) as active_rules,
              AVG(base_price) as avg_base_price,
              MIN(base_price) as min_base_price,
              MAX(base_price) as max_base_price
       FROM pricing_rules WHERE tenant_id = ?`,
      [req.tenantId]
    );
    let surgeStats = { total_surge: 0, active_surge: 0 };
    try {
      const [ss] = await query(
        `SELECT COUNT(*) as total_surge,
                SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) as active_surge
         FROM surge_rules WHERE tenant_id = ?`,
        [req.tenantId]
      );
      surgeStats = ss;
    } catch (e) {}

    // Orders using pricing in last 30 days
    let recentOrders = { total_orders: 0, total_revenue: 0 };
    try {
      const [ro] = await query(
        `SELECT COUNT(*) as total_orders, COALESCE(SUM(delivery_fee), 0) as total_revenue
         FROM orders WHERE tenant_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`,
        [req.tenantId]
      );
      recentOrders = ro;
    } catch (e) {}

    return res.json({
      success: true,
      data: {
        ...ruleStats,
        ...surgeStats,
        orders_30d: recentOrders.total_orders,
        revenue_30d: parseFloat(recentOrders.total_revenue) || 0,
      }
    });
  } catch (err) {
    console.error('Stats error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

// ═══════════════════════════════════════════════════════════════
// PRICING RULES CRUD  (parametric /:id routes LAST)
// ═══════════════════════════════════════════════════════════════

// GET /api/pricing
router.get('/', async (req, res) => {
  try {
    const rules = await query(
      `SELECT p.*, z.name as zone_name FROM pricing_rules p
       LEFT JOIN zones z ON p.zone_id = z.id
       WHERE p.tenant_id = ? ORDER BY p.priority DESC, p.name`,
      [req.tenantId]
    );
    return res.json({ success: true, data: rules });
  } catch (err) {
    console.error('Pricing GET error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch pricing rules' });
  }
});

// POST /api/pricing
router.post('/', async (req, res) => {
  try {
    const {
      name, zone_id, client_type = 'all', base_price = 15, price_per_km = 0,
      price_per_kg = 0, min_price = 10, max_price = 500, cod_fee_pct = 0,
      express_surcharge = 10, priority = 0, description = ''
    } = req.body;

    if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
    const bp = parseFloat(base_price) || 0;
    const minP = parseFloat(min_price) || 0;
    const maxP = parseFloat(max_price) || 500;
    if (minP > maxP) return res.status(400).json({ success: false, message: 'Min price cannot exceed max price' });
    const codPct = parseFloat(cod_fee_pct) || 0;
    if (codPct < 0 || codPct > 100) return res.status(400).json({ success: false, message: 'COD fee % must be 0-100' });
    const ct = VALID_CLIENT_TYPES.includes(client_type) ? client_type : 'all';

    const result = await execute(
      `INSERT INTO pricing_rules (tenant_id, name, zone_id, client_type, base_price, price_per_km,
        price_per_kg, min_price, max_price, cod_fee_pct, express_surcharge, priority, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, name.trim(), zone_id || null, ct, bp, parseFloat(price_per_km) || 0,
       parseFloat(price_per_kg) || 0, minP, maxP, codPct, parseFloat(express_surcharge) || 0,
       parseInt(priority) || 0, description || null]
    );
    const [rule] = await query('SELECT * FROM pricing_rules WHERE id = ?', [result.insertId]);
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'pricing_rule.create', entityType: 'pricing_rule', entityId: result.insertId, newValue: rule });
    return res.status(201).json({ success: true, data: rule });
  } catch (err) {
    console.error('Pricing POST error:', err);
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
      min_price, max_price, cod_fee_pct, express_surcharge, is_active, priority, description
    } = req.body;

    if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
    const minP = parseFloat(min_price) || 0;
    const maxP = parseFloat(max_price) || 500;
    if (minP > maxP) return res.status(400).json({ success: false, message: 'Min price cannot exceed max price' });
    const codPct = parseFloat(cod_fee_pct) || 0;
    if (codPct < 0 || codPct > 100) return res.status(400).json({ success: false, message: 'COD fee % must be 0-100' });
    const ct = VALID_CLIENT_TYPES.includes(client_type) ? client_type : 'all';

    const [existing] = await query('SELECT * FROM pricing_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Pricing rule not found' });

    await execute(
      `UPDATE pricing_rules SET name=?, zone_id=?, client_type=?, base_price=?, price_per_km=?,
       price_per_kg=?, min_price=?, max_price=?, cod_fee_pct=?, express_surcharge=?, is_active=?,
       priority=?, description=?
       WHERE id = ? AND tenant_id = ?`,
      [name.trim(), zone_id || null, ct, parseFloat(base_price) || 0, parseFloat(price_per_km) || 0,
       parseFloat(price_per_kg) || 0, minP, maxP, codPct, parseFloat(express_surcharge) || 0,
       is_active !== undefined ? is_active : true,
       parseInt(priority) || 0, description || null,
       req.params.id, req.tenantId]
    );
    const [rule] = await query('SELECT * FROM pricing_rules WHERE id = ?', [req.params.id]);
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'pricing_rule.update', entityType: 'pricing_rule', entityId: parseInt(req.params.id), oldValue: existing, newValue: rule });
    return res.json({ success: true, data: rule });
  } catch (err) {
    console.error('Pricing PUT error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update pricing rule' });
  }
});

// DELETE /api/pricing/:id
router.delete('/:id', async (req, res) => {
  try {
    const [existing] = await query('SELECT * FROM pricing_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Pricing rule not found' });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'pricing_rule.delete', entityType: 'pricing_rule', entityId: parseInt(req.params.id), oldValue: existing });
    await execute('DELETE FROM pricing_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Pricing rule deleted' });
  } catch (err) {
    console.error('Pricing DELETE error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete pricing rule' });
  }
});

export default router;
