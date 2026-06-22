import express from 'express';
import xss from 'xss';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { sendSMS, interpolate } from '../lib/sms.js';
import { notifyOrderStatus, notifyDriverAssigned } from '../lib/notify.js';
import { dispatchWebhook, orderStatusToEvent } from '../lib/webhook-dispatcher.js';
import { createInvoiceFromOrder } from './invoices.js';
import { getFinancialConfig, computeOrderFinancials, recordDriverEarning } from '../lib/financial.js';
import { generateShippingLabelPDF } from '../lib/shipping-labels.js';
import { checkLimit as checkLimitFn, getUsageStats } from '../middleware/plan-gate.js';
import { detectZone } from '../lib/zone-detect.js';
import crypto from 'crypto';

const router = express.Router();
router.use(authMiddleware);

function genOrderNumber() {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
  const rand = Math.floor(Math.random() * 9000) + 1000;
  return `TRS-${stamp}-${rand}`;
}

/* ══════════════════════════════════════════════════════════════
   MODULE B — AWB Number Generation & Shipping Labels
   ══════════════════════════════════════════════════════════════ */

// Ensure awb_number column + AWB sequence table exist
async function ensureAWBSchema() {
  try {
    await execute(`ALTER TABLE orders ADD COLUMN awb_number VARCHAR(40) NULL AFTER tracking_token`);
  } catch (_) { /* column already exists */ }
  try {
    await execute(`ALTER TABLE orders ADD INDEX idx_awb_number (awb_number)`);
  } catch (_) { /* index already exists */ }
  await execute(`
    CREATE TABLE IF NOT EXISTS awb_sequences (
      tenant_id INT NOT NULL PRIMARY KEY,
      last_sequence INT NOT NULL DEFAULT 0,
      tenant_code VARCHAR(10) NOT NULL DEFAULT '',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}
ensureAWBSchema().catch(e => console.error('AWB schema init:', e.message));

/**
 * Generate next sequential AWB number for a tenant.
 * Format: AWB-{TENANT_CODE}-{SEQUENCE_ZERO_PADDED}
 */
async function generateAWB(tenantId) {
  // Get or create tenant code
  const [tenant] = await query('SELECT id, name FROM tenants WHERE id = ?', [tenantId]);
  const tenantCode = (tenant?.name || 'TRS').replace(/[^A-Z0-9]/gi, '').substring(0, 5).toUpperCase() || 'TRS';

  // Atomic increment using LAST_INSERT_ID to avoid race conditions
  await execute(
    `INSERT INTO awb_sequences (tenant_id, last_sequence, tenant_code)
     VALUES (?, LAST_INSERT_ID(1), ?)
     ON DUPLICATE KEY UPDATE last_sequence = LAST_INSERT_ID(last_sequence + 1), tenant_code = VALUES(tenant_code)`,
    [tenantId, tenantCode]
  );
  const [seq] = await query('SELECT LAST_INSERT_ID() as last_sequence');
  const seqNum = String(seq.last_sequence).padStart(7, '0');
  return `AWB-${tenantCode}-${seqNum}`;
}

/**
 * Get label template for a tenant from settings, or return defaults.
 */
async function getLabelTemplate(tenantId) {
  try {
    const [row] = await query(
      "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'label_template'",
      [tenantId]
    );
    if (row?.value) return JSON.parse(row.value);
  } catch (_) {}
  return null; // will use defaults in the generator
}

// GET /api/orders/stats — aggregate KPIs for the tenant
router.get('/stats', async (req, res) => {
  try {
    const [counts] = await query(
      `SELECT
         COUNT(*) as total,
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
         COALESCE(SUM(delivery_fee), 0)   as total_revenue,
         COALESCE(SUM(cod_amount), 0)     as total_cod,
         COALESCE(SUM(total_amount), 0)   as total_amount,
         COALESCE(SUM(commission_amount), 0) as total_commission,
         COALESCE(SUM(vat_amount), 0)     as total_vat,
         COALESCE(SUM(net_payable), 0)    as total_net_payable,
         SUM(DATE(created_at) = CURDATE()) as today,
         SUM(YEARWEEK(created_at, 1) = YEARWEEK(CURDATE(), 1)) as this_week,
         SUM(YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE())) as this_month
       FROM orders WHERE tenant_id = ?`,
      [req.tenantId]
    );
    const byType = await query(
      `SELECT order_type, COUNT(*) as count FROM orders WHERE tenant_id = ? GROUP BY order_type`,
      [req.tenantId]
    );
    const byPayment = await query(
      `SELECT payment_method, COUNT(*) as count FROM orders WHERE tenant_id = ? GROUP BY payment_method`,
      [req.tenantId]
    );
    const topClients = await query(
      `SELECT c.id, c.full_name, c.company_name, c.type,
              COUNT(o.id) as total_orders,
              SUM(CASE WHEN o.status='delivered' THEN 1 ELSE 0 END) as delivered_orders,
              COALESCE(SUM(o.delivery_fee), 0) as revenue
       FROM orders o
       INNER JOIN clients c ON o.client_id = c.id
       WHERE o.tenant_id = ?
       GROUP BY c.id ORDER BY total_orders DESC LIMIT 5`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { ...counts, by_type: byType, by_payment: byPayment, top_clients: topClients, top_merchants: topClients } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch order stats' });
  }
});

// GET /api/orders
router.get('/', async (req, res) => {
  try {
    const { status, driver_id, client_id, zone_id, date_from, date_to,
            order_type, payment_method, search, page = 1, limit = 50,
            sort_by, sort_dir } = req.query;
    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;

    let where = 'WHERE o.tenant_id = ?';
    const params = [req.tenantId];

    if (status) { where += ' AND o.status = ?'; params.push(status); }
    if (driver_id) { where += ' AND o.driver_id = ?'; params.push(driver_id); }
    if (client_id) { where += ' AND o.client_id = ?'; params.push(client_id); }
    if (zone_id) { where += ' AND o.zone_id = ?'; params.push(zone_id); }
    if (order_type) { where += ' AND o.order_type = ?'; params.push(order_type); }
    if (payment_method) { where += ' AND o.payment_method = ?'; params.push(payment_method); }
    if (date_from) { where += ' AND DATE(o.created_at) >= ?'; params.push(date_from); }
    if (date_to) { where += ' AND DATE(o.created_at) <= ?'; params.push(date_to); }
    if (search) {
      where += ' AND (o.order_number LIKE ? OR o.recipient_name LIKE ? OR o.recipient_phone LIKE ? OR o.tracking_token LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const [{ total }] = await query(`SELECT COUNT(*) as total FROM orders o ${where}`, params);
    const orders = await query(
      `SELECT o.*, d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type,
              c.full_name as client_name, z.name as zone_name,
              DATE_ADD(o.created_at, INTERVAL 4 HOUR) AS created_at,
              o.scheduled_at,
              DATE_ADD(COALESCE(oa.assigned_at, osl_assign.created_at, o.created_at), INTERVAL 4 HOUR) AS assigned_at
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.driver_id = o.driver_id AND oa.is_current = TRUE
       LEFT JOIN (SELECT order_id, MIN(created_at) AS created_at FROM order_status_logs WHERE status = 'assigned' GROUP BY order_id) osl_assign ON osl_assign.order_id = o.id
       ${where} ORDER BY ${(() => {
         const validCols = { date:'o.created_at', cod:'o.cod_amount', zone:'z.name', status:'o.status', recipient:'o.recipient_name', order_number:'o.order_number', delivered_at:'o.delivered_at' };
         const col = validCols[sort_by];
         if (col) { const d = sort_dir === 'asc' ? 'ASC' : 'DESC'; return `${col} ${d}`; }
         return 'GREATEST(COALESCE(o.delivered_at, o.created_at), COALESCE(o.failed_at, o.created_at), o.created_at) DESC';
       })()}
       LIMIT ${lim} OFFSET ${offset}`,
      params
    );  
    return res.json({ success: true, data: orders, pagination: { total, page: pg, limit: lim } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

/* ══════════════════════════════════════════════════════════════
   MODULE A — Pre-Order Barcode Pre-Printing
   ══════════════════════════════════════════════════════════════ */

// Helper — generate unique tracking token (same TRS-XXXXXXXX format)
function genTrackingToken() {
  return 'TRS-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// POST /api/orders/pre-generate — create N blank tracking tokens without an order
router.post('/pre-generate', async (req, res) => {
  try {
    const count = Math.min(Math.max(parseInt(req.body.count) || 1, 1), 200);
    const batch_name = req.body.batch_name || null;
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30); // tokens expire in 30 days
    const expiresStr = expiresAt.toISOString().slice(0, 19).replace('T', ' ');

    const tokens = [];
    for (let i = 0; i < count; i++) {
      // Generate unique token — retry on collision
      let token, attempts = 0;
      while (attempts < 5) {
        token = genTrackingToken();
        const [exists] = await query(
          'SELECT id FROM pregenerated_tokens WHERE tracking_token = ? UNION SELECT id FROM orders WHERE tracking_token = ?',
          [token, token]
        );
        if (!exists) break;
        attempts++;
      }
      if (attempts >= 5) {
        return res.status(500).json({ success: false, message: 'Failed to generate unique tokens. Please try again.' });
      }

      const result = await execute(
        `INSERT INTO pregenerated_tokens (tenant_id, tracking_token, barcode_value, batch_name, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
        [req.tenantId, token, token, batch_name, expiresStr]
      );

      tokens.push({
        id: result.insertId,
        tracking_token: token,
        barcode_value: token,
        batch_name,
        expires_at: expiresStr,
      });
    }

    return res.status(201).json({
      success: true,
      message: `Generated ${tokens.length} pre-printed barcode tokens`,
      data: tokens,
    });
  } catch (err) {
    console.error('[Orders] Pre-generate error:', err);
    return res.status(500).json({ success: false, message: 'Failed to pre-generate tokens' });
  }
});

