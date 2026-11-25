import express from 'express';
import bcrypt from 'bcryptjs';
import { query, execute } from '../lib/database.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { revokeUserSessions } from '../lib/auth-sessions.js';
import { getIO, disconnectUserSockets } from '../lib/socket.js';
import { sendNotificationEmail } from '../lib/email.js';
import { getUsageStats } from '../middleware/plan-gate.js';
import { config } from '../config.js';
import { activeZone, logZoneMove, moveDrivers, driverZoneMoves, zoneBoard, ZONE_REFUSED, setDriverZones, withZoneIds, MAX_DRIVER_ZONES } from '../lib/driver-zones.js';

/** zone_ids from a form (several zones per driver; the first is the main one): an array of ids, or null when not sent */
const sentZoneIds = (body) => (Array.isArray(body?.zone_ids)
  ? [...new Set(body.zone_ids.map(n => parseInt(n, 10)).filter(n => n > 0))]
  : null);
import { validatePhone, validateStatus, VALID_DRIVER_STATUSES } from '../lib/driver-validation.js';
// Vehicle types the drivers.vehicle_type column accepts (bicycle added in release 1.0)
const DRIVER_VEHICLE_TYPES = ['motorcycle', 'car', 'van', 'truck', 'bicycle'];
import { generateTempPassword } from '../lib/passwords.js';
import { validatePassword } from '../lib/validation.js';
import { logAudit } from '../lib/audit.js';
import { atWarehouseSql } from '../lib/warehouses.js';
import { setDriverActive } from '../lib/driver-access.js';
import { driversHealth } from '../lib/driver-health.js';
import { driverProfile, ProfileError } from '../lib/driver-profile.js';
import { endedLicences, companyToday } from '../lib/driver-licence.js';
import { joiningView, requestView as joinRequestView, approveRequest, askForPapers, rejectRequest, setLinkPaused, saveChecklist, JoinError } from '../lib/driver-join.js';
import { ensureRatingSchema } from '../lib/driver-ratings.js';
import { driverJobsData, driverJobsCsv, buildDriverJobsPdf, JOB_FILTERS, DriverJobsError } from '../lib/driver-jobs.js';

const JOB_FILTER_KEYS = Object.keys(JOB_FILTERS);

const router = express.Router();
router.use(authMiddleware);

// /api/drivers is mounted for admin, dispatcher AND driver (drivers need /me and their own
// location routes). Every route that creates, edits, deactivates or deletes a driver, or that
// returns credentials, must therefore restrict itself to staff roles explicitly.
const staffOnly = requireRole('admin', 'dispatcher');
// Reads of the fleet (the list, live positions) are staff only; a driver may read only their own driver row, location,
// trail and ratings (2026-11-14: any signed in driver could read every driver's phone and position and the customers
// of their active orders). The driver app uses /api/driver-app; the web driver pages only PATCH their own location.
async function staffOrOwnDriver(req, res, next) {
  if (['admin', 'dispatcher'].includes(req.user?.role) || req.user?.permissions?.platform_owner) return next();
  return assertOwnDriver(req, res, next);
}

// Minimal HTML escaping for values interpolated into credential emails.
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Allowed sort columns for the driver list (F3). Whitelisted to avoid SQL injection.
const DRIVER_SORTS = {
  status:        "d.status = 'available' DESC, d.full_name ASC",
  name:          'd.full_name ASC',
  rating:        'd.rating DESC, d.full_name ASC',
  deliveries:    'total_orders DESC, d.full_name ASC',
  joined:        'd.joined_at DESC',
  last_ping:     'last_ping DESC',
  created:       'd.created_at DESC',
};

// S3 — strip script/style tags + on*= attributes from free-text fields stored on a driver.
// Notes are rendered as plain text in the CRM, but defence-in-depth keeps stored XSS out of the DB.
// The driver's own commission (empty = the company's Settings › Delivery rates), used for the
// earnings written from now on. Only when the form sends the fields. Returns { error } or [type, rate, pickup].
export function payFields(body = {}) {
  if (!['pay_type', 'pay_rate', 'pay_pickup'].some(k => k in body)) return null;
  const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
  const rate = num(body.pay_rate);
  const pickup = num(body.pay_pickup);
  const type = body.pay_type === 'percentage' ? 'percentage' : 'fixed';
  const bad = (n, max) => n !== null && (!Number.isFinite(n) || n < 0 || n > max);
  if (bad(rate, type === 'percentage' ? 100 : 100000) || bad(pickup, 100000)) {
    return { error: 'Commission must be a number of 0 or more (at most 100 for a percentage)' };
  }
  return [rate === null ? null : type, rate, pickup];
}
export const savePay = (pay, driverId, tenantId) => (pay && !pay.error
  ? execute('UPDATE drivers SET pay_type = ?, pay_rate = ?, pay_pickup = ? WHERE id = ? AND tenant_id = ?', [...pay, driverId, tenantId])
  : null);

/* Deactivate / reactivate (lib/driver-access.js): the driver row and the driver's own login switch
   together, and a deactivated driver's open app sockets are closed. */

// is_active as sent by a form or API call: null when not sent
function sentActive(body = {}) {
  if (!('is_active' in body)) return null;
  const v = body.is_active;
  if (v === null || v === undefined || v === '') return null;
  return !(v === false || v === 0 || v === '0' || v === 'false');
}

// The driver row with its login's role (seats only apply to a driver's own login)
async function driverForActivation(driverId, tenantId) {
  const [row] = await query(
    `SELECT d.id, d.full_name, d.is_active, d.user_id, u.role AS user_role, u.username AS user_username
       FROM drivers d
       LEFT JOIN users u ON u.id = d.user_id AND u.tenant_id = d.tenant_id
      WHERE d.id = ? AND d.tenant_id = ?`,
    [driverId, tenantId]
  );
  return row || null;
}

// Inactive drivers don't take a plan seat, so switching one back on needs a free seat (same rule
// and answer as adding a driver). Returns the 403 body, or null when it's fine.
async function reactivationSeatRefusal(req, row) {
  const sub = req.subscription;
  if (Number(row.is_active) || row.user_role !== 'driver' || String(row.user_username || '').startsWith('deleted-driver-')) return null;
  if (!sub || sub.bypass) return null;
  const usage = await getUsageStats(req.tenantId);
  const maxUsers = sub.limits?.max_users || 5;
  if (usage.active_users < maxUsers) return null;
  return {
    success: false,
    upgrade_required: true,
    limit_type: 'max_users',
    current_usage: usage.active_users,
    limit: maxUsers,
    current_plan: sub.plan,
    message: `User limit reached (${usage.active_users}/${maxUsers}). Drivers count as users. Upgrade your plan or deactivate someone else to reactivate this driver.`,
  };
}

async function applyDriverActive(req, driverId, active) {
  const result = await setDriverActive({ tenantId: req.tenantId, driverId, active, actorId: req.user?.id, ip: req.ip });
  if (result && !active && result.userId) disconnectUserSockets(result.userId);
  return result;
}

