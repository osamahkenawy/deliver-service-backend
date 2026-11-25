/**
 * integrations/quickbooks.js: QuickBooks Online for a company's accounting (release QB1, docs/quickbooks-2026-11/PLAN.md and SPEC.md).
 *
 *   connect   Intuit's own approval screen (OAuth 2.0, the accounting permission only): the company signs in to Intuit and picks
 *             its QuickBooks company; Intuit sends it back with a code and the company id (realmId)
 *   tokens    the access token lasts an hour and renews itself. The refresh token CHANGES on every renewal: the new one is kept
 *             before anything else, one renewal at a time per connection, and a refused renewal reads the row again first
 *             (another run may have renewed a moment ago) (QB-D3)
 *   calls     {base}/v3/company/{realmId}/…?minorversion=75, Bearer token. QuickBooks' own words come back on a refusal, with
 *             Intuit's request id (intuit_tid) for their support (QB-D14). Reads are counted per month: the free Builder tier
 *             blocks reads above 500,000 a month for the whole app; the super admin is told once at 400,000 (QB-D13)
 *
 * Settings (server .env, never in git): QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_REDIRECT_URI (default
 * https://dispatch.traseallo.com/api/quickbooks/callback), QBO_ENVIRONMENT (sandbox | production; development keys reach sandbox
 * companies only), QUICKBOOKS_ENABLED ('all', or company ids "66,71").
 * Tests: INTEGRATIONS_TEST_BASE sends every Intuit call (OAuth and API) to the mock (docs/quickbooks-2026-11/mock-quickbooks.mjs).
 */
import crypto from 'node:crypto';
import { query, execute } from '../database.js';
import { encryptSecret, decryptSecret } from '../secrets.js';
import { storeUrl, StoreError, money } from './http.js';
import { jsonOf } from './schema.js';

export const NAME = 'QuickBooks';
const SCOPE = 'com.intuit.quickbooks.accounting';
const AUTHORIZE_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const API = { production: 'https://quickbooks.api.intuit.com', sandbox: 'https://sandbox-quickbooks.api.intuit.com' };
const MINOR = '75';
const UA = 'Traseallo-QuickBooks/1.0';
/** Reads a month before the super admin is told (Intuit's Builder tier blocks reads above 500,000) */
export const READ_ALERT = 400000;

export const qbConfig = () => ({
  clientId: process.env.QBO_CLIENT_ID || '',
  clientSecret: process.env.QBO_CLIENT_SECRET || '',
  redirectUri: process.env.QBO_REDIRECT_URI || 'https://dispatch.traseallo.com/api/quickbooks/callback',
  env: String(process.env.QBO_ENVIRONMENT || 'sandbox').trim().toLowerCase() === 'production' ? 'production' : 'sandbox',
  enabled: String(process.env.QUICKBOOKS_ENABLED || '').trim(),
});

export function qbEnabledFor(tenantId) {
  const c = qbConfig();
  if (!c.clientId || !c.clientSecret || !c.enabled) return false;
  if (c.enabled === 'all') return true;
  return c.enabled.split(',').map((s) => Number(s.trim())).includes(Number(tenantId));
}

const WORDS = {
  AUTH: 'QuickBooks refused the connection. Connect it again',
  FORBIDDEN: 'QuickBooks refused: the QuickBooks user has no permission for this, or the QuickBooks subscription has ended',
  NOT_FOUND: 'Not found in QuickBooks (it may have been deleted there)',
  RATE: 'QuickBooks asked us to slow down. Sending goes on by itself later',
  STORE: 'QuickBooks had a problem. Sending goes on by itself later',
  NETWORK: 'QuickBooks could not be reached. Sending goes on by itself later',
};
export { WORDS as QB_WORDS };

/* ── The approval round trip ─────────────────────────────────────────── */

// The state Intuit hands back: who asked, signed, good for 15 minutes (the callback has no sign in of its own). Its nonce is also
// a cookie of the browser that pressed Connect, so a link made by someone else can't attach their QuickBooks to this company
const stateKey = () => crypto.createHash('sha256').update(`quickbooks:${process.env.JWT_SECRET || 'dev'}`).digest();
export const newNonce = () => crypto.randomBytes(16).toString('hex');
export function makeState(tenantId, userId, nonce = newNonce()) {
  const body = Buffer.from(JSON.stringify({ t: Number(tenantId), u: Number(userId) || null, e: Date.now() + 15 * 60 * 1000, n: String(nonce) })).toString('base64url');
  const sig = crypto.createHmac('sha256', stateKey()).update(body).digest('base64url');
  return `${body}.${sig}`;
}
export function readState(state) {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', stateKey()).update(body).digest('base64url');
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  const s = jsonOf(Buffer.from(body, 'base64url').toString(), null);
  return s && s.e > Date.now() ? s : null;
}

