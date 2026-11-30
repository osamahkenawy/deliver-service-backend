/**
 * Traseallo MCP tools (docs/mcp-2026-11-27/PLAN.md section 4). MCP1: read tools. MCP2 (shops first, Nov 27 2026): a shop also gets
 * my_money, and with the orders.write scope create_order and cancel_order (tools-shop.js). MCP2 staff (mcp2t): with orders.write
 * create_order and cancel_order, with orders.assign assign_orders (tools-staff-act.js), through the dashboard's own order rules.
 *
 * Staff (admin, dispatcher): the 7 Traseallo AI assistant tools as they are (lib/ai-tools.js: role checked, warehouse
 * scoped, no customer details) plus list_orders. Shippers (My shop accounts): their own orders only.
 * Rules (MD3, MD4): never a customer's name, phone or address; money is read only. Every result says when it was
 * read (as_of) on the company's clock, its time zone and currency.
 * Each tool has a title and readOnlyHint (Claude's directory rule), and its description says only what it does.
 */
import { query } from '../lib/database.js';
import { AI_TOOLS, runAiTool, OPEN, wall, wallText, companyOf } from '../lib/ai-tools.js';
import { accessOf } from '../lib/pulse.js';
import { warehouseFilter } from '../lib/user-warehouses.js';
import { localDate, localMidnight } from '../lib/report-period.js';
import { roundMoney, currencyDecimals } from '../lib/money.js';
import { config } from '../config.js';
import { SHOP_MONEY_TOOL, SHOP_WRITE_TOOLS, myMoney, createOrder, cancelOrder } from './tools-shop.js';
import { STAFF_WRITE_TOOLS, STAFF_ASSIGN_TOOL, staffCreateOrder, staffCancelOrder, staffAssignOrders } from './tools-staff-act.js';

const MAX_LIST = 50;
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const STATUS_WORDS = ['pending', 'confirmed', 'pickup_assigned', 'assigned', 'accepted', 'picked_up', 'warehouse_in', 'ready_to_deliver',
  'in_transit', 'delivery_assigned', 'out_for_delivery', 'arrived', 'delivered', 'failed', 'returned', 'cancelled', 'rejected'];
const DAYS = ['today', 'yesterday', 'last_7_days'];

const TITLES = {
  company_overview: 'Today’s numbers', late_orders: 'Late orders', unassigned_orders: 'Orders without a driver',
  failed_orders: 'Failed orders', cash_with_drivers: 'Cash with drivers', drivers_now: 'Drivers right now', find_order: 'Find an order',
};

const listInput = (withShipper) => ({
  type: 'object',
  properties: {
    status: { type: 'string', description: `One order status, or "open" for every order not finished yet. Statuses: ${STATUS_WORDS.join(', ')}.` },
    day: { type: 'string', enum: DAYS, description: 'Orders created on this company day. Default: last_7_days.' },
    ...(withShipper ? { shipper: { type: 'string', description: 'Part of a shipper’s business name.' } } : {}),
    search: { type: 'string', description: withShipper ? 'An order number or tracking code.' : 'An order number, tracking code or your own reference.' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_LIST, description: `How many, newest first. Default 20, at most ${MAX_LIST}.` },
  },
  additionalProperties: false,
});

const STAFF_EXTRA = [{
  name: 'list_orders',
  title: 'List orders',
  description: 'Orders of this company, newest first, with optional status, day, shipper and search filters: order number, status, '
    + 'shipper, zone, area, driver, cash to collect, delivery fee, and when it was created, planned and delivered. No customer details.',
  inputSchema: listInput(true),
  annotations: { title: 'List orders', ...READ },
}];

const SHIPPER_TOOLS = [
  {
    name: 'list_my_orders',
    title: 'My orders',
    description: 'This shipper’s own orders with the courier, newest first, with optional status, day and search filters: order number, '
      + 'your reference, status, area, zone, cash to collect, delivery fee, times and the tracking link. No customer details.',
    inputSchema: listInput(false),
    annotations: { title: 'My orders', ...READ },
  },
  {
    name: 'track_order',
    title: 'Track an order',
    description: 'One of this shipper’s orders by order number, tracking code or the shipper’s own reference: status, driver, '
      + 'its status changes with times, failure reason, delivery time and the tracking link. No customer details.',
    inputSchema: {
      type: 'object',
      properties: { order: { type: 'string', description: 'The order number (for example FAL-20261127-4821), tracking code or your reference.' } },
      required: ['order'],
      additionalProperties: false,
    },
    annotations: { title: 'Track an order', ...READ },
  },
];

