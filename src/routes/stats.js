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
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status IN ('assigned','picked_up','in_transit')",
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
    // Top zones
    const topZones = await query(
      `SELECT z.name, COUNT(o.id) as orders FROM orders o
       JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ? AND MONTH(o.created_at) = MONTH(CURDATE())
       GROUP BY z.id ORDER BY orders DESC LIMIT 5`,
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

    return res.json({
      success: true,
      data: {
        orders: {
          today: ordersToday.count || 0,
          active: activeDeliveries.count || 0,
          delivered_today: deliveredToday.count || 0,
          pending: pendingOrders.count || 0,
          failed_today: failedToday.count || 0,
        },
        revenue: {
          today: parseFloat(revenueToday.total) || 0,
          this_month: parseFloat(revenueMonth.total) || 0,
        },
        drivers: {
          available: availableDrivers.count || 0,
          total: totalDrivers.count || 0,
        },
        orders_chart: ordersChart,
        orders_by_status: ordersByStatus,
        top_zones: topZones,
        top_drivers: topDrivers,
        recent_orders: recentOrders,
      }
    });
  } catch (error) {
    console.error('Stats error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

export default router;
