import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pool, { query, execute, ensureBillingSchema } from '../lib/database.js';
import { seatUsersSql } from '../lib/driver-access.js';
import { config } from '../config.js';
import { sanitize } from '../lib/sanitize.js';
import { logAudit } from './super-admin-enhanced.js';
import { sendNotificationEmail, sendEmail, buildEmailTemplate, trasealloBranding } from '../lib/email.js';
import { welcomeEmail } from '../lib/email-templates.js';
import { generateTempPassword, verifyLoginPassword } from '../lib/passwords.js';
import { validatePassword } from '../lib/validation.js';
import { TRIAL_DAYS, trialEndFrom } from '../lib/trial-config.js';
import { needsTwoStep, sendCode, challengeFor, emailHint } from '../lib/super-admin-two-step.js';
import { scopeSql, inScope, enforceScope } from '../lib/super-admin-scope.js';

const router = express.Router();

/** Sign ins (and wrong passwords for a real account) in the super admin audit log, for System › Sign in safety */
export function saLoginAudit(req, admin, action) {
  if (!admin) return;
  execute(
    'INSERT INTO sa_audit_logs (admin_id, admin_name, action, entity_type, entity_id, details, ip_address, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [admin.id, admin.full_name || admin.username, action, 'super_admin', admin.id, '{}',
      req.ip || req.connection?.remoteAddress || null, String(req.headers['user-agent'] || '').slice(0, 500)]
  ).catch(() => { /* the audit table may not exist yet */ });
}

// Default modules every tenant gets when none are explicitly configured
const DEFAULT_MODULE_IDS = [
  'dashboard', 'orders', 'dispatch', 'drivers', 'clients', 'live-map',
  'shipment-tracking', 'bulk-import', 'returns', 'wallet', 'invoices',
  'cod', 'reports', 'performance', 'zones', 'pricing', 'notifications',
  'settings', 'integrations', 'barcode', 'driver-scan', 'driver-dashboard',
  'my-deliveries'
];

// Middleware to verify super admin token
const verifySuperAdmin = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({ error: 'Access denied. No token provided.' });
    }

    const decoded = jwt.verify(token, config.jwt.secret);
    if (decoded.type !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied. Super admin only.' });
    }

    const admins = await query(
      'SELECT id, username, email, full_name, role, permissions FROM super_admins WHERE id = ? AND is_active = 1',
      [decoded.id]
    );

    if (!admins || admins.length === 0) {
      return res.status(401).json({ error: 'Super admin not found or inactive.' });
    }

    req.superAdmin = admins[0];
    // A limited super admin (lib/super-admin-scope.js): checked here too, with this router's token
    if (!(await enforceScope(req, res, decoded))) return;
    next();
  } catch (error) {
    console.error('Super admin auth error:', error);
    res.status(401).json({ error: 'Invalid token.' });
  }
};

// Super Admin Login
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;

    const admins = await query(
      'SELECT * FROM super_admins WHERE (username = ? OR email = ?) AND is_active = 1',
      [username, username]
    );

    // Always run a bcrypt compare (dummy hash when no match) so response time
    // doesn't reveal whether the username exists.
    const admin = admins?.[0];
    const validPassword = await verifyLoginPassword(password, admin?.password);

    if (!admin || !validPassword) {
      saLoginAudit(req, admin, 'super_admin_login_failed');
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Second step (SA-D9): the password was right, now a code from the super admin's email
    if (await needsTwoStep(admin.id)) {
      try {
        await sendCode(admin, 'login');
      } catch (err) {
        if (err.status !== 429) {
          console.error('Super admin login code error:', err.message);
          return res.status(err.status || 500).json({ error: err.message || 'Could not send the code' });
        }
      }
      return res.json({ needs_code: true, challenge: challengeFor(admin), email_hint: emailHint(admin.email) });
    }

    saLoginAudit(req, admin, 'super_admin_login');
    // Update last login
    await execute('UPDATE super_admins SET last_login = NOW() WHERE id = ?', [admin.id]);

    const token = jwt.sign(
      { id: admin.id, username: admin.username, type: 'super_admin', role: admin.role },
      config.jwt.secret,
      { expiresIn: '24h' }
    );

    res.json({
      token,
      user: {
        id: admin.id,
        username: admin.username,
        email: admin.email,
        full_name: admin.full_name,
        role: admin.role,
        type: 'super_admin'
      }
    });
  } catch (error) {
    console.error('Super admin login error:', error);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Get current super admin session
// A limited super admin (lib/super-admin-scope.js) also gets limited: true and how many companies they have
router.get('/session', verifySuperAdmin, (req, res) => {
  const scope = req.saScope;
  res.json({ user: { ...req.superAdmin, type: 'super_admin', limited: !!scope?.limited, ...(scope?.limited ? { companies: scope.tenants.size } : {}) } });
});

// Global search across tenants, users, tickets
router.get('/search', verifySuperAdmin, async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.length < 2) return res.json({ tenants: [], users: [], tickets: [] });

    const term = `%${q}%`;
    // A limited super admin finds only their own companies and those companies' people, never tickets
    const own = scopeSql(req.saScope, 'id');
    const ownUsers = scopeSql(req.saScope, 'tenant_id');

    const [tenants, users, tickets] = await Promise.all([
      query(
        `SELECT id, name, email, status, industry FROM tenants WHERE (name LIKE ? OR email LIKE ?) AND ${own.sql} LIMIT 5`,
        [term, term, ...own.params]
      ),
      query(
        `SELECT id, full_name, email, username, role, tenant_id FROM users WHERE (full_name LIKE ? OR email LIKE ? OR username LIKE ?) AND ${ownUsers.sql} LIMIT 5`,
        [term, term, term, ...ownUsers.params]
      ),
      req.saScope?.limited ? [] : query(
        `SELECT id, subject, status, priority, tenant_name FROM support_tickets WHERE subject LIKE ? OR tenant_name LIKE ? LIMIT 5`,
        [term, term]
      ).catch(() => [])
    ]);

    res.json({ tenants: tenants || [], users: users || [], tickets: tickets || [] });
  } catch (error) {
    console.error('Search error:', error);
    res.json({ tenants: [], users: [], tickets: [] });
  }
});

// ═══════════════════════════════════════════════════════════
//  DASHBOARD — aggregated data for the executive dashboard
// ═══════════════════════════════════════════════════════════
router.get('/dashboard', verifySuperAdmin, async (req, res) => {
  try {
    // ── KPI stats ──
    const tenantStats = await query(`
      SELECT 
        COUNT(*) as total_tenants,
        SUM(CASE WHEN t.status = 'active' THEN 1 ELSE 0 END) as active_tenants,
        SUM(CASE WHEN t.status = 'trial' OR EXISTS (
          SELECT 1 FROM subscriptions s2 WHERE s2.tenant_id = t.id AND s2.status = 'trialing' AND s2.trial_end > NOW()
        ) THEN 1 ELSE 0 END) as trial_tenants,
        SUM(CASE WHEN t.status = 'suspended' THEN 1 ELSE 0 END) as suspended_tenants
      FROM tenants t
    `);
    const userStats = await query(`SELECT COUNT(*) as total_users FROM users WHERE is_active = 1`);
    const orderStats = await query(`
      SELECT COUNT(*) as total_orders, COALESCE(SUM(total_amount), 0) as total_revenue
      FROM orders
    `);

    // MRR
    let mrr = 0;
    try {
      const mrrResult = await query(`
        SELECT COALESCE(SUM(
          CASE WHEN s.billing_cycle = 'yearly' THEN p.price_aed / 12
               ELSE COALESCE(p.price_aed, 0) END
        ), 0) as mrr
        FROM subscriptions s
        LEFT JOIN plans p ON s.plan = p.slug
        WHERE s.status = 'active'
      `);
      mrr = mrrResult[0]?.mrr || 0;
    } catch (_) {}

    // Previous-period comparison (30 days ago vs 60 days ago)
    let prevTenants = 0, prevUsers = 0, prevOrders = 0, prevMrr = 0;
    try {
      const pt = await query(`SELECT COUNT(*) as c FROM tenants WHERE created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)`);
      const curT = tenantStats[0]?.total_tenants || 0;
      prevTenants = pt[0]?.c || 0;
      const pu = await query(`SELECT COUNT(*) as c FROM users WHERE is_active = 1 AND created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)`);
      prevUsers = pu[0]?.c || 0;
      const po = await query(`SELECT COUNT(*) as c FROM orders WHERE created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)`);
      prevOrders = po[0]?.c || 0;
    } catch (_) {}

    const calcGrowth = (current, prev) => {
      if (!prev || prev === 0) return current > 0 ? 100 : 0;
      return Number(((current - prev) / prev * 100).toFixed(1));
    };

    const kpi = {
      total_tenants: tenantStats[0]?.total_tenants || 0,
      active_tenants: tenantStats[0]?.active_tenants || 0,
      trial_tenants: tenantStats[0]?.trial_tenants || 0,
      suspended_tenants: tenantStats[0]?.suspended_tenants || 0,
      total_users: userStats[0]?.total_users || 0,
      total_orders: orderStats[0]?.total_orders || 0,
      mrr: Number(mrr) || 0,
      tenant_growth: calcGrowth(tenantStats[0]?.total_tenants || 0, prevTenants),
      user_growth: calcGrowth(userStats[0]?.total_users || 0, prevUsers),
      order_growth: calcGrowth(orderStats[0]?.total_orders || 0, prevOrders),
    };

    // ── Revenue by month (last 6 months) ──
    let revenueByMonth = [];
    try {
      revenueByMonth = await query(`
        SELECT DATE_FORMAT(created_at, '%Y-%m') as month,
               COALESCE(SUM(total_amount), 0) as revenue,
               COUNT(*) as orders
        FROM orders
        WHERE created_at >= DATE_SUB(NOW(), INTERVAL 6 MONTH)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
        ORDER BY month ASC
      `);
    } catch (_) {}

    // ── Tenant growth by month (new signups per month, last 6 months) ──
    let tenantGrowthByMonth = [];
    try {
      tenantGrowthByMonth = await query(`
        SELECT DATE_FORMAT(created_at, '%Y-%m') as month,
               COUNT(*) as new_tenants
        FROM tenants
        WHERE created_at >= DATE_SUB(NOW(), INTERVAL 6 MONTH)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
        ORDER BY month ASC
      `);
    } catch (_) {}

    // ── Plan distribution ──
    let planDistribution = [];
    try {
      planDistribution = await query(`
        SELECT COALESCE(s.plan, 'none') as plan_name, COUNT(*) as count
        FROM tenants t
        LEFT JOIN subscriptions s ON s.tenant_id = t.id AND s.status = 'active'
        GROUP BY s.plan
        ORDER BY count DESC
      `);
    } catch (_) {}

    // ── Recent activity (last 20 entries from audit_logs) ──
    let recentActivity = [];
    try {
      recentActivity = await query(`
        SELECT al.id, al.action, al.details, al.created_at,
               u.full_name as user_name, t.name as tenant_name
        FROM audit_logs al
        LEFT JOIN users u ON al.user_id = u.id
        LEFT JOIN tenants t ON al.tenant_id = t.id
        ORDER BY al.created_at DESC
        LIMIT 15
      `);
    } catch (_) {}

    // Fill with recent tenant signups if no audit logs
    if (!recentActivity || recentActivity.length === 0) {
      try {
        const recent = await query(`
          SELECT id, name, email, status, created_at FROM tenants ORDER BY created_at DESC LIMIT 10
        `);
        recentActivity = (recent || []).map(t => ({
          id: t.id,
          action: 'tenant_signup',
          details: `${t.name} signed up`,
          created_at: t.created_at,
          user_name: t.name,
          tenant_name: t.name
        }));
      } catch (_) {}
    }

    // ── Alerts ──
    let alerts = [];
    try {
      // Expiring trials (within the next day; with 3-day trials a wider window
      // would list nearly every trial)
      const expiringTrials = await query(`
        SELECT id, name, trial_ends_at AS trial_end FROM tenants
        WHERE status = 'trial' AND trial_ends_at IS NOT NULL
          AND trial_ends_at BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 1 DAY)
        ORDER BY trial_ends_at ASC LIMIT 5
      `);
      (expiringTrials || []).forEach(t => {
        alerts.push({ type: 'warning', title: 'Trial Expiring', message: `${t.name} trial ends ${t.trial_end}`, link: `/super-admin/tenants/${t.id}` });
      });

      // Pending tickets
      const pendingTickets = await query(`
        SELECT COUNT(*) as c FROM support_tickets WHERE status IN ('open', 'pending')
      `).catch(() => [{ c: 0 }]);
      const ticketCount = pendingTickets[0]?.c || 0;
      if (ticketCount > 0) {
        alerts.push({ type: 'info', title: 'Pending Tickets', message: `${ticketCount} ticket${ticketCount > 1 ? 's' : ''} awaiting response`, link: '/super-admin/tickets' });
      }

      // Suspended tenants
      const suspended = tenantStats[0]?.suspended_tenants || 0;
      if (suspended > 0) {
        alerts.push({ type: 'danger', title: 'Suspended Tenants', message: `${suspended} tenant${suspended > 1 ? 's' : ''} currently suspended`, link: '/super-admin/tenants?status=suspended' });
      }
    } catch (_) {}

    // ── Top performing tenants ──
    let topTenants = [];
    try {
      topTenants = await query(`
        SELECT t.id, t.name, t.status,
          COUNT(o.id) as order_count,
          COALESCE(SUM(o.total_amount), 0) as revenue,
          (SELECT COUNT(*) FROM users WHERE tenant_id = t.id AND is_active = 1) as users
        FROM tenants t
        LEFT JOIN orders o ON o.tenant_id = t.id
        GROUP BY t.id
        ORDER BY order_count DESC
        LIMIT 5
      `);
    } catch (_) {}

    // ── Recent tenants (for card grid) ──
    const recentTenants = await query(`
      SELECT t.id, t.name, t.email, t.industry, t.status, t.created_at,
        (SELECT COUNT(*) FROM users WHERE tenant_id = t.id) as user_count,
        (SELECT plan FROM subscriptions WHERE tenant_id = t.id ORDER BY id DESC LIMIT 1) as plan
      FROM tenants t
      ORDER BY t.created_at DESC
      LIMIT 6
    `);

    res.json({
      kpi,
      revenueByMonth: revenueByMonth || [],
      tenantGrowthByMonth: tenantGrowthByMonth || [],
      planDistribution: planDistribution || [],
      recentActivity: recentActivity || [],
      alerts: alerts || [],
      topTenants: topTenants || [],
      recentTenants: recentTenants || []
    });
  } catch (error) {
    console.error('Dashboard error:', error);
    res.status(500).json({ error: 'Failed to fetch dashboard data' });
  }
});