export function authorizeUrl(state) {
  const c = qbConfig();
  const q = new URLSearchParams({ client_id: c.clientId, response_type: 'code', scope: SCOPE, redirect_uri: c.redirectUri, state });
  return `${AUTHORIZE_URL}?${q.toString()}`;
}

const basic = () => { const c = qbConfig(); return `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString('base64')}`; };

/** Intuit's token address: a form body with Basic auth (SPEC.md). A refusal is AUTH (connect again) */
async function tokenCall(params) {
  let res;
  try {
    res = await fetch(storeUrl(TOKEN_URL), {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basic(), 'User-Agent': UA },
      body: new URLSearchParams(params).toString(),
    });
  } catch (e) {
    const err = new StoreError('NETWORK', `Intuit could not be reached (${e.cause?.code || e.name || e.message})`);
    err.fromToken = true;
    throw err;
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.error || !data.access_token) {
    const said = String(data?.error || res.status);
    const auth = ['invalid_grant', 'invalid_client', 'unauthorized_client', 'access_denied', 'invalid_request'].includes(said) || res.status === 401;
    const err = new StoreError(auth ? 'AUTH' : (res.status >= 500 ? 'STORE' : 'BAD_ANSWER'), auth ? WORDS.AUTH : `Intuit refused: ${said}`, res.status);
    err.fromToken = true;
    err.tid = res.headers.get('intuit_tid') || null;
    throw err;
  }
  return data;
}

/** The code from the approval → tokens to keep (encrypted), with the company and the environment they belong to */
export async function exchangeCode(code, realmId) {
  const c = qbConfig();
  if (!/^\d{1,20}$/.test(String(realmId || ''))) throw new StoreError('BAD_ANSWER', 'Intuit did not say which QuickBooks company was chosen. Try connecting again');
  const t = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: c.redirectUri });
  if (!t.refresh_token) throw new StoreError('BAD_ANSWER', 'Intuit gave no refresh token. Try connecting again');
  return credsFrom(t, { realm_id: String(realmId), env: c.env });
}

const credsFrom = (t, was) => ({
  ...was,
  access_token: t.access_token,
  expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000,
  refresh_token: t.refresh_token || was.refresh_token,
  refresh_expires_at: Number(t.x_refresh_token_expires_in) ? Date.now() + Number(t.x_refresh_token_expires_in) * 1000 : (was.refresh_expires_at || null),
});

export const credsOfQb = (integ) => jsonOf(decryptSecret(integ.credentials || ''), null);

const fresh = (c) => c?.access_token && c.expires_at - Date.now() > 2 * 60 * 1000;
/** Still good: fresh, and (after a refusal) not the access token that was refused, which another call may have renewed already */
const usable = (c, force, failed) => fresh(c) && (!force || (failed && c.access_token !== failed));
const renewing = new Map();
async function accessToken(integ, { force = false, failed = null } = {}) {
  let creds = credsOfQb(integ);
  if (!creds?.refresh_token) throw Object.assign(new StoreError('AUTH', 'QuickBooks is not connected'), { fromToken: true });
  if (usable(creds, force, failed)) return creds;
  if (renewing.has(integ.id)) return renewing.get(integ.id);
  const p = (async () => {
    // The row as it is now: another renewal may have finished a moment ago, and the refresh token changed with it
    const [row] = await query('SELECT credentials FROM store_integrations WHERE id = ?', [integ.id]);
    creds = jsonOf(decryptSecret(row?.credentials || ''), null) || creds;
    if (!creds?.refresh_token) throw Object.assign(new StoreError('AUTH', 'QuickBooks is not connected'), { fromToken: true });
    if (usable(creds, force, failed)) { integ.credentials = row.credentials; return creds; }
    let t;
    try {
      t = await tokenCall({ grant_type: 'refresh_token', refresh_token: creds.refresh_token });
    } catch (e) {
      // Refused: the token may have been used by another renewal that kept its new one in the row meanwhile
      if (e.code === 'AUTH') {
        const [again] = await query('SELECT credentials FROM store_integrations WHERE id = ?', [integ.id]);
        const now = jsonOf(decryptSecret(again?.credentials || ''), null);
        if (now?.refresh_token && now.refresh_token !== creds.refresh_token && fresh(now)) { integ.credentials = again.credentials; return now; }
      }
      throw e;
    }
    const next = credsFrom(t, creds);
    const enc = encryptSecret(JSON.stringify(next));
    // Kept before the access token is used: the old refresh token stops working now
    await execute('UPDATE store_integrations SET credentials = ? WHERE id = ?', [enc, integ.id]);
    integ.credentials = enc;
    return next;
  })().finally(() => renewing.delete(integ.id));
  renewing.set(integ.id, p);
  return p;
}

