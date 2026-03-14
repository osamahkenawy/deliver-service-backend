/**
 * Public API Routes — Landing Page
 * No authentication required. Rate-limited at mount point.
 *
 * GET  /api/public/pricing      — Active plans for landing page pricing section
 * POST /api/public/contact      — Contact form submission
 * POST /api/public/start-trial  — Free trial signup (auto-provisions tenant)
 */
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query, execute } from '../lib/database.js';
import { sendEmail, buildEmailTemplate, getTenantBranding } from '../lib/email.js';
import { config } from '../config.js';

const router = Router();

/* ═══════════════════════════════════════════
   GET /pricing — Landing page pricing engine
   ═══════════════════════════════════════════ */
router.get('/pricing', async (_req, res) => {
  try {
    const plans = await query(`
      SELECT
        id, name, slug, description,
        price_aed        AS base,
        base_stops        AS baseStops,
        extra_rate_aed    AS extraRate,
        is_featured       AS featured,
        badge_key         AS badgeKey,
        landing_features  AS featureKeys,
        features,
        max_drivers       AS maxDrivers,
        max_users         AS maxUsers,
        max_orders_per_month AS maxOrdersPerMonth,
        sort_order
      FROM plans
      WHERE is_active = 1 AND landing_visible = 1
      ORDER BY sort_order ASC
    `);

    const parsed = (plans || []).map(p => {
      let featureKeys = p.featureKeys;
      if (typeof featureKeys === 'string') {
        try { featureKeys = JSON.parse(featureKeys); } catch { featureKeys = []; }
      }
      let features = p.features;
      if (typeof features === 'string') {
        try { features = JSON.parse(features); } catch { features = []; }
      }
      return {
        id: p.id,
        key: p.slug,
        name: p.name,
        description: p.description,
        base: Number(p.base),
        baseStops: p.baseStops,
        extraRate: Number(p.extraRate),
        featured: !!p.featured,
        badgeKey: p.badgeKey || null,
        featureKeys: featureKeys || [],
        features: features || [],
        limits: {
          maxDrivers: p.maxDrivers,
          maxUsers: p.maxUsers,
          maxOrdersPerMonth: p.maxOrdersPerMonth,
        },
      };
    });

    res.json({ success: true, plans: parsed });
  } catch (err) {
    console.error('[Public API] Pricing fetch error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load pricing plans' });
  }
});

/* ═══════════════════════════════════════════
   POST /contact — Contact form submission
   ═══════════════════════════════════════════ */
router.post('/contact', async (req, res) => {
  try {
    const { firstName, lastName, email, subject, message } = req.body;

    if (!firstName || !email) {
      return res.status(400).json({ success: false, message: 'First name and email are required' });
    }

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email address' });
    }

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const ua = req.headers['user-agent'] || '';

    const result = await execute(
      `INSERT INTO landing_contacts (first_name, last_name, email, subject, message, ip_address, user_agent, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'landing_page')`,
      [firstName, lastName || null, email, subject || null, message || null, ip, ua]
    );

    // Send confirmation email to the customer (non-blocking)
    sendContactConfirmationEmail({ firstName, lastName, email, subject }).catch(err =>
      console.error('[Public API] Confirmation email failed:', err.message)
    );

    res.status(201).json({
      success: true,
      message: 'Your message has been received. We will get back to you shortly.',
      id: result.insertId,
    });
  } catch (err) {
    console.error('[Public API] Contact form error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to submit contact form' });
  }
});

/* ═══════════════════════════════════════════
   POST /start-trial — Free trial signup
   Auto-provisions: Tenant → Admin User → Subscription → Welcome Email
   ═══════════════════════════════════════════ */