// Get platform statistics
router.get('/stats', verifySuperAdmin, async (req, res) => {
  try {
    const tenantStats = await query(`
      SELECT 
        COUNT(*) as total_tenants,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active_tenants,
        SUM(CASE WHEN status = 'trial' THEN 1 ELSE 0 END) as trial_tenants,
        SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended_tenants
      FROM tenants
    `);

    const userStats = await query(`
      SELECT COUNT(*) as total_users FROM users WHERE is_active = 1
    `);
    const orderStats = await query(`
      SELECT COUNT(*) as total_orders FROM orders
    `);

    // Monthly recurring revenue from active subscriptions
    let mrr = 0;
    try {
      const mrrResult = await query(`
        SELECT COALESCE(SUM(
          CASE WHEN s.billing_cycle = 'yearly' THEN p.price_aed / 12
               ELSE COALESCE(p.price_aed, 0)
          END
        ), 0) as mrr
        FROM subscriptions s
        LEFT JOIN plans p ON s.plan = p.slug
        WHERE s.status = 'active'
      `);
      mrr = mrrResult[0]?.mrr || 0;
    } catch (_) {}

    // Trial conversion rate: tenants that were trial and converted to active
    let trialConversion = 0;
    try {
      const totalTrialEver = await query(`
        SELECT COUNT(*) as c FROM tenants WHERE status IN ('active', 'trial') OR trial_ends_at IS NOT NULL
      `);
      const converted = await query(`
        SELECT COUNT(*) as c FROM tenants WHERE status = 'active' AND trial_ends_at IS NOT NULL
      `);
      const totalTrial = totalTrialEver[0]?.c || 0;
      trialConversion = totalTrial > 0 ? ((converted[0]?.c || 0) / totalTrial * 100) : 0;
    } catch (_) {}

    const recentTenants = await query(`
      SELECT id, name, email, industry, status, created_at 
      FROM tenants 
      ORDER BY created_at DESC 
      LIMIT 5
    `);

    res.json({
      stats: {
        ...(tenantStats[0] || {}),
        total_users: userStats[0]?.total_users || 0,
        total_orders: orderStats[0]?.total_orders || 0,
        mrr: Number(mrr) || 0,
        trial_conversion: Number(trialConversion.toFixed(1)) || 0
      },
      recentTenants: recentTenants || []
    });
  } catch (error) {
    console.error('Stats error:', error);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// Get all tenants
router.get('/tenants', verifySuperAdmin, async (req, res) => {
  try {
    const { status, search, q, page = 1, limit = 20, sort_by = 'created_at', sort_dir = 'desc' } = req.query;
    const pg = Math.max(parseInt(page, 10) || 1, 1);
    const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
    const offset = (pg - 1) * lim;
    const searchTerm = q || search;

    // Whitelisted sort columns to prevent SQL injection
    const sortColumnMap = {
      created_at: 't.created_at',
      name: 't.name',
      status: 't.status',
      updated_at: 't.updated_at',
    };
    const sortCol = sortColumnMap[sort_by] || 't.created_at';
    const sortOrder = String(sort_dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    // Latest subscription per tenant via correlated subquery (matches existing data pattern)
    const baseSelect = `
      SELECT t.*,
        (SELECT COUNT(*) FROM users WHERE tenant_id = t.id AND role != 'driver') as user_count,
        (SELECT COUNT(*) FROM users WHERE tenant_id = t.id AND role != 'driver' AND is_active = 1) as active_users,
        (SELECT COUNT(*) FROM drivers WHERE tenant_id = t.id) as driver_count,
        s.id AS subscription_id,
        s.plan AS plan,
        s.status AS subscription_status,
        s.billing_cycle,
        s.max_users,
        s.price_monthly,
        s.price_yearly,
        s.currency AS billing_currency,
        s.current_period_end,
        s.trial_end AS sub_trial_end,
        s.stripe_customer_id,
        s.stripe_subscription_id,
        s.cancel_at_period_end,
        s.cancel_at,
        DATEDIFF(NOW(), s.current_period_end) AS days_past_due
      FROM tenants t
      LEFT JOIN subscriptions s
        ON s.id = (SELECT id FROM subscriptions WHERE tenant_id = t.id ORDER BY id DESC LIMIT 1)
      WHERE 1=1
    `;

    let sql = baseSelect;
    const params = [];

    // status param accepts CSV like "trial,trial_expired"
    // Special virtual statuses: "past_due" (subscription_status = 'past_due')
    if (status && status !== 'all') {
      const wanted = String(status).split(',').map(s => s.trim()).filter(Boolean);
      const tenantStatuses = wanted.filter(s => s !== 'past_due');
      const wantsPastDue = wanted.includes('past_due');
      const orParts = [];
      if (tenantStatuses.length) {
        orParts.push(`t.status IN (${tenantStatuses.map(() => '?').join(',')})`);
        params.push(...tenantStatuses);
      }
      if (wantsPastDue) orParts.push(`s.status = 'past_due'`);
      if (orParts.length) sql += ' AND (' + orParts.join(' OR ') + ')';
    }

    if (searchTerm) {
      sql += ' AND (t.name LIKE ? OR t.email LIKE ? OR t.slug LIKE ? OR t.subdomain LIKE ? OR t.domain LIKE ?)';
      const like = `%${searchTerm}%`;
      params.push(like, like, like, like, like);
    }

    sql += ` ORDER BY ${sortCol} ${sortOrder} LIMIT ${lim} OFFSET ${offset}`;
    const tenants = await query(sql, params);

    // Build the same WHERE clause for COUNT
    let countSql = `
      SELECT COUNT(*) AS total
      FROM tenants t
      LEFT JOIN subscriptions s
        ON s.id = (SELECT id FROM subscriptions WHERE tenant_id = t.id ORDER BY id DESC LIMIT 1)
      WHERE 1=1
    `;
    const countParams = [];
    if (status && status !== 'all') {
      const wanted = String(status).split(',').map(s => s.trim()).filter(Boolean);
      const tenantStatuses = wanted.filter(s => s !== 'past_due');
      const wantsPastDue = wanted.includes('past_due');
      const orParts = [];
      if (tenantStatuses.length) {
        orParts.push(`t.status IN (${tenantStatuses.map(() => '?').join(',')})`);
        countParams.push(...tenantStatuses);
      }
      if (wantsPastDue) orParts.push(`s.status = 'past_due'`);
      if (orParts.length) countSql += ' AND (' + orParts.join(' OR ') + ')';
    }
    if (searchTerm) {
      countSql += ' AND (t.name LIKE ? OR t.email LIKE ? OR t.slug LIKE ? OR t.subdomain LIKE ? OR t.domain LIKE ?)';
      const like = `%${searchTerm}%`;
      countParams.push(like, like, like, like, like);
    }
    const [countRow] = await query(countSql, countParams);

    // Aggregate counts across ALL tenants (independent of filters/pagination) — used for status chips
    const statRows = await query(`
      SELECT
        COUNT(*) AS total,
        SUM(t.status = 'active') AS active,
        SUM(t.status = 'trial') AS trial,
        SUM(t.status = 'trial_expired') AS trial_expired,
        SUM(t.status = 'suspended') AS suspended,
        SUM(t.status = 'cancelled') AS cancelled,
        (SELECT COUNT(DISTINCT tenant_id) FROM subscriptions WHERE status = 'past_due') AS past_due
      FROM tenants t
    `);
    const s = statRows[0] || {};
    const stats = {
      total: Number(s.total || 0),
      active: Number(s.active || 0),
      trial: Number(s.trial || 0),
      trial_expired: Number(s.trial_expired || 0),
      suspended: Number(s.suspended || 0),
      cancelled: Number(s.cancelled || 0),
      past_due: Number(s.past_due || 0),
    };

    const tenantsWithModules = (tenants || []).map(t => {
      let settings = t.settings || {};
      if (typeof settings === 'string') {
        try { settings = JSON.parse(settings); } catch (e) { settings = {}; }
      }
      const allowedModules = settings.allowed_modules || DEFAULT_MODULE_IDS;
      // Surface a single "effective_status" so the UI can distinguish past_due tenants
      // (whose tenants.status is still 'active') from healthy ones.
      let effective_status = t.status;
      if (t.subscription_status === 'past_due' && t.status === 'active') effective_status = 'past_due';
      return {
        ...t,
        allowed_modules: allowedModules,
        module_count: allowedModules.length,
        user_count: (t.user_count || 0) + (t.driver_count || 0),
        effective_status,
        settings,
      };
    });

    res.json({
      tenants: tenantsWithModules,
      stats,
      pagination: {
        page: pg,
        limit: lim,
        total: Number(countRow?.total || 0),
        total_pages: Math.max(1, Math.ceil(Number(countRow?.total || 0) / lim)),
      }
    });
  } catch (error) {
    console.error('Get tenants error:', error);
    res.status(500).json({ error: 'Failed to fetch tenants' });
  }
});

// Get single tenant
router.get('/tenants/:id', verifySuperAdmin, async (req, res) => {
  try {
    const tenants = await query(
      `SELECT t.*, 
        (SELECT COUNT(*) FROM users WHERE tenant_id = t.id) as user_count,
        (SELECT COUNT(*) FROM users WHERE tenant_id = t.id AND is_active = 1) as active_users
      FROM tenants t WHERE t.id = ?`,
      [req.params.id]
    );

    if (!tenants || tenants.length === 0) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const users = await query(
      'SELECT id, username, email, full_name, role, is_active, last_login_at, created_at FROM users WHERE tenant_id = ?',
      [req.params.id]
    );

    const subscription = await query(
      'SELECT * FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
      [req.params.id]
    );

    // Parse settings JSON and expose allowed_modules at top level
    let tSettings = tenants[0].settings || {};
    if (typeof tSettings === 'string') {
      try { tSettings = JSON.parse(tSettings); } catch (e) { tSettings = {}; }
    }
    // If no modules explicitly set, default to all modules enabled
    const tAllowedModules = tSettings.allowed_modules || DEFAULT_MODULE_IDS;

    // A limited super admin (lib/super-admin-scope.js): the company's own details only, no settings (they can hold
    // connection keys) and nothing about money from the subscription
    if (req.saScope?.limited) {
      const t = tenants[0];
      const sub = subscription?.[0];
      const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));
      return res.json({
        tenant: {
          ...pick(t, ['id', 'name', 'company_name', 'slug', 'email', 'phone', 'city', 'country', 'industry', 'logo_url',
            'timezone', 'created_at', 'trial_ends_at', 'user_count', 'active_users']),
          allowed_modules: tAllowedModules, settings: {}, max_users: sub?.max_users || 10, plan: sub?.plan || 'trial',
        },
        users: users || [],
        subscription: sub ? pick(sub, ['id', 'plan', 'max_users', 'trial_end']) : null, // no status: past_due is payment state
      });
    }

    res.json({
      tenant: { ...tenants[0], allowed_modules: tAllowedModules, settings: tSettings, max_users: subscription?.[0]?.max_users || 10, plan: subscription?.[0]?.plan || 'trial' },
      users: users || [],
      subscription: subscription?.[0] || null
    });
  } catch (error) {
    console.error('Get tenant error:', error);
    res.status(500).json({ error: 'Failed to fetch tenant' });
  }
});

// Update tenant
router.put('/tenants/:id', verifySuperAdmin, async (req, res) => {
  try {
    const { name, status, email, phone, city, country, industry, settings, max_users, allowed_modules } = req.body;

    // Update tenant record (only valid columns)
    const updates = [];
    const params = [];
    if (name !== undefined) { updates.push('name = ?'); params.push(name); }
    if (status !== undefined) { updates.push('status = ?'); params.push(status); }
    if (email !== undefined) { updates.push('email = ?'); params.push(email); }
    if (phone !== undefined) { updates.push('phone = ?'); params.push(phone); }
    if (city !== undefined) { updates.push('city = ?'); params.push(city); }
    if (country !== undefined) { updates.push('country = ?'); params.push(country); }
    if (industry !== undefined) { updates.push('industry = ?'); params.push(industry); }

    // Store allowed_modules in settings JSON
    if (allowed_modules !== undefined || settings !== undefined) {
      const currentTenant = await query('SELECT settings FROM tenants WHERE id = ?', [req.params.id]);
      let currentSettings = currentTenant?.[0]?.settings || {};
      if (typeof currentSettings === 'string') currentSettings = JSON.parse(currentSettings);
      if (allowed_modules !== undefined) currentSettings.allowed_modules = allowed_modules;
      if (settings !== undefined) Object.assign(currentSettings, settings);
      updates.push('settings = ?');
      params.push(JSON.stringify(currentSettings));
    }

    if (updates.length > 0) {
      params.push(req.params.id);
      await execute(`UPDATE tenants SET ${updates.join(', ')} WHERE id = ?`, params);
    }

    // Update max_users in subscriptions if provided
    if (max_users !== undefined) {
      const sub = await query('SELECT id FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1', [req.params.id]);
      if (sub && sub.length > 0) {
        await execute('UPDATE subscriptions SET max_users = ? WHERE id = ?', [max_users, sub[0].id]);
      } else {
        await execute('INSERT INTO subscriptions (tenant_id, plan, status, max_users) VALUES (?, "starter", "active", ?)', [req.params.id, max_users]);
      }
    }

    const updated = await query('SELECT * FROM tenants WHERE id = ?', [req.params.id]);
    res.json(updated[0]);
  } catch (error) {
    console.error('Update tenant error:', error);
    res.status(500).json({ error: 'Failed to update tenant' });
  }
});

// Activate/Deactivate tenant
router.post('/tenants/:id/toggle-status', verifySuperAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    const tenantId = req.params.id;
    if (!['active', 'suspended'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Status must be active or suspended' });
    }

    // Verify tenant exists
    const [tenant] = await query('SELECT id, status FROM tenants WHERE id = ?', [tenantId]);
    if (!tenant) return res.status(404).json({ success: false, error: 'Tenant not found' });

    await execute('UPDATE tenants SET status = ? WHERE id = ?', [status, tenantId]);

    // A manual suspension or reactivation clears past_due_since, so a later
    // Stripe payment can't lift a suspension the admin placed.
    await ensureBillingSchema();
    if (status === 'suspended') {
      await execute('UPDATE users SET is_active = 0 WHERE tenant_id = ?', [tenantId]);
      // Also suspend their subscription
      await execute("UPDATE subscriptions SET status = 'suspended', past_due_since = NULL WHERE tenant_id = ? AND status IN ('active','trialing')", [tenantId]);
    } else if (status === 'active') {
      await execute('UPDATE users SET is_active = 1 WHERE tenant_id = ?', [tenantId]);
      // Reactivate their subscription
      await execute("UPDATE subscriptions SET status = 'active', past_due_since = NULL WHERE tenant_id = ? AND status = 'suspended'", [tenantId]);
    }

    console.log(`[SuperAdmin] Tenant ${tenantId} status → ${status}`);
    res.json({ success: true, message: `Tenant ${status === 'active' ? 'activated' : 'suspended'}` });
  } catch (error) {
    console.error('Toggle tenant status error:', error);
    res.status(500).json({ success: false, error: 'Failed to update tenant status' });
  }
});

/* ── Trial Management Endpoints (Scenario 8) ─────────────────── */

// POST /super-admin/tenants/:id/send-payment-reminder — manually email a past_due / trial_expired tenant
router.post('/tenants/:id/send-payment-reminder', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;
    const [tenant] = await query(
      `SELECT t.id, t.name, t.email, t.status,
              s.status AS sub_status, s.plan, s.billing_cycle,
              s.price_monthly, s.price_yearly, s.current_period_end, s.currency,
              GREATEST(DATEDIFF(NOW(), COALESCE(s.current_period_end, s.updated_at)), 1) AS days_past_due
       FROM tenants t
       LEFT JOIN subscriptions s
         ON s.id = (SELECT id FROM subscriptions WHERE tenant_id = t.id ORDER BY id DESC LIMIT 1)
       WHERE t.id = ?`,
      [tenantId]
    );
    if (!tenant) return res.status(404).json({ success: false, error: 'Tenant not found' });
    if (!tenant.email) return res.status(400).json({ success: false, error: 'Tenant has no email on file' });

    const planLabel = (tenant.plan || '').charAt(0).toUpperCase() + (tenant.plan || '').slice(1);
    const periodLabel = tenant.billing_cycle === 'yearly' ? 'annual' : 'monthly';
    const amount = tenant.billing_cycle === 'yearly' ? tenant.price_yearly : tenant.price_monthly;
    const daysPastDue = Number(tenant.days_past_due) || 0;

    const branding = trasealloBranding(); // Traseallo's own billing email
    const html = buildEmailTemplate(branding, `
      <h2>Please update your payment</h2>
      <p>Hi <strong>${tenant.name}</strong>,</p>
      <p>A reminder from the Traseallo team: ${tenant.sub_status === 'past_due' ? 'your last subscription payment did not go through' : 'your subscription needs attention'}.</p>
      ${tenant.plan ? `<p><strong>Plan:</strong> ${planLabel} (${periodLabel})${amount ? `, <strong>${tenant.currency || 'AED'} ${Number(amount).toFixed(2)}</strong>` : ''}</p>` : ''}
      ${daysPastDue > 0 ? `<p><strong>Days past due:</strong> ${daysPastDue}</p>` : ''}
      <p>Please update your payment method to keep your account active:</p>
      <a href="https://dispatch.traseallo.com/settings?tab=subscription" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Update payment</a>
      <p>Need help? Reply to this email or write to support@traseallo.com.</p>
    `);
    await sendEmail({
      to: tenant.email,
      subject: `Action needed: update your Traseallo payment (${tenant.name})`,
      html,
      sender: 'support',
    });
    console.log(`[SuperAdmin] Sent manual payment reminder to tenant ${tenantId} (${tenant.email})`);
    res.json({ success: true, message: `Reminder email sent to ${tenant.email}` });
  } catch (error) {
    console.error('Send payment reminder error:', error);
    res.status(500).json({ success: false, error: 'Failed to send reminder email' });
  }
});

