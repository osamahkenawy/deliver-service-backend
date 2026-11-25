/**
 * integrations/sheets.js: Google Sheets (release I2, docs/integrations-2026-11/PLAN.md I-D17 to I-D20).
 *
 * The company shares its sheet with Traseallo's Google service address as Editor and pastes the link. Every 2 minutes the
 * engine reads the rows; a new row becomes an order (the API's own rules), and Traseallo writes the order number, its status
 * and the tracking link into three columns at the end ("Traseallo order", "Traseallo status", "Tracking link").
 *
 * Access: a Google Cloud service account (JSON key file at GOOGLE_SHEETS_SA_FILE on the server, never in git). Its token comes
 * from a JWT signed with the key (no user sign in, no Google app review). Tests: INTEGRATIONS_TEST_BASE sends the token call
 * and every Sheets call to the mock.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { storeFetch, storeUrl, StoreError, money } from './http.js';

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
export const OUR_HEADERS = ['Traseallo order', 'Traseallo status', 'Tracking link'];
export const MAX_ROWS = 5000;

let keyCache = null;
/** The service account (client_email, private_key) or null when not set up */
export function serviceAccount() {
  const file = process.env.GOOGLE_SHEETS_SA_FILE;
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (keyCache && keyCache.mtime === st.mtimeMs) return keyCache.sa;
    const sa = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!sa.client_email || !sa.private_key) return null;
    keyCache = { mtime: st.mtimeMs, sa: { client_email: sa.client_email, private_key: sa.private_key } };
    return keyCache.sa;
  } catch {
    return null;
  }
}
export const sheetsEnabled = () => !!serviceAccount();
export const sheetsEmail = () => serviceAccount()?.client_email || null;

const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

let token = null;
let tokenPromise = null;
async function accessToken() {
  if (token && token.exp - Date.now() > 60 * 1000) return token.value;
  if (tokenPromise) return tokenPromise;
  tokenPromise = (async () => {
    const sa = serviceAccount();
    if (!sa) throw new StoreError('NOT_AVAILABLE', 'Google Sheets is not set up on this server');
    const now = Math.floor(Date.now() / 1000);
    const head = b64url({ alg: 'RS256', typ: 'JWT' });
    const claims = b64url({ iss: sa.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 });
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${claims}`), sa.private_key).toString('base64url');
    let res;
    try {
      res = await fetch(storeUrl(TOKEN_URL), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${sig}` }).toString(),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      throw new StoreError('NETWORK', `Google could not be reached (${e.cause?.code || e.message})`);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.access_token) throw new StoreError('STORE', `Google refused Traseallo's access (${res.status})`, res.status);
    token = { value: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
    return token.value;
  })().finally(() => { tokenPromise = null; });
  return tokenPromise;
}

async function gapi(method, path, body = null) {
  const tok = await accessToken();
  try {
    return (await storeFetch(`${SHEETS}${path}`, { method, body, headers: { Authorization: `Bearer ${tok}` } })).data;
  } catch (e) {
    // A Viewer share reads but cannot write; a sheet not shared at all answers 403 too, with Google's own words
    if (e.code === 'FORBIDDEN') throw new StoreError('NOT_SHARED', 'Traseallo cannot open or edit this sheet. Share it with Traseallo as Editor', 403);
    if (e.code === 'NOT_FOUND') throw new StoreError('NOT_FOUND', 'No sheet at this link', 404);
    if (e.code === 'AUTH') { token = null; throw e; }
    throw e;
  }
}