function sanitizeNotes(s) {
  if (s == null) return null;
  if (typeof s !== 'string') return null;
  return s
    .replace(/<\s*script[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, '')
    .replace(/<\s*style[^>]*>[\s\S]*?<\s*\/\s*style\s*>/gi, '')
    .replace(/\son\w+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son\w+\s*=\s*'[^']*'/gi, '')
    .replace(/javascript:/gi, '')
    .slice(0, 5000);
}

// GET /api/drivers — list all drivers for the tenant
// B1/P1 fix: replaced 5 correlated subqueries with a single LEFT JOIN to a per-driver aggregate.
// F2 fix: search now also matches d.email and u.username.
// F3 fix: optional ?sort= dropdown (whitelisted column map).
router.get('/', staffOnly, async (req, res) => {
  try {
    const { status, zone_id, search, page = 1, limit = 50, sort, is_active, vehicle_type } = req.query;
    const pg = parseInt(page, 10) || 1;
    // Pages of up to 1,000 (was 200, which silently cut the pickers that ask for 500); the Drivers page pages through
    const lim = Math.min(parseInt(limit, 10) || 50, 1000);
    const offset = (pg - 1) * lim;
    let where = 'WHERE d.tenant_id = ?';
    const params = [req.tenantId];

    if (status) { where += ' AND d.status = ?'; params.push(status); }
    if (vehicle_type) { where += ' AND d.vehicle_type = ?'; params.push(vehicle_type); }
    if (zone_id === 'none') where += ' AND d.zone_id IS NULL';
    // The zone is the driver's main zone or one of their other zones (several zones per driver)
    else if (zone_id) {
      where += ' AND (d.zone_id = ? OR (d.zone_id IS NOT NULL AND EXISTS (SELECT 1 FROM driver_zones dzf WHERE dzf.driver_id = d.id AND dzf.tenant_id = d.tenant_id AND dzf.zone_id = ?)))';
      params.push(zone_id, zone_id);
    }
    if (is_active === '0' || is_active === 'false') where += ' AND d.is_active = 0';
    else if (is_active === '1' || is_active === 'true') where += ' AND d.is_active = 1';
    if (search) {
      where += ' AND (d.full_name LIKE ? OR d.phone LIKE ? OR d.vehicle_plate LIKE ? OR d.email LIKE ? OR u.username LIKE ?)';
      const term = `%${search}%`;
      params.push(term, term, term, term, term);
    }

    const orderBy = DRIVER_SORTS[sort] || DRIVER_SORTS.status;

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM drivers d LEFT JOIN users u ON d.user_id = u.id ${where}`, params
    );

    const drivers = await query(
      `SELECT d.*, z.name as zone_name, u.username as username,
              (SELECT rz.name FROM zones rz WHERE rz.id = d.return_zone_id AND rz.tenant_id = d.tenant_id) as return_zone_name,
              COALESCE(stats.active_orders, 0)    as active_orders,
              COALESCE(stats.total_orders, 0)     as total_orders,
              COALESCE(stats.delivered_orders, 0) as delivered_orders,
              COALESCE(stats.orders_today, 0)     as orders_today,
              -- Earned = the driver's pay (driver_earnings), never the customer's delivery fee
              (SELECT COALESCE(SUM(de.net_amount),0) FROM driver_earnings de WHERE de.driver_id = d.id AND de.tenant_id = d.tenant_id AND de.status <> 'cancelled') as total_earned,
              COALESCE(stats.rating_count, 0)     as rating_count,
              -- the driver's own latest ping (it grouped every company's location rows on each call; release 1.1, N7)
              (SELECT MAX(x.recorded_at) FROM driver_locations x WHERE x.driver_id = d.id) AS last_ping
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       LEFT JOIN users u ON d.user_id = u.id
       LEFT JOIN (
         SELECT driver_id,
                SUM(status IN ('in_transit','delivery_assigned','out_for_delivery'))  AS active_orders,
                COUNT(*)                                                              AS total_orders,
                SUM(status = 'delivered')                                            AS delivered_orders,
                SUM(DATE(created_at) = CURDATE())                                    AS orders_today,
                SUM(driver_rating IS NOT NULL)                                       AS rating_count
         FROM orders
         WHERE tenant_id = ? AND driver_id IS NOT NULL
         GROUP BY driver_id
       ) stats ON stats.driver_id = d.id
       ${where} ORDER BY ${orderBy} LIMIT ${lim} OFFSET ${offset}`,
      [req.tenantId, ...params]
    );
    await withZoneIds(req.tenantId, drivers, { names: true }); // zone_ids + zone_names: the main zone, then the others
    return res.json({ success: true, data: drivers, pagination: { total: parseInt(total), page: pg, limit: lim } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch drivers' });
  }
});

// Helper: parse optional ?bbox=lat1,lng1,lat2,lng2 viewport filter (P2)
function bboxClause(bbox) {
  if (!bbox || typeof bbox !== 'string') return { sql: '', params: [] };
  const parts = bbox.split(',').map(parseFloat);
  if (parts.length !== 4 || parts.some(Number.isNaN)) return { sql: '', params: [] };
  const [lat1, lng1, lat2, lng2] = parts;
  const minLat = Math.min(lat1, lat2), maxLat = Math.max(lat1, lat2);
  const minLng = Math.min(lng1, lng2), maxLng = Math.max(lng1, lng2);
  return {
    sql: ' AND dl.lat BETWEEN ? AND ? AND dl.lng BETWEEN ? AND ?',
    params: [minLat, maxLat, minLng, maxLng],
  };
}

// GET /api/drivers/zone-board — drivers and waiting orders per zone (Drivers › By zone)
router.get('/zone-board', staffOnly, async (req, res) => {
  try {
    return res.json({ success: true, data: await zoneBoard(req.tenantId) });
  } catch (err) {
    console.error('[drivers] zone-board error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the zone board' });
  }
});

// GET /api/drivers/health — the Drivers list's facts per driver (release 1.9a, D1): customers' rating, jobs in hand,
// today, on time (30 days), cash against the limit, papers, and the Needs attention list (lib/driver-health.js)
router.get('/health', staffOnly, async (req, res) => {
  try {
    return res.json({ success: true, data: await driversHealth(req.tenantId) });
  } catch (err) {
    console.error('[drivers] health error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the drivers' });
  }
});

// GET /api/drivers/licence-ended: the drivers whose driving licence has ended, who get no new orders (release 1.9c-b, D43;
// lib/driver-licence.js). The assign window greys them out. { today, ended: { [driver_id]: 'YYYY-MM-DD' } }
router.get('/licence-ended', staffOnly, async (req, res) => {
  try {
    const today = await companyToday(req.tenantId);
    const ended = await endedLicences(req.tenantId, { today });
    return res.json({ success: true, data: { today, ended: Object.fromEntries(ended) } });
  } catch (err) {
    console.error('[drivers] licence-ended error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the drivers' });
  }
});

// Drivers › Joining (release 1.9c-a, D42; lib/driver-join.js): the join link, the requests, approve, ask for papers, reject
const joinFail = (res, err, what) => {
  if (err instanceof JoinError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[drivers] joining ${what} error:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong' });
};
router.get('/joining', staffOnly, async (req, res) => {
  try { return res.json({ success: true, data: await joiningView(req.tenantId) }); } catch (err) { return joinFail(res, err, 'list'); }
});
router.patch('/joining/link', staffOnly, async (req, res) => {
  try { return res.json({ success: true, data: await setLinkPaused(req.tenantId, !!req.body?.paused) }); } catch (err) { return joinFail(res, err, 'link'); }
});
router.get('/joining/:rid', staffOnly, async (req, res) => {
  try {
    const v = await joinRequestView(req.tenantId, req.params.rid);
    if (!v) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Request not found' });
    return res.json({ success: true, data: v });
  } catch (err) { return joinFail(res, err, 'request'); }
});
router.put('/joining/:rid/checklist', staffOnly, async (req, res) => {
  try { return res.json({ success: true, data: await saveChecklist(req.tenantId, req.params.rid, req.body?.checklist) }); } catch (err) { return joinFail(res, err, 'checklist'); }
});
router.post('/joining/:rid/approve', staffOnly, async (req, res) => {
  try {
    const { zone_id, pay_type, pay_rate, pay_pickup } = req.body || {};
    const r = await approveRequest(req.tenantId, req.params.rid, {
      zone_id: zone_id || null, zone_ids: sentZoneIds(req.body), pay: pay_rate !== undefined ? { pay_type, pay_rate, pay_pickup } : {},
      userId: req.user?.id || null, subscription: req.subscription, createDriver: createDriverRecord,
    });
    return res.status(r.status).json(r.body);
  } catch (err) { return joinFail(res, err, 'approve'); }
});
router.post('/joining/:rid/ask', staffOnly, async (req, res) => {
  try { return res.json({ success: true, data: await askForPapers(req.tenantId, req.params.rid, { doc_types: req.body?.doc_types, note: req.body?.note, userId: req.user?.id }) }); }
  catch (err) { return joinFail(res, err, 'ask'); }
});
router.post('/joining/:rid/reject', staffOnly, async (req, res) => {
  try { return res.json({ success: true, data: await rejectRequest(req.tenantId, req.params.rid, { reason: req.body?.reason, userId: req.user?.id }) }); }
  catch (err) { return joinFail(res, err, 'reject'); }
});

// GET /api/drivers/live-locations — all active drivers with latest GPS (for live map)
// P2 fix: optional ?bbox= viewport filter to avoid shipping all 500+ drivers each poll.
router.get('/live-locations', staffOnly, async (req, res) => {
  try {
    const bb = bboxClause(req.query.bbox);
    const drivers = await query(
      `SELECT d.id, d.full_name, d.phone, d.vehicle_type, d.status, d.zone_id,
              z.name as zone_name,
              dl.lat as last_lat, dl.lng as last_lng, dl.speed, dl.heading, dl.recorded_at as last_ping,
              ao.order_number as current_order,
              ao.sender_name, ao.sender_phone as sender_phone_num, ao.sender_address,
              ao.sender_lat as pickup_lat, ao.sender_lng as pickup_lng,
              ao.recipient_lat as delivery_lat, ao.recipient_lng as delivery_lng,
              ao.recipient_name, ao.recipient_address, ao.status as order_status,
              ao.is_multi_stop, ao.total_stops, ao.completed_stops, ao.pickup_status,
              ast.stop_lat as active_stop_lat, ast.stop_lng as active_stop_lng,
              ast.contact_name as active_stop_name, ast.address as active_stop_address,
              ast.contact_phone as active_stop_phone, ast.sequence_number as active_stop_number,
              ast.stop_status as active_stop_status
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       LEFT JOIN driver_locations dl ON dl.id = (SELECT MAX(x.id) FROM driver_locations x WHERE x.driver_id = d.id) /* this driver's latest point only (release 1.1, N7) */
       LEFT JOIN (
         SELECT o.driver_id, o.id as order_id, o.order_number,
                o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
                o.recipient_lat, o.recipient_lng, o.recipient_name, o.recipient_address, o.status,
                o.is_multi_stop, o.total_stops, o.completed_stops, o.pickup_status
         FROM orders o
         WHERE o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
           AND o.id = (SELECT MAX(o2.id) FROM orders o2 WHERE o2.driver_id = o.driver_id AND o2.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery'))
       ) ao ON ao.driver_id = d.id
       LEFT JOIN (
         SELECT os.order_id, os.lat as stop_lat, os.lng as stop_lng,
                os.contact_name, os.address, os.contact_phone,
                os.sequence_number, os.status as stop_status
         FROM order_stops os
         WHERE os.status IN ('pending','arrived')
           /* the driver's next stop: one they have arrived at, else the lowest stop number left (the order Optimize Route saves), not the first entered (Nov 22 2026) */
           AND os.id = (SELECT os2.id FROM order_stops os2 WHERE os2.order_id = os.order_id AND os2.status IN ('pending','arrived')
                        ORDER BY os2.status = 'arrived' DESC, os2.sequence_number ASC, os2.id ASC LIMIT 1)
       ) ast ON ast.order_id = ao.order_id
       WHERE d.tenant_id = ? AND d.is_active = TRUE AND d.status != 'offline'${bb.sql}`,
      [req.tenantId, ...bb.params]
    );
    const [offlineRow] = await query(
      'SELECT COUNT(*) as cnt FROM drivers WHERE tenant_id = ? AND is_active = TRUE AND status = ?',
      [req.tenantId, 'offline']
    );
    return res.json({ success: true, data: drivers, offline_count: offlineRow?.cnt || 0 });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch live locations' });
  }
});

// GET /api/drivers/locations/live — alias for /live-locations
router.get('/locations/live', staffOnly, async (req, res) => {
  try {
    const drivers = await query(
      `SELECT d.id, d.full_name, d.phone, d.vehicle_type, d.status, d.zone_id,
              z.name as zone_name,
              dl.lat as last_lat, dl.lng as last_lng, dl.speed, dl.heading, dl.recorded_at as last_ping,
              (SELECT order_number FROM orders o WHERE o.driver_id = d.id AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') ORDER BY o.created_at DESC LIMIT 1) as current_order
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       LEFT JOIN driver_locations dl ON dl.id = (SELECT MAX(x.id) FROM driver_locations x WHERE x.driver_id = d.id) /* this driver's latest point only (release 1.1, N7) */
       WHERE d.tenant_id = ? AND d.is_active = TRUE AND d.status != 'offline'`,
      [req.tenantId]
    );
    const [offlineRow2] = await query(
      'SELECT COUNT(*) as cnt FROM drivers WHERE tenant_id = ? AND is_active = TRUE AND status = ?',
      [req.tenantId, 'offline']
    );
    return res.json({ success: true, data: drivers, offline_count: offlineRow2?.cnt || 0 });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch live locations' });
  }
});

// GET /api/drivers/me — Current driver's own profile (for mobile app)
router.get('/me', async (req, res) => {
  try {
    // Find driver record linked to the authenticated user
    const [driver] = await query(
      `SELECT d.*, z.name as zone_name,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status IN ('in_transit','delivery_assigned','out_for_delivery')) as active_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id) as total_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status = 'delivered') as delivered_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND DATE(o.created_at) = CURDATE()) as orders_today,
              (SELECT COALESCE(SUM(de.net_amount),0) FROM driver_earnings de WHERE de.driver_id = d.id AND de.tenant_id = d.tenant_id AND de.status <> 'cancelled') as total_earned,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.driver_rating IS NOT NULL) as rating_count,
              (SELECT recorded_at FROM driver_locations dl WHERE dl.driver_id = d.id ORDER BY dl.recorded_at DESC LIMIT 1) as last_ping,
              (SELECT lat FROM driver_locations dl WHERE dl.driver_id = d.id ORDER BY dl.recorded_at DESC LIMIT 1) as last_lat,
              (SELECT lng FROM driver_locations dl WHERE dl.driver_id = d.id ORDER BY dl.recorded_at DESC LIMIT 1) as last_lng
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       WHERE d.user_id = ? AND d.tenant_id = ?`,
      [req.user.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const recentOrders = await query(
      `SELECT id, order_number, status, recipient_name, recipient_emirate, delivery_fee, created_at, delivered_at
       FROM orders WHERE driver_id = ? AND tenant_id = ? ORDER BY COALESCE(delivered_at, created_at) DESC LIMIT 50`,
      [driver.id, req.tenantId]
    );
    return res.json({ success: true, data: { ...driver, recent_orders: recentOrders } });
  } catch (err) {
    console.error('Driver /me error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch driver profile' });
  }
});

// GET /api/drivers/:id
router.get('/:id', staffOrOwnDriver, async (req, res) => {
  try {
    // P5 — hint to browsers/proxies that this is short-lived per-tenant data
    res.set('Cache-Control', 'private, max-age=30');
    const [driver] = await query(
      `SELECT d.*, z.name as zone_name,
              u.username as username,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status IN ('in_transit','delivery_assigned','out_for_delivery')) as active_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id) as total_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status = 'delivered') as delivered_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND DATE(o.created_at) = CURDATE()) as orders_today,
              (SELECT COALESCE(SUM(de.net_amount),0) FROM driver_earnings de WHERE de.driver_id = d.id AND de.tenant_id = d.tenant_id AND de.status <> 'cancelled') as total_earned,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.driver_rating IS NOT NULL) as rating_count,
              (SELECT recorded_at FROM driver_locations dl WHERE dl.driver_id = d.id ORDER BY dl.recorded_at DESC LIMIT 1) as last_ping,
              (SELECT lat FROM driver_locations dl WHERE dl.driver_id = d.id ORDER BY dl.recorded_at DESC LIMIT 1) as last_lat,
              (SELECT lng FROM driver_locations dl WHERE dl.driver_id = d.id ORDER BY dl.recorded_at DESC LIMIT 1) as last_lng
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       LEFT JOIN users u ON d.user_id = u.id
       WHERE d.id = ? AND d.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });
    await withZoneIds(req.tenantId, [driver], { names: true });

    const recentOrders = await query(
      `SELECT id, order_number, status, recipient_name, recipient_emirate, delivery_fee, created_at, delivered_at
       FROM orders WHERE driver_id = ? AND tenant_id = ? ORDER BY COALESCE(delivered_at, created_at) DESC LIMIT 50`,
      [req.params.id, req.tenantId]
    );
    return res.json({ success: true, data: { ...driver, recent_orders: recentOrders } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch driver' });
  }
});

