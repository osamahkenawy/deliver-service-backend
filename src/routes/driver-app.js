/**
 * ═══════════════════════════════════════════════════════════════════════
 *  DRIVER APP — Comprehensive Mobile API
 * ═══════════════════════════════════════════════════════════════════════
 *
 *  Mounted at: /api/driver-app
 *
 *  Sections:
 *    A. Auth & Profile
 *    B. Dashboard
 *    C. Assigned Orders / Routes
 *    D. Pickup Flow
 *    E. Delivery Stops
 *    F. Barcode Scanning
 *    G. Proof of Delivery (POD)
 *    H. COD Handling
 *    I. Stop Outcome Actions
 *    J. Route Progress
 *    K. Live Location Tracking
 *    L. Notifications & Communication
 *    M. Delivery History
 *    N. Driver Wallet / COD Summary
 *    O. Settings & Device
 *    P. Shift & Availability
 *
 *  Flow: Login → Dashboard → Route Card → Pickup → Scan → Deliver → COD → POD → Complete
 *  5-Tab Navigation: Dashboard | Routes | Scan | COD | Profile
 * ═══════════════════════════════════════════════════════════════════════
 */
import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import pool, { query, execute } from '../lib/database.js';
import { ensureDriverApplications } from '../lib/driver-applications.js';
import { authMiddleware } from '../middleware/auth.js';
import { issueSessionToken, revokeSession, revokeUserSessions } from '../lib/auth-sessions.js';
import { hasInternalNotesColumn } from '../lib/support-tickets.js';
import { loadSubscription } from '../middleware/plan-gate.js';
import { getFinancialConfig, computeDriverEarning } from '../lib/financial.js';
import { uploadToS3 } from '../lib/s3.js';
import { sendEmail, getTenantBranding } from '../lib/email.js';
import { passwordResetCodeEmail } from '../lib/email-templates.js';
import { haversineMeters } from '../lib/zone-detect.js';
import { getIO } from '../lib/socket.js';
import { createInAppNotification, notifyStatusChange } from '../lib/notify.js';
import { dispatchOrderWebhooks } from '../lib/webhook-dispatcher.js';
import { onOrderDelivered, onOrderReturned, onOrderFailed, onOrderPickedUp, onPickupFailed, postCodCollected } from '../lib/order-lifecycle.js';
import {
  splitOpenSql, myOpenPickupSql, canPickupSql, canPickupParams,
  isSplitOpen, canDoPickup, projectForDriver, pickupStep, afterDeliveryDriverChange,
} from '../lib/pickup-assignment.js';
import { logAudit } from '../lib/audit.js';
import { appStatusSql, ensureOutForDeliveryStatus } from '../lib/order-status.js';
import { codCashReady, codCashSql, readCollectedAmount, tellCashShort } from '../lib/cod-cash.js';
import { DOOR_METHODS, ensurePaidByColumn, ensurePaidProofColumn } from '../lib/driver-cash.js';
import { CASH_PAID_SQL } from '../lib/cash-limit.js';
import { atWarehouse, atWarehouseSql, warehouseColumnsReady } from '../lib/warehouses.js';
import { driverLoginLimiter, driverOtpLimiter, driverPasswordResetLimiter, authFailureIpLimiter } from '../lib/rate-limits.js';
import { verifyLoginPassword } from '../lib/passwords.js';
import { driverBlockedSql, driverDeactivatedBody, isBlocked } from '../lib/driver-access.js';
import { validatePassword } from '../lib/validation.js';
import jwt from 'jsonwebtoken';
import { config as authConfig } from '../config.js';
import { ensureSenderSchema } from '../lib/senders.js';

const router = express.Router();

/* ── Upload Setup ───────────────────────────────────────────── */
const UPLOADS_DIR = path.resolve('uploads');
const ensureDir = (dir) => { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); };
ensureDir(path.join(UPLOADS_DIR, 'proofs'));
ensureDir(path.join(UPLOADS_DIR, 'signatures'));
ensureDir(path.join(UPLOADS_DIR, 'stop-proofs'));
ensureDir(path.join(UPLOADS_DIR, 'drivers'));

const ALLOWED_IMAGE = /\.(jpg|jpeg|png|webp)$/i;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MB = 1024 * 1024;
function makeStorage(subfolder) {
  return multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, path.join(UPLOADS_DIR, subfolder)),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    },
  });
}
function makeUpload(subfolder, maxSizeMB = 5) {
  return multer({
    storage: makeStorage(subfolder),
    limits: { fileSize: maxSizeMB * MB },
    // S6 — check both extension AND mimetype to block disguised payloads.
    fileFilter: (_req, file, cb) => {
      if (!ALLOWED_IMAGE.test(file.originalname)) return cb(new Error('Only JPG, PNG, WEBP allowed'));
      if (file.mimetype && !ALLOWED_MIME.has(file.mimetype.toLowerCase())) {
        return cb(new Error('Only JPG, PNG, WEBP allowed'));
      }
      cb(null, true);
    },
  });
}
const proofUpload     = makeUpload('proofs', 10);
const signatureUpload = makeUpload('signatures', 5);
const stopProofUpload = makeUpload('stop-proofs', 10);
const avatarUpload    = makeUpload('drivers', 5);

/* ── Helper: check if S3 is configured ─────────────────────── */
const isS3Configured = () => !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);

/* ── Helper: ensure delivery_photos table exists ─────────── */
let deliveryPhotosTableReady = false;
async function ensureDeliveryPhotosTable() {
  if (deliveryPhotosTableReady) return;
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS delivery_photos (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id     INT NOT NULL,
        order_id      INT NOT NULL,
        stop_id       INT DEFAULT NULL,
        driver_id     INT NOT NULL,
        photo_url     VARCHAR(500) NOT NULL,
        photo_type    ENUM('proof_of_delivery','pickup_proof','damage','other') DEFAULT 'proof_of_delivery',
        caption       VARCHAR(255) DEFAULT NULL,
        lat           DECIMAL(10,7) DEFAULT NULL,
        lng           DECIMAL(10,7) DEFAULT NULL,
        uploaded_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_dp_tenant_order (tenant_id, order_id),
        INDEX idx_dp_stop (stop_id),
        INDEX idx_dp_driver (driver_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    // 'payment_proof' (driver app 2.0.3: a photo of a bank transfer or card receipt at the door) added to whatever list
    // the column has, so no value it holds is ever dropped
    const [col] = await query(
      `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'delivery_photos' AND COLUMN_NAME = 'photo_type'`
    );
    const type = String(col?.t || '');
    if (/^enum\(/i.test(type) && !type.includes("'payment_proof'")) {
      await execute(`ALTER TABLE delivery_photos MODIFY photo_type ${type.replace(/\)\s*$/, ",'payment_proof')")} DEFAULT 'proof_of_delivery'`);
      console.log('[DriverApp] delivery_photos.photo_type takes payment_proof');
    }
    deliveryPhotosTableReady = true;
  } catch (e) {
    // Table might already exist — that's fine
    if (e.code === 'ER_TABLE_EXISTS_ERROR' || e.errno === 1050) {
      deliveryPhotosTableReady = true;
    } else {
      console.error('[DriverApp] Failed to create delivery_photos table:', e.message);
    }
  }
}

/* Order-level delivery photos: what the delivery photo grid lists and the per-order photo limit counts.
   Pickup photos and per-package photos are also stored against the order with stop_id NULL; package
   photos are the rows the package endpoint captions "Package #<id>". */
const ORDER_DELIVERY_PHOTOS_WHERE =
  "stop_id IS NULL AND photo_type NOT IN ('pickup_proof', 'payment_proof') AND (caption IS NULL OR caption NOT REGEXP '^Package #[0-9]+$')";

/* ── Helper: save base64 signature (S3 with local fallback) ── */
async function saveBase64Signature(base64DataUrl, id) {
  if (!base64DataUrl || typeof base64DataUrl !== 'string') return null;
  // B13 — reject before decoding if the encoded string is suspiciously large
  // (raw base64 inflates ~33%, so 5MB image ≈ 6.7MB base64). Cap input length first.
  if (base64DataUrl.length > 8 * 1024 * 1024) {
    console.warn('[DriverApp] saveBase64Signature: payload too large, rejected');
    return null;
  }
  try {
    const base64Data = base64DataUrl.replace(/^data:image\/\w+;base64,/, '');
    const buf = Buffer.from(base64Data, 'base64');
    if (buf.length < 100) return null; // too small to be a valid image
    if (buf.length > 5 * 1024 * 1024) throw new Error('Signature too large (max 5MB)');
  const filename = `sig_${id}_${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`;

  // Try S3 first; fall back to local disk if credentials are missing
  if (isS3Configured()) {
    try {
      const { url } = await uploadToS3(buf, 'signatures', filename, 'image/png');
      return url;
    } catch (s3Err) {
      console.warn('[DriverApp] S3 signature upload failed, falling back to local:', s3Err.message);
    }
  }
  // Local fallback: save to uploads/signatures/
  const sigDir = path.join(UPLOADS_DIR, 'signatures');
  if (!fs.existsSync(sigDir)) fs.mkdirSync(sigDir, { recursive: true });
  const localPath = path.join(sigDir, filename);
  // B5/B13 — enforce max size on local fallback path too (defence in depth)
  if (buf.length > 5 * 1024 * 1024) {
    console.warn('[DriverApp] signature too large for local fallback');
    return null;
  }
  fs.writeFileSync(localPath, buf);
  return `/uploads/signatures/${filename}`;
  } catch (err) {
    console.error('[DriverApp] saveBase64Signature error:', err.message);
    return null;
  }
}

/* ── Helper: sanitize a media URL coming from the mobile client ──
   Accepts strings only. Returns null for empty / dangerous values.
   Allows: https://…, http://… (origin host), and /uploads/… relative paths.
   Rejects: javascript:, data:, file:, vbscript:, and anything else. */
function sanitizeMediaUrl(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Hard cap — URLs longer than 2KB are almost certainly junk or an attempted DoS
  if (trimmed.length > 2048) return null;
  // Relative path under /uploads/ (our local fallback storage)
  if (trimmed.startsWith('/uploads/') && !trimmed.includes('..')) return trimmed;
  // Absolute http(s) URL
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      // eslint-disable-next-line no-new
      new URL(trimmed);
      return trimmed;
    } catch {
      return null;
    }
  }
  return null;
}

/* ── Helper: resolve driver record from JWT user ────────────── */
async function getDriver(req) {
  const [driver] = await query(
    'SELECT * FROM drivers WHERE user_id = ? AND tenant_id = ?',
    [req.user.id, req.tenantId]
  );
  return driver || null;
}

/* ── Helper: move an order's packages along with the order ──
   Packages still in one of `fromStatuses` go to `toStatus`, each with a package_status_logs row.
   Any other status (delivered, failed, returned, cancelled, already further along) is left alone,
   so a repeat call is a no-op. Never throws: the order has already moved and must not fail here. */
const PACKAGE_CASCADE_STAMPS = {
  picked_up:  'picked_up_at = NOW()',
  in_transit: 'in_transit_at = NOW(), picked_up_at = COALESCE(picked_up_at, NOW())',
  out_for_delivery: 'in_transit_at = COALESCE(in_transit_at, NOW()), picked_up_at = COALESCE(picked_up_at, NOW())',
};
async function advanceOrderPackages(orderId, tenantId, fromStatuses, toStatus, { changedBy, note, lat, lng } = {}) {
  try {
    const inList = fromStatuses.map(() => '?').join(', ');
    const pkgs = await query(
      `SELECT id FROM packages WHERE order_id = ? AND tenant_id = ? AND status IN (${inList})`,
      [orderId, tenantId, ...fromStatuses]
    );
    let moved = 0;
    for (const pkg of pkgs) {
      // Status re-checked here so a package changed since the SELECT is not overwritten
      const result = await execute(
        `UPDATE packages SET status = ?, ${PACKAGE_CASCADE_STAMPS[toStatus]}
         WHERE id = ? AND tenant_id = ? AND status IN (${inList})`,
        [toStatus, pkg.id, tenantId, ...fromStatuses]
      );
      if (!result.affectedRows) continue;
      moved++;
      await execute(
        `INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note, lat, lng)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [pkg.id, orderId, tenantId, toStatus, changedBy || null, note || null, lat || null, lng || null]
      ).catch(e => console.error('[DriverApp] package status log error:', e.message));
    }
    return moved;
  } catch (err) {
    console.error(`[DriverApp] package cascade to ${toStatus} failed for order ${orderId}:`, err.message);
    return 0;
  }
}

/* One driver can collect an order and another deliver it (lib/pickup-assignment.js). The
   released app has no roles, so an order waiting for another driver's pickup is hidden from its
   delivery driver (SPLIT), the pickup driver's open pickups are listed as "accepted" (MY_PICKUP),
   and every pickup and delivery action checks whose part it is. */
const SPLIT = splitOpenSql('o');
const MY_PICKUP = myOpenPickupSql('o');   // takes the driver id
const CAN_PICKUP = canPickupSql('o');     // takes canPickupParams(driver id)
// The status the app is shown (rows are either this driver's deliveries or their open pickups):
// projectForDriver in SQL, for the app's status tabs and sort (Out for delivery reads as In transit,
// an order waiting in a warehouse as Picked up: lib/order-status.js appStatus)
const shownStatus = () => `(CASE WHEN ${SPLIT} THEN 'accepted' ELSE ${appStatusSql('o')} END)`;
// The real status, a pickup done for another driver's delivery as "accepted" (the location checks)
const WORK_STATUS = `(CASE WHEN ${SPLIT} THEN 'accepted' ELSE o.status END)`;
// The timeline in the app labels the steps it knows
const APP_LOG_STATUS = { out_for_delivery: 'in_transit', pickup_assigned: 'assigned', delivery_assigned: 'assigned' };
const appLog = (l) => (APP_LOG_STATUS[l.status] ? { ...l, status: APP_LOG_STATUS[l.status], real_status: l.status } : l);
// The parcel is with the driver on the way to the recipient (not waiting in a warehouse)
const onTheWay = (o) => o.status === 'picked_up' || o.status === 'out_for_delivery' || (o.status === 'in_transit' && !atWarehouse(o));
const OPEN_PICKUP_STEPS = "('none','pending_pickup','pickup_scheduled','en_route_to_pickup','driver_arrived')";

/** The order's pickup if this driver may act on it: { order } or { error: [httpStatus, body] } */
async function pickupFor(req, driver, columns = '') {
  const [order] = await query(
    `SELECT id, status, pickup_status, pickup_driver_id, pickup_driver_explicit, driver_id${columns ? ', ' + columns : ''}
     FROM orders WHERE id = ? AND tenant_id = ? AND (pickup_driver_id = ? OR driver_id = ?)`,
    [req.params.orderId, req.tenantId, driver.id, driver.id]
  );
  if (!order) return { error: [404, { success: false, message: 'Order not found or not assigned to you' }] };
  if (!canDoPickup(order, driver.id)) {
    return { error: [403, { success: false, code: 'NOT_YOUR_PICKUP', message: 'Another driver collects this order. You will be told when it is ready to deliver.' }] };
  }
  if (['delivered', 'failed', 'returned', 'cancelled'].includes(order.status)) {
    return { error: [409, { success: false, code: 'ORDER_CLOSED', order_status: order.status, message: `This order is ${order.status}, so there is nothing to collect` }] };
  }
  return { order };
}

/** Why this driver can't do a delivery step on the order yet: [httpStatus, body], or null when they can */
async function deliveryBlock(req, driver, orderId) {
  const [o] = await query(
    'SELECT id, status, pickup_status, pickup_driver_id, pickup_driver_explicit, driver_id FROM orders WHERE id = ? AND tenant_id = ?',
    [orderId, req.tenantId]
  );
  if (!o) return null;
  const mine = Number(o.driver_id) === Number(driver.id);
  if (mine && isSplitOpen(o)) {
    return [409, { success: false, code: 'WAITING_FOR_PICKUP', message: 'Another driver is collecting this order first. You will be told when it is ready to deliver.' }];
  }
  if (!mine && Number(o.pickup_driver_id) === Number(driver.id)) {
    return [403, {
      success: false, code: 'PICKUP_DRIVER_ONLY',
      message: isSplitOpen(o) ? 'You are collecting this order: open it and tap "Pick up from client".' : 'Another driver delivers this order.',
    }];
  }
  return null;
}

/* ╔═══════════════════════════════════════════════════════════════╗
   ║  A. AUTHENTICATION & PROFILE                                 ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * POST /api/driver-app/apply
 * Self-registration — driver submits an application.
 * No tenant required; super-admin assigns the company later.
 */
router.post('/apply', async (req, res) => {
  try {
    // One schema for driver_applications (lib/driver-applications.js, release 1.1 N8)
    await ensureDriverApplications();

    const { full_name, email, phone, password, vehicle_type, preferred_company, notes } = req.body;

    // Basic validation
    if (!full_name || !full_name.trim())
      return res.status(400).json({ success: false, message: 'Full name is required' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      return res.status(400).json({ success: false, message: 'A valid email is required' });
    const pw = validatePassword(password);
    if (!pw.ok)
      return res.status(400).json({ success: false, message: pw.message });

    // Check for duplicate email
    const [existing] = await query(
      'SELECT id FROM driver_applications WHERE email = ?', [email.trim().toLowerCase()]
    );
    if (existing)
      return res.status(409).json({ success: false, message: 'An application with this email already exists' });

    const password_hash = await bcrypt.hash(password, 12);

    await execute(
      `INSERT INTO driver_applications (full_name, email, phone, password_hash, vehicle_type, preferred_company, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        full_name.trim(),
        email.trim().toLowerCase(),
        phone ? phone.trim() : null,
        password_hash,
        vehicle_type ? vehicle_type.trim() : null,
        preferred_company ? preferred_company.trim() : null,
        notes ? notes.trim() : null,
      ]
    );

    return res.status(201).json({
      success: true,
      message: 'Application submitted successfully. Our team will review it and assign you to a company shortly.',
    });
  } catch (err) {
    console.error('[DriverApp] apply error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit application' });
  }
});

/**
 * POST /api/driver-app/login
 * Driver-only login (username, email, or phone)
 * B2/S1 — rate-limited to 5 failed attempts / 15 min per IP+username.
 */
router.post('/login', authFailureIpLimiter, driverLoginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username/email/phone and password are required' });
    }

    const users = await query(
      `SELECT u.id, u.tenant_id, u.username, u.email, u.password, u.full_name,
              u.role, u.is_active, u.avatar_url,
              t.name as tenant_name, t.slug as tenant_slug, t.status as tenant_status,
              t.logo_url as tenant_logo, t.logo_url_white as tenant_logo_white,
              d.id as driver_id,
              ${driverBlockedSql('u')} AS driver_blocked
       FROM users u
       LEFT JOIN tenants t ON u.tenant_id = t.id
       LEFT JOIN drivers d ON d.user_id = u.id
       WHERE u.role = 'driver'
         AND (u.username = ? OR u.email = ? OR d.phone = ? OR d.email = ?)`,
      [username, username, username, username]
    );

    const user = users[0];
    // Password first (dummy compare when no match) — account/subscription state is
    // only revealed once the caller has proven they know the password.
    const valid = await verifyLoginPassword(password, user?.password);
    if (!user || !valid) return res.status(401).json({ success: false, message: 'Invalid credentials' });

    if (isBlocked(user.driver_blocked)) return res.status(403).json(driverDeactivatedBody());
    if (!user.is_active) return res.status(403).json({ success: false, message: 'Account is inactive' });
    if (user.tenant_status === 'suspended') return res.status(403).json({ success: false, message: 'Account suspended. Your company account has been suspended. Please contact your administrator.' });

    // Check subscription status for trial expired / payment issues
    const [tenantSub] = await query(
      'SELECT status, trial_end, plan FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
      [user.tenant_id]
    );
    if (tenantSub) {
      if (tenantSub.status === 'trial_expired') {
        return res.status(403).json({
          success: false,
          subscription_blocked: true,
          message: 'Your company\'s free trial has expired. Please ask your administrator to upgrade the plan.',
        });
      }
      if (tenantSub.status === 'suspended') {
        return res.status(403).json({
          success: false,
          subscription_blocked: true,
          message: 'Your company\'s subscription is suspended due to a billing issue. Please contact your administrator.',
        });
      }
    }

    // The app's session, remembered (lib/auth-sessions.js): ends after 30 days without use, at logout or a new password
    const { token } = await issueSessionToken(user, { remember: true, client: 'app', req });
    await execute('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);

    // Load full driver profile
    const [driver] = await query(
      `SELECT d.*, z.name as zone_name FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       WHERE d.user_id = ? AND d.tenant_id = ?`,
      [user.id, user.tenant_id]
    );

    // B12 — only flip OFFLINE drivers to AVAILABLE on login.
    // Drivers who logged out as 'on_break' or 'busy' should stay in that state.
    if (driver && driver.status === 'offline') {
      await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [driver.id]);
      driver.status = 'available';
    }

    return res.json({
      success: true,
      token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        full_name: user.full_name,
        role: 'driver',
        tenant_id: user.tenant_id,
        avatar_url: user.avatar_url,
        tenant: {
          id: user.tenant_id,
          name: user.tenant_name,
          slug: user.tenant_slug,
          logo_url: user.tenant_logo,
          logo_url_white: user.tenant_logo_white,
        },
      },
      driver: driver ? {
        id: driver.id,
        full_name: driver.full_name,
        phone: driver.phone,
        email: driver.email,
        photo_url: driver.photo_url || driver.avatar_url,
        vehicle_type: driver.vehicle_type,
        vehicle_plate: driver.vehicle_plate,
        vehicle_model: driver.vehicle_model,
        vehicle_color: driver.vehicle_color,
        status: driver.status,
        rating: driver.rating,
        zone_id: driver.zone_id,
        zone_name: driver.zone_name,
        total_deliveries: driver.total_deliveries,
        national_id: driver.national_id,
        license_number: driver.license_number,
      } : null,
    });
  } catch (err) {
    console.error('[DriverApp] login error:', err);
    return res.status(500).json({ success: false, message: 'Login failed' });
  }
});

