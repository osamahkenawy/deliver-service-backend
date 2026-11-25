import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { dispatchReturnWebhook, returnStatusToEvent } from '../lib/webhook-dispatcher.js';
import {
  ensureReturnColumns, createReturnPickupOrder, syncReturnsFromOrders, recordReturnRefund, ReturnError,
} from '../lib/return-orders.js';
import { onOrderCancelled } from '../lib/order-lifecycle.js';

const router = express.Router();
router.use(authMiddleware);

/* ── Ensure returns table ────────────────────────────────── */
export async function ensureReturnsTable() {
  await execute(`
    CREATE TABLE IF NOT EXISTS returns_requests (
      id            INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id     INT NOT NULL,
      order_id      INT NOT NULL,
      order_number  VARCHAR(50),
      reason        VARCHAR(100) NOT NULL,
      notes         TEXT,
      pickup_address TEXT,
      pickup_date   DATE,
      status        ENUM('requested','approved','pickup_scheduled','picked_up','received','refunded','rejected','cancelled')
                    NOT NULL DEFAULT 'requested',
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      resolved_at   DATETIME,
      created_by    INT,
      INDEX idx_tenant (tenant_id),
      INDEX idx_order  (order_id),
      INDEX idx_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

/* ── GET /api/returns — list returns ──────────────────────── */
// The return's pickup order (lib/return-orders.js) and its driver, for the list and the detail
const RETURN_SELECT = `
      SELECT r.*, o.recipient_name, o.recipient_phone, o.recipient_address,
             o.status AS order_status, o.order_number AS orig_order_number,
             o.cod_amount, o.payment_method, o.client_id,
             ro.order_number AS return_order_number, ro.status AS return_order_status,
             ro.tracking_token AS return_tracking_token, rd.full_name AS return_driver_name
      FROM returns_requests r
      LEFT JOIN orders o ON r.order_id = o.id AND o.tenant_id = r.tenant_id
      LEFT JOIN orders ro ON ro.id = r.return_order_id AND ro.tenant_id = r.tenant_id
      LEFT JOIN drivers rd ON rd.id = ro.driver_id`;

router.get('/', async (req, res) => {
  try {
    await ensureReturnColumns();
    await syncReturnsFromOrders(req.tenantId).catch(e => console.error('[Returns] sync:', e.message));
    const { status, search } = req.query;
    let sql = `${RETURN_SELECT}
      WHERE r.tenant_id = ?
    `;
    const params = [req.tenantId];

    if (status) {
      sql += ' AND r.status = ?';
      params.push(status);
    }
    if (search) {
      sql += ' AND (r.order_number LIKE ? OR o.recipient_name LIKE ?)';
      params.push(`%${search}%`, `%${search}%`);
    }
    sql += ' ORDER BY r.created_at DESC';

    const rows = await query(sql, params);
    res.json({ success: true, returns: rows });
  } catch (err) {
    console.error('GET /returns error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch returns' });
  }
});

/* ── Order lookup for the New Return form ─────────────────── */
// Phone numbers are masked down to their last 4 digits in the lookup list.
export function maskPhone(phone) {
  if (phone === null || phone === undefined || phone === '') return null;
  const digits = String(phone).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length <= 4) return '*'.repeat(digits.length);
  return '*'.repeat(digits.length - 4) + digits.slice(-4);
}
// Escape LIKE wildcards so a typed % or _ is matched literally (MySQL's default escape is \).
const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

/* ── GET /api/returns/order-lookup?q= — find an order to return ── */
// Matches order number, tracking token, recipient name or phone (tenant-scoped, max 10).
router.get('/order-lookup', async (req, res) => {
  try {
    const raw = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (raw.length < 2) return res.json({ success: true, data: [], orders: [] });
    const like = `%${escapeLike(raw)}%`;
    const digits = raw.replace(/\D/g, '');
    let phoneClause = 'o.recipient_phone LIKE ?';
    const params = [req.tenantId, like, like, like, like];
    if (digits.length >= 4) {
      // Also match the digits regardless of spaces, dashes, brackets or a leading +
      phoneClause = `(o.recipient_phone LIKE ? OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(o.recipient_phone, ' ', ''), '-', ''), '+', ''), '(', ''), ')', '') LIKE ?)`;
      params.push(`%${digits}%`);
    }
    const rows = await query(
      `SELECT o.id, o.order_number, o.recipient_name, o.recipient_phone, o.status, o.created_at
       FROM orders o
       WHERE o.tenant_id = ?
         AND (o.order_number LIKE ? OR o.tracking_token LIKE ? OR o.recipient_name LIKE ? OR ${phoneClause})
       ORDER BY o.created_at DESC
       LIMIT 10`,
      params
    );
    const orders = rows.map(r => ({
      id: r.id,
      order_number: r.order_number,
      recipient_name: r.recipient_name,
      recipient_phone: maskPhone(r.recipient_phone),
      status: r.status,
      created_at: r.created_at,
    }));
    return res.json({ success: true, data: orders, orders });
  } catch (err) {
    console.error('GET /returns/order-lookup error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to search orders' });
  }
});

/* ── GET /api/returns/:id — single return detail ──────────── */
router.get('/:id', async (req, res) => {
  try {
    await ensureReturnColumns();
    await syncReturnsFromOrders(req.tenantId).catch(e => console.error('[Returns] sync:', e.message));
    const rows = await query(`${RETURN_SELECT} WHERE r.id = ? AND r.tenant_id = ?`, [req.params.id, req.tenantId]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Return not found' });
    res.json({ success: true, returnRequest: rows[0] });
  } catch (err) {
    console.error('GET /returns/:id error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch return' });
  }
});

/* ── POST /api/returns — create return request ─────────── */
router.post('/', async (req, res) => {
  try {
    await ensureReturnColumns();
    const { order_id, reason, notes, pickup_address, pickup_date } = req.body;
    if (!order_id || !reason) {
      return res.status(400).json({ success: false, message: 'order_id and reason are required' });
    }

    // Verify order exists and belongs to tenant
    const [order] = await query(
      'SELECT id, order_number, status FROM orders WHERE id = ? AND tenant_id = ?',
      [order_id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    // A customer return is for a delivered order (one not delivered comes back as Returned, which
    // opens its return by itself), and an order has one open return at a time
    if (order.status !== 'delivered') {
      return res.status(400).json({ success: false, code: 'NOT_DELIVERED', message: 'Only a delivered order can be returned by the customer. Mark an undelivered order Returned instead.' });
    }
    const [open] = await query(
      "SELECT id FROM returns_requests WHERE tenant_id = ? AND order_id = ? AND status NOT IN ('rejected','cancelled','refunded') LIMIT 1",
      [req.tenantId, order.id]
    );
    if (open) return res.status(409).json({ success: false, code: 'RETURN_EXISTS', return_id: open.id, message: `This order already has an open return (RET-${String(open.id).padStart(4, '0')})` });

    const result = await execute(
      `INSERT INTO returns_requests (tenant_id, order_id, order_number, reason, notes, pickup_address, pickup_date, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, order_id, order.order_number, reason, notes || null, pickup_address || null, pickup_date || null, req.user?.id || null]
    );
    dispatchReturnWebhook(req.tenantId, result.insertId, 'return.created');

    res.status(201).json({
      success: true,
      message: 'Return request created',
      data: { id: result.insertId, order_id, order_number: order.order_number, reason },
      returnId: result.insertId,
    });
  } catch (err) {
    console.error('POST /returns error:', err);
    res.status(500).json({ success: false, message: 'Failed to create return request' });
  }
});

