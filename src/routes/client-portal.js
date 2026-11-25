/**
 * Client Portal — Merchant Order & Data Routes
 * 
 * All endpoints scoped to the authenticated client. Uses tenant middleware +
 * `requireRole('client')` via the mounting in index.js, then this router adds
 * its own client-ID scoping from `req.user → clients.user_id`.
 * 
 * Sections:
 *   ── Orders (C.2)         — CRUD, label, tracking
 *   ── Pre-print & Import (C.3) — barcode pre-generation, CSV bulk import
 *   ── Dashboard Stats (C.4)     — KPI cards
 *   ── Financial (C.5)           — invoices, wallet, COD summary
 *   ── Profile                   — update merchant profile, saved addresses
 */

import express from 'express';
import crypto from 'crypto';
import multer from 'multer';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { getFinancialConfig, computeOrderFinancials } from '../lib/financial.js';
import { validatePhoneDigits, phoneProblem } from '../lib/validation.js';
import { priceDelivery, batchPriceDelivery } from '../lib/pricing.js';
import { merchantDiscount, discountAmount } from '../lib/merchant-discount.js';
import { logAudit } from '../lib/audit.js';
import { normalizeOrderType } from '../lib/order-types.js';
import { generatePublicToken, markOverdueInvoices, applyFailedDeliveryBilling } from './invoices.js';
import { merchantBalances, listPayouts } from '../lib/merchant-payouts.js';
import { merchantStatement, statementCsv, statementStem, StatementError } from '../lib/merchant-statement.js';
import { disposition } from '../lib/download-name.js';
import { buildMerchantStatementPdf } from '../lib/merchant-statement-pdf.js';
import { refusedOutsideZones, OUTSIDE_ZONES_MESSAGE } from '../lib/zone-detect.js';
import { dispatchOrderWebhooks } from '../lib/webhook-dispatcher.js';
import { uniqueOrderNumber } from '../lib/tenant-time.js';
import { onOrderCancelled } from '../lib/order-lifecycle.js';
import { orderLimits, orderLimitError, limitResponse } from '../lib/order-limits.js';
import { getUsageStats } from '../middleware/plan-gate.js';
import { notifyWhatsAppForOrder } from '../lib/whatsapp.js';
import { notifyStatusChange } from '../lib/notify.js';
import { FORMAT_KEYS, labelFormatFromRequest } from '../lib/shipping-labels.js';
import { ensurePeriodInvoiceSchema, portalPeriodRows, periodInvoice, docWords, invoiceDocParts } from '../lib/period-invoices.js';
import { buildPeriodInvoicePdf } from '../lib/period-invoice-pdf.js';
import { assertTakingOrders, portalPause, PauseError } from '../lib/merchant-pause.js';
import { holdIfOver, waitingHolds } from '../lib/merchant-credit.js';
import { tryStates, merchantRules } from '../lib/delivery-tries.js';
import { ensureSignupColumns, companyContact, notApprovedReply } from '../lib/merchant-signup.js';
import { ensureFeePayerSchema, merchantFeePayer, setOrderFeePayer } from '../lib/fee-payer.js';
import { ORDER_PAY_METHODS } from '../lib/payment-methods.js';

// The courier's plan has a monthly order cap; merchant orders count toward it like the
// courier's own (POST /api/orders checks the same). Merchants can't upgrade, so they're told
// to contact their delivery company instead of being shown an upgrade prompt.
const ORDER_LIMIT_MSG = 'Your delivery company has reached its monthly order limit, so new orders can’t be created right now. Please contact them.';
async function monthlyOrderRoom(req) {
  if (!req.subscription || req.subscription.bypass) return Infinity;
  const usage = await getUsageStats(req.tenantId);
  const maxOrders = req.subscription.limits?.max_orders_per_month || 1000;
  return Math.max(0, maxOrders - (usage.orders_this_month || 0));
}

// At most this many packages in one order (same cap as a bulk-import row)
const MAX_PACKAGES_PER_ORDER = 100;

// Columns a merchant never gets back: login secrets and the courier's own notes/terms
const PRIVATE_CLIENT_FIELDS = [
  'password_hash', 'reset_token', 'reset_token_expires', 'verification_token', 'verification_expires',
  'notes', 'credit_limit', 'custom_delivery_fee',
  // Pause new orders (release 1.8d-b1): the merchant sees that it is paused and until when, not the team's reason
  'paused_reason', 'paused_by', 'paused_at',
  // Their sign up (release 1.8e): the merchant sees where it stands, not who decided, when, or the team's reason
  'approval_by', 'approval_at', 'decline_reason',
  // Their delivery promise (release 1.8f-d, R21): the team's yardstick for on time, not shown in their portal
  'promise',
];
// New orders refused while the courier paused them (release 1.8d-b1, D126), or while their sign up waits for the OK
// or was declined (release 1.8e, R8: MERCHANT_PENDING and MERCHANT_DECLINED, with the company's name and phone)
const pausedReply = (res, err) => res.status(err.status).json({ success: false, code: err.code, message: err.message, company: err.company ?? null, phone: err.phone ?? null, resume_on: err.resume_on ?? null, ...(err.approval ? { approval: err.approval } : {}) });

// What a sign up may do while it waits for the company's OK (release 1.8e, R7): fill in its details and add pickup
// addresses. Everything else (orders, upload, prices, barcodes, invoices, statement, wallet, and any route added
// later) is closed, so nothing reaches prices, orders or the company's numbers. Same matching as Express routing.
const OPEN_WHILE_WAITING = [
  { path: /^\/profile\/?$/i, methods: ['GET', 'PUT'] },
  { path: /^\/saved-addresses(?:\/[^/]+)?\/?$/i, methods: ['GET', 'POST', 'PUT', 'DELETE'] },
];
const openWhileWaiting = (req) => OPEN_WHILE_WAITING.some(o => o.methods.includes(req.method) && o.path.test(req.path));
// A waiting sign up keeps a short address book: the open door is no free storage
const WAITING_MAX_ADDRESSES = 30;

function merchantSafe(client) {
  if (!client) return client;
  const clean = { ...client };
  for (const f of PRIVATE_CLIENT_FIELDS) delete clean[f];
  return clean;
}

const router = express.Router();
router.use(authMiddleware);

// Multer for CSV upload
const BULK_MAX_FILE_MB = 5;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: BULK_MAX_FILE_MB * 1024 * 1024 } });

// upload.single() wrapped so an oversized / malformed upload gives a readable 400 instead of
// falling through to the global 500 handler.
const bulkUpload = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (!err) return next();
  const message = err.code === 'LIMIT_FILE_SIZE'
    ? `File is too large (max ${BULK_MAX_FILE_MB} MB). Split it and import it in parts.`
    : 'Could not read the uploaded file. Upload a single CSV file in the "file" field.';
  return res.status(400).json({ success: false, code: err.code || 'UPLOAD_ERROR', message });
});

/* ──────────────────────────────────────────────────────────────
 * Helper — resolve the client record for the authenticated user
 * ────────────────────────────────────────────────────────────── */
async function getClientForUser(userId, tenantId) {
  // A login two merchant rows share (an old invite could link one twice) reads the approved row first (release 1.8e),
  // so declining one sign up never locks the other merchant out
  const [client] = await query(
    "SELECT * FROM clients WHERE user_id = ? AND tenant_id = ? ORDER BY (approval = 'approved') DESC, id ASC LIMIT 1",
    [userId, tenantId]
  );
  return client || null;
}

// A merchant whose sign up isn't OK'd: 403 MERCHANT_PENDING or MERCHANT_DECLINED with the company's name and phone,
// which the waiting page and the sign in page show
async function notApproved(req, res, client) {
  const contact = await companyContact(req.tenantId);
  return notApprovedReply(res, client, 'merchant', { company: contact.name, phone: contact.phone });
}

/* ──────────────────────────────────────────────────────────────
 * Middleware — inject req.client on every request
 * ────────────────────────────────────────────────────────────── */
router.use(async (req, res, next) => {
  try {
    // Every check below reads the approval (release 1.8e): without its columns the portal stays closed
    await ensureSignupColumns();
    await ensureFeePayerSchema(); // who pays the delivery fee (docs/fee-payer-2026-11): read by the order lists below
    const client = await getClientForUser(req.user.id, req.tenantId);
    if (!client) {
      return res.status(404).json({ success: false, message: 'Merchant profile not found' });
    }
    // A sign up the company declined (release 1.8e, R7). Its login is switched off at once (R13); this covers a login
    // that stayed on (shared with another sign up) and a decline that lands while a request is on its way
    if (client.approval === 'declined') return notApproved(req, res, client);
    // A merchant the courier deactivated loses access at once, not when their 7-day session ends
    if (client.is_active === 0 || client.is_active === false) {
      return res.status(403).json({ success: false, code: 'MERCHANT_INACTIVE', message: 'Account is deactivated. Contact support.' });
    }
    // The portal is for merchants who confirmed their email (courier-invited ones are marked verified)
    if (!client.is_verified) {
      return res.status(403).json({ success: false, code: 'MERCHANT_UNVERIFIED', message: 'Please verify your email before using the portal.' });
    }
    // A password the courier set for them: the merchant chooses their own first
    // (PUT /client-portal/auth/change-password is outside this router)
    if (client.must_change_password) {
      return res.status(403).json({ success: false, code: 'PASSWORD_CHANGE_REQUIRED', message: 'Choose your own password to continue.' });
    }
    // Waiting for the company's OK (release 1.8e, R7): an allow list, refused before anything is read or written.
    // Anything but 'approved' counts as waiting, so an unexpected value never opens orders.
    if (client.approval !== 'approved' && !openWhileWaiting(req)) return notApproved(req, res, client);
    req.client = client;
    next();
  } catch (err) {
    console.error('[ClientPortal] Client lookup error:', err);
    return res.status(500).json({ success: false, message: 'Internal error' });
  }
});


/* ─────────────────────────────────────────────────────────────────────────────
 * Delivery fee — merchants never set their own
 * Every merchant order (form, CSV import, edit) is priced from the tenant's pricing rules with
 * the merchant's client type (lib/pricing.js). A fee, discount or zone the merchant sends is
 * ignored: the zone comes from the drop-off pin, the pickup point is the sender pin, else the
 * merchant's own location. Rule names / ids and the platform's cut stay internal.
 * ───────────────────────────────────────────────────────────────────────────── */
const PAY_METHODS = ORDER_PAY_METHODS;
const coord = (v, max) => { const n = parseFloat(v); return Number.isFinite(n) && Math.abs(n) <= max ? n : null; };

function merchantPriceInput(client, { zone_id = null, order_type, weight_kg, cod_amount, payment_method,
                                      sender_lat, sender_lng, recipient_lat, recipient_lng }) {
  const pickupLat = coord(sender_lat, 90);
  const pickupLng = coord(sender_lng, 180);
  const hasPickup = pickupLat != null && pickupLng != null;
  return {
    zone_id, client_id: client.id, client_type: client.type,
    order_type, weight_kg, payment_method,
    cod_amount: payment_method === 'cod' ? cod_amount : 0,
    pickup_lat: hasPickup ? pickupLat : client.latitude, pickup_lng: hasPickup ? pickupLng : client.longitude,
    delivery_lat: coord(recipient_lat, 90), delivery_lng: coord(recipient_lng, 180),
  };
}

