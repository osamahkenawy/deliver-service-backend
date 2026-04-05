import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { getFinancialConfig, computeDriverEarning } from '../lib/financial.js';

const router = express.Router();
router.use(authMiddleware);

// ═══════════════════════════════════════════════════════════════
// #101 — DRIVER EARNINGS TRACKING
// ═══════════════════════════════════════════════════════════════

// GET /api/driver-earnings/my — Driver's own earnings (for mobile app)
router.get('/my', async (req, res) => {
  try {
    // Find the driver record for the current user
    const [driver] = await query('SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?', [req.user.id, req.tenantId]);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { date_from, date_to, status: earningStatus, page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = 'de.tenant_id = ? AND de.driver_id = ?';
    const params = [req.tenantId, driver.id];

    if (earningStatus) { where += ' AND de.status = ?'; params.push(earningStatus); }
    if (date_from) { where += ' AND de.created_at >= ?'; params.push(date_from); }
    if (date_to) { where += ' AND de.created_at <= ?'; params.push(date_to + ' 23:59:59'); }

    const earnings = await query(
      `SELECT de.*, o.order_number
       FROM driver_earnings de
       LEFT JOIN orders o ON de.order_id = o.id
       WHERE ${where}
       ORDER BY de.created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );
    const [{ total }] = await query(`SELECT COUNT(*) as total FROM driver_earnings de WHERE ${where}`, params);

    // Also return a quick summary
    const [summary] = await query(
      `SELECT COALESCE(SUM(de.net_amount), 0) as total_earned,
              SUM(CASE WHEN de.status = 'paid' THEN de.net_amount ELSE 0 END) as total_paid,
              SUM(CASE WHEN de.status = 'pending' THEN de.net_amount ELSE 0 END) as total_pending,
              COUNT(*) as total_entries
       FROM driver_earnings de WHERE de.tenant_id = ? AND de.driver_id = ?`,
      [req.tenantId, driver.id]
    );

    return res.json({ success: true, data: earnings, summary, pagination: { page: parseInt(page), limit: parseInt(limit), total } });
  } catch (err) {
    console.error('Driver earnings /my error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch your earnings' });
  }
});

// GET /api/driver-earnings — list earnings for drivers
router.get('/', async (req, res) => {
  try {
    const { driver_id, status, date_from, date_to, page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = 'de.tenant_id = ?';
    const params = [req.tenantId];

    if (driver_id) { where += ' AND de.driver_id = ?'; params.push(driver_id); }
    if (status) { where += ' AND de.status = ?'; params.push(status); }
    if (date_from) { where += ' AND de.created_at >= ?'; params.push(date_from); }
    if (date_to) { where += ' AND de.created_at <= ?'; params.push(date_to + ' 23:59:59'); }

    const earnings = await query(
      `SELECT de.*, d.full_name as driver_name, d.phone as driver_phone, o.order_number
       FROM driver_earnings de
       LEFT JOIN drivers d ON de.driver_id = d.id
       LEFT JOIN orders o ON de.order_id = o.id
       WHERE ${where}
       ORDER BY de.created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );
    const [{ total }] = await query(`SELECT COUNT(*) as total FROM driver_earnings de WHERE ${where}`, params);

    return res.json({ success: true, data: earnings, pagination: { page: parseInt(page), limit: parseInt(limit), total } });
  } catch (err) {
    console.error('Driver earnings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch driver earnings' });
  }
});

// GET /api/driver-earnings/summary — summary per driver
router.get('/summary', async (req, res) => {
  try {
    const { date_from, date_to } = req.query;
    let dateFilter = '';
    const params = [req.tenantId];
    if (date_from && date_to) {
      dateFilter = ' AND de.created_at BETWEEN ? AND ?';
      params.push(date_from, date_to + ' 23:59:59');
    }

    const summary = await query(
      `SELECT de.driver_id, d.full_name as driver_name,
        COUNT(de.id) as total_entries,
        COALESCE(SUM(de.base_amount), 0) as total_base,
        COALESCE(SUM(de.bonus), 0) as total_bonus,
        COALESCE(SUM(de.deductions), 0) as total_deductions,
        COALESCE(SUM(de.net_amount), 0) as total_net,
        SUM(CASE WHEN de.status = 'paid' THEN de.net_amount ELSE 0 END) as total_paid,
        SUM(CASE WHEN de.status = 'pending' THEN de.net_amount ELSE 0 END) as total_pending
       FROM driver_earnings de
       LEFT JOIN drivers d ON de.driver_id = d.id
       WHERE de.tenant_id = ?${dateFilter}
       GROUP BY de.driver_id ORDER BY total_net DESC`,
      params
    );

    return res.json({ success: true, data: summary });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch earnings summary' });
  }
});

