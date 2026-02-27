/**
 * Audit Log Helper (#93)
 *
 * Shared utility to record actions across all financial modules.
 * Logs: action, entity_type, entity_id, old/new values, user, IP.
 */
import { execute } from './database.js';

/**
 * Log an audit event.
 *
 * @param {object} params
 * @param {number} params.tenantId
 * @param {number} [params.userId]
 * @param {string} params.action     — e.g. 'order.update', 'wallet.withdraw'
 * @param {string} params.entityType — e.g. 'order', 'invoice', 'wallet'
 * @param {number} [params.entityId]
 * @param {*}      [params.oldValue]
 * @param {*}      [params.newValue]
 * @param {string} [params.ip]
 * @param {string} [params.userAgent]
 */
export async function logAudit({ tenantId, userId, action, entityType, entityId, oldValue, newValue, ip, userAgent }) {
  try {
    await execute(
      `INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, old_value, new_value, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tenantId,
        userId || null,
        action,
        entityType,
        entityId || null,
        oldValue ? JSON.stringify(oldValue) : null,
        newValue ? JSON.stringify(newValue) : null,
        ip || null,
        userAgent ? userAgent.substring(0, 500) : null,
      ]
    );
  } catch (e) {
    // Don't let audit failures break the main flow
    console.error('[Audit] Failed to log:', e.message);
  }
}

export default logAudit;