// GET /api/orders/pre-generated — list pre-generated tokens for this tenant
router.get('/pre-generated', async (req, res) => {
  try {
    const { used, batch_name, page = 1, limit = 100 } = req.query;
    const pg  = Math.max(1, parseInt(page) || 1);
    const lim = Math.min(Math.max(1, parseInt(limit) || 100), 500);
    const offset = (pg - 1) * lim;

    let where = 'WHERE pt.tenant_id = ?';
    const params = [req.tenantId];

    if (used === 'false' || used === '0') {
      where += ' AND pt.is_used = 0 AND (pt.expires_at IS NULL OR pt.expires_at > NOW())';
    } else if (used === 'true' || used === '1') {
      where += ' AND pt.is_used = 1';
    }
    if (batch_name) {
      where += ' AND pt.batch_name = ?';
      params.push(batch_name);
    }

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM pregenerated_tokens pt ${where}`,
      params
    );
    const tokens = await query(
      `SELECT pt.*,
              o.order_number, o.recipient_name, o.status as order_status,
              DATEDIFF(pt.expires_at, NOW()) as days_remaining
       FROM pregenerated_tokens pt
       LEFT JOIN orders o ON pt.order_id = o.id
       ${where} ORDER BY pt.created_at DESC LIMIT ${lim} OFFSET ${offset}`,
      params
    );

    return res.json({ success: true, data: tokens, pagination: { total, page: pg, limit: lim } });
  } catch (err) {
    console.error('[Orders] Pre-generated list error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch pre-generated tokens' });
  }
});

// GET /api/orders/pre-generated/stats — summary counts for pre-generated tokens
router.get('/pre-generated/stats', async (req, res) => {
  try {
    const [counts] = await query(
      `SELECT
         COUNT(*) as total,
         CAST(COALESCE(SUM(is_used = 0 AND (expires_at IS NULL OR expires_at > NOW())), 0) AS UNSIGNED) as available,
         CAST(COALESCE(SUM(is_used = 1), 0) AS UNSIGNED) as used,
         CAST(COALESCE(SUM(is_used = 0 AND expires_at IS NOT NULL AND expires_at <= NOW()), 0) AS UNSIGNED) as expired
       FROM pregenerated_tokens WHERE tenant_id = ?`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { total: Number(counts.total), available: Number(counts.available), used: Number(counts.used), expired: Number(counts.expired) } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

// DELETE /api/orders/pre-generated/:id — delete a single unused pre-generated token
router.delete('/pre-generated/:id', async (req, res) => {
  try {
    const [token] = await query(
      'SELECT id, is_used FROM pregenerated_tokens WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!token) return res.status(404).json({ success: false, message: 'Token not found' });
    if (token.is_used) return res.status(400).json({ success: false, message: 'Cannot delete a token that has been linked to an order' });

    await execute('DELETE FROM pregenerated_tokens WHERE id = ?', [req.params.id]);
    return res.json({ success: true, message: 'Token deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete token' });
  }
});

// POST /api/orders/pre-generated/:id/link — link an available token to an existing order
router.post('/pre-generated/:id/link', async (req, res) => {
  try {
    const { order_id } = req.body;
    if (!order_id) return res.status(400).json({ success: false, message: 'order_id is required' });

    const [token] = await query(
      'SELECT id, tracking_token, is_used, expires_at FROM pregenerated_tokens WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!token) return res.status(404).json({ success: false, message: 'Token not found' });
    if (token.is_used) return res.status(400).json({ success: false, message: 'Token is already linked to an order' });
    if (token.expires_at && new Date(token.expires_at) <= new Date()) {
      return res.status(400).json({ success: false, message: 'Token has expired' });
    }

    const [order] = await query(
      'SELECT id, order_number, tracking_token FROM orders WHERE id = ? AND tenant_id = ?',
      [order_id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Update the order's tracking_token to the pre-generated token
    await execute(
      'UPDATE orders SET tracking_token = ?, pregenerated_token_id = ? WHERE id = ?',
      [token.tracking_token, token.id, order.id]
    );

    // Mark token as used
    await execute(
      'UPDATE pregenerated_tokens SET is_used = 1, order_id = ?, used_at = NOW() WHERE id = ?',
      [order.id, token.id]
    );

    return res.json({
      success: true,
      message: `Token ${token.tracking_token} linked to order ${order.order_number}`,
      data: { token_id: token.id, order_id: order.id, order_number: order.order_number, tracking_token: token.tracking_token }
    });
  } catch (err) {
    console.error('[Orders] Link token error:', err);
    return res.status(500).json({ success: false, message: 'Failed to link token to order' });
  }
});

// POST /api/orders/pre-generated/:id/unlink — unlink a token from its linked order
router.post('/pre-generated/:id/unlink', async (req, res) => {
  try {
    const [token] = await query(
      'SELECT id, tracking_token, is_used, order_id FROM pregenerated_tokens WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!token) return res.status(404).json({ success: false, message: 'Token not found' });
    if (!token.is_used || !token.order_id) {
      return res.status(400).json({ success: false, message: 'Token is not linked to any order' });
    }

    // Generate a new random tracking_token for the order so it's not left empty
    const newToken = 'TRS-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    await execute(
      'UPDATE orders SET tracking_token = ?, pregenerated_token_id = NULL WHERE id = ? AND tenant_id = ?',
      [newToken, token.order_id, req.tenantId]
    );

    // Mark token as available again
    await execute(
      'UPDATE pregenerated_tokens SET is_used = 0, order_id = NULL, used_at = NULL WHERE id = ?',
      [token.id]
    );

    return res.json({
      success: true,
      message: `Token ${token.tracking_token} unlinked`,
      data: { token_id: token.id, tracking_token: token.tracking_token }
    });
  } catch (err) {
    console.error('[Orders] Unlink token error:', err);
    return res.status(500).json({ success: false, message: 'Failed to unlink token' });
  }
});

// GET /api/orders/linkable — search orders that can be linked (for barcode link modal)
router.get('/linkable', async (req, res) => {
  try {
    const { q = '' } = req.query;
    const search = q.trim();
    let where = 'WHERE o.tenant_id = ?';
    const params = [req.tenantId];

    if (search) {
      where += ' AND (o.order_number LIKE ? OR o.recipient_name LIKE ? OR o.tracking_token LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    const orders = await query(
      `SELECT o.id, o.order_number, o.recipient_name, o.status, o.tracking_token, o.created_at
       FROM orders o ${where}
       ORDER BY o.created_at DESC LIMIT 20`,
      params
    );
    return res.json({ success: true, data: orders });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// POST /api/orders/validate-pregenerated — check if a token is valid and available
router.post('/validate-pregenerated', async (req, res) => {
  try {
    const { tracking_token } = req.body;
    if (!tracking_token) return res.status(400).json({ success: false, message: 'tracking_token required' });

    const [token] = await query(
      `SELECT pt.*, o.order_number
       FROM pregenerated_tokens pt
       LEFT JOIN orders o ON pt.order_id = o.id
       WHERE pt.tracking_token = ? AND pt.tenant_id = ?`,
      [tracking_token.trim().toUpperCase(), req.tenantId]
    );

    if (!token) {
      return res.json({ success: true, data: { valid: false, reason: 'not_found' } });
    }
    if (token.is_used) {
      return res.json({ success: true, data: { valid: false, reason: 'already_used', order_number: token.order_number } });
    }
    if (token.expires_at && new Date(token.expires_at) <= new Date()) {
      return res.json({ success: true, data: { valid: false, reason: 'expired' } });
    }
    return res.json({ success: true, data: { valid: true, token_id: token.id, tracking_token: token.tracking_token } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Validation failed' });
  }
});

// GET /api/orders/:id
router.get('/:id', async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.*, d.full_name as driver_name, d.phone as driver_phone, d.vehicle_type, d.vehicle_plate,
              c.full_name as client_name, c.phone as client_phone, c.company_name,
              z.name as zone_name,
              DATE_ADD(o.created_at, INTERVAL 4 HOUR) AS created_at,
              o.scheduled_at,
              DATE_ADD(COALESCE(oa.assigned_at, osl_assign.created_at, o.created_at), INTERVAL 4 HOUR) AS assigned_at
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN clients c ON o.client_id = c.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.driver_id = o.driver_id AND oa.is_current = TRUE
       LEFT JOIN (SELECT order_id, MIN(created_at) AS created_at FROM order_status_logs WHERE status = 'assigned' GROUP BY order_id) osl_assign ON osl_assign.order_id = o.id
       WHERE o.id = ? AND o.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const items = await query('SELECT * FROM order_items WHERE order_id = ?', [req.params.id]);
    const statusLogs = await query(
      `SELECT sl.*, u.full_name as changed_by_name
       FROM order_status_logs sl
       LEFT JOIN users u ON sl.changed_by = u.id
       WHERE sl.order_id = ? ORDER BY sl.created_at ASC`,
      [req.params.id]
    );

    // Include packages if available
    let packages = [];
    try {
      packages = await query(
        'SELECT * FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
        [req.params.id, req.tenantId]
      );
    } catch (_) { /* packages table may not exist yet */ }

    // Include delivery photos
    let photos = [];
    try {
      photos = await query(
        'SELECT id, photo_url, photo_type, caption, stop_id, driver_id, lat, lng, uploaded_at FROM delivery_photos WHERE order_id = ? ORDER BY uploaded_at ASC',
        [req.params.id]
      );
    } catch (_) { /* delivery_photos table may not exist yet */ }

    return res.json({ success: true, data: { ...order, items, packages, photos, status_logs: statusLogs } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

// GET /api/orders/:id/photos — get all delivery photos for an order (admin)
router.get('/:id/photos', async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const photos = await query(
      `SELECT dp.*, d.full_name as driver_name
       FROM delivery_photos dp
       LEFT JOIN drivers d ON dp.driver_id = d.id
       WHERE dp.order_id = ? AND dp.tenant_id = ?
       ORDER BY dp.stop_id ASC, dp.uploaded_at ASC`,
      [order.id, req.tenantId]
    );

    return res.json({ success: true, data: photos });
  } catch (err) {
    console.error('[Orders] get photos error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load photos' });
  }
});

// DELETE /api/orders/:id/photos/:photoId — delete a photo (admin)
router.delete('/:id/photos/:photoId', async (req, res) => {
  try {
    const [photo] = await query(
      'SELECT id, photo_url FROM delivery_photos WHERE id = ? AND order_id = ? AND tenant_id = ?',
      [req.params.photoId, req.params.id, req.tenantId]
    );
    if (!photo) return res.status(404).json({ success: false, message: 'Photo not found' });

    await execute('DELETE FROM delivery_photos WHERE id = ?', [photo.id]);

    // Clean up file from disk
    const filePath = path.resolve('uploads', '..', photo.photo_url);
    const fs = await import('fs');
    fs.default.unlink(filePath, () => {});

    return res.json({ success: true, message: 'Photo deleted' });
  } catch (err) {
    console.error('[Orders] delete photo error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete photo' });
  }
});

// POST /api/orders
router.post('/', async (req, res) => {
  try {
    // D.2 — Check monthly order limit before creating
    if (req.subscription && !req.subscription.bypass) {
      const tenantId = req.tenantId || req.user?.tenant_id;
      const usage = await getUsageStats(tenantId);
      const maxOrders = req.subscription.limits?.max_orders_per_month || 1000;
      if (usage.orders_this_month >= maxOrders) {
        return res.status(403).json({
          success: false,
          upgrade_required: true,
          limit_type: 'max_orders_per_month',
          current_usage: usage.orders_this_month,
          limit: maxOrders,
          current_plan: req.subscription.plan,
          message: `Order limit reached (${usage.orders_this_month}/${maxOrders}). Upgrade your plan for more orders.`,
        });
      }
    }

    // D.2b — Check multi-stop limit per plan
    // Multiple packages to the same address = 1 stop (allowed on all plans).
    // Only gate multi_stop feature when there are genuinely multiple unique stops.
    const { packages } = req.body;
    if (packages && Array.isArray(packages) && packages.length > 1) {
      const uniqueStops = new Set(packages.map(p => `${p.recipient_name}|${p.recipient_address}`)).size;
      if (uniqueStops > 1) {
        const multiAllowed = req.subscription?.features?.multi_stop;
        if (!req.subscription?.bypass && !multiAllowed) {
          return res.status(403).json({
            success: false,
            upgrade_required: true,
            feature: 'multi_stop',
            current_plan: req.subscription?.plan,
            message: 'Multi-stop orders require the Growth plan or higher. Upgrade to unlock this feature.',
          });
        }
        const maxStops = req.subscription?.features?.max_stops_per_order || 1;
        if (!req.subscription?.bypass && uniqueStops > maxStops) {
          return res.status(403).json({
            success: false,
            upgrade_required: true,
            feature: 'max_stops_per_order',
            current_plan: req.subscription?.plan,
            message: `Your plan allows up to ${maxStops} stops per order. Upgrade for more stops.`,
          });
        }
      }
    }

    const {
      client_id, zone_id, order_type = 'standard', category = 'parcel',
      sender_name, sender_phone, sender_address, sender_lat, sender_lng,
      recipient_name, recipient_phone, recipient_email, recipient_address, recipient_area,
      recipient_emirate: rawRecipientEmirate, recipient_lat, recipient_lng,
      address_type, building_name, floor_number, flat_number,
      weight_kg, dimensions, description, special_instructions, scheduled_at,
      payment_method = 'cod', cod_amount = 0, delivery_fee = 0,
      discount = 0, items = [], notes,
      pregenerated_token // MODULE A — optional pre-printed barcode token
    } = req.body;

    // If no recipient_email provided but client has email, use that
    let resolvedEmail = recipient_email || '';
    if (!resolvedEmail && client_id) {
      const [client] = await query('SELECT email FROM clients WHERE id = ?', [client_id]);
      if (client?.email) resolvedEmail = client.email;
    }

    if (!recipient_name || !recipient_phone || !recipient_address) {
      return res.status(400).json({ success: false, message: 'Recipient name, phone and address required' });
    }

    // Coerce empty-string ENUM fields to their defaults (CSV/bulk-import often sends "")
    const VALID_ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];
    const VALID_CATEGORIES  = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
    const VALID_PAY_METHODS = ['cod', 'prepaid', 'credit', 'wallet'];

    const _order_type = (!order_type || !VALID_ORDER_TYPES.includes(order_type)) ? 'standard' : order_type;
    const _category   = (!category   || !VALID_CATEGORIES.includes(category))    ? 'parcel'   : category;
    const _payment_method = (!payment_method || !VALID_PAY_METHODS.includes(payment_method)) ? 'cod' : payment_method;
    const recipient_emirate = rawRecipientEmirate ? String(rawRecipientEmirate).slice(0, 100) : null;

    // Coerce numeric fields — empty strings from forms must become numbers/null
    const _cod_amount   = cod_amount   === '' || cod_amount   == null ? 0   : parseFloat(cod_amount)   || 0;
    const _delivery_fee = delivery_fee === '' || delivery_fee == null ? 0   : parseFloat(delivery_fee) || 0;
    const _discount     = discount     === '' || discount     == null ? 0   : parseFloat(discount)     || 0;
    const _weight_kg    = weight_kg    === '' || weight_kg    == null ? null : parseFloat(weight_kg)   || null;

    // Validate numeric ranges — no negatives and no DB overflow
    if (_cod_amount < 0) {
      return res.status(400).json({ success: false, message: 'COD amount cannot be negative' });
    }
    if (_delivery_fee < 0) {
      return res.status(400).json({ success: false, message: 'Delivery fee cannot be negative' });
    }
    if (_discount < 0) {
      return res.status(400).json({ success: false, message: 'Discount cannot be negative' });
    }
    if (_weight_kg !== null && _weight_kg < 0) {
      return res.status(400).json({ success: false, message: 'Weight cannot be negative' });
    }
    if (_weight_kg !== null && _weight_kg > 99999) {
      return res.status(400).json({ success: false, message: 'Weight must be less than 100,000 kg' });
    }
    if (_cod_amount > 99999999) {
      return res.status(400).json({ success: false, message: 'COD amount is too large' });
    }
    if (_delivery_fee > 99999999) {
      return res.status(400).json({ success: false, message: 'Delivery fee is too large' });
    }
    if (_discount > 99999999) {
      return res.status(400).json({ success: false, message: 'Discount is too large' });
    }

    const total_amount  = _cod_amount + _delivery_fee - _discount;

    // ── Financial Engine: commission, VAT, net payout (#60 #61 #62) ──
    let finConfig;
    try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0, vatNumber: '', applyVatOnDeliveryFee: true, applyVatOnCod: false }; }
    const fin = computeOrderFinancials({
      deliveryFee: _delivery_fee,
      discount: _discount,
      codAmount: _cod_amount,
      config: finConfig,
    });

    const order_number = genOrderNumber();

    // ── MODULE A: Use pre-generated token if provided, else generate new one ──
    let tracking_token;
    let pregeneratedTokenId = null;
    if (pregenerated_token) {
      const tokenVal = pregenerated_token.trim().toUpperCase();
      const [pt] = await query(
        'SELECT id, tracking_token, is_used, expires_at FROM pregenerated_tokens WHERE tracking_token = ? AND tenant_id = ?',
        [tokenVal, req.tenantId]
      );
      if (!pt) {
        return res.status(400).json({ success: false, message: 'Pre-generated token not found' });
      }
      if (pt.is_used) {
        return res.status(400).json({ success: false, message: 'This barcode token is already linked to an order' });
      }
      if (pt.expires_at && new Date(pt.expires_at) <= new Date()) {
        return res.status(400).json({ success: false, message: 'This barcode token has expired' });
      }
      tracking_token = pt.tracking_token;
      pregeneratedTokenId = pt.id;
    } else {
      tracking_token = crypto.randomBytes(6).toString('hex').toUpperCase();
    }

    // ── Auto-detect zone from recipient coordinates if not provided ──
    let resolvedZoneId = zone_id || null;
    if (!resolvedZoneId && recipient_lat && recipient_lng) {
      try {
        resolvedZoneId = await detectZone(req.tenantId, parseFloat(recipient_lat), parseFloat(recipient_lng));
      } catch (e) { console.error('Zone auto-detect error:', e); }
    }

    // ── Auto-fill sender from tenant (company) if not provided ──
    let _sender_name    = sender_name    || null;
    let _sender_phone   = sender_phone   || null;
    let _sender_address = sender_address || null;
    let _sender_lat     = sender_lat     || null;
    let _sender_lng     = sender_lng     || null;
    if (!_sender_address) {
      try {
        const [tenant] = await query(
          'SELECT name, phone, address, building_name, floor, office_number, area, company_lat, company_lng, city, emirate, country FROM tenants WHERE id = ?',
          [req.tenantId]
        );
        if (tenant) {
          if (!_sender_name)    _sender_name    = tenant.name || null;
          if (!_sender_phone)   _sender_phone   = tenant.phone || null;
          const addrParts = [tenant.building_name, tenant.floor ? `Floor ${tenant.floor}` : null, tenant.office_number ? `Office ${tenant.office_number}` : null, tenant.address, tenant.area, tenant.city, tenant.emirate, tenant.country];
          _sender_address = addrParts.filter(Boolean).join(', ') || null;
          _sender_lat     = tenant.company_lat || null;
          _sender_lng     = tenant.company_lng || null;
        }
      } catch (e) { console.error('Tenant sender auto-fill error:', e); }
    }

    const result = await execute(
      `INSERT INTO orders (tenant_id, order_number, client_id, zone_id, order_type, category,
        sender_name, sender_phone, sender_address, sender_lat, sender_lng,
        recipient_name, recipient_phone, recipient_email, recipient_address, recipient_area, recipient_emirate,
        address_type, building_name, floor_number, flat_number,
        recipient_lat, recipient_lng, weight_kg, dimensions, description, special_instructions,
        scheduled_at, payment_method, cod_amount, delivery_fee, discount, total_amount,
        commission_rate, commission_amount, vat_rate, vat_amount, platform_fee, net_payable,
        status, tracking_token, pregenerated_token_id, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [req.tenantId, order_number, client_id || null, resolvedZoneId, _order_type, _category,
       _sender_name, _sender_phone, _sender_address, _sender_lat, _sender_lng,
       recipient_name, recipient_phone, resolvedEmail || null, recipient_address, recipient_area || null, recipient_emirate,
       address_type || null, building_name || null, floor_number || null, flat_number || null,
       recipient_lat || null, recipient_lng || null, _weight_kg, dimensions || null,
       description || null, special_instructions || null, scheduled_at || null,
       _payment_method, _cod_amount, _delivery_fee, _discount, fin.totalAmount,
       fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
       tracking_token, pregeneratedTokenId, notes || null]
    );
    const orderId = result.insertId;

    // MODULE A: Mark pre-generated token as used
    if (pregeneratedTokenId) {
      await execute(
        'UPDATE pregenerated_tokens SET is_used = 1, order_id = ?, used_at = NOW() WHERE id = ?',
        [orderId, pregeneratedTokenId]
      );
    }

    // Insert items
    for (const item of items) {
      await execute(
        'INSERT INTO order_items (order_id, name, quantity, weight_kg, unit_price, notes) VALUES (?, ?, ?, ?, ?, ?)',
        [orderId, item.name, item.quantity || 1, item.weight_kg || null, item.unit_price || 0, item.notes || null]
      );
    }

    // Insert initial status log
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [orderId, 'pending', req.user.id, 'Order created']
    );

    const [order] = await query('SELECT * FROM orders WHERE id = ?', [orderId]);

    // ── PACKAGES LAYER: create packages if provided inline ──
    let createdPackages = [];
    const { packages: inlinePackages } = req.body;
    if (Array.isArray(inlinePackages) && inlinePackages.length > 0) {
      try {
        // Set master tracking
        const masterTracking = tracking_token;
        await execute(
          'UPDATE orders SET master_tracking = ?, total_packages = ? WHERE id = ?',
          [masterTracking, inlinePackages.length, orderId]
        );

        for (let i = 0; i < inlinePackages.length; i++) {
          const pkg = inlinePackages[i];
          const seq = i + 1;
          const pkgBarcode = `${masterTracking}-${seq}`;
          await execute(
            `INSERT INTO packages (
              tenant_id, order_id, barcode, tracking_number, sequence,
              recipient_name, recipient_phone, recipient_email,
              address, area, emirate, address_type, building_name, floor_number, flat_number,
              lat, lng,
              weight_kg, dimensions, category, description, special_instructions,
              cod_amount, delivery_fee, payment_method, discount, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              req.tenantId, orderId, pkgBarcode, pkgBarcode, seq,
              pkg.recipient_name || recipient_name,
              pkg.recipient_phone || recipient_phone,
              pkg.recipient_email || null,
              pkg.recipient_address || pkg.address || recipient_address,
              pkg.recipient_area || pkg.area || recipient_area || null,
              pkg.recipient_emirate || pkg.emirate || recipient_emirate || 'Dubai',
              pkg.address_type || address_type || null,
              pkg.building_name || building_name || null,
              pkg.floor_number || floor_number || null,
              pkg.flat_number || flat_number || null,
              pkg.recipient_lat || pkg.lat || null,
              pkg.recipient_lng || pkg.lng || null,
              pkg.weight_kg ? parseFloat(pkg.weight_kg) : null,
              pkg.dimensions || null,
              pkg.category || _category,
              pkg.description || null,
              pkg.special_instructions || null,
              parseFloat(pkg.cod_amount) || 0,
              parseFloat(pkg.delivery_fee) || 0,
              pkg.payment_method || payment_method || 'cod',
              parseFloat(pkg.discount) || 0,
              pkg.notes || null,
            ]
          );
        }
        createdPackages = await query(
          'SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC',
          [orderId]
        );
      } catch (pkgErr) {
        console.error('[Orders] Inline packages creation error:', pkgErr.message);
        // Non-blocking: order still created successfully
      }
    }

    // ── AUTO-CREATE DEFAULT PACKAGE if none were provided ──
    // Ensures every order has at least 1 package (single source of truth for barcodes)
    if (createdPackages.length === 0) {
      try {
        const masterTracking = tracking_token;
        const defaultBarcode = `${masterTracking}-1`;
        await execute(
          `INSERT INTO packages (
            tenant_id, order_id, barcode, tracking_number, sequence,
            recipient_name, recipient_phone, recipient_email,
            address, area, emirate, lat, lng,
            weight_kg, category, description, special_instructions,
            cod_amount, delivery_fee
          ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            req.tenantId, orderId, defaultBarcode, defaultBarcode,
            recipient_name, recipient_phone, resolvedEmail || null,
            recipient_address, recipient_area || null, recipient_emirate,
            recipient_lat || null, recipient_lng || null,
            _weight_kg, _category,
            description || null, special_instructions || null,
            _cod_amount, _delivery_fee,
          ]
        );
        await execute(
          'UPDATE orders SET master_tracking = ?, total_packages = 1 WHERE id = ?',
          [masterTracking, orderId]
        );
        createdPackages = await query(
          'SELECT * FROM packages WHERE order_id = ? ORDER BY sequence ASC',
          [orderId]
        );
      } catch (defaultPkgErr) {
        console.error('[Orders] Default package creation error:', defaultPkgErr.message);
      }
    }

    // Link pregenerated token to the first package
    if (pregeneratedTokenId && createdPackages.length > 0) {
      await execute(
        'UPDATE pregenerated_tokens SET package_id = ? WHERE id = ?',
        [createdPackages[0].id, pregeneratedTokenId]
      ).catch(() => {});
    }

    // Send email notification for new order (non-blocking)
    notifyOrderStatus({
      order, status: 'pending', tenantId: req.tenantId, changedBy: req.user.id,
    }).catch(e => console.error('[Notify] New order email error:', e.message));

    return res.status(201).json({
      success: true,
      data: {
        ...order,
        packages: createdPackages,
        master_tracking: createdPackages.length > 0 ? tracking_token : null,
      },
    });
  } catch (err) {
    console.error('[Orders] Create error:', err);
    // Return a more descriptive message for common DB errors
    let msg = 'Failed to create order';
    if (err.code === 'ER_WARN_DATA_OUT_OF_RANGE') {
      msg = 'One or more numeric values are out of range. Please check weight, amounts, and coordinates.';
    } else if (err.code === 'WARN_DATA_TRUNCATED') {
      msg = 'Invalid value for one or more fields. Please check order type, category, and payment method.';
    } else if (err.code === 'ER_DUP_ENTRY') {
      msg = 'Duplicate order number generated. Please try again.';
    } else if (err.code === 'ER_NO_REFERENCED_ROW' || err.code === 'ER_NO_REFERENCED_ROW_2') {
      msg = 'Invalid reference: client, zone, or driver does not exist.';
    }
    return res.status(500).json({ success: false, message: msg });
  }
});

