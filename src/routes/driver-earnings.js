import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { getFinancialConfig, recordDriverEarning } from '../lib/financial.js';
import { driverStatement, statementOverview, statementCsv, overviewCsv } from '../lib/driver-statement.js';
import { buildDriverStatementPdf } from '../lib/driver-statement-pdf.js';

const router = express.Router();
router.use(authMiddleware);
// Drivers are let in for /my only: every other route here is the team's (a driver could list all
// earnings, add their own, mark them paid and recalculate)
const staff = requireRole('admin', 'dispatcher');

// ═══════════════════════════════════════════════════════════════
// #101 — DRIVER EARNINGS TRACKING
// ═══════════════════════════════════════════════════════════════

// GET /api/driver-earnings/my — Driver's own earnings (for mobile app)
// P6 — default limit raised to 50, response now includes total/pages.
router.get('/my', async (req, res) => {
  try {
    // Find the driver record for the current user
    const [driver] = await query('SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?', [req.user.id, req.tenantId]);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { date_from, date_to, status: earningStatus, page = 1, limit = 50 } = req.query;
    const lim = Math.min(parseInt(limit) || 50, 200);
    const pg = parseInt(page) || 1;
    const offset = (pg - 1) * lim;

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
      [...params, lim, offset]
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

    const totalNum = parseInt(total) || 0;
    return res.json({
      success: true,
      data: earnings,
      summary,
      pagination: { page: pg, limit: lim, total: totalNum, pages: Math.max(1, Math.ceil(totalNum / lim)) },
    });
  } catch (err) {
    console.error('Driver earnings /my error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch your earnings' });
  }
});

// GET /api/driver-earnings — list earnings for drivers (admin)
// P6 — default limit raised to 50, response now includes total/pages.
router.get('/', staff, async (req, res) => {
  try {
    const { driver_id, status, date_from, date_to, page = 1, limit = 50 } = req.query;
    const lim = Math.min(parseInt(limit) || 50, 200);
    const pg = parseInt(page) || 1;
    const offset = (pg - 1) * lim;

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
      [...params, lim, offset]
    );
    const [{ total }] = await query(`SELECT COUNT(*) as total FROM driver_earnings de WHERE ${where}`, params);

    const totalNum = parseInt(total) || 0;
    return res.json({
      success: true,
      data: earnings,
      pagination: { page: pg, limit: lim, total: totalNum, pages: Math.max(1, Math.ceil(totalNum / lim)) },
    });
  } catch (err) {
    console.error('Driver earnings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch driver earnings' });
  }
});

// GET /api/driver-earnings/summary — summary per driver
router.get('/summary', staff, async (req, res) => {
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
        -- (entries are deliveries, pickups and bonuses: counted apart)
        SUM(COALESCE(de.earning_type, 'delivery') = 'delivery') as deliveries,
        SUM(de.earning_type = 'pickup') as pickups,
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

// Release 2.1f-a (DRIVERPAY.md D110, D115): pay is paid only by closing a week; bonuses and fines are admins'
const adminOnly = requireRole('admin');

// POST /api/driver-earnings — record earning for an order (a bonus or a fine; on: the day it counts, YYYY-MM-DD, today when none)
// The order a bonus or fine is for (owner, Nov 21 2026: "a driver's commission is 15 and I want 5 more on one order"):
// order_id, or order_number as it is typed on the screen. The order must be this company's; the earning then carries it,
// so the order number shows on the week, the statement and the PDF beside the amount.
router.post('/', adminOnly, async (req, res) => {
  try {
    const { driver_id, order_id, order_number, earning_type = 'delivery', base_amount, bonus = 0, deductions = 0, notes, on } = req.body;
    if (!driver_id || !base_amount) return res.status(400).json({ success: false, message: 'driver_id and base_amount are required' });
    const [drv] = await query('SELECT id FROM drivers WHERE id = ? AND tenant_id = ?', [driver_id, req.tenantId]);
    if (!drv) return res.status(404).json({ success: false, message: 'Driver not found' });
    // The order, by id or by the number typed on the screen (an unknown number is said, never saved without the order)
    let orderId = null;
    if (order_id != null && order_id !== '') {
      const [o] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [order_id, req.tenantId]);
      if (!o) return res.status(404).json({ success: false, code: 'ORDER_NOT_FOUND', message: 'Order not found' });
      orderId = o.id;
    } else if (String(order_number || '').trim()) {
      const num = String(order_number).trim().slice(0, 100);
      const [o] = await query('SELECT id FROM orders WHERE tenant_id = ? AND order_number = ? LIMIT 1', [req.tenantId, num]);
      if (!o) return res.status(404).json({ success: false, code: 'ORDER_NOT_FOUND', message: `No order ${num}` });
      orderId = o.id;
    }
    // A day in a past week counts in that week (noon UTC of the day, inside it on every Gulf calendar)
    const onDay = /^\d{4}-\d{2}-\d{2}$/.test(String(on || '')) ? `${on} 12:00:00` : null;

    // A penalty is money the driver owes: stored as a negative earning, whatever sign was sent
    const gross = parseFloat(base_amount) + parseFloat(bonus) - parseFloat(deductions);
    const netAmount = earning_type === 'penalty' ? -Math.abs(gross) : gross;

    const result = await execute(
      `INSERT INTO driver_earnings (tenant_id, driver_id, order_id, earning_type, base_amount, bonus, deductions, net_amount, status, notes, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?, COALESCE(?, NOW()))`,
      [req.tenantId, driver_id, orderId, earning_type, base_amount, bonus, deductions, netAmount, 'pending', notes || null, onDay]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'driver_earning.created', entityType: 'driver_earning', entityId: result.insertId,
      newValue: { driver_id, order_id: orderId, net_amount: netAmount } });

    return res.status(201).json({ success: true, data: { id: result.insertId, net_amount: netAmount, order_id: orderId } });
  } catch (err) {
    console.error('Create earning error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create earning' });
  }
});

