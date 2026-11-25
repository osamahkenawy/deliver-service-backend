/**
 * Deactivated drivers (fix of 2026-11-09, docs/driver-deactivate-fix-2026-11/NOTES.md).
 *
 * A company deactivates a driver in Drivers (PUT /api/drivers/:id with is_active 0). That used to
 * flip drivers.is_active only, so the driver could still sign in to the app, go online and keep a
 * plan seat. Now:
 *  - setDriverActive() switches the driver row and the driver's own login (users.is_active)
 *    together, sets the driver offline and drops their driver-app refresh tokens and push tokens.
 *  - Every sign-in and every signed-in call refuses a driver login whose driver profile is
 *    inactive, even when users.is_active is still 1 (rows deactivated before this fix, or a super
 *    admin switching every login of a company back on). drivers.is_active is the source of truth.
 *  - Plan seats skip those logins (seatUsersSql).
 */
import pool, { query } from './database.js';
import { logAudit } from './audit.js';

export const DRIVER_DEACTIVATED = 'DRIVER_DEACTIVATED';
export const DRIVER_DEACTIVATED_MESSAGE = 'Your driver account has been deactivated by your company. Please contact your manager.';

/** Body of every refusal. The released app (1.6.4) shows `message` on its login screen. */
export const driverDeactivatedBody = () => ({ success: false, code: DRIVER_DEACTIVATED, message: DRIVER_DEACTIVATED_MESSAGE });

/**
 * SQL that is 1 when the users row aliased `u` is a driver login (role driver) that has a driver
 * profile in its company and none of its profiles is active. A driver login without a profile is
 * left to users.is_active. Staff logins linked to a driver profile are never blocked by this.
 */
export function driverBlockedSql(u = 'u') {
  return `(${u}.role = 'driver'
    AND EXISTS (SELECT 1 FROM drivers dz WHERE dz.user_id = ${u}.id AND dz.tenant_id = ${u}.tenant_id)
    AND NOT EXISTS (SELECT 1 FROM drivers da WHERE da.user_id = ${u}.id AND da.tenant_id = ${u}.tenant_id AND da.is_active = 1))`;
}

/** WHERE condition for the logins that take a plan seat: active, not a merchant login, not a deactivated driver */
export function seatUsersSql(u = 'u') {
  return `${u}.is_active = 1 AND ${u}.role <> 'client' AND NOT ${driverBlockedSql(u)}`;
}

/** Whether a row's driver_blocked column (0/1, or a boolean) says the driver is blocked */
export const isBlocked = (v) => v === true || Number(v) === 1;

/**
 * Turn a driver on or off together with their own login. Safe to repeat (it also repairs a login
 * left on by an older deactivation). Returns null when the driver isn't in this company, else
 * { driver, changed, userId }.
 * Off: the driver goes offline, their login is switched off, every driver-app refresh token is
 * revoked and push tokens are switched off (the app registers its push token again at sign-in).
 * On: the login is switched back on, unless the driver deleted their account in the app.
 * Only a login with role driver is touched; a staff login linked to a driver profile keeps working.
 */
export async function setDriverActive({ tenantId, driverId, active, actorId = null, ip = null }) {
  const [driver] = await query(
    'SELECT id, user_id, is_active, full_name FROM drivers WHERE id = ? AND tenant_id = ?',
    [driverId, tenantId]
  );
  if (!driver) return null;
  const on = active ? 1 : 0;
  const changed = Boolean(Number(driver.is_active)) !== Boolean(on);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `UPDATE drivers SET is_active = ?${on ? '' : ", status = 'offline'"} WHERE id = ? AND tenant_id = ?`,
      [on, driver.id, tenantId]
    );
    if (driver.user_id) {
      await conn.query(
        `UPDATE users SET is_active = ? WHERE id = ? AND tenant_id = ? AND role = 'driver'${on ? " AND username NOT LIKE 'deleted-driver-%'" : ''}`,
        [on, driver.user_id, tenantId]
      );
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  if (!on) {
    // Older installs may not have these tables: the deactivation above already stands
    await query(
      'UPDATE driver_refresh_tokens SET revoked_at = NOW() WHERE (driver_id = ? OR user_id = ?) AND tenant_id = ? AND revoked_at IS NULL',
      [driver.id, driver.user_id || 0, tenantId]
    ).catch(() => {});
    if (driver.user_id) {
      await query('UPDATE device_tokens SET is_active = 0 WHERE user_id = ? AND tenant_id = ?', [driver.user_id, tenantId]).catch(() => {});
    }
  }
  if (changed) {
    logAudit({
      tenantId, userId: actorId, action: on ? 'driver.reactivated' : 'driver.deactivated',
      entityType: 'driver', entityId: driver.id, oldValue: { is_active: !on }, newValue: { is_active: !!on }, ip,
    }).catch(() => {});
  }
  return { driver: { ...driver, is_active: on }, changed, userId: driver.user_id || null };
}
