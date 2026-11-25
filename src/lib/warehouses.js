/**
 * warehouses.js — a company's warehouses (sorting hubs), where a shipment waits between pickup and
 * delivery. The team puts an order In Transit in a warehouse (orders.warehouse_id, warehouse_at);
 * Out for Delivery takes it out with its driver. Each step at a warehouse is logged with it
 * (order_status_logs.warehouse_id), which the warehouse report reads: what each warehouse holds now,
 * what came in and went out in a period.
 * A warehouse has two uses: a hub (is_hub, the above: In Transit asks for one) and a pickup place
 * (is_pickup: the company's own orders leave from it, orders.pickup_warehouse_id). Rows from before
 * the uses are hubs only.
 */
import { query, execute } from './database.js';
import { validTimeZone } from './report-period.js';
import { statementPeriod, BOM, csvCell, csvTime } from './driver-statement.js';

export class WarehouseError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let schemaReady = null;
let columnsReady = false;
let leftAtColumn = false; // orders.out_for_delivery_at (lib/order-status.js adds it first at startup)
let placeColumnsReady = false;
let hubColumn = false;      // warehouses.is_hub exists: from then on hubs are the rows with is_hub = 1
let placeRetryAt = 0;       // after a failed pickup places step, a later use tries again (at most once a minute)
let placeTry = null;

/** Whether orders.warehouse_id exists (SQL that reads it is built only then) */
export const warehouseColumnsReady = () => columnsReady;
/** Whether warehouses.is_pickup / is_hub and orders.pickup_warehouse_id exist (same rule) */
export const pickupColumnsReady = () => placeColumnsReady;
// Hubs only once the column exists (before that every warehouse is a hub)
const hubSql = (a = '') => (hubColumn ? ` AND ${a}is_hub = 1` : '');

/**
 * The order waits in one of the company's warehouses now: In transit there, or given its delivery
 * driver there and not out yet (Delivery assigned since it came in: it left before if it went out
 * for delivery after arriving). Rows need status, warehouse_id, warehouse_at, out_for_delivery_at.
 */
const laterThan = (a, b) => (b == null || b === '') || (a != null && String(a) > String(b));
export const atWarehouse = (o) => !!o && o.warehouse_id != null
  && (o.status === 'in_transit' || (o.status === 'delivery_assigned' && laterThan(o.warehouse_at, o.out_for_delivery_at)));
export const atWarehouseSql = (a = 'o') => (columnsReady
  ? `(${a}.warehouse_id IS NOT NULL AND (${a}.status = 'in_transit' OR (${a}.status = 'delivery_assigned'${leftAtColumn
    ? ` AND (${a}.out_for_delivery_at IS NULL OR ${a}.warehouse_at > ${a}.out_for_delivery_at)` : ''})))`
  : 'FALSE');

const columnsOf = async (table) => new Set((await query(
  'SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]
)).map(r => r.c));

/**
 * The two uses (warehouses.is_pickup, is_hub; rows that exist stay hubs and are not pickup places) and
 * orders.pickup_warehouse_id. 3 tries; throws after the last. Hubs keep working while it fails: hubColumn is set
 * as soon as is_hub exists, so rows saved as pickup only are never counted as hubs.
 */
async function addPlaceColumns() {
  for (let attempt = 1; ; attempt++) {
    try {
      const w = await columnsOf('warehouses');
      if (w.has('is_hub')) hubColumn = true;
      if (!w.has('is_pickup')) {
        await execute('ALTER TABLE warehouses ADD COLUMN is_pickup TINYINT(1) NOT NULL DEFAULT 0');
        console.log('[DB] warehouses.is_pickup added');
      }
      if (!w.has('is_hub')) await execute('ALTER TABLE warehouses ADD COLUMN is_hub TINYINT(1) NOT NULL DEFAULT 1');
      hubColumn = true;
      const o = await columnsOf('orders');
      if (!o.has('pickup_warehouse_id')) {
        await execute('ALTER TABLE orders ADD COLUMN pickup_warehouse_id INT NULL DEFAULT NULL');
        await execute('ALTER TABLE orders ADD INDEX idx_orders_pickup_wh (tenant_id, pickup_warehouse_id)').catch(() => {});
        console.log('[DB] orders.pickup_warehouse_id added');
      }
      placeColumnsReady = true;
      return;
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise(r => setTimeout(r, 1500 * attempt));
    }
  }
}

