/**
 * MODULE E — API Key Authentication Middleware
 * 
 * Authenticates external requests via API key instead of JWT.
 * Supports two header formats:
 *   - X-API-Key: td_XXXX
 *   - Authorization: Bearer td_XXXX
 * 
 * Sets req.tenantId, req.apiKeyId, req.apiKeyName, req.apiPermissions
 * on successful auth. Updates last_used_at asynchronously.
 */

import { query, execute } from '../lib/database.js';
import crypto from 'crypto';
import { ensureShipperColumns, shipperOf, shipperName, SHIPPER_PERMISSIONS, SHIPPER_KEY_PREFIX } from '../lib/shipper-keys.js';

const isKey = (k) => typeof k === 'string' && (k.startsWith('td_') || k.startsWith(SHIPPER_KEY_PREFIX));

// ── Permission map ────────────────────────────────────────────
// Frontend sends 'read', 'write', 'full' but DB stores JSON array
const PERM_EXPAND = {
  read:  ['orders:read', 'tracking:read'],
  write: ['orders:read', 'orders:write', 'tracking:read'],
  full:  ['orders:read', 'orders:write', 'tracking:read', 'tracking:write',
           'clients:read', 'clients:write', 'drivers:read', 'webhooks:manage'],
};

/**
 * Extract API key from request headers.
 * Returns null if no key found or key doesn't start with td_ prefix.
 */
function extractApiKey(req) {
  // 1. X-API-Key header (preferred)
  const xKey = req.headers['x-api-key'];
  if (isKey(xKey)) return xKey;

  // 2. Authorization: Bearer td_XXXX
  const authHeader = req.headers.authorization;
  if (authHeader) {
    const parts = authHeader.split(' ');
    if (parts.length === 2 && parts[0] === 'Bearer' && isKey(parts[1])) {
      return parts[1];
    }
  }

  return null;
}

/**
 * Resolve a permission value (could be string shorthand or JSON array)
 * into a normalised array of permission strings.
 */
function resolvePermissions(raw) {
  if (!raw) return PERM_EXPAND.read; // default read-only

  // Already an array
  if (Array.isArray(raw)) return raw;

  // JSON string
  if (typeof raw === 'string') {
    // Simple shorthand: 'read', 'write', 'full'
    if (PERM_EXPAND[raw]) return PERM_EXPAND[raw];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      // Handle {"read": true, ...} style (shouldn't happen but defensive)
      return Object.keys(parsed).filter(k => parsed[k]);
    } catch {
      return PERM_EXPAND.read;
    }
  }

  return PERM_EXPAND.read;
}

/**
 * Main API-key auth middleware.
 * Use on /api/v1/* routes. Rejects if no valid key found.
 */
export async function apiKeyAuth(req, res, next) {
  const apiKey = extractApiKey(req);

  if (!apiKey) {
    return res.status(401).json({
      success: false,
      message: 'API key required. Pass X-API-Key header or Authorization: Bearer td_XXXX',
    });
  }

  try {
    const api_key_hash = crypto.createHash('sha256').update(apiKey).digest('hex');
    await ensureShipperColumns();
    // ak.* so a key keeps working on a database that has no client_id column yet
    const [keyRow] = await query(
      `SELECT ak.*, t.status AS tenant_status, t.name AS tenant_name
       FROM api_keys ak
       JOIN tenants t ON ak.tenant_id = t.id
       WHERE ak.api_key = ?`, [api_key_hash]
    );

    if (!keyRow) {
      return res.status(401).json({ success: false, message: 'Invalid API key' });
    }

    if (!keyRow.is_active) {
      return res.status(403).json({ success: false, message: 'API key has been revoked' });
    }

    // Check expiry
    if (keyRow.expires_at && new Date(keyRow.expires_at) < new Date()) {
      return res.status(403).json({ success: false, message: 'API key has expired' });
    }

    // Check tenant is active
    if (!['active', 'trial'].includes(keyRow.tenant_status)) {
      return res.status(403).json({
        success: false,
        message: `Tenant account is ${keyRow.tenant_status}. API access is disabled.`,
      });
    }

    // A key that belongs to one shipper (docs/shipper-api-2026-11-23): only that shipper's orders, never more than
    // send, read and track, and only while the shipper is still the company's and switched on
    let shipper = null;
    if (keyRow.client_id) {
      // Only with the routes that limit a shipper key to its own orders: never served by an older api-v1.js
      const v1 = await import('../routes/api-v1.js').catch(() => ({}));
      if (v1.SHIPPER_SCOPE !== 1) {
        return res.status(503).json({ success: false, code: 'SHIPPER_KEYS_UNAVAILABLE', message: 'Shipper keys are not available right now. Ask the courier' });
      }
      shipper = await shipperOf(keyRow.tenant_id, keyRow.client_id);
      if (!shipper) {
        return res.status(403).json({ success: false, code: 'SHIPPER_GONE', message: 'This API key belongs to a shipper who is no longer on the courier\'s list' });
      }
      if (!shipper.is_active) {
        return res.status(403).json({ success: false, code: 'SHIPPER_OFF', message: 'This shipper account is switched off. Ask the courier to switch it on again' });
      }
    }

    // Populate request context
    req.tenantId       = keyRow.tenant_id;
    req.tenantName     = keyRow.tenant_name;
    req.apiKeyId       = keyRow.id;
    req.apiKeyName     = keyRow.name;
    req.apiPermissions = resolvePermissions(keyRow.permissions);
    if (shipper) req.apiPermissions = req.apiPermissions.filter(p => SHIPPER_PERMISSIONS.includes(p));
    req.apiClientId    = shipper ? shipper.id : null;
    req.apiClient      = shipper ? { ...shipper, name: shipperName(shipper) } : null;
    req.isApiKey       = true;

    // Synthetic user object so downstream route handlers work
    req.user = {
      id: 0,
      tenant_id: keyRow.tenant_id,
      role: 'api',
      username: `api:${keyRow.name}`,
      full_name: keyRow.name,
      is_active: true,
      permissions: {},
    };

    // Fire-and-forget: update last_used_at, request_count, last_used_ip
    const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || null;
    execute(
      'UPDATE api_keys SET last_used_at = NOW(), request_count = COALESCE(request_count, 0) + 1, last_used_ip = ? WHERE id = ?',
      [clientIp, keyRow.id]
    ).catch(() => {});

    next();
  } catch (err) {
    console.error('[api-key-auth] Error:', err.message);
    return res.status(500).json({ success: false, message: 'API authentication error' });
  }
}

/**
 * Permission check middleware factory.
 * Usage: requireApiPermission('orders:write')
 * Must run AFTER apiKeyAuth.
 */
export function requireApiPermission(...perms) {
  return (req, res, next) => {
    // If not API key auth (e.g., JWT user), skip this check
    if (!req.isApiKey) return next();

    const granted = req.apiPermissions || [];
    const missing = perms.filter(p => !granted.includes(p));

    if (missing.length > 0) {
      return res.status(403).json({
        success: false,
        message: `API key lacks required permissions: ${missing.join(', ')}`,
        required: perms,
        granted,
      });
    }
    next();
  };
}

export default apiKeyAuth;
