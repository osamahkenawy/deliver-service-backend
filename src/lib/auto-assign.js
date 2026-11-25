/**
 * auto-assign.js — choosing drivers for orders automatically.
 *
 * The Dispatch auto-assign rules, the batch behind Dispatch "Auto assign all", and
 * Settings › Automation › "Assign new orders automatically": every minute, for each company that
 * switched it on, the same batch runs over its new orders (runAutoAssign).
 */
import cron from 'node-cron';
import { query, execute } from './database.js';
import { waitingHolds } from './merchant-credit.js';
import { notifyDriverAssigned } from './notify.js';
import { dispatchOrderWebhooks } from './webhook-dispatcher.js';
import { createInvoiceFromOrder } from '../routes/invoices.js';
import { splitOpenSql } from './pickup-assignment.js';
import { getDistanceMatrix, getRoute } from './routing.js';
import { withZoneIds, zoneIdsOf } from './driver-zones.js';
import { generateAWB } from './awb.js';
import { licenceOkSql, companyToday } from './driver-licence.js';
import { getAutomation } from './automation.js';

/* ─────────────────────────────────────────────────────────────────
   Haversine distance (km) between two lat/lng points
───────────────────────────────────────────────────────────────── */
export function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
            Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180) * Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/* ─────────────────────────────────────────────────────────────────
   Per-tenant auto-assign configuration
   Reads from `settings` (key-value); all values optional.
     max_orders_per_driver       INT   default 5
     min_driver_rating           FLOAT default 0   (0 = disabled)
     max_assign_distance_km      FLOAT default 0   (0 = unlimited)
     enforce_vehicle_capacity    BOOL  default true
     zone_assign_mode            off | prefer | strict, default off (see zoneGroups)
───────────────────────────────────────────────────────────────── */
export const ZONE_MODES = ['off', 'prefer', 'strict'];

export async function loadAssignmentConfig(tenantId) {
  const rows = await query(
    "SELECT `key`, `value` FROM settings WHERE tenant_id = ? AND `key` IN " +
      "('max_orders_per_driver','min_driver_rating','max_assign_distance_km','enforce_vehicle_capacity','zone_assign_mode')",
    [tenantId]
  );
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const num = (v, def) => {
    const n = parseFloat(v);
    return isNaN(n) ? def : n;
  };
  const bool = (v, def) => {
    if (v == null) return def;
    const s = String(v).toLowerCase();
    return s === 'true' || s === '1' || s === 'yes';
  };
  const zoneMode = ZONE_MODES.includes(map.zone_assign_mode) ? map.zone_assign_mode : 'off';
  return {
    maxOrdersPerDriver: Math.max(1, parseInt(num(map.max_orders_per_driver, 5), 10)),
    minRating: Math.max(0, num(map.min_driver_rating, 0)),
    maxDistanceKm: Math.max(0, num(map.max_assign_distance_km, 0)),
    enforceVehicleCapacity: bool(map.enforce_vehicle_capacity, true),
    zoneMode,
    zoneIds: zoneMode === 'off' ? [] : (await query('SELECT id FROM zones WHERE tenant_id = ? AND is_active = 1', [tenantId])).map(z => z.id),
  };
}

/* ─────────────────────────────────────────────────────────────────
   Settings › Automation › Zones (zone_assign_mode): the order's zone, from its drop-off pin, decides
   who it goes to.
     off     any driver, the zone plays no part
     prefer  drivers in the zone and drivers with no zone first, the nearest of them wins; then anyone
     strict  drivers in the zone and drivers with no zone, the nearest wins; with none free the order waits
   A driver with no zone works in every zone, picked by where they are (owner, Nov 18 2026: "nearest wins"; until then
   they came after every driver of the order's zone, however far). An order with no zone can go to anyone in every mode,
   so it never gets stuck. A deactivated zone
   counts as no zone, for orders and drivers alike. While a rule is on, Busy drivers under the order
   limit can take orders too: a driver turns Busy after their first order, so a small zone would
   otherwise queue up. Staff can always assign anyone by hand (zoneOverrideNote logs it).
───────────────────────────────────────────────────────────────── */
export const takingOrdersSql = (cfg) => (cfg.zoneMode === 'off' ? "d.status = 'available'" : "d.status IN ('available','busy')");

