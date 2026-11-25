import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { getRoadDistance } from '../lib/routing.js';
import { quoteDeliveryFee, PRICING_CLIENT_TYPES } from '../lib/pricing.js';
import { listCharges, createCharge, updateCharge, archiveCharge, ExtraChargeError } from '../lib/extra-charges.js';

const router = express.Router();
router.use(authMiddleware);

// Valid client types (expanded to match all B2B/B2C use cases)
const VALID_CLIENT_TYPES = ['all', ...PRICING_CLIENT_TYPES];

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

// POST /api/pricing/calculate — estimate delivery price (logic lives in lib/pricing.js,
// shared with POST /api/orders/quote-fee so the calculator and the order wizard agree)
router.post('/calculate', async (req, res) => {
  try {
    const quote = await quoteDeliveryFee(req.tenantId, req.body || {});
    if (!quote) {
      return res.json({ success: true, data: { estimated_fee: 15, breakdown: { base: 15 }, rule_name: 'Default', free_delivery: false } });
    }
    return res.json({
      success: true,
      data: {
        estimated_fee: quote.fee,
        breakdown: quote.breakdown,
        free_delivery: quote.free_delivery,
        rule_name: quote.rule.name,
        rule_id: quote.rule.id,
        eta_min: quote.eta_min,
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
      `INSERT INTO pricing_rules (tenant_id, name, zone_id, client_type, client_id, base_price, price_per_km,
        price_per_kg, min_price, max_price, cod_fee_pct, express_surcharge, is_active, priority, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [req.tenantId, newName, original.zone_id, original.client_type, original.client_id || null, original.base_price,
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

    // Orders in the last 30 days, and their revenue as Reports counts it: delivered orders' fees
    // less discounts (this summed every order's fee, cancelled and failed ones too)
    let recentOrders = { total_orders: 0, total_revenue: 0 };
    try {
      const [ro] = await query(
        `SELECT COUNT(*) as total_orders,
                COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee - COALESCE(discount, 0) END), 0) as total_revenue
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
// ONE MERCHANT'S FEES  (before /:id) — a fixed fee per zone, kept as that merchant's pricing rules
// ═══════════════════════════════════════════════════════════════

// A rule for one merchant: their id when it is this company's merchant, null for everyone;
// throws 400 for a merchant of another company or a removed one
async function ruleClientId(tenantId, clientId) {
  if (clientId === undefined || clientId === null || clientId === '') return null;
  const id = parseInt(clientId, 10);
  const [c] = id ? await query('SELECT id FROM clients WHERE id = ? AND tenant_id = ?', [id, tenantId]) : [];
  if (!c) throw { status: 400, message: 'Merchant not found' };
  return c.id;
}

const MERCHANT_FEE_MAX = 99999;
const money = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

// The rule a merchant's order would get without their own rules (zone before every zone, their
// client type before all, then priority, then the newest), as lib/pricing.js picks
async function standardRule(tenantId, zoneId, clientType) {
  const [rule] = await query(
    `SELECT id, name, base_price, price_per_km, price_per_kg, cod_fee_pct, express_surcharge, min_price, max_price
     FROM pricing_rules WHERE tenant_id = ? AND is_active = TRUE AND client_id IS NULL
       AND (zone_id = ? OR zone_id IS NULL) AND (client_type = ? OR client_type = 'all')
     ORDER BY (zone_id IS NULL) ASC, (client_type = 'all') ASC, priority DESC, id DESC LIMIT 1`,
    [tenantId, zoneId, clientType]
  );
  return rule || null;
}

/**
 * Every zone with the standard fee and this merchant's own (the Delivery fees dialog, and the profile's Prices tab,
 * release 1.8c-a): null when the merchant isn't this company's. Each fee comes with the rule's extras (COD %, express,
 * per kg) so the Prices tab can show them.
 */
export async function merchantFeeTable(tenantId, clientId) {
  const [client] = await query('SELECT id, full_name, company_name, type FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!client) return null;
  const clientType = PRICING_CLIENT_TYPES.includes(client.type) ? client.type : 'all';
  const zones = await query('SELECT id, name, base_delivery_fee, is_active FROM zones WHERE tenant_id = ? ORDER BY is_active DESC, name', [tenantId]);
  const own = await query(
    `SELECT id, zone_id, base_price, price_per_km, price_per_kg, cod_fee_pct, express_surcharge, is_active,
            UNIX_TIMESTAMP(created_at) AS changed_ts
     FROM pricing_rules WHERE tenant_id = ? AND client_id = ? ORDER BY priority DESC, id DESC`,
    [tenantId, client.id]
  );
  // The one the engine would use for each zone (newest / highest priority first)
  const ownFor = (zoneId) => own.find(r => (zoneId == null ? r.zone_id == null : r.zone_id === zoneId) && r.is_active);
  const extras = (r) => r && (parseFloat(r.price_per_km) > 0 || parseFloat(r.price_per_kg) > 0 || parseFloat(r.cod_fee_pct) > 0 || parseFloat(r.express_surcharge) > 0);
  const extrasOf = (r) => (r ? { cod_fee_pct: money(r.cod_fee_pct), express: money(r.express_surcharge), per_kg: money(r.price_per_kg), per_km: money(r.price_per_km) } : null);
  const allZones = ownFor(null);
  const rows = [];
  for (const z of zones) {
    const std = await standardRule(tenantId, z.id, clientType);
    const mine = ownFor(z.id);
    rows.push({
      zone_id: z.id, zone_name: z.name, zone_active: !!z.is_active,
      standard: std
        ? { source: 'rule', rule_name: std.name, fee: money(std.base_price), per_km: money(std.price_per_km), has_extras: !!extras(std), extras: extrasOf(std) }
        : { source: parseFloat(z.base_delivery_fee) > 0 ? 'zone' : 'none', fee: parseFloat(z.base_delivery_fee) > 0 ? money(z.base_delivery_fee) : null },
      merchant: mine ? { rule_id: mine.id, fee: money(mine.base_price), has_extras: !!extras(mine), extras: extrasOf(mine) } : null,
    });
  }
  // The standard rule for every zone (its extras show when the merchant has no rule of their own)
  const stdAll = await standardRule(tenantId, 0, clientType);
  const changed = own.reduce((m, r) => Math.max(m, Number(r.changed_ts) || 0), 0);
  return {
    client: { id: client.id, full_name: client.full_name, company_name: client.company_name },
    all_zones: allZones ? { rule_id: allZones.id, fee: money(allZones.base_price), has_extras: !!extras(allZones), extras: extrasOf(allZones) } : null,
    standard_all: stdAll ? { rule_name: stdAll.name, fee: money(stdAll.base_price), extras: extrasOf(stdAll) } : null,
    own_changed_at: changed ? new Date(changed * 1000).toISOString() : null,
    own_rule_ids: own.map(r => r.id),
    zones: rows,
  };
}

// GET /api/pricing/merchant/:clientId — every zone with the standard fee and this merchant's own
router.get('/merchant/:clientId', async (req, res) => {
  try {
    const data = await merchantFeeTable(req.tenantId, req.params.clientId);
    if (!data) return res.status(404).json({ success: false, message: 'Merchant not found' });
    return res.json({ success: true, data });
  } catch (err) {
    console.error('Merchant fees GET error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the merchant fees' });
  }
});

// PUT /api/pricing/merchant/:clientId — { zones: [{ zone_id, fee }], all_zones: fee } where a blank
// fee removes that merchant price. A price is a fixed fee: a merchant rule made with per-km or other
// extras in the rule form keeps them, only its base fee changes.
/**
 * One merchant's delivery fee per zone (Clients › Delivery fees, and the merchant import): zones =
 * [{ zone_id, fee }], allZones = the fee in every zone (undefined = leave it); a blank fee removes that
 * merchant rule. Returns { status, body } for the route to send.
 */
export async function saveMerchantFees({ tenantId, userId = null, clientId, zones = [], allZones }) {
  const reply = (status, payload) => ({ status, body: payload });
  const [client] = await query('SELECT id, full_name, company_name FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!client) return reply(404, { success: false, message: 'Merchant not found' });
  const zoneRows = await query('SELECT id, name FROM zones WHERE tenant_id = ?', [tenantId]);
  const zoneName = new Map(zoneRows.map(z => [z.id, z.name]));
  const wanted = [];
  for (const z of Array.isArray(zones) ? zones : []) {
    const zid = parseInt(z?.zone_id, 10);
    if (!zoneName.has(zid)) return reply(400, { success: false, message: 'Unknown zone' });
    wanted.push({ zone_id: zid, fee: z.fee });
  }
  if (allZones !== undefined) wanted.push({ zone_id: null, fee: allZones });
  for (const w of wanted) {
    if (w.fee === '' || w.fee === null || w.fee === undefined) { w.fee = null; continue; }
    const f = parseFloat(w.fee);
    if (!Number.isFinite(f) || f < 0 || f > MERCHANT_FEE_MAX) {
      return reply(400, { success: false, code: 'BAD_FEE', zone_id: w.zone_id, message: `Fees go from 0 to ${MERCHANT_FEE_MAX}` });
    }
    w.fee = money(f);
  }

  const label = client.company_name || client.full_name;
  let changed = 0;
  for (const w of wanted) {
    const zoneSql = w.zone_id == null ? 'zone_id IS NULL' : 'zone_id = ?';
    const zoneArgs = w.zone_id == null ? [] : [w.zone_id];
    const existing = await query(
      `SELECT * FROM pricing_rules WHERE tenant_id = ? AND client_id = ? AND ${zoneSql} ORDER BY priority DESC, id DESC`,
      [tenantId, client.id, ...zoneArgs]
    );
    if (w.fee == null) {
      if (!existing.length) continue;
      await execute(`DELETE FROM pricing_rules WHERE tenant_id = ? AND client_id = ? AND ${zoneSql}`, [tenantId, client.id, ...zoneArgs]);
      for (const r of existing) {
        await logAudit({ tenantId: tenantId, userId: userId, action: 'pricing_rule.delete', entityType: 'pricing_rule', entityId: r.id, oldValue: r });
      }
      changed++;
    } else if (existing.length) {
      const r = existing[0];
      if (money(r.base_price) === w.fee && r.is_active) continue;
      // The fee itself: a min/max made in the rule form must not hold it up or down
      await execute(
        `UPDATE pricing_rules SET base_price = ?, min_price = LEAST(COALESCE(min_price, 0), ?), max_price = GREATEST(COALESCE(max_price, 0), ?), is_active = 1
         WHERE id = ? AND tenant_id = ?`,
        [w.fee, w.fee, w.fee, r.id, tenantId]
      );
      await logAudit({ tenantId: tenantId, userId: userId, action: 'pricing_rule.update', entityType: 'pricing_rule', entityId: r.id, oldValue: r, newValue: { base_price: w.fee } });
      changed++;
    } else {
      const name = `${label} · ${w.zone_id == null ? 'All zones' : zoneName.get(w.zone_id)}`.slice(0, 100);
      const result = await execute(
        `INSERT INTO pricing_rules (tenant_id, name, zone_id, client_type, client_id, base_price, price_per_km,
          price_per_kg, min_price, max_price, cod_fee_pct, express_surcharge, priority, description)
         VALUES (?, ?, ?, 'all', ?, ?, 0, 0, 0, ?, 0, 0, 0, ?)`,
        [tenantId, name, w.zone_id, client.id, w.fee, Math.max(w.fee, MERCHANT_FEE_MAX), 'Merchant fee']
      );
      await logAudit({ tenantId: tenantId, userId: userId, action: 'pricing_rule.create', entityType: 'pricing_rule', entityId: result.insertId, newValue: { client_id: client.id, zone_id: w.zone_id, base_price: w.fee } });
      changed++;
    }
  }
  return reply(200, { success: true, changed });
}

router.put('/merchant/:clientId', async (req, res) => {
  try {
    const r = await saveMerchantFees({ tenantId: req.tenantId, userId: req.user?.id, clientId: req.params.clientId,
      zones: req.body?.zones, allZones: 'all_zones' in (req.body || {}) ? req.body.all_zones : undefined });
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error('Merchant fees PUT error:', err);
    return res.status(500).json({ success: false, message: 'Failed to save the merchant fees' });
  }
});

// ═══════════════════════════════════════════════════════════════
// EXTRA CHARGES (release 1.6c, D79 to D81): the company's list, added to an order's fee when picked.
// Admins only (as the rest of Pricing). Before /:id.
// ═══════════════════════════════════════════════════════════════
const extraFail = (res, err, what) => {
  if (err instanceof ExtraChargeError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`Extra charges ${what} error:`, err);
  return res.status(500).json({ success: false, message: 'Failed to save the extra charge' });
};

// GET /api/pricing/extra-charges — the list (the starter list on a first visit)
router.get('/extra-charges', async (req, res) => {
  try {
    return res.json({ success: true, data: await listCharges(req.tenantId) });
  } catch (err) { return extraFail(res, err, 'GET'); }
});

// POST /api/pricing/extra-charges { name, description, amount, is_active }
router.post('/extra-charges', async (req, res) => {
  try {
    const charge = await createCharge(req.tenantId, req.body || {});
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'extra_charge.create', entityType: 'extra_charge', entityId: charge.id, newValue: charge });
    return res.status(201).json({ success: true, data: charge });
  } catch (err) { return extraFail(res, err, 'POST'); }
});

// PUT /api/pricing/extra-charges/:id — any of name, description, amount, is_active
router.put('/extra-charges/:id', async (req, res) => {
  try {
    const { before, after } = await updateCharge(req.tenantId, parseInt(req.params.id) || 0, req.body || {});
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'extra_charge.update', entityType: 'extra_charge', entityId: after.id, oldValue: before, newValue: after });
    return res.json({ success: true, data: after });
  } catch (err) { return extraFail(res, err, 'PUT'); }
});

// DELETE /api/pricing/extra-charges/:id — off the list (archived: orders keep their lines)
router.delete('/extra-charges/:id', async (req, res) => {
  try {
    await archiveCharge(req.tenantId, parseInt(req.params.id) || 0);
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'extra_charge.archive', entityType: 'extra_charge', entityId: parseInt(req.params.id) || 0 });
    return res.json({ success: true });
  } catch (err) { return extraFail(res, err, 'DELETE'); }
});

