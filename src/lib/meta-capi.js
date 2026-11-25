/**
 * Meta Conversions API — server-side copies of the conversion events the Meta Pixel
 * sends from the browser, for visitors whose browser blocks the pixel (iOS, Safari ITP,
 * ad blockers).
 *
 * Dataset 1115231924173492 ("trasealla-pixel") is the one pixel on traseallo.com and
 * dispatch.traseallo.com. The browser fires the same event with the same event_id
 * (fbq(..., { eventID })), and Meta keeps one of the two, so each conversion counts once:
 *   CompleteRegistration — POST /api/public/signup (dashboard src/pages/SignupPage.jsx)
 *   Lead                 — POST /api/public/contact (landing Contact.tsx / ContactClient.tsx)
 *
 * Off until META_CAPI_TOKEN is set in the backend .env (Events Manager → the dataset →
 * Settings → Conversions API → Generate access token). META_CAPI_TEST_CODE (from the
 * Test Events tab) sends the events to Test Events only — remove it after testing.
 * Sending never blocks or fails the request that triggered it.
 *
 * Every event follows the visitor's cookie choice: no advertising consent, no event. Browser
 * requests carry it in the tr_consent cookie (readConsent); the landing page's server action
 * passes it as meta.consent; later events use the choice kept in lib/ad-attribution.js.
 */
import crypto from 'crypto';
import net from 'net';

const PIXEL_ID = process.env.META_PIXEL_ID || '1115231924173492';
const GRAPH_VERSION = 'v24.0';

// Pages the events may name as their source; anything else is dropped
const SOURCE_ORIGINS = ['https://traseallo.com/', 'https://www.traseallo.com/', 'https://dispatch.traseallo.com/', 'https://traseallo.es/'];

const sha256 = v => crypto.createHash('sha256').update(v, 'utf8').digest('hex');

/** SHA-256 of the trimmed, lower-cased email (Meta's normalisation), or undefined. */
export function hashEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return e ? sha256(e) : undefined;
}

/** SHA-256 of the number as digits only, country code included (+971 50… → 97150…). */
export function hashPhone(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  return d.length >= 7 && d.length <= 15 ? sha256(d) : undefined;
}

const hashName = n => {
  const v = String(n || '').trim().toLowerCase();
  return v ? sha256(v) : undefined;
};

/** First and last name hashes from a full name ("Sara Al Mansoori" → sara / mansoori). */
export function hashFullName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  return { fn: hashName(parts[0]), ln: parts.length > 1 ? hashName(parts[parts.length - 1]) : undefined };
}

const cleanIp = ip => {
  const v = String(ip || '').trim().replace(/^::ffff:/, '');
  return net.isIP(v) ? v : undefined;
};

/** The visitor's IP and user agent for a request that comes straight from the browser
 *  (Cloudflare → nginx → here). */
export function browserRequestInfo(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0];
  return {
    ip: cleanIp(req.headers['cf-connecting-ip']) || cleanIp(forwarded) || cleanIp(req.socket?.remoteAddress),
    ua: String(req.headers['user-agent'] || '').slice(0, 512) || undefined,
  };
}

/**
 * The visitor's cookie choice, { analytics, ads }, or null while they haven't made one. The banners
 * keep it in tr_consent (landing lib/consent.ts, dashboard src/components/CookieConsent.jsx), set
 * for .traseallo.com, so it comes with every request from the signup pages and the dashboard.
 */
export function readConsent(req) {
  try {
    const choice = JSON.parse(req.cookies?.tr_consent);
    return { analytics: choice.a === 1, ads: choice.m === 1 };
  } catch {
    return null;
  }
}

/**
 * The browser's half of the match, as the pages send it in the request body's `meta`:
 * { event_id, fbp, fbc, page_url, client_ip?, client_ua? }. Malformed values are dropped.
 * client_ip / client_ua are only sent by the landing page's server action, which posts
 * on the visitor's behalf; they are match hints for Meta and nothing else.
 */
export function readMetaFields(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const str = (v, max) => (typeof v === 'string' && v.length <= max ? v : undefined);
  const eventId = str(m.event_id, 64);
  const fbp = str(m.fbp, 200);
  const fbc = str(m.fbc, 500);
  const pageUrl = str(m.page_url, 1000);
  return {
    eventId: eventId && /^[A-Za-z0-9_-]{8,64}$/.test(eventId) ? eventId : undefined,
    fbp: fbp && /^fb\.\d\.\d+\.\d+$/.test(fbp) ? fbp : undefined,
    fbc: fbc && /^fb\.\d\.\d+\.\S+$/.test(fbc) ? fbc : undefined,
    pageUrl: pageUrl && SOURCE_ORIGINS.some(o => pageUrl.startsWith(o)) ? pageUrl : undefined,
    ip: cleanIp(m.client_ip),
    ua: str(m.client_ua, 512),
  };
}

/**
 * Send one website event. `user` holds raw values (hashed here): email (string or array),
 * phone (string or array), fullName, plus fbp / fbc / ip / ua as received.
 * Resolves to true when Meta accepted it; never throws.
 */
export async function sendMetaEvent({ eventName, eventId, sourceUrl, user = {}, customData }) {
  const token = process.env.META_CAPI_TOKEN;
  if (!token) return false;

  const list = (v, fn) => [...new Set((Array.isArray(v) ? v : [v]).map(fn).filter(Boolean))];
  const em = list(user.email, hashEmail);
  const ph = list(user.phone, hashPhone);
  const { fn, ln } = hashFullName(user.fullName);
  const userData = {
    ...(em.length && { em }),
    ...(ph.length && { ph }),
    ...(fn && { fn }),
    ...(ln && { ln }),
    ...(user.fbp && { fbp: user.fbp }),
    ...(user.fbc && { fbc: user.fbc }),
    ...(user.ip && { client_ip_address: user.ip }),
    ...(user.ua && { client_user_agent: user.ua }),
  };

  const body = {
    data: [{
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: eventId || `${eventName.slice(0, 3).toLowerCase()}_${crypto.randomUUID()}`,
      action_source: 'website',
      ...(sourceUrl && { event_source_url: sourceUrl }),
      user_data: userData,
      ...(customData && { custom_data: customData }),
    }],
    ...(process.env.META_CAPI_TEST_CODE && { test_event_code: process.env.META_CAPI_TEST_CODE }),
  };

  try {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return true;
    const err = await res.json().catch(() => null);
    console.error(`[Meta CAPI] ${eventName} rejected (${res.status}):`, err?.error?.message || 'no details');
  } catch (err) {
    console.error(`[Meta CAPI] ${eventName} not sent:`, err.message);
  }
  return false;
}