/** Tables and columns, once at startup and again on first use if that failed */
export function ensureWarehouseSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await execute(`
            CREATE TABLE IF NOT EXISTS warehouses (
              id          INT AUTO_INCREMENT PRIMARY KEY,
              tenant_id   INT NOT NULL,
              name        VARCHAR(120) NOT NULL,
              code        VARCHAR(30) NULL,
              address     VARCHAR(500) NULL,
              area        VARCHAR(100) NULL,
              city        VARCHAR(100) NULL,
              phone       VARCHAR(50) NULL,
              lat         DECIMAL(10,7) NULL,
              lng         DECIMAL(10,7) NULL,
              notes       VARCHAR(500) NULL,
              is_active   TINYINT(1) NOT NULL DEFAULT 1,
              is_pickup   TINYINT(1) NOT NULL DEFAULT 0,
              is_hub      TINYINT(1) NOT NULL DEFAULT 1,
              created_by  INT NULL,
              created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
              updated_at  TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
              UNIQUE KEY uq_wh_tenant_name (tenant_id, name),
              INDEX idx_wh_tenant (tenant_id, is_active)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
          `);
          const cols = async (table) => new Set((await query(
            'SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]
          )).map(r => r.c));
          const o = await cols('orders');
          leftAtColumn = o.has('out_for_delivery_at');
          if (!o.has('warehouse_id')) {
            await execute('ALTER TABLE orders ADD COLUMN warehouse_id INT NULL DEFAULT NULL');
            await execute('ALTER TABLE orders ADD INDEX idx_orders_warehouse (tenant_id, warehouse_id, status)').catch(() => {});
            console.log('[DB] orders.warehouse_id added');
          }
          if (!o.has('warehouse_at')) await execute('ALTER TABLE orders ADD COLUMN warehouse_at TIMESTAMP NULL DEFAULT NULL');
          const l = await cols('order_status_logs');
          if (!l.has('warehouse_id')) {
            await execute('ALTER TABLE order_status_logs ADD COLUMN warehouse_id INT NULL DEFAULT NULL');
            await execute('ALTER TABLE order_status_logs ADD INDEX idx_osl_warehouse (warehouse_id, status, created_at)').catch(() => {});
            console.log('[DB] order_status_logs.warehouse_id added');
          }
          columnsReady = true;
          // The uses on their own: if they fail, hubs work as before and a later use tries again
          await addPlaceColumns().catch((err) => {
            placeRetryAt = Date.now() + 60000;
            console.error('[DB] warehouses pickup places:', err.message);
          });
          return true;
        } catch (err) {
          console.error(`[DB] warehouses (try ${attempt}):`, err.message);
          await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      }
      schemaReady = null; // the next use tries again
      return false;
    })();
  }
  if (!placeColumnsReady && (placeTry || (placeRetryAt && Date.now() >= placeRetryAt))) {
    placeTry = placeTry || schemaReady
      .then(ok => ok && addPlaceColumns().then(() => { placeRetryAt = 0; }))
      .catch((err) => { placeRetryAt = Date.now() + 60000; console.error('[DB] warehouses pickup places:', err.message); })
      .finally(() => { placeTry = null; });
    const ready = schemaReady;
    return placeTry.then(() => ready);
  }
  return schemaReady;
}

