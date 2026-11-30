/**
 * auth-sessions.js: sign in sessions the server can end (Nov 18 2026, owner: "the driver remember password doesn't work
 * and the sessions never end for the driver and also for the staff in web portal").
 *
 * Before, a login was a 7 day JWT the server never looked at again: "Remember me" unticked only ended it when the browser
 * fully closed (phones and Chrome's "continue where you left off" never do), logout only cleared the cookie, a changed
 * password left every other sign in working, and the driver app had to sign in again every 7 days.
 *
 * Now each sign in (staff and drivers on the web, the driver app, merchants) has a row here and its token carries the
 * row's id (`sid`). The owner's rules:
 *   - Remember me unticked: ends after 30 minutes without use.
 *   - Remember me ticked: ends after 30 days without use (each use renews it).
 *   - The driver app (no box) is remembered.
 * "Use" on the web is what the person does: the dashboard sends X-Idle-Sec (seconds since the last click, key, touch or
 * scroll in any tab), so its background refreshes never keep a session alive. Every request of the app counts.
 * Logout ends the session; a new password ends the person's other sessions. Tokens from before (no sid) keep working
 * until their own 7 days are up.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { query, execute } from './database.js';

export const IDLE_SHORT_SEC = 30 * 60;          // Remember me unticked
export const IDLE_LONG_SEC = 30 * 24 * 60 * 60; // Remember me ticked, and the driver app
const TOUCH_EVERY_SEC = 60;                      // last_active is written at most once a minute
const nowSec = () => Math.floor(Date.now() / 1000);

let ready = null;
export function ensureAuthSessions() {
  if (!ready) {
    ready = execute(
      `CREATE TABLE IF NOT EXISTS auth_sessions (
         id CHAR(32) NOT NULL PRIMARY KEY,
         user_id INT NOT NULL,
         tenant_id INT NULL,
         remember TINYINT(1) NOT NULL DEFAULT 1,
         client VARCHAR(16) NOT NULL DEFAULT 'web',
         created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
         last_active BIGINT NOT NULL,
         revoked_at DATETIME NULL,
         revoke_reason VARCHAR(32) NULL,
         user_agent VARCHAR(255) NULL,
         ip VARCHAR(64) NULL,
         KEY idx_auth_sessions_user (user_id, revoked_at)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
    ).catch((err) => { ready = null; throw err; });
  }
  return ready;
}

/** The idle limit of a session, in seconds */
export const idleLimitOf = (remember) => (remember ? IDLE_LONG_SEC : IDLE_SHORT_SEC);

/**
 * What a login asks for: `remember` true/false from the web's box; a login without it (the driver app, an old page)
 * is remembered and counted as an app (every request is use).
 */
export function loginKind(body = {}) {
  const r = body?.remember;
  if (r === true || r === false) return { remember: r, client: 'web' };
  return { remember: true, client: 'app' };
}

/**
 * A new session for a user and a token that names it. user: { id, username, role, tenant_id, permissions }.
 * Without a user id (a merchant without a login row) the old token is made, with no session.
 */
export async function issueSessionToken(user, { remember = true, client = 'web', req = null } = {}) {
  const claims = { id: user.id, username: user.username, role: user.role, tenant_id: user.tenant_id, permissions: user.permissions };
  if (!user?.id) return { token: jwt.sign(claims, config.jwt.secret, { expiresIn: config.jwt.expiresIn }), session: null };
  await ensureAuthSessions();
  const sid = crypto.randomBytes(16).toString('hex');
  await execute(
    'INSERT INTO auth_sessions (id, user_id, tenant_id, remember, client, last_active, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [sid, user.id, user.tenant_id || null, remember ? 1 : 0, client, nowSec(),
      String(req?.headers?.['user-agent'] || '').slice(0, 255) || null, String(req?.ip || '').slice(0, 64) || null]
  );
  // The session row decides when it ends; the token only outlives it (a year for a remembered one, a day otherwise)
  const token = jwt.sign({ ...claims, sid }, config.jwt.secret, { expiresIn: remember ? '365d' : '1d' });
  return { token, session: { remember: !!remember, idle_minutes: Math.round(idleLimitOf(remember) / 60) } };
}

