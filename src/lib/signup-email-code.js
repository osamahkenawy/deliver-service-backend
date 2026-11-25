/**
 * Email codes for the three step signup (2026-11-06): the address is proved BEFORE the account
 * exists, so these are keyed by email, not by user (lib/signup-code.js still serves accounts made
 * on the old form). A correct code earns a one time ticket, and POST /api/public/signup-complete
 * spends the ticket to create the account. One row per address in signup_email_codes (created at
 * startup in lib/database.js); the codes and the ticket are only ever stored hashed.
 */
import crypto from 'crypto';
import { query, execute } from './database.js';
import { config } from '../config.js';

export const SIGNUP_EMAIL_CODE_MINUTES = 15;
export const SIGNUP_EMAIL_RESEND_S = 30;  // between two codes
const MAX_ATTEMPTS = 5;                   // tries per code, then a new code is needed
const TICKET_MINUTES = 60;                // time to fill in the workspace screen
// Only a backstop: anyone can ask for a code for any address, so a tight limit here would let a
// stranger lock someone out of their own signup. The limit on a caller is per IP (lib/rate-limits.js).
const MAX_CODES_PER_HOUR = 20;

// Plain ASCII addresses. To the mailer, commas, colons and comments turn one string into a list of
// recipients, and look-alike or zero width characters match real addresses in the LOWER() lookups.
// 100: users.username holds the email too, and that column is VARCHAR(100).
const EMAIL_SHAPE = /^[a-z0-9._%+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const MAX_EMAIL_LENGTH = 100;

// DATETIMEs are stored and read back as UTC 'YYYY-MM-DD HH:MM:SS' text (lib/database.js typeCast)
const sqlTime = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
const fromSql = (s) => new Date(`${String(s).replace(' ', 'T')}Z`);
const ago = (now, seconds) => sqlTime(new Date(now.getTime() - seconds * 1000));
const hashFor = (email, kind, value) =>
  crypto.createHmac('sha256', String(config.jwt.secret)).update(`signup-email:${kind}:${email}:${value}`).digest('hex');
const sameHash = (a, b) => {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

/** The trimmed, lower-cased address, or null when it isn't a usable email (or isn't a string). */
export function normaliseSignupEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= MAX_EMAIL_LENGTH && EMAIL_SHAPE.test(email) ? email : null;
}

/**
 * A new code for this address. The one before it keeps working until the new one expires: mail can
 * be slow, and someone who pressed Resend may well type the code that arrives first. Resolves to
 * { code, expiresAt }, or { error: 'cooldown', retryIn } / { error: 'limit' } when codes are
 * requested too often. The same limits apply whether or not the address has an account, so they
 * reveal nothing. Each path is one statement, so concurrent requests can't pass a limit together.
 */
export async function issueSignupEmailCode(email) {
  const now = new Date();
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  const expiresAt = new Date(now.getTime() + SIGNUP_EMAIL_CODE_MINUTES * 60 * 1000);
  const hash = hashFor(email, 'code', code);

  // Rows nobody finished with: once the code, the ticket and the hourly window have passed, a row
  // is just a stranger's address kept for nothing
  const dayAgo = ago(now, 24 * 60 * 60);
  execute(
    'DELETE FROM signup_email_codes WHERE email <> ? AND window_start < ? AND expires_at < ? AND (ticket_expires_at IS NULL OR ticket_expires_at < ?)',
    [email, dayAgo, dayAgo, dayAgo]
  ).catch((err) => console.error('[Signup] Could not clear old email codes:', err.message));

  const created = await execute(
    `INSERT IGNORE INTO signup_email_codes (email, code_hash, expires_at, attempts, last_sent_at, window_start, sent_in_window)
     VALUES (?, ?, ?, 0, ?, ?, 1)`,
    [email, hash, sqlTime(expiresAt), sqlTime(now), sqlTime(now)]
  );
  if (created.affectedRows === 1) return { code, expiresAt };

  // MySQL applies SET left to right, so each line reads the columns after it before they change
  const hourAgo = ago(now, 60 * 60);
  const updated = await execute(
    `UPDATE signup_email_codes SET
       prev_code_hash = IF(expires_at > ?, code_hash, NULL),
       code_hash = ?,
       expires_at = ?,
       attempts = 0,
       sent_in_window = IF(window_start > ?, sent_in_window + 1, 1),
       window_start = IF(window_start > ?, window_start, ?),
       last_sent_at = ?
     WHERE email = ? AND last_sent_at <= ? AND (window_start <= ? OR sent_in_window < ?)`,
    [sqlTime(now), hash, sqlTime(expiresAt), hourAgo, hourAgo, sqlTime(now), sqlTime(now),
      email, ago(now, SIGNUP_EMAIL_RESEND_S), hourAgo, MAX_CODES_PER_HOUR]
  );
  if (updated.affectedRows === 1) return { code, expiresAt };

  const [row] = await query('SELECT last_sent_at FROM signup_email_codes WHERE email = ?', [email]);
  if (!row) return issueSignupEmailCode(email); // someone else's purge or ticket took the row just now
  const waited = (now - fromSql(row.last_sent_at)) / 1000;
  if (waited < SIGNUP_EMAIL_RESEND_S) return { error: 'cooldown', retryIn: Math.max(1, Math.ceil(SIGNUP_EMAIL_RESEND_S - waited)) };
  return { error: 'limit' };
}

/** The email never left: lets the person ask again straight away, instead of after the wait. */
export async function releaseSignupEmailWait(email) {
  await execute('UPDATE signup_email_codes SET last_sent_at = ? WHERE email = ?', [ago(new Date(), SIGNUP_EMAIL_RESEND_S), email]);
}

/** 'ok' | 'invalid' | 'expired' | 'locked' | 'none'. */
export async function checkSignupEmailCode(email, code) {
  const [row] = await query('SELECT code_hash, prev_code_hash, expires_at FROM signup_email_codes WHERE email = ?', [email]);
  if (!row) return 'none';
  // The try is taken first, in one statement, so concurrent guesses can't get past the lock
  const taken = await execute('UPDATE signup_email_codes SET attempts = attempts + 1 WHERE email = ? AND attempts < ?', [email, MAX_ATTEMPTS]);
  if (taken.affectedRows !== 1) return 'locked';
  if (fromSql(row.expires_at) < new Date()) return 'expired';
  const hash = hashFor(email, 'code', String(code));
  if (sameHash(row.code_hash, hash) || sameHash(row.prev_code_hash, hash)) return 'ok';
  const [now] = await query('SELECT attempts FROM signup_email_codes WHERE email = ?', [email]);
  return now && now.attempts < MAX_ATTEMPTS ? 'invalid' : 'locked';
}

/** Proof that this address was verified: a fresh ticket, replacing any earlier one. */
export async function createSignupTicket(email) {
  const ticket = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + TICKET_MINUTES * 60 * 1000);
  await execute(
    'UPDATE signup_email_codes SET ticket_hash = ?, ticket_expires_at = ? WHERE email = ?',
    [hashFor(email, 'ticket', ticket), sqlTime(expiresAt), email]
  );
  return ticket;
}

/** Whether this ticket would be accepted right now, without using it up. */
export async function signupTicketIsValid(email, ticket) {
  const [row] = await query('SELECT ticket_hash, ticket_expires_at FROM signup_email_codes WHERE email = ?', [email]);
  if (!row?.ticket_hash || fromSql(row.ticket_expires_at) < new Date()) return false;
  return sameHash(row.ticket_hash, hashFor(email, 'ticket', String(ticket)));
}

/**
 * Uses the ticket up, on the caller's transaction, so it only counts if the account is really
 * created. One statement, so a double submit can only win once. True if the ticket was good.
 */
export async function spendSignupTicket(conn, email, ticket) {
  const [result] = await conn.query(
    'DELETE FROM signup_email_codes WHERE email = ? AND ticket_hash = ? AND ticket_expires_at > ?',
    [email, hashFor(email, 'ticket', String(ticket)), sqlTime(new Date())]
  );
  return result.affectedRows === 1;
}
