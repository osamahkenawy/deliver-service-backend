import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/settings — get all settings for tenant
router.get('/', async (req, res) => {
  try {
    const rows = await query('SELECT `key`, `value`, `type` FROM settings WHERE tenant_id = ?', [req.tenantId]);
    const settings = {};
    for (const row of rows) {
      try {
        settings[row.key] = row.type === 'json' ? JSON.parse(row.value)
          : row.type === 'boolean' ? row.value === 'true'
          : row.type === 'number' ? Number(row.value)
          : row.value;
      } catch {
        settings[row.key] = row.value;
      }
    }
    const [tenant] = await query(
      'SELECT name, slug, industry, logo_url, phone, email, address, city, country, currency, timezone FROM tenants WHERE id = ?',
      [req.tenantId]
    );
    return res.json({ success: true, data: { ...tenant, settings } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch settings' });
  }
});

// PUT /api/settings — bulk update settings
router.put('/', async (req, res) => {
  try {
    const { settings = {}, tenant = {} } = req.body;

    // Update tenant fields
    const allowedTenantFields = ['name', 'logo_url', 'phone', 'email', 'address', 'city', 'country', 'timezone'];
    const tenantUpdates = Object.entries(tenant).filter(([k]) => allowedTenantFields.includes(k));
    if (tenantUpdates.length) {
      const setClause = tenantUpdates.map(([k]) => `${k} = ?`).join(', ');
      const vals = tenantUpdates.map(([, v]) => v);
      await execute(`UPDATE tenants SET ${setClause} WHERE id = ?`, [...vals, req.tenantId]);
    }

    // Upsert settings
    for (const [key, value] of Object.entries(settings)) {
      const type = typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : typeof value === 'object' ? 'json' : 'string';
      const strValue = type === 'json' ? JSON.stringify(value) : String(value);
      await execute(
        'INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE `value` = ?, `type` = ?',
        [req.tenantId, key, strValue, type, strValue, type]
      );
    }
    return res.json({ success: true, message: 'Settings saved' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to save settings' });
  }
});

// GET /api/settings/users — manage team users
router.get('/users', async (req, res) => {
  try {
    const users = await query(
      'SELECT id, full_name, username, email, phone, role, is_active, last_login_at, created_at FROM users WHERE tenant_id = ? ORDER BY full_name',
      [req.tenantId]
    );
    return res.json({ success: true, data: users });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch users' });
  }
});

// POST /api/settings/users — add team member
router.post('/users', async (req, res) => {
  try {
    const bcrypt = await import('bcryptjs');
    const { full_name, username, email, phone, role, password } = req.body;
    if (!full_name || !username || !email || !password) {
      return res.status(400).json({ success: false, message: 'Name, username, email and password required' });
    }
    const hashed = await bcrypt.default.hash(password, 12);
    const result = await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, full_name, username, email, phone || null, hashed, role || 'dispatcher']
    );
    const [user] = await query('SELECT id, full_name, username, email, role, is_active FROM users WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: user });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to create user' });
  }
});

// DELETE /api/settings/users/:id
router.delete('/users/:id', async (req, res) => {
  try {
    // Prevent deleting yourself
    if (String(req.params.id) === String(req.user.id)) {
      return res.status(403).json({ success: false, message: 'You cannot deactivate your own account' });
    }
    // Prevent deleting the tenant owner
    const [target] = await query('SELECT id, is_owner, role FROM users WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });
    if (target.is_owner) {
      return res.status(403).json({ success: false, message: 'The tenant owner account cannot be deactivated' });
    }
    await execute('UPDATE users SET is_active = FALSE WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'User deactivated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to deactivate user' });
  }
});

// PUT /api/settings/users/:id — update user info / role / password
router.put('/users/:id', async (req, res) => {
  try {
    const [target] = await query('SELECT id, is_owner FROM users WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });

    const { full_name, email, phone, role, password, is_active } = req.body;

    let passwordClause = '';
    const params = [full_name, email, phone || null, role || 'dispatcher',
                    is_active !== undefined ? Boolean(is_active) : true];

    if (password && password.trim()) {
      const bcrypt = await import('bcryptjs');
      const hashed = await bcrypt.default.hash(password.trim(), 12);
      passwordClause = ', password = ?';
      params.push(hashed);
    }

    params.push(req.params.id, req.tenantId);

    await execute(
      `UPDATE users SET full_name=?, email=?, phone=?, role=?, is_active=?${passwordClause}
       WHERE id = ? AND tenant_id = ?`,
      params
    );

    const [user] = await query(
      'SELECT id, full_name, username, email, phone, role, is_active FROM users WHERE id = ?',
      [req.params.id]
    );
    return res.json({ success: true, data: user });
  } catch (err) {
    console.error('[Settings] Edit user error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update user' });
  }
});

export default router;
