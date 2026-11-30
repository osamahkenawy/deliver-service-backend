/**
 * The dashboard's side of the Traseallo MCP sign in: /api/mcp-connect (signed in, dispatch.traseallo.com).
 * docs/mcp-2026-11-27/PLAN.md, MCP1 (Allow screen) and MCP3 (Connected AI apps).
 *  GET  /requests/:id         what the Allow screen shows: the app, where it sends you back, the account, what it may do
 *  POST /requests/:id/decide  { allow, write } → the address to send the browser back to the app (with a code, or access_denied)
 *  GET  /grants               connected AI apps: an admin sees the company's, everyone else their own
 *  DELETE /grants/:id         disconnect (your own, or anyone's for an admin)
 *  GET|PUT /settings          the company switches "Allow AI apps" for the team and for shops (admins change them; off ends
 *                             those connections)
 * Who may connect: admins and dispatchers (staff tools), and approved, switched on shops (their own orders). Drivers never.
 */
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { query, execute } from '../lib/database.js';
import {
  ensureMcpSchema, openRequest, decideRequest, createGrantWithCode, aiAppsSettings, aiAppsRefusal, revokeGrant, revokeTenantGrants, publicBase, resourceUrl, WRITE_TOOLS,
} from './store.js';
import { tenantTimeZone } from '../lib/tenant-time.js';
import { wall } from '../lib/ai-tools.js';

const router = express.Router();
router.use(authMiddleware);
router.use(async (req, res, next) => { try { await ensureMcpSchema(); next(); } catch (e) { console.error('[mcp] schema:', e.message); res.status(500).json({ success: false, message: 'Try again in a minute.' }); } });

const MESSAGES = {
  REQUEST_GONE: 'This sign in link is old or was used already. Start again from your AI app.',
  ROLE_CANNOT_CONNECT: 'Only admins, dispatchers and shops can connect an AI app.',
  SHIPPER_OFF: 'Your shop account is not active yet, so it can’t connect an AI app. Ask your courier.',
  AI_APPS_OFF: 'AI apps are switched off for your company. An admin can switch them on in Integrations › AI apps.',
  SHOPS_OFF: 'Your courier has not switched on AI apps for shops. Ask them to switch it on.',
  IMPERSONATING: 'You are signed in as someone else from the super admin console. Connect from your own account.',
};
const refuse = (res, status, code, extra = {}) => res.status(status).json({ success: false, code, message: MESSAGES[code], ...extra });

function withParams(base, params) {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, String(v));
  return u.toString();
}

async function accountOf(req) {
  const u = req.user;
  if (req.impersonatedBy) return { refused: 'IMPERSONATING' };
  const [t] = await query('SELECT name FROM tenants WHERE id = ?', [u.tenant_id]);
  if (['admin', 'dispatcher'].includes(u.role)) {
    return { kind: 'staff', name: u.full_name || u.username, company: t?.name || null, role: u.role, canWrite: true, isAdmin: u.role === 'admin' };
  }
  if (u.role === 'client') {
    const [c] = await query('SELECT * FROM clients WHERE user_id = ? AND tenant_id = ? ORDER BY id LIMIT 1', [u.id, u.tenant_id]);
    if (!c || !c.is_active || (c.approval && c.approval !== 'approved')) return { refused: 'SHIPPER_OFF' };
    return { kind: 'shipper', shipperId: c.id, name: c.company_name || c.full_name, company: t?.name || null, role: 'shipper', canWrite: true, isAdmin: false };
  }
  return { refused: 'ROLE_CANNOT_CONNECT' };
}

router.get('/requests/:id', async (req, res) => {
  try {
    const r = await openRequest(req.params.id);
    if (!r) return refuse(res, 404, 'REQUEST_GONE');
    const who = await accountOf(req);
    if (who.refused) return refuse(res, 403, who.refused);
    const off = await aiAppsRefusal(req.user.tenant_id, who.kind);
    if (off) return refuse(res, 403, off, { admin: who.isAdmin });
    const host = new URL(r.redirect_uri).host;
    const scopes = String(r.scopes).split(' ');
    return res.json({
      success: true,
      data: {
        app: { name: r.client_name || host, return_host: host },
        account: { kind: who.kind, name: who.name, company: who.company, role: who.role },
        scopes,
        can_write: who.canWrite && scopes.includes('orders.write'),
        can_assign: who.kind === 'staff' && scopes.includes('orders.assign'),
        seconds_left: Number(r.seconds_left) || 0,
      },
    });
  } catch (e) {
    console.error('[mcp-connect] request:', e.message);
    return res.status(500).json({ success: false, message: 'Try again in a minute.' });
  }
});

