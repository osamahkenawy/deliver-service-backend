/**
 * merchant-cases.js: merchant Cases, the team's side (release 1.8f-f, Figma Merchants M9 229:1748 and M1's claim 217:596;
 * docs/release-1.8f-2026-11/DESIGN-f.md R1 to R38, docs/release-1.8f-f-2026-11/CONTRACT.md).
 *
 * A case is a thing a merchant reports (missing cash, a late pickup, a damaged or lost parcel, a wrong price, something
 * else), opened by the team on the merchant's profile. It has a thread (Replies the merchant gets by email, Internal notes
 * only the team reads), private files and proof photos, and one money fix by kind (D180):
 *   missing cash, nothing recorded   record the cash the driver took (lib/cod-cash.js recordCashTaken), Wallet holders
 *   missing cash otherwise           a case credit on the next payout plus a charge on the driver, admins
 *   damaged or lost parcel           a case credit up to the value asked ("No cap set yet"), admins
 *   wrong price                      a credit note on the order's fee invoice (lib/invoice-payments.js addCreditNote), admins
 * The plan is computed on the server (planFor) with a token; a payment sends the token back and the plan is computed again
 * under the locks (PLAN_CHANGED when it moved). Every money action is one transaction on one connection, with its case
 * update, outcome message and events, locking clients, then merchant_cases, then orders, then the money rows (M2, M3).
 * Audit rows and emails only after the commit; each email is claimed once (M14). Nothing is ever deleted (M8): a wrong
 * payment is voided, a wrong case closed as not owed, a hold released.
 * Amounts only for Cashflow roles (R6), checked here: everyone else gets null.
 * Money tables are written only with the SQL of CONTRACT 1.4 (merchant_adjustments kind 'case', driver_adjustments
 * 'deduction' with order_id and case_id); BE-B's new functions are reached through their modules' namespaces.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import pool, { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { sendNotificationEmail } from './email.js';
import { esc } from './email-kit.js';
import { cleanText, checkFiles } from './support-tickets.js';
import { ensureSignupColumns, signupLang } from './merchant-signup.js';
import { companyWhatsAppNumber } from './platform-whatsapp.js';
import { canSeeCashflow, canRecordCash } from './role-areas.js';
import { localDate, dayKey } from './report-period.js';
import * as codCash from './cod-cash.js';
import * as invoicePayments from './invoice-payments.js';
import * as payoutControls from './payout-controls.js';
import { payoutNumber } from './merchant-payouts.js';
import { CASE_KINDS, MONEY_KINDS, ORDER_REQUIRED, ABOUT_KINDS } from './merchant-case-schema.js';
import { liveCaseCredits, chargedForOrder } from './case-money.js';
import { caseText, caseTitle, isolate } from './merchant-case-strings.js';

/* ── Constants ─────────────────────────────────────────────────────────── */

const DAY_MS = 86400000;
const MAX_FILES = 5;
const MAX_FILE_MB = 5;
const MAIL_BYTES = 6 * 1024 * 1024;     // a reply's files go with its email up to 6 MB in all (S11)
const PROOF_BYTES = 10 * 1024 * 1024;   // the driver app's proof limit (R12)
const MESSAGE_MAX = 4000;
const ABOUT_MAX = 60;
const REASON_MAX = 300;
const NOTE_MAX = 300;
const PARCELS_MAX = 999;
const AMOUNT_MAX = 10000000;
const SHARE_MAX = 1000;
export const CASE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf'];
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };
// A proof copy must be a photo: jpg, png or webp, by its first bytes
const PHOTO_TYPES = [
  { ext: '.jpg', mime: 'image/jpeg', ok: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: '.png', mime: 'image/png', ok: (b) => b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: '.webp', mime: 'image/webp', ok: (b) => b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];
const PATHS = ['record_cash', 'credit', 'credit_note'];
const OUTCOMES = ['fixed', 'not_owed'];
const ADMIN_ROLES = ['admin', 'superadmin', 'super_admin'];
const LOCK_CODES = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
const PACKAGE_RE = /^Package #[0-9]+$/;
const KEY_RE = /^[A-Za-z0-9-]{8,40}$/;
const DAY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const TYPED_RE = /Cash collected ([0-9.,]+) of ([0-9.,]+)/i;

const FILES_ROOT = path.resolve(process.env.MERCHANT_CASE_FILES_DIR || 'private-uploads/merchant-cases');
const UPLOADS_ROOT = path.resolve('uploads'); // the root routes/orders.js reads delivery photos from

const CASE_COLS = `c.*, UNIX_TIMESTAMP(c.created_at) AS created_ts, UNIX_TIMESTAMP(c.closed_at) AS closed_ts,
  UNIX_TIMESTAMP(c.last_message_at) AS last_ts`;
const ORDER_COLS = (cash) => `o.id, o.client_id, o.order_number, o.status, o.payment_method, o.cod_amount, o.cod_collected,
  o.merchant_payout_id, ${cash} AS cash, o.driver_id, UNIX_TIMESTAMP(o.delivered_at) AS delivered_ts,
  UNIX_TIMESTAMP(o.failed_at) AS failed_ts`;
const FEE_INVOICE_SQL = `SELECT id, invoice_number, total_amount FROM invoices
  WHERE tenant_id = ? AND client_id = ? AND order_id = ? AND COALESCE(invoice_type, 'invoice') = 'invoice'
    AND status NOT IN ('draft', 'void', 'cancelled')
  ORDER BY id DESC LIMIT 1`;

/** GET /meta (CONTRACT 4.1) */
export function caseMeta() {
  return {
    kinds: CASE_KINDS, money_kinds: MONEY_KINDS, order_required: ORDER_REQUIRED, about_kinds: ABOUT_KINDS,
    max_files: MAX_FILES, max_file_mb: MAX_FILE_MB, reply_mail_mb: 6, extensions: CASE_EXTENSIONS,
    message_max: MESSAGE_MAX, about_max: ABOUT_MAX, reason_max: REASON_MAX, note_max: NOTE_MAX, parcels_max: PARCELS_MAX,
  };
}

/* ── Errors ────────────────────────────────────────────────────────────── */

export class CaseError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra || {};
  }
}
const FILE_TEXT = {
  TOO_MANY_FILES: 'Add up to 5 files.',
  FILE_TOO_LARGE: 'Each file can be up to 5 MB.',
  BAD_FILE_TYPE: 'Use photos or PDF.',
  BAD_UPLOAD: 'The files couldn’t be read. Try again.',
};
const BLOCKED_TEXT = {
  NOT_DELIVERED: 'This order isn’t delivered, so no cash was taken.',
  NOTHING_MISSING: 'Nothing is missing on this order.',
  NO_DRIVER: 'No driver on this order. Record the cash in Wallet › COD Uncollected, then close this case as fixed.',
  CASH_UNCLEAR: 'The ledger already holds cash for this order. Check it in Wallet first.',
  NO_INVOICE: 'This order has no fee invoice left to credit. Fix the price list, then close as fixed.',
  ALREADY_PAID: 'Another case already paid for this parcel.',
  CASH_TAKEN: 'Cash was taken for this order, so the merchant gets it in their payout. Close it as not owed, or open a missing cash case.',
};
const notFound = () => new CaseError(404, 'NOT_FOUND', 'Case not found.');
// Errors of BE-B's functions carry a numeric status and their own code (never a MySQL ER_ code)
const isCodedError = (e) => !!e && Number.isInteger(e.status) && typeof e.code === 'string' && !e.code.startsWith('ER_');
// A function another builder adds (CONTRACT 1.2): called exactly as signed, read from its module when it is called
function need(mod, name) {
  const fn = mod?.[name];
  if (typeof fn !== 'function') throw new Error(`${name} is not available yet`);
  return fn;
}

