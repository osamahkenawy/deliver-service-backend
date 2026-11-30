/**
 * Traseallo MCP, shop tools that act (docs/mcp-2026-11-27/PLAN.md MCP2, shops first; owner Nov 27 2026: "Yes, start").
 *
 * A shop (My shop account) connected Claude to its courier. Besides list_my_orders and track_order (tools.js) it can:
 *  my_money      what the courier holds for the shop and when it was last paid (read only, the My shop Money numbers)
 *  create_order  a new order with the courier, made by lib/api-order.js exactly as a shop's API key makes one: the courier
 *                prices it (no fee, discount, zone or fee payer from the shop), the pickup is the shop's own address,
 *                and the same reference_id twice makes one order
 *  cancel_order  one of the shop's orders not picked up yet, as PATCH /api/v1/orders/:id/cancel does
 * The two that act need the orders.write scope (the "Create and cancel orders" line the person left on when they allowed it).
 * Results never carry the customer's name, phone or address, even of the order just made (MD3).
 */
import { query, execute } from '../lib/database.js';
import { createApiOrder } from '../lib/api-order.js';
import { fillSenderFromShipper } from '../lib/shipper-keys.js';
import { ORDER_TYPES } from '../lib/order-types.js';
import { ORDER_PAY_METHODS } from '../lib/payment-methods.js';
import { merchantBalances, listPayouts } from '../lib/merchant-payouts.js';
import { onOrderCancelled } from '../lib/order-lifecycle.js';
import { notifyStatusChange } from '../lib/notify.js';
import { dispatchOrderWebhooks } from '../lib/webhook-dispatcher.js';
import { logAudit } from '../lib/audit.js';
import { companyOf, wall, wallText } from '../lib/ai-tools.js';
import { roundMoney, currencyDecimals } from '../lib/money.js';
import { config } from '../config.js';

const CATEGORIES = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
// Statuses a shop's order can still be cancelled in: the API's own list (routes/api-v1.js)
export const CANCELLABLE = ['pending', 'confirmed', 'processing'];
const VIA = 'ai_app';

const money = (v, dp) => (v == null ? null : roundMoney(v, dp));
const trackLink = (token) => (token ? `${String(config.frontendUrl || '').replace(/\/+$/, '')}/track/${token}` : null);
const utcMs = (v) => (v == null ? null : v instanceof Date ? v.getTime() : Date.parse(`${String(v).replace(' ', 'T').slice(0, 19)}Z`));
const localOf = (tz, v) => { const ms = utcMs(v); return ms == null || Number.isNaN(ms) ? null : wall(tz, ms); };
const head = (tz, currency, extra = {}) => ({ as_of: wall(tz, Date.now()), timezone: tz, currency, ...extra });

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const SHOP_MONEY_TOOL = {
  name: 'my_money',
  title: 'My money',
  description: 'What the courier owes this shop now: cash collected from its customers, delivery fees taken off, what is due to the shop, '
    + 'cash still with drivers, cash on orders not delivered yet, and the last payout. Read only.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { title: 'My money', ...READ },
};