/* ── One API call ─────────────────────────────────────────────────────── */

/** QuickBooks' error answer → a StoreError with its own words and Intuit's request id */
function faultError(status, data, tid) {
  const f = data?.Fault || data?.fault || null;
  const err = f?.Error?.[0] || f?.error?.[0] || null;
  const code = String(err?.code ?? '');
  const type = String(f?.type || '');
  const said = [err?.Message || err?.message, err?.Detail || err?.detail].filter(Boolean).map(String).join(': ').replace(/\s+/g, ' ').trim();
  let e;
  if (status === 401 || type === 'AuthenticationFault') e = new StoreError('AUTH', WORDS.AUTH, 401);
  else if (status === 403 || type === 'AuthorizationFault') e = new StoreError('FORBIDDEN', WORDS.FORBIDDEN, 403);
  else if (status === 429) e = new StoreError('RATE', WORDS.RATE, 429);
  else if (status >= 500 || type === 'SystemFault') e = new StoreError('STORE', WORDS.STORE, status >= 500 ? status : 503);
  else if (code === '610') e = new StoreError('NOT_FOUND', said ? `Not found in QuickBooks: ${said}`.slice(0, 300) : WORDS.NOT_FOUND, 404);
  else if (code === '5010') e = new StoreError('STALE', `QuickBooks: ${said || 'the record was changed in QuickBooks a moment ago'}`.slice(0, 300), status || 400);
  else if (code === '6240') e = new StoreError('DUP_NAME', `QuickBooks: ${said || 'the name is used already'}`.slice(0, 300), status || 400);
  else if (code === '6140') e = new StoreError('DUP_NUMBER', `QuickBooks: ${said || 'the number is used already'}`.slice(0, 300), status || 400);
  else e = new StoreError('STORE', `QuickBooks refused: ${said || `answer ${status}`}`.slice(0, 300), status || 400);
  e.tid = tid || null;
  e.qbCode = code || null;
  return e;
}

