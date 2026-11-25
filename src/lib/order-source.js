/**
 * order-source.js — orders.reference_id (the customer's own order number) and orders.created_via
 * ('api', 'import', 'import_history'), used by API v1, Import and the plan's monthly order count.
 * fix_columns.sql defined them but never ran on every database (production lacked them on
 * 2026-11-02), so they are added here: once at startup, again on first use if that failed.
 * Callers that only filter on them get false when they still aren't there and leave the filter out.
 */
import { query, execute } from './database.js';

let ready = null;

export function ensureOrderSourceColumns() {
  if (!ready) {
    ready = (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const cols = new Set((await query(
            `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME IN ('reference_id', 'created_via', 'recipient_phone_alt')`
          )).map(r => r.c));
          if (!cols.has('reference_id')) {
            await execute('ALTER TABLE orders ADD COLUMN reference_id VARCHAR(255) DEFAULT NULL');
            console.log('[DB] orders.reference_id added');
          }
          if (!cols.has('created_via')) {
            await execute('ALTER TABLE orders ADD COLUMN created_via VARCHAR(50) DEFAULT NULL');
            console.log('[DB] orders.created_via added');
          }
          // The customer's second number (release 1.3, the New order sheet)
          if (!cols.has('recipient_phone_alt')) {
            await execute('ALTER TABLE orders ADD COLUMN recipient_phone_alt VARCHAR(50) DEFAULT NULL');
            console.log('[DB] orders.recipient_phone_alt added');
          }
          const [idx] = await query(
            `SELECT 1 AS ok FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND INDEX_NAME = 'idx_orders_tenant_ref' LIMIT 1`
          );
          if (!idx) await execute('ALTER TABLE orders ADD INDEX idx_orders_tenant_ref (tenant_id, reference_id)');
          return true;
        } catch (err) {
          console.error(`[DB] orders.reference_id / created_via (try ${attempt}):`, err.message);
          await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      }
      ready = null; // the next use tries again
      return false;
    })();
  }
  return ready;
}
