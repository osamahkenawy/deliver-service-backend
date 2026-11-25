/**
 * Public API Routes — Landing Page
 * No authentication required. Rate-limited at mount point.
 *
 * GET  /api/public/pricing      — Active plans for landing page pricing section
 * POST /api/public/contact      — Contact form submission
 * POST /api/public/signup-email/send, /signup-email/verify, /signup-complete — three step signup
 */
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import pool, { query, execute } from '../lib/database.js';
import { sendEmail, buildEmailTemplate, getLogoCidAttachment } from '../lib/email.js';
import { signupCodeEmail, signupRestartEmail, signupAccountExistsEmail, welcomeEmail, verifyEmailLinkEmail } from '../lib/email-templates.js';
import { readUnsubscribeToken, setUnsubscribed } from '../lib/email-unsubscribe.js';
import { kitImagePath } from '../lib/email-kit.js';
import fs from 'fs';
import { config } from '../config.js';
import { validatePassword, isLinkToken, phoneProblem } from '../lib/validation.js';
import { signupCodeLimiter, signupCodeVerifyLimiter, signupStartIpLimiter } from '../lib/rate-limits.js';
import { TRIAL_DAYS, trialEndFrom } from '../lib/trial-config.js';
import { findCompanyByName } from '../lib/company-name.js';
import { countryDefaults, validTimezone } from '../lib/country-defaults.js';
import {
  yearlyFromMonthly, LOCAL_PLAN_PRICES, BILLING_CURRENCIES, YEARLY_MONTHS_CHARGED,
  LOCAL_REGULAR_PRICES, regularFromOffer, INTRO_OFFER_MONTHS, INTRO_OFFER_PERCENT_OFF,
} from '../lib/billing-config.js';
import { PLAN_FEATURES } from '../middleware/plan-gate.js';
import { sendMetaEvent, readConsent, readMetaFields, browserRequestInfo } from '../lib/meta-capi.js';
import { checkSignupCode, clearSignupCode } from '../lib/signup-code.js';
import driverJoinPublic from './driver-join-public.js';
import {
  normaliseSignupEmail, issueSignupEmailCode, releaseSignupEmailWait, checkSignupEmailCode, createSignupTicket,
  signupTicketIsValid, spendSignupTicket, SIGNUP_EMAIL_CODE_MINUTES, SIGNUP_EMAIL_RESEND_S,
} from '../lib/signup-email-code.js';

const router = Router();
// Drivers join with a company's link (release 1.9c-a, D42): /api/public/join/... (routes/driver-join-public.js)
router.use('/join', driverJoinPublic);

// The visitor's address for the logs: Cloudflare's header, else the first of x-forwarded-for (behind proxies it is a list,
// "client, proxy, proxy"), at most 45 characters: the ip_address columns are VARCHAR(45), and a longer list made
// MySQL refuse the row ("Data too long for column 'ip_address'": signups missing from trial_requests since Sep 2026).
const clientIp = (req) => String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  || req.socket?.remoteAddress || '').slice(0, 45);

// 'YYYY-MM-DD HH:MM:SS' in UTC, the format the trial dates are stored in
const toSqlDateTime = d => d.toISOString().slice(0, 19).replace('T', ' ');

/* ═══════════════════════════════════════════
   GET /pricing — Landing page pricing engine
   ═══════════════════════════════════════════ */
function planCapabilities(slug) {
  const f = PLAN_FEATURES[slug === 'professional' ? 'growth' : slug];
  if (!f) return null;
  return {
    multiStop: !!f.multi_stop,
    maxStopsPerOrder: f.max_stops_per_order,
    photosPerStop: f.photo_capture_limit,
    historyDays: f.data_retention_days,
    requiredProof: !!f.proof_of_custody,
    apiAccess: !!f.api_access,
    onboarding: !!f.personalized_onboarding,
    // Still read by dashboards built before 2026-11-07: no plan has a branded tracking page, and the
    // email sender name (Settings › Notifications) works on every plan
    brandedTracking: false,
    customSender: true,
  };
}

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
        // Pricing v2 (2026-11-10): `base` is the launch offer price (first 3 months of a new monthly plan),
        // `regular` the monthly price after it; yearly is 10 × the offer price
        base: Number(p.base),
        regular: regularFromOffer(p.base),
        yearlyPrice: yearlyFromMonthly(p.base),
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
        // What the plan unlocks (plan-gate.js enforces these), so plan screens can compare like for like
        capabilities: planCapabilities(p.slug),
      };
    });

    // Monthly prices in the other billing currencies (AED is `base` above). Countries without a
    // list are billed in USD; yearly = yearly_months × the offer price in every currency.
    // local_prices are the launch offer prices, local_regular_prices the prices from month 4.
    res.json({
      success: true,
      plans: parsed,
      local_prices: LOCAL_PLAN_PRICES,
      local_regular_prices: LOCAL_REGULAR_PRICES,
      intro_offer: { months: INTRO_OFFER_MONTHS, percent_off: INTRO_OFFER_PERCENT_OFF, cycle: 'monthly' },
      billing_currencies: BILLING_CURRENCIES,
      fallback_currency: 'USD',
      yearly_months: YEARLY_MONTHS_CHARGED,
    });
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
    const { firstName, lastName, email, subject, message, phone } = req.body;
    // Optional extras from the home page form; there are no columns for them, so they are kept
    // at the top of the stored message (visible in Super Admin) and listed in the emails
    const company = String(req.body.company || '').trim().slice(0, 150);
    const serviceType = String(req.body.serviceType || '').trim().slice(0, 80);
    const normalizedEmail = String(email || '').trim();
    const normalizedPhone = String(phone || '').trim();

    if (!firstName || (!normalizedEmail && !normalizedPhone)) {
      return res.status(400).json({
        success: false,
        message: 'First name and at least one contact method (email or phone) are required'
      });
    }

    if (!message) {
      return res.status(400).json({ success: false, message: 'Message is required' });
    }

    // Validate email only when it is provided
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (normalizedEmail && !emailRegex.test(normalizedEmail)) {
      return res.status(400).json({ success: false, message: 'Invalid email address' });
    }

    const ip = clientIp(req);
    const ua = req.headers['user-agent'] || '';

    const extras = [company && `Company: ${company}`, serviceType && `Service: ${serviceType}`].filter(Boolean);
    const storedMessage = extras.length ? `${extras.join('\n')}\n\n${message}` : message;

    // Prevent duplicate submissions (same message + same email or phone within 5 minutes)
    const recentDup = await query(
      `SELECT id
         FROM landing_contacts
        WHERE message = ?
          AND created_at > DATE_SUB(NOW(), INTERVAL 5 MINUTE)
          AND ((? <> '' AND email = ?) OR (? <> '' AND phone = ?))
        LIMIT 1`,
      [storedMessage, normalizedEmail, normalizedEmail, normalizedPhone, normalizedPhone]
    );
    if (recentDup?.length) {
      return res.status(429).json({ success: false, message: 'You already submitted this message recently. Please wait a few minutes.' });
    }

    const result = await execute(
      `INSERT INTO landing_contacts (first_name, last_name, email, phone, subject, message, ip_address, user_agent, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'landing_page')`,
      [firstName, lastName || null, normalizedEmail || '', normalizedPhone || null, subject || null, storedMessage, ip, ua]
    );

    // Send confirmation email when an email address is provided (non-blocking)
    // (BCC'd to CONTACT_BCC; phone-only messages are sent there directly)
    if (normalizedEmail) {
      sendContactConfirmationEmail({ firstName, lastName, email: normalizedEmail, phone: normalizedPhone, subject, message, company, serviceType, lang: req.body.lang }).catch(err =>
        console.error('[Public API] Confirmation email failed:', err.message)
      );
    } else {
      sendContactLeadNotice({ firstName, lastName, phone: normalizedPhone, subject, message, company, serviceType }).catch(err =>
        console.error('[Public API] Contact lead notice failed:', err.message)
      );
    }

    // Meta Lead (server copy of the landing page's fbq Lead, same event_id; lib/meta-capi.js).
    // The landing page posts from its server action, so the visitor's IP/UA come in `meta`, and so
    // does their cookie choice: no Conversions API copy without meta.consent = 'granted' (EU rules).
    const meta = readMetaFields(req.body.meta);
    if (req.body.meta?.consent === 'granted') sendMetaEvent({
      eventName: 'Lead',
      eventId: meta.eventId,
      sourceUrl: meta.pageUrl || 'https://traseallo.com/contact',
      user: { email: normalizedEmail, phone: normalizedPhone, fullName: [firstName, lastName].filter(Boolean).join(' '), fbp: meta.fbp, fbc: meta.fbc, ip: meta.ip, ua: meta.ua },
    });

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
   Helper: Send confirmation email to contact
   ═══════════════════════════════════════════ */