// GET /super-admin/tenants/:id/billing-history
// Returns per-billing-period payment status (paid / unpaid / pending) for a tenant.
// Useful for older tenants to show "Month X — Paid on Y" or "Month X — Unpaid".
router.get('/tenants/:id/billing-history', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;
    const [tenant] = await query(
      'SELECT id, name, currency, created_at FROM tenants WHERE id = ?',
      [tenantId]
    );
    if (!tenant) return res.status(404).json({ success: false, error: 'Tenant not found' });

    const [sub] = await query(
      `SELECT id, plan, billing_cycle, status, price_monthly, price_yearly, currency,
              trial_end, current_period_start, current_period_end, created_at
       FROM subscriptions
       WHERE tenant_id = ?
       ORDER BY id DESC LIMIT 1`,
      [tenantId]
    );

    // Fetch all billing audit / invoice rows for this tenant
    const invoices = await query(
      `SELECT id, invoice_number, amount, currency, status,
              billing_period_start, billing_period_end, due_date, paid_at,
              payment_method, notes, created_at
       FROM platform_invoices
       WHERE tenant_id = ?
       ORDER BY COALESCE(billing_period_start, created_at) ASC`,
      [tenantId]
    );

    // Build expected billing periods from the moment paid billing started.
    // Anchor: trial_end (if exists) → falls back to subscription.created_at → tenant.created_at
    const cycle = (sub?.billing_cycle === 'yearly') ? 'yearly' : 'monthly';
    const unitPrice = cycle === 'yearly'
      ? Number(sub?.price_yearly || 0)
      : Number(sub?.price_monthly || 0);
    // The subscription's own billing currency (price_monthly/price_yearly are in it). Never
    // tenants.currency: that's the currency the tenant runs its own deliveries in.
    const currency = sub?.currency || 'AED';

    let anchor = sub?.trial_end ? new Date(sub.trial_end)
               : sub?.created_at ? new Date(sub.created_at)
               : new Date(tenant.created_at);
    // If anchor is in the future (e.g. trial still running), no billing periods yet
    const now = new Date();
    const periods = [];
    if (anchor && anchor <= now) {
      // Normalize to first day of period
      let cursor = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
      const endCap = new Date(now.getFullYear(), now.getMonth(), 1);
      let safety = 0;
      while (cursor <= endCap && safety < 240) { // cap 20 years
        const periodStart = new Date(cursor);
        const periodEnd = cycle === 'yearly'
          ? new Date(cursor.getFullYear() + 1, cursor.getMonth(), 0)
          : new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);

        // Find a paid invoice whose period overlaps this window
        const matching = invoices.find(inv => {
          if (inv.status !== 'paid') return false;
          const ps = inv.billing_period_start ? new Date(inv.billing_period_start) : null;
          const pp = inv.paid_at ? new Date(inv.paid_at) : null;
          const ref = ps || pp;
          if (!ref) return false;
          return ref >= periodStart && ref <= periodEnd;
        });

        const isCurrent = (cursor.getFullYear() === now.getFullYear()
                        && cursor.getMonth() === now.getMonth());

        periods.push({
          period_start: periodStart.toISOString().slice(0, 10),
          period_end: periodEnd.toISOString().slice(0, 10),
          label: cycle === 'yearly'
            ? String(periodStart.getFullYear())
            : periodStart.toLocaleString('en-US', { month: 'short', year: 'numeric' }),
          paid: !!matching,
          current: isCurrent,
          invoice: matching ? {
            id: matching.id,
            invoice_number: matching.invoice_number,
            amount: Number(matching.amount),
            currency: matching.currency,
            paid_at: matching.paid_at,
            payment_method: matching.payment_method,
          } : null,
          expected_amount: unitPrice || null,
          currency,
        });

        if (cycle === 'yearly') cursor = new Date(cursor.getFullYear() + 1, cursor.getMonth(), 1);
        else cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
        safety++;
      }
    }

    const totalPaid = invoices
      .filter(i => i.status === 'paid')
      .reduce((s, i) => s + Number(i.amount || 0), 0);
    const paidCount = periods.filter(p => p.paid).length;
    const unpaidCount = periods.filter(p => !p.paid && !p.current).length;

    return res.json({
      success: true,
      tenant: { id: tenant.id, name: tenant.name, currency },
      subscription: sub ? {
        id: sub.id, plan: sub.plan, billing_cycle: cycle, status: sub.status,
        price_monthly: sub.price_monthly, price_yearly: sub.price_yearly,
        trial_end: sub.trial_end, created_at: sub.created_at,
      } : null,
      summary: {
        total_periods: periods.length,
        paid_periods: paidCount,
        unpaid_periods: unpaidCount,
        total_paid_amount: totalPaid,
        currency,
        cycle,
      },
      periods,
      invoices, // raw audit rows for advanced display
    });
  } catch (error) {
    console.error('Billing history error:', error);
    res.status(500).json({ success: false, error: 'Failed to load billing history' });
  }
});

