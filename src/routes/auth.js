import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { generateToken, authMiddleware } from '../middleware/auth.js';
import { sendNotificationEmail } from '../lib/email.js';
import { config } from '../config.js';

const router = express.Router();

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { username, password, subdomain } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username and password required' });
    }

    let sql = `
      SELECT u.id, u.tenant_id, u.username, u.email, u.password, u.full_name,
             u.role, u.is_active, u.is_owner, u.avatar_url, u.email_verified,
             t.name as tenant_name, t.slug as tenant_slug, t.status as tenant_status,
             t.logo_url as tenant_logo, t.logo_url_white as tenant_logo_white,
             t.industry as tenant_type, t.currency as tenant_currency,
             t.country as tenant_country, t.company_lat, t.company_lng, dr.id as driver_id
      FROM users u
      LEFT JOIN tenants t ON u.tenant_id = t.id
      LEFT JOIN drivers dr ON dr.user_id = u.id
      WHERE (u.username = ? OR u.email = ? OR dr.email = ?)
    `;
    const params = [username, username, username];

    if (subdomain) {
      sql += ' AND t.slug = ?';
      params.push(subdomain);
    }

    const users = await query(sql, params);
    if (!users.length) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const user = users[0];
    if (!user.is_active) {
      return res.status(403).json({ success: false, message: 'Account is inactive' });
    }
    // Allow suspended/trial_expired tenants to log in so they can reach Stripe to reactivate.
    // The frontend will read the warning flags and show an upgrade/reactivation wall.
    let subscription_warning = null;
    if (user.tenant_status === 'suspended') {
      subscription_warning = { suspended: true, message: 'Your account has been suspended. Please upgrade or update billing to restore access.' };
    }
    if (user.tenant_status === 'pending_verification') {
      return res.status(403).json({ success: false, message: 'Please verify your email before logging in. Check your inbox for the verification link.', code: 'EMAIL_NOT_VERIFIED' });
    }
    if (!user.email_verified && user.is_owner) {
      return res.status(403).json({ success: false, message: 'Please verify your email before logging in. Check your inbox for the verification link.', code: 'EMAIL_NOT_VERIFIED' });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const token = generateToken(user);
    await execute('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);

    // Load permitted modules from role
    let permitted_modules = null;
    let role_name = null;
    if (user.role) {
      const [roleRow] = await query(
        'SELECT id, name, name_ar, slug, modules FROM roles WHERE tenant_id = ? AND slug = ?',
        [user.tenant_id, user.role]
      );
      if (roleRow) {
        role_name = roleRow.name;
        permitted_modules = Array.isArray(roleRow.modules) ? roleRow.modules
          : typeof roleRow.modules === 'string' ? (()=>{ try { return JSON.parse(roleRow.modules); } catch { return []; } })()
          : [];
      }
    }

    // Drivers always get a restricted default set if no explicit role row was found
    if (user.role === 'driver' && !Array.isArray(permitted_modules)) {
      permitted_modules = ['driver-dashboard', 'my-deliveries', 'driver-scan', 'barcode'];
    }

    // Apply tenant-level module restrictions from settings.allowed_modules
    const [tenantRow] = await query('SELECT settings FROM tenants WHERE id = ?', [user.tenant_id]);
    if (tenantRow) {
      let tenantSettings = tenantRow.settings || {};
      if (typeof tenantSettings === 'string') try { tenantSettings = JSON.parse(tenantSettings); } catch { tenantSettings = {}; }
      if (Array.isArray(tenantSettings.allowed_modules) && tenantSettings.allowed_modules.length > 0) {
        const tenantModules = tenantSettings.allowed_modules;
        if (Array.isArray(permitted_modules)) {
          // Intersect role modules with tenant modules
          permitted_modules = permitted_modules.filter(m => tenantModules.includes(m));
        } else {
          // Admin/owner with unrestricted role → restrict to tenant modules
          permitted_modules = tenantModules;
        }
      }
    }

    res.cookie('auth_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    const { password: _p, ...userData } = user;
    // Build nested tenant object for frontend caching
    const tenant = {
      id: userData.tenant_id,
      name: userData.tenant_name,
      slug: userData.tenant_slug,
      logo_url: userData.tenant_logo,
      logo_url_white: userData.tenant_logo_white,
      industry: userData.tenant_type,
      status: userData.tenant_status,
      currency: userData.tenant_currency || 'AED',
      country: userData.tenant_country || 'UAE',
      company_lat: userData.company_lat || null,
      company_lng: userData.company_lng || null,
    };
    const response = { success: true, data: { ...userData, tenant, token, role_name, permitted_modules } };
    if (subscription_warning) response.subscription_warning = subscription_warning;
    return res.json(response);
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ success: false, message: 'Login failed' });
  }
});