/**
 * The drivers to try for an order, group by group. A driver with several zones (zone_ids, lib/driver-zones.js) is in
 * the order's zone when it is any of theirs; with none of them active they count as No zone. Drivers with no zone share
 * the first group with the zone's own drivers (Nov 18 2026), so pickDriver gives it to the nearest of them.
 */
export function zoneGroups(order, drivers, cfg) {
  if (cfg.zoneMode === 'off' || !cfg.zoneIds.includes(order.zone_id)) return [drivers];
  const live = (d) => zoneIdsOf(d).filter(z => cfg.zoneIds.includes(z));
  const groups = [drivers.filter(d => { const z = live(d); return !z.length || z.includes(order.zone_id); })];
  if (cfg.zoneMode === 'prefer') groups.push(drivers.filter(d => { const z = live(d); return z.length > 0 && !z.includes(order.zone_id); }));
  return groups;
}

/**
 * The order inside a group (Nov 18 2026): a driver whose distance is known (placeDriver) before one whose isn't, then the
 * lowest score (10 per open order + km), then fewer open orders, then the lower driver id. (Ties used to fall to the
 * order the database listed the drivers in.)
 */
export const byRank = (a, b) => (Number(!a.known) - Number(!b.known)) || (a.score - b.score) || ((a.load ?? 0) - (b.load ?? 0)) || (a.id - b.id);

/**
 * The best driver (byRank) of the first group that has one within the distance limit: { best }.
 * Else { reason }: 'out_of_range' (too far) or 'no_driver_in_zone' (Zone only, nobody to ask).
 */
export function pickDriver(order, scored, cfg) {
  const groups = zoneGroups(order, scored, cfg);
  for (const group of groups) {
    const within = cfg.maxDistanceKm > 0 ? group.filter(s => s.distKm <= cfg.maxDistanceKm) : group;
    if (within.length) return { best: [...within].sort(byRank)[0] };
  }
  return { reason: groups.some(g => g.length) ? 'out_of_range' : 'no_driver_in_zone' };
}

/** Zone only: no driver who can take orders now could take this one, so it waits (shown on Dispatch) */
export function waitsForZoneDriver(order, drivers, cfg) {
  if (cfg.zoneMode !== 'strict') return false;
  const taking = drivers.filter(d => ['available', 'busy'].includes(d.status) && Number(d.active_orders) < cfg.maxOrdersPerDriver);
  return !zoneGroups(order, taking, cfg).some(g => g.length);
}

/** For the order log when staff give an order to a driver of another zone while a zone rule is on, else '' */
export async function zoneOverrideNote(tenantId, order, driver) {
  const cfg = await loadAssignmentConfig(tenantId);
  const from = order.zone_id;
  if (!cfg.zoneIds.includes(from) || driver?.zone_id == null) return '';
  const row = { id: driver.id, zone_id: driver.zone_id, zone_ids: driver.zone_ids };
  if (!Array.isArray(row.zone_ids)) await withZoneIds(tenantId, [row]);
  const live = zoneIdsOf(row).filter(z => cfg.zoneIds.includes(z));
  if (!live.length || live.includes(from)) return '';
  const to = live[0];
  const zones = await query('SELECT id, name FROM zones WHERE id IN (?, ?)', [from, to]);
  const name = (id) => zones.find(z => z.id === id)?.name;
  return ` (zone rule overridden: order in ${name(from)}, driver in ${name(to)})`;
}

/* Pick the minimum vehicle class an order requires based on weight.
   Heavier parcels exclude smaller vehicles. */
export function allowedVehicleTypes(order) {
  const w = parseFloat(order.weight_kg) || 0;
  if (w > 200) return ['truck'];
  if (w > 50)  return ['van', 'truck'];
  if (w > 20)  return ['car', 'van', 'truck'];
  if (w > 5)   return ['motorcycle', 'car', 'van', 'truck'];
  // Light parcels (5 kg or less) can also go by bicycle
  return ['bicycle', 'motorcycle', 'car', 'van', 'truck'];
}

/* Compute and store an assigned order's pickup→delivery route. Callers don't await it:
   a slow routing service must not hold up the assignment response. */
