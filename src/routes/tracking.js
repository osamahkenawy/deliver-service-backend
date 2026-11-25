import express from 'express';
import { query, execute } from '../lib/database.js';
import { driverNextSteps, driverStepRefusal, isPast, stepName } from '../lib/driver-steps.js';
import rateLimit from 'express-rate-limit';
import { ensureRatingSchema, ratingStateOf, rateOrder, RatingError } from '../lib/driver-ratings.js';
import { authMiddleware, requireRole, verifyToken } from '../middleware/auth.js';

// The signed-in tracking routes are for drivers and staff (driver web app, scanning,
// Shipment Tracking). Merchants have their own /client-portal/tracking and must not be
// able to look up or change other orders here. GET /:token stays public.
const staffOrDriver = requireRole('admin', 'dispatcher', 'driver', 'superadmin');
const staffOnly = requireRole('admin', 'dispatcher', 'superadmin');

// Drivers act only on orders assigned to them, as the delivery or the pickup driver (the same
// rule as the driver app); staff can act on any order in the company. The token is an order
// tracking token or a package barcode, like the routes themselves accept.
async function driverOwnOrderOnly(req, res, next) {
  if (req.user?.role !== 'driver') return next();
  try {
    const token = String(req.params.token || '').trim();
    const [driver] = await query('SELECT id FROM drivers WHERE user_id = ? AND tenant_id = ?', [req.user.id, req.tenantId]);
    if (!driver) return res.status(403).json({ success: false, message: 'No driver profile linked to your account' });
    const cols = 'o.driver_id, o.pickup_driver_id, o.pickup_driver_explicit, o.pickup_status, o.status';
    let [row] = await query(`SELECT ${cols} FROM orders o WHERE o.tracking_token = ? AND o.tenant_id = ?`, [token, req.tenantId]);
    if (!row) {
      const up = token.toUpperCase();
      [row] = await query(
        `SELECT ${cols} FROM packages p JOIN orders o ON p.order_id = o.id
         WHERE (p.barcode = ? OR p.tracking_number = ?) AND p.tenant_id = ?`,
        [up, up, req.tenantId]
      );
    }
    if (!row) return next(); // unknown token: the route answers "not found" as before
    const isDelivery = row.driver_id != null && String(row.driver_id) === String(driver.id);
    const isPickup = row.pickup_driver_id != null && String(row.pickup_driver_id) === String(driver.id);
    if (!isDelivery && !isPickup) {
      return res.status(403).json({ success: false, code: 'NOT_YOUR_ORDER', message: 'This order isn’t assigned to you.' });
    }
    // An order with its own pickup driver: each driver changes only their part (viewing is fine)
    const split = isSplitOpen(row);
    req.driverPart = { driverId: driver.id, isDelivery, isPickup, split };
    if (req.method !== 'GET' && Number(row.pickup_driver_explicit) === 1) {
      if (split && isDelivery && !isPickup) {
        return res.status(409).json({ success: false, code: 'WAITING_FOR_PICKUP', message: 'Another driver is collecting this order first.' });
      }
      if (!split && isPickup && !isDelivery) {
        return res.status(403).json({ success: false, code: 'PICKUP_DRIVER_ONLY', message: 'Another driver delivers this order.' });
      }
    }
    return next();
  } catch (e) {
    console.error('[Tracking] driver order check:', e.message);
    return res.status(500).json({ success: false, message: 'Could not check the order' });
  }
}
import { sendSMS, interpolate } from '../lib/sms.js';
import { notifyOrderStatus, notifyCODCollected, notifyStatusChange } from '../lib/notify.js';
import { dispatchOrderWebhooks } from '../lib/webhook-dispatcher.js';
import { onOrderDelivered, onOrderReturned, onOrderFailed, onOrderPickedUp } from '../lib/order-lifecycle.js';
import { codCashReady, readCollectedAmount } from '../lib/cod-cash.js';
import { isSplitOpen, splitOpenSql } from '../lib/pickup-assignment.js';
import { ensureOutForDeliveryStatus, outForDeliveryReady, orderStepsReady } from '../lib/order-status.js';
import { atWarehouse, warehouseColumnsReady, atWarehouseSql, ensureWarehouseSchema } from '../lib/warehouses.js';
import { companyClock, stageRange, stageSql } from '../lib/orders-page.js';
import { warehouseFilter, ScopeError } from '../lib/user-warehouses.js';
import { getRoadDistance } from '../lib/routing.js';
import { distanceMeters } from '../lib/geo.js';
import { assertCanRetry, TriesError } from '../lib/delivery-tries.js';

const router = express.Router();