// POST /api/auth/driver-login  — Mobile app driver-only login
router.post('/driver-login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username/email/phone and password are required' });
    }

    // Find user with driver role, matching by username, email, or driver phone/email
    const users = await query(
      `SELECT u.id, u.tenant_id, u.username, u.email, u.password, u.full_name,
              u.role, u.is_active, u.avatar_url,
              t.name as tenant_name, t.slug as tenant_slug, t.status as tenant_status,
              t.logo_url as tenant_logo, t.logo_url_white as tenant_logo_white,              t.company_lat, t.company_lng,              d.id as driver_id
       FROM users u
       LEFT JOIN tenants t ON u.tenant_id = t.id
       LEFT JOIN drivers d ON d.user_id = u.id
       WHERE u.role = 'driver'
         AND (u.username = ? OR u.email = ? OR d.phone = ? OR d.email = ?)`,
      [username, username, username, username]
    );

    if (!users.length) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const user = users[0];
    if (!user.is_active) {
      return res.status(403).json({ success: false, message: 'Account is inactive. Contact your administrator.' });
    }
    // Allow suspended tenant drivers to log in with a warning (admin can reactivate via Stripe)
    let subscription_warning = null;
    if (user.tenant_status === 'suspended') {
      subscription_warning = { suspended: true, message: 'Your company account has been suspended. Contact your administrator.' };
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    // Generate token
    const token = generateToken(user);
    await execute('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);

    // Load full driver profile
    const [driver] = await query(
      `SELECT d.*, z.name as zone_name,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status = 'in_transit') as active_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id) as total_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status = 'delivered') as delivered_orders,
              (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND DATE(o.created_at) = CURDATE()) as orders_today,
              (SELECT COALESCE(SUM(o.delivery_fee),0) FROM orders o WHERE o.driver_id = d.id AND o.status = 'delivered') as total_earned
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       WHERE d.user_id = ? AND d.tenant_id = ?`,
      [user.id, user.tenant_id]
    );

    res.json({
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
          company_lat: user.company_lat || null,
          company_lng: user.company_lng || null,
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
        active_orders: driver.active_orders,
        total_orders: driver.total_orders,
        delivered_orders: driver.delivered_orders,
        orders_today: driver.orders_today,
        total_earned: driver.total_earned,
      } : null,
      ...(subscription_warning ? { subscription_warning } : {}),
    });
  } catch (err) {
    console.error('Driver login error:', err);
    return res.status(500).json({ success: false, message: 'Login failed' });
  }
});

