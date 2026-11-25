/**
 * AI-6b: read only data tools for the Traseallo AI assistant (docs/claude-integration-2026-11/ai-panel-v2; Figma RMbN B2).
 * Claude asks for one, the server runs it for the person's own company, role and warehouses, and the answer goes on with
 * the result. Rules set by the privacy notice of 2026-11-14 (traseallo.com/privacy-policy, "Traseallo AI, powered by Claude"):
 *  - nothing here returns customer names, phone numbers or addresses: order numbers, statuses, drivers, zones, merchants
 *    (businesses) and amounts only;
 *  - a person only gets data from pages their role can open (lib/pulse.js accessOf, the Dashboard's own check) and from
 *    their warehouses (lib/user-warehouses.js warehouseFilter);
 *  - the numbers come from the same code as the screens: the Dashboard (pulseFor), Dispatch's open and late rules,
 *    Cashflow › Driver cash (driversCash), Drivers (driversHealth).
 * Every result says when it was read (as_of, company time) and the page that shows it (page), so the answer can name both.
 */
import { query } from './database.js';
import { accessOf, pulseFor } from './pulse.js';
import { warehouseFilter } from './user-warehouses.js';
import { driversCash } from './driver-cash.js';
import { driversHealth } from './driver-health.js';
import { tenantTimeZone } from './tenant-time.js';
import { localDate, localMidnight } from './report-period.js';
import { COUNTRY_DEFAULTS } from './country-defaults.js';

// Open orders, the way Dispatch lists them (waiting for a driver, waiting for delivery, with a driver)
export const OPEN = ['pending', 'confirmed', 'pickup_assigned', 'assigned', 'accepted', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
const OPEN_SQL = OPEN.map(() => '?').join(',');
const MAX_ROWS = 30;

const pad = (n) => String(n).padStart(2, '0');
/** 'YYYY-MM-DD HH:MM' on the company's clock for an instant */
export function wall(tz, ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}
/** A DATETIME column (stored in UTC) as epoch ms */
const utcMs = (v) => (v == null ? null : v instanceof Date ? v.getTime() : Date.parse(`${String(v).replace(' ', 'T').slice(0, 19)}Z`));
const localOf = (tz, v) => { const ms = utcMs(v); return ms == null || Number.isNaN(ms) ? null : wall(tz, ms); };
/** scheduled_at is kept as the company's wall clock: shown as it is */
export const wallText = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 16).replace('T', ' ') : String(v).slice(0, 16));
const money = (v) => (v == null ? null : Math.round(Number(v) * 100) / 100);

export async function companyOf(tenantId) {
  const [t] = await query('SELECT timezone, currency, country FROM tenants WHERE id = ?', [tenantId]);
  const tz = await tenantTimeZone(tenantId);
  // The company's currency; else its country's (lib/pulse.js does the same; tenants.country holds a code or the English name)
  const c = String(t?.country || '').trim();
  const byCountry = /^[A-Za-z]{2}$/.test(c) ? COUNTRY_DEFAULTS[c.toUpperCase()] : Object.values(COUNTRY_DEFAULTS).find((x) => x.name.toLowerCase() === c.toLowerCase());
  const currency = t?.currency || byCountry?.currency || '';
  return { tz, currency };
}
/** UTC bounds ('YYYY-MM-DD HH:MM:SS') of a company day: 0 = today, -1 = yesterday */
function dayBounds(tz, nowMs, offset = 0) {
  const d = localDate(tz, nowMs);
  const from = localMidnight(tz, d.y, d.m, d.d + offset);
  const to = localMidnight(tz, d.y, d.m, d.d + offset + 1);
  const sql = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  return { from: sql(from), to: sql(to), day: wall(tz, from + 3600000).slice(0, 10) };
}
const noAccess = (page) => ({ no_access: true, message: `This person's role can't open ${page}, so this data is not available to them. They can ask an admin.` });

