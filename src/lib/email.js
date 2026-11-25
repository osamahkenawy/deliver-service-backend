import nodemailer from 'nodemailer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { config } from '../config.js';
import { query } from './database.js';
import { kitAttachmentsFor, kitImagePath, htmlToText } from './email-kit.js';
import { renderLayout, buildOrderStatusEmail } from './email-templates.js';
import { PRODUCT_NEWS, isUnsubscribed, listUnsubscribeHeaders, unsubscribeUrl } from './email-unsubscribe.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Singleton transporters (main mailbox + optional support mailbox) ──
let transporter = null;
let supportTransporter = null;
// Set after the support mailbox rejects its login, so a wrong SUPPORT_EMAIL_PASS doesn't
// hammer the mail server with failed logins (restart the backend after fixing it)
let supportDisabled = false;

/** True when the support mailbox (SUPPORT_EMAIL_USER / SUPPORT_EMAIL_PASS) is configured */
export function hasSupportMailbox() {
  return !!(config.supportSmtp?.user && config.supportSmtp?.pass && config.smtp.host);
}

/**
 * Transporter for the support mailbox: same server settings as the main one, its own login.
 */
function getSupportTransporter() {
  if (supportDisabled || !hasSupportMailbox()) return null;
  if (supportTransporter) return supportTransporter;
  const { host, port, secure, tls } = config.smtp;
  const opts = {
    host, port, secure,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    auth: { user: config.supportSmtp.user, pass: config.supportSmtp.pass },
  };
  if (secure) opts.tls = { rejectUnauthorized: false };
  else if (tls) { opts.requireTLS = true; opts.tls = { rejectUnauthorized: false }; }
  supportTransporter = nodemailer.createTransport(opts);
  supportTransporter.verify()
    .then(() => console.log(`✅ Support mailbox verified (${config.supportSmtp.from}) — ready to send`))
    .catch((err) => {
      console.error('❌ Support mailbox verification failed:', err.message);
      if (err.code === 'EAUTH') supportDisabled = true;
    });
  return supportTransporter;
}

/**
 * Get or create the Nodemailer transporter.
 * Handles Office 365, Gmail, and generic SMTP.
 */
function getTransporter() {
  if (transporter) return transporter;

  const { host, port, user, pass, secure, tls } = config.smtp;

  if (!host) {
    console.warn('⚠️  Email not configured — no EMAIL_HOST in .env');
    return null;
  }

  const opts = {
    host,
    port,
    secure,                         // true for 465, false for 587
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  };

  // Only add auth if credentials are provided
  if (user && pass) {
    opts.auth = { user, pass };
  }

  // For secure (port 465) — just allow self-signed certs in dev
  if (secure) {
    opts.tls = { rejectUnauthorized: false };
  }
  // STARTTLS (port 587) — Office 365, Namecheap, etc.
  else if (tls) {
    opts.requireTLS = true;
    opts.tls = {
      rejectUnauthorized: false,
    };
  }

  transporter = nodemailer.createTransport(opts);

  // Verify connection on first creation (non-blocking)
  transporter.verify()
    .then(() => console.log('✅ Email transporter verified — ready to send'))
    .catch((err) => {
      console.error('❌ Email transporter verification failed:', err.message);
      if (err.code === 'EAUTH' || err.message.includes('535') || err.message.includes('Authentication')) {
        console.error('\n═══════════════════════════════════════════════════════════');
        console.error('  EMAIL AUTH FAILED — check your EMAIL_USER / EMAIL_PASS');
        console.error('═══════════════════════════════════════════════════════════');
        console.error('  For Office 365:');
        console.error('  1. admin.microsoft.com → Users → Active users → noreply@traseallo.com');
        console.error('  2. Mail tab → Manage email apps → Enable "Authenticated SMTP"');
        console.error('  OR use App Password if MFA is enabled');
        console.error('═══════════════════════════════════════════════════════════\n');
      } else if (err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT') {
        console.error('  💡 Network issue — cannot reach', host + ':' + port);
      }
    });

  return transporter;
}

/**
 * Get the "From" display name for a tenant.
 * Falls back to: tenant.name → EMAIL_NAME env → "Traseallo"
 */
/** The company's own email settings (Settings › Notifications): sender name and reply-to */
async function getTenantEmailSettings(tenantId) {
  try {
    const rows = await query(
      "SELECT `key`, `value` FROM settings WHERE tenant_id = ? AND `key` IN ('email_from_name', 'email_reply_to')",
      [tenantId]
    );
    const out = {};
    for (const r of rows) out[r.key] = String(r.value || '').trim();
    const [t] = await query('SELECT email FROM tenants WHERE id = ?', [tenantId]);
    out.company_email = String(t?.email || '').trim();
    return out;
  } catch {
    return {};
  }
}