/* Login names are Latin letters and digits. Arabic and Urdu names are spelled out in Latin letters,
   accents are dropped (é to e), and names in other scripts fall back to "driver" plus the phone's
   last digits, so nobody ends up with a login that is only a number (release 1.0, Q8). */
const LATIN_FOR = {
  'ا': 'a', 'أ': 'a', 'إ': 'i', 'آ': 'a', 'ٱ': 'a', 'ب': 'b', 'ت': 't', 'ث': 'th', 'ج': 'j', 'ح': 'h', 'خ': 'kh',
  'د': 'd', 'ذ': 'dh', 'ر': 'r', 'ز': 'z', 'س': 's', 'ش': 'sh', 'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'z',
  'ع': 'a', 'غ': 'gh', 'ف': 'f', 'ق': 'q', 'ك': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n', 'ه': 'h', 'و': 'w',
  'ؤ': 'w', 'ي': 'y', 'ئ': 'y', 'ى': 'a', 'ة': 'a', 'ء': '',
  'پ': 'p', 'چ': 'ch', 'ژ': 'zh', 'ک': 'k', 'گ': 'g', 'ی': 'y', 'ے': 'e', 'ہ': 'h', 'ھ': 'h', 'ٹ': 't', 'ڈ': 'd', 'ڑ': 'r', 'ں': 'n',
};
export function usernameBase(fullName, phone) {
  const plain = String(fullName || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let base = [...plain].map(ch => (LATIN_FOR[ch] ?? ch)).join('').replace(/[^a-z0-9]/g, '').substring(0, 15);
  if (base.length < 3) base = 'driver' + String(phone || '').replace(/\D/g, '').slice(-4);
  return base;
}

/* ── Helper: create a user account for a driver ── */
async function createDriverAccount(tenantId, { full_name, phone, email, password }) {
  // Generate username from name: Latin letters and digits, + random suffix
  const base = usernameBase(full_name, phone);
  const suffix = Math.floor(1000 + Math.random() * 9000);
  const username = `${base}${suffix}`;
  // Store the driver's real email so they can log in with it.
  // Fall back to an internal-only address only if a UNIQUE constraint error occurs
  // (e.g. same email used across tenants on a shared users table).
  const preferredEmail = email || `${username}@driver.local`;
  // Use the password set by admin; fall back to a random (CSPRNG) password only if empty.
  // Never derive it from the username — that made default passwords guessable.
  const rawPassword = password && password.trim() ? password.trim() : generateTempPassword();
  const isDefault = !(password && password.trim());
  const hashed = await bcrypt.hash(rawPassword, 12);

  let storedEmail = preferredEmail;
  let result;
  try {
    result = await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role)
       VALUES (?, ?, ?, ?, ?, ?, 'driver')`,
      [tenantId, full_name, username, preferredEmail, phone || null, hashed]
    );
  } catch (e) {
    if (e.code !== 'ER_DUP_ENTRY') throw e;
    // UNIQUE constraint on email — fall back to internal-only address
    storedEmail = `${username}@driver.local`;
    result = await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role)
       VALUES (?, ?, ?, ?, ?, ?, 'driver')`,
      [tenantId, full_name, username, storedEmail, phone || null, hashed]
    );
  }
  return { userId: result.insertId, username, password: rawPassword, email: storedEmail, isDefault };
}