/* ── Status transition map ─────────────────────────────────────── */
const VALID_TRANSITIONS = {
  pending:    ['confirmed', 'cancelled'],
  confirmed:  ['assigned', 'picked_up', 'cancelled'],
  assigned:   ['accepted', 'picked_up', 'cancelled', 'confirmed'],
  accepted:   ['picked_up', 'cancelled', 'assigned'],
  picked_up:  ['in_transit', 'failed', 'returned'],
  in_transit: ['delivered', 'failed', 'returned'],
  delivered:  [],
  failed:     ['returned', 'confirmed'],
  returned:   [],
  cancelled:  ['pending'],
};

// PATCH /api/orders/:id/status — update order status
router.patch('/:id/status', async (req, res) => {
  try {
    const { status, note, lat, lng } = req.body;
    const validStatuses = ['pending','confirmed','assigned','accepted','picked_up','in_transit','delivered','failed','returned','cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const [order] = await query(
      `SELECT o.*, c.email AS client_email
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.id = ? AND o.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Validate status transition
    const allowed = VALID_TRANSITIONS[order.status] || [];
    if (order.status !== status && !allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change from "${order.status}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`,
      });
    }

    // Validate: cannot transition to "assigned" without a driver
    if (status === 'assigned' && !order.driver_id) {
      return res.status(400).json({
        success: false,
        message: 'Cannot assign order without a driver. Please assign a driver first.',
      });
    }

    const timestamps = {};
    if (status === 'accepted')   timestamps.accepted_at   = new Date();
    if (status === 'picked_up')  timestamps.picked_up_at  = new Date();
    if (status === 'in_transit') timestamps.in_transit_at = new Date();
    if (status === 'delivered')  timestamps.delivered_at  = new Date();
    if (status === 'failed')     timestamps.failed_at     = new Date();
    if (status === 'returned')   timestamps.returned_at   = new Date();
    if (status === 'cancelled')  timestamps.cancelled_at  = new Date();

    const setClause = ['status = ?', ...Object.keys(timestamps).map(k => `${k} = ?`)].join(', ');
    const setValues = [status, ...Object.values(timestamps), req.params.id, req.tenantId];

    await execute(`UPDATE orders SET ${setClause} WHERE id = ? AND tenant_id = ?`, setValues);
    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note, lat, lng) VALUES (?, ?, ?, ?, ?, ?)',
      [req.params.id, status, req.user.id, note || null, lat || null, lng || null]
    );

    // ✨ AUTO-GENERATE INVOICE WHEN ORDER IS CONFIRMED ✨
    if (status === 'confirmed') {
      try {
        const invoice = await createInvoiceFromOrder(req.params.id, req.tenantId, req.user.id);
        if (invoice) {
          console.log(`✅ Invoice ${invoice.invoice_number} auto-created for order ${order.order_number}`);
        }
      } catch (invoiceErr) {
        console.error('⚠️ Failed to auto-create invoice:', invoiceErr.message);
        // Don't fail the order status update if invoice creation fails
      }

      // ✨ MODULE B: AUTO-ASSIGN AWB NUMBER ON CONFIRMATION ✨
      try {
        if (!order.awb_number) {
          const awbNumber = await generateAWB(req.tenantId);
          await execute('UPDATE orders SET awb_number = ? WHERE id = ? AND tenant_id = ?', [awbNumber, req.params.id, req.tenantId]);
          console.log(`✅ AWB ${awbNumber} assigned to order ${order.order_number}`);
        }
      } catch (awbErr) {
        console.error('⚠️ Failed to auto-assign AWB:', awbErr.message);
      }
    }

    // ✨ SAFETY NET: Also generate invoice when delivered if none exists yet ✨
    if (status === 'delivered') {
      try {
        const invoice = await createInvoiceFromOrder(req.params.id, req.tenantId, req.user.id);
        if (invoice) {
          console.log(`✅ Invoice ${invoice.invoice_number} auto-created on delivery for order ${order.order_number}`);
        }
      } catch (invoiceErr) {
        console.error('⚠️ Failed to auto-create invoice on delivery:', invoiceErr.message);
      }
    }

    // If delivered, increment driver total and auto-mark COD as collected
    if (status === 'delivered' && order.driver_id) {
      await execute('UPDATE drivers SET total_deliveries = total_deliveries + 1 WHERE id = ?', [order.driver_id]);

      // #201 — Auto-record driver earning
      recordDriverEarning({
        tenantId: req.tenantId, driverId: order.driver_id, orderId: order.id,
        deliveryFee: parseFloat(order.delivery_fee) || 0,
        codAmount: parseFloat(order.cod_amount) || 0,
      }).catch(e => console.error('[Orders] earning record error:', e.message));
    }
    if (status === 'delivered' && order.payment_method === 'cod') {
      await execute('UPDATE orders SET cod_collected = 1 WHERE id = ? AND tenant_id = ?', [order.id, req.tenantId]);
    }

    // Release driver back to available when order reaches a terminal or final-leg status
    if (['delivered','failed','returned','cancelled'].includes(status) && order.driver_id) {
      const stillActive = await query(
        "SELECT id FROM orders WHERE driver_id = ? AND id != ? AND status IN ('assigned','accepted','picked_up','in_transit') LIMIT 1",
        [order.driver_id, order.id]
      );
      if (!stillActive.length) {
        await execute("UPDATE drivers SET status = 'available' WHERE id = ?", [order.driver_id]);
      }
    }

    // ── Unified notifications: SMS + Email + Push + Socket.io ──
    // Enrich order with driver info for notification templates
    let enrichedOrder = { ...order };
    if (order.driver_id) {
      const [driverInfo] = await query('SELECT full_name, phone FROM drivers WHERE id = ?', [order.driver_id]).catch(() => []);
      if (driverInfo) {
        enrichedOrder.driver_name = driverInfo.full_name;
        enrichedOrder.driver_phone = driverInfo.phone;
      }
    }
    // Fire all notification channels (non-blocking)
    notifyOrderStatus({
      order: enrichedOrder, status, tenantId: req.tenantId, changedBy: req.user.id,
    }).catch(e => console.error('[Notify] Error:', e.message));

    // Fire outbound webhooks (non-blocking)
    const webhookEvent = orderStatusToEvent(status);
    if (webhookEvent) {
      dispatchWebhook({ tenantId: req.tenantId, event: webhookEvent, data: enrichedOrder });
    }

    return res.json({ success: true, message: `Order ${status}` });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

