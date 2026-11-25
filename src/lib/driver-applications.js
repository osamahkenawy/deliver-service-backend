/*
 * driver_applications: ONE schema (release 1.1, N8).
 * Two places used to create this table differently. The super admin module (at startup) made it without
 * password_hash, preferred_company and reviewed_by, while POST /driver-app/apply inserts those columns, and
 * its repair used `ADD COLUMN IF NOT EXISTS`, which MySQL does not have, so every application failed. The
 * other way round (table made by /apply), the super admin's manual entry failed on password_hash NOT NULL.
 * This makes the union of both, adds what is missing, lets password_hash be empty and keeps every row.
 */
import { query, execute } from './database.js';

let ready = null;

const COLUMNS = [
  ['phone', 'VARCHAR(50) NULL'],
  ['password_hash', 'VARCHAR(255) NULL'],
  ['vehicle_type', 'VARCHAR(100) NULL'],
  ['preferred_company', 'VARCHAR(200) NULL'],
  ['notes', 'TEXT NULL'],
  ['reviewed_by', 'INT NULL'],
  ['assigned_tenant_id', 'INT NULL'],
];

export function ensureDriverApplications() {
  if (!ready) {
    ready = (async () => {
      await execute(`
        CREATE TABLE IF NOT EXISTS driver_applications (
          id                 INT AUTO_INCREMENT PRIMARY KEY,
          full_name          VARCHAR(200) NOT NULL,
          email              VARCHAR(200) NOT NULL,
          phone              VARCHAR(50)  NULL,
          password_hash      VARCHAR(255) NULL,
          vehicle_type       VARCHAR(100) NULL,
          preferred_company  VARCHAR(200) NULL,
          notes              TEXT         NULL,
          status             ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
          reviewed_by        INT          NULL,
          assigned_tenant_id INT          NULL,
          created_at         TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at         TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_status (status),
          INDEX idx_email  (email)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const rows = await query(
        `SELECT COLUMN_NAME AS c, IS_NULLABLE AS n FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'driver_applications'`);
      const have = new Map(rows.map(r => [r.c, r.n]));
      for (const [col, def] of COLUMNS) {
        if (!have.has(col)) {
          await execute(`ALTER TABLE driver_applications ADD COLUMN ${col} ${def}`);
          console.log(`[DB] driver_applications.${col} added`);
        }
      }
      if (have.get('password_hash') === 'NO') {
        await execute('ALTER TABLE driver_applications MODIFY COLUMN password_hash VARCHAR(255) NULL');
        console.log('[DB] driver_applications.password_hash may be empty now (super admin entries)');
      }
    })().catch((e) => { ready = null; console.error('[DB] driver_applications:', e.message); });
  }
  return ready;
}
