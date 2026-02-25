import express from 'express';
import { query } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();

// Validates a date string is YYYY-MM-DD format (no injection possible after this)
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// GET /api/reports — delivery platform reports
router.get('/', authMiddleware, async (req, res) => {
  try {
    const { type = 'overview', period = '30', date_from, date_to } = req.query;
    const tenantId = req.tenantId;

    // ── Validate & build date filter safely ──────────────────────────────────
    // days: clamp to 1-365 so no raw interpolation is possible
    const days = Math.min(Math.max(parseInt(period) || 30, 1), 365);

    let dateFilter;        // SQL fragment for orders.created_at
    let dateFilterJoin;    // SQL fragment for o.created_at (JOIN queries)
    let dateParams;        // Positional params that match the placeholders above

    if (date_from && date_to && DATE_RE.test(date_from) && DATE_RE.test(date_to)) {
      dateFilter     = 'DATE(created_at) BETWEEN ? AND ?';
      dateFilterJoin = 'DATE(o.created_at) BETWEEN ? AND ?';
      dateParams     = [date_from, date_to];
    } else if (date_from && date_to) {
      // Dates supplied but invalid format — reject
      return res.status(400).json({ success: false, message: 'Invalid date format. Use YYYY-MM-DD.' });
    } else {
      // Use period (already clamped integer)
      dateFilter     = 'created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)';
      dateFilterJoin = 'o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)';
      dateParams     = [days];
    }

    let data = {};

    // Overview stats
    const [totalOrders]    = await query(`SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND ${dateFilter}`, [tenantId, ...dateParams]);
    const [deliveredOrders] = await query(`SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status = 'delivered' AND ${dateFilter}`, [tenantId, ...dateParams]);
    const [failedOrders]   = await query(`SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status = 'failed' AND ${dateFilter}`, [tenantId, ...dateParams]);
    const [totalRevenue]   = await query(`SELECT COALESCE(SUM(delivery_fee - discount), 0) as total FROM orders WHERE tenant_id = ? AND status = 'delivered' AND ${dateFilter}`, [tenantId, ...dateParams]);
    const [codCollected]   = await query(`SELECT COALESCE(SUM(cod_amount), 0) as total FROM orders WHERE tenant_id = ? AND payment_method = 'cod' AND status = 'delivered' AND ${dateFilter}`, [tenantId, ...dateParams]);

    data.overview = {
      total_orders:  totalOrders.count || 0,
      delivered:     deliveredOrders.count || 0,
      failed:        failedOrders.count || 0,
      success_rate:  totalOrders.count > 0 ? ((deliveredOrders.count / totalOrders.count) * 100).toFixed(1) : 0,
      total_revenue: parseFloat(totalRevenue.total) || 0,
      cod_collected: parseFloat(codCollected.total) || 0,
    };

    // Delivery volume by day
    const volumeByDay = await query(
      `SELECT DATE(created_at) as date, COUNT(*) as total,
              SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed
       FROM orders WHERE tenant_id = ? AND ${dateFilter}
       GROUP BY DATE(created_at) ORDER BY date`,
      [tenantId, ...dateParams]
    );
    data.volume_by_day = volumeByDay;

    // Orders by zone
    const byZone = await query(
      `SELECT z.name as zone, COUNT(o.id) as orders,
              SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered,
              COALESCE(SUM(o.delivery_fee - o.discount), 0) as revenue
       FROM orders o JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ? AND ${dateFilterJoin}
       GROUP BY z.id ORDER BY orders DESC`,
      [tenantId, ...dateParams]
    );
    data.by_zone = byZone;

    // Orders by emirate
    const byEmirate = await query(
      `SELECT recipient_emirate as emirate, COUNT(*) as orders,
              SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered
       FROM orders WHERE tenant_id = ? AND ${dateFilter}
       GROUP BY recipient_emirate ORDER BY orders DESC`,
      [tenantId, ...dateParams]
    );
    data.by_emirate = byEmirate;

    // Driver performance
    const driverPerformance = await query(
      `SELECT d.full_name, d.vehicle_type,
              COUNT(o.id) as total_assigned,
              SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered,
              SUM(CASE WHEN o.status = 'failed' THEN 1 ELSE 0 END) as failed,
              COALESCE(SUM(o.delivery_fee - o.discount), 0) as revenue,
              d.rating
       FROM orders o JOIN drivers d ON o.driver_id = d.id
       WHERE o.tenant_id = ? AND ${dateFilterJoin}
       GROUP BY d.id ORDER BY delivered DESC LIMIT 20`,
      [tenantId, ...dateParams]
    );
    data.driver_performance = driverPerformance;

    // Orders by type
    const byType = await query(
      `SELECT order_type, COUNT(*) as count FROM orders WHERE tenant_id = ? AND ${dateFilter} GROUP BY order_type`,
      [tenantId, ...dateParams]
    );
    data.by_order_type = byType;

    // Orders by payment method
    const byPayment = await query(
      `SELECT payment_method, COUNT(*) as count, COALESCE(SUM(delivery_fee), 0) as revenue
       FROM orders WHERE tenant_id = ? AND status = 'delivered' AND ${dateFilter}
       GROUP BY payment_method`,
      [tenantId, ...dateParams]
    );
    data.by_payment_method = byPayment;

    return res.json({ success: true, data });
  } catch (error) {
    console.error('Reports error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate report' });
  }
});

export default router;
