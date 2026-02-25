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
});

// Query helper
export async function query(sql, params = []) {
  const [results] = await pool.execute(sql, params);
  return results;
}

// Execute helper (for INSERT, UPDATE, DELETE)
export async function execute(sql, params = []) {
  const [result] = await pool.execute(sql, params);
  return result;
}

// Initialize database and tables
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
      address TEXT,
      city VARCHAR(100),
      country VARCHAR(100) DEFAULT 'UAE',
      timezone VARCHAR(50) DEFAULT 'Asia/Dubai',
      currency VARCHAR(10) DEFAULT 'AED',
      language VARCHAR(10) DEFAULT 'en',
      industry VARCHAR(100),
      company_size VARCHAR(50),
      status ENUM('active', 'trial', 'suspended', 'cancelled') DEFAULT 'trial',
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
      status ENUM('active', 'past_due', 'cancelled', 'paused') DEFAULT 'active',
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

  // Add driver_rating and driver_rated_at columns to orders if missing
  try {
    await execute(`ALTER TABLE orders ADD COLUMN driver_rating TINYINT UNSIGNED NULL COMMENT '1-5 star rating left by client'`);
    await execute(`ALTER TABLE orders ADD COLUMN driver_rated_at TIMESTAMP NULL`);
    console.log('Added driver_rating columns to orders');
  } catch (e) { /* columns already exist */ }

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

  console.log('Migrations completed');
}

async function createDefaultTenantAndAdmin() {
  // Ensure the default Trasealla tenant exists in the tenants table.
  // Delivery service users/admins are managed via the `users` table (see SQL migration).
  const [tenantExists] = await pool.execute("SELECT id FROM tenants WHERE slug = 'trasealla'");

  if (tenantExists.length === 0) {
    const trialEnds = new Date();
    trialEnds.setDate(trialEnds.getDate() + 365); // 1-year active period

    const [tenantResult] = await pool.execute(
      `INSERT INTO tenants (name, slug, subdomain, email, status, trial_ends_at, settings) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        'Trasealla',
        'trasealla',
        'trasealla',
        'info@trasealla.com',
        'active',
        trialEnds.toISOString().slice(0, 19).replace('T', ' '),
        JSON.stringify({ isPlatformOwner: true }),
      ]
    );
    const tenantId = tenantResult.insertId;
    console.log('Default tenant created: Trasealla (id=' + tenantId + ')');

    await execute(
      `INSERT INTO subscriptions (tenant_id, plan, status, max_users, features) VALUES (?, ?, ?, ?, ?)`,
      [tenantId, 'enterprise', 'active', 999, JSON.stringify({ all: true })]
    );
  }
}


export default pool;
