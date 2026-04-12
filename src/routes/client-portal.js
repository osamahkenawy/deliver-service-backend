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

const router = express.Router();
router.use(authMiddleware);

// Multer for CSV upload
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

/* ──────────────────────────────────────────────────────────────
 * Helper — resolve the client record for the authenticated user
 * ────────────────────────────────────────────────────────────── */
async function getClientForUser(userId, tenantId) {
  const [client] = await query(
    'SELECT * FROM clients WHERE user_id = ? AND tenant_id = ?',
    [userId, tenantId]
  );
  return client || null;
}

/* ──────────────────────────────────────────────────────────────
 * Middleware — inject req.client on every request
 * ────────────────────────────────────────────────────────────── */
router.use(async (req, res, next) => {
  try {
    const client = await getClientForUser(req.user.id, req.tenantId);
    if (!client) {
      return res.status(404).json({ success: false, message: 'Merchant profile not found' });
    }
    req.client = client;
    next();
  } catch (err) {
    console.error('[ClientPortal] Client lookup error:', err);
    return res.status(500).json({ success: false, message: 'Internal error' });
  }
});

/* ─────────────────────────────────────────────────────────────────────────────
 * helper: generate an order number like TRS-2506-XXXX
 * ───────────────────────────────────────────────────────────────────────────── */
