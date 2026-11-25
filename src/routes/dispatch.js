import express from 'express';
import { query, execute } from '../lib/database.js';
import { assertNotHeld, waitingHolds, holdOut, CreditError } from '../lib/merchant-credit.js';
import { tryStates } from '../lib/delivery-tries.js';
import { canSeeCashflow } from '../lib/role-areas.js';
import { authMiddleware } from '../middleware/auth.js';
import { notifyDriverAssigned } from '../lib/notify.js';
import { dispatchOrderWebhooks } from '../lib/webhook-dispatcher.js';
import { createInvoiceFromOrder } from './invoices.js';
import { releaseDriverIfIdle, unassignDeliveryDriver } from '../lib/order-lifecycle.js';
import { splitOpenSql, isSplitOpen, afterDeliveryDriverChange } from '../lib/pickup-assignment.js';
import { getDistanceMatrix } from '../lib/routing.js';
import { haversineKm, loadAssignmentConfig, allowedVehicleTypes, storeOrderRoute, autoAssignBatch,
  pickDriver, waitsForZoneDriver, zoneOverrideNote, loadCandidates, placeDriver } from '../lib/auto-assign.js';
import { withZoneIds } from '../lib/driver-zones.js';
import { generateAWB } from '../lib/awb.js';
import { statusOnDeliveryAssign, planDay, orderStepsReady } from '../lib/order-status.js';
import { pickupColumnsReady, listWarehouses, atWarehouseSql, ensureWarehouseSchema } from '../lib/warehouses.js';
import { warehouseFilter, orderInScope, scopeOf, ScopeError } from '../lib/user-warehouses.js';
import { cityFilter } from '../lib/order-city.js';
import { codCashSql, CASH_PAID_SQL } from '../lib/cod-cash.js';
import { assertLicenceOk, LicenceError } from '../lib/driver-licence.js';
import { localDate, localMidnight, zoneOr } from '../lib/report-period.js';

const router = express.Router();

// The city filter (Nov 16 2026, lib/order-city.js) joins the warehouse filter: the board, the Live map and Auto assign all
// take ?city= (or { city } in the body) like ?warehouse_id=
const withCity = (wf, city) => { const cf = cityFilter(city, 'o'); return cf.sql ? { ...wf, sql: wf.sql + cf.sql, params: [...wf.params, ...cf.params] } : wf; };
router.use(authMiddleware);

// A team member limited to some warehouses acts only on the orders they can see (release 1.4b, decision D14)
router.use(['/assign', '/unassign', '/auto-assign'], async (req, res, next) => {
  if (req.method !== 'POST' || !req.body?.order_id) return next();
  try {
    if (!(await orderInScope(req, req.body.order_id))) return res.status(404).json({ success: false, message: 'Order not found' });
    return next();
  } catch (err) { return next(err); }
});
const scopeReply = (res, err) => (err instanceof ScopeError
  ? res.status(403).json({ success: false, code: err.code, message: err.message }) : null);

// GET /api/dispatch/warehouses — the warehouse switcher (release 1.4b): the company's active warehouses, or the
// person's when limited, with their pins and how many orders wait in each now; `limited` says the list is narrowed
router.get('/warehouses', async (req, res) => {
  try {
    const scope = await scopeOf(req);
    const list = (await listWarehouses(req.tenantId, { use: 'any' }))
      .filter(w => !scope || scope.includes(w.id))
      .map(w => ({ id: w.id, name: w.name, code: w.code || null, lat: w.lat != null ? Number(w.lat) : null, lng: w.lng != null ? Number(w.lng) : null,
        is_hub: w.is_hub, is_pickup: w.is_pickup, now_count: w.now_count }));
    return res.json({ success: true, data: { warehouses: list, limited: !!scope } });
  } catch (err) {
    console.error('[Dispatch] warehouses error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load warehouses' });
  }
});

/**
 * GET /api/dispatch/warehouses/:id/panel: the warehouse panel (release 1.7b, Figma 01f 170:6251). What is in the
 * warehouse now (and how many still wait for a driver, the oldest since when), the drivers given parcels there, and
 * today on the company's calendar: received, sent out, the last scan in.
 */
