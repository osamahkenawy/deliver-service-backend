/**
 * Traseallo MCP sign in (OAuth 2.1 authorization server) and the /mcp endpoint, on mcp.traseallo.com only.
 * docs/mcp-2026-11-27/PLAN.md section 5. What Claude needs (claude.com/docs/connectors/building/authentication):
 *  - /.well-known/oauth-protected-resource[/mcp]: resource = https://mcp.traseallo.com/mcp exactly, one authorization server
 *  - /.well-known/oauth-authorization-server: PKCE S256, CIMD (client_id_metadata_document_supported + "none"), DCR
 *  - /oauth/authorize: checks the app and its return address, then sends the person to dispatch.traseallo.com/connect
 *  - /oauth/token: form encoded; codes once; refresh tokens rotate; invalid_grant when dead; answers well under 10 s
 *  - /oauth/register (DCR, JSON) and /oauth/revoke (RFC 7009)
 * Requests for another host (api.traseallo.com, dispatch...) skip this router, so nothing changes there.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import {
  SCOPES, DEFAULT_SCOPES, mcpEnabled, publicBase, resourceUrl, connectPageUrl, sameResource, OAuthError,
  registerClient, clientById, redirectAllowed, createRequest, exchangeCode, refreshTokens, revokeByToken, ensureMcpSchema,
} from './store.js';
import { handleMcp } from './server.js';

const router = express.Router();
const PATHS = ['/mcp', '/oauth', '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server'];
const DOCS = 'https://traseallo.com/integrations/ai-agents';

const ourHost = () => { try { return new URL(publicBase()).hostname; } catch { return ''; } };
// Only on mcp.traseallo.com (MCP_PUBLIC_URL) and only with MCP_ENABLED=1; anything else goes on to the rest of the app
router.use(PATHS, (req, res, next) => (mcpEnabled() && req.hostname === ourHost() ? next() : next('router')));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function page(res, status, title, text) {
  res.status(status).set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-store').send(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Traseallo</title>`
    + '<style>body{font-family:Poppins,system-ui,sans-serif;background:#f6f7f9;color:#0f172a;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}'
    + 'main{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px;max-width:440px;margin:16px}h1{font-size:20px;margin:0 0 8px}p{color:#475569;line-height:1.6;margin:0}</style>'
    + `</head><body><main><h1>${esc(title)}</h1><p>${esc(text)}</p></main></body></html>`);
}
function withParams(base, params) {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, String(v));
  return u.toString();
}
const one = (v) => (typeof v === 'string' ? v : undefined);

/* ── discovery ─────────────────────────────────────────────────────────── */
function resourceMetadata(req, res) {
  res.set('Cache-Control', 'public, max-age=300').json({
    resource: resourceUrl(),
    authorization_servers: [publicBase()],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Traseallo',
    resource_documentation: DOCS,
  });
}
router.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], resourceMetadata);

function serverMetadata(req, res) {
  const base = publicBase();
  res.set('Cache-Control', 'public, max-age=300').json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPES,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: DOCS,
  });
}
router.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'], serverMetadata);

/* ── Dynamic Client Registration (RFC 7591) ────────────────────────────── */
// Per IP is fine here: a registration happens once per new connection, never per call
const registerLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false,
  message: { error: 'slow_down', error_description: 'Too many registrations. Try again later.' } });
router.post('/oauth/register', registerLimiter, async (req, res) => {
  try {
    const out = await registerClient(req.body && typeof req.body === 'object' ? req.body : {});
    return res.status(201).set('Cache-Control', 'no-store').json(out);
  } catch (e) {
    if (e instanceof OAuthError) return res.status(400).json({ error: e.error, error_description: e.description });
    console.error('[mcp] register:', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* ── Authorization: check the app, then the Allow screen on the dashboard ── */
router.get('/oauth/authorize', async (req, res) => {
  try {
    await ensureMcpSchema();
    const q = req.query;
    const clientId = one(q.client_id);
    const redirectUri = one(q.redirect_uri);
    if (!clientId || !redirectUri) return page(res, 400, 'This link is not complete', 'Start again from your AI app: add the Traseallo connector and press Connect.');
    let client;
    try { client = await clientById(clientId); } catch (e) {
      return page(res, 400, 'This app could not be checked', e instanceof OAuthError ? e.description : 'Try again in a minute.');
    }
    if (!client) return page(res, 400, 'Unknown app', 'Your AI app is not registered with Traseallo any more. Remove the connector and add it again.');
    if (!redirectAllowed(client.redirect_uris, redirectUri)) return page(res, 400, 'Unknown return address', 'This app did not register that return address, so Traseallo will not send you there.');
    const state = one(q.state);
    const back = (error, description) => res.redirect(302, withParams(redirectUri, { error, error_description: description, state, iss: publicBase() }));
    if (one(q.response_type) !== 'code') return back('unsupported_response_type', 'Only response_type=code');
    const challenge = one(q.code_challenge);
    if (one(q.code_challenge_method) !== 'S256' || !challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return back('invalid_request', 'PKCE with S256 is required');
    const resource = one(q.resource);
    if (resource && !sameResource(resource)) return back('invalid_target', `Use ${resourceUrl()}`);
    const asked = String(one(q.scope) || '').split(/\s+/).filter(Boolean);
    const scopes = asked.length ? SCOPES.filter((s) => asked.includes(s)) : DEFAULT_SCOPES;
    if (!scopes.includes('orders.read')) scopes.unshift('orders.read');
    const id = await createRequest({ client, redirectUri, state, codeChallenge: challenge, scopes, resource });
    return res.redirect(302, withParams(connectPageUrl(), { r: id }));
  } catch (e) {
    console.error('[mcp] authorize:', e.message);
    return page(res, 500, 'Something went wrong', 'Try again in a minute.');
  }
});

/* ── Tokens ────────────────────────────────────────────────────────────── */
const form = express.urlencoded({ extended: false, limit: '20kb' });
router.post('/oauth/token', form, async (req, res) => {
  res.set('Cache-Control', 'no-store').set('Pragma', 'no-cache');
  const b = req.body || {};
  try {
    const grantType = one(b.grant_type);
    let out;
    if (grantType === 'authorization_code') {
      out = await exchangeCode({ code: one(b.code), clientId: one(b.client_id), redirectUri: one(b.redirect_uri), verifier: one(b.code_verifier), resource: one(b.resource) });
    } else if (grantType === 'refresh_token') {
      if (one(b.resource) && !sameResource(one(b.resource))) throw new OAuthError('invalid_target', `Use ${resourceUrl()}`);
      out = await refreshTokens({ refreshToken: one(b.refresh_token), clientId: one(b.client_id) });
    } else {
      throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
    }
    return res.json(out);
  } catch (e) {
    if (e instanceof OAuthError) return res.status(e.status || 400).json({ error: e.error, error_description: e.description });
    console.error('[mcp] token:', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

router.post('/oauth/revoke', form, async (req, res) => {
  try { await revokeByToken(one(req.body?.token)); } catch (e) { console.error('[mcp] revoke:', e.message); }
  return res.status(200).set('Cache-Control', 'no-store').json({});
});

/* ── The MCP endpoint ──────────────────────────────────────────────────── */
router.post('/mcp', handleMcp);
router.all('/mcp', (req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST' } }));

export default router;
