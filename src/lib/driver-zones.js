/**
 * driver-zones.js — the zone a driver works in, and every change to it.
 *
 * drivers.zone_id is the zone the driver works in now; NULL = No zone, they work anywhere (a GPS
 * ping doesn't fill it in). moveDrivers() is the only code that changes it for an existing driver:
 * it writes driver_zone_moves (who moved whom, from where, to where, why, what happened to their
 * orders) and tells the driver. Zone names are copied onto the row, so the history still reads
 * after a zone is renamed or deleted.
 *
 * A move never touches a parcel the driver has: collected orders stay with them. Orders not
 * collected yet stay too, unless staff send them back to Dispatch (the same as Unassign). An order
 * the driver is the chosen pickup driver of stays whatever staff pick, because Unassign keeps the
 * pickup driver: staff change that one in Dispatch.
 *
 * A cover is a move with an end: zone_id is the covered zone, so every screen and the zone rule
 * just work, and return_zone_id / return_at (UTC) say where and when they go back. runZoneReturns()
 * takes them back every minute. A permanent move during a cover cancels the return. If the zone
 * they came from is gone by then, they get No zone and the team is told.
 *
 * Several zones (owner, Nov 17 2026: "search and select multiple zones for driver"): drivers.zone_id stays the MAIN zone,
 * so every screen, report and move above keeps working, and driver_zones holds the driver's OTHER zones (position = the
 * order staff picked them in). A driver works in the main zone and the others: zoneIdsOf() / withZoneIds(). No zone
 * means anywhere, so a driver with no main zone has no others (a move to No zone clears them). A move for good to one of
 * the others makes it the main one; a cover leaves the others alone, so the driver comes back to the same list. When the
 * zone a cover came from is gone, the first other zone becomes the main one. setDriverZones() is the Add/Edit driver form.
 */
import cron from 'node-cron';
import { query, execute } from './database.js';
import { tellDriver, tellDispatchers, splitOpenSql } from './pickup-assignment.js';
import { unassignDeliveryDriver } from './order-lifecycle.js';
import { validTimeZone, localDate, localMidnight } from './report-period.js';

