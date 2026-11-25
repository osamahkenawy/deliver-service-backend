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
 *
 * Release 1.8e (docs/simplify-2026-11/RULES-1.8E.md): a sign up through the company link waits for the
 * company's OK (clients.approval 'pending', lib/merchant-signup.js). The company hears once, when the
 * email is first confirmed, and every sign in door runs the same check (merchantAccess).
 */

import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import net from 'node:net';
import pool, { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { issueSessionToken, sessionCookie, loginKind, endRequestSessions, revokeUserSessions } from '../lib/auth-sessions.js';
import { sendEmail, getTenantBranding } from '../lib/email.js';
import { logAudit } from '../lib/audit.js';
import { config } from '../config.js';
import { validatePassword, validatePhoneDigits, isLinkToken } from '../lib/validation.js';
import { verifyLoginPassword } from '../lib/passwords.js';
import { loginFailureLimiter, authFailureIpLimiter, merchantSignupLimiter, merchantResendLimiter, MERCHANT_MAILS_PER_15_MIN } from '../lib/rate-limits.js';
import {
  ensureSignupColumns, companyContact, signupLang, signupConfirmEmail, resetPasswordEmail, merchantAccess, markEmailConfirmed, tellCompany,
} from '../lib/merchant-signup.js';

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
    { col: 'must_change_password', def: "ALTER TABLE clients ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0" },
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
/* The company's country, currency and office pin: the merchant portal shows that country's regions,
   prices in that currency and starts its maps there (same defaults as the staff session). */
const tenantPlace = (t) => ({
  country: t.country || 'UAE',
  currency: t.currency || 'AED',
  company_lat: t.company_lat ?? null,
  company_lng: t.company_lng ?? null,
});

async function resolveTenant(slug) {
  // Only an explicit company: guessing (the old "first tenant" fallback) put merchants of every
  // company into one customer's account
  if (!slug) return null;
  const [t] = await query(
    "SELECT id, name, slug, logo_url, logo_url_white, industry, status, country, currency, company_lat, company_lng FROM tenants WHERE slug = ? AND status != 'cancelled'",
    [String(slug).trim().toLowerCase()]
  );
  return t || null;
}

// The confirm email (release 1.8e, R3): in their sign up language, under the company's look, names escaped, and it
// says what comes next (the company checks them) instead of "activate your account". `name` is their business name.
// approved: an old sign up the company already OK'd asks for the link again, so the email skips "they check you next".
async function sendMerchantVerification({ email, name, lang, tenantId, tenantName, tenantSlug, token, approved = false }) {
  // The company link carries on to the login page after verifying (that company's branding)
  const verifyUrl = `${config.frontendUrl}/merchant/verify-email?token=${token}${tenantSlug ? `&tenant=${encodeURIComponent(tenantSlug)}` : ''}`;
  const brand = await getTenantBranding(tenantId);
  // Only the company's own logo: getTenantBranding's logoUrl falls back to Traseallo's
  const company = brand?.kind === 'company' ? { name: brand.name, logoUrl: brand.ownLogoUrl } : { name: tenantName };
  const mail = signupConfirmEmail({ lang, name, company, link: verifyUrl, approved });
  return sendEmail({ to: email, subject: mail.subject, html: mail.html, text: mail.text, tenantId });
}

// The reset email (Forgot password) in the language they signed up in, else English, under the company's look (D153)
async function sendMerchantReset({ email, name, lang, tenantId, tenantName, link }) {
  const brand = await getTenantBranding(tenantId);
  const company = brand?.kind === 'company' ? { name: brand.name, logoUrl: brand.ownLogoUrl } : { name: tenantName };
  const mail = resetPasswordEmail({ lang, name, company, link });
  return sendEmail({ to: email, subject: mail.subject, html: mail.html, text: mail.text, tenantId });
}

// One inbox gets at most MERCHANT_MAILS_PER_15_MIN confirm or reset emails in 15 minutes (D154), counted on every
// merchant row with that address: merchantResendLimiter counts the address as typed, but MySQL matches accented and
// invisible variants of it to the same rows, and one address can sit on rows of several companies. Each row counts the
// emails sent to it in its own 15 minute window; the rows are locked while one email is claimed, so two requests at once
// can't both take the last one. The count and the new link change together, so the link changes only when an email
// really goes and the last one keeps working. `row` is the matched row { id, email }. -> true when this email may go
async function claimMail(row, set, args) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      'SELECT IF(auth_mail_since > NOW() - INTERVAL 15 MINUTE, auth_mail_count, 0) AS n FROM clients WHERE email = ? FOR UPDATE', [row.email]);
    let claimed = false;
    if (rows.reduce((sum, r) => sum + (Number(r.n) || 0), 0) < MERCHANT_MAILS_PER_15_MIN) {
      const [r] = await conn.query(
        `UPDATE clients SET auth_mail_count = IF(auth_mail_since > NOW() - INTERVAL 15 MINUTE, auth_mail_count + 1, 1),
           auth_mail_since = IF(auth_mail_count = 1, NOW(), auth_mail_since), ${set}
         WHERE id = ?`,
        [...args, row.id]);
      claimed = r.affectedRows === 1;
    }
    await conn.commit();
    return claimed;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// Their emails come in the language of the page they signed up on, else the company's (Settings default_language)