/* ── Small helpers ─────────────────────────────────────────────────────── */

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const num = (v) => (v == null ? null : round2(v));
const cut = (v, max) => Array.from(String(v ?? '')).slice(0, max).join('');
const charCount = (v) => Array.from(String(v ?? '')).length;
const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const line = (v) => oneLine(cleanText(v, 20000));
const isOn = (v) => v === true || v === 1 || ['1', 'true', 'on', 'yes'].includes(String(v ?? '').trim().toLowerCase());
const idOf = (v) => (/^[0-9]{1,10}$/.test(String(v ?? '')) ? Number(v) : null);
const iso = (ts) => {
  const n = Number(ts);
  return ts == null || !Number.isFinite(n) || n <= 0 ? null : new Date(Math.round(n * 1000)).toISOString();
};
const isPlainEmail = (v) => typeof v === 'string' && v.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v) && !/@merchant\.local$/i.test(v);
const captionOut = (v) => {
  const s = String(v ?? '').trim();
  return !s || PACKAGE_RE.test(s) ? null : s;
};
const companyTz = (tz) => {
  if (!tz) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; }
};
const dayOfMs = (tz, ms) => dayKey(localDate(tz, ms));
const companyToday = (tz) => dayOfMs(tz, Date.now());
function daysBetween(tz, fromMs, toMs) {
  const a = localDate(tz, fromMs);
  const b = localDate(tz, toMs);
  return Math.max(0, Math.round((Date.UTC(b.y, b.m, b.d) - Date.UTC(a.y, a.m, a.d)) / DAY_MS));
}
/** An amount from a body: a number more than 0, at most 10,000,000, two decimals at most; else null */
function amountOf(v) {
  if (v === undefined || v === null || typeof v === 'boolean' || typeof v === 'object') return null;
  const s = String(v).trim();
  if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0 || n > AMOUNT_MAX) return null;
  return round2(n);
}
const sent = (v) => v !== undefined && v !== null && String(v).trim() !== '';
/** Money in the company currency (or none), en-US digits; inside a left to right isolate in Arabic and Urdu */
const moneyText = (lang, currency, n) => isolate(lang, `${currency ? `${currency} ` : ''}${Number(round2(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const noTable = (e) => { if (e?.code === 'ER_NO_SUCH_TABLE') return []; throw e; };
const parseJson = (v) => {
  if (v == null) return null;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
};

/** One transaction on one connection; a deadlock or a lock wait rolls back and answers 409 LOCKED (R18) */
async function inTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (LOCK_CODES.has(err?.code)) throw new CaseError(409, 'LOCKED', 'Someone changed this just now. Try again.');
    throw err;
  } finally {
    conn.release();
  }
}
const rowsOn = async (conn, sql, params = []) => (await conn.query(sql, params))[0];
const runner = (conn) => (conn ? (sql, params) => rowsOn(conn, sql, params) : query);

/* ── Who ───────────────────────────────────────────────────────────────── */

export const isCaseAdmin = (u) => ADMIN_ROLES.includes(u?.role) || !!u?.permissions?.platform_owner;

/** What this person may do on cases (R5, R6): { money, record_cash, admin }. Fails closed. */
export async function accessOf(user) {
  const [money, recordCash] = await Promise.all([
    canSeeCashflow(user).catch(() => false),
    canRecordCash(user).catch(() => false),
  ]);
  return { money: !!money, record_cash: !!recordCash, admin: isCaseAdmin(user) };
}
const actorOf = (user) => ({ side: 'staff', id: user?.id || null, name: cut(oneLine(user?.full_name || user?.username || ''), 200) || null });

/** The author line kept on a message (R10): the company's own role name, else the level */
async function authorOf(user) {
  const level = isCaseAdmin(user) ? 'admin' : 'dispatcher';
  let role = null;
  if (user?.role_id) {
    const [r] = await query('SELECT name, is_system FROM roles WHERE id = ? AND tenant_id = ?', [user.role_id, user.tenant_id]).catch(() => []);
    if (r && !Number(r.is_system) && oneLine(r.name)) role = cut(oneLine(r.name), 100);
  }
  return { name: actorOf(user).name, role, level };
}

/* ── The company and the merchant ──────────────────────────────────────── */

async function companyOf(tenantId) {
  const [[t], [set]] = await Promise.all([
    query('SELECT name, phone, country, currency, timezone FROM tenants WHERE id = ?', [tenantId]),
    query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'default_language' LIMIT 1", [tenantId]).catch(() => []),
  ]);
  return {
    name: oneLine(t?.name || ''),
    phone: String(t?.phone || '').trim() || null,
    country: t?.country || null,
    currency: t?.currency || '',
    tz: companyTz(t?.timezone),
    lang: signupLang(set?.value, 'en'),
  };
}

async function merchantOf(tenantId, clientId) {
  const [m] = await query(
    `SELECT id, full_name, company_name, phone, email, approval, is_active, signup_lang FROM clients WHERE id = ? AND tenant_id = ?`,
    [clientId, tenantId]);
  return m || null;
}
function merchantOut(m, company) {
  let whatsapp = null;
  try { whatsapp = companyWhatsAppNumber(m.phone, company.country) || null; } catch { whatsapp = null; }
  return {
    id: Number(m.id),
    name: m.company_name || m.full_name || '',
    contact: m.company_name ? (m.full_name || null) : null,
    approval: m.approval || 'approved',
    email_on_file: isPlainEmail(m.email),
    lang: signupLang(m.signup_lang, company.lang),
    whatsapp,
  };
}

const caseOf = async (tenantId, id, q = query) => (await q(`SELECT ${CASE_COLS} FROM merchant_cases c WHERE c.id = ? AND c.tenant_id = ?`, [id, tenantId]))[0] || null;

async function orderOf(q, tenantId, orderId, { lock = false } = {}) {
  const [o] = await q(`SELECT ${ORDER_COLS(codCash.codCashSql('o'))} FROM orders o WHERE o.id = ? AND o.tenant_id = ?${lock ? ' FOR UPDATE' : ''}`, [orderId, tenantId]);
  return o || null;
}
async function driverOf(q, tenantId, driverId) {
  if (!driverId) return null;
  const [d] = await q('SELECT id, full_name FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  return d ? { id: Number(d.id), name: d.full_name || null } : null;
}

/* ── Events and messages ───────────────────────────────────────────────── */

async function addEvent(conn, e) {
  const cols = ['tenant_id', 'case_id', 'client_id', 'actor_side', 'actor_id', 'actor_name', 'event', 'amount', 'ref_type', 'ref_id', 'detail'];
  const vals = [e.tenantId, e.caseId, e.clientId, e.actor?.side || 'staff', e.actor?.id || null, e.actor?.name || null, e.event,
    e.amount == null ? null : round2(e.amount), e.refType || null, e.refId || null, e.detail == null || e.detail === '' ? null : cut(e.detail, 300)];
  if (e.at) { cols.push('created_at'); vals.push(e.at); }
  const sql = `INSERT INTO merchant_case_events (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  return conn ? conn.query(sql, vals) : execute(sql, vals);
}

async function addMessageRow(conn, m) {
  const cols = ['tenant_id', 'case_id', 'side', 'kind', 'is_internal', 'user_id', 'author_name', 'author_role', 'author_level', 'body', 'client_key', 'email_status'];
  const vals = [m.tenantId, m.caseId, 'staff', m.kind || 'message', m.internal ? 1 : 0, m.userId || null, m.author?.name || null,
    m.author?.role || null, m.author?.level || null, m.body ?? '', m.key || null, m.emailStatus ?? null];
  if (m.at) { cols.push('created_at'); vals.push(m.at); }
  const [r] = await conn.query(`INSERT INTO merchant_case_messages (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals);
  return r.insertId;
}
// The instant one action writes its outcome message and its events with, so they can be read together later
const nowOf = async (conn) => (await rowsOn(conn, 'SELECT NOW(3) AS at'))[0].at;

/* ── Files ─────────────────────────────────────────────────────────────── */

const REPLACEMENT = String.fromCodePoint(0xfffd);
const BAD_NAME_CHARS = new Set(['<', '>', ':', '"', '/', String.fromCharCode(92), '|', '?', '*']);
/** Multer gives UTF-8 file names as latin1: read them back as UTF-8, keep a safe base name */
function cleanFileName(name) {
  let n = String(name || 'file');
  const utf8 = Buffer.from(n, 'latin1').toString('utf8');
  if (!utf8.includes(REPLACEMENT)) n = utf8;
  n = path.basename(n);
  n = Array.from(n).map((ch) => {
    const code = ch.codePointAt(0);
    return code < 32 || code === 127 || BAD_NAME_CHARS.has(ch) ? '_' : ch;
  }).join('').trim() || 'file';
  if (n.length > 120) { const ext = path.extname(n).slice(0, 10); n = n.slice(0, 120 - ext.length) + ext; }
  return n;
}
const caseDir = (tenantId, caseId) => path.join(FILES_ROOT, String(Number(tenantId)), String(Number(caseId)));

/** The files of a create or a message: photos and PDF only (the extension first), then the bytes and size (R11) */
function checkUploads(files) {
  if (!Array.isArray(files) || !files.length) return;
  if (files.length > MAX_FILES) throw new CaseError(400, 'TOO_MANY_FILES', FILE_TEXT.TOO_MANY_FILES);
  for (const f of files) {
    const name = cleanFileName(f?.originalname);
    if (!CASE_EXTENSIONS.includes(path.extname(name).toLowerCase())) throw new CaseError(400, 'BAD_FILE_TYPE', FILE_TEXT.BAD_FILE_TYPE, { file: name });
  }
  const bad = checkFiles(files);
  if (bad) throw new CaseError(400, bad.code, FILE_TEXT[bad.code] || FILE_TEXT.BAD_UPLOAD, bad.name ? { file: bad.name } : {});
}

/**
 * Saves checked files under the case's private folder and their rows (never under the public uploads, never deleted).
 * A disk write that fails is logged and leaves ok false. -> { files: [rows], ok }
 */
export async function saveFiles({ tenantId, caseId, messageId = null, files, internal = false, userId = null }) {
  const out = { files: [], ok: true };
  if (!Array.isArray(files) || !files.length) return out;
  const dir = caseDir(tenantId, caseId);
  try {
    await fs.promises.mkdir(dir, { recursive: true });
  } catch (e) {
    console.error('[MerchantCases] files folder:', e.message);
    out.ok = false;
    return out;
  }
  for (const f of files) {
    try {
      const name = cleanFileName(f.originalname);
      const ext = path.extname(name).toLowerCase();
      const stored = `${crypto.randomBytes(16).toString('hex')}${ext}`;
      await fs.promises.writeFile(path.join(dir, stored), f.buffer, { mode: 0o640 });
      const r = await execute(
        `INSERT INTO merchant_case_files (tenant_id, case_id, message_id, source, is_internal, uploaded_by_side, uploaded_by, original_name, stored_name, mime_type, size_bytes)
         VALUES (?, ?, ?, 'upload', ?, 'staff', ?, ?, ?, ?, ?)`,
        [tenantId, caseId, messageId, internal ? 1 : 0, userId, name, stored, MIME[ext], f.buffer.length]);
      out.files.push({ id: r.insertId, message_id: messageId, source: 'upload', is_internal: internal ? 1 : 0, original_name: name,
        mime_type: MIME[ext], size_bytes: f.buffer.length, caption: null, photo_type: null, taken_ts: null });
    } catch (e) {
      console.error('[MerchantCases] file save:', e.message);
      out.ok = false;
    }
  }
  return out;
}

const fileOut = (f) => ({
  id: Number(f.id),
  message_id: f.message_id == null ? null : Number(f.message_id),
  source: f.source || 'upload',
  internal: !!Number(f.is_internal),
  name: f.original_name,
  mime: f.mime_type,
  size: Number(f.size_bytes) || 0,
  caption: captionOut(f.caption),
  photo_type: f.photo_type || null,
  taken_at: iso(f.taken_ts),
});
const FILE_COLS = `id, message_id, source, delivery_photo_id, photo_type, caption, UNIX_TIMESTAMP(taken_at) AS taken_ts, is_internal,
  original_name, stored_name, mime_type, size_bytes`;

/** Streams one file of a case (GET /:id/files/:fileId): only through its own case and company (R11) */
export async function streamFile(tenantId, caseId, fileId, res) {
  const missing = () => res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'File not found.' });
  const cid = idOf(caseId);
  const fid = idOf(fileId);
  if (!cid || !fid) return missing();
  const [f] = await query(
    `SELECT f.id, f.case_id, f.stored_name, f.original_name, f.mime_type FROM merchant_case_files f
     JOIN merchant_cases c ON c.id = f.case_id AND c.tenant_id = f.tenant_id
     WHERE f.id = ? AND f.case_id = ? AND f.tenant_id = ?`, [fid, cid, tenantId]);
  if (!f) return missing();
  const file = path.join(caseDir(tenantId, cid), path.basename(String(f.stored_name || '')));
  if (!file.startsWith(FILES_ROOT + path.sep)) return missing();
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile()) return missing();
  } catch {
    return missing();
  }
  const safe = String(f.original_name || 'file').replace(/["\r\n]/g, '_').split(String.fromCharCode(92)).join('_');
  const ascii = Array.from(safe).map(ch => (ch.codePointAt(0) >= 32 && ch.codePointAt(0) <= 126 ? ch : '_')).join('');
  res.setHeader('Content-Type', f.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
  return fs.createReadStream(file).on('error', () => { if (!res.headersSent) res.status(404).end(); else res.end(); }).pipe(res);
}

/* ── Proof photos (R12) ────────────────────────────────────────────────── */

/**
 * Whether a delivery photo can be copied into a case: stored under /uploads/ (no '..', inside the uploads root; a remote
 * URL is never fetched), its file there, at most 10 MB, and jpg, png or webp bytes.
 * -> { ok: true, file, type } | { ok: false, status, code }
 */
async function checkPhoto(photoUrl) {
  let url = String(photoUrl || '').split('?')[0].split('#')[0];
  const notLocal = { ok: false, status: 409, code: 'PHOTO_NOT_LOCAL' };
  if (!url.startsWith('/uploads/') || url.includes('..')) return notLocal;
  try { url = decodeURIComponent(url); } catch { return notLocal; }
  if (url.includes('..') || url.includes(String.fromCharCode(0))) return notLocal;
  const file = path.resolve(UPLOADS_ROOT, url.slice('/uploads/'.length));
  if (!file.startsWith(UPLOADS_ROOT + path.sep)) return notLocal;
  let st;
  try { st = await fs.promises.stat(file); } catch { return { ok: false, status: 409, code: 'PHOTO_GONE' }; }
  if (!st.isFile()) return { ok: false, status: 409, code: 'PHOTO_GONE' };
  if (st.size > PROOF_BYTES) return { ok: false, status: 400, code: 'FILE_TOO_LARGE' };
  let head;
  try {
    const fh = await fs.promises.open(file, 'r');
    try {
      head = Buffer.alloc(12);
      const { bytesRead } = await fh.read(head, 0, 12, 0);
      head = head.subarray(0, bytesRead);
    } finally { await fh.close(); }
  } catch { return { ok: false, status: 409, code: 'PHOTO_GONE' }; }
  const type = PHOTO_TYPES.find(t => t.ok(head));
  if (!type) return { ok: false, status: 400, code: 'BAD_FILE_TYPE' };
  return { ok: true, file, type };
}
const PHOTO_TEXT = {
  PHOTO_NOT_LOCAL: 'This photo is stored elsewhere and can’t be copied.',
  PHOTO_GONE: 'This photo’s file is missing.',
  FILE_TOO_LARGE: 'This photo is over 10 MB.',
  BAD_FILE_TYPE: 'This file isn’t a photo.',
};

/**
 * Copies one delivery photo of the case's order into the case, internal, keeping its type, caption and time; once per
 * photo per case. -> { file: FileItem, already: boolean } | { error: { status, code } }
 */
async function copyPhoto({ tenantId, c, photo, actor, auto = false }) {
  const [had] = await query(`SELECT ${FILE_COLS} FROM merchant_case_files WHERE case_id = ? AND delivery_photo_id = ? AND tenant_id = ?`, [c.id, photo.id, tenantId]);
  if (had) return { file: fileOut(had), already: true };
  const check = await checkPhoto(photo.photo_url);
  if (!check.ok) return { error: check };
  let buf;
  try { buf = await fs.promises.readFile(check.file); } catch { return { error: { status: 409, code: 'PHOTO_GONE' } }; }
  if (buf.length > PROOF_BYTES) return { error: { status: 400, code: 'FILE_TOO_LARGE' } };
  const type = PHOTO_TYPES.find(t => t.ok(buf));
  if (!type) return { error: { status: 400, code: 'BAD_FILE_TYPE' } };
  const dir = caseDir(tenantId, c.id);
  const stored = `${crypto.randomBytes(16).toString('hex')}${type.ext}`;
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, stored), buf, { mode: 0o640 });
  const name = cut(cleanFileName(path.basename(String(photo.photo_url || 'photo').split('?')[0])), 255);
  try {
    const fileId = await inTx(async (conn) => {
      const [ins] = await conn.query(
        `INSERT INTO merchant_case_files (tenant_id, case_id, message_id, source, delivery_photo_id, photo_type, caption, taken_at, is_internal,
           uploaded_by_side, uploaded_by, original_name, stored_name, mime_type, size_bytes)
         VALUES (?, ?, NULL, 'proof', ?, ?, ?, ${photo.ts ? 'FROM_UNIXTIME(?)' : 'NULL'}, 1, 'staff', ?, ?, ?, ?, ?)`,
        [tenantId, c.id, photo.id, photo.photo_type ? cut(photo.photo_type, 30) : null, photo.caption ? cut(photo.caption, 255) : null,
          ...(photo.ts ? [Math.floor(Number(photo.ts))] : []), actor?.id || null, name, stored, type.mime, buf.length]);
      await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'proof', refType: 'file', refId: ins.insertId, detail: auto ? 'auto' : null });
      return ins.insertId;
    });
    const [row] = await query(`SELECT ${FILE_COLS} FROM merchant_case_files WHERE id = ?`, [fileId]);
    return { file: fileOut(row), already: false };
  } catch (err) {
    if (err?.code === 'ER_DUP_ENTRY') {
      const [again] = await query(`SELECT ${FILE_COLS} FROM merchant_case_files WHERE case_id = ? AND delivery_photo_id = ? AND tenant_id = ?`, [c.id, photo.id, tenantId]);
      if (again) return { file: fileOut(again), already: true };
    }
    throw err;
  }
}

/** S9: opening a case on a delivered order copies its newest delivery photo that passes the checks. Never throws. */
async function autoProof({ tenantId, c, actor }) {
  try {
    const photos = await query(
      `SELECT id, photo_url, photo_type, caption, UNIX_TIMESTAMP(uploaded_at) AS ts FROM delivery_photos
       WHERE tenant_id = ? AND order_id = ? AND stop_id IS NULL AND photo_type <> 'pickup_proof'
         AND (caption IS NULL OR caption NOT REGEXP '^Package #[0-9]+$')
       ORDER BY uploaded_at DESC, id DESC LIMIT 10`, [tenantId, c.order_id]);
    for (const p of photos) {
      const r = await copyPhoto({ tenantId, c, photo: p, actor, auto: true });
      if (r.file) return 1;
    }
  } catch (e) {
    console.error('[MerchantCases] proof copy:', e.message);
  }
  return 0;
}

/** POST /:id/proof { photo_id }: Use as proof */
export async function copyProof(ctx, caseId, body = {}) {
  const { tenantId, user } = ctx;
  const id = idOf(caseId);
  const c = id ? await caseOf(tenantId, id) : null;
  if (!c) throw notFound();
  if (!c.order_id) throw new CaseError(409, 'CASE_HAS_NO_ORDER', 'This case has no order.');
  const photoId = idOf(body?.photo_id);
  const [photo] = photoId ? await query(
    `SELECT dp.id, dp.photo_url, dp.photo_type, dp.caption, UNIX_TIMESTAMP(dp.uploaded_at) AS ts
     FROM delivery_photos dp JOIN orders o ON o.id = dp.order_id AND o.tenant_id = dp.tenant_id
     WHERE dp.id = ? AND dp.tenant_id = ? AND dp.order_id = ? AND o.client_id = ?`, [photoId, tenantId, c.order_id, c.client_id]) : [];
  if (!photo) throw new CaseError(404, 'PHOTO_NOT_FOUND', 'Photo not found on this order.');
  const r = await copyPhoto({ tenantId, c, photo, actor: actorOf(user), auto: false });
  if (r.error) throw new CaseError(r.error.status, r.error.code, PHOTO_TEXT[r.error.code] || 'This photo can’t be copied.');
  return { created: !r.already, data: r.already ? { file: r.file, already: true } : { file: r.file } };
}

/* ── Order facts and the money plan (R13 to R17) ───────────────────────── */

/** The driver's typed amount from the delivery's log note "Cash collected X of Y." (S5), else null */
async function typedOf(q, orderId) {
  const [l] = await q("SELECT note FROM order_status_logs WHERE order_id = ? AND status = 'delivered' ORDER BY id DESC LIMIT 1", [orderId]);
  const m = TYPED_RE.exec(String(l?.note || ''));
  return m ? round2(m[1].replace(/,/g, '')) : null;
}

/**
 * A cash order's facts (R13): planned, taken (what its payout paid, cod_amount for payouts before release 1.6a and cash
 * paid outside Traseallo, else the cash taken when recorded, else 0), typed, the ledger row, the live case credits.
 */
async function cashFacts(tenantId, order, { conn = null } = {}) {
  const q = runner(conn);
  const planned = round2(order.cod_amount);
  const [ledger] = await q("SELECT id, amount FROM wallet_transactions WHERE tenant_id = ? AND order_id = ? AND type = 'cod_collected' ORDER BY id LIMIT 1", [tenantId, order.id]);
  const payoutId = order.merchant_payout_id == null ? null : Number(order.merchant_payout_id);
  let taken = 0;
  if (payoutId != null) {
    taken = planned;
    if (payoutId > 0) {
      const [p] = await q('SELECT order_cash FROM merchant_payouts WHERE id = ? AND tenant_id = ?', [payoutId, tenantId]);
      const map = parseJson(p?.order_cash);
      if (map && typeof map === 'object' && map[String(order.id)] != null) taken = round2(map[String(order.id)]);
    }
  } else if (Number(order.cod_collected) >= 1) {
    taken = round2(order.cash);
  }
  const credits = (await liveCaseCredits(tenantId, [order.id], { conn })).get(Number(order.id)) || [];
  const missingCash = credits.filter(x => x.case_kind === 'missing_cash');
  return {
    planned, taken, typed: await typedOf(q, order.id), ledger: ledger || null, credits,
    mcSum: round2(missingCash.reduce((s, x) => s + x.amount, 0)),
  };
}

const tokenOf = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);

/**
 * The money plan of an open money case at this moment (R13 to R17). With conn it reads inside the caller's transaction,
 * after the caller locked the order (and the fee invoice for a wrong price). null for a case without money or not open;
 * { moved: true } when its order now belongs to another merchant. Else
 * { path, blocked, blocked_case, max, def, planned, taken, typed, asked, ask_needed, no_cap, driver, already,
 *   charge_default, invoice, token }.
 */
export async function planFor(tenantId, c, { conn = null, order: given, facts: givenFacts = null, invoice: givenInvoice } = {}) {
  if (!c || c.status !== 'open' || !MONEY_KINDS.includes(c.kind)) return null;
  const q = runner(conn);
  const order = given !== undefined ? given : (c.order_id ? await orderOf(q, tenantId, c.order_id) : null);
  if (c.order_id && (!order || Number(order.client_id) !== Number(c.client_id))) return { moved: true };
  const asked = num(c.amount_asked);
  const plan = {
    path: null, blocked: null, blocked_case: null, max: null, def: null, planned: null, taken: null, typed: null, asked,
    ask_needed: false, no_cap: false, driver: null, already: null, charge_default: false, invoice: null, token: null,
  };
  let facts = null;
  if (c.kind === 'missing_cash') {
    if (!order || order.status !== 'delivered') plan.blocked = 'NOT_DELIVERED';
    else if (order.payment_method !== 'cod' || !(round2(order.cod_amount) > 0)) plan.blocked = 'NOTHING_MISSING';
    else {
      facts = givenFacts || await cashFacts(tenantId, order, { conn });
      plan.planned = facts.planned;
      plan.taken = facts.taken;
      plan.typed = facts.typed;
      plan.driver = await driverOf(q, tenantId, order.driver_id);
      const collected = Number(order.cod_collected) || 0;
      if (collected === 0 && !facts.ledger) {
        // R14: nothing recorded, never paid out, no credit yet: record the cash the driver took (M6: never a credit)
        if (order.merchant_payout_id == null && facts.mcSum <= 0.004) {
          if (plan.driver) { plan.path = 'record_cash'; plan.max = facts.planned; plan.def = facts.planned; } else plan.blocked = 'NO_DRIVER';
        } else plan.blocked = 'CASH_UNCLEAR';
      } else if (collected === 0) {
        plan.blocked = 'CASH_UNCLEAR';
      } else {
        // R15: what is missing: planned less taken less live missing cash credits
        const missing = round2(facts.planned - facts.taken - facts.mcSum);
        if (missing <= 0.004) plan.blocked = 'NOTHING_MISSING';
        else {
          plan.path = 'credit';
          plan.max = missing;
          plan.def = missing;
          plan.already = await chargedForOrder(tenantId, { orderId: order.id, orderNumber: order.order_number, driverId: order.driver_id }, { conn });
          plan.charge_default = !!plan.driver && !plan.already;
        }
      }
    }
  } else if ((c.kind === 'damaged' || c.kind === 'lost') && !order) {
    plan.blocked = 'NOT_DELIVERED';
  } else if (c.kind === 'damaged' || c.kind === 'lost') {
    // R16: one live damaged or lost credit per parcel
    const credits = (await liveCaseCredits(tenantId, [order.id], { conn })).get(Number(order.id)) || [];
    const other = credits.find(x => ['damaged', 'lost'].includes(x.case_kind) && Number(x.case_id) !== Number(c.id));
    facts = { credits };
    plan.driver = await driverOf(q, tenantId, order.driver_id);
    // Review Nov 13: a lost credit on an order whose cash was taken (with the driver, handed in or paid out) would pay the
    // parcel twice: the merchant gets that cash in a payout. Refused; a damaged parcel's cash is real and stays allowed (S12)
    const cashTaken = c.kind === 'lost' && order.payment_method === 'cod' && round2(order.cod_amount) > 0
      && ((Number(order.cod_collected) || 0) >= 1 || order.merchant_payout_id != null);
    if (other) {
      plan.blocked = 'ALREADY_PAID';
      plan.blocked_case = { id: other.case_id, number: other.case_number };
    } else if (cashTaken) {
      plan.blocked = 'CASH_TAKEN';
    } else {
      plan.path = 'credit';
      plan.no_cap = true;
      plan.ask_needed = asked == null;
      plan.max = asked;
      plan.def = asked;
      // Only an earlier damaged or lost charge stands for this one (a door short or missing cash charge is for the cash)
      plan.already = await chargedForOrder(tenantId, { orderId: order.id, orderNumber: order.order_number, driverId: order.driver_id }, { conn, purpose: 'goods' });
      plan.charge_default = false;
    }
  } else if (c.kind === 'wrong_price') {
    // R17: a credit note on the order's fee invoice, up to its room (or the value asked when lower)
    let inv = null;
    if (order) inv = givenInvoice !== undefined ? givenInvoice : (await q(FEE_INVOICE_SQL, [tenantId, c.client_id, order.id]))[0] || null;
    if (!inv) plan.blocked = 'NO_INVOICE';
    else {
      const [cr] = await q(
        `SELECT COALESCE(SUM(-total_amount), 0) AS credited FROM invoices
         WHERE tenant_id = ? AND original_invoice_id = ? AND invoice_type = 'credit_note' AND status NOT IN ('void', 'cancelled')`,
        [tenantId, inv.id]);
      const total = round2(inv.total_amount);
      const room = round2(Math.max(0, total - round2(cr?.credited)));
      plan.invoice = { id: Number(inv.id), number: inv.invoice_number, total, room };
      if (room <= 0.004) plan.blocked = 'NO_INVOICE';
      else {
        plan.path = 'credit_note';
        plan.max = asked != null && asked < room ? asked : room;
        plan.def = plan.max;
      }
    }
  }
  plan.token = tokenOf([
    Number(c.id), plan.path, plan.blocked, plan.max, asked,
    order ? [Number(order.id), order.status, Number(order.cod_collected) || 0, order.merchant_payout_id == null ? null : Number(order.merchant_payout_id), Number(order.driver_id) || null] : null,
    facts ? [facts.taken ?? null, facts.ledger ? Number(facts.ledger.id) : null, (facts.credits || []).map(x => [x.adjustment_id, x.amount])] : null,
    plan.already ? plan.already.adjustment_id : null,
    plan.invoice ? [plan.invoice.id, plan.invoice.room] : null,
  ]);
  return plan;
}

/** The plan as a person sees it (CONTRACT 4.2 Plan, R6): amounts only for Cashflow, and a record cash plan's planned,
    max and default for people who may record cash */
export function planOut(plan, can) {
  if (!plan || plan.moved || plan.blocked || !plan.path) return null;
  const why = plan.path === 'record_cash'
    ? (can.record_cash ? null : can.money ? 'NEEDS_WALLET' : 'MONEY_ROLE')
    : (can.admin ? null : can.money ? 'ADMINS_ONLY' : 'MONEY_ROLE');
  const show = !!can.money;
  const recordView = plan.path === 'record_cash' && !!can.record_cash;
  return {
    path: plan.path,
    allowed: !why,
    why,
    max: show || recordView ? plan.max : null,
    default: show || recordView ? plan.def : null,
    planned: show || recordView ? plan.planned : null,
    taken: show ? plan.taken : null,
    typed: show ? plan.typed : null,
    asked: show ? plan.asked : null,
    ask_needed: !!plan.ask_needed,
    no_cap: !!plan.no_cap,
    driver: plan.driver,
    already_charged: plan.already ? { amount: show ? plan.already.amount : null, on: plan.already.on, where: plan.already.where } : null,
    charge_default: !!plan.charge_default,
    invoice: plan.invoice ? { id: plan.invoice.id, number: plan.invoice.number, total: show ? plan.invoice.total : null, room: show ? plan.invoice.room : null } : null,
    token: plan.token,
  };
}

/* ── Case shapes (CONTRACT 4.1, 4.2) ───────────────────────────────────── */

/**
 * CaseItem (or CaseFull with full) for each case row, with the payouts, credits, charges, credit notes and holds they
 * name read in a few batched queries. -> { items, raw: { creditBy, chargeBy } }
 */
async function decorate(tenantId, list, { money, tz, full = false }) {
  const raw = { creditBy: new Map(), chargeBy: new Map() };
  if (!list.length) return { items: [], raw };
  const nowMs = Date.now();
  const cashOrderIds = [...new Set(list.filter(c => c.paid_action === 'record_cash' && c.order_id).map(c => Number(c.order_id)))];
  const creditCaseIds = list.filter(c => c.paid_action === 'credit').map(c => Number(c.id));
  const noteIds = [...new Set(list.filter(c => c.credit_note_id).map(c => Number(c.credit_note_id)))];
  const holdIds = [...new Set(list.filter(c => c.hold_id).map(c => Number(c.hold_id)))];
  const [orders, credits, notes, holds] = await Promise.all([
    cashOrderIds.length ? query('SELECT id, merchant_payout_id FROM orders WHERE tenant_id = ? AND id IN (?)', [tenantId, cashOrderIds]) : [],
    creditCaseIds.length ? query(
      `SELECT id, case_id, order_id, amount, payout_id, (voided_at IS NOT NULL) AS voided FROM merchant_adjustments
       WHERE tenant_id = ? AND kind = 'case' AND case_id IN (?) ORDER BY id DESC`, [tenantId, creditCaseIds]) : [],
    noteIds.length ? query(
      `SELECT cn.id, cn.invoice_number, fee.invoice_number AS fee_number FROM invoices cn
       LEFT JOIN invoices fee ON fee.id = cn.original_invoice_id AND fee.tenant_id = cn.tenant_id
       WHERE cn.tenant_id = ? AND cn.id IN (?)`, [tenantId, noteIds]) : [],
    money && holdIds.length
      ? query('SELECT id FROM merchant_payout_holds WHERE tenant_id = ? AND id IN (?) AND released_at IS NULL', [tenantId, holdIds]).catch(noTable)
      : [],
  ]);
  // A case's credit: its live one, else its newest (ORDER BY id DESC)
  for (const r of credits) {
    const k = Number(r.case_id);
    const cur = raw.creditBy.get(k);
    if (!cur || (Number(cur.voided) && !Number(r.voided))) raw.creditBy.set(k, r);
  }
  if (full && credits.length) {
    const orderIds = [...new Set(credits.map(r => Number(r.order_id)).filter(Boolean))];
    const charges = orderIds.length ? await query(
      `SELECT id, case_id, amount, settlement_id, (voided_at IS NOT NULL) AS voided FROM driver_adjustments
       WHERE tenant_id = ? AND order_id IN (?) AND case_id IN (?) ORDER BY id DESC`, [tenantId, orderIds, creditCaseIds]) : [];
    for (const r of charges) {
      const k = Number(r.case_id);
      const cur = raw.chargeBy.get(k);
      if (!cur || (Number(cur.voided) && !Number(r.voided))) raw.chargeBy.set(k, r);
    }
  }
  const orderPayout = new Map(orders.map(o => [Number(o.id), o.merchant_payout_id == null ? null : Number(o.merchant_payout_id)]));
  const payoutIds = [...new Set([...orderPayout.values(), ...[...raw.creditBy.values()].map(r => Number(r.payout_id))].filter(n => Number(n) > 0))];
  const payouts = payoutIds.length ? await query('SELECT id, UNIX_TIMESTAMP(created_at) AS ts FROM merchant_payouts WHERE tenant_id = ? AND id IN (?)', [tenantId, payoutIds]) : [];
  const payoutTs = new Map(payouts.map(p => [Number(p.id), Number(p.ts)]));
  const noteBy = new Map(notes.map(n => [Number(n.id), n]));
  const openHolds = new Set(holds.map(h => Number(h.id)));
  const payoutRef = (id) => (id > 0 ? { id, number: payoutNumber(id), at: iso(payoutTs.get(id)) } : null);

  const items = list.map((c) => {
    const createdMs = Number(c.created_ts) * 1000;
    const closedMs = c.closed_ts ? Number(c.closed_ts) * 1000 : null;
    const closedDay = closedMs ? dayOfMs(tz, closedMs) : null;
    const credit = raw.creditBy.get(Number(c.id)) || null;
    const amount = money ? num(c.paid_amount) : null;
    let outcomeLine = null;
    if (c.status === 'closed' && c.outcome) {
      const base = { kind: c.outcome, amount: null, day: closedDay, payout_number: null, invoice_number: null, note: null };
      if (c.outcome === 'fixed') outcomeLine = { ...base, note: c.outcome_note || null };
      else if (c.outcome === 'not_owed') outcomeLine = { ...base, note: c.outcome_note || null };
      else if (c.paid_action === 'record_cash') {
        const pid = orderPayout.get(Number(c.order_id));
        outcomeLine = pid > 0
          ? { ...base, kind: 'cash_paid', amount, payout_number: payoutNumber(pid), day: payoutTs.has(pid) ? dayOfMs(tz, payoutTs.get(pid) * 1000) : closedDay }
          : { ...base, kind: 'cash_recorded', amount };
      } else if (c.paid_action === 'credit') {
        const pid = credit && !Number(credit.voided) ? Number(credit.payout_id) || 0 : 0;
        outcomeLine = pid > 0
          ? { ...base, kind: 'credit_paid', amount, payout_number: payoutNumber(pid), day: payoutTs.has(pid) ? dayOfMs(tz, payoutTs.get(pid) * 1000) : closedDay }
          : { ...base, kind: 'credit_next', amount };
      } else if (c.paid_action === 'credit_note') {
        outcomeLine = { ...base, kind: 'credit_note', amount, invoice_number: noteBy.get(Number(c.credit_note_id))?.fee_number || null };
      } else outcomeLine = { ...base, kind: 'fixed' };
    }
    const item = {
      id: Number(c.id),
      number: Number(c.number),
      kind: c.kind,
      money_kind: MONEY_KINDS.includes(c.kind),
      status: c.status,
      outcome: c.outcome || null,
      title: { order_number: c.order_number || null, day: c.kind === 'late_pickup' && c.happened_on ? String(c.happened_on).slice(0, 10) : null, about: c.about || null },
      order_id: c.order_id == null ? null : Number(c.order_id),
      parcels: c.parcels == null ? null : Number(c.parcels),
      amount_asked: money ? num(c.amount_asked) : null,
      opened_by: { side: c.opened_by_side || 'staff', name: c.opened_by_name || null },
      created_at: iso(c.created_ts),
      age_days: Number.isFinite(createdMs) ? daysBetween(tz, createdMs, nowMs) : 0,
      last_message_at: iso(c.last_ts),
      closed_at: iso(c.closed_ts),
      closed_by_name: c.closed_by_name || null,
      outcome_line: outcomeLine,
      hold: money && c.hold_id && openHolds.has(Number(c.hold_id)) ? (Number(c.hold_made) ? 'this_case' : 'linked') : null,
    };
    if (full) {
      const charge = raw.chargeBy.get(Number(c.id)) || null;
      const note = c.credit_note_id ? noteBy.get(Number(c.credit_note_id)) : null;
      Object.assign(item, {
        outcome_note: c.outcome_note || null,
        happened_on: c.happened_on ? String(c.happened_on).slice(0, 10) : null,
        about: c.about || null,
        paid: c.paid_action ? {
          action: c.paid_action,
          amount,
          at: iso(c.closed_ts),
          by: c.closed_by_name || null,
          credit: c.paid_action === 'credit' && credit
            ? { id: Number(credit.id), voided: !!Number(credit.voided), payout: payoutRef(Number(credit.payout_id) || 0) } : null,
          charge: c.paid_action === 'credit' && charge && money
            ? { id: Number(charge.id), amount: num(charge.amount), voided: !!Number(charge.voided), closing: charge.settlement_id ? `DS-${charge.settlement_id}` : null } : null,
          credit_note: c.paid_action === 'credit_note' && note
            ? { id: Number(note.id), number: note.invoice_number, invoice_number: note.fee_number || null } : null,
        } : null,
      });
    }
    return item;
  });
  return { items, raw };
}

async function caseFull(tenantId, id, can, tz) {
  const c = await caseOf(tenantId, id);
  if (!c) return null;
  const { items: [item] } = await decorate(tenantId, [c], { money: can.money, tz, full: true });
  return item;
}

/* ── Outcome words, share text and emails (R26, R27, section 7) ────────── */

/** What an outcome message closed with, from the events written with it (the same instant) */
function outcomeInfo(events, msg, c) {
  const closed = events.find(e => e.event === 'closed');
  const moneyEvent = events.find(e => ['cash_recorded', 'credited', 'credit_note'].includes(e.event));
  const outcome = closed?.detail || (moneyEvent ? 'paid' : c.outcome) || 'fixed';
  const action = moneyEvent?.event === 'cash_recorded' ? 'record_cash' : moneyEvent?.event === 'credit_note' ? 'credit_note' : moneyEvent ? 'credit' : c.paid_action;
  return {
    outcome,
    action,
    amount: moneyEvent ? num(moneyEvent.amount) : num(c.paid_amount),
    invoice: moneyEvent?.event === 'credit_note' ? moneyEvent.detail || null : null,
    note: msg.body ? String(msg.body) : null,
  };
}

function outcomeSentence(lang, c, o, currency) {
  if (o.outcome === 'paid') {
    const amount = moneyText(lang, currency, o.amount);
    if (o.action === 'record_cash') return caseText(lang, 'out_record_cash', { order: isolate(lang, c.order_number || ''), amount });
    if (o.action === 'credit_note') return caseText(lang, 'out_credit_note', { amount, invoice: isolate(lang, o.invoice || '') });
    return caseText(lang, 'out_credit', { amount, number: isolate(lang, String(c.number)) });
  }
  if (o.outcome === 'not_owed') return caseText(lang, 'out_not_owed', { reason: o.note || '' });
  return o.note ? caseText(lang, 'out_fixed_note', { note: o.note }) : caseText(lang, 'out_fixed');
}

/** "Case {number}, {title}: {text}" in the merchant's language, cut at 1,000 characters (R27) */
function shareText(lang, c, text) {
  const number = isolate(lang, String(c.number));
  const title = caseTitle(lang, c);
  const body = String(text ?? '').trim();
  return cut(body ? caseText(lang, 'share', { number, title, text: body }) : caseText(lang, 'case_line', { number, title }), SHARE_MAX);
}

/** The email of one message (opened, reply or closed), or null when it can't go (an internal note, no inbox on file) */
async function mailFor(tenantId, messageId) {
  const [msg] = await query(
    `SELECT id, case_id, kind, is_internal, author_name, body, created_at AS raw_at FROM merchant_case_messages WHERE id = ? AND tenant_id = ?`,
    [messageId, tenantId]);
  if (!msg || Number(msg.is_internal)) return null;
  const c = await caseOf(tenantId, msg.case_id);
  if (!c) return null;
  const [company, m] = await Promise.all([companyOf(tenantId), merchantOf(tenantId, c.client_id)]);
  if (!m || !isPlainEmail(m.email)) return null;
  const lang = signupLang(m.signup_lang, company.lang);
  const T = (key, vars) => caseText(lang, key, vars);
  const number = isolate(lang, String(c.number));
  const title = caseTitle(lang, c);
  const subject = cut(oneLine(T('case_line', { number, title })), 200);
  const companyName = company.name;
  const paras = [T('hi', { name: oneLine(m.full_name || m.company_name || '') })];
  let heading = subject;
  const attachments = [];
  const named = [];
  if (msg.kind === 'outcome') {
    const events = await query('SELECT event, amount, detail FROM merchant_case_events WHERE tenant_id = ? AND case_id = ? AND created_at = ?', [tenantId, c.id, msg.raw_at]);
    const o = outcomeInfo(events, msg, c);
    heading = T(o.outcome === 'not_owed' ? 'title_closed' : 'title_solved', { number });
    paras.push(outcomeSentence(lang, c, o, company.currency));
  } else {
    const [first] = await query('SELECT MIN(id) AS id FROM merchant_case_messages WHERE tenant_id = ? AND case_id = ?', [tenantId, c.id]);
    const opened = Number(first?.id) === Number(msg.id);
    paras.push(T(opened ? 'intro_opened' : 'intro_reply', { author: oneLine(msg.author_name) || T('team'), company: companyName, number, title }));
    if (String(msg.body || '').trim()) paras.push({ text: String(msg.body) });
    const files = await query(
      `SELECT original_name, stored_name, mime_type FROM merchant_case_files
       WHERE tenant_id = ? AND case_id = ? AND message_id = ? AND is_internal = 0 AND source = 'upload' ORDER BY id`, [tenantId, c.id, msg.id]);
    let total = 0;
    for (const f of files) {
      try {
        const buf = await fs.promises.readFile(path.join(caseDir(tenantId, c.id), path.basename(String(f.stored_name))));
        if (total + buf.length <= MAIL_BYTES) {
          attachments.push({ filename: f.original_name, content: buf, contentType: f.mime_type });
          total += buf.length;
        } else named.push(f.original_name);
      } catch {
        named.push(f.original_name);
      }
    }
    if (attachments.length === 1) paras.push(T('files_attached_one'));
    else if (attachments.length > 1) paras.push(T('files_attached', { count: attachments.length }));
    if (named.length) paras.push(T('files_too_big', { names: named.join(', ') }));
  }
  if (company.phone) paras.push(T('call_us', { company: companyName, phone: isolate(lang, company.phone) }));
  const body = paras.map(p => (typeof p === 'object'
    ? `<p style="margin:0 0 14px">${esc(p.text).replace(/\r?\n/g, '<br>')}</p>`
    : `<p style="margin:0 0 14px">${esc(p)}</p>`)).join('');
  return {
    to: m.email, lang, subject, title: heading, body, attachments,
    footerLines: companyName ? [T('sent_by', { company: companyName })] : undefined,
    mailed: attachments.length, named,
  };
}

/**
 * Sends one message's email once (M14): only the request whose claim moves the row from 'pending' (or, for Email again,
 * from 'failed', or a 'sending' or 'pending' of 10 minutes or more) to 'sending' sends; then 'sent' or 'failed'. Awaited.
 * -> { status, error, mailed, named }
 */
async function deliverEmail(tenantId, messageId, opts = {}) {
  if (opts.retry) return deliverEmailNow(tenantId, messageId, opts);
  // Review Nov 13: runs after the case's commit, so it never turns a saved action into a 500; a row left 'pending' can be
  // sent again with Email again after 10 minutes
  try { return await deliverEmailNow(tenantId, messageId, opts); } catch (e) {
    console.error('[MerchantCases] email after save:', e?.message || e);
    return { status: 'pending', error: null, mailed: 0, named: [] };
  }
}
async function deliverEmailNow(tenantId, messageId, { retry = false } = {}) {
  const claim = retry
    ? await execute(
      `UPDATE merchant_case_messages SET email_status = 'sending', email_at = NOW(), email_error = NULL
       WHERE id = ? AND tenant_id = ? AND is_internal = 0
         AND (email_status = 'failed' OR (email_status = 'sending' AND email_at < NOW() - INTERVAL 10 MINUTE)
           OR (email_status = 'pending' AND created_at < NOW() - INTERVAL 10 MINUTE))`, [messageId, tenantId])
    : await execute(
      "UPDATE merchant_case_messages SET email_status = 'sending', email_at = NOW() WHERE id = ? AND tenant_id = ? AND email_status = 'pending'",
      [messageId, tenantId]);
  if (!claim.affectedRows) {
    if (retry) throw new CaseError(409, 'NOT_RETRYABLE', 'This email can’t be sent again now.');
    const [row] = await query('SELECT email_status, email_error FROM merchant_case_messages WHERE id = ? AND tenant_id = ?', [messageId, tenantId]);
    return { status: row?.email_status || null, error: row?.email_error || null, mailed: 0, named: [] };
  }
  let status = 'failed';
  let error = null;
  let mailed = 0;
  let named = [];
  try {
    const mail = await mailFor(tenantId, messageId);
    if (!mail) error = 'No email on file';
    else {
      mailed = mail.mailed;
      named = mail.named;
      const out = await sendNotificationEmail({
        to: mail.to, tenantId, lang: mail.lang, subject: mail.subject, title: mail.title, body: mail.body,
        footerLines: mail.footerLines, attachments: mail.attachments.length ? mail.attachments : undefined,
      });
      if (out === false || out?.success === false) error = cut(out?.error || 'The email didn’t go out', 255);
      else status = 'sent';
    }
  } catch (e) {
    error = cut(e?.message || 'The email didn’t go out', 255);
  }
  await execute('UPDATE merchant_case_messages SET email_status = ?, email_error = ?, email_at = NOW() WHERE id = ? AND tenant_id = ?',
    [status, status === 'sent' ? null : error, messageId, tenantId]).catch(e => console.error('[MerchantCases] email status:', e.message));
  if (status !== 'sent') {
    const [m] = await query('SELECT m.case_id, c.client_id FROM merchant_case_messages m JOIN merchant_cases c ON c.id = m.case_id WHERE m.id = ? AND m.tenant_id = ?', [messageId, tenantId]).catch(() => []);
    if (m) await addEvent(null, { tenantId, caseId: m.case_id, clientId: m.client_id, actor: { side: 'system' }, event: 'email_failed', refType: 'message', refId: messageId, detail: error }).catch(() => {});
  }
  return { status, error: status === 'sent' ? null : error, mailed, named };
}

/* ── Messages (MessageItem) ────────────────────────────────────────────── */

const MSG_COLS = `id, case_id, side, kind, is_internal, author_name, author_role, author_level, body, client_key, email_status, email_error,
  UNIX_TIMESTAMP(email_at) AS email_ts, created_at AS raw_at, UNIX_TIMESTAMP(created_at) AS ts`;

function messageOut(m, { c, lang, currency, money, eventsAt, fileIds }) {
  const internal = !!Number(m.is_internal);
  const status = m.email_status || null;
  const emailTs = Number(m.email_ts) || 0;
  let share = null;
  if (!internal) {
    if (m.kind === 'outcome') {
      const o = outcomeInfo(eventsAt.get(String(m.raw_at)) || [], m, c);
      share = o.outcome === 'paid' && !money ? null : shareText(lang, c, outcomeSentence(lang, c, o, currency));
    } else share = shareText(lang, c, m.body);
  }
  return {
    id: Number(m.id),
    side: m.side || 'staff',
    kind: m.kind || 'message',
    internal,
    author: { name: m.author_name || null, role: m.author_role || null, level: m.author_level || null },
    body: m.body ?? '',
    created_at: iso(m.ts),
    email: internal ? null : {
      status,
      error: m.email_error || null,
      at: iso(m.email_ts),
      retryable: status === 'failed' || (status === 'sending' && emailTs > 0 && Date.now() - emailTs * 1000 >= 10 * 60 * 1000)
        || (status === 'pending' && Number(m.ts) > 0 && Date.now() - Number(m.ts) * 1000 >= 10 * 60 * 1000),
    },
    file_ids: fileIds.get(Number(m.id)) || [],
    share_text: share,
  };
}

/* ── Claims for the Merchants list and the profile (R24, R25) ──────────── */

/**
 * The open money cases of the company, oldest first, grouped by merchant (one query on idx_mc_open). Never throws: an
 * empty Map on any error (a missing table too). -> Map<client id, { open, oldest: { id, number, kind, order_number,
 * about, happened_on, age_days } }>
 */
export async function claimRows(tenantId, { tz = 'UTC', nowMs = Date.now() } = {}) {
  const out = new Map();
  try {
    const zone = companyTz(tz);
    const list = await query(
      `SELECT id, client_id, number, kind, order_number, about, happened_on, UNIX_TIMESTAMP(created_at) AS ts FROM merchant_cases
       WHERE tenant_id = ? AND status = 'open' AND kind IN (?) ORDER BY created_at, id`, [tenantId, MONEY_KINDS]);
    for (const r of list) {
      const k = Number(r.client_id);
      if (!out.has(k)) {
        out.set(k, {
          open: 0,
          oldest: {
            id: Number(r.id), number: Number(r.number), kind: r.kind, order_number: r.order_number || null, about: r.about || null,
            happened_on: r.happened_on ? String(r.happened_on).slice(0, 10) : null,
            age_days: daysBetween(zone, Number(r.ts) * 1000, nowMs),
          },
        });
      }
      out.get(k).open += 1;
    }
  } catch (e) {
    if (e?.code !== 'ER_NO_SUCH_TABLE') console.error('[MerchantCases] claims:', e.message);
    return new Map();
  }
  return out;
}

/** A merchant's open cases of every kind (idx_mc_client): 0 when the table is missing, null on any other error */
export async function openCaseCount(tenantId, clientId) {
  try {
    const [r] = await query("SELECT COUNT(*) AS n FROM merchant_cases WHERE tenant_id = ? AND client_id = ? AND status = 'open'", [tenantId, clientId]);
    return Number(r?.n) || 0;
  } catch (e) {
    if (e?.code === 'ER_NO_SUCH_TABLE') return 0;
    console.error('[MerchantCases] open count:', e.message);
    return null;
  }
}

/* ── The case list (GET /) ─────────────────────────────────────────────── */

export async function listCases(ctx, q = {}) {
  const { tenantId, can } = ctx;
  const clientId = idOf(q.client_id);
  if (!clientId) throw new CaseError(400, 'CLIENT_REQUIRED', 'Pick a merchant.');
  await ensureSignupColumns();
  const [company, m] = await Promise.all([companyOf(tenantId), merchantOf(tenantId, clientId)]);
  if (!m) throw new CaseError(404, 'MERCHANT_NOT_FOUND', 'Merchant not found.');
  const status = ['open', 'closed', 'all'].includes(q.status) ? q.status : 'all';
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 50);
  const page = Math.min(Math.max(parseInt(q.page, 10) || 1, 1), 100000); // review Nov 13: a huge page gave a 500
  const where = `c.tenant_id = ? AND c.client_id = ?${status === 'all' ? '' : ' AND c.status = ?'}`;
  const params = status === 'all' ? [tenantId, clientId] : [tenantId, clientId, status];
  const [list, counts] = await Promise.all([
    query(
      `SELECT ${CASE_COLS} FROM merchant_cases c WHERE ${where}
       ORDER BY (c.status = 'open') DESC, IF(c.status = 'open', COALESCE(c.last_message_at, c.created_at), c.closed_at) DESC, c.id DESC
       LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]),
    query('SELECT status, COUNT(*) AS n FROM merchant_cases WHERE tenant_id = ? AND client_id = ? GROUP BY status', [tenantId, clientId]),
  ]);
  const by = Object.fromEntries(counts.map(r => [r.status, Number(r.n) || 0]));
  const { items } = await decorate(tenantId, list, { money: can.money, tz: company.tz });
  return {
    merchant: merchantOut(m, company),
    currency: company.currency,
    timezone: company.tz,
    can,
    counts: { open: by.open || 0, closed: by.closed || 0 },
    cases: items,
    pagination: { page, limit, total: status === 'all' ? (by.open || 0) + (by.closed || 0) : by[status] || 0 },
  };
}