/* Wrong reset-code guesses per user (in memory, per process). After MAX_OTP_FAILURES the code is
 * cleared and the driver has to request a new one — bounds guessing across many IPs. */
const MAX_OTP_FAILURES = 5;
const otpFailures = new Map(); // userId -> { count, at }
function recordOtpFailure(userId) {
  const prev = otpFailures.get(userId);
  const count = (prev && Date.now() - prev.at < 60 * 60 * 1000 ? prev.count : 0) + 1;
  if (count >= MAX_OTP_FAILURES) { otpFailures.delete(userId); return true; }
  otpFailures.set(userId, { count, at: Date.now() });
  return false;
}

/**
 * POST /api/driver-app/forgot-password
 * Request password reset — sends OTP to driver's phone/email
 * B2/S1 — rate-limited to 6 OTP requests / 10 min per IP+identifier.
 */
router.post('/forgot-password', driverOtpLimiter, async (req, res) => {
  try {
    const { identifier } = req.body; // username, email, or phone
    if (!identifier) return res.status(400).json({ success: false, message: 'Email, phone, or username is required' });

    const users = await query(
      `SELECT u.id, u.email, u.username, u.full_name, d.phone
       FROM users u
       LEFT JOIN drivers d ON d.user_id = u.id
       WHERE u.role = 'driver'
         AND (u.username = ? OR u.email = ? OR d.phone = ? OR d.email = ?)`,
      [identifier, identifier, identifier, identifier]
    );

    if (!users.length) {
      // Don't reveal if user exists — always return success
      return res.json({ success: true, message: 'If the account exists, a reset code has been sent' });
    }

    const user = users[0];
    // Generate 6-digit OTP (CSPRNG)
    const otp = crypto.randomInt(100000, 1000000).toString();
    otpFailures.delete(user.id);

    // Answer before any per-account work (tenant settings, DB write, branding, email) so the
    // response time doesn't reveal whether the account exists. The code is stored and sent below.
    res.json({
      success: true,
      message: 'If the account exists, a reset code has been sent',
      // B14 — only echo OTP when explicitly enabled. Hides OTPs from logs/responses
      // even if NODE_ENV is misconfigured in a staging/prod environment.
      _dev_otp: process.env.LOG_OTP_SECRET === 'true' ? otp : undefined,
    });
    // B8 — OTP expiry is configurable per tenant via tenants.settings.otp_expiry_minutes (default 15)
    let otpMinutes = 15;
    try {
      const driverRows0 = await query('SELECT d.tenant_id FROM drivers d WHERE d.user_id = ?', [user.id]);
      const tid = driverRows0[0]?.tenant_id;
      if (tid) {
        const [trow] = await query('SELECT settings FROM tenants WHERE id = ?', [tid]);
        if (trow?.settings) {
          const s = typeof trow.settings === 'string' ? JSON.parse(trow.settings) : trow.settings;
          const m = parseInt(s?.otp_expiry_minutes, 10);
          if (m && m >= 1 && m <= 60) otpMinutes = m;
        }
      }
    } catch (_) { /* fall back to default */ }
    const expires = new Date(Date.now() + otpMinutes * 60 * 1000);

    await execute(
      'UPDATE users SET password_reset_token = ?, password_reset_expires = ? WHERE id = ?',
      [otp, expires, user.id]
    );

    // Send OTP via email
    const driverEmail = user.email;
    if (driverEmail) {
      // Get driver's tenant for branding
      const driverRows = await query(
        `SELECT d.tenant_id FROM drivers d WHERE d.user_id = ?`,
        [user.id]
      );
      const tenantId = driverRows[0]?.tenant_id || null;
      const branding = await getTenantBranding(tenantId);
      // Under the driver's company (email kit, Figma reset code 290:9)
      const resetMail = passwordResetCodeEmail({ name: user.full_name || user.username, code: otp, minutes: otpMinutes, branding });

      sendEmail({
        to: driverEmail,
        subject: resetMail.subject, // code stays out of the subject (lock-screen / inbox previews)
        html: resetMail.html,
        tenantId,
      }).then(result => {
        if (result.success) {
          console.log(`[DriverApp] Password reset OTP email sent to ${driverEmail}`);
        } else {
          console.error(`[DriverApp] Failed to send OTP email to ${driverEmail}:`, result.error);
        }
      }).catch(err => {
        console.error(`[DriverApp] Error sending OTP email:`, err.message);
      });
    } else {
      console.log(`[DriverApp] No email for driver ${user.username}, cannot send OTP`);
    }

    // Also log in dev mode
    if (process.env.LOG_OTP_SECRET === 'true') {
      console.log(`[DriverApp] Password reset OTP for ${user.username}: ${otp}`);
    }
  } catch (err) {
    console.error('[DriverApp] forgot-password error:', err);
    if (!res.headersSent) return res.status(500).json({ success: false, message: 'Failed to process request' });
  }
});

/**
 * POST /api/driver-app/reset-password
 * Reset password using OTP
 * B2/S1 — rate-limited to 10 attempts / 15 min per IP+identifier.
 */
router.post('/reset-password', authFailureIpLimiter, driverPasswordResetLimiter, async (req, res) => {
  try {
    const { identifier, otp, new_password } = req.body;
    if (!identifier || !otp || !new_password) {
      return res.status(400).json({ success: false, message: 'identifier, otp, and new_password are required' });
    }
    const pw = validatePassword(new_password);
    if (!pw.ok) return res.status(400).json({ success: false, message: pw.message });

    const users = await query(
      `SELECT u.id, u.password_reset_token, u.password_reset_expires
       FROM users u
       LEFT JOIN drivers d ON d.user_id = u.id
       WHERE u.role = 'driver'
         AND (u.username = ? OR u.email = ? OR d.phone = ? OR d.email = ?)`,
      [identifier, identifier, identifier, identifier]
    );

    // Same answer for an unknown account as for a wrong code, so this can't be used to find accounts
    if (!users.length) return res.status(400).json({ success: false, message: 'Invalid or expired reset code' });

    const user = users[0];
    if (!user.password_reset_token || user.password_reset_token !== otp) {
      // The rate limiters are per IP — also burn the code after a few wrong guesses on this account
      if (user.password_reset_token && recordOtpFailure(user.id)) {
        await execute('UPDATE users SET password_reset_token = NULL, password_reset_expires = NULL WHERE id = ?', [user.id]);
      }
      return res.status(400).json({ success: false, message: 'Invalid or expired reset code' });
    }
    if (new Date(user.password_reset_expires) < new Date()) {
      return res.status(400).json({ success: false, message: 'Reset code has expired' });
    }

    const hash = await bcrypt.hash(new_password, 12);
    await execute(
      'UPDATE users SET password = ?, password_reset_token = NULL, password_reset_expires = NULL WHERE id = ?',
      [hash, user.id]
    );
    otpFailures.delete(user.id);
    await revokeUserSessions(user.id); // a new password signs every device out

    return res.json({ success: true, message: 'Password reset successfully. Please login with your new password.' });
  } catch (err) {
    console.error('[DriverApp] reset-password error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reset password' });
  }
});

// ── All routes below require authentication ──────────────────
router.use(authMiddleware);

// authMiddleware already refuses a driver login whose driver profile was deactivated (401, code
// DRIVER_DEACTIVATED). A staff login linked to a deactivated driver profile is refused the driver
// app too, with 403 so the app shows why instead of signing a staff member out on every call.
router.use(async (req, res, next) => {
  if (req.user.role === 'driver') return next();
  try {
    const [row] = await query(
      'SELECT COUNT(*) AS n, COALESCE(SUM(is_active = 1), 0) AS active FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (Number(row?.n) > 0 && Number(row?.active) === 0) return res.status(403).json(driverDeactivatedBody());
  } catch (err) {
    console.error('[DriverApp] driver profile check failed:', err.message);
  }
  return next();
});

/* ── Account deletion (App Store guideline 5.1.1(v)) ───────────
   POST /api/driver-app/account/delete  { password }
   The driver re-enters their password. In one transaction their login is disabled for good and their
   own personal details are anonymised (drivers, users and their sign-up application). Tenant records
   stay: orders, earnings, COD, ratings, proof photos and GPS history are kept for the company under
   "Deleted driver #<id>" (owner decision 2026-10-22 — tenant data is never deleted). Company admins get
   an in-app notification. Registered before the subscription check so a driver whose company's plan
   has lapsed can still delete their account. */
const ACTIVE_DRIVER_ORDER_STATUSES = ['assigned', 'accepted', 'pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
let accountDeletionsTableReady = false;
async function ensureAccountDeletionsTable() {
  if (accountDeletionsTableReady) return;
  await execute(`
    CREATE TABLE IF NOT EXISTS driver_account_deletions (
      id             INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id      INT DEFAULT NULL,
      driver_id      INT DEFAULT NULL,
      user_id        INT NOT NULL,
      active_orders  INT NOT NULL DEFAULT 0,
      source         VARCHAR(30) NOT NULL DEFAULT 'driver_app',
      created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_dad_tenant (tenant_id, created_at),
      KEY idx_dad_driver (driver_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  accountDeletionsTableReady = true;
}

router.post('/account/delete', authFailureIpLimiter, async (req, res) => {
  if (req.user.role !== 'driver') {
    return res.status(403).json({ success: false, message: 'Only driver accounts can be deleted here' });
  }
  const { password } = req.body || {};
  if (!password || typeof password !== 'string') {
    return res.status(400).json({ success: false, code: 'password_required', message: 'Enter your password to confirm' });
  }

  let conn;
  try {
    // 400 rather than 401: the app treats any 401 as an expired session and signs the driver out
    const [user] = await query('SELECT id, email, password FROM users WHERE id = ?', [req.user.id]);
    if (!(await verifyLoginPassword(password, user?.password))) {
      return res.status(400).json({ success: false, code: 'invalid_password', message: 'Password is incorrect' });
    }

    await ensureAccountDeletionsTable(); // DDL commits implicitly, so it runs before the transaction
    const columnRows = await query(
      `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS col FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME IN ('users', 'drivers', 'driver_applications', 'driver_refresh_tokens', 'device_tokens')`
    );
    const columns = new Set(columnRows.map(r => r.col));
    // Only columns this database actually has, so an older schema doesn't fail the whole request
    const setExisting = (table, values) => {
      const keys = Object.keys(values).filter(k => columns.has(`${table}.${k}`));
      return { sql: keys.map(k => `${k} = ?`).join(', '), params: keys.map(k => values[k]) };
    };

    const driver = await getDriver(req);
    const label = `Deleted driver #${driver?.id ?? user.id}`;
    const emails = [...new Set([user.email, driver?.email].filter(Boolean).map(e => String(e).trim().toLowerCase()))];
    let activeOrders = 0;
    if (driver) {
      const [row] = await query(
        `SELECT COUNT(*) AS n FROM orders WHERE driver_id = ? AND tenant_id = ?
            AND status IN (${ACTIVE_DRIVER_ORDER_STATUSES.map(() => '?').join(', ')})`,
        [driver.id, req.tenantId, ...ACTIVE_DRIVER_ORDER_STATUSES]
      );
      activeOrders = Number(row?.n) || 0;
    }
    // A password nobody knows, so the row can't be signed into even if an admin re-activates it
    const lockedPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);

    conn = await pool.getConnection();
    await conn.beginTransaction();

    const u = setExisting('users', {
      full_name: label,
      username: `deleted-driver-${user.id}`,
      email: `deleted-driver-${user.id}@deleted.invalid`,
      phone: null,
      avatar_url: null,
      password: lockedPassword,
      is_active: 0,
      password_reset_token: null,
      password_reset_expires: null,
      email_verification_token: null,
      email_verification_expires: null,
    });
    await conn.query(`UPDATE users SET ${u.sql} WHERE id = ?`, [...u.params, user.id]);

    if (driver) {
      const d = setExisting('drivers', {
        full_name: label,
        phone: '',
        email: null,
        national_id: null,
        license_number: null,
        vehicle_plate: null,
        vehicle_model: null,
        vehicle_color: null,
        avatar_url: null,
        photo_url: null,
        phone_verified_at: null,
        status: 'offline',
        is_active: 0,
      });
      await conn.query(`UPDATE drivers SET ${d.sql} WHERE id = ? AND tenant_id = ?`, [...d.params, driver.id, req.tenantId]);
    }

    // The sign-up application (/apply) holds the same name, email and phone plus a password hash
    if (emails.length && columns.has('driver_applications.email')) {
      const a = setExisting('driver_applications', { full_name: 'Deleted applicant', phone: null, password_hash: '', notes: null });
      await conn.query(
        `UPDATE driver_applications SET ${a.sql}, email = CONCAT('deleted-application-', id, '@deleted.invalid')
          WHERE LOWER(email) IN (?)`,
        [...a.params, emails]
      );
    }

    if (columns.has('driver_refresh_tokens.user_id')) {
      await conn.query(
        'UPDATE driver_refresh_tokens SET revoked_at = NOW() WHERE (user_id = ? OR driver_id = ?) AND revoked_at IS NULL',
        [user.id, driver?.id ?? null]
      );
    }
    if (columns.has('device_tokens.user_id')) {
      await conn.query('DELETE FROM device_tokens WHERE user_id = ?', [user.id]);
    }

    await conn.query(
      'INSERT INTO driver_account_deletions (tenant_id, driver_id, user_id, active_orders) VALUES (?, ?, ?, ?)',
      [req.tenantId || null, driver?.id ?? null, user.id, activeOrders]
    );
    await conn.commit();

    // Nothing below may throw: the deletion is committed.
    // Avatar files are the driver's own photo; proof photos and signatures stay with the orders.
    for (const url of new Set([driver?.avatar_url, driver?.photo_url])) {
      if (typeof url === 'string' && url.startsWith('/uploads/drivers/')) {
        fs.promises.unlink(path.join(UPLOADS_DIR, 'drivers', path.basename(url))).catch(() => {});
      }
    }
    logAudit({
      tenantId: req.tenantId, userId: user.id, action: 'driver.account_deleted', entityType: 'driver',
      entityId: driver?.id, newValue: { source: 'driver_app', active_orders: activeOrders },
    });
    const admins = await query(
      "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher') AND is_active = 1",
      [req.tenantId]
    ).catch(() => []);
    const name = driver?.full_name || req.user.full_name || 'A driver';
    const body = `${name} (driver #${driver?.id ?? '-'}) deleted their account in the driver app. `
      + `Their personal details were removed; their orders, earnings and COD records are kept under "${label}".`
      + (activeOrders
        ? ` ${activeOrders} active order${activeOrders === 1 ? ' is' : 's are'} still assigned to them and need${activeOrders === 1 ? 's' : ''} reassigning.`
        : '');
    for (const admin of admins) {
      createInAppNotification({
        tenantId: req.tenantId, userId: admin.id, title: 'A driver deleted their account',
        body, type: 'warning', icon: '⚠️', link: '/drivers',
      });
    }
    console.log(`[DriverApp] account deleted: user ${user.id}, driver ${driver?.id ?? '-'}, tenant ${req.tenantId}, active orders ${activeOrders}`);

    return res.json({ success: true, message: 'Your account has been deleted' });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('[DriverApp] account delete error:', err);
    return res.status(500).json({ success: false, message: 'Could not delete the account. Nothing was changed.' });
  } finally {
    if (conn) conn.release();
  }
});

// ── Load subscription/plan features (photo limits, etc.) ─────
router.use(loadSubscription);

// ── Subscription enforcement for driver app (Scenario 9) ─────
router.use(async (req, res, next) => {
  try {
    const tenantId = req.tenantId;
    if (!tenantId) return next(); // no tenant context

    const [sub] = await query(
      'SELECT status, plan FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
      [tenantId]
    );

    if (sub && (sub.status === 'trial_expired' || sub.status === 'suspended')) {
      return res.status(403).json({
        success: false,
        subscription_blocked: true,
        message: sub.status === 'trial_expired'
          ? 'Your company\'s free trial has expired. The driver app is temporarily unavailable. Please ask your administrator to upgrade.'
          : 'Your company\'s subscription is suspended. The driver app is temporarily unavailable. Please contact your administrator.',
      });
    }
    next();
  } catch (err) {
    console.error('[DriverApp] Subscription check error:', err.message);
    next(); // don't block on errors
  }
});

/**
 * GET /api/driver-app/profile
 * Get driver profile with stats
 */
router.get('/profile', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [stats] = await query(
      `SELECT
         COUNT(*) as total_orders,
         SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
         SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) as returned,
         SUM(CASE WHEN status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') THEN 1 ELSE 0 END) as active,
         0 as total_earned,
         0 as earned_today
       FROM orders WHERE driver_id = ? AND tenant_id = ?`,
      [driver.id, req.tenantId]
    );
    // Earned = the driver's pay entries (driver_earnings), never the customer's delivery fee (release 1.0, Q9)
    try {
      const [pay] = await query(
        `SELECT COALESCE(SUM(CASE WHEN status <> 'cancelled' THEN net_amount ELSE 0 END), 0) AS total,
                COALESCE(SUM(CASE WHEN status <> 'cancelled' AND DATE(created_at) = CURDATE() THEN net_amount ELSE 0 END), 0) AS today
           FROM driver_earnings WHERE driver_id = ? AND tenant_id = ?`,
        [driver.id, req.tenantId]
      );
      if (stats && pay) { stats.total_earned = Number(pay.total) || 0; stats.earned_today = Number(pay.today) || 0; }
    } catch (_) { /* no earnings table yet: stays 0 */ }

    const [zone] = driver.zone_id
      ? await query('SELECT id, name, city FROM zones WHERE id = ?', [driver.zone_id])
      : [null];

    return res.json({
      success: true,
      data: {
        id: driver.id,
        user_id: driver.user_id,
        full_name: driver.full_name,
        phone: driver.phone,
        email: driver.email,
        photo_url: driver.photo_url || driver.avatar_url,
        vehicle_type: driver.vehicle_type,
        vehicle_plate: driver.vehicle_plate,
        vehicle_model: driver.vehicle_model,
        vehicle_color: driver.vehicle_color,
        national_id: driver.national_id,
        license_number: driver.license_number,
        status: driver.status,
        is_active: driver.is_active,
        rating: driver.rating,
        zone: zone || null,
        stats,
        joined_at: driver.joined_at,
        created_at: driver.created_at,
      },
    });
  } catch (err) {
    console.error('[DriverApp] profile error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load profile' });
  }
});

/**
 * PUT /api/driver-app/profile
 * Update driver profile (vehicle info, avatar)
 */
router.put('/profile', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { full_name, vehicle_type, vehicle_plate, vehicle_model, vehicle_color, phone, email } = req.body;

    const updates = [];
    const params = [];
    if (full_name)     { updates.push('full_name = ?');     params.push(full_name); }
    if (vehicle_type)  { updates.push('vehicle_type = ?');  params.push(vehicle_type); }
    if (vehicle_plate) { updates.push('vehicle_plate = ?'); params.push(vehicle_plate); }
    if (vehicle_model) { updates.push('vehicle_model = ?'); params.push(vehicle_model); }
    if (vehicle_color) { updates.push('vehicle_color = ?'); params.push(vehicle_color); }
    if (phone)         { updates.push('phone = ?');         params.push(phone); }
    if (email)         { updates.push('email = ?');         params.push(email); }

    if (updates.length) {
      params.push(driver.id, req.tenantId);
      await execute(`UPDATE drivers SET ${updates.join(', ')} WHERE id = ? AND tenant_id = ?`, params);
    }

    return res.json({ success: true, message: 'Profile updated' });
  } catch (err) {
    console.error('[DriverApp] update profile error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update profile' });
  }
});