// POST /super-admin/tenants/:id/extend-trial — extend a tenant's trial by { days } or { hours }
router.post('/tenants/:id/extend-trial', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;
    const { days, hours } = req.body;
    const inHours = hours !== undefined;
    const amount = parseInt(inHours ? hours : days, 10);

    if (inHours && (!amount || amount < 1 || amount > 90 * 24)) {
      return res.status(400).json({ success: false, message: `Hours must be between 1 and ${90 * 24}` });
    }
    if (!inHours && (!amount || amount < 1 || amount > 90)) {
      return res.status(400).json({ success: false, message: 'Days must be between 1 and 90' });
    }
    const extensionHours = inHours ? amount : amount * 24;
    const extensionLabel = `${amount} ${inHours ? 'hour' : 'day'}${amount === 1 ? '' : 's'}`;

    // Get current subscription
    const [sub] = await query(
      'SELECT id, trial_end, trial_days, status FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
      [tenantId]
    );

    if (!sub) {
      return res.status(404).json({ success: false, message: 'No subscription found for this tenant' });
    }
    // A limited super admin adds trial days only to a company on a trial or whose trial ended: on a paid plan this would
    // turn the subscription into a trial, which is billing (lib/super-admin-scope.js)
    if (req.saScope?.limited) {
      const [p] = await query('SELECT s.plan, t.status AS tenant_status FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id WHERE s.id = ?', [sub.id]);
      const onTrial = ['trialing', 'trial_expired'].includes(sub.status) || p?.plan === 'trial' || ['trial', 'trial_expired'].includes(p?.tenant_status);
      if (!onTrial || ['active', 'past_due'].includes(sub.status) && p?.plan !== 'trial') {
        return res.status(403).json({ success: false, message: 'This company is on a plan, not a trial.', code: 'SA_LIMITED' });
      }
    }

    // Calculate new trial_end: extend from current trial_end or from NOW if expired
    const baseDate = sub.trial_end && new Date(sub.trial_end) > new Date() 
      ? new Date(sub.trial_end) 
      : new Date();
    const newTrialEnd = new Date(baseDate.getTime() + extensionHours * 60 * 60 * 1000);

    // trial_days counts whole days, so a few extra hours move the end time but not this total
    const newTotalDays = (Number(sub.trial_days) || TRIAL_DAYS) + Math.floor(extensionHours / 24);

    await execute(
      `UPDATE subscriptions 
       SET trial_end = ?, trial_days = ?, trial_extended = 1, status = 'trialing'
       WHERE id = ?`,
      [newTrialEnd, newTotalDays, sub.id]
    );

    // Also restore tenant status if it was expired/suspended
    await execute(
      "UPDATE tenants SET status = 'trial', trial_ends_at = ? WHERE id = ? AND status IN ('trial_expired', 'suspended', 'trial')",
      [newTrialEnd, tenantId]
    );

    // Reactivate users if they were deactivated
    await execute('UPDATE users SET is_active = 1 WHERE tenant_id = ?', [tenantId]);

    console.log(`[SuperAdmin] Extended trial for tenant ${tenantId} by ${extensionLabel} → ends ${newTrialEnd.toISOString()}`);

    res.json({
      success: true,
      message: `Trial extended by ${extensionLabel}`,
      trial_end: newTrialEnd,
      total_trial_days: newTotalDays,
    });
  } catch (error) {
    console.error('Extend trial error:', error);
    res.status(500).json({ error: 'Failed to extend trial' });
  }
});

// POST /super-admin/tenants/:id/stop-trial — immediately expire a tenant's trial
router.post('/tenants/:id/stop-trial', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;

    const [sub] = await query(
      "SELECT id, status FROM subscriptions WHERE tenant_id = ? AND (status = 'trialing' OR (status = 'active' AND trial_end IS NOT NULL AND trial_end > NOW())) ORDER BY id DESC LIMIT 1",
      [tenantId]
    );

    if (!sub) {
      return res.status(400).json({ success: false, message: 'No active trial found for this tenant' });
    }

    await execute(
      "UPDATE subscriptions SET status = 'trial_expired', trial_end = NOW() WHERE id = ?",
      [sub.id]
    );
    await execute(
      "UPDATE tenants SET status = 'trial_expired' WHERE id = ?",
      [tenantId]
    );

    console.log(`[SuperAdmin] Stopped trial for tenant ${tenantId}`);

    res.json({ success: true, message: 'Trial stopped — tenant is now in trial_expired state' });
  } catch (error) {
    console.error('Stop trial error:', error);
    res.status(500).json({ error: 'Failed to stop trial' });
  }
});

// POST /super-admin/tenants/:id/activate-plan — convert trial/expired tenant to active paid plan
router.post('/tenants/:id/activate-plan', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;
    const { plan } = req.body;

    const validPlans = ['starter', 'growth', 'professional', 'enterprise', 'self_hosted'];
    if (!plan || !validPlans.includes(plan)) {
      return res.status(400).json({ success: false, message: `Plan must be one of: ${validPlans.join(', ')}` });
    }

    // Update or create subscription
    const [existingSub] = await query(
      'SELECT id FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
      [tenantId]
    );

    const periodEnd = new Date();
    periodEnd.setFullYear(periodEnd.getFullYear() + 1); // 1 year default

    // Resolve max_users for the plan (all plans have unlimited users/drivers)
    // Look up max_users from the plans table; fall back to unlimited
    let maxUsers = 999999;
    try {
      const [planRow] = await query('SELECT max_users FROM plans WHERE slug = ? LIMIT 1', [plan]);
      if (planRow && planRow.max_users) maxUsers = planRow.max_users;
    } catch (_) {}

    if (existingSub) {
      // BUG 10 FIX: Set current_period_start and billing_cycle so the subscription
      // data is complete and any future period-end checks can work correctly.
      await execute(
        `UPDATE subscriptions 
         SET plan = ?, status = 'active', max_users = ?, billing_cycle = 'yearly',
             current_period_start = NOW(), current_period_end = ?, trial_end = NULL
         WHERE id = ?`,
        [plan, maxUsers, periodEnd, existingSub.id]
      );
    } else {
      await execute(
        `INSERT INTO subscriptions (tenant_id, plan, status, current_period_end, max_users, created_at) 
         VALUES (?, ?, 'active', ?, ?, NOW())`,
        [tenantId, plan, periodEnd, maxUsers]
      );
    }

    // Activate tenant
    await execute("UPDATE tenants SET status = 'active' WHERE id = ?", [tenantId]);
    await execute('UPDATE users SET is_active = 1 WHERE tenant_id = ?', [tenantId]);
    // Mark owner email as verified since super-admin approved this tenant
    await execute('UPDATE users SET email_verified = 1 WHERE tenant_id = ? AND is_owner = 1', [tenantId]);

    console.log(`[SuperAdmin] Activated plan '${plan}' for tenant ${tenantId}`);

    res.json({ success: true, message: `Tenant activated with ${plan} plan`, plan });
  } catch (error) {
    console.error('Activate plan error:', error);
    res.status(500).json({ error: 'Failed to activate plan' });
  }
});

// POST /super-admin/tenants/:id/send-welcome-email — Send welcome email to tenant owner
router.post('/tenants/:id/send-welcome-email', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;

    const [tenant] = await query('SELECT id, name, email, trial_ends_at, status FROM tenants WHERE id = ?', [tenantId]);
    if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found' });

    const [owner] = await query(
      'SELECT id, full_name, email FROM users WHERE tenant_id = ? AND is_owner = 1 LIMIT 1',
      [tenantId]
    );
    if (!owner) return res.status(404).json({ success: false, message: 'No owner user found for this tenant' });

    // The trial's own length and end (a resend mid-trial must not call it a "2-day" trial)
    const [trialSub] = await query(
      `SELECT trial_days, trial_end FROM subscriptions WHERE tenant_id = ? AND plan = 'trial' ORDER BY id DESC LIMIT 1`,
      [tenantId]
    );
    const storedTrialEnd = trialSub?.trial_end || tenant.trial_ends_at;
    const trialEnd = storedTrialEnd ? new Date(storedTrialEnd) : trialEndFrom(new Date());
    const trialDays = Number(trialSub?.trial_days)
      || Math.max(1, Math.ceil((trialEnd - new Date()) / (1000 * 60 * 60 * 24)));
    const frontendUrl = process.env.FRONTEND_URL || config.frontendUrl || 'https://dispatch.traseallo.com';

    // The same welcome as the signup sends (email kit, Figma 290:9)
    const [tz] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]).catch(() => []);
    const welcome = welcomeEmail({
      adminName: owner.full_name, companyName: tenant.name, email: owner.email, trialDays, trialEnd,
      dispatchUrl: `${frontendUrl}/dispatch`, timeZone: tz?.timezone || undefined,
    });
    const result = await sendEmail({
      to: owner.email,
      subject: welcome.subject,
      html: welcome.html,
      fromName: 'Traseallo',
    });

    if (result.success) {
      console.log(`[SuperAdmin] Welcome email sent to ${owner.email} for tenant ${tenantId}`);
      res.json({ success: true, message: `Welcome email sent to ${owner.email}` });
    } else {
      res.status(500).json({ success: false, message: result.error || 'Failed to send email' });
    }
  } catch (error) {
    console.error('Send welcome email error:', error);
    res.status(500).json({ success: false, message: 'Failed to send welcome email' });
  }
});

