/**
 * role-areas.js: a role's pages, checked on the server too (Team, decision T4, Nov 10 2026; docs/simplify-2026-11/TEAM.md).
 *
 * A role is a list of module keys (roles.modules). Before this, the list only hid menu items: someone at dispatcher
 * level could still read a hidden page's data through the API. Now a dispatcher level user whose role leaves a page
 * out is refused that page's API too.
 *
 * Who is checked: role 'dispatcher' only (custom roles are always dispatcher level, routes/settings.js
 * resolveTeamRole). Admins, platform owners, drivers and merchants are never checked here. The role is the user's
 * role_id row, else the company's 'dispatcher' row, as /auth/session does for the menu. No row, or a row without a
 * module list, means no limit (as before); an empty list opens nothing, as in the menu.
 *
 * What is refused (only what the menu hides, so a page a person can open always works):
 *   - Cashflow: /api/wallet without 'wallet', /api/invoices without 'invoices', /api/cod without 'cod';
 *   - Reports: /api/reports (and /v2) without 'reports' or 'performance';
 *   - Imports: /api/imports without Dispatch ('dispatch', 'orders' or 'bulk-import');
 *   - changes only (not reads, which Dispatch needs for its lists and pickers): /api/drivers without 'drivers',
 *     /api/clients without 'clients', /api/orders and /api/dispatch without 'dispatch' or 'orders'.
 * Added Nov 11 2026 (audit of every address open to dispatchers, docs/role-gate-2026-11):
 *   - Driver earnings (a Cashflow tab, module 'wallet'): /api/driver-earnings and /api/driver-settlements without 'wallet';
 *   - Drivers: /api/driver-documents without 'drivers';
 *   - Dispatch: /api/run-sheets without Dispatch; changes only: /api/pickup, /api/packages, /api/multi-stop and
 *     /api/returns without Dispatch ('dispatch' or 'orders', or the page's own key: 'bulk-import', 'barcode', 'returns').
 * Zones, pricing, warehouses changes and settings are admin only on the server already.
 * Release 1.8e: canOpenMerchants and merchantTeam (who OKs merchant sign ups and hears about them) use the same rule.
 * Release 1.8f-f: /api/merchant-cases needs Merchants ('clients') or Cashflow ('cod'), reads too; canWorkCases checks
 * the same in its router and fails closed, canRecordCash is the /api/wallet rule for a case's record cash.
 */
import { query } from './database.js';
import { pickLang } from './merchant-signup-strings.js';

// The sidebar items a role can hold, and the module keys behind each (the menu reads these keys, legacyNav.js)
export const ROLE_AREAS = {
  dispatch: ['dashboard', 'orders', 'dispatch', 'live-map', 'shipment-tracking', 'bulk-import', 'returns'],
  drivers: ['drivers'],
  merchants: ['clients'],
  cashflow: ['wallet', 'invoices', 'cod'],
  reports: ['reports', 'performance'],
};
// Pages only admins open (menu roles ['admin'], and /api/settings, /api/pricing are admin only): never in a team role
export const ADMIN_ONLY_MODULES = ['zones', 'pricing', 'notifications', 'settings', 'integrations'];

/** A team role's module list as saved: known keys only, no admin only pages, no duplicates */
export function cleanTeamModules(modules) {
  const known = new Set([...Object.values(ROLE_AREAS).flat(), 'barcode']);
  return [...new Set((Array.isArray(modules) ? modules : []).map(String))].filter(m => known.has(m));
}
/** Which roles' module lists are team roles (admin, driver and client rows keep theirs) */
export const isTeamRoleSlug = (slug) => !['admin', 'driver', 'client', 'superadmin', 'super_admin'].includes(String(slug || ''));

const RULES = [
  { prefix: '/api/wallet', any: ['wallet'] },
  { prefix: '/api/invoices', any: ['invoices'] },
  { prefix: '/api/cod', any: ['cod'] },
  { prefix: '/api/reports', any: ['reports', 'performance'] },
  { prefix: '/api/imports', any: ['dispatch', 'orders', 'bulk-import'] },
  { prefix: '/api/drivers', any: ['drivers'], changesOnly: true },
  { prefix: '/api/clients', any: ['clients'], changesOnly: true },
  { prefix: '/api/orders', any: ['dispatch', 'orders'], changesOnly: true },
  // Dispatch › Chats (WhatsApp release A): reading and answering customers, and their shared locations as order pins
  { prefix: '/api/whatsapp/inbox', any: ['dispatch', 'orders'] },
  { prefix: '/api/dispatch', any: ['dispatch', 'orders'], changesOnly: true },
  // Nov 11 2026 audit (docs/role-gate-2026-11): the rest of what the menu hides
  { prefix: '/api/driver-earnings', any: ['wallet'] },
  { prefix: '/api/driver-settlements', any: ['wallet'] },
  { prefix: '/api/driver-documents', any: ['drivers'] },
  { prefix: '/api/run-sheets', any: ['dispatch', 'orders'] },
  { prefix: '/api/pickup', any: ['dispatch', 'orders'], changesOnly: true },
  { prefix: '/api/packages', any: ['dispatch', 'orders', 'bulk-import', 'barcode'], changesOnly: true },
  { prefix: '/api/multi-stop', any: ['dispatch', 'orders'], changesOnly: true },
  { prefix: '/api/returns', any: ['dispatch', 'orders', 'returns'], changesOnly: true },
  // Merchant Cases (release 1.8f-f, R4): Merchants or Cashflow, reads and changes; area 'merchants'. The router checks
  // again with canWorkCases, which fails closed
  { prefix: '/api/merchant-cases', any: ['clients', 'cod'] },
];
const AREA_OF = { wallet: 'cashflow', invoices: 'cashflow', cod: 'cashflow', reports: 'reports', performance: 'reports', drivers: 'drivers', clients: 'merchants' };

