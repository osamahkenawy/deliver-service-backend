/**
 * Password helpers: CSPRNG temporary passwords + enumeration-safe login compare.
 */
import crypto from 'crypto';
import bcrypt from 'bcryptjs';

/* ── Temporary password generator ─────────────────────────────────
 * Used when an account is auto-provisioned (drivers, tenant admins).
 * Ambiguous characters (0/O, 1/l/I) are left out, and the symbol set avoids
 * < > & and quotes so the value survives sanitizeBody and HTML emails intact.
 */
const UPPER   = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER   = 'abcdefghijkmnpqrstuvwxyz';
const DIGITS  = '23456789';
const SYMBOLS = '!@#$%*?-';
const pick = (set) => set[crypto.randomInt(set.length)];

export function generateTempPassword(length = 12) {
  // Fail closed: anything that isn't a whole number >= 8 (NaN, strings, 3) gets the default.
  const len = Number.isInteger(length) && length >= 8 ? length : 12;
  const all = UPPER + LOWER + DIGITS + SYMBOLS;
  // Guarantee one of each class, fill the rest from the full alphabet, then shuffle.
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
  while (chars.length < len) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/* ── Login password check ─────────────────────────────────────────
 * Always does cost-12 worth of bcrypt work — against a fixed throwaway hash when no account
 * matched, and topped up with throwaway compares when the stored hash is an older, cheaper
 * one (cost 10/11) — so "unknown user", "wrong password" and "which hash cost this account
 * has" all take about the same time.
 * Callers must check the password BEFORE revealing inactive/unverified state.
 */
const TARGET_COST = 12;
const DUMMY_HASHES = {
  10: '$2a$10$SZOmxWqyi2R0arVe24Yt.uCr06r10Q4mjtWIN5mYz6FxGGwGNiTnS',
  11: '$2a$11$MB9kX67VZ1LVhod9Tt5b5ekJA.xxGC1BYDGhfoj9GUdgRkFqj1cx2',
  12: '$2a$12$s7kHGjFtj8KonTbpPklCyudgKXIzRLJguKyLvURw1NLfCkfIU1AQi',
};

export async function verifyLoginPassword(password, hash) {
  const hasHash = typeof hash === 'string' && hash.length > 0;
  const target = hasHash ? hash : DUMMY_HASHES[TARGET_COST];
  const pw = typeof password === 'string' ? password : String(password ?? '');
  let valid = false;
  try {
    valid = await bcrypt.compare(pw, target);
  } catch {
    valid = false;
  }
  // Pad cost r up to cost 12: 2^r + (2^r + 2^(r+1) + … + 2^11) = 2^12.
  let rounds = TARGET_COST;
  try { rounds = bcrypt.getRounds(target); } catch { /* not a bcrypt hash */ }
  for (let cost = rounds; cost < TARGET_COST; cost++) {
    if (DUMMY_HASHES[cost]) await bcrypt.compare(pw, DUMMY_HASHES[cost]).catch(() => false);
  }
  return hasHash && valid;
}
