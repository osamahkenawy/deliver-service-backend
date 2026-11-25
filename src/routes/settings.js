import express from 'express';
import { query, execute } from '../lib/database.js';
import { seatUsersSql } from '../lib/driver-access.js';
import { authMiddleware } from '../middleware/auth.js';
import { revokeUserSessions } from '../lib/auth-sessions.js';
import { requireFeature } from '../middleware/plan-gate.js';
import { sendEmail, getTenantBranding } from '../lib/email.js';
import { teamInviteEmail } from '../lib/email-templates.js';
import { config } from '../config.js';
import { validatePassword } from '../lib/validation.js';
import { getAutomation, LIMITS } from '../lib/automation.js';
import { loadAssignmentConfig, ZONE_MODES } from '../lib/auto-assign.js';
import { setUserWarehouses, warehousesByUser } from '../lib/user-warehouses.js';
import { companyFeePayerState, setCompanyFeePayer } from '../lib/fee-payer.js';
import { cleanTeamModules, isTeamRoleSlug, forgetRoleModules } from '../lib/role-areas.js';
import { companyPromiseChange, PerformanceError } from '../lib/merchant-performance.js';
import { orderPrefixState, setOrderPrefix, PrefixError } from '../lib/order-prefix.js';
import { localDateParts, tenantTimeZone } from '../lib/tenant-time.js';
import { logAudit } from '../lib/audit.js';

const router = express.Router();
router.use(authMiddleware);

// Stored secrets that GET /settings never returns, and keys PUT /settings may not write
const SECRET_KEYS = ['smtp_pass', 'twilio_token'];
// order_prefix: only PUT /settings/order-number writes it (checked there); the page sends GET's settings back on save
const PROTECTED_KEYS = ['whatsapp', 'order_prefix'];

// Old per-tenant SMS (Twilio) fields: no longer shown or saved
const LEGACY_SMS_KEYS = ['sms_sender_id', 'twilio_sid', 'twilio_token', 'twilio_phone'];