export async function storeOrderRoute(order) {
  const pLat = parseFloat(order.sender_lat || order.pickup_lat);
  const pLng = parseFloat(order.sender_lng || order.pickup_lng);
  const dLat = parseFloat(order.recipient_lat);
  const dLng = parseFloat(order.recipient_lng);
  if (isNaN(pLat) || isNaN(pLng) || isNaN(dLat) || isNaN(dLng)) return;
  const routeData = await getRoute(pLat, pLng, dLat, dLng);
  await execute(
    'UPDATE orders SET route_distance_km = ?, route_duration_min = ?, route_polyline = ? WHERE id = ?',
    [routeData.distance_km, routeData.duration_min, JSON.stringify(routeData.polyline), order.id]
  );
}

/* ─────────────────────────────────────────────────────────────────
   Where each driver is (Nov 18 2026; owner: a driver with no zone should get orders automatically by where they are;
   docs/auto-assign-no-zone-2026-11). A driver's position is the latest point their app sent (driver_locations). It counts
   for the company's "Minutes without a location" (Settings › Automation › Drivers, 60 by default), the limit after which
   the company sets a quiet driver Offline (lib/stale-driver-checker.js, every 10 minutes):
     - "Set drivers offline when their app goes quiet" on (the default): a driver whose app has sent nothing for longer,
       or never, counts as Offline here too, so no automatic order goes to them before that job catches up. Before, an
       old point placed them as if they were still there, and a zone driver who never sent one counted as standing at
       every pickup in their zone (0 km), ahead of a driver with no zone who was really there.
     - off: such a driver can still get an order, but only after every driver whose distance is known.
   An older point never makes a driver near. Distance: road km to the pickup (the drop-off when the order has no pickup
   pin) from the routing engine, else straight km. Not known (no point that counts, or an order with no pin): a driver of
   the order's zone counts as being there (0 km, as before), but after every driver whose distance is known (byRank).
───────────────────────────────────────────────────────────────── */
const OPEN_STATUSES_SQL = "('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')";

/** True when the driver's latest point (last_lat/last_lng, pos_age_s seconds old) is a real one no older than `minutes` */
export function positionCounts(d, minutes) {
  const lat = parseFloat(d.last_lat), lng = parseFloat(d.last_lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0) || d.pos_age_s == null) return false;
  return Number(d.pos_age_s) <= minutes * 60;
}

/**
 * The drivers who can take orders now (active, licence valid, Available, or Busy too while a zone rule is on), each with
 * their zones, open orders and latest point; pos_ok says the point counts (one that doesn't is cleared). With "Set
 * drivers offline when their app goes quiet" on, drivers quiet for longer than its limit are left out: { drivers, quiet }.
 */
export async function loadCandidates(tenantId, cfg) {
  const [{ driverOffline }, today] = await Promise.all([getAutomation(tenantId), companyToday(tenantId)]);
  const rows = await query(
    `SELECT d.id, d.full_name, d.zone_id, d.rating, d.vehicle_type,
            dl.lat as last_lat, dl.lng as last_lng, TIMESTAMPDIFF(SECOND, dl.recorded_at, NOW()) AS pos_age_s,
            (SELECT COUNT(*) FROM orders WHERE driver_id = d.id AND status IN ${OPEN_STATUSES_SQL}) as active_orders
     FROM drivers d
     LEFT JOIN driver_locations dl ON dl.id = (SELECT MAX(x.id) FROM driver_locations x WHERE x.driver_id = d.id) /* this driver's latest point only (release 1.1, N7) */
     WHERE d.tenant_id = ? AND d.is_active = TRUE AND ${takingOrdersSql(cfg)} AND ${licenceOkSql('d')}`,
    [tenantId, today] /* a driver whose licence has ended gets none (release 1.9c-b, D43) */
  );
  for (const d of rows) {
    d.pos_ok = positionCounts(d, driverOffline.minutes);
    if (!d.pos_ok) { d.last_lat = null; d.last_lng = null; }
  }
  const drivers = driverOffline.enabled ? rows.filter(d => d.pos_ok) : rows;
  await withZoneIds(tenantId, drivers); // drivers with several zones (zoneGroups, placeDriver)
  return { drivers, quiet: rows.length - drivers.length };
}

/** One driver for one order: { distKm, known }. coord = the order's pickup { lat, lng, valid }; roadKm from the routing engine */
export function placeDriver(d, order, coord, roadKm = null) {
  if (d.pos_ok && roadKm != null) return { distKm: roadKm, known: true };
  if (d.pos_ok && coord?.valid) return { distKm: haversineKm(parseFloat(d.last_lat), parseFloat(d.last_lng), coord.lat, coord.lng), known: true };
  return { distKm: order.zone_id && zoneIdsOf(d).includes(order.zone_id) ? 0 : 999, known: false };
}