/* ══════════════════════════════════════════════════════════════
   MODULE B — Shipping Label Endpoints
   ══════════════════════════════════════════════════════════════ */

// GET /api/orders/:id/label — generate shipping label PDF (one page per package)
router.get('/:id/label', async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.*, z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.id = ? AND o.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Fetch packages for this order
    let packages = [];
    try {
      packages = await query(
        'SELECT * FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
        [order.id, req.tenantId]
      );
    } catch (_) {}

    // Count items
    const [itemCount] = await query('SELECT COUNT(*) as cnt FROM order_items WHERE order_id = ?', [order.id]);
    order.item_count = itemCount?.cnt || 0;

    // Get tenant info
    const [tenant] = await query('SELECT * FROM tenants WHERE id = ?', [req.tenantId]);

    // Get label template
    const template = await getLabelTemplate(req.tenantId);

    // If packages exist, generate one label per package; otherwise fall back to order-level
    if (packages.length > 0) {
      const labelItems = packages.map(pkg => ({
        ...order,
        // Package-level overrides
        _package_barcode: pkg.barcode,
        _package_sequence: pkg.sequence,
        _total_packages: packages.length,
        recipient_name: pkg.recipient_name || order.recipient_name,
        recipient_phone: pkg.recipient_phone || order.recipient_phone,
        recipient_address: pkg.address || order.recipient_address,
        recipient_area: pkg.area || order.recipient_area,
        recipient_emirate: pkg.emirate || order.recipient_emirate,
        payment_method: pkg.payment_method || order.payment_method,
        cod_amount: pkg.cod_amount ?? order.cod_amount,
        discount: pkg.discount ?? order.discount,
        weight_kg: pkg.weight_kg || order.weight_kg,
        dimensions: pkg.dimensions || order.dimensions,
        category: pkg.category || order.category,
        special_instructions: pkg.special_instructions || order.special_instructions,
        description: pkg.description || order.description,
      }));
      await generateShippingLabelPDF(res, { orders: labelItems, tenant, template });
    } else {
      await generateShippingLabelPDF(res, { orders: [order], tenant, template });
    }
  } catch (err) {
    console.error('[Label] Single label error:', err);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate shipping label' });
  }
});

