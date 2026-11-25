/**
 * integrations/zoho-books.js: Zoho Books for a company's accounting (release ZB1, docs/zoho-books-2026-11/PLAN.md and SPEC.md).
 *
 *   connect      Zoho's own approval screen (OAuth, Traseallo's server based client, multi data center): the company signs in
 *                to Zoho and approves; Zoho sends it back with a code (and its data center); Traseallo keeps the refresh token
 *   calls        {api_domain}/books/v3/…?organization_id=…, header "Zoho-oauthtoken"; the access token lasts an hour and is
 *                renewed by itself (one renewal at a time per connection)
 *
 * Settings (server .env, never in git): ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REDIRECT_URI (default
 * https://dispatch.traseallo.com/api/zoho-books/callback), ZOHO_BOOKS_ENABLED ('all', or company ids "66,71").
 * Tests: INTEGRATIONS_TEST_BASE sends every Zoho call (accounts and API) to the mock.
 */
import crypto from 'node:crypto';
import { query, execute } from '../database.js';
import { encryptSecret, decryptSecret } from '../secrets.js';
import { storeFetch, storeUrl, StoreError, money } from './http.js';
import { jsonOf } from './schema.js';

const SCOPES = ['ZohoBooks.settings.READ', 'ZohoBooks.settings.CREATE', 'ZohoBooks.contacts.ALL', 'ZohoBooks.invoices.ALL',
  'ZohoBooks.creditnotes.ALL', 'ZohoBooks.customerpayments.ALL', 'ZohoBooks.accountants.ALL',
  // Driver expenses (ZB2e) go as Zoho Books Expenses: a connection made before ZB2g lacks this one until it connects again
  'ZohoBooks.expenses.CREATE',
  // COD as customer payments (ZB4): hand ins, deposits and card payments move between accounts as bank transfers
  'ZohoBooks.banking.CREATE'];
/** The permissions a connection was approved with: 2 = with expenses (ZB2g), 3 = with banking (ZB4). Kept with its tokens; older ones have none */
export const SCOPE_V = 3;
/** The permissions a company's settings need: transfers only in COD as customer payments (ZB4) */
export const scopeNeeded = (cfg) => (cfg?.cod_style === 'payments' ? 3 : 2);
// Zoho's data centers, as the API Console lists them (accounts-server and api_domain must be one of them: never a host a
// reply could make up). Canada signs in at accounts.zohocloud.ca; its API is www.zohoapis.ca
const DC = ['com', 'eu', 'in', 'com.au', 'jp', 'ca', 'com.cn', 'sa', 'ae', 'sg', 'uk'];
const esc = (d) => d.replace(/\./g, '\\.');
const ACCOUNTS_RX = new RegExp(`^https://(accounts\\.zoho\\.(${DC.filter((d) => d !== 'ca').map(esc).join('|')})|accounts\\.zohocloud\\.ca)$`);
const API_RX = new RegExp(`^https://www\\.zohoapis\\.(${DC.map(esc).join('|')})$`);

export const zohoConfig = () => ({
  clientId: process.env.ZOHO_CLIENT_ID || '',
  clientSecret: process.env.ZOHO_CLIENT_SECRET || '',
  redirectUri: process.env.ZOHO_REDIRECT_URI || 'https://dispatch.traseallo.com/api/zoho-books/callback',
  enabled: String(process.env.ZOHO_BOOKS_ENABLED || '').trim(),
});

export function booksEnabledFor(tenantId) {
  const c = zohoConfig();
  if (!c.clientId || !c.clientSecret || !c.enabled) return false;
  if (c.enabled === 'all') return true;
  return c.enabled.split(',').map((s) => Number(s.trim())).includes(Number(tenantId));
}

/* ── The approval round trip ─────────────────────────────────────────── */

