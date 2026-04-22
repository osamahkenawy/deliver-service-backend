/**
 * Idempotent migration to add composite indexes for the Drivers module (P3).
 * Mirrors migrations/2026_04_22_drivers_perf_indexes.sql but works on any MySQL
 * version (the IF NOT EXISTS variant requires MySQL 8.0.29+).
 *
 * Usage:  node delivery-service-backend/migrations/run_drivers_perf_indexes.mjs
 */
import 'dotenv/config';
import { execute } from '../src/lib/database.js';

const indexes = [
  ['drivers',          'idx_drivers_tenant_status',         '(tenant_id, status)'],
  ['drivers',          'idx_drivers_tenant_active',         '(tenant_id, is_active)'],
  ['drivers',          'idx_drivers_tenant_zone',           '(tenant_id, zone_id)'],
  ['drivers',          'idx_drivers_user',                  '(user_id)'],
  ['drivers',          'idx_drivers_phone',                 '(phone)'],
  ['driver_locations', 'idx_dl_driver_recorded',            '(driver_id, recorded_at)'],
  ['driver_locations', 'idx_dl_recorded',                   '(recorded_at)'],
  ['orders',           'idx_orders_tenant_driver_status',   '(tenant_id, driver_id, status)'],
  ['orders',           'idx_orders_driver_created',         '(driver_id, created_at)'],
  ['driver_earnings',  'idx_de_tenant_driver',              '(tenant_id, driver_id)'],
  ['driver_earnings',  'idx_de_status',                     '(tenant_id, status)'],
];

async function main() {
  let added = 0, skipped = 0;
  for (const [table, name, cols] of indexes) {
    try {
      await execute(`ALTER TABLE ${table} ADD INDEX ${name} ${cols}`);
      added++;
      console.log(`  + ${table}.${name}`);
    } catch (e) {
      if (e.code === 'ER_DUP_KEYNAME' || /Duplicate key name/i.test(e.message || '')) {
        skipped++;
        console.log(`  - ${table}.${name} (already exists)`);
      } else {
        console.error(`  ! ${table}.${name}: ${e.message}`);
      }
    }
  }
  console.log(`\nDone. Added ${added}, skipped ${skipped}.`);
  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