/* ── The tools Claude sees ─────────────────────────────────────────────── */
export const AI_TOOLS = [
  {
    name: 'company_overview',
    description: 'Today\'s numbers for this company, the same as its Dashboard: open, unassigned and in progress orders, delivered and closed today, average delivery time, drivers by status, cash with drivers and money to collect (when the person may see money), and the last 30 days (delivered, success rate, on time rate with the 30 days before). Use it for "how are we doing", on time rate, how many orders today and similar.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'late_orders',
    description: 'Open orders that are late right now, the way Dispatch shows them: the planned time has passed and the order is not delivered yet. Order number, status, driver, zone, planned time and minutes late, most late first.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'unassigned_orders',
    description: 'Open orders that have no driver yet, the way Dispatch counts them (waiting for a driver, or picked up and waiting for a delivery driver). Order number, status, zone, merchant, created and planned time.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'failed_orders',
    description: 'Orders that failed on a company day, with the reason the driver gave. Order number, driver, zone, reason and time.',
    input_schema: { type: 'object', properties: { day: { type: 'string', enum: ['today', 'yesterday'], description: 'Which company day. Default today.' } }, additionalProperties: false },
  },
  {
    name: 'cash_with_drivers',
    description: 'Cash on delivery that drivers have collected and not handed in yet, per driver, the same as Cashflow › Driver cash: amount held, orders, how many days the oldest is, the driver\'s cash limit and the last time they handed cash in.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'drivers_now',
    description: 'Every active driver right now, the same as the Drivers page: status (available, busy, on break, offline), orders in hand, done today, deliveries given today, on time rate, last time the app reported a position, and cash held.',
    input_schema: { type: 'object', properties: { name: { type: 'string', description: 'Optional: part of a driver\'s name to look for.' } }, additionalProperties: false },
  },
  {
    name: 'find_order',
    description: 'One order by its order number (or tracking code): status, driver and pickup driver, zone, merchant, payment, cash amount, delivery fee, created, planned and delivered times, failure reason, and its last status changes. No customer details.',
    input_schema: { type: 'object', properties: { order_number: { type: 'string', description: 'The order number as the company writes it, for example ABC-20261116-4821: the company letters first (older orders start with TRS).' } }, required: ['order_number'], additionalProperties: false },
  },
];

// The page that shows each tool's data (its button under the answer)
export const TOOL_PAGES = {
  company_overview: '/dashboard', late_orders: '/dispatch', unassigned_orders: '/dispatch', failed_orders: '/dispatch',
  cash_with_drivers: '/cod', drivers_now: '/drivers', find_order: '/orders',
};