// POST /api/orders/labels — batch: generate multi-page shipping label PDF (per package)
router.post('/labels', async (req, res) => {
  try {
    const { order_ids } = req.body;
    if (!order_ids || !Array.isArray(order_ids) || order_ids.length === 0) {
      return res.status(400).json({ success: false, message: 'order_ids array required' });
    }
    if (order_ids.length > 200) {
      return res.status(400).json({ success: false, message: 'Maximum 200 labels per batch' });
    }

    const placeholders = order_ids.map(() => '?').join(',');
    const orders = await query(
      `SELECT o.*, z.name as zone_name, c.full_name as client_name
       FROM orders o
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.id IN (${placeholders}) AND o.tenant_id = ?
       ORDER BY FIELD(o.id, ${placeholders})`,
      [...order_ids, req.tenantId, ...order_ids]
    );

    if (orders.length === 0) {
      return res.status(404).json({ success: false, message: 'No orders found' });
    }

    // Get item counts for all orders
    const idList = orders.map(o => o.id);
    const countPlaceholders = idList.map(() => '?').join(',');
    const itemCounts = await query(
      `SELECT order_id, COUNT(*) as cnt FROM order_items WHERE order_id IN (${countPlaceholders}) GROUP BY order_id`,
      idList
    );
    const countMap = Object.fromEntries(itemCounts.map(c => [c.order_id, c.cnt]));

    // Fetch all packages for these orders
    let allPackages = [];
    try {
      allPackages = await query(
        `SELECT * FROM packages WHERE order_id IN (${countPlaceholders}) AND tenant_id = ? ORDER BY order_id, sequence ASC`,
        [...idList, req.tenantId]
      );
    } catch (_) {}
    const pkgMap = {};
    for (const pkg of allPackages) {
      if (!pkgMap[pkg.order_id]) pkgMap[pkg.order_id] = [];
      pkgMap[pkg.order_id].push(pkg);
    }

    // Build label items: one per package (or one per order if no packages)
    const labelItems = [];
    for (const order of orders) {
      order.item_count = countMap[order.id] || 0;
      const pkgs = pkgMap[order.id];
      if (pkgs && pkgs.length > 0) {
        for (const pkg of pkgs) {
          labelItems.push({
            ...order,
            _package_barcode: pkg.barcode,
            _package_sequence: pkg.sequence,
            _total_packages: pkgs.length,
            recipient_name: pkg.recipient_name || order.recipient_name,
            recipient_phone: pkg.recipient_phone || order.recipient_phone,
            recipient_address: pkg.address || order.recipient_address,
            recipient_area: pkg.area || order.recipient_area,
            recipient_emirate: pkg.emirate || order.recipient_emirate,
            payment_method: pkg.payment_method || order.payment_method,
            cod_amount: pkg.cod_amount ?? order.cod_amount,
            discount: pkg.discount ?? order.discount,
            weight_kg: pkg.weight_kg || order.weight_kg,
            dimensions: pkg.dimensions || order.dimensions,
            category: pkg.category || order.category,
            special_instructions: pkg.special_instructions || order.special_instructions,
            description: pkg.description || order.description,
          });
        }
      } else {
        labelItems.push(order);
      }
    }

    const [tenant] = await query('SELECT * FROM tenants WHERE id = ?', [req.tenantId]);
    const template = await getLabelTemplate(req.tenantId);

    await generateShippingLabelPDF(res, { orders: labelItems, tenant, template });
  } catch (err) {
    console.error('[Label] Batch label error:', err);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate shipping labels' });
  }
});