/* ─────────────────────────────────────────────────────────────────
   Batch: give each order (in the order given) the best Available driver within the rules, scored by
   distance to the pickup plus 10 per order the driver already carries.
   excludePrevious: skip drivers the order was already given to (they let it time out, declined it or
   were taken off it), for the automatic run. Returns { error } when no driver can take any order:
   'no_drivers' (none Available) or 'no_rating' (none meets the minimum rating).
───────────────────────────────────────────────────────────────── */
export async function autoAssignBatch({ tenantId, userId = null, orders, cfg, excludePrevious = false, note = 'Batch auto-assigned to' }) {
  const maxOrdersPerDriver = cfg.maxOrdersPerDriver;
  // Who can take orders now and where they are (loadCandidates: a driver quiet past the company's limit counts as offline)
  const { drivers } = await loadCandidates(tenantId, cfg);
  if (!drivers.length) return { error: 'no_drivers', assigned: 0, skipped: [], results: [] };

  // Pre-filter by min rating (vehicle capacity is per-order, applied below)
  const ratingOk = cfg.minRating > 0
    ? drivers.filter(d => parseFloat(d.rating || 0) >= cfg.minRating)
    : drivers;
  if (!ratingOk.length) return { error: 'no_rating', assigned: 0, skipped: [], results: [] };

  // Drivers each order already had
  const previous = new Map();
  if (excludePrevious && orders.length) {
    const rows = await query(
      `SELECT DISTINCT order_id, driver_id FROM order_assignments WHERE order_id IN (${orders.map(() => '?').join(',')})`,
      orders.map(o => o.id)
    );
    for (const r of rows) {
      if (!previous.has(r.order_id)) previous.set(r.order_id, new Set());
      previous.get(r.order_id).add(r.driver_id);
    }
  }

  // Pre-compute OSRM distance matrix: drivers whose point counts → all order pickup/recipient locations
  const driversWithGPS = ratingOk.filter(d => d.pos_ok);
  const orderCoords = orders.map(o => {
    const lat = parseFloat(o.sender_lat || o.pickup_lat) || parseFloat(o.recipient_lat);
    const lng = parseFloat(o.sender_lng || o.pickup_lng) || parseFloat(o.recipient_lng);
    return { lat, lng, valid: !isNaN(lat) && !isNaN(lng) };
  });

  // Build distance lookup: distMatrix[driverIdx][orderIdx] = km
  let distMatrix = null;
  if (driversWithGPS.length > 0 && orderCoords.some(c => c.valid)) {
    try {
      const validOrders = orderCoords.filter(c => c.valid);
      const origins = driversWithGPS.map(d => ({ lat: parseFloat(d.last_lat), lng: parseFloat(d.last_lng) }));
      const destinations = validOrders.map(c => ({ lat: c.lat, lng: c.lng }));
      const matrix = await getDistanceMatrix(origins, destinations);
      distMatrix = { matrix, driverMap: driversWithGPS, orderIndices: [] };
      // Map original order indices to matrix column indices
      let colIdx = 0;
      orderCoords.forEach((c, i) => {
        distMatrix.orderIndices[i] = c.valid ? colIdx++ : -1;
      });
    } catch (err) {
      console.warn('[Dispatch] Batch OSRM matrix failed, fallback haversine:', err.message);
    }
  }

  // Track active orders per driver in-memory during batch — seed with EXISTING active orders
  // so the cap is enforced across both pre-existing and newly-assigned work.
  const driverLoad = {};
  ratingOk.forEach(d => { driverLoad[d.id] = parseInt(d.active_orders, 10) || 0; });

  let assigned = 0;
  const skipped = [];
  const results = [];
  const routeQueue = [];
  const gotOrders = new Set(); // drivers given an order in this batch

  // Orders waiting for an OK over the merchant's credit limit (release 1.8d-b2, D133): no driver gets them
  const held = await waitingHolds(tenantId, orders.map(o => o.id)).catch(() => new Map());
  for (let oi = 0; oi < orders.length; oi++) {
    const order = orders[oi];
    if (held.has(Number(order.id))) { skipped.push({ order_id: order.id, order_number: order.order_number, reason: 'on_hold' }); continue; }
    const oCoord = orderCoords[oi];
    const allowedVehicles = cfg.enforceVehicleCapacity ? allowedVehicleTypes(order) : null;
    const before = previous.get(order.id);

    const available = ratingOk.filter(d => {
      if (before?.has(d.id)) return false;
      if (driverLoad[d.id] >= maxOrdersPerDriver) return false;
      if (allowedVehicles && !allowedVehicles.includes(d.vehicle_type)) return false;
      return true;
    });
    if (!available.length) {
      skipped.push({ order_id: order.id, order_number: order.order_number, reason: 'no_eligible_driver' });
      continue;
    }

    const scored = available.map(d => {
      // Road km from the matrix when it has one; else placeDriver uses straight km, else the distance isn't known
      let roadKm = null;
      if (distMatrix && oCoord.valid) {
        const driverIdx = distMatrix.driverMap.findIndex(dm => dm.id === d.id);
        const orderCol = distMatrix.orderIndices[oi];
        if (driverIdx >= 0 && orderCol >= 0) roadKm = distMatrix.matrix.distances_km[driverIdx]?.[orderCol] ?? null;
      }
      const { distKm, known } = placeDriver(d, order, oCoord, roadKm);
      return { ...d, distKm, known, load: driverLoad[d.id], score: driverLoad[d.id] * 10 + distKm };
    });

    // The zone rule's groups in turn, each within the max distance
    const { best, reason } = pickDriver(order, scored, cfg);
    if (!best) {
      skipped.push({ order_id: order.id, order_number: order.order_number, reason });
      continue;
    }

    // Only while it's still unassigned: someone (or the automatic run) may have given it a driver since
    const taken = await execute(
      "UPDATE orders SET driver_id = ?, status = 'assigned' WHERE id = ? AND tenant_id = ? AND driver_id IS NULL AND status IN ('pending','confirmed')",
      [best.id, order.id, tenantId]
    );
    if (!taken.affectedRows) {
      skipped.push({ order_id: order.id, order_number: order.order_number, reason: 'already_assigned' });
      continue;
    }
    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [order.id]);
    await execute(
      'INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)',
      [order.id, best.id, userId]
    );

    // Store driver-to-pickup ETA from OSRM matrix
    if (distMatrix && oCoord.valid) {
      const driverIdx = distMatrix.driverMap.findIndex(dm => dm.id === best.id);
      const orderCol = distMatrix.orderIndices[oi];
      if (driverIdx >= 0 && orderCol >= 0) {
        const etaMin = distMatrix.matrix.durations_min[driverIdx]?.[orderCol];
        if (etaMin != null && etaMin < 999) {
          await execute('UPDATE orders SET driver_eta_min = ? WHERE id = ?', [etaMin, order.id]).catch(() => {});
        }
      }
    }

    // Pickup→delivery route is stored after the batch (see below)
    routeQueue.push(order);
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order.id, 'assigned', userId, `${note} ${best.full_name}${best.known ? ` (${best.distKm.toFixed(1)} km away)` : ''}`]
    );

    // Cascade: mark all packages as 'assigned'
    await execute(
      `UPDATE packages SET status = 'assigned'
       WHERE order_id = ? AND tenant_id = ? AND status IN ('created','warehouse_in')`,
      [order.id, tenantId]
    ).catch(() => {});

    driverLoad[best.id]++;
    gotOrders.add(best.id);
    assigned++;
    results.push({
      order_id: order.id,
      order_number: order.order_number,
      driver: best.full_name,
      distance_km: best.known ? Number(best.distKm.toFixed(2)) : null,
    });

    await createInvoiceFromOrder(order.id, tenantId, userId)
      .catch(e => console.error('⚠️ Failed to auto-create invoice on bulk auto-assign:', e.message));
    // An AWB number as a manual assignment gives (auto-assigned orders had none)
    if (!order.awb_number) {
      try {
        await execute('UPDATE orders SET awb_number = ? WHERE id = ? AND awb_number IS NULL', [await generateAWB(tenantId), order.id]);
      } catch (e) { console.error('⚠️ Failed to auto-assign AWB:', e.message); }
    }

    // Notify each driver per assignment
    notifyDriverAssigned({
      order, driver: best, tenantId,
    }).catch(() => {});
    dispatchOrderWebhooks({ tenantId, orderId: order.id, status: 'assigned', driverAssigned: true });
  }

  // Drivers given orders are busy now. (Every driver with any open work used to be set busy, even
  // with nothing new: run every minute, that took drivers with an order not yet accepted off the list.)
  for (const driverId of gotOrders) {
    await execute("UPDATE drivers SET status = 'busy' WHERE id = ?", [driverId]);
  }

  // Store pickup→delivery routes one at a time in the background (best-effort), so a slow
  // routing service neither delays the caller nor gets a burst of parallel requests
  (async () => {
    for (const o of routeQueue) await storeOrderRoute(o).catch(() => {});
  })();

  return { assigned, skipped, results };
}