/**
 * POST /api/driver-app/profile/avatar
 * Upload/update driver avatar photo
 */
router.post('/profile/avatar', avatarUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const url = `/uploads/drivers/${req.file.filename}`;
    // Update both columns if photo_url exists, fall back to avatar_url only
    try {
      await execute('UPDATE drivers SET photo_url = ?, avatar_url = ? WHERE id = ? AND tenant_id = ?',
        [url, url, driver.id, req.tenantId]);
    } catch (_colErr) {
      await execute('UPDATE drivers SET avatar_url = ? WHERE id = ? AND tenant_id = ?',
        [url, driver.id, req.tenantId]);
    }

    return res.json({ success: true, url, message: 'Avatar updated' });
  } catch (err) {
    console.error('[DriverApp] avatar upload error:', err);
    return res.status(500).json({ success: false, message: 'Avatar upload failed' });
  }
});

/**
 * POST /api/driver-app/change-password
 */
router.post('/change-password', async (req, res) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
      return res.status(400).json({ success: false, message: 'current_password and new_password required' });
    }
    const pw = validatePassword(new_password);
    if (!pw.ok) return res.status(400).json({ success: false, message: pw.message });

    const [user] = await query('SELECT password FROM users WHERE id = ?', [req.user.id]);
    const valid = await bcrypt.compare(current_password, user.password);
    if (!valid) return res.status(401).json({ success: false, message: 'Current password is incorrect' });

    const hashed = await bcrypt.hash(new_password, 12);
    await execute('UPDATE users SET password = ? WHERE id = ?', [hashed, req.user.id]);
    await revokeUserSessions(req.user.id, { keepSid: req.sessionId }); // other devices sign in again

    return res.json({ success: true, message: 'Password changed successfully' });
  } catch (err) {
    console.error('[DriverApp] change-password error:', err);
    return res.status(500).json({ success: false, message: 'Failed to change password' });
  }
});

/**
 * GET /api/driver-app/ratings
 * Full ratings data for the driver's Ratings screen
 */
router.get('/ratings', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    // Star distribution (GROUP BY)
    const distRows = await query(
      `SELECT driver_rating AS stars, COUNT(*) AS count
       FROM orders
       WHERE driver_id = ? AND tenant_id = ? AND driver_rating IS NOT NULL
       GROUP BY driver_rating`,
      [driver.id, req.tenantId]
    );
    const distribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let totalRatings = 0;
    for (const row of distRows) {
      distribution[row.stars] = row.count;
      totalRatings += row.count;
    }

    // Performance stats (delivered count + on-time rate)
    const [perf] = await query(
      `SELECT
         COUNT(*) AS total_orders,
         SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
         SUM(CASE WHEN status = 'delivered' AND TIMESTAMPDIFF(HOUR, created_at, delivered_at) <= 8 THEN 1 ELSE 0 END) AS on_time
       FROM orders
       WHERE driver_id = ? AND tenant_id = ?`,
      [driver.id, req.tenantId]
    );
    const delivered = parseInt(perf?.delivered) || 0;
    const onTime = parseInt(perf?.on_time) || 0;
    const onTimeRate = delivered > 0 ? Math.round((onTime / delivered) * 100 * 10) / 10 : 0;

    // Positive rating percentage (4-5 stars out of total ratings)
    const positiveCount = (distribution[5] || 0) + (distribution[4] || 0);
    const positiveRate = totalRatings > 0 ? Math.round((positiveCount / totalRatings) * 100 * 10) / 10 : 0;

    // Recent reviews (latest 50 rated orders)
    const reviews = await query(
      `SELECT o.id, o.order_number, o.driver_rating AS rating, o.review_comment AS comment,
              o.recipient_name AS customer_name, o.driver_rated_at AS created_at
       FROM orders o
       WHERE o.driver_id = ? AND o.tenant_id = ? AND o.driver_rating IS NOT NULL
       ORDER BY o.driver_rated_at DESC
       LIMIT 50`,
      [driver.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        rating: parseFloat(driver.rating) || 0,
        total_ratings: totalRatings,
        distribution,
        stats: {
          total_orders: parseInt(perf?.total_orders) || 0,
          delivered,
          on_time_rate: onTimeRate,
          positive_rate: positiveRate,
        },
        reviews,
      },
    });
  } catch (err) {
    console.error('[DriverApp] ratings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load ratings' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  B. DASHBOARD                                                ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/dashboard
 * Full dashboard data for the driver's home screen
 */
router.get('/dashboard', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    // Today's stats
    const [today] = await query(
      `SELECT
         COUNT(CASE WHEN status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') THEN 1 END) as active_orders,
         COUNT(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN 1 END) as delivered_today,
         COUNT(CASE WHEN status = 'failed' AND DATE(failed_at) = CURDATE() THEN 1 END) as failed_today,
         COUNT(CASE WHEN status = 'returned' AND DATE(returned_at) = CURDATE() THEN 1 END) as returned_today,
         COUNT(CASE WHEN DATE(created_at) = CURDATE() AND status NOT IN ('cancelled') THEN 1 END) as assigned_today,
         0 as earned_today,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN ${codCashSql('o')} ELSE 0 END), 0) as cod_collected_today,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') THEN cod_amount ELSE 0 END), 0) as cod_pending
       FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ? AND NOT ${SPLIT}`,
      [driver.id, req.tenantId]
    );
    // Pickups this driver does for other drivers' deliveries are active work too
    const [pickupWork] = await query(`SELECT COUNT(*) AS n FROM orders o WHERE o.tenant_id = ? AND ${MY_PICKUP}`, [req.tenantId, driver.id]);
    today.active_orders = Number(today.active_orders || 0) + Number(pickupWork?.n || 0);

    // Earned today: the earnings recorded for the driver today (release 2.1f-a, D116: never one worked out here),
    // cancelled ones left out, fines counted against
    try {
      const [earnRow] = await query(
        `SELECT COALESCE(SUM(CASE WHEN COALESCE(earning_type, 'delivery') = 'penalty' THEN -ABS(net_amount) ELSE net_amount END), 0) as total
         FROM driver_earnings WHERE driver_id = ? AND tenant_id = ? AND status <> 'cancelled' AND DATE(created_at) = CURDATE()`,
        [driver.id, req.tenantId]
      );
      today.earned_today = Math.round((parseFloat(earnRow?.total) || 0) * 100) / 100;
    } catch (_) {}

    // Pending pickup count
    const [pickups] = await query(
      `SELECT COUNT(*) as pending_pickups
       FROM orders o WHERE o.tenant_id = ? AND ${CAN_PICKUP}
         AND o.pickup_status IN ${OPEN_PICKUP_STEPS}
         AND o.status IN ('pending','confirmed','assigned','accepted','pickup_assigned')`,
      [req.tenantId, ...canPickupParams(driver.id)]
    );

    // Next pending stop (for "Navigate to next" button)
    const nextStops = await query(
      `SELECT os.id, os.address, os.contact_name, os.lat, os.lng, os.cod_amount,
              o.order_number, o.tracking_token
       FROM order_stops os
       JOIN orders o ON o.id = os.order_id
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND os.status = 'pending'
         AND o.status IN ('picked_up','in_transit','delivery_assigned','out_for_delivery')
       ORDER BY os.sequence_number ASC
       LIMIT 3`,
      [driver.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        driver: {
          id: driver.id,
          full_name: driver.full_name,
          status: driver.status,
          rating: driver.rating,
          photo_url: driver.photo_url || driver.avatar_url,
          vehicle_type: driver.vehicle_type,
        },
        today: {
          ...today,
          pending_pickups: pickups.pending_pickups,
          stops_remaining: nextStops.length,
        },
        next_stops: nextStops,
      },
    });
  } catch (err) {
    console.error('[DriverApp] dashboard error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load dashboard' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  C. ASSIGNED ORDERS / ROUTES                                 ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * POST /api/driver-app/orders/:id/accept
 * Accept an assigned order
 */
router.post('/orders/:id/accept', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const blocked = await deliveryBlock(req, driver, req.params.id);
    if (blocked) return res.status(blocked[0]).json(blocked[1]);

    const [order] = await query(
      'SELECT * FROM orders WHERE id = ? AND driver_id = ? AND tenant_id = ?',
      [req.params.id, driver.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found or not assigned to you' });
    if (order.status !== 'assigned') {
      return res.status(400).json({ success: false, message: `Cannot accept order in '${order.status}' status` });
    }

    await execute(
      `UPDATE orders SET status = 'accepted', accepted_at = NOW() WHERE id = ?`,
      [order.id]
    );

    // Mark driver as busy now that they explicitly accepted
    await execute(
      "UPDATE drivers SET status = 'busy' WHERE id = ? AND status = 'available'",
      [driver.id]
    );

    // Log status
    await execute(
      `INSERT INTO order_status_logs (order_id, status, changed_by, note)
       VALUES (?, 'accepted', ?, 'Driver accepted order')`,
      [order.id, req.user.id]
    );
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'accepted' });

    return res.json({ success: true, message: 'Order accepted', order_id: order.id });
  } catch (err) {
    console.error('[DriverApp] accept order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to accept order' });
  }
});

/**
 * POST /api/driver-app/orders/:id/reject
 * Reject an assigned order — returns it to dispatch pool
 */
router.post('/orders/:id/reject', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { reason } = req.body;
    if (!reason) return res.status(400).json({ success: false, message: 'Rejection reason is required' });

    const [order] = await query(
      'SELECT * FROM orders WHERE id = ? AND driver_id = ? AND tenant_id = ?',
      [req.params.id, driver.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found or not assigned to you' });
    if (!['assigned', 'accepted'].includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot reject order in '${order.status}' status` });
    }

    // Un-assign driver, set back to pending
    await execute(
      `UPDATE orders SET driver_id = NULL, status = 'pending' WHERE id = ?`,
      [order.id]
    );
    await afterDeliveryDriverChange({ tenantId: req.tenantId, orderId: order.id, oldDriverId: driver.id, newDriverId: null });

    // Release driver back to available if they have no other active orders
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')",
      [driver.id]
    );
    if (!activeCount?.cnt || activeCount.cnt === 0) {
      await execute("UPDATE drivers SET status = 'available' WHERE id = ? AND status = 'busy'", [driver.id]);
    }

    // Log rejection
    await execute(
      `INSERT INTO order_status_logs (order_id, status, changed_by, note)
       VALUES (?, 'pending', ?, ?)`,
      [order.id, req.user.id, `Driver rejected: ${reason}`]
    );
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'pending' });

    return res.json({ success: true, message: 'Order rejected and returned to dispatch pool', order_id: order.id });
  } catch (err) {
    console.error('[DriverApp] reject order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reject order' });
  }
});

/**
 * GET /api/driver-app/orders
 * All orders assigned to this driver (filterable by status)
 */
router.get('/orders', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { status, date, page = 1, limit = 50, search, sort, payment_method, has_cod, priority, order_type } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    // The orders this driver delivers (not those still waiting for another driver's pickup) and
    // the pickups they do for other drivers, shown as "accepted"
    let where = `o.tenant_id = ? AND ((o.driver_id = ? AND NOT ${SPLIT}) OR ${MY_PICKUP})`;
    const params = [req.tenantId, driver.id, driver.id];

    if (status) {
      if (status === 'active') {
        where += ` AND ${shownStatus()} IN ('assigned','accepted','picked_up','in_transit')`;
      } else if (status === 'completed') {
        where += ` AND ${shownStatus()} IN ('delivered','returned')`;
      } else {
        where += ` AND ${shownStatus()} = ?`;
        params.push(status);
      }
    }
    if (date) {
      where += ' AND DATE(o.created_at) = ?';
      params.push(date);
    }

    // Search by order number, customer name, phone, address, area
    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      where += ` AND (o.order_number LIKE ? OR o.tracking_token LIKE ? OR o.recipient_name LIKE ? OR o.recipient_phone LIKE ? OR o.recipient_address LIKE ? OR o.recipient_area LIKE ? OR o.sender_name LIKE ?)`;
      params.push(term, term, term, term, term, term, term);
    }

    // Filter by payment method
    if (payment_method) {
      where += ' AND o.payment_method = ?';
      params.push(payment_method);
    }

    // Filter COD orders only
    if (has_cod === 'true') {
      where += ' AND o.cod_amount > 0';
    }

    // Filter by priority
    if (priority) {
      where += ' AND o.priority = ?';
      params.push(priority);
    }

    // Filter by order type
    if (order_type) {
      where += ' AND o.order_type = ?';
      params.push(order_type);
    }

    // Determine sort order
    let orderBy;
    switch (sort) {
      case 'oldest':
        orderBy = 'o.created_at ASC';
        break;
      case 'newest':
        orderBy = 'o.created_at DESC';
        break;
      case 'cod_amount':
        orderBy = 'o.cod_amount DESC, o.created_at DESC';
        break;
      case 'distance':
        orderBy = 'o.calculated_distance_km ASC, o.created_at DESC';
        break;
      case 'delivery_fee':
        orderBy = 'o.delivery_fee DESC, o.created_at DESC';
        break;
      default:
        // Default: status priority then newest
        orderBy = `CASE ${shownStatus()}
           WHEN 'in_transit' THEN 1
           WHEN 'picked_up' THEN 2
           WHEN 'accepted' THEN 3
           WHEN 'assigned' THEN 4
           ELSE 5
         END, o.created_at DESC`;
        break;
    }

    // A person sender's columns, for the order total (lib/pickup-assignment.js projectForDriver); NULL when they
    // could not be made, so the list never fails over them
    let senderCols = 'o.sender_type, o.item_price, o.fee_payer';
    try { await ensureSenderSchema(); } catch { senderCols = 'NULL AS sender_type, NULL AS item_price, NULL AS fee_payer'; }

    const orders = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.recipient_name, o.recipient_phone, o.recipient_address,
              o.recipient_area, o.recipient_emirate, o.recipient_lat, o.recipient_lng,
              o.pickup_status, o.pickup_scheduled_at, o.pickup_confirmed_at,
              o.driver_id, o.pickup_driver_id, o.pickup_driver_explicit,
              ${warehouseColumnsReady() ? 'o.warehouse_id' : 'NULL AS warehouse_id'},
              o.order_type, o.category, o.payment_method, o.cod_amount, o.delivery_fee,
              o.discount, o.vat_amount, ${senderCols},
              o.weight_kg, o.description, o.special_instructions,
              o.is_multi_stop, o.total_stops, o.completed_stops, o.total_packages,
              o.signature_url, o.proof_of_delivery_url,
              o.calculated_distance_km, o.priority, o.estimated_delivery_at,
              o.created_at, o.picked_up_at, o.delivered_at, o.failed_at,
              DATE_ADD(COALESCE(oa.assigned_at, osl.created_at, o.created_at), INTERVAL 4 HOUR) AS assigned_at,
              c.full_name AS client_name, c.phone AS client_phone,
              z.name AS zone_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.driver_id = o.driver_id AND oa.is_current = TRUE
       LEFT JOIN (
         SELECT order_id, MIN(created_at) AS created_at 
         FROM order_status_logs 
         WHERE status = 'assigned' 
         GROUP BY order_id
       ) osl ON osl.order_id = o.id
       WHERE ${where}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM orders o WHERE ${where}`, params
    );

    return res.json({ success: true, data: orders.map(o => projectForDriver(o, driver.id)), pagination: { page: parseInt(page), limit: parseInt(limit), total } });
  } catch (err) {
    console.error('[DriverApp] orders error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load orders' });
  }
});

/**
 * GET /api/driver-app/orders/:id
 * Full order detail with packages, stops, status logs
 */
router.get('/orders/:id', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [order] = await query(
      `SELECT o.*, c.full_name AS client_name, c.phone AS client_phone,
              z.name AS zone_name,
              DATE_ADD(COALESCE(oa.assigned_at, osl.assigned_log_time, o.created_at), INTERVAL 4 HOUR) AS assigned_at
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.driver_id = o.driver_id AND oa.is_current = TRUE
       LEFT JOIN (
         SELECT order_id, MIN(created_at) AS assigned_log_time 
         FROM order_status_logs 
         WHERE status = 'assigned'
         GROUP BY order_id
       ) osl ON osl.order_id = o.id
       WHERE o.id = ? AND o.tenant_id = ? AND (o.driver_id = ? OR o.pickup_driver_id = ?)`,
      [req.params.id, req.tenantId, driver.id, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Packages
    const packages = await query(
      'SELECT id, barcode, tracking_number, sequence, recipient_name, recipient_phone, address, area, emirate, status, cod_amount, cod_collected, payment_method, weight_kg, category, description FROM packages WHERE order_id = ? AND tenant_id = ?',
      [order.id, req.tenantId]
    );

    // Stops (multi-stop)
    const stops = await query(
      'SELECT * FROM order_stops WHERE order_id = ? AND tenant_id = ? ORDER BY sequence_number ASC',
      [order.id, req.tenantId]
    );

    // Status logs
    const statusLogs = await query(
      `SELECT sl.*, u.full_name AS changed_by_name
       FROM order_status_logs sl
       LEFT JOIN users u ON sl.changed_by = u.id
       WHERE sl.order_id = ? ORDER BY sl.created_at ASC`,
      [order.id]
    );

    // Driver app 2.0.0 to 2.0.3 match a scanned code only against a package's barcode and tracking number, so a shop's
    // own label (orders.reference_id, Velora Nov 23 2026) never checked the package and a required scan blocked the stop.
    // For a one package order those apps get the shop's number as that package's tracking number: they show the barcode,
    // and the tracking number is only a second code their scanner takes. 2.0.4 matches the order's own codes itself.
    const appVersion = /^2\.0\.(\d+)$/.exec(String(req.get('X-App-Version') || '').trim());
    const shopRef = order.reference_id == null ? '' : String(order.reference_id).trim();
    if (appVersion && Number(appVersion[1]) <= 3 && shopRef && packages.length === 1 && packages[0].barcode && packages[0].barcode !== shopRef) {
      packages[0] = { ...packages[0], tracking_number: shopRef };
    }

    return res.json({
      success: true,
      data: {
        ...projectForDriver(order, driver.id),
        packages,
        stops,
        status_logs: statusLogs.map(appLog),
      },
    });
  } catch (err) {
    console.error('[DriverApp] order detail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load order' });
  }
});

/**
 * GET /api/driver-app/route
 * Today's delivery route — all pending stops across all active orders, sorted by sequence
 */
