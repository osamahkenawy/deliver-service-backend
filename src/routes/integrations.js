import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();

import crypto from 'crypto';

// GET /api/integrations — list API keys
router.use(authMiddleware);

router.get('/', async (req, res) => {
  try {
    const keys = await query(
      'SELECT id, name, permissions, last_used_at, expires_at, is_active, created_at FROM api_keys WHERE tenant_id = ? ORDER BY created_at DESC',
      [req.tenantId]
    );
    return res.json({ success: true, data: keys });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch API keys' });
  }
});

// POST /api/integrations — create API key
router.post('/', async (req, res) => {
  try {
    const { name, permissions = ['orders:read'], expires_at } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Name required' });
    const api_key = 'td_' + crypto.randomBytes(24).toString('hex');
    const secret = crypto.randomBytes(32).toString('hex');
    const result = await execute(
      `INSERT INTO api_keys (tenant_id, name, api_key, secret, permissions, expires_at, is_active, created_by)
       VALUES (?, ?, ?, ?, ?, ?, TRUE, ?)`,
      [req.tenantId, name, api_key, secret, JSON.stringify(permissions), expires_at || null, req.user.id]
    );
    const [key] = await query('SELECT * FROM api_keys WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: key, message: 'Save the API key now — it will not be shown again.' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to create API key' });
  }
});

// PATCH /api/integrations/:id/toggle
router.patch('/:id/toggle', async (req, res) => {
  try {
    await execute(
      'UPDATE api_keys SET is_active = NOT is_active WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    return res.json({ success: true, message: 'API key updated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update API key' });
  }
});

// DELETE /api/integrations/:id
router.delete('/:id', async (req, res) => {
  try {
    await execute('DELETE FROM api_keys WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'API key deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete API key' });
  }
});

export default router;