// GET /super-admin/tenants/:id/trial-status — detailed trial info for a tenant
router.get('/tenants/:id/trial-status', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;

    const [sub] = await query(
      `SELECT s.*, t.name, t.email, t.status AS tenant_status, t.trial_ends_at,
              DATEDIFF(s.trial_end, NOW()) AS days_remaining,
              DATEDIFF(NOW(), s.trial_start) AS days_used
       FROM subscriptions s
       JOIN tenants t ON t.id = s.tenant_id
       WHERE s.tenant_id = ?
       ORDER BY s.id DESC LIMIT 1`,
      [tenantId]
    );

    if (!sub) {
      return res.status(404).json({ success: false, message: 'No subscription found' });
    }

    res.json({
      success: true,
      trial: {
        subscription_id: sub.id,
        plan: sub.plan,
        status: sub.status,
        tenant_status: sub.tenant_status,
        trial_start: sub.trial_start,
        trial_end: sub.trial_end,
        trial_days: sub.trial_days,
        trial_extended: !!sub.trial_extended,
        days_remaining: sub.days_remaining,
        days_used: sub.days_used,
        is_trialing: sub.status === 'trialing',
        is_expired: sub.status === 'trial_expired',
        tenant_email: sub.email,
        tenant_name: sub.name,
      },
    });
  } catch (error) {
    console.error('Get trial status error:', error);
    res.status(500).json({ error: 'Failed to get trial status' });
  }
});

// Set max users for tenant (stored in subscriptions table)
router.post('/tenants/:id/max-users', verifySuperAdmin, async (req, res) => {
  try {
    const { max_users } = req.body;
    const tenantId = req.params.id;

    // Update existing subscription or create one
    const sub = await query('SELECT id FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1', [tenantId]);
    if (sub && sub.length > 0) {
      await execute('UPDATE subscriptions SET max_users = ? WHERE id = ?', [max_users, sub[0].id]);
    } else {
      await execute('INSERT INTO subscriptions (tenant_id, plan, status, max_users) VALUES (?, "starter", "active", ?)', [tenantId, max_users]);
    }

    res.json({ success: true, message: `Max users set to ${max_users}` });
  } catch (error) {
    console.error('Set max users error:', error);
    res.status(500).json({ error: 'Failed to set max users' });
  }
});

// POST /super-admin/tenants/:id/users — add a user to a tenant (with max_users limit enforcement)
router.post('/tenants/:id/users', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;
    const { full_name, username, email, phone, role, password } = req.body;

    if (!full_name || !username || !email || !password) {
      return res.status(400).json({ success: false, message: 'Name, username, email, and password are required' });
    }
    const pw = validatePassword(password);
    if (!pw.ok) return res.status(400).json({ success: false, message: pw.message });

    // Check tenant exists
    const [tenant] = await query('SELECT id, name FROM tenants WHERE id = ?', [tenantId]);
    if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found' });

    // Check max_users limit
    const [sub] = await query('SELECT max_users, plan FROM subscriptions WHERE tenant_id = ? AND status = "active" ORDER BY id DESC LIMIT 1', [tenantId]);
    const maxUsers = sub?.max_users || 5;
    const currentPlan = sub?.plan || 'starter';
    const [countRow] = await query(`SELECT COUNT(*) as cnt FROM users u WHERE u.tenant_id = ? AND ${seatUsersSql('u')}`, [tenantId]); // merchant logins and deactivated drivers aren't seats
    const currentUsers = countRow?.cnt || 0;

    if (currentUsers >= maxUsers) {
      return res.status(403).json({
        success: false,
        upgrade_required: true,
        limit_type: 'max_users',
        current_usage: currentUsers,
        limit: maxUsers,
        current_plan: currentPlan,
        message: `User limit reached for ${tenant.name} (${currentUsers}/${maxUsers}). The tenant needs to upgrade their plan or you need to increase max_users for this tenant.`,
        support: {
          email: 'support@traseallo.com',
          info_email: 'info@trasealla.com',
          whatsapp: '+971503920037',
        }
      });
    }

    // Check duplicate username/email
    const [dupUser] = await query('SELECT id FROM users WHERE tenant_id = ? AND (username = ? OR email = ?)', [tenantId, username, email]);
    if (dupUser) {
      return res.status(409).json({ success: false, message: 'A user with this username or email already exists in this tenant' });
    }

    const hash = await bcrypt.hash(password, 12);
    const result = await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, phone, password, role, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [tenantId, full_name, username, email, phone || null, hash, role || 'dispatcher']
    );

    const [newUser] = await query('SELECT id, full_name, username, email, role, is_active, created_at FROM users WHERE id = ?', [result.insertId]);

    res.status(201).json({
      success: true,
      data: newUser,
      message: `User ${full_name} added to ${tenant.name} (${currentUsers + 1}/${maxUsers})`,
    });
  } catch (error) {
    console.error('Super admin add user to tenant error:', error);
    res.status(500).json({ success: false, message: 'Failed to add user to tenant' });
  }
});

// Set allowed modules for tenant (stored in settings JSON)
router.post('/tenants/:id/modules', verifySuperAdmin, async (req, res) => {
  try {
    const { modules } = req.body;
    const tenantId = req.params.id;

    if (!Array.isArray(modules)) {
      return res.status(400).json({ error: 'modules must be an array' });
    }

    // Validate module IDs against known modules
    const VALID_MODULE_IDS = [
      'dashboard', 'orders', 'dispatch', 'drivers', 'clients', 'live-map',
      'shipment-tracking', 'bulk-import', 'returns', 'wallet', 'invoices',
      'cod', 'reports', 'performance', 'zones', 'pricing', 'notifications',
      'settings', 'integrations', 'barcode', 'driver-scan', 'driver-dashboard',
      'my-deliveries'
    ];
    const invalidModules = modules.filter(m => !VALID_MODULE_IDS.includes(m));
    if (invalidModules.length > 0) {
      return res.status(400).json({ error: `Invalid module IDs: ${invalidModules.join(', ')}` });
    }

    // Get current settings and merge allowed_modules into it
    const tenant = await query('SELECT settings FROM tenants WHERE id = ?', [tenantId]);
    let currentSettings = tenant?.[0]?.settings || {};
    if (typeof currentSettings === 'string') currentSettings = JSON.parse(currentSettings);
    currentSettings.allowed_modules = modules;

    await execute('UPDATE tenants SET settings = ? WHERE id = ?', [JSON.stringify(currentSettings), tenantId]);

    // Also sync modules into the tenant's roles so sidebar visibility matches
    // Admin role gets all assigned modules; dispatcher gets non-config modules;
    // driver role gets driver-specific modules only.
    const DRIVER_MODULES = ['driver-dashboard', 'my-deliveries', 'driver-scan', 'barcode'];
    const CONFIG_MODULES = ['zones', 'pricing', 'notifications', 'settings', 'integrations'];

    const adminModules  = modules; // admin sees everything enabled
    const driverModules = modules.filter(m => DRIVER_MODULES.includes(m));
    const dispatchModules = modules.filter(m => !CONFIG_MODULES.includes(m) && !DRIVER_MODULES.includes(m) || m === 'barcode');

    // Update existing roles (don't fail if roles don't exist yet)
    try {
      await execute(
        'UPDATE roles SET modules = ? WHERE tenant_id = ? AND slug = ?',
        [JSON.stringify(adminModules), tenantId, 'admin']
      );
      await execute(
        'UPDATE roles SET modules = ? WHERE tenant_id = ? AND slug = ?',
        [JSON.stringify(dispatchModules), tenantId, 'dispatcher']
      );
      await execute(
        'UPDATE roles SET modules = ? WHERE tenant_id = ? AND slug = ?',
        [JSON.stringify(driverModules), tenantId, 'driver']
      );
    } catch (roleErr) {
      console.warn('[SuperAdmin] Role module sync warning:', roleErr.message);
    }

    res.json({ success: true, message: 'Modules updated' });
  } catch (error) {
    console.error('Set modules error:', error);
    res.status(500).json({ error: 'Failed to set modules' });
  }
});

// Get available modules list — IDs MUST match Layout.jsx moduleKey values
router.get('/modules', verifySuperAdmin, (req, res) => {
  const modules = [
    { id: 'dashboard',           name: 'Dashboard',           nameAr: 'لوحة التحكم',       category: 'Core' },
    { id: 'orders',              name: 'Orders',              nameAr: 'الطلبات',            category: 'Operations' },
    { id: 'dispatch',            name: 'Dispatch',            nameAr: 'الإرسال',            category: 'Operations' },
    { id: 'drivers',             name: 'Drivers',             nameAr: 'السائقين',           category: 'Operations' },
    { id: 'clients',             name: 'Clients',             nameAr: 'العملاء',            category: 'Operations' },
    { id: 'live-map',            name: 'Live Map',            nameAr: 'الخريطة الحية',      category: 'Operations' },
    { id: 'shipment-tracking',   name: 'Shipment Tracking',   nameAr: 'تتبع الشحنات',       category: 'Operations' },
    { id: 'bulk-import',         name: 'Bulk Import',         nameAr: 'الاستيراد الجماعي',  category: 'Operations' },
    { id: 'returns',             name: 'Returns',             nameAr: 'المرتجعات',          category: 'Operations' },
    { id: 'wallet',              name: 'Wallet',              nameAr: 'المحفظة',            category: 'Finance' },
    { id: 'invoices',            name: 'Invoices',            nameAr: 'الفواتير',           category: 'Finance' },
    { id: 'cod',                 name: 'COD Reconciliation',  nameAr: 'تسوية الدفع عند الاستلام', category: 'Finance' },
    { id: 'reports',             name: 'Reports',             nameAr: 'التقارير',           category: 'Analytics' },
    { id: 'performance',         name: 'Performance',         nameAr: 'الأداء',             category: 'Analytics' },
    { id: 'zones',               name: 'Zones',               nameAr: 'المناطق',            category: 'Configuration' },
    { id: 'pricing',             name: 'Pricing',             nameAr: 'التسعير',            category: 'Configuration' },
    { id: 'notifications',       name: 'Notifications',       nameAr: 'الإشعارات',          category: 'Communication' },
    { id: 'settings',            name: 'Settings',            nameAr: 'الإعدادات',          category: 'Configuration' },
    { id: 'integrations',        name: 'API Keys',            nameAr: 'مفاتيح API',         category: 'Configuration' },
    { id: 'barcode',             name: 'Barcodes',            nameAr: 'الباركود',           category: 'Operations' },
    { id: 'driver-scan',         name: 'Driver Scan',         nameAr: 'مسح السائق',         category: 'Operations' },
    { id: 'driver-dashboard',    name: 'Driver Dashboard',    nameAr: 'لوحة تحكم السائق',   category: 'Operations' },
    { id: 'my-deliveries',       name: 'My Deliveries',       nameAr: 'توصيلاتي',           category: 'Operations' },
  ];

  res.json(modules);
});

// Get tenant usage stats
router.get('/tenants/:id/usage', verifySuperAdmin, async (req, res) => {
  try {
    const tenantId = req.params.id;

    const stats = await query(`
      SELECT 
        (SELECT COUNT(*) FROM orders WHERE tenant_id = ?) as orders,
        (SELECT COUNT(*) FROM orders WHERE tenant_id = ? AND status = 'delivered') as delivered_orders,
        (SELECT COUNT(*) FROM drivers WHERE tenant_id = ?) as drivers,
        (SELECT COUNT(*) FROM clients WHERE tenant_id = ?) as clients,
        (SELECT COUNT(*) FROM zones WHERE tenant_id = ?) as zones,
        (SELECT COUNT(*) FROM users WHERE tenant_id = ?) as users
    `, [tenantId, tenantId, tenantId, tenantId, tenantId, tenantId]);

    res.json(stats[0] || {});
  } catch (error) {
    console.error('Get usage error:', error);
    res.status(500).json({ error: 'Failed to fetch usage stats' });
  }
});