router.get('/warehouses/:id/panel', async (req, res) => {
  try {
    const id = parseInt(req.params.id) || 0;
    const scope = await scopeOf(req);
    if (scope && !scope.includes(id)) return res.status(404).json({ success: false, message: 'Warehouse not found' });
    await ensureWarehouseSchema();
    const [w] = await query('SELECT * FROM warehouses WHERE id = ? AND tenant_id = ?', [id, req.tenantId]);
    if (!w) return res.status(404).json({ success: false, message: 'Warehouse not found' });
    const [t] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [req.tenantId]);
    const tz = zoneOr(t?.timezone);
    const today = localDate(tz, Date.now());
    const since = Math.floor(localMidnight(tz, today.y, today.m, today.d) / 1000);
    const AT = atWarehouseSql('o');
    const [[now], drivers, [moves], [lastIn]] = await Promise.all([
      query(
        `SELECT COUNT(*) AS n, COALESCE(SUM(o.driver_id IS NULL), 0) AS waiting, UNIX_TIMESTAMP(MIN(o.warehouse_at)) AS oldest_ts,
                COALESCE(SUM(IF(o.payment_method = 'cod', o.cod_amount, 0)), 0) AS cod
         FROM orders o WHERE o.tenant_id = ? AND o.warehouse_id = ? AND ${AT}`, [req.tenantId, id]),
      query(
        `SELECT d.id, d.full_name, d.status, COUNT(*) AS parcels
         FROM orders o JOIN drivers d ON d.id = o.driver_id
         WHERE o.tenant_id = ? AND o.warehouse_id = ? AND ${AT}
         GROUP BY d.id, d.full_name, d.status ORDER BY parcels DESC, d.full_name LIMIT 20`, [req.tenantId, id]),
      query(
        `SELECT COUNT(DISTINCT IF(l.status = 'in_transit', l.order_id, NULL)) AS received,
                COUNT(DISTINCT IF(l.status = 'out_for_delivery', l.order_id, NULL)) AS sent_out
         FROM order_status_logs l JOIN orders o ON o.id = l.order_id AND o.tenant_id = ?
         WHERE l.warehouse_id = ? AND UNIX_TIMESTAMP(l.created_at) >= ?`, [req.tenantId, id, since]),
      query(
        `SELECT UNIX_TIMESTAMP(l.created_at) AS ts, o.order_number
         FROM order_status_logs l JOIN orders o ON o.id = l.order_id AND o.tenant_id = ?
         WHERE l.warehouse_id = ? AND l.status = 'in_transit' ORDER BY l.created_at DESC, l.id DESC LIMIT 1`, [req.tenantId, id]),
    ]);
    const iso = (ts) => (ts ? new Date(Number(ts) * 1000).toISOString() : null);
    return res.json({ success: true, data: {
      warehouse: { id: w.id, name: w.name, code: w.code || null, address: [w.address, w.area, w.city].filter(Boolean).join(', ') || null,
        phone: w.phone || null, is_active: !!w.is_active, is_hub: w.is_hub == null ? true : !!w.is_hub, is_pickup: !!w.is_pickup },
      currency: t?.currency || '',
      now: { parcels: Number(now?.n) || 0, waiting_driver: Number(now?.waiting) || 0, oldest_at: iso(now?.oldest_ts), cod: round2(now?.cod) },
      drivers: drivers.map(d => ({ id: d.id, name: d.full_name, status: d.status, parcels: Number(d.parcels) || 0 })),
      today: { received: Number(moves?.received) || 0, sent_out: Number(moves?.sent_out) || 0,
        last_in: lastIn ? { at: iso(lastIn.ts), order_number: lastIn.order_number } : null },
    } });
  } catch (err) {
    console.error('[Dispatch] warehouse panel:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the warehouse' });
  }
});

/**
 * GET /api/dispatch/merchants/:id/panel: the merchant panel (release 1.7d, Figma 01h 226:7040). One merchant today on
 * the company's calendar (orders made, delivered, cash collected), what waits on the merchant (failed orders to try
 * again or return, open orders whose address has no pin) and their pickups still to collect, with the drivers on them.
 */
router.get('/merchants/:id/panel', async (req, res) => {
  try {
    const id = parseInt(req.params.id) || 0;
    const [c] = await query(
      `SELECT id, full_name, company_name, phone, email, type, area, city, is_active
       FROM clients WHERE id = ? AND tenant_id = ?`, [id, req.tenantId]);
    if (!c) return res.status(404).json({ success: false, message: 'Merchant not found' });
    const [t] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [req.tenantId]);
    const tz = zoneOr(t?.timezone);
    const today = localDate(tz, Date.now());
    const since = Math.floor(localMidnight(tz, today.y, today.m, today.d) / 1000);
    // What the Pickups tab lists (GET /pickup/pending)
    const PICKUP = ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned'];
    const PICKUP_STATES = ['pending_pickup', 'pickup_scheduled', 'en_route_to_pickup', 'driver_arrived', 'pickup_failed'];
    const [[day], failed, noPin, [pick], pickDrivers] = await Promise.all([
      query(
        `SELECT COALESCE(SUM(UNIX_TIMESTAMP(o.created_at) >= ?), 0) AS made,
                COALESCE(SUM(o.status = 'delivered' AND UNIX_TIMESTAMP(o.delivered_at) >= ?), 0) AS delivered,
                COALESCE(SUM(CASE WHEN o.status = 'delivered' AND o.payment_method = 'cod' AND UNIX_TIMESTAMP(o.delivered_at) >= ? THEN ${codCashSql('o')} END), 0) AS cash_today
         FROM orders o WHERE o.tenant_id = ? AND o.client_id = ?`, [since, since, since, req.tenantId, id]),
      query(
        `SELECT o.id, o.status, o.order_type, o.client_id, o.order_number, o.recipient_name, o.recipient_area, o.failure_reason, UNIX_TIMESTAMP(COALESCE(o.failed_at, o.updated_at)) AS ts,
                (SELECT COUNT(*) FROM order_status_logs l WHERE l.order_id = o.id AND l.status = 'failed') AS tries
         FROM orders o WHERE o.tenant_id = ? AND o.client_id = ? AND o.status = 'failed'
         ORDER BY COALESCE(o.failed_at, o.updated_at) DESC LIMIT 20`, [req.tenantId, id]),
      query(
        `SELECT o.id, o.order_number, o.recipient_name, o.recipient_area
         FROM orders o WHERE o.tenant_id = ? AND o.client_id = ? AND o.status IN ('pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned')
           AND (o.recipient_lat IS NULL OR o.recipient_lng IS NULL OR o.recipient_lat = 0)
         ORDER BY o.created_at DESC LIMIT 20`, [req.tenantId, id]),
      query(
        `SELECT COUNT(*) AS n FROM orders o WHERE o.tenant_id = ? AND o.client_id = ? AND o.status IN (?)
           AND o.pickup_status IN (?)`, [req.tenantId, id, PICKUP, PICKUP_STATES]),
      query(
        `SELECT DISTINCT d.full_name FROM orders o JOIN drivers d ON d.id = COALESCE(o.pickup_driver_id, o.driver_id)
         WHERE o.tenant_id = ? AND o.client_id = ? AND o.status IN (?) AND o.pickup_status IN (?)
         LIMIT 5`, [req.tenantId, id, PICKUP, PICKUP_STATES]),
    ]);
    const iso = (ts) => (ts ? new Date(Number(ts) * 1000).toISOString() : null);
    // Tries and days at the hub (release 1.8d-c): which failed orders go back to the merchant
    const tryBy = await tryStates(req.tenantId, failed).catch(() => new Map());
    // The Statement link only for roles with Cashflow, as the statement routes check (release 1.8f-f, R32 bug 4); an
    // impersonating platform owner passes, as there
    const canMoney = !!req.impersonatedBy || await canSeeCashflow(req.user);
    return res.json({ success: true, data: {
      can_money: canMoney,
      merchant: { id: c.id, name: c.company_name || c.full_name, contact: c.company_name ? c.full_name : null, phone: c.phone || null, email: c.email || null,
        type: c.type || null, place: [c.area, c.city].filter(Boolean).join(', ') || null, is_active: c.is_active !== 0 && c.is_active !== false },
      currency: t?.currency || '',
      today: { made: Number(day?.made) || 0, delivered: Number(day?.delivered) || 0, cash: round2(day?.cash_today) },
      waiting: {
        failed: failed.map(o => ({ id: o.id, order_number: o.order_number, customer: o.recipient_name || null, area: o.recipient_area || null,
          reason: o.failure_reason || null, tries: Number(o.tries) || 1, at: iso(o.ts), try_state: tryBy.get(Number(o.id)) || null })),
        no_pin: noPin.map(o => ({ id: o.id, order_number: o.order_number, customer: o.recipient_name || null, area: o.recipient_area || null })),
      },
      pickup: { parcels: Number(pick?.n) || 0, drivers: pickDrivers.map(d => d.full_name).filter(Boolean) },
    } });
  } catch (err) {
    console.error('[Dispatch] merchant panel:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the merchant' });
  }
});