export function toolsFor(ctx) {
  if (ctx.kind === 'shipper') return [...SHIPPER_TOOLS, SHOP_MONEY_TOOL, ...((ctx.scopes || []).includes('orders.write') ? SHOP_WRITE_TOOLS : [])];
  const own = AI_TOOLS.map((t) => ({
    name: t.name, title: TITLES[t.name] || t.name, description: t.description, inputSchema: t.input_schema,
    annotations: { title: TITLES[t.name] || t.name, ...READ },
  }));
  const scopes = ctx.scopes || [];
  return [...own, ...STAFF_EXTRA, ...(scopes.includes('orders.write') ? STAFF_WRITE_TOOLS : []), ...(scopes.includes('orders.assign') ? [STAFF_ASSIGN_TOOL] : [])];
}

export class ToolInputError extends Error { constructor(msg) { super(msg); this.code = 'INVALID_INPUT'; } }

/** The input matches the tool's schema: known fields only, the right types, enums and limits */
export function checkInput(tool, args) {
  const a = args == null ? {} : args;
  if (typeof a !== 'object' || Array.isArray(a)) throw new ToolInputError('arguments must be an object');
  const s = tool.inputSchema || {};
  const props = s.properties || {};
  for (const k of Object.keys(a)) if (!props[k]) throw new ToolInputError(`Unknown field "${k}". Fields: ${Object.keys(props).join(', ') || 'none'}`);
  for (const k of s.required || []) if (a[k] == null || a[k] === '') throw new ToolInputError(`"${k}" is required`);
  for (const [k, p] of Object.entries(props)) {
    const v = a[k];
    if (v == null) continue;
    if (p.type === 'string' && typeof v !== 'string') throw new ToolInputError(`"${k}" must be text`);
    if (p.type === 'integer' && !Number.isInteger(v)) throw new ToolInputError(`"${k}" must be a whole number`);
    if (p.type === 'number' && !(typeof v === 'number' && Number.isFinite(v))) throw new ToolInputError(`"${k}" must be a number`);
    if (p.type === 'array') {
      if (!Array.isArray(v)) throw new ToolInputError(`"${k}" must be a list`);
      if (p.minItems != null && v.length < p.minItems) throw new ToolInputError(`"${k}" needs at least ${p.minItems}`);
      if (p.maxItems != null && v.length > p.maxItems) throw new ToolInputError(`"${k}": ${p.maxItems} at most`);
      const it = p.items || {};
      for (const x of v) {
        if (it.type === 'string' && typeof x !== 'string') throw new ToolInputError(`every item of "${k}" must be text`);
        if (typeof x === 'string' && x.length > (it.maxLength || 200)) throw new ToolInputError(`an item of "${k}" is too long`);
      }
      continue;
    }
    if (p.enum && !p.enum.includes(v)) throw new ToolInputError(`"${k}" must be one of: ${p.enum.join(', ')}`);
    if (p.minimum != null && v < p.minimum) throw new ToolInputError(`"${k}" must be ${p.minimum} or more`);
    if (p.maximum != null && v > p.maximum) throw new ToolInputError(`"${k}" must be ${p.maximum} or less`);
    if (typeof v === 'string' && v.length > (p.maxLength || 200)) throw new ToolInputError(`"${k}" is too long: ${p.maxLength || 200} characters at most`);
  }
  return a;
}

/* ── shared bits ───────────────────────────────────────────────────────── */
const utcMs = (v) => (v == null ? null : v instanceof Date ? v.getTime() : Date.parse(`${String(v).replace(' ', 'T').slice(0, 19)}Z`));
const localOf = (tz, v) => { const ms = utcMs(v); return ms == null || Number.isNaN(ms) ? null : wall(tz, ms); };
const money = (v, dp) => (v == null ? null : roundMoney(v, dp));
const trackLink = (token) => (token ? `${String(config.frontendUrl || '').replace(/\/+$/, '')}/track/${token}` : null);
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** UTC bounds of today, yesterday or the last 7 company days */
function dayRange(tz, day) {
  const now = Date.now();
  const d = localDate(tz, now);
  const startOf = (off) => localMidnight(tz, d.y, d.m, d.d + off);
  if (day === 'today') return { from: sqlTime(startOf(0)), to: sqlTime(startOf(1)) };
  if (day === 'yesterday') return { from: sqlTime(startOf(-1)), to: sqlTime(startOf(0)) };
  return { from: sqlTime(startOf(-6)), to: sqlTime(startOf(1)) };
}