// What a merchant sees of a price
const merchantPricing = (p, discount = null) => ({
  source: p.source, fee: p.fee, breakdown: p.breakdown || null,
  zone_name: p.zone_name, zone_detected: p.zone_detected,
  distance_missing: p.distance_missing, distance_estimated: p.distance_estimated,
  // Their standing discount (Shippers › Prices › Discount): what comes off this fee, and what is left
  discount: discount && discount.active
    ? { type: discount.type, value: discount.value, until: discount.until,
        amount: discountAmount(discount, p.fee || 0),
        pays: Math.round(Math.max(0, (p.fee || 0) - discountAmount(discount, p.fee || 0)) * 100) / 100 }
    : null,
});

// Order row without the platform's commission / net payout
// notes is the team's own note (the order sheet's "Internal note (your team only)"); the merchant's note is special_instructions
const INTERNAL_ORDER_FIELDS = ['commission_rate', 'commission_amount', 'platform_fee', 'net_payable', 'notes'];
// Who pays the delivery fee (docs/fee-payer-2026-11): when the customer pays it at the door the order's cash holds the
// goods price, the fee and its VAT; the merchant sees their goods price as the COD, and what the customer pays beside it
const receiverPays = (o) => o?.fee_payer === 'receiver' && o?.sender_type !== 'person' && o?.item_price != null;
const GOODS_SQL = "IF(o.fee_payer = 'receiver' AND COALESCE(o.sender_type, '') <> 'person' AND o.item_price IS NOT NULL, o.item_price, o.cod_amount) AS cod_amount, "
  + "IF(o.fee_payer = 'receiver' AND COALESCE(o.sender_type, '') <> 'person' AND o.item_price IS NOT NULL, o.cod_amount, NULL) AS customer_pays";
function merchantOrder(order) {
  const view = { ...order };
  INTERNAL_ORDER_FIELDS.forEach(k => delete view[k]);
  if (receiverPays(order)) { view.customer_pays = order.cod_amount; view.cod_amount = order.item_price; }
  return view;
}

// Audit note for the operator when the fee couldn't be priced in full (not the status log: public
// tracking shows its notes to recipients)
function feeLogNote(pricing) {
  if (pricing.fee == null) return 'Delivery fee to be set by the operator: no pricing rule or zone fee applies';
  if (pricing.distance_missing) return 'Delivery fee excludes the per-km charge (no distance to the drop-off): check it';
  return null;
}

/* ══════════════════════════════════════════════════════════════════════════════
 * ═══  C.2 — ORDER ENDPOINTS  ════════════════════════════════════════════════
 * ══════════════════════════════════════════════════════════════════════════════ */

