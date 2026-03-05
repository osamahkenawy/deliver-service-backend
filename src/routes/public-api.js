/**
 * Public API Routes — Landing Page
 * No authentication required. Rate-limited at mount point.
 *
 * GET  /api/public/pricing      — Active plans for landing page pricing section
 * POST /api/public/contact      — Contact form submission
 * POST /api/public/start-trial  — Free trial signup request
 */
import { Router } from 'express';
import { query, execute } from '../lib/database.js';
import { sendEmail, buildEmailTemplate } from '../lib/email.js';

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
   ═══════════════════════════════════════════ */
router.post('/start-trial', async (req, res) => {
  try {
    const { firstName, lastName, email, companyName, phone, planSlug, estimatedDeliveries } = req.body;

    if (!firstName || !email) {
      return res.status(400).json({ success: false, message: 'First name and email are required' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email address' });
    }

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const ua = req.headers['user-agent'] || '';

    // Check if email already submitted
    const existing = await query('SELECT id, status FROM trial_requests WHERE email = ?', [email]);
    if (existing?.length) {
      const ex = existing[0];
      if (ex.status === 'activated') {
        return res.status(409).json({ success: false, message: 'This email already has an active account.' });
      }
      // Update existing request
      await execute(
        `UPDATE trial_requests SET first_name=?, last_name=?, company_name=?, phone=?, plan_slug=?,
         estimated_deliveries=?, ip_address=?, user_agent=?, status='pending', updated_at=NOW()
         WHERE email=?`,
        [firstName, lastName || null, companyName || null, phone || null, planSlug || 'starter',
         estimatedDeliveries || 0, ip, ua, email]
      );
      return res.json({
        success: true,
        message: 'Your trial request has been updated. Our team will contact you shortly.',
        id: ex.id,
      });
    }

    const result = await execute(
      `INSERT INTO trial_requests (first_name, last_name, email, company_name, phone, plan_slug,
       estimated_deliveries, ip_address, user_agent, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'landing_page')`,
      [firstName, lastName || null, email, companyName || null, phone || null,
       planSlug || 'starter', estimatedDeliveries || 0, ip, ua]
    );

    // TODO: Send welcome / trial activation email here
    // await sendTrialEmail(email, firstName, planSlug);

    res.status(201).json({
      success: true,
      message: 'Trial request received! Our team will reach out to set up your account.',
      id: result.insertId,
    });
  } catch (err) {
    console.error('[Public API] Trial request error:', err.message);
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'This email has already been registered.' });
    }
    res.status(500).json({ success: false, message: 'Failed to process trial request' });
  }
});

/* ═══════════════════════════════════════════
   Helper: Send confirmation email to contact
   ═══════════════════════════════════════════ */
async function sendContactConfirmationEmail({ firstName, lastName, email, subject }) {
  const name = [firstName, lastName].filter(Boolean).join(' ');

  // Use backend-served logos (copied from TrasealioLandingPage assets)
  const backendBase = process.env.BACKEND_URL || 'https://delivery.trasealla.com';
  const trasealioLogoUrl = `${backendBase}/uploads/logos/email/trasealio-logo.png`;
  const traseallaLogoUrl = `${backendBase}/uploads/logos/email/trasealla-main.png`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f9;font-family:'Segoe UI',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:40px 16px;">
    <tr><td align="center">
      <table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;">

        <!-- Trasealio Logo with white background -->
        <tr>
          <td align="center" style="padding:0 0 28px;">
            <table cellpadding="0" cellspacing="0" style="display:inline-table;">
              <tr>
                <td style="background:#ffffff;border-radius:12px;border:1px solid #e2e8f0;
                           box-shadow:0 2px 12px rgba(0,0,0,0.08);padding:14px 28px;text-align:center;">
                  <img src="${trasealioLogoUrl}" alt="Trasealio" height="44"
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
                      <strong>The Trasealio Team</strong><br/>
                      <a href="mailto:info@trasealio.com" style="color:#1B3A5C;">info@trasealio.com</a>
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
                    ${new Date().getFullYear()} &copy; Trasealio. All rights reserved.
                  </p>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- "A product of Trasealla" section -->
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
                  <img src="${traseallaLogoUrl}" alt="Trasealla" height="28"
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
    subject: 'We received your message — Trasealio',
    html,
    fromName: 'Trasealio',
  });
}

export default router;