// POST /api/drivers
/**
 * Create one driver with an app login (Drivers › Add, and the driver import): the same checks, plan
 * user limit and duplicate rule either way. emailCredentials: send the login to the driver's email;
 * checkOnly: stop after the checks (an import's dry run).
 * Returns { status, body } for the route to send.
 */
export async function createDriverRecord({ tenantId, subscription = null, body = {}, emailCredentials = true, checkOnly = false, userId = null }) {
  const reply = (status, payload) => ({ status, body: payload });
  // Validate body shape FIRST so a 400 (bad request) takes precedence over a
  // 403 (plan limit) — clients shouldn't be told to "upgrade" when their
  // payload is malformed.
  const {
    full_name, phone, email, vehicle_type, vehicle_plate, vehicle_model,
    vehicle_color, zone_id, national_id, license_number, notes, joined_at, status
  } = body;
  if (!full_name || !phone) {
    return reply(400, { success: false, message: 'Name and phone required' });
  }
  // B3 — strict E.164 phone validation
  const ph = validatePhone(phone);
  if (!ph.ok) return reply(400, { success: false, message: ph.message });
  const normalizedPhone = ph.value;
  const pay = payFields(body);
  if (pay?.error) return reply(400, { success: false, field: 'pay_rate', message: pay.error });
  // Email format (if provided)
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return reply(400, { success: false, message: 'Invalid email format' });
  }
  // A password typed by the admin must meet the shared policy (blank = generate a random one)
  if (typeof body.password === 'string' && body.password.trim()) {
    const pw = validatePassword(body.password.trim());
    if (!pw.ok) return reply(400, { success: false, message: pw.message });
  }
  // Several zones (zone_ids, the first the main one) or the one zone_id of older forms, imports and the join link
  const zoneIds = sentZoneIds(body);
  if (zoneIds && zoneIds.length > MAX_DRIVER_ZONES) return reply(400, { success: false, field: 'zone_ids', message: `Choose up to ${MAX_DRIVER_ZONES} zones` });
  const mainZoneId = zoneIds ? zoneIds[0] ?? null : zone_id;
  const zone = mainZoneId ? await activeZone(tenantId, mainZoneId) : null;
  if (mainZoneId && !zone) return reply(400, { success: false, field: 'zone_ids', message: ZONE_REFUSED });
  if (zoneIds && zoneIds.length > 1) {
    const [{ n }] = await query(`SELECT COUNT(*) AS n FROM zones WHERE tenant_id = ? AND is_active = 1 AND id IN (${zoneIds.map(() => '?').join(',')})`, [tenantId, ...zoneIds]);
    if (Number(n) !== zoneIds.length) return reply(400, { success: false, field: 'zone_ids', message: ZONE_REFUSED });
  }

  // D.2 — Check user limit before creating (drivers count as users)
  if (subscription && !subscription.bypass) {
          const usage = await getUsageStats(tenantId);
    const maxUsers = subscription.limits?.max_users || 5;
    if (usage.active_users >= maxUsers) {
      return reply(403, {
        success: false,
        upgrade_required: true,
        limit_type: 'max_users',
        current_usage: usage.active_users,
        limit: maxUsers,
        current_plan: subscription.plan,
        message: `User limit reached (${usage.active_users}/${maxUsers}). Drivers count as users. Upgrade your plan to add more.`,
      });
    }
  }

  const safeStatus = VALID_DRIVER_STATUSES.includes(status) ? status : 'offline';
  // B9 — duplicate phone check across ALL rows (not only active),
  // so soft-deleted drivers don't allow phone reuse without an explicit restore.
  const [dupCheck] = await query(
    'SELECT id, is_active FROM drivers WHERE tenant_id = ? AND phone = ? LIMIT 1', [tenantId, normalizedPhone]
  );
  if (dupCheck) {
    const msg = dupCheck.is_active
      ? 'A driver with this phone number already exists'
      : 'A previously deactivated driver has this phone number. Restore that record from the inactive list instead of creating a duplicate.';
    return reply(409, { success: false, message: msg, existing_driver_id: dupCheck.id, is_active: !!dupCheck.is_active });
  }
  if (checkOnly) return reply(200, { success: true, check: true });

  // 1. Auto-create a user account for the driver
  const { password } = body;
  let account = null;
  try {
    account = await createDriverAccount(tenantId, { full_name, phone, email, password });
  } catch (accErr) {
    console.error('[Driver] Failed to create user account:', accErr.message);
  }

  // 2. Create the driver record with user_id link
  const result = await execute(
    `INSERT INTO drivers (tenant_id, full_name, phone, email, vehicle_type, vehicle_plate,
      vehicle_model, vehicle_color, zone_id, national_id, license_number, notes, joined_at, status, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tenantId, full_name, normalizedPhone, email || null, vehicle_type || 'motorcycle',
     vehicle_plate || null, vehicle_model || null, vehicle_color || null,
     zone?.id || null, national_id || null, license_number || null, notes || null, joined_at || null,
     safeStatus, account?.userId || null]
  );
  await savePay(pay, result.insertId, tenantId);
  // One history line: the main zone, or the whole list when there are several (setDriverZones writes it)
  if (zoneIds && zoneIds.length > 1) {
    const made = await setDriverZones({ tenantId, driverId: result.insertId, zoneIds, movedBy: userId, created: true })
      .catch(e => ({ error: e.message }));
    if (made.error) console.error('[Driver] other zones on create:', made.error);
  } else if (zone) await logZoneMove({ tenantId, driverId: result.insertId, to: zone, movedBy: userId });
  const [driver] = await query('SELECT * FROM drivers WHERE id = ?', [result.insertId]);
  if (driver) await withZoneIds(tenantId, [driver]);

  // Send welcome email with credentials (awaited so the response can say whether it went out)
  let emailed = false;
  if (account && email && emailCredentials) {
    const loginUrl = `${config.frontendUrl}/login`;
    const sent = await sendNotificationEmail({
      to: email,
      tenantId: tenantId,
      subject: 'Your Driver Account is Ready',
      title: 'Welcome to the Team!',
      body: `
        <p>Hi <strong>${escHtml(full_name)}</strong>,</p>
        <p>Your driver account has been created. Use the credentials below to access the Driver Portal:</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0;">
          <tr>
            <td style="padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px 0 0 0;font-weight:600;color:#374151;width:120px;">Username</td>
            <td style="padding:10px 14px;background:#fff;border:1px solid #e2e8f0;font-family:monospace;color:#1e293b;">${escHtml(account.username)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:0 0 0 8px;font-weight:600;color:#374151;">Password</td>
            <td style="padding:10px 14px;background:#fff;border:1px solid #e2e8f0;font-family:monospace;color:#1e293b;">${escHtml(account.password)}</td>
          </tr>
        </table>
        <p style="color:#f97316;font-weight:600;">Please change your password after your first login.</p>
      `,
      ctaText: 'Login to Driver Portal',
      ctaUrl: loginUrl,
    }).catch(err => { console.error('[Driver] Welcome email error:', err.message); return null; });
    emailed = !!sent?.success;
  }

  return reply(201, {
    success: true, data: driver, emailed,
    account: account ? { username: account.username, password: account.password, email: account.email, isDefault: account.isDefault } : null,
    message: account
      ? `Driver created! Credentials are in the account field (also emailed if address provided).`
      : 'Driver created (no account — create manually in Settings)',
  });
}

router.post('/', staffOnly, async (req, res) => {
  try {
    const r = await createDriverRecord({ tenantId: req.tenantId || req.user?.tenant_id, subscription: req.subscription, body: req.body || {}, userId: req.user?.id });
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to create driver' });
  }
});

// PUT /api/drivers/:id
router.put('/:id', staffOnly, async (req, res) => {
  try {
    const {
      full_name, phone, email, vehicle_type, vehicle_plate, vehicle_model,
      vehicle_color, zone_id, status, national_id, license_number, notes
    } = req.body;
    // B3 — validate phone if provided
    let normalizedPhone = phone;
    if (phone) {
      const ph = validatePhone(phone);
      if (!ph.ok) return res.status(400).json({ success: false, message: ph.message });
      normalizedPhone = ph.value;
    }
    // B4 — whitelist status
    const safeStatus = VALID_DRIVER_STATUSES.includes(status) ? status : 'offline';
    // S3 — strip raw HTML tags from free-text notes before persisting
    const safeNotes = sanitizeNotes(notes);
    const pay = payFields(req.body);
    if (pay?.error) return res.status(400).json({ success: false, field: 'pay_rate', message: pay.error });
    const current = await driverForActivation(req.params.id, req.tenantId);
    if (!current) return res.status(404).json({ success: false, message: 'Driver not found' });
    // Active only changes when the call sends is_active (the edit form doesn't: saving a deactivated
    // driver's details used to switch them back on), and always together with the login
    const wantActive = sentActive(req.body || {});
    if (wantActive) {
      const refusal = await reactivationSeatRefusal(req, current);
      if (refusal) return res.status(403).json(refusal);
    }
    // The zone only changes when the form sends it, and through moveDrivers (logged, driver told). zone_ids: several zones,
    // the first the main one (setDriverZones); zone_id alone (older forms) changes the main zone only
    const zoneIds = sentZoneIds(req.body);
    if (zoneIds) {
      const zoned = await setDriverZones({ tenantId: req.tenantId, driverId: current.id, zoneIds, movedBy: req.user.id });
      if (zoned.error && !zoned.notFound) return res.status(400).json({ success: false, field: 'zone_ids', message: zoned.error });
    } else if ('zone_id' in (req.body || {})) {
      const zoneMove = await moveDrivers({ tenantId: req.tenantId, driverIds: [req.params.id], toZoneId: zone_id || null, movedBy: req.user.id });
      if (zoneMove.error && !zoneMove.notFound) return res.status(400).json({ success: false, field: 'zone_id', message: zoneMove.error });
    }
    // Only the fields the call sends change (release 1.0, Q10): a field left out of the form used to be
    // wiped, and the status fell back to offline
    const body = req.body || {};
    const sent = k => Object.prototype.hasOwnProperty.call(body, k);
    if (sent('full_name') && !String(full_name || '').trim()) {
      return res.status(400).json({ success: false, field: 'full_name', message: 'Name is required' });
    }
    if (sent('vehicle_type') && vehicle_type && !DRIVER_VEHICLE_TYPES.includes(vehicle_type)) {
      return res.status(400).json({ success: false, field: 'vehicle_type', message: 'Unknown vehicle type' });
    }
    const sets = []; const vals = [];
    const put = (col, val) => { sets.push(`${col}=?`); vals.push(val); };
    if (sent('full_name')) put('full_name', String(full_name).trim());
    // drivers.phone can't be NULL, so an empty phone keeps the stored one: the on/off switch sends the whole list row
    // back, and a driver who deleted their account in the app has phone '' (the edit form always sends a number)
    if (sent('phone') && normalizedPhone) put('phone', normalizedPhone);
    if (sent('email')) put('email', email || null);
    if (sent('vehicle_type')) put('vehicle_type', vehicle_type || 'motorcycle');
    if (sent('vehicle_plate')) put('vehicle_plate', vehicle_plate || null);
    if (sent('vehicle_model')) put('vehicle_model', vehicle_model || null);
    if (sent('vehicle_color')) put('vehicle_color', vehicle_color || null);
    if (sent('status') && VALID_DRIVER_STATUSES.includes(status)) put('status', safeStatus);
    if (sent('national_id')) put('national_id', national_id || null);
    if (sent('license_number')) put('license_number', license_number || null);
    if (sent('notes')) put('notes', safeNotes);
    // The joined date (the edit form always showed it, but it was never saved; Nov 14 2026): YYYY-MM-DD or empty
    if (sent('joined_at')) {
      const j = String(body.joined_at || '').slice(0, 10);
      if (j && (!/^\d{4}-\d{2}-\d{2}$/.test(j) || Number.isNaN(Date.parse(`${j}T00:00:00Z`)))) {
        return res.status(400).json({ success: false, field: 'joined_at', message: 'Joined date must be a date' });
      }
      put('joined_at', j || null);
    }
    if (sets.length) {
      await execute(`UPDATE drivers SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`, [...vals, req.params.id, req.tenantId]);
    }
    // The driver's own login follows the name, phone and email (only a driver login, never a staff one)
    const warnings = [];
    if (current.user_id && current.user_role === 'driver') {
      const uSets = []; const uVals = [];
      if (sent('full_name')) { uSets.push('full_name=?'); uVals.push(String(full_name).trim()); }
      if (sent('phone') && normalizedPhone) { uSets.push('phone=?'); uVals.push(normalizedPhone); }
      if (uSets.length) {
        await execute(`UPDATE users SET ${uSets.join(', ')} WHERE id = ? AND tenant_id = ?`, [...uVals, current.user_id, req.tenantId]);
      }
      if (sent('email') && email && String(email).trim()) {
        try {
          await execute('UPDATE users SET email = ? WHERE id = ? AND tenant_id = ?', [String(email).trim().toLowerCase(), current.user_id, req.tenantId]);
        } catch (e) {
          // Login emails are unique across Traseallo; keep the old one and tell the dashboard
          if (e.code === 'ER_DUP_ENTRY') warnings.push('LOGIN_EMAIL_IN_USE'); else throw e;
        }
      }
    }
    await savePay(pay, req.params.id, req.tenantId);
    if (wantActive !== null) await applyDriverActive(req, current.id, wantActive);
    const [driver] = await query('SELECT * FROM drivers WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (driver) await withZoneIds(req.tenantId, [driver]);
    return res.json({ success: true, data: driver, ...(warnings.length ? { warnings } : {}) });
  } catch (err) {
    console.error('[Driver] update error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to update driver' });
  }
});

// PATCH /api/drivers/bulk-status — set status on multiple drivers in one call (F5)
// Body: { ids: [1,2,3], status: 'on_break', force: false }
router.patch('/bulk-status', staffOnly, async (req, res) => {
  try {
    const { ids, status, force } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ success: false, message: 'ids[] required' });
    if (ids.length > 200) {
      return res.status(400).json({ success: false, message: 'Max 200 ids per bulk-status request' });
    }
    const v = validateStatus(status);
    if (!v.ok) return res.status(400).json({ success: false, message: v.message });
    const safeIds = ids.map(n => parseInt(n, 10)).filter(Boolean);
    if (!safeIds.length) return res.status(400).json({ success: false, message: 'ids[] required' });

    // Confirm tenant ownership
    const placeholders = safeIds.map(() => '?').join(',');
    const owned = await query(
      `SELECT id FROM drivers WHERE id IN (${placeholders}) AND tenant_id = ?`,
      [...safeIds, req.tenantId]
    );
    const ownedIds = owned.map(r => r.id);
    if (!ownedIds.length) return res.status(404).json({ success: false, message: 'No matching drivers' });

    // Optional safety: skip drivers with active orders unless force=true
    let blocked = [];
    if (status === 'offline' && !force) {
      const active = await query(
        `SELECT driver_id, COUNT(*) as cnt FROM orders
         WHERE driver_id IN (${ownedIds.map(() => '?').join(',')}) AND tenant_id = ?
           AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
         GROUP BY driver_id`,
        [...ownedIds, req.tenantId]
      );
      blocked = active.map(r => r.driver_id);
    }
    const toUpdate = ownedIds.filter(id => !blocked.includes(id));
    if (toUpdate.length) {
      const ph2 = toUpdate.map(() => '?').join(',');
      await execute(
        `UPDATE drivers SET status = ? WHERE id IN (${ph2}) AND tenant_id = ?`,
        [status, ...toUpdate, req.tenantId]
      );
    }
    return res.json({
      success: true,
      updated: toUpdate.length,
      blocked,
      message: `${toUpdate.length} driver(s) updated${blocked.length ? `, ${blocked.length} skipped (active orders)` : ''}`,
    });
  } catch (err) {
    console.error('[drivers] bulk-status error:', err);
    return res.status(500).json({ success: false, message: 'Failed to bulk update' });
  }
});

// POST /api/drivers/move-zone — move drivers to a zone, or to No zone (to_zone_id null).
// until: null = for good, 'today' or 'YYYY-MM-DDTHH:mm' on the company's clock = a cover.
// dry_run: only says what would happen to their orders, for the Move dialog.
router.post('/move-zone', staffOnly, async (req, res) => {
  try {
    const { driver_ids, to_zone_id, reason, release_orders, dry_run, until } = req.body || {};
    if (!Array.isArray(driver_ids) || !driver_ids.length) return res.status(400).json({ success: false, message: 'driver_ids[] required' });
    if (driver_ids.length > 200) return res.status(400).json({ success: false, message: 'Max 200 drivers per move' });
    if (to_zone_id === undefined) return res.status(400).json({ success: false, message: 'to_zone_id required (null = No zone)' });

    const r = await moveDrivers({
      tenantId: req.tenantId, driverIds: driver_ids, toZoneId: to_zone_id,
      reason: sanitizeNotes(reason)?.trim().slice(0, 255) || null,
      releaseOrders: release_orders === true, dryRun: dry_run === true, movedBy: req.user.id, until: until || null,
    });
    if (r.error) return res.status(r.notFound ? 404 : 400).json({ success: false, code: r.code, message: r.error });
    return res.json({ success: true, ...r });
  } catch (err) {
    console.error('[drivers] move-zone error:', err);
    return res.status(500).json({ success: false, message: 'Failed to move drivers' });
  }
});

// GET /api/drivers/:id/zone-moves — the driver's zone history
router.get('/:id/zone-moves', staffOnly, async (req, res) => {
  try {
    return res.json({ success: true, data: await driverZoneMoves(req.tenantId, req.params.id) });
  } catch (err) {
    console.error('[drivers] zone-moves error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load zone history' });
  }
});

// PATCH /api/drivers/:id/status
// B4 fix: whitelist status, prevent setting 'offline' while active orders exist
// (unless ?force=1 is passed by an explicit admin override).
router.patch('/:id/status', staffOnly, async (req, res) => {
  try {
    const { status, force } = req.body || {};
    const v = validateStatus(status);
    if (!v.ok) return res.status(400).json({ success: false, message: v.message });

    // Verify driver belongs to this tenant
    const [driver] = await query(
      'SELECT id, status FROM drivers WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    if (status === 'offline' && !force) {
      const [active] = await query(
        "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND tenant_id = ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')",
        [driver.id, req.tenantId]
      );
      if (active && active.cnt > 0) {
        return res.status(409).json({
          success: false,
          message: `Cannot set offline — driver has ${active.cnt} active order(s). Reassign first or pass { force: true } to override.`,
          active_orders: active.cnt,
        });
      }
    }

    await execute(
      'UPDATE drivers SET status = ? WHERE id = ? AND tenant_id = ?',
      [status, driver.id, req.tenantId]
    );
    return res.json({ success: true, message: 'Status updated', status });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

// S2 fix: assert the :id in the URL belongs to the authenticated user + tenant
// to prevent forged-JWT GPS spoofing of other drivers.
async function assertOwnDriver(req, res, next) {
  try {
    const drvId = parseInt(req.params.id, 10);
    if (!drvId) return res.status(400).json({ success: false, message: 'Invalid driver id' });
    // Admin/manager roles may update any driver in their tenant; drivers may only update their own row.
    const role = req.user?.role;
    const isAdminish = ['admin', 'super_admin', 'manager', 'dispatcher'].includes(role);
    let row;
    if (isAdminish) {
      [row] = await query('SELECT id FROM drivers WHERE id = ? AND tenant_id = ?', [drvId, req.tenantId]);
    } else {
      [row] = await query('SELECT id FROM drivers WHERE id = ? AND user_id = ? AND tenant_id = ?', [drvId, req.user.id, req.tenantId]);
    }
    if (!row) return res.status(403).json({ success: false, message: 'Forbidden — you cannot update this driver' });
    next();
  } catch (e) {
    console.error('[drivers] assertOwnDriver error:', e.message);
    return res.status(500).json({ success: false, message: 'Authorization check failed' });
  }
}

// PATCH /api/drivers/:id/location — driver GPS ping
router.patch('/:id/location', assertOwnDriver, async (req, res) => {
  try {
    const { lat, lng, speed, heading, order_id } = req.body;
    if (lat == null || lng == null) return res.status(400).json({ success: false, message: 'lat and lng required' });

    await execute(
      'INSERT INTO driver_locations (driver_id, order_id, lat, lng, speed, heading) VALUES (?, ?, ?, ?, ?, ?)',
      [req.params.id, order_id || null, lat, lng, speed ?? null, heading ?? null]
    );

    // Emit real-time location update
    try {
      const io = getIO();
      const locationData = {
        driver_id: parseInt(req.params.id),
        lat: parseFloat(lat),
        lng: parseFloat(lng),
        speed: speed ?? null,
        heading: heading ?? null,
        order_id: order_id || null,
        timestamp: new Date().toISOString(),
      };
      // Emit to tenant-specific room so only relevant admins see it
      io.to(`tenant:${req.tenantId}`).emit('driver:location', locationData);

      // Also emit to public tracking rooms for customers watching their order
      const activeOrders = await query(
        // (a parcel another driver collected shows this driver only once they are out to deliver it;
        // one waiting in a warehouse shows no driver)
        `SELECT o.tracking_token FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ?
           AND o.status IN ('picked_up','in_transit','out_for_delivery') AND NOT ${atWarehouseSql('o')}
           AND (o.status IN ('in_transit','out_for_delivery') OR o.pickup_driver_explicit = 0 OR o.pickup_driver_id IS NULL OR o.pickup_driver_id = o.driver_id)`,
        [req.params.id, req.tenantId]
      );
      // A tracking link only learns where the driver is, not which driver or which other order
      const publicLocation = { lat: locationData.lat, lng: locationData.lng, heading: locationData.heading, timestamp: locationData.timestamp };
      for (const o of activeOrders) {
        io.to(`track:${o.tracking_token}`).emit('driver:location', publicLocation);
      }
    } catch (_) { /* socket not critical */ }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update location' });
  }
});

// POST /api/drivers/:id/location — alias so mobile apps can use POST
router.post('/:id/location', assertOwnDriver, async (req, res) => {
  try {
    const { latitude, longitude, lat, lng, accuracy, speed, heading, order_id } = req.body;
    const dLat = lat ?? latitude;
    const dLng = lng ?? longitude;
    if (dLat == null || dLng == null) return res.status(400).json({ success: false, message: 'lat/latitude and lng/longitude required' });

    await execute(
      'INSERT INTO driver_locations (driver_id, order_id, lat, lng, speed, heading) VALUES (?, ?, ?, ?, ?, ?)',
      [req.params.id, order_id || null, dLat, dLng, speed ?? null, heading ?? null]
    );

    try {
      const io = getIO();
      const locationData = {
        driver_id: parseInt(req.params.id),
        lat: parseFloat(dLat), lng: parseFloat(dLng),
        speed: speed ?? null, heading: heading ?? null,
        order_id: order_id || null, timestamp: new Date().toISOString(),
      };
      // Emit to admin dashboard
      io.to(`tenant:${req.tenantId}`).emit('driver:location', locationData);

      // Also emit to public tracking rooms for customers watching their order
      const activeOrders = await query(
        // (a parcel another driver collected shows this driver only once they are out to deliver it;
        // one waiting in a warehouse shows no driver)
        `SELECT o.tracking_token FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ?
           AND o.status IN ('picked_up','in_transit','out_for_delivery') AND NOT ${atWarehouseSql('o')}
           AND (o.status IN ('in_transit','out_for_delivery') OR o.pickup_driver_explicit = 0 OR o.pickup_driver_id IS NULL OR o.pickup_driver_id = o.driver_id)`,
        [req.params.id, req.tenantId]
      );
      // A tracking link only learns where the driver is, not which driver or which other order
      const publicLocation = { lat: locationData.lat, lng: locationData.lng, heading: locationData.heading, timestamp: locationData.timestamp };
      for (const o of activeOrders) {
        io.to(`track:${o.tracking_token}`).emit('driver:location', publicLocation);
      }
    } catch (_) { /* socket not critical */ }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update location' });
  }
});

// GET /api/drivers/:id/location — latest location
router.get('/:id/location', staffOrOwnDriver, async (req, res) => {
  try {
    // Only this company's driver (it answered any driver's latest point to any company; release 1.1, N7)
    const [loc] = await query(
      `SELECT dl.* FROM driver_locations dl JOIN drivers d ON d.id = dl.driver_id AND d.tenant_id = ?
        WHERE dl.driver_id = ? ORDER BY dl.recorded_at DESC LIMIT 1`,
      [req.tenantId, req.params.id]
    );
    return res.json({ success: true, data: loc || null });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to get location' });
  }
});

// GET /api/drivers/:id/location-history — GPS trail for a time range (for path replay)
// B7 fix: enforce tenant scoping so cross-tenant guess of driver_id can't leak GPS history.
// B11 fix: cap limit at 500 (was 2000) and support cursor-based pagination via ?cursor= (id).
router.get('/:id/location-history', staffOrOwnDriver, async (req, res) => {
  try {
    // Tenant scope check: driver must belong to req.tenantId
    const [tenantDriver] = await query(
      'SELECT id FROM drivers WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!tenantDriver) return res.status(404).json({ success: false, message: 'Driver not found' });

    const { from, to, cursor } = req.query;
    const lim = Math.min(Math.max(parseInt(req.query.limit) || 500, 1), 500);

    let where = 'WHERE driver_id = ?';
    const params = [req.params.id];

    if (from)   { where += ' AND recorded_at >= ?'; params.push(from); }
    if (to)     { where += ' AND recorded_at <= ?'; params.push(to); }
    if (cursor) { where += ' AND id > ?';           params.push(parseInt(cursor) || 0); }

    const trail = await query(
      `SELECT id, driver_id, order_id, lat, lng, speed, heading, recorded_at
       FROM driver_locations ${where}
       ORDER BY recorded_at ASC
       LIMIT ${lim}`,
      params
    );
    const nextCursor = trail.length === lim ? trail[trail.length - 1].id : null;
    return res.json({ success: true, data: trail, count: trail.length, next_cursor: nextCursor });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch location history' });
  }
});

// PATCH /api/drivers/:id/toggle-active — flip is_active boolean
router.patch('/:id/toggle-active', staffOnly, async (req, res) => {
  try {
    const driver = await driverForActivation(req.params.id, req.tenantId);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    const newState = Number(driver.is_active) ? 0 : 1;
    if (newState) {
      const refusal = await reactivationSeatRefusal(req, driver);
      if (refusal) return res.status(403).json(refusal);
    }
    await applyDriverActive(req, driver.id, !!newState);
    return res.json({
      success: true,
      message: `Driver ${driver.full_name} ${newState ? 'activated' : 'deactivated'}`,
      is_active: Boolean(newState),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to toggle driver status' });
  }
});

// POST /api/drivers/sync-accounts — create user accounts for all drivers that don't have one
router.post('/sync-accounts', staffOnly, async (req, res) => {
  try {
    const driversWithoutAccount = await query(
      'SELECT id, full_name, phone, email FROM drivers WHERE tenant_id = ? AND user_id IS NULL AND is_active = TRUE',
      [req.tenantId]
    );
    if (!driversWithoutAccount.length) {
      return res.json({ success: true, message: 'All drivers already have accounts', created: 0, accounts: [] });
    }

    const created = [];
    for (const d of driversWithoutAccount) {
      try {
        const account = await createDriverAccount(req.tenantId, d);
        await execute('UPDATE drivers SET user_id = ? WHERE id = ?', [account.userId, d.id]);
        created.push({ driver_id: d.id, driver_name: d.full_name, username: account.username, password: account.password, email: account.email });
      } catch (e) {
        console.error(`Failed to create account for driver ${d.id}:`, e.message);
      }
    }

    return res.json({
      success: true,
      message: `Created ${created.length} account(s)`,
      created: created.length,
      accounts: created,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to sync accounts' });
  }
});

// POST /api/drivers/:id/reset-credentials — issue a new random password for the driver's login
// (admin/dispatcher only, tenant-scoped). Creates the login if the driver never had one.
// The plain password is returned in this response only (never stored or logged) and emailed
// to the driver when an address is on file.
router.post('/:id/reset-credentials', staffOnly, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const driverId = parseInt(req.params.id, 10);
    if (!driverId) return res.status(400).json({ success: false, message: 'Invalid driver id' });
    const [driver] = await query(
      `SELECT d.id, d.full_name, d.phone, d.email, d.user_id, u.id AS linked_user_id, u.username, u.email AS user_email
       FROM drivers d
       LEFT JOIN users u ON u.id = d.user_id AND u.tenant_id = d.tenant_id AND u.role = 'driver'
       WHERE d.id = ? AND d.tenant_id = ?`,
      [driverId, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    let username, password, userId;
    if (driver.linked_user_id) {
      userId = driver.linked_user_id;
      username = driver.username;
      password = generateTempPassword();
      const hashed = await bcrypt.hash(password, 12);
      const upd = await execute(
        `UPDATE users SET password = ?, password_reset_token = NULL, password_reset_expires = NULL
         WHERE id = ? AND tenant_id = ? AND role = 'driver'`,
        [hashed, userId, req.tenantId]
      );
      if (!upd?.affectedRows) return res.status(404).json({ success: false, message: 'Driver login not found' });
      // Sign the driver app out everywhere: the old password must not keep a session alive.
      await revokeUserSessions(userId);
      try {
        await execute('UPDATE driver_refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND tenant_id = ? AND revoked_at IS NULL',
          [userId, req.tenantId]);
      } catch (_) { /* table may not exist on older installs */ }
    } else {
      if (driver.user_id) {
        // Linked to a login that isn't a driver login in this tenant — don't silently replace it.
        const [other] = await query('SELECT id FROM users WHERE id = ? AND tenant_id = ?', [driver.user_id, req.tenantId]);
        if (other) {
          return res.status(409).json({ success: false, message: 'This driver is linked to a non-driver user account. Reset the password of that user account instead.' });
        }
      }
      // No login yet (e.g. account creation failed earlier) — create one now with a random password.
      const account = await createDriverAccount(req.tenantId, {
        full_name: driver.full_name, phone: driver.phone, email: driver.email, password: '',
      });
      await execute('UPDATE drivers SET user_id = ? WHERE id = ? AND tenant_id = ?', [account.userId, driver.id, req.tenantId]);
      userId = account.userId;
      username = account.username;
      password = account.password;
    }

    // Email the new credentials when the driver has a real address on file. The login's own
    // address (users.email) wins over the editable driver-profile email.
    const to = [driver.user_email, driver.email].find(e => typeof e === 'string' && e.includes('@') && !/@driver\.local$/i.test(e));
    let emailed = false;
    if (to) {
      try {
        const sent = await sendNotificationEmail({
          to,
          tenantId: req.tenantId,
          subject: 'Your Driver Login Has Been Reset',
          title: 'New Login Details',
          body: `
            <p>Hi <strong>${escHtml(driver.full_name)}</strong>,</p>
            <p>Your driver account password has been reset by your dispatcher. Use the credentials below to sign in to the Driver Portal:</p>
            <table style="width:100%;border-collapse:collapse;margin:16px 0;">
              <tr>
                <td style="padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px 0 0 0;font-weight:600;color:#374151;width:120px;">Username</td>
                <td style="padding:10px 14px;background:#fff;border:1px solid #e2e8f0;font-family:monospace;color:#1e293b;">${escHtml(username)}</td>
              </tr>
              <tr>
                <td style="padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:0 0 0 8px;font-weight:600;color:#374151;">Password</td>
                <td style="padding:10px 14px;background:#fff;border:1px solid #e2e8f0;font-family:monospace;color:#1e293b;">${escHtml(password)}</td>
              </tr>
            </table>
            <p style="color:#f97316;font-weight:600;">Your previous password no longer works. Please change this one after you sign in.</p>
          `,
          ctaText: 'Login to Driver Portal',
          ctaUrl: `${config.frontendUrl}/login`,
        });
        emailed = !!sent?.success;
      } catch (mailErr) {
        console.error('[Driver] Reset-credentials email error:', mailErr.message);
      }
    }

    logAudit({
      tenantId: req.tenantId, userId: req.user?.id, action: 'driver.credentials_reset',
      entityType: 'driver', entityId: driver.id, newValue: { username, emailed }, ip: req.ip,
    }).catch(() => {});

    return res.json({ success: true, username, password, emailed });
  } catch (err) {
    console.error('[Driver] Reset credentials error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to reset driver credentials' });
  }
});

// DELETE /api/drivers/:id
router.delete('/:id', staffOnly, async (req, res) => {
  try {
    // Soft delete: deactivates the driver and their login (records stay with the company)
    const result = await applyDriverActive(req, req.params.id, false);
    if (!result) return res.status(404).json({ success: false, message: 'Driver not found' });
    return res.json({ success: true, message: 'Driver deactivated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to deactivate driver' });
  }
});

// GET /api/drivers/:id/profile — the driver profile page (release 1.9b, D2; lib/driver-profile.js): 56 days per day,
// first try, areas, recent jobs, today, this week's pay and the papers, with the 1.9a facts. Reads only.
router.get('/:id/profile', staffOnly, async (req, res) => {
  try {
    return res.json({ success: true, data: await driverProfile(req.tenantId, req.params.id) });
  } catch (err) {
    if (err instanceof ProfileError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[drivers] profile error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the driver' });
  }
});

/* ── Driver profile › Jobs: the days picked, as a file (Nov 21 2026, lib/driver-jobs.js) ──
   GET  /api/drivers/:id/jobs/export?from&to&filter   a CSV, one row per job with its address and details
   POST /api/drivers/:id/jobs/pdf { from, to, filter, labels, lang }   the same as a printed sheet, a table per day
   filter: all | hand | collected | delivered | failed (the Jobs tab's chips). */
const jobsArgs = (src, req, limit) => ({
  tenantId: req.tenantId,
  driverId: parseInt(req.params.id, 10) || 0,
  from: src.from || null,
  to: src.to || null,
  filter: JOB_FILTER_KEYS.includes(src.filter) ? src.filter : 'all',
  limit,
});
// A printed sheet stays a sheet: past this many jobs the dashboard asks for narrower days (the CSV takes far more)
const JOBS_PDF_CAP = 2000;
const JOBS_CSV_CAP = 20000;
const jobsFail = (res, err, label) => {
  if (err instanceof DriverJobsError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[drivers] jobs ${label}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};

router.get('/:id/jobs/export', staffOnly, async (req, res) => {
  try {
    const data = await driverJobsData(jobsArgs(req.query, req, JOBS_CSV_CAP));
    const safe = (s) => String(s || '').replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').slice(0, 40);
    const span = data.from === data.to ? data.from : `${data.from}_${data.to}`;
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="driver-jobs-${safe(data.driver.full_name)}-${span}.csv"`);
    res.set('X-Export-Total', String(data.totals.jobs));
    res.set('X-Export-Capped', data.capped ? '1' : '0');
    res.set('Access-Control-Expose-Headers', 'X-Export-Total, X-Export-Capped, Content-Disposition');
    res.set('Cache-Control', 'no-store');
    return res.send(driverJobsCsv(data));
  } catch (err) { return jobsFail(res, err, 'csv'); }
});

