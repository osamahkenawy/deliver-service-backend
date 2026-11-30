/**
 * Traseallo MCP (docs/mcp-2026-11-27/PLAN.md, MCP1): what the sign in keeps.
 *
 * Claude (or another AI app) signs a person in with their own Traseallo login (OAuth 2.1, PKCE S256). We keep:
 *  - mcp_clients:  the apps. A Client ID Metadata Document (CIMD: the client_id is an https URL we fetch) or a
 *                  client registered by Dynamic Client Registration (DCR, RFC 7591). Every client is public (no secret).
 *  - mcp_requests: one sign in that waits on the Allow screen (dispatch.traseallo.com/connect?r=<id>), 45 minutes.
 *  - mcp_grants:   one person's Allow for one app: company, user, shipper (a My shop account) or staff, scopes.
 *  - mcp_codes:    the one time code sent back to the app, 10 minutes.
 *  - mcp_tokens:   access tokens (1 hour) and refresh tokens (30 days, a new one on every use). Only hashes are stored.
 *  - mcp_calls:    one line per tool call (who, which tool, ok or not, how long), for Connected AI apps and support.
 * Tables are made on first use (the AI-0 pattern). Nothing here is ever deleted by itself (tenant data rule).
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { query, execute } from '../lib/database.js';

// orders.write: create and cancel orders; orders.assign: give orders to drivers (staff only). The Allow screen has a switch for each
export const SCOPES = ['orders.read', 'orders.write', 'orders.assign', 'offline_access'];
export const DEFAULT_SCOPES = ['orders.read', 'orders.write', 'orders.assign', 'offline_access'];
export const WRITE_TOOLS = ['create_order', 'cancel_order', 'assign_orders'];
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_DAYS = 30;
export const CODE_TTL_S = 600;
export const REQUEST_TTL_MIN = 45; // long enough to sign up first and type the code (Nov 29 2026; was 15)

export const mcpEnabled = () => process.env.MCP_ENABLED === '1';
export const publicBase = () => String(process.env.MCP_PUBLIC_URL || 'https://mcp.traseallo.com').trim().replace(/\/+$/, '');
export const resourceUrl = () => `${publicBase()}/mcp`;
export function connectPageUrl() {
  const own = String(process.env.MCP_CONNECT_URL || '').trim();
  if (own) return own;
  return `${String(process.env.FRONTEND_URL || 'https://dispatch.traseallo.com').trim().replace(/\/+$/, '')}/connect`;
}
/** The resource an app names (RFC 8707) is ours: the /mcp address, with or without a last slash */
export const sameResource = (r) => String(r || '').replace(/\/+$/, '') === resourceUrl();

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const randomToken = (prefix, bytes = 32) => `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`;
/** PKCE S256: base64url(sha256(verifier)) */
export const pkceS256 = (verifier) => crypto.createHash('sha256').update(String(verifier)).digest('base64url');
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