const clean = (v) => (v == null ? '' : String(v).trim());
const cut = (v, n) => (clean(v) ? clean(v).slice(0, n) : null);
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
// is_pickup / is_hub: on only when clearly on (true, 1, '1', 'true', 'on')
const onOff = (v) => (v === true || v === 1 || ['1', 'true', 'on'].includes(String(v).trim().toLowerCase()) ? 1 : 0);
// A usable pin: both numbers, not 0,0
const hasPin = (lat, lng) => lat != null && lng != null && lat !== '' && lng !== ''
  && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && !(Number(lat) === 0 && Number(lng) === 0);
const PIN_SQL = (a = '') => `${a}lat IS NOT NULL AND ${a}lng IS NOT NULL AND NOT (${a}lat = 0 AND ${a}lng = 0)`;

async function companyOf(tenantId) {
  const [t] = await query('SELECT name, timezone, currency FROM tenants WHERE id = ?', [tenantId]);
  return { name: t?.name || '', tz: validTimeZone(t?.timezone || 'Asia/Dubai'), currency: t?.currency || 'AED' };
}

/* ── Warehouses ── */

/**
 * The warehouses (active first) with what each holds now. use: 'hub' (In Transit), 'pickup' (orders
 * leave from it) or 'any'.
 */
export async function listWarehouses(tenantId, { all = false, use = 'hub' } = {}) {
  await ensureWarehouseSchema();
  if (use === 'pickup' && !placeColumnsReady) return [];
  const useSql = use === 'any' ? '' : use === 'pickup' ? ' AND w.is_pickup = 1' : hubSql('w.');
  return (await query(
    `SELECT w.*, COUNT(o.id) AS now_count, COALESCE(SUM(o.cod_amount), 0) AS now_cod, UNIX_TIMESTAMP(MIN(o.warehouse_at)) AS oldest_ts
     FROM warehouses w
     LEFT JOIN orders o ON o.tenant_id = w.tenant_id AND o.warehouse_id = w.id AND ${atWarehouseSql('o')}
     WHERE w.tenant_id = ?${all ? '' : ' AND w.is_active = 1'}${useSql}
     GROUP BY w.id ORDER BY w.is_active DESC, w.name`,
    [tenantId]
  )).map(w => ({ ...w, is_active: !!w.is_active, now_count: Number(w.now_count) || 0, now_cod: round2(w.now_cod),
    is_hub: 'is_hub' in w ? !!w.is_hub : true, is_pickup: 'is_pickup' in w ? !!w.is_pickup : false,
    oldest_at: w.oldest_ts ? new Date(Number(w.oldest_ts) * 1000).toISOString() : null, oldest_ts: undefined }));
}

/** An active hub of the company (In Transit), or null */
export async function activeWarehouse(tenantId, id) {
  if (!Number.isInteger(Number(id)) || Number(id) <= 0) return null;
  await ensureWarehouseSchema();
  const [w] = await query(`SELECT id, name, code FROM warehouses WHERE id = ? AND tenant_id = ? AND is_active = 1${hubSql()}`, [Number(id), tenantId]);
  return w || null;
}

/** Whether the company has hubs: then the team chooses one when an order goes In Transit */
export async function usesWarehouses(tenantId) {
  if (!(await ensureWarehouseSchema())) return false;
  const [r] = await query(`SELECT COUNT(*) AS n FROM warehouses WHERE tenant_id = ? AND is_active = 1${hubSql()}`, [tenantId]);
  return Number(r?.n) > 0;
}

// Shipments waiting in the warehouse now: it can't be switched off or stop being a hub
async function assertEmpty(tenantId, id) {
  const [held] = await query(`SELECT COUNT(*) AS n FROM orders o WHERE o.tenant_id = ? AND o.warehouse_id = ? AND ${atWarehouseSql('o')}`, [tenantId, id]);
  if (Number(held?.n) > 0) throw new WarehouseError(409, 'NOT_EMPTY', `${held.n} shipment(s) are still in this warehouse: send them out or move them first`);
}