/* ── GET /orders — list this client's orders ─────────────────── */
router.get('/orders', async (req, res) => {
  try {
    const { status, search, page = 1, limit = 20, sort = 'created_at', order = 'desc' } = req.query;
    const pg = Math.max(1, parseInt(page) || 1);
    const lim = Math.min(100, Math.max(1, parseInt(limit) || 20));
    const offset = (pg - 1) * lim;

    let where = 'WHERE o.tenant_id = ? AND o.client_id = ?';
    const params = [req.tenantId, req.client.id];

    if (status) { where += ' AND o.status = ?'; params.push(status); }
    if (search) {
      where += ' AND (o.order_number LIKE ? OR o.recipient_name LIKE ? OR o.tracking_token LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    const allowedSorts = ['created_at', 'status', 'order_number', 'total_amount'];
    const sortCol = allowedSorts.includes(sort) ? sort : 'created_at';
    const sortDir = order?.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const [{ total }] = await query(`SELECT COUNT(*) as total FROM orders o ${where}`, params);

    const orders = await query(
      `SELECT o.id, o.order_number, o.status, o.order_type, o.category,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_emirate,
              o.payment_method, ${GOODS_SQL}, o.delivery_fee, o.discount, o.total_amount,
              o.tracking_token, o.awb_number, o.created_at, o.scheduled_at, o.delivered_at,
              d.full_name as driver_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       ${where}
       ORDER BY o.${sortCol} ${sortDir}
       LIMIT ${lim} OFFSET ${offset}`,
      params
    );

    // Orders over the credit limit wait for the courier's OK (release 1.8d-b2): the merchant sees that, not the numbers
    const held = await waitingHolds(req.tenantId, orders.map(o => o.id)).catch(() => new Map());
    // Coming back to them: tries used up or kept too long (release 1.8d-c, D138)
    const tries = await tryStates(req.tenantId, orders).catch(() => new Map());
    const back = (o) => ['to_return', 'used_up'].includes(tries.get(Number(o.id))?.state);
    return res.json({
      success: true,
      data: orders.map(o => (held.has(Number(o.id)) || back(o) ? { ...o, ...(held.has(Number(o.id)) ? { waiting_ok: true } : {}), ...(back(o) ? { coming_back: true } : {}) } : o)),
      pagination: { total, page: pg, limit: lim, pages: Math.ceil(total / lim) },
    });
  } catch (err) {
    console.error('[ClientPortal] List orders error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

/* ── GET /orders/:id — single order detail ───────────────────── */
router.get('/orders/:id', async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.*, d.full_name as driver_name, d.phone as driver_phone,
              z.name as zone_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN zones z ON o.zone_id = z.id
       WHERE o.id = ? AND o.client_id = ? AND o.tenant_id = ?`,
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Status timeline
    const timeline = await query(
      'SELECT * FROM order_status_logs WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );

    // Items
    const items = await query('SELECT * FROM order_items WHERE order_id = ?', [order.id]);

    // Packages
    let packages = [];
    try {
      packages = await query(
        'SELECT * FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
        [order.id, req.tenantId]
      );
    } catch (_) {}

    const held = await waitingHolds(req.tenantId, [order.id]).catch(() => new Map());
    const tri = (await tryStates(req.tenantId, [order]).catch(() => new Map())).get(Number(order.id));
    return res.json({ success: true, data: { ...merchantOrder(order), timeline, items, packages, ...(held.size ? { waiting_ok: true } : {}),
      ...(['to_return', 'used_up'].includes(tri?.state) ? { coming_back: true } : {}) } });
  } catch (err) {
    console.error('[ClientPortal] Order detail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

/* ── POST /quote-fee — delivery fee preview for the create form ─ */
// Prices exactly as POST /orders does, so the form can show the fee before the order exists.
router.post('/quote-fee', async (req, res) => {
  try {
    const { order_type, weight_kg, cod_amount, payment_method,
            sender_lat, sender_lng, recipient_lat, recipient_lng } = req.body || {};
    const pricing = await priceDelivery(req.tenantId, merchantPriceInput(req.client, {
      order_type: normalizeOrderType(order_type) || 'standard',
      payment_method: PAY_METHODS.includes(payment_method) ? payment_method : 'cod',
      weight_kg: parseFloat(weight_kg) || null,
      cod_amount: parseFloat(cod_amount) || 0,
      sender_lat, sender_lng, recipient_lat, recipient_lng,
    }));
    const dis = await merchantDiscount(req.tenantId, req.client.id).catch(() => null);
    return res.json({ success: true, data: merchantPricing(pricing, dis) });
  } catch (err) {
    console.error('[ClientPortal] Quote fee error:', err);
    return res.status(500).json({ success: false, message: 'Failed to calculate the delivery fee' });
  }
});

/* ── POST /orders — create new order ─────────────────────────── */
// The fee is always priced here (a fee, discount or zone in the body is ignored). With no pricing
// rule or zone fee the order is still created, with fee 0 and a timeline note for the operator.
router.post('/orders', async (req, res) => {
  try {
    try { await assertTakingOrders(req.tenantId, req.client); } catch (e) { if (e instanceof PauseError) return pausedReply(res, e); throw e; }
    if ((await monthlyOrderRoom(req)) < 1) {
      return res.status(403).json({ success: false, code: 'ORDER_LIMIT_REACHED', message: ORDER_LIMIT_MSG });
    }
    const {
      order_type = 'standard', category = 'parcel',
      sender_name, sender_phone, sender_address, sender_lat, sender_lng,
      recipient_name, recipient_phone, recipient_email, recipient_address, recipient_area,
      recipient_emirate = 'Dubai', recipient_lat, recipient_lng,
      weight_kg, dimensions, description, special_instructions, scheduled_at,
      payment_method = 'cod', cod_amount = 0,
      items = [], notes,
      pregenerated_token
    } = req.body;

    // Auto-fill sender from client profile if not provided
    const _sender_name = sender_name || req.client.full_name || req.client.company_name;
    const _sender_phone = sender_phone || req.client.phone;
    const _sender_address = sender_address || req.client.address_line1 || '';

    if (!recipient_name || !recipient_phone || !recipient_address) {
      return res.status(400).json({ success: false, message: 'Recipient name, phone and address required' });
    }
    const phoneErr = phoneProblem(recipient_phone); // a real number for the country, not "123"
    if (phoneErr) return res.status(400).json({ success: false, code: 'PHONE_INVALID', field: 'recipient_phone', message: `Recipient phone: ${phoneErr}` });

    // Validate ENUM fields
    const VALID_ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];
    const VALID_CATEGORIES = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
    const VALID_PAY_METHODS = ORDER_PAY_METHODS;

    const _order_type = VALID_ORDER_TYPES.includes(order_type) ? order_type : 'standard';
    const _category = VALID_CATEGORIES.includes(category) ? category : 'parcel';
    const _payment_method = VALID_PAY_METHODS.includes(payment_method) ? payment_method : 'cod';

    // Coerce numeric fields (COD only on cash-on-delivery orders; no negatives, which would cancel charges)
    const nonNeg = (v) => Math.max(0, parseFloat(v) || 0);
    const _cod_amount = _payment_method === 'cod' ? nonNeg(cod_amount) : 0;
    const _weight_kg = nonNeg(weight_kg) || null;
    const _sender_lat = coord(sender_lat, 90), _sender_lng = coord(sender_lng, 180);
    const _recipient_lat = coord(recipient_lat, 90), _recipient_lng = coord(recipient_lng, 180);

    // Drop-offs outside the company's zones, when it doesn't accept them (Settings › Delivery)
    const dropPins = [[_recipient_lat, _recipient_lng],
      ...(Array.isArray(req.body.packages) ? req.body.packages.map(p => [p?.recipient_lat ?? p?.lat, p?.recipient_lng ?? p?.lng]) : [])];
    for (const [la, ln] of dropPins) {
      if (await refusedOutsideZones(req.tenantId, la, ln)) {
        return res.status(400).json({ success: false, code: 'OUTSIDE_ZONES', message: OUTSIDE_ZONES_MESSAGE });
      }
    }

    // Delivery fee from the pricing rules. Inline packages' own weight / COD count too, so they
    // can't carry what the order leaves out; the order is stored with what it was priced on, so an
    // edit re-prices from the same figures.
    const { packages: inlinePackages, packages_count } = req.body;
    // Checked before anything is saved: each package is its own row and barcode
    const numPkgs = Array.isArray(inlinePackages) && inlinePackages.length ? inlinePackages.length : (parseInt(packages_count) || 1);
    if (numPkgs < 1 || numPkgs > MAX_PACKAGES_PER_ORDER) {
      return res.status(400).json({ success: false, message: `An order can have 1 to ${MAX_PACKAGES_PER_ORDER} packages.` });
    }
    const pkgSum = (k) => (Array.isArray(inlinePackages)
      ? inlinePackages.reduce((a, p) => a + nonNeg(p?.[k]), 0) : 0);
    const _priced_weight = Math.max(_weight_kg || 0, pkgSum('weight_kg')) || null;
    const _priced_cod = _payment_method === 'cod' ? Math.max(_cod_amount, pkgSum('cod_amount')) : 0;
    // The company's limits (Settings › Delivery): Max COD per drop-off, max weight per package
    const overLimit = await orderLimitError(req.tenantId, {
      payment_method: _payment_method, cod_amount: _priced_cod, weight_kg: _weight_kg,
      recipient_name, recipient_phone, recipient_address,
    }, Array.isArray(inlinePackages) ? inlinePackages : []);
    if (overLimit) return res.status(overLimit.status).json(limitResponse(overLimit));
    const pricing = await priceDelivery(req.tenantId, merchantPriceInput(req.client, {
      order_type: _order_type, payment_method: _payment_method,
      weight_kg: _priced_weight,
      cod_amount: _priced_cod,
      sender_lat: _sender_lat, sender_lng: _sender_lng, recipient_lat: _recipient_lat, recipient_lng: _recipient_lng,
    }));
    const _delivery_fee = pricing.fee ?? 0;
    // Their standing discount (Shippers › Prices › Discount): the fee stays whole and the amount off is
    // its own line, so their invoice shows what they saved
    const standing = await merchantDiscount(req.tenantId, req.client.id).catch(() => null);
    const _discount = discountAmount(standing, _delivery_fee);

    let finConfig;
    try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0 }; }
    const fin = computeOrderFinancials({
      deliveryFee: _delivery_fee,
      discount: _discount,
      codAmount: _priced_cod,
      config: finConfig,
    });

    const order_number = await uniqueOrderNumber(req.tenantId);

    // Handle pre-generated token
    let tracking_token;
    let pregeneratedTokenId = null;
    if (pregenerated_token) {
      const tokenVal = pregenerated_token.trim().toUpperCase();
      const [pt] = await query(
        'SELECT id, tracking_token, is_used, expires_at FROM pregenerated_tokens WHERE tracking_token = ? AND tenant_id = ?',
        [tokenVal, req.tenantId]
      );
      if (!pt) return res.status(400).json({ success: false, message: 'Pre-generated token not found' });
      if (pt.is_used) return res.status(400).json({ success: false, message: 'This barcode is already linked to an order' });
      if (pt.expires_at && new Date(pt.expires_at) <= new Date()) return res.status(400).json({ success: false, message: 'This barcode has expired' });
      tracking_token = pt.tracking_token;
      pregeneratedTokenId = pt.id;
    } else {
      tracking_token = crypto.randomBytes(6).toString('hex').toUpperCase();
    }

    const result = await execute(
      `INSERT INTO orders (tenant_id, order_number, client_id, zone_id, order_type, category,
        sender_name, sender_phone, sender_address, sender_lat, sender_lng,
        recipient_name, recipient_phone, recipient_email, recipient_address, recipient_area, recipient_emirate,
        recipient_lat, recipient_lng, weight_kg, dimensions, description, special_instructions,
        scheduled_at, payment_method, cod_amount, delivery_fee, discount, total_amount,
        commission_rate, commission_amount, vat_rate, vat_amount, platform_fee, net_payable,
        status, tracking_token, pregenerated_token_id, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [req.tenantId, order_number, req.client.id, pricing.zone_id, _order_type, _category,
       _sender_name, _sender_phone, _sender_address, _sender_lat, _sender_lng,
       recipient_name, recipient_phone, recipient_email || null, recipient_address, recipient_area || null, recipient_emirate,
       _recipient_lat, _recipient_lng, _priced_weight, dimensions || null,
       description || null, special_instructions || null, scheduled_at || null,
       _payment_method, _priced_cod, _delivery_fee, _discount, fin.totalAmount,
       fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
       tracking_token, pregeneratedTokenId, notes || null]
    );
    const orderId = result.insertId;

    // Mark pre-generated token as used
    if (pregeneratedTokenId) {
      await execute('UPDATE pregenerated_tokens SET is_used = 1, order_id = ?, used_at = NOW() WHERE id = ?',
        [orderId, pregeneratedTokenId]);
    }

    // Insert items
    if (Array.isArray(items)) {
      for (const item of items) {
        await execute(
          'INSERT INTO order_items (order_id, name, quantity, weight_kg, unit_price, notes) VALUES (?, ?, ?, ?, ?, ?)',
          [orderId, item.name, item.quantity || 1, item.weight_kg || null, item.unit_price || 0, item.notes || null]
        );
      }
    }

    // Status log; what the operator has to check about the fee goes to the audit log
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [orderId, 'pending', req.user.id, 'Order created by merchant']
    );
    const feeNote = feeLogNote(pricing);
    if (feeNote) {
      await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'order.fee_check', entityType: 'order', entityId: orderId,
        newValue: { reason: feeNote }, ip: req.ip });
    }

    const [newOrder] = await query('SELECT * FROM orders WHERE id = ?', [orderId]);
    // Customer's "order received" WhatsApp (when the courier connected WhatsApp)
    notifyWhatsAppForOrder(orderId, 'pending', req.tenantId);

    // ── AUTO-CREATE DEFAULT PACKAGE ──
    let createdPackages = [];
    try {
      const masterTracking = tracking_token;
      await execute('UPDATE orders SET master_tracking = ?, total_packages = ? WHERE id = ?',
        [masterTracking, numPkgs, orderId]);

      for (let i = 0; i < numPkgs; i++) {
        const seq = i + 1;
        const pkg = Array.isArray(inlinePackages) ? inlinePackages[i] : {};
        const pkgBarcode = `${masterTracking}-${seq}`;
        await execute(
          `INSERT INTO packages (
            tenant_id, order_id, barcode, tracking_number, sequence,
            recipient_name, recipient_phone, recipient_email,
            address, area, emirate, lat, lng,
            weight_kg, category, description, special_instructions,
            cod_amount, delivery_fee
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            // Every package goes to the order's (priced) drop-off: a merchant order is one drop-off,
            // so a package can't add another one the fee doesn't cover
            req.tenantId, orderId, pkgBarcode, pkgBarcode, seq,
            newOrder.recipient_name,
            newOrder.recipient_phone,
            newOrder.recipient_email || null,
            newOrder.recipient_address,
            newOrder.recipient_area || null,
            newOrder.recipient_emirate || 'Dubai',
            newOrder.recipient_lat || null,
            newOrder.recipient_lng || null,
            nonNeg(pkg?.weight_kg) || _weight_kg,
            pkg?.category || newOrder.category || 'parcel',
            pkg?.description || newOrder.description || null,
            pkg?.special_instructions || newOrder.special_instructions || null,
            _payment_method === 'cod' ? nonNeg(pkg?.cod_amount) || (i === 0 ? _cod_amount : 0) : 0,
            i === 0 ? _delivery_fee : 0,   // the order's fee, on its first package
          ]
        );
      }
      createdPackages = await query(
        'SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC', [orderId]
      );
    } catch (pkgErr) {
      console.error('[ClientPortal] Package creation error:', pkgErr.message);
    }
    // Who pays the delivery fee (docs/fee-payer-2026-11): the merchant's own setting; when the customer pays it at the door
    // the order's cash takes the fee and VAT too
    try {
      if (await merchantFeePayer(req.tenantId, req.client.id) === 'receiver' && await setOrderFeePayer(req.tenantId, orderId, 'receiver')) {
        const [fresh] = await query('SELECT * FROM orders WHERE id = ?', [orderId]);
        if (fresh) Object.assign(newOrder, fresh);
        createdPackages = await query('SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC', [orderId]);
      }
    } catch (err) { console.error('[ClientPortal] fee payer:', err.message); }
    // Over the credit limit with the switch on (release 1.8d-b2, D133): the order is made and waits for the courier's OK
    const hold = await holdIfOver(req.tenantId, req.client.id, orderId).catch((e) => { console.error('[ClientPortal] credit hold:', e.message); return null; });
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId, status: 'pending', created: true });

    return res.status(201).json({
      success: true,
      data: { ...merchantOrder(newOrder), packages: createdPackages, pricing: merchantPricing(pricing, standing), ...(hold ? { waiting_ok: true } : {}) },
    });
  } catch (err) {
    console.error('[ClientPortal] Create order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create order' });
  }
});

/* ── PUT /orders/:id — edit order (only pending/confirmed) ────── */
router.put('/orders/:id', async (req, res) => {
  try {
    const [existing] = await query(
      'SELECT * FROM orders WHERE id = ? AND client_id = ? AND tenant_id = ?',
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Order not found' });

    if (!['pending', 'confirmed'].includes(existing.status)) {
      return res.status(400).json({ success: false, message: `Cannot edit order with status "${existing.status}"` });
    }
    // The customer pays the fee at the door (docs/fee-payer-2026-11): the merchant works on their goods price (what they
    // see as the COD); the order's cash takes the fee and VAT again after the save
    const customerPays = receiverPays(existing);
    if (customerPays) existing.cod_amount = existing.item_price;

    const {
      recipient_name = existing.recipient_name,
      recipient_phone = existing.recipient_phone,
      recipient_email = existing.recipient_email,
      recipient_address = existing.recipient_address,
      recipient_area = existing.recipient_area,
      recipient_emirate = existing.recipient_emirate,
      weight_kg = existing.weight_kg,
      dimensions = existing.dimensions,
      description = existing.description,
      special_instructions = existing.special_instructions,
      payment_method = existing.payment_method,
      cod_amount = existing.cod_amount,
    } = req.body;
    // The team's own note is never read from or changed by the merchant
    const notes = existing.notes;
    if (String(recipient_phone ?? '').trim() !== String(existing.recipient_phone ?? '').trim()) {
      const phoneErr = phoneProblem(recipient_phone);
      if (phoneErr) return res.status(400).json({ success: false, code: 'PHONE_INVALID', field: 'recipient_phone', message: `Recipient phone: ${phoneErr}` });
    }

    const _payment_method = PAY_METHODS.includes(payment_method) ? payment_method : existing.payment_method;
    const _cod_amount = Math.max(0, parseFloat(cod_amount) || 0);
    const _weight_kg = Math.max(0, parseFloat(weight_kg) || 0) || null;

    // Weight and the COD to collect (payment method included) change the price. The fee moves by
    // exactly what the rules' price for the order moves by, both priced now with the order's own
    // zone, type and points: whatever else is in the fee (a surcharge or correction by the courier,
    // a surge at creation) stays, and with no rule or zone fee the fee stays as it is.
    const num = (v) => parseFloat(v) || 0;
    const pricedCod = (pm, cod) => (pm === 'cod' ? num(cod) : 0);
    const repricing = Math.abs(pricedCod(_payment_method, _cod_amount) - pricedCod(existing.payment_method, existing.cod_amount)) >= 0.005
      || Math.abs((_weight_kg || 0) - num(existing.weight_kg)) >= 0.0005;
    let pricing = null;
    let priceSql = '';
    let priceParams = [];
    let fee = null;
    if (repricing) {
      // Raising the COD or weight past the company's limits (Settings › Delivery) is refused
      const overLimit = await orderLimitError(req.tenantId, { payment_method: _payment_method, cod_amount: _cod_amount, weight_kg: _weight_kg });
      const limitBefore = overLimit?.code === 'COD_LIMIT' ? pricedCod(existing.payment_method, existing.cod_amount) : num(existing.weight_kg);
      if (overLimit && overLimit.value > limitBefore) return res.status(overLimit.status).json(limitResponse(overLimit));
      // A multi-stop order is priced per stop by the operator, so it can't be re-priced as one here
      const [{ stops }] = await query(
        `SELECT COUNT(DISTINCT CONCAT_WS('|', recipient_name, recipient_phone, address)) AS stops
         FROM packages WHERE order_id = ? AND tenant_id = ?`,
        [existing.id, req.tenantId]
      );
      if (stops > 1) {
        return res.status(400).json({ success: false, message: 'This order has several drop-offs, so only the courier can change its weight, COD or payment method' });
      }
      const where = {
        zone_id: existing.zone_id, order_type: existing.order_type,
        sender_lat: existing.sender_lat, sender_lng: existing.sender_lng,
        recipient_lat: existing.recipient_lat, recipient_lng: existing.recipient_lng,
      };
      // The order stores what it was priced on (see POST /orders)
      const before = await priceDelivery(req.tenantId, merchantPriceInput(req.client, {
        ...where, weight_kg: num(existing.weight_kg) || null, cod_amount: existing.cod_amount, payment_method: existing.payment_method,
      }));
      pricing = await priceDelivery(req.tenantId, merchantPriceInput(req.client, {
        ...where, weight_kg: _weight_kg, cod_amount: _cod_amount, payment_method: _payment_method,
      }));
      fee = num(existing.delivery_fee);
      if (before.fee != null && pricing.fee != null) {
        fee = Math.max(0, Math.round((fee + pricing.fee - before.fee) * 100) / 100);
      }
      await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'order.repriced_by_merchant', entityType: 'order', entityId: existing.id,
        oldValue: { delivery_fee: num(existing.delivery_fee) },
        newValue: { delivery_fee: fee, reason: feeLogNote(pricing) || null }, ip: req.ip });
      let finConfig;
      try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0 }; }
      const fin = computeOrderFinancials({
        deliveryFee: fee, discount: num(existing.discount), codAmount: pricedCod(_payment_method, _cod_amount), config: finConfig,
      });
      priceSql = `delivery_fee=?, total_amount=?, commission_rate=?, commission_amount=?,
        vat_rate=?, vat_amount=?, platform_fee=?, net_payable=?,`;
      priceParams = [fee, fin.totalAmount, fin.commissionRate, fin.commissionAmount,
                     fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable];
    }

    await execute(
      `UPDATE orders SET
        recipient_name=?, recipient_phone=?, recipient_email=?, recipient_address=?,
        recipient_area=?, recipient_emirate=?, weight_kg=?, dimensions=?,
        description=?, special_instructions=?, payment_method=?, cod_amount=?, notes=?,
        ${priceSql} updated_at=NOW()
       WHERE id = ? AND client_id = ? AND tenant_id = ?`,
      [recipient_name, recipient_phone, recipient_email, recipient_address,
       recipient_area, recipient_emirate, _weight_kg, dimensions,
       description, special_instructions, _payment_method, _cod_amount, notes,
       ...priceParams,
       req.params.id, req.client.id, req.tenantId]
    );

    // The order's fee sits on its first package
    if (repricing) {
      const [firstPkg] = await query(
        'SELECT id FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC LIMIT 1',
        [existing.id, req.tenantId]
      );
      if (firstPkg) {
        await execute('UPDATE packages SET delivery_fee = IF(id = ?, ?, 0) WHERE order_id = ? AND tenant_id = ?',
          [firstPkg.id, fee, existing.id, req.tenantId]);
      }
    }

    if (customerPays) {
      await setOrderFeePayer(req.tenantId, existing.id, 'receiver', { goods: _payment_method === 'cod' ? _cod_amount : 0 })
        .catch((e) => console.error('[ClientPortal] fee payer on edit:', e.message));
    }

    const [updated] = await query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    return res.json({
      success: true,
      data: pricing ? { ...merchantOrder(updated), pricing: merchantPricing(pricing) } : merchantOrder(updated),
    });
  } catch (err) {
    console.error('[ClientPortal] Update order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update order' });
  }
});

/* ── DELETE /orders/:id — cancel order (only pending/confirmed) ── */
router.delete('/orders/:id', async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id, status FROM orders WHERE id = ? AND client_id = ? AND tenant_id = ?',
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (!['pending', 'confirmed'].includes(order.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel order with status "${order.status}"` });
    }

    // Only a still-cancellable order changes (a double click or a dispatcher's change can't race it)
    const upd = await execute(
      `UPDATE orders SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW()
       WHERE id = ? AND tenant_id = ? AND status IN ('pending','confirmed')`,
      [order.id, req.tenantId]
    );
    if (!upd.affectedRows) {
      return res.status(409).json({ success: false, message: 'This order can no longer be cancelled.' });
    }
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order.id, 'cancelled', req.user.id, 'Cancelled by merchant']
    );
    // Packages cancelled (with their history) and the unpaid invoice voided, so the merchant isn't
    // billed for an order cancelled before pickup
    await onOrderCancelled({ tenantId: req.tenantId, orderId: order.id, userId: req.user.id, note: 'Cancelled by merchant' });
    notifyStatusChange({ orderId: order.id, status: 'cancelled', tenantId: req.tenantId, changedBy: req.user.id }); // the team's bell
    // Same outbound webhook the dashboard's cancel sends
    dispatchOrderWebhooks({ tenantId: req.tenantId, orderId: order.id, status: 'cancelled' });

    return res.json({ success: true, message: 'Order cancelled' });
  } catch (err) {
    console.error('[ClientPortal] Cancel order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel order' });
  }
});

