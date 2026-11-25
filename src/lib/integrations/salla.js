/**
 * integrations/salla.js: Salla stores through the Traseallo shipping app in the Salla App Store (release I5,
 * docs/integrations-2026-11/SALLA.md). Unlike Shopify and WooCommerce, Salla pushes: the store installs our app, Salla
 * sends the store's tokens (app.store.authorize, Easy Mode) and every shipment the merchant makes with us
 * (shipment.creating). This file talks to Salla; salla-events.js handles what Salla sends.
 *
 *   tokens       per Salla store in salla_installs (encrypted): access 14 days, refresh single use (one refresh at a time)
 *   shipments    PUT /shipments/{id}: our order number as the shipment number, the tracking link, then every status
 *
 * Settings (server .env, never in git): SALLA_CLIENT_ID, SALLA_CLIENT_SECRET, SALLA_WEBHOOK_SECRET, SALLA_APP_ID, and
 * SALLA_ENABLED ('all', or company ids "66,71": who sees Salla in Integrations while the app waits for Salla's review).
 * Tests: INTEGRATIONS_TEST_BASE sends every Salla call (API and accounts) to the mock.
 */
import crypto from 'node:crypto';
import { query, execute } from '../database.js';
import { encryptSecret, decryptSecret } from '../secrets.js';
import { storeFetch, storeUrl, StoreError, money } from './http.js';
import { jsonOf } from './schema.js';

export const SALLA_API = 'https://api.salla.dev/admin/v2';
const TOKEN_URL = 'https://accounts.salla.sa/oauth2/token';
const USER_INFO = 'https://accounts.salla.sa/oauth2/user/info';

export const sallaConfig = () => ({
  clientId: process.env.SALLA_CLIENT_ID || '',
  clientSecret: process.env.SALLA_CLIENT_SECRET || '',
  webhookSecret: process.env.SALLA_WEBHOOK_SECRET || '',
  appId: String(process.env.SALLA_APP_ID || ''),
  enabled: String(process.env.SALLA_ENABLED || '').trim(),
});

/** Salla shows in Integrations for this company: the keys are set and SALLA_ENABLED names it (or 'all') */
export function sallaEnabledFor(tenantId) {
  const c = sallaConfig();
  if (!c.clientId || !c.clientSecret || !c.webhookSecret || !c.enabled) return false;
  if (c.enabled === 'all') return true;
  return c.enabled.split(',').map((s) => Number(s.trim())).includes(Number(tenantId));
}

/** X-Salla-Signature: HMAC SHA256 (hex) of the raw body with the webhook secret, compared in constant time */
export function signatureOk(raw, header) {
  const secret = sallaConfig().webhookSecret;
  const got = String(header || '').trim().toLowerCase();
  if (!secret || !/^[a-f0-9]{64}$/.test(got)) return false;
  const want = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
}

/* ── Link codes ──────────────────────────────────────────────────────── */

// No 0/O, 1/I/L: read out loud or typed from a WhatsApp message without mistakes
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function newLinkCode() {
  const pick = (n) => Array.from(crypto.randomBytes(n), (b) => ALPHABET[b % ALPHABET.length]).join('');
  return `TRS-${pick(4)}-${pick(4)}`;
}
/** ' trs xk7m 9pqa ' → 'TRS-XK7M-9PQA'; null when it cannot be one of ours */
export function normalizeLinkCode(input) {
  const s = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const m = s.match(/^TRS([A-Z0-9]{4})([A-Z0-9]{4})$/);
  return m ? `TRS-${m[1]}-${m[2]}` : null;
}

/* ── Tokens ──────────────────────────────────────────────────────────── */

/** expires from Salla: a unix time in seconds (app.store.authorize) or seconds from now (expires_in) */
function expiresAt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return Date.now() + 13 * 24 * 3600 * 1000;
  if (n > 1e12) return n;
  if (n > 1e9) return n * 1000;
  return Date.now() + n * 1000;
}

export async function installOf(merchantId) {
  const [row] = await query('SELECT * FROM salla_installs WHERE merchant_id = ?', [merchantId]);
  return row || null;
}

export function tokensOf(install) {
  return jsonOf(decryptSecret(install?.credentials || ''), null);
}