/** Create (id null) or change a warehouse; fields as the Warehouses page sends them */
export async function saveWarehouse(tenantId, userId, id, body = {}) {
  await ensureWarehouseSchema();
  const name = cut(body.name, 120);
  if (id == null && !name) throw new WarehouseError(400, 'NAME_REQUIRED', 'The warehouse needs a name');
  let fields = {};
  if (name !== null || id == null) fields.name = name;
  for (const [k, n] of [['code', 30], ['address', 500], ['area', 100], ['city', 100], ['phone', 50], ['notes', 500]]) {
    if (k in body) fields[k] = cut(body[k], n);
  }
  for (const [k, max] of [['lat', 90], ['lng', 180]]) {
    if (!(k in body)) continue;
    if (body[k] === '' || body[k] == null) { fields[k] = null; continue; }
    const v = Number(body[k]);
    if (!Number.isFinite(v) || Math.abs(v) > max) throw new WarehouseError(400, 'BAD_LOCATION', 'The location is not valid');
    fields[k] = v;
  }
  if ('is_active' in body) fields.is_active = onOff(body.is_active);
  // Asked for a use the database cannot store yet: refuse, rather than save the row as a hub
  if (!placeColumnsReady && (('is_pickup' in body && onOff(body.is_pickup)) || ('is_hub' in body && !onOff(body.is_hub)))) {
    throw new WarehouseError(503, 'PLACES_UNAVAILABLE', 'Pickup places are not available right now. Try again in a minute');
  }
  if (placeColumnsReady) {
    for (const k of ['is_pickup', 'is_hub']) if (k in body) fields[k] = onOff(body[k]);
    if (id == null) fields = { is_hub: 1, is_pickup: 0, ...fields };
  }
  if (fields.name) {
    const [dup] = await query('SELECT id FROM warehouses WHERE tenant_id = ? AND LOWER(name) = LOWER(?) AND id <> ?', [tenantId, fields.name, id || 0]);
    if (dup) throw new WarehouseError(409, 'NAME_TAKEN', 'Another warehouse has this name');
  }
  // The uses, as they will be after this save: at least one, and a pickup place needs its pin
  const usesOf = async (was) => {
    if (!placeColumnsReady) return;
    const v = (k) => (k in fields ? fields[k] : was[k]);
    if (!Number(v('is_hub')) && !Number(v('is_pickup'))) throw new WarehouseError(400, 'NO_USE', 'Choose at least one use for this warehouse');
    if (Number(v('is_pickup')) && !hasPin(v('lat'), v('lng'))) throw new WarehouseError(400, 'PIN_REQUIRED', 'Put the warehouse on the map to send orders from it');
  };
  if (id == null) {
    await usesOf({ lat: null, lng: null });
    const cols = Object.keys(fields);
    const r = await execute(
      `INSERT INTO warehouses (tenant_id, ${cols.join(', ')}, created_by) VALUES (?, ${cols.map(() => '?').join(', ')}, ?)`,
      [tenantId, ...cols.map(c => fields[c]), userId]
    );
    return (await query('SELECT * FROM warehouses WHERE id = ?', [r.insertId]))[0];
  }
  const [w] = await query(`SELECT id, lat, lng${placeColumnsReady ? ', is_hub, is_pickup' : ''} FROM warehouses WHERE id = ? AND tenant_id = ?`, [id, tenantId]);
  if (!w) throw new WarehouseError(404, 'NOT_FOUND', 'Warehouse not found');
  await usesOf(w);
  if (fields.is_active === 0 || (placeColumnsReady && Number(w.is_hub) && fields.is_hub === 0)) await assertEmpty(tenantId, id);
  const cols = Object.keys(fields);
  if (cols.length) await execute(`UPDATE warehouses SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ? AND tenant_id = ?`, [...cols.map(c => fields[c]), id, tenantId]);
  return (await query('SELECT * FROM warehouses WHERE id = ?', [id]))[0];
}

/* ── Pickup places: where the company's own orders leave from ── */