// users.role is a fixed list (admin, dispatcher, …). A custom role is stored as role_id on a
// dispatcher-level user: the role's modules then decide which pages they see.
const BASE_TEAM_ROLES = ['admin', 'dispatcher'];
async function resolveTeamRole(tenantId, { role, role_id }) {
  let row = null;
  if (role_id) {
    [row] = await query('SELECT id, slug, name FROM roles WHERE id = ? AND tenant_id = ?', [role_id, tenantId]);
    if (!row) return { error: 'That role doesn’t exist in this account' };
  } else if (role) {
    [row] = await query('SELECT id, slug, name FROM roles WHERE slug = ? AND tenant_id = ?', [role, tenantId]);
  }
  const slug = row?.slug || role || 'dispatcher';
  if (['driver', 'client', 'superadmin', 'super_admin'].includes(slug)) {
    return { error: 'Add drivers on the Drivers page and merchants on the Merchants page' };
  }
  return {
    role: BASE_TEAM_ROLES.includes(slug) ? slug : 'dispatcher',
    roleId: row?.id || null,
    label: row?.name || slug.charAt(0).toUpperCase() + slug.slice(1),
  };
}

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
    // Credentials never go back to the browser: WhatsApp has its own status endpoint
    // (/api/whatsapp/status), and old SMTP/SMS passwords are only reported as set or not.
    delete settings.whatsapp;
    for (const k of SECRET_KEYS) {
      if (settings[k] !== undefined) { settings[`${k}_set`] = !!settings[k]; delete settings[k]; }
    }
    const [tenant] = await query(
      'SELECT name, slug, industry, logo_url, logo_url_white, phone, email, address, building_name, floor, office_number, area, company_lat, company_lng, city, emirate, country, currency, timezone FROM tenants WHERE id = ?',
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

    // The company's delivery promise and on time aim (release 1.8f-d, R7): checked and normalised before any write, tenant
    // fields included. A bad value answers 400 BAD_PROMISE or BAD_GOAL with its field and nothing is saved
    let promiseChange = null;
    try {
      promiseChange = await companyPromiseChange(req.tenantId, settings);
    } catch (err) {
      if (err instanceof PerformanceError) return res.status(err.status).json({ success: false, code: err.code, field: err.field, message: err.message });
      throw err;
    }

    // Update tenant fields
    const allowedTenantFields = ['name', 'logo_url', 'logo_url_white', 'phone', 'email', 'address', 'building_name', 'floor', 'office_number', 'area', 'company_lat', 'company_lng', 'city', 'emirate', 'country', 'currency', 'timezone'];
    const tenantUpdates = Object.entries(tenant).filter(([k]) => allowedTenantFields.includes(k));
    if (tenantUpdates.length) {
      const setClause = tenantUpdates.map(([k]) => `${k} = ?`).join(', ');
      const vals = tenantUpdates.map(([, v]) => v);
      await execute(`UPDATE tenants SET ${setClause} WHERE id = ?`, [...vals, req.tenantId]);
    }

    // Upsert settings (WhatsApp has its own endpoint; "<secret>_set" flags are read-only).
    // The old per-tenant SMS fields are no longer editable: the page still sends back what GET
    // returned, so skip them instead of re-saving (they used to trip a plan check on Starter).
    // The promise and the aim keys still to save (release 1.8f-d): their audit row is written as soon as both are saved
    const promiseLeft = new Set(promiseChange ? ['delivery_promise', 'goal_on_time'].filter((k) => settings[k] !== undefined) : []);
    for (const [key, value] of Object.entries(settings)) {
      if (PROTECTED_KEYS.includes(key) || SECRET_KEYS.some((k) => key === `${k}_set`) || LEGACY_SMS_KEYS.includes(key)) continue;
      if (value === undefined) continue;
      const type = typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : typeof value === 'object' ? 'json' : 'string';
      const strValue = type === 'json' ? JSON.stringify(value) : String(value);
      await execute(
        'INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE `value` = ?, `type` = ?',
        [req.tenantId, key, strValue, type, strValue, type]
      );
      // One settings.delivery_promise audit row when the promise or the aim really changed (release 1.8f-d, R7), right
      // after they are saved, so a later key's failure can't leave the change without it
      if (promiseLeft.delete(key) && !promiseLeft.size) await promiseChange.audit(req.user?.id);
    }
    return res.json({ success: true, message: 'Settings saved' });
  } catch (err) {
    console.error("SETTINGS PUT ERROR:", err.message);
    return res.status(500).json({ success: false, message: "Failed to save settings" });
    return res.status(500).json({ success: false, message: "Failed to save settings" });
  }
});

// GET /api/settings/users — manage team users
// ── Settings › Automation: the automatic jobs' switches and limits (lib/automation.js), the
//    auto-assign rules Dispatch also edits, and customer delivery emails. One flat object keyed as
//    the settings are stored, with what each job really uses (defaults and old values applied). ──
const ASSIGN_RULES = {
  max_orders_per_driver:  { min: 1, max: 100, def: 5, whole: true },
  min_driver_rating:      { min: 0, max: 5, def: 0 },     // 0 = any rating
  max_assign_distance_km: { min: 0, max: 1000, def: 0 },  // 0 = any distance
};
const AUTOMATION_SWITCHES = ['auto_assign_enabled', 'enforce_vehicle_capacity', 'auto_unassign_enabled',
  'driver_offline_enabled', 'late_alerts_enabled', 'email_tracking_enabled'];

