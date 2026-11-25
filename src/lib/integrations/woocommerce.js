/**
 * integrations/woocommerce.js: a WooCommerce store through its REST API v3 with a Read/Write key and secret the store makes
 * in WooCommerce › Settings › Advanced › REST API (I-D3). HTTPS only. Reads orders, adds notes, marks Completed.
 *
 * Some hosts drop the Authorization header: when the store refuses basic auth, the key goes as query parameters (which
 * WooCommerce accepts over HTTPS).
 */
import { storeFetch, StoreError, money } from './http.js';

/** 'shop.example.com', 'https://shop.example.com/', 'https://example.com/store/wp-admin' → 'https://shop.example.com' (or with the
 *  sub folder); null when not an https address */
export function normalizeShop(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname)) return null;
  let path = u.pathname.replace(/\/(wp-admin|wp-json|shop|checkout|cart)(\/.*)?$/i, '').replace(/\/+$/, '');
  if (u.port && u.port !== '443') return null;
  return `https://${u.hostname.toLowerCase()}${path}`;
}

const auth = (key, secret) => `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`;

async function wc({ shop, key, secret }, method, path, body = null) {
  const url = `${shop}/wp-json/wc/v3${path}`;
  try {
    return await storeFetch(url, { method, body, headers: { Authorization: auth(key, secret) } });
  } catch (e) {
    if (e.code !== 'AUTH') throw e;
    const sep = path.includes('?') ? '&' : '?';
    return storeFetch(`${shop}/wp-json/wc/v3${path}${sep}consumer_key=${encodeURIComponent(key)}&consumer_secret=${encodeURIComponent(secret)}`, { method, body });
  }
}

/** Checks the key: { name, currency } */
export async function verify(creds) {
  let name = null;
  try {
    const { data } = await storeFetch(`${creds.shop}/wp-json/`);
    name = data?.name || null;
  } catch (e) {
    if (e.code === 'NETWORK' || e.code === 'NOT_FOUND') throw new StoreError(e.code, e.code === 'NOT_FOUND' ? 'No WordPress site at this address' : e.message);
  }
  const { data } = await wc(creds, 'GET', '/orders?per_page=1');
  if (!Array.isArray(data)) throw new StoreError('BAD_ANSWER', 'WooCommerce did not send orders (is WooCommerce installed?)');
  let currency = null;
  try {
    const r = await wc(creds, 'GET', '/settings/general/woocommerce_currency');
    currency = r.data?.value || null;
  } catch { /* the key may not read settings: fine */ }
  return { name: name || new URL(creds.shop).hostname, currency };
}

/** Orders changed since `since` (ISO, UTC) in these statuses, oldest change first */
export async function fetchChanged(creds, since, statuses = ['processing'], max = 100) {
  const out = [];
  const want = [...new Set([...statuses, 'cancelled'])].join(',');
  for (let page = 1; out.length < max && page <= 10; page++) {
    const { data, headers } = await wc(creds, 'GET',
      `/orders?status=${encodeURIComponent(want)}&modified_after=${encodeURIComponent(since)}&dates_are_gmt=true&orderby=modified&order=asc&per_page=50&page=${page}`);
    if (!Array.isArray(data)) throw new StoreError('BAD_ANSWER', 'WooCommerce did not send orders');
    out.push(...data);
    const pages = Number(headers.get('x-wp-totalpages')) || 1;
    if (page >= pages || !data.length) break;
  }
  return out.slice(0, max);
}

const iso = (gmt) => (gmt ? `${String(gmt).replace(' ', 'T').replace(/Z?$/, 'Z')}` : null);

/** One WooCommerce order in the words of the engine */
export function toStoreOrder(o, statuses = ['processing']) {
  const s = o.shipping && (o.shipping.address_1 || o.shipping.city) ? o.shipping : (o.billing || {});
  const b = o.billing || {};
  const name = [s.first_name, s.last_name].filter(Boolean).join(' ').trim() || [b.first_name, b.last_name].filter(Boolean).join(' ').trim();
  const cod = String(o.payment_method || '').toLowerCase() === 'cod' && !o.date_paid;
  const items = (o.line_items || []).map((li) => ({ name: String(li.name || '').slice(0, 190), quantity: Number(li.quantity) || 1, sku: li.sku || null }));
  return {
    externalId: String(o.id),
    number: `#${o.number || o.id}`,
    createdAt: iso(o.date_created_gmt) || o.date_created,
    updatedAt: iso(o.date_modified_gmt) || o.date_modified,
    cancelled: o.status === 'cancelled',
    open: statuses.includes(o.status),
    unfulfilled: statuses.includes(o.status),
    recipient: {
      name: name || 'Customer',
      phone: s.phone || b.phone || '',
      address: [s.company, s.address_1, s.address_2].filter(Boolean).join(', '),
      area: s.city || '',
      region: s.state || '',
      country: s.country || '',
      zip: s.postcode || '',
      lat: null,
      lng: null,
    },
    email: b.email || null,
    note: o.customer_note || '',
    cod,
    codAmount: cod ? money(o.total) : 0,
    currency: o.currency || null,
    weightKg: null,
    items,
  };
}

export async function addNote(creds, id, note, customerNote = false) {
  await wc(creds, 'POST', `/orders/${encodeURIComponent(id)}/notes`, { note, customer_note: !!customerNote });
  return true;
}

export async function setStatus(creds, id, status) {
  await wc(creds, 'PUT', `/orders/${encodeURIComponent(id)}`, { status });
  return true;
}

export const woocommerce = { normalizeShop, verify, fetchChanged, toStoreOrder, addNote, setStatus };