router.get('/route', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    // Pending pickups — fallback to tenant company location if sender coords missing
    const pickups = await query(
      `SELECT o.id as order_id, o.order_number, o.tracking_token,
              o.sender_name as contact_name, o.sender_phone as contact_phone,
              COALESCE(o.sender_address, CONCAT_WS(', ', t.address, t.city, t.country)) as address,
              COALESCE(o.sender_lat, t.company_lat) as lat,
              COALESCE(o.sender_lng, t.company_lng) as lng,
              o.pickup_status, o.pickup_scheduled_at,
              o.total_packages, o.cod_amount, o.payment_method,
              'pickup' as stop_type
       FROM orders o
       LEFT JOIN tenants t ON t.id = o.tenant_id
       WHERE o.tenant_id = ? AND ${CAN_PICKUP}
         AND o.pickup_status IN ${OPEN_PICKUP_STEPS}
         AND o.status IN ('pending','confirmed','assigned','accepted','pickup_assigned')
       ORDER BY o.pickup_scheduled_at ASC, o.created_at ASC`,
      [req.tenantId, ...canPickupParams(driver.id)]
    );

    // Delivery stops (from order_stops for multi-stop, or from order itself for single-stop)
    const multiStops = await query(
      `SELECT os.id as stop_id, os.order_id, o.order_number, o.tracking_token,
              os.contact_name, os.contact_phone, os.address, os.area, os.emirate,
              os.lat, os.lng, os.cod_amount, os.sequence_number, os.status as stop_status,
              os.special_instructions, o.payment_method,
              'delivery' as stop_type
       FROM order_stops os
       JOIN orders o ON o.id = os.order_id
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND os.status = 'pending'
         AND o.status IN ('picked_up','in_transit','delivery_assigned','out_for_delivery')
       ORDER BY os.sequence_number ASC`,
      [driver.id, req.tenantId]
    );

    // Single-stop orders without order_stops entries
    const singleStops = await query(
      `SELECT o.id as order_id, o.order_number, o.tracking_token,
              o.recipient_name as contact_name, o.recipient_phone as contact_phone,
              o.recipient_address as address, o.recipient_area as area, o.recipient_emirate as emirate,
              o.recipient_lat as lat, o.recipient_lng as lng,
              o.cod_amount, o.payment_method, o.special_instructions,
              1 as sequence_number, 'pending' as stop_status,
              'delivery' as stop_type
       FROM orders o
       LEFT JOIN order_stops os ON os.order_id = o.id
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND o.status IN ('picked_up','in_transit','delivery_assigned','out_for_delivery')
         AND o.is_multi_stop = 0
         AND os.id IS NULL
       ORDER BY o.created_at ASC`,
      [driver.id, req.tenantId]
    );

    // Summary
    const [summary] = await query(
      `SELECT
         COUNT(CASE WHEN status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') THEN 1 END) as total_active_orders,
         SUM(CASE WHEN status IN ('picked_up','in_transit','delivery_assigned','out_for_delivery') THEN total_stops - completed_stops ELSE 0 END) as remaining_stops,
         SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN 1 ELSE 0 END) as completed_today,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') THEN cod_amount ELSE 0 END), 0) as pending_cod
       FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ? AND NOT ${SPLIT}`,
      [driver.id, req.tenantId]
    );
    const [pickupWork] = await query(`SELECT COUNT(*) AS n FROM orders o WHERE o.tenant_id = ? AND ${MY_PICKUP}`, [req.tenantId, driver.id]);
    summary.total_active_orders = Number(summary.total_active_orders || 0) + Number(pickupWork?.n || 0);

    return res.json({
      success: true,
      data: {
        summary,
        pickups,
        delivery_stops: [...multiStops, ...singleStops],
        total_stops: pickups.length + multiStops.length + singleStops.length,
      },
    });
  } catch (err) {
    console.error('[DriverApp] route error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load route' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  D. PICKUP FLOW                                              ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/pickups
 * List my pending pickups
 */
router.get('/pickups', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.recipient_name, o.recipient_address, o.recipient_area, o.recipient_emirate,
              o.pickup_status, o.pickup_scheduled_at, o.pickup_scheduled_end,
              o.pickup_notes, o.pickup_confirmed_at,
              o.order_type, o.category, o.payment_method, o.cod_amount,
              o.weight_kg, o.description, o.special_instructions,
              o.total_packages, o.driver_id, o.pickup_driver_id, o.pickup_driver_explicit,
              c.full_name AS client_name, c.phone AS client_phone, c.company_name AS client_company,
              z.name AS zone_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ?
         AND ${CAN_PICKUP}
         AND o.pickup_status IN ${OPEN_PICKUP_STEPS}
         AND o.status IN ('pending','confirmed','assigned','accepted','pickup_assigned')
       ORDER BY o.pickup_scheduled_at ASC, o.created_at ASC`,
      [req.tenantId, ...canPickupParams(driver.id)]
    );

    // The released pickup screens read the step as `status` (the order's own status, e.g.
    // "confirmed", left them with no button), and merchant_name, pickup_address, package_count, scheduled_at
    const data = rows.map(r => ({
      ...r,
      order_id: r.id,
      order_status: r.status,
      status: pickupStep(r.pickup_status),
      merchant_name: r.client_company || r.client_name || r.sender_name || null,
      pickup_address: r.sender_address,
      package_count: r.total_packages || 1,
      scheduled_at: r.pickup_scheduled_at,
      driver_role: 'pickup',
    }));
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[DriverApp] pickups error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load pickups' });
  }
});

/**
 * POST /api/driver-app/pickups/:orderId/en-route
 * Driver is heading to pickup location
 */
router.post('/pickups/:orderId/en-route', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { lat, lng } = req.body;
    const chk = await pickupFor(req, driver);
    if (chk.error) return res.status(chk.error[0]).json(chk.error[1]);
    const { order } = chk;
    if (order.pickup_status === 'picked_up') return res.status(400).json({ success: false, message: 'Already picked up' });

    await execute(
      "UPDATE orders SET pickup_status = 'en_route_to_pickup' WHERE id = ? AND tenant_id = ? AND COALESCE(pickup_status, 'none') <> 'picked_up'",
      [order.id, req.tenantId]
    );

    // Log pickup sub-step (don't duplicate the main order status)
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, order.status, req.user.id, 'Driver en route to pickup', lat || null, lng || null]
    );

    return res.json({ success: true, message: 'En route to pickup' });
  } catch (err) {
    console.error('[DriverApp] en-route error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

/**
 * POST /api/driver-app/pickups/:orderId/arrived
 * Driver arrived at pickup location
 */
router.post('/pickups/:orderId/arrived', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { lat, lng } = req.body;
    const chk = await pickupFor(req, driver);
    if (chk.error) return res.status(chk.error[0]).json(chk.error[1]);
    const { order } = chk;
    if (order.pickup_status === 'picked_up') return res.status(400).json({ success: false, message: 'Already picked up' });

    // Saved on the order too, so the pickup screen opened again from the order offers "Confirm"
    await execute(
      "UPDATE orders SET pickup_status = 'driver_arrived' WHERE id = ? AND tenant_id = ? AND COALESCE(pickup_status, 'none') <> 'picked_up'",
      [order.id, req.tenantId]
    );

    // Update pickup_request
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [order.id, req.tenantId]
    );
    if (existingReq) {
      await execute(
        "UPDATE pickup_requests SET status = 'arrived', arrived_at = NOW(), lat = ?, lng = ? WHERE id = ?",
        [lat || null, lng || null, existingReq.id]
      );
    }

    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, order.status, req.user.id, 'Driver arrived at pickup location', lat || null, lng || null]
    );

    return res.json({ success: true, message: 'Arrived at pickup location' });
  } catch (err) {
    console.error('[DriverApp] pickup arrived error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

/**
 * POST /api/driver-app/pickups/:orderId/proof-photo
 * Upload pickup proof photo — saves to pickup_proof_url (NOT proof_of_delivery_url)
 */
router.post('/pickups/:orderId/proof-photo', proofUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const chk = await pickupFor(req, driver);
    if (chk.error) return res.status(chk.error[0]).json(chk.error[1]);
    const { order } = chk;

    await ensureDeliveryPhotosTable();

    const url = `/uploads/proofs/${req.file.filename}`;
    const { caption, lat, lng } = req.body;

    // Insert into delivery_photos as pickup_proof type
    await execute(
      `INSERT INTO delivery_photos (tenant_id, order_id, stop_id, driver_id, photo_url, photo_type, caption, lat, lng)
       VALUES (?, ?, NULL, ?, ?, 'pickup_proof', ?, ?, ?)`,
      [req.tenantId, order.id, driver.id, url, caption || null, lat || null, lng || null]
    );

    // Update pickup_proof_url (NOT proof_of_delivery_url)
    await execute('UPDATE orders SET pickup_proof_url = ? WHERE id = ?', [url, order.id]);

    return res.json({ success: true, url, message: 'Pickup proof photo uploaded' });
  } catch (err) {
    console.error('[DriverApp] pickup proof-photo upload error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Photo upload failed' });
  }
});

/**
 * POST /api/driver-app/pickups/:orderId/signature
 * Upload pickup/merchant signature — saves to pickup_signature_url (NOT signature_url)
 */
router.post('/pickups/:orderId/signature', signatureUpload.single('file'), async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const chk = await pickupFor(req, driver);
    if (chk.error) return res.status(chk.error[0]).json(chk.error[1]);
    const { order } = chk;

    let url;
    if (!req.file && req.body?.signature) {
      url = await saveBase64Signature(req.body.signature, `pickup_${order.id}`);
    } else if (req.file) {
      url = `/uploads/signatures/${req.file.filename}`;
    } else {
      return res.status(400).json({ success: false, message: 'No file or signature data provided' });
    }

    // Update pickup_signature_url (NOT signature_url which is for recipient)
    await execute('UPDATE orders SET pickup_signature_url = ? WHERE id = ?', [url, order.id]);

    return res.json({ success: true, url, message: 'Pickup signature uploaded' });
  } catch (err) {
    console.error('[DriverApp] pickup signature upload error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Signature upload failed' });
  }
});

/**
 * POST /api/driver-app/pickups/:orderId/confirm
 * Confirm pickup — packages collected
 * Body: { barcode_scanned, notes, lat, lng, scanned_packages: [barcode1, barcode2] }
 */
router.post('/pickups/:orderId/confirm', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { barcode_scanned, notes, lat, lng, scanned_packages, signature, signature_url, proof_photo_url } = req.body;
    const chk = await pickupFor(req, driver, 'tracking_token');
    if (chk.error) return res.status(chk.error[0]).json(chk.error[1]);
    const { order } = chk;
    if (order.pickup_status === 'picked_up') {
      return res.status(400).json({ success: false, message: 'Already picked up' });
    }

    // Handle signature (pre-uploaded URL or raw base64)
    const resolvedSignatureUrl = sanitizeMediaUrl(signature_url) || (signature ? await saveBase64Signature(signature, order.id) : null);
    const safeProofUrl = sanitizeMediaUrl(proof_photo_url);

    // The pickup's own proof (pickup_signature_url, NOT signature_url which is the recipient's)
    await execute(
      `UPDATE orders SET
         pickup_notes = COALESCE(?, pickup_notes),
         pickup_signature_url = COALESCE(?, pickup_signature_url),
         pickup_proof_url = COALESCE(?, pickup_proof_url)
       WHERE id = ? AND tenant_id = ?`,
      [notes || null, resolvedSignatureUrl || null, safeProofUrl || null, order.id, req.tenantId]
    );

    // Picked up: the order and its packages, the pickup request, the pickup commission, and the
    // delivery driver told the parcel is ready (or the team that it needs one)
    await onOrderPickedUp({
      tenantId: req.tenantId, orderId: order.id, userId: req.user.id, driverId: driver.id,
      note: `Pickup confirmed by driver. ${notes || ''}`.trim(), lat, lng,
      request: { barcode: barcode_scanned, proofUrl: safeProofUrl, signatureUrl: resolvedSignatureUrl },
    });

    // Scanned packages (never resets a package that is further along)
    if (Array.isArray(scanned_packages) && scanned_packages.length) {
      for (const barcode of scanned_packages) {
        await execute(
          "UPDATE packages SET status = 'picked_up', picked_up_at = NOW() WHERE barcode = ? AND order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in','assigned')",
          [barcode, order.id, req.tenantId]
        );
      }
    }

    return res.json({ success: true, message: 'Pickup confirmed successfully' });
  } catch (err) {
    console.error('[DriverApp] pickup confirm error:', err);
    return res.status(500).json({ success: false, message: 'Failed to confirm pickup' });
  }
});

/**
 * POST /api/driver-app/pickups/:orderId/fail
 * Report pickup failure
 */
router.post('/pickups/:orderId/fail', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { reason, lat, lng } = req.body;
    if (!reason) return res.status(400).json({ success: false, message: 'reason is required' });

    const chk = await pickupFor(req, driver);
    if (chk.error) return res.status(chk.error[0]).json(chk.error[1]);
    const { order } = chk;
    if (order.pickup_status === 'picked_up') return res.status(400).json({ success: false, message: 'Already picked up' });

    // Waits for the team (who get a bell) to reschedule or reassign it
    await onPickupFailed({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id, reason, lat, lng });

    return res.json({ success: true, message: 'Pickup failure reported' });
  } catch (err) {
    console.error('[DriverApp] pickup fail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to report pickup failure' });
  }
});

/**
 * POST /api/driver-app/orders/:orderId/start-delivery
 * The driver sets off to the recipient: Out for delivery, from Picked up or from a warehouse
 * (In transit there, which the app in the stores shows as Picked up). Until the database takes the
 * new status (lib/order-status.js) it is In transit, as before.
 */
router.post('/orders/:orderId/start-delivery', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { lat, lng } = req.body;
    const blocked = await deliveryBlock(req, driver, req.params.orderId);
    if (blocked) return res.status(blocked[0]).json(blocked[1]);
    const [order] = await query(
      "SELECT * FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?",
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const to = (await ensureOutForDeliveryStatus()) ? 'out_for_delivery' : 'in_transit';
    if (order.status === to) return res.json({ success: true, message: 'Delivery already started' });
    if (!['picked_up', 'in_transit', 'delivery_assigned'].includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot start delivery from status '${order.status}'. Pickup must be completed first.` });
    }
    const leaving = atWarehouse(order) ? order.warehouse_id : null; // the warehouse it leaves, for its report

    const moved = await execute(
      `UPDATE orders SET status = ?, ${to === 'out_for_delivery' ? 'out_for_delivery_at' : 'in_transit_at'} = NOW()
       WHERE id = ? AND tenant_id = ? AND status = ?`,
      [to, order.id, req.tenantId, order.status]
    );
    if (!moved.affectedRows) return res.status(409).json({ success: false, message: 'The order changed meanwhile. Please refresh.' });
    // Cascade to packages (also catches packages a pickup left in created / assigned), so the
    // app's later PATCH /packages/:id/status (delivered / failed) is a valid transition
    await advanceOrderPackages(order.id, req.tenantId, ['created', 'warehouse_in', 'assigned', 'picked_up', ...(to === 'in_transit' ? [] : ['in_transit'])], to, {
      changedBy: req.user.id, note: 'Out for delivery', lat, lng,
    });
    await execute(
      "UPDATE drivers SET status = 'busy' WHERE id = ?", [driver.id]
    );
    await execute(
      `INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng${leaving ? ', warehouse_id' : ''})
       VALUES (?, ?, ?, ?, ?, ?${leaving ? ', ?' : ''})`,
      [order.id, to, req.user.id, 'Out for delivery', lat || null, lng || null, ...(leaving ? [leaving] : [])]
    );
    // The customer's "on the way" messages (email, WhatsApp when connected), as from the dashboard
    notifyStatusChange({ orderId: order.id, status: to, tenantId: req.tenantId, changedBy: req.user.id });
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: to });

    return res.json({ success: true, message: 'Delivery started: out for delivery' });
  } catch (err) {
    console.error('[DriverApp] start-delivery error:', err);
    return res.status(500).json({ success: false, message: 'Failed to start delivery' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  E. DELIVERY STOPS                                           ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/orders/:orderId/stops
 * List stops for a specific order
 */
router.get('/orders/:orderId/stops', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [order] = await query(
      'SELECT id, order_number, status, total_stops, completed_stops FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?',
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const stops = await query(
      'SELECT * FROM order_stops WHERE order_id = ? AND tenant_id = ? ORDER BY sequence_number ASC',
      [order.id, req.tenantId]
    );

    return res.json({ success: true, data: { order, stops } });
  } catch (err) {
    console.error('[DriverApp] stops error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load stops' });
  }
});

/**
 * POST /api/driver-app/stops/:stopId/arrived
 * Mark arrival at a delivery stop
 */
router.post('/stops/:stopId/arrived', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { lat, lng } = req.body;

    const [stop] = await query(
      `SELECT os.*, o.driver_id, o.tenant_id FROM order_stops os
       JOIN orders o ON o.id = os.order_id
       WHERE os.id = ? AND o.tenant_id = ? AND o.driver_id = ?`,
      [req.params.stopId, req.tenantId, driver.id]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });

    await execute(
      "UPDATE order_stops SET status = 'arrived', arrived_at = NOW() WHERE id = ?",
      [stop.id]
    );

    return res.json({ success: true, message: 'Arrived at stop' });
  } catch (err) {
    console.error('[DriverApp] stop arrived error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update stop' });
  }
});

/**
 * POST /api/driver-app/stops/:stopId/complete
 * Complete a delivery stop (delivered)
 * Body: { cod_collected, signature_url, proof_photo_url, notes, lat, lng }
 */
router.post('/stops/:stopId/complete', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { cod_collected, signature_url, proof_photo_url, notes, lat, lng, signature } = req.body;

    const [stop] = await query(
      `SELECT os.*, o.driver_id, o.tenant_id, o.id as order_id, o.total_stops, o.completed_stops,
              o.order_number, o.is_multi_stop
       FROM order_stops os
       JOIN orders o ON o.id = os.order_id
       WHERE os.id = ? AND o.tenant_id = ? AND o.driver_id = ?`,
      [req.params.stopId, req.tenantId, driver.id]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });

    const resolvedSignatureUrl = signature_url || (signature ? await saveBase64Signature(signature, stop.id) : null);

    const now = new Date();
    await execute(
      `UPDATE order_stops SET
         status = 'completed', completed_at = ?,
         cod_collected = ?, signature_url = COALESCE(?, signature_url),
         proof_photo_url = COALESCE(?, proof_photo_url), notes = COALESCE(?, notes)
       WHERE id = ?`,
      [now, cod_collected ? 1 : 0, resolvedSignatureUrl || null, proof_photo_url || null, notes || null, stop.id]
    );

    if (resolvedSignatureUrl) {
      await execute(
        'UPDATE orders SET signature_url = COALESCE(signature_url, ?) WHERE id = ?',
        [resolvedSignatureUrl, stop.order_id]
      ).catch(() => {});
    }

    // Update order completed_stops count
    const newCompleted = (stop.completed_stops || 0) + 1;
    const allDone = newCompleted >= (stop.total_stops || 1);

    await execute(
      'UPDATE orders SET completed_stops = ? WHERE id = ?',
      [newCompleted, stop.order_id]
    );

    // If all stops completed → mark order as delivered
    if (allDone) {
      const done = await execute(
        `UPDATE orders SET status = 'delivered', delivered_at = ? WHERE id = ? AND status != 'delivered'`,
        [now, stop.order_id]
      );
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [stop.order_id, 'delivered', req.user.id, 'All stops completed', lat || null, lng || null]
      );
      if (done.affectedRows) {
        notifyStatusChange({ orderId: stop.order_id, status: 'delivered', tenantId: req.tenantId, changedBy: req.user.id });
        dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: stop.order_id, status: 'delivered' });
      }

      // Invoice, driver earning (#201), COD ledger, packages. COD counts as collected only when
      // every stop with cash on delivery says it was collected.
      const [codOpen] = await query(
        "SELECT COUNT(*) AS n FROM order_stops WHERE order_id = ? AND cod_amount > 0 AND COALESCE(cod_collected, 0) = 0 AND status = 'completed'",
        [stop.order_id]
      ).catch(() => [{ n: 0 }]);
      if (done.affectedRows) {
        await onOrderDelivered({ tenantId: req.tenantId, orderId: stop.order_id, userId: req.user.id, codCollected: !(Number(codOpen?.n) > 0) });
      }

      // Release driver
      const [activeCount] = await query(
        "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','pickup_assigned','in_transit','delivery_assigned','out_for_delivery','picked_up') AND id != ?",
        [driver.id, stop.order_id]
      );
      if (activeCount.cnt === 0) {
        await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [driver.id]);
      }
    }

    return res.json({
      success: true,
      message: allDone ? 'All stops completed — order delivered!' : 'Stop completed',
      all_done: allDone,
      completed_stops: newCompleted,
      total_stops: stop.total_stops,
    });
  } catch (err) {
    console.error('[DriverApp] stop complete error:', err);
    return res.status(500).json({ success: false, message: 'Failed to complete stop' });
  }
});

/**
 * POST /api/driver-app/stops/:stopId/fail
 * Mark a stop as failed
 * Body: { reason, lat, lng }
 */
router.post('/stops/:stopId/fail', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { reason, lat, lng } = req.body;
    if (!reason) return res.status(400).json({ success: false, message: 'reason is required' });

    const [stop] = await query(
      `SELECT os.*, o.driver_id, o.tenant_id, o.id as order_id
       FROM order_stops os
       JOIN orders o ON o.id = os.order_id
       WHERE os.id = ? AND o.tenant_id = ? AND o.driver_id = ?`,
      [req.params.stopId, req.tenantId, driver.id]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });

    await execute(
      "UPDATE order_stops SET status = 'failed', failed_at = NOW(), failure_reason = ? WHERE id = ?",
      [reason, stop.id]
    );

    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [stop.order_id, 'failed', req.user.id, `Stop #${stop.sequence_number} failed: ${reason}`, lat || null, lng || null]
    );

    return res.json({ success: true, message: 'Stop marked as failed' });
  } catch (err) {
    console.error('[DriverApp] stop fail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update stop' });
  }
});

/**
 * POST /api/driver-app/stops/:stopId/skip
 * Skip a stop (to revisit later)
 */