function statusFilter(status) {
  if (status == null) return { sql: '', params: [] };
  const s = String(status).trim().toLowerCase();
  if (s === 'open') return { sql: ` AND o.status IN (${OPEN.map(() => '?').join(',')})`, params: [...OPEN] };
  if (!STATUS_WORDS.includes(s)) throw new ToolInputError(`Unknown status "${status}". Use "open" or one of: ${STATUS_WORDS.join(', ')}`);
  return { sql: ' AND o.status = ?', params: [s] };
}

const head = (tz, currency, extra = {}) => ({ as_of: wall(tz, Date.now()), timezone: tz, currency, ...extra });

/* ── staff: list_orders ────────────────────────────────────────────────── */
async function listOrders(ctx, a) {
  const { req } = ctx;
  const tenantId = req.tenantId;
  const { tz, currency } = await companyOf(tenantId);
  const dp = currencyDecimals(currency);
  const access = await accessOf(req);
  if (!access.orders) return { ...head(tz, currency), no_access: true, message: 'This person’s role can’t open Orders, so this data is not available to them. They can ask an admin.' };
  const wf = await warehouseFilter(req, null);
  const st = statusFilter(a.status);
  const range = dayRange(tz, a.day || 'last_7_days');
  let where = `o.tenant_id = ? AND o.created_at >= ? AND o.created_at < ?${st.sql}${wf.sql}`;
  const params = [tenantId, range.from, range.to, ...st.params, ...wf.params];
  if (a.shipper) { where += ' AND (c.company_name LIKE ? OR c.full_name LIKE ?)'; const like = `%${a.shipper.trim()}%`; params.push(like, like); }
  if (a.search) { const s = a.search.trim().replace(/^#/, ''); where += ' AND (o.order_number = ? OR o.tracking_token = ?)'; params.push(s, s); }
  const lim = a.limit || 20;
  const rows = await query(
    `SELECT o.order_number, o.status, o.recipient_area, o.cod_amount, o.delivery_fee, o.created_at, o.scheduled_at, o.delivered_at,
            z.name AS zone, d.full_name AS driver, COALESCE(c.company_name, c.full_name) AS shipper
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id LEFT JOIN drivers d ON d.id = o.driver_id LEFT JOIN clients c ON c.id = o.client_id
      WHERE ${where} ORDER BY o.created_at DESC LIMIT ${lim + 1}`, params);
  const more = rows.length > lim;
  return {
    ...head(tz, currency, { page: '/orders', day: a.day || 'last_7_days' }),
    orders: rows.slice(0, lim).map((o) => ({
      order: o.order_number, status: o.status, shipper: o.shipper || null, zone: o.zone || null, area: o.recipient_area || null, driver: o.driver || null,
      cash_to_collect: access.cod || access.orders ? money(o.cod_amount, dp) : undefined, delivery_fee: money(o.delivery_fee, dp),
      created: localOf(tz, o.created_at), planned: wallText(o.scheduled_at), delivered: localOf(tz, o.delivered_at),
    })),
    count: Math.min(rows.length, lim),
    more: more ? 'There are more. Narrow it with status, day, shipper or search.' : undefined,
  };
}

/* ── shippers ──────────────────────────────────────────────────────────── */
async function listMyOrders(ctx, a) {
  const tenantId = ctx.req.tenantId;
  const { tz, currency } = await companyOf(tenantId);
  const dp = currencyDecimals(currency);
  const st = statusFilter(a.status);
  const range = dayRange(tz, a.day || 'last_7_days');
  let where = `o.tenant_id = ? AND o.client_id = ? AND o.created_at >= ? AND o.created_at < ?${st.sql}`;
  const params = [tenantId, ctx.shipper.id, range.from, range.to, ...st.params];
  if (a.search) { const s = a.search.trim().replace(/^#/, ''); where += ' AND (o.order_number = ? OR o.tracking_token = ? OR o.reference_id = ?)'; params.push(s, s, s); }
  const lim = a.limit || 20;
  const rows = await query(
    `SELECT o.order_number, o.reference_id, o.tracking_token, o.status, o.recipient_area, o.cod_amount, o.delivery_fee,
            o.created_at, o.scheduled_at, o.delivered_at, z.name AS zone
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id
      WHERE ${where} ORDER BY o.created_at DESC LIMIT ${lim + 1}`, params);
  return {
    ...head(tz, currency, { shipper: ctx.shipper.name, day: a.day || 'last_7_days' }),
    orders: rows.slice(0, lim).map((o) => ({
      order: o.order_number, your_reference: o.reference_id || null, status: o.status, area: o.recipient_area || null, zone: o.zone || null,
      cash_to_collect: money(o.cod_amount, dp), delivery_fee: money(o.delivery_fee, dp),
      created: localOf(tz, o.created_at), planned: wallText(o.scheduled_at), delivered: localOf(tz, o.delivered_at), tracking_link: trackLink(o.tracking_token),
    })),
    count: Math.min(rows.length, lim),
    more: rows.length > lim ? 'There are more. Narrow it with status, day or search.' : undefined,
  };
}

async function trackOrder(ctx, a) {
  const tenantId = ctx.req.tenantId;
  const { tz, currency } = await companyOf(tenantId);
  const dp = currencyDecimals(currency);
  const ref = a.order.trim().replace(/^#/, '');
  const [o] = await query(
    `SELECT o.id, o.order_number, o.reference_id, o.tracking_token, o.status, o.recipient_area, o.cod_amount, o.delivery_fee, o.failure_reason,
            o.created_at, o.scheduled_at, o.delivered_at, d.full_name AS driver, z.name AS zone
       FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id LEFT JOIN zones z ON z.id = o.zone_id
      WHERE o.tenant_id = ? AND o.client_id = ? AND (o.order_number = ? OR o.tracking_token = ? OR o.reference_id = ?)
      ORDER BY o.id DESC LIMIT 1`, [tenantId, ctx.shipper.id, ref, ref, ref]);
  if (!o) return { ...head(tz, currency), found: false, message: `No order ${ref} among ${ctx.shipper.name}’s orders.` };
  const history = await query('SELECT status, created_at FROM order_status_logs WHERE order_id = ? ORDER BY id DESC LIMIT 12', [o.id]).catch(() => []);
  return {
    ...head(tz, currency), found: true, order: o.order_number, your_reference: o.reference_id || null, status: o.status,
    driver: o.driver || null, area: o.recipient_area || null, zone: o.zone || null, cash_to_collect: money(o.cod_amount, dp),
    delivery_fee: money(o.delivery_fee, dp), created: localOf(tz, o.created_at), planned: wallText(o.scheduled_at),
    delivered: localOf(tz, o.delivered_at), failure_reason: o.failure_reason || null, tracking_link: trackLink(o.tracking_token),
    status_changes: history.reverse().map((h) => ({ status: h.status, at: localOf(tz, h.created_at) })),
  };
}

/** Run one tool for the signed in person. Returns { result, isError, code } */
export async function runTool(ctx, name, args) {
  const tool = toolsFor(ctx).find((t) => t.name === name);
  if (!tool) return { result: { error: `There is no tool "${name}" for this account.` }, isError: true, code: 'UNKNOWN_TOOL' };
  let a;
  try { a = checkInput(tool, args); } catch (e) { return { result: { error: e.message }, isError: true, code: e.code || 'INVALID_INPUT' }; }
  try {
    let out;
    if (ctx.kind === 'shipper') {
      const run = { list_my_orders: listMyOrders, track_order: trackOrder, my_money: myMoney, create_order: createOrder, cancel_order: cancelOrder }[name];
      out = await run(ctx, a);
    }
    else if (name === 'list_orders') out = await listOrders(ctx, a);
    else if (name === 'create_order') out = await staffCreateOrder(ctx, a);
    else if (name === 'cancel_order') out = await staffCancelOrder(ctx, a);
    else if (name === 'assign_orders') out = await staffAssignOrders(ctx, a);
    else out = await runAiTool(ctx.req, name, a);
    const refused = !!(out && (out.no_access || out.error));
    return { result: out, isError: refused, code: out?.no_access ? 'NO_ACCESS' : out?.error ? String(out.code || 'TOOL_ERROR') : null };
  } catch (e) {
    if (e instanceof ToolInputError) return { result: { error: e.message }, isError: true, code: e.code };
    console.error(`[mcp] tool ${name}:`, e.message);
    return { result: { error: 'Traseallo could not read this just now. Try again in a minute.' }, isError: true, code: 'SERVER_ERROR' };
  }
}