let schemaReady = null;
export function ensureMcpSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const opts = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
      await execute(`CREATE TABLE IF NOT EXISTS mcp_clients (
        client_id VARCHAR(512) NOT NULL PRIMARY KEY,
        kind VARCHAR(10) NOT NULL,
        client_name VARCHAR(200) NULL,
        redirect_uris TEXT NOT NULL,
        logo_uri VARCHAR(512) NULL,
        fetched_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ${opts}`);
      await execute(`CREATE TABLE IF NOT EXISTS mcp_requests (
        id CHAR(32) NOT NULL PRIMARY KEY,
        client_id VARCHAR(512) NOT NULL,
        client_name VARCHAR(200) NULL,
        redirect_uri VARCHAR(1024) NOT NULL,
        state VARCHAR(1024) NULL,
        code_challenge VARCHAR(128) NOT NULL,
        scopes VARCHAR(200) NOT NULL,
        resource VARCHAR(512) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL,
        decided_at DATETIME NULL,
        decided_by INT NULL,
        decision VARCHAR(10) NULL
      ) ${opts}`);
      await execute(`CREATE TABLE IF NOT EXISTS mcp_grants (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NOT NULL,
        shipper_id INT NULL,
        kind VARCHAR(10) NOT NULL,
        app_client_id VARCHAR(512) NOT NULL,
        app_name VARCHAR(200) NULL,
        scopes VARCHAR(200) NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at DATETIME NULL,
        revoked_at DATETIME NULL,
        revoked_by INT NULL,
        revoke_reason VARCHAR(40) NULL,
        KEY idx_mcp_grants_tenant (tenant_id, revoked_at),
        KEY idx_mcp_grants_user (user_id, revoked_at)
      ) ${opts}`);
      await execute(`CREATE TABLE IF NOT EXISTS mcp_codes (
        code_hash CHAR(64) NOT NULL PRIMARY KEY,
        grant_id INT NOT NULL,
        client_id VARCHAR(512) NOT NULL,
        redirect_uri VARCHAR(1024) NOT NULL,
        code_challenge VARCHAR(128) NOT NULL,
        scopes VARCHAR(200) NOT NULL,
        resource VARCHAR(512) NULL,
        expires_at DATETIME NOT NULL,
        used_at DATETIME NULL
      ) ${opts}`);
      await execute(`CREATE TABLE IF NOT EXISTS mcp_tokens (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        grant_id INT NOT NULL,
        kind VARCHAR(8) NOT NULL,
        token_hash CHAR(64) NOT NULL,
        expires_at DATETIME NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        used_at DATETIME NULL,
        revoked_at DATETIME NULL,
        UNIQUE KEY uq_mcp_tokens_hash (token_hash),
        KEY idx_mcp_tokens_grant (grant_id)
      ) ${opts}`);
      await execute(`CREATE TABLE IF NOT EXISTS mcp_calls (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        grant_id INT NOT NULL,
        tenant_id INT NOT NULL,
        tool VARCHAR(64) NOT NULL,
        ok TINYINT(1) NOT NULL,
        code VARCHAR(40) NULL,
        ms INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_mcp_calls_tenant (tenant_id, created_at),
        KEY idx_mcp_calls_grant (grant_id, created_at)
      ) ${opts}`);
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

/* ── Apps (clients) ─────────────────────────────────────────────────────── */

export class OAuthError extends Error {
  constructor(error, description, status = 400) { super(description || error); this.error = error; this.description = description; this.status = status; }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/** A return address an app may register: https, or http on this computer (Claude Code's loopback) */
function okRedirect(u) {
  let x;
  try { x = new URL(u); } catch { return false; }
  if (x.hash || x.username || x.password) return false;
  if (x.protocol === 'https:') return true;
  return x.protocol === 'http:' && LOOPBACK.has(x.hostname);
}
/** The given return address is one the app registered; on this computer any port (RFC 8252 7.3) */
export function redirectAllowed(registered, given) {
  let g;
  try { g = new URL(given); } catch { return false; }
  if (g.hash) return false;
  for (const r of registered || []) {
    if (r === given) return true;
    let u;
    try { u = new URL(r); } catch { continue; }
    if (u.protocol === 'http:' && g.protocol === 'http:' && LOOPBACK.has(u.hostname) && u.hostname === g.hostname
      && u.pathname === g.pathname && u.search === g.search) return true;
  }
  return false;
}

const parseUris = (v) => { try { const a = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(a) ? a : []; } catch { return []; } };
const rowToClient = (r) => (r ? { client_id: r.client_id, kind: r.kind, client_name: r.client_name, redirect_uris: parseUris(r.redirect_uris), logo_uri: r.logo_uri } : null);

/** Dynamic Client Registration (RFC 7591): public clients only, our own id */
export async function registerClient(body = {}) {
  await ensureMcpSchema();
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10) throw new OAuthError('invalid_redirect_uri', 'redirect_uris: 1 to 10 addresses');
  const list = uris.map((u) => String(u));
  if (list.some((u) => u.length > 1024 || !okRedirect(u))) throw new OAuthError('invalid_redirect_uri', 'Each redirect_uri must be https, or http on localhost or 127.0.0.1');
  const types = body.grant_types == null ? ['authorization_code', 'refresh_token'] : body.grant_types;
  if (!Array.isArray(types) || !types.includes('authorization_code')) throw new OAuthError('invalid_client_metadata', 'grant_types must include authorization_code');
  const name = clean(body.client_name, 200) || null;
  const logo = typeof body.logo_uri === 'string' && /^https:\/\//.test(body.logo_uri) ? body.logo_uri.slice(0, 512) : null;
  const id = randomToken('tmcp_c_', 18);
  await execute('INSERT INTO mcp_clients (client_id, kind, client_name, redirect_uris, logo_uri) VALUES (?, ?, ?, ?, ?)',
    [id, 'dcr', name, JSON.stringify(list), logo]);
  return {
    client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name || undefined, redirect_uris: list,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  };
}