// Login as tenant admin (impersonation)
router.post('/tenants/:id/impersonate', verifySuperAdmin, async (req, res) => {
  try {
    const admins = await query(
      "SELECT * FROM users WHERE tenant_id = ? AND role = 'admin' AND is_active = 1 LIMIT 1",
      [req.params.id]
    );

    if (!admins || admins.length === 0) {
      return res.status(404).json({ error: 'No active admin found for this tenant' });
    }

    const admin = admins[0];

    const token = jwt.sign(
      { 
        id: admin.id, 
        username: admin.username, 
        tenant_id: admin.tenant_id,
        role: admin.role,
        impersonated_by: req.superAdmin.id
      },
      config.jwt.secret,
      { expiresIn: '2h' }
    );

    // The dashboard reads the auth_token cookie before the Authorization header, so set it too: otherwise a browser
    // already signed in to another company would open that company instead (super admin console, SA-D10)
    res.cookie('auth_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 2 * 60 * 60 * 1000,
    });

    res.json({
      token,
      user: {
        id: admin.id,
        username: admin.username,
        email: admin.email,
        full_name: admin.full_name,
        role: admin.role,
        tenant_id: admin.tenant_id
      }
    });

    // Audit log the impersonation
    try {
      await execute(
        `INSERT INTO sa_audit_logs (admin_id, admin_name, action, entity_type, entity_id, details, ip_address, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.superAdmin?.id || null,
          req.superAdmin?.full_name || 'Unknown',
          'impersonate_tenant',
          'tenant',
          req.params.id,
          JSON.stringify({
            tenant_id: admin.tenant_id,
            impersonated_user: admin.username,
            impersonated_user_id: admin.id,
            reason: req.body?.reason || 'No reason provided'
          }),
          req.ip || req.connection?.remoteAddress,
          (req.headers['user-agent'] || '').substring(0, 500)
        ]
      );
    } catch (_) { /* audit table may not exist */ }
  } catch (error) {
    console.error('Impersonate error:', error);
    res.status(500).json({ error: 'Failed to impersonate' });
  }
});

// ══════════════════════════════════════════════════════════════
//  CREATE TENANT
// ══════════════════════════════════════════════════════════════
router.post('/tenants', verifySuperAdmin, async (req, res) => {
  try {
    const { name, slug, email, phone, city, country, industry, max_users = 999999, plan: tenantPlan = 'starter', status = 'active' } = req.body;

    if (!name || !email) {
      return res.status(400).json({ error: 'Name and email are required' });
    }

    const tenantSlug = slug || name.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-');

    // Check slug uniqueness
    const existing = await query('SELECT id FROM tenants WHERE slug = ?', [tenantSlug]);
    if (existing && existing.length > 0) {
      return res.status(409).json({ error: 'A tenant with this slug already exists' });
    }

    const trialEnds = new Date();
    trialEnds.setDate(trialEnds.getDate() + 30);

    const result = await execute(
      `INSERT INTO tenants (name, slug, subdomain, email, phone, city, country, industry, status, trial_ends_at, settings)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, tenantSlug, tenantSlug, email, phone || null, city || null, country || null, industry || null, status, trialEnds.toISOString().slice(0, 19).replace('T', ' '), JSON.stringify({})]
    );

    const tenantId = result.insertId;

    // Create default admin user for the tenant (unique username/email per tenant).
    // Random initial password (was a shared 'Admin@123' anyone could guess).
    const adminUsername = `admin_${tenantSlug}`;
    const adminPassword = generateTempPassword();
    const adminHash = await bcrypt.hash(adminPassword, 12);
    await execute(
      `INSERT INTO users (tenant_id, full_name, username, email, password, role, is_active, is_owner) VALUES (?, ?, ?, ?, ?, 'admin', TRUE, TRUE)`,
      [tenantId, `${name} Admin`, adminUsername, email, adminHash]
    );

    // Create a subscription
    // BUG 20 FIX: Use requested plan (default starter), features: {} so plan-gate
    // uses the plan's feature set rather than granting self_hosted-level access.
    const validTenantPlans = ['starter', 'professional', 'enterprise', 'self_hosted'];
    const safePlan = validTenantPlans.includes(tenantPlan) ? tenantPlan : 'starter';
    await execute(
      `INSERT INTO subscriptions (tenant_id, plan, status, max_users, billing_cycle, current_period_start, current_period_end, features) VALUES (?, ?, 'active', ?, 'yearly', NOW(), DATE_ADD(NOW(), INTERVAL 1 YEAR), ?)`,
      [tenantId, safePlan, max_users, JSON.stringify({})]
    );

    const newTenant = await query('SELECT * FROM tenants WHERE id = ?', [tenantId]);

    // Send welcome email to the tenant admin (fire-and-forget)
    if (email) {
      try {
        const loginUrl = config.frontendUrl + '/login';
        const bodyHtml = `
          <p>Hi <strong>${name} Admin</strong>,</p>
          <p>Your tenant <strong>${name}</strong> is ready on <strong>Traseallo</strong>. Sign in and start running your deliveries.</p>
          <table cellpadding="0" cellspacing="0" style="margin:16px 0 20px;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;width:100%;">
            <tr style="background:#f8fafc;">
              <td style="padding:10px 16px;font-weight:600;color:#475569;font-size:13px;border-bottom:1px solid #e2e8f0;">Tenant</td>
              <td style="padding:10px 16px;color:#111827;font-size:14px;border-bottom:1px solid #e2e8f0;">${name}</td>
            </tr>
            <tr>
              <td style="padding:10px 16px;font-weight:600;color:#475569;font-size:13px;border-bottom:1px solid #e2e8f0;">Username</td>
              <td style="padding:10px 16px;color:#111827;font-size:14px;font-family:'Courier New',monospace;border-bottom:1px solid #e2e8f0;">${adminUsername}</td>
            </tr>
            <tr style="background:#f8fafc;">
              <td style="padding:10px 16px;font-weight:600;color:#475569;font-size:13px;border-bottom:1px solid #e2e8f0;">Password</td>
              <td style="padding:10px 16px;color:#111827;font-size:14px;font-family:'Courier New',monospace;border-bottom:1px solid #e2e8f0;">${adminPassword}</td>
            </tr>
            <tr>
              <td style="padding:10px 16px;font-weight:600;color:#475569;font-size:13px;">Plan</td>
              <td style="padding:10px 16px;color:#111827;font-size:14px;">${ { starter: 'Starter', professional: 'Growth', enterprise: 'Enterprise', self_hosted: 'Self-Hosted' }[safePlan] || safePlan }</td>
            </tr>
          </table>
          <p style="color:#ef4444;font-size:13px;">Please change your password after your first login for security.</p>
        `;
        sendNotificationEmail({
          to: email,
          subject: `Welcome to Traseallo: ${name} is ready`,
          title: 'Welcome to Traseallo',
          body: bodyHtml,
          ctaText: 'Sign in',
          ctaUrl: loginUrl,
          tenantId: tenantId,
          brand: 'traseallo', // Traseallo's own welcome: Traseallo's look and name
          sender: 'support', // Traseallo's own welcome: replies go to support, not to the new company
        }).catch(err => console.error('Tenant welcome email failed:', err.message));
      } catch (emailErr) {
        console.error('Tenant welcome email setup error:', emailErr.message);
      }
    }

    // The initial password is only delivered by email (the owner can also use "Forgot password"),
    // so it isn't echoed back here where it would end up in network logs.
    res.status(201).json({ tenant: newTenant[0] });
  } catch (error) {
    console.error('Create tenant error:', error);
    res.status(500).json({ error: 'Failed to create tenant' });
  }
});

// Tenant purge steps, child tables first. `needs` lists the table.column pairs a statement filters on;
// a step is skipped (and reported) when this database lacks one of them. This is checked up front,
// never by swallowing errors, so any real failure aborts the whole transaction.
const TENANT_DELETE_STEPS = [
  { needs: ['ticket_replies.ticket_id', 'support_tickets.tenant_id'], sql: 'DELETE FROM ticket_replies WHERE ticket_id IN (SELECT id FROM support_tickets WHERE tenant_id = ?)' },
  { needs: ['support_tickets.tenant_id'], sql: 'DELETE FROM support_tickets WHERE tenant_id = ?' },
  { needs: ['invoice_items.invoice_id', 'invoices.tenant_id'], sql: 'DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE tenant_id = ?)' },
  { needs: ['invoices.tenant_id'], sql: 'DELETE FROM invoices WHERE tenant_id = ?' },
  { needs: ['recurring_invoices.tenant_id'], sql: 'DELETE FROM recurring_invoices WHERE tenant_id = ?' },
  { needs: ['packages.order_id', 'orders.tenant_id'], sql: 'DELETE FROM packages WHERE order_id IN (SELECT id FROM orders WHERE tenant_id = ?)' },
  // order_status_logs has no tenant_id column; its rows hang off the order
  { needs: ['order_status_logs.order_id', 'orders.tenant_id'], sql: 'DELETE FROM order_status_logs WHERE order_id IN (SELECT id FROM orders WHERE tenant_id = ?)' },
  { needs: ['orders.tenant_id'], sql: 'DELETE FROM orders WHERE tenant_id = ?' },
  { needs: ['drivers.tenant_id'], sql: 'DELETE FROM drivers WHERE tenant_id = ?' },
  // FK client_id -> clients(id) has no ON DELETE action, so these rows would block the clients delete
  { needs: ['client_saved_addresses.client_id', 'clients.tenant_id'], sql: 'DELETE FROM client_saved_addresses WHERE client_id IN (SELECT id FROM clients WHERE tenant_id = ?)' },
  { needs: ['clients.tenant_id'], sql: 'DELETE FROM clients WHERE tenant_id = ?' },
  { needs: ['zones.tenant_id'], sql: 'DELETE FROM zones WHERE tenant_id = ?' },
  { needs: ['pricing_rules.tenant_id'], sql: 'DELETE FROM pricing_rules WHERE tenant_id = ?' },
  { needs: ['roles.tenant_id'], sql: 'DELETE FROM roles WHERE tenant_id = ?' },
  { needs: ['notifications.tenant_id'], sql: 'DELETE FROM notifications WHERE tenant_id = ?' },
  { needs: ['audit_logs.tenant_id'], sql: 'DELETE FROM audit_logs WHERE tenant_id = ?' },
  { needs: ['tenant_branding.tenant_id'], sql: 'DELETE FROM tenant_branding WHERE tenant_id = ?' },
  { needs: ['pregenerated_tokens.tenant_id'], sql: 'DELETE FROM pregenerated_tokens WHERE tenant_id = ?' },
  { needs: ['api_keys.tenant_id'], sql: 'DELETE FROM api_keys WHERE tenant_id = ?' },
  { needs: ['platform_invoices.tenant_id'], sql: 'DELETE FROM platform_invoices WHERE tenant_id = ?' },
  { needs: ['wallet_transactions.wallet_id', 'wallets.tenant_id'], sql: 'DELETE FROM wallet_transactions WHERE wallet_id IN (SELECT id FROM wallets WHERE tenant_id = ?)' },
  { needs: ['wallets.tenant_id'], sql: 'DELETE FROM wallets WHERE tenant_id = ?' },
  { needs: ['payment_links.tenant_id'], sql: 'DELETE FROM payment_links WHERE tenant_id = ?' },
  { needs: ['users.tenant_id'], sql: 'DELETE FROM users WHERE tenant_id = ?' },
  { needs: ['subscriptions.tenant_id'], sql: 'DELETE FROM subscriptions WHERE tenant_id = ?' },
];