// The company's Dispatcher row changes rarely: keep it a minute (saving a role clears it)
const cache = new Map(); // `${tenantId}:${roleId || 'dispatcher'}` -> { modules, at }
const TTL = 60 * 1000;
export function forgetRoleModules(tenantId) {
  for (const k of cache.keys()) if (k.startsWith(`${tenantId}:`)) cache.delete(k);
}
const parse = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : null);

async function modulesOf(user) {
  const key = `${user.tenant_id}:${user.role_id || 'dispatcher'}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.modules;
  const [row] = user.role_id
    ? await query('SELECT modules FROM roles WHERE id = ? AND tenant_id = ?', [user.role_id, user.tenant_id])
    : await query("SELECT modules FROM roles WHERE tenant_id = ? AND slug = 'dispatcher' LIMIT 1", [user.tenant_id]);
  const list = row ? parse(row.modules) : null;
  const modules = Array.isArray(list) ? list : null; // no row or no list = no limit; an empty list opens nothing, as the menu
  cache.set(key, { modules, at: Date.now() });
  return modules;
}

/** Can this person read the company's money, the way /api/cod is open to them (release 1.8a: the Merchants list's
    money)? Admins and platform owners yes; a dispatcher level role only with Cashflow's merchant money ('cod') */
export async function canSeeCashflow(user) {
  if (!user) return false;
  if (['admin', 'superadmin', 'super_admin'].includes(user.role) || user.permissions?.platform_owner) return true;
  if (user.role !== 'dispatcher') return false;
  try { const modules = await modulesOf(user); return !modules || modules.includes('cod'); } catch { return false; }
}

/** Can this person open Merchants (module 'clients'), as the menu and the /api/clients gate decide? Admins and platform
    owners yes; a dispatcher level role only with Merchants (release 1.8e: who OKs or declines a sign up). Async: await it */
export async function canOpenMerchants(user) {
  if (!user) return false;
  if (['admin', 'superadmin', 'super_admin'].includes(user.role) || user.permissions?.platform_owner) return true;
  if (user.role !== 'dispatcher') return false;
  try { const modules = await modulesOf(user); return !modules || modules.includes('clients'); } catch { return false; }
}

/** Can this person work on merchant Cases (release 1.8f-f, R4, D159)? Merchants or Cashflow (canOpenMerchants or
    canSeeCashflow). False on any error. Async: await it */
export async function canWorkCases(user) {
  try { return (await canOpenMerchants(user)) || (await canSeeCashflow(user)); } catch { return false; }
}

/** Can this person record the cash a driver took (release 1.8f-f, R5: a case's record cash, the /api/wallet rule)? Admins
    and platform owners yes; a dispatcher level role whose module list holds 'wallet', or that has no list. False on any
    error. Async: await it */
export async function canRecordCash(user) {
  if (!user) return false;
  if (['admin', 'superadmin', 'super_admin'].includes(user.role) || user.permissions?.platform_owner) return true;
  if (user.role !== 'dispatcher') return false;
  try { const modules = await modulesOf(user); return !modules || modules.includes('wallet'); } catch { return false; }
}

/** The company's merchant team: active admins, and active dispatchers whose role includes Merchants (the same rule as
    roleAreaGate). They get the bell and the email about a new merchant sign up (release 1.8e, R5). Users have no
    language of their own, so lang is the company's (Settings default_language, else en). A failed role lookup leaves
    that dispatcher out. -> [{ id, name, email, lang }] */
export async function merchantTeam(tenantId) {
  const [users, [set]] = await Promise.all([
    query("SELECT id, tenant_id, role, role_id, full_name, username, email FROM users WHERE tenant_id = ? AND role IN ('admin', 'dispatcher') AND is_active = 1 ORDER BY id", [tenantId]),
    query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'default_language' LIMIT 1", [tenantId]).catch(() => []),
  ]);
  const lang = pickLang(set?.value) || 'en';
  const team = [];
  for (const u of users) {
    if (u.role === 'dispatcher') {
      let modules;
      try { modules = await modulesOf(u); } catch { continue; }
      if (modules && !modules.includes('clients')) continue;
    }
    team.push({ id: u.id, name: u.full_name || u.username || '', email: u.email || null, lang });
  }
  return team;
}

/** Express middleware, after sign in is read (index.js). Refuses a page's API that the person's role leaves out. */
export async function roleAreaGate(req, res, next) {
  try {
    const u = req.user;
    if (!u || u.role !== 'dispatcher' || u.permissions?.platform_owner || req.impersonatedBy) return next();
    // The path Express routes on, in lower case: Express sends /api/Clients and an absolute form target
    // (http://host/api/clients) to the same routes as /api/clients, so the rules match them too (release 1.8e review)
    const path = String(req.path || '').toLowerCase();
    const rule = RULES.find(r => path === r.prefix || path.startsWith(`${r.prefix}/`));
    if (!rule) return next();
    if (rule.changesOnly && ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const modules = await modulesOf(u);
    if (!modules || rule.any.some(m => modules.includes(m))) return next();
    return res.status(403).json({
      success: false,
      code: 'ROLE_PAGE_HIDDEN',
      area: AREA_OF[rule.any[0]] || 'dispatch',
      message: 'Your role doesn’t include this page. An admin can add it in Settings › Team and roles.',
    });
  } catch (err) {
    console.error('[role-areas] check failed:', err.message);
    return next(); // a failed check never locks people out
  }
}

