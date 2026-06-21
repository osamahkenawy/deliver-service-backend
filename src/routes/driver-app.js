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
import { query, execute } from '../lib/database.js';
import { authMiddleware, generateToken } from '../middleware/auth.js';
import { loadSubscription } from '../middleware/plan-gate.js';
import { recordDriverEarning, getFinancialConfig, computeDriverEarning } from '../lib/financial.js';
import { uploadToS3 } from '../lib/s3.js';
import { sendEmail, buildEmailTemplate, getTenantBranding, getLogoCidAttachment } from '../lib/email.js';
import { detectZone, haversineMeters } from '../lib/zone-detect.js';
import { getIO } from '../lib/socket.js';
import { driverLoginLimiter, driverOtpLimiter, driverPasswordResetLimiter } from '../lib/rate-limits.js';
import jwt from 'jsonwebtoken';
import { config as authConfig } from '../config.js';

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
    // Ensure the applications table exists (idempotent migration)
    await execute(`
      CREATE TABLE IF NOT EXISTS driver_applications (
        id                INT AUTO_INCREMENT PRIMARY KEY,
        full_name         VARCHAR(150) NOT NULL,
        email             VARCHAR(200) NOT NULL,
        phone             VARCHAR(50)  DEFAULT NULL,
        password_hash     VARCHAR(255) NOT NULL,
        vehicle_type      VARCHAR(80)  DEFAULT NULL,
        preferred_company VARCHAR(200) DEFAULT NULL,
        notes             TEXT         DEFAULT NULL,
        status            ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
        reviewed_by       INT          DEFAULT NULL,
        assigned_tenant_id INT         DEFAULT NULL,
        created_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_email (email)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    // Add preferred_company column if it was created without it (existing installs)
    await execute(`
      ALTER TABLE driver_applications
      ADD COLUMN IF NOT EXISTS preferred_company VARCHAR(200) DEFAULT NULL
    `).catch(() => {});
    await execute(`
      ALTER TABLE driver_applications
      ADD COLUMN IF NOT EXISTS assigned_tenant_id INT DEFAULT NULL
    `).catch(() => {});

    const { full_name, email, phone, password, vehicle_type, preferred_company, notes } = req.body;

    // Basic validation
    if (!full_name || !full_name.trim())
      return res.status(400).json({ success: false, message: 'Full name is required' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      return res.status(400).json({ success: false, message: 'A valid email is required' });
    if (!password || password.length < 6)
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });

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
router.post('/login', driverLoginLimiter, async (req, res) => {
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
              d.id as driver_id
       FROM users u
       LEFT JOIN tenants t ON u.tenant_id = t.id
       LEFT JOIN drivers d ON d.user_id = u.id
       WHERE u.role = 'driver'
         AND (u.username = ? OR u.email = ? OR d.phone = ? OR d.email = ?)`,
      [username, username, username, username]
    );

    if (!users.length) return res.status(401).json({ success: false, message: 'Invalid credentials' });

    const user = users[0];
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

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ success: false, message: 'Invalid credentials' });

    const token = generateToken(user);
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
    // Generate 6-digit OTP
    const otp = String(Math.floor(100000 + Math.random() * 900000));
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
      const cidLogo = getLogoCidAttachment();

      const emailHtml = buildEmailTemplate({
        logoUrl: branding.isSystem ? cidLogo.src : branding.logoUrl,
        logoAlt: branding.name,
        accentColor: '#0d9488',
        title: 'Password Reset Code',
        bodyHtml: `
          <p style="color:#6b7280;line-height:1.75;margin-bottom:16px;">
            Hi ${user.full_name || user.username},
          </p>
          <p style="color:#6b7280;line-height:1.75;margin-bottom:16px;">
            You requested to reset your password. Use the following code in the Driver App:
          </p>
          <div style="background:#f0fdfa;border-radius:8px;padding:24px;text-align:center;margin:24px 0;">
            <span style="font-size:32px;font-weight:700;letter-spacing:8px;color:#0d9488;">${otp}</span>
          </div>
          <p style="color:#6b7280;line-height:1.75;margin-bottom:16px;">
            This code will expire in <strong>${otpMinutes} minutes</strong>.
          </p>
          <p style="color:#9ca3af;font-size:14px;margin-top:24px;">
            If you didn't request this, please ignore this email.
          </p>
        `,
        footerName: branding.name,
        isSystem: branding.isSystem,
      });

      sendEmail({
        to: driverEmail,
        subject: `Your Password Reset Code: ${otp}`,
        html: emailHtml,
        tenantId,
        attachments: branding.isSystem ? [cidLogo.attachment] : [],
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

    return res.json({
      success: true,
      message: 'If the account exists, a reset code has been sent',
      // B14 — only echo OTP when explicitly enabled. Hides OTPs from logs/responses
      // even if NODE_ENV is misconfigured in a staging/prod environment.
      _dev_otp: process.env.LOG_OTP_SECRET === 'true' ? otp : undefined,
    });
  } catch (err) {
    console.error('[DriverApp] forgot-password error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process request' });
  }
});

/**
 * POST /api/driver-app/reset-password
 * Reset password using OTP
 * B2/S1 — rate-limited to 10 attempts / 15 min per IP+identifier.
 */
