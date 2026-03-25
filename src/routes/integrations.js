import express from 'express';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

// ── Ensure extra columns exist (idempotent) ────────────────
(async () => {
  const cols = [
    { name: 'description', sql: "ALTER TABLE api_keys ADD COLUMN description VARCHAR(500) DEFAULT NULL AFTER name" },
    { name: 'request_count', sql: "ALTER TABLE api_keys ADD COLUMN request_count INT DEFAULT 0 AFTER last_used_at" },
    { name: 'last_used_ip', sql: "ALTER TABLE api_keys ADD COLUMN last_used_ip VARCHAR(45) DEFAULT NULL AFTER request_count" },
    { name: 'key_prefix', sql: "ALTER TABLE api_keys ADD COLUMN key_prefix VARCHAR(22) DEFAULT NULL AFTER api_key" },
  ];
  for (const col of cols) {
    try {
      const rows = await query(
        "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='api_keys' AND COLUMN_NAME=?",
        [col.name]
      );
      if (rows.length === 0) await execute(col.sql);
    } catch { /* ignore */ }
  }
  // Back-fill key_prefix for existing rows
  try {
    await execute("UPDATE api_keys SET key_prefix = CONCAT(LEFT(api_key,10),'…',RIGHT(api_key,4)) WHERE key_prefix IS NULL AND api_key IS NOT NULL");
  } catch { /* ignore */ }
})();

// ── GET /api/integrations — list API keys with usage stats ──
router.get('/', async (req, res) => {
  try {
    const keys = await query(
      `SELECT id, name, description, key_prefix,
              CONCAT(LEFT(api_key,10),'…',RIGHT(api_key,4)) AS key_preview,
              permissions, last_used_at, last_used_ip,
              request_count, expires_at, is_active, created_by, created_at
       FROM api_keys WHERE tenant_id = ? ORDER BY created_at DESC`,
      [req.tenantId]
    );
    return res.json({ success: true, data: keys });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch API keys' });
  }
});

// ── GET /api/integrations/:id — single key detail ───────────
router.get('/:id', async (req, res) => {
  try {
    const [key] = await query(
      `SELECT id, name, description, key_prefix,
              CONCAT(LEFT(api_key,10),'…',RIGHT(api_key,4)) AS key_preview,
              permissions, last_used_at, last_used_ip,
              request_count, expires_at, is_active, created_by, created_at
       FROM api_keys WHERE id = ? AND tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!key) return res.status(404).json({ success: false, message: 'API key not found' });
    return res.json({ success: true, data: key });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch API key' });
  }
});

// ── POST /api/integrations — create API key ─────────────────
router.post('/', async (req, res) => {
  try {
    const { name, description, permissions = 'read', expires_at } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Name required' });

    const api_key = 'td_' + crypto.randomBytes(24).toString('hex');
    const secret = crypto.randomBytes(32).toString('hex');
    const key_prefix = api_key.slice(0, 10) + '…' + api_key.slice(-4);

    const result = await execute(
      `INSERT INTO api_keys (tenant_id, name, description, api_key, secret, key_prefix, permissions, expires_at, is_active, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?)`,
      [req.tenantId, name.trim(), description?.trim() || null, api_key, secret, key_prefix,
       JSON.stringify(permissions), expires_at || null, req.user.id]
    );

    return res.status(201).json({
      success: true,
      data: {
        id: result.insertId,
        api_key,                 // full key — shown only once
        key_preview: key_prefix,
        name: name.trim(),
        description: description?.trim() || null,
        permissions,
      },
      message: 'Save the API key now — it will not be shown again.',
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to create API key' });
  }
});

// ── PUT /api/integrations/:id — update key name / description ─
router.put('/:id', async (req, res) => {
  try {
    const { name, description } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Name required' });

    const [existing] = await query('SELECT id FROM api_keys WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'API key not found' });

    await execute(
      'UPDATE api_keys SET name = ?, description = ? WHERE id = ? AND tenant_id = ?',
      [name.trim(), description?.trim() || null, req.params.id, req.tenantId]
    );
    return res.json({ success: true, message: 'API key updated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update API key' });
  }
});

// ── PATCH /api/integrations/:id/toggle — revoke/reactivate ──
router.patch('/:id/toggle', async (req, res) => {
  try {
    const [key] = await query('SELECT id, is_active FROM api_keys WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!key) return res.status(404).json({ success: false, message: 'API key not found' });

    await execute(
      'UPDATE api_keys SET is_active = NOT is_active WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    return res.json({ success: true, message: key.is_active ? 'API key revoked' : 'API key reactivated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update API key' });
  }
});

// ── POST /api/integrations/:id/regenerate — issue new key ───
router.post('/:id/regenerate', async (req, res) => {
  try {
    const [existing] = await query('SELECT id FROM api_keys WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'API key not found' });

    const api_key = 'td_' + crypto.randomBytes(24).toString('hex');
    const secret = crypto.randomBytes(32).toString('hex');
    const key_prefix = api_key.slice(0, 10) + '…' + api_key.slice(-4);

    await execute(
      'UPDATE api_keys SET api_key = ?, secret = ?, key_prefix = ?, request_count = 0, last_used_at = NULL, last_used_ip = NULL WHERE id = ? AND tenant_id = ?',
      [api_key, secret, key_prefix, req.params.id, req.tenantId]
    );

    return res.json({
      success: true,
      data: { api_key, key_preview: key_prefix },
      message: 'New API key generated. Save it now — it will not be shown again.',
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to regenerate API key' });
  }
});

// ── DELETE /api/integrations/:id — delete key permanently ───
router.delete('/:id', async (req, res) => {
  try {
    const result = await execute('DELETE FROM api_keys WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (result.affectedRows === 0) return res.status(404).json({ success: false, message: 'API key not found' });
    return res.json({ success: true, message: 'API key deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete API key' });
  }
});

export default router;