async function automationView(tenantId) {
  const a = await getAutomation(tenantId);
  const rules = await loadAssignmentConfig(tenantId);
  const [emails] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'email_tracking_enabled'", [tenantId]);
  return {
    auto_assign_enabled: a.autoAssign.enabled,
    max_orders_per_driver: rules.maxOrdersPerDriver,
    min_driver_rating: rules.minRating,
    max_assign_distance_km: rules.maxDistanceKm,
    enforce_vehicle_capacity: rules.enforceVehicleCapacity,
    zone_assign_mode: rules.zoneMode,
    auto_unassign_enabled: a.acceptTimeout.enabled,
    order_accept_timeout_minutes: a.acceptTimeout.minutes,
    driver_offline_enabled: a.driverOffline.enabled,
    driver_stale_timeout_minutes: a.driverOffline.minutes,
    late_alerts_enabled: a.lateAlerts.enabled,
    late_alert_assigned_hours: a.lateAlerts.assignedHours,
    late_alert_transit_hours: a.lateAlerts.transitHours,
    email_tracking_enabled: String(emails?.value ?? 'true') !== 'false',
    limits: { ...LIMITS, ...ASSIGN_RULES },
  };
}

// Who pays the delivery fee by default (docs/fee-payer-2026-11; owner, Nov 14 2026): the merchant, from their cash, or the
// customer at the door (the driver collects the cash, the fee and its VAT). Every merchant without a setting of their own
// follows it, and orders with no merchant. PUT { fee_payer: 'sender' | 'receiver' } applies it to open orders not picked up
// yet and answers how many changed. Admins only (the /api/settings mount).
router.get('/fee-payer', async (req, res) => {
  try { return res.json({ success: true, data: await companyFeePayerState(req.tenantId) }); }
  catch (err) { console.error('[settings/fee-payer]', err.message); return res.status(500).json({ success: false, message: 'Failed to load' }); }
});
router.put('/fee-payer', async (req, res) => {
  try { return res.json({ success: true, data: await setCompanyFeePayer(req.tenantId, req.body?.fee_payer) }); }
  catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[settings/fee-payer]', err.message); return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

// Settings › General › Order numbers (Nov 16 2026): the start of the company's order numbers, VEL-20261116-4821 for
// Velora. GET { prefix, saved, suggested, example }; PUT { prefix } (2 to 6 letters or digits, starting with a letter)
// answers the same. New orders take it; orders made before keep their numbers (lib/order-prefix.js).
async function orderNumberView(tenantId) {
  const { year, month, day } = localDateParts(new Date(), await tenantTimeZone(tenantId));
  return orderPrefixState(tenantId, { day: `${year}${month}${day}` });
}
router.get('/order-number', async (req, res) => {
  try { return res.json({ success: true, data: await orderNumberView(req.tenantId) }); }
  catch (err) { console.error('[settings/order-number]', err.message); return res.status(500).json({ success: false, message: 'Failed to load' }); }
});
router.put('/order-number', async (req, res) => {
  try {
    const { prefix, before } = await setOrderPrefix(req.tenantId, req.body?.prefix);
    if (prefix !== before) {
      await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'settings.order_prefix', entityType: 'tenant', entityId: req.tenantId,
        oldValue: { prefix: before }, newValue: { prefix }, ip: req.ip }).catch(() => {});
    }
    return res.json({ success: true, data: await orderNumberView(req.tenantId) });
  } catch (err) {
    if (err instanceof PrefixError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    console.error('[settings/order-number]', err.message); return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

// GET /api/settings/automation
router.get('/automation', async (req, res) => {
  try {
    return res.json({ success: true, data: await automationView(req.tenantId) });
  } catch (err) {
    console.error('[settings/automation]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load automation settings' });
  }
});

// PUT /api/settings/automation — any of the fields GET returns; numbers within their limits
router.put('/automation', async (req, res) => {
  try {
    const body = req.body || {};
    const writes = [];
    for (const key of AUTOMATION_SWITCHES) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== 'boolean') {
        return res.status(400).json({ success: false, field: key, message: `${key} must be true or false` });
      }
      writes.push([key, String(body[key]), 'boolean']);
    }
    if (body.zone_assign_mode !== undefined) {
      if (!ZONE_MODES.includes(body.zone_assign_mode)) {
        return res.status(400).json({ success: false, field: 'zone_assign_mode', message: `zone_assign_mode must be ${ZONE_MODES.join(', ')}` });
      }
      writes.push(['zone_assign_mode', body.zone_assign_mode, 'string']);
    }
    for (const [key, r] of Object.entries({ ...LIMITS, ...ASSIGN_RULES })) {
      if (body[key] === undefined || body[key] === null || body[key] === '') continue;
      const n = Number(body[key]);
      const whole = r.whole || key in LIMITS;
      if (!Number.isFinite(n) || n < r.min || n > r.max || (whole && !Number.isInteger(n))) {
        return res.status(400).json({
          success: false, field: key, min: r.min, max: r.max,
          message: `${key} must be ${whole ? 'a whole number' : 'a number'} from ${r.min} to ${r.max}`,
        });
      }
      writes.push([key, String(n), 'number']);
    }
    for (const [key, value, type] of writes) {
      await execute(
        'INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE `value` = ?, `type` = ?',
        [req.tenantId, key, value, type, value, type]
      );
    }
    return res.json({ success: true, message: 'Automation settings saved', data: await automationView(req.tenantId) });
  } catch (err) {
    console.error('[settings/automation]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to save automation settings' });
  }
});