// DELETE tenant — manual and deliberate only (tenant data is never deleted automatically).
// Body: { confirm_name } must equal the tenant's current name. All deletes run in one transaction,
// so any failure rolls back and leaves the tenant fully intact instead of half-purged.
router.delete('/tenants/:id', verifySuperAdmin, async (req, res) => {
  // verifySuperAdmin also admits 'support' platform users; only the super_admin role may delete a tenant
  if (req.superAdmin?.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only a platform user with the super_admin role can delete tenants. Nothing was deleted.' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // Lock the tenant row so the name check and the purge see the same tenant
    const [rows] = await conn.query('SELECT id, name, status, settings FROM tenants WHERE id = ? FOR UPDATE', [req.params.id]);
    const tenant = rows[0];
    const reject = async (status, error) => {
      await conn.rollback();
      return res.status(status).json({ error });
    };
    if (!tenant) return reject(404, 'Tenant not found');

    // Prevent deleting the platform owner
    if (tenant.settings) {
      const settings = typeof tenant.settings === 'string' ? JSON.parse(tenant.settings) : tenant.settings;
      if (settings.isPlatformOwner) {
        return reject(403, 'Cannot delete the platform owner tenant');
      }
    }

    // sanitizeBody (index.js) runs every body string through xss() + trim(), so a correctly typed name
    // arrives as sanitize(name); accept that as well as the trimmed name itself.
    const confirmName = typeof req.body?.confirm_name === 'string' ? req.body.confirm_name.trim() : '';
    const currentName = String(tenant.name ?? '').trim();
    if (!confirmName) {
      return reject(400, 'confirm_name is required: type the tenant name exactly to confirm deletion. Nothing was deleted.');
    }
    if (!currentName || (confirmName !== currentName && confirmName !== sanitize(currentName))) {
      return reject(400, 'confirm_name does not match the tenant name. Nothing was deleted.');
    }

    const tenantId = tenant.id;
    const [columnRows] = await conn.query(
      "SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()"
    );
    const existingColumns = new Set(columnRows.map(r => r.col));

    // Deleting the rows does not cancel anything in Stripe; keep the ids in the audit trail so a
    // subscription that is still live can be found and cancelled there.
    let stripeRefs = [];
    if (['subscriptions.tenant_id', 'subscriptions.status', 'subscriptions.stripe_customer_id', 'subscriptions.stripe_subscription_id'].every(c => existingColumns.has(c))) {
      [stripeRefs] = await conn.query(
        `SELECT id, status, stripe_customer_id, stripe_subscription_id FROM subscriptions
         WHERE tenant_id = ? AND (stripe_customer_id IS NOT NULL OR stripe_subscription_id IS NOT NULL)`,
        [tenantId]
      );
    }

    const deleted = {};
    const skipped = [];
    for (const step of TENANT_DELETE_STEPS) {
      const table = step.needs[0].split('.')[0];
      if (!step.needs.every(c => existingColumns.has(c))) {
        skipped.push(table);
        continue;
      }
      const [result] = await conn.query(step.sql, [tenantId]);
      if (result.affectedRows) deleted[table] = (deleted[table] || 0) + result.affectedRows;
    }
    const [tenantResult] = await conn.query('DELETE FROM tenants WHERE id = ?', [tenantId]);
    if (tenantResult.affectedRows !== 1) throw new Error(`Expected to delete 1 tenant row, deleted ${tenantResult.affectedRows}`);

    await conn.commit();

    const auditDetails = {
      name: tenant.name,
      status: tenant.status,
      deleted_by: req.superAdmin?.username || null,
      rows_deleted: deleted,
      skipped_tables: skipped,
      stripe: stripeRefs.map(s => ({ ...s })),
    };
    // Plain log line too, so the pm2 logs keep a record even if the sa_audit_logs insert fails
    console.log(`[SuperAdmin] Tenant ${tenantId} deleted by super admin ${req.superAdmin?.id}:`, JSON.stringify(auditDetails));
    await logAudit(req, 'tenant_delete', 'tenant', tenantId, auditDetails);
    res.json({ success: true, message: 'Tenant deleted' });
  } catch (error) {
    console.error('Delete tenant error:', error);
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackError) {
        // A connection that can't roll back is dropped; MySQL rolls back the open transaction on disconnect
        console.error('Delete tenant rollback error:', rollbackError);
        conn.destroy();
        conn = null;
      }
    }
    if (!res.headersSent) {
      // Re-read the tenant row so the reply says what actually happened (e.g. a connection lost during COMMIT)
      let stillExists = null;
      try {
        stillExists = (await query('SELECT id FROM tenants WHERE id = ?', [req.params.id])).length > 0;
      } catch (checkError) {
        console.error('Delete tenant re-check error:', checkError);
      }
      const message = stillExists === true
        ? 'Failed to delete tenant. Nothing was deleted: the transaction was rolled back and the tenant is still there.'
        : stillExists === false
          ? 'The delete reported an error, but the tenant no longer exists. Refresh the tenant list to check.'
          : 'Failed to delete tenant. The transaction was rolled back; refresh the page to verify.';
      res.status(500).json({ error: message, code: error.code });
    }
  } finally {
    conn?.release();
  }
});

// ══════════════════════════════════════════════════════════════
//  PLATFORM ANALYTICS
// ══════════════════════════════════════════════════════════════
router.get('/analytics', verifySuperAdmin, async (req, res) => {
  try {
    // Overall platform stats
    const tenantStats = await query(`
      SELECT 
        COUNT(*) as total_tenants,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active,
        SUM(CASE WHEN status = 'trial' THEN 1 ELSE 0 END) as trial,
        SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended
      FROM tenants
    `);

    const userStats = await query(`
      SELECT 
        COUNT(*) as total_users,
        SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) as active_users,
        SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) as admins,
        SUM(CASE WHEN role = 'driver' THEN 1 ELSE 0 END) as drivers,
        SUM(CASE WHEN role = 'dispatcher' THEN 1 ELSE 0 END) as dispatchers
      FROM users
    `);

    const orderStats = await query(`
      SELECT 
        COUNT(*) as total_orders,
        SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) as delivered,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
        SUM(CASE WHEN status IN ('pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery') THEN 1 ELSE 0 END) as in_progress,
        COALESCE(SUM(total_amount), 0) as total_revenue,
        COALESCE(AVG(total_amount), 0) as avg_order_value
      FROM orders
    `);

    // Orders by month (last 6 months)
    const ordersByMonth = await query(`
      SELECT 
        DATE_FORMAT(created_at, '%Y-%m') as month,
        COUNT(*) as orders,
        COALESCE(SUM(total_amount), 0) as revenue
      FROM orders
      WHERE created_at >= DATE_SUB(NOW(), INTERVAL 6 MONTH)
      GROUP BY DATE_FORMAT(created_at, '%Y-%m')
      ORDER BY month ASC
    `);

    // Top tenants by orders
    const topTenants = await query(`
      SELECT t.id, t.name, t.status, COUNT(o.id) as order_count,
        COALESCE(SUM(o.total_amount), 0) as revenue,
        (SELECT COUNT(*) FROM users WHERE tenant_id = t.id AND is_active = 1) as users
      FROM tenants t
      LEFT JOIN orders o ON o.tenant_id = t.id
      GROUP BY t.id
      ORDER BY order_count DESC
      LIMIT 10
    `);

    // Recent signups (last 30 days)
    const recentSignups = await query(`
      SELECT DATE(created_at) as date, COUNT(*) as count
      FROM tenants
      WHERE created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
      GROUP BY DATE(created_at)
      ORDER BY date ASC
    `);

    // Active sessions (users who logged in last 24h)
    const activeSessions = await query(`
      SELECT COUNT(*) as count FROM users WHERE last_login_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
    `);

    res.json({
      tenants: tenantStats[0] || {},
      users: userStats[0] || {},
      orders: orderStats[0] || {},
      ordersByMonth: ordersByMonth || [],
      topTenants: topTenants || [],
      recentSignups: recentSignups || [],
      activeSessions: activeSessions[0]?.count || 0
    });
  } catch (error) {
    console.error('Analytics error:', error);
    res.status(500).json({ error: 'Failed to fetch analytics' });
  }
});

