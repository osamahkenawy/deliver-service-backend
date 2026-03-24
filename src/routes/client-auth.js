/**
 * Client Portal — Authentication Routes
 * 
 * Merchant self-registration, login, password reset.
 * Clients are stored in the `clients` table with a linked `users` row (role='client').
 * 
 * Endpoints:
 *   POST /api/client-portal/auth/register      — merchant self-registration
 *   POST /api/client-portal/auth/login          — client login → JWT
 *   POST /api/client-portal/auth/forgot-password — password reset email
 *   POST /api/client-portal/auth/reset-password  — set new password via token
 *   GET  /api/client-portal/auth/session         — validate session
 *   PUT  /api/client-portal/auth/change-password  — change password (authed)
 *   POST /api/client-portal/auth/verify-email     — email verification
 */

import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { generateToken, authMiddleware } from '../middleware/auth.js';
import { sendNotificationEmail } from '../lib/email.js';
import { config } from '../config.js';

const router = express.Router();

/* ──────────────────────────────────────────────────────────────
 * DB schema migration — ensure clients table has auth columns
 * Runs once on first import (idempotent).
 * ────────────────────────────────────────────────────────────── */
async function ensureClientAuthSchema() {
  const cols = [
    { col: 'password_hash',       def: "ALTER TABLE clients ADD COLUMN password_hash VARCHAR(255) DEFAULT NULL" },
    { col: 'is_verified',         def: "ALTER TABLE clients ADD COLUMN is_verified TINYINT(1) DEFAULT 0" },
    { col: 'verification_token',  def: "ALTER TABLE clients ADD COLUMN verification_token VARCHAR(255) DEFAULT NULL" },
    { col: 'verification_expires', def: "ALTER TABLE clients ADD COLUMN verification_expires DATETIME DEFAULT NULL" },
    { col: 'reset_token',         def: "ALTER TABLE clients ADD COLUMN reset_token VARCHAR(255) DEFAULT NULL" },
    { col: 'reset_token_expires', def: "ALTER TABLE clients ADD COLUMN reset_token_expires DATETIME DEFAULT NULL" },
    { col: 'last_login_at',       def: "ALTER TABLE clients ADD COLUMN last_login_at DATETIME DEFAULT NULL" },
  ];

  for (const { col, def } of cols) {
    try {
      await execute(def);
      console.log(`  ✅ clients.${col} added`);
    } catch (err) {
      if (err.code === 'ER_DUP_FIELDNAME') continue; // already exists
      // Check for "Duplicate column name" in message
      if (err.message?.includes('Duplicate column')) continue;
      console.error(`  ⚠️  Failed to add clients.${col}:`, err.message);
    }
  }

  // Ensure 'merchant' value exists in client_category ENUM
  try {
    await execute(`ALTER TABLE clients MODIFY COLUMN client_category
      ENUM('ecommerce','restaurant','corporate','retail','wholesale','food','logistics','healthcare','tech','merchant','other')
      DEFAULT 'other'`);
  } catch { /* already correct */ }

  // Ensure index on email for login lookups
  try {
    await execute('ALTER TABLE clients ADD INDEX idx_client_email (email)');
  } catch { /* already exists */ }
  try {
    await execute('ALTER TABLE clients ADD INDEX idx_client_phone (phone)');
  } catch { /* already exists */ }
}

// Run migration on import
ensureClientAuthSchema().catch(err => console.error('Client auth schema error:', err.message));

/* ──────────────────────────────────────────────────────────────
 * Helper: resolve tenant from slug or pick the first active one
 * ────────────────────────────────────────────────────────────── */
async function resolveTenant(slug) {
  if (slug) {
    const [t] = await query(
      "SELECT id, name, slug, logo_url, logo_url_white, industry, status FROM tenants WHERE slug = ? AND status != 'cancelled'",
      [slug]
    );
    return t || null;
  }
  // Fallback: first active tenant
  const [t] = await query(
    "SELECT id, name, slug, logo_url, logo_url_white, industry, status FROM tenants WHERE status != 'cancelled' ORDER BY id ASC LIMIT 1"
  );
  return t || null;
}

/* ══════════════════════════════════════════════════════════════
 * POST /register — Merchant self-registration
 * ══════════════════════════════════════════════════════════════ */