/** 'https://docs.google.com/spreadsheets/d/<id>/edit#gid=123' → { id, gid }; null when it is not a sheet link */
export function parseSheetLink(input) {
  const s = String(input || '').trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/) || s.match(/^([a-zA-Z0-9_-]{30,})$/);
  if (!m) return null;
  const g = s.match(/[#?&]gid=(\d+)/);
  return { id: m[1], gid: g ? Number(g[1]) : null };
}
export const sheetLink = (id, gid) => `https://docs.google.com/spreadsheets/d/${id}/edit${gid != null ? `#gid=${gid}` : ''}`;

/** The spreadsheet's name and its tabs */
export async function sheetInfo(id) {
  const data = await gapi('GET', `/${encodeURIComponent(id)}?fields=${encodeURIComponent('properties.title,sheets.properties(sheetId,title,index)')}`);
  const tabs = (data?.sheets || []).map((x) => ({ id: x.properties?.sheetId, title: x.properties?.title })).filter((x) => x.title);
  if (!tabs.length) throw new StoreError('BAD_ANSWER', 'This sheet has no tabs');
  return { title: String(data?.properties?.title || 'Sheet').slice(0, 150), tabs };
}

const quoteTab = (title) => `'${String(title).replace(/'/g, "''")}'`;
export function colLetter(i) {
  let n = i + 1; let out = '';
  while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
  return out;
}

/** The tab's rows as text: { headers, rows: [{ n (sheet row number), cells: [] }] } */
export async function readTab(id, tab) {
  const range = `${quoteTab(tab)}!A1:${colLetter(77)}${MAX_ROWS + 1}`;
  const data = await gapi('GET', `/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`);
  const values = Array.isArray(data?.values) ? data.values : [];
  const headers = (values[0] || []).map((h) => String(h ?? '').trim());
  const rows = values.slice(1).map((cells, i) => ({ n: i + 2, cells: cells.map((c) => String(c ?? '').trim()) }))
    .filter((r) => r.cells.some(Boolean));
  return { headers, rows };
}

/** Our 3 columns: where they are, adding them after the last header when missing (needs Editor) */
export async function ensureOurColumns(id, tab, headers) {
  const at = OUR_HEADERS.map((h) => headers.findIndex((x) => x.toLowerCase() === h.toLowerCase()));
  if (at.every((i) => i >= 0)) return { order: at[0], status: at[1], link: at[2], headers };
  let next = headers.length;
  while (next > 0 && !headers[next - 1]) next -= 1;
  const cols = at.map((i) => (i >= 0 ? i : next++));
  const data = cols.map((c, k) => ({ range: `${quoteTab(tab)}!${colLetter(c)}1`, values: [[OUR_HEADERS[k]]] }));
  await gapi('POST', `/${encodeURIComponent(id)}/values:batchUpdate`, { valueInputOption: 'RAW', data });
  const h = [...headers];
  cols.forEach((c, k) => { h[c] = OUR_HEADERS[k]; });
  return { order: cols[0], status: cols[1], link: cols[2], headers: h };
}

/** Writes one row's order number, status words and link (any of them may be undefined: left as is) */
export async function writeBack(id, tab, cols, rowNumber, { order, status, link }) {
  const data = [];
  if (order !== undefined) data.push({ range: `${quoteTab(tab)}!${colLetter(cols.order)}${rowNumber}`, values: [[order]] });
  if (status !== undefined) data.push({ range: `${quoteTab(tab)}!${colLetter(cols.status)}${rowNumber}`, values: [[status]] });
  if (link !== undefined) data.push({ range: `${quoteTab(tab)}!${colLetter(cols.link)}${rowNumber}`, values: [[link]] });
  if (!data.length) return;
  await gapi('POST', `/${encodeURIComponent(id)}/values:batchUpdate`, { valueInputOption: 'RAW', data });
}

/* ── A row in the words of the engine ─────────────────────────────────── */

// The fields a sheet can fill (the same keys as Upload orders, dashboard UploadOrdersWindow ORDER_FIELDS)
export const SHEET_FIELDS = ['reference', 'recipient_name', 'recipient_phone', 'recipient_address', 'recipient_area', 'recipient_emirate',
  'recipient_phone_alt', 'cod_amount', 'payment_method', 'weight_kg', 'description', 'special_instructions', 'latitude', 'longitude'];
export const REQUIRED_FIELDS = ['recipient_name', 'recipient_phone', 'recipient_address'];

const PAID = /^(paid|prepaid|pre paid|online|card|visa|مدفوع|مسبق|مدفوع مسبقا|اونلاين|أونلاين|بطاقة)$/i;
const num = (v) => {
  const n = Number(String(v || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** The values of the mapped fields for one row: { field: text } */
export function valuesOf(row, columns, headers) {
  const out = {};
  for (const f of SHEET_FIELDS) {
    const h = columns?.[f];
    if (!h) continue;
    const i = headers.indexOf(h);
    if (i >= 0) out[f] = row.cells[i] || '';
  }
  return out;
}

/** A row's fingerprint: the same values give the same id, wherever the row moves */
export function fingerprint(gid, values, seen) {
  const base = crypto.createHash('sha1').update(JSON.stringify([gid ?? 0, ...SHEET_FIELDS.map((f) => values[f] || '')])).digest('hex').slice(0, 24);
  const k = (seen.get(base) || 0) + 1;
  seen.set(base, k);
  return k === 1 ? `s${base}` : `s${base}-${k}`;
}

export function toStoreOrder(row, v, { externalId, title }) {
  const cod = num(v.cod_amount);
  const paid = PAID.test(String(v.payment_method || '').trim());
  const lat = num(v.latitude); const lng = num(v.longitude);
  const ref = String(v.reference || '').trim();
  return {
    externalId,
    number: ref ? ref.slice(0, 60) : `Row ${row.n}`,
    createdAt: null, updatedAt: null, cancelled: false, open: true, unfulfilled: true,
    recipient: {
      name: String(v.recipient_name || '').trim() || 'Customer',
      phone: String(v.recipient_phone || '').trim(),
      address: String(v.recipient_address || '').trim(),
      area: String(v.recipient_area || '').trim(),
      region: String(v.recipient_emirate || '').trim(),
      country: '', zip: '',
      lat: lat && lat >= -90 && lat <= 90 ? lat : null,
      lng: lng && lng >= -180 && lng <= 180 ? lng : null,
    },
    altPhone: String(v.recipient_phone_alt || '').trim() || null,
    note: String(v.special_instructions || '').slice(0, 500),
    description: String(v.description || '').slice(0, 500) || null,
    cod: !paid && cod > 0,
    codAmount: !paid && cod > 0 ? money(cod) : 0,
    currency: null,
    weightKg: num(v.weight_kg) > 0 ? num(v.weight_kg) : null,
    items: [],
    source: { sheet: title, row: row.n },
  };
}

/** The status words written in the sheet */
const WORDS = {
  en: { created: 'Received', assigned: 'Driver assigned', picked_up: 'Picked up', in_transit: 'On the way', out_for_delivery: 'Out for delivery',
    delivered: 'Delivered', failed: 'Not delivered', returned: 'Returned', cancelled: 'Cancelled' },
  ar: { created: 'تم استلام الطلب', assigned: 'تم تعيين سائق', picked_up: 'تم الاستلام', in_transit: 'في الطريق', out_for_delivery: 'خرج للتوصيل',
    delivered: 'تم التسليم', failed: 'لم يتم التسليم', returned: 'تم الإرجاع', cancelled: 'ملغي' },
};
const STEP = { pending: 'created', confirmed: 'created', assigned: 'assigned', accepted: 'assigned', pickup_assigned: 'assigned', delivery_assigned: 'assigned',
  picked_up: 'picked_up', in_transit: 'in_transit', out_for_delivery: 'out_for_delivery', delivered: 'delivered', failed: 'failed', returned: 'returned', cancelled: 'cancelled' };
export const stepOf = (status) => STEP[status] || null;
export function statusWords(lang, step, reason = null) {
  const w = (WORDS[lang] || WORDS.en)[step] || step;
  return step === 'failed' && reason ? `${w}: ${String(reason).slice(0, 120)}` : w;
}