/* ── One case (GET /:id) ───────────────────────────────────────────────── */

async function holdBlock(tenantId, c) {
  let open = null;
  try {
    [open] = await query(
      'SELECT id, reason, UNIX_TIMESTAMP(created_at) AS ts FROM merchant_payout_holds WHERE tenant_id = ? AND client_id = ? AND released_at IS NULL ORDER BY id DESC LIMIT 1',
      [tenantId, c.client_id]);
  } catch (e) {
    if (e?.code !== 'ER_NO_SUCH_TABLE') throw e;
  }
  let waiting = null;
  try {
    const ctl = await payoutControls.controlsForMerchant(tenantId, c.client_id);
    waiting = ctl?.waiting ? { amount: num(ctl.waiting.amount), by: ctl.waiting.by || null } : null;
  } catch {
    waiting = null;
  }
  if (!open) return { state: 'none', id: null, reason: null, since: null, case_number: null, waiting };
  const [maker] = await query('SELECT id, number FROM merchant_cases WHERE tenant_id = ? AND hold_id = ? AND hold_made = 1 ORDER BY id LIMIT 1', [tenantId, open.id]);
  const state = maker ? (Number(maker.id) === Number(c.id) ? 'this_case' : 'linked_case') : 'by_hand';
  return {
    state, id: Number(open.id), reason: open.reason || null, since: iso(open.ts),
    case_number: state === 'linked_case' ? Number(maker.number) : null, waiting,
  };
}

