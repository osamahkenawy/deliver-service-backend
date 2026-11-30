/**
 * Traseallo MCP, staff tools that act (docs/mcp-2026-11-27/PLAN.md MCP2; owner Nov 27 2026: "Yes, staff next").
 *
 * For admins and dispatchers whose role opens Orders, and only on orders inside their branches (as every dashboard order route):
 *  create_order   (orders.write)  a new order for a shipper (found by name) or the company itself, made by lib/api-order.js like an
 *                                 API order: the company's price rules set the fee; the same reference_id twice makes one order
 *  cancel_order   (orders.write)  through the dashboard's own changeOrderStatus (routes/orders.js): the same steps allowed, the
 *                                 same follow up (packages, invoice, driver, customer message, webhooks)
 *  assign_orders  (orders.assign) up to 50 orders to one driver (found by name) through the dashboard's own assignOrderDriver: the
 *                                 same checks (credit hold, closed orders, driving licence), invoice, AWB, notifications and webhooks
 * The two dashboard functions are loaded when called: if a routes/orders.js without them is ever live, these two tools answer
 * "not available" and everything else keeps working. Results never carry a customer's name, phone or address.
 */
import { query } from '../lib/database.js';
import { createApiOrder } from '../lib/api-order.js';
import { fillSenderFromShipper } from '../lib/shipper-keys.js';
import { ORDER_TYPES } from '../lib/order-types.js';
import { ORDER_PAY_METHODS } from '../lib/payment-methods.js';
import { logAudit } from '../lib/audit.js';
import { accessOf } from '../lib/pulse.js';
import { orderInScope } from '../lib/user-warehouses.js';
import { localDate } from '../lib/report-period.js';
import { companyOf, wall, wallText } from '../lib/ai-tools.js';
import { roundMoney, currencyDecimals } from '../lib/money.js';
import { config } from '../config.js';

const CATEGORIES = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
const VIA = 'ai_app';
const MAX_ASSIGN = 50;

const money = (v, dp) => (v == null ? null : roundMoney(v, dp));
const trackLink = (token) => (token ? `${String(config.frontendUrl || '').replace(/\/+$/, '')}/track/${token}` : null);
const utcMs = (v) => (v == null ? null : v instanceof Date ? v.getTime() : Date.parse(`${String(v).replace(' ', 'T').slice(0, 19)}Z`));
const localOf = (tz, v) => { const ms = utcMs(v); return ms == null || Number.isNaN(ms) ? null : wall(tz, ms); };
const head = (tz, currency, extra = {}) => ({ as_of: wall(tz, Date.now()), timezone: tz, currency, ...extra });
const words = (s) => String(s || '').replace(/_/g, ' ');
const NO_ORDERS = 'This person’s role can’t open Orders, so they can’t do this. An admin can change their role.';

