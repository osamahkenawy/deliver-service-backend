/**
 * Traseallo MCP endpoint: POST /mcp (Streamable HTTP, stateless, JSON answers). docs/mcp-2026-11-27/PLAN.md, MCP1.
 *
 * Every call carries the access token from the sign in (Authorization: Bearer). Without one, or with an old one, the
 * answer is 401 with WWW-Authenticate pointing at our protected resource metadata: that 401 is what starts sign in
 * in Claude. The person behind the token is loaded fresh on every call (switched off, deactivated, the company
 * suspended or its "Allow AI apps" switch off all stop the call), the same way the dashboard loads a signed in user.
 * Limits count per connection, never per IP: every Claude user calls from Anthropic's addresses (160.79.104.0/21).
 */
import { query } from '../lib/database.js';
import { loadSubscription } from '../middleware/plan-gate.js';
import { grantOfAccessToken, revokeGrant, publicBase, aiAppsRefusal, touchGrant, logCall } from './store.js';
import { toolsFor, runTool } from './tools.js';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const LIMIT_WINDOW_MS = 15 * 60 * 1000;
const LIMIT_CALLS = Number(process.env.MCP_CALLS_PER_15_MIN) || 500;
const MAX_TEXT = 60000;

/* ── per connection limit (one backend process, like REF_LOCKS in api-v1.js) ── */
const windows = new Map();
function overLimit(grantId) {
  const now = Date.now();
  let w = windows.get(grantId);
  if (!w || now - w.start > LIMIT_WINDOW_MS) { w = { start: now, n: 0 }; windows.set(grantId, w); }
  w.n += 1;
  if (windows.size > 5000) for (const [k, v] of windows) if (now - v.start > LIMIT_WINDOW_MS) windows.delete(k);
  return w.n > LIMIT_CALLS ? Math.ceil((w.start + LIMIT_WINDOW_MS - now) / 1000) : 0;
}

export const metadataUrl = () => `${publicBase()}/.well-known/oauth-protected-resource/mcp`;
function challenge(res, extra = '') {
  res.set('WWW-Authenticate', `Bearer resource_metadata="${metadataUrl()}", scope="orders.read orders.write orders.assign"${extra}`);
  return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Sign in to Traseallo to use this connector.' } });
}

/** The signed in person behind a grant, checked now. { ctx } or { status, code, message } */
export async function contextOf(grant) {
  const [user] = await query(
    'SELECT u.id, u.tenant_id, u.username, u.email, u.full_name, u.role, u.role_id, u.is_active, u.is_owner FROM users u WHERE u.id = ?',
    [grant.user_id]);
  if (!user || !user.is_active || Number(user.tenant_id) !== Number(grant.tenant_id)) {
    await revokeGrant(grant.id, { reason: 'user_off' });
    return { status: 401, code: 'ACCOUNT_OFF', message: 'This Traseallo account is switched off. Connect again with an active account.' };
  }
  const staff = ['admin', 'dispatcher'].includes(user.role);
  if ((grant.kind === 'staff' && !staff) || (grant.kind === 'shipper' && user.role !== 'client')) {
    await revokeGrant(grant.id, { reason: 'role_changed' });
    return { status: 401, code: 'ROLE_CHANGED', message: 'This account’s role changed. Connect again.' };
  }
  const [t] = await query('SELECT name, status FROM tenants WHERE id = ?', [grant.tenant_id]);
  if (!t || !['active', 'trial'].includes(t.status)) return { status: 403, code: 'COMPANY_OFF', message: 'This company’s Traseallo account is not active.' };
  const off = await aiAppsRefusal(grant.tenant_id, grant.kind);
  if (off === 'AI_APPS_OFF') return { status: 403, code: off, message: 'AI apps are switched off for this company. An admin can switch them on in Integrations › AI apps.' };
  if (off) return { status: 403, code: off, message: `${t.name} has switched off AI apps for shops. Ask them to switch it on in Integrations › AI apps.` };
  // Role modules for dispatcher level roles, as middleware/auth.js loads them
  if (user.role_id) {
    const [roleRow] = await query('SELECT slug, modules FROM roles WHERE id = ?', [user.role_id]).catch(() => []);
    if (roleRow) {
      let m = roleRow.modules;
      if (typeof m === 'string') { try { m = JSON.parse(m); } catch { m = []; } }
      user.role_modules = Array.isArray(m) ? m : [];
    }
  }
  user.permissions = {};
  let shipper = null;
  if (grant.kind === 'shipper') {
    const [c] = await query('SELECT id, company_name, full_name, is_active FROM clients WHERE id = ? AND tenant_id = ? AND user_id = ?',
      [grant.shipper_id, grant.tenant_id, user.id]);
    if (!c) { await revokeGrant(grant.id, { reason: 'shipper_gone' }); return { status: 401, code: 'SHIPPER_GONE', message: 'This shop is no longer with this courier.' }; }
    if (!c.is_active) return { status: 403, code: 'SHIPPER_OFF', message: 'This shop account is switched off. Ask the courier.' };
    shipper = { id: c.id, name: c.company_name || c.full_name || `#${c.id}` };
  }
  const req = { tenantId: Number(grant.tenant_id), user, headers: {}, query: {}, params: {}, body: {}, method: 'POST', path: '/mcp', impersonatedBy: null };
  await new Promise((resolve) => { try { Promise.resolve(loadSubscription(req, {}, () => resolve())).catch(() => resolve()); } catch { resolve(); } });
  return { ctx: { req, kind: grant.kind, shipper, grant, company: t.name, scopes: String(grant.scopes || '').split(' ') } };
}