const COMPANY_LANG_SQL = "(SELECT s.`value` FROM settings s WHERE s.tenant_id = c.tenant_id AND s.`key` = 'default_language' LIMIT 1)";

const ALREADY_SIGNED_UP = 'You already signed up with this email or phone. Sign in to see where it stands.';

// A refusal from merchantAccess as the JSON answer (403 with its code, and the company's name and phone when declined)
const refuse = (res, refused) => {
  const { status, ...body } = refused;
  return res.status(status).json({ success: false, ...body });
};

/* ══════════════════════════════════════════════════════════════
 * POST /resend-verification — new verification link for a merchant
 * (the old shared /public/resend-verification only knows company owners)
 * Always answers success so it can't be used to find registered emails.
 * At most 5 for one address in 15 minutes (release 1.8e, D154), so nobody's inbox can be flooded.
 * ══════════════════════════════════════════════════════════════ */
router.post('/resend-verification', authFailureIpLimiter, merchantResendLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email address' });
    }
    await ensureSignupColumns();
    // Active, able to sign in (a password: a merchant the team added without one has nothing to confirm) and not
    // confirmed yet: a sign up that waits for the OK gets it, a declined one doesn't. One email a call, to the same row
    // each time (a waiting sign up first, else the newest), as Forgot password picks it
    const [c] = await query(
      `SELECT c.id, c.full_name, c.company_name, c.email, c.tenant_id, c.signup_lang, c.approval, ${COMPANY_LANG_SQL} AS company_lang,
              t.name AS tenant_name, t.slug AS tenant_slug
       FROM clients c JOIN tenants t ON t.id = c.tenant_id
       WHERE c.email = ? AND (c.is_verified = 0 OR c.is_verified IS NULL) AND c.is_active = 1 AND c.approval <> 'declined'
         AND c.password_hash IS NOT NULL AND t.status NOT IN ('cancelled','suspended')
       ORDER BY (c.approval = 'pending') DESC, c.id DESC
       LIMIT 1`,
      [email]
    );
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);
    // Over the limit for this inbox: no email, and the link they have keeps working
    if (c && await claimMail(c, 'verification_token = ?, verification_expires = ?', [token, expires])) {
      sendMerchantVerification({ email: c.email, name: c.company_name || c.full_name, lang: signupLang(c.signup_lang, c.company_lang),
        tenantId: c.tenant_id, tenantName: c.tenant_name, tenantSlug: c.tenant_slug, token, approved: c.approval === 'approved' })
        .catch(err => console.error('[ClientAuth] Resend verification email error:', err.message));
    }
    return res.json({ success: true, message: 'If this email has an unverified merchant account, a new verification link is on its way.' });
  } catch (err) {
    console.error('[ClientAuth] Resend verification error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send. Please try again.' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * POST /register — Merchant self-registration
 * The link is public (release 1.8e, R3): 20 sign ups an hour from one visitor, and every sign up
 * waits for the company's OK (approval 'pending'; whatever the body says). The region is what they
 * picked or nothing (no Dubai default), and nobody at the company is told until the email is confirmed.
 * ══════════════════════════════════════════════════════════════ */
router.post('/register', merchantSignupLimiter, async (req, res) => {
  try {
    const {
      full_name, company_name, email, phone, password,
      address_line1, area, city, emirate, tenant_slug, lang,
    } = req.body;
    // The merchant type drives the courier's pricing rules (client_type), so merchants don't pick
    // it themselves: self sign-ups get the same default as merchants the courier adds, and the
    // courier changes it on the Merchants page
    const type = 'individual';

    // The team knows a merchant by the business name (the list, the OK, invoices), so it comes first
    const businessName = typeof company_name === 'string' ? company_name.trim() : '';
    if (!businessName) {
      return res.status(400).json({ success: false, code: 'BUSINESS_NAME_NEEDED', message: 'Add your business name.' });
    }
    if (!full_name || !email || !phone || !password) {
      return res.status(400).json({ success: false, message: 'Name, email, phone, and password required' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return res.status(400).json({ success: false, message: 'Invalid email address' });
    }
    const ph = validatePhoneDigits(phone);
    if (!ph.ok) return res.status(400).json({ success: false, message: ph.message });
    const pw = validatePassword(password);
    if (!pw.ok) return res.status(400).json({ success: false, message: pw.message });

    // Resolve tenant: merchants register through their delivery company's link (/merchant/register?tenant=<slug>)
    if (!tenant_slug) {
      return res.status(400).json({
        success: false, code: 'TENANT_LINK_REQUIRED',
        message: "Use your delivery company's merchant sign-up link to register.",
      });
    }
    const tenant = await resolveTenant(tenant_slug);
    if (!tenant) {
      return res.status(400).json({ success: false, code: 'TENANT_NOT_FOUND', message: "This sign-up link isn't valid. Ask your delivery company for a new one." });
    }
    // A company that can't take merchants: suspended, or its own email isn't confirmed yet
    if (tenant.status === 'suspended' || tenant.status === 'pending_verification') {
      return res.status(403).json({ success: false, code: 'SIGNUPS_CLOSED', message: 'This delivery company isn’t accepting new merchants right now.' });
    }

    // Check duplicate email/phone within tenant
    const [existing] = await query(
      'SELECT id FROM clients WHERE tenant_id = ? AND (email = ? OR phone = ?)',
      [tenant.id, email, phone]
    );
    if (existing) {
      return res.status(409).json({ success: false, code: 'ALREADY_SIGNED_UP', message: ALREADY_SIGNED_UP });
    }

    // Check if email is already registered in users table under a different role/tenant
    const [existingUser] = await query(
      'SELECT id, role, tenant_id FROM users WHERE email = ?', [email]
    );
    if (existingUser) {
      if (existingUser.role === 'client' && existingUser.tenant_id === tenant.id) {
        return res.status(409).json({ success: false, code: 'ALREADY_SIGNED_UP', message: ALREADY_SIGNED_UP });
      }
      return res.status(409).json({ success: false, message: 'That email is already registered on the platform' });
    }

    // The approval columns first: a sign up never lands without its waiting state (a failure stops it here)
    await ensureSignupColumns();
    // Their emails come in the page's language when it is one of the 12, else the company's, else English
    const signupLanguage = signupLang(lang, (await companyContact(tenant.id)).lang);

    // Hash password
    const password_hash = await bcrypt.hash(password, 12);

    // Generate verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h

    // Create client record: waiting for the company's OK (the only place that writes 'pending')
    const clientResult = await execute(
      `INSERT INTO clients (
        tenant_id, full_name, company_name, email, phone,
        type, client_category, address_line1, area, city, emirate,
        password_hash, is_verified, verification_token, verification_expires,
        is_active, approval, signup_lang
      ) VALUES (?, ?, ?, ?, ?, ?, 'merchant', ?, ?, ?, ?, ?, 0, ?, ?, 1, 'pending', ?)`,
      [
        tenant.id, full_name, businessName, email, phone,
        type, address_line1 || null, area || null, city || null, emirate || null,
        password_hash, verificationToken, verificationExpires, signupLanguage,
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

    // Who signed up from where (no user: the link is public). Behind Cloudflare req.ip is its edge address, so the
    // visitor Cloudflare names goes in too, kept apart: anyone reaching the server directly could send that header
    const cfVisitor = String(req.headers['cf-connecting-ip'] || '').trim();
    await logAudit({ tenantId: tenant.id, action: 'merchant.signup', entityType: 'client', entityId: clientId,
      newValue: { approval: 'pending', signup_lang: signupLanguage, ...(net.isIP(cfVisitor) ? { visitor_ip: cfVisitor } : {}) }, ip: req.ip });

    // Send verification email
    sendMerchantVerification({ email, name: businessName, lang: signupLanguage, tenantId: tenant.id, tenantName: tenant.name, tenantSlug: tenant.slug, token: verificationToken })
      .catch(err => console.error('[ClientAuth] Verification email error:', err.message));

    // No session until the email is verified: the merchant confirms the address, then signs in
    return res.status(201).json({
      success: true,
      data: {
        client_id: clientId,
        email,
        requires_verification: true,
        approval: 'pending',
        tenant: {
          id: tenant.id,
          name: tenant.name,
          slug: tenant.slug,
          logo_url: tenant.logo_url,
          logo_url_white: tenant.logo_url_white,
        },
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
    if (!isLinkToken(token)) return res.status(400).json({ success: false, message: 'Invalid or expired verification link' });

    const [client] = await query(
      'SELECT id, user_id, tenant_id FROM clients WHERE verification_token = ? AND verification_expires > NOW()',
      [token]
    );
    if (!client) {
      return res.status(400).json({ success: false, message: 'Invalid or expired verification link' });
    }
    // The answer says where their sign up stands (release 1.8e)
    await ensureSignupColumns();

    // The link works once
    await execute(
      'UPDATE clients SET verification_token = NULL, verification_expires = NULL WHERE id = ?',
      [client.id]
    );
    // Only the call that confirms the email tells the company (R5), so a link opened twice tells it once. Fire and
    // forget: the merchant never waits for the team's bell and emails. A sign up the team already OK'd tells nobody.
    const confirmed = await markEmailConfirmed(client.id);
    const [row] = await query(
      'SELECT c.approval, t.name AS company, t.phone FROM clients c JOIN tenants t ON t.id = c.tenant_id WHERE c.id = ?', [client.id]);
    if (confirmed && row?.approval === 'pending') {
      tellCompany(client.tenant_id, client.id).catch(err => console.error('[ClientAuth] Tell company error:', err.message));
    }

    return res.json({
      success: true, message: 'Email verified successfully. You can now log in.',
      // A sign up the company declined before it confirmed: the page shows the declined words with the company's phone
      data: { approval: row?.approval ?? null, company: { name: row?.company ?? null,
        ...(row?.approval === 'declined' ? { phone: String(row.phone || '').trim() || null } : {}) } },
    });
  } catch (err) {
    console.error('[ClientAuth] Verify error:', err);
    return res.status(500).json({ success: false, message: 'Verification failed' });
  }
});

/* ══════════════════════════════════════════════════════════════
 * POST /login — Client login
 * ══════════════════════════════════════════════════════════════ */
router.post('/login', authFailureIpLimiter, loginFailureLimiter, async (req, res) => {
  try {
    const { email, password, tenant_slug } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password required' });
    }
    // The row below carries the approval (release 1.8e)
    await ensureSignupColumns();

    let client, tenant;
    // The sign-in name is the email or the mobile; a mobile typed with or without the country code,
    // spaces or a leading 0 (050 222 3344 for +971502223344) matches on its last digits
    const typed = String(email).trim();
    const tail = /^[+\d\s()-]+$/.test(typed) ? typed.replace(/\D/g, '').replace(/^0+/, '') : '';
    const byTail = tail.length >= 8;
    const who = `(c.email = ? OR c.phone = ?${byTail ? ` OR RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(c.phone, ' ', ''), '-', ''), '+', ''), '(', ''), ')', ''), ${tail.length}) = ?` : ''})`;
    const whoParams = byTail ? [typed, typed, tail] : [typed, typed];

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
         WHERE c.tenant_id = ? AND ${who} AND c.password_hash IS NOT NULL
         ORDER BY (c.email = ? OR c.phone = ?) DESC, c.last_login_at DESC
         LIMIT 1`,
        [tenant.id, ...whoParams, typed, typed]
      );
    } else {
      // No tenant specified — search across all active tenants by email/phone
      [client] = await query(
        `SELECT c.*, u.id as user_id, u.username, u.is_active as user_active
         FROM clients c
         LEFT JOIN users u ON c.user_id = u.id
         JOIN tenants t ON c.tenant_id = t.id AND t.status NOT IN ('cancelled','suspended')
         WHERE ${who} AND c.password_hash IS NOT NULL
         ORDER BY (c.email = ? OR c.phone = ?) DESC, c.last_login_at DESC
         LIMIT 1`,
        [...whoParams, typed, typed]
      );
      if (client) {
        [tenant] = await query(
          "SELECT id, name, slug, logo_url, logo_url_white, industry, status, country, currency, company_lat, company_lng FROM tenants WHERE id = ?",
          [client.tenant_id]
        );
      }
    }

    // Verify password FIRST (dummy compare when no match) so unknown, wrong-password
    // and deactivated accounts are indistinguishable until the password is proven.
    const valid = await verifyLoginPassword(password, client?.password_hash);
    if (!client || !tenant || !valid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    // The one check of every door a merchant uses (release 1.8e, R6), only after the password: declined (with the
    // company's name and phone), then switched off, then email not confirmed. A confirmed sign up that waits signs in.
    const refused = await merchantAccess(client);
    if (refused) return refuse(res, refused);

    // Update last login
    await execute('UPDATE clients SET last_login_at = NOW() WHERE id = ?', [client.id]);
    if (client.user_id) {
      await execute('UPDATE users SET last_login_at = NOW() WHERE id = ?', [client.user_id]);
    }

    // A session the server can end (lib/auth-sessions.js): Remember me from the merchant login page
    const kind = loginKind(req.body);
    const { token, session } = await issueSessionToken({
      id: client.user_id,
      username: client.username || `client_${client.id}`,
      role: 'client',
      tenant_id: tenant.id,
    }, { ...kind, req });
    sessionCookie(res, token, kind.remember);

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
        must_change_password: !!client.must_change_password,
        // 'pending': the portal shows the waiting page and keeps Addresses and Settings open
        approval: client.approval,
        tenant: {
          id: tenant.id,
          name: tenant.name,
          slug: tenant.slug,
          logo_url: tenant.logo_url,
          logo_url_white: tenant.logo_url_white,
          industry: tenant.industry,
          ...tenantPlace(tenant),
        },
        token,
        session,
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
    await ensureSignupColumns();
    // The same row each time, picked as "send the email again" picks it (a waiting sign up first, else the newest)
    const [client] = await query(
      `SELECT c.id, c.full_name, c.company_name, c.email, c.tenant_id, c.signup_lang, t.name AS tenant_name
       FROM clients c LEFT JOIN tenants t ON t.id = c.tenant_id WHERE c.email = ? AND c.password_hash IS NOT NULL
       ORDER BY (c.approval = 'pending') DESC, c.id DESC LIMIT 1`,
      [email]
    );

    if (client) {
      const resetToken = crypto.randomBytes(32).toString('hex');
      const resetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      // The same limit per inbox as the confirm email (D154): over it, no email and the last link keeps working
      if (await claimMail(client, 'reset_token = ?, reset_token_expires = ?', [resetToken, resetExpires])) {
        const resetUrl = `${config.frontendUrl}/merchant/reset-password?token=${resetToken}`;
        sendMerchantReset({ email: client.email, name: client.full_name || client.company_name, lang: signupLang(client.signup_lang),
          tenantId: client.tenant_id, tenantName: client.tenant_name, link: resetUrl })
          .catch(err => console.error('[ClientAuth] Reset email error:', err.message));
      }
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
router.post('/reset-password', authFailureIpLimiter, async (req, res) => {
  try {
    const { token, new_password } = req.body;
    if (!token || !new_password) {
      return res.status(400).json({ success: false, message: 'Token and new password required' });
    }
    if (!isLinkToken(token)) {
      return res.status(400).json({ success: false, message: 'Invalid or expired reset link' });
    }
    const pw = validatePassword(new_password);
    if (!pw.ok) return res.status(400).json({ success: false, message: pw.message });

    const [client] = await query(
      'SELECT id, user_id, tenant_id FROM clients WHERE reset_token = ? AND reset_token_expires > NOW()',
      [token]
    );
    if (!client) {
      return res.status(400).json({ success: false, message: 'Invalid or expired reset link' });
    }

    const hashed = await bcrypt.hash(new_password, 12);

    // Update client password. Opening the emailed reset link proves the address, so the
    // account counts as verified below (otherwise an expired verification link locks it out for good).
    await execute(
      `UPDATE clients SET password_hash = ?, reset_token = NULL, reset_token_expires = NULL,
         verification_token = NULL, verification_expires = NULL, must_change_password = 0
       WHERE id = ?`,
      [hashed, client.id]
    );

    // Also update the linked user
    if (client.user_id) {
      await execute('UPDATE users SET password = ? WHERE id = ?', [hashed, client.user_id]);
      await revokeUserSessions(client.user_id); // a new password signs every device out
    }

    // Verified on its own (release 1.8e, R5): when this link is what confirms a sign up that waits for the OK, the
    // company hears once (tellCompany checks that it still waits). Fire and forget: the merchant never waits for it.
    if (await markEmailConfirmed(client.id)) {
      tellCompany(client.tenant_id, client.id).catch(err => console.error('[ClientAuth] Tell company error:', err.message));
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
    // The row below carries the approval (release 1.8e)
    await ensureSignupColumns();

    // A login two merchant rows share (an old invite could link one twice) reads the approved row first, so
    // declining one sign up never locks the other merchant out
    const [client] = await query(
      `SELECT c.*, t.name as tenant_name, t.slug as tenant_slug, t.logo_url as tenant_logo,
              t.logo_url_white as tenant_logo_white, t.industry as tenant_type, t.status as tenant_status,
              t.country as tenant_country, t.currency as tenant_currency,
              t.company_lat as tenant_lat, t.company_lng as tenant_lng
       FROM clients c
       LEFT JOIN tenants t ON c.tenant_id = t.id
       WHERE c.user_id = ? AND c.tenant_id = ?
       ORDER BY (c.approval = 'approved') DESC, c.id ASC
       LIMIT 1`,
      [req.user.id, req.user.tenant_id]
    );

    if (!client) {
      return res.status(404).json({ success: false, message: 'Client profile not found' });
    }
    // A session from before verification, for a deactivated merchant or for a declined sign up is not a valid
    // session: the same check as the sign in (release 1.8e, R6)
    const refused = await merchantAccess(client);
    if (refused) return refuse(res, refused);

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
        must_change_password: !!client.must_change_password,
        approval: client.approval,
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
          ...tenantPlace({ country: client.tenant_country, currency: client.tenant_currency,
            company_lat: client.tenant_lat, company_lng: client.tenant_lng }),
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
    const pw = validatePassword(new_password);
    if (!pw.ok) return res.status(400).json({ success: false, message: pw.message });

    const [client] = await query(
      'SELECT id, password_hash FROM clients WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.user.tenant_id]
    );
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });

    const valid = await bcrypt.compare(current_password, client.password_hash);
    if (!valid) return res.status(400).json({ success: false, message: 'Current password is incorrect' });

    const hashed = await bcrypt.hash(new_password, 12);
    // Their own password now (a temporary one the courier set no longer blocks the portal)
    await execute('UPDATE clients SET password_hash = ?, must_change_password = 0 WHERE id = ?', [hashed, client.id]);
    if (req.user.id) {
      await execute('UPDATE users SET password = ? WHERE id = ?', [hashed, req.user.id]);
      await revokeUserSessions(req.user.id, { keepSid: req.sessionId }); // other devices sign in again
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
router.post('/logout', async (req, res) => {
  await endRequestSessions(req); // the session ends on the server too
  res.clearCookie('auth_token');
  return res.json({ success: true, message: 'Logged out' });
});

export default router;