router.post('/stops/:stopId/skip', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { reason } = req.body;

    const [stop] = await query(
      `SELECT os.*, o.driver_id FROM order_stops os
       JOIN orders o ON o.id = os.order_id
       WHERE os.id = ? AND o.tenant_id = ? AND o.driver_id = ?`,
      [req.params.stopId, req.tenantId, driver.id]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });

    await execute(
      "UPDATE order_stops SET status = 'skipped', notes = COALESCE(?, notes) WHERE id = ?",
      [reason || 'Skipped by driver', stop.id]
    );

    return res.json({ success: true, message: 'Stop skipped' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to skip stop' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  F. BARCODE SCANNING                                         ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * POST /api/driver-app/scan
 * Scan a barcode — returns package info & validates ownership
 * Body: { barcode }
 */
router.post('/scan', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { barcode } = req.body;
    if (!barcode) return res.status(400).json({ success: false, message: 'barcode is required' });

    // Try packages table first (a package's barcode or its tracking number; the driver's own package first)
    const [pkg] = await query(
      `SELECT p.*, o.order_number, o.status as order_status, o.driver_id, o.pickup_driver_id,
              o.tracking_token, o.payment_method, o.recipient_name as order_recipient,
              o.recipient_phone as order_phone, o.recipient_address as order_address
       FROM packages p
       JOIN orders o ON o.id = p.order_id
       WHERE (p.barcode = ? OR p.tracking_number = ?) AND p.tenant_id = ?
       ORDER BY (o.driver_id <=> ? OR o.pickup_driver_id <=> ?) DESC, p.id DESC
       LIMIT 1`,
      [barcode, barcode, req.tenantId, driver.id, driver.id]
    );

    if (!pkg) {
      // The order's own codes: the tracking number, the order number, the AWB, and the shop's own number
      // (orders.reference_id, which shops print on their own labels). orders has no barcode column: asking for one
      // failed every lookup that reached here with a 500 (Velora's drivers scanning shop labels, Nov 23 2026).
      // A shop's number can repeat across shippers, so the driver's own order comes first, then the newest.
      const [order] = await query(
        `SELECT id, order_number, tracking_token, status, driver_id, pickup_driver_id,
                recipient_name, recipient_phone, recipient_address, cod_amount, payment_method
         FROM orders
         WHERE (tracking_token = ? OR order_number = ? OR awb_number = ? OR reference_id = ?) AND tenant_id = ?
         ORDER BY (driver_id <=> ? OR pickup_driver_id <=> ?) DESC, id DESC
         LIMIT 1`,
        [barcode, barcode, barcode, barcode, req.tenantId, driver.id, driver.id]
      );
      if (!order) {
        return res.status(404).json({ success: false, message: 'Barcode not found', barcode });
      }
      // Validate driver assignment
      const isAssigned = order.driver_id === driver.id || order.pickup_driver_id === driver.id;
      return res.json({
        success: true,
        type: 'order',
        is_assigned: isAssigned,
        // Driver privacy (2026-11-14): another driver's order answers only which order it is
        data: isAssigned ? order : { id: order.id, order_number: order.order_number, status: order.status },
      });
    }

    // Validate driver assignment
    const isAssigned = pkg.driver_id === driver.id || pkg.pickup_driver_id === driver.id;
    // Driver privacy (2026-11-14): another driver's package answers only which package it is, never the customer or money
    if (!isAssigned) {
      return res.json({ success: true, type: 'package', is_assigned: false, data: { package_id: pkg.id, barcode: pkg.barcode,
        tracking_number: pkg.tracking_number, order_id: pkg.order_id, order_number: pkg.order_number, order_status: pkg.order_status,
        status: pkg.status } });
    }

    return res.json({
      success: true,
      type: 'package',
      is_assigned: isAssigned,
      data: {
        package_id: pkg.id,
        barcode: pkg.barcode,
        tracking_number: pkg.tracking_number,
        sequence: pkg.sequence,
        order_id: pkg.order_id,
        order_number: pkg.order_number,
        order_status: pkg.order_status,
        recipient_name: pkg.recipient_name || pkg.order_recipient,
        recipient_phone: pkg.recipient_phone || pkg.order_phone,
        address: pkg.address || pkg.order_address,
        status: pkg.status,
        cod_amount: pkg.cod_amount,
        payment_method: pkg.payment_method,
        weight_kg: pkg.weight_kg,
        category: pkg.category,
      },
    });
  } catch (err) {
    console.error('[DriverApp] scan error:', err);
    return res.status(500).json({ success: false, message: 'Scan failed' });
  }
});

/**
 * POST /api/driver-app/scan/batch
 * Scan multiple barcodes at once (during pickup)
 * Body: { barcodes: [barcode1, barcode2, ...] }
 */
router.post('/scan/batch', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { barcodes } = req.body;
    if (!Array.isArray(barcodes) || !barcodes.length) {
      return res.status(400).json({ success: false, message: 'barcodes array is required' });
    }

    const results = [];
    for (const barcode of barcodes) {
      const [pkg] = await query(
        `SELECT p.id, p.barcode, p.order_id, p.status, p.recipient_name,
                o.order_number, o.driver_id, o.pickup_driver_id
         FROM packages p
         JOIN orders o ON o.id = p.order_id
         WHERE p.barcode = ? AND p.tenant_id = ?`,
        [barcode, req.tenantId]
      );

      if (pkg) {
        const isAssigned = pkg.driver_id === driver.id || pkg.pickup_driver_id === driver.id;
        results.push({ barcode, found: true, is_assigned: isAssigned, package_id: pkg.id, order_number: pkg.order_number, status: pkg.status });
      } else {
        results.push({ barcode, found: false, is_assigned: false });
      }
    }

    const found = results.filter(r => r.found).length;
    const assigned = results.filter(r => r.is_assigned).length;

    return res.json({
      success: true,
      data: results,
      summary: { total: barcodes.length, found, not_found: barcodes.length - found, assigned, unassigned: found - assigned },
    });
  } catch (err) {
    console.error('[DriverApp] batch scan error:', err);
    return res.status(500).json({ success: false, message: 'Batch scan failed' });
  }
});

/**
 * POST /api/driver-app/scan/verify-delivery
 * Scan barcode at delivery point to verify correct package
 * Body: { barcode, stop_id? }
 */
router.post('/scan/verify-delivery', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { barcode, stop_id } = req.body;
    if (!barcode) return res.status(400).json({ success: false, message: 'barcode is required' });

    const [pkg] = await query(
      `SELECT p.*, o.driver_id, o.order_number, o.status as order_status, o.recipient_name as order_recipient
       FROM packages p
       JOIN orders o ON o.id = p.order_id
       WHERE p.barcode = ? AND p.tenant_id = ?`,
      [barcode, req.tenantId]
    );
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found', barcode });

    const isCorrectDriver = pkg.driver_id === driver.id;
    let isCorrectStop = true;

    // If stop_id provided, verify the package belongs to this stop
    if (stop_id) {
      const [stop] = await query(
        `SELECT os.order_id, os.contact_name FROM order_stops os WHERE os.id = ?`,
        [stop_id]
      );
      if (stop && stop.order_id !== pkg.order_id) {
        isCorrectStop = false;
      }
    }

    return res.json({
      success: true,
      verified: isCorrectDriver && isCorrectStop,
      is_correct_driver: isCorrectDriver,
      is_correct_stop: isCorrectStop,
      package: {
        id: pkg.id,
        barcode: pkg.barcode,
        order_number: pkg.order_number,
        recipient_name: pkg.recipient_name || pkg.order_recipient,
        status: pkg.status,
      },
    });
  } catch (err) {
    console.error('[DriverApp] verify-delivery error:', err);
    return res.status(500).json({ success: false, message: 'Verification failed' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  G. PROOF OF DELIVERY (POD)                                  ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * POST /api/driver-app/orders/:orderId/proof-photo
 * Upload proof of delivery photo (multi-photo, plan-limited)
 */
router.post('/orders/:orderId/proof-photo', proofUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [order] = await query(
      'SELECT id FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?',
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    await ensureDeliveryPhotosTable();
    const { photo_type, caption, lat, lng } = req.body;
    // A photo of a bank transfer or a card receipt at the door (driver app 2.0.3): its own type, outside the delivery
    // photos' limit and grid, and never the order's proof of delivery. The delivery saves its url on the order
    const payment = photo_type === 'payment_proof';

    // Plan-based photo limit (delivery photos only; pickup and package photos don't use it up)
    const photoLimit = req.subscription?.features?.photo_capture_limit || 5;
    const [countRow] = await query(
      `SELECT COUNT(*) as cnt FROM delivery_photos WHERE order_id = ? AND ${ORDER_DELIVERY_PHOTOS_WHERE}`,
      [order.id]
    );
    if (!payment && countRow.cnt >= photoLimit) {
      // Clean up uploaded file
      fs.unlink(req.file.path, () => {});
      return res.status(403).json({ success: false, message: `Photo limit reached (${photoLimit} per order on your plan)`, limit: photoLimit, current: countRow.cnt });
    }

    const url = `/uploads/proofs/${req.file.filename}`;
    // The delivery photo grid also offers "Pickup proof"; store it as 'other' so it stays in the grid and
    // in the limit. Only the pickup endpoint writes 'pickup_proof' rows (excluded by ORDER_DELIVERY_PHOTOS_WHERE).
    const type = payment ? 'payment_proof' : photo_type === 'pickup_proof' ? 'other' : (photo_type || 'proof_of_delivery');

    // Insert into delivery_photos
    await execute(
      `INSERT INTO delivery_photos (tenant_id, order_id, stop_id, driver_id, photo_url, photo_type, caption, lat, lng)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, order.id, driver.id, url, type, caption || null, lat || null, lng || null]
    );

    // Also update legacy single-photo column with latest (a delivery photo, never a payment one)
    if (!payment) await execute('UPDATE orders SET proof_of_delivery_url = ? WHERE id = ?', [url, order.id]);

    // Return the order's delivery photos (same set the limit counts)
    const photos = await query(
      `SELECT id, photo_url, photo_type, caption, lat, lng, uploaded_at FROM delivery_photos WHERE order_id = ? AND ${ORDER_DELIVERY_PHOTOS_WHERE} ORDER BY uploaded_at ASC`,
      [order.id]
    );

    return res.json({ success: true, url, photos, limit: photoLimit, count: photos.length, message: 'Proof photo uploaded' });
  } catch (err) {
    console.error('[DriverApp] proof-photo upload error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Photo upload failed' });
  }
});

/**
 * POST /api/driver-app/packages/:packageId/proof-photo
 * Upload a proof photo for one package (driver app: pickup and per-package delivery screens).
 * Saved to delivery_photos against the package's order; delivery photos also set
 * packages.proof_photo_url. The app sends no photo_type, so it is inferred from the
 * order's pickup progress.
 */
router.post('/packages/:packageId/proof-photo', proofUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const driver = await getDriver(req);
    if (!driver) {
      fs.unlink(req.file.path, () => {});
      return res.status(404).json({ success: false, message: 'Driver profile not found' });
    }

    const [pkg] = await query(
      `SELECT p.id, p.order_id, o.pickup_status
         FROM packages p
         JOIN orders o ON o.id = p.order_id AND o.tenant_id = p.tenant_id
        WHERE p.id = ? AND p.tenant_id = ? AND (o.driver_id = ? OR o.pickup_driver_id = ?)`,
      [req.params.packageId, req.tenantId, driver.id, driver.id]
    );
    if (!pkg) {
      fs.unlink(req.file.path, () => {});
      return res.status(404).json({ success: false, message: 'Package not found' });
    }

    await ensureDeliveryPhotosTable();

    const url = `/uploads/proofs/${req.file.filename}`;
    const { photo_type, caption, lat, lng } = req.body;
    const pickupInProgress = ['pending_pickup', 'pickup_scheduled', 'en_route_to_pickup', 'driver_arrived']
      .includes(pkg.pickup_status);
    const type = ['proof_of_delivery', 'pickup_proof', 'damage', 'other'].includes(photo_type)
      ? photo_type
      : (pickupInProgress ? 'pickup_proof' : 'proof_of_delivery');

    await execute(
      `INSERT INTO delivery_photos (tenant_id, order_id, stop_id, driver_id, photo_url, photo_type, caption, lat, lng)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, pkg.order_id, driver.id, url, type, caption || `Package #${pkg.id}`, lat || null, lng || null]
    );

    if (type === 'proof_of_delivery') {
      await execute('UPDATE packages SET proof_photo_url = ? WHERE id = ?', [url, pkg.id]);
    }

    return res.json({ success: true, url, data: { url }, photo_type: type, message: 'Package photo uploaded' });
  } catch (err) {
    console.error('[DriverApp] package proof-photo upload error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Photo upload failed' });
  }
});

/**
 * POST /api/driver-app/orders/:orderId/signature
 * Upload recipient signature
 */
router.post('/orders/:orderId/signature', signatureUpload.single('file'), async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [order] = await query(
      'SELECT id FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?',
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    let url;
    // Handle base64 signature sent as JSON (from mobile driver app)
    if (!req.file && req.body?.signature) {
      url = await saveBase64Signature(req.body.signature, req.params.orderId);
    } else if (req.file) {
      // Try S3 first, fall back to local
      if (isS3Configured()) {
        try {
          const { url: s3Url } = await uploadToS3(
            fs.readFileSync(req.file.path), 'signatures', req.file.filename, req.file.mimetype || 'image/png'
          );
          url = s3Url;
          fs.unlink(req.file.path, () => {});
        } catch (s3Err) {
          console.warn('[DriverApp] S3 signature file upload failed, using local:', s3Err.message);
          url = `/uploads/signatures/${req.file.filename}`;
        }
      } else {
        url = `/uploads/signatures/${req.file.filename}`;
      }
    } else {
      return res.status(400).json({ success: false, message: 'No file or signature data provided' });
    }

    await execute('UPDATE orders SET signature_url = ? WHERE id = ?', [url, order.id]);

    return res.json({ success: true, url, message: 'Signature uploaded' });
  } catch (err) {
    console.error('[DriverApp] order signature upload error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Signature upload failed' });
  }
});

/**
 * POST /api/driver-app/stops/:stopId/proof-photo
 * Upload proof photo for a specific stop (multi-photo, plan-limited)
 */
router.post('/stops/:stopId/proof-photo', stopProofUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [stop] = await query(
      `SELECT os.id, os.order_id FROM order_stops os JOIN orders o ON o.id = os.order_id
       WHERE os.id = ? AND o.tenant_id = ? AND o.driver_id = ?`,
      [req.params.stopId, req.tenantId, driver.id]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });

    await ensureDeliveryPhotosTable();

    // Plan-based photo limit per stop
    const photoLimit = req.subscription?.features?.photo_capture_limit || 5;
    const [countRow] = await query(
      'SELECT COUNT(*) as cnt FROM delivery_photos WHERE stop_id = ?',
      [stop.id]
    );
    if (countRow.cnt >= photoLimit) {
      fs.unlink(req.file.path, () => {});
      return res.status(403).json({ success: false, message: `Photo limit reached (${photoLimit} per stop on your plan)`, limit: photoLimit, current: countRow.cnt });
    }

    const url = `/uploads/stop-proofs/${req.file.filename}`;
    const { photo_type, caption, lat, lng } = req.body;

    await execute(
      `INSERT INTO delivery_photos (tenant_id, order_id, stop_id, driver_id, photo_url, photo_type, caption, lat, lng)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, stop.order_id, stop.id, driver.id, url, photo_type || 'proof_of_delivery', caption || null, lat || null, lng || null]
    );

    // Also update legacy single-photo column with latest
    await execute('UPDATE order_stops SET proof_photo_url = ? WHERE id = ?', [url, stop.id]);

    const photos = await query(
      'SELECT id, photo_url, photo_type, caption, lat, lng, uploaded_at FROM delivery_photos WHERE stop_id = ? ORDER BY uploaded_at ASC',
      [stop.id]
    );

    return res.json({ success: true, url, photos, limit: photoLimit, count: photos.length, message: 'Stop proof photo uploaded' });
  } catch (err) {
    console.error('[DriverApp] stop proof-photo upload error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Photo upload failed' });
  }
});

/**
 * POST /api/driver-app/stops/:stopId/signature
 * Upload signature for a specific stop
 */
router.post('/stops/:stopId/signature', signatureUpload.single('file'), async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [stop] = await query(
      `SELECT os.id FROM order_stops os JOIN orders o ON o.id = os.order_id
       WHERE os.id = ? AND o.tenant_id = ? AND o.driver_id = ?`,
      [req.params.stopId, req.tenantId, driver.id]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });

    let url;
    if (!req.file && req.body?.signature) {
      url = await saveBase64Signature(req.body.signature, req.params.stopId);
    } else if (req.file) {
      if (isS3Configured()) {
        try {
          const { url: s3Url } = await uploadToS3(
            fs.readFileSync(req.file.path), 'signatures', req.file.filename, req.file.mimetype || 'image/png'
          );
          url = s3Url;
          fs.unlink(req.file.path, () => {});
        } catch (s3Err) {
          console.warn('[DriverApp] S3 stop signature upload failed, using local:', s3Err.message);
          url = `/uploads/signatures/${req.file.filename}`;
        }
      } else {
        url = `/uploads/signatures/${req.file.filename}`;
      }
    } else {
      return res.status(400).json({ success: false, message: 'No file or signature data provided' });
    }

    await execute('UPDATE order_stops SET signature_url = ? WHERE id = ?', [url, stop.id]);

    return res.json({ success: true, url, message: 'Stop signature uploaded' });
  } catch (err) {
    console.error('[DriverApp] stop signature upload error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Signature upload failed' });
  }
});


/**
 * GET /api/driver-app/orders/:orderId/photos
 * Get the order's delivery photos (the delivery photo grid); ?scope=all returns every photo of the
 * order, pickup, package and stop photos included
 */
router.get('/orders/:orderId/photos', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [order] = await query(
      'SELECT id FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?',
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    await ensureDeliveryPhotosTable();

    const deliveryOnly = req.query.scope !== 'all';
    const photos = await query(
      `SELECT id, photo_url, photo_type, caption, stop_id, lat, lng, uploaded_at FROM delivery_photos WHERE order_id = ?${deliveryOnly ? ` AND ${ORDER_DELIVERY_PHOTOS_WHERE}` : ''} ORDER BY uploaded_at ASC`,
      [order.id]
    );
    const photoLimit = req.subscription?.features?.photo_capture_limit || 5;

    return res.json({ success: true, data: photos, limit: photoLimit, count: photos.length });
  } catch (err) {
    console.error('[DriverApp] get photos error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load photos' });
  }
});

/**
 * GET /api/driver-app/stops/:stopId/photos
 * Get all photos for a specific stop
 */
router.get('/stops/:stopId/photos', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [stop] = await query(
      `SELECT os.id FROM order_stops os JOIN orders o ON o.id = os.order_id
       WHERE os.id = ? AND o.tenant_id = ? AND o.driver_id = ?`,
      [req.params.stopId, req.tenantId, driver.id]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });

    await ensureDeliveryPhotosTable();

    const photos = await query(
      'SELECT id, photo_url, photo_type, caption, lat, lng, uploaded_at FROM delivery_photos WHERE stop_id = ? ORDER BY uploaded_at ASC',
      [stop.id]
    );
    const photoLimit = req.subscription?.features?.photo_capture_limit || 5;

    return res.json({ success: true, data: photos, limit: photoLimit, count: photos.length });
  } catch (err) {
    console.error('[DriverApp] get stop photos error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load photos' });
  }
});

/**
 * DELETE /api/driver-app/photos/:photoId
 * Delete a specific photo (driver can only delete own photos)
 */
router.delete('/photos/:photoId', async (req, res) => {
  try {
    await ensureDeliveryPhotosTable();
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [photo] = await query(
      'SELECT id, photo_url FROM delivery_photos WHERE id = ? AND driver_id = ? AND tenant_id = ?',
      [req.params.photoId, driver.id, req.tenantId]
    );
    if (!photo) return res.status(404).json({ success: false, message: 'Photo not found' });

    await execute('DELETE FROM delivery_photos WHERE id = ?', [photo.id]);

    // Clean up file
    const filePath = path.join(UPLOADS_DIR, '..', photo.photo_url);
    fs.unlink(filePath, () => {});

    return res.json({ success: true, message: 'Photo deleted' });
  } catch (err) {
    console.error('[DriverApp] delete photo error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete photo' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  H. COD HANDLING                                             ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/cod/pending
 * List all pending COD orders for this driver
 */
router.get('/cod/pending', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });
    await ensurePaidByColumn().catch(() => {});

    // paid_by: how the customer paid at the door, when it wasn't cash (card, payment_link, bank_transfer)
    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.recipient_name, o.recipient_phone, o.recipient_address,
              o.cod_amount, o.cod_collected, o.payment_method, o.cod_paid_by AS paid_by,
              o.delivered_at, o.created_at
       FROM orders o
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND o.payment_method = 'cod'
         AND o.status IN ('in_transit','delivery_assigned','out_for_delivery','picked_up','assigned','accepted','pickup_assigned','delivered')
         AND (o.cod_collected = 0 OR o.cod_collected IS NULL OR o.cod_collected < 2)
       ORDER BY o.created_at DESC`,
      [driver.id, req.tenantId]
    );

    const totalPending = rows.reduce((sum, r) => sum + parseFloat(r.cod_amount || 0), 0);

    return res.json({ success: true, data: rows, total_pending: totalPending });
  } catch (err) {
    console.error('[DriverApp] cod pending error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load COD orders' });
  }
});