// Every contact-form email is BCC'd here so the owner sees each new lead
const CONTACT_BCC = process.env.CONTACT_NOTIFY_BCC || 'osamaalaa133@gmail.com';

const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Strings of the confirmation email: English, or Spanish for the traseallo.es form (lang 'es')
const CONTACT_EMAIL_STRINGS = {
  en: {
    lang: 'en', thanks: f => `Thank you, ${f}!`, received: "We've received your message and a member of our team is already on it.",
    next: 'What happens next', promise: "We'll contact you within 2 hours",
    by: phone => `A Traseallo specialist will reach out by ${phone ? 'phone or email' : 'email'}.`,
    yours: 'Your message', labels: { name: 'Name', email: 'Email', phone: 'Phone', company: 'Company', service: 'Service', subject: 'Subject' },
    sooner: 'Need us sooner? Message us on WhatsApp.', chat: 'Chat on WhatsApp', reply: 'You can also reply to this email or write to',
    place: 'Masdar City, Abu Dhabi, UAE', textReceived: "We've received your message. We'll contact you within 2 hours.",
    textSooner: 'Need us sooner? WhatsApp +971 50 392 0037 or write to support@traseallo.com.',
    subject: "We received your message — we'll contact you within 2 hours",
  },
  es: {
    lang: 'es', thanks: f => `¡Gracias, ${f}!`, received: 'Hemos recibido tu mensaje y una persona de nuestro equipo ya se está ocupando.',
    next: 'Qué pasa ahora', promise: 'Te contactamos en menos de 2 horas',
    by: phone => `Te escribiremos ${phone ? 'por teléfono o por email' : 'por email'} en horario laboral.`,
    yours: 'Tu mensaje', labels: { name: 'Nombre', email: 'Email', phone: 'Teléfono', company: 'Empresa', service: 'Servicio', subject: 'Asunto' },
    sooner: '¿Lo necesitas antes? Escríbenos por WhatsApp.', chat: 'Escribir por WhatsApp', reply: 'También puedes responder a este email o escribir a',
    place: 'Masdar City, Abu Dhabi, UAE', textReceived: 'Hemos recibido tu mensaje. Te contactamos en menos de 2 horas en horario laboral.',
    textSooner: '¿Lo necesitas antes? WhatsApp +971 50 392 0037 o escríbenos a support@traseallo.com.',
    subject: 'Hemos recibido tu mensaje: te contactamos en menos de 2 horas',
  },
};