// GET /api/tracking/my-orders — DRIVER: my assigned orders (authenticated)
router.get('/my-orders', authMiddleware, staffOrDriver, async (req, res) => {
  try {
    // Find driver record linked to this user
    const [driver] = await query(
      'SELECT id, full_name, status FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (!driver) {
      return res.status(404).json({ success: false, message: 'No driver profile linked to your account' });
    }

    const { status: filterStatus } = req.query;
    let statusFilter = "('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')"; // active by default
    if (filterStatus === 'completed') statusFilter = "('delivered')";
    else if (filterStatus === 'failed')    statusFilter = "('failed','returned','cancelled')";
    else if (filterStatus === 'all')       statusFilter = "('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery','delivered','failed','returned','cancelled')";

    // No o.notes: that is the team's own note ("Internal note (your team only)"); the driver's note is
    // special_instructions
    const orders = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.master_tracking, o.status, o.order_type,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area,
              o.recipient_emirate, o.recipient_lat, o.recipient_lng,
              o.sender_name, o.sender_phone, o.sender_address, o.sender_lat, o.sender_lng,
              o.pickup_status, o.pickup_confirmed_at,
              o.is_multi_stop, o.total_stops, o.completed_stops,
              o.payment_method, o.cod_amount, o.delivery_fee,
              o.category, o.weight_kg, o.special_instructions,
              o.total_packages, o.delivered_packages,
              o.picked_up_at, o.delivered_at, o.failed_at, o.in_transit_at, ${outForDeliveryReady() ? 'o.out_for_delivery_at,' : ''}
              o.proof_of_delivery_url, o.signature_url,
              o.created_at, z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.driver_id = ? AND o.tenant_id = ? AND o.status IN ${statusFilter}
         AND NOT ${splitOpenSql('o')}
       ORDER BY FIELD(o.status, 'out_for_delivery','delivery_assigned','in_transit','picked_up','pickup_assigned','assigned','delivered','failed','returned','cancelled'), o.created_at DESC`,
      [driver.id, req.tenantId]
    );

    // Attach package list and stops to each order
    for (const order of orders) {
      try {
        order.packages = await query(
          'SELECT id, barcode, tracking_number, sequence, recipient_name, recipient_phone, address, area, status, cod_amount, cod_collected, stop_seq FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
          [order.id, req.tenantId]
        );
      } catch (_) { order.packages = []; }
      try {
        order.stops = await query(
          'SELECT id, sequence_number, stop_type, contact_name, contact_phone, address, area, emirate, lat, lng, status, cod_amount, cod_collected, special_instructions, package_id, arrived_at, completed_at, failed_at, failure_reason, proof_photo_url FROM order_stops WHERE order_id = ? AND tenant_id = ? ORDER BY sequence_number ASC',
          [order.id, req.tenantId]
        );
      } catch (_) { order.stops = []; }
    }

    // Quick stats — today (active = all current, delivered/failed/revenue = today by delivered_at/failed_at)
    const [statsRow] = await query(
      `SELECT
        SUM(CASE WHEN status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') THEN 1 ELSE 0 END) as active,
        SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN 1 ELSE 0 END) as delivered_today,
        SUM(CASE WHEN status = 'failed' AND DATE(failed_at) = CURDATE() THEN 1 ELSE 0 END) as failed_today,
        SUM(CASE WHEN status = 'delivered' AND DATE(delivered_at) = CURDATE() THEN delivery_fee ELSE 0 END) as revenue_today
       FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ? AND NOT ${splitOpenSql('o')}`,
      [driver.id, req.tenantId]
    );

    // Use driver_earnings for accurate today revenue if available
    let todayEarnings = 0;
    try {
      const [earnRow] = await query(
        `SELECT COALESCE(SUM(net_amount), 0) as total FROM driver_earnings WHERE driver_id = ? AND tenant_id = ? AND DATE(created_at) = CURDATE()`,
        [driver.id, req.tenantId]
      );
      if (parseFloat(earnRow?.total) > 0) todayEarnings = parseFloat(earnRow.total);
    } catch (_) {}
    if (todayEarnings > 0) statsRow.revenue_today = todayEarnings;

    // All-time stats
    const [allTime] = await query(
      `SELECT
        COUNT(*) as total_orders,
        SUM(status = 'delivered') as total_delivered,
        SUM(status = 'failed') as total_failed,
        SUM(CASE WHEN status = 'delivered' THEN delivery_fee ELSE 0 END) as total_revenue
       FROM orders WHERE driver_id = ? AND tenant_id = ?`,
      [driver.id, req.tenantId]
    );

    // Use driver_earnings for accurate all-time revenue if available
    try {
      const [allEarn] = await query(
        `SELECT COALESCE(SUM(net_amount), 0) as total FROM driver_earnings WHERE driver_id = ? AND tenant_id = ?`,
        [driver.id, req.tenantId]
      );
      if (parseFloat(allEarn?.total) > 0) allTime.total_revenue = parseFloat(allEarn.total);
    } catch (_) {}

    // Tab counts — all-time counts matching actually displayed orders per tab
    const [tabCounts] = await query(
      `SELECT
        SUM(status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')) as active,
        SUM(status = 'delivered') as delivered,
        SUM(status IN ('failed','returned','cancelled')) as failed
       FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ? AND NOT ${splitOpenSql('o')}`,
      [driver.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        driver: { id: driver.id, name: driver.full_name, status: driver.status },
        orders,
        stats: {
          active:    parseInt(statsRow?.active || 0),
          delivered: parseInt(statsRow?.delivered_today || 0),
          failed:    parseInt(statsRow?.failed_today || 0),
          revenue:   parseFloat(statsRow?.revenue_today || 0),
        },
        tabCounts: {
          active:    parseInt(tabCounts?.active || 0),
          delivered: parseInt(tabCounts?.delivered || 0),
          failed:    parseInt(tabCounts?.failed || 0),
        },
        allTimeStats: {
          total_orders:    parseInt(allTime?.total_orders || 0),
          total_delivered: parseInt(allTime?.total_delivered || 0),
          total_failed:    parseInt(allTime?.total_failed || 0),
          total_revenue:   parseFloat(allTime?.total_revenue || 0),
        },
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to load driver orders' });
  }
});

const TRACKING_TERMINAL = ['delivered', 'failed', 'returned', 'cancelled'];
// DATETIME/TIMESTAMP columns come back from lib/database.js as naive 'YYYY-MM-DD HH:mm:ss'
// strings holding UTC wall-clock time. Parse those as UTC explicitly: `new Date(naive)` would use
// the Node process timezone and shift every timeline entry / ETA (the frontend's
// parseServerDate also reads naive server strings as UTC).
const NAIVE_DATETIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const toIso = (v) => {
  if (!v) return null;
  let d;
  if (v instanceof Date) d = v;
  else if (typeof v === 'string' && NAIVE_DATETIME.test(v.trim())) d = new Date(v.trim().replace(' ', 'T') + 'Z');
  else d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * Status timeline for the tracking pages: oldest first, consecutive repeats of the same status
 * collapsed. Orders created by paths that don't log creation get a 'pending' entry at created_at.
 */
export function buildTrackingTimeline(statusLogs = [], createdAt = null) {
  const timeline = [];
  for (const l of statusLogs) {
    if (!l?.status) continue;
    if (timeline.length && timeline[timeline.length - 1].status === l.status) continue;
    const entry = { status: l.status, at: toIso(l.created_at) };
    if (l.note) entry.note = l.note;
    timeline.push(entry);
  }
  const created = toIso(createdAt);
  if (created && !timeline.some(e => e.status === 'pending')) {
    timeline.unshift({ status: 'pending', at: created });
  }
  return timeline;
}

// The parcel is with its driver on the way to the door (not waiting in a warehouse)
const onItsWay = (status, t = {}) => ['picked_up', 'in_transit', 'out_for_delivery'].includes(status) && !atWarehouse({ status, warehouse_id: t.warehouse_id });
// When it set off: out for delivery (from the warehouse or the pickup), else when it was collected
const setOffAt = (status, t = {}) => (status === 'out_for_delivery' ? t.out_for_delivery_at || t.in_transit_at || t.picked_up_at : t.picked_up_at || t.in_transit_at);

/**
 * ETA when one is already known: the order's estimated_delivery_at, else the time it set off + the
 * zone's estimated_minutes once the parcel is on its way. null for finished orders.
 */
export function computeTrackingEta(status, t = {}) {
  if (!status || TRACKING_TERMINAL.includes(status)) return { eta: null, eta_source: null };
  const est = toIso(t.estimated_delivery_at);
  if (est) return { eta: est, eta_source: 'estimated' };
  const minutes = Number(t.zone_estimated_minutes);
  const start = setOffAt(status, t);
  if (onItsWay(status, t) && start && Number.isFinite(minutes) && minutes > 0) {
    const startIso = toIso(start);
    const startMs = startIso ? new Date(startIso).getTime() : NaN;
    if (!Number.isNaN(startMs)) return { eta: new Date(startMs + minutes * 60000).toISOString(), eta_source: 'zone' };
  }
  return { eta: null, eta_source: null };
}

/* ── Public tracking page: who sees what ──
   Anyone holding the link (the recipient, or whoever they forward it to) used to see the driver's
   personal mobile and plate, the full street address and pin, a GPS point for every status, internal
   notes and the delivery fee. They now get what a recipient needs: the driver's first name and
   vehicle, the company's phone (the driver's mobile only when the company turns that on in
   Settings), the area, and failure reasons. Signed-in staff of the order's company (Quick Track)
   still get everything. */
const PUBLIC_NOTE_STATUSES = ['failed', 'returned', 'cancelled'];
// The company's colour logo as a link the public tracking page can load: an upload (/uploads/logos/…) through
// /api/file (nginx sends /api to the backend), an https link as it is, anything else not shown
function publicLogoUrl(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (/^https:\/\/[^\s"'<>]+$/i.test(v)) return v.slice(0, 500);
  const m = v.match(/^\/uploads\/(logos\/[A-Za-z0-9._/-]+)$/);
  return m && !m[1].includes('..') ? `/api/file?path=${encodeURIComponent(m[1])}` : null;
}
const LOCATION_FRESH_MS = 15 * 60 * 1000;

// Staff are recognised by the Authorization header their dashboard sends (Quick Track). Not by the
// session cookie: a signed in person opening a customer's link in the same browser got the staff
// view (driver mobile, plate, street address) and took it for what the customer sees.
async function staffTenantOf(req) {
  const token = req.headers.authorization?.split(' ')[1];
  const decoded = token ? verifyToken(token) : null;
  if (!decoded?.id) return null;
  const [user] = await query('SELECT tenant_id, role, is_active FROM users WHERE id = ?', [decoded.id]);
  if (!user?.is_active || ['driver', 'client'].includes(user.role)) return null;
  return user.tenant_id;
}

const round3 = (v) => (v === null || v === undefined || v === '' ? null : Math.round(parseFloat(v) * 1000) / 1000);

/** Minutes from the driver's live position to the door: road time from OSRM, else straight line at 25 km/h */
async function driverEtaMinutes(loc, lat, lng) {
  const la = parseFloat(lat), ln = parseFloat(lng);
  if (!loc || !Number.isFinite(la) || !Number.isFinite(ln) || (la === 0 && ln === 0)) return null;
  try {
    const r = await getRoadDistance(parseFloat(loc.lat), parseFloat(loc.lng), la, ln, { timeoutMs: 2500 });
    return Math.max(1, Math.round(r.duration_min));
  } catch {
    const m = distanceMeters(parseFloat(loc.lat), parseFloat(loc.lng), la, ln);
    return Number.isFinite(m) ? Math.max(1, Math.round((m * 1.3) / 1000 / 25 * 60)) : null;
  }
}

/* Road minutes from pickup to drop-off: the route stored at dispatch, else OSRM (remembered for an
   hour, as the page refreshes every 15 s), else the straight line at 25 km/h */
const routeMinutesCache = new Map();
async function routeMinutes(t) {
  const stored = Number(t.route_duration_min);
  if (Number.isFinite(stored) && stored > 0) return stored;
  const pts = [t.sender_lat, t.sender_lng, t.recipient_lat, t.recipient_lng].map(parseFloat);
  if (pts.some(v => !Number.isFinite(v)) || (pts[0] === 0 && pts[1] === 0) || (pts[2] === 0 && pts[3] === 0)) return null;
  const key = pts.join(',');
  const hit = routeMinutesCache.get(key);
  if (hit && Date.now() - hit.at < 3600000) return hit.minutes;
  let minutes = null;
  try {
    minutes = (await getRoadDistance(pts[0], pts[1], pts[2], pts[3], { timeoutMs: 2500 })).duration_min;
  } catch {
    const m = distanceMeters(pts[0], pts[1], pts[2], pts[3]);
    minutes = Number.isFinite(m) ? (m * 1.3) / 1000 / 25 * 60 : null;
  }
  if (routeMinutesCache.size > 2000) routeMinutesCache.clear();
  if (Number.isFinite(minutes) && minutes > 0) routeMinutesCache.set(key, { minutes, at: Date.now() });
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

/* ── The staff Tracking page (Nov 18 2026; docs/tracking-staff-2026-11, Figma RMbN "Simplify · Tracking" K1) ──
 * GET /api/tracking/board?stage=&limit= (admins and dispatchers): Today's journey. The company's open orders for today
 * by where they are now, and what finished today on the company's clock, then the chosen stage's orders. Open means
 * the Orders page's Current tab (not planned for a later day, lib/orders-page.js); a person limited to some warehouses
 * counts and sees only theirs. Registered before GET /:token, which would otherwise take "board" for a token.
 *   waiting           pending, confirmed
 *   going_to_pickup   assigned, accepted, pickup_assigned
 *   picked_up         picked_up, in_transit, delivery_assigned (at_warehouse: the ones waiting in a warehouse)
 *   out_for_delivery  out_for_delivery
 *   delivered         delivered or completed today; failed and returned: today (cancelled is left out)
 * Every order carries its expected time (computeTrackingEta: the order's own estimate, else the zone's minutes once it
 * is on its way; the order view adds the driver's live position) and late: that time has passed and it is still open.
 * counts.late: the open orders that are late, late_by_stage the same per open stage.
 * The list: late ones first, then the soonest expected, then the longest in the stage; finished stages newest first. */
const BOARD_OPEN = {
  waiting: ['pending', 'confirmed'],
  going_to_pickup: ['assigned', 'accepted', 'pickup_assigned'],
  picked_up: ['picked_up', 'in_transit', 'delivery_assigned'],
  out_for_delivery: ['out_for_delivery'],
};
const BOARD_DONE = { delivered: ['delivered', 'completed'], failed: ['failed'], returned: ['returned'] };
const BOARD_STAGES = [...Object.keys(BOARD_OPEN), ...Object.keys(BOARD_DONE)];
// Constant status names only (never user input) go into these IN lists
const statusIn = (list) => `o.status IN (${list.map(s => `'${s}'`).join(', ')})`;
const BOARD_CLOSED_AT = "(CASE o.status WHEN 'failed' THEN COALESCE(o.failed_at, o.updated_at) WHEN 'returned' THEN COALESCE(o.returned_at, o.updated_at)"
  + ' ELSE COALESCE(o.delivered_at, o.updated_at) END)';

/** The SQL (" AND …") and params of one stage */
function boardStageSql(stage, clock, range, stepsReady) {
  if (BOARD_OPEN[stage]) {
    const cur = stageSql('current', clock, null, { stepsReady });
    return { sql: `${cur.sql} AND ${statusIn(BOARD_OPEN[stage])}`, params: cur.params };
  }
  const st = stageSql(stage === 'delivered' ? 'completed' : 'incomplete', clock, range);
  return { sql: `${st.sql} AND ${statusIn(BOARD_DONE[stage])}`, params: st.params };
}

/** An order's expected time and lateness, from the columns the board reads */
function boardEta(row, nowMs) {
  const { eta } = computeTrackingEta(row.status, row);
  const open = !TRACKING_TERMINAL.includes(row.status);
  const etaMs = eta ? new Date(eta).getTime() : NaN;
  const late = open && Number.isFinite(etaMs) && etaMs < nowMs;
  return { eta, late, late_minutes: late ? Math.max(1, Math.round((nowMs - etaMs) / 60000)) : 0 };
}

router.get('/board', authMiddleware, staffOnly, async (req, res) => {
  try {
    const stage = BOARD_STAGES.includes(String(req.query.stage)) ? String(req.query.stage) : 'out_for_delivery';
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    let wf;
    try { wf = await warehouseFilter(req, null); }
    catch (err) { if (err instanceof ScopeError) return res.status(403).json({ success: false, code: err.code, message: err.message }); throw err; }
    await ensureWarehouseSchema().catch(() => {});
    const clock = await companyClock(req.tenantId);
    const range = stageRange('completed', {}, clock); // today on the company's calendar
    const stepsReady = orderStepsReady();
    const atW = atWarehouseSql('o');
    const ofd = outForDeliveryReady() ? 'o.out_for_delivery_at' : 'NULL';
    const wh = warehouseColumnsReady() ? 'o.warehouse_id' : 'NULL';
    const base = `FROM orders o WHERE o.tenant_id = ?${wf.sql}`;
    const baseParams = [req.tenantId, ...wf.params];

    // Counts per stage in one read
    const parts = BOARD_STAGES.map(s => [s, boardStageSql(s, clock, range, stepsReady)]);
    const pick = boardStageSql('picked_up', clock, range, stepsReady);
    parts.push(['at_warehouse', { sql: `${pick.sql} AND ${atW}`, params: pick.params }]);
    // (orders that finished before yesterday are skipped up front: updated_at moves on every change, and the day of
    // margin keeps this a superset whatever the database's clock zone; the stage rules above still decide)
    const [c] = await query(`SELECT ${parts.map(([k, p]) => `COALESCE(SUM(1 = 1${p.sql}), 0) AS ${k}`).join(', ')} ${base}
       AND (o.status NOT IN ('delivered', 'completed', 'failed', 'returned', 'cancelled') OR o.updated_at >= DATE_SUB(?, INTERVAL 1 DAY))`,
      [...parts.flatMap(([, p]) => p.params), ...baseParams, range.fromUtc]);
    const counts = Object.fromEntries(parts.map(([k]) => [k, Number(c?.[k]) || 0]));

    // Late: the open orders whose expected time has passed (only rows that can have one are read)
    const now = Date.now();
    const cur = stageSql('current', clock, null, { stepsReady });
    const timing = await query(
      `SELECT o.status, o.estimated_delivery_at, o.picked_up_at, o.in_transit_at, ${ofd} AS out_for_delivery_at, ${wh} AS warehouse_id,
              z.estimated_minutes AS zone_estimated_minutes
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id AND z.tenant_id = o.tenant_id
       WHERE o.tenant_id = ?${wf.sql}${cur.sql}
         AND (o.estimated_delivery_at IS NOT NULL OR o.status IN ('picked_up', 'in_transit', 'out_for_delivery'))
       LIMIT 5000`,
      [...baseParams, ...cur.params]);
    const lateBy = Object.fromEntries(Object.keys(BOARD_OPEN).map(k => [k, 0]));
    for (const r of timing) {
      if (!boardEta(r, now).late) continue;
      const k = Object.keys(BOARD_OPEN).find(s => BOARD_OPEN[s].includes(r.status));
      if (k) lateBy[k] += 1;
    }
    counts.late = Object.values(lateBy).reduce((a, b) => a + b, 0);

    // The chosen stage's orders
    const st = boardStageSql(stage, clock, range, stepsReady);
    const open = !!BOARD_OPEN[stage];
    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.status, o.order_type, o.recipient_name, o.recipient_area, o.recipient_emirate,
              o.calculated_distance_km, o.created_at, o.picked_up_at, o.in_transit_at, ${ofd} AS out_for_delivery_at,
              o.delivered_at, o.failed_at, o.returned_at, o.estimated_delivery_at, o.scheduled_at, o.updated_at,
              o.failure_reason, o.payment_method, o.cod_amount,
              o.driver_id, d.full_name AS driver_name, o.pickup_driver_id, pd.full_name AS pickup_driver_name,
              COALESCE(NULLIF(TRIM(c.company_name), ''), NULLIF(TRIM(c.full_name), ''), NULLIF(TRIM(o.sender_name), '')) AS merchant,
              ${wh} AS warehouse_id, ${warehouseColumnsReady() ? '(SELECT w.name FROM warehouses w WHERE w.id = o.warehouse_id)' : 'NULL'} AS warehouse_name,
              ${atW} AS at_warehouse, z.estimated_minutes AS zone_estimated_minutes, z.name AS zone_name,
              (SELECT MAX(sl.created_at) FROM order_status_logs sl WHERE sl.order_id = o.id AND sl.status = o.status) AS status_at,
              (SELECT sl.note FROM order_status_logs sl WHERE sl.order_id = o.id AND sl.status = 'failed' ORDER BY sl.created_at DESC, sl.id DESC LIMIT 1) AS failed_note
       FROM orders o
       LEFT JOIN drivers d ON d.id = o.driver_id
       LEFT JOIN drivers pd ON pd.id = o.pickup_driver_id
       LEFT JOIN clients c ON c.id = o.client_id
       LEFT JOIN zones z ON z.id = o.zone_id AND z.tenant_id = o.tenant_id
       WHERE o.tenant_id = ?${wf.sql}${st.sql}
       ORDER BY ${open ? 'o.created_at ASC, o.id ASC' : `${BOARD_CLOSED_AT} DESC, o.id DESC`}
       LIMIT ${open ? 400 : limit}`,
      [...baseParams, ...st.params]);
    let orders = rows.map(r => {
      const e = boardEta(r, now);
      const dist = parseFloat(r.calculated_distance_km);
      return {
        id: r.id, order_number: r.order_number, tracking_token: r.tracking_token, status: r.status, order_type: r.order_type,
        recipient_name: r.recipient_name, area: r.recipient_area || r.zone_name || null, region: r.recipient_emirate || null,
        distance_km: Number.isFinite(dist) && dist > 0 ? Math.round(dist * 10) / 10 : null,
        merchant: r.merchant || null,
        driver_id: r.driver_id, driver_name: r.driver_name || null,
        pickup_driver_name: r.pickup_driver_id && r.pickup_driver_id !== r.driver_id ? r.pickup_driver_name || null : null,
        at_warehouse: !!Number(r.at_warehouse), warehouse_name: r.warehouse_name || null,
        created_at: toIso(r.created_at), status_at: toIso(r.status_at) || toIso(r.updated_at),
        picked_up_at: toIso(r.picked_up_at), out_for_delivery_at: toIso(r.out_for_delivery_at),
        delivered_at: toIso(r.delivered_at), failed_at: toIso(r.failed_at), returned_at: toIso(r.returned_at),
        // When: the company's wall clock as typed (not UTC), shown as it is
        scheduled_at: r.scheduled_at ? String(r.scheduled_at).replace('T', ' ').slice(0, 16) : null,
        failure_reason: r.status === 'failed' || r.status === 'returned' ? (r.failure_reason || r.failed_note || null) : null,
        payment_method: r.payment_method, cod_amount: r.cod_amount == null ? null : Number(r.cod_amount),
        ...e,
      };
    });
    if (open) {
      const ms = (v) => (v ? new Date(v).getTime() : Infinity);
      orders.sort((a, b) => (Number(b.late) - Number(a.late))
        || (a.late && b.late ? b.late_minutes - a.late_minutes : 0)
        || (ms(a.eta) - ms(b.eta))
        || (ms(a.status_at) - ms(b.status_at)));
      orders = orders.slice(0, limit);
    }
    return res.json({
      success: true,
      data: {
        today: clock.today, timezone: clock.tz, currency: clock.currency, now: new Date(now).toISOString(),
        counts, late_by_stage: lateBy, stage, stage_total: counts[stage] || 0, orders,
      },
    });
  } catch (err) {
    console.error('[Tracking] board error:', err);
    return res.status(500).json({ success: false, message: 'Could not load the tracking board' });
  }
});