// Offered as a pickup place: active, marked "Orders leave from here", with a pin
const placeSql = (a = '') => `${a}is_active = 1 AND ${a}is_pickup = 1 AND ${PIN_SQL(a)}`;
const PLACE_COLS = 'id, name, code, phone, address, area, city, lat, lng';
const placeOf = (w) => ({ id: w.id, name: w.name, code: w.code || null, phone: w.phone || null, address: w.address || null,
  area: w.area || null, city: w.city || null, lat: Number(w.lat), lng: Number(w.lng) });

/**
 * A place's address for the order: address, area, city and the company country (a part already in
 * it only once), else its name
 */
export function placeAddress(place, country) {
  const parts = [];
  for (const part of [place.address, place.area, place.city, country]) {
    const v = clean(part);
    const seen = parts.join(', ').toLowerCase().split(',').map(x => x.trim());
    if (v && !seen.includes(v.toLowerCase())) parts.push(v);
  }
  return parts.join(', ') || clean(place.name) || null;
}

/** The sender fields an order from this place gets (tenant: { phone, country }) */
export function placeSender(tenant, place) {
  return {
    sender_address: placeAddress(place, tenant?.country), sender_lat: place.lat, sender_lng: place.lng,
    sender_phone_fallback: place.phone || tenant?.phone || null,
  };
}

/** One of the company's pickup places by id (a number or a numeric string), or null */
export async function pickupPlace(tenantId, id) {
  const n = typeof id === 'number' ? id : typeof id === 'string' && /^\s*\d+\s*$/.test(id) ? Number(id) : NaN;
  if (!Number.isInteger(n) || n <= 0) return null;
  if (!(await ensureWarehouseSchema()) || !placeColumnsReady) return null;
  const [w] = await query(`SELECT ${PLACE_COLS} FROM warehouses WHERE id = ? AND tenant_id = ? AND ${placeSql()}`, [n, tenantId]);
  return w ? placeOf(w) : null;
}

/** One of the company's pickup places by code (any case), null, or { error: 'AMBIGUOUS' } when two share it */
export async function pickupPlaceByCode(tenantId, code) {
  const c = clean(code);
  if (!c) return null;
  if (!(await ensureWarehouseSchema()) || !placeColumnsReady) return null;
  const rows = await query(`SELECT ${PLACE_COLS} FROM warehouses WHERE tenant_id = ? AND LOWER(code) = LOWER(?) AND ${placeSql()} LIMIT 2`, [tenantId, c]);
  if (rows.length > 1) return { error: 'AMBIGUOUS' };
  return rows[0] ? placeOf(rows[0]) : null;
}

/**
 * Where the company's orders can leave from: the main address (Settings, the default sender, as the
 * order form's business sender builds it) and the pickup places, by name.
 */
export async function pickupPlaces(tenantId) {
  await ensureWarehouseSchema();
  const [t] = await query(
    'SELECT name, phone, address, building_name, floor, office_number, area, city, emirate, country, company_lat, company_lng FROM tenants WHERE id = ?',
    [tenantId]
  );
  const main = t ? {
    name: t.name || '', phone: t.phone || null,
    street: t.address || null, // the Settings street line: the order form asks for a pickup pin when it is empty
    address: [t.building_name, t.floor ? `Floor ${t.floor}` : null, t.office_number ? `Office ${t.office_number}` : null,
      t.address, t.area, t.city, t.emirate, t.country].filter(Boolean).join(', ') || null,
    lat: hasPin(t.company_lat, t.company_lng) ? Number(t.company_lat) : null,
    lng: hasPin(t.company_lat, t.company_lng) ? Number(t.company_lng) : null,
  } : null;
  const places = placeColumnsReady
    ? (await query(`SELECT ${PLACE_COLS} FROM warehouses WHERE tenant_id = ? AND ${placeSql()} ORDER BY name`, [tenantId]))
      .map(w => ({ ...placeOf(w), full_address: placeAddress(w, t?.country) }))
    : [];
  return { main, places };
}

/* ── Report ── */