export async function caseDetail(ctx, caseId) {
  const { tenantId, can } = ctx;
  const id = idOf(caseId);
  const c = id ? await caseOf(tenantId, id) : null;
  if (!c) throw notFound();
  await ensureSignupColumns();
  const [company, m] = await Promise.all([companyOf(tenantId), merchantOf(tenantId, c.client_id)]);
  if (!m) throw notFound();
  const merchant = merchantOut(m, company);
  const lang = merchant.lang;
  let order = c.order_id ? await orderOf(query, tenantId, c.order_id) : null;
  if (order && Number(order.client_id) !== Number(c.client_id)) order = null; // only the merchant's own order (R29)

  const [messages, files, events, photos] = await Promise.all([
    query(`SELECT ${MSG_COLS} FROM merchant_case_messages WHERE tenant_id = ? AND case_id = ? ORDER BY created_at, id`, [tenantId, c.id]),
    query(`SELECT ${FILE_COLS} FROM merchant_case_files WHERE tenant_id = ? AND case_id = ? ORDER BY id`, [tenantId, c.id]),
    query(`SELECT id, event, actor_name, amount, detail, created_at AS raw_at, UNIX_TIMESTAMP(created_at) AS ts FROM merchant_case_events
           WHERE tenant_id = ? AND case_id = ? ORDER BY created_at, id`, [tenantId, c.id]),
    order ? query(`SELECT id, photo_url, photo_type, caption, UNIX_TIMESTAMP(uploaded_at) AS ts FROM delivery_photos
                   WHERE tenant_id = ? AND order_id = ? ORDER BY uploaded_at DESC, id DESC`, [tenantId, order.id]) : [],
  ]);
  const facts = order && order.payment_method === 'cod' && round2(order.cod_amount) > 0 ? await cashFacts(tenantId, order) : null;
  const plan = c.order_id && !order ? { moved: true } : await planFor(tenantId, c, { order, facts: c.kind === 'missing_cash' ? facts : null });
  const { items: [full], raw } = await decorate(tenantId, [c], { money: can.money, tz: company.tz, full: true });
  const hold = can.money || can.admin ? await holdBlock(tenantId, c) : null;

  // The order and its cash (Cashflow only, R6)
  let orderOut = null;
  if (order) {
    const driver = await driverOf(query, tenantId, order.driver_id);
    let cash = null;
    if (can.money && facts) {
      const payoutId = order.merchant_payout_id == null ? null : Number(order.merchant_payout_id);
      let payout = null;
      if (payoutId > 0) {
        const [p] = await query('SELECT id, UNIX_TIMESTAMP(created_at) AS ts FROM merchant_payouts WHERE id = ? AND tenant_id = ?', [payoutId, tenantId]);
        payout = { number: payoutNumber(payoutId), at: iso(p?.ts) };
      }
      const collected = Number(order.cod_collected) || 0;
      cash = {
        planned: facts.planned, typed: facts.typed, taken: facts.taken, recorded: collected >= 1,
        stage: payoutId != null ? 'paid_out' : collected >= 2 ? 'handed_in' : collected >= 1 ? 'with_driver' : 'none',
        payout,
      };
    }
    orderOut = {
      id: Number(order.id), order_number: order.order_number, status: order.status,
      delivered_at: iso(order.delivered_ts), failed_at: iso(order.failed_ts), driver, payment_method: order.payment_method || null, cash,
    };
  }

  // Thread
  const eventsAt = new Map();
  for (const e of events) {
    const k = String(e.raw_at);
    if (!eventsAt.has(k)) eventsAt.set(k, []);
    eventsAt.get(k).push(e);
  }
  const fileIds = new Map();
  for (const f of files) {
    if (f.message_id == null) continue;
    const k = Number(f.message_id);
    if (!fileIds.has(k)) fileIds.set(k, []);
    fileIds.get(k).push(Number(f.id));
  }
  const ctxOut = { c, lang, currency: company.currency, money: can.money, eventsAt, fileIds };
  const hidden = can.money ? new Set() : new Set(['charged', 'hold_made', 'hold_linked', 'hold_released']);
  const copied = new Set(files.filter(f => f.delivery_photo_id != null).map(f => Number(f.delivery_photo_id)));
  const photoList = await Promise.all(photos.map(async p => ({
    id: Number(p.id), photo_type: p.photo_type || null, caption: captionOut(p.caption), uploaded_at: iso(p.ts),
    url: p.photo_url, local: (await checkPhoto(p.photo_url)).ok === true, copied: copied.has(Number(p.id)),
  })));

  // Actions
  const open = c.status === 'open';
  const credit = raw.creditBy.get(Number(c.id)) || null;
  const charge = raw.chargeBy.get(Number(c.id)) || null;
  const liveCharge = charge && !Number(charge.voided) ? charge : null;
  const holdLinked = !!(hold && hold.id && c.hold_id && Number(c.hold_id) === hold.id);
  const blocked = open && plan && !plan.moved && plan.blocked ? plan.blocked : null;
  const actions = {
    reply: true,
    note: true,
    proof: !!c.order_id,
    close_fixed: open && (c.kind !== 'missing_cash' || blocked === 'NOTHING_MISSING'),
    not_owed: open,
    reopen: c.status === 'closed' && OUTCOMES.includes(c.outcome),
    undo: can.admin && c.status === 'closed' && c.outcome === 'paid' && c.paid_action === 'credit' && !!credit && !Number(credit.voided)
      && credit.payout_id == null && (!liveCharge || liveCharge.settlement_id == null),
    hold: can.admin && open && MONEY_KINDS.includes(c.kind) && !holdLinked,
    pay: open ? planOut(plan, can) : null,
    blocked,
    blocked_case: blocked === 'ALREADY_PAID' ? plan.blocked_case : null,
  };

  return {
    case: full,
    merchant,
    can,
    currency: company.currency,
    timezone: company.tz,
    order: orderOut,
    messages: messages.map(msg => messageOut(msg, ctxOut)),
    files: files.map(fileOut),
    photos: photoList,
    events: events.filter(e => !hidden.has(e.event)).map(e => ({
      id: Number(e.id), event: e.event, actor_name: e.actor_name || null, amount: can.money ? num(e.amount) : null,
      detail: e.detail || null, created_at: iso(e.ts),
    })),
    hold: can.money ? hold : null,
    actions,
  };
}