/**
 * POST /api/driver-app/cod/:orderId/collect
 * The driver took the cash for one of their COD orders (the app's COD screen).
 * Body: { amount_collected, payment_method_detail: 'cash'|'card', notes }
 * The amount is kept as the cash taken (orders.cod_collected_amount, lib/cod-cash.js), like the amount typed on
 * delivery; nothing sent = the planned amount, more than planned is refused, 0 too (nothing to collect). A
 * delivered order's cash goes in the ledger now (wallet cod_collected, once), so handing it in moves it to the
 * balance and the merchant is paid what was taken (release 1.6a: this step wrote neither amount nor ledger row).
 * An order not delivered yet keeps the amount; its delivery posts the ledger entry. A delivered order collected
 * already (at the door) is left as it is, so a second tap can't overwrite the amount the ledger holds.
 */
router.post('/cod/:orderId/collect', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { amount_collected, payment_method_detail, notes } = req.body;
    const [order] = await query(
      `SELECT o.id, o.order_number, o.status, o.cod_amount, o.cod_collected, o.payment_method, ${codCashSql('o')} AS cash
       FROM orders o WHERE o.id = ? AND o.tenant_id = ? AND o.driver_id = ? AND o.payment_method = 'cod'`,
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'COD order not found' });
    if (Number(order.cod_collected) >= 2) return res.status(409).json({ success: false, code: 'HANDED_IN', message: 'This cash is already handed in' });
    // Delivered and collected already (the amount typed at the door is in the ledger): nothing to change
    if (order.status === 'delivered' && Number(order.cod_collected) === 1) {
      return res.json({ success: true, message: 'Already collected', amount: Math.round((parseFloat(order.cash) || 0) * 100) / 100, already: true });
    }

    const planned = parseFloat(order.cod_amount) || 0;
    const typed = readCollectedAmount(amount_collected, planned);
    if (typed.error) return res.status(400).json({ success: false, code: 'MORE_THAN_COD', message: `Cannot collect more than COD amount (${order.cod_amount})` });
    if (typed.amount === 0) return res.status(400).json({ success: false, code: 'NO_AMOUNT', message: 'Type the cash you took' });
    const amount = typed.amount ?? planned;
    const [_t] = await query('SELECT currency FROM tenants WHERE id = ?', [req.tenantId]);
    const currency = _t?.currency || 'AED';

    // cod_collected: 0=not collected, 1=collected by driver, 2=settled with admin
    const keep = codCashReady() && typed.amount !== null;
    await execute(
      `UPDATE orders SET cod_collected = 1, cod_collected_at = NOW()${keep ? ', cod_collected_amount = ?' : ''} WHERE id = ? AND tenant_id = ?`,
      [...(keep ? [typed.amount] : []), order.id, req.tenantId]
    );
    if (order.status === 'delivered') {
      await postCodCollected({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id });
      if (amount < planned) tellCashShort({ tenantId: req.tenantId, orderId: order.id, orderNumber: order.order_number, driverName: driver.full_name, collected: amount, planned });
    }

    // Log
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order.id, order.status, req.user.id, `COD ${amount} ${currency} collected via ${payment_method_detail || 'cash'}. ${notes || ''}`.trim()]
    );

    return res.json({ success: true, message: `COD ${amount} ${currency} collected`, amount });
  } catch (err) {
    console.error('[DriverApp] cod collect error:', err);
    return res.status(500).json({ success: false, message: 'Failed to collect COD' });
  }
});

/**
 * GET /api/driver-app/cod/summary
 * Daily COD summary for the driver
 */
router.get('/cod/summary', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { date } = req.query;
    const targetDate = date || new Date().toISOString().split('T')[0];
    await ensurePaidByColumn().catch(() => {});
    // Cash only (cash-limit.js CASH_PAID_SQL): an order paid by card or bank transfer at the door is no cash in hand.
    // paid_other_way (that day) and other_way_waiting (not confirmed at a hand in yet) say what was paid another way
    const cash = CASH_PAID_SQL('orders');

    // Today's COD summary
    const [daySummary] = await query(
      `SELECT
         COUNT(*) as total_cod_orders,
         COALESCE(SUM(CASE WHEN status = 'delivered' AND cod_collected >= 1 AND ${cash} THEN ${codCashSql('orders')} ELSE 0 END), 0) as collected,
         COALESCE(SUM(CASE WHEN status = 'delivered' AND cod_collected >= 1 AND NOT ${cash} THEN ${codCashSql('orders')} ELSE 0 END), 0) as paid_other_way,
         COALESCE(SUM(CASE WHEN status IN ('in_transit','delivery_assigned','out_for_delivery','picked_up','assigned','accepted','pickup_assigned') THEN cod_amount ELSE 0 END), 0) as pending,
         COALESCE(SUM(CASE WHEN cod_collected >= 2 THEN ${codCashSql('orders')} ELSE 0 END), 0) as settled,
         COALESCE(SUM(cod_amount), 0) as total_cod_amount
       FROM orders
       WHERE driver_id = ? AND tenant_id = ? AND payment_method = 'cod'
         AND DATE(created_at) = ?`,
      [driver.id, req.tenantId, targetDate]
    );

    // All-time COD totals (for earnings screen cards)
    const [allTime] = await query(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'delivered' AND cod_collected >= 1 THEN ${codCashSql('orders')} ELSE 0 END), 0) as total_collected,
         COALESCE(SUM(CASE WHEN status IN ('in_transit','delivery_assigned','out_for_delivery','picked_up','assigned','accepted','pickup_assigned') AND cod_amount > 0 THEN cod_amount ELSE 0 END), 0) as total_pending
       FROM orders
       WHERE driver_id = ? AND tenant_id = ? AND payment_method = 'cod'`,
      [driver.id, req.tenantId]
    );

    // Unsettled carried over from previous days: the cash in hand, and what was paid another way and waits for the office
    const [unsettled] = await query(
      `SELECT COALESCE(SUM(CASE WHEN ${cash} THEN ${codCashSql('orders')} ELSE 0 END), 0) as unsettled_total,
              COALESCE(SUM(CASE WHEN ${cash} THEN 0 ELSE ${codCashSql('orders')} END), 0) as other_way_total
       FROM orders WHERE driver_id = ? AND tenant_id = ? AND payment_method = 'cod'
         AND status = 'delivered' AND cod_collected < 2`,
      [driver.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        date: targetDate,
        ...daySummary,
        total_collected: allTime.total_collected,
        total_pending: allTime.total_pending,
        unsettled_carry_over: unsettled.unsettled_total,
        other_way_waiting: unsettled.other_way_total,
      },
    });
  } catch (err) {
    console.error('[DriverApp] cod summary error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load COD summary' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  I. STOP OUTCOME — DELIVER / FAIL / RETURN (single order)   ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * POST /api/driver-app/orders/:orderId/deliver
 * Mark a single-stop order as delivered
 * Body: { signature_url?, proof_photo_url?, cod_collected?, cod_collected_amount?, notes?, lat, lng }
 */
router.post('/orders/:orderId/deliver', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { signature_url, proof_photo_url, cod_collected, cod_collected_amount, notes, lat, lng, signature, paid_by, paid_proof_url } = req.body;
    // How the customer paid at the door (driver app 2.0.3; lib/driver-cash.js DOOR_METHODS): cash unless said. Only cash
    // is cash in the driver's hand (cash-limit.js CASH_PAID_SQL): card, payment link and bank transfer wait for the next
    // hand in, where the office confirms them with this method already chosen (Collect cash)
    const paidBy = paid_by === undefined || paid_by === null || paid_by === '' ? 'cash' : String(paid_by);
    if (!DOOR_METHODS.includes(paidBy)) {
      return res.status(400).json({ success: false, code: 'BAD_METHOD', message: 'Unknown way of paying' });
    }
    const blocked = await deliveryBlock(req, driver, req.params.orderId);
    if (blocked) return res.status(blocked[0]).json(blocked[1]);

    const [order] = await query(
      "SELECT id, order_number, status, payment_method, cod_amount, delivery_fee FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?",
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Already delivered — return success (idempotent)
    if (order.status === 'delivered') {
      return res.json({ success: true, message: 'Order already delivered' });
    }

    // The cash the driver typed on the delivery screen, kept beside the planned cod_amount
    // (lib/cod-cash.js). More than planned is refused before anything changes; none is "not collected".
    const planned = Number(order.cod_amount) || 0;
    const typed = order.payment_method === 'cod' && planned > 0 && cod_collected !== false
      ? readCollectedAmount(cod_collected_amount, planned) : { amount: null };
    if (typed.error) {
      return res.status(400).json({
        success: false, code: 'COD_MORE_THAN_PLANNED', cod_amount: typed.planned,
        message: `The cash collected can't be more than the COD amount (${typed.planned.toFixed(2)})`,
      });
    }

    // Auto-transition: accepted → picked_up → out for delivery if needed
    if (['accepted', 'pickup_assigned'].includes(order.status)) {
      // The pickup was never confirmed: recorded now (packages, pickup request, pickup commission)
      const picked = await onOrderPickedUp({
        tenantId: req.tenantId, orderId: order.id, userId: req.user.id, driverId: driver.id,
        note: 'Auto-transitioned during delivery', lat, lng,
      });
      if (!picked.statusChanged) {
        // (a pickup recorded earlier that left the order at Accepted)
        await execute("UPDATE orders SET status = 'picked_up', picked_up_at = COALESCE(picked_up_at, NOW()) WHERE id = ? AND status IN ('accepted','pickup_assigned')", [order.id]);
        await execute('INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
          [order.id, 'picked_up', req.user.id, 'Auto-transitioned during delivery', lat || null, lng || null]);
        dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'picked_up' });
      }
      order.status = 'picked_up';
    }
    if (['picked_up', 'delivery_assigned'].includes(order.status)) {
      const to = (await ensureOutForDeliveryStatus()) ? 'out_for_delivery' : 'in_transit';
      await execute(`UPDATE orders SET status = ?, ${to === 'out_for_delivery' ? 'out_for_delivery_at' : 'in_transit_at'} = NOW() WHERE id = ?`, [to, order.id]);
      await execute('INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [order.id, to, req.user.id, 'Auto-transitioned during delivery', lat || null, lng || null]);
      order.status = to;
      dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: to });
    }

    // (straight from a warehouse too, e.g. collected there)
    if (!['in_transit', 'out_for_delivery'].includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot deliver from status '${order.status}'. Pickup must be completed first.` });
    }

    // If COD, mark as collected (no cash taken: not collected, as when the app says so)
    const codVal = (order.payment_method === 'cod' && cod_collected !== false && typed.amount !== 0) ? 1 : 0;
    const keepAmount = codVal === 1 && typed.amount > 0 && codCashReady();
    const resolvedSignatureUrl = sanitizeMediaUrl(signature_url) || (signature ? await saveBase64Signature(signature, order.id) : null);
    const safeProofUrl = sanitizeMediaUrl(proof_photo_url);

    await execute(
      `UPDATE orders SET
         status = 'delivered', delivered_at = NOW(),
         signature_url = COALESCE(?, signature_url),
         proof_of_delivery_url = COALESCE(?, proof_of_delivery_url),
         cod_collected = CASE WHEN payment_method = 'cod' THEN ? ELSE cod_collected END,
         cod_collected_at = CASE WHEN payment_method = 'cod' AND ? = 1 THEN NOW() ELSE cod_collected_at END,${keepAmount ? `
         cod_collected_amount = ?,` : ''}
         notes = COALESCE(?, notes)
       WHERE id = ? AND tenant_id = ?`,
      [resolvedSignatureUrl || null, safeProofUrl || null, codVal, codVal, ...(keepAmount ? [typed.amount] : []), notes || null, order.id, req.tenantId]
    );

    // Paid another way: the method (and the photo of the transfer or the card receipt) is saved before onOrderDelivered
    // below, so the cash limit never counts it. Cash keeps cod_paid_by empty, as every order before it
    const otherWay = codVal === 1 && paidBy !== 'cash';
    if (otherWay) {
      await ensurePaidByColumn();
      await execute('UPDATE orders SET cod_paid_by = ? WHERE id = ? AND tenant_id = ?', [paidBy, order.id, req.tenantId]);
      const proof = sanitizeMediaUrl(paid_proof_url);
      if (proof && proof.length <= 255) {
        await ensurePaidProofColumn()
          .then(() => execute('UPDATE orders SET cod_paid_proof_url = ? WHERE id = ? AND tenant_id = ?', [proof, order.id, req.tenantId]))
          .catch(e => console.error('[DriverApp] payment proof:', e.message));
      }
    }

    // Log status (with the cash taken when it isn't the planned amount, and how it was paid when it wasn't cash)
    const short = typed.amount !== null && typed.amount < planned;
    const cashNote = short ? `Cash collected ${typed.amount.toFixed(2)} of ${planned.toFixed(2)}.` : '';
    const payNote = otherWay ? `Paid by ${paidBy.replace('_', ' ')} at the door.` : '';
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, 'delivered', req.user.id, `Delivered by driver. ${cashNote} ${payNote} ${notes || ''}`.replace(/\s+/g, ' ').trim(), lat || null, lng || null]
    );
    // Customer messages + the team's bell (this path sent WhatsApp only)
    notifyStatusChange({ orderId: order.id, status: 'delivered', tenantId: req.tenantId, changedBy: req.user.id });
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'delivered' });

    // Update driver stats
    await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [driver.id]);

    // Invoice, driver earning (#201), COD ledger, packages and stops
    await onOrderDelivered({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id, codCollected: codVal === 1 });
    if (short) {
      tellCashShort({ tenantId: req.tenantId, orderId: order.id, orderNumber: order.order_number, driverName: driver.full_name, collected: typed.amount, planned });
    }

    // Release driver if no more active orders
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','pickup_assigned','in_transit','delivery_assigned','out_for_delivery','picked_up') AND id != ?",
      [driver.id, order.id]
    );
    if (activeCount.cnt === 0) {
      await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [driver.id]);
    }

    return res.json({ success: true, message: 'Order delivered successfully', ...(typed.amount !== null ? { cod_collected_amount: typed.amount } : {}), ...(codVal === 1 ? { paid_by: paidBy } : {}) });
  } catch (err) {
    console.error('[DriverApp] deliver error:', err);
    return res.status(500).json({ success: false, message: 'Failed to deliver order' });
  }
});

/**
 * POST /api/driver-app/orders/:orderId/fail
 * Mark order as failed
 * Body: { reason, lat, lng }
 */
router.post('/orders/:orderId/fail', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { reason, lat, lng } = req.body;
    if (!reason) return res.status(400).json({ success: false, message: 'reason is required' });
    const blocked = await deliveryBlock(req, driver, req.params.orderId);
    if (blocked) return res.status(blocked[0]).json(blocked[1]);

    const [order] = await query(
      "SELECT id, status FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?",
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!['assigned', 'accepted', 'pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'].includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot fail order in '${order.status}' status` });
    }

    await execute(
      "UPDATE orders SET status = 'failed', failed_at = NOW(), failure_reason = ? WHERE id = ? AND tenant_id = ?",
      [reason, order.id, req.tenantId]
    );

    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, 'failed', req.user.id, `Delivery failed: ${reason}`, lat || null, lng || null]
    );
    // Packages Failed and the invoice at the failed-delivery charge; customer messages + the team's bell
    await onOrderFailed({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id, reason });
    notifyStatusChange({ orderId: order.id, status: 'failed', tenantId: req.tenantId, changedBy: req.user.id });
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'failed' });

    // Release driver
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','pickup_assigned','in_transit','delivery_assigned','out_for_delivery','picked_up') AND id != ?",
      [driver.id, order.id]
    );
    if (activeCount.cnt === 0) {
      await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [driver.id]);
    }

    return res.json({ success: true, message: 'Order marked as failed' });
  } catch (err) {
    console.error('[DriverApp] fail order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update order' });
  }
});

/**
 * POST /api/driver-app/orders/:orderId/return
 * Mark order for return
 * Body: { reason, lat, lng }
 */