/** A client_id that is a Client ID Metadata Document: an https URL with a path */
export function isCimdId(id) {
  let u;
  try { u = new URL(String(id)); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === 'https:') return u.pathname.length > 1;
  return process.env.MCP_TEST_LOCAL_CIMD === '1' && u.protocol === 'http:' && u.hostname === '127.0.0.1';
}

function publicIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x === '::1' || x === '::') return false;
    if (x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb')) return false;
    const m = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return publicIp(m[1]);
    return true;
  }
  return false;
}

/** Fetch and check an app's metadata document (cached an hour). Never fetches private addresses. */
async function fetchCimd(clientId) {
  const u = new URL(clientId);
  const local = process.env.MCP_TEST_LOCAL_CIMD === '1' && u.hostname === '127.0.0.1';
  if (!local) {
    if (u.port && u.port !== '443') throw new OAuthError('invalid_client', 'The app’s metadata address must use the normal https port');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
    if (!addrs.length || !addrs.every((a) => publicIp(a.address))) throw new OAuthError('invalid_client', 'The app’s metadata address is not reachable');
  }
  let text;
  try {
    const r = await fetch(clientId, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const len = Number(r.headers.get('content-length') || 0);
    if (len > 65536) throw new Error('too big');
    text = await r.text();
    if (text.length > 65536) throw new Error('too big');
  } catch (e) {
    throw new OAuthError('invalid_client', `The app’s metadata could not be read (${e.message})`);
  }
  let doc;
  try { doc = JSON.parse(text); } catch { throw new OAuthError('invalid_client', 'The app’s metadata is not JSON'); }
  if (!doc || doc.client_id !== clientId) throw new OAuthError('invalid_client', 'The app’s metadata names a different client_id');
  const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.map(String).filter((x) => x.length <= 1024 && okRedirect(x)) : [];
  if (!uris.length) throw new OAuthError('invalid_client', 'The app’s metadata has no usable redirect_uris');
  const name = clean(doc.client_name, 200) || u.hostname;
  const logo = typeof doc.logo_uri === 'string' && /^https:\/\//.test(doc.logo_uri) ? doc.logo_uri.slice(0, 512) : null;
  await execute(
    `INSERT INTO mcp_clients (client_id, kind, client_name, redirect_uris, logo_uri, fetched_at) VALUES (?, 'cimd', ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE client_name = VALUES(client_name), redirect_uris = VALUES(redirect_uris), logo_uri = VALUES(logo_uri), fetched_at = NOW()`,
    [clientId, name, JSON.stringify(uris), logo]);
  return { client_id: clientId, kind: 'cimd', client_name: name, redirect_uris: uris, logo_uri: logo };
}

export async function clientById(clientId) {
  await ensureMcpSchema();
  const id = String(clientId || '');
  if (!id || id.length > 512) return null;
  if (isCimdId(id)) {
    const [row] = await query("SELECT * FROM mcp_clients WHERE client_id = ? AND kind = 'cimd' AND fetched_at > NOW() - INTERVAL 1 HOUR", [id]);
    return row ? rowToClient(row) : fetchCimd(id);
  }
  const [row] = await query("SELECT * FROM mcp_clients WHERE client_id = ? AND kind = 'dcr'", [id]);
  return rowToClient(row);
}

/* ── Sign ins waiting on the Allow screen ──────────────────────────────── */

export async function createRequest({ client, redirectUri, state, codeChallenge, scopes, resource }) {
  await ensureMcpSchema();
  const id = crypto.randomBytes(16).toString('hex');
  await execute(
    `INSERT INTO mcp_requests (id, client_id, client_name, redirect_uri, state, code_challenge, scopes, resource, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ${REQUEST_TTL_MIN} MINUTE)`,
    [id, client.client_id, client.client_name || null, redirectUri, state == null ? null : String(state).slice(0, 1024), codeChallenge, scopes.join(' '), resource || null]);
  return id;
}

export async function openRequest(id) {
  await ensureMcpSchema();
  if (!/^[0-9a-f]{32}$/.test(String(id || ''))) return null;
  const [r] = await query('SELECT *, TIMESTAMPDIFF(SECOND, NOW(), expires_at) AS seconds_left FROM mcp_requests WHERE id = ? AND decided_at IS NULL AND expires_at > NOW()', [id]);
  return r || null;
}

/** Mark a sign in decided, once: false when someone else (another tab) already did */
export async function decideRequest(id, userId, decision) {
  const r = await execute('UPDATE mcp_requests SET decided_at = NOW(), decided_by = ?, decision = ? WHERE id = ? AND decided_at IS NULL AND expires_at > NOW()',
    [userId, decision, id]);
  return r.affectedRows === 1;
}

/* ── Grants, codes and tokens ──────────────────────────────────────────── */

export async function createGrantWithCode(reqRow, { tenantId, userId, shipperId, kind, scopes }) {
  const g = await execute(
    'INSERT INTO mcp_grants (tenant_id, user_id, shipper_id, kind, app_client_id, app_name, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [tenantId, userId, shipperId || null, kind, reqRow.client_id, reqRow.client_name || null, scopes.join(' ')]);
  const code = randomToken('tmcp_code_', 24);
  await execute(
    `INSERT INTO mcp_codes (code_hash, grant_id, client_id, redirect_uri, code_challenge, scopes, resource, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ${CODE_TTL_S} SECOND)`,
    [sha256(code), g.insertId, reqRow.client_id, reqRow.redirect_uri, reqRow.code_challenge, scopes.join(' '), reqRow.resource || null]);
  return { code, grantId: g.insertId };
}

async function issueTokens(grantId, scopes) {
  const access = randomToken('tmcp_at_');
  const refresh = randomToken('tmcp_rt_');
  await execute(
    `INSERT INTO mcp_tokens (grant_id, kind, token_hash, expires_at) VALUES
       (?, 'access', ?, NOW() + INTERVAL ${ACCESS_TTL_S} SECOND), (?, 'refresh', ?, NOW() + INTERVAL ${REFRESH_TTL_DAYS} DAY)`,
    [grantId, sha256(access), grantId, sha256(refresh)]);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes };
}

const activeGrant = async (id) => {
  const [g] = await query('SELECT * FROM mcp_grants WHERE id = ? AND revoked_at IS NULL', [id]);
  return g || null;
};

export async function exchangeCode({ code, clientId, redirectUri, verifier, resource }) {
  await ensureMcpSchema();
  if (!code || !verifier) throw new OAuthError('invalid_request', 'code and code_verifier are required');
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(String(verifier))) throw new OAuthError('invalid_grant', 'code_verifier is not valid');
  const hash = sha256(code);
  const [row] = await query('SELECT *, expires_at > NOW() AS live FROM mcp_codes WHERE code_hash = ?', [hash]);
  if (!row || row.used_at || !Number(row.live)) throw new OAuthError('invalid_grant', 'The code is used or too old. Connect again');
  const used = await execute('UPDATE mcp_codes SET used_at = NOW() WHERE code_hash = ? AND used_at IS NULL', [hash]);
  if (used.affectedRows !== 1) throw new OAuthError('invalid_grant', 'The code is used. Connect again');
  if (clientId && String(clientId) !== row.client_id) throw new OAuthError('invalid_grant', 'The code belongs to another app');
  if (String(redirectUri || '') !== row.redirect_uri) throw new OAuthError('invalid_grant', 'redirect_uri does not match the sign in');
  if (pkceS256(verifier) !== row.code_challenge) throw new OAuthError('invalid_grant', 'code_verifier does not match');
  if (resource && !sameResource(resource)) throw new OAuthError('invalid_target', 'Unknown resource');
  const g = await activeGrant(row.grant_id);
  if (!g) throw new OAuthError('invalid_grant', 'This connection was ended');
  return issueTokens(g.id, g.scopes);
}