/* ── GET /orders/:id/label — download shipping label PDF ───────── */
// ?format= (or a body's format): a page format from lib/shipping-labels.js FORMATS; none prints the company's label size
const badLabelFormat = (res, message) =>
  res.status(400).json({ success: false, code: 'BAD_LABEL_FORMAT', message, formats: FORMAT_KEYS });
router.get('/orders/:id/label', async (req, res) => {
  const fmt = labelFormatFromRequest(req);
  if (!fmt.ok) return badLabelFormat(res, fmt.message);
  try {
    const [order] = await query(
      `SELECT o.*, z.name as zone_name, c.company_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.id = ? AND o.client_id = ? AND o.tenant_id = ?`,
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Count items
    const [itemCount] = await query('SELECT COUNT(*) as cnt FROM order_items WHERE order_id = ?', [order.id]);
    order.item_count = itemCount?.cnt || 0;

    // Get tenant info
    const [tenant] = await query('SELECT * FROM tenants WHERE id = ?', [req.tenantId]);

    // Get label template from settings
    let template = null;
    try {
      const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'label_template'", [req.tenantId]);
      if (row?.value) template = JSON.parse(row.value);
    } catch (_) {}

    // Dynamically import the label generator
    const { generateShippingLabelPDF } = await import('../lib/shipping-labels.js');
    await generateShippingLabelPDF(res, { orders: [order], tenant, template, format: fmt.format });
  } catch (err) {
    console.error('[ClientPortal] Label error:', err);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate label' });
  }
});

/* ── GET /orders/:id/tracking — live tracking info ───────────── */
router.get('/orders/:id/tracking', async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.id, o.order_number, o.status, o.tracking_token, o.awb_number,
              o.recipient_name, o.recipient_address, o.recipient_emirate,
              o.scheduled_at, o.delivered_at,
              d.full_name as driver_name, d.phone as driver_phone
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE o.id = ? AND o.client_id = ? AND o.tenant_id = ?`,
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const timeline = await query(
      'SELECT status, note, created_at FROM order_status_logs WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );

    return res.json({ success: true, data: { ...order, timeline } });
  } catch (err) {
    console.error('[ClientPortal] Tracking error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch tracking' });
  }
});

/* ── GET /tracking/:query — search by order number, tracking token, or package barcode ── */
router.get('/tracking/:query', async (req, res) => {
  try {
    const q = req.params.query.trim();
    let [order] = await query(
      `SELECT o.id, o.order_number, o.status, o.tracking_token, o.awb_number,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area, o.recipient_emirate,
              o.sender_name, o.sender_phone, o.sender_address,
              o.payment_method, ${GOODS_SQL}, o.delivery_fee, o.total_amount,
              o.weight_kg, o.description, o.special_instructions,
              o.scheduled_at, o.delivered_at, o.created_at,
              d.full_name as driver_name, d.phone as driver_phone
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE (o.order_number = ? OR o.tracking_token = ?) AND o.client_id = ? AND o.tenant_id = ?`,
      [q, q, req.client.id, req.tenantId]
    );

    // If not found by order fields, try package barcode
    if (!order) {
      const [pkg] = await query(
        `SELECT p.order_id FROM packages p JOIN orders o2 ON p.order_id = o2.id
         WHERE p.barcode = ? AND o2.client_id = ? AND o2.tenant_id = ?`,
        [q, req.client.id, req.tenantId]
      );
      if (pkg) {
        [order] = await query(
          `SELECT o.id, o.order_number, o.status, o.tracking_token, o.awb_number,
                  o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area, o.recipient_emirate,
                  o.sender_name, o.sender_phone, o.sender_address,
                  o.payment_method, ${GOODS_SQL}, o.delivery_fee, o.total_amount,
                  o.weight_kg, o.description, o.special_instructions,
                  o.scheduled_at, o.delivered_at, o.created_at,
                  d.full_name as driver_name, d.phone as driver_phone
           FROM orders o
           LEFT JOIN drivers d ON o.driver_id = d.id
           WHERE o.id = ? AND o.client_id = ? AND o.tenant_id = ?`,
          [pkg.order_id, req.client.id, req.tenantId]
        );
      }
    }

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const timeline = await query(
      'SELECT status, note, created_at FROM order_status_logs WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );

    let packages = [];
    try {
      packages = await query(
        'SELECT id, barcode, tracking_number, sequence, description, weight_kg AS weight, weight_kg, status FROM packages WHERE order_id = ? ORDER BY sequence ASC',
        [order.id]
      );
    } catch (_) {}

    return res.json({ success: true, data: { ...order, timeline, packages } });
  } catch (err) {
    console.error('[ClientPortal] Tracking search error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch tracking info' });
  }
});

/* ══════════════════════════════════════════════════════════════════════════════
 * ═══  C.2B — PACKAGE-LEVEL ENDPOINTS  ═══════════════════════════════════════
 * ══════════════════════════════════════════════════════════════════════════════ */

/* ── GET /orders/:id/packages — list packages for an order ──── */
router.get('/orders/:id/packages', async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id, order_number, tracking_token, master_tracking, total_packages, delivered_packages FROM orders WHERE id = ? AND client_id = ? AND tenant_id = ?',
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const packages = await query(
      'SELECT * FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
      [req.params.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        order,
        packages,
        summary: {
          total: packages.length,
          delivered: packages.filter(p => p.status === 'delivered').length,
          failed: packages.filter(p => p.status === 'failed').length,
          in_progress: packages.filter(p => !['delivered', 'failed', 'returned', 'cancelled'].includes(p.status)).length,
        },
      },
    });
  } catch (err) {
    console.error('[ClientPortal] Packages error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch packages' });
  }
});

/* ── GET /orders/:id/packages/:pkgId/label — per-package label PDF (?format= as above) ── */
router.get('/orders/:id/packages/:pkgId/label', async (req, res) => {
  const fmt = labelFormatFromRequest(req);
  if (!fmt.ok) return badLabelFormat(res, fmt.message);
  try {
    const [order] = await query(
      'SELECT id FROM orders WHERE id = ? AND client_id = ? AND tenant_id = ?',
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const [pkg] = await query(
      `SELECT p.*, o.order_number, o.tracking_token, o.master_tracking,
              o.sender_name, o.sender_phone, o.sender_address
       FROM packages p JOIN orders o ON p.order_id = o.id
       WHERE p.id = ? AND p.order_id = ? AND p.tenant_id = ?`,
      [req.params.pkgId, req.params.id, req.tenantId]
    );
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    const labelOrder = {
      ...pkg,
      order_number: pkg.order_number,
      tracking_token: pkg.barcode,
      awb_number: pkg.tracking_number,
      recipient_name: pkg.recipient_name,
      recipient_phone: pkg.recipient_phone,
      recipient_address: pkg.address,
      recipient_area: pkg.area,
      recipient_emirate: pkg.emirate,
      item_count: 1,
      _package_label: true,
      _package_sequence: `${pkg.sequence}`,
    };

    const [tenant] = await query('SELECT * FROM tenants WHERE id = ?', [req.tenantId]);

    try {
      const { generateShippingLabelPDF } = await import('../lib/shipping-labels.js');
      await generateShippingLabelPDF(res, { orders: [labelOrder], tenant, template: null, format: fmt.format });
    } catch (labelErr) {
      // A page format was asked for: never answer with something else
      if (fmt.format) throw labelErr;
      return res.json({
        success: true,
        data: {
          package_barcode: pkg.barcode,
          package_sequence: pkg.sequence,
          recipient_name: pkg.recipient_name,
          address: pkg.address,
          area: pkg.area,
          emirate: pkg.emirate,
          weight_kg: pkg.weight_kg,
          cod_amount: pkg.cod_amount,
        },
      });
    }
  } catch (err) {
    console.error('[ClientPortal] Package label error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: 'Failed to generate package label' });
    }
  }
});

/* ══════════════════════════════════════════════════════════════════════════════
 * ═══  C.3 — PRE-PRINT & BULK IMPORT  ════════════════════════════════════════
 * ══════════════════════════════════════════════════════════════════════════════ */

/* ── POST /pre-generate — generate barcodes for future use ──── */
router.post('/pre-generate', async (req, res) => {
  try {
    const { count = 10 } = req.body;
    const qty = Math.min(100, Math.max(1, parseInt(count) || 10));

    const tokens = [];
    for (let i = 0; i < qty; i++) {
      const tracking_token = crypto.randomBytes(6).toString('hex').toUpperCase();
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days

      const barcode_value = tracking_token; // use tracking_token as barcode
      await execute(
        `INSERT INTO pregenerated_tokens (tenant_id, tracking_token, barcode_value, client_id, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
        [req.tenantId, tracking_token, barcode_value, req.client.id, expiresAt]
      );
      tokens.push({ tracking_token, expires_at: expiresAt });
    }

    return res.status(201).json({ success: true, data: tokens, count: tokens.length });
  } catch (err) {
    console.error('[ClientPortal] Pre-generate error:', err);
    return res.status(500).json({ success: false, message: 'Failed to pre-generate barcodes' });
  }
});

