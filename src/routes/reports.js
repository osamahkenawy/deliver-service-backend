import express from 'express';
import { query } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { refreshSchedule, stopSchedule, generateReportData, buildReportHTML, executeSchedule } from '../lib/scheduled-reports.js';
import { sendEmail, getTenantBranding } from '../lib/email.js';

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

    // Top clients (#46)
    const topClients = await query(
      `SELECT c.id, c.name, c.company, c.email,
              COUNT(o.id) as orders,
              SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered,
              SUM(CASE WHEN o.status = 'failed' THEN 1 ELSE 0 END) as failed,
              COALESCE(SUM(o.delivery_fee - o.discount), 0) as revenue,
              COALESCE(AVG(o.delivery_fee - o.discount), 0) as avg_order_value,
              COALESCE(SUM(CASE WHEN o.payment_method = 'cod' THEN o.cod_amount ELSE 0 END), 0) as cod_total
       FROM orders o JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ? AND ${dateFilterJoin}
       GROUP BY c.id ORDER BY orders DESC LIMIT 20`,
      [tenantId, ...dateParams]
    );
    data.top_clients = topClients;

    // Delivery time by zone (#51)
    const deliveryTimeByZone = await query(
      `SELECT z.name as zone,
              COUNT(o.id) as delivered,
              ROUND(AVG(TIMESTAMPDIFF(MINUTE, o.created_at, o.delivered_at))) as avg_minutes,
              ROUND(MIN(TIMESTAMPDIFF(MINUTE, o.created_at, o.delivered_at))) as min_minutes,
              ROUND(MAX(TIMESTAMPDIFF(MINUTE, o.created_at, o.delivered_at))) as max_minutes
       FROM orders o JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.delivered_at IS NOT NULL AND ${dateFilterJoin}
       GROUP BY z.id ORDER BY avg_minutes ASC`,
      [tenantId, ...dateParams]
    );
    data.delivery_time_by_zone = deliveryTimeByZone;

    // Failure reasons breakdown (#54)
    const failureReasons = await query(
      `SELECT COALESCE(failure_reason, 'Not Specified') as reason, COUNT(*) as count
       FROM orders WHERE tenant_id = ? AND status IN ('failed','returned') AND ${dateFilter}
       GROUP BY failure_reason ORDER BY count DESC`,
      [tenantId, ...dateParams]
    );
    data.failure_reasons = failureReasons;

    return res.json({ success: true, data });
  } catch (error) {
    console.error('Reports error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate report' });
  }
});

