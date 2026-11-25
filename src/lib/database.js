import mysql from 'mysql2/promise';
import { config } from '../config.js';

// Custom date type casting to avoid timezone issues
// This ensures DATE fields are returned as 'YYYY-MM-DD' strings
const typeCast = function(field, next) {
  if (field.type === 'DATE') {
    const value = field.string();
    return value; // Return as string 'YYYY-MM-DD'
  }
  if (field.type === 'DATETIME' || field.type === 'TIMESTAMP') {
    const value = field.string();
    return value; // Return as string
  }
  return next();
};

// Create connection pool
const pool = mysql.createPool({
  host: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0,
  typeCast: typeCast, // Use custom type casting for dates
  // A plain object bound to `?` becomes the string '[object Object]' instead of being expanded
  // to `key` = value — otherwise a JSON body like {"token":{"token":1}} turns `WHERE token = ?`
  // into an always-true comparison. (Arrays, Dates and Buffers are unaffected.)
  stringifyObjects: true,
});

// Query helper — uses pool.query (not .execute) to avoid prepared-statement issues
// with dynamic SQL (LIMIT/OFFSET, JSON columns, etc.)
export async function query(sql, params = []) {
  const [results] = await pool.query(sql, params);
  return results;
}

// Execute helper (for INSERT, UPDATE, DELETE)
export async function execute(sql, params = []) {
  const [result] = await pool.query(sql, params);
  return result;
}