/**
 * Per warehouse: what it holds now, and in the period (company days) how many shipments came in,
 * went out for delivery and were delivered after being there. Every use is listed (with is_hub,
 * is_pickup); the totals add up hubs only.
 */
export async function warehouseReport({ tenantId, from, to }) {
  await ensureWarehouseSchema();
  const company = await companyOf(tenantId);
  const period = statementPeriod({ from, to }, company.tz);
  if (period.error) throw new WarehouseError(400, 'BAD_PERIOD', period.error);
  const s = Math.floor(period.start / 1000), e = Math.floor(period.end / 1000);
  const [list, moves, delivered] = await Promise.all([
    listWarehouses(tenantId, { all: true, use: 'any' }),
    query(
      `SELECT l.warehouse_id, l.status, COUNT(DISTINCT l.order_id) AS n
       FROM order_status_logs l JOIN orders o ON o.id = l.order_id
       WHERE o.tenant_id = ? AND l.warehouse_id IS NOT NULL AND l.status IN ('in_transit', 'out_for_delivery')
         AND l.created_at >= FROM_UNIXTIME(?) AND l.created_at < FROM_UNIXTIME(?)
       GROUP BY l.warehouse_id, l.status`,
      [tenantId, s, e]
    ),
    query(
      `SELECT warehouse_id, COUNT(*) AS n FROM orders
       WHERE tenant_id = ? AND warehouse_id IS NOT NULL AND status = 'delivered'
         AND delivered_at >= FROM_UNIXTIME(?) AND delivered_at < FROM_UNIXTIME(?)
       GROUP BY warehouse_id`,
      [tenantId, s, e]
    ),
  ]);
  const count = (rows, id, status) => Number(rows.find(r => r.warehouse_id === id && (!status || r.status === status))?.n) || 0;
  const warehouses = list
    .map(w => ({ ...w, received: count(moves, w.id, 'in_transit'), sent_out: count(moves, w.id, 'out_for_delivery'), delivered: count(delivered, w.id) }))
    // Switched off ones stay listed (dimmed on the page) so they can be switched on again
  const totals = warehouses.filter(w => w.is_hub).reduce((t, w) => ({ now_count: t.now_count + w.now_count, now_cod: round2(t.now_cod + w.now_cod),
    received: t.received + w.received, sent_out: t.sent_out + w.sent_out, delivered: t.delivered + w.delivered }),
  { now_count: 0, now_cod: 0, received: 0, sent_out: 0, delivered: 0 });
  return { company: { name: company.name, currency: company.currency, timezone: company.tz }, period: { from: period.from, to: period.to }, warehouses, totals };
}

export const VIEWS = ['now', 'received', 'sent_out'];

/**
 * One warehouse's shipments: in it now (oldest first), or that came in / went out in the period.
 * Each: order, merchant, recipient, cash on delivery, status, when it came in, the drivers.
 */
