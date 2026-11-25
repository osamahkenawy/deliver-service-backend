import express from 'express';
import { query } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { setOffSql } from '../lib/order-status.js';
import { atWarehouseSql } from '../lib/warehouses.js';
import { codCashSql, codHeldSql, codSettledSql } from '../lib/cod-cash.js';
import { ensureSignupColumns } from '../lib/merchant-signup.js';
import { pulseFor } from '../lib/pulse.js';

const router = express.Router();

/**
 * GET /api/dashboard/setup-status — counts behind the new-account "getting started" checklist
 * (company phone → zone → pricing → driver → merchant → first order). Mounted in index.js after the
 * tenant middleware; everything is scoped to req.tenantId. Cheap COUNT queries only.
 */
export async function setupStatusHandler(req, res) {
  try {
    const tenantId = req.tenantId;
    if (!tenantId) return res.status(400).json({ success: false, message: 'Tenant context required' });
    const count = async (sql) => {
      const [row] = await query(sql, [tenantId]);
      return Number(row?.count) || 0;
    };
    await ensureSignupColumns(); // a sign up waiting for the company's OK isn't a merchant yet (release 1.8e, R9)
    const [company_phone, zones, pricing_rules, drivers, merchants, orders] = await Promise.all([
      // Signup no longer asks for it, and tracking pages and the order form rely on it
      count(`SELECT COUNT(*) AS count FROM tenants WHERE id = ? AND TRIM(COALESCE(phone, '')) <> ''`),
      count('SELECT COUNT(*) AS count FROM zones WHERE tenant_id = ?'),
      count('SELECT COUNT(*) AS count FROM pricing_rules WHERE tenant_id = ?'),
      count('SELECT COUNT(*) AS count FROM drivers WHERE tenant_id = ? AND is_active = 1'),
      count("SELECT COUNT(*) AS count FROM clients WHERE tenant_id = ? AND is_active = 1 AND approval = 'approved'"),
      count('SELECT COUNT(*) AS count FROM orders WHERE tenant_id = ?'),
    ]);
    res.set('Cache-Control', 'private, no-cache');
    return res.json({ success: true, company_phone, zones, pricing_rules, drivers, merchants, orders });
  } catch (err) {
    console.error('[Stats] setup-status error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load setup status' });
  }
}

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
      "SELECT COUNT(*) as count FROM orders WHERE tenant_id = ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')",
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
    // Cash states as on the COD page and Home (lib/cod-cash.js, release 1.1 N1): outstanding = delivered
    // and not settled yet; settled today = handed in today (state 2; it used to count state 1, collected)
    const [codOutstanding] = await query(
      `SELECT COUNT(*) as count, COALESCE(SUM(${codCashSql('orders')}),0) as total
       FROM orders WHERE tenant_id = ? AND ${codHeldSql('orders')}`,
      [tenantId]
    );
    const [codSettledToday] = await query(
      `SELECT COUNT(*) as count, COALESCE(SUM(${codCashSql('orders')}),0) as total
       FROM orders WHERE tenant_id = ? AND ${codSettledSql('orders')} AND DATE(updated_at) = CURDATE()`,
      [tenantId]
    );
    const [codTotal] = await query(
      `SELECT COALESCE(SUM(${codCashSql('orders')}),0) as total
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

/* ──────────────────────────────────────────────────────────────────────────
 * Home page (dashboard redesign, Oct 2026)
 *
 * Periods are cut on the company's own calendar (tenants.timezone), not the
 * database clock, and passed to SQL as epoch seconds through FROM_UNIXTIME so
 * they compare correctly with TIMESTAMP columns whatever the session time zone.
 * All times in the reply are epoch milliseconds.
 * ────────────────────────────────────────────────────────────────────────── */
const HOME_RANGE_DAYS = { today: 1, '7d': 7, '30d': 30 };
const ACTIVE_STATUSES = "'assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery'";
const DAY_MS = 86400000;

const validTimeZone = (tz) => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'Asia/Dubai'; }
};

/** Wall-clock time in `tz` minus UTC, in ms, at the instant `ms` */
function tzOffsetMs(tz, ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find(p => p.type === type)?.value || 0);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return wall - Math.floor(ms / 1000) * 1000;
}

/** { y, m (0-based), d } of the instant `ms` on the company's calendar */
function localDate(tz, ms) {
  const d = new Date(ms + tzOffsetMs(tz, ms));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() };
}

/** Epoch ms of local midnight on y-m-d (day/month overflow allowed, e.g. d = 0) */
function localMidnight(tz, y, m, d) {
  const wall = Date.UTC(y, m, d);
  const first = wall - tzOffsetMs(tz, wall);
  return wall - tzOffsetMs(tz, first); // second pass settles DST days
}

const dayKey = ({ y, m, d }) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const sec = (ms) => Math.floor(ms / 1000);
const num = (v) => Number(v) || 0;

// GET /api/stats/home?range=today|7d|30d — everything the Home page shows, in one call
router.get('/home', authMiddleware, async (req, res) => {
  try {
    const tenantId = req.tenantId;
    if (!tenantId) return res.status(400).json({ success: false, message: 'Tenant context required' });
    const range = HOME_RANGE_DAYS[req.query.range] ? req.query.range : 'today';
    const days = HOME_RANGE_DAYS[range];

    const [tenant] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [tenantId]);
    const tz = validTimeZone(tenant?.timezone || 'Asia/Dubai');

    const now = Date.now();
    const { y, m, d } = localDate(tz, now);
    const todayStart = localMidnight(tz, y, m, d);
    const from = localMidnight(tz, y, m, d - (days - 1));
    // Same-length window just before, ending at the same clock time ("vs yesterday" = yesterday so far)
    const prevFrom = localMidnight(tz, y, m, d - (2 * days - 1));
    const prevTo = Math.min(from, prevFrom + (now - from));
    // Average delivery time is compared with whole days: the last 7 for "today", else the previous window
    const avgPrevFrom = range === 'today' ? localMidnight(tz, y, m, d - 7) : prevFrom;
    const monthStart = localMidnight(tz, y, m, 1);
    const prevMonthStart = localMidnight(tz, y, m - 1, 1);
    const prevMonthTo = Math.min(monthStart, prevMonthStart + (now - monthStart));
    const chartDays = range === '30d' ? 30 : 7;
    const chartFrom = localMidnight(tz, y, m, d - (chartDays - 1));
    const earliest = Math.min(prevFrom, avgPrevFrom, prevMonthStart, chartFrom);

    const [created] = await query(
      `SELECT
         SUM(created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?)) AS orders,
         SUM(created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?)) AS orders_prev,
         SUM(created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?) AND status = 'delivered') AS created_delivered
       FROM orders WHERE tenant_id = ? AND created_at >= FROM_UNIXTIME(?)`,
      [sec(from), sec(now) + 1, sec(prevFrom), sec(prevTo), sec(from), sec(now) + 1, tenantId, sec(Math.min(prevFrom, from))]
    );

    const [delivered] = await query(
      `SELECT
         SUM(delivered_at >= FROM_UNIXTIME(?)) AS delivered,
         SUM(delivered_at >= FROM_UNIXTIME(?) AND delivered_at < FROM_UNIXTIME(?)) AS delivered_prev,
         COALESCE(SUM(CASE WHEN delivered_at >= FROM_UNIXTIME(?) THEN delivery_fee - discount END), 0) AS revenue,
         COALESCE(SUM(CASE WHEN delivered_at >= FROM_UNIXTIME(?) AND delivered_at < FROM_UNIXTIME(?) THEN delivery_fee - discount END), 0) AS revenue_prev,
         COALESCE(SUM(CASE WHEN delivered_at >= FROM_UNIXTIME(?) THEN delivery_fee - discount END), 0) AS revenue_mtd,
         COALESCE(SUM(CASE WHEN delivered_at >= FROM_UNIXTIME(?) AND delivered_at < FROM_UNIXTIME(?) THEN delivery_fee - discount END), 0) AS revenue_prev_mtd,
         AVG(CASE WHEN delivered_at >= FROM_UNIXTIME(?) THEN TIMESTAMPDIFF(MINUTE, created_at, delivered_at) END) AS avg_min,
         AVG(CASE WHEN delivered_at >= FROM_UNIXTIME(?) AND delivered_at < FROM_UNIXTIME(?) THEN TIMESTAMPDIFF(MINUTE, created_at, delivered_at) END) AS avg_prev_min
       FROM orders
       WHERE tenant_id = ? AND status = 'delivered' AND delivered_at >= FROM_UNIXTIME(?)`,
      [sec(from), sec(prevFrom), sec(prevTo), sec(from), sec(prevFrom), sec(prevTo),
       sec(monthStart), sec(prevMonthStart), sec(prevMonthTo),
       sec(from), sec(avgPrevFrom), sec(from), tenantId, sec(earliest)]
    );

    // Moving right now (not waiting in a warehouse); "late" follows the delivery-delay checker
    // (lib/delivery-delay-checker.js)
    const [moving] = await query(
      `SELECT COUNT(*) AS in_transit,
              SUM((o.estimated_delivery_at IS NOT NULL AND o.estimated_delivery_at < NOW())
                  OR (o.scheduled_at IS NOT NULL AND o.scheduled_at < NOW())
                  OR (o.estimated_delivery_at IS NULL AND o.scheduled_at IS NULL
                      AND ${setOffSql('o')} < NOW() - INTERVAL 3 HOUR)) AS late
       FROM orders o WHERE o.tenant_id = ? AND o.status IN ('picked_up','in_transit','out_for_delivery') AND NOT ${atWarehouseSql('o')}`,
      [tenantId]
    );

    // Fleet: on duty = available/busy; carrying = on duty with an active order
    const drivers = await query(
      `SELECT d.id, d.status, UNIX_TIMESTAMP(d.updated_at) AS updated_ts,
              (SELECT COUNT(*) FROM orders o
                WHERE o.driver_id = d.id AND o.tenant_id = d.tenant_id AND o.status IN (${ACTIVE_STATUSES})) AS active_orders
       FROM drivers d WHERE d.tenant_id = ? AND d.is_active = TRUE`,
      [tenantId]
    );
    const onDuty = drivers.filter(r => r.status === 'available' || r.status === 'busy');
    const carrying = onDuty.filter(r => num(r.active_orders) > 0).length;
    const onBreak = drivers.filter(r => r.status === 'on_break');
    const offline = drivers.filter(r => r.status !== 'available' && r.status !== 'busy' && r.status !== 'on_break');
    // A break starts with the status change, which is when updated_at last moved
    const breakAvgMin = onBreak.length
      ? Math.round(onBreak.reduce((s, r) => s + Math.max(0, now / 1000 - num(r.updated_ts)), 0) / onBreak.length / 60)
      : null;
    let lastSeen = null;
    if (offline.length) {
      const ids = offline.slice(0, 200).map(r => r.id);
      const pings = await query(
        `SELECT (SELECT UNIX_TIMESTAMP(dl.recorded_at) FROM driver_locations dl
                  WHERE dl.driver_id = d.id ORDER BY dl.id DESC LIMIT 1) AS last_ping,
                UNIX_TIMESTAMP(d.updated_at) AS updated_ts
         FROM drivers d WHERE d.id IN (${ids.map(() => '?').join(',')})`,
        ids
      );
      const best = Math.max(0, ...pings.map(p => num(p.last_ping) || num(p.updated_ts)));
      lastSeen = best ? best * 1000 : null;
    }

    // Merchants the company OK'd: a sign up waiting for the OK isn't counted (release 1.8e, R9)
    await ensureSignupColumns();
    const [counts] = await query(
      `SELECT (SELECT COUNT(*) FROM zones WHERE tenant_id = ? AND is_active = 1) AS zones,
              (SELECT COUNT(*) FROM clients WHERE tenant_id = ? AND is_active = 1 AND approval = 'approved') AS merchants`,
      [tenantId, tenantId]
    );

    // Chart: created vs delivered per company day. 15-minute buckets keep the rows few
    // and still land on the right day for half- and quarter-hour time zones.
    const buckets = await query(
      `SELECT FLOOR(UNIX_TIMESTAMP(created_at) / 900) AS b, COUNT(*) AS created, SUM(status = 'delivered') AS delivered
       FROM orders WHERE tenant_id = ? AND created_at >= FROM_UNIXTIME(?)
       GROUP BY b`,
      [tenantId, sec(chartFrom)]
    );
    const chart = Array.from({ length: chartDays }, (_, i) => {
      const start = localMidnight(tz, y, m, d - (chartDays - 1 - i));
      return { date: dayKey(localDate(tz, start + 12 * 3600000)), created: 0, delivered: 0 };
    });
    const chartIndex = new Map(chart.map((row, i) => [row.date, i]));
    for (const row of buckets) {
      const i = chartIndex.get(dayKey(localDate(tz, num(row.b) * 900000)));
      if (i === undefined) continue;
      chart[i].created += num(row.created);
      chart[i].delivered += num(row.delivered);
    }

    // Days this month with at least one new order (on the company's calendar)
    const monthDays = await query(
      `SELECT DISTINCT FLOOR((UNIX_TIMESTAMP(created_at) + ?) / 86400) AS day
       FROM orders WHERE tenant_id = ? AND created_at >= FROM_UNIXTIME(?)`,
      [Math.round(tzOffsetMs(tz, now) / 1000), tenantId, sec(monthStart)]
    );

    const topZones = await query(
      `SELECT z.id, z.name, z.city, z.emirate, COUNT(*) AS delivered
       FROM orders o JOIN zones z ON z.id = o.zone_id
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.delivered_at >= FROM_UNIXTIME(?)
       GROUP BY z.id, z.name, z.city, z.emirate
       ORDER BY delivered DESC, z.name ASC LIMIT 5`,
      [tenantId, sec(from)]
    );

    const recent = await query(
      `SELECT o.id, o.order_number, o.status, o.cod_amount, o.delivery_fee, o.discount, o.total_amount,
              o.sender_name, o.sender_address, o.recipient_area, o.recipient_emirate,
              UNIX_TIMESTAMP(o.created_at) AS created_ts,
              c.company_name, c.full_name AS client_name, c.area AS client_area, c.city AS client_city,
              z.name AS zone_name, d.full_name AS driver_name
       FROM orders o
       LEFT JOIN clients c ON c.id = o.client_id
       LEFT JOIN zones z ON z.id = o.zone_id
       LEFT JOIN drivers d ON d.id = o.driver_id
       WHERE o.tenant_id = ? AND o.created_at >= FROM_UNIXTIME(?)
       ORDER BY o.created_at DESC, o.id DESC LIMIT 6`,
      [tenantId, sec(from)]
    );

    // COD: still to be settled (delivered, cod_collected 0/1) and settled with drivers in the period
    const [codOpen] = await query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(${codCashSql('orders')}), 0) AS total
       FROM orders WHERE tenant_id = ? AND payment_method = 'cod' AND status = 'delivered'
         AND cod_amount > 0 AND COALESCE(cod_collected, 0) < 2`,
      [tenantId]
    );
    let codSettled = { total: 0, cnt: 0 };
    try {
      [codSettled] = await query(
        `SELECT COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(JSON_LENGTH(order_ids)), 0) AS cnt
         FROM cod_settlements
         WHERE tenant_id = ? AND settled_at >= FROM_UNIXTIME(?)
           AND (status IS NULL OR status IN ('completed','approved'))`,
        [tenantId, sec(from)]
      );
    } catch { /* no settlements table until the first settlement */ }

    const firstPart = (text) => String(text || '').split(',')[0].trim() || null;
    const amountOf = (o) => {
      const total = Number(o.total_amount);
      if (total > 0) return total;
      return num(o.cod_amount) + num(o.delivery_fee) - num(o.discount);
    };

    res.set('Cache-Control', 'private, no-cache');
    return res.json({
      success: true,
      data: {
        range,
        timezone: tz,
        currency: tenant?.currency || 'AED',
        generated_at: now,
        kpis: {
          orders: num(created?.orders),
          orders_prev: num(created?.orders_prev),
          created_delivered: num(created?.created_delivered),
          delivered: num(delivered?.delivered),
          delivered_prev: num(delivered?.delivered_prev),
          in_transit: num(moving?.in_transit),
          late: num(moving?.late),
          avg_delivery_min: delivered?.avg_min == null ? null : Math.round(Number(delivered.avg_min)),
          avg_delivery_prev_min: delivered?.avg_prev_min == null ? null : Math.round(Number(delivered.avg_prev_min)),
          drivers_total: drivers.length,
          drivers_on_duty: onDuty.length,
          drivers_idle: onDuty.length - carrying,
        },
        fleet: {
          total: drivers.length,
          on_duty: onDuty.length,
          carrying,
          idle: onDuty.length - carrying,
          on_break: onBreak.length,
          break_avg_min: breakAvgMin,
          offline: offline.length,
          last_seen: lastSeen,
        },
        cash: {
          revenue: num(delivered?.revenue),
          revenue_prev: num(delivered?.revenue_prev),
          revenue_mtd: num(delivered?.revenue_mtd),
          revenue_prev_mtd: num(delivered?.revenue_prev_mtd),
          month_days_with_orders: monthDays.length,
          cod_outstanding: num(codOpen?.total),
          cod_outstanding_count: num(codOpen?.cnt),
          cod_settled: num(codSettled?.total),
          cod_settled_count: num(codSettled?.cnt),
        },
        chart,
        top_zones: topZones.map(z => ({ id: z.id, name: z.name, area: z.city || z.emirate || null, delivered: num(z.delivered) })),
        recent: {
          total: num(created?.orders),
          orders: recent.map(o => ({
            id: o.id,
            order_number: o.order_number,
            status: o.status,
            merchant: o.company_name || o.client_name || o.sender_name || null,
            from: o.client_area || o.client_city || firstPart(o.sender_address),
            to: o.recipient_area || o.zone_name || o.recipient_emirate || null,
            driver_name: o.driver_name || null,
            amount: amountOf(o),
            created_at: num(o.created_ts) * 1000,
          })),
        },
        counts: { zones: num(counts?.zones), drivers: drivers.length, merchants: num(counts?.merchants) },
      },
    });
  } catch (error) {
    console.error('[Stats] home error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to load the dashboard' });
  }
});

