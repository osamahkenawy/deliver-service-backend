/**
 * Shared helpers for driver-related endpoints.
 * Used to centralize phone validation, status whitelisting and tenant checks.
 */

export const VALID_DRIVER_STATUSES = ['available', 'busy', 'on_break', 'offline'];

/**
 * Best-effort E.164-ish phone validator.
 * Accepts +<digits> with 8–15 digits after the country code (E.164 max length).
 * Strips spaces, dashes and parens before checking.
 *
 * NOTE: We intentionally do not pull in libphonenumber-js to keep the dependency
 * footprint small; the regex below is much stricter than the previous
 * /^\+?\d{7,20}$/ used in routes/drivers.js.
 */
export function validatePhone(phone) {
  if (!phone || typeof phone !== 'string') return { ok: false, message: 'Phone is required' };
  const cleaned = phone.replace(/[\s\-().]/g, '');
  // Must start with + and have 8–15 digits (E.164)
  if (!/^\+\d{8,15}$/.test(cleaned)) {
    return { ok: false, message: 'Phone must be in international format, e.g. +971501234567' };
  }
  // Reject obvious junk like all-zero or all-same-digit numbers
  const digitsOnly = cleaned.slice(1);
  if (/^0+$/.test(digitsOnly) || /^(\d)\1+$/.test(digitsOnly)) {
    return { ok: false, message: 'Phone number looks invalid' };
  }
  return { ok: true, value: cleaned };
}

/** Whitelist a status string against VALID_DRIVER_STATUSES. */
export function validateStatus(status) {
  if (!VALID_DRIVER_STATUSES.includes(status)) {
    return { ok: false, message: `Invalid status. Must be one of: ${VALID_DRIVER_STATUSES.join(', ')}` };
  }
  return { ok: true, value: status };
}

/**
 * Verify the given driver row belongs to the requesting tenant.
 * Returns the driver row or null.
 */
export async function loadTenantDriver({ query }, tenantId, driverId) {
  if (!driverId || !tenantId) return null;
  const [driver] = await query('SELECT * FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  return driver || null;
}