/* ── Opening a case (POST /) ───────────────────────────────────────────── */

function checkOrderFor(kind, o) {
  if (o.status === 'cancelled') throw new CaseError(400, 'ORDER_CANCELLED', 'That order was cancelled.');
  if (kind === 'missing_cash') {
    if (o.payment_method !== 'cod' || !(round2(o.cod_amount) > 0)) throw new CaseError(400, 'NOT_CASH_ORDER', 'That order has no cash to collect.');
    if (o.status !== 'delivered') throw new CaseError(400, 'NOT_DELIVERED', 'That order isn’t delivered yet, so no cash was taken.');
  }
}
const isDay = (s) => {
  if (!DAY_RE.test(s)) return false;
  const [y, mo, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
};

function createdBody({ c, message, merchant, files, filesSaved, copied, email }) {
  const internal = !!Number(message.is_internal);
  return {
    id: Number(c.id),
    number: Number(c.number),
    status: c.status || 'open',
    message_id: Number(message.id),
    email: { status: internal ? null : email },
    files: files.map(fileOut),
    files_saved: filesSaved,
    proof: { copied },
    share: internal ? null : { whatsapp: merchant.whatsapp, text: shareText(merchant.lang, c, message.body) },
  };
}

/** The first answer again for a create that came twice with one client_key (R9) */
async function createdAgain(tenantId, c, merchant) {
  const [message] = await query(`SELECT ${MSG_COLS} FROM merchant_case_messages WHERE tenant_id = ? AND case_id = ? ORDER BY id LIMIT 1`, [tenantId, c.id]);
  const files = message ? await query(`SELECT ${FILE_COLS} FROM merchant_case_files WHERE tenant_id = ? AND case_id = ? AND message_id = ? ORDER BY id`, [tenantId, c.id, message.id]) : [];
  const [auto] = await query("SELECT id FROM merchant_case_events WHERE tenant_id = ? AND case_id = ? AND event = 'proof' AND detail = 'auto' LIMIT 1", [tenantId, c.id]);
  return createdBody({
    c, message: message || { id: 0, is_internal: 1, body: '' }, merchant, files, filesSaved: true, copied: auto ? 1 : 0,
    email: message?.email_status || null,
  });
}

/**
 * POST /: opens a case (R8, R9). body (multipart fields): client_id, kind, order_number?, happened_on?, parcels?, about?,
 * amount_asked?, message, internal, client_key. -> { created, data: Created }; created false for a repeated client_key.
 */
export async function openCase(ctx, body = {}, files = []) {
  const { tenantId, user, can } = ctx;
  const b = body || {};
  const kind = String(b.kind ?? '').trim();
  if (!CASE_KINDS.includes(kind)) throw new CaseError(400, 'BAD_KIND', 'Choose what the case is about.');
  const clientId = idOf(b.client_id);
  if (!clientId) throw new CaseError(404, 'MERCHANT_NOT_FOUND', 'Merchant not found.');
  await ensureSignupColumns();
  const [company, m] = await Promise.all([companyOf(tenantId), merchantOf(tenantId, clientId)]);
  if (!m) throw new CaseError(404, 'MERCHANT_NOT_FOUND', 'Merchant not found.');
  if ((m.approval || 'approved') !== 'approved') {
    const err = new CaseError(409, 'MERCHANT_NOT_APPROVED', 'OK this merchant first.', { approval: m.approval, name: m.company_name || m.full_name || null });
    Object.defineProperty(err, 'client', { value: m, enumerable: false });
    throw err;
  }
  const merchant = merchantOut(m, company);
  const key = String(b.client_key ?? '').trim();
  if (!KEY_RE.test(key)) throw new CaseError(400, 'BAD_KEY', 'Reload the page and try again.');
  const [seen] = await query(`SELECT ${CASE_COLS} FROM merchant_cases c WHERE c.tenant_id = ? AND c.client_key = ?`, [tenantId, key]);
  if (seen) {
    if (Number(seen.client_id) !== clientId) throw new CaseError(400, 'BAD_KEY', 'Reload the page and try again.');
    return { created: false, data: await createdAgain(tenantId, seen, merchant) };
  }

  const message = cleanText(b.message, 100000);
  if (!message) throw new CaseError(400, 'MESSAGE_REQUIRED', 'Write what happened.');
  if (charCount(message) > MESSAGE_MAX) throw new CaseError(400, 'MESSAGE_TOO_LONG', 'Keep the message to 4,000 characters.');
  const internal = isOn(b.internal);
  checkUploads(files);

  const orderRef = cut(line(b.order_number), 100).replace(/^#/, '');
  if (ORDER_REQUIRED.includes(kind) && !orderRef) throw new CaseError(400, 'ORDER_REQUIRED', 'Add the order number.');
  let order = null;
  if (orderRef) {
    [order] = await query(
      'SELECT id, client_id, order_number, status, payment_method, cod_amount FROM orders WHERE tenant_id = ? AND client_id = ? AND order_number = ? LIMIT 1',
      [tenantId, clientId, orderRef]);
    // Another merchant's or company's order reads the same as a missing one (R8)
    if (!order) throw new CaseError(400, 'ORDER_NOT_FOUND', 'We couldn’t find that order for this merchant.');
    checkOrderFor(kind, order);
  }
  let happenedOn = null;
  let parcels = null;
  if (kind === 'late_pickup') {
    const today = companyToday(company.tz);
    const raw = line(b.happened_on);
    happenedOn = raw || today;
    const [ty, tm, td] = today.split('-').map(Number);
    const earliest = new Date(Date.UTC(ty, tm - 1, td - 365)).toISOString().slice(0, 10);
    if (!isDay(happenedOn) || happenedOn > today || happenedOn < earliest) throw new CaseError(400, 'BAD_DAY', 'Pick a day that isn’t in the future, up to a year back.');
    const p = line(b.parcels);
    if (p) {
      if (!/^[0-9]{1,3}$/.test(p) || Number(p) < 1 || Number(p) > PARCELS_MAX) throw new CaseError(400, 'BAD_PARCELS', 'Parcels missed is a number from 1 to 999.');
      parcels = Number(p);
    }
  }
  let about = null;
  if (ABOUT_KINDS.includes(kind) && !order) {
    const a = line(b.about);
    if (charCount(a) > ABOUT_MAX) throw new CaseError(400, 'ABOUT_TOO_LONG', 'Keep it to 60 characters.');
    about = a || null;
  }
  let asked = null;
  if (sent(b.amount_asked)) {
    if (!can.money) throw new CaseError(403, 'MONEY_ROLE', 'People with Cashflow set amounts on cases.');
    if (['damaged', 'lost', 'wrong_price'].includes(kind)) {
      asked = amountOf(b.amount_asked);
      if (asked == null) throw new CaseError(400, 'BAD_AMOUNT', 'Type an amount more than 0, with up to 2 decimals.');
    }
  }

  const author = await authorOf(user);
  const actor = actorOf(user);
  const emailStatus = internal ? null : merchant.email_on_file ? 'pending' : 'no_email';
  let done = null;
  for (let attempt = 1; attempt <= 3 && !done; attempt++) {
    try {
      done = await inTx(async (conn) => {
        // Locks: the merchant, then the order (M3); every plain read comes after them
        await rowsOn(conn, 'SELECT id FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [clientId, tenantId]);
        let o = null;
        if (order) {
          o = await orderOf((sql, p) => rowsOn(conn, sql, p), tenantId, order.id, { lock: true });
          if (!o || Number(o.client_id) !== clientId) throw new CaseError(400, 'ORDER_NOT_FOUND', 'We couldn’t find that order for this merchant.');
          checkOrderFor(kind, o);
        }
        const [again] = await rowsOn(conn, 'SELECT id FROM merchant_cases WHERE tenant_id = ? AND client_key = ?', [tenantId, key]);
        if (again) return { repeat: Number(again.id) };
        let askedNow = asked;
        if (o) {
          // One open case per order and kind (R8), checked under the merchant's lock
          const [dup] = await rowsOn(conn, "SELECT id, number FROM merchant_cases WHERE tenant_id = ? AND order_id = ? AND kind = ? AND status = 'open' LIMIT 1", [tenantId, o.id, kind]);
          if (dup) throw new CaseError(409, 'CASE_OPEN', `Case ${dup.number} is already open for this order.`, { case: { id: Number(dup.id), number: Number(dup.number) } });
          if (kind === 'missing_cash') {
            const f = await cashFacts(tenantId, o, { conn });
            askedNow = round2(Math.max(0, f.planned - f.taken - f.mcSum));
          }
        }
        const [[next]] = await conn.query('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM merchant_cases WHERE tenant_id = ? FOR UPDATE', [tenantId]);
        const number = Number(next.n) || 1;
        const at = await nowOf(conn);
        const [ins] = await conn.query(
          `INSERT INTO merchant_cases (tenant_id, client_id, number, kind, status, order_id, order_number, happened_on, parcels, about, amount_asked,
             opened_by_side, opened_by, opened_by_name, client_key, last_message_at, last_message_by)
           VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, 'staff', ?, ?, ?, ?, 'staff')`,
          [tenantId, clientId, number, kind, o ? o.id : null, o ? o.order_number : null, happenedOn, parcels, about, askedNow,
            user.id || null, author.name, key, at]);
        const caseId = ins.insertId;
        const messageId = await addMessageRow(conn, {
          tenantId, caseId, kind: 'message', internal, userId: user.id, author, body: message, key, emailStatus, at,
        });
        await addEvent(conn, { tenantId, caseId, clientId, actor, event: 'opened', amount: askedNow, at });
        return { caseId, number, messageId, orderStatus: o ? o.status : null };
      });
    } catch (err) {
      if (err?.code === 'ER_DUP_ENTRY') {
        const [r] = await query('SELECT id FROM merchant_cases WHERE tenant_id = ? AND client_key = ?', [tenantId, key]);
        if (r) { done = { repeat: Number(r.id) }; break; }
        if (attempt < 3) continue; // another case took the number: try again
      }
      if (err instanceof CaseError && err.code === 'LOCKED' && attempt < 3) continue;
      throw err;
    }
  }
  if (done.repeat) {
    const c = await caseOf(tenantId, done.repeat);
    return { created: false, data: await createdAgain(tenantId, c, merchant) };
  }

  // After the commit: files, the automatic proof copy, the email, the audit (R11, S9, R26, R31)
  const saved = await saveFiles({ tenantId, caseId: done.caseId, messageId: done.messageId, files, internal, userId: user.id });
  const c = await caseOf(tenantId, done.caseId);
  const copied = c.order_id && done.orderStatus === 'delivered' ? await autoProof({ tenantId, c, actor }) : 0;
  const email = emailStatus === 'pending' ? await deliverEmail(tenantId, done.messageId) : { status: emailStatus };
  await logAudit({
    tenantId, userId: user.id, action: 'merchant.case_opened', entityType: 'client', entityId: clientId,
    newValue: { case_id: done.caseId, number: done.number, kind, order_id: c.order_id || null, internal },
  });
  return {
    created: true,
    data: createdBody({
      c, message: { id: done.messageId, is_internal: internal ? 1 : 0, body: message }, merchant,
      files: saved.files, filesSaved: saved.ok, copied, email: email.status,
    }),
  };
}

/* ── Replies and notes (POST /:id/messages) ────────────────────────────── */

export async function addMessage(ctx, caseId, body = {}, files = []) {
  const { tenantId, user, can } = ctx;
  const id = idOf(caseId);
  const c = id ? await caseOf(tenantId, id) : null;
  if (!c) throw notFound();
  const b = body || {};
  const key = String(b.client_key ?? '').trim();
  if (!KEY_RE.test(key)) throw new CaseError(400, 'BAD_KEY', 'Reload the page and try again.');
  await ensureSignupColumns();
  const [company, m] = await Promise.all([companyOf(tenantId), merchantOf(tenantId, c.client_id)]);
  if (!m) throw notFound();
  const merchant = merchantOut(m, company);
  const again = async () => {
    const [row] = await query(`SELECT ${MSG_COLS} FROM merchant_case_messages WHERE tenant_id = ? AND case_id = ? AND client_key = ?`, [tenantId, c.id, key]);
    if (!row) return null;
    const rowFiles = await query(`SELECT ${FILE_COLS} FROM merchant_case_files WHERE tenant_id = ? AND case_id = ? AND message_id = ? ORDER BY id`, [tenantId, c.id, row.id]);
    const fileIds = new Map([[Number(row.id), rowFiles.map(f => Number(f.id))]]);
    const internal = !!Number(row.is_internal);
    return {
      message: messageOut(row, { c, lang: merchant.lang, currency: company.currency, money: can.money, eventsAt: new Map(), fileIds }),
      email: { status: internal ? null : row.email_status || null },
      files: rowFiles.map(fileOut),
      files_saved: true,
      share: internal ? null : { whatsapp: merchant.whatsapp, text: shareText(merchant.lang, c, row.body) },
      mailed_files: 0,
      named_files: [],
    };
  };
  const repeat = await again();
  if (repeat) return { created: false, data: repeat };

  const message = cleanText(b.message, 100000);
  const hasFiles = Array.isArray(files) && files.length > 0;
  if (!message && !hasFiles) throw new CaseError(400, 'MESSAGE_REQUIRED', 'Write a reply or add a file.');
  if (charCount(message) > MESSAGE_MAX) throw new CaseError(400, 'MESSAGE_TOO_LONG', 'Keep the message to 4,000 characters.');
  checkUploads(files);
  const internal = isOn(b.internal);
  const author = await authorOf(user);
  const emailStatus = internal ? null : merchant.email_on_file ? 'pending' : 'no_email';
  let messageId;
  try {
    messageId = await inTx(async (conn) => {
      const newId = await addMessageRow(conn, { tenantId, caseId: c.id, kind: 'message', internal, userId: user.id, author, body: message, key, emailStatus });
      // Staff may write on a closed case; it stays closed (R10)
      await conn.query("UPDATE merchant_cases SET last_message_at = NOW(3), last_message_by = 'staff' WHERE id = ? AND tenant_id = ?", [c.id, tenantId]);
      return newId;
    });
  } catch (err) {
    if (err?.code === 'ER_DUP_ENTRY') {
      const r = await again();
      if (r) return { created: false, data: r };
    }
    throw err;
  }
  const saved = await saveFiles({ tenantId, caseId: c.id, messageId, files, internal, userId: user.id });
  const email = emailStatus === 'pending' ? await deliverEmail(tenantId, messageId) : { status: emailStatus, mailed: 0, named: [] };
  const [row] = await query(`SELECT ${MSG_COLS} FROM merchant_case_messages WHERE id = ?`, [messageId]);
  const fileIds = new Map([[Number(messageId), saved.files.map(f => Number(f.id))]]);
  return {
    created: true,
    data: {
      message: messageOut(row, { c, lang: merchant.lang, currency: company.currency, money: can.money, eventsAt: new Map(), fileIds }),
      email: { status: internal ? null : email.status },
      files: saved.files.map(fileOut),
      files_saved: saved.ok,
      share: internal ? null : { whatsapp: merchant.whatsapp, text: shareText(merchant.lang, c, message) },
      mailed_files: email.mailed || 0,
      named_files: email.named || [],
    },
  };
}

/** POST /:id/messages/:messageId/email: Email again, only for a failed send or one stuck for 10 minutes (M14) */
export async function emailAgain(ctx, caseId, messageId) {
  const { tenantId } = ctx;
  const id = idOf(caseId);
  const mid = idOf(messageId);
  const c = id ? await caseOf(tenantId, id) : null;
  if (!c || !mid) throw notFound();
  const [msg] = await query('SELECT id FROM merchant_case_messages WHERE id = ? AND case_id = ? AND tenant_id = ?', [mid, c.id, tenantId]);
  if (!msg) throw notFound();
  const r = await deliverEmail(tenantId, mid, { retry: true });
  return { status: r.status === 'sent' ? 'sent' : 'failed', error: r.status === 'sent' ? null : r.error || null };
}

/* ── Holds (R21) ───────────────────────────────────────────────────────── */

/**
 * Inside a close or a payment, after the case row is updated: releases the hold this case links when a case made it
 * and no other open case links it. A hold made by hand is never released by a case.
 * -> { released, released_id, released_reason, kept_reason }
 */
async function releaseOnClose(conn, { tenantId, c, user, actor, at }) {
  const out = { released: false, released_id: null, released_reason: null, kept_reason: null };
  try {
    if (c.hold_id) {
      const [h] = await rowsOn(conn, 'SELECT id, reason, released_at FROM merchant_payout_holds WHERE id = ? AND tenant_id = ? FOR UPDATE', [c.hold_id, tenantId]);
      if (h && h.released_at == null) {
        const [[made]] = await conn.query('SELECT COUNT(*) AS n FROM merchant_cases WHERE tenant_id = ? AND hold_id = ? AND hold_made = 1', [tenantId, h.id]);
        const [[others]] = await conn.query("SELECT COUNT(*) AS n FROM merchant_cases WHERE tenant_id = ? AND hold_id = ? AND status = 'open' AND id <> ?", [tenantId, h.id, c.id]);
        if (Number(made.n) > 0 && Number(others.n) === 0) {
          const r = await need(payoutControls, 'releaseHoldById')(conn, { tenantId, holdId: Number(h.id), userId: user?.id || null });
          if (r?.released) {
            out.released = true;
            out.released_id = Number(h.id);
            out.released_reason = r.reason ?? h.reason ?? null;
            await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'hold_released', refType: 'hold', refId: h.id, at });
          }
        }
      }
    }
    if (!out.released) {
      const [h] = await rowsOn(conn, 'SELECT id, reason FROM merchant_payout_holds WHERE tenant_id = ? AND client_id = ? AND released_at IS NULL ORDER BY id DESC LIMIT 1', [tenantId, c.client_id]);
      if (h) out.kept_reason = h.reason || null;
    }
  } catch (e) {
    if (e?.code !== 'ER_NO_SUCH_TABLE') throw e;
  }
  return out;
}
const holdAnswer = (h, can) => (can.money && (h.released || h.kept_reason) ? { released: h.released, kept_reason: h.released ? null : h.kept_reason } : null);
async function auditRelease(tenantId, user, c, h) {
  if (!h.released) return;
  await logAudit({ tenantId, userId: user.id, action: 'merchant.payout_release', entityType: 'client', entityId: c.client_id,
    oldValue: { reason: h.released_reason }, newValue: { case_id: Number(c.id), hold_id: h.released_id } });
}

/** POST /:id/hold (admins): hold the merchant's payouts until this case closes, or link to the hold already open */
export async function holdForCase(ctx, caseId) {
  const { tenantId, user, can } = ctx;
  const id = idOf(caseId);
  const pre = id ? await caseOf(tenantId, id) : null;
  if (!pre) throw notFound();
  if (!can.admin) throw new CaseError(403, 'ADMINS_ONLY', 'An admin holds payouts.');
  await payoutControls.ensurePayoutControlsSchema(); // C9: before the transaction (DDL commits)
  const company = await companyOf(tenantId);
  const actor = actorOf(user);
  const r = await inTx(async (conn) => {
    await rowsOn(conn, 'SELECT id FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [pre.client_id, tenantId]);
    const c = await caseOf(tenantId, id, (sql, p) => rowsOn(conn, `${sql} FOR UPDATE`, p));
    if (!c) throw notFound();
    if (c.status !== 'open') throw new CaseError(409, 'NOT_OPEN', 'This case is closed.');
    if (!MONEY_KINDS.includes(c.kind)) throw new CaseError(409, 'NOT_MONEY_KIND', 'This case has no money to hold for.');
    const open = await need(payoutControls, 'openHoldOf')(conn, { tenantId, clientId: c.client_id, lock: true });
    const madeByCase = async (holdId) => {
      const [[n]] = await conn.query('SELECT COUNT(*) AS n FROM merchant_cases WHERE tenant_id = ? AND hold_id = ? AND hold_made = 1', [tenantId, holdId]);
      return Number(n.n) > 0;
    };
    if (open && c.hold_id && Number(c.hold_id) === Number(open.id)) {
      const mine = Number(c.hold_made) === 1;
      return { created: false, c, hold: { id: Number(open.id), state: mine ? 'this_case' : 'linked', made_by: mine || await madeByCase(open.id) ? 'case' : 'hand', reason: open.reason || null, since: open.created_at || null }, cancelled: null };
    }
    if (open) {
      await conn.query('UPDATE merchant_cases SET hold_id = ?, hold_made = 0 WHERE id = ? AND tenant_id = ?', [open.id, c.id, tenantId]);
      await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'hold_linked', refType: 'hold', refId: open.id });
      return { created: true, linked: true, c, hold: { id: Number(open.id), state: 'linked', made_by: await madeByCase(open.id) ? 'case' : 'hand', reason: open.reason || null, since: open.created_at || null }, cancelled: null };
    }
    const reason = cut(caseText(company.lang, 'case_line', { number: c.number, title: caseTitle(company.lang, c, company.tz) }), 255);
    const made = await need(payoutControls, 'insertHold')(conn, { tenantId, clientId: c.client_id, reason, userId: user.id || null });
    await conn.query('UPDATE merchant_cases SET hold_id = ?, hold_made = 1 WHERE id = ? AND tenant_id = ?', [made.id, c.id, tenantId]);
    await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'hold_made', refType: 'hold', refId: made.id, detail: made.reason || reason });
    const [h] = await rowsOn(conn, 'SELECT UNIX_TIMESTAMP(created_at) AS ts FROM merchant_payout_holds WHERE id = ?', [made.id]);
    return {
      created: true, linked: false, c,
      hold: { id: Number(made.id), state: 'this_case', made_by: 'case', reason: made.reason || reason, since: iso(h?.ts) },
      cancelled: made.cancelled_waiting ? { amount: num(made.cancelled_waiting.amount) } : null,
    };
  });
  if (r.created) {
    await logAudit(r.linked
      ? { tenantId, userId: user.id, action: 'merchant.payout_hold_linked', entityType: 'client', entityId: r.c.client_id, newValue: { hold_id: r.hold.id, case_id: Number(r.c.id) } }
      : { tenantId, userId: user.id, action: 'merchant.payout_hold', entityType: 'client', entityId: r.c.client_id, newValue: { reason: r.hold.reason, case_id: Number(r.c.id) } });
  }
  return { created: r.created, data: { hold: r.hold, cancelled_waiting: r.cancelled } };
}