router.post('/reset-password', driverPasswordResetLimiter, async (req, res) => {
  try {
    const { identifier, otp, new_password } = req.body;
    if (!identifier || !otp || !new_password) {
      return res.status(400).json({ success: false, message: 'identifier, otp, and new_password are required' });
    }
    if (new_password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const users = await query(
      `SELECT u.id, u.password_reset_token, u.password_reset_expires
       FROM users u
       LEFT JOIN drivers d ON d.user_id = u.id
       WHERE u.role = 'driver'
         AND (u.username = ? OR u.email = ? OR d.phone = ? OR d.email = ?)`,
      [identifier, identifier, identifier, identifier]
    );

    if (!users.length) return res.status(400).json({ success: false, message: 'Invalid request' });

    const user = users[0];
    if (!user.password_reset_token || user.password_reset_token !== otp) {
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

    return res.json({ success: true, message: 'Password reset successfully. Please login with your new password.' });
  } catch (err) {
    console.error('[DriverApp] reset-password error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reset password' });
  }
});

// ── All routes below require authentication ──────────────────
router.use(authMiddleware);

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
         SUM(CASE WHEN status IN ('assigned','accepted','picked_up','in_transit') THEN 1 ELSE 0 END) as active,
         COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee ELSE 0 END), 0) as total_earned,
         COALESCE(SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN delivery_fee ELSE 0 END), 0) as earned_today
       FROM orders WHERE driver_id = ? AND tenant_id = ?`,
      [driver.id, req.tenantId]
    );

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
    if (new_password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const [user] = await query('SELECT password FROM users WHERE id = ?', [req.user.id]);
    const valid = await bcrypt.compare(current_password, user.password);
    if (!valid) return res.status(401).json({ success: false, message: 'Current password is incorrect' });

    const hashed = await bcrypt.hash(new_password, 12);
    await execute('UPDATE users SET password = ? WHERE id = ?', [hashed, req.user.id]);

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
         COUNT(CASE WHEN status IN ('assigned','accepted','picked_up','in_transit') THEN 1 END) as active_orders,
         COUNT(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN 1 END) as delivered_today,
         COUNT(CASE WHEN status = 'failed' AND DATE(failed_at) = CURDATE() THEN 1 END) as failed_today,
         COUNT(CASE WHEN status = 'returned' AND DATE(returned_at) = CURDATE() THEN 1 END) as returned_today,
         COUNT(CASE WHEN DATE(created_at) = CURDATE() AND status NOT IN ('cancelled') THEN 1 END) as assigned_today,
         COALESCE(SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN delivery_fee ELSE 0 END), 0) as earned_today,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN cod_amount ELSE 0 END), 0) as cod_collected_today,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status IN ('assigned','accepted','picked_up','in_transit') THEN cod_amount ELSE 0 END), 0) as cod_pending
       FROM orders WHERE driver_id = ? AND tenant_id = ?`,
      [driver.id, req.tenantId]
    );

    // Use driver_earnings for accurate earned_today if available
    try {
      const [earnRow] = await query(
        `SELECT COALESCE(SUM(net_amount), 0) as total FROM driver_earnings WHERE driver_id = ? AND tenant_id = ? AND DATE(created_at) = CURDATE()`,
        [driver.id, req.tenantId]
      );
      if (parseFloat(earnRow?.total) > 0) {
        today.earned_today = parseFloat(earnRow.total);
      } else if (parseFloat(today.delivered_today) > 0) {
        // No driver_earnings yet — compute from settings on-the-fly
        try {
          const { getFinancialConfig, computeDriverEarning } = await import('../lib/financial.js');
          const config = await getFinancialConfig(req.tenantId);
          const rate = parseFloat(config.driverEarningRate) || 0;
          if (rate > 0) {
            const todaysOrders = await query(
              `SELECT delivery_fee, cod_amount, payment_method FROM orders WHERE driver_id = ? AND tenant_id = ? AND status = 'delivered' AND DATE(delivered_at) = CURDATE()`,
              [driver.id, req.tenantId]
            );
            let totalEarned = 0;
            for (const o of todaysOrders) {
              const codAmt = o.payment_method === 'cod' ? (parseFloat(o.cod_amount) || 0) : 0;
              const { netEarning } = computeDriverEarning({ deliveryFee: parseFloat(o.delivery_fee) || 0, codAmount: codAmt, config });
              totalEarned += netEarning;
            }
            if (totalEarned > 0) today.earned_today = Math.round(totalEarned * 100) / 100;
          }
        } catch (_) {}
      }
    } catch (_) {}

    // Pending pickup count
    const [pickups] = await query(
      `SELECT COUNT(*) as pending_pickups
       FROM orders WHERE tenant_id = ? AND (pickup_driver_id = ? OR driver_id = ?)
         AND pickup_status IN ('none','pending_pickup','pickup_scheduled','en_route_to_pickup')
         AND status NOT IN ('cancelled','delivered','returned')`,
      [req.tenantId, driver.id, driver.id]
    );

    // Next pending stop (for "Navigate to next" button)
    const nextStops = await query(
      `SELECT os.id, os.address, os.contact_name, os.lat, os.lng, os.cod_amount,
              o.order_number, o.tracking_token
       FROM order_stops os
       JOIN orders o ON o.id = os.order_id
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND os.status = 'pending'
         AND o.status IN ('picked_up','in_transit')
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

    // Release driver back to available if they have no other active orders
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','picked_up','in_transit')",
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

    let where = 'o.driver_id = ? AND o.tenant_id = ?';
    const params = [driver.id, req.tenantId];

    if (status) {
      if (status === 'active') {
        where += " AND o.status IN ('assigned','accepted','picked_up','in_transit')";
      } else if (status === 'completed') {
        where += " AND o.status IN ('delivered','returned')";
      } else {
        where += ' AND o.status = ?';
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
        orderBy = `CASE o.status
           WHEN 'in_transit' THEN 1
           WHEN 'picked_up' THEN 2
           WHEN 'accepted' THEN 3
           WHEN 'assigned' THEN 4
           ELSE 5
         END, o.created_at DESC`;
        break;
    }

    const orders = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.recipient_name, o.recipient_phone, o.recipient_address,
              o.recipient_area, o.recipient_emirate, o.recipient_lat, o.recipient_lng,
              o.pickup_status, o.pickup_scheduled_at, o.pickup_confirmed_at,
              o.order_type, o.category, o.payment_method, o.cod_amount, o.delivery_fee,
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

    return res.json({ success: true, data: orders, pagination: { page: parseInt(page), limit: parseInt(limit), total } });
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

    return res.json({
      success: true,
      data: {
        ...order,
        packages,
        stops,
        status_logs: statusLogs,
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
       WHERE o.tenant_id = ? AND (o.pickup_driver_id = ? OR o.driver_id = ?)
         AND o.pickup_status IN ('none','pending_pickup','pickup_scheduled','en_route_to_pickup')
         AND o.status NOT IN ('cancelled','delivered','returned')
       ORDER BY o.pickup_scheduled_at ASC, o.created_at ASC`,
      [req.tenantId, driver.id, driver.id]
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
         AND o.status IN ('picked_up','in_transit')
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
         AND o.status IN ('picked_up','in_transit')
         AND o.is_multi_stop = 0
         AND os.id IS NULL
       ORDER BY o.created_at ASC`,
      [driver.id, req.tenantId]
    );

    // Summary
    const [summary] = await query(
      `SELECT
         COUNT(CASE WHEN status IN ('assigned','accepted','picked_up','in_transit') THEN 1 END) as total_active_orders,
         SUM(CASE WHEN status IN ('picked_up','in_transit') THEN total_stops - completed_stops ELSE 0 END) as remaining_stops,
         SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN 1 ELSE 0 END) as completed_today,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status IN ('assigned','accepted','picked_up','in_transit') THEN cod_amount ELSE 0 END), 0) as pending_cod
       FROM orders WHERE driver_id = ? AND tenant_id = ?`,
      [driver.id, req.tenantId]
    );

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
              o.total_packages,
              c.full_name AS client_name, c.phone AS client_phone,
              z.name AS zone_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ?
         AND (o.pickup_driver_id = ? OR o.driver_id = ?)
         AND o.pickup_status IN ('none', 'pending_pickup', 'pickup_scheduled', 'en_route_to_pickup', 'driver_arrived')
         AND o.status NOT IN ('cancelled', 'delivered', 'returned')
       ORDER BY o.pickup_scheduled_at ASC, o.created_at ASC`,
      [req.tenantId, driver.id, driver.id]
    );

    return res.json({ success: true, data: rows });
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
    const [order] = await query(
      'SELECT id, pickup_status, status FROM orders WHERE id = ? AND tenant_id = ? AND (pickup_driver_id = ? OR driver_id = ?)',
      [req.params.orderId, req.tenantId, driver.id, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found or not assigned to you' });

    await execute(
      "UPDATE orders SET pickup_status = 'en_route_to_pickup' WHERE id = ? AND tenant_id = ?",
      [order.id, req.tenantId]
    );

    // Log pickup sub-step (don't duplicate the main order status)
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, 'accepted', req.user.id, 'Driver en route to pickup', lat || null, lng || null]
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
    const [order] = await query(
      'SELECT id, pickup_status, status FROM orders WHERE id = ? AND tenant_id = ? AND (pickup_driver_id = ? OR driver_id = ?)',
      [req.params.orderId, req.tenantId, driver.id, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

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
      [order.id, 'accepted', req.user.id, 'Driver arrived at pickup location', lat || null, lng || null]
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

    const [order] = await query(
      'SELECT id FROM orders WHERE id = ? AND tenant_id = ? AND (pickup_driver_id = ? OR driver_id = ?)',
      [req.params.orderId, req.tenantId, driver.id, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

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

    const [order] = await query(
      'SELECT id FROM orders WHERE id = ? AND tenant_id = ? AND (pickup_driver_id = ? OR driver_id = ?)',
      [req.params.orderId, req.tenantId, driver.id, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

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
    const [order] = await query(
      'SELECT id, pickup_status, status, tracking_token FROM orders WHERE id = ? AND tenant_id = ? AND (pickup_driver_id = ? OR driver_id = ?)',
      [req.params.orderId, req.tenantId, driver.id, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (order.pickup_status === 'picked_up') {
      return res.status(400).json({ success: false, message: 'Already picked up' });
    }

    const now = new Date();

    // Handle signature (pre-uploaded URL or raw base64)
    const resolvedSignatureUrl = sanitizeMediaUrl(signature_url) || (signature ? await saveBase64Signature(signature, order.id) : null);
    const safeProofUrl = sanitizeMediaUrl(proof_photo_url);

    // Mark order as picked up (pickup signature goes to pickup_signature_url, NOT signature_url which is the client/recipient signature)
    await execute(
      `UPDATE orders SET
         pickup_status = 'picked_up', pickup_confirmed_at = ?,
         pickup_notes = COALESCE(?, pickup_notes),
         pickup_signature_url = COALESCE(?, pickup_signature_url),
         pickup_proof_url = COALESCE(?, pickup_proof_url),
         status = CASE WHEN status IN ('pending','confirmed','assigned','accepted') THEN 'picked_up' ELSE status END,
         picked_up_at = CASE WHEN status IN ('pending','confirmed','assigned','accepted') THEN ? ELSE picked_up_at END
       WHERE id = ? AND tenant_id = ?`,
      [now, notes || null, resolvedSignatureUrl || null, safeProofUrl || null, now, order.id, req.tenantId]
    );

    // Update packages status if scanned
    if (Array.isArray(scanned_packages) && scanned_packages.length) {
      for (const barcode of scanned_packages) {
        await execute(
          "UPDATE packages SET status = 'picked_up', picked_up_at = ? WHERE barcode = ? AND order_id = ? AND tenant_id = ?",
          [now, barcode, order.id, req.tenantId]
        );
      }
    }

    // Log
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, 'picked_up', req.user.id, `Pickup confirmed by driver. ${notes || ''}`.trim(), lat || null, lng || null]
    );

    // Update pickup_request
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [order.id, req.tenantId]
    );
    if (existingReq) {
      await execute(
        "UPDATE pickup_requests SET status = 'picked_up', picked_up_at = ?, barcode_scanned = ?, proof_photo_url = COALESCE(?, proof_photo_url), signature_url = COALESCE(?, signature_url), lat = ?, lng = ? WHERE id = ?",
        [now, barcode_scanned || null, safeProofUrl || null, resolvedSignatureUrl || null, lat || null, lng || null, existingReq.id]
      );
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

    const [order] = await query(
      'SELECT id, pickup_status FROM orders WHERE id = ? AND tenant_id = ? AND (pickup_driver_id = ? OR driver_id = ?)',
      [req.params.orderId, req.tenantId, driver.id, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    await execute(
      "UPDATE orders SET pickup_status = 'pickup_failed', pickup_notes = ?, pickup_driver_id = NULL WHERE id = ? AND tenant_id = ?",
      [reason, order.id, req.tenantId]
    );

    // Log — keep current status (accepted), don't regress to 'assigned'
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, 'accepted', req.user.id, `Pickup failed: ${reason}`, lat || null, lng || null]
    );

    // Update pickup_request
    const [existingReq] = await query(
      `SELECT id FROM pickup_requests WHERE order_id = ? AND tenant_id = ? AND status NOT IN ('picked_up','failed','cancelled') ORDER BY id DESC LIMIT 1`,
      [order.id, req.tenantId]
    );
    if (existingReq) {
      await execute(
        "UPDATE pickup_requests SET status = 'failed', failed_at = NOW(), failure_reason = ?, lat = ?, lng = ? WHERE id = ?",
        [reason, lat || null, lng || null, existingReq.id]
      );
    }

    return res.json({ success: true, message: 'Pickup failure reported' });
  } catch (err) {
    console.error('[DriverApp] pickup fail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to report pickup failure' });
  }
});

/**
 * POST /api/driver-app/orders/:orderId/start-delivery
 * Transition order from picked_up → in_transit (out for delivery)
 */
router.post('/orders/:orderId/start-delivery', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { lat, lng } = req.body;
    const [order] = await query(
      "SELECT id, status FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?",
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!['picked_up'].includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot start delivery from status '${order.status}'. Pickup must be completed first.` });
    }

    await execute(
      "UPDATE orders SET status = 'in_transit', in_transit_at = NOW() WHERE id = ? AND tenant_id = ?",
      [order.id, req.tenantId]
    );
    await execute(
      "UPDATE drivers SET status = 'busy' WHERE id = ?", [driver.id]
    );
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, 'in_transit', req.user.id, 'Out for delivery', lat || null, lng || null]
    );

    return res.json({ success: true, message: 'Delivery started — out for delivery' });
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
      await execute(
        `UPDATE orders SET status = 'delivered', delivered_at = ? WHERE id = ? AND status != 'delivered'`,
        [now, stop.order_id]
      );
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [stop.order_id, 'delivered', req.user.id, 'All stops completed', lat || null, lng || null]
      );

      // #201 — Auto-record driver earning
      const [orderForEarning] = await query(
        'SELECT delivery_fee, cod_amount FROM orders WHERE id = ?', [stop.order_id]
      ).catch(() => [{}]);
      recordDriverEarning({
        tenantId: req.tenantId, driverId: driver.id, orderId: stop.order_id,
        deliveryFee: parseFloat(orderForEarning?.delivery_fee) || 0,
        codAmount: parseFloat(orderForEarning?.cod_amount) || 0,
      }).catch(e => console.error('[DriverApp] stop earning error:', e.message));

      // Release driver
      const [activeCount] = await query(
        "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','in_transit','picked_up') AND id != ?",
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

    // Try packages table first
    const [pkg] = await query(
      `SELECT p.*, o.order_number, o.status as order_status, o.driver_id, o.pickup_driver_id,
              o.tracking_token, o.payment_method, o.recipient_name as order_recipient,
              o.recipient_phone as order_phone, o.recipient_address as order_address
       FROM packages p
       JOIN orders o ON o.id = p.order_id
       WHERE p.barcode = ? AND p.tenant_id = ?`,
      [barcode, req.tenantId]
    );

    if (!pkg) {
      // Try order barcode / tracking token
      const [order] = await query(
        `SELECT id, order_number, tracking_token, status, driver_id, pickup_driver_id,
                recipient_name, recipient_phone, recipient_address, cod_amount, payment_method
         FROM orders
         WHERE (barcode = ? OR tracking_token = ? OR order_number = ?) AND tenant_id = ?`,
        [barcode, barcode, barcode, req.tenantId]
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
        data: order,
      });
    }

    // Validate driver assignment
    const isAssigned = pkg.driver_id === driver.id || pkg.pickup_driver_id === driver.id;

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

    // Plan-based photo limit
    const photoLimit = req.subscription?.features?.photo_capture_limit || 5;
    const [countRow] = await query(
      'SELECT COUNT(*) as cnt FROM delivery_photos WHERE order_id = ? AND stop_id IS NULL',
      [order.id]
    );
    if (countRow.cnt >= photoLimit) {
      // Clean up uploaded file
      fs.unlink(req.file.path, () => {});
      return res.status(403).json({ success: false, message: `Photo limit reached (${photoLimit} per order on your plan)`, limit: photoLimit, current: countRow.cnt });
    }

    const url = `/uploads/proofs/${req.file.filename}`;
    const { photo_type, caption, lat, lng } = req.body;

    // Insert into delivery_photos
    await execute(
      `INSERT INTO delivery_photos (tenant_id, order_id, stop_id, driver_id, photo_url, photo_type, caption, lat, lng)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, order.id, driver.id, url, photo_type || 'proof_of_delivery', caption || null, lat || null, lng || null]
    );

    // Also update legacy single-photo column with latest
    await execute('UPDATE orders SET proof_of_delivery_url = ? WHERE id = ?', [url, order.id]);

    // Return all photos for this order
    const photos = await query(
      'SELECT id, photo_url, photo_type, caption, lat, lng, uploaded_at FROM delivery_photos WHERE order_id = ? AND stop_id IS NULL ORDER BY uploaded_at ASC',
      [order.id]
    );

    return res.json({ success: true, url, photos, limit: photoLimit, count: photos.length, message: 'Proof photo uploaded' });
  } catch (err) {
    console.error('[DriverApp] proof-photo upload error:', err);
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
 * Get all photos for an order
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

    const photos = await query(
      'SELECT id, photo_url, photo_type, caption, stop_id, lat, lng, uploaded_at FROM delivery_photos WHERE order_id = ? ORDER BY uploaded_at ASC',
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

    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.recipient_name, o.recipient_phone, o.recipient_address,
              o.cod_amount, o.cod_collected, o.payment_method,
              o.delivered_at, o.created_at
       FROM orders o
       WHERE o.driver_id = ? AND o.tenant_id = ?
         AND o.payment_method = 'cod'
         AND o.status IN ('in_transit','picked_up','assigned','accepted','delivered')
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
 * Mark COD as collected from recipient
 * Body: { amount_collected, payment_method_detail: 'cash'|'card' }
 */
router.post('/cod/:orderId/collect', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { amount_collected, payment_method_detail, notes } = req.body;
    const [order] = await query(
      `SELECT id, cod_amount, cod_collected, payment_method
       FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ? AND payment_method = 'cod'`,
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'COD order not found' });

    const amount = parseFloat(amount_collected) || parseFloat(order.cod_amount) || 0;
    const [_t] = await query('SELECT currency FROM tenants WHERE id = ?', [req.tenantId]);
    const currency = _t?.currency || 'AED';

    if (amount_collected && parseFloat(amount_collected) > parseFloat(order.cod_amount)) {
      return res.status(400).json({ success: false, message: `Cannot collect more than COD amount (${order.cod_amount})` });
    }

    // cod_collected: 0=not collected, 1=collected by driver, 2=settled with admin
    await execute(
      'UPDATE orders SET cod_collected = 1, cod_collected_at = NOW() WHERE id = ? AND tenant_id = ?',
      [order.id, req.tenantId]
    );

    // Log
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order.id, 'in_transit', req.user.id, `COD ${amount} ${currency} collected via ${payment_method_detail || 'cash'}. ${notes || ''}`.trim()]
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

    // Today's COD summary
    const [daySummary] = await query(
      `SELECT
         COUNT(*) as total_cod_orders,
         COALESCE(SUM(CASE WHEN status = 'delivered' AND cod_collected >= 1 THEN cod_amount ELSE 0 END), 0) as collected,
         COALESCE(SUM(CASE WHEN status IN ('in_transit','picked_up','assigned','accepted') THEN cod_amount ELSE 0 END), 0) as pending,
         COALESCE(SUM(CASE WHEN cod_collected >= 2 THEN cod_amount ELSE 0 END), 0) as settled,
         COALESCE(SUM(cod_amount), 0) as total_cod_amount
       FROM orders
       WHERE driver_id = ? AND tenant_id = ? AND payment_method = 'cod'
         AND DATE(created_at) = ?`,
      [driver.id, req.tenantId, targetDate]
    );

    // All-time COD totals (for earnings screen cards)
    const [allTime] = await query(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'delivered' AND cod_collected >= 1 THEN cod_amount ELSE 0 END), 0) as total_collected,
         COALESCE(SUM(CASE WHEN status IN ('in_transit','picked_up','assigned','accepted') AND cod_amount > 0 THEN cod_amount ELSE 0 END), 0) as total_pending
       FROM orders
       WHERE driver_id = ? AND tenant_id = ? AND payment_method = 'cod'`,
      [driver.id, req.tenantId]
    );

    // Unsettled carried over from previous days
    const [unsettled] = await query(
      `SELECT COALESCE(SUM(cod_amount), 0) as unsettled_total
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
 * Body: { signature_url?, proof_photo_url?, cod_collected?, notes?, lat, lng }
 */
router.post('/orders/:orderId/deliver', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { signature_url, proof_photo_url, cod_collected, notes, lat, lng, signature } = req.body;

    const [order] = await query(
      "SELECT id, status, payment_method, cod_amount, delivery_fee FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?",
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Already delivered — return success (idempotent)
    if (order.status === 'delivered') {
      return res.json({ success: true, message: 'Order already delivered' });
    }

    // Auto-transition: accepted → picked_up → in_transit if needed
    if (order.status === 'accepted') {
      await execute("UPDATE orders SET status = 'picked_up', picked_up_at = NOW() WHERE id = ?", [order.id]);
      await execute('INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [order.id, 'picked_up', req.user.id, 'Auto-transitioned during delivery', lat || null, lng || null]);
      order.status = 'picked_up';
    }
    if (order.status === 'picked_up') {
      await execute("UPDATE orders SET status = 'in_transit', in_transit_at = NOW() WHERE id = ?", [order.id]);
      await execute('INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [order.id, 'in_transit', req.user.id, 'Auto-transitioned during delivery', lat || null, lng || null]);
      order.status = 'in_transit';
    }

    if (!['in_transit'].includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot deliver from status '${order.status}'. Pickup must be completed first.` });
    }

    // If COD, mark as collected
    const codVal = (order.payment_method === 'cod' && cod_collected !== false) ? 1 : 0;
    const resolvedSignatureUrl = sanitizeMediaUrl(signature_url) || (signature ? await saveBase64Signature(signature, order.id) : null);
    const safeProofUrl = sanitizeMediaUrl(proof_photo_url);

    await execute(
      `UPDATE orders SET
         status = 'delivered', delivered_at = NOW(),
         signature_url = COALESCE(?, signature_url),
         proof_of_delivery_url = COALESCE(?, proof_of_delivery_url),
         cod_collected = CASE WHEN payment_method = 'cod' THEN ? ELSE cod_collected END,
         cod_collected_at = CASE WHEN payment_method = 'cod' AND ? = 1 THEN NOW() ELSE cod_collected_at END,
         notes = COALESCE(?, notes)
       WHERE id = ? AND tenant_id = ?`,
      [resolvedSignatureUrl || null, safeProofUrl || null, codVal, codVal, notes || null, order.id, req.tenantId]
    );

    // Log status
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, 'delivered', req.user.id, `Delivered by driver. ${notes || ''}`.trim(), lat || null, lng || null]
    );

    // Update driver stats
    await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [driver.id]);

    // #201 — Auto-record driver earning
    recordDriverEarning({
      tenantId: req.tenantId, driverId: driver.id, orderId: order.id,
      deliveryFee: parseFloat(order.delivery_fee) || 0,
      codAmount: parseFloat(order.cod_amount) || 0,
    }).catch(e => console.error('[DriverApp] earning record error:', e.message));

    // Release driver if no more active orders
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','in_transit','picked_up') AND id != ?",
      [driver.id, order.id]
    );
    if (activeCount.cnt === 0) {
      await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [driver.id]);
    }

    return res.json({ success: true, message: 'Order delivered successfully' });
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

    const [order] = await query(
      "SELECT id, status FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?",
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!['assigned', 'accepted', 'picked_up', 'in_transit'].includes(order.status)) {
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

    // Release driver
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','in_transit','picked_up') AND id != ?",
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

    const [order] = await query(
      "SELECT id, status FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ?",
      [req.params.orderId, req.tenantId, driver.id]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!['picked_up', 'in_transit'].includes(order.status)) {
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

    // Release driver
    const [activeCount] = await query(
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','in_transit','picked_up') AND id != ?",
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
         SUM(CASE WHEN status IN ('assigned','accepted','picked_up','in_transit') THEN 1 ELSE 0 END) as remaining,
         SUM(total_stops) as total_stops_all,
         SUM(completed_stops) as completed_stops_all,
         COALESCE(SUM(CASE WHEN status = 'delivered' THEN delivery_fee ELSE 0 END), 0) as earned,
         COALESCE(SUM(CASE WHEN payment_method = 'cod' AND status = 'delivered' THEN cod_amount ELSE 0 END), 0) as cod_collected
       FROM orders WHERE driver_id = ? AND tenant_id = ?
         AND DATE(created_at) = CURDATE()`,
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

    // Auto-detect zone from GPS if driver has none assigned
    try {
      if (!driver.zone_id) {
        const zoneId = await detectZone(req.tenantId, parseFloat(lat), parseFloat(lng));
        if (zoneId) {
          await execute('UPDATE drivers SET zone_id = ? WHERE id = ?', [zoneId, driver.id]);
        }
      }
    } catch (_) { /* zone detection not critical */ }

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
        const activeOrders = await query(
          `SELECT id, order_number, status, pickup_status,
                  sender_lat, sender_lng, recipient_lat, recipient_lng,
                  is_multi_stop
           FROM orders
           WHERE driver_id = ? AND tenant_id = ?
             AND status IN ('accepted','picked_up','in_transit')`,
          [driver.id, req.tenantId]
        );

        for (const ord of activeOrders) {
          // ── Pickup geofence: auto-mark "driver_arrived" at pickup ──
          if (ord.status === 'accepted' && ord.sender_lat && ord.sender_lng &&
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
          if (!ord.is_multi_stop && ord.recipient_lat && ord.recipient_lng &&
              (ord.status === 'picked_up' || ord.status === 'in_transit')) {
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
          if (ord.is_multi_stop && (ord.status === 'picked_up' || ord.status === 'in_transit')) {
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

    let inserted = 0;
    for (const pt of points) {
      if (pt.lat && pt.lng) {
        await execute(
          'INSERT INTO driver_locations (driver_id, lat, lng, speed, heading, accuracy, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [driver.id, pt.lat, pt.lng, pt.speed || null, pt.heading || null, pt.accuracy || null, pt.recorded_at || new Date()]
        );
        inserted++;
      }
    }

    return res.json({ success: true, message: `${inserted} points recorded`, inserted });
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

    const orders = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status,
              o.recipient_name, o.recipient_address, o.recipient_emirate,
              o.payment_method, o.cod_amount, o.delivery_fee,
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
 * Driver's earnings summary and list
 */
router.get('/earnings', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { date_from, date_to, page = 1, limit = 30 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const config = await getFinancialConfig(req.tenantId);

    // 1. Get stored driver_earnings (bonuses, admin entries)
    let storedEarnings = [];
    let storedSummary = { total_earned: 0, total_paid: 0, total_pending: 0 };
    try {
      let where = 'de.tenant_id = ? AND de.driver_id = ?';
      const params = [req.tenantId, driver.id];
      if (date_from) { where += ' AND de.created_at >= ?'; params.push(date_from); }
      if (date_to) { where += ' AND de.created_at <= ?'; params.push(date_to + ' 23:59:59'); }

      storedEarnings = await query(
        `SELECT de.*, o.order_number FROM driver_earnings de
         LEFT JOIN orders o ON de.order_id = o.id
         WHERE ${where}
         ORDER BY de.created_at DESC`,
        params
      );
      const [sumRow] = await query(
        `SELECT COALESCE(SUM(net_amount), 0) as total_earned,
                COALESCE(SUM(CASE WHEN status = 'paid' THEN net_amount ELSE 0 END), 0) as total_paid,
                COALESCE(SUM(CASE WHEN status = 'pending' THEN net_amount ELSE 0 END), 0) as total_pending
         FROM driver_earnings WHERE tenant_id = ? AND driver_id = ?`,
        [req.tenantId, driver.id]
      );
      storedSummary = sumRow;
    } catch { /* driver_earnings table may not exist */ }

    // Collect order_ids already in driver_earnings to avoid duplicates
    const storedOrderIds = new Set(storedEarnings.filter(e => e.order_id).map(e => e.order_id));

    // 2. Compute earnings for delivered orders NOT already in driver_earnings
    let orderWhere = 'driver_id = ? AND tenant_id = ? AND status = ?';
    const orderParams = [driver.id, req.tenantId, 'delivered'];
    if (date_from) { orderWhere += ' AND delivered_at >= ?'; orderParams.push(date_from); }
    if (date_to) { orderWhere += ' AND delivered_at <= ?'; orderParams.push(date_to + ' 23:59:59'); }

    const delivered = await query(
      `SELECT id, order_number, delivery_fee, cod_amount, delivered_at, created_at
       FROM orders WHERE ${orderWhere} ORDER BY delivered_at DESC`,
      orderParams
    );

    let computedEarned = 0;
    const computedEarnings = delivered
      .filter(o => !storedOrderIds.has(o.id))
      .map(o => {
        const { netEarning, baseAmount, codBonus } = computeDriverEarning({
          deliveryFee: parseFloat(o.delivery_fee) || 0,
          codAmount: parseFloat(o.cod_amount) || 0,
          config,
        });
        const net = netEarning > 0 ? netEarning : (parseFloat(o.delivery_fee) || 0);
        computedEarned += net;
        return {
          id: `computed-${o.id}`, order_id: o.id, order_number: o.order_number,
          earning_type: 'delivery', base_amount: baseAmount || net, bonus: codBonus || 0,
          deductions: 0, net_amount: net, status: 'pending',
          created_at: o.delivered_at || o.created_at,
        };
      });

    // 3. Merge stored + computed, sort by date
    const allEarnings = [...storedEarnings, ...computedEarnings]
      .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

    const total = allEarnings.length;
    const earnings = allEarnings.slice(offset, offset + parseInt(limit));
    const summary = {
      total_earned: Number(storedSummary.total_earned) + computedEarned,
      total_paid: Number(storedSummary.total_paid),
      total_pending: Number(storedSummary.total_pending) + computedEarned,
    };

    return res.json({ success: true, data: earnings, summary, pagination: { page: parseInt(page), limit: parseInt(limit), total } });
  } catch (err) {
    console.error('[DriverApp] earnings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load earnings' });
  }
});

/**
 * GET /api/driver-app/earnings/daily
 * Daily earnings breakdown — merges order-based earnings + standalone bonuses.
 * For each delivered order, uses stored driver_earnings if available,
 * otherwise computes on-the-fly from tenant config / delivery_fee.
 */
router.get('/earnings/daily', async (req, res) => {
  try {
    const driver = await getDriver(req);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver profile not found' });

    const { days = 30 } = req.query;
    const config = await getFinancialConfig(req.tenantId);

    // 1. Get delivered orders with optional stored earnings
    const orderRows = await query(
      `SELECT DATE(o.delivered_at) as date,
              o.id as order_id,
              o.delivery_fee,
              o.cod_amount,
              o.payment_method,
              de.net_amount as de_amount
       FROM orders o
       LEFT JOIN driver_earnings de ON de.order_id = o.id AND de.driver_id = ? AND de.tenant_id = ?
       WHERE o.driver_id = ? AND o.tenant_id = ? AND o.status = 'delivered'
         AND o.delivered_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
       ORDER BY o.delivered_at DESC`,
      [driver.id, req.tenantId, driver.id, req.tenantId, parseInt(days)]
    );

    // 2. Get standalone earnings (bonuses / extras with no order_id)
    let bonusRows = [];
    try {
      bonusRows = await query(
        `SELECT DATE(created_at) as date, COALESCE(net_amount, 0) as earned
         FROM driver_earnings
         WHERE driver_id = ? AND tenant_id = ? AND order_id IS NULL
           AND created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)`,
        [driver.id, req.tenantId, parseInt(days)]
      );
    } catch { /* driver_earnings table may not exist */ }

    // 3. Aggregate by date
    const dateMap = {};

    for (const row of orderRows) {
      const d = row.date;
      if (!d) continue;
      if (!dateMap[d]) dateMap[d] = { date: d, deliveries: 0, earned: 0, cod_collected: 0 };
      dateMap[d].deliveries += 1;

      // Use stored earning if available, otherwise compute on-the-fly
      let earning = Number(row.de_amount) || 0;
      if (earning <= 0) {
        const computed = computeDriverEarning({
          deliveryFee: parseFloat(row.delivery_fee) || 0,
          codAmount: parseFloat(row.cod_amount) || 0,
          config,
        });
        earning = computed.netEarning > 0 ? computed.netEarning : (parseFloat(row.delivery_fee) || 0);
      }
      dateMap[d].earned += earning;

      if (row.payment_method === 'cod') {
        dateMap[d].cod_collected += parseFloat(row.cod_amount) || 0;
      }
    }

    // Add standalone bonuses / extras
    for (const row of bonusRows) {
      const d = row.date;
      if (!d) continue;
      if (!dateMap[d]) dateMap[d] = { date: d, deliveries: 0, earned: 0, cod_collected: 0 };
      dateMap[d].earned += Number(row.earned) || 0;
    }

    // Round earned values
    const rows = Object.values(dateMap)
      .map(r => ({ ...r, earned: Math.round(r.earned * 100) / 100 }))
      .sort((a, b) => (b.date > a.date ? 1 : -1));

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

    // Get plan-based photo limit
    const photoLimit = req.subscription?.features?.photo_capture_limit || 5;

    return res.json({
      success: true,
      data: {
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug, logo_url: tenant.logo_url, logo_url_white: tenant.logo_url_white },
        settings: {
          require_signature: settings.require_signature || false,
          require_photo_proof: settings.require_photo_proof || false,
          require_barcode_scan: settings.require_barcode_scan || false,
          auto_cod_collect: settings.auto_cod_collect !== false,
          navigation_provider: settings.navigation_provider || 'google_maps',
          language: settings.driver_app_language || 'en',
          currency: tenant.currency || settings.currency || 'AED',
          photo_capture_limit: photoLimit,
          max_photo_size_mb: 10,
          allowed_photo_types: ['jpg', 'jpeg', 'png', 'webp'],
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
      "SELECT COUNT(*) as cnt FROM orders WHERE driver_id = ? AND status IN ('assigned','accepted','in_transit','picked_up')",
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

    return res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Logout failed' });
  }
});


/* ╔═══════════════════════════════════════════════════════════════╗
   ║  Q. SUPPORT & HELP                                            ║
   ╚═══════════════════════════════════════════════════════════════╝ */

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

    const replies = await query(
      `SELECT id, sender_type, sender_name, message, created_at
       FROM ticket_replies
       WHERE ticket_id = ?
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
      `SELECT rt.*, u.id AS uid, u.username, u.role, u.tenant_id, u.is_active, u.permissions
         FROM driver_refresh_tokens rt
         JOIN users u ON u.id = rt.user_id
        WHERE rt.token_hash = ? LIMIT 1`,
      [hash]
    );
    if (!row || row.revoked_at || new Date(row.expires_at) < new Date()) {
      return res.status(401).json({ success: false, message: 'Invalid or expired refresh token' });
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
router.post('/login-v2', driverLoginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username and password required' });
    }
    const users = await query(
      `SELECT u.id, u.tenant_id, u.username, u.email, u.password, u.role, u.is_active, u.permissions,
              d.id AS driver_id
         FROM users u
         LEFT JOIN drivers d ON d.user_id = u.id
        WHERE u.role = 'driver'
          AND (u.username = ? OR u.email = ? OR d.phone = ? OR d.email = ?) LIMIT 1`,
      [username, username, username, username]
    );
    if (!users.length) return res.status(401).json({ success: false, message: 'Invalid credentials' });
    const u = users[0];
    if (!u.is_active) return res.status(403).json({ success: false, message: 'Account inactive' });
    if (!await bcrypt.compare(password, u.password)) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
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
    const { driver_id } = req.body || {};
    if (!driver_id) return res.status(400).json({ success: false, message: 'driver_id required' });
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
    const { driver_id, code } = req.body || {};
    if (!driver_id || !code) return res.status(400).json({ success: false, message: 'driver_id and code required' });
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