/* ── GET /pre-generated — list available pre-generated tokens ─ */
router.get('/pre-generated', async (req, res) => {
  try {
    const tokens = await query(
      `SELECT pt.id, pt.tracking_token, pt.is_used, pt.order_id, pt.expires_at, pt.created_at,
              o.order_number, o.total_packages
       FROM pregenerated_tokens pt
       LEFT JOIN orders o ON o.id = pt.order_id
       WHERE pt.tenant_id = ? AND pt.client_id = ? AND (pt.expires_at > NOW() OR pt.expires_at IS NULL)
       ORDER BY pt.created_at DESC LIMIT 100`,
      [req.tenantId, req.client.id]
    );
    return res.json({ success: true, data: tokens });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch tokens' });
  }
});

/* ── GET /my-packages — all packages for client's recent orders ─ */
router.get('/my-packages', async (req, res) => {
  try {
    const packages = await query(
      `SELECT p.id, p.barcode, p.tracking_number, p.sequence, p.status,
              p.recipient_name, p.weight_kg, p.description,
              o.order_number, o.tracking_token AS order_tracking_token,
              o.recipient_name AS order_recipient
       FROM packages p
       JOIN orders o ON o.id = p.order_id
       WHERE o.client_id = ? AND o.tenant_id = ?
       ORDER BY p.created_at DESC LIMIT 200`,
      [req.client.id, req.tenantId]
    );
    return res.json({ success: true, data: packages });
  } catch (err) {
    console.error('[ClientPortal] my-packages error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch packages' });
  }
});

/* ── CSV helpers for /bulk-import ─────────────────────────────────
 * RFC 4180-style parsing: quoted fields may contain commas, "" escapes and line breaks,
 * so one address with a comma no longer shifts every column of its row.
 * Returns [{ cells: [...], line: <1-based line in the file where the record starts> }].
 */
export function parseCsv(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const records = [];
  let cells = [], field = '', inQuotes = false, line = 1, recordLine = 1;
  const endField = () => { cells.push(field); field = ''; };
  const endRecord = () => { endField(); records.push({ cells, line: recordLine }); cells = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else {
        if (c === '\n') line++;
        field += c;
      }
    } else if (c === '"' && field === '') {
      inQuotes = true;
    } else if (c === ',') {
      endField();
    } else if (c === '\n') {
      endRecord(); line++; recordLine = line;
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field !== '' || cells.length) endRecord();
  return records.filter(r => r.cells.some(v => v.trim() !== ''));
}

const BULK_ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];
const BULK_CATEGORIES  = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
const BULK_PAY_METHODS = ORDER_PAY_METHODS;
// Rows are inserted synchronously in one request, so keep a file small enough to finish well
// inside the proxy timeout (a 504 while the server keeps inserting invites a duplicate retry).
const BULK_MAX_ROWS = 1000;
const BULK_MAX_PACKAGES = 100;           // per row
const BULK_MAX_TOTAL_PACKAGES = 5000;    // per file
const BULK_TEXT_LIMITS = { recipient_name: 255, recipient_address: 1000, recipient_area: 100, recipient_emirate: 100,
  sender_name: 255, sender_address: 1000, description: 2000, notes: 2000, recipient_email: 255 };

/** Validate + normalise one CSV row. Returns { ok:true, value } or { ok:false, error }. */
export function validateBulkRow(row) {
  const missing = ['recipient_name', 'recipient_phone', 'recipient_address'].filter(k => !row[k]);
  if (missing.length) return { ok: false, error: `Missing required field(s): ${missing.join(', ')}` };
  for (const [k, max] of Object.entries(BULK_TEXT_LIMITS)) {
    if (row[k] && row[k].length > max) return { ok: false, error: `${k} is too long (max ${max} characters)` };
  }
  const ph = validatePhoneDigits(row.recipient_phone);
  if (!ph.ok) return { ok: false, error: `recipient_phone: ${ph.message}` };
  const phErr = phoneProblem(row.recipient_phone);
  if (phErr) return { ok: false, error: `recipient_phone: ${phErr}` };
  if (row.sender_phone) {
    const sp = validatePhoneDigits(row.sender_phone);
    if (!sp.ok) return { ok: false, error: `sender_phone: ${sp.message}` };
  }
  if (row.recipient_email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(row.recipient_email)) {
    return { ok: false, error: 'recipient_email is not a valid email address' };
  }
  const enumVal = (key, allowed, dflt) => {
    if (!row[key]) return { value: dflt };
    const v = row[key].toLowerCase().replace(/[\s-]+/g, '_');
    return allowed.includes(v) ? { value: v } : { error: `Invalid ${key} "${row[key]}". Allowed: ${allowed.join(', ')}` };
  };
  const orderType = enumVal('order_type', BULK_ORDER_TYPES, 'standard'); if (orderType.error) return { ok: false, error: orderType.error };
  const category  = enumVal('category', BULK_CATEGORIES, 'parcel');     if (category.error)  return { ok: false, error: category.error };
  const payment   = enumVal('payment_method', BULK_PAY_METHODS, 'cod');  if (payment.error)   return { ok: false, error: payment.error };
  const num = (key, { max = 99999999, integer = false, dflt = 0 } = {}) => {
    if (!row[key]) return { value: dflt };
    const n = Number(row[key].replace(/,/g, ''));
    if (!Number.isFinite(n) || n < 0) return { error: `${key} must be a number of 0 or more` };
    if (integer && !Number.isInteger(n)) return { error: `${key} must be a whole number` };
    if (n > max) return { error: `${key} cannot exceed ${max}` };
    return { value: n };
  };
  const cod  = num('cod_amount');                 if (cod.error)  return { ok: false, error: cod.error };
  const wt   = num('weight_kg', { max: 99999, dflt: null }); if (wt.error) return { ok: false, error: wt.error };
  const pkgs = num('packages_count', { max: BULK_MAX_PACKAGES, integer: true, dflt: 1 }); if (pkgs.error) return { ok: false, error: pkgs.error };
  // Optional drop-off pin: lets the fee use the zone and distance, as the order form's map does
  const pin = (key, max) => {
    if (!row[key]) return { value: null };
    const n = Number(row[key]);
    return Number.isFinite(n) && Math.abs(n) <= max ? { value: n } : { error: `${key} must be a number between -${max} and ${max}` };
  };
  const lat = pin('recipient_lat', 90);  if (lat.error) return { ok: false, error: lat.error };
  const lng = pin('recipient_lng', 180); if (lng.error) return { ok: false, error: lng.error };
  if ((lat.value == null) !== (lng.value == null)) {
    return { ok: false, error: 'recipient_lat and recipient_lng must both be set, or both left empty' };
  }
  // Fee and discount columns are ignored: merchant orders are priced from the pricing rules
  const { delivery_fee: _fee, discount: _discount, ...fields } = row;
  return {
    ok: true,
    value: {
      ...fields,
      order_type: orderType.value, category: category.value, payment_method: payment.value,
      cod_amount: payment.value === 'cod' ? cod.value : 0,   // COD only on cash-on-delivery rows
      recipient_lat: lat.value, recipient_lng: lng.value,
      weight_kg: wt.value || null, packages_count: Math.max(1, pkgs.value || 1),
    },
  };
}