/** Exported for the contract's list (DESIGN-f 9): the release step of a close or a payment, inside its transaction */
export const releaseCaseHold = releaseOnClose;

/* ── Paying a case (POST /:id/pay) ─────────────────────────────────────── */

function cashError(err) {
  if (!isCodedError(err)) return err;
  switch (err.code) {
    case 'ORDER_NOT_FOUND': return new CaseError(409, 'ORDER_MOVED', 'The order changed. Check the case again.');
    case 'BAD_AMOUNT': return new CaseError(400, 'BAD_AMOUNT', 'Type an amount more than 0, with up to 2 decimals.');
    case 'ALREADY_RECORDED': return new CaseError(409, 'CASH_UNCLEAR', BLOCKED_TEXT.CASH_UNCLEAR);
    case 'CASE_CREDIT_PAID': return new CaseError(409, 'CASE_CREDIT_PAID', 'A case already paid the merchant for this parcel.', { case: err.extra?.case || null });
    default: return new CaseError(err.status, err.code, err.message, err.extra || {});
  }
}
function noteError(err) {
  if (!isCodedError(err)) return err;
  switch (err.code) {
    case 'OVER_ROOM': return new CaseError(400, 'OVER_MAX', 'That’s more than the invoice can still be credited.', { max: num(err.extra?.room) });
    case 'BAD_AMOUNT': return new CaseError(400, 'BAD_AMOUNT', 'Type an amount more than 0, with up to 2 decimals.');
    case 'INVOICE_NOT_FOUND':
    case 'NOT_A_FEE_INVOICE':
    case 'NOT_ISSUED': return new CaseError(409, 'NO_INVOICE', BLOCKED_TEXT.NO_INVOICE);
    default: return new CaseError(err.status, err.code, err.message, err.extra || {});
  }
}

