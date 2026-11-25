/**
 * One click unsubscribe for product news (release emails, announcements). Never for account,
 * billing or operations emails: those always go out.
 *
 *  - The link carries a signed, opaque token: the address and the list, encrypted and
 *    authenticated (AES 256 GCM), so the address never shows in the URL and nobody can make a
 *    token for someone else. The same address always gets the same token, so the List-Unsubscribe
 *    header and the footer link match.
 *  - The choice is stored in email_unsubscribes (created on first use). Undo deletes the row.
 *  - sendEmail({ category: 'product_news' }) skips stored addresses and adds the List-Unsubscribe
 *    and List-Unsubscribe-Post headers (RFC 8058: Gmail and Yahoo unsubscribe with one POST).
 *
 * Key: EMAIL_UNSUBSCRIBE_SECRET when set, else derived from JWT_SECRET (never the JWT key itself).
 */
import crypto from 'crypto';
import { config } from '../config.js';
import { query } from './database.js';

export const PRODUCT_NEWS = 'product_news';
const CATEGORIES = new Set([PRODUCT_NEWS]);

const secret = () => process.env.EMAIL_UNSUBSCRIBE_SECRET || config.jwt?.secret || '';
const subkey = (name) => crypto.createHash('sha256').update(`traseallo-email-unsubscribe:${name}:${secret()}`).digest();

const cleanEmail = (e) => String(e || '').trim().toLowerCase();
const isPlainEmail = (v) => /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v) && v.length <= 254;

/** The token for one address on one list (same input, same token). */
export function unsubscribeToken(email, category = PRODUCT_NEWS) {
  const payload = Buffer.from(`${category}|${cleanEmail(email)}`, 'utf8');
  const iv = crypto.createHmac('sha256', subkey('iv')).update(payload).digest().subarray(0, 12);
  const c = crypto.createCipheriv('aes-256-gcm', subkey('enc'), iv);
  const ct = Buffer.concat([c.update(payload), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64url');
}

/** { email, category } from a token, or null when it was changed or made with another key. */
export function readUnsubscribeToken(token) {
  try {
    const buf = Buffer.from(String(token || ''), 'base64url');
    if (buf.length < 12 + 16 + 3 || buf.length > 600) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(buf.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', subkey('enc'), iv);
    d.setAuthTag(tag);
    const text = Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8');
    const i = text.indexOf('|');
    const category = text.slice(0, i);
    const email = text.slice(i + 1);
    if (i < 1 || !CATEGORIES.has(category) || !isPlainEmail(email)) return null;
    return { email, category };
  } catch {
    return null;
  }
}

/** Where the backend answers on the web (nginx sends /api on the dashboard host to it). */
export function publicBaseUrl() {
  const u = config.frontendUrl || '';
  if (/^https?:\/\//.test(u) && !/localhost/.test(u)) return u.replace(/\/$/, '');
  if (process.env.NODE_ENV === 'production') return 'https://dispatch.traseallo.com';
  return (u || `http://localhost:${config.port || 4001}`).replace(/\/$/, '');
}

/** The unsubscribe link for an address (footer link and List-Unsubscribe header). */
export function unsubscribeUrl(email, { category = PRODUCT_NEWS, lang } = {}) {
  const l = lang && /^[a-z]{2}$/.test(lang) && lang !== 'en' ? `&l=${lang}` : '';
  return `${publicBaseUrl()}/api/public/email/unsubscribe?t=${unsubscribeToken(email, category)}${l}`;
}

/** Headers for a product news email (never call this for account or billing emails). */
export function listUnsubscribeHeaders(email, category = PRODUCT_NEWS) {
  if (!CATEGORIES.has(category)) return {};
  return {
    'List-Unsubscribe': `<${unsubscribeUrl(email, { category })}>, <mailto:support@traseallo.com?subject=${encodeURIComponent('Unsubscribe from product news')}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = query(`
      CREATE TABLE IF NOT EXISTS email_unsubscribes (
        email VARCHAR(254) NOT NULL,
        category VARCHAR(32) NOT NULL,
        source VARCHAR(16) NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (email, category)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `).catch((err) => { tableReady = null; throw err; });
  }
  return tableReady;
}

export async function isUnsubscribed(email, category = PRODUCT_NEWS) {
  await ensureTable();
  const rows = await query('SELECT 1 FROM email_unsubscribes WHERE email = ? AND category = ? LIMIT 1', [cleanEmail(email), category]);
  return !!rows?.length;
}

/** Records (on = true) or removes (on = false, the Undo button) an opt out. */
export async function setUnsubscribed(email, category = PRODUCT_NEWS, on = true, source = 'link') {
  await ensureTable();
  const e = cleanEmail(email);
  if (!isPlainEmail(e) || !CATEGORIES.has(category)) return false;
  if (on) {
    await query(
      'INSERT INTO email_unsubscribes (email, category, source) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE email = email',
      [e, category, String(source || '').slice(0, 16) || null]
    );
  } else {
    await query('DELETE FROM email_unsubscribes WHERE email = ? AND category = ?', [e, category]);
  }
  return true;
}