router.post('/orders/:orderId/return', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { reason, lat, lng } = req.body;
    const blocked = await deliveryBlock(req, driver, req.params.orderId);
    if (blocked) return res.status(blocked[0]).json(blocked[1]);

    const [order] = await query(
      "SELECT id, status FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?",
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!['picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'].includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot return order in '${order.status}' status. Pickup must be completed first.` });
    }

    await execute(
      "UPDATE orders SET status = 'returned', returned_at = NOW(), failure_reason = ? WHERE id = ? AND tenant_id = ?",
      [reason || 'Returned by driver', order.id, req.tenantId]
    );

    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, 'returned', req.user.id, `Return: ${reason || 'No reason'}`, lat || null, lng || null]
    );
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'returned' });
    await onOrderReturned({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id, reason: reason || null });
    notifyStatusChange({ orderId: order.id, status: 'returned', tenantId: req.tenantId, changedBy: req.user.id });

    // Release driver
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','pickup_assigned','in_transit','delivery_assigned','out_for_delivery','picked_up') AND id != ?",
      [driver.id, order.id]
    );
    if (activeCount.cnt === 0) {
      await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [driver.id]);
    }

    return res.json({ success: true, message: 'Order marked for return' });
  } catch (err) {
    console.error('[DriverApp] return order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to return order' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  J. ROUTE PROGRESS                                           ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/progress
 * Overall route progress for the driver today
 */
router.get('/progress', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const [progress] = await query(
      `SELECT
         COUNT(*) as total_orders,
         SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
         SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) as returned,
         SUM(CASE WHEN status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') THEN 1 ELSE 0 END) as remaining,
         SUM(total_stops) as total_stops_all,
         SUM(completed_stops) as completed_stops_all,
         COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee ELSE 0 END), 0) as earned,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' THEN ${codCashSql('o')} ELSE 0 END), 0) as cod_collected
       FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ? AND NOT ${SPLIT}
         AND DATE(o.created_at) = CURDATE()`,
      [driver.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        ...progress,
        completion_pct: progress.total_orders > 0
          ? Math.round(((progress.delivered + progress.failed + progress.returned) / progress.total_orders) * 100)
          : 0,
      },
    });
  } catch (err) {
    console.error('[DriverApp] progress error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load progress' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  K. LIVE LOCATION TRACKING                                   ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * POST /api/driver-app/location
 * Update driver GPS location (called every 10-30 seconds)
 * Body: { lat, lng, speed?, heading?, accuracy?, order_id? }
 */
router.post('/location', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { lat, lng, speed, heading, accuracy, order_id } = req.body;
    if (!lat || !lng) return res.status(400).json({ success: false, message: 'lat and lng are required' });

    await execute(
      'INSERT INTO driver_locations (driver_id, order_id, lat, lng, speed, heading, accuracy) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [driver.id, order_id || null, lat, lng, speed || null, heading || null, accuracy || null]
    );

    // ── Geofence arrival auto-detection ─────────────────────────
    // Check if driver is within radius of pickup or delivery point
    try {
      const dLat = parseFloat(lat), dLng = parseFloat(lng);
      if (Number.isFinite(dLat) && Number.isFinite(dLng)) {
        // Read configurable radius (default 200 meters)
        const [radiusSetting] = await query(
          "SELECT value FROM settings WHERE tenant_id = ? AND `key` = 'geofence_radius_meters'",
          [req.tenantId]
        );
        const RADIUS = parseInt(radiusSetting?.value, 10) || 200;

        // Get all active orders for this driver
        // (a pickup done for another driver's delivery counts as "accepted"; an order waiting for
        // another driver's pickup doesn't count for its delivery driver)
        const activeOrders = await query(
          `SELECT o.id, o.order_number, ${WORK_STATUS} AS status, o.pickup_status,
                  o.sender_lat, o.sender_lng, o.recipient_lat, o.recipient_lng,
                  o.is_multi_stop, ${warehouseColumnsReady() ? 'o.warehouse_id' : 'NULL AS warehouse_id'}
           FROM orders o
           WHERE o.tenant_id = ?
             AND ((o.driver_id = ? AND NOT ${SPLIT} AND o.status IN ('accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')) OR ${MY_PICKUP})`,
          [req.tenantId, driver.id, driver.id]
        );

        for (const ord of activeOrders) {
          // ── Pickup geofence: auto-mark "driver_arrived" at pickup ──
          if (['accepted', 'pickup_assigned'].includes(ord.status) && ord.sender_lat && ord.sender_lng &&
              (!ord.pickup_status || ord.pickup_status === 'en_route_to_pickup' || ord.pickup_status === 'pending_pickup')) {
            const distPickup = haversineMeters(dLat, dLng, parseFloat(ord.sender_lat), parseFloat(ord.sender_lng));
            if (distPickup <= RADIUS) {
              await execute(
                "UPDATE orders SET pickup_status = 'driver_arrived' WHERE id = ? AND pickup_status != 'driver_arrived' AND pickup_status != 'picked_up'",
                [ord.id]
              );
              await execute(
                'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
                [ord.id, ord.status, driver.user_id || driver.id, `Geofence: arrived at pickup (${Math.round(distPickup)}m)`, dLat, dLng]
              );
              // Update pickup_requests if exists
              await execute(
                `UPDATE pickup_requests SET status = 'arrived', arrived_at = NOW(), lat = ?, lng = ?
                 WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled','arrived')
                 ORDER BY id DESC LIMIT 1`,
                [dLat, dLng, ord.id, req.tenantId]
              );
              try {
                const io = getIO();
                io.to(`tenant:${req.tenantId}`).emit('order:geofence-arrival', {
                  orderId: ord.id, orderNumber: ord.order_number,
                  type: 'pickup', distance: Math.round(distPickup),
                  driverId: driver.id, timestamp: new Date().toISOString(),
                });
              } catch (_) {}
            }
          }

          // ── Delivery geofence: auto-mark arrival at delivery for single-stop ──
          if (!ord.is_multi_stop && ord.recipient_lat && ord.recipient_lng && onTheWay(ord)) {
            const distDelivery = haversineMeters(dLat, dLng, parseFloat(ord.recipient_lat), parseFloat(ord.recipient_lng));
            if (distDelivery <= RADIUS) {
              // Log arrival — don't auto-deliver (driver still needs to confirm + capture POD)
              await execute(
                'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
                [ord.id, ord.status, driver.user_id || driver.id, `Geofence: arrived at delivery (${Math.round(distDelivery)}m)`, dLat, dLng]
              );
              try {
                const io = getIO();
                io.to(`tenant:${req.tenantId}`).emit('order:geofence-arrival', {
                  orderId: ord.id, orderNumber: ord.order_number,
                  type: 'delivery', distance: Math.round(distDelivery),
                  driverId: driver.id, timestamp: new Date().toISOString(),
                });
              } catch (_) {}
            }
          }

          // ── Multi-stop geofence: auto-mark current stop as arrived ──
          if (ord.is_multi_stop && onTheWay(ord)) {
            const [nextStop] = await query(
              `SELECT id, lat, lng, sequence_number, contact_name
               FROM order_stops
               WHERE order_id = ? AND status = 'pending' AND lat IS NOT NULL AND lng IS NOT NULL
               ORDER BY sequence_number ASC LIMIT 1`,
              [ord.id]
            );
            if (nextStop) {
              const distStop = haversineMeters(dLat, dLng, parseFloat(nextStop.lat), parseFloat(nextStop.lng));
              if (distStop <= RADIUS) {
                await execute(
                  "UPDATE order_stops SET status = 'arrived', arrived_at = NOW() WHERE id = ? AND status = 'pending'",
                  [nextStop.id]
                );
                await execute(
                  'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
                  [ord.id, ord.status, driver.user_id || driver.id,
                   `Geofence: arrived at stop #${nextStop.sequence_number} "${nextStop.contact_name || ''}" (${Math.round(distStop)}m)`,
                   dLat, dLng]
                );
                try {
                  const io = getIO();
                  io.to(`tenant:${req.tenantId}`).emit('order:geofence-arrival', {
                    orderId: ord.id, orderNumber: ord.order_number,
                    type: 'stop', stopId: nextStop.id, stopNumber: nextStop.sequence_number,
                    distance: Math.round(distStop),
                    driverId: driver.id, timestamp: new Date().toISOString(),
                  });
                } catch (_) {}
              }
            }
          }
        }
      }
    } catch (geoErr) {
      console.error('[DriverApp] geofence check error:', geoErr.message);
      /* geofence is non-critical — don't fail the location update */
    }

    // Customers following this driver's parcels see the move at once (their page also polls).
    // Only the position: not which driver, nor their other orders.
    try {
      // (a parcel another driver collected shows this driver only once they are out to deliver it;
      // a parcel waiting in a warehouse shows no driver)
      const live = await query(
        `SELECT o.tracking_token FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ?
           AND o.status IN ('picked_up','in_transit','out_for_delivery') AND NOT ${atWarehouseSql('o')}
           AND (o.status IN ('in_transit','out_for_delivery') OR o.pickup_driver_explicit = 0 OR o.pickup_driver_id IS NULL OR o.pickup_driver_id = o.driver_id)`,
        [driver.id, req.tenantId]
      );
      if (live.length) {
        const io = getIO();
        const position = { lat: parseFloat(lat), lng: parseFloat(lng), heading: heading ?? null, timestamp: new Date().toISOString() };
        for (const o of live) io.to(`track:${o.tracking_token}`).emit('driver:location', position);
      }
    } catch (_) { /* sockets are not critical */ }

    return res.json({ success: true, message: 'Location updated' });
  } catch (err) {
    console.error('[DriverApp] location error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update location' });
  }
});

/**
 * POST /api/driver-app/location/batch
 * Submit multiple GPS points (offline buffer flush)
 * Body: { points: [{ lat, lng, speed?, heading?, accuracy?, recorded_at }] }
 */
router.post('/location/batch', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { points } = req.body;
    if (!Array.isArray(points) || !points.length) {
      return res.status(400).json({ success: false, message: 'points array is required' });
    }

    // Nov 14 2026 (docs/driver-location-batch-2026-11): the app sends each point's time as ISO text
    // ("2026-11-14T06:46:45.287Z"), which MySQL refused, so the whole batch failed, the app sent it again and again and every
    // point in it was lost. The time now goes in as a Date, as the fallback always did (the server and the database keep UTC);
    // one it can't read, or more than 10 minutes ahead, takes the time it arrived. A bad point is skipped, not the batch. At
    // most the last 500 points of a batch are kept.
    const now = Date.now();
    const pointTime = (v) => {
      const d = v ? new Date(v) : null;
      return d && !Number.isNaN(d.getTime()) && d.getTime() <= now + 10 * 60e3 ? d : new Date(now);
    };
    const num = (v) => { const n = Number(v); return v == null || v === '' || !Number.isFinite(n) ? null : n; };
    let inserted = 0, skipped = 0, logged = false;
    for (const pt of points.slice(-500)) {
      const lat = num(pt?.lat), lng = num(pt?.lng);
      if (!lat || !lng || Math.abs(lat) > 90 || Math.abs(lng) > 180) { skipped++; continue; }
      try {
        await execute(
          'INSERT INTO driver_locations (driver_id, lat, lng, speed, heading, accuracy, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [driver.id, lat, lng, num(pt.speed), num(pt.heading), num(pt.accuracy), pointTime(pt.recorded_at)]
        );
        inserted++;
      } catch (err) {
        skipped++;
        if (!logged) { logged = true; console.error('[DriverApp] location batch point skipped:', err.message); }
      }
    }
    skipped += Math.max(0, points.length - 500);

    return res.json({ success: true, message: `${inserted} points recorded`, inserted, skipped });
  } catch (err) {
    console.error('[DriverApp] location batch error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record locations' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  L. NOTIFICATIONS & COMMUNICATION                            ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/notifications
 * Get driver's notifications
 */
router.get('/notifications', async (req, res) => {
  try {
    const { page = 1, limit = 30, unread_only } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = 'user_id = ?';
    const params = [req.user.id];
    if (unread_only === 'true') {
      where += ' AND is_read = 0';
    }

    const rows = await query(
      `SELECT * FROM user_notifications WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );

    const [{ total }] = await query(`SELECT COUNT(*) as total FROM user_notifications WHERE ${where}`, params);
    const [{ unread }] = await query('SELECT COUNT(*) as unread FROM user_notifications WHERE user_id = ? AND is_read = 0', [req.user.id]);

    return res.json({ success: true, data: rows, unread, pagination: { page: parseInt(page), limit: parseInt(limit), total } });
  } catch (err) {
    console.error('[DriverApp] notifications error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load notifications' });
  }
});

/**
 * PATCH /api/driver-app/notifications/:id/read
 * Mark a notification as read
 */
router.patch('/notifications/:id/read', async (req, res) => {
  try {
    await execute('UPDATE user_notifications SET is_read = 1 WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    return res.json({ success: true, message: 'Marked as read' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update' });
  }
});

/**
 * POST /api/driver-app/notifications/read-all
 * Mark all notifications as read
 */
router.post('/notifications/read-all', async (req, res) => {
  try {
    await execute('UPDATE user_notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0', [req.user.id]);
    return res.json({ success: true, message: 'All marked as read' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update' });
  }
});

/**
 * POST /api/driver-app/device-token
 * Register push notification device token
 * Body: { device_token, platform: 'ios'|'android', device_info? }
 */
router.post('/device-token', async (req, res) => {
  try {
    const { device_token, platform, device_info } = req.body;
    if (!device_token) return res.status(400).json({ success: false, message: 'device_token is required' });

    // Upsert — deactivate old tokens for this user, insert new one
    await execute('UPDATE device_tokens SET is_active = 0 WHERE user_id = ? AND tenant_id = ?', [req.user.id, req.tenantId]);
    await execute(
      `INSERT INTO device_tokens (tenant_id, user_id, device_token, platform, device_info, is_active)
       VALUES (?, ?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE device_token = VALUES(device_token), platform = VALUES(platform), device_info = VALUES(device_info), is_active = 1`,
      [req.tenantId, req.user.id, device_token, platform || 'android', device_info || null]
    );

    return res.json({ success: true, message: 'Device token registered' });
  } catch (err) {
    console.error('[DriverApp] device-token error:', err);
    return res.status(500).json({ success: false, message: 'Failed to register device token' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  M. DELIVERY HISTORY                                         ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/history
 * Completed deliveries with filters
 */
router.get('/history', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { status, date_from, date_to, page = 1, limit = 30 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = "o.driver_id = ? AND o.tenant_id = ? AND o.status IN ('delivered','failed','returned')";
    const params = [driver.id, req.tenantId];

    if (status) { where += ' AND o.status = ?'; params.push(status); }
    if (date_from) { where += ' AND DATE(o.delivered_at) >= ?'; params.push(date_from); }
    if (date_to) { where += ' AND DATE(o.delivered_at) <= ?'; params.push(date_to); }

    // paid_by: how a cash order was paid at the door when it wasn't cash (driver app 2.0.3 says "by card" in History)
    await ensurePaidByColumn().catch(() => {});
    const orders = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.recipient_name, o.recipient_address, o.recipient_emirate,
              o.payment_method, o.cod_amount, o.delivery_fee, o.cod_paid_by AS paid_by,
              o.delivered_at, o.failed_at, o.returned_at, o.failure_reason,
              o.signature_url, o.proof_of_delivery_url,
              c.full_name AS client_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE ${where}
       ORDER BY COALESCE(o.delivered_at, o.failed_at, o.returned_at) DESC
       LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );

    const [{ total }] = await query(`SELECT COUNT(*) as total FROM orders o WHERE ${where}`, params);

    return res.json({ success: true, data: orders, pagination: { page: parseInt(page), limit: parseInt(limit), total } });
  } catch (err) {
    console.error('[DriverApp] history error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load history' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  N. DRIVER WALLET / EARNINGS                                 ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/earnings
 * Driver's earnings summary and list.
 * Release 2.1f-a (DRIVERPAY.md D116): only the earnings recorded for the driver (what a closing pays), never one worked
 * out here; with no pay rule it used to show the whole delivery fee as theirs. Cancelled ones are left out, and a fine
 * counts against them.
 */
router.get('/earnings', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { date_from, date_to, page = 1, limit = 30 } = req.query;
    const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 30));
    const offset = (Math.max(1, parseInt(page, 10) || 1) - 1) * lim;
    const signed = "CASE WHEN COALESCE(earning_type, 'delivery') = 'penalty' THEN -ABS(net_amount) ELSE net_amount END";

    let where = "de.tenant_id = ? AND de.driver_id = ? AND de.status <> 'cancelled'";
    const params = [req.tenantId, driver.id];
    if (date_from) { where += ' AND de.created_at >= ?'; params.push(date_from); }
    if (date_to) { where += ' AND de.created_at <= ?'; params.push(date_to + ' 23:59:59'); }

    let earnings = [], total = 0;
    let summary = { total_earned: 0, total_paid: 0, total_pending: 0 };
    try {
      earnings = await query(
        `SELECT de.*, o.order_number FROM driver_earnings de
         LEFT JOIN orders o ON de.order_id = o.id
         WHERE ${where}
         ORDER BY de.created_at DESC, de.id DESC LIMIT ${lim} OFFSET ${offset}`,
        params
      );
      const [cnt] = await query(`SELECT COUNT(*) AS n FROM driver_earnings de WHERE ${where}`, params);
      total = Number(cnt?.n) || 0;
      const [sumRow] = await query(
        `SELECT COALESCE(SUM(${signed}), 0) as total_earned,
                COALESCE(SUM(CASE WHEN status = 'paid' THEN ${signed} ELSE 0 END), 0) as total_paid,
                COALESCE(SUM(CASE WHEN status = 'pending' THEN ${signed} ELSE 0 END), 0) as total_pending
         FROM driver_earnings WHERE tenant_id = ? AND driver_id = ? AND status <> 'cancelled'`,
        [req.tenantId, driver.id]
      );
      summary = { total_earned: Number(sumRow.total_earned), total_paid: Number(sumRow.total_paid), total_pending: Number(sumRow.total_pending) };
    } catch { /* driver_earnings table may not exist */ }

    return res.json({ success: true, data: earnings, summary, pagination: { page: parseInt(page, 10) || 1, limit: lim, total } });
  } catch (err) {
    console.error('[DriverApp] earnings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load earnings' });
  }
});

/**
 * GET /api/driver-app/earnings/daily
 * Daily earnings: the deliveries and the cash collected each day, and what the driver earned (the earnings recorded
 * that day: deliveries, pickups, bonuses, less fines; release 2.1f-a, D116).
 */
router.get('/earnings/daily', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const days = Math.min(366, Math.max(1, parseInt(req.query.days, 10) || 30));

    const orderRows = await query(
      `SELECT DATE(o.delivered_at) as date, COUNT(*) AS deliveries,
              COALESCE(SUM(CASE WHEN o.payment_method = 'cod' THEN ${codCashSql('o')} ELSE 0 END), 0) AS cod_collected
       FROM orders o
       WHERE o.driver_id = ? AND o.tenant_id = ? AND o.status = 'delivered'
         AND o.delivered_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
       GROUP BY DATE(o.delivered_at)`,
      [driver.id, req.tenantId, days]
    );

    let earnRows = [];
    try {
      earnRows = await query(
        `SELECT DATE(created_at) as date,
                COALESCE(SUM(CASE WHEN COALESCE(earning_type, 'delivery') = 'penalty' THEN -ABS(net_amount) ELSE net_amount END), 0) as earned
         FROM driver_earnings
         WHERE driver_id = ? AND tenant_id = ? AND status <> 'cancelled'
           AND created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
         GROUP BY DATE(created_at)`,
        [driver.id, req.tenantId, days]
      );
    } catch { /* driver_earnings table may not exist */ }

    const dateMap = {};
    const at = (d) => (dateMap[d] ||= { date: d, deliveries: 0, earned: 0, cod_collected: 0 });
    for (const r of orderRows) {
      if (!r.date) continue;
      const x = at(r.date);
      x.deliveries = Number(r.deliveries) || 0;
      x.cod_collected = Math.round((parseFloat(r.cod_collected) || 0) * 100) / 100;
    }
    for (const r of earnRows) {
      if (!r.date) continue;
      at(r.date).earned = Math.round((Number(r.earned) || 0) * 100) / 100;
    }
    const rows = Object.values(dateMap).sort((a, b) => (b.date > a.date ? 1 : -1));
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[DriverApp] daily earnings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load daily earnings' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  O. SETTINGS & DEVICE                                        ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * GET /api/driver-app/settings
 * Get tenant-level settings relevant to driver (branding, COD rules, etc.)
 */
router.get('/settings', async (req, res) => {
  try {
    const [tenant] = await query(
      'SELECT id, name, slug, logo_url, logo_url_white, currency, settings FROM tenants WHERE id = ?',
      [req.tenantId]
    );
    if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found' });

    let settings = tenant.settings || {};
    if (typeof settings === 'string') try { settings = JSON.parse(settings); } catch { settings = {}; }

    // Settings › Delivery › Driver App Requirements saves to the settings table (not tenants.settings)
    const reqRows = await query(
      "SELECT `key`, `value` FROM settings WHERE tenant_id = ? AND `key` IN ('require_signature', 'require_photo_proof', 'require_barcode_scan')",
      [req.tenantId]
    );
    // These rules are a Growth feature (proof_of_custody); values saved during a trial don't carry over to Starter
    const custodyAllowed = !req.subscription || req.subscription.bypass || !!req.subscription.features?.proof_of_custody;
    for (const row of reqRows) settings[row.key] = custodyAllowed && (row.value === 'true' || row.value === '1');

    // Get plan-based photo limit
    const photoLimit = req.subscription?.features?.photo_capture_limit || 5;

    // Driver app 2.0.0 to 2.0.4 cannot send any photo: Expo SDK 58's fetch throws on the app's file part before the
    // request leaves the phone, so a required door photo (or bank transfer receipt) blocked every delivery (Velora,
    // Nov 23 2026). Those apps are told both photos are optional; 1.x and 2.0.5+ get the company's own rules.
    // The same apps are told the package scan is optional too (owner, Nov 24 2026): 2.0.0 to 2.0.3 can't match a shop's
    // own label on a multi parcel order, and the scan is enforced only inside the app (no route checks it).
    const photoBroken = /^2\.0\.[0-4]$/.test(String(req.get('X-App-Version') || '').trim());

    return res.json({
      success: true,
      data: {
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug, logo_url: tenant.logo_url, logo_url_white: tenant.logo_url_white },
        settings: {
          require_signature: settings.require_signature || false,
          require_photo_proof: photoBroken ? false : (settings.require_photo_proof || false),
          require_barcode_scan: photoBroken ? false : (settings.require_barcode_scan || false),
          auto_cod_collect: settings.auto_cod_collect !== false,
          navigation_provider: settings.navigation_provider || 'google_maps',
          language: settings.driver_app_language || 'en',
          currency: tenant.currency || settings.currency || 'AED',
          photo_capture_limit: photoLimit,
          max_photo_size_mb: 10,
          allowed_photo_types: ['jpg', 'jpeg', 'png', 'webp'],
          // How a customer may pay a cash on delivery order at the door (driver app 2.0.3: the choice shows when this is
          // here; POST /orders/:id/deliver paid_by). A bank transfer needs a photo of it, a card receipt is optional
          door_methods: ['cash', 'bank_transfer', 'card'],
          door_proof: { bank_transfer: photoBroken ? 'optional' : 'required', card: 'optional' },
        },
      },
    });
  } catch (err) {
    console.error('[DriverApp] settings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load settings' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  P. SHIFT & AVAILABILITY                                     ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/**
 * POST /api/driver-app/go-online
 * Toggle driver to available
 */
router.post('/go-online', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [driver.id]);
    return res.json({ success: true, message: 'You are now online', status: 'available' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to go online' });
  }
});

/**
 * POST /api/driver-app/go-offline
 * Toggle driver to offline
 */
router.post('/go-offline', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    // Check for active orders
    const [active] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','pickup_assigned','in_transit','delivery_assigned','out_for_delivery','picked_up')",
      [driver.id]
    );
    if (active.cnt > 0) {
      return res.status(400).json({ success: false, message: `Cannot go offline — ${active.cnt} active order(s)` });
    }

    await execute("UPDATE drivers SET status = 'offline' WHERE id = ?", [driver.id]);
    return res.json({ success: true, message: 'You are now offline', status: 'offline' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to go offline' });
  }
});

/**
 * POST /api/driver-app/on-break
 * Toggle driver to on_break
 */
router.post('/on-break', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    await execute("UPDATE drivers SET status = 'on_break' WHERE id = ?", [driver.id]);
    return res.json({ success: true, message: 'You are on break', status: 'on_break' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

/**
 * POST /api/driver-app/logout
 * Logout — set driver offline, invalidate device token
 */
router.post('/logout', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (driver) {
      await execute("UPDATE drivers SET status = 'offline' WHERE id = ?", [driver.id]);
    }
    // Deactivate device tokens
    await execute('UPDATE device_tokens SET is_active = 0 WHERE user_id = ? AND tenant_id = ?', [req.user.id, req.tenantId]);
    // The session ends on the server too (lib/auth-sessions.js)
    if (req.sessionId) await revokeSession(req.sessionId, 'logout').catch(() => {});

    return res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Logout failed' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  Q. SUPPORT & HELP                                            ║
   ╚═══════════════════════════════════════════════════════════════╝ */

/** The ticket is the driver's (source driver_app) and its last message is theirs: the super admin
 *  ticket list sorts and flags on these. Never fails the driver's request. */
async function markDriverTicket(ticketId) {
  await execute("UPDATE support_tickets SET source = COALESCE(source, 'driver_app'), last_message_at = NOW(3), last_message_by = 'driver' WHERE id = ?", [ticketId])
    .catch(e => console.warn('[DriverApp] ticket activity:', e.message));
}

/**
 * POST /api/driver-app/support/ticket
 * Create a support ticket
 */
router.post('/support/ticket', async (req, res) => {
  try {
    const driver = await getDriver(req);
    const { subject, description, priority, order_id } = req.body;
    // Accept both 'category' and 'type' (mobile app sends 'type')
    const category = req.body.category || req.body.type;
    if (!subject) return res.status(400).json({ success: false, message: 'Subject is required' });

    const validCategories = ['bug', 'feature_request', 'billing', 'account', 'technical', 'other',
                             'order_issue', 'app_bug', 'payment', 'navigation'];
    const validPriorities = ['low', 'medium', 'high', 'critical'];

    const finalCategory = validCategories.includes(category) ? category : 'other';
    const finalPriority = validPriorities.includes(priority) ? priority : 'medium';

    const result = await execute(
      `INSERT INTO support_tickets (tenant_id, tenant_name, user_id, user_name, subject, description, category, priority)
       VALUES (?, (SELECT name FROM tenants WHERE id = ?), ?, ?, ?, ?, ?, ?)`,
      [
        req.tenantId, req.tenantId,
        req.user.id,
        driver ? driver.full_name : req.user.username,
        subject,
        description || `${subject}${order_id ? ` (Order #${order_id})` : ''}`,
        finalCategory,
        finalPriority,
      ]
    );

    await markDriverTicket(result.insertId);

    return res.json({
      success: true,
      message: 'Support ticket created',
      data: {
        id: result.insertId,
        subject,
        description: description || `${subject}${order_id ? ` (Order #${order_id})` : ''}`,
        category: finalCategory,
        priority: finalPriority,
        status: 'open',
        created_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[DriverApp] support ticket error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create ticket' });
  }
});

/**
 * POST /api/driver-app/support/report-issue
 * Quick issue report (vehicle breakdown, accident, wrong package, etc.)
 */
router.post('/support/report-issue', async (req, res) => {
  try {
    const driver = await getDriver(req);
    const { issue_type, description, order_id, lat, lng } = req.body;
    if (!issue_type) return res.status(400).json({ success: false, message: 'issue_type is required' });

    const validTypes = ['vehicle_breakdown', 'accident', 'wrong_package', 'app_bug', 'safety_concern', 'other'];
    const type = validTypes.includes(issue_type) ? issue_type : 'other';

    const subject = `[Driver Issue] ${type.replace(/_/g, ' ').toUpperCase()}${order_id ? ` — Order #${order_id}` : ''}`;
    const fullDesc = [
      description || 'No details provided',
      order_id ? `Order ID: ${order_id}` : null,
      lat && lng ? `Location: ${lat}, ${lng}` : null,
      `Driver: ${driver ? driver.full_name : req.user.username} (ID: ${driver ? driver.id : 'N/A'})`,
    ].filter(Boolean).join('\n');

    const result = await execute(
      `INSERT INTO support_tickets (tenant_id, tenant_name, user_id, user_name, subject, description, category, priority)
       VALUES (?, (SELECT name FROM tenants WHERE id = ?), ?, ?, ?, ?, 'technical', 'high')`,
      [
        req.tenantId, req.tenantId,
        req.user.id,
        driver ? driver.full_name : req.user.username,
        subject,
        fullDesc,
      ]
    );

    await markDriverTicket(result.insertId);

    // Update driver location if provided
    if (driver && lat && lng) {
      await execute(
        `INSERT INTO driver_locations (driver_id, lat, lng) VALUES (?, ?, ?)`,
        [driver.id, lat, lng]
      );
    }

    return res.json({
      success: true,
      message: 'Issue reported to dispatch',
      ticket_id: result.insertId,
      issue_type: type,
    });
  } catch (err) {
    console.error('[DriverApp] report issue error:', err);
    return res.status(500).json({ success: false, message: 'Failed to report issue' });
  }
});

/**
 * GET /api/driver-app/support/tickets
 * List driver's own support tickets
 */
router.get('/support/tickets', async (req, res) => {
  try {
    const { page = 1, limit = 20, status } = req.query;
    const offset = (page - 1) * limit;

    let where = 'WHERE st.user_id = ? AND st.tenant_id = ?';
    const params = [req.user.id, req.tenantId];

    if (status) {
      where += ' AND st.status = ?';
      params.push(status);
    }

    const tickets = await query(
      `SELECT st.id, st.subject, st.category, st.priority, st.status, st.created_at, st.updated_at,
              st.resolution, st.resolved_at
       FROM support_tickets st
       ${where}
       ORDER BY st.created_at DESC
       LIMIT ? OFFSET ?`,
      [...params, Number(limit), offset]
    );

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM support_tickets st ${where}`, params
    );

    return res.json({
      success: true,
      data: tickets,
      pagination: { page: Number(page), limit: Number(limit), total },
    });
  } catch (err) {
    console.error('[DriverApp] list tickets error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch tickets' });
  }
});

/**
 * GET /api/driver-app/support/tickets/:id
 * Get single ticket detail with replies
 */
router.get('/support/tickets/:id', async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const [ticket] = await query(
      `SELECT st.id, st.subject, st.description, st.category, st.priority, st.status,
              st.resolution, st.resolved_at, st.created_at, st.updated_at
       FROM support_tickets st
       WHERE st.id = ? AND st.user_id = ? AND st.tenant_id = ?`,
      [ticketId, req.user.id, req.tenantId]
    );
    if (!ticket) return res.status(404).json({ success: false, message: 'Ticket not found' });

    // Support's internal notes stay in the super admin panel
    const replies = await query(
      `SELECT id, sender_type, sender_name, message, created_at
       FROM ticket_replies
       WHERE ticket_id = ?${(await hasInternalNotesColumn()) ? ' AND is_internal = 0' : ''}
       ORDER BY created_at ASC`,
      [ticketId]
    );

    return res.json({
      success: true,
      data: { ...ticket, replies },
    });
  } catch (err) {
    console.error('[DriverApp] ticket detail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch ticket' });
  }
});

