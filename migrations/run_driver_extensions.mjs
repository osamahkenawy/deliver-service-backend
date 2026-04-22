/**
 * Idempotent runner for 2026_04_22_driver_extensions.sql
 * Creates: driver_documents (M1), driver_refresh_tokens (S5),
 *          driver_app_versions (DM11), drivers.phone_verified (S4).
 *
 * Usage:  node delivery-service-backend/migrations/run_driver_extensions.mjs
 */
import 'dotenv/config';
import { execute, query } from '../src/lib/database.js';

const DDL = {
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
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `,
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
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `,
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
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `,
};

async function ensureColumn(table, column, definition) {
  const rows = await query(
    `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if (rows[0].cnt > 0) {
    console.log(`  = ${table}.${column} (exists)`);
    return false;
  }
  await execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  console.log(`  + ${table}.${column}`);
  return true;
}

async function main() {
  for (const [name, ddl] of Object.entries(DDL)) {
    await execute(ddl);
    console.log(`  ✓ table ${name}`);
  }
  await ensureColumn('drivers', 'phone_verified',    'TINYINT(1) NOT NULL DEFAULT 1');
  await ensureColumn('drivers', 'phone_verified_at', 'DATETIME DEFAULT NULL');
  console.log('\n✓ Driver extensions migration complete.');
  process.exit(0);
}

main().catch(err => {
  console.error('✗ Migration failed:', err);
  process.exit(1);
});