// ═══════════════════════════════════════════════════════════════
// PRICING RULES CRUD  (parametric /:id routes LAST)
// ═══════════════════════════════════════════════════════════════

// GET /api/pricing
router.get('/', async (req, res) => {
  try {
    const rules = await query(
      `SELECT p.*, z.name as zone_name, c.full_name as client_name, c.company_name as client_company
       FROM pricing_rules p
       LEFT JOIN zones z ON p.zone_id = z.id
       LEFT JOIN clients c ON c.id = p.client_id AND c.tenant_id = p.tenant_id
       WHERE p.tenant_id = ? ORDER BY (p.client_id IS NULL) DESC, p.priority DESC, p.name`,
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
      express_surcharge = 10, priority = 0, description = '', client_id = null
    } = req.body;

    if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
    const bp = parseFloat(base_price) || 0;
    const minP = parseFloat(min_price) || 0;
    const maxP = parseFloat(max_price) || 500;
    if (minP > maxP) return res.status(400).json({ success: false, message: 'Min price cannot exceed max price' });
    const codPct = parseFloat(cod_fee_pct) || 0;
    if (codPct < 0 || codPct > 100) return res.status(400).json({ success: false, message: 'COD fee % must be 0-100' });
    // A rule for one merchant applies to them whatever their type
    const cid = await ruleClientId(req.tenantId, client_id);
    const ct = cid ? 'all' : VALID_CLIENT_TYPES.includes(client_type) ? client_type : 'all';

    const result = await execute(
      `INSERT INTO pricing_rules (tenant_id, name, zone_id, client_type, client_id, base_price, price_per_km,
        price_per_kg, min_price, max_price, cod_fee_pct, express_surcharge, priority, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, name.trim(), zone_id || null, ct, cid, bp, parseFloat(price_per_km) || 0,
       parseFloat(price_per_kg) || 0, minP, maxP, codPct, parseFloat(express_surcharge) || 0,
       parseInt(priority) || 0, description || null]
    );
    const [rule] = await query('SELECT * FROM pricing_rules WHERE id = ?', [result.insertId]);
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'pricing_rule.create', entityType: 'pricing_rule', entityId: result.insertId, newValue: rule });
    return res.status(201).json({ success: true, data: rule });
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('Pricing POST error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create pricing rule' });
  }
});

// GET /api/pricing/:id
router.get('/:id', async (req, res) => {
  try {
    const [rule] = await query(
      `SELECT p.*, z.name as zone_name, c.full_name as client_name, c.company_name as client_company
       FROM pricing_rules p
       LEFT JOIN zones z ON p.zone_id = z.id
       LEFT JOIN clients c ON c.id = p.client_id AND c.tenant_id = p.tenant_id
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

    const [existing] = await query('SELECT * FROM pricing_rules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Pricing rule not found' });
    // The merchant stays as it was unless the edit sends client_id (null = back to everyone)
    const cid = 'client_id' in req.body ? await ruleClientId(req.tenantId, req.body.client_id) : (existing.client_id || null);
    const ct = cid ? 'all' : VALID_CLIENT_TYPES.includes(client_type) ? client_type : 'all';

    await execute(
      `UPDATE pricing_rules SET name=?, zone_id=?, client_type=?, client_id=?, base_price=?, price_per_km=?,
       price_per_kg=?, min_price=?, max_price=?, cod_fee_pct=?, express_surcharge=?, is_active=?,
       priority=?, description=?
       WHERE id = ? AND tenant_id = ?`,
      [name.trim(), zone_id || null, ct, cid, parseFloat(base_price) || 0, parseFloat(price_per_km) || 0,
       parseFloat(price_per_kg) || 0, minP, maxP, codPct, parseFloat(express_surcharge) || 0,
       is_active !== undefined ? is_active : true,
       parseInt(priority) || 0, description || null,
       req.params.id, req.tenantId]
    );
    const [rule] = await query('SELECT * FROM pricing_rules WHERE id = ?', [req.params.id]);
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'pricing_rule.update', entityType: 'pricing_rule', entityId: parseInt(req.params.id), oldValue: existing, newValue: rule });
    return res.json({ success: true, data: rule });
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ success: false, message: err.message });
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