/* ─────────────────────────────────────────────────────────────────
   Settings › Automation › "Assign new orders automatically" (auto_assign_enabled)
   Every minute, for each company that switched it on (active or on trial): its unassigned orders
   (pending/confirmed, not waiting for their own pickup driver, created in the last 7 days, not
   scheduled more than an hour ahead), oldest first, go through the batch above. The batch skips
   drivers an order already had, so an order a driver let time out goes to someone else. While some
   driver is Available, an order none of them could take is tried again after 3 minutes.
───────────────────────────────────────────────────────────────── */
const RETRY_AFTER_MS = 3 * 60_000;
const MAX_ORDERS_PER_RUN = 100;
const triedAt = new Map(); // order id → when a run last couldn't place it
let cronJob = null;
let running = false;

export function startAutoAssign() {
  if (cronJob) return;
  cronJob = cron.schedule('* * * * *', async () => {
    if (running) return; // a slow run is still going: skip this minute
    running = true;
    try {
      await runAutoAssign();
    } catch (err) {
      console.error('[AutoAssign] Error:', err.message);
    } finally {
      running = false;
    }
  });
  console.log('[AutoAssign] Cron started — every minute, for companies that switched it on');
}

// scheduled_at holds the wall-clock time typed for the company, so "an hour ahead" is in its time zone
function wallClock(timeZone, ms) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms));
  } catch {
    return wallClock('UTC', ms);
  }
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