export async function refreshTokens({ refreshToken, clientId }) {
  await ensureMcpSchema();
  if (!refreshToken) throw new OAuthError('invalid_request', 'refresh_token is required');
  const hash = sha256(refreshToken);
  const [t] = await query("SELECT *, expires_at > NOW() AS live FROM mcp_tokens WHERE token_hash = ? AND kind = 'refresh'", [hash]);
  if (!t || t.used_at || t.revoked_at || !Number(t.live)) throw new OAuthError('invalid_grant', 'The refresh token is used, ended or too old. Connect again');
  const g = await activeGrant(t.grant_id);
  if (!g) throw new OAuthError('invalid_grant', 'This connection was ended. Connect again');
  if (clientId && String(clientId) !== g.app_client_id) throw new OAuthError('invalid_grant', 'The refresh token belongs to another app');
  const used = await execute('UPDATE mcp_tokens SET used_at = NOW() WHERE id = ? AND used_at IS NULL', [t.id]);
  if (used.affectedRows !== 1) throw new OAuthError('invalid_grant', 'The refresh token is used. Connect again');
  return issueTokens(g.id, g.scopes);
}

/** The grant behind a live access token, or null */
export async function grantOfAccessToken(token) {
  await ensureMcpSchema();
  if (!token || String(token).length > 200) return null;
  const [g] = await query(
    `SELECT g.* FROM mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id
      WHERE t.token_hash = ? AND t.kind = 'access' AND t.revoked_at IS NULL AND t.expires_at > NOW() AND g.revoked_at IS NULL`,
    [sha256(token)]);
  return g || null;
}