/* ── PATCH /api/returns/:id/status — update return status ─── */
const VALID_RETURN_TRANSITIONS = {
  requested:        ['approved', 'rejected'],
  approved:         ['pickup_scheduled', 'cancelled'],
  pickup_scheduled: ['picked_up', 'cancelled'],
  picked_up:        ['received'],
  received:         ['refunded'],
  rejected:         [],
  refunded:         [],
  cancelled:        [],
};

router.patch('/:id/status', async (req, res) => {
  try {
    await ensureReturnColumns();
    await syncReturnsFromOrders(req.tenantId).catch(() => {});
    const { status, notes } = req.body;
    if (!status) return res.status(400).json({ success: false, message: 'status is required' });

    const rows = await query(
      `SELECT r.id, r.status, r.return_order_id, ro.status AS return_order_status, ro.order_number AS return_order_number, ro.driver_id AS return_driver_id
       FROM returns_requests r LEFT JOIN orders ro ON ro.id = r.return_order_id AND ro.tenant_id = r.tenant_id
       WHERE r.id = ? AND r.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Return not found' });

    const current = rows[0].status;
    const allowed = VALID_RETURN_TRANSITIONS[current] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_TRANSITION', from: current, to: status, allowed,
        message: `Cannot transition from "${current}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`,
      });
    }
    const pickup = rows[0].return_order_id && rows[0].return_order_status && rows[0].return_order_status !== 'cancelled'
      ? { id: rows[0].return_order_id, status: rows[0].return_order_status, number: rows[0].return_order_number, driverId: rows[0].return_driver_id }
      : null;

    // Refunded: the amount and who paid the customer (lib/return-orders.js)
    if (status === 'refunded') {
      const r = await recordReturnRefund({
        tenantId: req.tenantId, returnId: rows[0].id, amount: req.body.refund_amount, refundBy: req.body.refund_by, userId: req.user?.id || null,
      });
      return res.json({ success: true, message: 'Return refunded', data: r });
    }
    // The pickup order moves the return once the driver collects it
    if (pickup && ['picked_up', 'received'].includes(status) && pickup.status !== 'delivered') {
      return res.status(400).json({
        success: false, code: 'PICKUP_ORDER_OPEN', return_order_number: pickup.number, return_order_status: pickup.status,
        message: `This return moves with its pickup order ${pickup.number} (${pickup.status}). Assign it a driver in Dispatch, or mark that order delivered.`,
      });
    }
    // Cancelling a return cancels its pickup order, unless the driver already has the parcel
    if (status === 'cancelled' && pickup) {
      if (['picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery', 'delivered'].includes(pickup.status)) {
        return res.status(400).json({ success: false, code: 'PICKUP_STARTED', message: `The driver already collected this return (${pickup.number}). It can't be cancelled now.` });
      }
      await cancelPickupOrder(req, pickup);
    }
    let pickupOrder = null;
    if (status === 'pickup_scheduled') {
      pickupOrder = await createReturnPickupOrder({ tenantId: req.tenantId, returnId: rows[0].id, userId: req.user?.id || null, pickupDate: req.body.pickup_date });
    }

    const resolved = ['refunded', 'rejected', 'cancelled'].includes(status) ? 'NOW()' : 'resolved_at';
    await execute(
      `UPDATE returns_requests SET status = ?, notes = COALESCE(?, notes),
        resolved_at = ${['refunded','rejected','cancelled'].includes(status) ? 'NOW()' : 'resolved_at'}
       WHERE id = ? AND tenant_id = ?`,
      [status, notes || null, req.params.id, req.tenantId]
    );

    res.json({ success: true, message: `Return status updated to ${status}`, pickup_order: pickupOrder });

    // The return request as stored, like return.created
    const webhookEvent = returnStatusToEvent(status);
    if (webhookEvent) dispatchReturnWebhook(req.tenantId, rows[0].id, webhookEvent);
  } catch (err) {
    if (err instanceof ReturnError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('PATCH /returns/:id/status error:', err);
    res.status(500).json({ success: false, message: 'Failed to update return status' });
  }
});

