/**
 * Signup verification codes (owner, 2026-10-25): a 6-digit code goes to the new owner's WhatsApp
 * (Traseallo's own number, lib/platform-whatsapp.js) and into the verification email. Typing it on
 * the signup confirmation page verifies the account exactly like the email link does
 * (POST /api/public/verify-signup-code). One code per user at a time, kept hashed in signup_codes
 * (created at startup in lib/database.js).
 */
import crypto from 'crypto';
import { query, execute } from './database.js';
import { config } from '../config.js';

export const SIGNUP_CODE_MINUTES = 15;
const MAX_ATTEMPTS = 5;          // wrong tries per code, then a new code is needed
const RESEND_COOLDOWN_S = 60;    // between two codes
const MAX_CODES_PER_HOUR = 5;

// DATETIMEs are stored and read back as UTC 'YYYY-MM-DD HH:MM:SS' text (lib/database.js typeCast)
const sqlTime = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
const fromSql = (s) => new Date(`${String(s).replace(' ', 'T')}Z`);
const hashCode = (userId, code) =>
  crypto.createHmac('sha256', String(config.jwt.secret)).update(`${userId}:${code}`).digest('hex');

/**
 * A new code for this user, replacing any earlier one. Resolves to { code, expiresAt }, or
 * { error: 'cooldown' | 'limit' } when codes are requested too often (the caller still answers
 * generically, so this can't be used to probe accounts). `skipCooldown` is for a corrected email or
 * number: the code goes somewhere new, so the 60 s wait doesn't apply (the hourly cap still does).
 */
export async function issueSignupCode(userId, { skipCooldown = false } = {}) {
  const now = new Date();
  const [row] = await query('SELECT last_sent_at, window_start, sent_in_window FROM signup_codes WHERE user_id = ?', [userId]);
  let windowStart = now;
  let sentInWindow = 1;
  if (row) {
    if (!skipCooldown && now - fromSql(row.last_sent_at) < RESEND_COOLDOWN_S * 1000) return { error: 'cooldown' };
    if (now - fromSql(row.window_start) < 60 * 60 * 1000) {
      if (row.sent_in_window >= MAX_CODES_PER_HOUR) return { error: 'limit' };
      windowStart = fromSql(row.window_start);
      sentInWindow = row.sent_in_window + 1;
    }
  }
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  const expiresAt = new Date(now.getTime() + SIGNUP_CODE_MINUTES * 60 * 1000);
  await execute(
    `INSERT INTO signup_codes (user_id, code_hash, expires_at, attempts, last_sent_at, window_start, sent_in_window)
     VALUES (?, ?, ?, 0, ?, ?, ?)
     ON DUPLICATE KEY UPDATE code_hash = VALUES(code_hash), expires_at = VALUES(expires_at), attempts = 0,
       last_sent_at = VALUES(last_sent_at), window_start = VALUES(window_start), sent_in_window = VALUES(sent_in_window)`,
    [userId, hashCode(userId, code), sqlTime(expiresAt), sqlTime(now), sqlTime(windowStart), sentInWindow]
  );
  return { code, expiresAt };
}

/** 'ok' | 'invalid' | 'expired' | 'locked' | 'none' — a wrong guess counts toward the lock. */
export async function checkSignupCode(userId, code) {
  const [row] = await query('SELECT code_hash, expires_at, attempts FROM signup_codes WHERE user_id = ?', [userId]);
  if (!row) return 'none';
  if (row.attempts >= MAX_ATTEMPTS) return 'locked';
  if (fromSql(row.expires_at) < new Date()) return 'expired';
  const expected = Buffer.from(row.code_hash, 'hex');
  const given = Buffer.from(hashCode(userId, String(code)), 'hex');
  if (expected.length === given.length && crypto.timingSafeEqual(expected, given)) return 'ok';
  await execute('UPDATE signup_codes SET attempts = attempts + 1 WHERE user_id = ?', [userId]);
  return row.attempts + 1 >= MAX_ATTEMPTS ? 'locked' : 'invalid';
}

export async function clearSignupCode(userId) {
  await execute('DELETE FROM signup_codes WHERE user_id = ?', [userId]);
}

/** +971 50 123 4567 → +971 ••• •• 4567, for "we sent it to …" (no-break spaces: one line) */
export function maskPhone(phone) {
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.length < 8) return '';
  return `${digits.slice(0, 4)}\u00a0•••\u00a0••\u00a0${digits.slice(-4)}`;
}