export async function revokeGrant(id, { by = null, reason = 'user' } = {}) {
  await ensureMcpSchema();
  const r = await execute('UPDATE mcp_grants SET revoked_at = NOW(), revoked_by = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL', [by, reason, id]);
  await execute('UPDATE mcp_tokens SET revoked_at = NOW() WHERE grant_id = ? AND revoked_at IS NULL', [id]);
  return r.affectedRows === 1;
}

/** RFC 7009: ending a token ends its connection (both tokens). Unknown tokens are fine (200 either way). */
export async function revokeByToken(token) {
  await ensureMcpSchema();
  if (!token) return;
  const [t] = await query('SELECT grant_id FROM mcp_tokens WHERE token_hash = ?', [sha256(token)]);
  if (t) await revokeGrant(t.grant_id, { reason: 'app' });
}

/** A new password or "sign out everywhere" ends the person's AI app connections too */
export async function revokeUserGrants(userId, reason = 'password') {
  await ensureMcpSchema();
  const rows = await query('SELECT id FROM mcp_grants WHERE user_id = ? AND revoked_at IS NULL', [userId]);
  for (const r of rows) await revokeGrant(r.id, { reason });
  return rows.length;
}

export async function revokeTenantGrants(tenantId, { by = null, reason = 'company_off', kind = null } = {}) {
  await ensureMcpSchema();
  const rows = await query(`SELECT id FROM mcp_grants WHERE tenant_id = ? AND revoked_at IS NULL${kind ? ' AND kind = ?' : ''}`, kind ? [tenantId, kind] : [tenantId]);
  for (const r of rows) await revokeGrant(r.id, { by, reason });
  return rows.length;
}

export async function touchGrant(id) {
  await execute('UPDATE mcp_grants SET last_used_at = NOW() WHERE id = ? AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL 60 SECOND)', [id]).catch(() => {});
}

export async function logCall({ grantId, tenantId, tool, ok, code = null, ms = null }) {
  await execute('INSERT INTO mcp_calls (grant_id, tenant_id, tool, ok, code, ms) VALUES (?, ?, ?, ?, ?, ?)',
    [grantId, tenantId, String(tool).slice(0, 64), ok ? 1 : 0, code ? String(code).slice(0, 40) : null, ms]).catch((e) => console.error('[mcp] call log:', e.message));
}

/* ── The company switch "Allow AI apps" (MD6: on unless an admin turns it off) ── */

/* Two switches in one setting (MCP2 shops, Nov 27 2026): { enabled, shops }. Both on unless an admin turns one off; "shops"
   lets the company keep AI apps for its team but not for its shops. Off ends those connections (connect.js PUT /settings) */
export async function aiAppsSettings(tenantId) {
  const rows = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'ai_apps' LIMIT 1", [tenantId]).catch(() => []);
  let v = rows[0]?.value;
  try { v = v == null ? {} : typeof v === 'object' ? v : JSON.parse(v); } catch { v = {}; }
  return { enabled: !(v && v.enabled === false), shops: !(v && v.shops === false) };
}

export async function aiAppsEnabled(tenantId) {
  return (await aiAppsSettings(tenantId)).enabled;
}

/** null when this kind of account may use AI apps now, else the reason: AI_APPS_OFF (the company) or SHOPS_OFF (shops only) */
export async function aiAppsRefusal(tenantId, kind) {
  const s = await aiAppsSettings(tenantId);
  if (!s.enabled) return 'AI_APPS_OFF';
  if (kind === 'shipper' && !s.shops) return 'SHOPS_OFF';
  return null;
}
