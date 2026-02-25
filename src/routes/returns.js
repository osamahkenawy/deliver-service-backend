import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { dispatchWebhook, returnStatusToEvent } from '../lib/webhook-dispatcher.js';

const router = express.Router();
router.use(authMiddleware);

/* ── Ensure returns table ────────────────────────────────── */
async function ensureReturnsTable(tenantId) {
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
router.get('/', async (req, res) => {
  try {
    await ensureReturnsTable(req.tenantId);
    const { status, search } = req.query;
    let sql = `
      SELECT r.*, o.recipient_name, o.recipient_phone, o.recipient_address,
             o.status AS order_status, o.order_number AS orig_order_number
      FROM returns_requests r
      LEFT JOIN orders o ON r.order_id = o.id AND o.tenant_id = r.tenant_id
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

/* ── GET /api/returns/:id — single return detail ──────────── */
router.get('/:id', async (req, res) => {
  try {
    await ensureReturnsTable(req.tenantId);
    const rows = await query(
      `SELECT r.*, o.recipient_name, o.recipient_phone, o.recipient_address,
              o.status AS order_status, o.order_number AS orig_order_number,
              o.cod_amount, o.payment_method
       FROM returns_requests r
       LEFT JOIN orders o ON r.order_id = o.id AND o.tenant_id = r.tenant_id
       WHERE r.id = ? AND r.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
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
    await ensureReturnsTable(req.tenantId);
    const { order_id, reason, notes, pickup_address, pickup_date } = req.body;
    if (!order_id || !reason) {
      return res.status(400).json({ success: false, message: 'order_id and reason are required' });
    }

    // Verify order exists and belongs to tenant
    const [order] = await query(
      'SELECT id, order_number FROM orders WHERE id = ? AND tenant_id = ?',
      [order_id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const result = await execute(
      `INSERT INTO returns_requests (tenant_id, order_id, order_number, reason, notes, pickup_address, pickup_date, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, order_id, order.order_number, reason, notes || null, pickup_address || null, pickup_date || null, req.user?.id || null]
    );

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
    await ensureReturnsTable(req.tenantId);
    const { status, notes } = req.body;
    if (!status) return res.status(400).json({ success: false, message: 'status is required' });

    const rows = await query(
      'SELECT id, status FROM returns_requests WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Return not found' });

    const current = rows[0].status;
    const allowed = VALID_RETURN_TRANSITIONS[current] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot transition from "${current}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`,
      });
    }

    const resolved = ['refunded', 'rejected', 'cancelled'].includes(status) ? 'NOW()' : 'resolved_at';
    await execute(
      `UPDATE returns_requests SET status = ?, notes = COALESCE(?, notes),
        resolved_at = ${['refunded','rejected','cancelled'].includes(status) ? 'NOW()' : 'resolved_at'}
       WHERE id = ? AND tenant_id = ?`,
      [status, notes || null, req.params.id, req.tenantId]
    );

    res.json({ success: true, message: `Return status updated to ${status}` });

    const webhookEvent = returnStatusToEvent(status);
    if (webhookEvent) {
      dispatchWebhook({ tenantId: req.tenantId, event: webhookEvent, data: { id: req.params.id, status } });
    }
  } catch (err) {
    console.error('PATCH /returns/:id/status error:', err);
    res.status(500).json({ success: false, message: 'Failed to update return status' });
  }
});

// DELETE /api/returns/:id — cancel/remove a return request
router.delete('/:id', async (req, res) => {
  try {
    await ensureReturnsTable(req.tenantId);
    const [ret] = await query(
      'SELECT id, status FROM returns_requests WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!ret) return res.status(404).json({ success: false, message: 'Return not found' });

    const nonCancellable = ['refunded', 'received', 'rejected'];
    if (nonCancellable.includes(ret.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel a return that is already ${ret.status}` });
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
