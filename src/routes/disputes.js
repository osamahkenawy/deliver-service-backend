import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';

const router = express.Router();
router.use(authMiddleware);

// ═══════════════════════════════════════════════════════════════
// #108 — DISPUTE MANAGEMENT
// ═══════════════════════════════════════════════════════════════

// GET /api/disputes — list disputes
router.get('/', async (req, res) => {
  try {
    const { status, client_id, page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = 'd.tenant_id = ?';
    const params = [req.tenantId];
    if (status) { where += ' AND d.status = ?'; params.push(status); }
    if (client_id) { where += ' AND d.client_id = ?'; params.push(client_id); }

    const disputes = await query(
      `SELECT d.*, o.order_number, c.full_name as client_name
       FROM disputes d
       LEFT JOIN orders o ON d.order_id = o.id
       LEFT JOIN clients c ON d.client_id = c.id
       WHERE ${where}
       ORDER BY d.created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );
    const [{ total }] = await query(`SELECT COUNT(*) as total FROM disputes d WHERE ${where}`, params);

    return res.json({ success: true, data: disputes, pagination: { page: parseInt(page), limit: parseInt(limit), total } });
  } catch (err) {
    console.error('Disputes list error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch disputes' });
  }
});

// POST /api/disputes — create dispute
router.post('/', async (req, res) => {
  try {
    const { order_id, client_id, dispute_type, description, amount } = req.body;
    if (!order_id || !dispute_type) return res.status(400).json({ success: false, message: 'order_id and dispute_type required' });

    const result = await execute(
      `INSERT INTO disputes (tenant_id, order_id, client_id, dispute_type, description, amount, status, raised_by)
       VALUES (?,?,?,?,?,?,?,?)`,
      [req.tenantId, order_id, client_id || null, dispute_type, description || '', amount || 0, 'open', req.user?.id]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'dispute.created', entityType: 'dispute', entityId: result.insertId,
      newValue: { order_id, dispute_type, amount } });

    return res.status(201).json({ success: true, data: { id: result.insertId, status: 'open' } });
  } catch (err) {
    console.error('Create dispute error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create dispute' });
  }
});

// PATCH /api/disputes/:id — update dispute status
router.patch('/:id', async (req, res) => {
  try {
    const { status, resolution, resolved_amount } = req.body;
    if (!['investigating', 'resolved', 'rejected', 'escalated'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const [dispute] = await query('SELECT * FROM disputes WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!dispute) return res.status(404).json({ success: false, message: 'Dispute not found' });

    const isResolving = ['resolved', 'rejected'].includes(status);

    await execute(
      'UPDATE disputes SET status = ?, resolution = ?, resolved_amount = ?, resolved_by = ?, resolved_at = ? WHERE id = ?',
      [status, resolution || dispute.resolution, resolved_amount ?? dispute.resolved_amount,
       isResolving ? req.user?.id : dispute.resolved_by, isResolving ? new Date() : dispute.resolved_at, dispute.id]
    );

    // If resolved with amount, create a refund
    if (status === 'resolved' && resolved_amount > 0) {
      await execute(
        `INSERT INTO refunds (tenant_id, order_id, invoice_id, amount, reason, status, requested_by, created_at)
         VALUES (?,?,NULL,?,?,?,?, NOW())`,
        [req.tenantId, dispute.order_id, resolved_amount, `Dispute #${dispute.id} resolution: ${resolution}`, 'approved', req.user?.id]
      );
    }

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: `dispute.${status}`, entityType: 'dispute', entityId: dispute.id,
      oldValue: { status: dispute.status }, newValue: { status, resolution, resolved_amount } });

    return res.json({ success: true, message: `Dispute ${status}` });
  } catch (err) {
    console.error('Update dispute error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update dispute' });
  }
});

// GET /api/disputes/stats — dispute summary
router.get('/stats', async (req, res) => {
  try {
    const [stats] = await query(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) as open_count,
         SUM(CASE WHEN status = 'investigating' THEN 1 ELSE 0 END) as investigating_count,
         SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) as resolved_count,
         SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) as rejected_count,
         COALESCE(SUM(CASE WHEN status = 'resolved' THEN resolved_amount ELSE 0 END), 0) as total_resolved_amount,
         COALESCE(SUM(amount), 0) as total_disputed_amount
       FROM disputes WHERE tenant_id = ?`,
      [req.tenantId]
    );
    return res.json({ success: true, data: stats });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch dispute stats' });
  }
});

export default router;