const CLOSED = ['delivered', 'failed', 'returned', 'cancelled'];
// A collected order has no accept step; changing its delivery driver moves it to Delivery assigned (lib/order-status.js)
const COLLECTED = ['picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
const closedReply = (status) => ({
  success: false, code: 'ORDER_CLOSED', order_status: status,
  message: status === 'failed'
    ? 'Put the failed order back in the queue (Confirmed) before assigning a driver'
    : `A ${status} order can't get a driver`,
});

// GET /api/dispatch — unassigned orders + available drivers
// Cash a driver holds: delivered COD orders they collected and haven't handed in (what COD settle takes, release 1.7a),
// paid in cash (card or bank transfer at the door is no cash held, cod-cash.js CASH_PAID_SQL)
// (built per request: codCashSql knows only after startup whether the cash taken column is there)
const cashHeldSql = () => `(SELECT COALESCE(SUM(${codCashSql('co')}), 0) FROM orders co
  WHERE co.tenant_id = d.tenant_id AND co.driver_id = d.id AND co.status = 'delivered' AND co.payment_method = 'cod'
    AND co.cod_collected = 1 AND co.cod_amount > 0 AND ${CASH_PAID_SQL('co')})`;
const ACTIVE_STATUSES = ['assigned', 'accepted', 'pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

/**
 * GET /api/dispatch/drivers/:id/panel: the driver panel (release 1.7a, Figma 05 128:1873). One driver: where and
 * when they were last seen, today's jobs (now, delivered, failed, km driven from their app's points), the route now
 * (their open deliveries and the pickups given to them), the cash they hold with its orders (what Collect cash
 * settles through POST /cod/settle) and the last time they handed cash in.
 */
router.get('/drivers/:id/panel', async (req, res) => {
  try {
    const id = parseInt(req.params.id) || 0;
    const [d] = await query(
      `SELECT d.id, d.full_name, d.phone, d.vehicle_type, d.vehicle_plate, d.status, d.is_active, d.photo_url, d.zone_id, z.name AS zone_name
       FROM drivers d LEFT JOIN zones z ON z.id = d.zone_id WHERE d.id = ? AND d.tenant_id = ?`, [id, req.tenantId]);
    if (!d) return res.status(404).json({ success: false, message: 'Driver not found' });
    await withZoneIds(req.tenantId, [d]); // several zones per driver: the panel says "+2 more"
    const [t] = await query('SELECT timezone, currency FROM tenants WHERE id = ?', [req.tenantId]);
    const tz = zoneOr(t?.timezone);
    const today = localDate(tz, Date.now());
    const since = Math.floor(localMidnight(tz, today.y, today.m, today.d) / 1000);

    const [[last], [counts], route, cash, [handover], points] = await Promise.all([
      query('SELECT lat, lng, UNIX_TIMESTAMP(recorded_at) AS ts FROM driver_locations WHERE driver_id = ? ORDER BY id DESC LIMIT 1', [id]),
      query(
        `SELECT COALESCE(SUM(status = 'delivered' AND UNIX_TIMESTAMP(delivered_at) >= ?), 0) AS delivered,
                COALESCE(SUM(status = 'failed' AND UNIX_TIMESTAMP(COALESCE(failed_at, updated_at)) >= ?), 0) AS failed,
                COALESCE(SUM(status IN (?)), 0) AS jobs_now
         FROM orders WHERE tenant_id = ? AND driver_id = ?`, [since, since, ACTIVE_STATUSES, req.tenantId, id]),
      query(
        `SELECT o.id, o.order_number, o.status, o.payment_method, o.cod_amount, o.recipient_name, o.recipient_area,
                o.sender_name, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant,
                IF(o.driver_id = ?, 'delivery', 'pickup') AS kind,
                UNIX_TIMESTAMP(o.picked_up_at) AS picked_up_ts, UNIX_TIMESTAMP(o.scheduled_at) AS due_ts
         FROM orders o LEFT JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id
         WHERE o.tenant_id = ? AND ((o.driver_id = ? AND o.status IN (?))
            OR (o.pickup_driver_id = ? AND o.status IN ('pending', 'confirmed', 'pickup_assigned') AND COALESCE(o.pickup_status, '') <> 'picked_up'))
         ORDER BY (o.driver_id = ?) ASC, COALESCE(o.scheduled_at, o.created_at) ASC, o.id ASC
         LIMIT 60`, [id, req.tenantId, id, ACTIVE_STATUSES, id, id]),
      query(
        `SELECT o.id, o.order_number, o.recipient_area, ${codCashSql('o')} AS amount, UNIX_TIMESTAMP(o.delivered_at) AS delivered_ts
         FROM orders o WHERE o.tenant_id = ? AND o.driver_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod'
           AND o.cod_collected = 1 AND o.cod_amount > 0 AND ${CASH_PAID_SQL('o')}
         ORDER BY o.delivered_at DESC LIMIT 200`, [req.tenantId, id]),
      query(
        `SELECT s.amount, UNIX_TIMESTAMP(s.settled_at) AS ts, u.full_name AS by_name
         FROM cod_settlements s LEFT JOIN users u ON u.id = s.settled_by
         WHERE s.tenant_id = ? AND s.driver_id = ? AND s.status IN ('completed', 'approved')
         ORDER BY s.settled_at DESC, s.id DESC LIMIT 1`, [req.tenantId, id]).catch(() => []),
      query('SELECT lat, lng, UNIX_TIMESTAMP(recorded_at) AS ts FROM driver_locations WHERE driver_id = ? AND UNIX_TIMESTAMP(recorded_at) >= ? ORDER BY id LIMIT 20000', [id, since]),
    ]);
    // Km driven today: the app's points in a line, leaving out a point no vehicle could reach from the last good one
    // in the time between them (over 150 km/h: a bad fix)
    let km = 0;
    let prev = null;
    for (const pt of points) {
      const lat = Number(pt.lat), lng = Number(pt.lng), ts = Number(pt.ts);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      if (!prev) { prev = { lat, lng, ts }; continue; }
      const step = haversineKm(prev.lat, prev.lng, lat, lng);
      const hours = Math.max((ts - prev.ts) / 3600, 1 / 3600);
      if (!Number.isFinite(step) || step / hours > 150) continue;
      km += step;
      prev = { lat, lng, ts };
    }
    const held = cash.map(o => ({ id: o.id, order_number: o.order_number, area: o.recipient_area || null, amount: round2(o.amount),
      delivered_at: o.delivered_ts ? new Date(o.delivered_ts * 1000).toISOString() : null }));
    return res.json({ success: true, data: {
      driver: { ...d, is_active: !!d.is_active,
        last_seen_at: last?.ts ? new Date(last.ts * 1000).toISOString() : null, last_lat: last?.lat ?? null, last_lng: last?.lng ?? null },
      currency: t?.currency || '',
      today: { jobs_now: Number(counts?.jobs_now) || 0, delivered: Number(counts?.delivered) || 0, failed: Number(counts?.failed) || 0,
        km: points.length > 1 ? Math.round(km * 10) / 10 : null },
      route: route.map(o => ({ id: o.id, order_number: o.order_number, status: o.status, kind: o.kind, payment_method: o.payment_method,
        cod_amount: round2(o.cod_amount), recipient_name: o.recipient_name || null, area: o.recipient_area || null,
        merchant: o.merchant || o.sender_name || null,
        picked_up_at: o.picked_up_ts ? new Date(o.picked_up_ts * 1000).toISOString() : null,
        due_at: o.due_ts ? new Date(o.due_ts * 1000).toISOString() : null })),
      cash: { amount: round2(held.reduce((a, o) => a + o.amount, 0)), orders: held,
        last_handover: handover ? { amount: round2(handover.amount), at: new Date(handover.ts * 1000).toISOString(), by: handover.by_name || null } : null },
    } });
  } catch (err) {
    console.error('[Dispatch] driver panel:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the driver' });
  }
});

router.get('/', async (req, res) => {
  try {
    // The switcher's warehouse (?warehouse_id=) and the person's warehouses (release 1.4b)
    let wf;
    try { wf = await warehouseFilter(req); } catch (err) { if (scopeReply(res, err)) return; throw err; }
    wf = withCity(wf, req.query?.city);
    const unassigned = await query(
      `SELECT o.*, o.recipient_lat, o.recipient_lng,
              o.total_packages, o.delivered_packages,
              c.full_name as client_name, z.name as zone_name,
              (SELECT pd.full_name FROM drivers pd WHERE pd.id = o.pickup_driver_id) AS pickup_driver_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       WHERE o.tenant_id = ?${wf.sql} AND o.status IN ('pending','confirmed','pickup_assigned') AND o.driver_id IS NULL
       ORDER BY o.scheduled_at ASC, o.created_at ASC
       LIMIT 500`,
      [req.tenantId, ...wf.params]
    );
    const drivers = await query(
      `SELECT d.*, z.name as zone_name,
              dl.lat as last_lat, dl.lng as last_lng,
              (SELECT COUNT(*) FROM orders WHERE driver_id = d.id AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')) as active_orders
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       LEFT JOIN driver_locations dl ON dl.id = (SELECT MAX(x.id) FROM driver_locations x WHERE x.driver_id = d.id) /* this driver's latest point only (release 1.1, N7) */
       WHERE d.tenant_id = ? AND d.is_active = TRUE AND d.status = 'available'
       ORDER BY d.full_name`,
      [req.tenantId]
    );
    // All active drivers (any status) — used for the assignment dropdown
    const allDrivers = await query(
      `SELECT d.id, d.full_name, d.phone, d.vehicle_type, d.vehicle_plate, d.status, d.zone_id,
              z.name as zone_name,
              (SELECT COUNT(*) FROM orders WHERE driver_id = d.id AND status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')) as active_orders,
              ${cashHeldSql()} AS cash_held
       FROM drivers d
       LEFT JOIN zones z ON d.zone_id = z.id
       WHERE d.tenant_id = ? AND d.is_active = TRUE
       ORDER BY FIELD(d.status, 'available', 'busy', 'offline'), d.full_name`,
      [req.tenantId]
    );
    const active = await query(
      `SELECT o.*, o.recipient_lat, o.recipient_lng,
              o.total_packages, o.delivered_packages,
              d.full_name as driver_name, d.phone as driver_phone,
              z.name as zone_name, c.full_name as client_name,
              (SELECT pd.full_name FROM drivers pd WHERE pd.id = o.pickup_driver_id) AS pickup_driver_name
       FROM orders o
       JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ?${wf.sql} AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
       ORDER BY o.updated_at DESC
       LIMIT 500`,
      [req.tenantId, ...wf.params]
    );
    // ── Picked up by a pickup driver, still without a delivery driver ──
    const awaiting = await query(
      `SELECT o.*, o.total_packages, o.delivered_packages,
              z.name as zone_name, c.full_name as client_name,
              (SELECT pd.full_name FROM drivers pd WHERE pd.id = o.pickup_driver_id) AS pickup_driver_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ?${wf.sql} AND o.status IN ('picked_up','in_transit','out_for_delivery') AND o.driver_id IS NULL
       ORDER BY o.pickup_confirmed_at ASC, o.updated_at ASC
       LIMIT 500`,
      [req.tenantId, ...wf.params]
    );
    // ── Completed / delivered / failed orders updated today (with where each left from: the live map's From filter) ──
    const completed = await query(
      `SELECT o.id, o.order_number, o.status, o.recipient_name, o.recipient_address,
              o.recipient_area, o.recipient_emirate, o.payment_method, o.cod_amount,
              o.total_packages, o.delivered_packages, o.updated_at, o.created_at, o.picked_up_at, o.delivered_at, /* Avg delivery time card (release 1.2) */
              o.client_id, o.sender_lat, o.sender_lng, ${pickupColumnsReady() ? 'o.pickup_warehouse_id,' : ''}
              d.full_name as driver_name,
              z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ?${wf.sql} AND o.status IN ('delivered','completed','failed','cancelled','returned')
         AND DATE(o.updated_at) = CURDATE()
       ORDER BY o.updated_at DESC
       LIMIT 100`,
      [req.tenantId, ...wf.params]
    );
    // ── Fetch packages + stops for all orders (unassigned + active) ──
    const allOrderIds = [...unassigned, ...active, ...awaiting].map(o => o.id);
    let packagesByOrder = {};
    let stopsByOrder = {};
    if (allOrderIds.length > 0) {
      const [pkgs, stops] = await Promise.all([
        query(
          `SELECT id, order_id, barcode, sequence, status, recipient_name,
                  recipient_phone, address, area, emirate, lat, lng,
                  weight_kg, cod_amount, description, stop_seq
           FROM packages
           WHERE order_id IN (?) AND tenant_id = ?
           ORDER BY order_id, sequence ASC`,
          [allOrderIds, req.tenantId]
        ),
        query(
          `SELECT id, order_id, package_id, sequence_number, stop_type,
                  contact_name, contact_phone, address, area, emirate,
                  lat, lng, special_instructions, cod_amount, cod_collected,
                  status, arrived_at, completed_at, failure_reason, notes
           FROM order_stops
           WHERE order_id IN (?) AND tenant_id = ?
           ORDER BY order_id, sequence_number ASC`,
          [allOrderIds, req.tenantId]
        ),
      ]);
      pkgs.forEach(p => {
        if (!packagesByOrder[p.order_id]) packagesByOrder[p.order_id] = [];
        packagesByOrder[p.order_id].push(p);
      });
      stops.forEach(s => {
        if (!stopsByOrder[s.order_id]) stopsByOrder[s.order_id] = [];
        stopsByOrder[s.order_id].push(s);
      });
    }
    // Attach packages + stops to each order
    const attachData = (orders) => orders.map(o => ({
      ...o,
      packages: packagesByOrder[o.id] || [],
      stops: stopsByOrder[o.id] || [],
    }));

    const cfg = await loadAssignmentConfig(req.tenantId);
    // Each driver's zones (several per driver): the zone rule here and the zone marks in the pickers
    await withZoneIds(req.tenantId, [...drivers, ...allDrivers]);
    // Waiting for an OK over the merchant's credit limit (release 1.8d-b2, D133): the board marks them, the numbers for money roles
    const held = await waitingHolds(req.tenantId, unassigned.map(o => o.id)).catch(() => new Map());
    const seesMoney = held.size ? await canSeeCashflow(req.user) : false;
    // To return (release 1.8d-c, D138 to D140): failed orders that used their tries or were kept too long, and those whose tries
    // ran out before the rules (the team decides)
    let toReturn = [];
    try {
      const failedNow = await query(
        `SELECT o.id, o.status, o.order_type, o.client_id, o.order_number, o.recipient_name, o.recipient_area, c.company_name, c.full_name AS client_name
         FROM orders o LEFT JOIN clients c ON c.id = o.client_id
         WHERE o.tenant_id = ?${wf.sql} AND o.status = 'failed' ORDER BY o.id DESC LIMIT 500`, [req.tenantId, ...wf.params]);
      const states = await tryStates(req.tenantId, failedNow);
      toReturn = failedNow.filter(o => ['to_return', 'used_up'].includes(states.get(Number(o.id))?.state)).map(o => ({
        id: o.id, order_number: o.order_number, customer: o.recipient_name || null, area: o.recipient_area || null,
        merchant: o.company_name || o.client_name || null, client_id: o.client_id, tries: states.get(Number(o.id)),
      }));
    } catch (e) { console.error('[Dispatch] to return:', e.message); }
    return res.json({ success: true, data: {
      unassigned: attachData(unassigned).map(o => ({
        ...o, waits_for_zone_driver: ['pending', 'confirmed'].includes(o.status) && !isSplitOpen(o) && waitsForZoneDriver(o, allDrivers, cfg),
        ...(held.has(Number(o.id)) ? { hold: holdOut(held.get(Number(o.id)), { money: seesMoney }) } : {}),
      })),
      zone_rule: { mode: cfg.zoneMode, zone_ids: cfg.zoneIds },
      available_drivers: drivers,
      all_drivers: allDrivers,
      active_deliveries: attachData(active),
      awaiting_delivery: attachData(awaiting),
      completed_today: completed,
      to_return: toReturn,
    }});
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to load dispatch board' });
  }
});

// GET /api/dispatch/zone-rule — the company's zone rule, for the screens where staff assign by hand
router.get('/zone-rule', async (req, res) => {
  try {
    const cfg = await loadAssignmentConfig(req.tenantId);
    return res.json({ success: true, data: { mode: cfg.zoneMode, zone_ids: cfg.zoneIds } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to load the zone rule' });
  }
});

// POST /api/dispatch/assign — assign driver to order { order_id, driver_id, delivery_date? }
router.post('/assign', async (req, res) => {
  try {
    const { order_id, driver_id } = req.body;
    if (!order_id || !driver_id) {
      return res.status(400).json({ success: false, message: 'order_id and driver_id required' });
    }
    // Waiting for an OK over the merchant's credit limit (release 1.8d-b2, D133): no driver gets it
    try { await assertNotHeld(req.tenantId, parseInt(order_id, 10) || 0); } catch (e) {
      if (e instanceof CreditError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
      throw e;
    }
    let day = null;
    if (orderStepsReady()) {
      const plan = await planDay(req.tenantId, req.body.delivery_date);
      if (plan.error) return res.status(400).json({ success: false, code: 'BAD_DATE', message: plan.error });
      day = plan.day;
    }

    const [order] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [order_id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (CLOSED.includes(order.status)) return res.status(400).json(closedReply(order.status));

    const [driver] = await query('SELECT * FROM drivers WHERE id = ? AND tenant_id = ?', [driver_id, req.tenantId]);
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });
    // The driving licence has ended (release 1.9c-b, D43; lib/driver-licence.js): no new orders until a new licence is added
    if (Number(order.driver_id) !== Number(driver.id)) {
      try { await assertLicenceOk(req.tenantId, driver); } catch (e) { if (e instanceof LicenceError) return res.status(e.status).json(e.body()); throw e; }
    }
    // Pending / Confirmed → Assigned; collected → Delivery assigned; Pickup assigned keeps its step
    const newStatus = statusOnDeliveryAssign(order.status);
    // Still waiting for another driver's pickup: not busy yet, and told when it's picked up
    const waitsForPickup = isSplitOpen({ ...order, driver_id: driver.id, status: newStatus });

    // Deactivate previous assignments
    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order_id]);

    // New assignment
    await execute(
      'INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)',
      [order_id, driver_id, req.user.id]
    );

    // Update order
    await execute(
      `UPDATE orders SET driver_id = ?, status = ?${day ? ', delivery_date = ?' : ''} WHERE id = ? AND tenant_id = ?`,
      [driver_id, newStatus, ...(day ? [day] : []), order_id, req.tenantId]
    );
    await afterDeliveryDriverChange({ tenantId: req.tenantId, orderId: order.id, oldDriverId: order.driver_id, newDriverId: driver.id });

    // Log status change
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order_id, newStatus, req.user.id, `Assigned to driver: ${driver.full_name}${day ? ` (${day})` : ''}${await zoneOverrideNote(req.tenantId, order, driver)}`]
    );

    // Update driver status (the driver it was taken from goes back to Available if it was their last order)
    if (!waitsForPickup) await execute("UPDATE drivers SET status = 'busy' WHERE id = ?", [driver_id]);
    if (order.driver_id && Number(order.driver_id) !== Number(driver.id)) await releaseDriverIfIdle(order.driver_id, order.id);

    // ── Cascade: mark the packages of an order not yet collected as 'assigned' ──
    if (!COLLECTED.includes(order.status)) {
      await execute(
        `UPDATE packages SET status = 'assigned'
         WHERE order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in')`,
        [order_id, req.tenantId]
      ).catch(() => {});
    }

    // ✨ AUTO-GENERATE INVOICE if order was pending/confirmed and doesn't have one yet ✨
    if (['pending', 'confirmed'].includes(order.status)) {
      try {
        const invoice = await createInvoiceFromOrder(order_id, req.tenantId, req.user?.id);
        if (invoice) {
          console.log(`✅ Invoice ${invoice.invoice_number} auto-created via dispatch assign for order ${order.order_number}`);
        }
      } catch (invoiceErr) {
        console.error('⚠️ Failed to auto-create invoice on dispatch assign:', invoiceErr.message);
      }
    }

    // ── Notify: driver assigned (SMS + Email + Push to driver & recipient) ──
    notifyDriverAssigned({
      order, driver, tenantId: req.tenantId, notifyDriver: !waitsForPickup,
    }).catch(e => console.error('[Notify] Assign error:', e.message));
    dispatchOrderWebhooks({
      tenantId: req.tenantId, orderId: order.id,
      status: order.status !== newStatus ? newStatus : undefined,
      driverAssigned: order.driver_id !== driver.id,
    });

    return res.json({
      success: true, message: `Order assigned to ${driver.full_name}`, status: newStatus,
      ...(day ? { delivery_date: day } : {}),
      ...(waitsForPickup ? { waits_for_pickup: true } : {}),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to assign order' });
  }
});

// POST /api/dispatch/unassign
router.post('/unassign', async (req, res) => {
  try {
    const { order_id, reason } = req.body;
    const [order] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [order_id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (CLOSED.includes(order.status)) {
      return res.status(400).json({ success: false, code: 'ORDER_CLOSED', order_status: order.status, message: `A ${order.status} order keeps its driver` });
    }
    await unassignDeliveryDriver({ tenantId: req.tenantId, order, userId: req.user.id, reason });
    return res.json({ success: true, message: 'Order unassigned' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to unassign order' });
  }
});

// Distance, auto-assign rules, vehicle classes, stored routes and the batch: lib/auto-assign.js

// POST /api/dispatch/auto-assign
// Assigns the nearest available driver to a single order
router.post('/auto-assign', async (req, res) => {
  try {
    const { order_id } = req.body;
    if (!order_id) return res.status(400).json({ success: false, message: 'order_id required' });

    const [order] = await query(
      'SELECT * FROM orders WHERE id = ? AND tenant_id = ? AND status IN (\'pending\',\'confirmed\',\'pickup_assigned\') AND driver_id IS NULL',
      [order_id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found or already assigned' });
    // Waiting for an OK over the merchant's credit limit (release 1.8d-b2, D133): no driver gets it
    try { await assertNotHeld(req.tenantId, order.id); } catch (e) {
      if (e instanceof CreditError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
      throw e;
    }
    // (nearest to the pickup means nothing for a driver who gets the parcel from the pickup driver)
    if (isSplitOpen(order)) {
      return res.status(409).json({ success: false, code: 'WAITS_FOR_PICKUP', message: 'This order is collected by its own pickup driver: choose its delivery driver by hand' });
    }

    const cfg = await loadAssignmentConfig(req.tenantId);
    const allowedVehicles = cfg.enforceVehicleCapacity ? allowedVehicleTypes(order) : null;

    // Drivers who can take orders now, with where they are (lib/auto-assign.js loadCandidates: a driver whose app has been
    // quiet past the company's limit counts as offline)
    const { drivers } = await loadCandidates(req.tenantId, cfg);

    if (!drivers.length) {
      return res.status(409).json({ success: false, message: 'No available drivers at this time' });
    }

    // Apply hard filters: capacity, min rating, max active-orders cap
    const rejected = { capacity: 0, rating: 0, capped: 0 };
    const eligibleDrivers = drivers.filter(d => {
      if (allowedVehicles && !allowedVehicles.includes(d.vehicle_type)) { rejected.capacity++; return false; }
      if (cfg.minRating > 0 && parseFloat(d.rating || 0) < cfg.minRating) { rejected.rating++; return false; }
      if (d.active_orders >= cfg.maxOrdersPerDriver) { rejected.capped++; return false; }
      return true;
    });
    if (!eligibleDrivers.length) {
      return res.status(409).json({
        success: false,
        message: 'No eligible drivers (filtered by capacity / rating / load cap)',
        data: { rejected, total_available: drivers.length },
      });
    }

    // Use pickup coords for distance (driver goes to pickup first), fallback to recipient
    const pickupLat = parseFloat(order.sender_lat || order.pickup_lat) || parseFloat(order.recipient_lat);
    const pickupLng = parseFloat(order.sender_lng || order.pickup_lng) || parseFloat(order.recipient_lng);
    const hasCoords = !isNaN(pickupLat) && !isNaN(pickupLng);

    // Score each driver using road distance from OSRM (drivers whose point counts)
    const driversWithGPS = eligibleDrivers.filter(d => d.pos_ok);
    let matrix = null;
    if (hasCoords && driversWithGPS.length > 0) {
      // Use OSRM distance matrix for accurate road-distance scoring
      try {
        const origins = driversWithGPS.map(d => ({ lat: parseFloat(d.last_lat), lng: parseFloat(d.last_lng) }));
        const destinations = [{ lat: pickupLat, lng: pickupLng }];
        matrix = await getDistanceMatrix(origins, destinations);
      } catch (osrmErr) {
        console.warn('[Dispatch] OSRM matrix failed, fallback haversine:', osrmErr.message);
      }
    }

    // Every eligible driver is scored (lib/auto-assign.js placeDriver): road distance where the matrix has one, else
    // straight km from a point that counts, else not known (a driver of the order's zone counts as there, after the known)
    const coord = { lat: pickupLat, lng: pickupLng, valid: hasCoords };
    const scored = eligibleDrivers.map(d => {
      const mi = matrix ? driversWithGPS.indexOf(d) : -1;
      const roadKm = mi >= 0 ? (matrix.distances_km[mi]?.[0] ?? null) : null;
      const { distKm, known } = placeDriver(d, order, coord, roadKm);
      const etaMin = roadKm != null ? (matrix.durations_min[mi]?.[0] ?? null) : null;
      const load = Number(d.active_orders) || 0;
      return { ...d, distKm, known, etaMin, load, score: load * 10 + distKm };
    });

    // The zone rule's groups in turn, each within the max distance
    const { best, reason } = pickDriver(order, scored, cfg);
    if (reason === 'no_driver_in_zone') {
      return res.status(409).json({ success: false, code: 'NO_DRIVER_IN_ZONE', message: 'No free driver in this order’s zone' });
    }
    if (reason) {
      const knownKm = scored.filter(s => s.known).map(s => s.distKm);
      return res.status(409).json({
        success: false,
        message: `No drivers within ${cfg.maxDistanceKm} km of pickup`,
        data: { closest_km: knownKm.length ? Math.min(...knownKm).toFixed(2) : null },
      });
    }

    // Assign, only while it's still unassigned (the automatic run or a colleague may have just done it)
    const taken = await execute(
      "UPDATE orders SET driver_id = ?, status = 'assigned' WHERE id = ? AND tenant_id = ? AND driver_id IS NULL AND status IN ('pending','confirmed')",
      [best.id, order_id, req.tenantId]
    );
    if (!taken.affectedRows) return res.status(409).json({ success: false, message: 'This order was just assigned' });
    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order_id]);
    await execute(
      'INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)',
      [order_id, best.id, req.user.id]
    );

    // Store driver-to-pickup ETA
    if (best.etaMin && best.etaMin < 999) {
      await execute('UPDATE orders SET driver_eta_min = ? WHERE id = ?', [best.etaMin, order_id]).catch(() => {});
    }
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order_id, 'assigned', req.user.id, `Auto-assigned to ${best.full_name} (${best.known ? best.distKm.toFixed(1) + ' km / ' + (best.etaMin ? best.etaMin.toFixed(0) + ' min' : '?') + ' away' : best.distKm === 0 ? 'same zone' : 'position not known'})`]
    );
    await execute("UPDATE drivers SET status = 'busy' WHERE id = ?", [best.id]);

    // Cascade: mark all packages as 'assigned'
    await execute(
      `UPDATE packages SET status = 'assigned'
       WHERE order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in')`,
      [order_id, req.tenantId]
    ).catch(() => {});

    // Compute and store pickup→delivery route (best-effort, in the background)
    storeOrderRoute(order).catch(() => {});

    // Billed when a driver is assigned, as a manual assign is (auto-assigned orders got no invoice)
    await createInvoiceFromOrder(order_id, req.tenantId, req.user?.id)
      .catch(e => console.error('⚠️ Failed to auto-create invoice on auto-assign:', e.message));
    // An AWB number as a manual assignment gives (auto-assigned orders had none)
    if (!order.awb_number) {
      try {
        await execute('UPDATE orders SET awb_number = ? WHERE id = ? AND awb_number IS NULL', [await generateAWB(req.tenantId), order_id]);
      } catch (e) { console.error('⚠️ Failed to auto-assign AWB:', e.message); }
    }

    // Notify driver (email + push + in-app + SMS to recipient)
    notifyDriverAssigned({
      order, driver: best, tenantId: req.tenantId,
    }).catch(e => console.error('[Notify] Auto-assign error:', e.message));
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'assigned', driverAssigned: true });

    return res.json({
      success: true,
      message: `Auto-assigned to ${best.full_name}`,
      data: { driver_id: best.id, driver_name: best.full_name, distance_km: best.known ? best.distKm.toFixed(2) : null, eta_min: best.etaMin || null }
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Auto-assign failed' });
  }
});

// POST /api/dispatch/auto-assign-all
// Auto-assigns all unassigned pending/confirmed orders to nearest available drivers
router.post('/auto-assign-all', async (req, res) => {
  try {
    const cfg = await loadAssignmentConfig(req.tenantId);

    let wf;
    try { wf = await warehouseFilter(req, req.body?.warehouse_id ?? req.query?.warehouse_id); } catch (err) { if (scopeReply(res, err)) return; throw err; }
    wf = withCity(wf, req.body?.city ?? req.query?.city);
    const unassigned = await query(
      `SELECT * FROM orders o WHERE o.tenant_id = ?${wf.sql} AND o.status IN ('pending','confirmed') AND o.driver_id IS NULL
         AND NOT ${splitOpenSql('o')} ORDER BY o.created_at ASC`,
      [req.tenantId, ...wf.params]
    );
    if (!unassigned.length) return res.json({ success: true, message: 'No unassigned orders', assigned: 0 });

    const { error, assigned, skipped, results } = await autoAssignBatch({
      tenantId: req.tenantId, userId: req.user.id, orders: unassigned, cfg, note: 'Batch auto-assigned to',
    });
    if (error === 'no_drivers') return res.status(409).json({ success: false, message: 'No available drivers' });
    if (error === 'no_rating') return res.status(409).json({ success: false, message: `No drivers meet min rating ${cfg.minRating}` });

    return res.json({
      success: true,
      message: `Auto-assigned ${assigned} orders` + (skipped.length ? `, ${skipped.length} skipped` : ''),
      assigned,
      skipped_count: skipped.length,
      results,
      skipped,
      config: cfg,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Batch auto-assign failed' });
  }
});

export default router;