function genOrderNumber() {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `TRS-${yy}${mm}-${rand}`;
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
              o.payment_method, o.cod_amount, o.delivery_fee, o.discount, o.total_amount,
              o.tracking_token, o.awb_number, o.created_at, o.scheduled_at, o.delivered_at,
              d.full_name as driver_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       ${where}
       ORDER BY o.${sortCol} ${sortDir}
       LIMIT ${lim} OFFSET ${offset}`,
      params
    );

    return res.json({
      success: true,
      data: orders,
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

    return res.json({ success: true, data: { ...order, timeline, items, packages } });
  } catch (err) {
    console.error('[ClientPortal] Order detail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

/* ── POST /orders — create new order ─────────────────────────── */
router.post('/orders', async (req, res) => {
  try {
    const {
      zone_id, order_type = 'standard', category = 'parcel',
      sender_name, sender_phone, sender_address, sender_lat, sender_lng,
      recipient_name, recipient_phone, recipient_email, recipient_address, recipient_area,
      recipient_emirate = 'Dubai', recipient_lat, recipient_lng,
      weight_kg, dimensions, description, special_instructions, scheduled_at,
      payment_method = 'cod', cod_amount = 0, delivery_fee = 0,
      discount = 0, items = [], notes,
      pregenerated_token
    } = req.body;

    // Auto-fill sender from client profile if not provided
    const _sender_name = sender_name || req.client.full_name || req.client.company_name;
    const _sender_phone = sender_phone || req.client.phone;
    const _sender_address = sender_address || req.client.address_line1 || '';

    if (!recipient_name || !recipient_phone || !recipient_address) {
      return res.status(400).json({ success: false, message: 'Recipient name, phone and address required' });
    }

    // Validate ENUM fields
    const VALID_ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];
    const VALID_CATEGORIES = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
    const VALID_PAY_METHODS = ['cod', 'prepaid', 'credit', 'wallet'];

    const _order_type = VALID_ORDER_TYPES.includes(order_type) ? order_type : 'standard';
    const _category = VALID_CATEGORIES.includes(category) ? category : 'parcel';
    const _payment_method = VALID_PAY_METHODS.includes(payment_method) ? payment_method : 'cod';

    // Coerce numeric fields
    const _cod_amount = parseFloat(cod_amount) || 0;
    const _delivery_fee = parseFloat(delivery_fee) || 0;
    const _discount = parseFloat(discount) || 0;
    const _weight_kg = parseFloat(weight_kg) || null;

    // Financial engine
    let finConfig;
    try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0 }; }
    const fin = computeOrderFinancials({
      deliveryFee: _delivery_fee,
      discount: _discount,
      codAmount: _cod_amount,
      config: finConfig,
    });

    const order_number = genOrderNumber();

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
      [req.tenantId, order_number, req.client.id, zone_id || null, _order_type, _category,
       _sender_name, _sender_phone, _sender_address, sender_lat || null, sender_lng || null,
       recipient_name, recipient_phone, recipient_email || null, recipient_address, recipient_area || null, recipient_emirate,
       recipient_lat || null, recipient_lng || null, _weight_kg, dimensions || null,
       description || null, special_instructions || null, scheduled_at || null,
       _payment_method, _cod_amount, _delivery_fee, _discount, fin.totalAmount,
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

    // Status log
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [orderId, 'pending', `client:${req.client.id}`, 'Order created by merchant']
    );

    const [newOrder] = await query('SELECT * FROM orders WHERE id = ?', [orderId]);

    // ── AUTO-CREATE DEFAULT PACKAGE ──
    let createdPackages = [];
    const { packages: inlinePackages, packages_count } = req.body;
    const numPkgs = Array.isArray(inlinePackages) ? inlinePackages.length : (parseInt(packages_count) || 1);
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
            req.tenantId, orderId, pkgBarcode, pkgBarcode, seq,
            pkg?.recipient_name || newOrder.recipient_name,
            pkg?.recipient_phone || newOrder.recipient_phone,
            pkg?.recipient_email || newOrder.recipient_email || null,
            pkg?.address || newOrder.recipient_address,
            pkg?.area || newOrder.recipient_area || null,
            pkg?.emirate || newOrder.recipient_emirate || 'Dubai',
            pkg?.lat || newOrder.recipient_lat || null,
            pkg?.lng || newOrder.recipient_lng || null,
            pkg?.weight_kg ? parseFloat(pkg.weight_kg) : (newOrder.weight_kg || null),
            pkg?.category || newOrder.category || 'parcel',
            pkg?.description || newOrder.description || null,
            pkg?.special_instructions || newOrder.special_instructions || null,
            parseFloat(pkg?.cod_amount) || (i === 0 ? parseFloat(newOrder.cod_amount) || 0 : 0),
            parseFloat(pkg?.delivery_fee) || (i === 0 ? parseFloat(newOrder.delivery_fee) || 0 : 0),
          ]
        );
      }
      createdPackages = await query(
        'SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC', [orderId]
      );
    } catch (pkgErr) {
      console.error('[ClientPortal] Package creation error:', pkgErr.message);
    }

    return res.status(201).json({ success: true, data: { ...newOrder, packages: createdPackages } });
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
      notes = existing.notes,
    } = req.body;

    await execute(
      `UPDATE orders SET
        recipient_name=?, recipient_phone=?, recipient_email=?, recipient_address=?,
        recipient_area=?, recipient_emirate=?, weight_kg=?, dimensions=?,
        description=?, special_instructions=?, payment_method=?, cod_amount=?, notes=?,
        updated_at=NOW()
       WHERE id = ? AND client_id = ? AND tenant_id = ?`,
      [recipient_name, recipient_phone, recipient_email, recipient_address,
       recipient_area, recipient_emirate, parseFloat(weight_kg) || null, dimensions,
       description, special_instructions, payment_method, parseFloat(cod_amount) || 0, notes,
       req.params.id, req.client.id, req.tenantId]
    );

    const [updated] = await query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: updated });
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

    await execute('UPDATE orders SET status = "cancelled", updated_at = NOW() WHERE id = ?', [order.id]);
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [order.id, 'cancelled', `client:${req.client.id}`, 'Cancelled by merchant']
    );

    return res.json({ success: true, message: 'Order cancelled' });
  } catch (err) {
    console.error('[ClientPortal] Cancel order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel order' });
  }
});

/* ── GET /orders/:id/label — download shipping label PDF ───────── */
router.get('/orders/:id/label', async (req, res) => {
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
    await generateShippingLabelPDF(res, { orders: [order], tenant, template });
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
              o.payment_method, o.cod_amount, o.delivery_fee, o.total_amount,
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
                  o.payment_method, o.cod_amount, o.delivery_fee, o.total_amount,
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
        'SELECT id, barcode, tracking_number, sequence, description, weight, status FROM packages WHERE order_id = ? ORDER BY sequence ASC',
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

/* ── GET /orders/:id/packages/:pkgId/label — per-package label PDF ── */
router.get('/orders/:id/packages/:pkgId/label', async (req, res) => {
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
      await generateShippingLabelPDF(res, { orders: [labelOrder], tenant, template: null });
    } catch (labelErr) {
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

/* ── POST /bulk-import — CSV upload ───────────────────────────── */
router.post('/bulk-import', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'CSV file required' });

    const csvText = req.file.buffer.toString('utf-8');
    const lines = csvText.split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) {
      return res.status(400).json({ success: false, message: 'CSV must have a header row and at least one data row' });
    }

    // Parse header
    const header = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/['"]/g, ''));
    const requiredCols = ['recipient_name', 'recipient_phone', 'recipient_address'];
    for (const col of requiredCols) {
      if (!header.includes(col)) {
        return res.status(400).json({ success: false, message: `Missing required column: ${col}` });
      }
    }

    // Financial config
    let finConfig;
    try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0 }; }

    const results = { created: 0, errors: [] };

    for (let i = 1; i < lines.length; i++) {
      try {
        const values = lines[i].split(',').map(v => v.trim().replace(/^["']|["']$/g, ''));
        const row = {};
        header.forEach((h, idx) => { row[h] = values[idx] || ''; });

        if (!row.recipient_name || !row.recipient_phone || !row.recipient_address) {
          results.errors.push({ row: i + 1, message: 'Missing required fields' });
          continue;
        }

        const _cod = parseFloat(row.cod_amount) || 0;
        const _fee = parseFloat(row.delivery_fee) || 0;
        const _disc = parseFloat(row.discount) || 0;
        const fin = computeOrderFinancials({ deliveryFee: _fee, discount: _disc, codAmount: _cod, config: finConfig });

        const order_number = genOrderNumber();
        const tracking_token = crypto.randomBytes(6).toString('hex').toUpperCase();

        const bulkRes = await execute(
          `INSERT INTO orders (tenant_id, order_number, client_id, order_type, category,
            sender_name, sender_phone, sender_address,
            recipient_name, recipient_phone, recipient_email, recipient_address,
            recipient_area, recipient_emirate, weight_kg, description,
            payment_method, cod_amount, delivery_fee, discount, total_amount,
            commission_rate, commission_amount, vat_rate, vat_amount, platform_fee, net_payable,
            status, tracking_token, master_tracking, total_packages, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
          [req.tenantId, order_number, req.client.id,
           row.order_type || 'standard', row.category || 'parcel',
           row.sender_name || req.client.full_name, row.sender_phone || req.client.phone,
           row.sender_address || req.client.address_line1 || '',
           row.recipient_name, row.recipient_phone, row.recipient_email || null,
           row.recipient_address, row.recipient_area || null, row.recipient_emirate || 'Dubai',
           parseFloat(row.weight_kg) || null, row.description || null,
           row.payment_method || 'cod', _cod, _fee, _disc, fin.totalAmount,
           fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
           tracking_token, tracking_token, parseInt(row.packages_count) || 1, row.notes || null]
        );

        // Auto-create packages for bulk-imported order
        const bulkOrderId = bulkRes.insertId;
        const numBulkPkgs = parseInt(row.packages_count) || 1;
        for (let s = 1; s <= numBulkPkgs; s++) {
          const pkgBarcode = `${tracking_token}-${s}`;
          await execute(
            `INSERT INTO packages (tenant_id, order_id, barcode, tracking_number, sequence,
              recipient_name, recipient_phone, address, area, emirate,
              weight_kg, category, description, cod_amount, delivery_fee)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [req.tenantId, bulkOrderId, pkgBarcode, pkgBarcode, s,
             row.recipient_name, row.recipient_phone,
             row.recipient_address, row.recipient_area || null, row.recipient_emirate || 'Dubai',
             parseFloat(row.weight_kg) || null, row.category || 'parcel', row.description || null,
             s === 1 ? _cod : 0, s === 1 ? _fee : 0]
          );
        }
        results.created++;
      } catch (rowErr) {
        results.errors.push({ row: i + 1, message: rowErr.message });
      }
    }

    return res.json({
      success: true,
      data: results,
      message: `${results.created} orders created, ${results.errors.length} errors`,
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
         SUM(status = 'in_transit' OR status = 'picked_up' OR status = 'assigned' OR status = 'accepted') as in_progress_today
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
    const invoices = await query(
      `SELECT id, invoice_number, client_id, order_id,
              subtotal, tax_amount, total_amount, status, due_date, created_at
       FROM invoices
       WHERE client_id = ? AND tenant_id = ?
       ORDER BY created_at DESC`,
      [req.client.id, req.tenantId]
    );
    return res.json({ success: true, data: invoices });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch invoices' });
  }
});

/* ── GET /invoices/:id/pdf — download invoice PDF ─────────────── */
router.get('/invoices/:id/pdf', async (req, res) => {
  try {
    const [invoice] = await query(
      'SELECT * FROM invoices WHERE id = ? AND client_id = ? AND tenant_id = ?',
      [req.params.id, req.client.id, req.tenantId]
    );
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    // Redirect to the existing public invoice PDF endpoint
    return res.redirect(`/api/invoices/public/${invoice.id}/pdf?access_token=${invoice.access_token || ''}`);
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to get invoice PDF' });
  }
});

/* ── GET /wallet — client wallet balance ─────────────────────── */
router.get('/wallet', async (req, res) => {
  try {
    // Find wallet transactions related to this client
    const [wallet] = await query(
      'SELECT * FROM wallets WHERE tenant_id = ?',
      [req.tenantId]
    );

    const transactions = await query(
      `SELECT wt.* FROM wallet_transactions wt
       WHERE wt.tenant_id = ? AND wt.order_id IN (
         SELECT id FROM orders WHERE client_id = ?
       )
       ORDER BY wt.created_at DESC LIMIT 50`,
      [req.tenantId, req.client.id]
    );

    // Client COD balance (delivered orders COD - already settled)
    const [codBalance] = await query(
      `SELECT
         COALESCE(SUM(CASE WHEN status='delivered' AND payment_method='cod' THEN cod_amount ELSE 0 END), 0) as total_cod_collected,
         COALESCE(SUM(CASE WHEN status='delivered' AND payment_method='cod' AND cod_collected=1 THEN cod_amount ELSE 0 END), 0) as cod_settled
       FROM orders WHERE client_id = ? AND tenant_id = ?`,
      [req.client.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        wallet_balance: wallet?.balance || 0,
        transactions,
        cod_balance: codBalance,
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
         SUM(status='in_transit' OR status='assigned' OR status='accepted' OR status='picked_up') as in_progress,
         SUM(status='pending' OR status='confirmed')  as pending_pickup,
         COALESCE(SUM(CASE WHEN payment_method='cod' THEN cod_amount ELSE 0 END), 0) as total_cod_amount,
         COALESCE(SUM(CASE WHEN payment_method='cod' AND status='delivered' THEN cod_amount ELSE 0 END), 0) as collected,
         COALESCE(SUM(CASE WHEN payment_method='cod' AND status!='delivered' AND status!='cancelled' THEN cod_amount ELSE 0 END), 0) as outstanding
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
    return res.json({ success: true, data: req.client });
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
        address_line2 = ?,
        area = COALESCE(?, area),
        city = COALESCE(?, city),
        emirate = COALESCE(?, emirate)
       WHERE id = ? AND tenant_id = ?`,
      [full_name || null, company_name || null, phone_alt || null,
       address_line1 || null, address_line2 || null, area || null,
       city || null, emirate || null, req.client.id, req.tenantId]
    );

    const [updated] = await query('SELECT * FROM clients WHERE id = ?', [req.client.id]);
    return res.json({ success: true, data: updated });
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
    const { label, contact_name, contact_phone, address_line1, area, city, emirate = 'Dubai', lat, lng, is_default } = req.body;
    if (!label || !address_line1) {
      return res.status(400).json({ success: false, message: 'Label and address required' });
    }

    if (is_default) {
      await execute('UPDATE client_saved_addresses SET is_default = 0 WHERE client_id = ? AND tenant_id = ?',
        [req.client.id, req.tenantId]);
    }

    const result = await execute(
      `INSERT INTO client_saved_addresses (client_id, tenant_id, label, contact_name, contact_phone, address_line1, area, city, emirate, lat, lng, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.client.id, req.tenantId, label, contact_name || null, contact_phone || null,
       address_line1, area || null, city || null, emirate, lat || null, lng || null, is_default ? 1 : 0]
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
      [label, contact_name || null, contact_phone || null, address_line1,
       area || null, city || null, emirate || 'Dubai', lat || null, lng || null,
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