// Initialize database and tables
// subscriptions.past_due_since: when a paid subscription first missed a payment.
// The dunning cron counts days from it, and a later payment only lifts
// suspensions that carry it (an admin's manual suspension never does).
let billingSchemaReady = null;
// true when the column was added, false when it was already there
const addColumn = (sql) => execute(sql).then(() => true, (err) => {
  if (err.code === 'ER_DUP_FIELDNAME') return false;
  throw err;
});
async function markLegacyPriceListOnce() {
  const NAME = 'pricing-v2-legacy-tenants';
  await execute(
    `CREATE TABLE IF NOT EXISTS app_migrations (
       name VARCHAR(100) PRIMARY KEY,
       ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
  const [done] = await query('SELECT name FROM app_migrations WHERE name = ?', [NAME]);
  if (done) return;
  const r = await execute(
    `UPDATE tenants SET price_list = 'legacy'
     WHERE price_list IS NULL AND id IN (
       SELECT tenant_id FROM (
         SELECT DISTINCT tenant_id FROM subscriptions
         WHERE stripe_subscription_id IS NOT NULL
            OR (plan IN ('starter', 'professional', 'growth', 'enterprise') AND status IN ('active', 'past_due', 'suspended'))
       ) paid
     )`
  );
  await execute('INSERT IGNORE INTO app_migrations (name) VALUES (?)', [NAME]);
  console.log(`[Billing] pricing v2: ${r?.affectedRows ?? 0} paying accounts keep their prices (tenants.price_list = 'legacy')`);
}

export function ensureBillingSchema() {
  billingSchemaReady ||= addColumn('ALTER TABLE subscriptions ADD COLUMN past_due_since DATETIME DEFAULT NULL')
    // Column just added: rows already past_due keep the clock the dunning cron used
    // for them (days since the period end), capped at today.
    .then((added) => added && execute(
      `UPDATE subscriptions SET past_due_since = LEAST(COALESCE(current_period_end, updated_at), NOW())
       WHERE status = 'past_due' AND past_due_since IS NULL`
    ).catch(err => console.error('[Billing] past_due_since backfill failed:', err.message)))
    // subscriptions.currency: what Stripe bills this subscription in (local-currency billing,
    // 2026-10-27); price_monthly/price_yearly are in it. Every older row is AED.
    .then(() => addColumn("ALTER TABLE subscriptions ADD COLUMN currency CHAR(3) NOT NULL DEFAULT 'AED'"))
    // subscriptions.offer_ends_at: when the launch offer coupon on this Stripe subscription ends
    // (pricing v2, 2026-11-10; lib/plan-pricing.js). Set by syncSubscriptionFromStripe.
    .then(() => addColumn('ALTER TABLE subscriptions ADD COLUMN offer_ends_at DATETIME DEFAULT NULL'))
    // tenants.price_list: 'legacy' = paid before pricing v2 and keeps those prices (owner decision D2);
    // NULL = the regular prices. Filled once (app_migrations 'pricing-v2-legacy-tenants') from the
    // accounts that had a paid plan at that moment: a Stripe subscription, or a paid plan set by hand.
    .then(() => addColumn('ALTER TABLE tenants ADD COLUMN price_list VARCHAR(16) DEFAULT NULL'))
    .then(() => markLegacyPriceListOnce())
    .catch(err => {
      billingSchemaReady = null; // try again on the next call (e.g. a lock timeout at startup)
      throw err;
    });
  return billingSchemaReady;
}

export async function initDatabase() {
  try {
    // Create database if not exists
    const tempPool = mysql.createPool({
      host: config.db.host,
      port: config.db.port,
      user: config.db.user,
      password: config.db.password,
    });
    
    await tempPool.execute(`CREATE DATABASE IF NOT EXISTS ${config.db.database}`);
    await tempPool.end();
    
    console.log(`Database '${config.db.database}' ready`);
    
    // Create tables
    await createTables();
    
    // Run migrations for multi-tenant
    await runMultiTenantMigrations();
    
    // Create default tenant and admin
    await createDefaultTenantAndAdmin();
    
    console.log('Database initialization completed');
  } catch (error) {
    console.error('Database initialization error:', error);
    throw error;
  }
}

async function createTables() {
  // ===========================================
  // MULTI-TENANT CORE TABLES
  // ===========================================
  
  // Tenants table (Companies/Organizations)
  await execute(`
    CREATE TABLE IF NOT EXISTS tenants (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      slug VARCHAR(100) UNIQUE NOT NULL,
      subdomain VARCHAR(100) UNIQUE,
      domain VARCHAR(255),
      email VARCHAR(255),
      phone VARCHAR(50),
      logo_url VARCHAR(500),
      logo_url_white VARCHAR(500),
      address TEXT,
      city VARCHAR(100),
      emirate VARCHAR(100),
      country VARCHAR(100) DEFAULT 'UAE',
      timezone VARCHAR(50) DEFAULT 'Asia/Dubai',
      currency VARCHAR(10) DEFAULT 'AED',
      language VARCHAR(10) DEFAULT 'en',
      industry VARCHAR(100),
      company_size VARCHAR(50),
      status ENUM('active', 'trial', 'trial_expired', 'suspended', 'cancelled', 'pending_verification') DEFAULT 'trial',
      trial_ends_at DATETIME,
      settings JSON,
      metadata JSON,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_slug (slug),
      INDEX idx_subdomain (subdomain),
      INDEX idx_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // Subscriptions table
  await execute(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      plan ENUM('trial', 'starter', 'professional', 'enterprise', 'self_hosted') DEFAULT 'trial',
      status ENUM('active', 'trialing', 'trial_expired', 'past_due', 'cancelled', 'paused', 'suspended') DEFAULT 'active',
      max_users INT DEFAULT 5,
      current_users INT DEFAULT 1,
      price_monthly DECIMAL(10, 2) DEFAULT 0,
      price_yearly DECIMAL(10, 2) DEFAULT 0,
      billing_cycle ENUM('monthly', 'yearly') DEFAULT 'monthly',
      stripe_customer_id VARCHAR(255),
      stripe_subscription_id VARCHAR(255),
      features JSON,
      started_at DATETIME,
      current_period_start DATETIME,
      current_period_end DATETIME,
      cancelled_at DATETIME,
      cancel_at_period_end TINYINT(1) DEFAULT 0,
      cancel_at DATETIME DEFAULT NULL,
      trial_start DATETIME DEFAULT NULL,
      trial_end DATETIME DEFAULT NULL,
      trial_days INT DEFAULT NULL,
      trial_extended TINYINT(1) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id),
      INDEX idx_status (status),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // License keys table (for self-hosted deployments)
  await execute(`
    CREATE TABLE IF NOT EXISTS license_keys (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT,
      license_key VARCHAR(255) UNIQUE NOT NULL,
      license_type ENUM('trial', 'starter', 'professional', 'enterprise', 'unlimited') DEFAULT 'trial',
      max_users INT DEFAULT 5,
      features JSON,
      issued_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME,
      is_active TINYINT(1) DEFAULT 1,
      activated_at DATETIME,
      last_validated_at DATETIME,
      validation_count INT DEFAULT 0,
      metadata JSON,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_license_key (license_key),
      INDEX idx_tenant (tenant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // Integrations table (with tenant_id)
  await execute(`
    CREATE TABLE IF NOT EXISTS integrations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT,
      name VARCHAR(100) NOT NULL,
      type VARCHAR(50) NOT NULL,
      config JSON,
      is_active TINYINT(1) DEFAULT 0,
      last_sync_at DATETIME,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id),
      UNIQUE KEY unique_tenant_type (tenant_id, type)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  console.log('Tables created/verified successfully');
}

// Run migrations — delivery-service only
async function runMultiTenantMigrations() {
  console.log('Running delivery service migrations...');

  // ── Roles table (required for auth login) ──
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS roles (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id   INT NOT NULL,
        name        VARCHAR(100) NOT NULL,
        name_ar     VARCHAR(100) DEFAULT NULL,
        slug        VARCHAR(50)  NOT NULL,
        description VARCHAR(255) DEFAULT NULL,
        modules     JSON         DEFAULT NULL,
        is_system   TINYINT(1)   DEFAULT 0,
        is_active   TINYINT(1)   DEFAULT 1,
        created_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
        updated_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_tenant_slug (tenant_id, slug),
        KEY idx_tenant (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
  } catch (e) { /* exists */ }

  // Add role_id column to users if missing
  try {
    await execute('ALTER TABLE users ADD COLUMN role_id INT DEFAULT NULL AFTER role');
  } catch (e) { /* already exists */ }

  // Add password reset columns to users if missing
  try {
    await execute('ALTER TABLE users ADD COLUMN password_reset_token VARCHAR(255) NULL');
  } catch (e) { /* already exists */ }
  try {
    await execute('ALTER TABLE users ADD COLUMN password_reset_expires DATETIME NULL');
  } catch (e) { /* already exists */ }
  try {
    await execute('ALTER TABLE users ADD INDEX idx_password_reset_token (password_reset_token)');
  } catch (e) { /* already exists */ }
  try { await execute('ALTER TABLE users ADD COLUMN email_verification_token VARCHAR(255) NULL'); } catch (e) {}
  try { await execute('ALTER TABLE users ADD COLUMN email_verification_expires DATETIME NULL'); } catch (e) {}
  try { await execute('ALTER TABLE users ADD INDEX idx_email_verification_token (email_verification_token)'); } catch (e) {}

  // ── trial_requests: add pending_verification status for email-verification signup flow ──
  try { await execute(`ALTER TABLE trial_requests MODIFY COLUMN status ENUM('pending','email_sent','activated','expired','rejected','pending_verification') DEFAULT 'pending'`); } catch (e) {}

  // Add pickup_signature_url to orders (separate from recipient signature_url)
  try {
    await execute('ALTER TABLE orders ADD COLUMN pickup_signature_url VARCHAR(512) DEFAULT NULL AFTER pickup_proof_url');
  } catch (e) { /* already exists */ }

  // Add signature_url to pickup_requests
  try {
    await execute('ALTER TABLE pickup_requests ADD COLUMN signature_url VARCHAR(512) DEFAULT NULL AFTER proof_photo_url');
  } catch (e) { /* already exists */ }

  // Seed default roles for every tenant that has no roles yet
  try {
    const tenants = await query('SELECT id FROM tenants');
    const ALL_MODULES = [
      'dashboard','orders','dispatch','drivers','clients','live-map',
      'shipment-tracking','bulk-import','returns','wallet','invoices',
      'cod','reports','performance','zones','pricing','notifications','settings','integrations'
    ];
    const DISPATCHER_MODULES = [
      'dashboard','orders','dispatch','drivers','clients','live-map',
      'shipment-tracking','bulk-import','returns','wallet','invoices',
      'cod','reports','performance'
    ];
    const DRIVER_MODULES = ['driver-dashboard','my-deliveries','driver-scan','barcode'];
    const CLIENT_MODULES = [];
    const defaults = [
      { name:'Admin', name_ar:'مدير', slug:'admin', desc:'Full access to all modules', modules:ALL_MODULES, is_system:1 },
      { name:'Dispatcher', name_ar:'مرسل', slug:'dispatcher', desc:'Operations and finance access', modules:DISPATCHER_MODULES, is_system:1 },
      { name:'Driver', name_ar:'سائق', slug:'driver', desc:'Driver-specific tools only', modules:DRIVER_MODULES, is_system:1 },
      { name:'Client', name_ar:'عميل', slug:'client', desc:'Client portal access', modules:CLIENT_MODULES, is_system:1 },
    ];
    for (const t of tenants) {
      for (const r of defaults) {
        try {
          await execute(
            'INSERT INTO roles (tenant_id, name, name_ar, slug, description, modules, is_system) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [t.id, r.name, r.name_ar, r.slug, r.desc, JSON.stringify(r.modules), r.is_system]
          );
        } catch (e) { /* duplicate — skip */ }
      }
    }
    console.log('Roles table + defaults ready');
  } catch (e) { console.log('Roles seed skipped:', e.message); }

  // Add driver_rating and driver_rated_at columns to orders if missing
  try {
    await execute(`ALTER TABLE orders ADD COLUMN driver_rating TINYINT UNSIGNED NULL COMMENT '1-5 star rating left by client'`);
    await execute(`ALTER TABLE orders ADD COLUMN driver_rated_at TIMESTAMP NULL`);
    console.log('Added driver_rating columns to orders');
  } catch (e) { /* columns already exist */ }

  // Add review_comment column to orders for text reviews
  try {
    await execute(`ALTER TABLE orders ADD COLUMN review_comment TEXT NULL COMMENT 'Optional text review from client'`);
    console.log('Added review_comment column to orders');
  } catch (e) { /* column already exists */ }

  // Create notification_templates table if missing
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS notification_templates (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id   INT NOT NULL,
        template_key VARCHAR(80) NOT NULL,
        label       VARCHAR(120) NOT NULL,
        channels    JSON NOT NULL,
        message     TEXT NOT NULL,
        is_active   TINYINT(1) DEFAULT 1,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_tenant (tenant_id),
        UNIQUE unique_tenant_key (tenant_id, template_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    console.log('notification_templates table ready');
  } catch (e) { /* already exists */ }

  // Add financial columns to orders: commission, VAT, net payout (#60 #61 #62)
  try {
    await execute(`ALTER TABLE orders ADD COLUMN commission_rate DECIMAL(5,2) DEFAULT 0.00 COMMENT 'Platform commission % at time of order'`);
    await execute(`ALTER TABLE orders ADD COLUMN commission_amount DECIMAL(12,2) DEFAULT 0.00 COMMENT 'Computed commission on this order'`);
    await execute(`ALTER TABLE orders ADD COLUMN vat_rate DECIMAL(5,2) DEFAULT 0.00 COMMENT 'VAT % applied at order time'`);
    await execute(`ALTER TABLE orders ADD COLUMN vat_amount DECIMAL(12,2) DEFAULT 0.00 COMMENT 'VAT computed on delivery_fee'`);
    await execute(`ALTER TABLE orders ADD COLUMN platform_fee DECIMAL(12,2) DEFAULT 0.00 COMMENT 'Any extra platform fixed fee'`);
    await execute(`ALTER TABLE orders ADD COLUMN net_payable DECIMAL(12,2) DEFAULT 0.00 COMMENT 'Net amount payable to merchant after all deductions'`);
    console.log('Added financial columns (commission, VAT, net_payable) to orders');
  } catch (e) { /* columns already exist */ }

  // ── #63 Surge pricing rules table ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS surge_rules (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL,
      name VARCHAR(100) NOT NULL, day_of_week TINYINT, start_hour TINYINT NOT NULL DEFAULT 0,
      end_hour TINYINT NOT NULL DEFAULT 23, multiplier DECIMAL(4,2) NOT NULL DEFAULT 1.50,
      zone_id INT, is_active TINYINT(1) DEFAULT 1, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) { /* exists */ }

  // ── Who moved which driver between zones (lib/driver-zones.js) ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS driver_zone_moves (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL, driver_id INT NOT NULL,
      from_zone_id INT DEFAULT NULL, from_zone_name VARCHAR(255) DEFAULT NULL,
      to_zone_id INT DEFAULT NULL, to_zone_name VARCHAR(255) DEFAULT NULL,
      type VARCHAR(20) NOT NULL DEFAULT 'move', ends_at DATETIME DEFAULT NULL,
      reason VARCHAR(255) DEFAULT NULL, moved_by INT DEFAULT NULL,
      orders_kept INT NOT NULL DEFAULT 0, orders_released INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_dzm_driver (tenant_id, driver_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) { console.error('[DB] driver_zone_moves:', e.message); }
  // A driver's other zones, besides drivers.zone_id (the main one): several zones per driver (Nov 17 2026, lib/driver-zones.js)
  try {
    await execute(`CREATE TABLE IF NOT EXISTS driver_zones (
      tenant_id INT NOT NULL, driver_id INT NOT NULL, zone_id INT NOT NULL,
      position SMALLINT NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (driver_id, zone_id),
      INDEX idx_dz_zone (tenant_id, zone_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) { console.error('[DB] driver_zones:', e.message); }
  // A driver covering another zone: where they go back to, and when (UTC)
  try { await execute(`ALTER TABLE drivers ADD COLUMN return_zone_id INT DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE drivers ADD COLUMN return_at DATETIME DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE drivers ADD INDEX idx_drivers_return_at (return_at)`); } catch (e) {}
  // Bicycle is offered in the driver form but the column refused it (release 1.0, Q7). Appending a value
  // to the end of an ENUM is a metadata only change; run it once, when the value is missing.
  try {
    const [col] = await query(
      `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drivers' AND COLUMN_NAME = 'vehicle_type'`);
    if (col && /^enum\(/i.test(col.t) && !/'bicycle'/.test(col.t)) {
      const values = col.t.slice(5, -1);
      await execute(`ALTER TABLE drivers MODIFY COLUMN vehicle_type ENUM(${values},'bicycle') DEFAULT 'motorcycle'`);
      console.log('[DB] drivers.vehicle_type now accepts bicycle');
    }
  } catch (e) { console.error('[DB] drivers.vehicle_type bicycle:', e.message); }

  // ── Pricing rules: expand client_type to VARCHAR for flexibility ──
  try { await execute(`ALTER TABLE pricing_rules MODIFY COLUMN client_type VARCHAR(30) DEFAULT 'all'`); } catch (e) {}
  // ── Pricing rules: add priority + description columns ──
  try { await execute(`ALTER TABLE pricing_rules ADD COLUMN priority INT DEFAULT 0 AFTER is_active`); } catch (e) {}
  try { await execute(`ALTER TABLE pricing_rules ADD COLUMN description TEXT DEFAULT NULL AFTER priority`); } catch (e) {}
  // ── Pricing rules for one merchant (their own fee, per zone or for every zone) ──
  try { await execute(`ALTER TABLE pricing_rules ADD COLUMN client_id INT DEFAULT NULL AFTER client_type`); } catch (e) {}
  try { await execute(`ALTER TABLE pricing_rules ADD INDEX idx_pricing_rules_client (tenant_id, client_id)`); } catch (e) {}

  // ── #64 Distance column on orders ──
  try { await execute(`ALTER TABLE orders ADD COLUMN calculated_distance_km DECIMAL(8,2) DEFAULT NULL`); } catch (e) {}

  // ── #66 Bank accounts + withdrawal requests ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS bank_accounts (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL, account_holder VARCHAR(255) NOT NULL,
      bank_name VARCHAR(255) NOT NULL, iban VARCHAR(50) NOT NULL, swift_code VARCHAR(20),
      currency VARCHAR(10) DEFAULT 'AED', is_default TINYINT(1) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_tenant (tenant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await execute(`CREATE TABLE IF NOT EXISTS withdrawal_requests (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL, bank_account_id INT NOT NULL,
      amount DECIMAL(12,2) NOT NULL, status ENUM('pending','approved','processing','completed','rejected') DEFAULT 'pending',
      reference VARCHAR(100), notes TEXT, requested_by INT, approved_by INT,
      approved_at DATETIME, completed_at DATETIME, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id), INDEX idx_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) {}

  // ── #67 Settlement schedules ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS settlement_schedules (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL,
      frequency ENUM('daily','weekly','biweekly','monthly') DEFAULT 'weekly',
      next_run DATETIME, payment_method VARCHAR(50) DEFAULT 'bank_transfer',
      is_active TINYINT(1) DEFAULT 1, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) {}

  // ── #69 earning_type on wallet_transactions ──
  try { await execute(`ALTER TABLE wallet_transactions ADD COLUMN earning_type VARCHAR(20) DEFAULT 'cod'`); } catch (e) {}

  // ── #79 held_balance on wallets ──
  try { await execute(`ALTER TABLE wallets ADD COLUMN held_balance DECIMAL(12,2) DEFAULT 0`); } catch (e) {}

  // ── Wallet type ENUM → VARCHAR to support all transaction types ──
  try { await execute(`ALTER TABLE wallet_transactions MODIFY COLUMN type VARCHAR(30) NOT NULL`); } catch (e) {}

  // ── cod_collected_at on orders ──
  try { await execute(`ALTER TABLE orders ADD COLUMN cod_collected_at TIMESTAMP NULL DEFAULT NULL`); } catch (e) {}
  // Orders delivered from the dashboard were marked collected without a time (Wallet › Collected At blank)
  try {
    await execute(
      `UPDATE orders SET cod_collected_at = delivered_at
       WHERE payment_method = 'cod' AND cod_collected >= 1 AND cod_collected_at IS NULL AND delivered_at IS NOT NULL`
    );
  } catch (e) { console.error('[DB] cod_collected_at backfill:', e.message); }
  // Orders failed from the dashboard kept the reason only in the status log; Reports reads failure_reason
  try {
    await execute(
      `UPDATE orders o
       JOIN (SELECT order_id, MAX(id) AS id FROM order_status_logs WHERE status = 'failed' GROUP BY order_id) last_fail
         ON last_fail.order_id = o.id
       JOIN order_status_logs l ON l.id = last_fail.id
       SET o.failure_reason = LEFT(TRIM(l.note), 500)
       WHERE o.status = 'failed' AND (o.failure_reason IS NULL OR TRIM(o.failure_reason) = '')
         AND l.note IS NOT NULL AND TRIM(l.note) <> ''`
    );
  } catch (e) { console.error('[DB] failure_reason backfill:', e.message); }

  // ── #84 Commission rules table ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS commission_rules (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL, name VARCHAR(100) NOT NULL,
      category VARCHAR(100), order_type VARCHAR(50), rate DECIMAL(5,2) NOT NULL DEFAULT 10.00,
      min_amount DECIMAL(12,2) DEFAULT 0, is_active TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_tenant (tenant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) {}

  // ── #85 Refunds table ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS refunds (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL, order_id INT NOT NULL,
      invoice_id INT, amount DECIMAL(12,2) NOT NULL, reason TEXT,
      status ENUM('pending','approved','rejected','completed') DEFAULT 'pending',
      refund_method VARCHAR(50) DEFAULT 'wallet', requested_by INT, approved_by INT,
      approved_at DATETIME, completed_at DATETIME, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id), INDEX idx_order (order_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) {}

  // ── Refunds notes column (for approval workflow) ──
  try { await execute(`ALTER TABLE refunds ADD COLUMN notes TEXT DEFAULT NULL`); } catch (e) {}

  // ── #88 Tax-exempt client columns ──
  try { await execute(`ALTER TABLE clients ADD COLUMN tax_exempt TINYINT(1) DEFAULT 0`); } catch (e) {}
  try { await execute(`ALTER TABLE clients ADD COLUMN tax_exempt_certificate VARCHAR(255) DEFAULT NULL`); } catch (e) {}

  // ── #77 Custom delivery fee per merchant
  try { await execute(`ALTER TABLE clients ADD COLUMN custom_delivery_fee DECIMAL(12,2) DEFAULT NULL`); } catch (e) {}
  // A portal password the courier set: the merchant chooses their own at first sign-in
  try { await execute(`ALTER TABLE clients ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0`); } catch (e) {}

  // ── #89 Invoice type (credit note support) ──
  try { await execute(`ALTER TABLE invoices ADD COLUMN invoice_type VARCHAR(20) DEFAULT 'invoice'`); } catch (e) {}
  try { await execute(`ALTER TABLE invoices ADD COLUMN original_invoice_id INT DEFAULT NULL`); } catch (e) {}

  // ── #93 Audit logs table ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS audit_logs (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL, user_id INT,
      action VARCHAR(100) NOT NULL, entity_type VARCHAR(50) NOT NULL, entity_id INT,
      old_value JSON, new_value JSON, ip_address VARCHAR(45), user_agent VARCHAR(500),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id), INDEX idx_entity (entity_type, entity_id),
      INDEX idx_user (user_id), INDEX idx_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) {}

  // ── #101 Driver earnings table ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS driver_earnings (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL, driver_id INT NOT NULL,
      order_id INT NOT NULL, earning_type ENUM('delivery','tip','bonus','penalty') DEFAULT 'delivery',
      amount DECIMAL(12,2) NOT NULL DEFAULT 0, status ENUM('pending','paid','cancelled') DEFAULT 'pending',
      paid_at DATETIME, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant_driver (tenant_id, driver_id), INDEX idx_order (order_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) {}

  // #201 — Add base_amount, bonus, deductions, net_amount, notes to driver_earnings
  try { await execute(`ALTER TABLE driver_earnings ADD COLUMN base_amount DECIMAL(12,2) DEFAULT 0 AFTER amount`); } catch (e) {}
  try { await execute(`ALTER TABLE driver_earnings ADD COLUMN bonus DECIMAL(12,2) DEFAULT 0 AFTER base_amount`); } catch (e) {}
  try { await execute(`ALTER TABLE driver_earnings ADD COLUMN deductions DECIMAL(12,2) DEFAULT 0 AFTER bonus`); } catch (e) {}
  try { await execute(`ALTER TABLE driver_earnings ADD COLUMN net_amount DECIMAL(12,2) DEFAULT 0 AFTER deductions`); } catch (e) {}
  try { await execute(`ALTER TABLE driver_earnings ADD COLUMN notes TEXT DEFAULT NULL AFTER status`); } catch (e) {}
  // Earning types beyond the first four: 'pickup' (pickup commission), and the 'incentive' / 'extra'
  // the Driver Earnings bonus dialog sends (they failed against the ENUM)
  try { await execute(`ALTER TABLE driver_earnings MODIFY COLUMN earning_type VARCHAR(20) DEFAULT 'delivery'`); } catch (e) {}
  // Make order_id nullable (bonuses/penalties may not be tied to an order)
  try { await execute(`ALTER TABLE driver_earnings MODIFY COLUMN order_id INT DEFAULT NULL`); } catch (e) {}

  // ── #108 Disputes table ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS disputes (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL, order_id INT,
      invoice_id INT, merchant_id INT, amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      reason TEXT NOT NULL, status ENUM('open','investigating','resolved','closed') DEFAULT 'open',
      resolution TEXT, resolved_by INT, resolved_at DATETIME, created_by INT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id), INDEX idx_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) {}

  // ── #68 Settlement status column on cod_settlements ──
  try { await execute(`ALTER TABLE cod_settlements ADD COLUMN status ENUM('pending_approval','approved','processing','completed','rejected') DEFAULT 'completed'`); } catch (e) {}
  try { await execute(`ALTER TABLE cod_settlements ADD COLUMN approval_threshold DECIMAL(12,2) DEFAULT NULL`); } catch (e) {}

  // ── #100 Commission tiers (performance-based) ──
  try {
    await execute(`CREATE TABLE IF NOT EXISTS commission_tiers (
      id INT AUTO_INCREMENT PRIMARY KEY, tenant_id INT NOT NULL,
      min_orders INT NOT NULL DEFAULT 0, max_orders INT DEFAULT NULL,
      rate DECIMAL(5,2) NOT NULL DEFAULT 10.00, period VARCHAR(20) DEFAULT 'monthly',
      is_active TINYINT(1) DEFAULT 1, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (e) {}

  // ── #109 Late fee config column on cod_settlements ──
  try { await execute(`ALTER TABLE cod_settlements ADD COLUMN late_penalty DECIMAL(12,2) DEFAULT 0`); } catch (e) {}

  // ── Zones table: add missing columns for radius-based zones + pricing ──
  try { await execute(`ALTER TABLE zones ADD COLUMN city VARCHAR(255) DEFAULT NULL AFTER emirate`); } catch (e) {}
  try { await execute(`ALTER TABLE zones ADD COLUMN base_delivery_fee DECIMAL(10,2) DEFAULT 0 AFTER city`); } catch (e) {}
  try { await execute(`ALTER TABLE zones ADD COLUMN extra_km_fee DECIMAL(10,2) DEFAULT 0 AFTER base_delivery_fee`); } catch (e) {}
  try { await execute(`ALTER TABLE zones ADD COLUMN max_weight_kg DECIMAL(8,2) DEFAULT NULL AFTER extra_km_fee`); } catch (e) {}
  try { await execute(`ALTER TABLE zones ADD COLUMN estimated_minutes INT DEFAULT NULL AFTER max_weight_kg`); } catch (e) {}
  try { await execute(`ALTER TABLE zones ADD COLUMN radius DECIMAL(10,2) DEFAULT 5000 AFTER polygon`); } catch (e) {}
  try { await execute(`ALTER TABLE zones ADD COLUMN center_lat DECIMAL(10,7) DEFAULT NULL AFTER radius`); } catch (e) {}
  try { await execute(`ALTER TABLE zones ADD COLUMN center_lng DECIMAL(10,7) DEFAULT NULL AFTER center_lat`); } catch (e) {}

  // ── Tenants table: add pending_verification to status ENUM for email-verification signup flow ──
  try { await execute(`ALTER TABLE tenants MODIFY COLUMN status ENUM('active','trial','trial_expired','suspended','cancelled','pending_verification') DEFAULT 'trial'`); } catch (e) {}

  // ── Subscriptions table: add trial tracking columns missing from original schema ──
  try { await execute(`ALTER TABLE subscriptions ADD COLUMN trial_start DATETIME DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE subscriptions ADD COLUMN trial_end DATETIME DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE subscriptions ADD COLUMN trial_days INT DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE subscriptions ADD COLUMN trial_extended TINYINT(1) DEFAULT 0`); } catch (e) {}
  try { await ensureBillingSchema(); } catch (e) {}

  // ── Tenants table: ensure emirate column is VARCHAR (not ENUM) for multi-country support ──
  try { await execute(`ALTER TABLE tenants ADD COLUMN emirate VARCHAR(100) DEFAULT NULL AFTER city`); } catch (e) {}
  try { await execute(`ALTER TABLE tenants MODIFY COLUMN emirate VARCHAR(100) DEFAULT NULL`); } catch (e) {}
  // tenants.country holds English names ('United Kingdom'; signup sets it since 2026-10-27). An old
  // migration made it VARCHAR(10): widen it if it's shorter than the CREATE TABLE above (no data loss).
  try {
    const [col] = await query(
      `SELECT CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenants' AND COLUMN_NAME = 'country'`
    );
    if (col && Number(col.len) < 100) {
      await execute(`ALTER TABLE tenants MODIFY COLUMN country VARCHAR(100) DEFAULT 'UAE'`);
      console.log(`[DB] tenants.country widened from VARCHAR(${col.len}) to VARCHAR(100)`);
    }
  } catch (e) { console.error('[DB] tenants.country check failed:', e.message); }

  // ── Orders/Clients: ensure emirate columns are VARCHAR for multi-country support ──
  try { await execute(`ALTER TABLE orders MODIFY COLUMN recipient_emirate VARCHAR(100) DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE clients MODIFY COLUMN emirate VARCHAR(100) DEFAULT NULL`); } catch (e) {}
  // Zones still had the UAE-only ENUM NOT NULL — non-UAE regions (Giza, Ahmadi, …) failed with "Data truncated"
  try { await execute(`ALTER TABLE zones MODIFY COLUMN emirate VARCHAR(100) DEFAULT NULL`); } catch (e) {}

  // ── Orders table: add missing columns used by routes but not in original CREATE TABLE ──
  try { await execute(`ALTER TABLE orders ADD COLUMN recipient_email VARCHAR(255) DEFAULT NULL AFTER recipient_phone`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN in_transit_at TIMESTAMP NULL AFTER failed_at`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN returned_at TIMESTAMP NULL AFTER in_transit_at`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN cancelled_at TIMESTAMP NULL AFTER returned_at`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN cod_collected DECIMAL(10,2) DEFAULT 0 AFTER cod_amount`); } catch (e) {}
  // Order payment methods (lib/payment-methods.js, Velora Nov 16 2026): card, payment_link and bank_transfer added at the
  // end of the ENUM (instant in MySQL 8); its other values, nullability and default stay as they are
  for (const t of ['orders', 'packages']) {
    try {
      const [c] = await query("SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nul, COLUMN_DEFAULT AS def FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'payment_method'", [t]);
      if (c && /^enum\(/i.test(c.type) && !/'bank_transfer'/.test(c.type)) {
        const have = [...c.type.matchAll(/'([^']*)'/g)].map((m) => m[1]);
        const all = [...have, ...['card', 'payment_link', 'bank_transfer'].filter((v) => !have.includes(v))];
        const def = c.def == null ? ' DEFAULT NULL' : ` DEFAULT '${String(c.def).replace(/'/g, '')}'`;
        await execute(`ALTER TABLE ${t} MODIFY COLUMN payment_method ENUM(${all.map((v) => `'${v}'`).join(',')}) ${c.nul === 'NO' ? 'NOT NULL' : 'NULL'}${c.nul === 'NO' && c.def == null ? '' : def}`);
        console.log(`[DB] ${t}.payment_method now takes card, payment_link and bank_transfer`);
      }
    } catch (e) { console.error(`[DB] ${t}.payment_method:`, e.message); }
  }

  // ── MODULE A: Pre-generated barcode tokens (pre-print before order creation) ──
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS pregenerated_tokens (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        tracking_token VARCHAR(20) NOT NULL,
        barcode_value VARCHAR(20) NOT NULL,
        batch_name VARCHAR(100) DEFAULT NULL,
        is_used TINYINT(1) DEFAULT 0,
        order_id INT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        used_at DATETIME DEFAULT NULL,
        expires_at DATETIME DEFAULT NULL,
        INDEX idx_tenant (tenant_id),
        INDEX idx_tenant_unused (tenant_id, is_used),
        INDEX idx_token (tracking_token),
        INDEX idx_barcode (barcode_value),
        UNIQUE KEY unique_token (tracking_token),
        UNIQUE KEY unique_barcode (barcode_value),
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    console.log('pregenerated_tokens table ready');
  } catch (e) { /* exists */ }

  // Add pregenerated_token column to orders table for linking
  try { await execute(`ALTER TABLE orders ADD COLUMN pregenerated_token_id INT DEFAULT NULL`); } catch (e) {}

  // ── MODULE R: Order Pickup Workflow ──
  // Add photo_url column to drivers table (migration)
  try { await execute(`ALTER TABLE drivers ADD COLUMN photo_url VARCHAR(500) DEFAULT NULL AFTER avatar_url`); } catch (e) {}

  // Add pickup columns to orders table
  try { await execute(`ALTER TABLE orders ADD COLUMN pickup_status ENUM('none','pending_pickup','pickup_scheduled','en_route_to_pickup','driver_arrived','picked_up','pickup_failed') DEFAULT 'none'`); } catch (e) {}
  try { await execute(`ALTER TABLE orders MODIFY COLUMN pickup_status ENUM('none','pending_pickup','pickup_scheduled','en_route_to_pickup','driver_arrived','picked_up','pickup_failed') DEFAULT 'none'`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN pickup_scheduled_at DATETIME DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN pickup_scheduled_end DATETIME DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN pickup_driver_id INT DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN pickup_confirmed_at DATETIME DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN pickup_notes TEXT DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN pickup_proof_url VARCHAR(500) DEFAULT NULL`); } catch (e) {}
  // A pickup driver set on purpose (Dispatch, the Orders bulk bar, an order's page): only then is the
  // pickup split from the delivery (pickup_driver_id is also left behind by older assign paths)
  try { await execute(`ALTER TABLE orders ADD COLUMN pickup_driver_explicit TINYINT(1) NOT NULL DEFAULT 0`); } catch (e) {}

  // Pickup requests table — detailed tracking of each pickup request
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS pickup_requests (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        order_id INT NOT NULL,
        driver_id INT DEFAULT NULL,
        status ENUM('pending','scheduled','driver_assigned','arrived','picked_up','failed','cancelled') DEFAULT 'pending',
        scheduled_at DATETIME DEFAULT NULL,
        scheduled_end DATETIME DEFAULT NULL,
        arrived_at DATETIME DEFAULT NULL,
        picked_up_at DATETIME DEFAULT NULL,
        failed_at DATETIME DEFAULT NULL,
        cancelled_at DATETIME DEFAULT NULL,
        proof_photo_url VARCHAR(500) DEFAULT NULL,
        barcode_scanned VARCHAR(100) DEFAULT NULL,
        notes TEXT DEFAULT NULL,
        failure_reason TEXT DEFAULT NULL,
        lat DECIMAL(10,7) DEFAULT NULL,
        lng DECIMAL(10,7) DEFAULT NULL,
        created_by INT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_tenant (tenant_id),
        INDEX idx_order (order_id),
        INDEX idx_driver (driver_id),
        INDEX idx_status (status),
        INDEX idx_scheduled (scheduled_at),
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
        FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    console.log('pickup_requests table ready');
  } catch (e) { /* exists */ }

  // ── Order status ENUMs: 'accepted' (assigned → accepted → picked_up), 'out_for_delivery' (after
  //    in_transit), 'pickup_assigned' and 'delivery_assigned' (lib/order-status.js). This runs on every start: a list without a value in use would
  //    empty those rows, so a new status is added here too, always at the end (an instant change) ──
  try { await execute(`ALTER TABLE orders MODIFY COLUMN status ENUM('pending','confirmed','assigned','accepted','picked_up','in_transit','delivered','failed','returned','cancelled','out_for_delivery','pickup_assigned','delivery_assigned') DEFAULT 'pending'`); } catch (e) {}
  try { await execute(`ALTER TABLE order_status_logs MODIFY COLUMN status ENUM('pending','confirmed','assigned','accepted','picked_up','in_transit','delivered','failed','returned','cancelled','out_for_delivery','pickup_assigned','delivery_assigned') NOT NULL`); } catch (e) {}

  // ── delivery_photos table for multi-photo proof of delivery ──
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS delivery_photos (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id     INT NOT NULL,
        order_id      INT NOT NULL,
        stop_id       INT DEFAULT NULL,
        driver_id     INT NOT NULL,
        photo_url     VARCHAR(500) NOT NULL,
        photo_type    ENUM('proof_of_delivery','pickup_proof','damage','other') DEFAULT 'proof_of_delivery',
        caption       VARCHAR(255) DEFAULT NULL,
        lat           DECIMAL(10,7) DEFAULT NULL,
        lng           DECIMAL(10,7) DEFAULT NULL,
        uploaded_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_dp_tenant_order (tenant_id, order_id),
        INDEX idx_dp_stop (stop_id),
        INDEX idx_dp_driver (driver_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    console.log('delivery_photos table ready');
  } catch (e) { /* exists */ }

  // ── Orders: add signature_url and proof_of_delivery_url columns ──
  try { await execute(`ALTER TABLE orders ADD COLUMN signature_url VARCHAR(500) DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN proof_of_delivery_url VARCHAR(500) DEFAULT NULL`); } catch (e) {}

  // ── Order stops: add signature_url and proof_photo_url columns ──
  try { await execute(`ALTER TABLE order_stops ADD COLUMN signature_url VARCHAR(500) DEFAULT NULL`); } catch (e) {}
  try { await execute(`ALTER TABLE order_stops ADD COLUMN proof_photo_url VARCHAR(500) DEFAULT NULL`); } catch (e) {}

  // ── Driver-app enhancements: priority + estimated delivery ──
  try { await execute(`ALTER TABLE orders ADD COLUMN priority ENUM('normal','urgent','express','vip') DEFAULT 'normal'`); } catch (e) {}
  try { await execute(`ALTER TABLE orders ADD COLUMN estimated_delivery_at DATETIME DEFAULT NULL`); } catch (e) {}

  // ── Driver extensions (migrations/2026_04_22_driver_extensions.sql), which production never ran:
  //    driver documents and their daily expiry check, driver-app refresh tokens, the app version
  //    gate and phone verification ──
  const driverExtensionTables = {
    driver_documents: `
      CREATE TABLE IF NOT EXISTS driver_documents (
        id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        tenant_id     BIGINT UNSIGNED NOT NULL,
        driver_id     BIGINT UNSIGNED NOT NULL,
        doc_type      ENUM('national_id','license','insurance','registration','other') NOT NULL,
        file_url      VARCHAR(512) NOT NULL,
        file_name     VARCHAR(255) DEFAULT NULL,
        expiry_date   DATE DEFAULT NULL,
        status        ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
        reviewed_by   BIGINT UNSIGNED DEFAULT NULL,
        reviewed_at   DATETIME DEFAULT NULL,
        notes         TEXT DEFAULT NULL,
        created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_dd_tenant_driver (tenant_id, driver_id),
        KEY idx_dd_expiry (expiry_date),
        KEY idx_dd_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    driver_refresh_tokens: `
      CREATE TABLE IF NOT EXISTS driver_refresh_tokens (
        id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        tenant_id     BIGINT UNSIGNED NOT NULL,
        driver_id     BIGINT UNSIGNED NOT NULL,
        user_id       BIGINT UNSIGNED DEFAULT NULL,
        token_hash    CHAR(64) NOT NULL,
        user_agent    VARCHAR(255) DEFAULT NULL,
        ip            VARCHAR(64) DEFAULT NULL,
        expires_at    DATETIME NOT NULL,
        revoked_at    DATETIME DEFAULT NULL,
        created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_drt_token (token_hash),
        KEY idx_drt_driver (driver_id, revoked_at),
        KEY idx_drt_expires (expires_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    driver_app_versions: `
      CREATE TABLE IF NOT EXISTS driver_app_versions (
        id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        tenant_id       BIGINT UNSIGNED DEFAULT NULL,
        platform        ENUM('android','ios') NOT NULL,
        min_version     VARCHAR(32) NOT NULL,
        latest_version  VARCHAR(32) DEFAULT NULL,
        force_update    TINYINT(1) NOT NULL DEFAULT 0,
        release_notes   TEXT DEFAULT NULL,
        store_url       VARCHAR(512) DEFAULT NULL,
        updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_dav_tenant_platform (tenant_id, platform)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  };
  for (const [name, ddl] of Object.entries(driverExtensionTables)) {
    try { await execute(ddl); } catch (e) { console.error(`[Migrations] ${name} table failed:`, e.message); }
  }
  // Existing drivers count as verified (the migration's backward-compatible default)
  for (const column of ['phone_verified TINYINT(1) NOT NULL DEFAULT 1', 'phone_verified_at DATETIME DEFAULT NULL']) {
    try { await execute(`ALTER TABLE drivers ADD COLUMN ${column}`); }
    catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') console.error('[Migrations] drivers column failed:', e.message); }
  }

  // ── Signup verification codes (WhatsApp + email, lib/signup-code.js; 2026-10-25) ──
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS signup_codes (
        user_id         BIGINT UNSIGNED NOT NULL,
        code_hash       CHAR(64) NOT NULL,
        expires_at      DATETIME NOT NULL,
        attempts        TINYINT UNSIGNED NOT NULL DEFAULT 0,
        last_sent_at    DATETIME NOT NULL,
        window_start    DATETIME NOT NULL,
        sent_in_window  TINYINT UNSIGNED NOT NULL DEFAULT 1,
        PRIMARY KEY (user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  } catch (e) { console.error('[Migrations] signup_codes table failed:', e.message); }

  // ── Email codes for the three step signup: the address is proved before the account exists, so
  //    these are keyed by email (lib/signup-email-code.js). utf8mb4_bin, not the default collation:
  //    under that one a code sent to víctim@ would also match victim@ ──
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS signup_email_codes (
        email              VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
        code_hash          CHAR(64) NOT NULL,
        prev_code_hash     CHAR(64) DEFAULT NULL,
        expires_at         DATETIME NOT NULL,
        attempts           TINYINT UNSIGNED NOT NULL DEFAULT 0,
        last_sent_at       DATETIME NOT NULL,
        window_start       DATETIME NOT NULL,
        sent_in_window     TINYINT UNSIGNED NOT NULL DEFAULT 1,
        ticket_hash        CHAR(64) DEFAULT NULL,
        ticket_expires_at  DATETIME DEFAULT NULL,
        PRIMARY KEY (email)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  } catch (e) { console.error('[Migrations] signup_email_codes table failed:', e.message); }

  // ── Plans: Growth includes 3,000 orders a month (owner decision 2026-10-19; was 2,000) ──
  // Guarded so it runs once and never overrides a later change made in Super Admin › Plans
  try {
    await execute(`UPDATE plans SET max_orders_per_month = 3000 WHERE slug IN ('growth','professional') AND max_orders_per_month = 2000`);
    await execute(`UPDATE plans SET base_stops = 3000 WHERE slug IN ('growth','professional') AND base_stops = 2000`);
  } catch (e) { console.error('[Migrations] Growth plan limit update failed:', e.message); }

  console.log('Migrations completed');
}

async function createDefaultTenantAndAdmin() {
  // Ensure the default Traseallo tenant exists in the tenants table.
  // Delivery service users/admins are managed via the `users` table (see SQL migration).
  const [tenantExists] = await pool.execute("SELECT id FROM tenants WHERE slug = 'traseallo'");

  if (tenantExists.length === 0) {
    const trialEnds = new Date();
    trialEnds.setDate(trialEnds.getDate() + 365); // 1-year active period

    const [tenantResult] = await pool.execute(
      `INSERT INTO tenants (name, slug, subdomain, email, status, trial_ends_at, settings) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        'Traseallo',
        'traseallo',
        'traseallo',
        'info@traseallo.com',
        'active',
        trialEnds.toISOString().slice(0, 19).replace('T', ' '),
        JSON.stringify({ isPlatformOwner: true }),
      ]
    );
    const tenantId = tenantResult.insertId;
    console.log('Default tenant created: Traseallo (id=' + tenantId + ')');

    await execute(
      `INSERT INTO subscriptions (tenant_id, plan, status, max_users, features) VALUES (?, ?, ?, ?, ?)`,
      [tenantId, 'enterprise', 'active', 999, JSON.stringify({ all: true })]
    );
  }
}


export default pool;