router.post('/requests/:id/decide', async (req, res) => {
  try {
    const r = await openRequest(req.params.id);
    if (!r) return refuse(res, 404, 'REQUEST_GONE');
    const who = await accountOf(req);
    if (who.refused) return refuse(res, 403, who.refused);
    const allow = req.body?.allow === true;
    if (!allow) {
      if (!(await decideRequest(r.id, req.user.id, 'deny'))) return refuse(res, 409, 'REQUEST_GONE');
      return res.json({ success: true, data: { redirect: withParams(r.redirect_uri, { error: 'access_denied', error_description: 'The person did not allow it', state: r.state, iss: publicBase() }) } });
    }
    const off = await aiAppsRefusal(req.user.tenant_id, who.kind);
    if (off) return refuse(res, 403, off, { admin: who.isAdmin });
    const asked = String(r.scopes).split(' ');
    const scopes = ['orders.read'];
    if (req.body?.write !== false && who.canWrite && asked.includes('orders.write')) scopes.push('orders.write');
    if (req.body?.assign !== false && who.kind === 'staff' && asked.includes('orders.assign')) scopes.push('orders.assign');
    if (asked.includes('offline_access')) scopes.push('offline_access');
    if (!(await decideRequest(r.id, req.user.id, 'allow'))) return refuse(res, 409, 'REQUEST_GONE');
    const { code } = await createGrantWithCode(r, { tenantId: req.user.tenant_id, userId: req.user.id, shipperId: who.shipperId, kind: who.kind, scopes });
    return res.json({ success: true, data: { redirect: withParams(r.redirect_uri, { code, state: r.state, iss: publicBase() }) } });
  } catch (e) {
    console.error('[mcp-connect] decide:', e.message);
    return res.status(500).json({ success: false, message: 'Try again in a minute.' });
  }
});

router.get('/grants', async (req, res) => {
  try {
    const admin = req.user.role === 'admin';
    const rows = await query(
      `SELECT g.id, g.kind, g.app_name, g.scopes, g.created_at, g.last_used_at, g.user_id, u.full_name AS person, u.role,
              COALESCE(c.company_name, c.full_name) AS shop,
              (SELECT COUNT(*) FROM mcp_calls k WHERE k.grant_id = g.id AND k.created_at > NOW() - INTERVAL 7 DAY) AS calls_7d
         FROM mcp_grants g JOIN users u ON u.id = g.user_id LEFT JOIN clients c ON c.id = g.shipper_id
        WHERE g.tenant_id = ? AND g.revoked_at IS NULL${admin ? '' : ' AND g.user_id = ?'}
        ORDER BY g.last_used_at IS NULL, g.last_used_at DESC, g.id DESC LIMIT 200`,
      admin ? [req.user.tenant_id] : [req.user.tenant_id, req.user.id]);
    return res.json({
      success: true,
      data: rows.map((g) => ({ id: g.id, kind: g.kind, app: g.app_name, person: g.kind === 'shipper' ? g.shop : g.person, role: g.kind === 'shipper' ? 'shipper' : g.role,
        can_write: String(g.scopes).split(' ').includes('orders.write'), can_assign: String(g.scopes).split(' ').includes('orders.assign'),
        since: g.created_at, last_used: g.last_used_at, calls_7d: Number(g.calls_7d) || 0, mine: Number(g.user_id) === Number(req.user.id) })),
    });
  } catch (e) {
    console.error('[mcp-connect] grants:', e.message);
    return res.status(500).json({ success: false, message: 'Try again in a minute.' });
  }
});

router.delete('/grants/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [g] = Number.isInteger(id) ? await query('SELECT id, user_id FROM mcp_grants WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL', [id, req.user.tenant_id]) : [];
    if (!g) return res.status(404).json({ success: false, message: 'This connection is not there any more.' });
    const admin = req.user.role === 'admin';
    if (!admin && Number(g.user_id) !== Number(req.user.id)) return res.status(403).json({ success: false, message: 'Only an admin can disconnect someone else.' });
    await revokeGrant(g.id, { by: req.user.id, reason: admin && Number(g.user_id) !== Number(req.user.id) ? 'admin' : 'user' });
    return res.json({ success: true });
  } catch (e) {
    console.error('[mcp-connect] disconnect:', e.message);
    return res.status(500).json({ success: false, message: 'Try again in a minute.' });
  }
});

