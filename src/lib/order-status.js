/**
 * order-status.js — the order steps added after the first ten:
 *   out_for_delivery   after in_transit: the driver has the parcel and is on the way to the recipient
 *                      (optional: in_transit → delivered stays allowed)
 *   pickup_assigned    a pickup driver of its own is collecting it (before picked_up)
 *   delivery_assigned  collected (or in a warehouse) and given its delivery driver, not out yet
 * and the day each leg is planned for: orders.pickup_date, orders.delivery_date (company days, for
 * run sheets).
 *
 * orders.status and order_status_logs.status are ENUMs on most databases: the values are appended to
 * whatever they hold (an instant change in MySQL 8), keeping NULL and default (lib/database.js lists
 * them too: it re-declares the ENUM on every start). Once at startup.
 */
import pool, { query, execute } from './database.js';
import { atWarehouse, atWarehouseSql } from './warehouses.js';
import { validTimeZone } from './report-period.js';

export const OUT_FOR_DELIVERY = 'out_for_delivery';
export const PICKUP_ASSIGNED = 'pickup_assigned';
export const DELIVERY_ASSIGNED = 'delivery_assigned';
const ADDED = [OUT_FOR_DELIVERY, PICKUP_ASSIGNED, DELIVERY_ASSIGNED];

/**
 * The status the driver app in the stores (1.6.4, which knows the steps up to in_transit) is shown:
 * Out for delivery as In transit (on the way: Deliver, Fail, Return); an order waiting in a warehouse
 * or given its delivery driver as Picked up, so its "Start delivery" takes it out (POST …/start-delivery);
 * Pickup assigned as Accepted ("Pick up from client").
 */
export function appStatus(o) {
  if (o?.status === OUT_FOR_DELIVERY) return 'in_transit';
  if (o?.status === DELIVERY_ASSIGNED || atWarehouse(o)) return 'picked_up';
  if (o?.status === PICKUP_ASSIGNED) return 'accepted';
  return o?.status;
}
export const appStatusSql = (a = 'o') =>
  `(CASE WHEN ${a}.status = '${OUT_FOR_DELIVERY}' THEN 'in_transit' WHEN ${a}.status = '${DELIVERY_ASSIGNED}' OR ${atWarehouseSql(a)} THEN 'picked_up'
    WHEN ${a}.status = '${PICKUP_ASSIGNED}' THEN 'accepted' ELSE ${a}.status END)`;

let usable = false;
/** Whether orders can take the added statuses and dates now (ensureOutForDeliveryStatus succeeded) */
export const outForDeliveryReady = () => usable;
export const orderStepsReady = outForDeliveryReady;

/* ── What assigning a driver does to the status ─────────────────── */

/** The status after the delivery driver is set: a collected order moves to Delivery assigned */
export function statusOnDeliveryAssign(status) {
  if (['pending', 'confirmed'].includes(status)) return 'assigned';
  if (usable && ['picked_up', 'in_transit'].includes(status)) return DELIVERY_ASSIGNED;
  return status; // assigned, accepted, pickup_assigned, delivery_assigned, out_for_delivery
}

/** …and after it is removed (Delivery assigned goes back to its warehouse, else to Picked up) */
export function statusOnDeliveryUnassign(order) {
  if (order.status === DELIVERY_ASSIGNED) return order.warehouse_id ? 'in_transit' : 'picked_up';
  if (['picked_up', 'in_transit', OUT_FOR_DELIVERY, PICKUP_ASSIGNED].includes(order.status)) return order.status;
  return 'confirmed';
}

/** The status after a pickup driver of its own is set on an order not collected yet */
export function statusOnPickupAssign(status) {
  return usable && ['pending', 'confirmed', 'assigned', 'accepted'].includes(status) ? PICKUP_ASSIGNED : status;
}

/** …and after it is removed: its delivery driver collects it (Assigned), else back to Confirmed */
export function statusOnPickupClear(order) {
  if (order.status !== PICKUP_ASSIGNED) return order.status;
  return order.driver_id ? 'assigned' : 'confirmed';
}

