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

/* ── Order Categories ──────────────────────────────────────────
   Stored in a dedicated table: order_categories
   Slugs are used as the category value stored on orders.
─────────────────────────────────────────────────────────────── */
const ensureCategoriesTable = async () => {
  await execute(`
    CREATE TABLE IF NOT EXISTS order_categories (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id   INT NOT NULL,
      name        VARCHAR(100) NOT NULL,
      name_ar     VARCHAR(100) DEFAULT NULL,
      slug        VARCHAR(100) NOT NULL,
      color       VARCHAR(20)  DEFAULT '#f97316',
      icon        VARCHAR(50)  DEFAULT 'package',
      description TEXT,
      is_active   TINYINT(1)   DEFAULT 1,
      sort_order  INT          DEFAULT 0,
      created_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_tenant_slug (tenant_id, slug)
    )
  `);
};

const DEFAULT_CATEGORIES = [
  { name:'Parcel',      name_ar:'طرد',        slug:'parcel',      color:'#f97316' },
  { name:'Document',    name_ar:'وثيقة',       slug:'document',    color:'#3b82f6' },
  { name:'Food',        name_ar:'طعام',        slug:'food',        color:'#16a34a' },
  { name:'Grocery',     name_ar:'بقالة',       slug:'grocery',     color:'#8b5cf6' },
  { name:'Medicine',    name_ar:'دواء',        slug:'medicine',    color:'#ec4899' },
  { name:'Electronics', name_ar:'إلكترونيات',  slug:'electronics', color:'#0d9488' },
  { name:'Fragile',     name_ar:'هشّ',         slug:'fragile',     color:'#ef4444' },
  { name:'Other',       name_ar:'أخرى',        slug:'other',       color:'#64748b' },
];

// GET /api/settings/categories
router.get('/categories', async (req, res) => {
  try {
    await ensureCategoriesTable();
    let rows = await query(
      'SELECT * FROM order_categories WHERE tenant_id = ? ORDER BY sort_order, id',
      [req.tenantId]
    );
    // Auto-seed defaults on first call
    if (rows.length === 0) {
      for (let i = 0; i < DEFAULT_CATEGORIES.length; i++) {
        const c = DEFAULT_CATEGORIES[i];
        await execute(
          `INSERT IGNORE INTO order_categories (tenant_id, name, name_ar, slug, color, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [req.tenantId, c.name, c.name_ar, c.slug, c.color, i]
        );
      }
      rows = await query(
        'SELECT * FROM order_categories WHERE tenant_id = ? ORDER BY sort_order, id',
        [req.tenantId]
      );
    }
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[Settings] Categories GET error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch categories' });
  }
});

// POST /api/settings/categories
router.post('/categories', async (req, res) => {
  try {
    await ensureCategoriesTable();
    const { name, name_ar, color, icon, description } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Category name is required' });
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    const result = await execute(
      `INSERT INTO order_categories (tenant_id, name, name_ar, slug, color, icon, description)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, name, name_ar || null, slug, color || '#f97316', icon || 'package', description || null]
    );
    const [cat] = await query('SELECT * FROM order_categories WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: cat });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'A category with this name already exists' });
    }
    console.error('[Settings] Categories POST error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create category' });
  }
});

// PUT /api/settings/categories/:id
router.put('/categories/:id', async (req, res) => {
  try {
    await ensureCategoriesTable();
    const [existing] = await query(
      'SELECT id FROM order_categories WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Category not found' });

    const { name, name_ar, color, icon, description, is_active, sort_order } = req.body;
    await execute(
      `UPDATE order_categories SET
         name=?, name_ar=?, color=?, icon=?, description=?, is_active=?, sort_order=?
       WHERE id = ? AND tenant_id = ?`,
      [
        name || existing.name,
        name_ar !== undefined ? name_ar : existing.name_ar,
        color || existing.color,
        icon || existing.icon || 'package',
        description !== undefined ? description : existing.description,
        is_active !== undefined ? Boolean(is_active) : existing.is_active,
        sort_order !== undefined ? sort_order : existing.sort_order,
        req.params.id, req.tenantId,
      ]
    );
    const [cat] = await query('SELECT * FROM order_categories WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: cat });
  } catch (err) {
    console.error('[Settings] Categories PUT error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update category' });
  }
});

// DELETE /api/settings/categories/:id
router.delete('/categories/:id', async (req, res) => {
  try {
    await ensureCategoriesTable();
    const [existing] = await query(
      'SELECT id FROM order_categories WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Category not found' });
    await execute('DELETE FROM order_categories WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Category deleted' });
  } catch (err) {
    console.error('[Settings] Categories DELETE error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete category' });
  }
});

export default router;

