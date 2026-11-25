/**
 * Limited super admins (owner, Nov 23 2026: "create a superadmin user this superadmin user can see only the companies
 * that [the owner] will assign it to him", for Ehab). A super admin with super_admins.limited = 1:
 *   - sees only the companies listed for them in super_admin_companies;
 *   - never sees orders (no Orders page or tab, no order lists, no "Log in as company", no adding company logins);
 *   - never sees billing (plan prices, invoices, payments, card or payment state);
 *   - may change features, labels, trial days, block or unblock, and notes of those companies;
 *   - may not Start fresh, delete, change plans, or open any platform page (Home, Inbox, Billing, System, ...).
 *
 * How it holds, twice: superAdminScopeGate runs in front of every /api/super-admin router (index.js), and the routers'
 * own super admin checks (verifySuperAdmin in super-admin.js, super-admin-enhanced.js, legal-pages.js) call
 * enforceScope too, with the token they read. Both read the token the same way (Authorization split on ' ', item 1), so a
 * header written another way cannot slip past one and reach the other. For a limited login only the paths in ALLOW go
 * through, and a path that names a company only for that login's companies (anything else is 404, as if the company did
 * not exist). The routes that list companies or return money read req.saScope to keep the list to those companies and
 * leave the money out. Only full super admins add or change limited ones (routes/super-admin-team.js). Every change a
 * limited login makes is written to the super admin audit log. A new password or switching off ends their sessions
 * (super_admins.sessions_after, compared with the token's iat).
 *
 * A super admin token is never a company login either (middleware/auth.js verifyToken refuses typed tokens), so a
 * limited login cannot reach the company routes as the users row that happens to have its id.
 */
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { query, execute } from './database.js';