export const SHOP_WRITE_TOOLS = [
  {
    name: 'create_order',
    title: 'Create an order',
    description: 'Make a new delivery order for this shop with its courier. The courier sets the delivery fee from the shop’s agreed prices, '
      + 'and the pickup is the shop’s own address. Send reference_id (the shop’s own order number): the same reference again gives back '
      + 'the order already made instead of a second one. Answers the order number, status, fee, cash to collect and the tracking link.',
    inputSchema: {
      type: 'object',
      properties: {
        recipient_name: { type: 'string', maxLength: 255, description: 'The customer’s name.' },
        recipient_phone: { type: 'string', maxLength: 50, description: 'The customer’s mobile number, with the country code if from abroad.' },
        recipient_address: { type: 'string', maxLength: 1000, description: 'Where to deliver: street, building, flat, landmark.' },
        recipient_area: { type: 'string', maxLength: 100, description: 'The area or neighbourhood, for example Al Barsha.' },
        recipient_emirate: { type: 'string', maxLength: 100, description: 'The emirate, governorate or city, when the courier works in several.' },
        cod_amount: { type: 'number', minimum: 0, maximum: 99999999, description: 'Cash the driver collects from the customer. 0 or leave out when it is paid already.' },
        payment_method: { type: 'string', enum: ORDER_PAY_METHODS, description: 'How the customer pays. Default cod (cash on delivery).' },
        order_type: { type: 'string', enum: ORDER_TYPES, description: 'Delivery type. Default standard.' },
        category: { type: 'string', enum: CATEGORIES, description: 'What is inside. Default parcel.' },
        description: { type: 'string', maxLength: 2000, description: 'What the parcel is, for the driver and the label.' },
        special_instructions: { type: 'string', maxLength: 2000, description: 'Notes for the driver, for example call before coming.' },
        scheduled_at: { type: 'string', maxLength: 40, description: 'When to deliver, on the company’s clock: 2026-11-28 14:00. Leave out for as soon as possible.' },
        reference_id: { type: 'string', maxLength: 255, description: 'The shop’s own order number. Strongly advised: it stops a retry making two orders.' },
      },
      required: ['recipient_name', 'recipient_phone', 'recipient_address'],
      additionalProperties: false,
    },
    annotations: { title: 'Create an order', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, // destructive: a real order goes to the courier (directory checklist, Nov 29 2026)
  },
  {
    name: 'cancel_order',
    title: 'Cancel an order',
    description: `Cancel one of this shop’s orders by order number, tracking code or the shop’s own reference. Only orders the courier `
      + `has not picked up yet (${CANCELLABLE.join(', ')}) can be cancelled; after that the shop asks the courier.`,
    inputSchema: {
      type: 'object',
      properties: {
        order: { type: 'string', maxLength: 255, description: 'The order number, tracking code or the shop’s reference.' },
        reason: { type: 'string', maxLength: 500, description: 'Why, in a few words. The customer’s tracking page can show it.' },
      },
      required: ['order'],
      additionalProperties: false,
    },
    annotations: { title: 'Cancel an order', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

/* ── my_money ─────────────────────────────────────────────────────────── */
export async function myMoney(ctx) {
  const tenantId = ctx.req.tenantId;
  const shopId = ctx.shipper.id;
  const { tz, currency } = await companyOf(tenantId);
  const dp = currencyDecimals(currency);
  const [b] = await merchantBalances(tenantId, shopId);
  const [last] = await listPayouts(tenantId, { clientId: shopId, limit: 1, live: true }).catch(() => []);
  const [pending] = await query(
    `SELECT COALESCE(SUM(cod_amount), 0) AS cod, COUNT(*) AS n FROM orders
      WHERE tenant_id = ? AND client_id = ? AND payment_method = 'cod' AND cod_amount > 0
        AND status NOT IN ('delivered','cancelled','failed','returned','rejected')`, [tenantId, shopId]);
  const feesOutstanding = Math.max(0, roundMoney((Number(b?.fees_due) || 0) - (Number(b?.cod_received) || 0), dp));
  return {
    ...head(tz, currency, { shop: ctx.shipper.name, courier: ctx.company, page: '/shop/wallet' }),
    due_to_you: money(b?.payable || 0, dp),
    cash_collected_by_courier: money(b?.cod_received || 0, dp),
    delivery_fees_to_take_off: money(b?.fees_settled || 0, dp),
    fees_the_cash_does_not_cover: feesOutstanding || undefined,
    refunds_to_take_off: b?.refunds_applied ? money(b.refunds_applied, dp) : undefined,
    opening_balance_still_owed_by_you: b?.opening_owed ? money(b.opening_owed, dp) : undefined,
    // Nov 28 2026: what the shop owes the courier now, an advance paid to it still owed, its own advance credit left
    you_owe_the_courier: b?.owes ? money(b.owes, dp) : undefined,
    advance_still_owed_by_you: b?.advance_owed ? money(b.advance_owed, dp) : undefined,
    your_advance_credit_left: b?.credit_left ? money(b.credit_left, dp) : undefined,
    cash_with_drivers: money(b?.cod_with_drivers || 0, dp),
    cash_on_orders_not_delivered: { amount: money(pending?.cod || 0, dp), orders: Number(pending?.n) || 0 },
    last_payout: last ? {
      amount: money(last.amount, dp), date: localOf(tz, last.created_at), method: last.method || null,
      orders: Number(last.order_count) || 0, part_payment: !!last.part || undefined, advance: !!last.advance || undefined,
    } : null,
    note: 'Amounts come from the courier’s books. Payouts are made by the courier; nothing here moves money.',
  };
}

/* ── create_order ─────────────────────────────────────────────────────── */
// One order at a time per shop and reference, so two calls with the same reference at once make one order (one backend
// process, as REF_LOCKS in routes/api-v1.js)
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
  order: o.order_number, your_reference: o.reference_id || null, status: o.status,
  delivery_fee: money(o.delivery_fee, dp), cash_to_collect: money(o.cod_amount, dp),
  planned: wallText(o.scheduled_at), created_at: localOf(tz, o.created_at), tracking_link: trackLink(o.tracking_token), ...extra,
});

export async function createOrder(ctx, a) {
  const tenantId = ctx.req.tenantId;
  const shopId = ctx.shipper.id;
  const { tz, currency } = await companyOf(tenantId);
  const dp = currencyDecimals(currency);
  const [shop] = await query(
    'SELECT id, company_name, full_name, phone, address_line1, area, city, latitude, longitude FROM clients WHERE id = ? AND tenant_id = ?',
    [shopId, tenantId]);
  if (!shop) return { error: 'This shop is no longer with this courier.' };
  const ref = a.reference_id == null ? '' : String(a.reference_id).trim();
  const body = fillSenderFromShipper({ ...a, client_id: shopId, ...(ref ? { reference_id: ref } : { reference_id: undefined }) }, shop);
  const make = async () => {
    if (ref) {
      const [dup] = await query(
        `SELECT order_number, reference_id, tracking_token, status, delivery_fee, cod_amount, scheduled_at, created_at FROM orders
          WHERE tenant_id = ? AND client_id = ? AND reference_id = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`,
        [tenantId, shopId, ref]);
      if (dup) {
        return { ...head(tz, currency), created: false, already_made: true,
          message: `An order with reference ${ref} was made already, so nothing new was made.`, ...madeOrder(tz, dp, dup) };
      }
    }
    const r = await createApiOrder({
      tenantId, body, ip: null, apiKeyName: `${ctx.grant.app_name || 'AI app'} (AI app)`, via: VIA,
      statusNote: 'Order created from an AI app', auditAction: 'order.created_via_ai_app',
      source: { app: ctx.grant.app_name || null, grant: ctx.grant.id, user_id: ctx.req.user.id },
    });
    if (r.status >= 400 || !r.json?.success) {
      const j = r.json || {};
      return { error: j.message || 'The order could not be made.', code: j.code || null, field: j.field || undefined };
    }
    const d = r.json.data || {};
    const [o] = await query(
      'SELECT order_number, reference_id, tracking_token, status, delivery_fee, cod_amount, scheduled_at, created_at FROM orders WHERE id = ? AND tenant_id = ?',
      [d.id, tenantId]);
    return {
      ...head(tz, currency), created: true,
      ...madeOrder(tz, dp, o || { order_number: d.order_number, tracking_token: d.tracking_token, status: d.status }),
      waits_for_courier_ok: d.hold?.waiting ? 'It waits for the courier’s OK: it takes the shop over its credit limit.' : undefined,
      packages: Array.isArray(d.packages) ? d.packages.length : undefined,
    };
  };
  try {
    return ref ? await oneAtATime(`${tenantId}:${shopId}:${ref}`, make) : await make();
  } catch (e) {
    console.error('[mcp] create_order:', e.message);
    return { error: 'The order could not be made just now. Try again in a minute.' };
  }
}

/* ── cancel_order ─────────────────────────────────────────────────────── */
export async function cancelOrder(ctx, a) {
  const tenantId = ctx.req.tenantId;
  const shopId = ctx.shipper.id;
  const { tz, currency } = await companyOf(tenantId);
  const ref = a.order.trim().replace(/^#/, '');
  const [o] = await query(
    `SELECT id, order_number, status, driver_id FROM orders
      WHERE tenant_id = ? AND client_id = ? AND (order_number = ? OR tracking_token = ? OR reference_id = ?)
      ORDER BY id DESC LIMIT 1`, [tenantId, shopId, ref, ref, ref]);
  if (!o) return { ...head(tz, currency), cancelled: false, error: `No order ${ref} among ${ctx.shipper.name}’s orders.` };
  if (o.status === 'cancelled') return { ...head(tz, currency), cancelled: true, order: o.order_number, message: `${o.order_number} was cancelled already.` };
  if (!CANCELLABLE.includes(o.status)) {
    return { ...head(tz, currency), cancelled: false, order: o.order_number, status: o.status,
      error: `${o.order_number} is ${o.status.replace(/_/g, ' ')}, so it can’t be cancelled here any more. Ask ${ctx.company} to stop it.` };
  }
  const reason = typeof a.reason === 'string' && a.reason.trim() ? a.reason.trim().slice(0, 500) : null;
  const upd = await execute(
    "UPDATE orders SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW() WHERE id = ? AND tenant_id = ? AND status = ?",
    [o.id, tenantId, o.status]);
  if (!upd.affectedRows) return { ...head(tz, currency), cancelled: false, order: o.order_number, error: 'The order changed just now. Check it and try again.' };
  // Public tracking shows status log notes, so the app's name goes to the audit log, not here
  await execute("INSERT INTO order_status_logs (order_id, status, note, changed_by) VALUES (?, 'cancelled', ?, ?)",
    [o.id, reason || 'Cancelled by the shop', ctx.req.user.id]).catch((e) => console.error('[mcp] cancel log:', e.message));
  await onOrderCancelled({ tenantId, orderId: o.id, userId: ctx.req.user.id, note: 'Cancelled by the shop from an AI app', driverId: o.driver_id })
    .catch((e) => console.error('[mcp] cancel follow up:', e.message));
  notifyStatusChange({ orderId: o.id, status: 'cancelled', tenantId, changedBy: ctx.req.user.id });
  await logAudit({ tenantId, userId: ctx.req.user.id, action: 'order.cancelled_via_ai_app', entityType: 'order', entityId: o.id,
    newValue: { app: ctx.grant.app_name || null, grant: ctx.grant.id, reason } }).catch(() => {});
  dispatchOrderWebhooks({ tenantId, orderId: o.id, status: 'cancelled' });
  return { ...head(tz, currency), cancelled: true, order: o.order_number, was: o.status, reason: reason || undefined };
}
