import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { sendNotificationEmail } from '../lib/email.js';
import { config } from '../config.js';

const router = express.Router();
router.use(authMiddleware);

/* ──────────────────────────────────────────────────────────────
 * Portal access provisioning
 *
 * When an admin creates (or invites) a merchant, we give them access
 * to the merchant portal by:
 *   1. Creating a linked `users` row (role='client') for JWT auth
 *   2. Marking the merchant pre-verified (admin vouches for them)
 *   3. Generating an invite token (stored in clients.reset_token)
 *   4. Emailing a branded "Set up your account" link
 *
 * The merchant clicks the link → lands on /merchant/reset-password?invite=1
 * → sets a password (reuses the existing reset-password endpoint) → logs in.
 *
 * Never throws — a provisioning failure must not block merchant creation.
 * Returns { invited: boolean, reason?: string }.
 * ────────────────────────────────────────────────────────────── */
async function provisionPortalAccess({ tenantId, clientId, fullName, companyName, email, phone }) {
  try {
    if (!email) return { invited: false, reason: 'no_email' };

    // Fetch tenant for branding + portal slug
    const [tenant] = await query(
      'SELECT id, name, slug FROM tenants WHERE id = ?', [tenantId]
    );
    if (!tenant) return { invited: false, reason: 'no_tenant' };

    // Resolve / create the linked users row.
    // users.email is GLOBALLY unique, so reuse an existing client-role user
    // for this tenant+email; otherwise create one. A collision with a
    // different role/tenant means the email is taken — surface softly.
    let [client] = await query('SELECT user_id FROM clients WHERE id = ?', [clientId]);
    let userId = client?.user_id || null;

    if (!userId) {
      const [existingUser] = await query(
        'SELECT id, role, tenant_id FROM users WHERE email = ?', [email]
      );
      if (existingUser) {
        if (existingUser.role === 'client' && existingUser.tenant_id === tenantId) {
          userId = existingUser.id; // safe to reuse
        } else {
          return { invited: false, reason: 'email_in_use' };
        }
      } else {
        const placeholder = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 12);
        const username = `client_${clientId}`;
        const userRes = await execute(
          `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role, is_active, is_owner)
           VALUES (?, ?, ?, ?, ?, ?, 'client', 1, 0)`,
          [tenantId, fullName, username, email, phone || null, placeholder]
        );
        userId = userRes.insertId;
      }
      await execute('UPDATE clients SET user_id = ? WHERE id = ?', [userId, clientId]);
    }

    // Generate invite token (7-day window) — stored in reset_token columns.
    const inviteToken = crypto.randomBytes(32).toString('hex');
    const inviteExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await execute(
      `UPDATE clients SET is_verified = 1, reset_token = ?, reset_token_expires = ? WHERE id = ?`,
      [inviteToken, inviteExpires, clientId]
    );

    // Build invite link → merchant portal reset-password page in invite mode
    const slugQuery = tenant.slug ? `&tenant=${encodeURIComponent(tenant.slug)}` : '';
    const inviteUrl = `${config.frontendUrl}/merchant/reset-password?token=${inviteToken}&invite=1${slugQuery}`;

    const displayName = fullName || companyName || 'there';
    sendNotificationEmail({
      to: email,
      tenantId,
      subject: `You're invited to the ${tenant.name || 'Trasealla'} merchant portal`,
      title: 'Welcome aboard! 🎉',
      body: `
        <p>Hi <strong>${displayName}</strong>,</p>
        <p><strong>${tenant.name || 'Trasealla Solutions'}</strong> has set up a merchant account for you on their delivery portal.</p>
        <p>From your portal you can create orders, track deliveries in real time, manage your addresses, and view invoices — all in one place.</p>
        <p>Click the button below to set your password and activate your account.</p>
      `,
      ctaText: 'Set Up My Account',
      ctaUrl: inviteUrl,
      copyLink: inviteUrl,
      expiryNote: '7 days',
    }).catch(err => console.error('[Clients] Invite email error:', err.message));

    return { invited: true };
  } catch (err) {
    console.error('[Clients] provisionPortalAccess error:', err.message);
    return { invited: false, reason: 'error' };
  }
}