// One pass over every company that has it on (exported so a test can run it without the cron)
export async function runAutoAssign() {
  const tenants = await query(
    `SELECT t.id, t.timezone FROM tenants t
       JOIN settings s ON s.tenant_id = t.id AND s.\`key\` = 'auto_assign_enabled'
      WHERE LOWER(s.\`value\`) IN ('true','1','yes') AND t.status IN ('active','trial')`
  );
  for (const tenant of tenants) {
    try {
      await autoAssignTenant(tenant);
    } catch (err) {
      console.error(`[AutoAssign] tenant ${tenant.id}:`, err.message);
    }
  }
  const dayAgo = Date.now() - 24 * 3600_000;
  for (const [id, at] of triedAt) if (at < dayAgo) triedAt.delete(id);
}

async function autoAssignTenant(tenant) {
  const rows = await query(
    `SELECT * FROM orders o
      WHERE o.tenant_id = ? AND o.status IN ('pending','confirmed') AND o.driver_id IS NULL
        AND NOT ${splitOpenSql('o')}
        AND (o.scheduled_at IS NULL OR o.scheduled_at <= ?)
        AND o.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
      ORDER BY o.created_at ASC LIMIT 500`,
    [tenant.id, wallClock(tenant.timezone, Date.now() + 3600_000)]
  );
  const now = Date.now();
  const orders = rows.filter(o => !(triedAt.get(o.id) > now - RETRY_AFTER_MS)).slice(0, MAX_ORDERS_PER_RUN);
  if (!orders.length) return;

  const cfg = await loadAssignmentConfig(tenant.id);
  const r = await autoAssignBatch({ tenantId: tenant.id, orders, cfg, excludePrevious: true, note: 'Auto-assigned to' });
  if (r.error) return; // no driver free (or none rated high enough): checked again next minute
  const placed = new Set(r.results.map(x => x.order_id));
  for (const o of orders) {
    if (placed.has(o.id)) triedAt.delete(o.id);
    else triedAt.set(o.id, now);
  }
  if (r.assigned) {
    console.log(`[AutoAssign] tenant ${tenant.id}: ${r.assigned} order(s) assigned, ${orders.length - r.assigned} waiting`);
  }
}