async function sendContactConfirmationEmail({ firstName, lastName, email, phone, subject, message, company, serviceType, lang }) {
  const L = CONTACT_EMAIL_STRINGS[lang === 'es' ? 'es' : 'en'];
  const name = escapeHtml([firstName, lastName].filter(Boolean).join(' '));
  const first = escapeHtml(firstName);
  const safeEmail = escapeHtml(email);
  const safePhone = escapeHtml(phone);
  const safeSubject = escapeHtml(subject);
  const safeMessage = escapeHtml(message).replace(/\r?\n/g, '<br>');

  // CID-embedded logo (works without external URL)
  const cidLogo = getLogoCidAttachment();
  const trasealloLogoUrl = cidLogo.src;

  const row = (label, value, extra = '') => `<tr>
                        <td style="padding:6px 0;font-size:14px;color:#64748b;width:96px;vertical-align:top;">${label}</td>
                        <td style="padding:6px 0;font-size:14px;color:#111827;font-weight:600;${extra}">${value}</td>
                      </tr>`;

  const html = `<!DOCTYPE html>
<html lang="${L.lang}">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f9;font-family:'Segoe UI',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:40px 16px;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;">

        <!-- Traseallo Logo -->
        <tr>
          <td align="center" style="padding:0 0 28px;">
            <img src="${trasealloLogoUrl}" alt="Traseallo" height="44"
                 style="display:block;height:44px;width:auto;max-width:220px;" />
          </td>
        </tr>

        <!-- Main content card -->
        <tr>
          <td style="background:#ffffff;border-radius:16px;border:1px solid #e2e8f0;
                     box-shadow:0 4px 24px rgba(0,0,0,0.06);overflow:hidden;">
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr><td style="height:6px;font-size:0;line-height:0;" bgcolor="#244066">&nbsp;</td></tr>
            </table>
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td style="padding:40px 40px 32px;">
                  <!-- Check badge -->
                  <table cellpadding="0" cellspacing="0" align="center" style="margin:0 auto 20px;">
                    <tr><td align="center" width="64" height="64" bgcolor="#16a34a"
                            style="width:64px;height:64px;border-radius:32px;color:#ffffff;font-size:32px;line-height:64px;font-weight:700;">&#10003;</td></tr>
                  </table>

                  <h1 style="margin:0 0 8px;font-size:24px;font-weight:800;color:#111827;text-align:center;">${L.thanks(first)}</h1>
                  <p style="margin:0 0 24px;font-size:15px;color:#64748b;text-align:center;line-height:1.6;">
                    ${L.received}
                  </p>

                  <!-- 2-hour promise -->
                  <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
                    <tr>
                      <td align="center" bgcolor="#fdf0ed"
                          style="background:#fdf0ed;border:1px solid #f8c9bf;border-radius:12px;padding:18px 20px;">
                        <p style="margin:0 0 4px;font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#cf3f26;font-weight:700;">${L.next}</p>
                        <p style="margin:0;font-size:18px;font-weight:800;color:#244066;">${L.promise}</p>
                        <p style="margin:6px 0 0;font-size:13px;color:#64748b;">${L.by(safePhone)}</p>
                      </td>
                    </tr>
                  </table>

                  <!-- Copy of the message -->
                  <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#244066;text-transform:uppercase;letter-spacing:0.5px;">${L.yours}</p>
                  <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:16px 20px;margin-bottom:28px;">
                    <table cellpadding="0" cellspacing="0" style="width:100%;">
                      ${row(L.labels.name, name)}
                      ${row(L.labels.email, safeEmail)}
                      ${safePhone ? row(L.labels.phone, safePhone) : ''}
                      ${company ? row(L.labels.company, escapeHtml(company)) : ''}
                      ${serviceType ? row(L.labels.service, escapeHtml(serviceType)) : ''}
                      ${safeSubject ? row(L.labels.subject, safeSubject) : ''}
                    </table>
                    ${safeMessage ? `<div style="margin-top:12px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:14px;line-height:1.7;color:#374151;">${safeMessage}</div>` : ''}
                  </div>

                  <!-- WhatsApp CTA -->
                  <p style="margin:0 0 14px;font-size:14px;color:#374151;text-align:center;">${L.sooner}</p>
                  <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 8px;">
                    <tr><td align="center">
                      <table cellpadding="0" cellspacing="0" style="border-radius:10px;" bgcolor="#128c4a">
                        <tr>
                          <td align="center" style="padding:14px 36px;border-radius:10px;" bgcolor="#128c4a">
                            <a href="https://wa.me/971503920037" style="display:inline-block;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;font-family:'Segoe UI',Helvetica,Arial,sans-serif;">
                              ${L.chat} &#8594;
                            </a>
                          </td>
                        </tr>
                      </table>
                    </td></tr>
                  </table>

                  <p style="margin:24px 0 0;font-size:13px;color:#64748b;text-align:center;line-height:1.6;">
                    ${L.reply}
                    <a href="mailto:support@traseallo.com" style="color:#cf3f26;">support@traseallo.com</a>.
                  </p>
                </td>
              </tr>
            </table>
            <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #f1f5f9;">
              <tr>
                <td style="padding:20px 40px;text-align:center;">
                  <p style="margin:0;font-size:12px;color:#9ca3af;">
                    ${new Date().getFullYear()} &copy; Traseallo &middot; ${L.place}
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

  const text = [
    L.thanks(firstName),
    '',
    L.textReceived,
    '',
    `${L.labels.name}: ${[firstName, lastName].filter(Boolean).join(' ')}`,
    `${L.labels.email}: ${email}`,
    phone ? `${L.labels.phone}: ${phone}` : null,
    company ? `${L.labels.company}: ${company}` : null,
    serviceType ? `${L.labels.service}: ${serviceType}` : null,
    subject ? `${L.labels.subject}: ${subject}` : null,
    message ? `\n${message}` : null,
    '',
    L.textSooner,
  ].filter(v => v !== null).join('\n');

  return sendEmail({
    to: email,
    bcc: CONTACT_BCC,
    subject: L.subject,
    html,
    text,
    fromName: 'Traseallo',
    attachments: cidLogo.attachment ? [cidLogo.attachment] : [],
  });
}

// Phone-only submissions get no confirmation email, so the BCC address would never hear
// about them — send it the lead directly instead
async function sendContactLeadNotice({ firstName, lastName, phone, subject, message, company, serviceType }) {
  const name = escapeHtml([firstName, lastName].filter(Boolean).join(' '));
  const html = `<div style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;color:#111827;line-height:1.6;">
  <p style="margin:0 0 12px;">New contact-form message (no email given — reply by phone within 2 hours):</p>
  <p style="margin:0;"><strong>Name:</strong> ${name}<br>
  <strong>Phone:</strong> ${escapeHtml(phone)}<br>
  ${company ? `<strong>Company:</strong> ${escapeHtml(company)}<br>` : ''}
  ${serviceType ? `<strong>Service:</strong> ${escapeHtml(serviceType)}<br>` : ''}
  ${subject ? `<strong>Subject:</strong> ${escapeHtml(subject)}<br>` : ''}</p>
  <p style="margin:12px 0 0;padding:12px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;">${escapeHtml(message).replace(/\r?\n/g, '<br>')}</p>
</div>`;
  return sendEmail({
    to: CONTACT_BCC,
    subject: `New contact message from ${[firstName, lastName].filter(Boolean).join(' ')} (phone only)`,
    html,
    fromName: 'Traseallo',
  });
}

/* ═══════════════════════════════════════════════════════════════
   Three step signup: work email → 6-digit code → workspace. The address is proved first, so the
   account is created verified and the trial starts at once.
   The old routes are closed. They made unverified accounts for any address, or moved one to any
   address, which someone else could then verify with a WhatsApp code sent to their own phone, or
   leave waiting for the real owner to activate with a password the attacker knew. The new signup
   takes over accounts they already made, so a mistyped address just signs up again. /verify-email
   and /verify-signup-code stay for links and codes already sent.
   ═══════════════════════════════════════════════════════════════ */
router.post(['/signup', '/start-trial', '/change-signup-email', '/change-signup-phone'], (_req, res) => {
  res.status(410).json({ success: false, message: 'This signup page has been updated. Please reload the page and start again.' });
});

/** The login using this address, with its tenant's status, or null. Only real logins count: a
 *  company's contact address is unproved, and anyone can type one into Settings. drivers.email
 *  counts because login matches it, so a new owner on that address could not sign in. */
async function findSignupEmailOwner(email) {
  const [user] = await query(
    `SELECT u.id, u.tenant_id, u.email, u.is_owner, u.email_verified, t.status AS tenant_status
     FROM users u
     LEFT JOIN tenants t ON t.id = u.tenant_id
     LEFT JOIN drivers d ON d.user_id = u.id
     WHERE LOWER(u.email) = ? OR LOWER(u.username) = ? OR LOWER(d.email) = ? LIMIT 1`,
    [email, email, email]
  );
  return user || null;
}

// An old-form signup that was never verified. Whoever proves the mailbox takes it over, with their
// own details and password: an unverified account proves nothing about who made it, and activating
// one as it stands could hand the real owner an account with a stranger's password.
const isUnclaimedSignup = (owner) => !!owner?.is_owner && !owner.email_verified && owner.tenant_status === 'pending_verification';

/** A slug nobody else has (tenants.slug is VARCHAR(100); the suffix adds up to 10). */
async function uniqueTenantSlug(companyName, ownTenantId = 0) {
  const slug = companyName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80).replace(/-$/, '') || 'company';
  const taken = await query('SELECT id FROM tenants WHERE slug = ? AND id <> ?', [slug, ownTenantId]);
  return taken?.length ? `${slug}-${Date.now().toString(36)}` : slug;
}

/** The signup's WhatsApp number: '+' and 8 to 15 digits, the length checked for the country code
 *  (lib/validation.js phoneProblem). '' when none was sent, null when it isn't a usable number.
 *  Optional here so a page opened before the field existed can still finish; the page asks for it. */
function signupPhone(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return null;
  let phone = value.replace(/[\s().-]/g, '');
  if (phone.startsWith('00')) phone = `+${phone.slice(2)}`;
  if (!/^\+\d{8,15}$/.test(phone) || phoneProblem(phone)) return null;
  return phone;
}

/** Tells the platform team about a new signup and sends Meta's server copy of the page's event. */
function announceSignup({ req, companyName, email, adminName, phone }) {
  const ip = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  sendEmail({
    to: config.superAdminEmail,
    subject: `New Signup: ${companyName}`,
    html: buildEmailTemplate({}, `
      <h2>New trial sign up</h2>
      <p><strong>Company:</strong> ${escapeHtml(companyName)}</p>
      <p><strong>Admin:</strong> ${escapeHtml(adminName)} (${escapeHtml(email)})</p>
      ${phone ? `<p><strong>WhatsApp:</strong> <a href="https://wa.me/${phone.slice(1)}">${escapeHtml(phone)}</a></p>` : ''}
      <p><strong>Trial:</strong> ${TRIAL_DAYS} days, started now</p>
      <p><strong>Status:</strong> Email verified, trial running</p>
      <p><strong>IP:</strong> ${escapeHtml(ip)}</p>
    `),
  }).catch(() => {});

  // Meta CompleteRegistration (server copy of the signup page's fbq event, same event_id), only
  // with advertising allowed in the banner on the signup page
  if (!readConsent(req)?.ads) return;
  const meta = readMetaFields(req.body.meta);
  const visitor = browserRequestInfo(req);
  sendMetaEvent({
    eventName: 'CompleteRegistration',
    eventId: meta.eventId,
    sourceUrl: meta.pageUrl || 'https://dispatch.traseallo.com/signup',
    user: { email, fullName: adminName, fbp: meta.fbp, fbc: meta.fbc, ip: visitor.ip, ua: visitor.ua },
  });
}

const requireSignupEmail = (req, res, next) => {
  req.signupEmail = normaliseSignupEmail(req.body?.email);
  if (req.signupEmail) return next();
  res.status(400).json({ success: false, code: 'EMAIL_INVALID', field: 'email', message: 'Enter a valid email address.' });
};

/* ═══════════════════════════════════════════════════════════════
   POST /signup-email/send — email a 6-digit code. Also the Resend link.
   Body: { email }. The answer is the same whether or not the address has an account, so this can't
   be used to probe accounts; a taken address gets a helpful email instead of a code. `country` is
   the visitor's own, from Cloudflare: the page starts the account there if it knows no better.
   ═══════════════════════════════════════════════════════════════ */
router.post('/signup-email/send', requireSignupEmail, signupStartIpLimiter, signupCodeLimiter, async (req, res) => {
  const email = req.signupEmail;
  const country = req.headers['cf-ipcountry'];
  try {
    const issued = await issueSignupEmailCode(email);
    if (issued.error === 'limit') {
      return res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Too many code requests. Please wait a while and try again.' });
    }
    if (issued.error === 'cooldown') return res.json({ success: true, resend_in: issued.retryIn, country });

    const owner = await findSignupEmailOwner(email);
    const mail = !owner || isUnclaimedSignup(owner)
      ? sendSignupCodeEmail({ to: email, code: issued.code })
      : sendSignupAccountExistsEmail({ to: email });
    // Email is the only way through now, so a failure has to reach the page. A very slow server
    // shouldn't hold it up though: the mail will probably still go, and if it doesn't, Resend
    // opens up straight away.
    let timer;
    const result = await Promise.race([mail, new Promise((resolve) => { timer = setTimeout(resolve, 12000); })]);
    clearTimeout(timer);
    if (result?.success === false) {
      console.error('[Signup] Email code failed:', result.error);
      await releaseSignupEmailWait(email);
      return res.status(502).json({ success: false, code: 'EMAIL_FAILED', message: 'Could not send the code. Please try again.' });
    }
    if (!result) {
      mail.then(async (late) => {
        if (late?.success !== false) return;
        console.error('[Signup] Email code failed late:', late.error);
        await releaseSignupEmailWait(email);
      }).catch((err) => console.error('[Signup] Email code failed late:', err.message));
    }

    res.json({ success: true, resend_in: SIGNUP_EMAIL_RESEND_S, country });
  } catch (err) {
    console.error('[Public API] Signup email error:', err.message);
    res.status(500).json({ success: false, message: 'Could not send the code. Please try again.' });
  }
});

/* ═══════════════════════════════════════════════════════════════
   POST /signup-email/verify — check the code, answer with the ticket for /signup-complete
   Body: { email, code }
   ═══════════════════════════════════════════════════════════════ */
router.post('/signup-email/verify', signupCodeVerifyLimiter, async (req, res) => {
  const fail = (code, message) => res.status(400).json({ success: false, code, message });
  try {
    const email = normaliseSignupEmail(req.body?.email);
    const code = req.body?.code;
    if (!email || typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) {
      return fail('CODE_INVALID', 'That code is not valid.');
    }
    const result = await checkSignupEmailCode(email, code.trim());
    if (result === 'expired') return fail('CODE_EXPIRED', 'This code has expired. Request a new one.');
    if (result === 'locked') return fail('CODE_LOCKED', 'Too many wrong attempts. Request a new code.');
    if (result !== 'ok') return fail('CODE_INVALID', 'That code is not valid.');

    res.json({ success: true, ticket: await createSignupTicket(email) });
  } catch (err) {
    console.error('[Public API] Signup email verification error:', err.message);
    res.status(500).json({ success: false, message: 'Verification failed. Please try again.' });
  }
});

/** What follows a new account: nice to have, but the account already works without it. */
async function finishNewAccount({ req, tenantId, unclaimed, email, companyName, adminName, trialEnd, phone }) {
  // Country and currency from the page (it starts on the visitor's location), timezone from the
  // browser. Missing or unknown values, and UAE on a new account, keep the column defaults
  // (UAE / AED / Asia/Dubai). All three can be changed in Settings.
  const iso = typeof req.body.country_iso === 'string' ? req.body.country_iso.toUpperCase() : '';
  const place = iso === 'AE' && !unclaimed ? null : countryDefaults(iso);
  const timezone = typeof req.body.timezone === 'string' ? validTimezone(req.body.timezone) : null;
  if (place || timezone) {
    await execute(
      `UPDATE tenants SET country = COALESCE(?, country), currency = COALESCE(?, currency),
                          timezone = COALESCE(?, timezone) WHERE id = ?`,
      [place?.name ?? null, place?.currency ?? null, timezone, tenantId]
    ).catch((e) => console.error('[Signup] Failed to set country/currency/timezone:', e.message));
  }

  if (unclaimed) {
    clearSignupCode(unclaimed.id).catch(() => {});
    await execute(
      `UPDATE trial_requests SET status = 'activated', first_name = ?, company_name = ?, phone = ? WHERE email = ? AND status = 'pending_verification'`,
      [adminName, companyName, phone || null, email]
    ).catch((e) => console.error('[Signup] Failed to update trial request:', e.message));
  } else {
    const adminModules = JSON.stringify(['dashboard','orders','dispatch','drivers','clients','live-map','shipment-tracking','bulk-import','returns','wallet','invoices','cod','reports','performance','zones','pricing','notifications','settings','integrations']);
    const dispatcherModules = JSON.stringify(['dashboard','orders','dispatch','drivers','clients','live-map','shipment-tracking','bulk-import','returns','wallet','invoices','cod','reports','performance']);
    const driverModules = JSON.stringify(['driver-dashboard','my-deliveries','driver-scan','barcode']);
    await execute(
      `INSERT INTO roles (tenant_id, name, name_ar, slug, modules, is_system) VALUES
       (?, 'Admin', 'مدير', 'admin', ?, 1),
       (?, 'Dispatcher', 'مُرسِل', 'dispatcher', ?, 1),
       (?, 'Driver', 'سائق', 'driver', ?, 1),
       (?, 'Client', 'عميل', 'client', '[]', 1)`,
      [tenantId, adminModules, tenantId, dispatcherModules, tenantId, driverModules, tenantId]
    ).catch((e) => console.error('[Signup] Failed to seed default roles:', e.message));

    await execute(
      `INSERT INTO trial_requests (first_name, last_name, email, company_name, phone, plan_slug,
       estimated_deliveries, ip_address, user_agent, source, status)
       VALUES (?, NULL, ?, ?, ?, 'trial', 0, ?, ?, 'signup_page', 'activated')`,
      [adminName, email, companyName, phone || null, clientIp(req), String(req.headers['user-agent'] || '').slice(0, 500)]
    ).catch((e) => console.error('[Signup] Failed to log trial request:', e.message));
  }

  const frontendUrl = process.env.FRONTEND_URL || config.frontendUrl || 'http://localhost:5173';
  sendSignupWelcomeEmail({
    to: email, adminName, companyName, trialDays: TRIAL_DAYS, trialEnd, loginUrl: `${frontendUrl}/login`, tenantId,
  }).catch((err) => console.error('[Signup] Welcome email failed:', err.message));
  announceSignup({ req, companyName, email, adminName, phone });
}

/* ═══════════════════════════════════════════════════════════════
   POST /signup-complete — create the account with a verified address and start the trial
   Body: { email, ticket, company_name, full_name, password, phone?, country_iso?, timezone?, lang?, meta? }
   The company email is the work email. `phone` is the WhatsApp number with its country code (Nov 18 2026):
   it becomes the company phone and the owner's phone. All of them can be changed in Settings.
   The ticket survives a rejected form (a taken company name, say), so the user can just fix it.
   Everything that decides whether the account can be used happens in one transaction, in its final
   state, so a failure leaves nothing behind and the ticket still works.
   ═══════════════════════════════════════════════════════════════ */
router.post('/signup-complete', async (req, res) => {
  const fieldError = (field, message, status = 400, code) =>
    res.status(status).json({ success: false, field, message, ...(code ? { code } : {}) });
  const ticketFail = () =>
    res.status(400).json({ success: false, code: 'TICKET_INVALID', message: 'Please confirm your email again.' });
  let conn;
  try {
    const { ticket, company_name, full_name, password } = req.body || {};
    const email = normaliseSignupEmail(req.body?.email);
    if (!email || typeof ticket !== 'string' || !(await signupTicketIsValid(email, ticket))) return ticketFail();

    const companyName = typeof company_name === 'string' ? company_name.trim() : '';
    const adminName = typeof full_name === 'string' ? full_name.trim() : '';
    if (!companyName) return fieldError('company_name', 'Company name is required.');
    if (companyName.length > 150) return fieldError('company_name', 'Company name is too long.');
    if (!adminName) return fieldError('full_name', 'Your name is required.');
    if (adminName.length > 100) return fieldError('full_name', 'Your name is too long.');
    if (typeof password !== 'string' || !password) return fieldError('password', 'Password is required.');
    const pw = validatePassword(password);
    if (!pw.ok) return fieldError('password', pw.message);
    if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
      return fieldError('password', 'Password must contain at least one uppercase letter, one lowercase letter, and one number.');
    }
    // The WhatsApp number (owner, Nov 18 2026): the company phone and the owner's phone
    const phone = signupPhone(req.body?.phone);
    if (phone === null) return fieldError('phone', 'Enter a complete mobile number with its country code.', 400, 'PHONE_INVALID');

    // Only someone who holds a ticket for this address can get this answer
    const owner = await findSignupEmailOwner(email);
    const unclaimed = isUnclaimedSignup(owner) ? owner : null;
    if (owner && !unclaimed) {
      return res.status(409).json({ success: false, code: 'EMAIL_TAKEN', message: 'This email already has an account.' });
    }
    // The same company under a slightly different spelling is still taken ("Sourdough & Crumb" vs "Sourdough and crumb",
    // Nov 17 2026): names are compared by their key (lib/company-name.js), not letter for letter
    if (await findCompanyByName(query, companyName, unclaimed?.tenant_id ?? 0)) {
      return fieldError('company_name', 'This company is already registered in Traseallo.', 409, 'COMPANY_TAKEN');
    }

    // Prepared first: the transaction should hold its locks for as short a time as possible
    const hash = await bcrypt.hash(password, 12);
    const slug = await uniqueTenantSlug(companyName, unclaimed?.tenant_id);
    const start = new Date();
    const trialEnd = trialEndFrom(start);
    const [startSql, endSql] = [toSqlDateTime(start), toSqlDateTime(trialEnd)];

    conn = await pool.getConnection();
    await conn.beginTransaction();
    if (!(await spendSignupTicket(conn, email, ticket))) {
      await conn.rollback();
      return ticketFail();
    }
    let tenantId = unclaimed?.tenant_id;
    if (unclaimed) {
      const [tenant] = await conn.query(
        `UPDATE tenants SET name = ?, slug = ?, subdomain = ?, email = ?, phone = ?, status = 'trial', trial_ends_at = ?
         WHERE id = ? AND status = 'pending_verification'`,
        [companyName, slug, slug, email, phone || null, endSql, tenantId]
      );
      if (tenant.affectedRows !== 1) throw new Error('Unclaimed signup changed during takeover');
      const [user] = await conn.query(
        `UPDATE users SET full_name = ?, username = ?, email = ?, phone = ?, password = ?, email_verified = 1,
                          email_verification_token = NULL, email_verification_expires = NULL,
                          password_reset_token = NULL, password_reset_expires = NULL
         WHERE id = ? AND email_verified = 0 AND (LOWER(email) = ? OR LOWER(username) = ?)`,
        [adminName, email, email, phone || null, hash, unclaimed.id, email, email]
      );
      if (user.affectedRows !== 1) throw new Error('Unclaimed signup changed during takeover');
    } else {
      const [tenant] = await conn.query(
        `INSERT INTO tenants (name, slug, subdomain, email, phone, status, trial_ends_at, settings, industry)
         VALUES (?, ?, ?, ?, ?, 'trial', ?, '{}', NULL)`,
        [companyName, slug, slug, email, phone || null, endSql]
      );
      tenantId = tenant.insertId;
      await conn.query(
        `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role, is_active, is_owner, email_verified)
         VALUES (?, ?, ?, ?, ?, ?, 'admin', TRUE, TRUE, 1)`,
        [tenantId, adminName, email, email, phone || null, hash]
      );
    }
    const [restarted] = await conn.query(
      `UPDATE subscriptions SET status = 'trialing', trial_start = ?, trial_end = ?, trial_days = ? WHERE tenant_id = ? AND plan = 'trial'`,
      [startSql, endSql, TRIAL_DAYS, tenantId]
    );
    if (restarted.affectedRows === 0) {
      await conn.query(
        `INSERT INTO subscriptions (tenant_id, plan, status, max_users, trial_start, trial_end, trial_days, features, started_at)
         VALUES (?, 'trial', 'trialing', 3, ?, ?, ?, ?, NOW())`,
        [tenantId, startSql, endSql, TRIAL_DAYS, JSON.stringify({})]
      );
    }
    await conn.commit();
    conn.release();
    conn = null;

    // The account works from here on, so nothing after this may fail the signup
    await finishNewAccount({ req, tenantId, unclaimed, email, companyName, adminName, trialEnd, phone })
      .catch((err) => console.error('[Signup] Follow up after signup failed:', err.message));

    res.status(201).json({ success: true });
  } catch (err) {
    console.error('[Public API] Signup complete error:', err.message);
    if (conn) await conn.rollback().catch(() => {});
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'This email or company name is already registered.' });
    }
    res.status(500).json({ success: false, message: 'Failed to create account. Please try again.' });
  } finally {
    // Every way out, a lost ticket race included: a leaked connection would stall the whole API
    if (conn) conn.release();
  }
});

/* ═══════════════════════════════════════════════════════════════
   POST /verify-signup-code — verify a new owner with the 6-digit code
   Body: { email, code }. Same result as the email link. Unknown email, already verified and a
   wrong code all answer CODE_INVALID, so this can't be used to probe accounts.
   ═══════════════════════════════════════════════════════════════ */
router.post('/verify-signup-code', signupCodeVerifyLimiter, async (req, res) => {
  const fail = (code, message) => res.status(400).json({ success: false, code, message });
  try {
    const { email, code } = req.body || {};
    // Strings only: an object here would be expanded by the query layer.
    if (typeof email !== 'string' || typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) {
      return fail('CODE_INVALID', 'That code is not valid.');
    }
    const [user] = await query(
      `SELECT u.id, u.tenant_id, u.email, u.full_name, u.is_owner, u.is_active, u.email_verified
       FROM users u
       WHERE LOWER(u.email) = ? AND u.is_owner = 1 LIMIT 1`,
      [email.trim().toLowerCase()]
    );
    if (!user || user.email_verified) return fail('CODE_INVALID', 'That code is not valid.');

    const result = await checkSignupCode(user.id, code.trim());
    if (result === 'expired') return fail('CODE_EXPIRED', 'This code has expired. Request a new one.');
    if (result === 'locked') return fail('CODE_LOCKED', 'Too many wrong attempts. Request a new code.');
    if (result !== 'ok') return fail('CODE_INVALID', 'That code is not valid.');

    await finishOwnerVerification(user);
    res.json({ success: true, message: 'Email verified successfully. You can now log in to Traseallo.' });
  } catch (err) {
    console.error('[Public API] Signup code verification error:', err.message);
    res.status(500).json({ success: false, message: 'Verification failed. Please try again.' });
  }
});

/**
 * Verify a new owner (email link or signup code): marks the email verified, starts the trial and
 * sends the welcome email. `user` has id, tenant_id, email, full_name, is_owner and is_active.
 */
async function finishOwnerVerification(user) {
  // ── Mark user as verified (keep token so re-clicks show "already verified" instead of error) ──
  await execute(
    `UPDATE users SET email_verified = 1 WHERE id = ?`,
    [user.id]
  );
  // Either way of verifying retires the other: the signup code is no longer needed
  clearSignupCode(user.id).catch(() => {});

  // ── Start the trial: pending_verification → trial ──
  // The trial starts now, not at signup: nobody can log in before verifying, and
  // with a 3-day trial a day spent waiting for the email would be a third of it.
  // An unverified signup that the nightly job already suspended (it used to count
  // the trial from signup) gets its trial too, unless a paid plan exists. Only the
  // job's suspensions qualify: it leaves the owner active and the trial
  // 'trial_expired', while an admin suspension deactivates the owner or leaves the
  // trial 'trialing', and must stay in place. The
  // subscription is restarted BEFORE the tenant leaves pending_verification, so the
  // trial job (which skips pending tenants) never sees the old end date.
  const [tenantRow] = await query('SELECT status FROM tenants WHERE id = ?', [user.tenant_id]);
  const [trialSub] = await query(
    `SELECT id, trial_days, status FROM subscriptions WHERE tenant_id = ? AND plan = 'trial' ORDER BY id DESC LIMIT 1`,
    [user.tenant_id]
  );
  const [paidSub] = await query(
    `SELECT id FROM subscriptions WHERE tenant_id = ? AND plan <> 'trial' AND status IN ('active', 'past_due') LIMIT 1`,
    [user.tenant_id]
  );
  const startsTrial = !!user.is_owner && !!tenantRow && (
    tenantRow.status === 'pending_verification'
    || (tenantRow.status === 'suspended' && !!user.is_active && !paidSub && trialSub?.status === 'trial_expired')
  );
  if (startsTrial) {
    if (trialSub) {
      const start = new Date();
      const end = trialEndFrom(start, Number(trialSub.trial_days) || TRIAL_DAYS);
      await execute(
        `UPDATE subscriptions SET trial_start = ?, trial_end = ?, status = 'trialing' WHERE id = ?`,
        [toSqlDateTime(start), toSqlDateTime(end), trialSub.id]
      );
      await execute(
        `UPDATE tenants SET status = 'trial', trial_ends_at = ? WHERE id = ? AND status IN ('pending_verification', 'suspended')`,
        [toSqlDateTime(end), user.tenant_id]
      );
    } else {
      await execute(
        `UPDATE tenants SET status = 'trial' WHERE id = ? AND status = 'pending_verification'`,
        [user.tenant_id]
      );
    }
  }

  // ── Update trial_requests status ──
  try {
    await execute(
      `UPDATE trial_requests SET status = 'activated' WHERE email = ? AND status = 'pending_verification'`,
      [user.email]
    );
  } catch { /* ignore */ }

  // ── Send Welcome / Trial Started email now that email is verified ──
  // (only when a trial actually started; otherwise there is no trial to announce)
  if (!startsTrial) return;
  const tenantRows = await query('SELECT name, trial_ends_at FROM tenants WHERE id = ?', [user.tenant_id]);
  const [welcomeSub] = await query(
    `SELECT trial_days, trial_end FROM subscriptions WHERE tenant_id = ? AND plan = 'trial' ORDER BY id DESC LIMIT 1`,
    [user.tenant_id]
  );
  const tenantName = tenantRows?.[0]?.name || 'Your Company';
  const storedTrialEnd = welcomeSub?.trial_end || tenantRows?.[0]?.trial_ends_at;
  const trialEndsAt = storedTrialEnd ? new Date(storedTrialEnd) : trialEndFrom(new Date());
  const frontendUrl = process.env.FRONTEND_URL || config.frontendUrl || 'http://localhost:5173';

  sendSignupWelcomeEmail({
    to: user.email,
    adminName: user.full_name,
    companyName: tenantName,
    trialDays: Number(welcomeSub?.trial_days) || TRIAL_DAYS,
    trialEnd: trialEndsAt,
    loginUrl: `${frontendUrl}/login`,
    tenantId: user.tenant_id,
  }).catch(err => console.error('[Verify] Welcome email failed:', err.message));
}

/* ═══════════════════════════════════════════════════════════════
   GET /verify-email?token=xxx — Email verification
   Marks user as verified, tenant → trial (active trial)
   ═══════════════════════════════════════════════════════════════ */
router.get('/verify-email', async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) {
      return res.status(400).json({ success: false, message: 'Verification token is required.' });
    }
    if (!isLinkToken(token)) {
      return res.status(400).json({ success: false, message: 'Invalid or expired verification link.' });
    }

    // Find user with this token
    const users = await query(
      `SELECT u.id, u.tenant_id, u.email, u.full_name, u.is_owner, u.is_active, u.email_verified, u.email_verification_expires
       FROM users u
       WHERE u.email_verification_token = ? LIMIT 1`,
      [token]
    );

    if (!users?.length) {
      return res.status(400).json({ success: false, message: 'Invalid or expired verification link.' });
    }

    const user = users[0];

    // Already verified
    if (user.email_verified) {
      return res.json({ success: true, message: 'Email already verified. You can log in.', already_verified: true });
    }

    // Check expiry
    if (user.email_verification_expires && new Date(user.email_verification_expires) < new Date()) {
      return res.status(400).json({ success: false, message: 'Verification link has expired. Please request a new one.' });
    }

    await finishOwnerVerification(user);

    res.json({ success: true, message: 'Email verified successfully. You can now log in to Traseallo.' });
  } catch (err) {
    console.error('[Public API] Email verification error:', err.message);
    res.status(500).json({ success: false, message: 'Verification failed. Please try again.' });
  }
});

/* ═══════════════════════════════════════════════════════════════
   POST /resend-verification — for an owner the old form left unverified. Body: { email }.
   An account still pending gets sent back to /signup rather than a new link: a link would activate
   it with the password it was made with, which anyone could have chosen, while the signup takes it
   over with a password the mailbox owner picks. Links already emailed run out within 24 hours.
   ═══════════════════════════════════════════════════════════════ */
router.post('/resend-verification', signupCodeLimiter, async (req, res) => {
  const generic = () => res.json({ success: true, message: 'If that email is registered, a verification link has been sent.' });
  try {
    const { email } = req.body || {};
    if (typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ success: false, message: 'Email is required.' });
    }

    const [user] = await query(
      `SELECT u.id, u.tenant_id, u.full_name, u.email, u.is_owner, u.email_verified, t.name AS tenant_name, t.status AS tenant_status
       FROM users u LEFT JOIN tenants t ON t.id = u.tenant_id
       WHERE LOWER(u.email) = ? AND u.is_owner = 1 LIMIT 1`,
      [email.trim().toLowerCase()]
    );
    // Same answer as for an unknown or verified address, so this can't be used to probe accounts
    if (!user || user.email_verified) return generic();

    if (isUnclaimedSignup(user)) {
      sendSignupRestartEmail({ to: user.email }).catch(err => console.error('[Signup] Restart email failed:', err.message));
      return generic();
    }

    // Any other unverified owner, such as one the old trial job suspended: the signup can't take
    // those over, so they keep the link
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const tokenExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await execute(
      `UPDATE users SET email_verification_token = ?, email_verification_expires = ? WHERE id = ?`,
      [verificationToken, toSqlDateTime(tokenExpiry), user.id]
    );
    const frontendUrl = process.env.FRONTEND_URL || config.frontendUrl || 'http://localhost:5173';
    sendVerificationEmail({
      to: user.email,
      adminName: user.full_name,
      companyName: user.tenant_name || 'Your Company',
      verificationUrl: `${frontendUrl}/verify-email?token=${verificationToken}`,
      tokenExpiry,
    }).catch(err => console.error('[Signup] Verification email failed:', err.message));
    generic();
  } catch (err) {
    console.error('[Public API] Resend verification error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to resend verification. Please try again.' });
  }
});

/* ═══════════════════════════════════════════════════════════════
   POST /check-availability — Check if company/email is available
   Used for real-time validation in the signup form
   ═══════════════════════════════════════════════════════════════ */
router.post('/check-availability', async (req, res) => {
  try {
    // Company name only, for pages opened before the three step signup. There is deliberately no
    // email check: tenants.email is the owner's login now, so it would tell anyone whether an
    // address has an account.
    const { company_name } = req.body;
    const errors = {};

    if (company_name?.trim()) {
      const existing = await query('SELECT id FROM tenants WHERE LOWER(name) = LOWER(?) LIMIT 1', [company_name.trim()]);
      if (existing?.length) errors.company_name = 'This company is already registered in Traseallo.';
    }

    res.json({ success: true, errors, available: Object.keys(errors).length === 0 });
  } catch (err) {
    console.error('[Public API] Check availability error:', err.message);
    res.status(500).json({ success: false, message: 'Availability check failed.' });
  }
});

/* ═══════════════════════════════════════════════════════════════
   One click unsubscribe from product news (email footer link and the List-Unsubscribe header).
   GET shows a page that records the choice from the browser (link scanners that open every URL in
   an email don't run it, so they can't unsubscribe anyone); POST records it (RFC 8058 one click
   from Gmail and Yahoo, the page, or its no script button). Undo: POST /email/resubscribe.
   Account, billing and operations emails don't use this list.
   ═══════════════════════════════════════════════════════════════ */
const UNSUB_TEXT = {
  en: {
    title: 'Product news', pending: 'Unsubscribing you from product news.', button: 'Unsubscribe',
    done: 'You are unsubscribed', doneText: '{email} will not get product news from Traseallo any more. Emails about your account, billing and deliveries still arrive.',
    undo: 'Undo', undone: 'You are subscribed again', undoneText: '{email} will get product news from Traseallo again.',
    error: 'Something went wrong. Try again, or write to support@traseallo.com.',
    invalid: 'This link does not work', invalidText: 'Write to support@traseallo.com and we will take you off the list.',
  },
  ar: {
    title: 'أخبار المنتج', pending: 'جارٍ إلغاء اشتراكك في أخبار المنتج.', button: 'إلغاء الاشتراك',
    done: 'تم إلغاء اشتراكك', doneText: 'لن تصل أخبار المنتج من Traseallo إلى {email} بعد الآن. رسائل حسابك والفواتير والتوصيلات تصلك كالمعتاد.',
    undo: 'تراجع', undone: 'عاد اشتراكك', undoneText: 'ستصل أخبار المنتج من Traseallo إلى {email} مجددًا.',
    error: 'حدث خطأ. حاول مرة أخرى، أو راسلنا على support@traseallo.com.',
    invalid: 'هذا الرابط لا يعمل', invalidText: 'راسلنا على support@traseallo.com وسنزيل عنوانك من القائمة.',
  },
};
// The logo inside the page itself: nginx answers every .png path on the dashboard host from the
// static files, so a backend route for the picture would 404 there
let unsubLogoUri;
const unsubLogo = () => {
  if (unsubLogoUri === undefined) {
    try { unsubLogoUri = `data:image/png;base64,${fs.readFileSync(kitImagePath('traseallo-logo')).toString('base64')}`; } catch { unsubLogoUri = ''; }
  }
  return unsubLogoUri;
};
const maskEmail = (e) => { const [u, d] = String(e).split('@'); return `${u.slice(0, 1)}${'*'.repeat(Math.max(2, Math.min(6, u.length - 1)))}@${d}`; };

function unsubscribePage({ lang, state, email, token }) {
  const T = UNSUB_TEXT[lang] || UNSUB_TEXT.en;
  const rtl = lang === 'ar';
  const fill = (s) => escapeHtml(s).replace('{email}', `<span dir="ltr">${escapeHtml(maskEmail(email || ''))}</span>`);
  const q = `t=${encodeURIComponent(token || '')}${lang === 'ar' ? '&l=ar' : ''}`;
  const heading = { invalid: T.invalid, done: T.done, undone: T.undone }[state] || T.title;
  const text = { invalid: escapeHtml(T.invalidText), done: fill(T.doneText), undone: fill(T.undoneText) }[state] || escapeHtml(T.pending);
  return `<!DOCTYPE html>
