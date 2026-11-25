/**
 * Orders stop when the driving licence has ended (release 1.9c-b, D43; docs/drivers-1.9c-b-2026-11/SPEC.md).
 * A driver's licence has ended when they have licence papers (driver_documents doc_type 'license', not rejected), every one
 * of them has an end date, and the latest end date is before today where the company is. A driver with no licence paper, or
 * one without an end date, is not stopped (the Drivers list already asks for the missing paper).
 * Used by every way an order reaches a driver: assign and bulk assign (routes/orders.js), Dispatch's assign and auto assign
 * (routes/dispatch.js), the automatic assign job (lib/auto-assign.js) and the pickup driver (lib/pickup-assignment.js).
 */
import { query } from './database.js';
import { tenantTimeZone } from './tenant-time.js';
import { localDate } from './report-period.js';

export class LicenceError extends Error {
  constructor(driver, endedOn) {
    super(`${driver?.full_name || 'This driver'}'s driving licence ended on ${endedOn}. Add the new licence on the driver's Papers tab to give them orders again.`);
    this.status = 409;
    this.code = 'LICENCE_ENDED';
    this.ended_on = endedOn;
    this.driver_id = driver?.id ?? null;
    this.driver_name = driver?.full_name || null;
  }
  body() {
    return { success: false, code: this.code, message: this.message, ended_on: this.ended_on, driver_id: this.driver_id, driver_name: this.driver_name };
  }
}

/** Today where the company is, as YYYY-MM-DD */
export async function companyToday(tenantId, nowMs = Date.now()) {
  const tz = await tenantTimeZone(tenantId);
  const d = localDate(tz, nowMs);
  return `${d.y}-${String(d.m + 1).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
}

/**
 * SQL for "this driver's licence has not ended", for a drivers row aliased `d`; takes one parameter, today (YYYY-MM-DD).
 * NOT EXISTS over the driver's licence papers grouped: all dated and the latest before today.
 */
export const licenceOkSql = (d = 'd') => `NOT EXISTS (
  SELECT 1 FROM driver_documents ldd
  WHERE ldd.driver_id = ${d}.id AND ldd.tenant_id = ${d}.tenant_id AND ldd.doc_type = 'license' AND ldd.status <> 'rejected'
  GROUP BY ldd.driver_id
  HAVING SUM(ldd.expiry_date IS NULL) = 0 AND MAX(ldd.expiry_date) < ?)`;

const day = (v) => (v instanceof Date ? v.toISOString() : String(v || '')).slice(0, 10);

/** The company's drivers whose licence has ended: Map(driver_id → the end date YYYY-MM-DD). driverIds narrows it. */
export async function endedLicences(tenantId, { driverIds = null, today = null } = {}) {
  if (Array.isArray(driverIds) && !driverIds.length) return new Map();
  const t = today || await companyToday(tenantId);
  const rows = await query(
    `SELECT driver_id, MAX(expiry_date) AS ended_on
     FROM driver_documents
     WHERE tenant_id = ? AND doc_type = 'license' AND status <> 'rejected'${driverIds ? ' AND driver_id IN (?)' : ''}
     GROUP BY driver_id
     HAVING SUM(expiry_date IS NULL) = 0 AND MAX(expiry_date) < ?`,
    driverIds ? [tenantId, driverIds, t] : [tenantId, t]);
  return new Map(rows.map(r => [Number(r.driver_id), day(r.ended_on)]));
}

/** Throws a LicenceError when this driver's licence has ended (driver: { id, full_name }) */
export async function assertLicenceOk(tenantId, driver) {
  if (!driver?.id) return;
  const ended = await endedLicences(tenantId, { driverIds: [Number(driver.id)] });
  if (ended.has(Number(driver.id))) throw new LicenceError(driver, ended.get(Number(driver.id)));
}