/** The auth cookie for a session: kept 30 days when remembered, else until the browser closes */
export function sessionCookie(res, token, remember) {
  res.cookie('auth_token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    ...(remember ? { maxAge: IDLE_LONG_SEC * 1000 } : {}),
  });
}

/**
 * Checks the session a token names, on every signed in request (authMiddleware). -> { ok: true } or
 * { ok: false, reason: 'ended' | 'idle' }. Records the use (at most once a minute).
 */
export async function checkSession(decoded, req) {
  await ensureAuthSessions();
  const [s] = await query('SELECT id, user_id, remember, client, last_active, revoked_at FROM auth_sessions WHERE id = ?', [String(decoded.sid)]);
  if (!s || s.revoked_at || Number(s.user_id) !== Number(decoded.id)) return { ok: false, reason: 'ended' };
  const now = nowSec();
  const last = Number(s.last_active) || 0;
  const limit = idleLimitOf(!!Number(s.remember));
  let activeAt = null;
  if (s.client === 'app') {
    // The app: every request is use, so a gap since the last one longer than the limit ends it
    if (now - last > limit) { await revokeSession(s.id, 'idle'); return { ok: false, reason: 'idle' }; }
    activeAt = now;
  } else {
    // The web: the page says when the person last clicked, typed, touched or scrolled (X-Idle-Sec, any tab); the page
    // itself signs out after a gap (lib/authSession.js), and a request without it (a download, a page load) is not use
    const h = String(req?.headers?.['x-idle-sec'] ?? '');
    if (/^\d{1,10}$/.test(h)) activeAt = Math.max(0, now - Number(h));
    if (now - Math.max(last, activeAt ?? 0) > limit) { await revokeSession(s.id, 'idle'); return { ok: false, reason: 'idle' }; }
  }
  if (activeAt != null && activeAt - last >= TOUCH_EVERY_SEC) {
    await execute('UPDATE auth_sessions SET last_active = ? WHERE id = ? AND last_active < ?', [activeAt, s.id, activeAt]);
  }
  return { ok: true };
}

export async function revokeSession(sid, reason = 'logout') {
  if (!sid) return;
  await ensureAuthSessions();
  await execute('UPDATE auth_sessions SET revoked_at = NOW(), revoke_reason = ? WHERE id = ? AND revoked_at IS NULL', [reason, String(sid)]);
}

/** A new password: ends every other session of the user (keepSid: the one that changed it), and the app's refresh tokens */
export async function revokeUserSessions(userId, { keepSid = null, reason = 'password' } = {}) {
  if (!userId) return;
  await ensureAuthSessions();
  await execute(
    `UPDATE auth_sessions SET revoked_at = NOW(), revoke_reason = ? WHERE user_id = ? AND revoked_at IS NULL${keepSid ? ' AND id <> ?' : ''}`,
    keepSid ? [reason, userId, String(keepSid)] : [reason, userId]
  );
  await execute('UPDATE driver_refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [userId]).catch(() => {});
  // AI app connections (Traseallo MCP, docs/mcp-2026-11-27) end with the sessions. Loaded on its own: no src/mcp, no change
  await import('../mcp/store.js').then((m) => m.revokeUserGrants(userId, reason)).catch(() => {});
}

/** The session ids in a request's tokens (cookie and Authorization), for logout */
export function sidsOfRequest(req) {
  const tokens = [req.cookies?.auth_token, String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '')].filter(Boolean);
  const sids = new Set();
  for (const t of tokens) {
    try { const d = jwt.verify(t, config.jwt.secret); if (d?.sid) sids.add(String(d.sid)); } catch { /* not a token */ }
  }
  return [...sids];
}

/** Logout: ends the sessions the request names (never fails the logout) */
export async function endRequestSessions(req) {
  for (const sid of sidsOfRequest(req)) await revokeSession(sid, 'logout').catch(() => {});
}

/** The 401 a request gets when its session has ended */
export const sessionEndedBody = (reason) => ({
  success: false, code: 'SESSION_EXPIRED', reason,
  message: reason === 'idle' ? 'You were signed out after a while without use. Please sign in again.' : 'Your session has ended. Please sign in again.',
});
