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

const router = express.Router();

// ── Helper: pick tenant-scoped rows ──────────────────────────
const tenantQ = (sql, params, req) => query(sql, [...params, req.tenantId]);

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
    const { page = 1, limit = 50, status, from, to, tracking_token } = req.query;
    const offset = (Math.max(1, +page) - 1) * Math.min(200, Math.max(1, +limit));
    const lim = Math.min(200, Math.max(1, +limit));

    let where = 'o.tenant_id = ?';
    const params = [req.tenantId];

    if (status) { where += ' AND o.status = ?'; params.push(status); }
    if (from)   { where += ' AND o.created_at >= ?'; params.push(from); }
    if (to)     { where += ' AND o.created_at <= ?'; params.push(to); }
    if (tracking_token) { where += ' AND o.tracking_token = ?'; params.push(tracking_token); }

    const [[{ total }]] = [await query(`SELECT COUNT(*) as total FROM orders o WHERE ${where}`, params)];

    const rows = await query(
      `SELECT o.id, o.tracking_token, o.barcode, o.status, o.order_type, o.category,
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

    return res.json({
      success: true,
      data: rows,
      pagination: { page: +page, limit: lim, total, pages: Math.ceil(total / lim) },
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
    // Support both numeric ID and tracking_token
    const isNumeric = /^\d+$/.test(identifier);
    const [order] = await query(
      `SELECT o.*, c.company_name as client_company, c.full_name as client_name
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ? AND ${isNumeric ? 'o.id = ?' : 'o.tracking_token = ?'}`,
      [req.tenantId, identifier]
    );

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Load status history
    const history = await query(
      'SELECT status, note, changed_by, created_at FROM order_status_logs WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );

    return res.json({ success: true, data: { ...order, status_history: history } });
  } catch (err) {
    console.error('[api/v1/orders/:id GET]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

/**
 * POST /api/v1/orders
 * Create a new delivery order via API key.
 * Requires: orders:write
 */
router.post('/orders', requireApiPermission('orders:write'), async (req, res) => {
  try {
    const {
      client_id, order_type = 'standard', category = 'parcel',
      sender_name, sender_phone, sender_address,
      recipient_name, recipient_phone, recipient_address, recipient_area,
      recipient_emirate = 'Dubai',
      weight_kg, description, special_instructions,
      payment_method = 'cod', cod_amount = 0, delivery_fee = 0,
      scheduled_at, items = [], notes, reference_id,
    } = req.body;

    if (!recipient_name || !recipient_phone || !recipient_address) {
      return res.status(400).json({ success: false, message: 'recipient_name, recipient_phone, and recipient_address are required' });
    }

    // Generate tracking token and order number
    const crypto = await import('crypto');
    const tracking_token = 'TR' + crypto.randomBytes(6).toString('hex').toUpperCase();
    const barcode = tracking_token; // same as tracking for simplicity
    const order_number = 'ORD-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();

    const total_amount = parseFloat(delivery_fee) + parseFloat(cod_amount);

    const result = await execute(
      `INSERT INTO orders (
        tenant_id, order_number, client_id, tracking_token, barcode, order_type, category, status,
        sender_name, sender_phone, sender_address,
        recipient_name, recipient_phone, recipient_address, recipient_area, recipient_emirate,
        weight_kg, description, special_instructions,
        payment_method, cod_amount, delivery_fee, total_amount,
        scheduled_at, notes, reference_id, created_via
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending',
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, 'api')`,
      [
        req.tenantId, order_number, client_id || null, tracking_token, barcode, order_type, category,
        sender_name || null, sender_phone || null, sender_address || null,
        recipient_name, recipient_phone, recipient_address, recipient_area || null, recipient_emirate,
        weight_kg || null, description || null, special_instructions || null,
        payment_method, cod_amount, delivery_fee, total_amount,
        scheduled_at || null, notes || null, reference_id || null,
      ]
    );

    // Insert status log
    await execute(
      `INSERT INTO order_status_logs (order_id, status, note, changed_by)
       VALUES (?, 'pending', 'Order created via API', ?)`,
      [result.insertId, req.apiKeyName || 'API']
    );

    // Insert order items if provided
    if (items.length > 0) {
      for (const item of items) {
        await execute(
          `INSERT INTO order_items (order_id, name, quantity, weight_kg, unit_price)
           VALUES (?, ?, ?, ?, ?)`,
          [result.insertId, item.name, item.quantity || 1, item.weight_kg || 0, item.unit_price || 0]
        );
      }
    }

    const [created] = await query('SELECT * FROM orders WHERE id = ?', [result.insertId]);

    return res.status(201).json({
      success: true,
      data: {
        id: result.insertId,
        tracking_token,
        barcode,
        status: 'pending',
        ...created,
      },
      message: 'Order created successfully',
    });
  } catch (err) {
    console.error('[api/v1/orders POST]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to create order', error: err.message });
  }
});

/**
 * PATCH /api/v1/orders/:id/cancel
 * Cancel an order (only if status allows).
 * Requires: orders:write
 */
router.patch('/orders/:id/cancel', requireApiPermission('orders:write'), async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id, status FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const cancellable = ['pending', 'confirmed', 'processing'];
    if (!cancellable.includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot cancel order in '${order.status}' status. Cancellable statuses: ${cancellable.join(', ')}`,
      });
    }

    await execute('UPDATE orders SET status = "cancelled", updated_at = NOW() WHERE id = ?', [order.id]);
    await execute(
      `INSERT INTO order_status_logs (order_id, status, note, changed_by)
       VALUES (?, 'cancelled', ?, ?)`,
      [order.id, req.body.reason || 'Cancelled via API', req.apiKeyName || 'API']
    );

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
      `SELECT o.id, o.tracking_token, o.barcode, o.status, o.order_type,
              o.sender_name, o.sender_address,
              o.recipient_name, o.recipient_phone, o.recipient_address, o.recipient_area, o.recipient_emirate,
              o.payment_method, o.cod_amount, o.delivery_fee, o.total_amount,
              o.scheduled_at, o.picked_up_at, o.delivered_at,
              o.created_at
       FROM orders o
       WHERE o.tracking_token = ? AND o.tenant_id = ?`,
      [req.params.token, req.tenantId]
    );

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const history = await query(
      'SELECT status, note, changed_by, created_at FROM order_status_logs WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );

    return res.json({ success: true, data: { ...order, status_history: history } });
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
    const rows = await query(
      `SELECT id, company_name, full_name, email, phone, address_line1, area, city, emirate, is_active, created_at
       FROM clients WHERE tenant_id = ? ORDER BY company_name ASC`,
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
      { method: 'GET',   path: '/orders',              description: 'List orders with pagination',      permissions: ['orders:read'],  params: 'page, limit, status, from, to, tracking_token' },
      { method: 'GET',   path: '/orders/:id',           description: 'Get order by ID or tracking token', permissions: ['orders:read'] },
      { method: 'POST',  path: '/orders',              description: 'Create a new delivery order',       permissions: ['orders:write'], body: 'recipient_name*, recipient_phone*, recipient_address*, client_id, order_type, category, sender_name, sender_phone, sender_address, payment_method, cod_amount, delivery_fee, scheduled_at, items[], notes, reference_id' },
      { method: 'PATCH', path: '/orders/:id/cancel',   description: 'Cancel a pending order',            permissions: ['orders:write'], body: 'reason' },
      { method: 'GET',   path: '/tracking/:token',     description: 'Track order by tracking token',     permissions: ['tracking:read'] },
      { method: 'GET',   path: '/clients',             description: 'List merchant clients',              permissions: ['clients:read'] },
      { method: 'GET',   path: '/webhooks',            description: 'List webhook endpoints',             permissions: ['webhooks:manage'] },
      { method: 'GET',   path: '/docs',                description: 'This documentation endpoint',        permissions: [] },
    ],
    rate_limits: { window: '15 minutes', max_requests: 500 },
    errors: {
      401: 'Missing or invalid API key',
      403: 'API key revoked, expired, or lacks required permission',
      404: 'Resource not found',
      429: 'Rate limit exceeded',
    },
  });
});

export default router;