/* ── Running them ──────────────────────────────────────────────────────── */
export async function runAiTool(req, name, input = {}) {
  const tenantId = req.tenantId;
  const nowMs = Date.now();
  const { tz, currency } = await companyOf(tenantId);
  const access = await accessOf(req);
  const head = { as_of: wall(tz, nowMs), timezone: tz, currency, page: TOOL_PAGES[name] || null };

  if (name === 'company_overview') {
    const p = await pulseFor(req);
    const keep = ['right_now', 'drivers', 'money', 'last_30', 'returns'];
    const out = { ...head, today: p.today };
    for (const k of keep) if (p[k] != null) out[k] = p[k];
    if (p.hidden?.length) out.not_shown_to_this_person = p.hidden;
    return out;
  }

  if (['late_orders', 'unassigned_orders', 'failed_orders', 'find_order'].includes(name) && !access.orders) return { ...head, ...noAccess('Dispatch and Orders') };
  const wf = await warehouseFilter(req, null);

  if (name === 'late_orders') {
    const nowWall = `${wall(tz, nowMs)}:59`;
    const rows = await query(
      `SELECT o.order_number, o.status, o.scheduled_at, d.full_name AS driver, z.name AS zone
         FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id LEFT JOIN zones z ON z.id = o.zone_id
        WHERE o.tenant_id = ? AND o.status IN (${OPEN_SQL}) AND o.scheduled_at IS NOT NULL AND o.scheduled_at < ?${wf.sql}
        ORDER BY o.scheduled_at ASC LIMIT ${MAX_ROWS + 1}`,
      [tenantId, ...OPEN, nowWall, ...wf.params],
    );
    const nowLocal = utcMs(`${nowWall.slice(0, 16)}:00`);
    const list = rows.slice(0, MAX_ROWS).map((r) => {
      const due = wallText(r.scheduled_at);
      return { order: r.order_number, status: r.status, driver: r.driver || null, zone: r.zone || null, planned: due,
        minutes_late: Math.max(0, Math.round((nowLocal - utcMs(`${due}:00`)) / 60000)) };
    });
    const [{ n } = {}] = await query(`SELECT COUNT(*) AS n FROM orders o WHERE o.tenant_id = ? AND o.status IN (${OPEN_SQL}) AND o.scheduled_at IS NOT NULL AND o.scheduled_at < ?${wf.sql}`, [tenantId, ...OPEN, nowWall, ...wf.params]);
    return { ...head, late: Number(n) || 0, shown: list.length, orders: list };
  }

  if (name === 'unassigned_orders') {
    const where = `o.tenant_id = ? AND o.driver_id IS NULL AND o.status IN ('pending','confirmed','pickup_assigned','picked_up','in_transit','out_for_delivery')${wf.sql}`;
    const rows = await query(
      `SELECT o.order_number, o.status, o.created_at, o.scheduled_at, z.name AS zone, COALESCE(c.company_name, c.full_name) AS merchant
         FROM orders o LEFT JOIN zones z ON z.id = o.zone_id LEFT JOIN clients c ON c.id = o.client_id
        WHERE ${where} ORDER BY COALESCE(o.scheduled_at, o.created_at) ASC LIMIT ${MAX_ROWS}`,
      [tenantId, ...wf.params],
    );
    const [{ n } = {}] = await query(`SELECT COUNT(*) AS n FROM orders o WHERE ${where}`, [tenantId, ...wf.params]);
    return { ...head, unassigned: Number(n) || 0, shown: rows.length,
      orders: rows.map((r) => ({ order: r.order_number, status: r.status, zone: r.zone || null, merchant: r.merchant || null, created: localOf(tz, r.created_at), planned: wallText(r.scheduled_at) })) };
  }

  if (name === 'failed_orders') {
    const b = dayBounds(tz, nowMs, input.day === 'yesterday' ? -1 : 0);
    const where = `o.tenant_id = ? AND o.status = 'failed' AND COALESCE(o.failed_at, o.updated_at) >= ? AND COALESCE(o.failed_at, o.updated_at) < ?${wf.sql}`;
    let rows;
    try {
      rows = await query(
        `SELECT o.order_number, o.failure_reason, COALESCE(o.failed_at, o.updated_at) AS at, d.full_name AS driver, z.name AS zone
           FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id LEFT JOIN zones z ON z.id = o.zone_id
          WHERE ${where} ORDER BY at DESC LIMIT ${MAX_ROWS}`, [tenantId, b.from, b.to, ...wf.params]);
    } catch (e) {
      if (!/failed_at/.test(e.message)) throw e; // older schema without failed_at
      rows = await query(
        `SELECT o.order_number, o.failure_reason, o.updated_at AS at, d.full_name AS driver, z.name AS zone
           FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id LEFT JOIN zones z ON z.id = o.zone_id
          WHERE ${where.replaceAll('COALESCE(o.failed_at, o.updated_at)', 'o.updated_at')} ORDER BY at DESC LIMIT ${MAX_ROWS}`, [tenantId, b.from, b.to, ...wf.params]);
    }
    return { ...head, day: b.day, failed: rows.length, orders: rows.map((r) => ({ order: r.order_number, driver: r.driver || null, zone: r.zone || null, reason: r.failure_reason || null, at: localOf(tz, r.at) })) };
  }

  if (name === 'cash_with_drivers') {
    if (!access.cod) return { ...head, ...noAccess('Cashflow') };
    const c = await driversCash(tenantId, { nowMs });
    const drivers = (c.rows || []).filter((d) => Number(d.held) > 0).slice(0, MAX_ROWS)
      .map((d) => ({ driver: d.name || null, held: money(d.held), orders: Number(d.orders) || 0, oldest_days: d.oldest_days ?? null,
        limit: d.limit == null ? null : money(d.limit), over_limit: !!d.over, last_handed_in: d.last_handed_in_at ? localOf(tz, d.last_handed_in_at) : null }));
    return { ...head, currency: c.currency || currency, summary: c.summary || null, drivers };
  }

  if (name === 'drivers_now') {
    if (!access.drivers) return { ...head, ...noAccess('Drivers') };
    const rows = await query(
      `SELECT d.id, d.full_name, d.status, d.vehicle_type, (SELECT MAX(dl.recorded_at) FROM driver_locations dl WHERE dl.driver_id = d.id) AS last_ping
         FROM drivers d WHERE d.tenant_id = ? AND d.is_active = 1 ORDER BY d.full_name`, [tenantId]);
    let health = {};
    try { const h = await driversHealth(tenantId, { nowMs }); health = h?.drivers || {}; } catch { health = {}; }
    const q = String(input.name || '').trim().toLowerCase();
    const list = rows.filter((r) => !q || String(r.full_name).toLowerCase().includes(q)).slice(0, 60).map((r) => {
      const h = health[r.id] || health[String(r.id)] || {};
      const ping = utcMs(r.last_ping);
      return { driver: r.full_name, status: r.status, vehicle: r.vehicle_type || null, in_hand: h.in_hand ?? null, done_today: h.done_today ?? null,
        given_today: h.given_today ?? null, on_time_30d_pct: h.on_time?.pct ?? null, cash_held: access.cod ? money(h.cash?.held ?? null) : undefined,
        last_position_min_ago: ping ? Math.max(0, Math.round((nowMs - ping) / 60000)) : null };
    });
    return { ...head, drivers: list, count: list.length };
  }

  if (name === 'find_order') {
    const ref = String(input.order_number || '').trim().replace(/^#/, '');
    if (!ref) return { ...head, error: 'Give an order number.' };
    const [o] = await query(
      `SELECT o.id, o.order_number, o.status, o.payment_method, o.cod_amount, o.delivery_fee, o.created_at, o.scheduled_at, o.delivered_at,
              o.failure_reason, d.full_name AS driver, pd.full_name AS pickup_driver, z.name AS zone, COALESCE(c.company_name, c.full_name) AS merchant
         FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id LEFT JOIN drivers pd ON pd.id = o.pickup_driver_id
         LEFT JOIN zones z ON z.id = o.zone_id LEFT JOIN clients c ON c.id = o.client_id
        WHERE o.tenant_id = ? AND (o.order_number = ? OR o.tracking_token = ?)${wf.sql} LIMIT 1`,
      [tenantId, ref, ref, ...wf.params],
    );
    if (!o) return { ...head, found: false, message: `No order ${ref} in this company (or not in this person's warehouses).` };
    let history = [];
    try {
      history = await query('SELECT status, created_at FROM order_status_logs WHERE order_id = ? ORDER BY id DESC LIMIT 8', [o.id]);
    } catch { history = []; }
    return { ...head, found: true, order: o.order_number, status: o.status, driver: o.driver || null, pickup_driver: o.pickup_driver || null,
      zone: o.zone || null, merchant: o.merchant || null, payment: o.payment_method || null,
      cash_amount: access.cod || access.orders ? money(o.cod_amount) : undefined, delivery_fee: money(o.delivery_fee),
      created: localOf(tz, o.created_at), planned: wallText(o.scheduled_at), delivered: localOf(tz, o.delivered_at), failure_reason: o.failure_reason || null,
      last_changes: history.reverse().map((h) => ({ status: h.status, at: localOf(tz, h.created_at) })) };
  }

  return { ...head, error: `Unknown tool ${name}` };
}

/* ── Morning brief (panel v2 empty state): straight from the data, no AI call ── */
export async function briefFor(req) {
  const tenantId = req.tenantId;
  const nowMs = Date.now();
  const { tz, currency } = await companyOf(tenantId);
  const access = await accessOf(req);
  const out = { as_of: wall(tz, nowMs), currency };
  if (access.orders) {
    const wf = await warehouseFilter(req, null);
    const y = dayBounds(tz, nowMs, -1);
    const [r] = await query(
      `SELECT SUM(o.status IN ('delivered','completed') AND o.delivered_at >= ? AND o.delivered_at < ?) AS delivered,
              SUM(o.status = 'failed' AND COALESCE(o.failed_at, o.updated_at) >= ? AND COALESCE(o.failed_at, o.updated_at) < ?) AS failed
         FROM orders o WHERE o.tenant_id = ?${wf.sql}`, [y.from, y.to, y.from, y.to, tenantId, ...wf.params]);
    const nowWall = `${wall(tz, nowMs)}:59`;
    const [l] = await query(`SELECT COUNT(*) AS n FROM orders o WHERE o.tenant_id = ? AND o.status IN (${OPEN_SQL}) AND o.scheduled_at IS NOT NULL AND o.scheduled_at < ?${wf.sql}`, [tenantId, ...OPEN, nowWall, ...wf.params]);
    out.yesterday = { delivered: Number(r?.delivered) || 0, failed: Number(r?.failed) || 0 };
    out.late_now = Number(l?.n) || 0;
  }
  if (access.cod) {
    const c = await driversCash(tenantId, { nowMs });
    out.cash = { with_drivers: money(c.summary?.with_drivers || 0), drivers: Number(c.summary?.drivers) || 0 };
    if (c.currency) out.currency = c.currency;
  }
  return out;
}