// PATCH /api/driver-earnings/:id — cancel an earning not closed yet (admins). Paying is closing the week (D110)
router.patch('/:id', adminOnly, async (req, res) => {
  try {
    const { status, notes, payment_method } = req.body;
    if (status === 'paid') return res.status(400).json({ success: false, code: 'PAY_BY_CLOSING', message: 'Pay is paid by closing the week in Cashflow › Driver pay' });
    if (!['cancelled'].includes(status)) return res.status(400).json({ success: false, message: 'status must be cancelled' });

    const [earning] = await query('SELECT * FROM driver_earnings WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!earning) return res.status(404).json({ success: false, message: 'Earning not found' });
    if (earning.settlement_id) return res.status(400).json({ success: false, code: 'CLOSED', message: 'This earning is in a closing. Undo the closing first.' });

    await execute('UPDATE driver_earnings SET status = ?, paid_at = ?, notes = COALESCE(?, notes) WHERE id = ?',
      [status, status === 'paid' ? new Date() : null, notes || null, earning.id]);

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: `driver_earning.${status}`, entityType: 'driver_earning', entityId: earning.id,
      oldValue: { status: earning.status }, newValue: { status, payment_method: payment_method || 'cash' } });

    return res.json({ success: true, message: `Earning marked ${status}` });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update earning' });
  }
});

// POST /api/driver-earnings/bulk-pay — retired (D110): pay is paid by closing the week, so every payment is in a statement and the cash
router.post('/bulk-pay', staff, async (req, res) => {
  if (req.body) return res.status(410).json({ success: false, code: 'PAY_BY_CLOSING', message: 'Pay is paid by closing the week in Cashflow › Driver pay' });
  try {
    const { driver_id, ids, amount, notes, payment_method } = req.body;

    let where = 'tenant_id = ? AND status = ?';
    const params = [req.tenantId, 'pending'];
    if (ids && ids.length) { where += ` AND id IN (${ids.map(() => '?').join(',')})`; params.push(...ids); }
    else if (driver_id) { where += ' AND driver_id = ?'; params.push(driver_id); }
    else return res.status(400).json({ success: false, message: 'Provide driver_id or ids[]' });

    // Get pending earnings to determine how many to pay
    const pendingRows = await query(`SELECT id, net_amount FROM driver_earnings WHERE ${where} ORDER BY created_at ASC`, params);
    if (!pendingRows.length) return res.json({ success: true, message: '0 earnings to pay', paid_count: 0, paid_amount: 0 });

    const totalPending = pendingRows.reduce((s, r) => s + Number(r.net_amount), 0);
    const payAmount = amount !== undefined && amount !== null ? parseFloat(amount) : totalPending;

    // If paying full or more, mark all as paid
    let paidIds = [];
    let actualPaid = 0;
    if (payAmount >= totalPending) {
      paidIds = pendingRows.map(r => r.id);
      actualPaid = totalPending;
    } else {
      // Partial: pay in order until amount is exhausted
      let remaining = payAmount;
      for (const row of pendingRows) {
        if (remaining <= 0) break;
        const rowAmt = Number(row.net_amount);
        if (remaining >= rowAmt) {
          paidIds.push(row.id);
          remaining -= rowAmt;
          actualPaid += rowAmt;
        } else {
          // Not enough left for this one: it stays unpaid (it used to be marked paid in full)
          break;
        }
      }
    }

    if (paidIds.length) {
      const placeholders = paidIds.map(() => '?').join(',');
      await execute(
        `UPDATE driver_earnings SET status = 'paid', paid_at = NOW(), notes = COALESCE(?, notes) WHERE id IN (${placeholders}) AND tenant_id = ?`,
        [notes || null, ...paidIds, req.tenantId]
      );
    }

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'driver_earning.bulk_paid',
      entityType: 'driver_earning', entityId: driver_id || null,
      newValue: { paid_count: paidIds.length, paid_amount: actualPaid, payment_method: payment_method || 'cash', requested_amount: payAmount } });

    const [_t] = await query('SELECT currency FROM tenants WHERE id = ?', [req.tenantId]);
    const currency = _t?.currency || 'AED';
    return res.json({ success: true, message: `${paidIds.length} earnings marked as paid (${currency} ${actualPaid.toFixed(2)})`, paid_count: paidIds.length, paid_amount: actualPaid });
  } catch (err) {
    console.error('Bulk pay error:', err);
    return res.status(500).json({ success: false, message: 'Failed to bulk pay' });
  }
});