// POST /api/driver-earnings — record earning for an order
router.post('/', async (req, res) => {
  try {
    const { driver_id, order_id, earning_type = 'delivery', base_amount, bonus = 0, deductions = 0, notes } = req.body;
    if (!driver_id || !base_amount) return res.status(400).json({ success: false, message: 'driver_id and base_amount are required' });

    const netAmount = parseFloat(base_amount) + parseFloat(bonus) - parseFloat(deductions);

    const result = await execute(
      `INSERT INTO driver_earnings (tenant_id, driver_id, order_id, earning_type, base_amount, bonus, deductions, net_amount, status, notes)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [req.tenantId, driver_id, order_id || null, earning_type, base_amount, bonus, deductions, netAmount, 'pending', notes || null]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'driver_earning.created', entityType: 'driver_earning', entityId: result.insertId,
      newValue: { driver_id, order_id, net_amount: netAmount } });

    return res.status(201).json({ success: true, data: { id: result.insertId, net_amount: netAmount } });
  } catch (err) {
    console.error('Create earning error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create earning' });
  }
});

// PATCH /api/driver-earnings/:id — mark paid/cancelled
router.patch('/:id', async (req, res) => {
  try {
    const { status, notes } = req.body;
    if (!['paid', 'cancelled'].includes(status)) return res.status(400).json({ success: false, message: 'status must be paid or cancelled' });

    const [earning] = await query('SELECT * FROM driver_earnings WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!earning) return res.status(404).json({ success: false, message: 'Earning not found' });

    await execute('UPDATE driver_earnings SET status = ?, paid_at = ?, notes = COALESCE(?, notes) WHERE id = ?',
      [status, status === 'paid' ? new Date() : null, notes, earning.id]);

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: `driver_earning.${status}`, entityType: 'driver_earning', entityId: earning.id,
      oldValue: { status: earning.status }, newValue: { status } });

    return res.json({ success: true, message: `Earning marked ${status}` });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update earning' });
  }
});

// POST /api/driver-earnings/bulk-pay — mark multiple as paid
router.post('/bulk-pay', async (req, res) => {
  try {
    const { driver_id, ids } = req.body;

    let where = 'tenant_id = ? AND status = ?';
    const params = [req.tenantId, 'pending'];
    if (ids && ids.length) { where += ` AND id IN (${ids.map(() => '?').join(',')})`; params.push(...ids); }
    else if (driver_id) { where += ' AND driver_id = ?'; params.push(driver_id); }
    else return res.status(400).json({ success: false, message: 'Provide driver_id or ids[]' });

    const result = await execute(`UPDATE driver_earnings SET status = 'paid', paid_at = NOW() WHERE ${where}`, params);

    return res.json({ success: true, message: `${result.affectedRows} earnings marked as paid` });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to bulk pay' });
  }
});

// POST /api/driver-earnings/recalculate — backfill missing earnings for delivered orders
router.post('/recalculate', async (req, res) => {
  try {
    const { driver_id } = req.body;
    const config = await getFinancialConfig(req.tenantId);

    if ((parseFloat(config.driverEarningRate) || 0) <= 0) {
      return res.status(400).json({ success: false, message: 'Driver earning rate is not configured. Go to Settings → Delivery and set it first.' });
    }

    // Find delivered orders without driver_earnings records
    let where = "o.tenant_id = ? AND o.status = 'delivered' AND o.driver_id IS NOT NULL";
    const params = [req.tenantId];
    if (driver_id) { where += ' AND o.driver_id = ?'; params.push(driver_id); }

    const orders = await query(
      `SELECT o.id, o.driver_id, o.delivery_fee, o.cod_amount, o.payment_method
       FROM orders o
       LEFT JOIN driver_earnings de ON de.order_id = o.id AND de.driver_id = o.driver_id AND de.tenant_id = o.tenant_id
       WHERE ${where} AND de.id IS NULL
       ORDER BY o.delivered_at DESC LIMIT 500`,
      params
    );

    let created = 0;
    for (const order of orders) {
      const deliveryFee = parseFloat(order.delivery_fee) || 0;
      const codAmount = order.payment_method === 'cod' ? (parseFloat(order.cod_amount) || 0) : 0;
      const { baseAmount, codBonus, netEarning } = computeDriverEarning({ deliveryFee, codAmount, config });

      if (netEarning <= 0) continue;

      await execute(
        `INSERT INTO driver_earnings (tenant_id, driver_id, order_id, earning_type, base_amount, bonus, deductions, net_amount, status)
         VALUES (?, ?, ?, 'delivery', ?, ?, 0, ?, 'pending')`,
        [req.tenantId, order.driver_id, order.id, baseAmount, codBonus, netEarning]
      );
      created++;
    }

    return res.json({ success: true, message: `Backfilled ${created} earnings for ${orders.length} delivered orders`, created, scanned: orders.length });
  } catch (err) {
    console.error('Recalculate earnings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to recalculate earnings' });
  }
});

export default router;