/**
 * POST /:id/pay { path, amount, charge_driver?, amount_asked?, token } (R13 to R18). One transaction: the money row(s),
 * the case closed as paid, the outcome message, the events and the hold release. Audit and email after the commit.
 */
export async function payCase(ctx, caseId, body = {}) {
  const { tenantId, user, can } = ctx;
  const id = idOf(caseId);
  const pre = id ? await caseOf(tenantId, id) : null;
  if (!pre) throw notFound();
  const b = body || {};
  const pathName = String(b.path ?? '');
  if (!PATHS.includes(pathName)) throw new CaseError(400, 'BAD_PATH', 'Pick how to pay this case.');
  if (pathName === 'record_cash' ? !can.record_cash : !can.admin) {
    const code = pathName === 'record_cash' ? (can.money ? 'NEEDS_WALLET' : 'MONEY_ROLE') : (can.money ? 'ADMINS_ONLY' : 'MONEY_ROLE');
    throw new CaseError(403, code, code === 'NEEDS_WALLET' ? 'Recording cash needs Wallet in your role.'
      : code === 'ADMINS_ONLY' ? 'An admin pays this case.' : 'People with Cashflow settle the money on cases.');
  }
  const amount = amountOf(b.amount);
  if (amount == null) throw new CaseError(400, 'BAD_AMOUNT', 'Type an amount more than 0, with up to 2 decimals.');
  const askSent = sent(b.amount_asked);
  const askValue = askSent ? amountOf(b.amount_asked) : null;
  if (askSent && askValue == null) throw new CaseError(400, 'BAD_AMOUNT', 'Type the value they ask: more than 0, with up to 2 decimals.');
  const token = String(b.token ?? '');
  const wantCharge = isOn(b.charge_driver);

  // Schemas before the transaction (M11, C9)
  await ensureSignupColumns();
  await payoutControls.ensurePayoutControlsSchema().catch(e => console.error('[MerchantCases] payout controls schema:', e.message));
  await codCash.ensureCodCollectedAmountColumn();
  if (pathName === 'credit_note') await invoicePayments.ensureInvoiceLedgerSchema().catch(e => console.error('[MerchantCases] invoice ledger schema:', e.message));
  const [company, m] = await Promise.all([companyOf(tenantId), merchantOf(tenantId, pre.client_id)]);
  if (!m) throw notFound();
  const merchant = merchantOut(m, company);
  const author = await authorOf(user);
  const actor = actorOf(user);

  const r = await inTx(async (conn) => {
    // Locks in one order (M3): the merchant, the case, the order, then the money rows
    await rowsOn(conn, 'SELECT id FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [pre.client_id, tenantId]);
    const c = await caseOf(tenantId, id, (sql, p) => rowsOn(conn, `${sql} FOR UPDATE`, p));
    if (!c) throw notFound();
    if (c.status !== 'open') throw new CaseError(409, 'ALREADY_CLOSED', 'This case is closed already.');
    if (!MONEY_KINDS.includes(c.kind)) throw new CaseError(409, 'NOT_MONEY_KIND', 'This case has no money to settle.');
    let order = null;
    if (c.order_id) {
      order = await orderOf((sql, p) => rowsOn(conn, sql, p), tenantId, c.order_id, { lock: true });
      if (!order || Number(order.client_id) !== Number(c.client_id)) throw new CaseError(409, 'ORDER_MOVED', 'The order now belongs to another merchant.');
    }
    let invoice;
    if (c.kind === 'wrong_price' && order) invoice = (await rowsOn(conn, `${FEE_INVOICE_SQL} FOR UPDATE`, [tenantId, c.client_id, order.id]))[0] || null;
    const plan = await planFor(tenantId, c, { conn, order, invoice });
    if (!plan || plan.moved) throw new CaseError(409, 'ORDER_MOVED', 'The order now belongs to another merchant.');
    if (plan.blocked) {
      throw new CaseError(409, plan.blocked, BLOCKED_TEXT[plan.blocked] || 'This case can’t be paid now.',
        plan.blocked === 'ALREADY_PAID' ? { number: plan.blocked_case?.number ?? null, case: plan.blocked_case || null } : {});
    }
    if (plan.path !== pathName || plan.token !== token) {
      throw new CaseError(409, 'PLAN_CHANGED', 'This case changed. Check the amounts again.', { plan: planOut(plan, can) });
    }
    // The value asked first, for a damaged or lost parcel with none yet (R16)
    let max = plan.max;
    const at = await nowOf(conn);
    if (plan.ask_needed) {
      if (askValue == null) throw new CaseError(400, 'ASK_NEEDED', 'Type the value they ask first.');
      await conn.query('UPDATE merchant_cases SET amount_asked = ? WHERE id = ? AND tenant_id = ?', [askValue, c.id, tenantId]);
      await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'asked_set', amount: askValue });
      c.amount_asked = askValue;
      max = askValue;
    }
    if (max == null || amount > max + 0.004) throw new CaseError(400, 'OVER_MAX', 'That’s more than this case can pay.', { max: num(max) });

    const ids = { adjustment_id: null, driver_adjustment_id: null, wallet_tx_id: null, credit_note_id: null };
    const english = caseTitle('en', c);
    let creditNote = null;
    if (pathName === 'record_cash') {
      // R14: the Wallet's COD Uncollected step, in this transaction (lib/cod-cash.js)
      let rec;
      try {
        rec = await need(codCash, 'recordCashTaken')({
          conn, tenantId, orderId: order.id, amount, note: `COD collected for ${order.order_number} (case ${c.number})`,
          userId: user.id || null, uncollectedOnly: true,
        });
      } catch (err) { throw cashError(err); }
      ids.wallet_tx_id = rec?.wallet_tx_id ?? null;
      await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'cash_recorded', amount, refType: 'wallet_tx', refId: ids.wallet_tx_id, detail: plan.driver?.name || null, at });
    } else if (pathName === 'credit') {
      // R15, R16: the case credit, paid by the next payout (merchant-payouts.js pays positive adjustments)
      const [ins] = await conn.query(
        `INSERT INTO merchant_adjustments (tenant_id, client_id, kind, amount, happened_at, notes, created_by, case_id, order_id)
         VALUES (?, ?, 'case', ?, NOW(), ?, ?, ?, ?)`,
        [tenantId, c.client_id, amount, cut(`Case ${c.number}: ${english}`, 500), user.id || null, c.id, order.id]);
      ids.adjustment_id = ins.insertId;
      await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'credited', amount, refType: 'adjustment', refId: ins.insertId, at });
      // The driver charge, never twice for one order (M4): already_charged was read under the order lock
      if (wantCharge && plan.driver && !plan.already) {
        const note = caseText(company.lang, 'case_line', { number: c.number, title: caseTitle(company.lang, c, company.tz) });
        const [dins] = await conn.query(
          `INSERT INTO driver_adjustments (tenant_id, driver_id, kind, amount, happened_on, method, notes, created_by, order_id, case_id)
           VALUES (?, ?, 'deduction', ?, ?, NULL, ?, ?, ?, ?)`,
          [tenantId, plan.driver.id, amount, companyToday(company.tz), cut(note, 500), user.id || null, order.id, c.id]);
        ids.driver_adjustment_id = dins.insertId;
        await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'charged', amount, refType: 'driver_adjustment', refId: dins.insertId, detail: plan.driver.name, at });
      }
    } else {
      // R17: a credit note on the fee invoice (lib/invoice-payments.js), the invoice locked above
      try {
        creditNote = await need(invoicePayments, 'addCreditNote')(conn, {
          tenantId, invoiceId: plan.invoice.id, amount, reason: `Case ${c.number}: ${english}`, userId: user.id || null,
        });
      } catch (err) { throw noteError(err); }
      ids.credit_note_id = creditNote?.id ?? null;
      await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'credit_note', amount, refType: 'invoice', refId: ids.credit_note_id, detail: plan.invoice.number, at });
    }

    const upd = await conn.query(
      `UPDATE merchant_cases SET status = 'closed', outcome = 'paid', outcome_note = NULL, paid_action = ?, paid_amount = ?, credit_note_id = ?,
         closed_at = NOW(), closed_by = ?, closed_by_name = ?, last_message_at = ?, last_message_by = 'staff'
       WHERE id = ? AND tenant_id = ? AND status = 'open'`,
      [pathName, amount, ids.credit_note_id, user.id || null, author.name, at, c.id, tenantId]);
    if (!upd[0].affectedRows) throw new CaseError(409, 'ALREADY_CLOSED', 'This case is closed already.');
    const emailStatus = merchant.email_on_file ? 'pending' : 'no_email';
    const messageId = await addMessageRow(conn, { tenantId, caseId: c.id, kind: 'outcome', internal: false, userId: user.id, author, body: '', emailStatus, at });
    await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'closed', detail: 'paid', at });
    c.status = 'closed';
    const hold = await releaseOnClose(conn, { tenantId, c, user, actor, at });
    return { c, ids, creditNote, invoice: plan.invoice, messageId, emailStatus, hold };
  });

  await logAudit({
    tenantId, userId: user.id, action: 'merchant.case_paid', entityType: 'client', entityId: r.c.client_id,
    newValue: { case_id: Number(r.c.id), path: pathName, amount, ...r.ids },
  });
  if (r.creditNote) {
    await logAudit({
      tenantId, userId: user.id, action: 'invoice.credit_note', entityType: 'invoice', entityId: r.creditNote.id,
      oldValue: { original_invoice: r.creditNote.original?.invoice_number || r.invoice?.number || null },
      newValue: { credit_note: r.creditNote.invoice_number, amount: -amount },
    });
  }
  await auditRelease(tenantId, user, r.c, r.hold);
  const email = r.emailStatus === 'pending' ? await deliverEmail(tenantId, r.messageId) : { status: r.emailStatus };
  const full = await caseFull(tenantId, r.c.id, can, company.tz);
  const outcome = { outcome: 'paid', action: pathName, amount, invoice: r.invoice?.number || null, note: null };
  return {
    case: full,
    paid: full?.paid || null,
    email: { status: email.status },
    share: { whatsapp: merchant.whatsapp, text: shareText(merchant.lang, r.c, outcomeSentence(merchant.lang, r.c, outcome, company.currency)) },
    hold: holdAnswer(r.hold, can),
  };
}

