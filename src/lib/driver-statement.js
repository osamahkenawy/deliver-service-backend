/**
 * driver-statement.js — what each driver picked up and delivered in a period, with the commissions
 * earned (Driver Earnings › Statements; GET /api/driver-earnings/statements…).
 *
 * One row per driver, shipment and activity, with its outcome in the period:
 *  Pickups
 *   completed  picked up by the driver (orders.pickup_driver_id, or the delivery driver for orders
 *              collected before pickups were recorded), on the pickup date
 *   failed     the driver's pickup failed (each attempt is a pickup_requests row; orders whose pickup
 *              failed with no attempt on record count on their "Pickup failed" log), last failure date
 *   pending    an open pickup the driver has: as the order's own pickup driver, or as the delivery
 *              driver of an order with none; dated by the scheduled time or when they got it
 *  Deliveries
 *   completed  delivered, on the delivery date
 *   failed     failed or returned with the driver, plus failed attempts the driver reported on orders
 *              that later went to someone else
 *   pending    assigned, accepted, picked up or in transit; dated by the assignment
 * A shipment counts once per activity: completed, else pending, else failed (with its failed attempts).
 * Commission = the driver's earnings on that order for that activity (net, not cancelled).
 */
import { query } from './database.js';
import { getFinancialConfig, driverRates } from './financial.js';
import { validTimeZone, localDate, localMidnight, dayKey, DAY_MS } from './report-period.js';
import { codCashSql } from './cod-cash.js';
// orders.reference_id — the merchant's own order number, on the statement too (owner, Nov 21 2026)
import { ensureOrderSourceColumns } from './order-source.js';

export const MAX_STATEMENT_DAYS = 366;
const OUTCOMES = ['completed', 'pending', 'failed'];
const RANK = { completed: 3, pending: 2, failed: 1 };