router.post('/:id/jobs/pdf', staffOnly, async (req, res) => {
  try {
    const body = req.body || {};
    const data = await driverJobsData(jobsArgs(body, req, JOBS_PDF_CAP));
    const labels = body.labels && typeof body.labels === 'object' && !Array.isArray(body.labels) ? body.labels : {};
    const out = await buildDriverJobsPdf({ data, labels, lang: String(body.lang || 'en').slice(0, 5) });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="${out.name}"`);
    res.set('X-Export-Total', String(data.totals.jobs));
    res.set('X-Export-Capped', data.capped ? '1' : '0');
    res.set('Access-Control-Expose-Headers', 'X-Export-Total, X-Export-Capped, Content-Disposition');
    return res.send(out.buffer);
  } catch (err) { return jobsFail(res, err, 'pdf'); }
});

// GET /api/drivers/:id/ratings — every rating of a driver with its order: stars, tags, comment, who gave it (the customer
// from the tracking link, or the team), the average and count, the 30 day average and the star spread (release 1.9a)
router.get('/:id/ratings', staffOrOwnDriver, async (req, res) => {
  try {
    const [driver] = await query(
      'SELECT id, full_name, rating FROM drivers WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });
    await ensureRatingSchema().catch(() => {});
    let ratings;
    try {
      ratings = await query(
        `SELECT o.id as order_id, o.order_number, o.driver_rating as rating,
                o.review_comment as comment, o.review_tags as tags, o.rating_source as source, o.driver_rated_at as rated_at,
                o.recipient_name, o.delivered_at
         FROM orders o
         WHERE o.driver_id = ? AND o.driver_rating IS NOT NULL AND o.tenant_id = ?
         ORDER BY o.driver_rated_at DESC`,
        [req.params.id, req.tenantId]
      );
    } catch (_) { // the tags columns could not be made: the ratings without them
      ratings = await query(
        `SELECT o.id as order_id, o.order_number, o.driver_rating as rating, o.review_comment as comment,
                o.driver_rated_at as rated_at, o.recipient_name, o.delivered_at
         FROM orders o WHERE o.driver_id = ? AND o.driver_rating IS NOT NULL AND o.tenant_id = ?
         ORDER BY o.driver_rated_at DESC`, [req.params.id, req.tenantId]);
    }

    // Star distribution, the average of the rated orders (never the 5.00 a new driver starts with) and the last 30 days
    const distribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    const since = Date.now() - 30 * 86400000;
    let sum = 0, sum30 = 0, n30 = 0;
    for (const r of ratings) {
      distribution[r.rating] = (distribution[r.rating] || 0) + 1;
      sum += Number(r.rating);
      const at = r.rated_at ? new Date(String(r.rated_at).replace(' ', 'T') + (String(r.rated_at).includes('Z') ? '' : 'Z')).getTime() : 0;
      if (at >= since) { sum30 += Number(r.rating); n30 += 1; }
      r.tags = r.tags ? String(r.tags).split(',').filter(Boolean) : [];
      r.source = r.source || null;
    }
    const round2 = (x) => Math.round(x * 100) / 100;

    return res.json({
      success: true,
      driver: { id: driver.id, full_name: driver.full_name, rating: ratings.length ? round2(sum / ratings.length) : null },
      total_ratings: ratings.length,
      average: ratings.length ? round2(sum / ratings.length) : null,
      average_30d: n30 ? round2(sum30 / n30) : null,
      count_30d: n30,
      distribution,
      ratings,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch ratings' });
  }
});

export default router;