let schemaReady = null;
/** super_admins.limited and the super_admin_companies table (idempotent, once per process) */
export function ensureScopeSchema() {
  schemaReady ||= (async () => {
    for (const col of ['limited TINYINT(1) NOT NULL DEFAULT 0', 'sessions_after INT UNSIGNED NULL']) {
      try {
        await execute(`ALTER TABLE super_admins ADD COLUMN ${col}`);
      } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e;
      }
    }
    await execute(`CREATE TABLE IF NOT EXISTS super_admin_companies (
        admin_id INT NOT NULL,
        tenant_id INT NOT NULL,
        added_by INT NULL,
        added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (admin_id, tenant_id),
        INDEX idx_sac_tenant (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

/**
 * What a super admin may see: { limited: false } for a full one, { limited: true, tenants: Set<number> } for a
 * limited one. Before the column exists nobody can be limited (only routes/super-admin-team.js makes them, after
 * ensureScopeSchema), so a missing column means full. Any other failure throws: the gate then refuses.
 */
export async function scopeOf(adminId) {
  let row;
  try {
    [row] = await query('SELECT limited FROM super_admins WHERE id = ?', [adminId]);
  } catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR') return { limited: false };
    throw e;
  }
  if (!row || !Number(row.limited)) return { limited: false };
  // From here any failure throws (the caller refuses): a limited login is never let through on an error
  const [s] = await query('SELECT sessions_after FROM super_admins WHERE id = ?', [adminId]);
  const rows = await query('SELECT tenant_id FROM super_admin_companies WHERE admin_id = ?', [adminId]);
  return {
    limited: true, adminId: Number(adminId), sessionsAfter: Number(s?.sessions_after) || 0,
    tenants: new Set(rows.map((r) => Number(r.tenant_id))),
  };
}

/** SQL for "this company id is one of the login's": `${col} IN (…)`, or a condition that is never true */
export function scopeSql(scope, col = 't.id') {
  if (!scope?.limited) return { sql: '1=1', params: [] };
  const ids = [...scope.tenants];
  if (!ids.length) return { sql: '1=0', params: [] };
  return { sql: `${col} IN (?)`, params: [ids] };
}

export const inScope = (scope, tenantId) => !scope?.limited || scope.tenants.has(Number(tenantId));

/**
 * What a limited login may call, by method and path under /api/super-admin. The number in `company` is the regex
 * group holding a company id, which must be one of the login's. Paths not here are refused.
 */
const ALLOW = [
  ['GET', /^\/session\/?$/],
  ['POST', /^\/login(\/verify|\/resend)?\/?$/],
  ['POST', /^\/console\/security\/two-step\/(send|confirm)\/?$/],
  ['GET', /^\/console\/(nav-counts|alerts|companies)\/?$/],
  ['GET', /^\/console\/companies\/(\d+)\/?$/, 1],
  ['GET', /^\/console\/companies\/(\d+)\/notes\/?$/, 1],
  ['POST', /^\/console\/companies\/(\d+)\/notes\/?$/, 1],
  ['DELETE', /^\/console\/companies\/(\d+)\/notes\/\d+\/?$/, 1],
  ['GET', /^\/search\/?$/],
  ['GET', /^\/modules\/?$/],
  ['GET', /^\/tenants\/(\d+)\/?$/, 1],
  ['GET', /^\/tenants\/(\d+)\/usage\/?$/, 1],
  ['POST', /^\/tenants\/(\d+)\/(modules|extend-trial|toggle-status)\/?$/, 1],
  ['GET', /^\/branding\/(\d+)\/?$/, 1],
  ['GET', /^\/barcodes\/tenant\/(\d+)\/?$/, 1],
  ['POST', /^\/barcodes\/tenant\/(\d+)\/generate\/?$/, 1],
  ['DELETE', /^\/barcodes\/\d+\/?$/], // the route checks the label belongs to one of the login's companies
];

/** Which ALLOW rule a request matches: { company: id | null } or null when it is not allowed */
export function allowedFor(method, path) {
  for (const [m, re, group] of ALLOW) {
    if (m !== method) continue;
    const hit = re.exec(path);
    if (hit) return { company: group ? Number(hit[group]) : null };
  }
  return null;
}

/** The token as every super admin router reads it (verifySuperAdmin): the Authorization header split on ' ', item 1 */
export const routerToken = (req) => req.headers.authorization?.split(' ')[1] || '';

/** The path under /api/super-admin, wherever in the router tree this runs */
const relPath = (req) => `${req.baseUrl || ''}${req.path || ''}`.replace(/^\/api\/super-admin/i, '') || '/';

/** A limited login's changes go to the super admin audit log (who, what path, the answer's status) */
function auditWrite(req, res, adminId) {
  const path = relPath(req).slice(0, 200); // now: Express gives req.url back its mount path later
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    execute(
      'INSERT INTO sa_audit_logs (admin_id, admin_name, action, entity_type, entity_id, details, ip_address, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [adminId, req.saScope?.name || null, 'limited_admin_change', 'tenant', req.saScope?.company ?? null,
        JSON.stringify({ method: req.method, path, status: res.statusCode }),
        req.ip || null, String(req.headers['user-agent'] || '').slice(0, 500)]
    ).catch(() => { /* the audit table may not exist yet */ });
  });
}

/**
 * The limited rules for one request and one decoded super admin token. Returns true to go on; otherwise it has answered.
 * Called by the gate and again by the routers' own super admin checks; the second call is free (req.saChecked).
 */
export async function enforceScope(req, res, decoded) {
  const id = Number(decoded?.id);
  if (!id) return true; // the caller refuses tokens without an id
  if (req.saChecked === id) return true;
  let scope;
  try {
    scope = await scopeOf(id);
  } catch (e) {
    console.error('[SA scope] could not read the login:', e.message);
    res.status(503).json({ success: false, error: 'Could not check your access. Try again in a moment.' });
    return false;
  }
  if (!scope.limited) { req.saChecked = id; return true; }

  // A token made in the same second as the change counts as before it (iat is whole seconds)
  if (scope.sessionsAfter && !(Number(decoded.iat) > scope.sessionsAfter)) {
    res.status(401).json({ success: false, error: 'Your password changed or your login was switched off. Sign in again.', code: 'SA_SESSION_ENDED' });
    return false;
  }
  const rule = allowedFor(req.method, relPath(req));
  if (!rule) {
    res.status(403).json({ success: false, error: 'Your login only opens the companies given to you.', code: 'SA_LIMITED' });
    return false;
  }
  if (rule.company !== null && !scope.tenants.has(rule.company)) {
    res.status(404).json({ success: false, error: 'Company not found' });
    return false;
  }
  req.saScope = { ...scope, company: rule.company };
  req.saChecked = id;
  if (req.method !== 'GET' && !req.saAudited) {
    req.saAudited = true;
    try {
      const [a] = await query('SELECT full_name, username FROM super_admins WHERE id = ?', [id]);
      req.saScope.name = a?.full_name || a?.username || null;
    } catch { /* the name is only for the log */ }
    auditWrite(req, res, id);
  }
  return true;
}

/**
 * In front of every /api/super-admin router. No token, a token that does not verify, or a token that is not a super
 * admin's: the routers answer as before (they read the same token and refuse it). A full super admin: unchanged. A
 * limited one: enforceScope.
 */
export async function superAdminScopeGate(req, res, next) {
  const token = routerToken(req);
  if (!token) return next();
  let decoded = null;
  try { decoded = jwt.verify(token, config.jwt.secret); } catch { return next(); }
  if (decoded?.type !== 'super_admin' || !decoded.id) return next();
  if (await enforceScope(req, res, decoded)) return next();
  return undefined;
}
