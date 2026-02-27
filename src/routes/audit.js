import express from 'express';
import { query } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

// ═══════════════════════════════════════════════════════════════
// #94 — AUDIT LOG VIEWER
// ═══════════════════════════════════════════════════════════════

// GET /api/audit — paginated audit log with filters
router.get('/', async (req, res) => {
  try {
    const { action, entity_type, entity_id, user_id, date_from, date_to, page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = 'tenant_id = ?';
    const params = [req.tenantId];

    if (action) { where += ' AND action LIKE ?'; params.push(`%${action}%`); }
    if (entity_type) { where += ' AND entity_type = ?'; params.push(entity_type); }
    if (entity_id) { where += ' AND entity_id = ?'; params.push(entity_id); }
    if (user_id) { where += ' AND user_id = ?'; params.push(user_id); }
    if (date_from) { where += ' AND created_at >= ?'; params.push(date_from); }
    if (date_to) { where += ' AND created_at <= ?'; params.push(date_to + ' 23:59:59'); }

    const logs = await query(
      `SELECT * FROM audit_logs WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );
    const [{ total }] = await query(`SELECT COUNT(*) as total FROM audit_logs WHERE ${where}`, params);

    return res.json({
      success: true,
      data: logs.map(l => ({
        ...l,
        old_values: l.old_values ? (typeof l.old_values === 'string' ? JSON.parse(l.old_values) : l.old_values) : null,
        new_values: l.new_values ? (typeof l.new_values === 'string' ? JSON.parse(l.new_values) : l.new_values) : null,
      })),
      pagination: { page: parseInt(page), limit: parseInt(limit), total }
    });
  } catch (err) {
    console.error('Audit log error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch audit logs' });
  }
});

// GET /api/audit/actions — list distinct actions for filter dropdown
router.get('/actions', async (req, res) => {
  try {
    const actions = await query(
      'SELECT DISTINCT action FROM audit_logs WHERE tenant_id = ? ORDER BY action',
      [req.tenantId]
    );
    return res.json({ success: true, data: actions.map(a => a.action) });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch actions' });
  }
});

// GET /api/audit/entity-types — list distinct entity types
router.get('/entity-types', async (req, res) => {
  try {
    const types = await query(
      'SELECT DISTINCT entity_type FROM audit_logs WHERE tenant_id = ? ORDER BY entity_type',
      [req.tenantId]
    );
    return res.json({ success: true, data: types.map(t => t.entity_type) });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch entity types' });
  }
});

export default router;