/**
 * POST /api/driver-app/support/tickets/:id/reply
 * Driver replies to a ticket
 */
router.post('/support/tickets/:id/reply', async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const { message } = req.body;
    if (!message?.trim()) return res.status(400).json({ success: false, message: 'Message is required' });

    // Verify ticket belongs to this driver
    const [ticket] = await query(
      'SELECT id, status FROM support_tickets WHERE id = ? AND user_id = ? AND tenant_id = ?',
      [ticketId, req.user.id, req.tenantId]
    );
    if (!ticket) return res.status(404).json({ success: false, message: 'Ticket not found' });
    if (ticket.status === 'closed') return res.status(400).json({ success: false, message: 'Cannot reply to a closed ticket' });

    const driver = await getDriver(req);
    const senderName = driver ? driver.full_name : req.user.username;

    const result = await execute(
      `INSERT INTO ticket_replies (ticket_id, sender_type, sender_id, sender_name, message)
       VALUES (?, 'driver', ?, ?, ?)`,
      [ticketId, req.user.id, senderName, message.trim()]
    );

    // Reopen ticket if it was resolved/waiting
    if (['resolved', 'waiting'].includes(ticket.status)) {
      await execute('UPDATE support_tickets SET status = "open" WHERE id = ?', [ticketId]);
    }
    await markDriverTicket(ticketId);

    return res.json({
      success: true,
      message: 'Reply sent',
      data: {
        id: result.insertId,
        sender_type: 'driver',
        sender_name: senderName,
        message: message.trim(),
        created_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[DriverApp] ticket reply error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send reply' });
  }
});

/**
 * GET /api/driver-app/help
 * Return FAQ/help content for the driver app
 */
router.get('/help', async (req, res) => {
  try {
    const faqs = [
      {
        category: 'Getting Started',
        items: [
          { q: 'How do I go online?', a: 'From the Dashboard, tap the status toggle to switch to "Available". This tells dispatch you are ready for assignments.' },
          { q: 'How do I view my assigned orders?', a: 'Tap the "Orders" tab at the bottom. You can filter by status (Assigned, In Transit, etc.).' },
          { q: 'How do I navigate to a delivery address?', a: 'Open an order detail, then tap the "Navigate" button. It will open Google Maps or Waze with directions.' },
        ],
      },
      {
        category: 'Pickup',
        items: [
          { q: 'What is the pickup flow?', a: 'Tap "En Route" when heading to pickup → "Arrived" when you get there → Scan/verify packages → "Confirm Pickup" to collect.' },
          { q: 'What if the sender is not available?', a: 'Tap "Failed Pickup" and select the reason. The order will return to dispatch for rescheduling.' },
          { q: 'Do I need to scan barcodes at pickup?', a: 'If your company requires it (check Settings), yes. Use "Batch Scan" to scan all packages quickly.' },
        ],
      },
      {
        category: 'Delivery',
        items: [
          { q: 'How do I start a delivery?', a: 'From the order detail, tap "Start Delivery". This changes the status to "In Transit" and notifies the recipient.' },
          { q: 'What if the customer refuses?', a: 'Tap "Fail" on the order or stop, select "Customer refused" as the reason.' },
          { q: 'Can I skip a stop and come back later?', a: 'Yes, tap "Skip" on any stop. It remains pending and you can attempt it again later.' },
          { q: 'Do I need to take photos?', a: 'Check Settings → "Require Photo Proof". If enabled, you must upload a proof photo before completing delivery.' },
        ],
      },
      {
        category: 'COD (Cash on Delivery)',
        items: [
          { q: 'How do I collect COD?', a: 'After delivering a COD order, tap "Collect COD" and confirm the amount. Keep the cash safe until end-of-day settlement.' },
          { q: 'What if the customer pays a different amount?', a: 'You can edit the collected amount, but note the discrepancy. Contact dispatch if needed.' },
          { q: 'How do I see my total COD?', a: 'Go to "COD" tab → "Daily Summary" to see collected, pending, and settled amounts.' },
        ],
      },
      {
        category: 'Account & Support',
        items: [
          { q: 'How do I change my password?', a: 'Go to Profile → Change Password. You need your current password to set a new one.' },
          { q: 'I forgot my password', a: 'On the login screen, tap "Forgot Password", enter your phone/email, and follow the reset instructions.' },
          { q: 'How do I report an issue?', a: 'Tap the "Help" icon on any screen → "Report Issue" → select the type and describe the problem.' },
          { q: 'My app is not syncing', a: 'Check your internet connection. The app queues actions offline and syncs automatically when back online.' },
        ],
      },
    ];

    return res.json({ success: true, faqs });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch help content' });
  }
});


/* ── Multer error handler ──────────────────────────────────── */
router.use((err, _req, res, _next) => {
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ success: false, message: 'File too large' });
  }
  return res.status(400).json({ success: false, message: err.message || 'Upload error' });
});

/* ════════════════════════════════════════════════════════════════════
   N. Refresh tokens (S5)  +  Phone-verify (S4)  +  App config (DM11)
   Added 2026-04-22.  Refresh-token flow is OPT-IN: the legacy /login
   continues to issue long-lived JWTs, /login-v2 issues a short-lived
   access token + a long-lived refresh token.  Clients can migrate
   incrementally without breaking existing builds.
   ═══════════════════════════════════════════════════════════════════ */

const REFRESH_TTL_DAYS  = parseInt(process.env.DRIVER_REFRESH_TTL_DAYS  || '30', 10);
const ACCESS_TTL_SHORT  = process.env.DRIVER_ACCESS_TTL_SHORT || '1h';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function issueRefreshToken({ tenantId, driverId, userId, ua, ip }) {
  const raw = crypto.randomBytes(48).toString('base64url');
  const hash = sha256(raw);
  const expiresAt = new Date(Date.now() + REFRESH_TTL_DAYS * 86400000);
  await execute(
    `INSERT INTO driver_refresh_tokens (tenant_id, driver_id, user_id, token_hash, user_agent, ip, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [tenantId, driverId, userId, hash, ua?.slice(0,255) || null, ip || null, expiresAt]
  );
  return { refresh_token: raw, expires_at: expiresAt.toISOString() };
}

/* ── POST /api/driver-app/refresh — exchange refresh for new access token ── */
router.post('/refresh', driverLoginLimiter, async (req, res) => {
  try {
    const { refresh_token } = req.body || {};
    if (!refresh_token) return res.status(400).json({ success: false, message: 'refresh_token required' });
    const hash = sha256(refresh_token);
    const [row] = await query(
      `SELECT rt.*, u.id AS uid, u.username, u.role, u.tenant_id, u.is_active, u.permissions,
              ${driverBlockedSql('u')} AS driver_blocked
         FROM driver_refresh_tokens rt
         JOIN users u ON u.id = rt.user_id
        WHERE rt.token_hash = ? LIMIT 1`,
      [hash]
    );
    if (!row || row.revoked_at || new Date(row.expires_at) < new Date()) {
      return res.status(401).json({ success: false, message: 'Invalid or expired refresh token' });
    }
    if (isBlocked(row.driver_blocked)) {
      await execute('UPDATE driver_refresh_tokens SET revoked_at = NOW() WHERE id = ?', [row.id]);
      return res.status(401).json(driverDeactivatedBody());
    }
    if (!row.is_active) return res.status(403).json({ success: false, message: 'Account inactive' });

    // Rotate: revoke the old token and issue a fresh pair.
    await execute('UPDATE driver_refresh_tokens SET revoked_at = NOW() WHERE id = ?', [row.id]);
    const newAccess = jwt.sign(
      { id: row.uid, username: row.username, role: row.role, tenant_id: row.tenant_id, permissions: row.permissions },
      authConfig.jwt.secret,
      { expiresIn: ACCESS_TTL_SHORT }
    );
    const newRefresh = await issueRefreshToken({
      tenantId: row.tenant_id, driverId: row.driver_id, userId: row.uid,
      ua: req.headers['user-agent'], ip: req.ip,
    });
    res.json({ success: true, token: newAccess, ...newRefresh });
  } catch (err) {
    console.error('[DriverApp] /refresh error:', err);
    res.status(500).json({ success: false, message: 'Refresh failed' });
  }
});

/* ── POST /api/driver-app/logout — revoke a refresh token ── */
router.post('/logout', async (req, res) => {
  try {
    const { refresh_token } = req.body || {};
    if (refresh_token) {
      await execute('UPDATE driver_refresh_tokens SET revoked_at = NOW() WHERE token_hash = ? AND revoked_at IS NULL',
        [sha256(refresh_token)]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ── POST /api/driver-app/login-v2 — opt-in short-lived access + refresh ── */
router.post('/login-v2', authFailureIpLimiter, driverLoginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username and password required' });
    }
    const users = await query(
      `SELECT u.id, u.tenant_id, u.username, u.email, u.password, u.role, u.is_active, u.permissions,
              d.id AS driver_id, ${driverBlockedSql('u')} AS driver_blocked
         FROM users u
         LEFT JOIN drivers d ON d.user_id = u.id
        WHERE u.role = 'driver'
          AND (u.username = ? OR u.email = ? OR d.phone = ? OR d.email = ?) LIMIT 1`,
      [username, username, username, username]
    );
    const u = users[0];
    // Password first (dummy compare when no match), then account state.
    const valid = await verifyLoginPassword(password, u?.password);
    if (!u || !valid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
    if (isBlocked(u.driver_blocked)) return res.status(403).json(driverDeactivatedBody());
    if (!u.is_active) return res.status(403).json({ success: false, message: 'Account inactive' });
    const access = jwt.sign(
      { id: u.id, username: u.username, role: u.role, tenant_id: u.tenant_id, permissions: u.permissions },
      authConfig.jwt.secret,
      { expiresIn: ACCESS_TTL_SHORT }
    );
    const refresh = await issueRefreshToken({
      tenantId: u.tenant_id, driverId: u.driver_id, userId: u.id,
      ua: req.headers['user-agent'], ip: req.ip,
    });
    await execute('UPDATE users SET last_login_at = NOW() WHERE id = ?', [u.id]);
    res.json({ success: true, token: access, ...refresh });
  } catch (err) {
    console.error('[DriverApp] /login-v2 error:', err);
    res.status(500).json({ success: false, message: 'Login failed' });
  }
});

/* ── S4 — Phone verification (lightweight, opt-in) ──
   POST /api/driver-app/verify-phone/send  { driver_id }
   POST /api/driver-app/verify-phone/check { driver_id, code } */
const phoneVerifyOtps = new Map(); // driverId → { code, expires }
router.post('/verify-phone/send', driverOtpLimiter, async (req, res) => {
  try {
    // The caller's own driver row (2026-11-14: it took driver_id from the body, so a driver could act on another's phone)
    const driver_id = (await getDriver(req))?.id;
    if (!driver_id) return res.status(404).json({ success: false, message: 'Driver profile not found' });
    const [d] = await query(
      'SELECT id, phone FROM drivers WHERE id = ? AND tenant_id = ? LIMIT 1',
      [driver_id, req.tenantId]
    );
    if (!d) return res.status(404).json({ success: false, message: 'Driver not found' });
    const code = crypto.randomInt(100000, 999999).toString();
    phoneVerifyOtps.set(d.id, { code, expires: Date.now() + 10 * 60 * 1000 });
    if (process.env.LOG_OTP_SECRET === 'true') console.log(`[VerifyPhone] driver ${d.id}: ${code}`);
    // TODO: wire SMS provider; until then return 200 with a hint flag for dev
    res.json({ success: true, sent: true, ...(process.env.LOG_OTP_SECRET === 'true' ? { _dev_otp: code } : {}) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});
router.post('/verify-phone/check', async (req, res) => {
  try {
    const { code } = req.body || {};
    const driver_id = (await getDriver(req))?.id;
    if (!driver_id) return res.status(404).json({ success: false, message: 'Driver profile not found' });
    if (!code) return res.status(400).json({ success: false, message: 'code required' });
    const entry = phoneVerifyOtps.get(Number(driver_id));
    if (!entry || entry.expires < Date.now() || entry.code !== String(code)) {
      return res.status(400).json({ success: false, message: 'Invalid or expired code' });
    }
    await execute(
      'UPDATE drivers SET phone_verified = 1, phone_verified_at = NOW() WHERE id = ? AND tenant_id = ?',
      [driver_id, req.tenantId]
    );
    phoneVerifyOtps.delete(Number(driver_id));
    res.json({ success: true, verified: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ── DM11 — App version / force-update endpoint ──
   GET /api/driver-app/config?platform=android&version=1.2.3
   Public-ish: requires auth (no tenant gating) so app can call before login
   if we ever decouple, but currently mounted under driverApp router. */
function semverGte(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return true;
}
router.get('/config', async (req, res) => {
  try {
    const platform = req.query.platform === 'ios' ? 'ios' : 'android';
    const clientVersion = req.query.version || '0.0.0';
    // Prefer tenant-specific row, fall back to global (tenant_id IS NULL).
    const rows = await query(
      `SELECT * FROM driver_app_versions
        WHERE platform = ? AND (tenant_id = ? OR tenant_id IS NULL)
        ORDER BY tenant_id IS NULL ASC LIMIT 1`,
      [platform, req.tenantId || 0]
    );
    const cfg = rows[0] || null;
    if (!cfg) {
      return res.json({ success: true, data: { platform, min_version: null, latest_version: null, force_update: false, up_to_date: true } });
    }
    const upToDate = semverGte(clientVersion, cfg.latest_version || cfg.min_version);
    const blocked  = !semverGte(clientVersion, cfg.min_version);
    res.json({
      success: true,
      data: {
        platform,
        client_version: clientVersion,
        min_version: cfg.min_version,
        latest_version: cfg.latest_version,
        force_update: !!cfg.force_update || blocked,
        store_url: cfg.store_url,
        release_notes: cfg.release_notes,
        up_to_date: upToDate,
        blocked,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
