import express from 'express';
import bcrypt from 'bcryptjs';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { getIO } from '../lib/socket.js';
import { sendNotificationEmail } from '../lib/email.js';
import { getUsageStats } from '../middleware/plan-gate.js';
import { config } from '../config.js';
import { detectZone } from '../lib/zone-detect.js';
import { validatePhone, validateStatus, VALID_DRIVER_STATUSES } from '../lib/driver-validation.js';

const router = express.Router();
router.use(authMiddleware);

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
router.get('/', async (req, res) => {
  try {
    const { status, zone_id, search, page = 1, limit = 50, sort, is_active } = req.query;
    const pg = parseInt(page, 10) || 1;
    const lim = Math.min(parseInt(limit, 10) || 50, 200); // hard cap 200
    const offset = (pg - 1) * lim;
    let where = 'WHERE d.tenant_id = ?';
    const params = [req.tenantId];

    if (status) { where += ' AND d.status = ?'; params.push(status); }
    if (zone_id) { where += ' AND d.zone_id = ?'; params.push(zone_id); }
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
              COALESCE(stats.active_orders, 0)    as active_orders,
              COALESCE(stats.total_orders, 0)     as total_orders,
              COALESCE(stats.delivered_orders, 0) as delivered_orders,
              COALESCE(stats.orders_today, 0)     as orders_today,
              COALESCE(stats.total_earned, 0)     as total_earned,
              dlp.last_ping
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       LEFT JOIN users u ON d.user_id = u.id
       LEFT JOIN (
         SELECT driver_id,
                SUM(status = 'in_transit')                                           AS active_orders,
                COUNT(*)                                                              AS total_orders,
                SUM(status = 'delivered')                                            AS delivered_orders,
                SUM(DATE(created_at) = CURDATE())                                    AS orders_today,
                SUM(CASE WHEN status = 'delivered' THEN delivery_fee ELSE 0 END)     AS total_earned
         FROM orders
         WHERE tenant_id = ? AND driver_id IS NOT NULL
         GROUP BY driver_id
       ) stats ON stats.driver_id = d.id
       LEFT JOIN (
         SELECT driver_id, MAX(recorded_at) as last_ping
         FROM driver_locations
         GROUP BY driver_id
       ) dlp ON dlp.driver_id = d.id
       ${where} ORDER BY ${orderBy} LIMIT ${lim} OFFSET ${offset}`,
      [req.tenantId, ...params]
    );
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

// GET /api/drivers/live-locations — all active drivers with latest GPS (for live map)
// P2 fix: optional ?bbox= viewport filter to avoid shipping all 500+ drivers each poll.
router.get('/live-locations', async (req, res) => {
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
       LEFT JOIN (
         SELECT driver_id, lat, lng, speed, heading, recorded_at
         FROM driver_locations
         WHERE id IN (SELECT MAX(id) FROM driver_locations GROUP BY driver_id)
       ) dl ON dl.driver_id = d.id
       LEFT JOIN (
         SELECT o.driver_id, o.id as order_id, o.order_number,
                o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
                o.recipient_lat, o.recipient_lng, o.recipient_name, o.recipient_address, o.status,
                o.is_multi_stop, o.total_stops, o.completed_stops, o.pickup_status
         FROM orders o
         WHERE o.status IN ('assigned','accepted','picked_up','in_transit')
           AND o.id = (SELECT MAX(o2.id) FROM orders o2 WHERE o2.driver_id = o.driver_id AND o2.status IN ('assigned','accepted','picked_up','in_transit'))
       ) ao ON ao.driver_id = d.id
       LEFT JOIN (
         SELECT os.order_id, os.lat as stop_lat, os.lng as stop_lng,
                os.contact_name, os.address, os.contact_phone,
                os.sequence_number, os.status as stop_status
         FROM order_stops os
         WHERE os.status IN ('pending','arrived')
           AND os.id = (SELECT MIN(os2.id) FROM order_stops os2 WHERE os2.order_id = os.order_id AND os2.status IN ('pending','arrived'))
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
router.get('/locations/live', async (req, res) => {
  try {
    const drivers = await query(
      `SELECT d.id, d.full_name, d.phone, d.vehicle_type, d.status, d.zone_id,
              z.name as zone_name,
              dl.lat as last_lat, dl.lng as last_lng, dl.speed, dl.heading, dl.recorded_at as last_ping,
              (SELECT order_number FROM orders o WHERE o.driver_id = d.id AND o.status IN ('assigned','accepted','picked_up','in_transit') ORDER BY o.created_at DESC LIMIT 1) as current_order
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       LEFT JOIN (
         SELECT driver_id, lat, lng, speed, heading, recorded_at
         FROM driver_locations
         WHERE id IN (SELECT MAX(id) FROM driver_locations GROUP BY driver_id)
       ) dl ON dl.driver_id = d.id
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
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status = 'in_transit') as active_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id) as total_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status = 'delivered') as delivered_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND DATE(o.created_at) = CURDATE()) as orders_today,
              (SELECT COALESCE(SUM(o.delivery_fee),0) FROM orders o WHERE o.driver_id = d.id AND o.status = 'delivered') as total_earned,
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
router.get('/:id', async (req, res) => {
  try {
    // P5 — hint to browsers/proxies that this is short-lived per-tenant data
    res.set('Cache-Control', 'private, max-age=30');
    const [driver] = await query(
      `SELECT d.*, z.name as zone_name,
              u.username as username,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status = 'in_transit') as active_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id) as total_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status = 'delivered') as delivered_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND DATE(o.created_at) = CURDATE()) as orders_today,
              (SELECT COALESCE(SUM(o.delivery_fee),0) FROM orders o WHERE o.driver_id = d.id AND o.status = 'delivered') as total_earned,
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

/* ── Helper: create a user account for a driver ── */
async function createDriverAccount(tenantId, { full_name, phone, email, password }) {
  // Generate username from name: lowercase, no spaces, + random suffix
  const base = full_name.toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 15);
  const suffix = Math.floor(1000 + Math.random() * 9000);
  const username = `${base}${suffix}`;
  // Store the driver's real email so they can log in with it.
  // Fall back to an internal-only address only if a UNIQUE constraint error occurs
  // (e.g. same email used across tenants on a shared users table).
  const preferredEmail = email || `${username}@driver.local`;
  // Use the password set by admin; fall back to auto-generated default only if empty
  const rawPassword = password && password.trim() ? password.trim() : `Driver@${suffix}`;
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
router.post('/', async (req, res) => {
  try {
    // Validate body shape FIRST so a 400 (bad request) takes precedence over a
    // 403 (plan limit) — clients shouldn't be told to "upgrade" when their
    // payload is malformed.
    const {
      full_name, phone, email, vehicle_type, vehicle_plate, vehicle_model,
      vehicle_color, zone_id, national_id, license_number, notes, joined_at, status
    } = req.body;
    if (!full_name || !phone) {
      return res.status(400).json({ success: false, message: 'Name and phone required' });
    }
    // B3 — strict E.164 phone validation
    const ph = validatePhone(phone);
    if (!ph.ok) return res.status(400).json({ success: false, message: ph.message });
    const normalizedPhone = ph.value;
    // Email format (if provided)
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }

    // D.2 — Check user limit before creating (drivers count as users)
    if (req.subscription && !req.subscription.bypass) {
      const tenantId = req.tenantId || req.user?.tenant_id;
      const usage = await getUsageStats(tenantId);
      const maxUsers = req.subscription.limits?.max_users || 5;
      if (usage.active_users >= maxUsers) {
        return res.status(403).json({
          success: false,
          upgrade_required: true,
          limit_type: 'max_users',
          current_usage: usage.active_users,
          limit: maxUsers,
          current_plan: req.subscription.plan,
          message: `User limit reached (${usage.active_users}/${maxUsers}). Drivers count as users. Upgrade your plan to add more.`,
        });
      }
    }

    const safeStatus = VALID_DRIVER_STATUSES.includes(status) ? status : 'offline';
    // B9 — duplicate phone check across ALL rows (not only active),
    // so soft-deleted drivers don't allow phone reuse without an explicit restore.
    const [dupCheck] = await query(
      'SELECT id, is_active FROM drivers WHERE tenant_id = ? AND phone = ? LIMIT 1', [req.tenantId, normalizedPhone]
    );
    if (dupCheck) {
      const msg = dupCheck.is_active
        ? 'A driver with this phone number already exists'
        : 'A previously deactivated driver has this phone number. Restore that record from the inactive list instead of creating a duplicate.';
      return res.status(409).json({ success: false, message: msg, existing_driver_id: dupCheck.id, is_active: !!dupCheck.is_active });
    }

    // 1. Auto-create a user account for the driver
    const { password } = req.body;
    let account = null;
    try {
      account = await createDriverAccount(req.tenantId, { full_name, phone, email, password });
    } catch (accErr) {
      console.error('[Driver] Failed to create user account:', accErr.message);
    }

    // 2. Create the driver record with user_id link
    const result = await execute(
      `INSERT INTO drivers (tenant_id, full_name, phone, email, vehicle_type, vehicle_plate,
        vehicle_model, vehicle_color, zone_id, national_id, license_number, notes, joined_at, status, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, full_name, normalizedPhone, email || null, vehicle_type || 'motorcycle',
       vehicle_plate || null, vehicle_model || null, vehicle_color || null,
       zone_id || null, national_id || null, license_number || null, notes || null, joined_at || null,
       safeStatus, account?.userId || null]
    );
    const [driver] = await query('SELECT * FROM drivers WHERE id = ?', [result.insertId]);

    // Send welcome email with credentials
    if (account && email) {
      const loginUrl = `${config.frontendUrl}/login`;
      sendNotificationEmail({
        to: email,
        tenantId: req.tenantId,
        subject: 'Your Driver Account is Ready',
        title: 'Welcome to the Team! 🚚',
        body: `
          <p>Hi <strong>${full_name}</strong>,</p>
          <p>Your driver account has been created. Use the credentials below to access the Driver Portal:</p>
          <table style="width:100%;border-collapse:collapse;margin:16px 0;">
            <tr>
              <td style="padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px 0 0 0;font-weight:600;color:#374151;width:120px;">Username</td>
              <td style="padding:10px 14px;background:#fff;border:1px solid #e2e8f0;font-family:monospace;color:#1e293b;">${account.username}</td>
            </tr>
            <tr>
              <td style="padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:0 0 0 8px;font-weight:600;color:#374151;">Password</td>
              <td style="padding:10px 14px;background:#fff;border:1px solid #e2e8f0;font-family:monospace;color:#1e293b;">${account.password}</td>
            </tr>
          </table>
          <p style="color:#f97316;font-weight:600;">&#9888; Please change your password after your first login.</p>
        `,
        ctaText: 'Login to Driver Portal',
        ctaUrl: loginUrl,
      }).catch(err => console.error('[Driver] Welcome email error:', err.message));
    }

    return res.status(201).json({
      success: true, data: driver,
      account: account ? { username: account.username, password: account.password, email: account.email, isDefault: account.isDefault } : null,
      message: account
        ? `Driver created! Credentials are in the account field (also emailed if address provided).`
        : 'Driver created (no account — create manually in Settings)',
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to create driver' });
  }
});

// PUT /api/drivers/:id
router.put('/:id', async (req, res) => {
  try {
    const {
      full_name, phone, email, vehicle_type, vehicle_plate, vehicle_model,
      vehicle_color, zone_id, status, national_id, license_number, notes, is_active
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
    await execute(
      `UPDATE drivers SET full_name=?, phone=?, email=?, vehicle_type=?, vehicle_plate=?,
       vehicle_model=?, vehicle_color=?, zone_id=?, status=?, national_id=?, license_number=?,
       notes=?, is_active=? WHERE id = ? AND tenant_id = ?`,
      [full_name, normalizedPhone, email || null, vehicle_type || 'motorcycle', vehicle_plate || null,
       vehicle_model || null, vehicle_color || null, zone_id || null, safeStatus,
       national_id || null, license_number || null, safeNotes,
       is_active !== undefined ? is_active : true, req.params.id, req.tenantId]
    );
    const [driver] = await query('SELECT * FROM drivers WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, data: driver });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update driver' });
  }
});

// PATCH /api/drivers/bulk-status — set status on multiple drivers in one call (F5)
// Body: { ids: [1,2,3], status: 'on_break', force: false }
router.patch('/bulk-status', async (req, res) => {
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
           AND status IN ('assigned','accepted','picked_up','in_transit')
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

// PATCH /api/drivers/:id/status
// B4 fix: whitelist status, prevent setting 'offline' while active orders exist
// (unless ?force=1 is passed by an explicit admin override).
router.patch('/:id/status', async (req, res) => {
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
        "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND tenant_id = ? AND status IN ('assigned','accepted','picked_up','in_transit')",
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

    // Auto-detect zone from GPS if driver has none assigned
    try {
      const [drv] = await query('SELECT zone_id FROM drivers WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
      if (drv && !drv.zone_id) {
        const zoneId = await detectZone(req.tenantId, parseFloat(lat), parseFloat(lng));
        if (zoneId) {
          await execute('UPDATE drivers SET zone_id = ? WHERE id = ?', [zoneId, req.params.id]);
        }
      }
    } catch (_) { /* zone detection not critical */ }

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
        "SELECT tracking_token FROM orders WHERE driver_id = ? AND tenant_id = ? AND status IN ('picked_up','in_transit')",
        [req.params.id, req.tenantId]
      );
      for (const o of activeOrders) {
        io.to(`track:${o.tracking_token}`).emit('driver:location', locationData);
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
        "SELECT tracking_token FROM orders WHERE driver_id = ? AND tenant_id = ? AND status IN ('picked_up','in_transit')",
        [req.params.id, req.tenantId]
      );
      for (const o of activeOrders) {
        io.to(`track:${o.tracking_token}`).emit('driver:location', locationData);
      }
    } catch (_) { /* socket not critical */ }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update location' });
  }
});

// GET /api/drivers/:id/location — latest location
router.get('/:id/location', async (req, res) => {
  try {
    const [loc] = await query(
      'SELECT * FROM driver_locations WHERE driver_id = ? ORDER BY recorded_at DESC LIMIT 1',
      [req.params.id]
    );
    return res.json({ success: true, data: loc || null });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to get location' });
  }
});

// GET /api/drivers/:id/location-history — GPS trail for a time range (for path replay)
// B7 fix: enforce tenant scoping so cross-tenant guess of driver_id can't leak GPS history.
// B11 fix: cap limit at 500 (was 2000) and support cursor-based pagination via ?cursor= (id).
router.get('/:id/location-history', async (req, res) => {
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
router.patch('/:id/toggle-active', async (req, res) => {
  try {
    const [driver] = await query(
      'SELECT id, is_active, full_name FROM drivers WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    const newState = driver.is_active ? 0 : 1;
    await execute(
      'UPDATE drivers SET is_active = ? WHERE id = ? AND tenant_id = ?',
      [newState, req.params.id, req.tenantId]
    );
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
router.post('/sync-accounts', async (req, res) => {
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

// DELETE /api/drivers/:id
router.delete('/:id', async (req, res) => {
  try {
    // Also deactivate the linked user account
    const [driver] = await query('SELECT user_id FROM drivers WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (driver?.user_id) {
      await execute('UPDATE users SET is_active = FALSE WHERE id = ?', [driver.user_id]);
    }
    await execute(
      'UPDATE drivers SET is_active = FALSE WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    return res.json({ success: true, message: 'Driver deactivated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to deactivate driver' });
  }
});

// GET /api/drivers/:id/ratings — get all ratings for a driver with order details
router.get('/:id/ratings', async (req, res) => {
  try {
    const [driver] = await query(
      'SELECT id, full_name, rating FROM drivers WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    const ratings = await query(
      `SELECT o.id as order_id, o.order_number, o.driver_rating as rating,
              o.review_comment as comment, o.driver_rated_at as rated_at,
              o.recipient_name, o.delivered_at
       FROM orders o
       WHERE o.driver_id = ? AND o.driver_rating IS NOT NULL AND o.tenant_id = ?
       ORDER BY o.driver_rated_at DESC`,
      [req.params.id, req.tenantId]
    );

    // Star distribution
    const distribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    for (const r of ratings) {
      distribution[r.rating] = (distribution[r.rating] || 0) + 1;
    }

    return res.json({
      success: true,
      driver: { id: driver.id, full_name: driver.full_name, rating: parseFloat(driver.rating) || 0 },
      total_ratings: ratings.length,
      distribution,
      ratings,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch ratings' });
  }
});

export default router;
