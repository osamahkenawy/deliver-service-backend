/**
 * order-prefix.js: the start of a company's order numbers (owner, Nov 16 2026: "order number it should start based on
 * company name not TRAS. Order Number VEL-..."). Velora Delivery Services LLC numbers its orders VEL-20261116-4821.
 *
 * The prefix is kept in settings (key order_prefix) the first time the company makes an order after this release, so a
 * company that later renames itself keeps the numbers it started with. Settings › General › Order numbers changes it
 * (GET/PUT /api/settings/order-number). Orders made before keep their numbers: nothing here rewrites an order.
 *
 *   derivePrefix(name, slug)   the first 3 letters of the name (accents folded, letters A to Z only), else of the slug,
 *                              else ORD
 *   cleanPrefix(value)         'vel ' -> 'VEL'; null when it isn't 2 to 6 letters or digits starting with a letter
 *   orderPrefix(tenantId)      the company's prefix, saved on first use (cached for a few minutes)
 *   orderPrefixState(tenantId) { prefix, saved, suggested, example } for Settings
 *   setOrderPrefix(tenantId, value) validates and saves; throws PrefixError(400, 'BAD_PREFIX')
 */
import { query, execute } from './database.js';

export const FALLBACK_PREFIX = 'ORD';
const KEY = 'order_prefix';
const TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // tenantId -> { prefix, at }

export class PrefixError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** Letters A to Z of a text, accents folded ('Élan' -> 'ELAN'); other scripts give nothing */
const latinLetters = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z]/g, '');

/** The prefix a company starts with: 3 letters of its name, else of its slug, else ORD. Two letters stand when that is all */
export function derivePrefix(name, slug) {
  for (const src of [name, slug]) {
    const letters = latinLetters(src);
    if (letters.length >= 2) return letters.slice(0, 3);
  }
  return FALLBACK_PREFIX;
}

/** A prefix typed in Settings, upper case: 2 to 6 letters or digits, the first a letter; else null */
export function cleanPrefix(value) {
  const v = String(value ?? '').trim().toUpperCase();
  return /^[A-Z][A-Z0-9]{1,5}$/.test(v) ? v : null;
}

async function savedPrefix(tenantId) {
  const [row] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, KEY]);
  return cleanPrefix(row?.value);
}

async function suggestedPrefix(tenantId) {
  const [t] = await query('SELECT name, slug FROM tenants WHERE id = ?', [tenantId]);
  return derivePrefix(t?.name, t?.slug);
}

/** The company's prefix. The first call after this release saves the one made from the name, so a rename keeps it */
export async function orderPrefix(tenantId) {
  const hit = cache.get(tenantId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.prefix;
  let prefix = await savedPrefix(tenantId);
  if (!prefix) {
    prefix = await suggestedPrefix(tenantId);
    // Two orders at once both save it: the second write changes nothing (same name, same prefix)
    await execute(
      "INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, 'string') ON DUPLICATE KEY UPDATE `value` = `value`",
      [tenantId, KEY, prefix]);
    prefix = (await savedPrefix(tenantId)) || prefix;
  }
  cache.set(tenantId, { prefix, at: Date.now() });
  return prefix;
}

/** For Settings: the prefix in use (or the one the next order will save), whether it is saved, and an example number */
export async function orderPrefixState(tenantId, { day = null } = {}) {
  const saved = await savedPrefix(tenantId);
  const suggested = await suggestedPrefix(tenantId);
  const prefix = saved || suggested;
  return { prefix, saved: !!saved, suggested, example: `${prefix}-${day || '20261116'}-4821` };
}

/** Settings › General › Order numbers: the next orders start with `value`. Old orders keep theirs */
export async function setOrderPrefix(tenantId, value) {
  const prefix = cleanPrefix(value);
  if (!prefix) throw new PrefixError(400, 'BAD_PREFIX', 'Use 2 to 6 letters or digits, starting with a letter');
  const before = await savedPrefix(tenantId);
  await execute(
    "INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, 'string') ON DUPLICATE KEY UPDATE `value` = ?, `type` = 'string'",
    [tenantId, KEY, prefix, prefix]);
  cache.delete(tenantId);
  return { prefix, before };
}

/** Tests and the settings route: read it again next time */
export function forgetOrderPrefix(tenantId) { cache.delete(tenantId); }
