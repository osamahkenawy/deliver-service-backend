import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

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
    const { zone_id, order_type, weight_kg, cod_amount, client_type } = req.body;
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
    fee = Math.max(parseFloat(rule.min_price), Math.min(fee, parseFloat(rule.max_price)));
    return res.json({ success: true, data: { estimated_fee: Math.round(fee * 100) / 100, breakdown } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to calculate price' });
  }
});

export default router;