const NOT_COLLECTED = ['assigned', 'accepted', 'pickup_assigned'];
const COLLECTED = ['picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
const OPEN = [...NOT_COLLECTED, ...COLLECTED].map(s => `'${s}'`).join(',');
const NOT_PICKED_UP = ['pending', 'confirmed', ...NOT_COLLECTED];

export const ZONE_REFUSED = 'Choose an active zone of your company';
const UNTIL_REFUSED = 'Choose a time in the future, within a year';
const UNTIL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const YEAR_MS = 366 * 86400000;
const utcText = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** The company's zone when it is active, else null */
export async function activeZone(tenantId, zoneId) {
  const id = parseInt(zoneId, 10);
  if (!id) return null;
  const [zone] = await query('SELECT id, name FROM zones WHERE id = ? AND tenant_id = ? AND is_active = 1', [id, tenantId]);
  return zone || null;
}

/** Most zones one driver can have (the main one included) */
export const MAX_DRIVER_ZONES = 50;

/** A driver row's zones: the main one first, then the others (withZoneIds fills zone_ids). No main zone: [] (anywhere) */
export const zoneIdsOf = (d) => (d?.zone_id == null ? [] : Array.isArray(d.zone_ids) ? d.zone_ids : [d.zone_id]);

/** These drivers' other zones (not the main one): Map driver id → [zone id…] in the order staff picked them */
export async function otherZoneIds(tenantId, driverIds) {
  const ids = [...new Set((driverIds || []).map(n => parseInt(n, 10)).filter(Boolean))];
  const byDriver = new Map();
  if (!ids.length) return byDriver;
  const rows = await query(
    `SELECT driver_id, zone_id FROM driver_zones WHERE tenant_id = ? AND driver_id IN (${ids.map(() => '?').join(',')})
     ORDER BY driver_id, position, zone_id`,
    [tenantId, ...ids]
  );
  for (const r of rows) {
    if (!byDriver.has(r.driver_id)) byDriver.set(r.driver_id, []);
    byDriver.get(r.driver_id).push(r.zone_id);
  }
  return byDriver;
}

/**
 * Adds zone_ids (the main zone, then the others) to each driver row, in place. names: also zone_names, the same order.
 * The rows need id and zone_id (and zone_name, else the main zone's name is looked up too). A lookup that fails leaves
 * each driver with their main zone only, so a list never breaks over it.
 */
export async function withZoneIds(tenantId, drivers, { names = false } = {}) {
  const list = (drivers || []).filter(d => d && d.id);
  if (!list.length) return drivers;
  let others = new Map();
  try { others = await otherZoneIds(tenantId, list.filter(d => d.zone_id != null).map(d => d.id)); }
  catch (err) { console.error('[DriverZones] other zones:', err.message); }
  for (const d of list) {
    const ids = d.zone_id == null ? [] : [d.zone_id];
    if (d.zone_id != null) for (const z of others.get(d.id) || []) if (!ids.includes(z)) ids.push(z);
    d.zone_ids = ids;
  }
  if (names) {
    const want = [...new Set(list.flatMap(d => d.zone_ids.filter(z => !(z === d.zone_id && d.zone_name))))];
    const nameOf = new Map();
    if (want.length) {
      try {
        const zs = await query(`SELECT id, name FROM zones WHERE tenant_id = ? AND id IN (${want.map(() => '?').join(',')})`, [tenantId, ...want]);
        zs.forEach(z => nameOf.set(z.id, z.name));
      } catch (err) { console.error('[DriverZones] zone names:', err.message); }
    }
    for (const d of list) d.zone_names = d.zone_ids.map(z => (z === d.zone_id && d.zone_name ? d.zone_name : nameOf.get(z) || null));
  }
  return drivers;
}

export function logZoneMove({ tenantId, driverId, from = null, to = null, type = 'move', endsAt = null, reason = null, movedBy = null, ordersKept = 0, ordersReleased = 0 }) {
  return execute(
    `INSERT INTO driver_zone_moves (tenant_id, driver_id, from_zone_id, from_zone_name, to_zone_id, to_zone_name,
       type, ends_at, reason, moved_by, orders_kept, orders_released)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tenantId, driverId, from?.id ?? null, from?.name ?? null, to?.id ?? null, to?.name ?? null,
     type, endsAt, reason, movedBy, ordersKept, ordersReleased]
  );
}

/**
 * When a cover ends: until is 'today' (the end of the company's day) or 'YYYY-MM-DDTHH:mm' on the
 * company's clock. { ms, label } or { error }.
 */
async function coverEnd(tenantId, until) {
  const [tenant] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  const timeZone = validTimeZone(tenant?.timezone || 'Asia/Dubai');
  let ms;
  if (until === 'today') {
    const { y, m, d } = localDate(timeZone, Date.now());
    ms = localMidnight(timeZone, y, m, d + 1);
  } else {
    const x = UNTIL.exec(String(until));
    if (!x) return { error: UNTIL_REFUSED };
    const [y, mo, d, h, mi] = x.slice(1).map(Number);
    if (new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d || h > 23 || mi > 59) return { error: UNTIL_REFUSED };
    ms = localMidnight(timeZone, y, mo - 1, d) + (h * 60 + mi) * 60000;
  }
  if (ms <= Date.now() || ms > Date.now() + YEAR_MS) return { error: UNTIL_REFUSED };
  const label = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
  return { ms, label };
}

/** These drivers' open orders, each with kind: 'pickup' (their own pickup), 'collected' or 'not_collected' */
async function openOrders(tenantId, driverIds) {
  const ph = driverIds.map(() => '?').join(',');
  const rows = await query(
    `SELECT id, order_number, status, driver_id, pickup_driver_id, pickup_driver_explicit, pickup_status
     FROM orders
     WHERE tenant_id = ? AND ((driver_id IN (${ph}) AND status IN (${OPEN}))
       OR (pickup_driver_explicit = 1 AND pickup_driver_id IN (${ph})
           AND COALESCE(pickup_status, 'none') <> 'picked_up' AND status IN (${NOT_PICKED_UP.map(s => `'${s}'`).join(',')})))
     ORDER BY id`,
    [tenantId, ...driverIds, ...driverIds]
  );
  const moving = new Set(driverIds);
  return rows.map(o => {
    const ownPickup = Number(o.pickup_driver_explicit) === 1 && moving.has(o.pickup_driver_id)
      && (o.pickup_status || 'none') !== 'picked_up' && NOT_PICKED_UP.includes(o.status);
    return { ...o, ownPickup, kind: ownPickup ? 'pickup' : COLLECTED.includes(o.status) ? 'collected' : 'not_collected' };
  });
}

/** Takes the driver off an order not collected yet. False when it has moved on since it was listed. */
async function releaseOrder({ tenantId, orderId, driverId, movedBy, note }) {
  try {
    const [order] = await query(
      `SELECT * FROM orders WHERE id = ? AND tenant_id = ? AND driver_id = ? AND status IN (${NOT_COLLECTED.map(s => `'${s}'`).join(',')})`,
      [orderId, tenantId, driverId]
    );
    if (!order) return false;
    await unassignDeliveryDriver({ tenantId, order, userId: movedBy, reason: note });
    return true;
  } catch (err) {
    console.error(`[DriverZones] release order ${orderId}:`, err.message);
    return false;
  }
}

/**
 * Moves drivers to a zone (toZoneId null = No zone). Drivers already there are left alone.
 * until: null = for good, 'today' or a time = a cover. Left out (Edit Driver, imports), a driver
 * already in the zone keeps any cover they are on; given, it extends or ends that cover.
 * dryRun: changes nothing and only says what would happen to their orders.
 * Returns { error } (nothing changed) or { moved, unchanged, released, not_released, orders, ends_at }.
 */
export async function moveDrivers({ tenantId, driverIds, toZoneId = null, reason = null, releaseOrders = false, movedBy = null, dryRun = false, until, tell = true }) {
  const ids = [...new Set((driverIds || []).map(n => parseInt(n, 10)).filter(Boolean))];
  if (!ids.length) return { error: 'Choose at least one driver' };
  const to = toZoneId === null || toZoneId === '' ? null : parseInt(toZoneId, 10);
  if (Number.isNaN(to)) return { error: ZONE_REFUSED };
  if (until && to === null) return { error: 'A temporary move needs a zone' };
  const end = until ? await coverEnd(tenantId, until) : null;
  if (end?.error) return { error: end.error, code: 'BAD_UNTIL' };

  const drivers = await query(
    `SELECT d.id, d.user_id, d.full_name, d.zone_id, d.is_active, d.return_zone_id, d.return_at,
            z.name AS zone_name, rz.name AS return_zone_name
     FROM drivers d
     LEFT JOIN zones z ON z.id = d.zone_id AND z.tenant_id = d.tenant_id
     LEFT JOIN zones rz ON rz.id = d.return_zone_id AND rz.tenant_id = d.tenant_id
     WHERE d.id IN (${ids.map(() => '?').join(',')}) AND d.tenant_id = ?`,
    [...ids, tenantId]
  );
  if (!drivers.length) return { error: 'No matching drivers', notFound: true };

  const leaving = (d) => (d.zone_id ?? null) !== to;
  // Staff said how long for a driver already covering this zone: it extends or ends the cover
  const changing = drivers.filter(d => leaving(d) || (d.return_at && until !== undefined));
  const none = { moved: 0, unchanged: drivers.length, released: 0, not_released: 0, orders: { collected: 0, not_collected: 0, pickups: [] }, ends_at: null };
  if (!changing.length) return none;

  const zone = to === null ? null : await activeZone(tenantId, to);
  if (to !== null && !zone) return { error: ZONE_REFUSED };

  const movingIds = changing.filter(leaving).map(d => d.id);
  const open = movingIds.length ? await openOrders(tenantId, movingIds) : [];
  const endsAt = end ? utcText(end.ms) : null;
  const orders = {
    collected: open.filter(o => o.kind === 'collected').length,
    not_collected: open.filter(o => o.kind === 'not_collected').length,
    pickups: open.filter(o => o.kind === 'pickup').map(o => ({ id: o.id, order_number: o.order_number })),
  };
  if (dryRun) return { ...none, moved: changing.length, unchanged: drivers.length - changing.length, orders, ends_at: endsAt };

  const note = (d) => `Back to Dispatch: ${d.full_name} moved to ${zone ? zone.name : 'No zone'}`;
  let moved = 0, released = 0, notReleased = 0;
  for (const d of changing) {
    // A driver on a cover keeps the zone they came from; a cover back to that zone is simply going back
    const backZone = d.return_at ? { id: d.return_zone_id, name: d.return_zone_name } : { id: d.zone_id, name: d.zone_name };
    const cover = end && backZone.id !== to;
    // Only from the zone read above: a colleague may have just moved them
    const done = await execute(
      'UPDATE drivers SET zone_id = ?, return_zone_id = ?, return_at = ? WHERE id = ? AND tenant_id = ? AND zone_id <=> ?',
      [to, cover ? backZone.id ?? null : null, cover ? endsAt : null, d.id, tenantId, d.zone_id]
    );
    if (!done.affectedRows) continue;
    moved++;
    // The other zones: No zone (anywhere) has none; a move for good to one of them makes it the main one; a cover keeps them
    if (to === null || !cover) {
      await execute(`DELETE FROM driver_zones WHERE tenant_id = ? AND driver_id = ?${to === null ? '' : ' AND zone_id = ?'}`,
        to === null ? [tenantId, d.id] : [tenantId, d.id, to])
        .catch(e => console.error('[DriverZones] other zones after a move:', e.message));
    }

    const theirs = open.filter(o => o.driver_id === d.id || (o.ownPickup && o.pickup_driver_id === d.id));
    let gaveBack = 0;
    if (releaseOrders) {
      for (const o of theirs.filter(x => x.kind === 'not_collected')) {
        if (await releaseOrder({ tenantId, orderId: o.id, driverId: d.id, movedBy, note: note(d) })) gaveBack++;
        else notReleased++;
      }
    }
    released += gaveBack;

    await logZoneMove({
      tenantId, driverId: d.id, from: d.zone_id ? { id: d.zone_id, name: d.zone_name } : null, to: zone,
      type: cover ? 'cover' : 'move', endsAt: cover ? endsAt : null,
      reason, movedBy, ordersKept: theirs.length - gaveBack, ordersReleased: gaveBack,
    });

    if (d.is_active && tell) {
      const then = backZone.name ? ` Then you go back to ${backZone.name}.` : '';
      const where = cover ? `You cover ${zone.name} until ${end.label}.${then}` : zone ? `You now work in ${zone.name}.` : 'You no longer have a zone.';
      const back = gaveBack ? ` ${gaveBack} order(s) not collected yet went back to dispatch.` : '';
      tellDriver({ tenantId, driver: d, title: 'Your zone has changed', body: where + back, tag: 'zone-move' })
        .catch(e => console.error('[DriverZones] notify:', e.message));
    }
  }
  return { moved, unchanged: drivers.length - changing.length, released, not_released: notReleased, orders, ends_at: endsAt };
}

/** Takes one driver back from a cover. Their orders stay with them. */
async function returnDriver(d) {
  let back = d.back_id && Number(d.back_active) ? { id: d.back_id, name: d.back_name } : null;
  // The zone they came from is gone: their first other zone (still active) becomes the main one
  let promoted = false;
  if (!back && d.return_zone_id) {
    try {
      const [o] = await query(
        `SELECT z.id, z.name FROM driver_zones dz JOIN zones z ON z.id = dz.zone_id AND z.tenant_id = dz.tenant_id AND z.is_active = 1
         WHERE dz.tenant_id = ? AND dz.driver_id = ? ORDER BY dz.position, dz.zone_id LIMIT 1`, [d.tenant_id, d.id]);
      if (o) { back = { id: o.id, name: o.name }; promoted = true; }
    } catch (err) { console.error('[ZoneReturns] other zones:', err.message); }
  }
  const done = await execute(
    'UPDATE drivers SET zone_id = ?, return_zone_id = NULL, return_at = NULL WHERE id = ? AND return_at IS NOT NULL AND return_at <= UTC_TIMESTAMP()',
    [back?.id ?? null, d.id]
  );
  if (!done.affectedRows) return;
  if (!back || promoted) {
    await execute(`DELETE FROM driver_zones WHERE tenant_id = ? AND driver_id = ?${back ? ' AND zone_id = ?' : ''}`,
      back ? [d.tenant_id, d.id, back.id] : [d.tenant_id, d.id])
      .catch(e => console.error('[ZoneReturns] other zones:', e.message));
  }

  const open = await openOrders(d.tenant_id, [d.id]);
  await logZoneMove({
    tenantId: d.tenant_id, driverId: d.id, from: d.zone_id ? { id: d.zone_id, name: d.zone_name } : null, to: back,
    type: 'return', ordersKept: open.length,
  });
  if (d.is_active) {
    const where = back ? `You now work in ${back.name}.` : 'You no longer have a zone.';
    await tellDriver({ tenantId: d.tenant_id, driver: d, title: 'Your zone has changed', body: `Your cover has ended. ${where}`, tag: 'zone-move' })
      .catch(e => console.error('[DriverZones] notify:', e.message));
  }
  // They had a zone to go back to and it's gone: someone should give them a new one
  if (d.return_zone_id && !back) {
    await tellDispatchers({
      tenantId: d.tenant_id, title: 'Driver has no zone', link: '/drivers',
      body: `${d.full_name} finished a cover, but the zone they came from is no longer active. Choose a new zone on the Drivers page.`,
    });
  }
}

/** Every cover that has ended, for every company. Returns how many drivers were due. */
export async function runZoneReturns() {
  const due = await query(
    `SELECT d.id, d.tenant_id, d.user_id, d.full_name, d.zone_id, d.is_active, d.return_zone_id,
            z.name AS zone_name, rz.id AS back_id, rz.name AS back_name, rz.is_active AS back_active
     FROM drivers d
     LEFT JOIN zones z ON z.id = d.zone_id AND z.tenant_id = d.tenant_id
     LEFT JOIN zones rz ON rz.id = d.return_zone_id AND rz.tenant_id = d.tenant_id
     WHERE d.return_at IS NOT NULL AND d.return_at <= UTC_TIMESTAMP()
     LIMIT 200`
  );
  for (const d of due) {
    try {
      await returnDriver(d);
    } catch (err) {
      console.error(`[ZoneReturns] driver ${d.id}:`, err.message);
    }
  }
  return due.length;
}

let cronJob = null;
let running = false;

export function startZoneReturns() {
  if (cronJob) return;
  cronJob = cron.schedule('* * * * *', async () => {
    if (running) return;
    running = true;
    try {
      await runZoneReturns();
    } catch (err) {
      console.error('[ZoneReturns] Error:', err.message);
    } finally {
      running = false;
    }
  });
  console.log('[ZoneReturns] Cron started — every minute');
}

/**
 * Who works where right now and what is waiting (Drivers › By zone). A deactivated zone counts as
 * no zone, as in the zone rule. Waiting = orders with no driver, not those waiting for their pickup.
 */
export async function zoneBoard(tenantId) {
  const [zones, drivers, orders, others] = await Promise.all([
    query('SELECT id, name, color FROM zones WHERE tenant_id = ? AND is_active = 1 ORDER BY name', [tenantId]),
    query('SELECT id, zone_id, status, return_at FROM drivers WHERE tenant_id = ? AND is_active = 1', [tenantId]),
    query(
      `SELECT o.zone_id, COUNT(*) AS n FROM orders o
       WHERE o.tenant_id = ? AND o.status IN ('pending','confirmed') AND o.driver_id IS NULL AND NOT ${splitOpenSql('o')}
       GROUP BY o.zone_id`,
      [tenantId]
    ),
    query('SELECT driver_id, zone_id FROM driver_zones WHERE tenant_id = ? ORDER BY position', [tenantId])
      .catch(err => { console.error('[DriverZones] board other zones:', err.message); return []; }),
  ]);
  const othersOf = new Map();
  for (const o of others) { if (!othersOf.has(o.driver_id)) othersOf.set(o.driver_id, []); othersOf.get(o.driver_id).push(o.zone_id); }
  const row = (zone) => ({ ...zone, free: 0, busy: 0, off: 0, covering: 0, waiting: 0 });
  const rows = new Map(zones.map(z => [z.id, row(z)]));
  const noZone = row({ id: null, name: null });
  const rowOf = (zoneId) => rows.get(zoneId) || noZone;
  // A driver with several zones counts in each of them (the cover only in the zone they cover)
  for (const d of drivers) {
    const ids = d.zone_id == null ? [] : [...new Set([d.zone_id, ...(othersOf.get(d.id) || [])])].filter(z => rows.has(z));
    for (const r of ids.length ? ids.map(z => rows.get(z)) : [noZone]) {
      if (d.status === 'available') r.free++;
      else if (d.status === 'busy') r.busy++;
      else r.off++;
      if (d.return_at && r.id === d.zone_id) r.covering++;
    }
  }
  for (const o of orders) rowOf(o.zone_id).waiting += Number(o.n);
  return { zones: [...rows.values()], no_zone: noZone };
}

const listNames = (names) => {
  const text = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '';
  return text.length > 255 ? `${text.slice(0, 252)}...` : text;
};

/**
 * Sets a driver's zones (Add and Edit driver): zoneIds[0] is the main zone, changed through moveDrivers (logged, the
 * driver told), the rest are the other zones. [] = No zone (anywhere). Every zone must be an active zone of the company,
 * or one the driver has already. created: the driver was just made with zoneIds[0] as the main zone (createDriverRecord),
 * so only the others are saved. Returns { error } (nothing changed) or { changed }.
 */
export async function setDriverZones({ tenantId, driverId, zoneIds, movedBy = null, created = false }) {
  const want = [...new Set((Array.isArray(zoneIds) ? zoneIds : []).map(n => parseInt(n, 10)).filter(n => n > 0))];
  if (want.length > MAX_DRIVER_ZONES) return { error: `Choose up to ${MAX_DRIVER_ZONES} zones` };
  const [d] = await query('SELECT id, user_id, full_name, zone_id, is_active, return_at FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  if (!d) return { error: 'Driver not found', notFound: true };
  const before = d.zone_id == null ? [] : (await otherZoneIds(tenantId, [d.id])).get(d.id) || [];
  const main = want[0] ?? null;
  const others = want.slice(1);
  const known = new Map();
  if (want.length) {
    const zs = await query(`SELECT id, name, is_active FROM zones WHERE tenant_id = ? AND id IN (${want.map(() => '?').join(',')})`, [tenantId, ...want]);
    zs.forEach(z => known.set(z.id, z));
  }
  const allowed = (z) => known.has(z) && (Number(known.get(z).is_active) === 1 || before.includes(z) || z === d.zone_id);
  if (want.some(z => !allowed(z))) return { error: ZONE_REFUSED };

  const othersChanged = before.filter(z => z !== main).join() !== others.join();
  if (!created && (d.zone_id ?? null) !== main) {
    // One message to the driver when the others change too (below)
    const move = await moveDrivers({ tenantId, driverIds: [d.id], toZoneId: main, movedBy, tell: !othersChanged });
    if (move.error && !move.notFound) return { error: move.error };
    if (!move.moved) {
      const [now] = await query('SELECT zone_id FROM drivers WHERE id = ? AND tenant_id = ?', [d.id, tenantId]);
      if ((now?.zone_id ?? null) !== main) return { error: 'Someone changed this driver\'s zone just now. Open the driver again.' };
    }
  }
  if (!othersChanged) return { changed: (d.zone_id ?? null) !== main };

  if (main === null || !others.length) {
    await execute('DELETE FROM driver_zones WHERE tenant_id = ? AND driver_id = ?', [tenantId, d.id]);
  } else {
    await execute(`DELETE FROM driver_zones WHERE tenant_id = ? AND driver_id = ? AND zone_id NOT IN (${others.map(() => '?').join(',')})`,
      [tenantId, d.id, ...others]);
    for (const [i, z] of others.entries()) {
      await execute(
        `INSERT INTO driver_zones (tenant_id, driver_id, zone_id, position) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE position = VALUES(position)`, [tenantId, d.id, z, i + 1]);
    }
  }
  if (created && !others.length) return { changed: false };

  // The history and the driver see the whole list: "Marina and JLT" to "Marina, JLT and Barsha"
  const ids = [...new Set([d.zone_id, ...before, ...want].filter(Boolean))];
  const nameOf = new Map(known);
  if (ids.some(z => !nameOf.has(z))) {
    const zs = await query(`SELECT id, name FROM zones WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [tenantId, ...ids]);
    zs.forEach(z => nameOf.set(z.id, z));
  }
  const fullBefore = created || d.zone_id == null ? [] : [d.zone_id, ...before.filter(z => z !== d.zone_id)];
  const names = (list) => list.map(z => nameOf.get(z)?.name).filter(Boolean);
  await logZoneMove({
    tenantId, driverId: d.id, type: 'zones', movedBy,
    from: fullBefore.length ? { id: fullBefore[0], name: listNames(names(fullBefore)) } : null,
    to: want.length ? { id: main, name: listNames(names(want)) } : null,
  });
  if (d.is_active && !created) {
    const body = want.length ? `You now work in ${listNames(names(want))}.` : 'You no longer have a zone.';
    tellDriver({ tenantId, driver: d, title: 'Your zone has changed', body, tag: 'zone-move' })
      .catch(e => console.error('[DriverZones] notify:', e.message));
  }
  return { changed: true };
}

/** A driver's moves, newest first */
export function driverZoneMoves(tenantId, driverId) {
  return query(
    `SELECT m.id, m.from_zone_id, m.from_zone_name, m.to_zone_id, m.to_zone_name, m.type, m.ends_at, m.reason,
            m.orders_kept, m.orders_released, m.created_at, u.full_name AS moved_by_name
     FROM driver_zone_moves m LEFT JOIN users u ON u.id = m.moved_by
     WHERE m.tenant_id = ? AND m.driver_id = ?
     ORDER BY m.id DESC LIMIT 50`,
    [tenantId, driverId]
  );
}