router.get('/users', async (req, res) => {
  try {
    const users = await query(
      // driver_id: a driver login's driver, so the list's Edit opens that driver (Nov 18 2026)
      `SELECT u.id, u.full_name, u.username, u.email, u.phone, u.role, u.role_id, u.is_owner, u.is_active, u.last_login_at, u.created_at,
         (SELECT d.id FROM drivers d WHERE d.user_id = u.id AND d.tenant_id = u.tenant_id ORDER BY d.id DESC LIMIT 1) AS driver_id
       FROM users u WHERE u.tenant_id = ? ORDER BY u.full_name`,
      [req.tenantId]
    );
    // The warehouses each person works with ([] = all; release 1.4b, decision D14)
    const byUser = await warehousesByUser(req.tenantId);
    return res.json({ success: true, data: users.map(u => ({ ...u, warehouse_ids: byUser[u.id] || [] })) });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch users' });
  }
});

// POST /api/settings/users — add team member
router.post('/users', async (req, res) => {
  try {
    const bcrypt = await import('bcryptjs');
    const { full_name, username, email, phone, role, role_id, password } = req.body;
    // Add a team member on one page (Team T1, T5): the warehouses and whether to email the sign in details come
    // with the person. send_email false = no email (the page shows the details to copy); missing = email, as before.
    const sendInvite = req.body.send_email !== false;
    const whIds = Array.isArray(req.body.warehouse_ids) ? [...new Set(req.body.warehouse_ids.map(v => parseInt(v, 10)).filter(Boolean))] : [];
    if (!full_name || !username || !email || !password) {
      return res.status(400).json({ success: false, message: 'Name, username, email and password required' });
    }
    // Email format validation
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }
    // Same password rule as signup, reset and the form (8+ chars, a letter and a number, not common)
    const pw = validatePassword(password);
    if (!pw.ok) return res.status(400).json({ success: false, message: pw.message });

    // ── D.2 Max Users Restriction (plan-gate aware) ─────────────
    {
      let maxUsers = 5;
      let currentPlan = 'starter';

      if (req.subscription && !req.subscription.bypass) {
        maxUsers = req.subscription.limits?.max_users || 5;
        currentPlan = req.subscription.plan || 'starter';
      } else {
        // Fallback for when subscription middleware hasn't loaded
        const [sub] = await query('SELECT max_users, plan FROM subscriptions WHERE tenant_id = ? AND status = "active" ORDER BY id DESC LIMIT 1', [req.tenantId]);
        if (sub) {
          maxUsers = sub.max_users || 5;
          currentPlan = sub.plan || 'starter';
        }
      }

      const [countRow] = await query(`SELECT COUNT(*) as cnt FROM users u WHERE u.tenant_id = ? AND ${seatUsersSql('u')}`, [req.tenantId]); // merchant logins and deactivated drivers aren't seats
      const currentUsers = countRow?.cnt || 0;

      if (currentUsers >= maxUsers) {
        return res.status(403).json({
          success: false,
          upgrade_required: true,
          limit_type: 'max_users',
          current_usage: currentUsers,
          limit: maxUsers,
          current_plan: currentPlan,
          message: `User limit reached (${currentUsers}/${maxUsers}). Please upgrade your plan or contact support to add more users.`,
          support: {
            email: 'support@traseallo.com',
            info_email: 'info@trasealla.com',
            whatsapp: '+971503920037',
          }
        });
      }
    }

    const resolved = await resolveTeamRole(req.tenantId, { role, role_id });
    if (resolved.error) return res.status(400).json({ success: false, message: resolved.error });
    // Warehouses are for dispatcher level people (an admin always sees all, D14); check them before adding anyone
    const limitWh = resolved.role !== 'admin' && whIds.length > 0;
    if (limitWh) {
      const found = await query(`SELECT id FROM warehouses WHERE tenant_id = ? AND id IN (${whIds.map(() => '?').join(',')})`, [req.tenantId, ...whIds]).catch(() => []);
      if (found.length !== whIds.length) return res.status(400).json({ success: false, code: 'WAREHOUSE_NOT_FOUND', message: 'Choose your company\'s warehouses' });
    }

    const hashed = await bcrypt.default.hash(password, 12);
    const result = await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role, role_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, full_name, username, email, phone || null, hashed, resolved.role, resolved.roleId]
    );
    const [user] = await query('SELECT id, full_name, username, email, role, role_id, is_active FROM users WHERE id = ?', [result.insertId]);
    if (limitWh) await setUserWarehouses(req.tenantId, user.id, whIds);

    // Send welcome email with credentials (unless the admin turned it off)
    let emailSent = false;
    if (email && sendInvite) {
      try {
        const loginUrl = config.frontendUrl + '/login';
        const roleName = resolved.label || 'Team member';
        // Traseallo's account email (email kit, Figma team invite 290:9), from Traseallo; tenantId
        // only so replies go to the company (its Reply-To setting or company email)
        const { name: companyName } = await getTenantBranding(req.tenantId);
        const invite = teamInviteEmail({
          inviterName: req.user?.full_name || '', companyName, fullName: full_name, username, password, roleName,
          loginUrl, forgotUrl: config.frontendUrl + '/forgot-password',
        });
        // Wait (briefly) for the send so the page can say whether the email really went out
        const sent = await Promise.race([
          sendEmail({ to: email, subject: invite.subject, html: invite.html, tenantId: req.tenantId, fromName: 'Traseallo' })
            .catch(err => { console.error('Welcome email failed:', err.message); return { success: false }; }),
          new Promise((resolve) => setTimeout(() => resolve({ success: false, pending: true }), 10000)),
        ]);
        emailSent = !!sent?.success;
      } catch (emailErr) {
        console.error('Welcome email setup error:', emailErr.message);
      }
    }

    return res.status(201).json({ success: true, data: { ...user, warehouse_ids: limitWh ? whIds : [] }, email_sent: emailSent, email_skipped: !sendInvite });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'That username or email is already in use. Choose another one.' });
    }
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
    const [target] = await query('SELECT id, is_owner, role FROM users WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });

    const isSelf = String(req.params.id) === String(req.user.id);
    // Same protection as DELETE: only the owner can change the owner account
    if (target.is_owner && !isSelf) {
      return res.status(403).json({ success: false, message: 'Only the account owner can change the owner account' });
    }

    const { full_name, email, phone, role, role_id, password, is_active } = req.body;
    // Update only the fields that were sent
    const sets = [];
    const params = [];
    if (full_name !== undefined) {
      if (!String(full_name).trim()) return res.status(400).json({ success: false, message: 'Name is required' });
      sets.push('full_name = ?'); params.push(String(full_name).trim());
    }
    if (email !== undefined) {
      const mail = String(email || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mail)) return res.status(400).json({ success: false, message: 'Invalid email format' });
      // Sign in matches a username or an email on any company, so another login can't share it (Edit team member, Nov 18 2026)
      const clash = await query(
        'SELECT id FROM users WHERE id <> ? AND (LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)) LIMIT 1',
        [target.id, mail, mail]
      );
      if (clash.length) return res.status(409).json({ success: false, code: 'EMAIL_TAKEN', message: 'That email is already used by another login.' });
      sets.push('email = ?'); params.push(mail);
    }
    if (phone !== undefined) { sets.push('phone = ?'); params.push(phone || null); }
    if (role !== undefined || role_id !== undefined) {
      if (isSelf || target.is_owner) return res.status(403).json({ success: false, message: 'You cannot change your own role' });
      const resolved = await resolveTeamRole(req.tenantId, { role, role_id });
      if (resolved.error) return res.status(400).json({ success: false, message: resolved.error });
      sets.push('role = ?', 'role_id = ?'); params.push(resolved.role, resolved.roleId);
    }
    if (is_active !== undefined) {
      if (isSelf && !is_active) return res.status(403).json({ success: false, message: 'You cannot deactivate your own account' });
      sets.push('is_active = ?'); params.push(Boolean(is_active));
    }
    if (password && String(password).trim()) {
      const pw = validatePassword(String(password).trim());
      if (!pw.ok) return res.status(400).json({ success: false, message: pw.message });
      const bcrypt = await import('bcryptjs');
      sets.push('password = ?'); params.push(await bcrypt.default.hash(String(password).trim(), 12));
    }
    // The warehouses this person works with (release 1.4b, D14): [] = all; an admin always sees all
    const whSent = Array.isArray(req.body.warehouse_ids);
    if (!sets.length && !whSent) return res.status(400).json({ success: false, message: 'Nothing to update' });
    if (whSent) {
      const r = await setUserWarehouses(req.tenantId, target.id, req.body.warehouse_ids);
      if (r.error) return res.status(400).json({ success: false, code: 'WAREHOUSE_NOT_FOUND', message: r.error });
    }

    if (sets.length) await execute(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`, [...params, req.params.id, req.tenantId]);
    // A new password signs that person out everywhere (yourself: only your other devices)
    if (password && String(password).trim()) await revokeUserSessions(target.id, { keepSid: String(target.id) === String(req.user.id) ? req.sessionId : null });

    const [user] = await query(
      'SELECT id, full_name, username, email, phone, role, is_active FROM users WHERE id = ?',
      [req.params.id]
    );
    return res.json({ success: true, data: user });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'That email is already in use.' });
    }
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
  // Migrate: add slug column if table existed before this migration
  try {
    await execute(`ALTER TABLE order_categories ADD COLUMN slug VARCHAR(100) DEFAULT NULL AFTER name_ar`);
    await execute(`UPDATE order_categories SET slug = LOWER(REPLACE(REPLACE(name, ' ', '_'), '-', '_')) WHERE slug IS NULL OR slug = ''`);
    await execute(`ALTER TABLE order_categories ADD UNIQUE KEY uniq_tenant_slug (tenant_id, slug)`);
  } catch (_) { /* column/key already exists — ignore */ }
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

// GET /api/settings/categories — also mounted for dispatchers in index.js (the order form needs it)
export async function listCategories(req, res) {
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
}
router.get('/categories', listCategories);

// POST /api/settings/categories
router.post('/categories', async (req, res) => {
  try {
    await ensureCategoriesTable();
    const { name, name_ar, color, icon, description } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Category name is required' });
    // Names without Latin letters (e.g. Arabic) give an empty slug; make a unique one instead
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
      || `cat_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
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
    // Whole row: fields the edit form doesn't send (is_active, sort_order) keep their value
    const [existing] = await query(
      'SELECT * FROM order_categories WHERE id = ? AND tenant_id = ?',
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

/* ══════════════════════════════════════════════════════════════
   Roles & Permissions CRUD
   Each role has a JSON `modules` array — the list of module slugs
   the role can access. Admin can create custom roles or edit
   the default ones (except system slug names).
══════════════════════════════════════════════════════════════ */

// All available modules in the system (for the UI checklist)
const ALL_MODULES = [
  { key: 'dashboard',          section: 'main',       label: 'Dashboard' },
  { key: 'orders',             section: 'operations',  label: 'Orders' },
  { key: 'dispatch',           section: 'operations',  label: 'Dispatch Board' },
  { key: 'drivers',            section: 'operations',  label: 'Drivers' },
  { key: 'clients',            section: 'operations',  label: 'Clients' },
  { key: 'live-map',           section: 'operations',  label: 'Live Map' },
  { key: 'shipment-tracking',  section: 'operations',  label: 'Shipment Tracking' },
  { key: 'bulk-import',        section: 'operations',  label: 'Bulk Import' },
  { key: 'returns',            section: 'operations',  label: 'Returns' },
  { key: 'wallet',             section: 'finance',     label: 'Wallet & COD' },
  { key: 'invoices',           section: 'finance',     label: 'Invoices' },
  { key: 'cod',                section: 'finance',     label: 'COD Reconciliation' },
  { key: 'reports',            section: 'analytics',   label: 'Reports' },
  { key: 'performance',        section: 'analytics',   label: 'Performance & SLA' },
  { key: 'zones',              section: 'config',      label: 'Delivery Zones' },
  { key: 'pricing',            section: 'config',      label: 'Pricing Rules' },
  { key: 'notifications',      section: 'system',      label: 'Notifications' },
  { key: 'settings',           section: 'system',      label: 'Settings' },
  { key: 'integrations',       section: 'system',      label: 'Integrations / API Keys' },
  // Driver-only modules
  { key: 'driver-dashboard',   section: 'driver',      label: 'Driver Dashboard' },
  { key: 'my-deliveries',      section: 'driver',      label: 'My Deliveries' },
  { key: 'driver-scan',        section: 'driver',      label: 'Scan Shipment' },
  { key: 'barcode',            section: 'driver',      label: 'Barcode' },
];

// GET /api/settings/modules — returns available module list
router.get('/modules', async (req, res) => {
  return res.json({ success: true, data: ALL_MODULES });
});

// GET /api/settings/roles — list all roles for tenant
router.get('/roles', async (req, res) => {
  try {
    const roles = await query(
      `SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.tenant_id = r.tenant_id AND u.is_active = 1
                      AND (u.role_id = r.id OR (u.role_id IS NULL
                        -- users.role and roles.slug use different collations on production
                        AND CONVERT(u.role USING utf8mb4) COLLATE utf8mb4_general_ci = CONVERT(r.slug USING utf8mb4) COLLATE utf8mb4_general_ci))) as user_count
       FROM roles r WHERE r.tenant_id = ? ORDER BY r.is_system DESC, r.name ASC`,
      [req.tenantId]
    );
    // Ensure modules is an array (MySQL JSON col may already return parsed)
    for (const r of roles) {
      if (typeof r.modules === 'string') { try { r.modules = JSON.parse(r.modules); } catch { r.modules = []; } }
      if (!Array.isArray(r.modules)) r.modules = [];
    }
    return res.json({ success: true, data: roles });
  } catch (err) {
    console.error('[Settings] Roles GET error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch roles' });
  }
});

// GET /api/settings/roles/:id — single role detail
router.get('/roles/:id', async (req, res) => {
  try {
    const [role] = await query(
      'SELECT * FROM roles WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!role) return res.status(404).json({ success: false, message: 'Role not found' });
    if (typeof role.modules === 'string') { try { role.modules = JSON.parse(role.modules); } catch { role.modules = []; } }
    if (!Array.isArray(role.modules)) role.modules = [];
    return res.json({ success: true, data: role });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch role' });
  }
});

// POST /api/settings/roles — create new custom role
router.post('/roles', async (req, res) => {
  try {
    const { name, name_ar, slug, description, modules } = req.body;
    if (!name || !slug) {
      return res.status(400).json({ success: false, message: 'Name and slug are required' });
    }
    // Validate slug format
    const cleanSlug = slug.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const result = await execute(
      'INSERT INTO roles (tenant_id, name, name_ar, slug, description, modules, is_system) VALUES (?, ?, ?, ?, ?, ?, 0)',
      // A team role (always dispatcher level) holds no admin only pages: the server would refuse them anyway (Team T3)
      [req.tenantId, name, name_ar || null, cleanSlug, description || null, JSON.stringify(isTeamRoleSlug(cleanSlug) ? cleanTeamModules(modules) : (modules || []))]
    );
    forgetRoleModules(req.tenantId);
    const [role] = await query('SELECT * FROM roles WHERE id = ?', [result.insertId]);
    if (typeof role.modules === 'string') { try { role.modules = JSON.parse(role.modules); } catch { role.modules = []; } }
    if (!Array.isArray(role.modules)) role.modules = [];
    return res.status(201).json({ success: true, data: role });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'A role with this slug already exists' });
    }
    console.error('[Settings] Roles POST error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create role' });
  }
});