/* ── Close, open again, undo (R19, R20) ────────────────────────────────── */

/** POST /:id/close (multipart: outcome 'fixed' | 'not_owed', note) */
export async function closeCase(ctx, caseId, body = {}) {
  const { tenantId, user, can } = ctx;
  const id = idOf(caseId);
  const pre = id ? await caseOf(tenantId, id) : null;
  if (!pre) throw notFound();
  const b = body || {};
  const outcome = String(b.outcome ?? '').trim();
  if (!OUTCOMES.includes(outcome)) throw new CaseError(400, 'BAD_OUTCOME', 'Choose fixed or not owed.');
  const note = cleanText(b.note, 100000);
  const len = charCount(note);
  if (outcome === 'not_owed') {
    if (len < 3) throw new CaseError(400, 'REASON_REQUIRED', 'Write the reason.');
    if (len > REASON_MAX) throw new CaseError(400, 'REASON_TOO_LONG', 'Keep the reason to 300 characters.');
  } else if (len > NOTE_MAX) throw new CaseError(400, 'NOTE_TOO_LONG', 'Keep the note to 300 characters.');
  await ensureSignupColumns();
  await payoutControls.ensurePayoutControlsSchema().catch(e => console.error('[MerchantCases] payout controls schema:', e.message));
  const [company, m] = await Promise.all([companyOf(tenantId), merchantOf(tenantId, pre.client_id)]);
  if (!m) throw notFound();
  const merchant = merchantOut(m, company);
  const author = await authorOf(user);
  const actor = actorOf(user);

  const r = await inTx(async (conn) => {
    await rowsOn(conn, 'SELECT id FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [pre.client_id, tenantId]);
    const c = await caseOf(tenantId, id, (sql, p) => rowsOn(conn, `${sql} FOR UPDATE`, p));
    if (!c) throw notFound();
    if (c.status !== 'open') throw new CaseError(409, 'ALREADY_CLOSED', 'This case is closed already.');
    // S7: fixed on missing cash only once nothing is missing
    if (outcome === 'fixed' && c.kind === 'missing_cash') {
      const order = c.order_id ? await orderOf((sql, p) => rowsOn(conn, sql, p), tenantId, c.order_id, { lock: true }) : null;
      const plan = order && Number(order.client_id) === Number(c.client_id) ? await planFor(tenantId, c, { conn, order }) : null;
      if (!plan || plan.blocked !== 'NOTHING_MISSING') throw new CaseError(400, 'BAD_OUTCOME', 'Close it as fixed once nothing is missing.');
    }
    const at = await nowOf(conn);
    await conn.query(
      `UPDATE merchant_cases SET status = 'closed', outcome = ?, outcome_note = ?, closed_at = NOW(), closed_by = ?, closed_by_name = ?,
         last_message_at = ?, last_message_by = 'staff'
       WHERE id = ? AND tenant_id = ? AND status = 'open'`,
      [outcome, note || null, user.id || null, author.name, at, c.id, tenantId]);
    const emailStatus = merchant.email_on_file ? 'pending' : 'no_email';
    const messageId = await addMessageRow(conn, { tenantId, caseId: c.id, kind: 'outcome', internal: false, userId: user.id, author, body: note, emailStatus, at });
    await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'closed', detail: outcome, at });
    c.status = 'closed';
    const hold = await releaseOnClose(conn, { tenantId, c, user, actor, at });
    return { c, messageId, emailStatus, hold };
  });

  await logAudit({ tenantId, userId: user.id, action: 'merchant.case_closed', entityType: 'client', entityId: r.c.client_id, newValue: { case_id: Number(r.c.id), outcome } });
  await auditRelease(tenantId, user, r.c, r.hold);
  const email = r.emailStatus === 'pending' ? await deliverEmail(tenantId, r.messageId) : { status: r.emailStatus };
  const full = await caseFull(tenantId, r.c.id, can, company.tz);
  return {
    case: full,
    email: { status: email.status },
    share: { whatsapp: merchant.whatsapp, text: shareText(merchant.lang, r.c, outcomeSentence(merchant.lang, r.c, { outcome, note: note || null }, company.currency)) },
    hold: holdAnswer(r.hold, can),
  };
}

/** POST /:id/reopen: a fixed or not owed case opens again; no money, no email, no hold (R20) */
export async function reopenCase(ctx, caseId) {
  const { tenantId, user, can } = ctx;
  const id = idOf(caseId);
  const pre = id ? await caseOf(tenantId, id) : null;
  if (!pre) throw notFound();
  const company = await companyOf(tenantId);
  const actor = actorOf(user);
  const c = await inTx(async (conn) => {
    await rowsOn(conn, 'SELECT id FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [pre.client_id, tenantId]);
    const row = await caseOf(tenantId, id, (sql, p) => rowsOn(conn, `${sql} FOR UPDATE`, p));
    if (!row) throw notFound();
    if (row.status !== 'closed') throw new CaseError(409, 'NOT_CLOSED', 'This case is open.');
    if (row.outcome === 'paid') throw new CaseError(409, 'USE_UNDO', 'A paid case opens again with Undo the payment.');
    if (row.order_id) {
      const [dup] = await rowsOn(conn, "SELECT id, number FROM merchant_cases WHERE tenant_id = ? AND order_id = ? AND kind = ? AND status = 'open' AND id <> ? LIMIT 1", [tenantId, row.order_id, row.kind, row.id]);
      if (dup) throw new CaseError(409, 'CASE_OPEN', `Case ${dup.number} is already open for this order.`, { case: { id: Number(dup.id), number: Number(dup.number) } });
    }
    await conn.query(
      `UPDATE merchant_cases SET status = 'open', outcome = NULL, outcome_note = NULL, closed_at = NULL, closed_by = NULL, closed_by_name = NULL
       WHERE id = ? AND tenant_id = ? AND status = 'closed'`, [row.id, tenantId]);
    await addEvent(conn, { tenantId, caseId: row.id, clientId: row.client_id, actor, event: 'reopened' });
    return row;
  });
  await logAudit({ tenantId, userId: user.id, action: 'merchant.case_reopened', entityType: 'client', entityId: c.client_id, newValue: { case_id: Number(c.id) } });
  return { case: await caseFull(tenantId, c.id, can, company.tz) };
}

/**
 * POST /:id/undo (admins; multipart reason): voids a case credit and its charge while neither is paid out or in a
 * closing, both rows locked; the case opens again with its paid fields cleared. No email (R20, M7).
 */
export async function undoPayment(ctx, caseId, body = {}) {
  const { tenantId, user, can } = ctx;
  const id = idOf(caseId);
  const pre = id ? await caseOf(tenantId, id) : null;
  if (!pre) throw notFound();
  if (!can.admin) throw new CaseError(403, 'ADMINS_ONLY', 'An admin undoes a payment.');
  const reason = cleanText(body?.reason, 100000);
  const len = charCount(reason);
  if (len < 3) throw new CaseError(400, 'REASON_REQUIRED', 'Write the reason.');
  if (len > REASON_MAX) throw new CaseError(400, 'REASON_TOO_LONG', 'Keep the reason to 300 characters.');
  const company = await companyOf(tenantId);
  const actor = actorOf(user);
  const r = await inTx(async (conn) => {
    await rowsOn(conn, 'SELECT id FROM clients WHERE id = ? AND tenant_id = ? FOR UPDATE', [pre.client_id, tenantId]);
    const c = await caseOf(tenantId, id, (sql, p) => rowsOn(conn, `${sql} FOR UPDATE`, p));
    if (!c) throw notFound();
    if (c.status !== 'closed' || c.outcome !== 'paid') throw new CaseError(409, 'NOT_PAID', 'This case wasn’t paid.');
    if (c.paid_action === 'record_cash') throw new CaseError(409, 'CANT_UNDO_CASH', 'Recorded cash stays on the order. Fix it in Wallet if needed.');
    if (c.paid_action === 'credit_note') throw new CaseError(409, 'CANT_UNDO_FEE', 'Credit notes stay in Invoices.');
    // Review Nov 13: Undo opens the case again, so the one open case per order and kind rule holds here too (as reopen)
    if (c.order_id) {
      const [dup] = await rowsOn(conn, "SELECT id, number FROM merchant_cases WHERE tenant_id = ? AND order_id = ? AND kind = ? AND status = 'open' AND id <> ? LIMIT 1", [tenantId, c.order_id, c.kind, c.id]);
      if (dup) throw new CaseError(409, 'CASE_OPEN', `Case ${dup.number} is already open for this order. Close it first.`, { case: { id: Number(dup.id), number: Number(dup.number) } });
    }
    if (c.paid_action !== 'credit') throw new CaseError(409, 'NOT_PAID', 'This case wasn’t paid.');
    if (c.order_id) await rowsOn(conn, 'SELECT id FROM orders WHERE id = ? AND tenant_id = ? FOR UPDATE', [c.order_id, tenantId]);
    const [credit] = await rowsOn(conn,
      "SELECT id, amount, payout_id FROM merchant_adjustments WHERE tenant_id = ? AND case_id = ? AND kind = 'case' AND voided_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [tenantId, c.id]);
    if (!credit) throw new CaseError(409, 'NOT_PAID', 'This case has no live credit.');
    if (credit.payout_id != null) {
      const [p] = await rowsOn(conn, 'SELECT id, UNIX_TIMESTAMP(created_at) AS ts FROM merchant_payouts WHERE id = ? AND tenant_id = ?', [credit.payout_id, tenantId]);
      throw new CaseError(409, 'IN_PAYOUT', 'Money already paid out never changes: open a new case for a later fix.',
        { number: payoutNumber(Number(credit.payout_id)), at: iso(p?.ts) });
    }
    const [charge] = c.order_id ? await rowsOn(conn,
      'SELECT id, amount, settlement_id FROM driver_adjustments WHERE tenant_id = ? AND order_id = ? AND case_id = ? AND voided_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE',
      [tenantId, c.order_id, c.id]) : [];
    if (charge && charge.settlement_id != null) {
      throw new CaseError(409, 'IN_CLOSING', 'The driver’s charge is in a closing. Undo that closing first.', { closing: `DS-${charge.settlement_id}` });
    }
    const [v1] = await conn.query(
      'UPDATE merchant_adjustments SET voided_at = NOW(), voided_by = ? WHERE id = ? AND tenant_id = ? AND payout_id IS NULL AND voided_at IS NULL',
      [user.id || null, credit.id, tenantId]);
    if (v1.affectedRows !== 1) throw new CaseError(409, 'LOCKED', 'Someone changed this just now. Try again.');
    if (charge) {
      const [v2] = await conn.query(
        'UPDATE driver_adjustments SET voided_at = NOW(), voided_by = ?, void_reason = ? WHERE id = ? AND tenant_id = ? AND settlement_id IS NULL AND voided_at IS NULL',
        [user.id || null, `Case ${c.number} undone`, charge.id, tenantId]);
      if (v2.affectedRows !== 1) throw new CaseError(409, 'LOCKED', 'Someone changed this just now. Try again.');
    }
    await conn.query(
      `UPDATE merchant_cases SET status = 'open', outcome = NULL, outcome_note = NULL, paid_action = NULL, paid_amount = NULL,
         closed_at = NULL, closed_by = NULL, closed_by_name = NULL
       WHERE id = ? AND tenant_id = ?`, [c.id, tenantId]);
    await addEvent(conn, { tenantId, caseId: c.id, clientId: c.client_id, actor, event: 'undone', amount: credit.amount, refType: 'adjustment', refId: credit.id, detail: reason });
    return { c, creditId: Number(credit.id), chargeId: charge ? Number(charge.id) : null, amount: num(credit.amount) };
  });
  await logAudit({
    tenantId, userId: user.id, action: 'merchant.case_undone', entityType: 'client', entityId: r.c.client_id,
    newValue: { case_id: Number(r.c.id), adjustment_id: r.creditId, driver_adjustment_id: r.chargeId, amount: r.amount },
  });
  return { case: await caseFull(tenantId, r.c.id, can, company.tz), voided: { credit_id: r.creditId, charge_id: r.chargeId } };
}
