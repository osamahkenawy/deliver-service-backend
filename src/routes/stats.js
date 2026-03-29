import express from 'express';
import { query } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();

// GET /api/stats — delivery platform KPIs
router.get('/', authMiddleware, async (req, res) => {
  try {
    const tenantId = req.tenantId;
    const today = new Date().toISOString().slice(0, 10);

    // Orders today
    const [ordersToday] = await query(
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND DATE(created_at) = CURDATE()",
      [tenantId]
    );
    // Active deliveries
    const [activeDeliveries] = await query(
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status IN ('assigned','accepted','picked_up','in_transit')",
      [tenantId]
    );
    // Delivered today
    const [deliveredToday] = await query(
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status = 'delivered' AND DATE(delivered_at) = CURDATE()",
      [tenantId]
    );
    // Pending
    const [pendingOrders] = await query(
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status IN ('pending','confirmed')",
      [tenantId]
    );
    // Failed today
    const [failedToday] = await query(
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status = 'failed' AND DATE(failed_at) = CURDATE()",
      [tenantId]
    );
    // Total revenue today (delivered orders)
    const [revenueToday] = await query(
      "SELECT COALESCE(SUM(delivery_fee - discount), 0) as total FROM orders WHERE tenant_id = ? AND status = 'delivered' AND DATE(delivered_at) = CURDATE()",
      [tenantId]
    );
    // Revenue this month
    const [revenueMonth] = await query(
      "SELECT COALESCE(SUM(delivery_fee - discount), 0) as total FROM orders WHERE tenant_id = ? AND status = 'delivered' AND MONTH(delivered_at) = MONTH(CURDATE()) AND YEAR(delivered_at) = YEAR(CURDATE())",
      [tenantId]
    );
    // Available drivers
    const [availableDrivers] = await query(
      "SELECT COUNT(*) as count FROM drivers WHERE tenant_id = ? AND status = 'available' AND is_active = TRUE",
      [tenantId]
    );
    // Total active drivers
    const [totalDrivers] = await query(
      "SELECT COUNT(*) as count FROM drivers WHERE tenant_id = ? AND is_active = TRUE",
      [tenantId]
    );
    // Driver utilization (#52)
    const driverUtilization = await query(
      `SELECT status, COUNT(*) as count FROM drivers WHERE tenant_id = ? AND is_active = TRUE GROUP BY status`,
      [tenantId]
    );
    // Orders per driver today (workload balance)
    const driverWorkload = await query(
      `SELECT d.id, d.full_name, d.status as driver_status, COUNT(o.id) as orders_today
       FROM drivers d LEFT JOIN orders o ON o.driver_id = d.id AND DATE(o.created_at) = CURDATE() AND o.tenant_id = ?
       WHERE d.tenant_id = ? AND d.is_active = TRUE
       GROUP BY d.id ORDER BY orders_today DESC LIMIT 10`,
      [tenantId, tenantId]
    );
    // Orders last 7 days (chart data)
    const ordersChart = await query(
      `SELECT DATE(created_at) as date, COUNT(*) as total,
              SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed
       FROM orders WHERE tenant_id = ? AND created_at >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
       GROUP BY DATE(created_at) ORDER BY date`,
      [tenantId]
    );
    // Orders by status
    const ordersByStatus = await query(
      "SELECT status, COUNT(*) as count FROM orders WHERE tenant_id = ? GROUP BY status",
      [tenantId]
    );
    // Top zones — show all active zones, LEFT JOIN so zones with 0 orders still appear
    const topZones = await query(
      `SELECT z.name, z.emirate, z.base_delivery_fee, z.radius,
              COUNT(o.id) as orders
       FROM zones z
       LEFT JOIN orders o ON o.zone_id = z.id AND o.tenant_id = z.tenant_id
       WHERE z.tenant_id = ? AND z.is_active = 1
       GROUP BY z.id ORDER BY orders DESC, z.name ASC LIMIT 5`,
      [tenantId]
    );
    // Top drivers this month
    const topDrivers = await query(
      `SELECT d.full_name, d.vehicle_type, COUNT(o.id) as deliveries
       FROM orders o JOIN drivers d ON o.driver_id = d.id
       WHERE o.tenant_id = ? AND o.status = 'delivered'
       AND MONTH(o.delivered_at) = MONTH(CURDATE())
       GROUP BY d.id ORDER BY deliveries DESC LIMIT 5`,
      [tenantId]
    );
    // Recent orders
    const recentOrders = await query(
      `SELECT o.id, o.order_number, o.status, o.recipient_name, o.recipient_emirate,
              o.delivery_fee, o.created_at, d.full_name as driver_name
       FROM orders o LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE o.tenant_id = ? ORDER BY o.created_at DESC LIMIT 10`,
      [tenantId]
    );

    // ── Average delivery time today (minutes) ──
    const [avgDelivTime] = await query(
      `SELECT AVG(TIMESTAMPDIFF(MINUTE, created_at, delivered_at)) as avg_minutes
       FROM orders WHERE tenant_id = ? AND status = 'delivered' AND DATE(delivered_at) = CURDATE()`,
      [tenantId]
    );

    // ── COD stats ──
    const [codOutstanding] = await query(
      `SELECT COUNT(*) as count, COALESCE(SUM(cod_amount),0) as total
       FROM orders WHERE tenant_id = ? AND payment_method = 'cod'
       AND status IN ('delivered','in_transit','assigned','accepted','picked_up')
       AND (cod_collected = FALSE OR cod_collected IS NULL)`,
      [tenantId]
    );
    const [codSettledToday] = await query(
      `SELECT COUNT(*) as count, COALESCE(SUM(cod_amount),0) as total
       FROM orders WHERE tenant_id = ? AND payment_method = 'cod'
       AND cod_collected = TRUE AND DATE(updated_at) = CURDATE()`,
      [tenantId]
    );
    const [codTotal] = await query(
      `SELECT COALESCE(SUM(cod_amount),0) as total
       FROM orders WHERE tenant_id = ? AND payment_method = 'cod'
       AND status = 'delivered' AND MONTH(delivered_at) = MONTH(CURDATE())
       AND YEAR(delivered_at) = YEAR(CURDATE())`,
      [tenantId]
    );

    // ── Previous period comparisons (yesterday) ──
    const [ordersYesterday] = await query(
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND DATE(created_at) = DATE_SUB(CURDATE(), INTERVAL 1 DAY)",
      [tenantId]
    );
    const [deliveredYesterday] = await query(
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status = 'delivered' AND DATE(delivered_at) = DATE_SUB(CURDATE(), INTERVAL 1 DAY)",
      [tenantId]
    );
    const [revenueYesterday] = await query(
      "SELECT COALESCE(SUM(delivery_fee - discount), 0) as total FROM orders WHERE tenant_id = ? AND status = 'delivered' AND DATE(delivered_at) = DATE_SUB(CURDATE(), INTERVAL 1 DAY)",
      [tenantId]
    );

    // ── Orders by hour (today's activity pattern) (#56) ──
    const ordersByHour = await query(
      `SELECT HOUR(created_at) as hour,
              COUNT(*) as orders,
              SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered
       FROM orders WHERE tenant_id = ? AND DATE(created_at) = CURDATE()
       GROUP BY HOUR(created_at) ORDER BY hour`,
      [tenantId]
    );
    // Fill all 24 hours
    const hourlyData = Array.from({ length: 24 }, (_, h) => {
      const row = ordersByHour.find(r => r.hour === h);
      return { hour: h, label: `${h.toString().padStart(2,'0')}:00`, orders: row?.orders || 0, delivered: row?.delivered || 0 };
    });

    // Compute success rate
    const ot = ordersToday.count || 0;
    const dt = deliveredToday.count || 0;
    const successRate = ot > 0 ? Math.round((dt / ot) * 100) : 0;

    // Compute deltas
    const oy = ordersYesterday.count || 0;
    const dy = deliveredYesterday.count || 0;
    const ry = parseFloat(revenueYesterday.total) || 0;
    const calcDelta = (curr, prev) => prev > 0 ? Math.round(((curr - prev) / prev) * 100) : (curr > 0 ? 100 : 0);

    // Map orders_chart → daily_chart with `orders` field name frontend expects
    // Fill all 7 days so the chart always shows a complete week
    const dailyChart = Array.from({ length: 7 }, (_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (6 - i));          // -6 … 0
      const iso = d.toISOString().slice(0, 10);   // YYYY-MM-DD
      const row = ordersChart.find(r => {
        const rd = r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10);
        return rd === iso;
      });
      return {
        date: iso,
        orders: row ? (row.total || 0) : 0,
        delivered: row ? (row.delivered || 0) : 0,
        failed: row ? (row.failed || 0) : 0,
      };
    });

    return res.json({
      success: true,
      data: {
        // ── Flat KPI object the Dashboard frontend expects ──
        kpis: {
          orders_today: ot,
          active_orders: activeDeliveries.count || 0,
          delivered_today: dt,
          pending_orders: pendingOrders.count || 0,
          failed_today: failedToday.count || 0,
          success_rate: successRate,
          revenue_today: parseFloat(revenueToday.total) || 0,
          revenue_month: parseFloat(revenueMonth.total) || 0,
          available_drivers: availableDrivers.count || 0,
          total_drivers: totalDrivers.count || 0,
          avg_delivery_minutes: Math.round(avgDelivTime.avg_minutes || 0),
          // COD stats
          cod_outstanding: parseFloat(codOutstanding.total) || 0,
          cod_outstanding_count: codOutstanding.count || 0,
          cod_settled_today: parseFloat(codSettledToday.total) || 0,
          cod_settled_today_count: codSettledToday.count || 0,
          cod_month_total: parseFloat(codTotal.total) || 0,
          // Yesterday comparisons
          orders_yesterday: oy,
          delivered_yesterday: dy,
          revenue_yesterday: ry,
          delta_orders: calcDelta(ot, oy),
          delta_delivered: calcDelta(dt, dy),
          delta_revenue: calcDelta(parseFloat(revenueToday.total) || 0, ry),
        },
        daily_chart: dailyChart,
        orders_by_status: ordersByStatus,
        top_zones: topZones,
        top_drivers: topDrivers,
        recent_orders: recentOrders,
        driver_utilization: driverUtilization,
        driver_workload: driverWorkload,
        orders_by_hour: hourlyData,
      }
    });
  } catch (error) {
    console.error('Stats error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

export default router;