// POST /api/driver-earnings/recalculate — backfill missing earnings for delivered orders (admins: it writes pay)
router.post('/recalculate', adminOnly, async (req, res) => {
  try {
    const { driver_id } = req.body;
    const config = await getFinancialConfig(req.tenantId);

    // A rate per delivery, or per km for a vehicle (release 2.1f-b, D111); drivers with their own rate are paid by it
    if ((parseFloat(config.driverEarningRate) || 0) <= 0 && !Object.keys(config.driverKmRates || {}).length) {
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
         AND COALESCE(de.earning_type, 'delivery') = 'delivery'
       WHERE ${where} AND de.id IS NULL
       ORDER BY o.delivered_at DESC LIMIT 500`,
      params
    );

    // The same pay as a delivery gets (the driver's own rate, per km, the rule kept on the line), without a weekly bonus
    let created = 0;
    for (const order of orders) {
      const r = await recordDriverEarning({
        tenantId: req.tenantId, driverId: order.driver_id, orderId: order.id, weeklyBonus: false,
        deliveryFee: parseFloat(order.delivery_fee) || 0,
        codAmount: order.payment_method === 'cod' ? (parseFloat(order.cod_amount) || 0) : 0,
      });
      if (r) created++;
    }

    return res.json({ success: true, message: `Backfilled ${created} earnings for ${orders.length} delivered orders`, created, scanned: orders.length });
  } catch (err) {
    console.error('Recalculate earnings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to recalculate earnings' });
  }
});

// ═══════════════════════════════════════════════════════════════
// Driver statements: each driver's pickups and deliveries in a period, with the commissions earned
// (lib/driver-statement.js). from / to = YYYY-MM-DD in the company's time zone, both included.
// ═══════════════════════════════════════════════════════════════
const ACTIVITIES = ['pickup', 'delivery'];
const rowFilters = (q) => ({
  activity: ACTIVITIES.includes(q.activity) ? q.activity : '',
  status: ['completed', 'pending', 'failed'].includes(q.status) ? q.status : '',
  q: String(q.q || '').slice(0, 100),
});
const sendCsv = (res, csv) => {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${csv.name}"`);
  return res.send(csv.content);
};

// GET /api/driver-earnings/statements?from&to[&format=csv] — every driver with work in the period
router.get('/statements', staff, async (req, res) => {
  try {
    const ov = await statementOverview({ tenantId: req.tenantId, from: req.query.from, to: req.query.to });
    if (ov.error) return res.status(ov.status).json({ success: false, message: ov.error });
    if (req.query.format === 'csv') return sendCsv(res, overviewCsv(ov));
    return res.json({ success: true, data: ov });
  } catch (err) {
    console.error('[DriverStatements] overview error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load driver statements' });
  }
});

// GET /api/driver-earnings/statements/:driverId?from&to[&format=csv&activity&status&q]
router.get('/statements/:driverId', staff, async (req, res) => {
  try {
    const st = await driverStatement({ tenantId: req.tenantId, driverId: req.params.driverId, from: req.query.from, to: req.query.to });
    if (st.error) return res.status(st.status).json({ success: false, message: st.error });
    if (req.query.format === 'csv') return sendCsv(res, statementCsv(st, rowFilters(req.query)));
    return res.json({ success: true, data: st });
  } catch (err) {
    console.error('[DriverStatements] statement error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load the driver statement' });
  }
});

// POST /api/driver-earnings/statements/:driverId/pdf?from&to&activity&status&q  body: { labels, lang }
// The page sends the words in the user's language, so the PDF matches the screen.
router.post('/statements/:driverId/pdf', staff, async (req, res) => {
  try {
    const st = await driverStatement({ tenantId: req.tenantId, driverId: req.params.driverId, from: req.query.from, to: req.query.to });
    if (st.error) return res.status(st.status).json({ success: false, message: st.error });
    const labels = req.body?.labels && typeof req.body.labels === 'object' ? req.body.labels : {};
    const lang = String(req.body?.lang || 'en').slice(0, 8);
    const filters = rowFilters(req.query);
    const pdf = await buildDriverStatementPdf({ statement: st, labels, lang, ...filters });
    const name = statementCsv(st, { activity: filters.activity }).name.replace(/\.csv$/, '.pdf');
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${name}"`);
    return res.send(pdf);
  } catch (err) {
    console.error('[DriverStatements] PDF error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to make the PDF' });
  }
});

export default router;
