/**
 * Super admin second sign in step (SA-D9, docs/super-admin-2026-11): after the password, a 6 digit code sent to the
 * super admin's own email. Off until the super admin turns it on in System › Health › Sign in safety, which itself
 * needs a code from that email, so a wrong address can't lock the account out.
 *
 * A login code works for 10 minutes and 5 tries; a new one can be asked for once a minute.
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { query, execute } from './database.js';
import { config } from '../config.js';
import { sendEmail } from './email.js';
import { emailKit } from './email-kit.js';

export const CODE_MINUTES = 10;
export const MAX_TRIES = 5;
const RESEND_SECONDS = 60;

let ready = null;
export function ensureTwoStepSchema() {
  ready ||= (async () => {
    try { await execute('ALTER TABLE super_admins ADD COLUMN two_step TINYINT(1) NOT NULL DEFAULT 0'); } catch (e) {
      if (!/Duplicate column/i.test(e.message)) throw e;
    }
    await execute(`CREATE TABLE IF NOT EXISTS sa_login_codes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      admin_id INT NOT NULL,
      purpose VARCHAR(16) NOT NULL,
      code_hash CHAR(64) NOT NULL,
      tries INT NOT NULL DEFAULT 0,
      expires_at DATETIME NOT NULL,
      used_at DATETIME DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_admin (admin_id, purpose)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

const hash = (code) => crypto.createHmac('sha256', String(config.jwt.secret)).update(String(code)).digest('hex');
const sqlDate = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

export function emailHint(email) {
  const [user, domain] = String(email || '').split('@');
  if (!domain) return '';
  return `${user.slice(0, 2)}${'*'.repeat(Math.max(2, user.length - 2))}@${domain}`;
}

function codeEmail({ code, purpose }) {
  const k = emailKit('en');
  const what = { login: 'sign in to the super admin', enable: 'turn on the second sign in step', disable: 'turn off the second sign in step' }[purpose] || 'continue';
  const subject = `Your Traseallo super admin code is ${code}`;
  const preheader = `Use it to ${what}. It works for ${CODE_MINUTES} minutes.`;
  const body = [
    k.h1('Your super admin code'),
    k.p(`Type this code to ${what}.`),
    k.code({ code, note: `Works for ${CODE_MINUTES} minutes` }),
    k.callout('Did not try to sign in? Someone may know your password. Change it and tell the team.', 'warning'),
  ].join('\n');
  return { subject, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** Make a code, email it, and return the code row id. Throws { status, message } when it can't. */
export async function sendCode(admin, purpose) {
  await ensureTwoStepSchema();
  if (!admin?.email) throw Object.assign(new Error('This account has no email address'), { status: 400 });
  const [recent] = await query(
    `SELECT id FROM sa_login_codes WHERE admin_id = ? AND purpose = ? AND used_at IS NULL AND expires_at > NOW()
        AND created_at >= DATE_SUB(NOW(), INTERVAL ? SECOND) LIMIT 1`,
    [admin.id, purpose, RESEND_SECONDS]);
  if (recent) throw Object.assign(new Error('A code was just sent. Wait a minute before asking for another.'), { status: 429 });
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await execute('UPDATE sa_login_codes SET used_at = NOW() WHERE admin_id = ? AND purpose = ? AND used_at IS NULL', [admin.id, purpose]);
  const r = await execute(
    'INSERT INTO sa_login_codes (admin_id, purpose, code_hash, expires_at) VALUES (?, ?, ?, ?)',
    [admin.id, purpose, hash(code), sqlDate(new Date(Date.now() + CODE_MINUTES * 60000))]);
  const mail = codeEmail({ code, purpose });
  const sent = await sendEmail({ to: admin.email, subject: mail.subject, html: mail.html, fromName: 'Traseallo' });
  if (sent && sent.success === false) {
    await execute('UPDATE sa_login_codes SET used_at = NOW() WHERE id = ?', [r.insertId]);
    throw Object.assign(new Error('The code email could not be sent. Try again in a minute.'), { status: 502 });
  }
  return r.insertId;
}

/** True when the code is right. Counts tries; a used, old or over-tried code never works. */
export async function checkCode(adminId, purpose, code) {
  await ensureTwoStepSchema();
  const [row] = await query(
    `SELECT id, code_hash, tries FROM sa_login_codes
      WHERE admin_id = ? AND purpose = ? AND used_at IS NULL AND expires_at > NOW()
      ORDER BY id DESC LIMIT 1`, [adminId, purpose]);
  if (!row || row.tries >= MAX_TRIES) return { ok: false, reason: 'expired' };
  const clean = String(code || '').replace(/\D/g, '');
  const good = clean.length === 6 && crypto.timingSafeEqual(Buffer.from(hash(clean)), Buffer.from(row.code_hash));
  if (!good) {
    await execute('UPDATE sa_login_codes SET tries = tries + 1 WHERE id = ?', [row.id]);
    return { ok: false, reason: row.tries + 1 >= MAX_TRIES ? 'expired' : 'wrong', left: MAX_TRIES - row.tries - 1 };
  }
  await execute('UPDATE sa_login_codes SET used_at = NOW() WHERE id = ?', [row.id]);
  return { ok: true };
}

/** After a right password: does this account need the code? */
export async function needsTwoStep(adminId) {
  try {
    await ensureTwoStepSchema();
    const [row] = await query('SELECT two_step FROM super_admins WHERE id = ?', [adminId]);
    return !!row?.two_step;
  } catch (e) {
    console.error('[SA two step] check failed:', e.message);
    return false;
  }
}

/** A short lived ticket that says "the password was right", traded for a token with the code */
export const challengeFor = (admin) => jwt.sign({ id: admin.id, type: 'super_admin_challenge' }, config.jwt.secret, { expiresIn: `${CODE_MINUTES}m` });

export function readChallenge(challenge) {
  try {
    const d = jwt.verify(String(challenge || ''), config.jwt.secret);
    return d.type === 'super_admin_challenge' ? d : null;
  } catch { return null; }
}

export const superAdminToken = (admin) =>
  jwt.sign({ id: admin.id, username: admin.username, type: 'super_admin', role: admin.role }, config.jwt.secret, { expiresIn: '24h' });

export const publicUser = (admin) => ({
  id: admin.id, username: admin.username, email: admin.email, full_name: admin.full_name, role: admin.role, type: 'super_admin',
});
