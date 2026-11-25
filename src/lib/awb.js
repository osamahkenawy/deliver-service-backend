import { query, execute } from './database.js';

/**
 * Generate next sequential AWB number for a tenant.
 * Format: AWB-{TENANT_CODE}-{SEQUENCE_ZERO_PADDED}
 * (Shared by the order routes and the pickup assignment, which can be the first step of an order.)
 */
export async function generateAWB(tenantId) {
  // Get or create tenant code
  const [tenant] = await query('SELECT id, name FROM tenants WHERE id = ?', [tenantId]);
  const tenantCode = (tenant?.name || 'TRS').replace(/[^A-Z0-9]/gi, '').substring(0, 5).toUpperCase() || 'TRS';

  // Atomic increment using LAST_INSERT_ID to avoid race conditions
  await execute(
    `INSERT INTO awb_sequences (tenant_id, last_sequence, tenant_code)
     VALUES (?, LAST_INSERT_ID(1), ?)
     ON DUPLICATE KEY UPDATE last_sequence = LAST_INSERT_ID(last_sequence + 1), tenant_code = VALUES(tenant_code)`,
    [tenantId, tenantCode]
  );
  const [seq] = await query('SELECT LAST_INSERT_ID() as last_sequence');
  const seqNum = String(seq.last_sequence).padStart(7, '0');
  return `AWB-${tenantCode}-${seqNum}`;
}