// One plain address only: a reply-to that could carry a second header is ignored
const isPlainEmail = (v) => typeof v === 'string' && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v) && v.length <= 254;

async function getFromName(tenantId) {
  if (tenantId) {
    const own = await getTenantEmailSettings(tenantId);
    if (own.email_from_name && !/[\r\n<>"]/.test(own.email_from_name)) return own.email_from_name.slice(0, 80);
    try {
      const rows = await query('SELECT name, settings FROM tenants WHERE id = ?', [tenantId]);
      if (rows.length > 0) {
        let settings = {};
        try {
          settings = rows[0].settings
            ? (typeof rows[0].settings === 'string' ? JSON.parse(rows[0].settings) : rows[0].settings)
            : {};
        } catch (e) { /* ignore */ }
        if (settings.company_name) return settings.company_name;
        if (rows[0].name) return rows[0].name;
      }
    } catch (e) { /* ignore, use fallback */ }
  }
  return config.smtp.fromName || 'Traseallo';
}

/**
 * Get the public base URL for constructing absolute links.
 * In production uses FRONTEND_URL; locally falls back to localhost.
 */
function getBaseUrl() {
  if (config.frontendUrl && config.frontendUrl !== 'http://localhost:5173') return config.frontendUrl;
  if (process.env.NODE_ENV === 'production') return 'https://delivery.traseallo.com';
  return config.frontendUrl || 'http://localhost:5173';
}

/**
 * Get the backend API base URL (for serving uploaded files like logos).
 */
function getApiBaseUrl() {
  return process.env.BACKEND_URL || (process.env.NODE_ENV === 'production'
    ? 'https://delivery.traseallo.com'
    : `http://localhost:${config.port || 4001}`);
}

/**
 * Default Traseallo logo URL — hosted from backend uploads so it works
 * in all email clients regardless of frontend state.
 */
function getDefaultTraseAlloLogo() {
  return `${getApiBaseUrl()}/uploads/logos/email/traseallo-logo.png`;
}

/**
 * Get the Traseallo logo as a CID attachment for embedding in emails.
 * Returns { src, attachment } where:
 *   - src = 'cid:traseallo-logo' (use in <img src="...">)
 *   - attachment = Nodemailer attachment object to include in the email
 */
function getLogoCidAttachment() {
  // The approved colour logo of the email kit (assets/email), else the older upload
  let logoPath = kitImagePath('traseallo-logo');
  if (!logoPath || !fs.existsSync(logoPath)) logoPath = path.resolve(__dirname, '../../uploads/logos/email/traseallo-logo.png');
  const logoExists = fs.existsSync(logoPath);
  return {
    src: logoExists ? 'cid:traseallo-logo' : '',
    attachment: logoExists ? {
      filename: 'traseallo-logo.png',
      path: logoPath,
      cid: 'traseallo-logo',
      contentDisposition: 'inline',
    } : null,
  };
}

/**
 * Convert a stored logo path (e.g. /uploads/logos/xxx.png) to an
 * absolute URL that works inside email clients.
 */
function absoluteLogoUrl(rawUrl) {
  if (!rawUrl) return null;
  // Already absolute
  if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) return rawUrl;
  const base = getBaseUrl();
  // /uploads/logos/xxx.png  →  /api/file?path=logos/xxx.png
  if (rawUrl.startsWith('/uploads/')) {
    const relPath = rawUrl.replace(/^\/uploads\//, '');
    return `${base}/api/file?path=${encodeURIComponent(relPath)}`;
  }
  // Any other relative path — just prepend base
  return `${base}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
}

/**
 * A company's branding for the emails it sends (order updates, driver emails, reports):
 *   { kind: 'company', name, ownLogoUrl (its logo, or null), phone, email, tenantId,
 *     logoUrl (its logo, else Traseallo's: kept for older callers), isSystem (true when no logo) }
 * Without a tenant: trasealloBranding().
 */
async function getTenantBranding(tenantId) {
  const defaultLogo = getDefaultTraseAlloLogo();
  if (tenantId) {
    try {
      const rows = await query('SELECT * FROM tenants WHERE id = ?', [tenantId]);
      if (rows.length > 0) {
        let settings = {};
        try {
          settings = rows[0].settings
            ? (typeof rows[0].settings === 'string' ? JSON.parse(rows[0].settings) : rows[0].settings)
            : {};
        } catch (e) { /* ignore */ }
        const name = settings.company_name || rows[0].name || 'Traseallo';

        // Only use tenant logo if it's a non-empty string
        const rawLogo = rows[0].logo_url;
        const hasLogo = rawLogo && typeof rawLogo === 'string' && rawLogo.trim().length > 0;
        const ownLogoUrl = hasLogo ? (absoluteLogoUrl(rawLogo) || null) : null;
        const logoUrl = ownLogoUrl || defaultLogo;
        const isSystem = !ownLogoUrl;
        const phone = String(settings.company_phone || rows[0].phone || '').trim();

        return { kind: 'company', tenantId: Number(tenantId), name, ownLogoUrl, logoUrl, isSystem, phone, email: rows[0].email || '' };
      }
    } catch (e) { /* ignore */ }
  }
  return trasealloBranding();
}

/** Traseallo's own emails (account, billing, platform): the approved logo and the Traseallo footer. */
function trasealloBranding() {
  return { kind: 'traseallo', name: 'Traseallo', ownLogoUrl: null, logoUrl: getLogoCidAttachment().src, isSystem: true };
}

/**
 * The branded page every email uses (email kit, Figma page Emails 289:5). Two ways to call it,
 * both kept for the senders written before the redesign:
 *   buildEmailTemplate(branding, bodyHtml)             body with its own <h2> heading
 *   buildEmailTemplate({ branding, title, bodyHtml | body, subtitle, ctaText, ctaUrl,
 *                        copyLink, expiryNote, logoUrl, logoAlt, footerName, isSystem })
 * New options: brand ('traseallo' | 'company'), lang, preheader, footerLines (company emails),
 * reason and unsubscribeUrl (Traseallo footer). accentColor is no longer used: the kit is navy
 * and coral. A company branding (getTenantBranding) gives the company look; anything else,
 * Traseallo's.
 */
function buildEmailTemplate(opts, legacyBodyHtml) {
  // Legacy 2-arg call:  buildEmailTemplate(branding, htmlString)
  if (legacyBodyHtml !== undefined && typeof legacyBodyHtml === 'string') {
    return renderLayout({ branding: opts || {}, bodyHtml: legacyBodyHtml, legacy: true });
  }
  return renderLayout(opts || {});
}

/**
 * Send an email.
 *
 * @param {Object} opts
 * @param {string}  opts.to          – Recipient email
 * @param {string}  opts.subject     – Subject line
 * @param {string}  opts.html        – HTML body
 * @param {string}  [opts.text]      – Plain-text body (auto-strips HTML if omitted)
 * @param {number}  [opts.tenantId]  – Tenant ID for dynamic "From" name
 * @param {string}  [opts.fromName]  – Override "From" display name
 * @param {Array}   [opts.attachments] – Nodemailer attachment array
 * @param {string}  [opts.references] – Message-ID of the conversation (References / In-Reply-To headers)
 * @param {string}  [opts.category]  – 'product_news' only for release emails and announcements: skips
 *                                     addresses that unsubscribed and adds List-Unsubscribe headers.
 *                                     Never for account, billing or operations emails.
 * @returns {Promise<{success: boolean, messageId?: string, error?: string, skipped?: boolean}>}
 */
export async function sendEmail({ to, bcc, subject, html, text, tenantId, fromName, attachments, sender, replyTo, references, category }) {
  // Product news: one address per email, never to someone who unsubscribed
  let listHeaders;
  if (category === PRODUCT_NEWS) {
    if (typeof to !== 'string' || /[,;]/.test(to) || bcc) {
      return { success: false, error: 'Product news goes to one address per email' };
    }
    try {
      if (await isUnsubscribed(to)) {
        console.log(`📧 Not sent to ${to}: unsubscribed from product news`);
        return { success: false, skipped: true, error: 'unsubscribed' };
      }
    } catch (e) {
      // Without the list we can't honour an opt out, so nothing goes out
      console.error('❌ Unsubscribe list unreadable, product news not sent:', e.message);
      return { success: false, error: 'Unsubscribe list unavailable' };
    }
    listHeaders = listUnsubscribeHeaders(to);
  }

  const transport = getTransporter();
  if (!transport) {
    console.log(`📧 EMAIL (not configured — dev mode):\n   To: ${to}\n   Subject: ${subject}\n`);
    return { success: false, error: 'Email not configured (no SMTP credentials)' };
  }

  const displayName = fromName || await getFromName(tenantId);
  const mainFrom = config.smtp.from || config.smtp.user;
  // sender: 'support' → send from the support mailbox when it is configured
  const supportTransport = sender === 'support' ? getSupportTransporter() : null;
  const fromAddress = supportTransport ? config.supportSmtp.from : mainFrom;
  // Replies go to support on Traseallo's own emails: explicit replyTo → EMAIL_REPLY_TO → support
  // mailbox address. Tenant-branded emails (tenantId) are from the tenant, so they don't get
  // Traseallo's support address unless a caller asks for it explicitly.
  // Tenant-branded emails (order updates to recipients) reply to the company itself:
  // its "Reply to" setting, else its company email, so replies don't land in noreply@.
  let tenantReplyTo;
  if (!replyTo && tenantId && sender !== 'support') {
    const own = await getTenantEmailSettings(tenantId);
    tenantReplyTo = [own.email_reply_to, own.company_email].find(isPlainEmail);
  }
  const replyToAddress = replyTo
    || tenantReplyTo
    || (!tenantId && (config.smtp.replyTo || (sender === 'support' && config.supportSmtp?.from)))
    || undefined;

  // Attach the kit pictures (Traseallo logo, footer pin) the HTML refers to, once each; drop
  // inline pictures it doesn't use (a logo attached "just in case" shows up as a file)
  const given = (Array.isArray(attachments) ? attachments : []).filter(a => a && !(a.cid && html && !html.includes(`cid:${a.cid}`)));
  const allAttachments = [...given, ...kitAttachmentsFor(html, given)];

  const message = {
    from: `"${displayName}" <${fromAddress}>`,
    replyTo: replyToAddress,
    to,
    bcc: bcc || undefined,
    subject,
    html,
    text: text || htmlToText(html),
    attachments: allAttachments.length > 0 ? allAttachments : undefined,
    // One Message-ID per conversation (e.g. a support ticket), so mail clients keep its emails in one thread
    references: references || undefined,
    inReplyTo: references || undefined,
    headers: listHeaders,
  };

  try {
    const info = await (supportTransport || transport).sendMail(message);
    console.log(`✅ Email sent to ${to} from ${fromAddress} (messageId: ${info.messageId})`);
    return { success: true, messageId: info.messageId };
  } catch (err) {
    // Retry from the main mailbox only when the support mailbox definitely did not accept the
    // message (login refused or a 4xx/5xx reply) — after a dropped connection it may have been
    // delivered already, and retrying would send it twice
    if (supportTransport && (err.code === 'EAUTH' || err.responseCode >= 400)) {
      if (err.code === 'EAUTH') supportDisabled = true;
      // Support mailbox refused (e.g. wrong password) — don't lose the email, send it from the main one
      console.error(`❌ Support mailbox could not send to ${to} (${err.message}) — retrying from ${mainFrom}`);
      try {
        const info = await transport.sendMail({ ...message, from: `"${displayName}" <${mainFrom}>` });
        console.log(`✅ Email sent to ${to} from ${mainFrom} (messageId: ${info.messageId})`);
        return { success: true, messageId: info.messageId };
      } catch (err2) {
        console.error(`❌ Failed to send email to ${to}:`, err2.message);
        return { success: false, error: err2.message };
      }
    }
    console.error(`❌ Failed to send email to ${to}:`, err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Send a branded notification email. With a tenantId it goes out under that company (its logo,
 * name and "Sent by" footer); without one it is Traseallo's own email. Pass brand: 'traseallo'
 * for a Traseallo email about a tenant (account, billing). category: 'product_news' adds the
 * unsubscribe link and headers (announcements only).
 */
export async function sendNotificationEmail({ to, subject, title, body, ctaText, ctaUrl, tenantId, attachments, copyLink, expiryNote, sender, brand, lang, preheader, footerLines, category, fromName }) {
  const branding = brand === 'traseallo' || !tenantId ? trasealloBranding() : await getTenantBranding(tenantId);
  const news = category === PRODUCT_NEWS && typeof to === 'string';

  const html = buildEmailTemplate({
    branding,
    lang,
    preheader,
    title: title || subject,
    bodyHtml: body,
    ctaText,
    ctaUrl,
    copyLink,
    expiryNote,
    footerLines,
    unsubscribeUrl: news ? unsubscribeUrl(to, { lang }) : undefined,
  });

  // For a tenant, let sendEmail pick the name (Settings › Notifications "Sender name", else the company name)
  return sendEmail({
    to, subject, html, tenantId, sender, category,
    fromName: fromName || (branding.kind === 'traseallo' ? (tenantId ? 'Traseallo' : undefined) : undefined),
    attachments: Array.isArray(attachments) && attachments.length ? attachments : undefined,
  });
}

/** Order update email: built by the email kit (email-templates.js), same arguments as before. */
export { buildOrderStatusEmail };

export { buildEmailTemplate, getTenantBranding, trasealloBranding, getFromName, getDefaultTraseAlloLogo, getLogoCidAttachment };
export default { sendEmail, sendNotificationEmail, buildOrderStatusEmail, buildEmailTemplate, getTenantBranding, trasealloBranding, getDefaultTraseAlloLogo, getLogoCidAttachment };