/* ── POST /api/returns/:id/pickup-order — the pickup order for a return scheduled before they existed ──
   (Schedule pickup creates it now; returns already at Pickup scheduled had none, so nobody was sent) */
router.post('/:id/pickup-order', async (req, res) => {
  try {
    await ensureReturnColumns();
    const [ret] = await query(
      `SELECT r.id, r.status, ro.status AS return_order_status
       FROM returns_requests r LEFT JOIN orders ro ON ro.id = r.return_order_id AND ro.tenant_id = r.tenant_id
       WHERE r.id = ? AND r.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!ret) return res.status(404).json({ success: false, message: 'Return not found' });
    if (ret.status !== 'pickup_scheduled') {
      return res.status(400).json({ success: false, code: 'INVALID_TRANSITION', message: 'Only a return waiting for pickup can get a pickup order' });
    }
    if (ret.return_order_status && ret.return_order_status !== 'cancelled') {
      return res.status(409).json({ success: false, code: 'PICKUP_ORDER_EXISTS', message: 'This return already has a pickup order' });
    }
    const pickupOrder = await createReturnPickupOrder({ tenantId: req.tenantId, returnId: ret.id, userId: req.user?.id || null, pickupDate: req.body?.pickup_date });
    return res.json({ success: true, pickup_order: pickupOrder });
  } catch (err) {
    if (err instanceof ReturnError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('POST /returns/:id/pickup-order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create the pickup order' });
  }
});

// A return's pickup order not collected yet is cancelled with the return
async function cancelPickupOrder(req, pickup) {
  const upd = await execute(
    "UPDATE orders SET status = 'cancelled', cancelled_at = NOW() WHERE id = ? AND tenant_id = ? AND status IN ('pending','confirmed','assigned','accepted','pickup_assigned')",
    [pickup.id, req.tenantId]
  );
  if (!upd.affectedRows) return;
  await execute(
    'INSERT INTO order_status_logs (order_id, status, changed_by, note) VALUES (?, ?, ?, ?)',
    [pickup.id, 'cancelled', req.user?.id || null, 'Return cancelled']
  );
  await onOrderCancelled({ tenantId: req.tenantId, orderId: pickup.id, userId: req.user?.id || null, note: 'Return cancelled', driverId: pickup.driverId });
}

// DELETE /api/returns/:id — cancel/remove a return request
router.delete('/:id', async (req, res) => {
  try {
    await ensureReturnColumns();
    await syncReturnsFromOrders(req.tenantId).catch(() => {});
    const [ret] = await query(
      `SELECT r.id, r.status, r.return_order_id, ro.status AS return_order_status, ro.order_number AS return_order_number, ro.driver_id AS return_driver_id
       FROM returns_requests r LEFT JOIN orders ro ON ro.id = r.return_order_id AND ro.tenant_id = r.tenant_id
       WHERE r.id = ? AND r.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!ret) return res.status(404).json({ success: false, message: 'Return not found' });

    const nonCancellable = ['refunded', 'received', 'rejected', 'picked_up'];
    if (nonCancellable.includes(ret.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel a return that is already ${ret.status}` });
    }
    if (ret.return_order_id && ret.return_order_status && ret.return_order_status !== 'cancelled') {
      if (['picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery', 'delivered'].includes(ret.return_order_status)) {
        return res.status(400).json({ success: false, code: 'PICKUP_STARTED', message: `The driver already collected this return (${ret.return_order_number}). It can't be cancelled now.` });
      }
      await cancelPickupOrder(req, { id: ret.return_order_id, status: ret.return_order_status, driverId: ret.return_driver_id });
    }

    await execute(
      "UPDATE returns_requests SET status = 'cancelled', resolved_at = NOW() WHERE id = ? AND tenant_id = ?",
      [req.params.id, req.tenantId]
    );
    return res.json({ success: true, message: 'Return cancelled' });
  } catch (err) {
    console.error('DELETE /returns/:id error:', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel return' });
  }
});

export default router;