const parseDay = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const y = +m[1], mo = +m[2] - 1, d = +m[3];
  const check = new Date(Date.UTC(y, mo, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo && check.getUTCDate() === d ? { y, m: mo, d } : null;
};

/**
 * from / to: YYYY-MM-DD in the company's time zone, both days included (default: this month so far).
 * Returns { from, to, start, end } (epoch ms, end exclusive) or { error }.
 */
export function statementPeriod({ from, to } = {}, tz, now = Date.now()) {
  const today = localDate(tz, now);
  const f = from ? parseDay(from) : { y: today.y, m: today.m, d: 1 };
  const t = to ? parseDay(to) : today;
  if (!f || !t) return { error: 'Dates must be YYYY-MM-DD' };
  if (dayKey(f) > dayKey(t)) return { error: 'The period ends before it starts' };
  const start = localMidnight(tz, f.y, f.m, f.d);
  const end = localMidnight(tz, t.y, t.m, t.d + 1);
  if ((end - start) / DAY_MS > MAX_STATEMENT_DAYS + 0.5) return { error: `A statement covers at most ${MAX_STATEMENT_DAYS} days` };
  return { from: dayKey(f), to: dayKey(t), start, end };
}

let refsReady = false;   // orders.reference_id is there (set by taskRows before it queries)
let payerReady = false;  // orders.fee_payer / item_price / sender_type are there (docs/fee-payer-2026-11), checked once

// What every row carries about its order (cod_cash: the cash taken, lib/cod-cash.js)
const F = () => `o.id AS order_id, o.order_number, ${refsReady ? 'o.reference_id' : 'NULL'} AS reference_id,
  o.awb_number, o.status AS order_status, o.pickup_status,
  o.pickup_driver_explicit, o.pickup_driver_id AS pickup_driver, o.driver_id AS delivery_driver_id, o.recipient_name, o.recipient_area,
  o.recipient_emirate, o.recipient_address, o.building_name, o.floor_number, o.flat_number,
  o.total_packages, o.cod_amount, ${codCashSql('o')} AS cod_cash, o.payment_method, o.sender_address,
  o.delivery_fee, o.discount, o.vat_amount, ${payerReady ? 'o.fee_payer, o.item_price, o.sender_type' : 'NULL AS fee_payer, NULL AS item_price, NULL AS sender_type'},
  COALESCE(NULLIF(c.company_name, ''), c.full_name, o.sender_name) AS merchant,
  UNIX_TIMESTAMP(COALESCE(o.pickup_confirmed_at, o.picked_up_at)) AS picked_ts,
  UNIX_TIMESTAMP(o.delivered_at) AS delivered_ts`;
const FROM = 'FROM orders o LEFT JOIN clients c ON c.id = o.client_id';

/** Every task row in the window, for one driver or all (each row has drv = the driver) */
async function taskRows({ tenantId, driverId, start, end }) {
  refsReady = await ensureOrderSourceColumns().then(() => true, () => false);
  if (!payerReady) payerReady = (await query("SHOW COLUMNS FROM orders LIKE 'item_price'").catch(() => [])).length > 0;
  const s = Math.floor(start / 1000);
  const e = Math.floor(end / 1000);
  const only = (expr) => (driverId ? `AND ${expr} = ?` : `AND ${expr} IS NOT NULL`);
  const withDriver = (params) => (driverId ? [...params, driverId] : params);

  const pickupDate = 'COALESCE(o.pickup_confirmed_at, o.picked_up_at)';
  const assignedAt = `(SELECT MAX(oa.assigned_at) FROM order_assignments oa WHERE oa.order_id = o.id AND oa.driver_id = o.driver_id)`;

  const [pDone, pAttempts, pLegacy, pPending, dDone, dFailed, dAttempts, dPending] = await Promise.all([
    query(
      `SELECT ${F()}, COALESCE(o.pickup_driver_id, o.driver_id) AS drv, 'completed' AS outcome, UNIX_TIMESTAMP(${pickupDate}) AS act_ts, NULL AS reason
       ${FROM}
       WHERE o.tenant_id = ? AND (o.pickup_status = 'picked_up' OR o.picked_up_at IS NOT NULL)
         AND ${pickupDate} >= FROM_UNIXTIME(?) AND ${pickupDate} < FROM_UNIXTIME(?)
         ${only('COALESCE(o.pickup_driver_id, o.driver_id)')}`,
      withDriver([tenantId, s, e])
    ),
    query(
      `SELECT ${F()}, pr.driver_id AS drv, 'failed' AS outcome, UNIX_TIMESTAMP(pr.failed_at) AS act_ts, pr.failure_reason AS reason
       FROM pickup_requests pr JOIN orders o ON o.id = pr.order_id LEFT JOIN clients c ON c.id = o.client_id
       WHERE pr.tenant_id = ? AND pr.status = 'failed' AND pr.failed_at >= FROM_UNIXTIME(?) AND pr.failed_at < FROM_UNIXTIME(?)
         ${only('pr.driver_id')}`,
      withDriver([tenantId, s, e])
    ),
    // Failed before every attempt got a pickup_requests row
    query(
      `SELECT * FROM (
         SELECT ${F()}, COALESCE(o.pickup_driver_id, o.driver_id) AS drv, 'failed' AS outcome,
                UNIX_TIMESTAMP(COALESCE((SELECT MAX(l.created_at) FROM order_status_logs l WHERE l.order_id = o.id AND l.note LIKE 'Pickup failed%'), o.updated_at)) AS act_ts,
                o.pickup_notes AS reason
         ${FROM}
         WHERE o.tenant_id = ? AND o.pickup_status = 'pickup_failed' AND o.updated_at >= FROM_UNIXTIME(?)
           AND NOT EXISTS (SELECT 1 FROM pickup_requests pr WHERE pr.order_id = o.id AND pr.status = 'failed')
       ) x WHERE x.act_ts >= ? AND x.act_ts < ? ${only('x.drv')}`,
      withDriver([tenantId, s, s, e])
    ),
    query(
      `SELECT * FROM (
         SELECT ${F()}, o.pickup_driver_id AS drv, 'pending' AS outcome,
                UNIX_TIMESTAMP(COALESCE(o.pickup_scheduled_at,
                  (SELECT MAX(pr.created_at) FROM pickup_requests pr WHERE pr.order_id = o.id AND pr.status NOT IN ('picked_up','failed','cancelled')),
                  o.created_at)) AS act_ts, NULL AS reason
         ${FROM}
         WHERE o.tenant_id = ? AND o.pickup_driver_explicit = 1 AND o.pickup_driver_id IS NOT NULL
           AND COALESCE(o.pickup_status, 'none') IN ('pending_pickup','pickup_scheduled','en_route_to_pickup','driver_arrived')
           AND o.status IN ('pending','confirmed','assigned','accepted','pickup_assigned')
         UNION ALL
         SELECT ${F()}, o.driver_id AS drv, 'pending' AS outcome, UNIX_TIMESTAMP(COALESCE(${assignedAt}, o.created_at)) AS act_ts, NULL AS reason
         ${FROM}
         WHERE o.tenant_id = ? AND o.driver_id IS NOT NULL AND COALESCE(o.pickup_driver_explicit, 0) = 0
           AND COALESCE(o.pickup_status, 'none') NOT IN ('picked_up', 'pickup_failed') AND o.picked_up_at IS NULL
           AND o.status IN ('assigned','accepted','pickup_assigned')
       ) x WHERE x.act_ts >= ? AND x.act_ts < ? ${only('x.drv')}`,
      withDriver([tenantId, tenantId, s, e])
    ),
    query(
      `SELECT ${F()}, o.driver_id AS drv, 'completed' AS outcome, UNIX_TIMESTAMP(o.delivered_at) AS act_ts, NULL AS reason
       ${FROM}
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.delivered_at >= FROM_UNIXTIME(?) AND o.delivered_at < FROM_UNIXTIME(?)
         ${only('o.driver_id')}`,
      withDriver([tenantId, s, e])
    ),
    query(
      `SELECT * FROM (
         SELECT ${F()}, o.driver_id AS drv, 'failed' AS outcome,
                UNIX_TIMESTAMP(COALESCE(o.failed_at, o.returned_at, o.updated_at)) AS act_ts, o.failure_reason AS reason
         ${FROM}
         WHERE o.tenant_id = ? AND o.status IN ('failed','returned') AND o.driver_id IS NOT NULL AND o.updated_at >= FROM_UNIXTIME(?)
       ) x WHERE x.act_ts >= ? AND x.act_ts < ? ${only('x.drv')}`,
      withDriver([tenantId, s, s, e])
    ),
    // Failed attempts the driver reported on orders that are no longer failed with them
    query(
      `SELECT ${F()}, d.id AS drv, 'failed' AS outcome, UNIX_TIMESTAMP(l.created_at) AS act_ts,
              COALESCE(NULLIF(l.note, ''), o.failure_reason) AS reason
       FROM order_status_logs l
       JOIN orders o ON o.id = l.order_id
       JOIN drivers d ON d.user_id = l.changed_by AND d.tenant_id = o.tenant_id
       LEFT JOIN clients c ON c.id = o.client_id
       WHERE o.tenant_id = ? AND o.updated_at >= FROM_UNIXTIME(?) AND l.status = 'failed'
         AND l.created_at >= FROM_UNIXTIME(?) AND l.created_at < FROM_UNIXTIME(?)
         AND NOT (o.status IN ('failed','returned') AND o.driver_id <=> d.id)
         ${only('d.id')}`,
      withDriver([tenantId, s, s, e])
    ),
    query(
      `SELECT * FROM (
         SELECT ${F()}, o.driver_id AS drv, 'pending' AS outcome, UNIX_TIMESTAMP(COALESCE(${assignedAt}, o.created_at)) AS act_ts, NULL AS reason
         ${FROM}
         WHERE o.tenant_id = ? AND o.driver_id IS NOT NULL AND o.status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')
       ) x WHERE x.act_ts >= ? AND x.act_ts < ? ${only('x.drv')}`,
      withDriver([tenantId, s, e])
    ),
  ]);
  return {
    pickup: [...pDone, ...pAttempts, ...pLegacy, ...pPending],
    delivery: [...dDone, ...dFailed, ...dAttempts, ...dPending],
  };
}

/** One row per driver and shipment: the best outcome wins, failed attempts are counted */
function collapse(rows, activity) {
  const byKey = new Map();
  for (const r of rows) {
    const key = `${r.drv}:${r.order_id}`;
    const cur = byKey.get(key);
    const failed = r.outcome === 'failed' ? 1 : 0;
    if (!cur) {
      byKey.set(key, { ...r, activity, failed_attempts: failed, last_failure: failed ? { at: r.act_ts, reason: r.reason } : null });
      continue;
    }
    if (failed) {
      cur.failed_attempts += 1;
      if (!cur.last_failure || Number(r.act_ts) > Number(cur.last_failure.at)) cur.last_failure = { at: r.act_ts, reason: r.reason };
    }
    if (RANK[r.outcome] > RANK[cur.outcome] || (r.outcome === cur.outcome && Number(r.act_ts) > Number(cur.act_ts))) {
      Object.assign(cur, { ...r, activity, failed_attempts: cur.failed_attempts, last_failure: cur.last_failure });
    }
  }
  return [...byKey.values()];
}

/** The driver's earnings per order and activity (net, not cancelled) */
async function commissions(tenantId, rows) {
  const orderIds = [...new Set(rows.map(r => r.order_id))];
  const out = new Map();
  for (let i = 0; i < orderIds.length; i += 500) {
    const chunk = orderIds.slice(i, i + 500);
    const list = await query(
      `SELECT order_id, driver_id, CASE WHEN earning_type = 'pickup' THEN 'pickup' ELSE 'delivery' END AS activity, SUM(net_amount) AS amount
       FROM driver_earnings
       WHERE tenant_id = ? AND status <> 'cancelled' AND order_id IN (${chunk.map(() => '?').join(',')})
         AND (earning_type IS NULL OR earning_type IN ('delivery','pickup'))
       GROUP BY order_id, driver_id, activity`,
      [tenantId, ...chunk]
    );
    for (const c of list) out.set(`${c.driver_id}:${c.order_id}:${c.activity}`, Number(c.amount) || 0);
  }
  return out;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const iso = (ts) => (ts ? new Date(Number(ts) * 1000).toISOString() : null);

const oneLine = (v) => String(v || '').replace(/\s*[\r\n]+\s*/g, ', ').replace(/\s{2,}/g, ' ').trim();
const englishWords = (key, fallback, vars) => fallback.replace(/\{\{\s*n\s*\}\}/g, vars.n);
/**
 * A row's address on one line, as the run sheet prints it: the address, then the building when the address doesn't name
 * it, then "Floor n" and "Flat n" unless they already say so. L(key, fallback, { n }): the words for floor and flat.
 */
export function addressText(r, L = englishWords) {
  const addr = oneLine(r.address).replace(/[\s,;.]+$/, ''); // no comma left hanging before the door
  const parts = [addr];
  const building = oneLine(r.building);
  if (building && !addr.toLowerCase().includes(building.toLowerCase())) parts.push(building);
  const floor = oneLine(r.floor);
  if (floor) parts.push(/floor|flr|طابق|دور/i.test(floor) ? floor : L('floor', 'Floor {{n}}', { n: floor }));
  const flat = oneLine(r.flat);
  if (flat) parts.push(/flat|apt|apartment|unit|villa|office|شق|فيلا|مكتب/i.test(flat) ? flat : L('flat', 'Flat {{n}}', { n: flat }));
  return parts.filter(Boolean).join(' · ');
}

/**
 * The order's price and its delivery fee (owner, Nov 22 2026: "كشف حساب السايق -> سعر الطلب + رسوم التوصيل"), as the shipper
 * files count them (lib/shipper-orders.js): the fee after its discount with its VAT; the price is the goods: the cash when the
 * shipper pays the fee, the item price (else the cash less the fee and VAT) when the customer pays it. Price + fee = the total.
 */
function priceAndFee(r) {
  const fee = round2(Math.max(0, round2(r.delivery_fee) - round2(r.discount)) + Math.max(0, round2(r.vat_amount)));
  const cod = r.payment_method === 'cod' ? Math.max(0, round2(r.cod_amount)) : 0;
  const item = r.item_price == null || r.item_price === '' ? NaN : parseFloat(r.item_price);
  let price = cod;
  if (r.sender_type === 'person' || r.fee_payer === 'receiver') price = Number.isFinite(item) && item >= 0 ? round2(item) : r.fee_payer === 'receiver' ? Math.max(0, round2(cod - fee)) : cod;
  else if (!cod && Number.isFinite(item) && item > 0) price = round2(item);
  return { order_price: price, delivery_fee: fee };
}

function shapeRow(r, commissionOf) {
  const failure = r.outcome === 'failed' ? r.last_failure : null;
  return {
    ...priceAndFee(r),
    activity: r.activity,
    order_id: r.order_id,
    order_number: r.order_number,
    order_reference: r.reference_id || null,
    awb_number: r.awb_number || null,
    merchant: r.merchant || null,
    recipient_name: r.recipient_name || null,
    area: [r.recipient_area, r.recipient_emirate].filter(Boolean).join(', ') || null,
    pickup_address: r.sender_address || null,
    // Where the driver went (Velora, Nov 19 2026: "add the customer's address to the drivers' statement PDF"): the receiver's
    // address and door on a delivery, the pickup address on a pickup. addressText() puts it on one line
    address: (r.activity === 'pickup' ? r.sender_address : r.recipient_address) || null,
    building: r.activity === 'pickup' ? null : (r.building_name || null),
    floor: r.activity === 'pickup' ? null : (r.floor_number || null),
    flat: r.activity === 'pickup' ? null : (r.flat_number || null),
    packages: Number(r.total_packages) || 1,
    // a delivery done: the cash taken; else what is to be collected
    cod_amount: r.payment_method !== 'cod' ? 0 : round2(r.activity === 'delivery' && r.outcome === 'completed' ? r.cod_cash : r.cod_amount),
    outcome: r.outcome,
    // where an open task stands: the pickup step, or the order's status for a delivery
    step: r.outcome !== 'pending' ? null
      : r.activity === 'pickup' ? (r.pickup_status && r.pickup_status !== 'none' ? r.pickup_status : 'pending_pickup')
      : (r.pickup_driver_explicit && r.pickup_driver && r.pickup_driver !== r.delivery_driver_id && r.pickup_status !== 'picked_up'
        && ['assigned', 'accepted', 'pickup_assigned'].includes(r.order_status) ? 'waits_for_pickup' : r.order_status),
    date: iso(failure ? failure.at : r.act_ts),
    picked_up_at: iso(r.picked_ts),
    delivered_at: iso(r.delivered_ts),
    failed_attempts: r.failed_attempts || 0,
    reason: failure?.reason || null,
    commission: round2(commissionOf.get(`${r.drv}:${r.order_id}:${r.activity}`) || 0),
  };
}

function summarize(rows, activity) {
  const s = { assigned: rows.length, completed: 0, pending: 0, failed: 0, commission: 0 };
  if (activity === 'delivery') s.cod_collected = 0;
  for (const r of rows) {
    s[r.outcome] += 1;
    s.commission += r.commission;
    if (activity === 'delivery' && r.outcome === 'completed') s.cod_collected += r.cod_amount;
  }
  s.commission = round2(s.commission);
  if (activity === 'delivery') s.cod_collected = round2(s.cod_collected);
  return s;
}

async function companyOf(tenantId) {
  const [t] = await query('SELECT name, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  return { name: t?.name || '', currency: t?.currency || 'AED', tz: validTimeZone(t?.timezone || 'Asia/Dubai') };
}

// The company's rates, or the driver's own where the driver form sets them
async function ratesOf(tenantId, driverId = null) {
  const own = driverId ? await driverRates(tenantId, driverId) : { delivery: {}, pickup: null };
  const cfg = { ...(await getFinancialConfig(tenantId)), ...own.delivery };
  return {
    delivery: { type: cfg.driverEarningType === 'percentage' ? 'percentage' : 'fixed', rate: Number(cfg.driverEarningRate) || 0, cod_pct: Number(cfg.driverEarningCodPct) || 0 },
    pickup: Number(own.pickup ?? cfg.driverPickupEarning) || 0,
    own: own.pickup != null || own.delivery.driverEarningRate != null,
  };
}

/** Everything the statement needs: the company, the period, and the driver's rows by activity */
export async function driverStatement({ tenantId, driverId, from, to }) {
  const company = await companyOf(tenantId);
  const period = statementPeriod({ from, to }, company.tz);
  if (period.error) return { error: period.error, status: 400 };
  const [driver] = await query(
    'SELECT id, full_name, phone, vehicle_type, vehicle_plate, status, is_active FROM drivers WHERE id = ? AND tenant_id = ?',
    [driverId, tenantId]
  );
  if (!driver) return { error: 'Driver not found', status: 404 };

  const raw = await taskRows({ tenantId, driverId: driver.id, start: period.start, end: period.end });
  const pickupRows = collapse(raw.pickup, 'pickup');
  const deliveryRows = collapse(raw.delivery, 'delivery');
  const commissionOf = await commissions(tenantId, [...pickupRows, ...deliveryRows]);
  const byDate = (a, b) => (a.date || '').localeCompare(b.date || '') || a.order_id - b.order_id;
  const pickups = pickupRows.map(r => shapeRow(r, commissionOf)).sort(byDate);
  const deliveries = deliveryRows.map(r => shapeRow(r, commissionOf)).sort(byDate);
  const pickupSummary = summarize(pickups, 'pickup');
  const deliverySummary = summarize(deliveries, 'delivery');
  return {
    company: company.name,
    currency: company.currency,
    timezone: company.tz,
    period: { from: period.from, to: period.to, start: new Date(period.start).toISOString(), end: new Date(period.end).toISOString() },
    driver,
    rates: await ratesOf(tenantId, driver.id),
    pickups: { summary: pickupSummary, rows: pickups },
    deliveries: { summary: deliverySummary, rows: deliveries },
    total_commission: round2(pickupSummary.commission + deliverySummary.commission),
  };
}

/** Every driver with something in the period: counts and commissions per activity */
export async function statementOverview({ tenantId, from, to }) {
  const company = await companyOf(tenantId);
  const period = statementPeriod({ from, to }, company.tz);
  if (period.error) return { error: period.error, status: 400 };
  const raw = await taskRows({ tenantId, driverId: null, start: period.start, end: period.end });
  const rows = [...collapse(raw.pickup, 'pickup'), ...collapse(raw.delivery, 'delivery')];
  const commissionOf = await commissions(tenantId, rows);

  const byDriver = new Map();
  for (const r of rows) {
    if (!byDriver.has(r.drv)) byDriver.set(r.drv, { pickup: [], delivery: [] });
    byDriver.get(r.drv)[r.activity].push(shapeRow(r, commissionOf));
  }
  const ids = [...byDriver.keys()];
  const names = ids.length
    ? await query(`SELECT id, full_name, phone, vehicle_type, status FROM drivers WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [tenantId, ...ids])
    : [];
  const drivers = names.map((d) => {
    const g = byDriver.get(d.id);
    const pickups = summarize(g.pickup, 'pickup');
    const deliveries = summarize(g.delivery, 'delivery');
    return { ...d, pickups, deliveries, total_commission: round2(pickups.commission + deliveries.commission) };
  }).sort((a, b) => b.total_commission - a.total_commission || a.full_name.localeCompare(b.full_name));

  return {
    company: company.name,
    currency: company.currency,
    timezone: company.tz,
    period: { from: period.from, to: period.to, start: new Date(period.start).toISOString(), end: new Date(period.end).toISOString() },
    rates: await ratesOf(tenantId),
    drivers,
  };
}

/** Keep only the rows asked for (the summary always covers the whole period) */
export function filterRows(rows, { status, q } = {}) {
  const st = OUTCOMES.includes(status) ? status : null;
  const needle = String(q || '').trim().toLowerCase();
  return rows.filter(r => (!st || r.outcome === st)
    && (!needle || [r.order_number, r.order_reference, r.awb_number, r.recipient_name, r.merchant].some(v => String(v || '').toLowerCase().includes(needle))));
}

// ── CSV (the same rows and filters as the page; dates in the company's time zone) ──
export const BOM = String.fromCharCode(0xfeff); // Excel reads the file as UTF-8 only with it
export const csvCell = (v) => {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never let a spreadsheet run a cell as a formula
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const csvTime = (tz) => {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return (iso) => (iso ? fmt.format(new Date(iso)).replace(', ', ' ') : '');
};

export function statementCsv(st, { activity, status, q } = {}) {
  const at = csvTime(st.timezone);
  const lines = [['activity', 'order_number', 'order_reference', 'awb', 'merchant', 'recipient', 'area', 'address', 'packages', 'order_price', 'delivery_fee', 'cod_amount', 'outcome', 'step',
    'date', 'picked_up', 'delivered', 'failed_attempts', 'reason', 'commission'].join(',')];
  for (const [act, part] of [['pickup', st.pickups], ['delivery', st.deliveries]]) {
    if (activity && activity !== act) continue;
    for (const r of filterRows(part.rows, { status, q })) {
      lines.push([act, r.order_number, r.order_reference, r.awb_number, r.merchant, r.recipient_name, r.area, addressText(r), r.packages,
        r.order_price.toFixed(2), r.delivery_fee.toFixed(2), r.cod_amount.toFixed(2), r.outcome, r.step,
        at(r.date), at(r.picked_up_at), at(r.delivered_at), r.failed_attempts, r.reason, r.commission.toFixed(2)].map(csvCell).join(','));
    }
  }
  // ASCII only: a header can't carry other letters (an Arabic name falls back to the driver number)
  const name = String(st.driver.full_name || '').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-') || `driver-${st.driver.id}`;
  const kind = activity ? `${activity}-statement` : 'statement';
  return { name: `${kind}-${name}-${st.period.from}-to-${st.period.to}.csv`, content: BOM + lines.join('\r\n') + '\r\n' };
}

export function overviewCsv(ov) {
  const lines = [['driver', 'pickups_assigned', 'pickups_completed', 'pickups_pending', 'pickups_failed', 'pickup_commission',
    'deliveries_assigned', 'deliveries_completed', 'deliveries_pending', 'deliveries_failed', 'delivery_commission', 'cod_collected', 'total_commission'].join(',')];
  for (const d of ov.drivers) {
    const p = d.pickups, v = d.deliveries;
    lines.push([d.full_name, p.assigned, p.completed, p.pending, p.failed, p.commission.toFixed(2),
      v.assigned, v.completed, v.pending, v.failed, v.commission.toFixed(2), v.cod_collected.toFixed(2), d.total_commission.toFixed(2)].map(csvCell).join(','));
  }
  return { name: `driver-statements-${ov.period.from}-to-${ov.period.to}.csv`, content: BOM + lines.join('\r\n') + '\r\n' };
}