// SQL fragment computing a merchant's portal access status.
const PORTAL_STATUS_SQL = `
  CASE
    WHEN c.password_hash IS NOT NULL AND c.user_id IS NOT NULL THEN 'active'
    WHEN c.user_id IS NOT NULL THEN 'invited'
    ELSE 'none'
  END AS portal_status`;

// Strip sensitive auth columns before returning a client to the dispatch UI.
const SENSITIVE_CLIENT_FIELDS = [
  'password_hash', 'reset_token', 'reset_token_expires',
  'verification_token', 'verification_expires',
];
function sanitizeClient(row) {
  if (!row) return row;
  const clean = { ...row };
  for (const f of SENSITIVE_CLIENT_FIELDS) delete clean[f];
  return clean;
}

// GET /api/clients
router.get('/', async (req, res) => {
  try {
    const { search, type, emirate, page = 1, limit = 50 } = req.query;
    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;
    let where = 'WHERE c.tenant_id = ?';
    const params = [req.tenantId];

    if (type) { where += ' AND c.client_category = ?'; params.push(type); }
    if (emirate) { where += ' AND c.emirate = ?'; params.push(emirate); }
    if (search) {
      where += ' AND (c.full_name LIKE ? OR c.phone LIKE ? OR c.company_name LIKE ? OR c.email LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const [{ total }] = await query(`SELECT COUNT(*) as total FROM clients c ${where}`, params);
    const clients = await query(
      `SELECT c.*, z.name as zone_name,
              ${PORTAL_STATUS_SQL},
              COUNT(o.id) as total_orders,
              SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered_orders
       FROM clients c
       LEFT JOIN zones z ON c.zone_id = z.id
       LEFT JOIN orders o ON o.client_id = c.id
       ${where} GROUP BY c.id ORDER BY c.full_name ASC LIMIT ${lim} OFFSET ${offset}`,
      params
    );
    return res.json({ success: true, data: clients.map(sanitizeClient), pagination: { total, page: pg, limit: lim } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch clients' });
  }
});

// GET /api/clients/stats  — aggregate KPIs for the tenant
router.get('/stats', async (req, res) => {
  try {
    const [counts] = await query(
      `SELECT
         COUNT(*) as total,
         SUM(is_active = 1) as active,
         SUM(is_active = 0) as inactive,
         SUM(type = 'corporate')  as corporate,
         SUM(type = 'ecommerce')  as ecommerce,
         SUM(type = 'restaurant') as restaurant,
         SUM(type = 'individual') as individual
       FROM clients WHERE tenant_id = ?`,
      [req.tenantId]
    );
    const [orderStats] = await query(
      `SELECT COUNT(o.id) as total_orders,
              SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) as delivered,
              SUM(CASE WHEN o.status = 'failed'    THEN 1 ELSE 0 END) as failed
       FROM orders o
       INNER JOIN clients c ON o.client_id = c.id
       WHERE c.tenant_id = ?`,
      [req.tenantId]
    );
    const topClients = await query(
      `SELECT c.id, c.full_name, c.company_name, c.type,
              COUNT(o.id) as total_orders,
              SUM(CASE WHEN o.status='delivered' THEN 1 ELSE 0 END) as delivered_orders
       FROM clients c
       LEFT JOIN orders o ON o.client_id = c.id
       WHERE c.tenant_id = ? AND c.is_active = 1
       GROUP BY c.id ORDER BY total_orders DESC LIMIT 5`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { ...counts, ...orderStats, top_clients: topClients } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

// PATCH /api/clients/:id/toggle — activate / deactivate
router.patch('/:id/toggle', async (req, res) => {
  try {
    const [client] = await query('SELECT id, is_active FROM clients WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]);
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });
    await execute('UPDATE clients SET is_active = ? WHERE id = ? AND tenant_id = ?',
      [!client.is_active, req.params.id, req.tenantId]);
    return res.json({ success: true, data: { is_active: !client.is_active } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to toggle client status' });
  }
});

// GET /api/clients/:id
router.get('/:id', async (req, res) => {
  try {
    const [client] = await query(
      `SELECT c.*, z.name as zone_name, ${PORTAL_STATUS_SQL} FROM clients c
       LEFT JOIN zones z ON c.zone_id = z.id
       WHERE c.id = ? AND c.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });

    const [orderStats] = await query(
      `SELECT COUNT(*) as total_orders,
              SUM(CASE WHEN status='delivered' THEN 1 ELSE 0 END) as delivered_orders,
              SUM(CASE WHEN status='failed'    THEN 1 ELSE 0 END) as failed_orders,
              SUM(CASE WHEN payment_method='cod' AND status='delivered' THEN COALESCE(cod_amount,0) ELSE 0 END) as credit_used
       FROM orders WHERE client_id = ?`,
      [req.params.id]
    );
    const orders = await query(
      `SELECT id, order_number, status, delivery_fee, total_amount, cod_amount, payment_method, created_at
       FROM orders WHERE client_id = ? ORDER BY created_at DESC LIMIT 20`,
      [req.params.id]
    );
    return res.json({ success: true, data: { ...sanitizeClient(client), ...orderStats, orders } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch client' });
  }
});

// POST /api/clients
router.post('/', async (req, res) => {
  try {
    const {
      full_name, company_name, email, phone, phone_alt, type = 'individual',
      client_category = 'other', address_line1, address_line2, area, city,
      emirate: rawEmirate, zone_id, latitude, longitude, credit_limit, notes
    } = req.body;
    const emirate = rawEmirate ? String(rawEmirate).slice(0, 100) : null;
    if (!full_name || !phone) {
      return res.status(400).json({ success: false, message: 'Name and phone required' });
    }
    // Phone format validation
    const phoneClean = phone.replace(/[\s\-()]/g, '');
    if (!/^\+?\d{7,20}$/.test(phoneClean)) {
      return res.status(400).json({ success: false, message: 'Invalid phone number format' });
    }
    // Email format (if provided)
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }
    // Credit limit bounds
    if (credit_limit !== undefined && credit_limit !== null && Number(credit_limit) < 0) {
      return res.status(400).json({ success: false, message: 'Credit limit cannot be negative' });
    }
    // Coordinate bounds
    if (latitude !== undefined && latitude !== null && latitude !== '') {
      const lat = parseFloat(latitude);
      if (isNaN(lat) || lat < -90 || lat > 90) {
        return res.status(400).json({ success: false, message: 'Latitude must be between -90 and 90' });
      }
    }
    if (longitude !== undefined && longitude !== null && longitude !== '') {
      const lng = parseFloat(longitude);
      if (isNaN(lng) || lng < -180 || lng > 180) {
        return res.status(400).json({ success: false, message: 'Longitude must be between -180 and 180' });
      }
    }
    // Duplicate check
    const [existing] = await query(
      'SELECT id FROM clients WHERE tenant_id = ? AND phone = ?', [req.tenantId, phone]
    );
    if (existing) {
      return res.status(409).json({ success: false, message: 'A client with this phone number already exists' });
    }
    const result = await execute(
      `INSERT INTO clients (tenant_id, full_name, company_name, email, phone, phone_alt, type,
        client_category, address_line1, address_line2, area, city, emirate, zone_id,
        latitude, longitude, credit_limit, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, full_name, company_name || null, email || null, phone, phone_alt || null,
       type, client_category, address_line1 || null, address_line2 || null, area || null,
       city || null, emirate, zone_id || null, latitude || null, longitude || null,
       credit_limit || 0, notes || null]
    );
    // Provision merchant-portal access (invite email) when an email is supplied.
    // `invite` defaults to true; admins can opt out by passing invite:false.
    let portal = { invited: false, reason: 'no_email' };
    const wantInvite = req.body.invite !== false && req.body.send_invite !== false;
    if (email && wantInvite) {
      portal = await provisionPortalAccess({
        tenantId: req.tenantId, clientId: result.insertId,
        fullName: full_name, companyName: company_name, email, phone,
      });
    }

    const [client] = await query(
      `SELECT c.*, ${PORTAL_STATUS_SQL} FROM clients c WHERE c.id = ?`, [result.insertId]
    );
    return res.status(201).json({
      success: true,
      data: sanitizeClient(client),
      invite: portal,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to create client' });
  }
});

// POST /api/clients/:id/invite — (re)send the merchant portal invitation
router.post('/:id/invite', async (req, res) => {
  try {
    const [client] = await query(
      'SELECT id, full_name, company_name, email, phone, password_hash FROM clients WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!client) return res.status(404).json({ success: false, message: 'Merchant not found' });
    if (!client.email) {
      return res.status(400).json({ success: false, message: 'Add an email to this merchant before sending an invite' });
    }
    if (client.password_hash) {
      return res.status(409).json({ success: false, message: 'This merchant has already activated their portal account' });
    }

    const portal = await provisionPortalAccess({
      tenantId: req.tenantId, clientId: client.id,
      fullName: client.full_name, companyName: client.company_name,
      email: client.email, phone: client.phone,
    });

    if (!portal.invited) {
      const msg = portal.reason === 'email_in_use'
        ? 'That email is already linked to another account on the platform'
        : 'Could not send the invite. Please try again.';
      return res.status(409).json({ success: false, message: msg, reason: portal.reason });
    }
    return res.json({ success: true, message: `Invitation sent to ${client.email}` });
  } catch (err) {
    console.error('[Clients] Invite error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send invite' });
  }
});

// PUT /api/clients/:id
router.put('/:id', async (req, res) => {
  try {
    // Fetch existing record so partial updates don't null-out required fields
    const [existing] = await query('SELECT * FROM clients WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!existing) return res.status(404).json({ success: false, message: 'Client not found' });

    const {
      full_name = existing.full_name,
      company_name = existing.company_name,
      email = existing.email,
      phone = existing.phone,
      phone_alt = existing.phone_alt,
      type = existing.type,
      client_category = existing.client_category,
      address_line1 = existing.address_line1,
      address_line2 = existing.address_line2,
      area = existing.area,
      city = existing.city,
      emirate = existing.emirate,
      zone_id = existing.zone_id,
      latitude = existing.latitude,
      longitude = existing.longitude,
      credit_limit = existing.credit_limit,
      notes = existing.notes,
      is_active = existing.is_active,
    } = req.body;

    // Validate phone format if changed
    if (req.body.phone) {
      const pClean = phone.replace(/[\s\-()]/g, '');
      if (!/^\+?\d{7,20}$/.test(pClean)) {
        return res.status(400).json({ success: false, message: 'Invalid phone number format' });
      }
    }
    // Validate email format if changed
    if (req.body.email && email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }
    // Credit limit bounds
    if (req.body.credit_limit !== undefined && Number(credit_limit) < 0) {
      return res.status(400).json({ success: false, message: 'Credit limit cannot be negative' });
    }
    // Coordinate bounds
    if (req.body.latitude !== undefined && latitude !== null && latitude !== '') {
      const lat = parseFloat(latitude);
      if (isNaN(lat) || lat < -90 || lat > 90) {
        return res.status(400).json({ success: false, message: 'Latitude must be between -90 and 90' });
      }
    }
    if (req.body.longitude !== undefined && longitude !== null && longitude !== '') {
      const lng = parseFloat(longitude);
      if (isNaN(lng) || lng < -180 || lng > 180) {
        return res.status(400).json({ success: false, message: 'Longitude must be between -180 and 180' });
      }
    }

    await execute(
      `UPDATE clients SET full_name=?, company_name=?, email=?, phone=?, phone_alt=?, type=?,
       client_category=?, address_line1=?, address_line2=?, area=?, city=?, emirate=?, zone_id=?,
       latitude=?, longitude=?, credit_limit=?, notes=?, is_active=?
       WHERE id = ? AND tenant_id = ?`,
      [full_name, company_name || null, email || null, phone, phone_alt || null,
       type || 'individual', client_category || 'other', address_line1 || null,
       address_line2 || null, area || null, city || null,
       emirate ? String(emirate).slice(0, 100) : (existing.emirate || null),
       zone_id || null, latitude || null, longitude || null, credit_limit || 0,
       notes || null, is_active !== undefined ? is_active : true, req.params.id, req.tenantId]
    );
    const [client] = await query(
      `SELECT c.*, ${PORTAL_STATUS_SQL} FROM clients c WHERE c.id = ?`, [req.params.id]
    );
    return res.json({ success: true, data: sanitizeClient(client) });
  } catch (err) {
    console.error('[Clients] Update error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update client' });
  }
});

// DELETE /api/clients/:id
router.delete('/:id', async (req, res) => {
  try {
    await execute('UPDATE clients SET is_active = FALSE WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Client deactivated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to deactivate client' });
  }
});

export default router;