export async function saveTokens(merchantId, data) {
  const t = {
    access_token: String(data.access_token || ''),
    refresh_token: String(data.refresh_token || ''),
    expires_at: expiresAt(data.expires ?? data.expires_in),
    scope: String(data.scope || '').slice(0, 1000),
  };
  if (!t.access_token) throw new StoreError('BAD_ANSWER', 'Salla sent no access token');
  await execute(
    `INSERT INTO salla_installs (merchant_id, credentials, state, installed_at) VALUES (?, ?, 'installed', NOW())
     ON DUPLICATE KEY UPDATE credentials = VALUES(credentials), state = 'installed', uninstalled_at = NULL,
       installed_at = IF(state = 'uninstalled' OR installed_at IS NULL, NOW(), installed_at)`,
    [merchantId, encryptSecret(JSON.stringify(t))]);
  return t;
}

// One refresh per store at a time: Salla's refresh token works once
const refreshing = new Map();
async function refreshTokens(merchantId) {
  if (refreshing.has(merchantId)) return refreshing.get(merchantId);
  const p = (async () => {
    const install = await installOf(merchantId);
    const t = tokensOf(install);
    if (!t?.refresh_token) throw new StoreError('AUTH', 'Salla gave no refresh token. Install the app again in the store');
    const c = sallaConfig();
    let res;
    try {
      res = await fetch(storeUrl(TOKEN_URL), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: c.clientId, client_secret: c.clientSecret }).toString(),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      throw new StoreError('NETWORK', `Salla could not be reached (${e.cause?.code || e.message})`);
    }
    const data = await res.json().catch(() => null);
    if (res.status === 400 || res.status === 401) throw new StoreError('AUTH', 'Salla refused to renew the access. Install the app again in the store');
    if (!res.ok || !data?.access_token) throw new StoreError('STORE', `Salla could not renew the access (${res.status})`, res.status);
    return saveTokens(merchantId, data);
  })().finally(() => refreshing.delete(merchantId));
  refreshing.set(merchantId, p);
  return p;
}

/** A working access token for this store, renewed when it has less than 2 days left */
export async function accessToken(merchantId, { force = false } = {}) {
  const install = await installOf(merchantId);
  if (!install || install.state === 'uninstalled') throw new StoreError('AUTH', 'The Traseallo app is not installed in this Salla store');
  const t = tokensOf(install);
  if (!t?.access_token) throw new StoreError('AUTH', 'Salla has not sent the access for this store yet');
  if (force || t.expires_at - Date.now() < 2 * 24 * 3600 * 1000) return (await refreshTokens(merchantId)).access_token;
  return t.access_token;
}

/** One call to the Salla admin API; a refused token is renewed once */
export async function salla(merchantId, method, path, body = null) {
  const call = async (token) => storeFetch(`${SALLA_API}${path}`, { method, body, headers: { Authorization: `Bearer ${token}` } });
  try {
    return await call(await accessToken(merchantId));
  } catch (e) {
    if (e.code !== 'AUTH') throw e;
    return call(await accessToken(merchantId, { force: true }));
  }
}

/** The store's name and address (best effort; the store page shows the store id without it) */
export async function storeInfo(merchantId) {
  const token = await accessToken(merchantId);
  const { data } = await storeFetch(USER_INFO, { headers: { Authorization: `Bearer ${token}` } });
  const m = data?.data?.merchant || data?.merchant || {};
  const name = String(m.name || m.username || '').slice(0, 190) || null;
  const domain = String(m.domain || '').slice(0, 255) || null;
  await execute('UPDATE salla_installs SET store_name = COALESCE(?, store_name), store_domain = COALESCE(?, store_domain) WHERE merchant_id = ?',
    [name, domain, merchantId]);
  return { name, domain };
}

/* ── Shipments ───────────────────────────────────────────────────────── */