// GET /api/orders/:id/barcode — generate barcode SVG for the order
router.get('/:id/barcode', async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id, order_number, tracking_token FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Generate a simple visual barcode SVG (Code-like pattern from tracking token bytes)
    const text = order.tracking_token || order.order_number;
    const barWidth = 2;
    const barCount = text.length * 8;
    const width = barCount * barWidth + 20;
    const height = 80;

    let bars = '';
    let x = 10;
    for (let i = 0; i < text.length; i++) {
      const byte = text.charCodeAt(i);
      for (let bit = 7; bit >= 0; bit--) {
        const fill = (byte >> bit) & 1 ? '#000' : '#fff';
        bars += `<rect x="${x}" y="5" width="${barWidth}" height="60" fill="${fill}"/>`;
        x += barWidth;
      }
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#fff"/>
  ${bars}
  <text x="${width / 2}" y="${height - 6}" font-family="monospace" font-size="10" text-anchor="middle" fill="#000">${text}</text>
</svg>`;

    res.set('Content-Type', 'image/svg+xml');
    res.send(svg);
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to generate barcode' });
  }
});

// PATCH /api/orders/:id/assign-driver — assign a driver to an order
router.patch('/:id/assign-driver', async (req, res) => {
  try {
    const { driver_id } = req.body;
    if (!driver_id) return res.status(400).json({ success: false, message: 'driver_id required' });

    const [order] = await query(
      'SELECT id, status, awb_number FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const [driver] = await query(
      'SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?',
      [driver_id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });

    await execute(
      "UPDATE orders SET driver_id = ?, pickup_driver_id = COALESCE(pickup_driver_id, ?), status = CASE WHEN status IN ('pending','confirmed') THEN 'assigned' ELSE status END WHERE id = ? AND tenant_id = ?",
      [driver_id, driver_id, req.params.id, req.tenantId]
    );

    // NOTE: Driver stays in current status until they explicitly accept.
    // Status changes to 'busy' in POST /api/driver-app/orders/:id/accept

    // Track assignment in order_assignments table (for assigned_at timestamp)
    await execute('UPDATE order_assignments SET is_current = FALSE WHERE order_id = ?', [req.params.id]);
    await execute(
      'INSERT INTO order_assignments (order_id, driver_id, assigned_by, assigned_at, is_current) VALUES (?, ?, ?, NOW(), TRUE)',
      [req.params.id, driver_id, req.user.id]
    );

    await execute(
      'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
      [req.params.id, 'assigned', req.user.id, `Assigned to driver: ${driver.full_name}`]
    );

    // ✨ AUTO-GENERATE INVOICE WHEN ORDER BECOMES CONFIRMED ✨
    if (order.status === 'pending') {
      try {
        const invoice = await createInvoiceFromOrder(req.params.id, req.tenantId, req.user.id);
        if (invoice) {
          console.log(`✅ Invoice ${invoice.invoice_number} auto-created for order ${order.id}`);
        }
      } catch (invoiceErr) {
        console.error('⚠️ Failed to auto-create invoice:', invoiceErr.message);
        // Don't fail the assignment if invoice creation fails
      }

      // ✨ MODULE B: AUTO-ASSIGN AWB NUMBER (only if not already assigned) ✨
      try {
        if (!order.awb_number) {
          const awbNumber = await generateAWB(req.tenantId);
          await execute('UPDATE orders SET awb_number = ? WHERE id = ? AND tenant_id = ?', [awbNumber, req.params.id, req.tenantId]);
          console.log(`✅ AWB ${awbNumber} assigned to order ${order.id}`);
        }
      } catch (awbErr) {
        console.error('⚠️ Failed to auto-assign AWB:', awbErr.message);
      }
    }

    // Notify driver via push notification (FCM + Web Push) + email + SMS to recipient
    notifyDriverAssigned({ order, driver, tenantId: req.tenantId })
      .catch(e => console.error('[assign-driver] notify error:', e.message));

    return res.json({ success: true, message: `Order assigned to ${driver.full_name}`, driver_id });
  } catch (err) {
    console.error('[assign-driver]', err.message, err.stack?.split('\n')[1]);
    return res.status(500).json({ success: false, message: 'Failed to assign driver' });
  }
});

// PUT /api/orders/:id
router.put('/:id', async (req, res) => {
  try {
    const {
      zone_id, order_type, category,
      sender_name, sender_phone, sender_address, sender_lat, sender_lng,
      recipient_name, recipient_phone, recipient_email,
      recipient_address, recipient_area, recipient_emirate, recipient_lat, recipient_lng,
      weight_kg, dimensions, description, special_instructions, payment_method,
      cod_amount, delivery_fee, discount, scheduled_at, notes,
    } = req.body;

    if (!recipient_name || !recipient_phone || !recipient_address) {
      return res.status(400).json({ success: false, message: 'Recipient name, phone and address required' });
    }

    // Validate ENUM fields (same whitelist as POST)
    const VALID_ORDER_TYPES = ['standard', 'express', 'same_day', 'scheduled', 'return'];
    const VALID_CATEGORIES  = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
    const VALID_PAY_METHODS = ['cod', 'prepaid', 'credit', 'wallet'];

    const _order_type = (!order_type || !VALID_ORDER_TYPES.includes(order_type)) ? 'standard' : order_type;
    const _category   = (!category   || !VALID_CATEGORIES.includes(category))    ? 'parcel'   : category;
    const _payment_method = (!payment_method || !VALID_PAY_METHODS.includes(payment_method)) ? 'cod' : payment_method;
    const _recipient_emirate = recipient_emirate ? String(recipient_emirate).slice(0, 100) : null;

    // Coerce numeric fields (same as POST)
    const _cod_amount   = cod_amount   === '' || cod_amount   == null ? 0    : parseFloat(cod_amount)   || 0;
    const _delivery_fee = delivery_fee === '' || delivery_fee == null ? 0    : parseFloat(delivery_fee) || 0;
    const _discount     = discount     === '' || discount     == null ? 0    : parseFloat(discount)     || 0;
    const _weight_kg    = weight_kg    === '' || weight_kg    == null ? null : parseFloat(weight_kg)    || null;

    if (_weight_kg !== null && _weight_kg > 99999) {
      return res.status(400).json({ success: false, message: 'Weight must be less than 100,000 kg' });
    }
    if (_cod_amount > 99999999)   return res.status(400).json({ success: false, message: 'COD amount is too large' });
    if (_delivery_fee > 99999999) return res.status(400).json({ success: false, message: 'Delivery fee is too large' });
    if (_discount > 99999999)     return res.status(400).json({ success: false, message: 'Discount is too large' });

    const total_amount = _cod_amount + _delivery_fee - _discount;

    // ── Financial Engine: commission, VAT, net payout (#60 #61 #62) ──
    let finConfig;
    try { finConfig = await getFinancialConfig(req.tenantId); } catch { finConfig = { commissionPercent: 0, vatEnabled: false, vatRate: 0, vatNumber: '', applyVatOnDeliveryFee: true, applyVatOnCod: false }; }
    const fin = computeOrderFinancials({
      deliveryFee: _delivery_fee,
      discount: _discount,
      codAmount: _cod_amount,
      config: finConfig,
    });

    // ── Auto-detect zone from recipient coordinates if not provided ──
    let resolvedZoneId = zone_id || null;
    if (!resolvedZoneId && recipient_lat && recipient_lng) {
      try {
        resolvedZoneId = await detectZone(req.tenantId, parseFloat(recipient_lat), parseFloat(recipient_lng));
      } catch (e) { console.error('Zone auto-detect error:', e); }
    }

    await execute(
      `UPDATE orders SET
        zone_id=?, order_type=?, category=?,
        sender_name=?, sender_phone=?, sender_address=?, sender_lat=?, sender_lng=?,
        recipient_name=?, recipient_phone=?, recipient_email=?,
        recipient_address=?, recipient_area=?, recipient_emirate=?, recipient_lat=?, recipient_lng=?,
        weight_kg=?, dimensions=?, description=?, special_instructions=?, payment_method=?,
        cod_amount=?, delivery_fee=?, discount=?, total_amount=?,
        commission_rate=?, commission_amount=?, vat_rate=?, vat_amount=?, platform_fee=?, net_payable=?,
        scheduled_at=?, notes=?
       WHERE id = ? AND tenant_id = ?`,
      [resolvedZoneId, _order_type, _category,
       sender_name || null, sender_phone || null, sender_address || null, sender_lat || null, sender_lng || null,
       recipient_name, recipient_phone, recipient_email || null,
       recipient_address, recipient_area || null, _recipient_emirate, recipient_lat || null, recipient_lng || null,
       _weight_kg, dimensions || null, description || null, special_instructions || null, _payment_method,
       _cod_amount, _delivery_fee, _discount, fin.totalAmount,
       fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable,
       scheduled_at || null, notes || null, req.params.id, req.tenantId]
    );
    // ── Update packages if provided (edit flow) ──
    const { packages: editPackages } = req.body;
    if (Array.isArray(editPackages) && editPackages.length > 0) {
      try {
        const existingPkgs = await query(
          'SELECT id, barcode, tracking_number, sequence FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
          [req.params.id, req.tenantId]
        );

        for (let i = 0; i < editPackages.length; i++) {
          const pkg = editPackages[i];
          if (i < existingPkgs.length) {
            // Update existing package
            await execute(
              `UPDATE packages SET
                recipient_name=?, recipient_phone=?,
                address=?, area=?, emirate=?, lat=?, lng=?,
                weight_kg=?, dimensions=?, category=?,
                description=?, special_instructions=?,
                cod_amount=?, delivery_fee=?, payment_method=?, discount=?
               WHERE id=?`,
              [
                pkg.recipient_name || recipient_name,
                pkg.recipient_phone || recipient_phone,
                pkg.recipient_address || pkg.address || recipient_address,
                pkg.recipient_area || pkg.area || null,
                pkg.recipient_emirate || pkg.emirate || 'Dubai',
                pkg.recipient_lat || pkg.lat || null,
                pkg.recipient_lng || pkg.lng || null,
                pkg.weight_kg ? parseFloat(pkg.weight_kg) : null,
                pkg.dimensions || null,
                pkg.category || _category,
                pkg.description || null,
                pkg.special_instructions || null,
                parseFloat(pkg.cod_amount) || 0,
                parseFloat(pkg.delivery_fee) || 0,
                pkg.payment_method || _payment_method,
                parseFloat(pkg.discount) || 0,
                existingPkgs[i].id,
              ]
            );

            // Cascade update to order_stops linked to this package
            await execute(
              `UPDATE order_stops SET
                contact_name=?, contact_phone=?,
                address=?, area=?, emirate=?, lat=?, lng=?,
                cod_amount=?, special_instructions=?
               WHERE package_id=? AND order_id=?`,
              [
                pkg.recipient_name || recipient_name,
                pkg.recipient_phone || recipient_phone,
                pkg.recipient_address || pkg.address || recipient_address,
                pkg.recipient_area || pkg.area || null,
                pkg.recipient_emirate || pkg.emirate || 'Dubai',
                pkg.recipient_lat || pkg.lat || null,
                pkg.recipient_lng || pkg.lng || null,
                parseFloat(pkg.cod_amount) || 0,
                pkg.special_instructions || null,
                existingPkgs[i].id,
                req.params.id,
              ]
            );
          } else {
            // Insert new package (if more packages were added)
            const masterTracking = (await query('SELECT master_tracking FROM orders WHERE id=?', [req.params.id]))[0]?.master_tracking || `TRK-${req.params.id}`;
            const seq = i + 1;
            const pkgBarcode = `${masterTracking}-${seq}`;
            await execute(
              `INSERT INTO packages (
                tenant_id, order_id, barcode, tracking_number, sequence,
                recipient_name, recipient_phone,
                address, area, emirate, lat, lng,
                weight_kg, dimensions, category, description, special_instructions,
                cod_amount, delivery_fee, payment_method, discount
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                req.tenantId, req.params.id, pkgBarcode, pkgBarcode, seq,
                pkg.recipient_name || recipient_name,
                pkg.recipient_phone || recipient_phone,
                pkg.recipient_address || pkg.address || recipient_address,
                pkg.recipient_area || pkg.area || null,
                pkg.recipient_emirate || pkg.emirate || 'Dubai',
                pkg.recipient_lat || pkg.lat || null,
                pkg.recipient_lng || pkg.lng || null,
                pkg.weight_kg ? parseFloat(pkg.weight_kg) : null,
                pkg.dimensions || null,
                pkg.category || _category,
                pkg.description || null,
                pkg.special_instructions || null,
                parseFloat(pkg.cod_amount) || 0,
                parseFloat(pkg.delivery_fee) || 0,
                pkg.payment_method || _payment_method,
                parseFloat(pkg.discount) || 0,
              ]
            );
          }
        }

        // Remove extra packages if fewer were submitted
        if (existingPkgs.length > editPackages.length) {
          for (let i = editPackages.length; i < existingPkgs.length; i++) {
            await execute('DELETE FROM order_stops WHERE package_id=? AND order_id=?', [existingPkgs[i].id, req.params.id]);
            await execute('DELETE FROM packages WHERE id=?', [existingPkgs[i].id]);
          }
        }

        // Update total_packages count
        await execute('UPDATE orders SET total_packages=? WHERE id=?', [editPackages.length, req.params.id]);
      } catch (pkgErr) {
        console.error('[Orders] Package update during edit error:', pkgErr.message);
        // Non-blocking: order update still succeeded
      }
    }

    const [order] = await query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: order });
  } catch (err) {
    console.error('[Orders] Update error:', err);
    let msg = 'Failed to update order';
    if (err.code === 'ER_WARN_DATA_OUT_OF_RANGE') {
      msg = 'One or more numeric values are out of range.';
    } else if (err.code === 'WARN_DATA_TRUNCATED') {
      msg = 'Invalid value for one or more fields. Please check order type, category, and payment method.';
    }
    return res.status(500).json({ success: false, message: msg });
  }
});

