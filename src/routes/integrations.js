import express from 'express';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { ensureShipperColumns, shipperOf, shipperName, SHIPPER_KEY_PREFIX } from '../lib/shipper-keys.js';

// 'read', 'write' or 'full' from what the page sends (a list like ['full'] too, as before); anything else is read
const permLevelOf = (p) => { const v = String(Array.isArray(p) ? p[0] : p ?? 'read'); return ['read', 'write', 'full'].includes(v) ? v : 'read'; };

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
  // Back-fill key_prefix is no longer applicable (api_key is now a hash)
  // client_id: a key that belongs to one shipper (docs/shipper-api-2026-11-23)
  await ensureShipperColumns();
})();

const KEY_COLUMNS = `k.id, k.name, k.description, k.key_prefix,
              k.key_prefix AS key_preview,
              k.permissions, k.last_used_at, k.last_used_ip,
              k.request_count, k.expires_at, k.is_active, k.created_by, k.created_at,
              k.client_id, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS client_name`;

// ── GET /api/integrations — list API keys with usage stats ──
router.get('/', async (req, res) => {
  try {
    await ensureShipperColumns();
    const keys = await query(
      `SELECT ${KEY_COLUMNS}
       FROM api_keys k LEFT JOIN clients c ON c.id = k.client_id AND c.tenant_id = k.tenant_id
       WHERE k.tenant_id = ? ORDER BY k.created_at DESC`,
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
    await ensureShipperColumns();
    const [key] = await query(
      `SELECT ${KEY_COLUMNS}
       FROM api_keys k LEFT JOIN clients c ON c.id = k.client_id AND c.tenant_id = k.tenant_id
       WHERE k.id = ? AND k.tenant_id = ?`,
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
    const { name, description, expires_at, client_id } = req.body;
    const permissions = permLevelOf(req.body.permissions);
    if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Name required' });

    // A key for one shipper's own system: only their orders, so never Full access (docs/shipper-api-2026-11-23)
    let shipper = null;
    if (client_id !== undefined && client_id !== null && client_id !== '') {
      shipper = await shipperOf(req.tenantId, client_id);
      if (!shipper) return res.status(400).json({ success: false, code: 'SHIPPER_NOT_FOUND', message: 'client_id does not match any of your shippers' });
      if (permissions === 'full') {
        return res.status(400).json({ success: false, code: 'FULL_NOT_FOR_SHIPPER', message: 'A shipper key can read, or read and write. Full access is for your own systems only' });
      }
    }
    await ensureShipperColumns();

    const api_key = (shipper ? SHIPPER_KEY_PREFIX : 'td_') + crypto.randomBytes(24).toString('hex');
    const api_key_hash = crypto.createHash('sha256').update(api_key).digest('hex');
    const key_prefix = api_key.slice(0, 10) + '…' + api_key.slice(-4);

    // Expand permission shorthand to array for consistent storage
    const PERM_EXPAND = { read: ['orders:read','tracking:read'], write: ['orders:read','orders:write','tracking:read'], full: ['orders:read','orders:write','tracking:read','tracking:write','clients:read','clients:write','drivers:read','webhooks:manage'] };
    const permArray = PERM_EXPAND[permissions] || PERM_EXPAND.read;

    const result = await execute(
      `INSERT INTO api_keys (tenant_id, name, description, api_key, key_prefix, permissions, expires_at, is_active, created_by, client_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?)`,
      [req.tenantId, name.trim(), description?.trim() || null, api_key_hash, key_prefix,
       JSON.stringify(permArray), expires_at || null, req.user.id, shipper ? shipper.id : null]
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
        client_id: shipper ? shipper.id : null,
        client_name: shipper ? shipperName(shipper) : null,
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
    if (!['admin', 'superadmin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only admins can revoke/reactivate API keys' });
    }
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
    if (!['admin', 'superadmin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only admins can regenerate API keys' });
    }
    await ensureShipperColumns();
    const [existing] = await query('SELECT * FROM api_keys WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'API key not found' });

    // A shipper's key stays a shipper's key (tds_)
    const api_key = (existing.client_id ? SHIPPER_KEY_PREFIX : 'td_') + crypto.randomBytes(24).toString('hex');
    const api_key_hash = crypto.createHash('sha256').update(api_key).digest('hex');
    const key_prefix = api_key.slice(0, 10) + '…' + api_key.slice(-4);

    await execute(
      'UPDATE api_keys SET api_key = ?, key_prefix = ?, request_count = 0, last_used_at = NULL, last_used_ip = NULL WHERE id = ? AND tenant_id = ?',
      [api_key_hash, key_prefix, req.params.id, req.tenantId]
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
    if (!['admin', 'superadmin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only admins can delete API keys' });
    }
    const result = await execute('DELETE FROM api_keys WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (result.affectedRows === 0) return res.status(404).json({ success: false, message: 'API key not found' });
    return res.json({ success: true, message: 'API key deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete API key' });
  }
});

export default router;