// ── GET /api/reports/performance — server-side performance & SLA metrics ──
router.get('/performance', authMiddleware, async (req, res) => {
  try {
    const { period = 'month', date_from, date_to } = req.query;
    const tenantId = req.tenantId;
    const SLA_HOURS = 24;

    // Build date filter
    let dateFilter, dateFilterJoin, dateParams;
    if (date_from && date_to && DATE_RE.test(date_from) && DATE_RE.test(date_to)) {
      dateFilter     = 'DATE(created_at) BETWEEN ? AND ?';
      dateFilterJoin = 'DATE(o.created_at) BETWEEN ? AND ?';
      dateParams     = [date_from, date_to];
    } else {
      let days = 30;
      if (period === 'today') days = 0;
      else if (period === 'week') days = 7;
      else if (period === 'month') days = 30;
      else if (period === 'quarter') days = 90;
      else if (period === 'year') days = 365;
      if (days === 0) {
        dateFilter     = 'DATE(created_at) = CURDATE()';
        dateFilterJoin = 'DATE(o.created_at) = CURDATE()';
        dateParams     = [];
      } else {
        dateFilter     = 'created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)';
        dateFilterJoin = 'o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)';
        dateParams     = [days];
      }
    }

    // ── Global KPIs (single query for efficiency) ──
    const [kpis] = await query(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
         SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) as returned,
         SUM(CASE WHEN status = 'in_transit' THEN 1 ELSE 0 END) as in_transit,
         SUM(CASE WHEN status IN ('pending','assigned','confirmed') THEN 1 ELSE 0 END) as pending,
         ROUND(AVG(CASE WHEN status = 'delivered' AND delivered_at IS NOT NULL
           THEN TIMESTAMPDIFF(MINUTE, created_at, delivered_at) END), 1) as avg_delivery_minutes,
         SUM(CASE WHEN status = 'delivered' AND delivered_at IS NOT NULL
           AND TIMESTAMPDIFF(HOUR, created_at, delivered_at) <= ${SLA_HOURS} THEN 1 ELSE 0 END) as on_time
       FROM orders WHERE tenant_id = ? AND ${dateFilter}`,
      [tenantId, ...dateParams]
    );

    const total = parseInt(kpis.total) || 0;
    const delivered = parseInt(kpis.delivered) || 0;
    const failed = parseInt(kpis.failed) || 0;
    const returned = parseInt(kpis.returned) || 0;
    const onTime = parseInt(kpis.on_time) || 0;
    const inTransit = parseInt(kpis.in_transit) || 0;
    const pending = parseInt(kpis.pending) || 0;
    const avgMinutes = parseFloat(kpis.avg_delivery_minutes) || 0;
    const deliveryRate = total ? Math.round((delivered / total) * 100) : 0;
    const onTimePct = delivered ? Math.round((onTime / delivered) * 100) : 0;
    const firstAttemptTotal = delivered + failed;
    const firstAttemptPct = firstAttemptTotal ? Math.round((delivered / firstAttemptTotal) * 100) : 0;

    // ── Per-driver performance with REAL ratings ──
    const driverPerf = await query(
      `SELECT
         d.id as driver_id, d.full_name as name, d.phone, d.vehicle_type,
         COUNT(o.id) as total,
         SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered,
         SUM(CASE WHEN o.status = 'failed' THEN 1 ELSE 0 END) as failed,
         SUM(CASE WHEN o.status = 'returned' THEN 1 ELSE 0 END) as returned,
         ROUND(AVG(CASE WHEN o.status = 'delivered' AND o.delivered_at IS NOT NULL
           THEN TIMESTAMPDIFF(MINUTE, o.created_at, o.delivered_at) END), 1) as avg_minutes,
         SUM(CASE WHEN o.status = 'delivered' AND o.delivered_at IS NOT NULL
           AND TIMESTAMPDIFF(HOUR, o.created_at, o.delivered_at) <= ${SLA_HOURS} THEN 1 ELSE 0 END) as on_time,
         COALESCE(SUM(CASE WHEN o.payment_method = 'cod' AND o.cod_collected > 0
           THEN o.cod_amount ELSE 0 END), 0) as cod_collected,
         COALESCE(r.avg_rating, 0) as avg_rating,
         COALESCE(r.rating_count, 0) as rating_count
       FROM orders o
       JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN (
         SELECT driver_id, ROUND(AVG(rating), 1) as avg_rating, COUNT(*) as rating_count
         FROM driver_ratings GROUP BY driver_id
       ) r ON r.driver_id = d.id
       WHERE o.tenant_id = ? AND ${dateFilterJoin}
       GROUP BY d.id
       ORDER BY delivered DESC`,
      [tenantId, ...dateParams]
    );

    // Compute per-driver success rate, grade, etc.
    const drivers = driverPerf.map((d, i) => {
      const dTotal = parseInt(d.total) || 0;
      const dDelivered = parseInt(d.delivered) || 0;
      const dFailed = parseInt(d.failed) || 0;
      const successRate = dTotal ? Math.round((dDelivered / dTotal) * 100) : 0;
      const dOnTimePct = dDelivered ? Math.round((parseInt(d.on_time) || 0) / dDelivered * 100) : 0;
      const avgHours = d.avg_minutes ? parseFloat(d.avg_minutes) / 60 : 0;
      return {
        driver_id: d.driver_id,
        name: d.name,
        phone: d.phone,
        vehicle_type: d.vehicle_type,
        total: dTotal,
        delivered: dDelivered,
        failed: dFailed,
        returned: parseInt(d.returned) || 0,
        successRate,
        onTimePct: dOnTimePct,
        avgHours: Math.round(avgHours * 10) / 10,
        cod_collected: parseFloat(d.cod_collected) || 0,
        rating: parseFloat(d.avg_rating) || 0,
        ratingCount: d.rating_count || 0,
        grade: successRate >= 85 ? 'excellent' : successRate >= 60 ? 'good' : 'poor',
      };
    });

    // ── Status distribution (for chart) ──
    const statusDist = {
      delivered, failed, returned,
      in_transit: inTransit,
      pending,
    };

    return res.json({
      success: true,
      data: {
        kpis: {
          total, delivered, failed, returned,
          in_transit: statusDist.in_transit,
          pending: statusDist.pending,
          deliveryRate, onTimePct, firstAttemptPct,
          avgDeliveryHours: Math.round(avgMinutes / 60 * 10) / 10,
          avgDeliveryMinutes: Math.round(avgMinutes),
          slaTargetHours: SLA_HOURS,
        },
        drivers,
        statusDistribution: statusDist,
      }
    });
  } catch (error) {
    console.error('Performance report error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate performance report' });
  }
});

// ── GET /api/reports/financial — financial summary (#55) ──────────────────────
router.get('/financial', authMiddleware, async (req, res) => {
  try {
    const { period = '30', date_from, date_to } = req.query;
    const tenantId = req.tenantId;
    const days = Math.min(Math.max(parseInt(period) || 30, 1), 365);

    let dateFilter, dateFilterJoin, dateParams;
    if (date_from && date_to && DATE_RE.test(date_from) && DATE_RE.test(date_to)) {
      dateFilter     = 'DATE(created_at) BETWEEN ? AND ?';
      dateFilterJoin = 'DATE(o.created_at) BETWEEN ? AND ?';
      dateParams     = [date_from, date_to];
    } else {
      dateFilter     = 'created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)';
      dateFilterJoin = 'o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)';
      dateParams     = [days];
    }

    // 1) High-level financial KPIs
    const [totals] = await query(
      `SELECT
         COUNT(*) as total_orders,
         SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
         COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee ELSE 0 END), 0) as gross_delivery_fees,
         COALESCE(SUM(CASE WHEN status = 'delivered' THEN discount ELSE 0 END), 0) as total_discounts,
         COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee - discount ELSE 0 END), 0) as net_revenue,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' THEN cod_amount ELSE 0 END), 0) as cod_collected,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status IN ('pending','assigned','in_transit','confirmed') THEN cod_amount ELSE 0 END), 0) as cod_outstanding,
         COALESCE(SUM(CASE WHEN cod_settled = 1 THEN cod_amount ELSE 0 END), 0) as cod_settled,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' AND (cod_settled = 0 OR cod_settled IS NULL) THEN cod_amount ELSE 0 END), 0) as cod_unsettled,
         COALESCE(AVG(CASE WHEN status = 'delivered' THEN delivery_fee - discount END), 0) as avg_order_value
       FROM orders WHERE tenant_id = ? AND ${dateFilter}`,
      [tenantId, ...dateParams]
    );

    // 2) Revenue by day (for line chart)
    const revenueByDay = await query(
      `SELECT DATE(created_at) as date,
              COALESCE(SUM(delivery_fee - discount), 0) as revenue,
              COUNT(*) as orders,
              COALESCE(SUM(CASE WHEN payment_method = 'cod' THEN cod_amount ELSE 0 END), 0) as cod
       FROM orders WHERE tenant_id = ? AND status = 'delivered' AND ${dateFilter}
       GROUP BY DATE(created_at) ORDER BY date`,
      [tenantId, ...dateParams]
    );

    // 3) Revenue by payment method
    const byPaymentMethod = await query(
      `SELECT payment_method,
              COUNT(*) as count,
              COALESCE(SUM(delivery_fee - discount), 0) as revenue,
              COALESCE(SUM(CASE WHEN payment_method = 'cod' THEN cod_amount ELSE 0 END), 0) as cod_total
       FROM orders WHERE tenant_id = ? AND status = 'delivered' AND ${dateFilter}
       GROUP BY payment_method ORDER BY revenue DESC`,
      [tenantId, ...dateParams]
    );

    // 4) Revenue by zone
    const revenueByZone = await query(
      `SELECT z.name as zone,
              COUNT(o.id) as orders,
              COALESCE(SUM(o.delivery_fee - o.discount), 0) as revenue,
              COALESCE(SUM(CASE WHEN o.payment_method = 'cod' THEN o.cod_amount ELSE 0 END), 0) as cod_total
       FROM orders o JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND ${dateFilterJoin}
       GROUP BY z.id ORDER BY revenue DESC`,
      [tenantId, ...dateParams]
    );

    // 5) Top clients by revenue
    const topClientsByRevenue = await query(
      `SELECT c.name, c.company,
              COUNT(o.id) as orders,
              COALESCE(SUM(o.delivery_fee - o.discount), 0) as revenue,
              COALESCE(SUM(CASE WHEN o.payment_method = 'cod' THEN o.cod_amount ELSE 0 END), 0) as cod_total
       FROM orders o JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND ${dateFilterJoin}
       GROUP BY c.id ORDER BY revenue DESC LIMIT 10`,
      [tenantId, ...dateParams]
    );

    // 6) Driver settlements
    const driverSettlements = await query(
      `SELECT d.full_name as name,
              COUNT(o.id) as deliveries,
              COALESCE(SUM(o.delivery_fee - o.discount), 0) as revenue_generated,
              COALESCE(SUM(CASE WHEN o.payment_method = 'cod' THEN o.cod_amount ELSE 0 END), 0) as cod_collected,
              COALESCE(SUM(CASE WHEN o.cod_settled = 1 THEN o.cod_amount ELSE 0 END), 0) as cod_settled,
              COALESCE(SUM(CASE WHEN o.payment_method = 'cod' AND (o.cod_settled = 0 OR o.cod_settled IS NULL) AND o.status = 'delivered' THEN o.cod_amount ELSE 0 END), 0) as cod_pending
       FROM orders o JOIN drivers d ON o.driver_id = d.id
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND ${dateFilterJoin}
       GROUP BY d.id ORDER BY revenue_generated DESC`,
      [tenantId, ...dateParams]
    );

    return res.json({
      success: true,
      data: {
        kpis: {
          total_orders:       parseInt(totals.total_orders) || 0,
          delivered:          parseInt(totals.delivered) || 0,
          gross_delivery_fees: parseFloat(totals.gross_delivery_fees) || 0,
          total_discounts:    parseFloat(totals.total_discounts) || 0,
          net_revenue:        parseFloat(totals.net_revenue) || 0,
          cod_collected:      parseFloat(totals.cod_collected) || 0,
          cod_outstanding:    parseFloat(totals.cod_outstanding) || 0,
          cod_settled:        parseFloat(totals.cod_settled) || 0,
          cod_unsettled:      parseFloat(totals.cod_unsettled) || 0,
          avg_order_value:    parseFloat(totals.avg_order_value) || 0,
        },
        revenue_by_day: revenueByDay,
        by_payment_method: byPaymentMethod,
        revenue_by_zone: revenueByZone,
        top_clients: topClientsByRevenue,
        driver_settlements: driverSettlements,
      }
    });
  } catch (error) {
    console.error('Financial report error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate financial report' });
  }
});

// ── Scheduled Reports Management (#58) ────────────────────────────────────────

// GET /api/reports/schedules — list schedules
router.get('/schedules', authMiddleware, async (req, res) => {
  try {
    const rows = await query(
      'SELECT * FROM report_schedules WHERE tenant_id = ? ORDER BY created_at DESC',
      [req.tenantId]
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('List schedules error:', err);
    return res.status(500).json({ success: false, message: 'Failed to list schedules' });
  }
});

// POST /api/reports/schedules — create schedule
router.post('/schedules', authMiddleware, async (req, res) => {
  try {
    const { frequency = 'daily', recipients = [], cron_expression } = req.body;
    if (!recipients.length) return res.status(400).json({ success: false, message: 'At least one recipient email is required' });

    const cronExpr = cron_expression || (frequency === 'weekly' ? '0 7 * * 1' : '0 7 * * *');
    const result = await query(
      'INSERT INTO report_schedules (tenant_id, frequency, cron_expression, recipients, is_active) VALUES (?, ?, ?, ?, TRUE)',
      [req.tenantId, frequency, cronExpr, JSON.stringify(recipients)]
    );
    const [schedule] = await query('SELECT * FROM report_schedules WHERE id = ?', [result.insertId]);
    refreshSchedule(schedule);
    return res.json({ success: true, data: schedule });
  } catch (err) {
    console.error('Create schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create schedule' });
  }
});

// PUT /api/reports/schedules/:id — update schedule
router.put('/schedules/:id', authMiddleware, async (req, res) => {
  try {
    const { frequency, recipients, cron_expression, is_active } = req.body;
    const updates = [];
    const params = [];
    if (frequency !== undefined)       { updates.push('frequency = ?'); params.push(frequency); }
    if (recipients !== undefined)      { updates.push('recipients = ?'); params.push(JSON.stringify(recipients)); }
    if (cron_expression !== undefined) { updates.push('cron_expression = ?'); params.push(cron_expression); }
    if (is_active !== undefined)       { updates.push('is_active = ?'); params.push(is_active); }
    if (!updates.length) return res.status(400).json({ success: false, message: 'No fields to update' });

    params.push(req.params.id, req.tenantId);
    await query(`UPDATE report_schedules SET ${updates.join(', ')} WHERE id = ? AND tenant_id = ?`, params);
    const [schedule] = await query('SELECT * FROM report_schedules WHERE id = ?', [req.params.id]);
    if (schedule) refreshSchedule(schedule);
    return res.json({ success: true, data: schedule });
  } catch (err) {
    console.error('Update schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update schedule' });
  }
});

// DELETE /api/reports/schedules/:id
router.delete('/schedules/:id', authMiddleware, async (req, res) => {
  try {
    stopSchedule(parseInt(req.params.id));
    await query('DELETE FROM report_schedules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true });
  } catch (err) {
    console.error('Delete schedule error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete schedule' });
  }
});

// POST /api/reports/schedules/:id/send-now — send report immediately
router.post('/schedules/:id/send-now', authMiddleware, async (req, res) => {
  try {
    const [schedule] = await query('SELECT * FROM report_schedules WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!schedule) return res.status(404).json({ success: false, message: 'Schedule not found' });
    await executeSchedule(schedule);
    return res.json({ success: true, message: 'Report sent successfully' });
  } catch (err) {
    console.error('Send now error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send report' });
  }
});

// POST /api/reports/schedules/preview — preview report without sending
router.post('/schedules/preview', authMiddleware, async (req, res) => {
  try {
    const { frequency = 'daily' } = req.body;
    const days = frequency === 'weekly' ? 7 : 1;
    const data = await generateReportData(req.tenantId, days);
    const branding = await getTenantBranding(req.tenantId);
    const html = buildReportHTML(data, frequency === 'weekly' ? 'Weekly' : 'Daily', branding);
    return res.json({ success: true, data: { ...data, html } });
  } catch (err) {
    console.error('Preview error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate preview' });
  }
});

export default router;