/* ── Order items management ─────────────────────────────────────── */

// GET /api/orders/:id/items — list items for an order
router.get('/:id/items', async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const items = await query('SELECT * FROM order_items WHERE order_id = ?', [req.params.id]);
    return res.json({ success: true, data: items });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch items' });
  }
});

// POST /api/orders/:id/items — add item to an order
router.post('/:id/items', async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const { name, quantity = 1, weight_kg, unit_price = 0, notes } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Item name required' });
    const result = await execute(
      'INSERT INTO order_items (order_id, name, quantity, weight_kg, unit_price, notes) VALUES (?, ?, ?, ?, ?, ?)',
      [req.params.id, name, parseInt(quantity) || 1, weight_kg ? parseFloat(weight_kg) : null, parseFloat(unit_price) || 0, notes || null]
    );
    const [item] = await query('SELECT * FROM order_items WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: item });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to add item' });
  }
});

// PUT /api/orders/:id/items/:itemId — update an order item
router.put('/:id/items/:itemId', async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const { name, quantity, weight_kg, unit_price, notes } = req.body;
    await execute(
      'UPDATE order_items SET name=?, quantity=?, weight_kg=?, unit_price=?, notes=? WHERE id = ? AND order_id = ?',
      [name, parseInt(quantity) || 1, weight_kg ? parseFloat(weight_kg) : null, parseFloat(unit_price) || 0, notes || null, req.params.itemId, req.params.id]
    );
    const [item] = await query('SELECT * FROM order_items WHERE id = ?', [req.params.itemId]);
    return res.json({ success: true, data: item });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update item' });
  }
});