export const STAFF_WRITE_TOOLS = [
  {
    name: 'create_order',
    title: 'Create an order',
    description: 'Make a new delivery order for one of the company’s shippers (by name) or for the company itself. The company’s price '
      + 'rules set the delivery fee. Send reference_id (the shipper’s own order number): the same reference again gives back the order '
      + 'already made instead of a second one. Answers the order number, status, fee, cash to collect and the tracking link.',
    inputSchema: {
      type: 'object',
      properties: {
        shipper: { type: 'string', maxLength: 120, description: 'The shipper’s business name (or its number). Leave out for the company’s own order.' },
        recipient_name: { type: 'string', maxLength: 255, description: 'The customer’s name.' },
        recipient_phone: { type: 'string', maxLength: 50, description: 'The customer’s mobile number, with the country code if from abroad.' },
        recipient_address: { type: 'string', maxLength: 1000, description: 'Where to deliver: street, building, flat, landmark.' },
        recipient_area: { type: 'string', maxLength: 100, description: 'The area or neighbourhood.' },
        recipient_emirate: { type: 'string', maxLength: 100, description: 'The emirate, governorate or city, when the company works in several.' },
        cod_amount: { type: 'number', minimum: 0, maximum: 99999999, description: 'Cash the driver collects from the customer. 0 or leave out when paid already.' },
        payment_method: { type: 'string', enum: ORDER_PAY_METHODS, description: 'How the customer pays. Default cod (cash on delivery).' },
        order_type: { type: 'string', enum: ORDER_TYPES, description: 'Delivery type. Default standard.' },
        category: { type: 'string', enum: CATEGORIES, description: 'What is inside. Default parcel.' },
        description: { type: 'string', maxLength: 2000, description: 'What the parcel is, for the driver and the label.' },
        special_instructions: { type: 'string', maxLength: 2000, description: 'Notes for the driver.' },
        scheduled_at: { type: 'string', maxLength: 40, description: 'When to deliver, on the company’s clock: 2026-11-28 14:00. Leave out for as soon as possible.' },
        reference_id: { type: 'string', maxLength: 255, description: 'The shipper’s own order number. Strongly advised: it stops a retry making two orders.' },
      },
      required: ['recipient_name', 'recipient_phone', 'recipient_address'],
      additionalProperties: false,
    },
    annotations: { title: 'Create an order', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, // destructive: a real order goes to the courier (directory checklist, Nov 29 2026)
  },
  {
    name: 'cancel_order',
    title: 'Cancel an order',
    description: 'Cancel one order of this company by order number, tracking code or the shipper’s reference, with the same rules as the '
      + 'dashboard (a delivered or returned order can’t be cancelled). The driver, packages, invoice and customer follow as from the dashboard.',
    inputSchema: {
      type: 'object',
      properties: {
        order: { type: 'string', maxLength: 255, description: 'The order number, tracking code or the shipper’s reference.' },
        reason: { type: 'string', maxLength: 500, description: 'Why, in a few words. It goes on the order’s timeline.' },
      },
      required: ['order'],
      additionalProperties: false,
    },
    annotations: { title: 'Cancel an order', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

export const STAFF_ASSIGN_TOOL = {
  name: 'assign_orders',
  title: 'Assign orders to a driver',
  description: `Give up to ${MAX_ASSIGN} orders to one driver (by name), for today or a day you name, with the same checks as Dispatch: `
    + 'a finished or held order, or a driver whose licence ended, is refused. The driver gets the usual notification. Answers each order’s result.',
  inputSchema: {
    type: 'object',
    properties: {
      orders: { type: 'array', items: { type: 'string', maxLength: 255 }, minItems: 1, maxItems: MAX_ASSIGN, description: 'Order numbers, tracking codes or references.' },
      driver: { type: 'string', maxLength: 120, description: 'The driver’s name (or number).' },
      day: { type: 'string', maxLength: 20, description: 'today, tomorrow or a date like 2026-11-28 on the company’s clock. Default today.' },
    },
    required: ['orders', 'driver'],
    additionalProperties: false,
  },
  annotations: { title: 'Assign orders to a driver', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, // destructive: it can replace a driver already set (owner, Nov 29 2026)
};

/** The dashboard's own order functions, or null when the live routes/orders.js does not export them */
async function dashboardOrders() {
  const m = await import('../routes/orders.js').catch((e) => { console.error('[mcp] routes/orders.js:', e.message); return {}; });
  return typeof m.changeOrderStatus === 'function' && typeof m.assignOrderDriver === 'function' ? m : null;
}
const NOT_AVAILABLE = { error: 'This action is not available just now. Do it from the Traseallo dashboard.', code: 'NOT_AVAILABLE' };

/** One of this company's orders by number, tracking code or reference, inside the person's branches */
async function findOrder(req, ref) {
  const r = String(ref || '').trim().replace(/^#/, '');
  if (!r) return null;
  const [o] = await query(
    `SELECT id, order_number, status, client_id FROM orders WHERE tenant_id = ? AND (order_number = ? OR tracking_token = ? OR reference_id = ?)
      ORDER BY id DESC LIMIT 1`, [req.tenantId, r, r, r]);
  if (!o || !(await orderInScope(req, o.id))) return null;
  return o;
}

/** A shipper (clients row) by number or name: exactly one, else a sentence that says why */
async function findShipper(tenantId, name) {
  const n = String(name).trim();
  if (/^\d+$/.test(n)) {
    const [c] = await query('SELECT * FROM clients WHERE id = ? AND tenant_id = ?', [Number(n), tenantId]);
    return c ? { shipper: c } : { error: `No shipper number ${n} in this company.` };
  }
  const like = `%${n.replace(/[%_\\]/g, (x) => `\\${x}`)}%`;
  const rows = await query('SELECT * FROM clients WHERE tenant_id = ? AND (company_name LIKE ? OR full_name LIKE ?) ORDER BY id LIMIT 6', [tenantId, like, like]);
  const exact = rows.filter((c) => [c.company_name, c.full_name].some((v) => String(v || '').trim().toLowerCase() === n.toLowerCase()));
  if (exact.length === 1) return { shipper: exact[0] };
  if (rows.length === 1) return { shipper: rows[0] };
  if (!rows.length) return { error: `No shipper named “${n}” in this company.` };
  return { error: `More than one shipper matches “${n}”: ${rows.slice(0, 5).map((c) => c.company_name || c.full_name).join(', ')}. Say which one.` };
}

async function findDriver(tenantId, name) {
  const n = String(name).trim();
  if (/^\d+$/.test(n)) {
    const [d] = await query('SELECT id, full_name, is_active FROM drivers WHERE id = ? AND tenant_id = ?', [Number(n), tenantId]);
    return d ? { driver: d } : { error: `No driver number ${n} in this company.` };
  }
  const like = `%${n.replace(/[%_\\]/g, (x) => `\\${x}`)}%`;
  const rows = await query('SELECT id, full_name, is_active FROM drivers WHERE tenant_id = ? AND full_name LIKE ? ORDER BY is_active DESC, id LIMIT 6', [tenantId, like]);
  const exact = rows.filter((d) => String(d.full_name || '').trim().toLowerCase() === n.toLowerCase());
  const active = rows.filter((d) => d.is_active);
  if (exact.length === 1) return { driver: exact[0] };
  if (rows.length === 1) return { driver: rows[0] };
  if (active.length === 1 && rows.length > 1) return { driver: active[0] };
  if (!rows.length) return { error: `No driver named “${n}” in this company.` };
  return { error: `More than one driver matches “${n}”: ${rows.slice(0, 5).map((d) => d.full_name).join(', ')}. Say which one.` };
}

/* ── create_order ─────────────────────────────────────────────────────── */
const LOCKS = new Map();
async function oneAtATime(key, work) {
  const before = LOCKS.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const tail = before.then(() => mine);
  LOCKS.set(key, tail);
  await before;
  try { return await work(); } finally { release(); if (LOCKS.get(key) === tail) LOCKS.delete(key); }
}
const madeOrder = (tz, dp, o, extra = {}) => ({
  order: o.order_number, reference: o.reference_id || null, status: o.status,
  delivery_fee: money(o.delivery_fee, dp), cash_to_collect: money(o.cod_amount, dp),
  planned: wallText(o.scheduled_at), created_at: localOf(tz, o.created_at), tracking_link: trackLink(o.tracking_token), ...extra,
});
const ORDER_COLS = 'id, order_number, reference_id, tracking_token, status, delivery_fee, cod_amount, scheduled_at, created_at';

export async function staffCreateOrder(ctx, a) {
  const { req } = ctx;
  const tenantId = req.tenantId;
  const { tz, currency } = await companyOf(tenantId);
  const dp = currencyDecimals(currency);
  if (!(await accessOf(req)).orders) return { ...head(tz, currency), no_access: true, message: NO_ORDERS };
  let shipper = null;
  if (a.shipper != null && String(a.shipper).trim()) {
    const f = await findShipper(tenantId, a.shipper);
    if (f.error) return { error: f.error, code: 'SHIPPER_NOT_FOUND' };
    shipper = f.shipper;
    if (!shipper.is_active) return { error: `${shipper.company_name || shipper.full_name} is switched off, so it can’t get new orders.`, code: 'SHIPPER_OFF' };
  }
  const { shipper: _s, ...fields } = a;
  const ref = fields.reference_id == null ? '' : String(fields.reference_id).trim();
  let body = { ...fields, ...(ref ? { reference_id: ref } : { reference_id: undefined }) };
  if (shipper) body = fillSenderFromShipper({ ...body, client_id: shipper.id }, shipper);
  const who = shipper ? (shipper.company_name || shipper.full_name) : null;
  const make = async () => {
    if (ref) {
      const [dup] = await query(
        `SELECT ${ORDER_COLS} FROM orders WHERE tenant_id = ? AND client_id <=> ? AND reference_id = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`,
        [tenantId, shipper ? shipper.id : null, ref]);
      if (dup) {
        return { ...head(tz, currency), created: false, already_made: true, shipper: who,
          message: `An order with reference ${ref} was made already, so nothing new was made.`, ...madeOrder(tz, dp, dup) };
      }
    }
    const r = await createApiOrder({
      tenantId, body, ip: null, apiKeyName: `${ctx.grant.app_name || 'AI app'} (AI app, ${req.user.full_name || req.user.username})`, via: VIA,
      statusNote: 'Order created from an AI app', auditAction: 'order.created_via_ai_app',
      source: { app: ctx.grant.app_name || null, grant: ctx.grant.id, user_id: req.user.id },
    });
    if (r.status >= 400 || !r.json?.success) {
      const j = r.json || {};
      return { error: j.message || 'The order could not be made.', code: j.code || null, field: j.field || undefined };
    }
    const d = r.json.data || {};
    const [o] = await query(`SELECT ${ORDER_COLS} FROM orders WHERE id = ? AND tenant_id = ?`, [d.id, tenantId]);
    return {
      ...head(tz, currency), created: true, shipper: who,
      ...madeOrder(tz, dp, o || { order_number: d.order_number, tracking_token: d.tracking_token, status: d.status }),
      waits_for_ok: d.hold?.waiting ? 'It waits for an OK: it takes the shipper over its credit limit (Orders › Waiting for OK).' : undefined,
    };
  };
  try {
    return ref ? await oneAtATime(`${tenantId}:${shipper ? shipper.id : 0}:${ref}`, make) : await make();
  } catch (e) {
    console.error('[mcp] staff create_order:', e.message);
    return { error: 'The order could not be made just now. Try again in a minute.' };
  }
}

/* ── cancel_order ─────────────────────────────────────────────────────── */
export async function staffCancelOrder(ctx, a) {
  const { req } = ctx;
  const { tz, currency } = await companyOf(req.tenantId);
  if (!(await accessOf(req)).orders) return { ...head(tz, currency), no_access: true, message: NO_ORDERS };
  const o = await findOrder(req, a.order);
  if (!o) return { ...head(tz, currency), cancelled: false, error: `No order ${String(a.order).trim()} in this company.` };
  if (o.status === 'cancelled') return { ...head(tz, currency), cancelled: true, order: o.order_number, message: `${o.order_number} was cancelled already.` };
  const m = await dashboardOrders();
  if (!m) return NOT_AVAILABLE;
  const reason = typeof a.reason === 'string' && a.reason.trim() ? a.reason.trim().slice(0, 500) : null;
  const r = await m.changeOrderStatus({ tenantId: req.tenantId, user: req.user }, o.id, { status: 'cancelled', note: reason || 'Cancelled from an AI app' });
  if (r.status !== 200 || r.body?.success === false) {
    return { ...head(tz, currency), cancelled: false, order: o.order_number, status: o.status,
      error: `${o.order_number} can’t be cancelled: ${r.body?.message || 'the dashboard refused it'}.`, code: r.body?.code || null };
  }
  await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'order.cancelled_via_ai_app', entityType: 'order', entityId: o.id,
    newValue: { app: ctx.grant.app_name || null, grant: ctx.grant.id, reason, was: o.status } }).catch(() => {});
  return { ...head(tz, currency), cancelled: true, order: o.order_number, was: o.status, reason: reason || undefined };
}

/* ── assign_orders ────────────────────────────────────────────────────── */
function dayOf(tz, v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s || s === 'today') return null; // planDay: today where the company is
  if (s === 'tomorrow') {
    const d = localDate(tz, Date.now()); // m is 0 based
    return new Date(Date.UTC(d.y, d.m, d.d + 1)).toISOString().slice(0, 10);
  }
  return String(v).trim();
}

export async function staffAssignOrders(ctx, a) {
  const { req } = ctx;
  const tenantId = req.tenantId;
  const { tz, currency } = await companyOf(tenantId);
  if (!(await accessOf(req)).orders) return { ...head(tz, currency), no_access: true, message: NO_ORDERS };
  const f = await findDriver(tenantId, a.driver);
  if (f.error) return { error: f.error, code: 'DRIVER_NOT_FOUND' };
  const driver = f.driver;
  if (!driver.is_active) return { error: `${driver.full_name} is switched off, so they can’t get orders.`, code: 'DRIVER_OFF' };
  const m = await dashboardOrders();
  if (!m) return NOT_AVAILABLE;
  const day = dayOf(tz, a.day);
  const refs = [...new Set(a.orders.map((x) => String(x).trim().replace(/^#/, '')).filter(Boolean))];
  const results = [];
  for (const ref of refs) {
    const o = await findOrder(req, ref);
    if (!o) { results.push({ order: ref, assigned: false, why: 'No such order in this company' }); continue; }
    let r;
    try {
      r = await m.assignOrderDriver({ tenantId, user: req.user }, o.id, { driver_id: driver.id, ...(day ? { delivery_date: day } : {}) });
    } catch (e) {
      console.error('[mcp] assign_orders:', e.message);
      r = { status: 500, body: { message: 'Something went wrong with this order' } };
    }
    const ok = r.status === 200 && r.body?.success !== false;
    results.push(ok
      ? { order: o.order_number, assigned: true, status: words(r.body.status), day: r.body.delivery_date || undefined, waits_for_pickup: r.body.waits_for_pickup || undefined }
      : { order: o.order_number, assigned: false, why: r.body?.message || 'Refused', code: r.body?.code || undefined });
  }
  const done = results.filter((x) => x.assigned).length;
  if (done) {
    await logAudit({ tenantId, userId: req.user.id, action: 'orders.assigned_via_ai_app', entityType: 'driver', entityId: driver.id,
      newValue: { app: ctx.grant.app_name || null, grant: ctx.grant.id, orders: results.filter((x) => x.assigned).map((x) => x.order), day } }).catch(() => {});
  }
  const out = { ...head(tz, currency), driver: driver.full_name, assigned: done, not_assigned: results.length - done, results };
  if (!done) return { ...out, error: `None of the orders went to ${driver.full_name}: ${results.map((x) => `${x.order} (${x.why})`).join('; ')}.` };
  return out;
}