// ══════════════════════════════════════════════════════════════
//  PLATFORM SETTINGS
// ══════════════════════════════════════════════════════════════
router.get('/settings', verifySuperAdmin, async (req, res) => {
  try {
    // Check if platform_settings table exists, create if not
    await execute(`
      CREATE TABLE IF NOT EXISTS platform_settings (
        id INT AUTO_INCREMENT PRIMARY KEY,
        setting_key VARCHAR(100) NOT NULL UNIQUE,
        setting_value TEXT,
        category VARCHAR(50) DEFAULT 'general',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    const settings = await query('SELECT * FROM platform_settings ORDER BY category, setting_key');

    // Return settings grouped by category, with defaults
    const defaults = {
      platform_name: 'Trasealla Solutions',
      platform_email: 'info@traseallo.com',
      support_email: 'support@traseallo.com',
      default_currency: 'AED',
      default_language: 'en',
      max_tenants: '100',
      trial_days: String(TRIAL_DAYS),
      maintenance_mode: 'false',
      allow_registration: 'true',
      smtp_host: '',
      smtp_port: '587',
      smtp_user: '',
      smtp_from: 'noreply@traseallo.com',
    };

    const result = { ...defaults };
    for (const s of settings) {
      result[s.setting_key] = s.setting_value;
    }
    // Trial length is fixed in code (lib/trial-config.js) to match the "3-day free
    // trial" copy across the site; any stored value is ignored
    result.trial_days = String(TRIAL_DAYS);

    res.json(result);
  } catch (error) {
    console.error('Get settings error:', error);
    res.status(500).json({ error: 'Failed to fetch settings' });
  }
});

router.put('/settings', verifySuperAdmin, async (req, res) => {
  try {
    const updates = req.body;

    // Ensure table exists
    await execute(`
      CREATE TABLE IF NOT EXISTS platform_settings (
        id INT AUTO_INCREMENT PRIMARY KEY,
        setting_key VARCHAR(100) NOT NULL UNIQUE,
        setting_value TEXT,
        category VARCHAR(50) DEFAULT 'general',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    for (const [key, value] of Object.entries(updates)) {
      if (key === 'trial_days') continue; // fixed in code, see GET above
      await execute(
        `INSERT INTO platform_settings (setting_key, setting_value) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [key, String(value)]
      );
    }

    res.json({ success: true, message: 'Settings updated' });
  } catch (error) {
    console.error('Update settings error:', error);
    res.status(500).json({ error: 'Failed to update settings' });
  }
});

// ══════════════════════════════════════════════════════════════
//  PLATFORM USERS (Super Admin accounts)
// ══════════════════════════════════════════════════════════════
router.get('/platform-users', verifySuperAdmin, async (req, res) => {
  try {
    const users = await query(
      'SELECT id, username, email, full_name, role, is_active, last_login, created_at FROM super_admins ORDER BY created_at DESC'
    );
    res.json(users || []);
  } catch (error) {
    console.error('Get platform users error:', error);
    res.status(500).json({ error: 'Failed to fetch platform users' });
  }
});

router.post('/platform-users', verifySuperAdmin, async (req, res) => {
  try {
    const { username, email, password, full_name, role = 'support' } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({ error: 'Username, email and password are required' });
    }
    const pw = validatePassword(password);
    if (!pw.ok) return res.status(400).json({ error: pw.message });

    const hash = await bcrypt.hash(password, 12);
    const result = await execute(
      'INSERT INTO super_admins (username, email, password, full_name, role, is_active) VALUES (?, ?, ?, ?, ?, TRUE)',
      [username, email, hash, full_name || username, role]
    );

    res.status(201).json({ id: result.insertId, username, email, full_name, role });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Username or email already exists' });
    }
    console.error('Create platform user error:', error);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

router.put('/platform-users/:id', verifySuperAdmin, async (req, res) => {
  try {
    const { full_name, email, role, is_active, password } = req.body;

    if (password) {
      const pw = validatePassword(password);
      if (!pw.ok) return res.status(400).json({ error: pw.message });
      const hash = await bcrypt.hash(password, 12);
      await execute(
        'UPDATE super_admins SET full_name = COALESCE(?, full_name), email = COALESCE(?, email), role = COALESCE(?, role), is_active = COALESCE(?, is_active), password = ? WHERE id = ?',
        [full_name, email, role, is_active, hash, req.params.id]
      );
    } else {
      await execute(
        'UPDATE super_admins SET full_name = COALESCE(?, full_name), email = COALESCE(?, email), role = COALESCE(?, role), is_active = COALESCE(?, is_active) WHERE id = ?',
        [full_name, email, role, is_active, req.params.id]
      );
    }

    const updated = await query('SELECT id, username, email, full_name, role, is_active FROM super_admins WHERE id = ?', [req.params.id]);
    res.json(updated[0]);
  } catch (error) {
    console.error('Update platform user error:', error);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

router.delete('/platform-users/:id', verifySuperAdmin, async (req, res) => {
  try {
    // Prevent self-deletion
    if (parseInt(req.params.id) === req.superAdmin.id) {
      return res.status(400).json({ error: 'Cannot delete your own account' });
    }

    await execute('DELETE FROM super_admins WHERE id = ?', [req.params.id]);
    res.json({ success: true, message: 'User deleted' });
  } catch (error) {
    console.error('Delete platform user error:', error);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// ══════════════════════════════════════════════════════════════
//  ACTIVITY LOG
// ══════════════════════════════════════════════════════════════
router.get('/activity-log', verifySuperAdmin, async (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    // Try fetching from audit_logs if it exists
    let logs = [];
    try {
      logs = await query(
        `SELECT al.*, u.full_name as user_name, t.name as tenant_name
         FROM audit_logs al
         LEFT JOIN users u ON al.user_id = u.id
         LEFT JOIN tenants t ON al.tenant_id = t.id
         ORDER BY al.created_at DESC
         LIMIT ? OFFSET ?`,
        [parseInt(limit), offset]
      );
    } catch (e) {
      // audit_logs table may not exist, return empty
    }

    res.json(logs || []);
  } catch (error) {
    console.error('Activity log error:', error);
    res.status(500).json({ error: 'Failed to fetch activity log' });
  }
});

// ═══════════════════════════════════════════════════════════
// SUPER ADMIN — BARCODE / PRE-GENERATED TOKEN MANAGEMENT
// ═══════════════════════════════════════════════════════════

// GET /api/super-admin/barcodes/overview — aggregated stats across all tenants
router.get('/barcodes/overview', verifySuperAdmin, async (req, res) => {
  try {
    const rows = await query(
      `SELECT
         t.id as tenant_id, t.name as tenant_name, t.slug,
         COUNT(pt.id) as total_tokens,
         SUM(pt.is_used = 0 AND (pt.expires_at IS NULL OR pt.expires_at > NOW())) as available,
         SUM(pt.is_used = 1) as used,
         SUM(pt.is_used = 0 AND pt.expires_at IS NOT NULL AND pt.expires_at <= NOW()) as expired
       FROM tenants t
       LEFT JOIN pregenerated_tokens pt ON t.id = pt.tenant_id
       GROUP BY t.id
       ORDER BY total_tokens DESC`
    );
    const totals = rows.reduce((acc, r) => ({
      total: acc.total + (Number(r.total_tokens) || 0),
      available: acc.available + (Number(r.available) || 0),
      used: acc.used + (Number(r.used) || 0),
      expired: acc.expired + (Number(r.expired) || 0),
    }), { total: 0, available: 0, used: 0, expired: 0 });
    res.json({ success: true, data: { tenants: rows, totals } });
  } catch (err) {
    console.error('[SuperAdmin] Barcodes overview error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch barcode overview' });
  }
});

// GET /api/super-admin/barcodes/tenant/:tenantId — list tokens for a specific tenant
router.get('/barcodes/tenant/:tenantId', verifySuperAdmin, async (req, res) => {
  try {
    const { tenantId } = req.params;
    const { used, batch_name, page = 1, limit = 100 } = req.query;
    const pg  = Math.max(1, parseInt(page) || 1);
    const lim = Math.min(Math.max(1, parseInt(limit) || 100), 500);
    const offset = (pg - 1) * lim;

    let where = 'WHERE pt.tenant_id = ?';
    const params = [tenantId];

    if (used === 'false' || used === '0') {
      where += ' AND pt.is_used = 0 AND (pt.expires_at IS NULL OR pt.expires_at > NOW())';
    } else if (used === 'true' || used === '1') {
      where += ' AND pt.is_used = 1';
    }
    if (batch_name) {
      where += ' AND pt.batch_name = ?';
      params.push(batch_name);
    }

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM pregenerated_tokens pt ${where}`, params
    );
    const tokens = await query(
      `SELECT pt.*,
              o.order_number, o.recipient_name, o.status as order_status,
              DATEDIFF(pt.expires_at, NOW()) as days_remaining
       FROM pregenerated_tokens pt
       LEFT JOIN orders o ON pt.order_id = o.id
       ${where} ORDER BY pt.created_at DESC LIMIT ${lim} OFFSET ${offset}`,
      params
    );

    // also fetch tenant name
    const [tenant] = await query('SELECT name FROM tenants WHERE id = ?', [tenantId]);

    // A limited super admin never sees orders (lib/super-admin-scope.js): a used label shows that it was used, not on what.
    // Its token is gone too: once used it is the order's tracking token, and the public tracking page opens with it.
    const rows = req.saScope?.limited
      ? tokens.map(({ order_id, order_number, recipient_name, order_status, ...t }) => (
        Number(t.is_used) ? { ...t, tracking_token: null, barcode_value: null } : t))
      : tokens;
    res.json({ success: true, data: rows, tenant_name: tenant?.name || 'Unknown', pagination: { total, page: pg, limit: lim } });
  } catch (err) {
    console.error('[SuperAdmin] Tenant barcodes error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch tenant barcodes' });
  }
});

// POST /api/super-admin/barcodes/tenant/:tenantId/generate — generate tokens for a tenant
router.post('/barcodes/tenant/:tenantId/generate', verifySuperAdmin, async (req, res) => {
  try {
    const { tenantId } = req.params;
    const { count = 10, batch_name = '' } = req.body;
    const n = Math.min(Math.max(1, parseInt(count) || 10), 200);

    // Verify tenant exists
    const [tenant] = await query('SELECT id, name FROM tenants WHERE id = ?', [tenantId]);
    if (!tenant) return res.status(404).json({ success: false, error: 'Tenant not found' });

    const { default: crypto } = await import('crypto');
    const genToken = () => 'TRS-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const tokens = [];
    for (let i = 0; i < n; i++) {
      let token, inserted = false, attempts = 0;
      while (!inserted && attempts < 5) {
        token = genToken();
        try {
          const result = await execute(
            `INSERT INTO pregenerated_tokens (tenant_id, tracking_token, barcode_value, batch_name, expires_at)
             VALUES (?, ?, ?, ?, ?)`,
            [tenantId, token, token, batch_name || null, expiresAt]
          );
          tokens.push({ id: result.insertId, tracking_token: token, barcode_value: token });
          inserted = true;
        } catch (e) {
          if (e.code === 'ER_DUP_ENTRY') { attempts++; continue; }
          throw e;
        }
      }
    }

    res.json({ success: true, message: `Generated ${tokens.length} tokens for ${tenant.name}`, data: tokens });
  } catch (err) {
    console.error('[SuperAdmin] Generate barcodes error:', err);
    res.status(500).json({ success: false, error: 'Failed to generate tokens' });
  }
});

// DELETE /api/super-admin/barcodes/:id — delete unused token
router.delete('/barcodes/:id', verifySuperAdmin, async (req, res) => {
  try {
    const [token] = await query('SELECT id, tenant_id, is_used FROM pregenerated_tokens WHERE id = ?', [req.params.id]);
    // A limited super admin only deletes labels of their own companies (lib/super-admin-scope.js)
    if (!token || !inScope(req.saScope, token.tenant_id)) return res.status(404).json({ success: false, error: 'Token not found' });
    if (token.is_used) return res.status(400).json({ success: false, error: 'Cannot delete used token' });
    await execute('DELETE FROM pregenerated_tokens WHERE id = ?', [req.params.id]);
    res.json({ success: true, message: 'Token deleted' });
  } catch (err) {
    console.error('[SuperAdmin] Delete barcode error:', err);
    res.status(500).json({ success: false, error: 'Failed to delete token' });
  }
});

// ═══════════════════════════════════════════════════════════════
//  DRIVER APPLICATIONS
// ═══════════════════════════════════════════════════════════════

// GET /api/super-admin/driver-applications — list applications with filters + pagination
router.get('/driver-applications', verifySuperAdmin, async (req, res) => {
  try {
    const { status = 'all', search = '', page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const conditions = [];
    const params = [];

    if (status !== 'all') {
      conditions.push('da.status = ?');
      params.push(status);
    }
    if (search.trim()) {
      conditions.push('(da.full_name LIKE ? OR da.email LIKE ? OR da.phone LIKE ? OR da.preferred_company LIKE ?)');
      const s = `%${search.trim()}%`;
      params.push(s, s, s, s);
    }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

    const [{ total }] = await query(
      `SELECT COUNT(*) AS total FROM driver_applications da ${where}`,
      params
    );

    const rows = await query(
      `SELECT da.id, da.full_name, da.email, da.phone, da.vehicle_type,
              da.preferred_company, da.status, da.created_at, da.updated_at,
              da.assigned_tenant_id, t.name AS assigned_tenant_name
         FROM driver_applications da
         LEFT JOIN tenants t ON t.id = da.assigned_tenant_id
         ${where}
         ORDER BY da.created_at DESC
         LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );

    res.json({ success: true, data: rows, total, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    console.error('[SuperAdmin] driver-applications list error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch driver applications' });
  }
});

// GET /api/super-admin/driver-applications/:id — single application
router.get('/driver-applications/:id', verifySuperAdmin, async (req, res) => {
  try {
    const [row] = await query(
      `SELECT da.id, da.full_name, da.email, da.phone, da.vehicle_type, da.preferred_company,
              da.notes, da.status, da.reviewed_by, da.assigned_tenant_id,
              da.created_at, da.updated_at, t.name AS assigned_tenant_name
         FROM driver_applications da
         LEFT JOIN tenants t ON t.id = da.assigned_tenant_id
         WHERE da.id = ?`,
      [req.params.id]
    );
    if (!row) return res.status(404).json({ success: false, error: 'Application not found' });
    res.json({ success: true, data: row });
  } catch (err) {
    console.error('[SuperAdmin] driver-application detail error:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch application' });
  }
});

// PUT /api/super-admin/driver-applications/:id — approve / reject / assign tenant
router.put('/driver-applications/:id', verifySuperAdmin, async (req, res) => {
  try {
    const { status, assigned_tenant_id } = req.body;
    const allowed = ['pending', 'approved', 'rejected'];
    if (status && !allowed.includes(status))
      return res.status(400).json({ success: false, error: 'Invalid status' });

    if (!status && assigned_tenant_id === undefined)
      return res.status(400).json({ success: false, error: 'Nothing to update' });

    const sets = [];
    const params = [];

    if (status) { sets.push('status = ?'); params.push(status); }
    if (assigned_tenant_id !== undefined) {
      sets.push('assigned_tenant_id = ?');
      params.push(assigned_tenant_id || null);
    }
    sets.push('reviewed_by = ?');
    params.push(req.user.id);

    params.push(req.params.id);
    await execute(`UPDATE driver_applications SET ${sets.join(', ')} WHERE id = ?`, params);

    const [updated] = await query(
      `SELECT da.id, da.full_name, da.email, da.phone, da.vehicle_type, da.preferred_company,
              da.notes, da.status, da.reviewed_by, da.assigned_tenant_id,
              da.created_at, da.updated_at, t.name AS assigned_tenant_name
         FROM driver_applications da
         LEFT JOIN tenants t ON t.id = da.assigned_tenant_id
         WHERE da.id = ?`,
      [req.params.id]
    );
    res.json({ success: true, data: updated });
  } catch (err) {
    console.error('[SuperAdmin] driver-application update error:', err);
    res.status(500).json({ success: false, error: 'Failed to update application' });
  }
});

// DELETE /api/super-admin/driver-applications/:id
router.delete('/driver-applications/:id', verifySuperAdmin, async (req, res) => {
  try {
    const [row] = await query('SELECT id FROM driver_applications WHERE id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ success: false, error: 'Application not found' });
    await execute('DELETE FROM driver_applications WHERE id = ?', [req.params.id]);
    res.json({ success: true, message: 'Application deleted' });
  } catch (err) {
    console.error('[SuperAdmin] driver-application delete error:', err);
    res.status(500).json({ success: false, error: 'Failed to delete application' });
  }
});

export default router;