// DELETE /api/orders/:id/items/:itemId — remove an order item
router.delete('/:id/items/:itemId', async (req, res) => {
  try {
    const [order] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    await execute('DELETE FROM order_items WHERE id = ? AND order_id = ?', [req.params.itemId, req.params.id]);
    return res.json({ success: true, message: 'Item removed' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to remove item' });
  }
});

// DELETE /api/orders/:id — soft-delete (archive) an order
router.delete('/:id', async (req, res) => {
  try {
    const [order] = await query(
      "SELECT id, status FROM orders WHERE id = ? AND tenant_id = ?",
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const nonDeletable = ['picked_up', 'in_transit'];
    if (nonDeletable.includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot archive an order with status '${order.status}'`,
      });
    }

    await execute(
      "UPDATE orders SET status = 'cancelled' WHERE id = ? AND tenant_id = ?",
      [req.params.id, req.tenantId]
    );
    return res.json({ success: true, message: 'Order cancelled/archived' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to archive order' });
  }
});

// POST /api/orders/:id/rate-driver — submit 1-5 star rating for the driver
router.post('/:id/rate-driver', async (req, res) => {
  try {
    const rating = parseInt(req.body.rating);
    if (!rating || rating < 1 || rating > 5) {
      return res.status(400).json({ success: false, message: 'Rating must be between 1 and 5' });
    }

    // Validate optional comment (max 500 chars, strip HTML)
    let comment = null;
    if (req.body.comment != null && String(req.body.comment).trim()) {
      comment = String(req.body.comment).trim().replace(/<[^>]*>/g, '').slice(0, 500);
    }

    const [order] = await query(
      'SELECT id, driver_id, status, driver_rating FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (order.status !== 'delivered') {
      return res.status(400).json({ success: false, message: 'Can only rate delivered orders' });
    }
    if (order.driver_rating) {
      return res.status(409).json({ success: false, message: 'Order has already been rated' });
    }
    if (!order.driver_id) {
      return res.status(400).json({ success: false, message: 'No driver assigned to this order' });
    }

    // Save rating + optional comment on the order
    await execute(
      'UPDATE orders SET driver_rating = ?, review_comment = ?, driver_rated_at = NOW() WHERE id = ?',
      [rating, comment, order.id]
    );

    // Recalculate driver's average rating
    const [avg] = await query(
      'SELECT AVG(driver_rating) as avg_rating, COUNT(*) as total FROM orders WHERE driver_id = ? AND driver_rating IS NOT NULL',
      [order.driver_id]
    );
    if (avg?.avg_rating != null) {
      await execute(
        'UPDATE drivers SET rating = ? WHERE id = ?',
        [parseFloat(avg.avg_rating).toFixed(2), order.driver_id]
      );
    }

    return res.json({ success: true, message: 'Rating submitted', rating, driver_id: order.driver_id });
  } catch (err) {
    console.error('Rate driver error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit rating' });
  }
});

export default router;