// PUT /api/settings/roles/:id — update role (name, description, modules)
router.put('/roles/:id', async (req, res) => {
  try {
    const [existing] = await query(
      'SELECT * FROM roles WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Role not found' });

    const { name, name_ar, description, modules, is_active } = req.body;
    // modules not sent = keep them (before, a save without modules emptied the role); team roles hold no admin only pages
    const parsedExisting = typeof existing.modules === 'string' ? (() => { try { return JSON.parse(existing.modules); } catch { return []; } })() : (existing.modules || []);
    const nextModules = modules === undefined ? parsedExisting : (isTeamRoleSlug(existing.slug) ? cleanTeamModules(modules) : (modules || []));

    await execute(
      `UPDATE roles SET name = ?, name_ar = ?, description = ?, modules = ?, is_active = ?
       WHERE id = ? AND tenant_id = ?`,
      [
        name || existing.name,
        name_ar !== undefined ? name_ar : existing.name_ar,
        description !== undefined ? description : existing.description,
        JSON.stringify(nextModules),
        is_active !== undefined ? Boolean(is_active) : existing.is_active,
        req.params.id, req.tenantId
      ]
    );
    forgetRoleModules(req.tenantId);

    const [role] = await query('SELECT * FROM roles WHERE id = ?', [req.params.id]);
    if (typeof role.modules === 'string') { try { role.modules = JSON.parse(role.modules); } catch { role.modules = []; } }
    if (!Array.isArray(role.modules)) role.modules = [];
    return res.json({ success: true, data: role });
  } catch (err) {
    console.error('[Settings] Roles PUT error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update role' });
  }
});

// DELETE /api/settings/roles/:id — delete custom role (not system roles)
router.delete('/roles/:id', async (req, res) => {
  try {
    const [role] = await query(
      'SELECT * FROM roles WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!role) return res.status(404).json({ success: false, message: 'Role not found' });
    if (role.is_system) {
      return res.status(403).json({ success: false, message: 'System roles cannot be deleted' });
    }
    // Check if any users are assigned to this role
    const [usage] = await query('SELECT COUNT(*) as cnt FROM users WHERE role_id = ?', [req.params.id]);
    if (usage.cnt > 0) {
      return res.status(409).json({ success: false, message: `Cannot delete: ${usage.cnt} user(s) are assigned to this role. Reassign them first.` });
    }
    await execute('DELETE FROM roles WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    forgetRoleModules(req.tenantId);
    return res.json({ success: true, message: 'Role deleted' });
  } catch (err) {
    console.error('[Settings] Roles DELETE error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete role' });
  }
});

export default router;