// GET /api/stats/nav-counts — sidebar badges: failed orders waiting for a decision, and orders waiting for a driver
// merchants_waiting (release 1.8e, R11): sign ups through the company link that confirmed their email and wait for
// the OK, counted as the Merchants list and the M6 box count them (lib/merchant-signup.js signupsSummary)
router.get('/nav-counts', authMiddleware, async (req, res) => {
  try {
    const [row] = await query(
      `SELECT SUM(status = 'failed') AS failed,
              SUM(status IN ('pending','confirmed','pickup_assigned') AND driver_id IS NULL) AS unassigned
       FROM orders WHERE tenant_id = ? AND status IN ('failed','pending','confirmed','pickup_assigned')`,
      [req.tenantId]
    );
    await ensureSignupColumns();
    const [signups] = await query("SELECT COUNT(*) AS n FROM clients WHERE tenant_id = ? AND approval = 'pending' AND is_verified = 1", [req.tenantId]);
    res.set('Cache-Control', 'private, no-cache');
    return res.json({ success: true, data: { orders_failed: num(row?.failed), dispatch_unassigned: num(row?.unassigned), merchants_waiting: num(signups?.n) } });
  } catch (error) {
    console.error('[Stats] nav-counts error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to load counts' });
  }
});

// GET /api/stats/pulse — the Pulse page (docs/pulse-2026-11/CONTRACT.md section 1): every page's numbers in one call,
// the sections this person's role opens, each worked out on its own, kept 30 seconds (lib/pulse.js)
router.get('/pulse', authMiddleware, async (req, res) => {
  try {
    if (!req.tenantId) return res.status(400).json({ success: false, message: 'Tenant context required' });
    const data = await pulseFor(req);
    res.set('Cache-Control', 'private, no-cache');
    return res.json({ success: true, data });
  } catch (error) {
    console.error('[Stats] pulse error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to load Pulse' });
  }
});

export default router;
