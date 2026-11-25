/**
 * Seed default credentials for Trasealla Solutions Platform
 * Run: SEED_ADMIN_PASSWORD=... SEED_SUPERADMIN_PASSWORD=... node src/seeds/seed-defaults.mjs
 *
 * Accounts created (INSERT IGNORE — existing accounts are left untouched):
 *  - Delivery login  (/login):             admin / $SEED_ADMIN_PASSWORD
 *  - Super admin     (/super-admin/login): info@traseallo.com / $SEED_SUPERADMIN_PASSWORD
 * Passwords come from the environment only — never hard-code or print them here.
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import { validatePassword } from '../lib/validation.js';

const adminPassword = process.env.SEED_ADMIN_PASSWORD;
const superPassword = process.env.SEED_SUPERADMIN_PASSWORD;
for (const [name, value] of [['SEED_ADMIN_PASSWORD', adminPassword], ['SEED_SUPERADMIN_PASSWORD', superPassword]]) {
  const pw = validatePassword(value);
  if (!pw.ok) {
    console.error(`${name}: ${value ? pw.message : 'not set'} — set it in the environment and re-run.`);
    process.exit(1);
  }
}

const conn = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || 'RootPassword123!',
  database: process.env.DB_NAME || 'traseallo_delivery',
  multipleStatements: true,
});

try {
  // 1. Ensure Enterprise plan exists
  await conn.execute(`
    INSERT IGNORE INTO plans (name, slug, max_drivers, max_orders_per_month, price_aed, features)
    VALUES (?, ?, ?, ?, ?, ?)
  `, ['Enterprise', 'enterprise', 999, 999999, 0.00, '["all_features","dedicated_support","custom_integration","api_access"]']);
  console.log('✓ Plan ready');

  // 2. Get plan id
  const [plans] = await conn.execute('SELECT id FROM plans WHERE slug = ? LIMIT 1', ['enterprise']);
  const planId = plans[0]?.id;

  // 3. Ensure default tenant exists
  await conn.execute(`
    INSERT IGNORE INTO tenants (id, name, slug, status, phone, email, city, country)
    VALUES (1, 'Trasealla Solutions', 'traseallo', 'active', '+971500000000', 'admin@traseallo.com', 'Dubai', 'UAE')
  `);
  console.log('✓ Default tenant ready (id=1, Trasealla Solutions)');

  // 4. Ensure super_admins table exists
  await conn.execute(`
    CREATE TABLE IF NOT EXISTS super_admins (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(100) NOT NULL UNIQUE,
      email VARCHAR(255) NOT NULL UNIQUE,
      password VARCHAR(255) NOT NULL,
      full_name VARCHAR(255),
      role ENUM('super_admin','support') DEFAULT 'super_admin',
      permissions JSON,
      is_active BOOLEAN DEFAULT TRUE,
      last_login TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  console.log('✓ super_admins table ready');

  // 5. Hash passwords
  const adminHash = await bcrypt.hash(adminPassword, 12);
  const superHash = await bcrypt.hash(superPassword, 12);

  // 6. Insert admin user
  await conn.execute(`
    INSERT IGNORE INTO users (tenant_id, full_name, username, email, password, role, is_active, is_owner)
    VALUES (1, 'Traseallo Admin', 'admin', 'admin@traseallo.com', ?, 'admin', TRUE, TRUE)
  `, [adminHash]);
  console.log('✓ Admin user ready  → username: admin');

  // 7. Insert super admin
  await conn.execute(`
    INSERT IGNORE INTO super_admins (username, email, password, full_name, role, is_active)
    VALUES ('superadmin', 'info@traseallo.com', ?, 'Super Admin', 'super_admin', TRUE)
  `, [superHash]);
  console.log('✓ Super admin ready → email: info@traseallo.com');

  // 8. Print final state
  const [users] = await conn.execute('SELECT id, username, email, role FROM users');
  const [supers] = await conn.execute('SELECT id, username, email, role FROM super_admins');
  console.log('\n=== Users ===');
  console.table(users);
  console.log('\n=== Super Admins ===');
  console.table(supers);

} catch (err) {
  console.error('Seed error:', err.message);
} finally {
  await conn.end();
}
