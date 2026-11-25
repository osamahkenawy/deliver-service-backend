/**
 * Driver privacy (2026-11-14). Several routers are mounted for drivers as well as staff (/api/packages, /api/multi-stop,
 * /api/uploads, /api/routing, …). Tenant scoping alone let any signed in driver read or change any order of the company.
 * A driver may now read or change only their own orders (orders.driver_id or orders.pickup_driver_id is their driver row,
 * the rule /api/tracking already uses), with their stops and packages, and only their own driver row. Staff (admin,
 * dispatcher, platform owner) are unchanged. staffOnly is for routes no driver client uses.
 */
import { query } from '../lib/database.js';
import { requireRole } from './auth.js';

export const staffOnly = requireRole('admin', 'dispatcher');
export const isStaff = (req) => ['admin', 'dispatcher'].includes(req.user?.role) || !!req.user?.permissions?.platform_owner;

/** The signed in driver's own driver row id (null when the account has none); asked once per request */
export async function myDriverId(req) {
  if (req._myDriverId !== undefined) return req._myDriverId;
  const [d] = await query('SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?', [req.user?.id, req.tenantId]);
  req._myDriverId = d ? d.id : null;
  return req._myDriverId;
}

/** True when every one of these orders is this driver's (delivery or pickup driver) */
export async function ownsOrders(req, orderIds) {
  const ids = [...new Set(orderIds.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0))];
  if (!ids.length) return false;
  const me = await myDriverId(req);
  if (!me) return false;
  const rows = await query(
    `SELECT id FROM orders WHERE id IN (${ids.map(() => '?').join(',')}) AND tenant_id = ? AND (driver_id = ? OR pickup_driver_id = ?)`,
    [...ids, req.tenantId, me, me],
  );
  return rows.length === ids.length;
}

const notYours = (res) => res.status(403).json({ success: false, code: 'NOT_YOUR_ORDER', message: 'This order isn’t assigned to you.' });
const failed = (res, e) => { console.error('[driver-scope]', e.message); return res.status(500).json({ success: false, message: 'Authorization check failed' }); };

/** Where a route's order comes from: an order id param, or the order of a package / stop param */
export const orderOf = {
  param: (name) => async (req) => req.params[name],
  package: (name) => async (req) => {
    const [p] = await query('SELECT order_id FROM packages WHERE id = ? AND tenant_id = ?', [req.params[name], req.tenantId]);
    return p ? p.order_id : null;
  },
  stop: (name) => async (req) => {
    const [s] = await query('SELECT order_id FROM order_stops WHERE id = ? AND tenant_id = ?', [req.params[name], req.tenantId]);
    return s ? s.order_id : null;
  },
};

/** Middleware: staff pass; a driver passes only for their own order. An unknown package or stop goes on to the route's own "not found". */
export function ownOrder(getOrderId) {
  return async (req, res, next) => {
    if (isStaff(req)) return next();
    try {
      const id = await getOrderId(req);
      if (id == null) return next();
      return (await ownsOrders(req, [id])) ? next() : notYours(res);
    } catch (e) { return failed(res, e); }
  };
}

/** Middleware: staff pass; a driver passes only for their own driver row (param `name`) */
export function ownDriver(name = 'id') {
  return async (req, res, next) => {
    if (isStaff(req)) return next();
    try {
      const me = await myDriverId(req);
      return me && String(me) === String(req.params[name])
        ? next()
        : res.status(403).json({ success: false, message: 'You can only change your own driver profile.' });
    } catch (e) { return failed(res, e); }
  };
}