// The state Zoho hands back: who asked, signed, good for 15 minutes (the callback has no sign in of its own). Its nonce is
// also a cookie of the browser that pressed Connect, so a link made by someone else can't attach their Zoho to this company
const stateKey = () => crypto.createHash('sha256').update(`zoho-books:${process.env.JWT_SECRET || 'dev'}`).digest();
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
  const c = zohoConfig();
  const q = new URLSearchParams({ scope: SCOPES.join(','), client_id: c.clientId, response_type: 'code', redirect_uri: c.redirectUri,
    access_type: 'offline', prompt: 'consent', state });
  return `https://accounts.zoho.com/oauth/v2/auth?${q.toString()}`;
}

async function tokenCall(accountsServer, params) {
  if (!ACCOUNTS_RX.test(accountsServer)) throw new StoreError('BAD_ANSWER', 'Zoho sent an unknown accounts address');
  let res;
  try {
    // Zoho takes these as query parameters, not a JSON body (SPEC.md)
    res = await fetch(storeUrl(`${accountsServer}/oauth/v2/token?${new URLSearchParams(params).toString()}`), {
      method: 'POST', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new StoreError('NETWORK', `Zoho could not be reached (${e.cause?.code || e.message})`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.error) {
    const err = String(data?.error || res.status);
    const auth = ['invalid_code', 'invalid_client', 'access_denied'].includes(err);
    throw new StoreError(auth ? 'AUTH' : 'STORE', auth ? WORDS.AUTH : `Zoho refused: ${err}`, res.status);
  }
  return data;
}

/** The code from the approval → tokens to keep (encrypted) */
export async function exchangeCode(code, accountsServer) {
  const c = zohoConfig();
  const t = await tokenCall(accountsServer, { code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: c.redirectUri, grant_type: 'authorization_code' });
  if (!t.refresh_token) throw new StoreError('BAD_ANSWER', 'Zoho gave no refresh token. Try connecting again');
  const apiDomain = String(t.api_domain || 'https://www.zohoapis.com');
  if (!API_RX.test(apiDomain)) throw new StoreError('BAD_ANSWER', 'Zoho sent an unknown API address');
  return { refresh_token: t.refresh_token, access_token: t.access_token, expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000,
    accounts_server: accountsServer, api_domain: apiDomain, scope_v: SCOPE_V };
}

export const credsOfBooks = (integ) => jsonOf(decryptSecret(integ.credentials || ''), null);

async function saveCreds(integId, creds) {
  await execute('UPDATE store_integrations SET credentials = ? WHERE id = ?', [encryptSecret(JSON.stringify(creds)), integId]);
}

const renewing = new Map();
async function accessToken(integ, { force = false } = {}) {
  let creds = credsOfBooks(integ);
  if (!creds?.refresh_token) throw new StoreError('AUTH', 'Zoho Books is not connected');
  if (!force && creds.access_token && creds.expires_at - Date.now() > 2 * 60 * 1000) return creds;
  if (renewing.has(integ.id)) return renewing.get(integ.id);
  const p = (async () => {
    // The row as it is now: another renewal may have finished a moment ago
    const [row] = await query('SELECT credentials FROM store_integrations WHERE id = ?', [integ.id]);
    creds = jsonOf(decryptSecret(row?.credentials || ''), null) || creds;
    if (!force && creds.access_token && creds.expires_at - Date.now() > 2 * 60 * 1000) return creds;
    const c = zohoConfig();
    const t = await tokenCall(creds.accounts_server, { refresh_token: creds.refresh_token, client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'refresh_token' });
    const next = { ...creds, access_token: t.access_token, expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000 };
    await saveCreds(integ.id, next);
    integ.credentials = encryptSecret(JSON.stringify(next));
    return next;
  })().finally(() => renewing.delete(integ.id));
  renewing.set(integ.id, p);
  return p;
}

/** One Books call. orgId null: calls without an organization (the organizations list). A refused token is renewed once. */
export async function books(integ, method, path, { query: q = {}, body = null, orgId } = {}) {
  const run = async (creds) => {
    if (!API_RX.test(creds.api_domain)) throw new StoreError('BAD_ANSWER', 'Unknown Zoho API address');
    const org = orgId === undefined ? jsonOf(integ.config, {})?.org_id : orgId;
    const params = new URLSearchParams({ ...(org ? { organization_id: org } : {}), ...q });
    const url = `${creds.api_domain}/books/v3${path}${params.toString() ? `?${params}` : ''}`;
    let data;
    try {
      ({ data } = await storeFetch(url, { method, body, headers: { Authorization: `Zoho-oauthtoken ${creds.access_token}` } }));
    } catch (e) {
      // storeFetch words its errors for a store; these are Zoho Books' (Zoho's own message kept when it sent one)
      if (e instanceof StoreError && WORDS[e.code] && /^The store /.test(e.message)) throw new StoreError(e.code, WORDS[e.code], e.httpStatus);
      throw e;
    }
    if (data && data.code != null && Number(data.code) !== 0) throw new StoreError('STORE', String(data.message || `Zoho Books error ${data.code}`).slice(0, 300));
    return data;
  };
  try {
    return await run(await accessToken(integ));
  } catch (e) {
    if (e.code !== 'AUTH') throw e;
    return run(await accessToken(integ, { force: true }));
  }
}

const WORDS = {
  AUTH: 'Zoho Books refused the connection. Connect it again',
  FORBIDDEN: 'Zoho Books refused: the Zoho user has no permission for this',
  NOT_FOUND: 'Not found in Zoho Books (it may have been deleted there)',
  RATE: 'Zoho Books asked us to slow down (the API limit of your Zoho plan). Sending goes on by itself later',
  STORE: 'Zoho Books had a problem. Sending goes on by itself later',
  NETWORK: 'Zoho Books could not be reached. Sending goes on by itself later',
};

export async function revoke(integ) {
  const creds = credsOfBooks(integ);
  if (!creds?.refresh_token || !ACCOUNTS_RX.test(creds.accounts_server || '')) return;
  try {
    await fetch(storeUrl(`${creds.accounts_server}/oauth/v2/token/revoke?token=${encodeURIComponent(creds.refresh_token)}`), { method: 'POST', signal: AbortSignal.timeout(15000) });
  } catch { /* the company can also remove Traseallo in Zoho's own connected apps */ }
}

/* ── What the setup screen needs ─────────────────────────────────────── */

export async function organizations(integ) {
  const d = await books(integ, 'GET', '/organizations', { orgId: null });
  return (d.organizations || []).map((o) => ({ id: String(o.organization_id), name: o.name, currency: o.currency_code, is_default: !!o.is_default_org, plan: o.plan_name || null }));
}
export async function taxes(integ, orgId) {
  const d = await books(integ, 'GET', '/settings/taxes', { orgId });
  return (d.taxes || []).map((t) => ({ id: String(t.tax_id), name: t.tax_name, percent: Number(t.tax_percentage) || 0, is_default: !!t.is_default_tax }));
}
export async function accounts(integ, orgId) {
  const d = await books(integ, 'GET', '/chartofaccounts', { orgId, query: { filter_by: 'AccountType.Active' } });
  return (d.chartofaccounts || []).map((a) => ({ id: String(a.account_id), name: a.account_name, type: a.account_type }));
}
export async function createAccount(integ, orgId, name, type) {
  const d = await books(integ, 'POST', '/chartofaccounts', { orgId, body: { account_name: name, account_type: type } });
  // Zoho answers {chart_of_account: {...}} (the other names only in case)
  return String(d.chart_of_account?.account_id || d.chartofaccount?.account_id || d.account?.account_id || '');
}

/** An item Traseallo uses on every line of a kind (made once, found by its name) */
export async function ensureItem(integ, orgId, name, taxId) {
  const found = await books(integ, 'GET', '/items', { orgId, query: { name } });
  const hit = (found.items || []).find((i) => String(i.name).toLowerCase() === name.toLowerCase());
  if (hit) return String(hit.item_id);
  const d = await books(integ, 'POST', '/items', { orgId, body: { name, rate: 0, product_type: 'service', ...(taxId ? { tax_id: taxId } : {}) } });
  return String(d.item?.item_id || '');
}

export { money };