// GET /api/tracking/:token — PUBLIC (no auth needed for customers)
router.get('/:token', async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.tenant_id, o.order_number, o.status, o.order_type, o.recipient_name,
              o.recipient_address, o.recipient_area, o.recipient_emirate,
              o.recipient_lat, o.recipient_lng, o.scheduled_at,
              o.picked_up_at, o.delivered_at,
              o.payment_method, o.cod_amount, o.delivery_fee,
              d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
              (o.pickup_driver_explicit = 1 AND o.pickup_driver_id IS NOT NULL
                 AND (o.driver_id IS NULL OR o.pickup_driver_id <> o.driver_id)) AS collected_by_other,
              ${warehouseColumnsReady() ? 'o.warehouse_id' : 'NULL AS warehouse_id'}
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE o.tracking_token = ?`,
      [req.params.token]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Tracking token not found' });

    const statusLogs = await query(
      'SELECT status, note, lat, lng, created_at FROM order_status_logs WHERE order_id = (SELECT id FROM orders WHERE tracking_token = ?) ORDER BY created_at ASC',
      [req.params.token]
    );

    // Get latest driver location if order is on its way
    let driverLocation = null;
    // (a parcel another driver collected shows its delivery driver only once they're out to deliver it;
    // one waiting in a warehouse shows no driver)
    if (onItsWay(order.status, order) && (order.status !== 'picked_up' || !Number(order.collected_by_other))) {
      const [loc] = await query(
        `SELECT dl.lat, dl.lng, dl.recorded_at FROM driver_locations dl
         JOIN orders oo ON oo.driver_id = dl.driver_id
         WHERE oo.tracking_token = ? ORDER BY dl.recorded_at DESC LIMIT 1`,
        [req.params.token]
      );
      driverLocation = loc || null;
    }

    // Include packages
    let packages = [];
    try {
      packages = await query(
        `SELECT p.barcode, p.tracking_number, p.sequence, p.description, p.weight_kg AS weight, p.weight_kg, p.dimensions,
                p.recipient_name, p.status
         FROM packages p JOIN orders o2 ON p.order_id = o2.id
         WHERE o2.tracking_token = ? ORDER BY p.sequence ASC`,
        [req.params.token]
      );
    } catch (_) {}

    // Timeline + ETA (read separately so a schema difference can never break tracking itself)
    let timing = {};
    try {
      [timing = {}] = await query(
        `SELECT o.created_at, o.picked_up_at, o.in_transit_at, ${outForDeliveryReady() ? 'o.out_for_delivery_at' : 'NULL AS out_for_delivery_at'}, o.estimated_delivery_at,
                o.sender_lat, o.sender_lng, o.recipient_lat, o.recipient_lng, o.route_duration_min,
                z.estimated_minutes AS zone_estimated_minutes
         FROM orders o
         LEFT JOIN zones z ON z.id = o.zone_id AND z.tenant_id = o.tenant_id
         WHERE o.tracking_token = ?`,
        [req.params.token]
      );
    } catch (_) { timing = {}; }
    let { eta, eta_source } = computeTrackingEta(order.status, { ...timing, picked_up_at: order.picked_up_at || timing.picked_up_at, warehouse_id: order.warehouse_id });
    // The planned time (the order's estimate, else the zone's minutes): staff see "late" against it, as on the Tracking board.
    // A delivered order keeps the plan it had while out for delivery, to say whether it came on time
    const plannedEta = eta || (['delivered', 'completed'].includes(order.status)
      ? computeTrackingEta('out_for_delivery', { ...timing, picked_up_at: order.picked_up_at || timing.picked_up_at, warehouse_id: null }).eta
      : null);
    // On the way with a fresh driver position: the ETA comes from where the driver actually is
    const fresh = driverLocation?.recorded_at
      && Date.now() - new Date(String(driverLocation.recorded_at).replace(' ', 'T') + 'Z').getTime() < LOCATION_FRESH_MS;
    if (['in_transit', 'out_for_delivery'].includes(order.status) && driverLocation && fresh) {
      const minutes = await driverEtaMinutes(driverLocation, order.recipient_lat, order.recipient_lng);
      if (minutes) { eta = new Date(Date.now() + minutes * 60000).toISOString(); eta_source = 'driver'; }
    }
    // On the way with nothing else to go on: when it left plus the road time from pickup to the door
    // (not after a warehouse: the road from the pickup says nothing then)
    const leftAt = toIso(order.status === 'out_for_delivery' ? timing.out_for_delivery_at || timing.in_transit_at : timing.in_transit_at || timing.picked_up_at || order.picked_up_at);
    if (!eta && onItsWay(order.status, order) && order.warehouse_id == null && leftAt) {
      const minutes = await routeMinutes(timing).catch(() => null);
      if (minutes) { eta = new Date(new Date(leftAt).getTime() + Math.ceil(minutes) * 60000).toISOString(); eta_source = 'route'; }
    }
    // An estimate already behind us reads as broken, so none is shown until a better one exists. Signed in staff (the
    // Tracking page, Nov 18 2026) still get it, marked eta_passed, to see that the order is late
    let passed = null;
    if (eta && eta_source !== 'driver' && new Date(eta).getTime() < Date.now()) { passed = { eta, eta_source }; eta = null; eta_source = null; }

    const [company] = await query(
      `SELECT t.name, t.phone, t.currency, t.logo_url,
              (SELECT s.\`value\` FROM settings s WHERE s.tenant_id = t.id AND s.\`key\` = 'tracking_show_driver_phone') AS show_driver_phone
       FROM tenants t WHERE t.id = ?`,
      [order.tenant_id]
    ).catch(() => [{}]);
    const { tenant_id: tenantId, collected_by_other: _collectedByOther, warehouse_id: _warehouseId, ...base } = order;
    // Rating the driver (release 1.9a, D50): can the customer rate, or what they gave; its own query, so a missing
    // column never breaks the page
    let rating = null;
    try {
      await ensureRatingSchema();
      const [rr] = await query('SELECT status, driver_id, driver_rating, review_comment, review_tags, delivered_at FROM orders WHERE tracking_token = ?', [req.params.token]);
      rating = await ratingStateOf(rr);
    } catch (_) { rating = null; }
    const companyInfo = { name: company?.name || null, phone: company?.phone || null, currency: company?.currency || null, logo: publicLogoUrl(company?.logo_url) };
    // The shop the order comes from ("Your order from Layla Boutique"): a business name only, never a
    // private sender's own name (read separately so it can never break tracking)
    let merchantName = null;
    try {
      const [m] = await query(
        `SELECT COALESCE(NULLIF(TRIM(c.company_name), ''), CASE WHEN c.type <> 'individual' THEN NULLIF(TRIM(c.full_name), '') END) AS name
           FROM orders o JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id
          WHERE o.tracking_token = ?`,
        [req.params.token]
      );
      merchantName = m?.name ? String(m.name).slice(0, 120) : null;
    } catch (_) { merchantName = null; }

    // Proof of delivery: who took the parcel ("Received by: …" on the delivered entry), and only that
    // part of the note (notes are otherwise staff-only)
    const deliveredNote = [...statusLogs].reverse().find(l => l.status === 'delivered' && /^Received by:/.test(String(l.note || '')))?.note;
    const receivedBy = deliveredNote ? String(deliveredNote).replace(/^Received by:\s*/, '').split(' · ')[0].trim().slice(0, 120) || null : null;
    if ((await staffTenantOf(req).catch(() => null)) === tenantId) {
      const timeline = buildTrackingTimeline(statusLogs, timing.created_at);
      // The Tracking page (Nov 18 2026): where the driver is while still going to pick the parcel up, or about to leave
      // a hub with it (customers see the driver only once it is on its way)
      let staffLocation = driverLocation;
      if (!staffLocation && ['assigned', 'accepted', 'pickup_assigned', 'delivery_assigned'].includes(order.status)) {
        try {
          const [loc] = await query(
            `SELECT dl.lat, dl.lng, dl.recorded_at FROM driver_locations dl
             JOIN orders oo ON dl.driver_id = (CASE WHEN oo.status = 'pickup_assigned' THEN oo.pickup_driver_id ELSE oo.driver_id END)
             WHERE oo.tracking_token = ? ORDER BY dl.recorded_at DESC LIMIT 1`,
            [req.params.token]
          );
          staffLocation = loc || null;
        } catch (_) { staffLocation = null; }
      }
      return res.json({ success: true, data: { ...base, company: companyInfo, merchant_name: merchantName, received_by: receivedBy, status_logs: statusLogs, timeline,
        eta: eta || passed?.eta || null, eta_source: eta ? eta_source : passed?.eta_source || null, eta_passed: !eta && !!passed,
        planned_eta: plannedEta || null, driver_location: staffLocation, packages, rating } });
    }

    const showDriverPhone = String(company?.show_driver_phone) === 'true';
    const publicLogs = statusLogs.map(l => ({
      status: l.status, created_at: l.created_at,
      note: PUBLIC_NOTE_STATUSES.includes(l.status) ? l.note : null,
    }));
    const { driver_phone, vehicle_plate, recipient_address, delivery_fee, recipient_lat, recipient_lng, driver_name, ...rest } = base;
    return res.json({ success: true, data: {
      ...rest,
      driver_name: driver_name ? String(driver_name).trim().split(/\s+/)[0] : null,
      driver_phone: showDriverPhone ? driver_phone : null,
      vehicle_plate: showDriverPhone ? vehicle_plate : null,
      recipient_address: null,
      recipient_lat: round3(recipient_lat), recipient_lng: round3(recipient_lng),
      company: companyInfo,
      merchant_name: merchantName,
      received_by: receivedBy,
      status_logs: publicLogs,
      timeline: buildTrackingTimeline(publicLogs, timing.created_at),
      eta, eta_source, driver_location: driverLocation, packages, rating,
    } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Tracking failed' });
  }
});