const phoneOf = (v) => {
  const s = String(v || '').trim();
  if (!s) return '';
  if (s.startsWith('+') || s.startsWith('00')) return s;
  const d = s.replace(/\D/g, '');
  // Salla sends 966501806978: the country code without the plus
  return d.length >= 11 ? `+${d}` : s;
};
const kg = (w) => {
  const v = Number(w?.value);
  if (!Number.isFinite(v) || v <= 0) return null;
  const u = String(w?.units || w?.unit || 'kg').toLowerCase();
  return Math.round((u.startsWith('g') ? v / 1000 : u.startsWith('lb') ? v * 0.4536 : v) * 1000) / 1000;
};
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 ? n : null;
};
function placeOf(p = {}) {
  const district = p.district || p.block || '';
  return {
    name: String(p.name || '').trim(),
    phone: phoneOf(p.phone || p.mobile),
    address: [p.address_line || p.address || p.street, p.street_number, p.block && p.block !== district ? p.block : null, district]
      .map((x) => String(x || '').trim()).filter(Boolean).join(', '),
    area: String(district || p.city || '').trim(),
    region: String(p.city || '').trim(),
    country: String(p.country_code || p.country || '').trim(),
    zip: String(p.postal_code || '').trim(),
    lat: num(p.latitude ?? p.lat),
    lng: num(p.longitude ?? p.lng),
  };
}

/** One Salla shipment (shipment.creating) in the words of the engine. A return swaps the two sides: ship_from is the
 *  customer, ship_to the store. */
export function toStoreOrder(sh) {
  const isReturn = String(sh.type || '').toLowerCase() === 'return';
  const to = placeOf(sh.ship_to || {});
  const from = placeOf(sh.ship_from || {});
  const codAmount = money(sh.cash_on_delivery?.amount);
  const cod = !isReturn && codAmount > 0 && String(sh.payment_method || 'cod').toLowerCase() === 'cod';
  const items = (sh.packages || []).map((p) => ({ name: String(p.name || 'Item').slice(0, 190), quantity: Number(p.quantity) || 1, sku: p.sku || null }));
  const ref = sh.order_reference_id || sh.reference_id || sh.order_id || sh.id;
  return {
    externalId: String(sh.id),
    number: `#${ref}`,
    createdAt: null,
    updatedAt: null,
    cancelled: String(sh.status?.slug || sh.status || '').toLowerCase() === 'cancelled',
    open: true,
    unfulfilled: true,
    isReturn,
    recipient: { ...to, name: to.name || 'Customer' },
    sender: isReturn ? from : null,
    email: sh.ship_to?.email || null,
    note: String(sh.remarks || '').slice(0, 500),
    cod,
    codAmount: cod ? codAmount : 0,
    currency: sh.cash_on_delivery?.currency || sh.total?.currency || null,
    weightKg: kg(sh.total_weight),
    items,
    storeOrderId: sh.order_id ? String(sh.order_id) : null,
  };
}

/** Our status → Salla's shipment status (forward only: Salla refuses created or in_progress after shipped) */
export const SALLA_STATUS = {
  assigned: 'in_progress', accepted: 'in_progress', pickup_assigned: 'in_progress', delivery_assigned: 'in_progress',
  picked_up: 'shipped', in_transit: 'in_transit', out_for_delivery: 'delivering', delivered: 'delivered',
  failed: 'unable_to_deliver', returned: 'return_to_origin', cancelled: 'cancelled',
};
const RANK = { created: 0, in_progress: 1, shipped: 2, in_transit: 3, delivering: 4, unable_to_deliver: 5, delivered: 6, return_to_origin: 6, cancelled: 7 };

export async function updateShipment(merchantId, shipmentId, body) {
  const { data } = await salla(merchantId, 'PUT', `/shipments/${encodeURIComponent(shipmentId)}`, body);
  if (data && data.success === false) throw new StoreError('STORE', String(data.error?.message || 'Salla refused the update').slice(0, 300));
  return data?.data || null;
}

/** Whether a status may follow the last one sent (unable_to_deliver can still end delivered or returned) */
export function sallaMayFollow(last, next) {
  if (!last) return true;
  if (last === next || last === 'cancelled' || last === 'delivered') return false;
  if (next === 'cancelled') return true;
  return (RANK[next] ?? 0) > (RANK[last] ?? 0) || (last === 'unable_to_deliver' && ['delivering', 'delivered', 'return_to_origin'].includes(next));
}