// Readable per-row message for DB errors (raw SQL errors are logged, never returned).
function bulkRowDbError(err) {
  if (err?.code === 'ER_DATA_TOO_LONG') {
    const col = /column '([^']+)'/i.exec(err.sqlMessage || '')?.[1];
    return col ? `${col} is too long` : 'A value is too long';
  }
  if (['WARN_DATA_TRUNCATED', 'ER_TRUNCATED_WRONG_VALUE', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_WARN_DATA_OUT_OF_RANGE'].includes(err?.code)) {
    const col = /column '([^']+)'/i.exec(err.sqlMessage || '')?.[1];
    return col ? `Invalid value for ${col}` : 'Invalid value in this row';
  }
  return 'Could not create this order';
}

/* ── POST /bulk-import — CSV upload ───────────────────────────── */
// Each row is validated and inserted on its own: a bad row is reported in `failed` and the
// rest of the file still imports. Every row is priced like POST /orders (fee / discount columns
// are ignored); a row that can't be priced fails, one with no rule or zone fee gets fee 0.
router.post('/bulk-import', bulkUpload, async (req, res) => {
  try {
    try { await assertTakingOrders(req.tenantId, req.client); } catch (e) { if (e instanceof PauseError) return pausedReply(res, e); throw e; }
    if (!req.file) return res.status(400).json({ success: false, message: 'CSV file required' });

    const records = parseCsv(req.file.buffer.toString('utf-8'));
    if (records.length < 2) {
      return res.status(400).json({ success: false, message: 'CSV must have a header row and at least one data row' });
    }
    if (records.length - 1 > BULK_MAX_ROWS) {
      return res.status(400).json({ success: false, message: `Too many rows (max ${BULK_MAX_ROWS}). Split the file and import it in parts.` });
    }

    // Parse header ("Recipient Name" and recipient_name both work)
    const header = records[0].cells.map(h => h.trim().toLowerCase().replace(/['"]/g, '').replace(/\s+/g, '_'));
    const requiredCols = ['recipient_name', 'recipient_phone', 'recipient_address'];
    for (const col of requiredCols) {
      if (!header.includes(col)) {
        return res.status(400).json({ success: false, message: `Missing required column: ${col}` });
      }
    }

    // Financial config
    let finConfig;
    try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0 }; }

    // Validate every row first so the whole-file package cap can be checked before inserting.
    const validated = [];
    let totalPackages = 0;
    for (let i = 1; i < records.length; i++) {
      const raw = {};
      header.forEach((h, idx) => { raw[h] = (records[i].cells[idx] ?? '').trim(); });
      const v = validateBulkRow(raw);
      if (v.ok) totalPackages += v.value.packages_count;
      validated.push(v);
    }
    if (totalPackages > BULK_MAX_TOTAL_PACKAGES) {
      return res.status(400).json({
        success: false,
        message: `Too many packages in one file (${totalPackages}, max ${BULK_MAX_TOTAL_PACKAGES}). Split the file and import it in parts.`,
      });
    }
    // Every valid row becomes an order: they must all fit in what's left of the monthly limit
    const validCount = validated.filter((v) => v.ok).length;
    const room = await monthlyOrderRoom(req);
    if (validCount > room) {
      return res.status(403).json({
        success: false, code: 'ORDER_LIMIT_REACHED', remaining: room, valid_rows: validCount,
        message: room < 1
          ? ORDER_LIMIT_MSG
          : `This file has ${validCount} orders, but your delivery company can take only ${room} more this month. Import fewer rows, or contact them.`,
      });
    }

    const results = [];
    // Who pays the delivery fee on these orders (docs/fee-payer-2026-11): the merchant's own setting
    const bulkPayer = await merchantFeePayer(req.tenantId, req.client.id).catch(() => 'sender');
    const failed = [];
    let created = 0;
    let waitingOk = 0; // orders made over the credit limit, waiting for the courier's OK (release 1.8d-b2)
    const priceRow = batchPriceDelivery(req.tenantId);   // identical rows share one lookup
    const limits = await orderLimits(req.tenantId);      // Settings › Delivery: Max COD, max weight
    // Their standing discount, read once for the whole file
    const bulkDiscount = await merchantDiscount(req.tenantId, req.client.id).catch(() => null);

    for (let i = 1; i < records.length; i++) {
      const rowNum = i;                 // 1-based data row (header excluded)
      const line = records[i].line;     // line in the file (header = line 1)
      const v = validated[i - 1];
      if (!v.ok) {
        failed.push({ row: rowNum, line, error: v.error });
        results.push({ row: rowNum, line, success: false, error: v.error });
        continue;
      }
      const row = v.value;

      if (await refusedOutsideZones(req.tenantId, row.recipient_lat, row.recipient_lng).catch(() => false)) {
        failed.push({ row: rowNum, line, error: OUTSIDE_ZONES_MESSAGE });
        results.push({ row: rowNum, line, success: false, error: OUTSIDE_ZONES_MESSAGE });
        continue;
      }
      // Each of the row's packages is stored with the row's weight (below)
      const overLimit = await orderLimitError(req.tenantId, {
        payment_method: row.payment_method, cod_amount: row.cod_amount, weight_kg: row.weight_kg,
      }, [], { limits }).catch(() => null);
      if (overLimit) {
        failed.push({ row: rowNum, line, error: overLimit.message });
        results.push({ row: rowNum, line, success: false, error: overLimit.message });
        continue;
      }

      let pricing;
      try {
        pricing = await priceRow(merchantPriceInput(req.client, {
          order_type: row.order_type, payment_method: row.payment_method,
          weight_kg: row.weight_kg, cod_amount: row.cod_amount,
          recipient_lat: row.recipient_lat, recipient_lng: row.recipient_lng,
        }));
      } catch (priceErr) {
        console.error(`[ClientPortal] Bulk import row ${rowNum} (line ${line}) pricing error:`, priceErr.message);
        const error = 'Could not calculate the delivery fee for this row. Import it again in a moment.';
        failed.push({ row: rowNum, line, error });
        results.push({ row: rowNum, line, success: false, error });
        continue;
      }
      const fee = pricing.fee ?? 0;
      const rowDiscount = discountAmount(bulkDiscount, fee);

      let orderId = null;
      try {
        const fin = computeOrderFinancials({ deliveryFee: fee, discount: rowDiscount, codAmount: row.cod_amount, config: finConfig });
        const order_number = await uniqueOrderNumber(req.tenantId);
        const tracking_token = crypto.randomBytes(6).toString('hex').toUpperCase();

        const bulkRes = await execute(
          `INSERT INTO orders (tenant_id, order_number, client_id, zone_id, order_type, category,
            sender_name, sender_phone, sender_address,
            recipient_name, recipient_phone, recipient_email, recipient_address,
            recipient_area, recipient_emirate, recipient_lat, recipient_lng, weight_kg, description, special_instructions,
            payment_method, cod_amount, delivery_fee, discount, total_amount,
            commission_rate, commission_amount, vat_rate, vat_amount, platform_fee, net_payable,
            status, tracking_token, master_tracking, total_packages, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
          [req.tenantId, order_number, req.client.id, pricing.zone_id,
           row.order_type, row.category,
           row.sender_name || req.client.full_name, row.sender_phone || req.client.phone,
           row.sender_address || req.client.address_line1 || '',
           row.recipient_name, row.recipient_phone, row.recipient_email || null,
           row.recipient_address, row.recipient_area || null, row.recipient_emirate || 'Dubai',
           // The file's Notes column is the merchant's note for the driver (special_instructions), not the team's own note
           row.recipient_lat, row.recipient_lng, row.weight_kg, row.description || null, row.notes || null,
           row.payment_method, row.cod_amount, fee, rowDiscount, fin.totalAmount,
           fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
           tracking_token, tracking_token, row.packages_count, null]
        );
        orderId = bulkRes.insertId;

        // Auto-create packages for bulk-imported order (one multi-row INSERT per order)
        const pkgValues = [];
        const pkgParams = [];
        for (let s = 1; s <= row.packages_count; s++) {
          const pkgBarcode = `${tracking_token}-${s}`;
          pkgValues.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          pkgParams.push(req.tenantId, orderId, pkgBarcode, pkgBarcode, s,
            row.recipient_name, row.recipient_phone,
            row.recipient_address, row.recipient_area || null, row.recipient_emirate || 'Dubai',
            row.recipient_lat, row.recipient_lng,
            row.weight_kg, row.category, row.description || null,
            s === 1 ? row.cod_amount : 0, s === 1 ? fee : 0);
        }
        await execute(
          `INSERT INTO packages (tenant_id, order_id, barcode, tracking_number, sequence,
            recipient_name, recipient_phone, address, area, emirate, lat, lng,
            weight_kg, category, description, cod_amount, delivery_fee)
           VALUES ${pkgValues.join(', ')}`,
          pkgParams
        );

        // Creation entry for the tracking timeline (non-fatal); what the operator has to check about
        // the fee goes to the audit log
        try {
          await execute('INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
            [orderId, 'pending', req.user?.id || null, 'Order created (bulk import)']);
        } catch (_) { /* timeline falls back to created_at */ }
        const feeNote = feeLogNote(pricing);
        if (feeNote) {
          await logAudit({ tenantId: req.tenantId, userId: req.user?.id || null, action: 'order.fee_check', entityType: 'order', entityId: orderId,
            newValue: { reason: feeNote }, ip: req.ip });
        }

        // Who pays the delivery fee (docs/fee-payer-2026-11): the merchant's own setting
        if (bulkPayer === 'receiver') await setOrderFeePayer(req.tenantId, orderId, 'receiver').catch((e) => console.error('[ClientPortal] fee payer:', e.message));
        created++;
        // Over the credit limit with the switch on (release 1.8d-b2): made, and waits for the courier's OK
        const hold = await holdIfOver(req.tenantId, req.client.id, orderId).catch((e) => { console.error('[ClientPortal] credit hold:', e.message); return null; });
        if (hold) waitingOk++;
        notifyWhatsAppForOrder(orderId, 'pending', req.tenantId);
        dispatchOrderWebhooks({ tenantId: req.tenantId, orderId, status: 'pending', created: true });
        results.push({ row: rowNum, line, success: true, order_id: orderId, order_number, tracking_token, packages: row.packages_count,
                       delivery_fee: fee, fee_source: pricing.source, ...(hold ? { waiting_ok: true } : {}) });
      } catch (rowErr) {
        console.error(`[ClientPortal] Bulk import row ${rowNum} (line ${line}) error:`, rowErr.message);
        // Don't leave a half-created order (order without its packages) behind.
        if (orderId) {
          try {
            await execute('DELETE FROM packages WHERE order_id = ? AND tenant_id = ?', [orderId, req.tenantId]);
            await execute('DELETE FROM orders WHERE id = ? AND tenant_id = ?', [orderId, req.tenantId]);
          } catch (cleanupErr) {
            console.error('[ClientPortal] Bulk import cleanup error:', cleanupErr.message);
          }
        }
        const error = bulkRowDbError(rowErr);
        failed.push({ row: rowNum, line, error });
        results.push({ row: rowNum, line, success: false, error });
      }
    }

    return res.json({
      success: true,
      total: records.length - 1,
      created,
      waiting_ok: waitingOk,
      failed,
      results,
      // Legacy shape read by the merchant Bulk Import page: row = line in the file.
      data: { created, errors: failed.map(f => ({ row: f.line, message: f.error })) },
      message: `${created} orders created, ${failed.length} failed`,
    });
  } catch (err) {
    console.error('[ClientPortal] Bulk import error:', err);
    return res.status(500).json({ success: false, message: 'Bulk import failed' });
  }
});

/* ══════════════════════════════════════════════════════════════════════════════
 * ═══  C.4 — DASHBOARD STATS  ════════════════════════════════════════════════
 * ══════════════════════════════════════════════════════════════════════════════ */

router.get('/stats', async (req, res) => {
  try {
    const cid = req.client.id;
    const tid = req.tenantId;

    // Overall stats
    const [overall] = await query(
      `SELECT
         COUNT(*) as total_orders,
         SUM(status = 'pending')    as pending,
         SUM(status = 'confirmed')  as confirmed,
         SUM(status = 'assigned')   as assigned,
         SUM(status = 'accepted')   as accepted,
         SUM(status = 'picked_up')  as picked_up,
         SUM(status = 'in_transit') as in_transit,
         SUM(status = 'out_for_delivery') as out_for_delivery,
         SUM(status = 'pickup_assigned') as pickup_assigned,
         SUM(status = 'delivery_assigned') as delivery_assigned,
         SUM(status = 'delivered')  as delivered,
         SUM(status = 'failed')     as failed,
         SUM(status = 'returned')   as returned,
         SUM(status = 'cancelled')  as cancelled,
         COALESCE(SUM(delivery_fee), 0)                        as total_delivery_fees,
         COALESCE(SUM(CASE WHEN payment_method='cod' THEN cod_amount ELSE 0 END), 0) as total_cod,
         COALESCE(SUM(total_amount), 0) as total_spend
       FROM orders WHERE client_id = ? AND tenant_id = ?`,
      [cid, tid]
    );

    // Today's stats
    const [today] = await query(
      `SELECT
         COUNT(*) as orders_today,
         SUM(status = 'delivered') as delivered_today,
         SUM(status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')) as in_progress_today
       FROM orders WHERE client_id = ? AND tenant_id = ? AND DATE(created_at) = CURDATE()`,
      [cid, tid]
    );

    // This month
    const [month] = await query(
      `SELECT
         COUNT(*) as orders_this_month,
         COALESCE(SUM(total_amount), 0) as spend_this_month
       FROM orders WHERE client_id = ? AND tenant_id = ?
         AND YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE())`,
      [cid, tid]
    );

    // Recent 7 days daily breakdown
    const dailyBreakdown = await query(
      `SELECT DATE(created_at) as date, COUNT(*) as count, SUM(status='delivered') as delivered
       FROM orders WHERE client_id = ? AND tenant_id = ? AND created_at >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)
       GROUP BY DATE(created_at) ORDER BY date ASC`,
      [cid, tid]
    );

    return res.json({
      success: true,
      data: {
        ...overall,
        ...today,
        ...month,
        daily_breakdown: dailyBreakdown,
      },
    });
  } catch (err) {
    console.error('[ClientPortal] Stats error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

/* ══════════════════════════════════════════════════════════════════════════════
 * ═══  C.5 — FINANCIAL ENDPOINTS  ════════════════════════════════════════════
 * ══════════════════════════════════════════════════════════════════════════════ */

/* ── GET /invoices — client's invoices ────────────────────────── */
router.get('/invoices', async (req, res) => {
  try {
    await applyFailedDeliveryBilling(req.tenantId); // failed deliveries at the company's charge, as it sees them
    await markOverdueInvoices(req.tenantId); // past their due date: Overdue, as the company sees them
    // Order fee invoices on a weekly or monthly invoice (release 2.1e-a) show as that invoice ("p" + its id), and the
    // credit notes on them are counted in it
    await ensurePeriodInvoiceSchema();
    const invoices = await query(
      `SELECT i.id, i.invoice_number, i.client_id, i.order_id, COALESCE(i.invoice_type, 'invoice') AS invoice_type,
              i.subtotal, i.tax_amount, i.total_amount, i.amount_paid, i.currency, i.status, i.due_date, i.created_at,
              orig.invoice_number AS original_number
       FROM invoices i
       LEFT JOIN invoices orig ON orig.id = i.original_invoice_id AND orig.tenant_id = i.tenant_id
       WHERE i.client_id = ? AND i.tenant_id = ? AND i.status NOT IN ('draft','void','cancelled')
         AND i.period_invoice_id IS NULL AND orig.period_invoice_id IS NULL
       ORDER BY i.created_at DESC`,
      [req.client.id, req.tenantId]
    );
    const periods = await portalPeriodRows(req.tenantId, req.client.id);
    const all = [...periods, ...invoices].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return res.json({ success: true, data: all });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch invoices' });
  }
});

/* ── GET /invoices/:id/pdf — download invoice PDF ─────────────── */
router.get('/invoices/:id/pdf', async (req, res) => {
  try {
    // A weekly or monthly invoice (release 2.1e-a): its PDF in the words the company last sent it with
    const period = /^p(\d+)$/.exec(String(req.params.id));
    if (period) {
      const document = await periodInvoice(req.tenantId, Number(period[1])).catch(() => null);
      if (!document || Number(document.client_id) !== Number(req.client.id)) return res.status(404).json({ success: false, message: 'Invoice not found' });
      const words = await docWords(req.tenantId);
      const pdf = await buildPeriodInvoicePdf({ ...await invoiceDocParts(req.tenantId, document.id, document), labels: words.labels, lang: words.lang });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${document.number}.pdf"`);
      return res.send(pdf);
    }
    const [invoice] = await query(
      'SELECT * FROM invoices WHERE id = ? AND client_id = ? AND tenant_id = ?',
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    // The public PDF route takes the signed "<tenant>-<invoice>-<hmac>" token (same one as the invoice QR code)
    return res.redirect(`/api/invoices/public/${generatePublicToken(req.tenantId, invoice.id)}/pdf`);
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to get invoice PDF' });
  }
});

/* ── Statement of account (lib/merchant-statement.js): the merchant's own lines ── */
const statementFailed = (res, err) => {
  if (err instanceof StatementError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error('[ClientPortal] statement:', err.message);
  return res.status(500).json({ success: false, message: 'Failed to load the statement' });
};

// GET /statement?from&to[&format=csv]
router.get('/statement', async (req, res) => {
  try {
    await applyFailedDeliveryBilling(req.tenantId);
    const st = await merchantStatement({ tenantId: req.tenantId, clientId: req.client.id, from: req.query.from, to: req.query.to });
    if (req.query.format === 'csv') {
      const csv = statementCsv(st);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', disposition(statementStem(st), 'csv', csv.name.replace(/\.csv$/, '')));
      return res.send(csv.content);
    }
    return res.json({ success: true, data: st });
  } catch (err) { return statementFailed(res, err); }
});

// POST /statement/pdf?from&to { labels, lang }
router.post('/statement/pdf', async (req, res) => {
  try {
    await applyFailedDeliveryBilling(req.tenantId);
    const st = await merchantStatement({ tenantId: req.tenantId, clientId: req.client.id, from: req.query.from, to: req.query.to });
    const labels = req.body?.labels && typeof req.body.labels === 'object' ? req.body.labels : {};
    const pdf = await buildMerchantStatementPdf({ statement: st, labels, lang: String(req.body?.lang || 'en').slice(0, 8) });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', disposition(statementStem(st), 'pdf', statementCsv(st).name.replace(/\.csv$/, '')));
    return res.send(pdf);
  } catch (err) { return statementFailed(res, err); }
});

/* ── GET /wallet — client wallet balance ─────────────────────── */
router.get('/wallet', async (req, res) => {
  try {
    // The wallets table is the courier company's own wallet (one per tenant), so it is not
    // shown to merchants. Their view is built from their own orders only: the COD collected from
    // their customers. The company's internal cash moves for those orders (driver hand-ins
    // cod_settled / cod_unsettled) showed here as money taken from the merchant.
    const transactions = await query(
      `SELECT wt.id, wt.type, wt.amount, wt.description, wt.reference, wt.order_id, wt.created_at, o.order_number
       FROM wallet_transactions wt
       JOIN orders o ON o.id = wt.order_id AND o.tenant_id = wt.tenant_id
       WHERE wt.tenant_id = ? AND o.client_id = ? AND wt.type = 'cod_collected'
       ORDER BY wt.created_at DESC LIMIT 50`,
      [req.tenantId, req.client.id]
    );

    // Payouts: COD the company received for the merchant, less the delivery fees it settled
    let statement = null;
    let payouts = [];
    try {
      const [balance] = await merchantBalances(req.tenantId, req.client.id);
      const [totals] = await query(
        'SELECT COALESCE(SUM(amount), 0) AS paid_total, COALESCE(SUM(fees_applied), 0) AS fees_total FROM merchant_payouts WHERE tenant_id = ? AND client_id = ? AND voided_at IS NULL',
        [req.tenantId, req.client.id]
      );
      statement = {
        cod_received: balance?.cod_received || 0, fees_to_deduct: balance?.fees_settled || 0, due_to_you: balance?.payable || 0,
        // fees the cash doesn't cover (refunds waiting for a later payout are shown on their own)
        fees_outstanding: Math.max(0, Math.round(((balance?.fees_due || 0) - (balance?.cod_received || 0)) * 100) / 100),
        refunds_to_deduct: balance?.refunds_applied || 0, refunds_due: balance?.refunds_due || 0,
        cod_with_drivers: balance?.cod_with_drivers || 0,
        paid_total: Number(totals?.paid_total) || 0, fees_paid_from_cod: Number(totals?.fees_total) || 0,
        last_payout_at: balance?.last_payout_at || null,
      };
      // An undone payout never happened for the shipper; a part payment says so (Nov 22 2026)
      payouts = (await listPayouts(req.tenantId, { clientId: req.client.id, limit: 20, live: true })).map(p => ({
        id: p.id, cod_total: p.cod_total, fees_applied: p.fees_applied, refunds_applied: p.refunds_applied, amount: p.amount, method: p.method,
        reference: p.reference, order_count: p.order_count, created_at: p.created_at, part: !!p.part, part_paid_applied: p.part_paid_applied || 0,
      }));
    } catch (e) {
      console.error('[ClientPortal] payout statement:', e.message);
    }

    // The merchant's COD money by stage: collected from customers (delivered), already handed
    // by the driver to the courier company (cod_collected = 2), and still to be collected
    const [codBalance] = await query(
      `SELECT
         COALESCE(SUM(CASE WHEN status='delivered' THEN cod_amount ELSE 0 END), 0) as total_cod_collected,
         COALESCE(SUM(CASE WHEN status='delivered' AND cod_collected = 2 THEN cod_amount ELSE 0 END), 0) as cod_with_courier,
         COALESCE(SUM(CASE WHEN status NOT IN ('delivered','cancelled','failed','returned') THEN cod_amount ELSE 0 END), 0) as cod_pending
       FROM orders WHERE client_id = ? AND tenant_id = ? AND payment_method = 'cod'`,
      [req.client.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        transactions,
        cod_balance: codBalance,
        statement,
        payouts,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch wallet info' });
  }
});

/* ── GET /cod-summary — COD collection status ─────────────────── */
router.get('/cod-summary', async (req, res) => {
  try {
    const [summary] = await query(
      `SELECT
         COUNT(*) as total_cod_orders,
         SUM(status='delivered')    as delivered,
         SUM(status IN ('assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery')) as in_progress,
         SUM(status='pending' OR status='confirmed')  as pending_pickup,
         COALESCE(SUM(CASE WHEN payment_method='cod' THEN cod_amount ELSE 0 END), 0) as total_cod_amount,
         COALESCE(SUM(CASE WHEN payment_method='cod' AND status='delivered' THEN cod_amount ELSE 0 END), 0) as collected,
         COALESCE(SUM(CASE WHEN payment_method='cod' AND status NOT IN ('delivered','cancelled','failed','returned') THEN cod_amount ELSE 0 END), 0) as outstanding
       FROM orders
       WHERE client_id = ? AND tenant_id = ? AND payment_method = 'cod'`,
      [req.client.id, req.tenantId]
    );

    // Recent COD orders
    const recentCOD = await query(
      `SELECT id, order_number, status, cod_amount, recipient_name, created_at
       FROM orders
       WHERE client_id = ? AND tenant_id = ? AND payment_method = 'cod'
       ORDER BY created_at DESC LIMIT 20`,
      [req.client.id, req.tenantId]
    );

    return res.json({ success: true, data: { ...summary, recent_orders: recentCOD } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch COD summary' });
  }
});

/* ══════════════════════════════════════════════════════════════════════════════
 * ═══  PROFILE & SETTINGS  ═══════════════════════════════════════════════════
 * ══════════════════════════════════════════════════════════════════════════════ */

/* ── GET /profile — merchant profile ─────────────────────────── */
router.get('/profile', async (req, res) => {
  try {
    // Their tries and days at the hub, read only (release 1.8d-c, D137)
    const rules = await merchantRules(req.tenantId, req.client.id).catch(() => null);
    // Where their sign up stands (release 1.8e, R7): the waiting page and banner read it, and the portal opens in full
    // once it reads 'approved'. The company's name and phone are for "Call them" and "WhatsApp them".
    const [contact, [made]] = await Promise.all([
      companyContact(req.tenantId).catch(() => ({})),
      query('SELECT UNIX_TIMESTAMP(created_at) AS ts FROM clients WHERE id = ? AND tenant_id = ?', [req.client.id, req.tenantId]).catch(() => []),
    ]);
    const signup = {
      approval: req.client.approval, company: contact.name ?? null, phone: contact.phone ?? null,
      signed_up_at: made?.ts ? new Date(Number(made.ts) * 1000).toISOString() : null,
    };
    return res.json({ success: true, data: { ...merchantSafe(req.client), pause: await portalPause(req.tenantId, req.client),
      delivery_rules: rules ? { tries: rules.tries, hub_days: rules.hub_days } : null, signup } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch profile' });
  }
});

/* ── PUT /profile — update merchant profile ──────────────────── */
router.put('/profile', async (req, res) => {
  try {
    const {
      full_name, company_name, phone_alt,
      address_line1, address_line2, area, city, emirate,
    } = req.body;

    await execute(
      `UPDATE clients SET
        full_name = COALESCE(?, full_name),
        company_name = COALESCE(?, company_name),
        phone_alt = ?,
        address_line1 = COALESCE(?, address_line1),
        address_line2 = IF(?, ?, address_line2),
        area = COALESCE(?, area),
        city = COALESCE(?, city),
        emirate = COALESCE(?, emirate)
       WHERE id = ? AND tenant_id = ?`,
      [full_name || null, company_name || null, phone_alt || null,
       address_line1 || null,
       // address_line2 changes only when the form sends it (the settings page doesn't)
       address_line2 !== undefined ? 1 : 0, address_line2 || null,
       area || null, city || null, emirate || null, req.client.id, req.tenantId]
    );

    // The portal header shows the login's name (users.full_name), so keep it in step
    if (full_name && req.client.user_id) {
      await execute('UPDATE users SET full_name = ? WHERE id = ? AND tenant_id = ?', [full_name, req.client.user_id, req.tenantId]);
    }

    const [updated] = await query('SELECT * FROM clients WHERE id = ?', [req.client.id]);
    return res.json({ success: true, data: merchantSafe(updated) });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update profile' });
  }
});

/* ── GET /saved-addresses — pickup address book ──────────────── */
router.get('/saved-addresses', async (req, res) => {
  try {
    // Ensure table exists
    try {
      await execute(`CREATE TABLE IF NOT EXISTS client_saved_addresses (
        id INT AUTO_INCREMENT PRIMARY KEY,
        client_id INT NOT NULL,
        tenant_id INT NOT NULL,
        label VARCHAR(100) NOT NULL,
        contact_name VARCHAR(255),
        contact_phone VARCHAR(50),
        address_line1 VARCHAR(500) NOT NULL,
        area VARCHAR(100),
        city VARCHAR(100),
        emirate VARCHAR(50) DEFAULT 'Dubai',
        lat DECIMAL(10,7),
        lng DECIMAL(10,7),
        is_default TINYINT(1) DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (client_id) REFERENCES clients(id)
      )`);
    } catch { /* exists */ }

    const addresses = await query(
      'SELECT * FROM client_saved_addresses WHERE client_id = ? AND tenant_id = ? ORDER BY is_default DESC, label ASC',
      [req.client.id, req.tenantId]
    );
    return res.json({ success: true, data: addresses });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch addresses' });
  }
});

/* ── POST /saved-addresses — add a pickup address ────────────── */
router.post('/saved-addresses', async (req, res) => {
  try {
    // The region is what they picked or nothing: no Dubai default (release 1.8e, country aware)
    const { label, contact_name, contact_phone, address_line1, area, city, emirate, lat, lng, is_default } = req.body;
    if (!label || !address_line1) {
      return res.status(400).json({ success: false, message: 'Label and address required' });
    }
    // A sign up that waits for the OK keeps at most 30 (release 1.8e, R7)
    if (req.client.approval !== 'approved') {
      const [saved] = await query('SELECT COUNT(*) AS n FROM client_saved_addresses WHERE client_id = ? AND tenant_id = ?',
        [req.client.id, req.tenantId]);
      if (Number(saved?.n) >= WAITING_MAX_ADDRESSES) {
        return res.status(400).json({ success: false, code: 'TOO_MANY_ADDRESSES',
          message: `You can save up to ${WAITING_MAX_ADDRESSES} pickup addresses while you wait for the OK.` });
      }
    }

    if (is_default) {
      await execute('UPDATE client_saved_addresses SET is_default = 0 WHERE client_id = ? AND tenant_id = ?',
        [req.client.id, req.tenantId]);
    }

    const result = await execute(
      `INSERT INTO client_saved_addresses (client_id, tenant_id, label, contact_name, contact_phone, address_line1, area, city, emirate, lat, lng, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.client.id, req.tenantId, label, contact_name || null, contact_phone || null,
       address_line1, area || null, city || null, emirate || null, lat || null, lng || null, is_default ? 1 : 0]
    );

    const [addr] = await query('SELECT * FROM client_saved_addresses WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: addr });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to save address' });
  }
});

/* ── PUT /saved-addresses/:id — update a pickup address ──────── */
router.put('/saved-addresses/:id', async (req, res) => {
  try {
    const [existing] = await query(
      'SELECT * FROM client_saved_addresses WHERE id = ? AND client_id = ? AND tenant_id = ?',
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Address not found' });

    const { label, contact_name, contact_phone, address_line1, area, city, emirate, lat, lng, is_default } = req.body;
    if (!label || !address_line1) {
      return res.status(400).json({ success: false, message: 'Label and address required' });
    }

    if (is_default) {
      await execute('UPDATE client_saved_addresses SET is_default = 0 WHERE client_id = ? AND tenant_id = ?',
        [req.client.id, req.tenantId]);
    }

    await execute(
      `UPDATE client_saved_addresses SET
        label = ?, contact_name = ?, contact_phone = ?, address_line1 = ?,
        area = ?, city = ?, emirate = ?, lat = ?, lng = ?, is_default = ?
       WHERE id = ? AND client_id = ? AND tenant_id = ?`,
      // An empty region stays empty (release 1.8e): no Dubai default
      [label, contact_name || null, contact_phone || null, address_line1,
       area || null, city || null, emirate || null, lat || null, lng || null,
       is_default ? 1 : 0, req.params.id, req.client.id, req.tenantId]
    );

    const [updated] = await query('SELECT * FROM client_saved_addresses WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: updated });
  } catch (err) {
    console.error('[ClientPortal] Update address error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update address' });
  }
});

/* ── DELETE /saved-addresses/:id ─────────────────────────────── */
router.delete('/saved-addresses/:id', async (req, res) => {
  try {
    await execute(
      'DELETE FROM client_saved_addresses WHERE id = ? AND client_id = ? AND tenant_id = ?',
      [req.params.id, req.client.id, req.tenantId]
    );
    return res.json({ success: true, message: 'Address deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete address' });
  }
});

export default router;