router.post('/register', async (req, res) => {
  try {
    const {
      full_name, company_name, email, phone, password,
      address_line1, area, city, emirate = 'Dubai',
      type = 'corporate', tenant_slug
    } = req.body;

    if (!full_name || !email || !phone || !password) {
      return res.status(400).json({ success: false, message: 'Name, email, phone, and password required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    // Resolve tenant
    const tenant = await resolveTenant(tenant_slug);
    if (!tenant) {
      return res.status(400).json({ success: false, message: 'Invalid platform domain' });
    }
    if (tenant.status === 'suspended') {
      return res.status(403).json({ success: false, message: 'This platform is currently suspended' });
    }

    // Check duplicate email/phone within tenant
    const [existing] = await query(
      'SELECT id FROM clients WHERE tenant_id = ? AND (email = ? OR phone = ?)',
      [tenant.id, email, phone]
    );
    if (existing) {
      return res.status(409).json({ success: false, message: 'A merchant with this email or phone already exists' });
    }

    // Hash password
    const password_hash = await bcrypt.hash(password, 12);

    // Generate verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h

    // Create client record
    const clientResult = await execute(
      `INSERT INTO clients (
        tenant_id, full_name, company_name, email, phone,
        type, client_category, address_line1, area, city, emirate,
        password_hash, is_verified, verification_token, verification_expires,
        is_active
      ) VALUES (?, ?, ?, ?, ?, ?, 'merchant', ?, ?, ?, ?, ?, 0, ?, ?, 1)`,
      [
        tenant.id, full_name, company_name || null, email, phone,
        type, address_line1 || null, area || null, city || null, emirate,
        password_hash, verificationToken, verificationExpires,
      ]
    );

    const clientId = clientResult.insertId;

    // Also create a user record with role='client' for JWT auth middleware compatibility
    const username = `client_${clientId}`;
    const userResult = await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role, is_active, is_owner)
       VALUES (?, ?, ?, ?, ?, ?, 'client', 1, 0)`,
      [tenant.id, full_name, username, email, phone, password_hash]
    );
    const userId = userResult.insertId;

    // Link client to user
    await execute('UPDATE clients SET user_id = ? WHERE id = ?', [userId, clientId]);

    // Send verification email
    const verifyUrl = `${config.frontendUrl}/merchant/verify-email?token=${verificationToken}`;
    sendNotificationEmail({
      to: email,
      tenantId: tenant.id,
      subject: 'Verify your merchant account',
      title: 'Welcome to ' + (tenant.name || 'Trasealla Solutions'),
      body: `
        <p>Hi <strong>${full_name}</strong>,</p>
        <p>Thank you for registering as a merchant. Please verify your email address to activate your account.</p>
        <p>Click the button below to verify your email.</p>
      `,
      ctaText: 'Verify Email',
      ctaUrl: verifyUrl,
    }).catch(err => console.error('[ClientAuth] Verification email error:', err.message));

    // Generate token so client can login immediately (but limited until verified)
    const token = generateToken({ id: userId, username, role: 'client', tenant_id: tenant.id });

    res.cookie('auth_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    return res.status(201).json({
      success: true,
      data: {
        id: userId,
        client_id: clientId,
        full_name,
        company_name: company_name || null,
        email,
        phone,
        role: 'client',
        is_verified: false,
        tenant: {
          id: tenant.id,
          name: tenant.name,
          slug: tenant.slug,
          logo_url: tenant.logo_url,
          logo_url_white: tenant.logo_url_white,
        },
        token,
      },
    });
  } catch (err) {
    console.error('[ClientAuth] Register error:', err);
    return res.status(500).json({ success: false, message: 'Registration failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * POST /verify-email — Verify email with token
 * ══════════════════════════════════════════════════════════════ */
router.post('/verify-email', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ success: false, message: 'Verification token required' });

    const [client] = await query(
      'SELECT id, user_id FROM clients WHERE verification_token = ? AND verification_expires > NOW()',
      [token]
    );
    if (!client) {
      return res.status(400).json({ success: false, message: 'Invalid or expired verification link' });
    }

    await execute(
      'UPDATE clients SET is_verified = 1, verification_token = NULL, verification_expires = NULL WHERE id = ?',
      [client.id]
    );

    return res.json({ success: true, message: 'Email verified successfully. You can now log in.' });
  } catch (err) {
    console.error('[ClientAuth] Verify error:', err);
    return res.status(500).json({ success: false, message: 'Verification failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * POST /login — Client login
 * ══════════════════════════════════════════════════════════════ */
router.post('/login', async (req, res) => {
  try {
    const { email, password, tenant_slug } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password required' });
    }

    let client, tenant;

    if (tenant_slug) {
      // Specific tenant login
      tenant = await resolveTenant(tenant_slug);
      if (!tenant) {
        return res.status(400).json({ success: false, message: 'Platform not found' });
      }
      [client] = await query(
        `SELECT c.*, u.id as user_id, u.username, u.is_active as user_active
         FROM clients c
         LEFT JOIN users u ON c.user_id = u.id
         WHERE c.tenant_id = ? AND (c.email = ? OR c.phone = ?) AND c.password_hash IS NOT NULL`,
        [tenant.id, email, email]
      );
    } else {
      // No tenant specified — search across all active tenants by email/phone
      [client] = await query(
        `SELECT c.*, u.id as user_id, u.username, u.is_active as user_active
         FROM clients c
         LEFT JOIN users u ON c.user_id = u.id
         JOIN tenants t ON c.tenant_id = t.id AND t.status NOT IN ('cancelled','suspended')
         WHERE (c.email = ? OR c.phone = ?) AND c.password_hash IS NOT NULL
         ORDER BY c.last_login_at DESC
         LIMIT 1`,
        [email, email]
      );
      if (client) {
        [tenant] = await query(
          "SELECT id, name, slug, logo_url, logo_url_white, industry, status FROM tenants WHERE id = ?",
          [client.tenant_id]
        );
      }
    }

    if (!client || !tenant) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (!client.is_active) {
      return res.status(403).json({ success: false, message: 'Account is deactivated. Contact support.' });
    }

    // Verify password
    const valid = await bcrypt.compare(password, client.password_hash);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (!client.is_verified) {
      return res.status(403).json({
        success: false,
        message: 'Please verify your email first. Check your inbox.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    // Update last login
    await execute('UPDATE clients SET last_login_at = NOW() WHERE id = ?', [client.id]);
    if (client.user_id) {
      await execute('UPDATE users SET last_login_at = NOW() WHERE id = ?', [client.user_id]);
    }

    // Generate JWT
    const token = generateToken({
      id: client.user_id,
      username: client.username || `client_${client.id}`,
      role: 'client',
      tenant_id: tenant.id,
    });

    res.cookie('auth_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    return res.json({
      success: true,
      data: {
        id: client.user_id,
        client_id: client.id,
        full_name: client.full_name,
        company_name: client.company_name,
        email: client.email,
        phone: client.phone,
        role: 'client',
        is_verified: !!client.is_verified,
        tenant: {
          id: tenant.id,
          name: tenant.name,
          slug: tenant.slug,
          logo_url: tenant.logo_url,
          logo_url_white: tenant.logo_url_white,
          industry: tenant.industry,
        },
        token,
      },
    });
  } catch (err) {
    console.error('[ClientAuth] Login error:', err);
    return res.status(500).json({ success: false, message: 'Login failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * POST /forgot-password — Send reset email
 * ══════════════════════════════════════════════════════════════ */
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ success: false, message: 'Email required' });

    // Always respond success to prevent enumeration
    const [client] = await query(
      'SELECT id, full_name, email, tenant_id FROM clients WHERE email = ? AND password_hash IS NOT NULL',
      [email]
    );

    if (client) {
      const resetToken = crypto.randomBytes(32).toString('hex');
      const resetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await execute(
        'UPDATE clients SET reset_token = ?, reset_token_expires = ? WHERE id = ?',
        [resetToken, resetExpires, client.id]
      );

      const resetUrl = `${config.frontendUrl}/merchant/reset-password?token=${resetToken}`;

      sendNotificationEmail({
        to: client.email,
        tenantId: client.tenant_id,
        subject: 'Reset your merchant password',
        title: 'Reset Your Password',
        body: `
          <p>Hi <strong>${client.full_name || 'there'}</strong>,</p>
          <p>We received a request to reset your merchant account password.</p>
          <p>Click the button below to set a new password. This link expires in <strong>1 hour</strong>.</p>
          <p>If you didn't request this, you can safely ignore this email.</p>
        `,
        ctaText: 'Reset Password',
        ctaUrl: resetUrl,
      }).catch(err => console.error('[ClientAuth] Reset email error:', err.message));
    }

    return res.json({
      success: true,
      message: "If that email is registered, you'll receive a reset link shortly.",
    });
  } catch (err) {
    console.error('[ClientAuth] Forgot password error:', err);
    return res.status(500).json({ success: false, message: 'Request failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * POST /reset-password — Set new password via token
 * ══════════════════════════════════════════════════════════════ */
router.post('/reset-password', async (req, res) => {
  try {
    const { token, new_password } = req.body;
    if (!token || !new_password) {
      return res.status(400).json({ success: false, message: 'Token and new password required' });
    }
    if (new_password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const [client] = await query(
      'SELECT id, user_id FROM clients WHERE reset_token = ? AND reset_token_expires > NOW()',
      [token]
    );
    if (!client) {
      return res.status(400).json({ success: false, message: 'Invalid or expired reset link' });
    }

    const hashed = await bcrypt.hash(new_password, 12);

    // Update client password
    await execute(
      'UPDATE clients SET password_hash = ?, reset_token = NULL, reset_token_expires = NULL WHERE id = ?',
      [hashed, client.id]
    );

    // Also update the linked user
    if (client.user_id) {
      await execute('UPDATE users SET password = ? WHERE id = ?', [hashed, client.user_id]);
    }

    return res.json({ success: true, message: 'Password updated successfully. You can now log in.' });
  } catch (err) {
    console.error('[ClientAuth] Reset password error:', err);
    return res.status(500).json({ success: false, message: 'Reset failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * GET /session — Validate client session
 * ══════════════════════════════════════════════════════════════ */
router.get('/session', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'client') {
      return res.status(403).json({ success: false, message: 'Not a client account' });
    }

    const [client] = await query(
      `SELECT c.*, t.name as tenant_name, t.slug as tenant_slug, t.logo_url as tenant_logo,
              t.logo_url_white as tenant_logo_white, t.industry as tenant_type, t.status as tenant_status
       FROM clients c
       LEFT JOIN tenants t ON c.tenant_id = t.id
       WHERE c.user_id = ? AND c.tenant_id = ?`,
      [req.user.id, req.user.tenant_id]
    );

    if (!client) {
      return res.status(404).json({ success: false, message: 'Client profile not found' });
    }

    return res.json({
      success: true,
      data: {
        id: req.user.id,
        client_id: client.id,
        full_name: client.full_name,
        company_name: client.company_name,
        email: client.email,
        phone: client.phone,
        role: 'client',
        is_verified: !!client.is_verified,
        address_line1: client.address_line1,
        area: client.area,
        city: client.city,
        emirate: client.emirate,
        tenant: {
          id: client.tenant_id,
          name: client.tenant_name,
          slug: client.tenant_slug,
          logo_url: client.tenant_logo,
          logo_url_white: client.tenant_logo_white,
          industry: client.tenant_type,
          status: client.tenant_status,
        },
      },
    });
  } catch (err) {
    console.error('[ClientAuth] Session error:', err);
    return res.status(500).json({ success: false, message: 'Session check failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * PUT /change-password — Change password (authenticated)
 * ══════════════════════════════════════════════════════════════ */
router.put('/change-password', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'client') {
      return res.status(403).json({ success: false, message: 'Not a client account' });
    }

    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
      return res.status(400).json({ success: false, message: 'Both passwords required' });
    }
    if (new_password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const [client] = await query(
      'SELECT id, password_hash FROM clients WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.user.tenant_id]
    );
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });

    const valid = await bcrypt.compare(current_password, client.password_hash);
    if (!valid) return res.status(400).json({ success: false, message: 'Current password is incorrect' });

    const hashed = await bcrypt.hash(new_password, 12);
    await execute('UPDATE clients SET password_hash = ? WHERE id = ?', [hashed, client.id]);
    if (req.user.id) {
      await execute('UPDATE users SET password = ? WHERE id = ?', [hashed, req.user.id]);
    }

    return res.json({ success: true, message: 'Password changed successfully' });
  } catch (err) {
    console.error('[ClientAuth] Change password error:', err);
    return res.status(500).json({ success: false, message: 'Password change failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * POST /logout — Clear session cookie
 * ══════════════════════════════════════════════════════════════ */
router.post('/logout', (_req, res) => {
  res.clearCookie('auth_token');
  return res.json({ success: true, message: 'Logged out' });
});

export default router;