/** Integrations › AI apps (MCP3, Figma B 907:401): the numbers, questions per day for 14 company days, the latest calls */
router.get('/summary', async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ success: false, message: 'Only an admin can open this.' });
    const tenantId = req.user.tenant_id;
    const tz = await tenantTimeZone(tenantId);
    const W = WRITE_TOOLS.map(() => '?').join(',');
    const [people] = await query('SELECT COUNT(DISTINCT user_id) AS n FROM mcp_grants WHERE tenant_id = ? AND revoked_at IS NULL', [tenantId]);
    const [week] = await query(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(tool = 'create_order' AND ok = 1), 0) AS made, MAX(created_at) AS last_at
         FROM mcp_calls WHERE tenant_id = ? AND created_at > NOW() - INTERVAL 7 DAY`, [tenantId]);
    const hours = await query(
      `SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:00:00') AS h, SUM(tool IN (${W})) AS act, SUM(tool NOT IN (${W})) AS look
         FROM mcp_calls WHERE tenant_id = ? AND created_at > NOW() - INTERVAL 15 DAY GROUP BY h`, [...WRITE_TOOLS, ...WRITE_TOOLS, tenantId]);
    const now = Date.now();
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const key = wall(tz, now - i * 86400000).slice(0, 10);
      if (!days.some((d) => d.day === key)) days.push({ day: key, look: 0, act: 0 });
    }
    for (const r of hours) {
      const key = wall(tz, Date.parse(`${String(r.h).replace(' ', 'T')}Z`)).slice(0, 10);
      const d = days.find((x) => x.day === key);
      if (d) { d.look += Number(r.look) || 0; d.act += Number(r.act) || 0; }
    }
    const recent = await query(
      `SELECT k.tool, k.ok, k.created_at, g.app_name, g.kind, u.full_name AS person, COALESCE(c.company_name, c.full_name) AS shop
         FROM mcp_calls k JOIN mcp_grants g ON g.id = k.grant_id JOIN users u ON u.id = g.user_id LEFT JOIN clients c ON c.id = g.shipper_id
        WHERE k.tenant_id = ? ORDER BY k.id DESC LIMIT 8`, [tenantId]);
    return res.json({
      success: true,
      data: {
        ...(await aiAppsSettings(tenantId)), url: resourceUrl(), timezone: tz,
        people: Number(people?.n) || 0, questions_7d: Number(week?.calls) || 0, orders_7d: Number(week?.made) || 0, last_used: week?.last_at || null,
        days,
        recent: recent.map((r) => ({ tool: r.tool, ok: !!r.ok, at: r.created_at, app: r.app_name, person: r.kind === 'shipper' ? r.shop : r.person,
          act: WRITE_TOOLS.includes(r.tool) })),
      },
    });
  } catch (e) {
    console.error('[mcp-connect] summary:', e.message);
    return res.status(500).json({ success: false, message: 'Try again in a minute.' });
  }
});

router.get('/settings', async (req, res) => {
  try { return res.json({ success: true, data: await aiAppsSettings(req.user.tenant_id) }); } catch (e) {
    console.error('[mcp-connect] settings:', e.message);
    return res.status(500).json({ success: false, message: 'Try again in a minute.' });
  }
});

router.put('/settings', async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ success: false, message: 'Only an admin can change this.' });
    const b = req.body || {};
    const sent = ['enabled', 'shops'].filter((k) => b[k] !== undefined);
    if (!sent.length || sent.some((k) => typeof b[k] !== 'boolean')) {
      return res.status(400).json({ success: false, message: 'Send enabled and/or shops, each true or false' });
    }
    const now = await aiAppsSettings(req.user.tenant_id);
    const next = { enabled: b.enabled ?? now.enabled, shops: b.shops ?? now.shops };
    const value = JSON.stringify(next);
    await execute('INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE `value` = ?, `type` = ?',
      [req.user.tenant_id, 'ai_apps', value, 'json', value, 'json']);
    // Off ends those connections at once: every one for the company switch, the shops' for the shops switch
    const ended = !next.enabled ? await revokeTenantGrants(req.user.tenant_id, { by: req.user.id, reason: 'company_off' })
      : !next.shops ? await revokeTenantGrants(req.user.tenant_id, { by: req.user.id, reason: 'shops_off', kind: 'shipper' }) : 0;
    return res.json({ success: true, data: { ...next, disconnected: ended } });
  } catch (e) {
    console.error('[mcp-connect] settings put:', e.message);
    return res.status(500).json({ success: false, message: 'Try again in a minute.' });
  }
});

export default router;