router.post('/start-trial', async (req, res) => {
  try {
    const { firstName, lastName, email, companyName, phone, planSlug, estimatedDeliveries, password } = req.body;

    if (!firstName || !email) {
      return res.status(400).json({ success: false, message: 'First name and email are required' });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email address' });
    }

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const ua = req.headers['user-agent'] || '';

    // Check if email already has a tenant
    const existingUser = await query('SELECT u.id, t.name FROM users u JOIN tenants t ON u.tenant_id = t.id WHERE u.email = ? LIMIT 1', [email]);
    if (existingUser?.length) {
      return res.status(409).json({ success: false, message: 'This email already has an active account. Please log in.' });
    }

    // ── Build unique slug ──
    const baseName = (companyName || `${firstName}'s Company`).trim();
    let slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    if (!slug) slug = firstName.toLowerCase();
    const existingSlug = await query('SELECT id FROM tenants WHERE slug = ?', [slug]);
    if (existingSlug?.length) {
      slug = `${slug}-${Date.now().toString(36)}`;
    }

    // ── Trial settings ──
    const TRIAL_DAYS = 7;
    const now = new Date();
    const trialEnd = new Date(now.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
    const fmt = d => d.toISOString().slice(0, 19).replace('T', ' ');

    // ── 1. Create Tenant ──
    const tenantResult = await execute(
      `INSERT INTO tenants (name, slug, subdomain, email, phone, status, trial_ends_at, settings, industry)
       VALUES (?, ?, ?, ?, ?, 'trial', ?, '{}', ?)`,
      [baseName, slug, slug, email, phone || null, fmt(trialEnd), null]
    );
    const tenantId = tenantResult.insertId;

    // ── 2. Create Admin User ──
    const adminPassword = password || 'Admin@123';
    const hash = await bcrypt.hash(adminPassword, 10);
    const adminUsername = email; // use email as username for simplicity
    const fullName = [firstName, lastName].filter(Boolean).join(' ');

    await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, password, role, is_active, is_owner)
       VALUES (?, ?, ?, ?, ?, 'admin', TRUE, TRUE)`,
      [tenantId, fullName || 'Admin', adminUsername, email, hash]
    );

    // ── 3. Create Trial Subscription ──
    await execute(
      `INSERT INTO subscriptions (tenant_id, plan, status, max_users, trial_start, trial_end, trial_days, features, started_at)
       VALUES (?, 'trial', 'trialing', 5, ?, ?, ?, ?, NOW())`,
      [tenantId, fmt(now), fmt(trialEnd), TRIAL_DAYS, JSON.stringify({ all: true })]
    );

    // ── 4. Log trial request ──
    try {
      await execute(
        `INSERT INTO trial_requests (first_name, last_name, email, company_name, phone, plan_slug,
         estimated_deliveries, ip_address, user_agent, source, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'landing_page', 'activated')`,
        [firstName, lastName || null, email, companyName || null, phone || null,
         planSlug || 'trial', estimatedDeliveries || 0, ip, ua]
      );
    } catch { /* trial_requests may not exist — ignore */ }

    // ── 5. Send Welcome Email ──
    const frontendUrl = process.env.FRONTEND_URL || config.frontendUrl || 'https://delivery.traseallo.com';
    const loginUrl = `${frontendUrl}/login`;
    sendTrialWelcomeEmail({
      to: email,
      firstName,
      companyName: baseName,
      username: adminUsername,
      password: adminPassword,
      trialEnd,
      trialDays: TRIAL_DAYS,
      loginUrl,
      tenantId,
    }).catch(err => console.error('[Trial] Welcome email failed:', err.message));

    // ── 6. Notify platform team ──
    sendEmail({
      to: 'info@traseallo.com',
      subject: `🆕 New Trial Signup — ${baseName}`,
      html: buildEmailTemplate({}, `
        <h2>New Trial Registration</h2>
        <p><strong>Company:</strong> ${baseName}</p>
        <p><strong>Name:</strong> ${fullName}</p>
        <p><strong>Email:</strong> ${email}</p>
        <p><strong>Phone:</strong> ${phone || '—'}</p>
        <p><strong>Trial ends:</strong> ${trialEnd.toLocaleDateString('en-AE', { year: 'numeric', month: 'long', day: 'numeric' })}</p>
        <p><strong>IP:</strong> ${ip}</p>
      `),
    }).catch(() => {});

    res.status(201).json({
      success: true,
      message: 'Your free trial has been activated! Check your email for login details.',
      tenant_id: tenantId,
      slug,
      login_url: loginUrl,
    });
  } catch (err) {
    console.error('[Public API] Trial signup error:', err.message);
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'This email or company name is already registered.' });
    }
    res.status(500).json({ success: false, message: 'Failed to create trial account. Please try again.' });
  }
});

/* ═══════════════════════════════════════════
   Helper: Send confirmation email to contact
   ═══════════════════════════════════════════ */
async function sendContactConfirmationEmail({ firstName, lastName, email, subject }) {
  const name = [firstName, lastName].filter(Boolean).join(' ');

  // Default Traseallo logo from backend uploads
  const backendBase = process.env.BACKEND_URL || 'https://delivery.traseallo.com';
  const trasealloLogoUrl = `${backendBase}/uploads/logos/email/traseallo-logo.png`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f9;font-family:'Segoe UI',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:40px 16px;">
    <tr><td align="center">
      <table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;">

        <!-- traseallo Logo with white background -->
        <tr>
          <td align="center" style="padding:0 0 28px;">
            <table cellpadding="0" cellspacing="0" style="display:inline-table;">
              <tr>
                <td style="background:#ffffff;border-radius:12px;border:1px solid #e2e8f0;
                           box-shadow:0 2px 12px rgba(0,0,0,0.08);padding:14px 28px;text-align:center;">
                  <img src="${trasealloLogoUrl}" alt="traseallo" height="44"
                       style="display:block;height:44px;width:auto;max-width:220px;" />
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- Main content card -->
        <tr>
          <td style="background:#ffffff;border-radius:16px;border:1px solid #e2e8f0;
                     box-shadow:0 4px 24px rgba(0,0,0,0.06);overflow:hidden;">
            <!-- Accent bar -->
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr><td style="background-color:#1B3A5C;height:4px;font-size:0;line-height:0;">&nbsp;</td></tr>
            </table>
            <!-- Body -->
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td style="padding:40px 40px 32px;">
                  <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Thank you for reaching out!</h1>
                  <p style="margin:0 0 28px;font-size:14px;color:#6b7280;">Hi ${firstName},</p>
                  <div style="font-size:14px;color:#6b7280;line-height:1.75;">
                    <p style="font-size:15px;color:#374151;line-height:1.7;margin:0 0 16px;">
                      We've received your message${subject ? ` regarding <strong>&ldquo;${subject}&rdquo;</strong>` : ''} and our team will get back to you shortly.
                    </p>
                    <p style="font-size:15px;color:#374151;line-height:1.7;margin:0 0 16px;">
                      In the meantime, feel free to explore our platform or reply to this email if you have additional questions.
                    </p>
                    <p style="font-size:14px;color:#6b7280;line-height:1.6;margin:24px 0 0;padding-top:16px;border-top:1px solid #e5e7eb;">
                      Best regards,<br/>
                      <strong>The traseallo Team</strong><br/>
                      <a href="mailto:info@traseallo.com" style="color:#1B3A5C;">info@traseallo.com</a>
                    </p>
                  </div>
                </td>
              </tr>
            </table>
            <!-- Footer: copyright -->
            <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #f1f5f9;">
              <tr>
                <td style="padding:20px 40px;text-align:center;">
                  <p style="margin:0;font-size:12px;color:#9ca3af;">
                    ${new Date().getFullYear()} &copy; traseallo. All rights reserved.
                  </p>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- "A product of Traseallo" section -->
        <tr>
          <td align="center" style="padding:28px 0 0;">
            <table cellpadding="0" cellspacing="0">
              <tr>
                <td style="padding:0 12px 0 0;">
                  <table cellpadding="0" cellspacing="0">
                    <tr>
                      <td style="border-bottom:1px solid #cbd5e1;width:40px;font-size:0;line-height:0;">&nbsp;</td>
                    </tr>
                  </table>
                </td>
                <td style="font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:2px;white-space:nowrap;vertical-align:middle;">
                  A Product of
                </td>
                <td style="padding:0 0 0 12px;vertical-align:middle;">
                  <img src="${trasealloLogoUrl}" alt="Traseallo" height="28"
                       style="display:block;height:28px;width:auto;" />
                </td>
              </tr>
            </table>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return sendEmail({
    to: email,
    subject: 'We received your message — traseallo',
    html,
    fromName: 'traseallo',
  });
}

export default router;

/* ═══════════════════════════════════════════
   Helper: Send trial welcome email with login details
   ═══════════════════════════════════════════ */
async function sendTrialWelcomeEmail({ to, firstName, companyName, username, password, trialEnd, trialDays, loginUrl, tenantId }) {
  const backendBase = process.env.BACKEND_URL || 'https://delivery.traseallo.com';
  const trasealloLogoUrl = `${backendBase}/uploads/logos/email/traseallo-logo.png`;
  const trialEndFormatted = trialEnd.toLocaleDateString('en-AE', { year: 'numeric', month: 'long', day: 'numeric' });

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f9;font-family:'Segoe UI',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:40px 16px;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;">

        <tr>
          <td align="center" style="padding:0 0 28px;">
            <table cellpadding="0" cellspacing="0" style="display:inline-table;">
              <tr>
                <td style="background:#ffffff;border-radius:12px;border:1px solid #e2e8f0;
                           box-shadow:0 2px 12px rgba(0,0,0,0.08);padding:14px 28px;text-align:center;">
                  <img src="${trasealloLogoUrl}" alt="Traseallo" height="44"
                       style="display:block;height:44px;width:auto;max-width:220px;" />
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <tr>
          <td style="background:#ffffff;border-radius:16px;border:1px solid #e2e8f0;
                     box-shadow:0 4px 24px rgba(0,0,0,0.06);overflow:hidden;">
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr><td style="background:linear-gradient(135deg,#f97316,#ea580c);height:6px;font-size:0;line-height:0;">&nbsp;</td></tr>
            </table>
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td style="padding:40px 40px 32px;">
                  <h1 style="margin:0 0 4px;font-size:24px;font-weight:700;color:#111827;">Welcome to Traseallo! 🚀</h1>
                  <p style="margin:0 0 24px;font-size:15px;color:#6b7280;">Your ${trialDays}-day free trial has started</p>

                  <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;padding:20px;margin-bottom:24px;">
                    <p style="margin:0 0 4px;font-size:13px;color:#1e40af;font-weight:600;">🎉 TRIAL DETAILS</p>
                    <table cellpadding="0" cellspacing="0" style="width:100%;margin-top:8px;">
                      <tr><td style="padding:4px 0;font-size:14px;color:#475569;width:120px;">Company</td><td style="padding:4px 0;font-size:14px;color:#111827;font-weight:600;">${companyName}</td></tr>
                      <tr><td style="padding:4px 0;font-size:14px;color:#475569;">Trial Period</td><td style="padding:4px 0;font-size:14px;color:#111827;font-weight:600;">${trialDays} days</td></tr>
                      <tr><td style="padding:4px 0;font-size:14px;color:#475569;">Expires On</td><td style="padding:4px 0;font-size:14px;color:#dc2626;font-weight:700;">${trialEndFormatted}</td></tr>
                    </table>
                  </div>

                  <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:20px;margin-bottom:24px;">
                    <p style="margin:0 0 4px;font-size:13px;color:#475569;font-weight:600;">🔐 YOUR LOGIN CREDENTIALS</p>
                    <table cellpadding="0" cellspacing="0" style="width:100%;margin-top:8px;">
                      <tr><td style="padding:4px 0;font-size:14px;color:#475569;width:120px;">Username</td><td style="padding:4px 0;font-size:14px;color:#111827;font-family:'Courier New',monospace;font-weight:600;">${username}</td></tr>
                      <tr><td style="padding:4px 0;font-size:14px;color:#475569;">Password</td><td style="padding:4px 0;font-size:14px;color:#111827;font-family:'Courier New',monospace;font-weight:600;">${password}</td></tr>
                    </table>
                    <p style="margin:12px 0 0;font-size:12px;color:#6b7280;">⚠️ Change your password after logging in for security.</p>
                  </div>

                  <p style="font-size:15px;color:#374151;line-height:1.7;margin:0 0 24px;">
                    During your trial, you have <strong>full access</strong> to all features — create orders, add drivers, 
                    manage dispatch, use live map, generate reports, and more.
                  </p>

                  <a href="${loginUrl}" style="display:block;text-align:center;padding:14px 24px;background:linear-gradient(135deg,#f97316,#ea580c);color:#fff;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px;">
                    Log In to Your Dashboard →
                  </a>

                  <p style="margin:24px 0 0;font-size:13px;color:#6b7280;text-align:center;">
                    Need help? Contact us at <a href="mailto:support@traseallo.com" style="color:#f97316;">support@traseallo.com</a>
                    or WhatsApp <a href="https://wa.me/971503920037" style="color:#f97316;">+971 50 392 0037</a>
                  </p>
                </td>
              </tr>
            </table>
            <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #f1f5f9;">
              <tr>
                <td style="padding:20px 40px;text-align:center;">
                  <p style="margin:0;font-size:12px;color:#9ca3af;">
                    ${new Date().getFullYear()} &copy; Traseallo Solutions. All rights reserved.
                  </p>
                </td>
              </tr>
            </table>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return sendEmail({
    to,
    subject: `Welcome to Traseallo – Your ${trialDays}-Day Free Trial Has Started`,
    html,
    fromName: 'Traseallo',
  });
}
