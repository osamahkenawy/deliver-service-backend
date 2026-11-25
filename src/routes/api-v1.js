/**
 * MODULE E.2 — External API (v1) Routes
 * 
 * API-key-authenticated endpoints for external integrations.
 * Prefix: /api/v1/
 * 
 * Mirrors a subset of internal routes but uses API key auth
 * instead of JWT + role-based access.
 */

import express from 'express';
import { query, execute } from '../lib/database.js';
import { requireApiPermission } from '../middleware/api-key-auth.js';
import { getFinancialConfig, computeOrderFinancials } from '../lib/financial.js';
import { priceDelivery, isFeeOmitted } from '../lib/pricing.js';
import { logAudit } from '../lib/audit.js';
import { ORDER_TYPES } from '../lib/order-types.js';
import { detectZone, refusedOutsideZones, OUTSIDE_ZONES_MESSAGE } from '../lib/zone-detect.js';
import { notifyWhatsAppForOrder } from '../lib/whatsapp.js';
import { notifyStatusChange } from '../lib/notify.js';
import { dispatchOrderWebhooks } from '../lib/webhook-dispatcher.js';
import { onOrderCancelled } from '../lib/order-lifecycle.js';
import { phoneProblem } from '../lib/validation.js';
import { orderLimitError, limitResponse } from '../lib/order-limits.js';
import { pickupColumnsReady, pickupPlace, pickupPlaceByCode, placeSender } from '../lib/warehouses.js';
import { assertTakingOrders, PauseError } from '../lib/merchant-pause.js';
import { holdIfOver, waitingHolds } from '../lib/merchant-credit.js';
import { ensureSignupColumns } from '../lib/merchant-signup.js';
import { ensureWhatsAppSchema } from '../lib/whatsapp-messages.js';
import { toMetaLang } from '../lib/whatsapp-langs.js';
import { payerForNewOrder, setOrderFeePayer } from '../lib/fee-payer.js';
import { createApiOrder } from '../lib/api-order.js';
import { ORDER_PAY_METHODS } from '../lib/payment-methods.js';
import { fillSenderFromShipper } from '../lib/shipper-keys.js';
import { proofsFor, proofOf } from '../lib/proof-of-delivery.js';

const router = express.Router();

// ── Helper: pick tenant-scoped rows ──────────────────────────
const tenantQ = (sql, params, req) => query(sql, [...params, req.tenantId]);

// This file limits a shipper's key to its own orders; the key check asks for this mark before it lets a shipper key in
export const SHIPPER_SCOPE = 1;

// One order at a time per shipper and reference_id, so two sends of the same order at once make one order (one backend
// process, as webhook-dispatcher.js assumes): the first makes it, the second gets DUPLICATE_REFERENCE
const REF_LOCKS = new Map();
async function oneAtATime(key, work) {
  const before = REF_LOCKS.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const tail = before.then(() => mine);
  REF_LOCKS.set(key, tail);
  await before;
  try { return await work(); } finally {
    release();
    if (REF_LOCKS.get(key) === tail) REF_LOCKS.delete(key);
  }
}

// A shipper's key (docs/shipper-api-2026-11-23) sees that shipper's orders only: ' AND o.client_id = ?' and its value
const shipperScope = (req, alias = 'o') => (req.apiClientId ? { sql: ` AND ${alias}.client_id = ?`, params: [req.apiClientId] } : { sql: '', params: [] });

// ════════════════════════════════════════════════════════════════
//  WHO AM I
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/me
 * The key's company, its shipper (a shipper key) and what it may do: the first call to try a new key.
 * Any valid key.
 */
router.get('/me', (req, res) => {
  return res.json({
    success: true,
    data: {
      company: req.tenantName || null,
      key: { name: req.apiKeyName, permissions: req.apiPermissions || [] },
      shipper: req.apiClient ? { id: req.apiClient.id, name: req.apiClient.name } : null,
      scope: req.apiClient ? 'shipper' : 'company',
    },
  });
});

// ════════════════════════════════════════════════════════════════
//  ORDERS
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/orders
 * List orders with pagination and optional filters.
 * Requires: orders:read
 */