// POST /api/tracking/:token/rate — PUBLIC: the customer rates the driver of a delivered order (release 1.9a, D50).
// The order's secret tracking token is the only key; one rating per order, within 14 days; nothing personal comes back.
const rateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: { success: false, code: 'TOO_MANY', message: 'Too many tries. Please try again later.' },
});
router.post('/:token/rate', rateLimiter, async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    const [order] = token ? await query('SELECT id, tenant_id FROM orders WHERE tracking_token = ?', [token]) : [];
    if (!order) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Tracking link not found' });
    const { stars, tags, comment } = req.body || {};
    const r = await rateOrder({ tenantId: order.tenant_id, orderId: order.id, stars, tags, comment, source: 'customer' });
    return res.json({ success: true, data: { rated: true, stars: r.stars, tags: r.tags, comment: r.comment } });
  } catch (err) {
    if (err instanceof RatingError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[Tracking] rate error:', err);
    return res.status(500).json({ success: false, message: 'Could not save your rating' });
  }
});

// GET /api/tracking — search by order number (authenticated)
router.get('/', authMiddleware, staffOnly, async (req, res) => {
  try {
    const { order_number } = req.query;
    if (!order_number) return res.status(400).json({ success: false, message: 'order_number required' });
    const [order] = await query(
      'SELECT id, order_number, tracking_token, status FROM orders WHERE order_number = ? AND tenant_id = ?',
      [order_number, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    return res.json({ success: true, data: order });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Search failed' });
  }
});

// GET /api/tracking/:token/order — DRIVER: full order data (authenticated)
// Supports BOTH order tracking tokens AND package barcodes
router.get('/:token/order', authMiddleware, staffOrDriver, driverOwnOrderOnly, async (req, res) => {
  try {
    const token = req.params.token;
    let scannedPackageId = null;

    // 1. Try order tracking_token first
    let [order] = await query(
      `SELECT o.*,
              d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
              z.name as zone_name,
              c.full_name as client_name
       FROM orders o
       LEFT JOIN drivers d  ON o.driver_id  = d.id
       LEFT JOIN zones   z  ON o.zone_id    = z.id
       LEFT JOIN clients c  ON o.client_id  = c.id
       WHERE o.tracking_token = ? AND o.tenant_id = ?`,
      [token, req.tenantId]
    );

    // 2. If not found, try package barcode lookup
    if (!order) {
      const [pkg] = await query(
        `SELECT p.*, o2.tracking_token as order_token
         FROM packages p JOIN orders o2 ON p.order_id = o2.id
         WHERE p.barcode = ? AND p.tenant_id = ?`,
        [token, req.tenantId]
      );
      if (pkg) {
        scannedPackageId = pkg.id;
        [order] = await query(
          `SELECT o.*,
                  d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
                  z.name as zone_name,
                  c.full_name as client_name
           FROM orders o
           LEFT JOIN drivers d  ON o.driver_id  = d.id
           LEFT JOIN zones   z  ON o.zone_id    = z.id
           LEFT JOIN clients c  ON o.client_id  = c.id
           WHERE o.id = ? AND o.tenant_id = ?`,
          [pkg.order_id, req.tenantId]
        );
      }
    }

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const items = await query('SELECT * FROM order_items WHERE order_id = ?', [order.id]);
    const statusLogs = await query(
      'SELECT sl.*, u.full_name as changed_by_name FROM order_status_logs sl LEFT JOIN users u ON sl.changed_by = u.id WHERE sl.order_id = ? ORDER BY sl.created_at ASC',
      [order.id]
    );
    const scanLogs = await query(
      'SELECT * FROM order_scan_logs WHERE order_id = ? ORDER BY scanned_at DESC LIMIT 20',
      [order.id]
    ).catch(() => []);
    const packages = await query(
      'SELECT id, barcode, tracking_number, sequence, description, weight, dimensions, recipient_name, recipient_phone, address, area, status, cod_amount, cod_collected FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
      [order.id, req.tenantId]
    ).catch(() => []);

    // Fetch order_stops (multi-stop delivery points)
    const stops = await query(
      'SELECT * FROM order_stops WHERE order_id = ? AND tenant_id = ? ORDER BY sequence_number ASC',
      [order.id, req.tenantId]
    ).catch(() => []);

    // A driver doesn't get the team's own note ("Internal note (your team only)", orders.notes); the
    // driver's note is special_instructions. Staff still see it here.
    if (req.user?.role === 'driver') delete order.notes;

    return res.json({
      success: true,
      data: { ...order, items, status_logs: statusLogs, scan_logs: scanLogs, packages, stops, next_statuses: driverNextSteps(order) },
      scanned_package_id: scannedPackageId,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

// POST /api/tracking/:token/scan — log a scan event (driver/warehouse)
// Supports BOTH order tracking tokens AND package barcodes
router.post('/:token/scan', authMiddleware, staffOrDriver, driverOwnOrderOnly, async (req, res) => {
  try {
    const { scan_type = 'driver_scan', lat, lng, note } = req.body;
    const token = req.params.token.trim();

    // 1. Try order lookup first
    let [order] = await query(
      'SELECT * FROM orders WHERE tracking_token = ? AND tenant_id = ?',
      [token, req.tenantId]
    );

    // 2. If not an order token, try package barcode lookup
    let pkg = null;
    if (!order) {
      const upperToken = token.toUpperCase();
      [pkg] = await query(
        `SELECT p.*, o.id as parent_order_id, o.order_number, o.status as order_status,
                o.recipient_phone as order_recipient_phone, o.recipient_name as order_recipient_name
         FROM packages p
         JOIN orders o ON p.order_id = o.id
         WHERE (p.barcode = ? OR p.tracking_number = ?) AND p.tenant_id = ?`,
        [upperToken, upperToken, req.tenantId]
      );
      if (pkg) {
        // Synthesize order reference from package's parent order
        order = {
          id: pkg.parent_order_id,
          tenant_id: req.tenantId,
          order_number: pkg.order_number,
          status: pkg.order_status,
          recipient_phone: pkg.order_recipient_phone,
          recipient_name: pkg.order_recipient_name,
        };
      }
    }

    if (!order) return res.status(404).json({ success: false, message: 'Order or package not found for this barcode' });

    // Log the scan — include package_id if this was a package scan
    await execute(
      `INSERT INTO order_scan_logs (order_id, package_id, tenant_id, scanned_by, scan_type, lat, lng, note, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [order.id, pkg?.id || null, req.tenantId, req.user?.id || null, scan_type, lat || null, lng || null, note || null]
    ).catch(() => {});

    // Auto-status transitions on certain scan types
    let newOrderStatus = null;
    let newPkgStatus = null;
    const autoTransitions = {
      warehouse_in:   { from: ['pending'],              to: 'confirmed'  },
      pickup_scan:    { from: ['pending','confirmed','assigned','accepted','pickup_assigned'], to: 'picked_up'  },
      delivery_scan:  { from: ['picked_up','in_transit','delivery_assigned','out_for_delivery'], to: 'delivered' },
    };
    const pkgAutoTransitions = {
      warehouse_in:  { from: ['created'],                              to: 'warehouse_in' },
      pickup_scan:   { from: ['created', 'warehouse_in', 'assigned'],  to: 'picked_up'    },
      delivery_scan: { from: ['in_transit', 'out_for_delivery'],       to: 'delivered'    },
    };

    // Next step only (Nov 13 2026, lib/driver-steps.js): a scan that would move the order past a step changes nothing
    // (the scan stays saved) and names the next step. A box may catch up with an order that is already further on.
    const SCAN_STEP = { warehouse_in: 'confirmed', pickup_scan: 'picked_up', delivery_scan: 'delivered' };
    const step = SCAN_STEP[scan_type];
    const applies = step && (pkg ? (pkgAutoTransitions[scan_type]?.from || []).includes(pkg.status)
      : (autoTransitions[scan_type]?.from || []).includes(order.status));
    if (applies) {
      const [full] = pkg ? await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [order.id, req.tenantId]) : [order];
      const ok = !full || full.status === step || (pkg && isPast(full, step)) || !driverStepRefusal(full, step);
      if (!ok) {
        const why = driverStepRefusal(full, step);
        return res.status(400).json({ ...why, scan_logged: true, scan_type,
          message: `Scan saved, the status did not change. ${why.next ? `Next step is ${stepName(why.next)}` : why.message}` });
      }
    }

    // If scanned a package barcode, update package status
    if (pkg && pkgAutoTransitions[scan_type]) {
      const t = pkgAutoTransitions[scan_type];
      if (t.from.includes(pkg.status)) {
        newPkgStatus = t.to;
        const pkgSets = ['status = ?'];
        const pkgVals = [newPkgStatus];
        if (newPkgStatus === 'picked_up')  pkgSets.push('picked_up_at = NOW()');
        if (newPkgStatus === 'delivered')  { pkgSets.push('delivered_at = NOW()'); if (pkg.cod_amount > 0) pkgSets.push('cod_collected = 1'); }
        if (newPkgStatus === 'returned')   pkgSets.push('returned_at = NOW()');
        pkgVals.push(pkg.id);
        await execute(`UPDATE packages SET ${pkgSets.join(', ')} WHERE id = ?`, pkgVals);

        // Log package status change
        await execute(
          'INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [pkg.id, order.id, req.tenantId, newPkgStatus, req.user?.id || null, `Auto-updated via ${scan_type}`, lat || null, lng || null]
        ).catch(() => {});

        // Sync order package counters
        await execute(
          'UPDATE orders SET delivered_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ? AND status = "delivered"), total_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ?) WHERE id = ?',
          [order.id, order.id, order.id]
        ).catch(() => {});

        // Evaluate if all packages delivered → auto-complete order
        const allPkgs = await query('SELECT status FROM packages WHERE order_id = ?', [order.id]);
        if (allPkgs.length > 0) {
          const allDelivered = allPkgs.every(p => p.status === 'delivered');
          if (allDelivered && order.status !== 'delivered') {
            newOrderStatus = 'delivered';
          }
        }
      }
    }

    // Order-level auto-transitions (for order token scans, or cascaded from package completion)
    if (!pkg && autoTransitions[scan_type]) {
      const t = autoTransitions[scan_type];
      if (t.from.includes(order.status)) {
        newOrderStatus = t.to;
      }
    }

    if (newOrderStatus) {
      const timestamps = {};
      if (newOrderStatus === 'picked_up')  timestamps.picked_up_at = new Date();
      if (newOrderStatus === 'delivered')  timestamps.delivered_at = new Date();
      const setClause = ['status = ?', ...Object.keys(timestamps).map(k => `${k} = ?`)].join(', ');
      const vals = [newOrderStatus, ...Object.values(timestamps), order.id, req.tenantId];
      await execute(`UPDATE orders SET ${setClause} WHERE id = ? AND tenant_id = ?`, vals);
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
        [order.id, newOrderStatus, req.user?.id || null, pkg ? `All packages delivered via ${scan_type}` : `Auto-updated via ${scan_type}`]
      );
      dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: newOrderStatus });
      // The pickup recorded once (who collected it, the commission, the delivery driver told)
      if (newOrderStatus === 'picked_up') {
        await onOrderPickedUp({
          tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null, driverId: req.driverPart?.driverId || null,
          lat, lng, log: false, webhook: false,
        });
      }
      if (newOrderStatus === 'delivered') await onOrderDelivered({ tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null });
    }

    return res.json({
      success: true,
      data: {
        order_id: order.id,
        order_number: order.order_number,
        scan_type,
        new_status: newOrderStatus,
        package: pkg ? { id: pkg.id, barcode: pkg.barcode, sequence: pkg.sequence, new_status: newPkgStatus } : null,
      },
      message: pkg
        ? (newPkgStatus ? `Package ${pkg.barcode} scanned – status updated to ${newPkgStatus}` : `Package ${pkg.barcode} scan logged`)
        : (newOrderStatus ? `Scanned – status updated to ${newOrderStatus}` : 'Scan logged'),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Scan failed' });
  }
});

/* ── Status steps (driver side): next step only, lib/driver-steps.js (owner, Nov 13 2026; docs/status-next-driver-2026-11) ── */

// PATCH /api/tracking/:token/status — DRIVER: update status by token (authenticated)
// Supports BOTH order tracking tokens AND package barcodes
router.patch('/:token/status', authMiddleware, staffOrDriver, driverOwnOrderOnly, async (req, res) => {
  try {
    const { status, note, lat, lng, cod_collected_amount } = req.body;
    const validStatuses = ['confirmed','assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery','delivered','failed','returned','cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    if (status === 'out_for_delivery' && !(await ensureOutForDeliveryStatus())) {
      return res.status(503).json({ success: false, code: 'NOT_READY', message: 'Out for delivery is not available yet. Please try again in a minute.' });
    }
    const token = req.params.token.trim();

    // 1. Try order lookup first
    let [order] = await query(
      `SELECT o.*, c.email AS client_email
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tracking_token = ? AND o.tenant_id = ?`,
      [token, req.tenantId]
    );

    // 2. If not found, try package barcode → update that package and cascade to order
    let targetPkg = null;
    if (!order) {
      const upperToken = token.toUpperCase();
      const [pkg] = await query(
        `SELECT p.*, o.id as parent_order_id, o.tenant_id as order_tenant_id
         FROM packages p JOIN orders o ON p.order_id = o.id
         WHERE (p.barcode = ? OR p.tracking_number = ?) AND p.tenant_id = ?`,
        [upperToken, upperToken, req.tenantId]
      );
      if (pkg) {
        targetPkg = pkg;
        // Next step only (Nov 13 2026): a box's step is its order's own status, one of the order's next steps, or behind
        // where the order already is (a box catching up); anything else would move the order past a step
        const [parent] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [pkg.order_id, req.tenantId]);
        if (parent && status !== parent.status && !isPast(parent, status)) {
          const why = driverStepRefusal(parent, status);
          if (why) return res.status(400).json({ ...why, package: { id: pkg.id, barcode: pkg.barcode, status: pkg.status } });
        }
        // Map order-level status to package-level status
        const ORDER_TO_PKG_STATUS = {
          confirmed: 'warehouse_in', assigned: 'assigned', picked_up: 'picked_up',
          in_transit: 'in_transit', out_for_delivery: 'out_for_delivery', delivered: 'delivered', failed: 'failed',
          returned: 'returned', cancelled: 'cancelled',
        };
        const pkgStatus = ORDER_TO_PKG_STATUS[status] || status;

        // Update the package status
        const pkgSets = ['status = ?'];
        const pkgVals = [pkgStatus];
        if (pkgStatus === 'picked_up')  pkgSets.push('picked_up_at = NOW()');
        if (pkgStatus === 'in_transit') pkgSets.push('in_transit_at = NOW()');
        if (pkgStatus === 'out_for_delivery') pkgSets.push('in_transit_at = COALESCE(in_transit_at, NOW())');
        if (pkgStatus === 'delivered')  { pkgSets.push('delivered_at = NOW()'); if (pkg.cod_amount > 0) pkgSets.push('cod_collected = 1'); }
        if (pkgStatus === 'failed')     pkgSets.push('failed_at = NOW()');
        if (pkgStatus === 'returned')   pkgSets.push('returned_at = NOW()');
        if (cod_collected_amount != null && parseFloat(cod_collected_amount) > 0) { pkgSets.push('cod_collected = 1'); }
        pkgVals.push(pkg.id);
        await execute(`UPDATE packages SET ${pkgSets.join(', ')} WHERE id = ?`, pkgVals);

        // Log package status
        await execute(
          'INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [pkg.id, pkg.order_id, req.tenantId, pkgStatus, req.user?.id || null, note || `Package status → ${pkgStatus}`, lat || null, lng || null]
        ).catch(() => {});

        // Sync order package counters
        await execute(
          'UPDATE orders SET delivered_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ? AND status = "delivered"), total_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ?) WHERE id = ?',
          [pkg.order_id, pkg.order_id, pkg.order_id]
        ).catch(() => {});

        // Evaluate if all packages reached terminal state → auto-update order
        const allPkgs = await query('SELECT status FROM packages WHERE order_id = ?', [pkg.order_id]);
        const allDelivered = allPkgs.every(p => p.status === 'delivered');
        const allTerminal = allPkgs.every(p => ['delivered', 'failed', 'returned', 'cancelled'].includes(p.status));

        // Load the parent order for further processing
        [order] = await query(
          `SELECT o.*, c.email AS client_email FROM orders o LEFT JOIN clients c ON o.client_id = c.id WHERE o.id = ? AND o.tenant_id = ?`,
          [pkg.order_id, req.tenantId]
        );

        if (allDelivered && order && order.status !== 'delivered') {
          // Override: mark order delivered since all packages are delivered
          await execute(
            "UPDATE orders SET status = 'delivered', delivered_at = NOW() WHERE id = ? AND tenant_id = ?",
            [order.id, req.tenantId]
          );
          await execute(
            "INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, 'delivered', ?, 'All packages delivered')",
            [order.id, req.user?.id || null]
          );
          dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'delivered' });
          await onOrderDelivered({ tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null });
          // Release driver back to available
          if (order.driver_id) {
            const stillActive = await query(
              "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') LIMIT 1",
              [order.driver_id, order.id]
            );
            if (!stillActive.length) {
              await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
              await execute('DELETE FROM driver_locations WHERE driver_id = ?', [order.driver_id]).catch(() => {});
            }
          }
          // Increment driver total deliveries
          if (order.driver_id) {
            await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]).catch(() => {});
          }
          return res.json({
            success: true,
            message: `Package ${pkg.barcode} delivered — all packages complete, order marked as delivered`,
            new_status: 'delivered',
            package: { id: pkg.id, barcode: pkg.barcode, status: pkgStatus },
          });
        } else if (allTerminal && !allDelivered && order) {
          const hasFailed = allPkgs.some(p => p.status === 'failed');
          const terminalStatus = hasFailed ? 'failed' : 'returned';
          const deliveredCount = allPkgs.filter(p => p.status === 'delivered').length;
          const changed = await execute(
            `UPDATE orders SET status = ? WHERE id = ? AND tenant_id = ? AND status NOT IN ('delivered','cancelled')`,
            [terminalStatus, order.id, req.tenantId]
          );
          await execute(
            'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
            [order.id, terminalStatus, req.user?.id || null, `Partial delivery: ${deliveredCount}/${allPkgs.length} packages delivered`]
          );
          if (changed.changedRows) {
            // Billing at the failed-delivery charge (and Returns for a returned order), with the
            // customer messages and the team's bell, as on any other path
            if (terminalStatus === 'failed') await onOrderFailed({ tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null });
            else await onOrderReturned({ tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null });
            notifyStatusChange({ orderId: order.id, status: terminalStatus, tenantId: req.tenantId, changedBy: req.user?.id || null });
            dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: terminalStatus });
          }
          // Release driver back to available on terminal status
          if (order.driver_id) {
            const stillActive = await query(
              "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') LIMIT 1",
              [order.driver_id, order.id]
            );
            if (!stillActive.length) {
              await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
              await execute('DELETE FROM driver_locations WHERE driver_id = ?', [order.driver_id]).catch(() => {});
            }
          }
        }

        return res.json({
          success: true,
          message: `Package ${pkg.barcode} marked as ${pkgStatus}`,
          new_status: order?.status || status,
          package: { id: pkg.id, barcode: pkg.barcode, status: pkgStatus },
        });
      }
    }

    if (!order) return res.status(404).json({ success: false, message: 'Order or package not found' });

    // Another try for a failed order: not once it used its tries or was kept too long (release 1.8d-c, D138, D139)
    if (order.status === 'failed' && status === 'confirmed') {
      try { await assertCanRetry(order.tenant_id, order.id); } catch (e) {
        if (e instanceof TriesError) return res.status(e.status).json({ success: false, code: e.code, reason: e.reason, message: e.message });
        throw e;
      }
    }

    // The driver collecting an order for another driver's delivery marks only the pickup
    if (req.driverPart?.split && req.driverPart.isPickup && !req.driverPart.isDelivery && status !== 'picked_up') {
      return res.status(403).json({ success: false, code: 'PICKUP_DRIVER_ONLY', message: 'You are collecting this order: mark it Picked up, its delivery driver does the rest.' });
    }

    // Next step only (lib/driver-steps.js): its own status again or a skipped step is refused, naming the next step.
    // It comes after the pickup driver's own answer above, which says more.
    const refusal = driverStepRefusal(order, status);
    if (refusal) return res.status(400).json(refusal);

    const timestamps = {};
    if (status === 'picked_up')  timestamps.picked_up_at  = new Date();
    if (status === 'in_transit' || status === 'out_for_delivery') {
      timestamps[`${status}_at`] = new Date();
      // If jumping from assigned straight to in_transit / out for delivery, also stamp picked_up_at
      if (order.status === 'assigned' || order.status === 'confirmed') {
        timestamps.picked_up_at = new Date();
      }
    }
    if (status === 'delivered')  timestamps.delivered_at  = new Date();
    if (status === 'failed')     timestamps.failed_at     = new Date();
    if (status === 'returned')   timestamps.returned_at   = new Date();
    if (status === 'cancelled')  timestamps.cancelled_at  = new Date();

    // Handle COD collection on delivery
    const extraFields = {};
    if (status === 'delivered' && order.payment_method === 'cod') {
      // Mark COD as collected by driver (1 = collected, 2 = settled with admin)
      extraFields.cod_collected = 1;
      // The cash taken goes beside the planned cod_amount, which stays (lib/cod-cash.js; it used to
      // replace it). More than planned is ignored here, as is none (the order counts as collected).
      const typed = readCollectedAmount(cod_collected_amount, order.cod_amount);
      if (typed.amount > 0 && codCashReady()) extraFields.cod_collected_amount = typed.amount;
      extraFields.payment_status = 'paid';
    }
    // Reports › Why deliveries failed reads failure_reason
    if (status === 'failed' && note && String(note).trim()) extraFields.failure_reason = String(note).trim().slice(0, 500);

    const allFields = { ...timestamps, ...extraFields };
    const setClause = ['status = ?', ...Object.keys(allFields).map(k => `${k} = ?`)].join(', ');
    await execute(
      `UPDATE orders SET ${setClause} WHERE id = ? AND tenant_id = ?`,
      [status, ...Object.values(allFields), order.id, req.tenantId]
    );
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [order.id, status, req.user?.id || null, note || null, lat || null, lng || null]
    );

    // ── Cascade order-level status to all packages ──
    const ORDER_TO_PKG_CASCADE = {
      assigned:   'assigned',
      picked_up:  'picked_up',
      in_transit: 'in_transit',
      out_for_delivery: 'out_for_delivery',
      delivered:  'delivered',
      failed:     'failed',
      returned:   'returned',
      cancelled:  'cancelled',
    };
    if (ORDER_TO_PKG_CASCADE[status]) {
      const pkgStatus = ORDER_TO_PKG_CASCADE[status];
      const timestampCol = {
        picked_up: 'picked_up_at', in_transit: 'in_transit_at',
        delivered: 'delivered_at', failed: 'failed_at', returned: 'returned_at',
      }[pkgStatus];
      const extraSet = timestampCol ? `, ${timestampCol} = NOW()` : '';
      const codSet = pkgStatus === 'delivered' ? ', cod_collected = IF(cod_amount > 0, 1, cod_collected)' : '';

      // Only advance packages that are behind the target status
      const allowedFromStatuses = {
        assigned:   "('created','warehouse_in')",
        picked_up:  "('created','warehouse_in','assigned')",
        in_transit: "('created','warehouse_in','assigned','picked_up')",
        out_for_delivery: "('created','warehouse_in','assigned','picked_up','in_transit')",
        delivered:  "('created','warehouse_in','assigned','picked_up','in_transit','out_for_delivery')",
        failed:     "('created','warehouse_in','assigned','picked_up','in_transit','out_for_delivery')",
        returned:   "('failed')",
        cancelled:  "('created','warehouse_in','assigned')",
      };
      const fromStatuses = allowedFromStatuses[pkgStatus] || "('created')";

      await execute(
        `UPDATE packages SET status = ?${extraSet}${codSet} WHERE order_id = ? AND tenant_id = ? AND status IN ${fromStatuses}`,
        [pkgStatus, order.id, req.tenantId]
      ).catch(() => {});

      // Sync package counts
      await execute(
        'UPDATE orders SET delivered_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ? AND status = "delivered"), total_packages = (SELECT COUNT(*) FROM packages WHERE order_id = ?) WHERE id = ?',
        [order.id, order.id, order.id]
      ).catch(() => {});
    }

    // Picked up (or straight to In transit / Out for delivery): the pickup recorded once, with its commission
    if (['picked_up', 'in_transit', 'out_for_delivery'].includes(status) && order.pickup_status !== 'picked_up') {
      await onOrderPickedUp({
        tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null, driverId: req.driverPart?.driverId || null,
        note: note || null, lat, lng, log: false, webhook: false,
      });
    }

    // If delivered, increment driver delivery count
    if (status === 'delivered' && order.driver_id) {
      await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]);
    }
    if (status === 'delivered' && order.status !== 'delivered') {
      await onOrderDelivered({ tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null });
    }
    if (status === 'returned' && order.status !== 'returned') {
      await onOrderReturned({ tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null, reason: note || null });
    }
    if (status === 'failed' && order.status !== 'failed') {
      await onOrderFailed({ tenantId: req.tenantId, orderId: order.id, userId: req.user?.id || null, reason: note || null });
    }

    // Release driver back to available when order reaches terminal status
    if (['delivered','failed','returned','cancelled'].includes(status) && order.driver_id) {
      const stillActive = await query(
        "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery') LIMIT 1",
        [order.driver_id, order.id]
      );
      if (!stillActive.length) {
        await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
        // Auto-cleanup GPS tracking data when driver has no more active orders
        await execute('DELETE FROM driver_locations WHERE driver_id = ?', [order.driver_id]).catch(() => {});
      }
    }

    // ── Unified notifications: SMS + Email + Push + Socket.io ──
    let enrichedOrder = { ...order };
    if (order.driver_id) {
      const [driverInfo] = await query('SELECT full_name, phone FROM drivers WHERE id = ?', [order.driver_id]).catch(() => []);
      if (driverInfo) {
        enrichedOrder.driver_name = driverInfo.full_name;
        enrichedOrder.driver_phone = driverInfo.phone;
      }
    }
    notifyOrderStatus({
      order: enrichedOrder, status, tenantId: req.tenantId, changedBy: req.user?.id,
    }).catch(e => console.error('[Notify] Error:', e.message));
    if (order.status !== status) dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status });

    // COD collection notification
    if (status === 'delivered' && cod_collected_amount != null && parseFloat(cod_collected_amount) > 0) {
      notifyCODCollected({
        order: enrichedOrder, amount: cod_collected_amount, tenantId: req.tenantId,
      }).catch(() => {});
    }

    return res.json({ success: true, message: `Order marked as ${status}`, new_status: status });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Status update failed' });
  }
});

// POST /api/tracking/start-trip — DRIVER: batch-start all assigned orders (assigned → in_transit)
router.post('/start-trip', authMiddleware, staffOrDriver, async (req, res) => {
  try {
    const [driver] = await query(
      'SELECT id, full_name FROM drivers WHERE user_id = ? AND tenant_id = ?',
      [req.user.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'No driver profile' });

    // (not orders another driver is collecting first)
    const assignedOrders = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.recipient_phone, o.recipient_name, o.driver_id
       FROM orders o WHERE o.driver_id = ? AND o.tenant_id = ? AND o.status = 'assigned' AND NOT ${splitOpenSql('o')}`,
      [driver.id, req.tenantId]
    );
    if (!assignedOrders.length) {
      return res.json({ success: true, message: 'No assigned orders to start', started: 0 });
    }

    const now = new Date();
    const { lat, lng } = req.body || {};

    for (const order of assignedOrders) {
      await execute(
        "UPDATE orders SET status = 'picked_up', picked_up_at = ? WHERE id = ? AND tenant_id = ?",
        [now, order.id, req.tenantId]
      );
      await execute(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
        [order.id, 'picked_up', req.user.id, 'Batch start trip — pickup confirmed', lat || null, lng || null]
      );
      // The pickup recorded once (pickup request, commission); this route logs and sends the webhook
      await onOrderPickedUp({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id, driverId: driver.id, lat, lng, log: false, webhook: false });

      // Cascade to packages: advance all packages to picked_up
      await execute(
        `UPDATE packages SET status = 'picked_up', picked_up_at = NOW()
         WHERE order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in','assigned')`,
        [order.id, req.tenantId]
      ).catch(() => {});
      // Log package status changes
      const pkgsToUpdate = await query(
        "SELECT id FROM packages WHERE order_id = ? AND tenant_id = ? AND status = 'picked_up'",
        [order.id, req.tenantId]
      ).catch(() => []);
      for (const p of pkgsToUpdate) {
        await execute(
          'INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note) VALUES (?, ?, ?, ?, ?, ?)',
          [p.id, order.id, req.tenantId, 'picked_up', req.user.id, 'Batch start trip']
        ).catch(() => {});
      }

      // Fire notification
      notifyOrderStatus({
        order: { ...order, driver_name: driver.full_name },
        status: 'picked_up', tenantId: req.tenantId, changedBy: req.user.id,
      }).catch(() => {});
      dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'picked_up' });
    }

    return res.json({
      success: true,
      message: `Pickup confirmed! ${assignedOrders.length} order(s) picked up`,
      started: assignedOrders.length,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to start trip' });
  }
});

export default router;