/* ── Planned days ───────────────────────────────────────────────── */

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Today in the company's time zone, YYYY-MM-DD */
export function companyToday(tz) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: validTimeZone(tz), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  catch { return new Date().toISOString().slice(0, 10); }
}

/**
 * The day a leg is planned for: the given YYYY-MM-DD (a real date within a year of today), else
 * today where the company is. { day } or { error }.
 */
export async function planDay(tenantId, value) {
  const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  const today = companyToday(t?.timezone || 'Asia/Dubai');
  if (value == null || value === '') return { day: today };
  const m = DAY.exec(String(value).trim());
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return { error: 'Choose a valid date' };
  const diff = (d - new Date(`${today}T00:00:00Z`)) / 86400000;
  if (Math.abs(diff) > 366) return { error: 'Choose a date within a year' };
  return { day: m[0] };
}

/** SQL: when the parcel set off to its recipient (Out for delivery: when it left, else when it was collected) */
export const setOffSql = (a = 'o') => (usable
  ? `(CASE WHEN ${a}.status = '${OUT_FOR_DELIVERY}' THEN COALESCE(${a}.out_for_delivery_at, ${a}.picked_up_at, ${a}.created_at) ELSE COALESCE(${a}.picked_up_at, ${a}.created_at) END)`
  : `COALESCE(${a}.picked_up_at, ${a}.created_at)`);

/* ── Schema ─────────────────────────────────────────────────────── */

const enumValues = (columnType) => (String(columnType || '').match(/'((?:[^']|'')*)'/g) || [])
  .map(v => v.slice(1, -1).replace(/''/g, "'"));

async function acceptStatuses(table, column) {
  const [col] = await query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS def FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if (!col || !/^enum\(/i.test(col.type)) return; // a VARCHAR takes any value
  const have = enumValues(col.type);
  const missing = ADDED.filter(v => !have.includes(v));
  if (!missing.length) return;
  const all = [...have, ...missing].map(v => pool.escape(v)).join(',');
  const def = col.def == null ? '' : ` DEFAULT ${pool.escape(col.def)}`;
  await execute(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ENUM(${all}) ${col.nullable === 'YES' ? 'NULL' : 'NOT NULL'}${def}`);
  console.log(`[DB] ${table}.${column} accepts ${missing.map(v => `'${v}'`).join(', ')}`);
}

let ready = null;

export function ensureOutForDeliveryStatus() {
  if (!ready) {
    ready = (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await acceptStatuses('orders', 'status');
          await acceptStatuses('order_status_logs', 'status');
          const have = new Set((await query(
            "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'"
          )).map(r => r.c));
          if (!have.has('out_for_delivery_at')) await execute('ALTER TABLE orders ADD COLUMN out_for_delivery_at TIMESTAMP NULL DEFAULT NULL');
          if (!have.has('delivery_date')) {
            await execute('ALTER TABLE orders ADD COLUMN delivery_date DATE NULL DEFAULT NULL');
            await execute('ALTER TABLE orders ADD INDEX idx_orders_delivery_day (tenant_id, driver_id, delivery_date)').catch(() => {});
            console.log('[DB] orders.delivery_date added');
          }
          if (!have.has('pickup_date')) {
            await execute('ALTER TABLE orders ADD COLUMN pickup_date DATE NULL DEFAULT NULL');
            await execute('ALTER TABLE orders ADD INDEX idx_orders_pickup_day (tenant_id, pickup_driver_id, pickup_date)').catch(() => {});
            console.log('[DB] orders.pickup_date added');
          }
          usable = true;
          return true;
        } catch (err) {
          console.error(`[DB] order steps (try ${attempt}):`, err.message);
          await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      }
      ready = null; // the next use tries again
      return false;
    })();
  }
  return ready;
}
export const ensureOrderSteps = ensureOutForDeliveryStatus;