function initializeResult(params, ctx) {
  const asked = params?.protocolVersion;
  const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
  const who = ctx.kind === 'shipper' ? `${ctx.shipper.name}, a shop of ${ctx.company}` : ctx.company;
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'traseallo', title: 'Traseallo', version: '1.0.0', websiteUrl: 'https://traseallo.com' },
    instructions: `Traseallo delivery data for ${who}. Times are on the company’s clock (each result gives its time zone) and amounts in its currency. `
      + 'Results never include customer names, phone numbers or addresses. Money is read only.',
  };
}

function toolResult(out, isError) {
  // A refusal or a bad input reads as one plain sentence; data goes as JSON
  const plain = isError && out && typeof out === 'object' ? (typeof out.error === 'string' ? out.error : out.no_access ? out.message : null) : null;
  let text = plain || JSON.stringify(out);
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}… (cut: ask for fewer rows)`;
  const r = { content: [{ type: 'text', text }], isError: !!isError };
  if (out && typeof out === 'object' && !Array.isArray(out) && text.length <= MAX_TEXT) r.structuredContent = out;
  return r;
}

const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });

async function handleMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(msg?.id, -32600, 'Invalid request');
  const isRequest = typeof msg.method === 'string' && 'id' in msg && msg.id !== null;
  if (typeof msg.method !== 'string') return null; // a response from the client: nothing to answer
  if (!isRequest) return null; // a notification (initialized, cancelled): accepted
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize': return { jsonrpc: '2.0', id, result: initializeResult(params, ctx) };
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: toolsFor(ctx) } };
    case 'tools/call': {
      const name = params?.name;
      if (typeof name !== 'string') return rpcError(id, -32602, 'params.name is required');
      const started = Date.now();
      const { result, isError, code } = await runTool(ctx, name, params?.arguments);
      logCall({ grantId: ctx.grant.id, tenantId: ctx.req.tenantId, tool: name, ok: !isError, code, ms: Date.now() - started });
      return { jsonrpc: '2.0', id, result: toolResult(result, isError) };
    }
    default: return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export async function handleMcp(req, res) {
  try {
    res.set('Cache-Control', 'no-store');
    const m = String(req.headers.authorization || '').match(/^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i);
    if (!m) return challenge(res);
    const grant = await grantOfAccessToken(m[1]);
    if (!grant) return challenge(res, ', error="invalid_token", error_description="The sign in is old or ended"');
    const wait = overLimit(grant.id);
    if (wait) {
      res.set('Retry-After', String(wait));
      return res.status(429).json(rpcError(null, -32002, `Too many calls on this connection. Try again in ${Math.ceil(wait / 60)} minutes.`));
    }
    const who = await contextOf(grant);
    if (!who.ctx) {
      if (who.status === 401) return challenge(res, `, error="invalid_token", error_description="${who.code}"`);
      return res.status(who.status).json(rpcError(null, -32003, who.message, { code: who.code }));
    }
    touchGrant(grant.id);
    const body = req.body;
    if (body == null || (typeof body !== 'object')) return res.status(400).json(rpcError(null, -32700, 'Send one JSON-RPC message as JSON'));
    if (Array.isArray(body)) {
      if (!body.length) return res.status(400).json(rpcError(null, -32600, 'Empty batch'));
      const out = [];
      for (const msg of body.slice(0, 20)) { const r = await handleMessage(msg, who.ctx); if (r) out.push(r); }
      return out.length ? res.json(out) : res.status(202).end();
    }
    const r = await handleMessage(body, who.ctx);
    return r ? res.json(r) : res.status(202).end();
  } catch (e) {
    console.error('[mcp] /mcp:', e.message);
    return res.status(500).json(rpcError(null, -32603, 'Traseallo had a problem answering. Try again in a minute.'));
  }
}