<html lang="${rtl ? 'ar' : 'en'}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Traseallo: ${escapeHtml(heading)}</title>
<style>
  body{margin:0;background:#f7f9fc;font-family:${rtl ? "'Cairo',Tahoma" : "'Poppins',Helvetica"},Arial,sans-serif;color:#475569}
  .card{max-width:440px;margin:56px auto;padding:32px 28px;background:#fff;border:1px solid #e2e8f0;border-radius:16px}
  img{display:block;width:126px;height:42px;margin:0 0 20px}
  h1{margin:0 0 10px;font-size:22px;line-height:30px;color:#0b1533;font-weight:600}
  p{margin:0 0 18px;font-size:15px;line-height:24px}
  button{font:inherit;font-size:15px;font-weight:600;padding:11px 22px;border-radius:10px;cursor:pointer;border:1.5px solid #244066;background:#fff;color:#152748}
  button.primary{background:#cf3f26;border-color:#cf3f26;color:#fff}
  .hide{display:none}
  @media (max-width:480px){.card{margin:24px 16px}}
</style></head>
<body><div class="card">
${unsubLogo() ? `<img src="${unsubLogo()}" alt="Traseallo">` : ''}
<h1 id="h">${escapeHtml(heading)}</h1>
<p id="p">${text}</p>
${state === 'pending' ? `<noscript><form method="post" action="?${q}&page=1"><button class="primary" type="submit">${escapeHtml(T.button)}</button></form></noscript>` : ''}
${state === 'pending' || state === 'done' ? `<form id="undo" method="post" action="resubscribe?${q}&page=1" class="${state === 'done' ? '' : 'hide'}"><button type="submit">${escapeHtml(T.undo)}</button></form>` : ''}
${state === 'undone' ? `<form method="post" action="unsubscribe?${q}&page=1"><button class="primary" type="submit">${escapeHtml(T.button)}</button></form>` : ''}
</div>
${state === 'pending' ? `<script>
fetch(location.href, { method: 'POST', headers: { Accept: 'application/json' } })
  .then(function (r) { return r.json(); })
  .then(function (d) {
    if (!d || !d.success) throw new Error();
    document.getElementById('h').textContent = ${JSON.stringify(T.done)};
    document.getElementById('p').innerHTML = ${JSON.stringify(fill(T.doneText))};
    document.getElementById('undo').className = '';
  })
  .catch(function () { document.getElementById('p').textContent = ${JSON.stringify(T.error)}; });
</script>` : ''}
</body></html>`;
}

const unsubLang = (req) => (req.query.l === 'ar' ? 'ar' : 'en');

router.get('/email/unsubscribe', (req, res) => {
  const lang = unsubLang(req);
  const info = readUnsubscribeToken(req.query.t);
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.status(info ? 200 : 400).type('html').send(unsubscribePage({ lang, state: info ? 'pending' : 'invalid', email: info?.email, token: req.query.t }));
});

async function recordUnsubscribe(req, res, on) {
  const lang = unsubLang(req);
  const info = readUnsubscribeToken(req.query.t);
  res.set('Cache-Control', 'no-store');
  const page = req.query.page === '1';
  if (!info) {
    return page
      ? res.status(400).type('html').send(unsubscribePage({ lang, state: 'invalid' }))
      : res.status(400).json({ success: false, message: 'This link does not work' });
  }
  try {
    await setUnsubscribed(info.email, info.category, on, on ? (page ? 'page' : 'one_click') : 'undo');
    console.log(`📧 Product news ${on ? 'unsubscribed' : 'resubscribed'}: ${maskEmail(info.email)}`);
    return page
      ? res.type('html').send(unsubscribePage({ lang, state: on ? 'done' : 'undone', email: info.email, token: req.query.t }))
      : res.json({ success: true });
  } catch (err) {
    console.error('[Unsubscribe] error:', err.message);
    return page
      ? res.status(500).type('html').send(unsubscribePage({ lang, state: 'invalid' }))
      : res.status(500).json({ success: false, message: 'Something went wrong' });
  }
}

router.post('/email/unsubscribe', (req, res) => recordUnsubscribe(req, res, true));
router.post('/email/resubscribe', (req, res) => recordUnsubscribe(req, res, false));

export default router;

/* ═══════════════════════════════════════════
   Helper: Send email verification link
   ═══════════════════════════════════════════ */
async function sendVerificationEmail({ to, adminName, companyName, verificationUrl }) {
  const { subject, html } = verifyEmailLinkEmail({ adminName, companyName, url: verificationUrl, expiry: '24 hours' });
  return sendEmail({ to, subject, html, fromName: 'Traseallo' });
}

/** Step 2 of the signup: the code alone, since the account doesn't exist yet (email kit, Figma 290:9). */
async function sendSignupCodeEmail({ to, code }) {
  const frontendUrl = process.env.FRONTEND_URL || config.frontendUrl || 'http://localhost:5173';
  const { subject, html } = signupCodeEmail({ email: to, code, minutes: SIGNUP_EMAIL_CODE_MINUTES, signupUrl: `${frontendUrl}/signup` });
  return sendEmail({ to, subject, html, fromName: 'Traseallo' });
}

/** An old-form signup that was never finished: back to the new signup, which takes it over. */
async function sendSignupRestartEmail({ to }) {
  const frontendUrl = process.env.FRONTEND_URL || config.frontendUrl || 'http://localhost:5173';
  const { subject, html } = signupRestartEmail({ signupUrl: `${frontendUrl}/signup` });
  return sendEmail({ to, subject, html, fromName: 'Traseallo' });
}

/** Sent instead of a code when the address typed on the signup page already has an account. */
async function sendSignupAccountExistsEmail({ to }) {
  const frontendUrl = process.env.FRONTEND_URL || config.frontendUrl || 'http://localhost:5173';
  const { subject, html } = signupAccountExistsEmail({ loginUrl: `${frontendUrl}/login`, forgotUrl: `${frontendUrl}/forgot-password` });
  return sendEmail({ to, subject, html, fromName: 'Traseallo' });
}

/* ═══════════════════════════════════════════
   Helper: Send signup welcome email (no credentials: the address is proved first)
   ═══════════════════════════════════════════ */
async function sendSignupWelcomeEmail({ to, adminName, companyName, trialDays, trialEnd, loginUrl, tenantId }) {
  let timeZone;
  if (tenantId) {
    const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]).catch(() => []);
    timeZone = t?.timezone || undefined;
  }
  const { subject, html } = welcomeEmail({
    adminName, companyName, email: to, trialDays, trialEnd, timeZone,
    dispatchUrl: String(loginUrl || '').replace(/\/login$/, '/dispatch'),
  });
  return sendEmail({ to, subject, html, fromName: 'Traseallo' });
}