async function send(url, method, body, token) {
  let res;
  try {
    res = await fetch(storeUrl(url), {
      method, redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'User-Agent': UA, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new StoreError('NETWORK', e.name === 'TimeoutError' ? 'QuickBooks did not answer in time. Sending goes on by itself later' : WORDS.NETWORK);
  }
  const tid = res.headers.get('intuit_tid') || null;
  const text = await res.text();
  if (text.length > 15 * 1024 * 1024) throw new StoreError('BAD_ANSWER', 'The QuickBooks answer is too large');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (res.ok && data && !data.Fault) return data;
  if (res.ok && !data) throw Object.assign(new StoreError('BAD_ANSWER', 'QuickBooks did not answer with data'), { tid });
  throw faultError(res.status, data, tid);
}

export const realmOf = (integ) => String(credsOfQb(integ)?.realm_id || integ.shop || '');

/** One QuickBooks call (path after /v3/company/{realmId}). A refused access token is renewed once */
export async function qbo(integ, method, path, { query: q = {}, body = null } = {}) {
  const run = async (creds) => {
    const realm = String(creds.realm_id || '');
    if (!/^\d{1,20}$/.test(realm)) throw new StoreError('SETUP', 'No QuickBooks company is linked. Connect again');
    const base = API[creds.env === 'production' ? 'production' : 'sandbox'];
    const params = new URLSearchParams({ ...q, minorversion: MINOR });
    if (method === 'GET') countRead();
    return send(`${base}/v3/company/${realm}${path}?${params}`, method, body, creds.access_token);
  };
  const creds = await accessToken(integ);
  try {
    return await run(creds);
  } catch (e) {
    if (e.code !== 'AUTH' || e.fromToken) throw e;
    // Refused: renewed once; calls refused together share one renewal (each renewal changes the refresh token)
    return run(await accessToken(integ, { force: true, failed: creds.access_token }));
  }
}

/** The QuickBooks query language: a quote inside a value is escaped with a backslash */
export const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/** select … (all pages, at most 5,000 rows) → the rows of the entity asked for */
export async function qboQuery(integ, sql, entity) {
  const out = [];
  for (let start = 1; start <= 4001; start += 1000) {
    const d = await qbo(integ, 'GET', '/query', { query: { query: `${sql} STARTPOSITION ${start} MAXRESULTS 1000` } });
    const rows = d?.QueryResponse?.[entity] || [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

export async function qboRead(integ, entity, id) {
  const d = await qbo(integ, 'GET', `/${entity.toLowerCase()}/${encodeURIComponent(String(id))}`);
  return d?.[entity] || null;
}

export async function qboWrite(integ, entity, body, q = {}) {
  const d = await qbo(integ, 'POST', `/${entity.toLowerCase()}`, { body, query: q });
  const row = d?.[entity];
  if (!row?.Id) throw new StoreError('BAD_ANSWER', `QuickBooks did not return the ${entity.toLowerCase()}`);
  return row;
}

export async function companyInfo(integ) {
  const realm = realmOf(integ);
  return (await qbo(integ, 'GET', `/companyinfo/${realm}`))?.CompanyInfo || null;
}
export async function preferences(integ) {
  return (await qbo(integ, 'GET', '/preferences'))?.Preferences || null;
}

export async function revoke(integ) {
  const creds = credsOfQb(integ);
  if (!creds?.refresh_token) return;
  try {
    await fetch(storeUrl(REVOKE_URL), {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: basic(), 'User-Agent': UA },
      body: JSON.stringify({ token: creds.refresh_token }),
    });
  } catch { /* the company can also remove Traseallo in QuickBooks › Apps */ }
}

/* ── Reads a month (Builder tier: 500,000 for the whole app, QB-D13) ─── */

let pending = 0;
let timer = null;
let tableReady = null;
function countRead() {
  pending += 1;
  if (!timer) timer = setTimeout(() => { flushReads().catch(() => {}); }, 5000);
}
export async function flushReads() {
  timer = null;
  const n = pending;
  pending = 0;
  if (!n) return;
  const month = new Date().toISOString().slice(0, 7);
  try {
    if (!tableReady) {
      tableReady = execute(`CREATE TABLE IF NOT EXISTS qbo_usage (
          month CHAR(7) NOT NULL PRIMARY KEY,
          reads_count INT NOT NULL DEFAULT 0,
          alerted_at DATETIME NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).catch((e) => { tableReady = null; throw e; });
    }
    await tableReady;
    await execute('INSERT INTO qbo_usage (month, reads_count) VALUES (?, ?) ON DUPLICATE KEY UPDATE reads_count = reads_count + VALUES(reads_count)', [month, n]);
    const [r] = await query('SELECT reads_count FROM qbo_usage WHERE month = ?', [month]);
    if (Number(r?.reads_count) >= READ_ALERT) {
      const claim = await execute('UPDATE qbo_usage SET alerted_at = NOW() WHERE month = ? AND alerted_at IS NULL', [month]);
      if (claim.affectedRows) await alertReads(month, Number(r.reads_count));
    }
  } catch (e) {
    pending += n;
    console.error('[QuickBooks] reads count:', e.message);
  }
}

/** One email to the super admin (config.superAdminEmail, like the billing digest) the month the reads pass READ_ALERT */
async function alertReads(month, reads) {
  const text = `Traseallo has made ${reads.toLocaleString('en-US')} QuickBooks reads in ${month}. Intuit's free Builder tier blocks reads above 500,000 a month until the 1st: sending keeps working, but finding customers and invoices stops, so documents wait. Move the Intuit app to the Silver tier, or let it wait for the new month.`;
  console.warn(`[QuickBooks] ${text}`);
  try {
    const [{ sendEmail }, { config }] = await Promise.all([import('../email.js'), import('../../config.js')]);
    if (!config.superAdminEmail) return;
    await sendEmail({ to: config.superAdminEmail, subject: `QuickBooks reads: ${reads.toLocaleString('en-US')} this month`, text, html: `<p>${text}</p>`, sender: 'support' });
  } catch (e) {
    console.error('[QuickBooks] reads alert email:', e.message);
  }
}

export { money };