router.get('/orders', requireApiPermission('orders:read'), async (req, res) => {
  try {
    // One value each (a filter sent twice is a list, which the query can't take: 400, not 500)
    for (const f of ['page', 'limit', 'status', 'from', 'to', 'tracking_token', 'reference_id']) {
      if (req.query[f] !== undefined && typeof req.query[f] !== 'string') {
        return res.status(400).json({ success: false, code: 'INVALID_FIELD', field: f, message: `${f} must be sent once, as one value` });
      }
    }
    const { status, from, to, tracking_token, reference_id } = req.query;
    // page and limit: whole numbers (a word was NaN and the query failed); limit 1 to 200
    const pg = Math.max(1, parseInt(req.query.page, 10) || 1);
    const lim = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (pg - 1) * lim;
    for (const [f, v] of [['from', from], ['to', to]]) {
      if (v && !/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(v.trim())) {
        return res.status(400).json({ success: false, code: 'INVALID_FIELD', field: f, message: `${f} must be a date like 2026-11-24 or 2026-11-24 18:00:00` });
      }
    }

    let where = 'o.tenant_id = ?';
    const params = [req.tenantId];

    if (status) { where += ' AND o.status = ?'; params.push(status); }
    if (from)   { where += ' AND o.created_at >= ?'; params.push(from.trim().replace('T', ' ')); }
    if (to)     { where += ' AND o.created_at <= ?'; params.push(to.trim().replace('T', ' ')); }
    if (tracking_token) { where += ' AND o.tracking_token = ?'; params.push(tracking_token); }
    if (reference_id) { where += ' AND o.reference_id = ?'; params.push(String(reference_id)); }
    const own = shipperScope(req);
    where += own.sql; params.push(...own.params);

    const [[{ total }]] = [await query(`SELECT COUNT(*) as total FROM orders o WHERE ${where}`, params)];

    const rows = await query(
      `SELECT o.id, o.order_number, o.reference_id, o.tracking_token, o.tracking_token AS barcode, o.status, o.order_type, o.category,
              o.sender_name, o.sender_phone, o.sender_address,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area, o.recipient_emirate,
              o.weight_kg, o.description, o.special_instructions,
              o.payment_method, o.cod_amount, o.delivery_fee, o.total_amount,
              o.scheduled_at, o.picked_up_at, o.delivered_at,
              o.created_at, o.updated_at
       FROM orders o
       WHERE ${where}
       ORDER BY o.created_at DESC
       LIMIT ? OFFSET ?`,
      [...params, lim, offset]
    );

    // Delivered orders carry their proof of delivery: where, when, photo and signature links (lib/proof-of-delivery.js)
    const proofs = await proofsFor(req.tenantId, rows).catch((e) => { console.error('[api/v1/orders GET] proof:', e.message); return new Map(); });
    return res.json({
      success: true,
      data: rows.map((r) => ({ ...r, proof_of_delivery: proofs.get(Number(r.id)) ?? null })),
      pagination: { page: pg, limit: lim, total, pages: Math.ceil(total / lim) },
    });
  } catch (err) {
    console.error('[api/v1/orders GET]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

/**
 * GET /api/v1/orders/:id
 * Get single order by ID or tracking_token.
 * Requires: orders:read
 */
router.get('/orders/:id', requireApiPermission('orders:read'), async (req, res) => {
  try {
    const identifier = req.params.id;
    // The numeric ID, the tracking token or the order number (VEL-20261116-4821)
    const isNumeric = /^\d+$/.test(identifier);
    const own = shipperScope(req);
    const [order] = await query(
      `SELECT o.*, c.company_name as client_company, c.full_name as client_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ? AND ${isNumeric ? 'o.id = ?' : '(o.tracking_token = ? OR o.order_number = ?)'}${own.sql}
       ORDER BY o.id DESC LIMIT 1`,
      [req.tenantId, identifier, ...(isNumeric ? [] : [identifier]), ...own.params]
    );

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Load status history
    const history = await query(
      'SELECT status, note, changed_by, created_at FROM order_status_logs WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );

    const held = await waitingHolds(req.tenantId, [order.id]).catch(() => new Map());
    const proof = await proofOf(req.tenantId, order).catch((e) => { console.error('[api/v1/orders/:id GET] proof:', e.message); return null; });
    return res.json({ success: true, data: { ...order, status_history: history, hold: held.size ? { waiting: true, reason: 'credit_limit' } : null, proof_of_delivery: proof } });
  } catch (err) {
    console.error('[api/v1/orders/:id GET]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

// Same values POST /api/orders accepts
const VALID_CATEGORIES  = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
const VALID_PAY_METHODS = ORDER_PAY_METHODS;

// Optional numeric order fields and their allowed range
const NUMERIC_FIELDS = {
  delivery_fee: [0, 99999999], discount: [0, 99999999], cod_amount: [0, 99999999], weight_kg: [0, 99999],
  recipient_lat: [-90, 90], recipient_lng: [-180, 180], sender_lat: [-90, 90], sender_lng: [-180, 180],
};

// Optional body value: undefined when left out or blank, NaN when not a number
const toNumber = (v) => isFeeOmitted(v) ? undefined
  : typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;

/**
 * POST /api/v1/orders
 * Create a new delivery order via API key.
 * delivery_fee is optional: left out (or blank) it is priced from the tenant's pricing rules;
 * a fee that is sent, including 0, is stored as is.
 * pickup_warehouse_id or pickup_warehouse_code: sent from one of the company's pickup places (the
 * sender address and pin come from it; not with client_id).
 * Requires: orders:write
 */
router.post('/orders', requireApiPermission('orders:write'), async (req, res) => {
  let body = req.body || {};
  // A shipper's key (docs/shipper-api-2026-11-23): the order is always that shipper's, picked up from them
  if (req.apiClientId) {
    const sent = body.client_id;
    if (sent !== undefined && sent !== null && sent !== '' && Number(sent) !== 0 && Number(sent) !== req.apiClientId) {
      return res.status(403).json({ success: false, code: 'KEY_FOR_ANOTHER_SHIPPER',
        message: 'This API key belongs to one shipper and makes their orders only. Leave client_id out' });
    }
    // The courier prices the shipper's orders (their price rules, the shipper's own prices and discount): a shipper's
    // system can't set its own fee (0 would be free delivery), discount or zone
    for (const field of ['delivery_fee', 'discount', 'zone_id', 'fee_payer']) {
      if (body[field] !== undefined && body[field] !== null && String(body[field]).trim() !== '') {
        return res.status(400).json({ success: false, code: 'SET_BY_COURIER', field,
          message: `${field} is set by the courier from your agreed prices. Leave it out` });
      }
    }
    for (const field of ['pickup_warehouse_id', 'pickup_warehouse_code']) {
      if (body[field] !== undefined && body[field] !== null && body[field] !== '') {
        return res.status(400).json({ success: false, code: 'PICKUP_PLACE_NOT_FOR_SHIPPER', field,
          message: `${field} is for the courier's own orders. Leave it out: the pickup is your address, or the sender_address you send` });
      }
    }
    // The same reference_id again (a retry after a timeout, or the same order sent twice at once) gives the order already
    // made, not a second one; the reference is stored trimmed, as it is compared
    const ref = body.reference_id === undefined || body.reference_id === null ? '' : String(body.reference_id).trim();
    body = fillSenderFromShipper({ ...body, client_id: req.apiClientId, ...(ref ? { reference_id: ref } : {}) }, req.apiClient);
    if (ref) {
      const r = await oneAtATime(`${req.tenantId}:${req.apiClientId}:${ref}`, async () => {
        const [dup] = await query(
          `SELECT id, order_number, tracking_token, status FROM orders
           WHERE tenant_id = ? AND client_id = ? AND reference_id = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`,
          [req.tenantId, req.apiClientId, ref]
        );
        if (dup) {
          return { status: 409, json: { success: false, code: 'DUPLICATE_REFERENCE',
            message: 'You already sent an order with this reference_id. Nothing new was made', data: dup } };
        }
        return createApiOrder({ tenantId: req.tenantId, body, ip: req.ip, apiKeyName: req.apiKeyName });
      }).catch((e) => { console.error('[api/v1/orders POST] reference check:', e.message); return { status: 500, json: { success: false, message: 'Failed to create order' } }; });
      return res.status(r.status).json(r.json);
    }
  }
  // The order itself is made in lib/api-order.js (moved there unchanged; store integrations use it too)
  const r = await createApiOrder({ tenantId: req.tenantId, body, ip: req.ip, apiKeyName: req.apiKeyName });
  return res.status(r.status).json(r.json);
});

/**
 * PATCH /api/v1/orders/:id/cancel
 * Cancel an order (only if status allows).
 * Requires: orders:write
 */
router.patch('/orders/:id/cancel', requireApiPermission('orders:write'), async (req, res) => {
  try {
    const own = shipperScope(req, 'orders');
    const [order] = await query(
      `SELECT id, status, driver_id FROM orders WHERE id = ? AND tenant_id = ?${own.sql}`,
      [req.params.id, req.tenantId, ...own.params]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const cancellable = ['pending', 'confirmed', 'processing'];
    if (!cancellable.includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot cancel order in '${order.status}' status. Cancellable statuses: ${cancellable.join(', ')}`,
      });
    }

    // The reason as text (a list or an object would break the log line)
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim().slice(0, 500) : null;
    const upd = await execute(
      `UPDATE orders SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW() WHERE id = ? AND status = ?`,
      [order.id, order.status]
    );
    if (!upd.affectedRows) return res.status(409).json({ success: false, message: 'The order changed meanwhile. Fetch it and try again.' });
    // Public tracking shows status-log notes, so the key name goes to the audit log
    await execute(
      `INSERT INTO order_status_logs (order_id, status, note, changed_by)
       VALUES (?, 'cancelled', ?, NULL)`,
      [order.id, reason || 'Cancelled via API']
    );
    // Packages cancelled and the unpaid invoice voided, as a cancel from the dashboard does; the
    // team's bell and the customer's message too
    await onOrderCancelled({ tenantId: req.tenantId, orderId: order.id, note: 'Cancelled via API', driverId: order.driver_id });
    notifyStatusChange({ orderId: order.id, status: 'cancelled', tenantId: req.tenantId });
    await logAudit({ tenantId: req.tenantId, userId: null, action: 'order.cancelled_via_api', entityType: 'order', entityId: order.id,
      newValue: { api_key: req.apiKeyName || null, reason }, ip: req.ip });
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'cancelled' });

    return res.json({ success: true, message: 'Order cancelled' });
  } catch (err) {
    console.error('[api/v1/orders/:id/cancel]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to cancel order' });
  }
});

// ════════════════════════════════════════════════════════════════
//  TRACKING
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/tracking/:token
 * Public-style tracking by token (but scoped to tenant via API key).
 * Requires: tracking:read
 */
router.get('/tracking/:token', requireApiPermission('tracking:read'), async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.id, o.tracking_token, o.tracking_token AS barcode, o.status, o.order_type,
              o.sender_name, o.sender_address,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area, o.recipient_emirate,
              o.payment_method, o.cod_amount, o.delivery_fee, o.total_amount,
              o.scheduled_at, o.picked_up_at, o.delivered_at,
              o.created_at
       FROM orders o
       WHERE o.tracking_token = ? AND o.tenant_id = ?${shipperScope(req).sql}`,
      [req.params.token, req.tenantId, ...shipperScope(req).params]
    );

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const history = await query(
      'SELECT status, note, changed_by, created_at FROM order_status_logs WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );

    const proof = await proofOf(req.tenantId, order).catch((e) => { console.error('[api/v1/tracking/:token] proof:', e.message); return null; });
    return res.json({ success: true, data: { ...order, status_history: history, proof_of_delivery: proof } });
  } catch (err) {
    console.error('[api/v1/tracking/:token]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch tracking' });
  }
});

// ════════════════════════════════════════════════════════════════
//  CLIENTS
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/clients
 * List merchant clients (for API integrations that need to reference client_id).
 * Requires: clients:read
 */
router.get('/clients', requireApiPermission('clients:read'), async (req, res) => {
  try {
    // approval: approved, or pending / declined for a sign up through the company link (release 1.8e, R9). A sign up
    // that never confirmed its email isn't listed (R4: it shows nowhere for the company)
    await ensureSignupColumns();
    const rows = await query(
      `SELECT id, company_name, full_name, email, phone, address_line1, area, city, emirate, is_active, approval, created_at
       FROM clients WHERE tenant_id = ? AND NOT (approval = 'pending' AND COALESCE(is_verified, 0) = 0) ORDER BY company_name ASC`,
      [req.tenantId]
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[api/v1/clients GET]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch clients' });
  }
});

// ════════════════════════════════════════════════════════════════
//  WEBHOOKS (list only — management still via JWT UI)
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/webhooks
 * List webhook endpoints registered for this tenant.
 * Requires: webhooks:manage
 */
router.get('/webhooks', requireApiPermission('webhooks:manage'), async (req, res) => {
  try {
    const rows = await query(
      'SELECT id, name, url, events, is_active, created_at FROM webhook_endpoints WHERE tenant_id = ? ORDER BY created_at DESC',
      [req.tenantId]
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch webhooks' });
  }
});

// ════════════════════════════════════════════════════════════════
//  API DOCUMENTATION ENDPOINT
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/docs
 * Returns machine-readable API documentation (no auth required on this endpoint).
 */
router.get('/docs', (req, res) => {
  const baseUrl = `${req.protocol}://${req.get('host')}/api/v1`;
  return res.json({
    success: true,
    version: 'v1',
    base_url: baseUrl,
    authentication: {
      methods: [
        { header: 'X-API-Key', format: 'td_XXXXXXXXXXXX' },
        { header: 'Authorization', format: 'Bearer td_XXXXXXXXXXXX' },
      ],
      note: 'Generate API keys in Dashboard → Integrations',
      shipper_keys: 'A key made for one shipper (Integrations › Connect a shipper) sees and makes that shipper\'s orders only: '
        + 'client_id comes from the key (another one gives 403 KEY_FOR_ANOTHER_SHIPPER), the sender name, phone, address and pin '
        + 'default to the shipper\'s own, pickup_warehouse_id / pickup_warehouse_code are refused (PICKUP_PLACE_NOT_FOR_SHIPPER), '
        + 'delivery_fee, discount, zone_id and fee_payer are refused (SET_BY_COURIER: the courier prices the order and keeps who pays), '
        + 'shipper keys start with tds_, '
        + 'a reference_id already used on one of their orders that is not cancelled gives 409 DUPLICATE_REFERENCE with that order, '
        + 'and it can read or read and write, never more.',
    },
    permissions: {
      read: ['orders:read', 'tracking:read'],
      write: ['orders:read', 'orders:write', 'tracking:read'],
      full: [
        'orders:read', 'orders:write', 'tracking:read', 'tracking:write',
        'clients:read', 'clients:write', 'drivers:read', 'webhooks:manage',
      ],
    },
    endpoints: [
      { method: 'GET',   path: '/me',                  description: 'Who the key belongs to: the company, the shipper of a shipper key, its permissions', permissions: [] },
      { method: 'GET',   path: '/orders',              description: 'List orders with pagination. Delivered orders carry proof_of_delivery (see proof_of_delivery below)', permissions: ['orders:read'],  params: 'page, limit, status, from, to, tracking_token, reference_id' },
      { method: 'GET',   path: '/orders/:id',           description: 'Get order by ID, tracking token or order number, with status_history and proof_of_delivery', permissions: ['orders:read'] },
      { method: 'POST',  path: '/orders',              description: 'Create a new delivery order',       permissions: ['orders:write'],
        body: 'recipient_name*, recipient_phone*, recipient_address*, recipient_area, recipient_emirate, recipient_lat, recipient_lng, client_id, zone_id, order_type, category, sender_name, sender_phone, sender_address, sender_lat, sender_lng, pickup_warehouse_id, pickup_warehouse_code, weight_kg, payment_method, cod_amount, delivery_fee, discount, description, special_instructions, scheduled_at, items[], packages[] or packages_count, notes, reference_id, recipient_language',
        values: { order_type: ORDER_TYPES, category: VALID_CATEGORIES, payment_method: VALID_PAY_METHODS },
        notes: 'delivery_fee is optional: omit it to price the order from your pricing rules. A delivery_fee you send, including 0, is used as is. '
          + 'The zone comes from zone_id, else from the recipient_lat / recipient_lng pin; per-km rules also need that pin (pickup: sender_lat / sender_lng, else the client\'s or your company location). '
          + 'The response includes pricing { source: rule | zone | none | provided, fee, breakdown, distance_missing, distance_estimated }; with source none the fee is set to 0. '
          + 'pickup_warehouse_id or pickup_warehouse_code sends the order from one of your pickup places (a warehouse marked as a place orders leave from, active, with a map pin): '
          + 'the sender address and the pickup pin come from it, sender_name defaults to your company name and sender_phone to the place phone, else your company phone. '
          + 'Not with client_id (PICKUP_PLACE_WITH_MERCHANT); a place that is not found gives PICKUP_PLACE_NOT_FOUND, a code two places share gives PICKUP_PLACE_AMBIGUOUS. '
          + 'A client_id that signed up through your merchant link and waits for your OK, or whose sign up you declined, gives 403 MERCHANT_NOT_APPROVED (with approval: pending or declined): OK them in Merchants first. '
          + 'A client_id whose new orders your company paused gives 403 ORDERS_PAUSED (with resume_on, the day they open again, or null). '
          + 'An order that takes the merchant over the credit limit your company set is made and waits for its OK: hold { waiting: true, reason: credit_limit } (null otherwise), also on GET /orders/:id. '
          + 'cod_amount is the cash the driver collects: only with payment_method cod (another method with cod_amount above 0 gives 400 COD_NOT_COD). '
          + 'scheduled_at: YYYY-MM-DD HH:MM:SS on your clock, or ISO 8601 with Z or an offset. '
          + 'Every order gets its packages (boxes): one when left out, or packages_count (1 to 100), or packages as a list of { description, weight_kg, category }; '
          + 'each package\'s barcode is the tracking_token followed by -1, -2 …, listed in the answer as packages. '
          + 'A field the order can\'t take gives 400 with code (MISSING_FIELDS, INVALID_FIELD, TOO_LONG, BAD_VALUE, PHONE_INVALID …) and field, the one to fix.' },
      { method: 'PATCH', path: '/orders/:id/cancel',   description: 'Cancel a pending order',            permissions: ['orders:write'], body: 'reason' },
      { method: 'GET',   path: '/tracking/:token',     description: 'Track order by tracking token',     permissions: ['tracking:read'] },
      { method: 'GET',   path: '/clients',             description: 'List merchant clients',              permissions: ['clients:read'],
        notes: 'Each client has approval: approved, pending (signed up through your merchant link and waits for your OK) or declined. Orders take approved clients only.' },
      { method: 'GET',   path: '/webhooks',            description: 'List webhook endpoints',             permissions: ['webhooks:manage'] },
      { method: 'GET',   path: '/docs',                description: 'This documentation endpoint',        permissions: [] },
    ],
    proof_of_delivery: {
      where: 'GET /orders, GET /orders/:id, GET /tracking/:token and every order webhook (order.delivered and after). null until the order is delivered.',
      fields: {
        delivered_at: 'When the order was delivered',
        location: '{ lat, lng, recorded_at }: where the driver was when they marked it delivered (the driver app\'s GPS); null when it was marked from the dashboard or the phone sent no position',
        photo_url: 'Full link to the main delivery photo, or null',
        signature_url: 'Full link to the recipient\'s signature, or null',
        photos: '[{ url, taken_at, lat, lng }]: every delivery photo the driver took, full links',
      },
      notes: 'The links open without a key. Payment receipts and pickup photos are never included. proof_of_delivery_url and signature_url on the order stay as stored paths.',
    },
    rate_limits: { window: '15 minutes', max_requests: 500 },
    errors: {
      400: 'Missing or invalid field (the message names it)',
      401: 'Missing or invalid API key',
      403: 'API key revoked, expired, or lacks required permission; KEY_FOR_ANOTHER_SHIPPER, SHIPPER_OFF, SHIPPER_GONE for shipper keys',
      409: 'DUPLICATE_REFERENCE: a shipper key sent a reference_id it already used',
      404: 'Resource not found',
      429: 'Rate limit exceeded',
    },
  });
});

export default router;