export async function warehouseShipments({ tenantId, warehouseId, view = 'now', from, to }) {
  await ensureWarehouseSchema();
  if (!VIEWS.includes(view)) throw new WarehouseError(400, 'BAD_VIEW', 'Unknown list');
  const [w] = await query('SELECT * FROM warehouses WHERE id = ? AND tenant_id = ?', [warehouseId, tenantId]);
  if (!w) throw new WarehouseError(404, 'NOT_FOUND', 'Warehouse not found');
  const company = await companyOf(tenantId);
  const F = `o.id, o.order_number, o.awb_number, o.reference_id, o.status, o.cod_amount, o.payment_method, o.total_packages,
    o.recipient_name, o.recipient_phone, o.recipient_area, o.recipient_emirate,
    COALESCE(NULLIF(c.company_name, ''), c.full_name, o.sender_name) AS merchant,
    d.full_name AS driver_name, pd.full_name AS pickup_driver_name,
    UNIX_TIMESTAMP(o.warehouse_at) AS arrived_ts`;
  const J = `FROM orders o LEFT JOIN clients c ON c.id = o.client_id
    LEFT JOIN drivers d ON d.id = o.driver_id LEFT JOIN drivers pd ON pd.id = o.pickup_driver_id`;
  let rows;
  let period = null;
  if (view === 'now') {
    rows = await query(`SELECT ${F} ${J} WHERE o.tenant_id = ? AND o.warehouse_id = ? AND ${atWarehouseSql('o')} ORDER BY o.warehouse_at, o.id`, [tenantId, w.id]);
  } else {
    period = statementPeriod({ from, to }, company.tz);
    if (period.error) throw new WarehouseError(400, 'BAD_PERIOD', period.error);
    rows = await query(
      `SELECT ${F}, UNIX_TIMESTAMP(MIN(l.created_at)) AS moved_ts ${J}
       JOIN order_status_logs l ON l.order_id = o.id AND l.warehouse_id = ? AND l.status = ?
         AND l.created_at >= FROM_UNIXTIME(?) AND l.created_at < FROM_UNIXTIME(?)
       WHERE o.tenant_id = ? GROUP BY o.id ORDER BY moved_ts, o.id`,
      [w.id, view === 'received' ? 'in_transit' : 'out_for_delivery', Math.floor(period.start / 1000), Math.floor(period.end / 1000), tenantId]
    );
  }
  const iso = (ts) => (ts ? new Date(Number(ts) * 1000).toISOString() : null);
  const now = Date.now();
  return {
    company: { name: company.name, currency: company.currency, timezone: company.tz },
    warehouse: { id: w.id, name: w.name, code: w.code, address: w.address, is_active: !!w.is_active },
    view, period: period ? { from: period.from, to: period.to } : null,
    rows: rows.map(r => ({
      id: r.id, order_number: r.order_number, awb_number: r.awb_number, reference_id: r.reference_id || null, status: r.status,
      merchant: r.merchant, recipient_name: r.recipient_name, recipient_phone: r.recipient_phone,
      area: [r.recipient_area, r.recipient_emirate].filter(Boolean).join(', '), packages: Number(r.total_packages) || 1,
      cod_amount: r.payment_method === 'cod' ? round2(r.cod_amount) : 0, driver: r.driver_name || null, pickup_driver: r.pickup_driver_name || null,
      arrived_at: iso(r.arrived_ts), moved_at: iso(r.moved_ts),
      // (never below 0: MySQL rounds the arrival time to the second, sometimes up)
      days_in: view === 'now' && r.arrived_ts ? Math.max(0, Math.floor((now - Number(r.arrived_ts) * 1000) / 86400000)) : null,
    })),
  };
}

/** The list as CSV (Excel reads it as UTF-8) */
export function shipmentsCsv(list) {
  const at = csvTime(list.company.timezone);
  const head = ['Order', 'AWB', 'Your order number', 'Merchant', 'Recipient', 'Phone', 'Area', 'Packages', 'Cash on delivery', 'Status',
    list.view === 'now' ? 'In the warehouse since' : list.view === 'received' ? 'Came in' : 'Went out', ...(list.view === 'now' ? ['Days in the warehouse'] : []),
    'Driver', 'Pickup driver'];
  const lines = [head.map(csvCell).join(',')];
  for (const r of list.rows) {
    lines.push([r.order_number, r.awb_number, r.reference_id, r.merchant, r.recipient_name, r.recipient_phone, r.area, r.packages,
      r.cod_amount ? r.cod_amount.toFixed(2) : '', r.status, at(list.view === 'now' ? r.arrived_at : r.moved_at),
      ...(list.view === 'now' ? [r.days_in ?? ''] : []), r.driver, r.pickup_driver].map(csvCell).join(','));
  }
  const name = `${list.warehouse.name}-${list.view}${list.period ? `-${list.period.from}-to-${list.period.to}` : ''}`.replace(/[^\w.-]+/g, '-');
  return { name: `warehouse-${name}.csv`, content: BOM + lines.join('\r\n') + '\r\n' };
}