// GET /api/auth/session
router.get('/session', authMiddleware, async (req, res) => {
  try {
    const [user] = await query(
      `SELECT u.id, u.tenant_id, u.username, u.email, u.full_name, u.role, u.role_id,
              u.is_active, u.is_owner, u.avatar_url,
              t.name as tenant_name, t.slug as tenant_slug, t.industry as tenant_type,
              t.status as tenant_status, t.logo_url as tenant_logo,
              t.logo_url_white as tenant_logo_white, t.currency as tenant_currency,
              t.country as tenant_country, t.company_lat, t.company_lng, dr.id as driver_id
       FROM users u
       LEFT JOIN tenants t ON u.tenant_id = t.id
       LEFT JOIN drivers dr ON dr.user_id = u.id
       WHERE u.id = ?`,
      [req.user.id]
    );

    // Load permitted modules from role
    let permitted_modules = null;
    let role_name = null;
    if (user.role_id) {
      const [roleRow] = await query('SELECT name, name_ar, slug, modules FROM roles WHERE id = ?', [user.role_id]);
      if (roleRow) {
        role_name = roleRow.name;
        permitted_modules = Array.isArray(roleRow.modules) ? roleRow.modules
          : typeof roleRow.modules === 'string' ? (()=>{ try { return JSON.parse(roleRow.modules); } catch { return []; } })()
          : [];
      }
    } else if (user.role) {
      // Fallback: match by slug
      const [roleRow] = await query('SELECT name, name_ar, slug, modules FROM roles WHERE tenant_id = ? AND slug = ?', [user.tenant_id, user.role]);
      if (roleRow) {
        role_name = roleRow.name;
        permitted_modules = Array.isArray(roleRow.modules) ? roleRow.modules
          : typeof roleRow.modules === 'string' ? (()=>{ try { return JSON.parse(roleRow.modules); } catch { return []; } })()
          : [];
      }
    }

    // Admin/owner gets all modules by default
    if (user.is_owner && (!permitted_modules || permitted_modules.length === 0)) {
      permitted_modules = null; // null = unrestricted
    }

    // Drivers always get a restricted default set if no explicit role row was found
    if (user.role === 'driver' && !Array.isArray(permitted_modules)) {
      permitted_modules = ['driver-dashboard', 'my-deliveries', 'driver-scan', 'barcode'];
    }

    // Apply tenant-level module restrictions from settings.allowed_modules
    const tenantData = await query('SELECT settings FROM tenants WHERE id = ?', [user.tenant_id]);
    if (tenantData && tenantData[0]) {
      let tenantSettings = tenantData[0].settings || {};
      if (typeof tenantSettings === 'string') try { tenantSettings = JSON.parse(tenantSettings); } catch { tenantSettings = {}; }
      if (Array.isArray(tenantSettings.allowed_modules) && tenantSettings.allowed_modules.length > 0) {
        const tenantModules = tenantSettings.allowed_modules;
        if (Array.isArray(permitted_modules)) {
          permitted_modules = permitted_modules.filter(m => tenantModules.includes(m));
        } else {
          permitted_modules = tenantModules;
        }
      }
    }

    // Build nested tenant object for frontend caching
    const tenant = {
      id: user.tenant_id,
      name: user.tenant_name,
      slug: user.tenant_slug,
      logo_url: user.tenant_logo,
      logo_url_white: user.tenant_logo_white,
      industry: user.tenant_type,
      status: user.tenant_status,
      currency: user.tenant_currency || 'AED',
      country: user.tenant_country || 'UAE',
      company_lat: user.company_lat || null,
      company_lng: user.company_lng || null,
    };
    return res.json({ success: true, data: { ...user, tenant, role_name, permitted_modules } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Session check failed' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  res.clearCookie('auth_token');
  return res.json({ success: true, message: 'Logged out' });
});

// GET /api/auth/branding?slug=xxx — public endpoint, no auth needed
// Returns tenant logos for login/public pages
router.get('/branding', async (req, res) => {
  try {
    const { slug } = req.query;
    let tenantRow;
    if (slug) {
      [tenantRow] = await query(
        'SELECT name, logo_url, logo_url_white FROM tenants WHERE slug = ? AND status != ?',
        [slug, 'cancelled']
      );
    } else {
      // No slug — return first active tenant (single-tenant / localhost fallback)
      [tenantRow] = await query(
        'SELECT name, logo_url, logo_url_white FROM tenants WHERE status != ? ORDER BY id ASC LIMIT 1',
        ['cancelled']
      );
    }
    if (!tenantRow) {
      return res.json({ success: true, data: { name: 'Trasealla Solutions', logo_url: null, logo_url_white: null } });
    }
    return res.json({ success: true, data: { name: tenantRow.name, logo_url: tenantRow.logo_url, logo_url_white: tenantRow.logo_url_white } });
  } catch (err) {
    return res.json({ success: true, data: { name: 'Trasealla Solutions', logo_url: null, logo_url_white: null } });
  }
});

// POST /api/auth/register-tenant
router.post('/register-tenant', async (req, res) => {
  try {
    const { tenant_name, tenant_type, full_name, email, username, password, phone } = req.body;
    if (!tenant_name || !email || !username || !password || !full_name) {
      return res.status(400).json({ success: false, message: 'All fields required' });
    }

    const exists = await query('SELECT id FROM users WHERE username = ? OR email = ?', [username, email]);
    if (exists.length) {
      return res.status(409).json({ success: false, message: 'Username or email already exists' });
    }

    const slug = tenant_name.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-');
    const hashed = await bcrypt.hash(password, 12);

    const tenantResult = await execute(
      `INSERT INTO tenants (name, slug, email, industry, status, trial_ends_at) VALUES (?, ?, ?, ?, 'trial', DATE_ADD(NOW(), INTERVAL 14 DAY))`,
      [tenant_name, slug, email, tenant_type || 'delivery']
    );
    const tenantId = tenantResult.insertId;

    await execute('INSERT INTO wallets (tenant_id) VALUES (?)', [tenantId]);

    const userResult = await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role, is_owner, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 'admin', TRUE, TRUE)`,
      [tenantId, full_name, username, email, phone || null, hashed]
    );

    const [newUser] = await query(
      `SELECT u.*, t.name as tenant_name, t.slug as tenant_slug, t.industry as tenant_type
       FROM users u JOIN tenants t ON u.tenant_id = t.id WHERE u.id = ?`,
      [userResult.insertId]
    );
    const token = generateToken(newUser);

    res.cookie('auth_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 });
    const { password: _p, ...safe } = newUser;
    return res.status(201).json({ success: true, data: { ...safe, token } });
  } catch (err) {
    console.error('Register tenant error:', err);
    return res.status(500).json({ success: false, message: 'Registration failed' });
  }
});

// POST /api/auth/forgot-password  (PUBLIC — no auth required)
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ success: false, message: 'Email required' });

    // Always respond with success to prevent email enumeration
    // Also check drivers.email so drivers whose users.email is an internal address
    // can still receive a password reset via their real email.
    // Also check tenants.email so tenant owner can reset using the company contact email.
    const users = await query(
      `SELECT u.id, u.full_name, u.email, u.tenant_id,
              COALESCE(dr.email, u.email) AS contact_email
       FROM users u
       LEFT JOIN drivers dr ON dr.user_id = u.id
       LEFT JOIN tenants t ON t.id = u.tenant_id
       WHERE (u.email = ? OR dr.email = ? OR (t.email = ? AND u.is_owner = 1))
             AND u.is_active = 1
       LIMIT 1`,
      [email, email, email]
    );

    if (users.length) {
      const user = users[0];
      const token   = crypto.randomBytes(32).toString('hex');
      const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await execute(
        'UPDATE users SET password_reset_token = ?, password_reset_expires = ? WHERE id = ?',
        [token, expires, user.id]
      );

      const resetUrl = `${config.frontendUrl}/reset-password?token=${token}`;

      // Fire-and-forget (don't block response on email delivery)
      sendNotificationEmail({
        to: user.contact_email || user.email,
        tenantId: user.tenant_id,
        subject: 'Reset your password',
        title: 'Reset Your Password',
        body: `
          <p>Hi <strong>${user.full_name || 'there'}</strong>,</p>
          <p>We received a request to reset the password for your account.</p>
          <p>Click the button below to set a new password. This link will expire in <strong>1 hour</strong>.</p>
          <p>If you didn't request this, you can safely ignore this email — your password will not change.</p>
        `,
        ctaText: 'Reset Password',
        ctaUrl: resetUrl,
        copyLink: resetUrl,
        expiryNote: '1 hour',
      }).catch(err => console.error('[ForgotPassword] Email error:', err.message));
    }

    return res.json({
      success: true,
      message: "If that email is registered, you'll receive a reset link shortly.",
    });
  } catch (err) {
    console.error('Forgot password error:', err);
    return res.status(500).json({ success: false, message: 'Request failed' });
  }
});

// POST /api/auth/reset-password  (PUBLIC — no auth required)
router.post('/reset-password', async (req, res) => {
  try {
    const { token, new_password } = req.body;
    if (!token || !new_password) {
      return res.status(400).json({ success: false, message: 'Token and new password required' });
    }
    if (new_password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const users = await query(
      'SELECT id FROM users WHERE password_reset_token = ? AND password_reset_expires > NOW() AND is_active = 1',
      [token]
    );
    if (!users.length) {
      return res.status(400).json({ success: false, message: 'This link is invalid or has expired.' });
    }

    const hashed = await bcrypt.hash(new_password, 12);
    await execute(
      'UPDATE users SET password = ?, password_reset_token = NULL, password_reset_expires = NULL WHERE id = ?',
      [hashed, users[0].id]
    );

    return res.json({ success: true, message: 'Password updated successfully. You can now log in.' });
  } catch (err) {
    console.error('Reset password error:', err);
    return res.status(500).json({ success: false, message: 'Reset failed' });
  }
});

// PUT /api/auth/change-password
router.put('/change-password', authMiddleware, async (req, res) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
      return res.status(400).json({ success: false, message: 'Both passwords required' });
    }
    const [user] = await query('SELECT password FROM users WHERE id = ?', [req.user.id]);
    const valid = await bcrypt.compare(current_password, user.password);
    if (!valid) return res.status(400).json({ success: false, message: 'Current password incorrect' });
    const hashed = await bcrypt.hash(new_password, 12);
    await execute('UPDATE users SET password = ? WHERE id = ?', [hashed, req.user.id]);
    return res.json({ success: true, message: 'Password changed' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Password change failed' });
  }
});

export default router;
