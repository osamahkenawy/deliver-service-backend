/**
 * Drivers join with a link (release 1.9c-a, D42, D43; docs/drivers-1.9c-2026-11/SPEC.md, Figma D3 236:480).
 * A company's link /join/<slug>: the driver gives name and mobile, gets a 6 digit code on WhatsApp (Traseallo's sender,
 * lib/platform-whatsapp.js), then vehicle, employee or freelancer, and the papers for the company's country. The team approves
 * (the driver is made like Add driver), asks for a paper, or rejects (routes/drivers.js /joining).
 * Tables (made here once per process): driver_join_requests, driver_join_papers, driver_join_codes.
 */
import crypto from 'crypto';
import { query, execute } from './database.js';
import { config } from '../config.js';
import { sendSignupCode } from './platform-whatsapp.js';
import { createInAppNotification } from './notify.js';

export const CODE_MINUTES = 15;
const MAX_TRIES = 5, RESEND_S = 60, MAX_PER_HOUR = 5;
const TOKEN_HOURS = 3;
export const VEHICLES = ['motorcycle', 'car', 'van', 'truck', 'bicycle'];
export const WORKS_AS = ['employee', 'freelancer'];
export const OPEN = ['started', 'sent', 'needs_papers'];

export class JoinError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

const sqlTime = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const fromSql = (s) => new Date(`${String(s).replace(' ', 'T')}Z`);

let ready = null;
export function ensureJoinSchema() {
  ready ||= (async () => {
    await execute(`CREATE TABLE IF NOT EXISTS driver_join_requests (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      full_name VARCHAR(200) NOT NULL,
      phone VARCHAR(50) NOT NULL,
      phone_verified_at DATETIME NULL,
      email VARCHAR(200) NULL,
      vehicle_type VARCHAR(20) NULL,
      vehicle_plate VARCHAR(50) NULL,
      works_as VARCHAR(20) NULL,
      language VARCHAR(10) NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'started',
      note_to_driver VARCHAR(500) NULL,
      ask_papers VARCHAR(200) NULL,
      reject_reason VARCHAR(500) NULL,
      checklist VARCHAR(200) NULL,
      decided_by INT NULL,
      decided_at DATETIME NULL,
      submitted_at DATETIME NULL,
      driver_id INT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_join_tenant_phone (tenant_id, phone),
      KEY idx_join_tenant_status (tenant_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await execute(`CREATE TABLE IF NOT EXISTS driver_join_papers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      request_id INT NOT NULL,
      tenant_id INT NOT NULL,
      doc_type VARCHAR(20) NOT NULL,
      doc_number VARCHAR(80) NULL,
      expiry_date DATE NULL,
      file_url VARCHAR(512) NOT NULL,
      file_name VARCHAR(255) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_join_paper (request_id, doc_type),
      KEY idx_join_paper_tenant (tenant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await execute(`CREATE TABLE IF NOT EXISTS driver_join_codes (
      tenant_id INT NOT NULL,
      phone VARCHAR(50) NOT NULL,
      code_hash VARCHAR(64) NULL,
      tries INT NOT NULL DEFAULT 0,
      expires_at DATETIME NULL,
      last_sent_at DATETIME NULL,
      window_start DATETIME NULL,
      sent_in_window INT NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, phone)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    // A visa is a paper of its own (UAE): driver_documents takes it. Added at the end of the list, so MySQL changes the
    // column in place (no table copy) and the other types keep their order.
    const [col] = await query(`SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'driver_documents' AND COLUMN_NAME = 'doc_type'`);
    if (col && !String(col.t).includes("'visa'")) {
      await execute("ALTER TABLE driver_documents MODIFY COLUMN doc_type ENUM('national_id','license','insurance','registration','other','visa') NOT NULL");
    }
  })().catch((err) => { ready = null; throw err; });
  return ready;
}

/** The company's country as an ISO code (tenants.country holds a name or a code) */
export function countryIso(country) {
  const c = String(country || '').trim().toLowerCase();
  if (!c) return null;
  if (['ae', 'uae', 'united arab emirates', 'emirates'].includes(c)) return 'AE';
  if (['sa', 'ksa', 'saudi arabia', 'kingdom of saudi arabia', 'saudi'].includes(c)) return 'SA';
  return c.length === 2 ? c.toUpperCase() : null;
}

/** The papers a driver gives for the company's country (D43) */
export function papersFor(country) {
  const iso = countryIso(country);
  const base = [{ type: 'license', required: true }, { type: 'national_id', required: true }, { type: 'registration', required: true }];
  if (iso === 'AE') return [...base, { type: 'visa', required: false }];
  return base;
}

/** The company behind a join link, or a JoinError */
export async function companyBySlug(slug) {
  const s = String(slug || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(s)) throw new JoinError(404, 'NOT_FOUND', 'This join link is not valid');
  const [t] = await query(
    `SELECT t.id, t.name, t.slug, t.logo_url, t.country, t.phone, t.status,
            (SELECT s.value FROM settings s WHERE s.tenant_id = t.id AND s.\`key\` = 'driver_join_paused' LIMIT 1) AS paused
     FROM tenants t WHERE t.slug = ? LIMIT 1`, [s]);
  if (!t || ['cancelled', 'suspended'].includes(t.status)) throw new JoinError(404, 'NOT_FOUND', 'This join link is not valid');
  return { id: t.id, name: t.name, slug: t.slug, logo: t.logo_url || null, country: t.country || null,
    paused: t.paused === '1' || t.paused === 'true', papers: papersFor(t.country) };
}

/** +971 50 111 2222 → +971501112222 (a plain E.164 shape) */
export function normalPhone(phone) {
  const d = String(phone || '').replace(/[^\d+]/g, '');
  const n = d.startsWith('+') ? `+${d.slice(1).replace(/\+/g, '')}` : d.startsWith('00') ? `+${d.slice(2)}` : '';
  return /^\+\d{8,15}$/.test(n) ? n : null;
}

const hashCode = (tenantId, phone, code) =>
  crypto.createHmac('sha256', String(config.jwt.secret)).update(`join:${tenantId}:${phone}:${code}`).digest('hex');

/** Send a 6 digit code to the mobile on WhatsApp; limits per number */
export async function sendJoinCode(company, { phone, name, lang }) {
  await ensureJoinSchema();
  if (company.paused) throw new JoinError(403, 'PAUSED', 'This company is not taking new drivers right now');
  const p = normalPhone(phone);
  if (!p) throw new JoinError(400, 'BAD_PHONE', 'Enter a mobile number with its country code');
  const nm = String(name || '').trim();
  if (nm.length < 2 || nm.length > 120) throw new JoinError(400, 'BAD_NAME', 'Enter your full name');
  const [taken] = await query('SELECT id FROM drivers WHERE tenant_id = ? AND phone = ? LIMIT 1', [company.id, p]);
  if (taken) throw new JoinError(409, 'ALREADY_DRIVER', 'This number is already a driver here. Sign in to the Traseallo Driver app.');
  const now = new Date();
  const [row] = await query('SELECT last_sent_at, window_start, sent_in_window FROM driver_join_codes WHERE tenant_id = ? AND phone = ?', [company.id, p]);
  let windowStart = now, sent = 1;
  if (row?.last_sent_at) {
    if (now - fromSql(row.last_sent_at) < RESEND_S * 1000) throw new JoinError(429, 'WAIT', 'Wait a minute before asking for a new code');
    if (row.window_start && now - fromSql(row.window_start) < 3600e3) {
      if (row.sent_in_window >= MAX_PER_HOUR) throw new JoinError(429, 'LIMIT', 'Too many codes. Try again in an hour.');
      windowStart = fromSql(row.window_start); sent = row.sent_in_window + 1;
    }
  }
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await execute(
    `INSERT INTO driver_join_codes (tenant_id, phone, code_hash, tries, expires_at, last_sent_at, window_start, sent_in_window)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE code_hash = VALUES(code_hash), tries = 0, expires_at = VALUES(expires_at), last_sent_at = VALUES(last_sent_at),
       window_start = VALUES(window_start), sent_in_window = VALUES(sent_in_window)`,
    [company.id, p, hashCode(company.id, p, code), sqlTime(now.getTime() + CODE_MINUTES * 60e3), sqlTime(now), sqlTime(windowStart), sent]);
  const r = await sendSignupCode({ to: p, code, lang });
  if (!r?.sent) {
    throw new JoinError(502, r?.reason === 'not_on_whatsapp' ? 'NOT_ON_WHATSAPP' : 'NOT_SENT',
      r?.reason === 'not_on_whatsapp' ? 'This number is not on WhatsApp. Use a WhatsApp number.' : 'The code could not be sent. Try again in a minute.');
  }
  return { phone: p, minutes: CODE_MINUTES };
}

function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', String(config.jwt.secret)).update(`jointoken.${body}`).digest('base64url');
  return `${body}.${sig}`;
}
/** The request id a join token stands for, for this company, or a JoinError */
export function readToken(token, companyId) {
  const [body, sig] = String(token || '').split('.');
  const want = body ? crypto.createHmac('sha256', String(config.jwt.secret)).update(`jointoken.${body}`).digest('base64url') : '';
  if (!body || !sig || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) {
    throw new JoinError(401, 'BAD_TOKEN', 'Start again from the link');
  }
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { throw new JoinError(401, 'BAD_TOKEN', 'Start again from the link'); }
  if (p.t !== companyId || !(p.exp > Date.now())) throw new JoinError(401, 'BAD_TOKEN', 'Start again from the link');
  return p.r;
}

/** Check the code; make or continue the request for this number; a token for the next steps */
export async function checkJoinCode(company, { phone, code, name, lang }) {
  await ensureJoinSchema();
  const p = normalPhone(phone);
  if (!p) throw new JoinError(400, 'BAD_PHONE', 'Enter a mobile number with its country code');
  const [row] = await query('SELECT code_hash, tries, expires_at FROM driver_join_codes WHERE tenant_id = ? AND phone = ?', [company.id, p]);
  if (!row?.code_hash || !row.expires_at || fromSql(row.expires_at) < new Date()) throw new JoinError(410, 'EXPIRED', 'The code ended. Ask for a new one.');
  if (row.tries >= MAX_TRIES) throw new JoinError(429, 'TOO_MANY_TRIES', 'Too many wrong codes. Ask for a new one.');
  const given = String(code || '').replace(/\D/g, '');
  const ok = given.length === 6 && crypto.timingSafeEqual(Buffer.from(hashCode(company.id, p, given)), Buffer.from(row.code_hash));
  if (!ok) {
    await execute('UPDATE driver_join_codes SET tries = tries + 1 WHERE tenant_id = ? AND phone = ?', [company.id, p]);
    throw new JoinError(400, 'WRONG_CODE', 'That code is not right', { tries_left: Math.max(0, MAX_TRIES - row.tries - 1) });
  }
  await execute('UPDATE driver_join_codes SET code_hash = NULL, expires_at = NULL WHERE tenant_id = ? AND phone = ?', [company.id, p]);
  const nm = String(name || '').trim().slice(0, 120);
  let [req] = await query('SELECT id, status FROM driver_join_requests WHERE tenant_id = ? AND phone = ?', [company.id, p]);
  if (req?.status === 'approved') throw new JoinError(409, 'APPROVED', 'You are already a driver here. Sign in to the Traseallo Driver app.');
  if (req?.status === 'rejected') throw new JoinError(409, 'REJECTED', 'This company did not accept your request.');
  if (!req) {
    const r = await execute(
      `INSERT INTO driver_join_requests (tenant_id, full_name, phone, phone_verified_at, language, status) VALUES (?, ?, ?, UTC_TIMESTAMP(), ?, 'started')`,
      [company.id, nm || p, p, String(lang || '').slice(0, 10) || null]);
    req = { id: r.insertId };
  } else {
    await execute(`UPDATE driver_join_requests SET phone_verified_at = UTC_TIMESTAMP()${nm ? ', full_name = ?' : ''} WHERE id = ?`, nm ? [nm, req.id] : [req.id]);
  }
  return { token: signToken({ r: req.id, t: company.id, exp: Date.now() + TOKEN_HOURS * 3600e3 }), request: await requestView(company.id, req.id) };
}

/** A request with its papers (what the driver and the team see) */
export async function requestView(tenantId, id) {
  const [r] = await query('SELECT * FROM driver_join_requests WHERE id = ? AND tenant_id = ?', [id, tenantId]);
  if (!r) return null;
  const papers = await query('SELECT id, doc_type, doc_number, expiry_date, file_url, file_name, created_at FROM driver_join_papers WHERE request_id = ? ORDER BY id', [id]);
  return {
    id: r.id, full_name: r.full_name, phone: r.phone, phone_verified: !!r.phone_verified_at, email: r.email,
    vehicle_type: r.vehicle_type, vehicle_plate: r.vehicle_plate, works_as: r.works_as, language: r.language,
    status: r.status, note_to_driver: r.note_to_driver, ask_papers: r.ask_papers ? String(r.ask_papers).split(',').filter(Boolean) : [],
    reject_reason: r.reject_reason, checklist: r.checklist ? String(r.checklist).split(',').filter(Boolean) : [],
    submitted_at: r.submitted_at, decided_at: r.decided_at, driver_id: r.driver_id, created_at: r.created_at,
    papers: papers.map(p => ({ ...p, expiry_date: p.expiry_date ? String(p.expiry_date).slice(0, 10) : null })),
  };
}

/** The driver's details (step 2), and Send (sent for the team's check) */
export async function saveDetails(company, requestId, body = {}) {
  await ensureJoinSchema();
  const [r] = await query('SELECT id, status FROM driver_join_requests WHERE id = ? AND tenant_id = ?', [requestId, company.id]);
  if (!r) throw new JoinError(404, 'NOT_FOUND', 'Start again from the link');
  if (!OPEN.includes(r.status)) throw new JoinError(409, 'CLOSED', 'This request is closed');
  const sets = []; const vals = [];
  const put = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };
  if ('full_name' in body) { const n = String(body.full_name || '').trim(); if (n.length < 2) throw new JoinError(400, 'BAD_NAME', 'Enter your full name'); put('full_name', n.slice(0, 200)); }
  if ('vehicle_type' in body) { if (!VEHICLES.includes(body.vehicle_type)) throw new JoinError(400, 'BAD_VEHICLE', 'Choose your vehicle'); put('vehicle_type', body.vehicle_type); }
  if ('vehicle_plate' in body) put('vehicle_plate', String(body.vehicle_plate || '').trim().slice(0, 50) || null);
  if ('works_as' in body) { if (body.works_as && !WORKS_AS.includes(body.works_as)) throw new JoinError(400, 'BAD_WORKS_AS', 'Choose employee or freelancer'); put('works_as', body.works_as || null); }
  if ('email' in body) {
    const e = String(body.email || '').trim().toLowerCase();
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw new JoinError(400, 'BAD_EMAIL', 'Check the email');
    put('email', e || null);
  }
  if ('language' in body) put('language', String(body.language || '').slice(0, 10) || null);
  let rang = false;
  if (body.submit) {
    const [full] = await query('SELECT vehicle_type FROM driver_join_requests WHERE id = ?', [requestId]);
    if (!(body.vehicle_type || full?.vehicle_type)) throw new JoinError(400, 'BAD_VEHICLE', 'Choose your vehicle');
    rang = r.status !== 'sent';
    sets.push("status = 'sent'", 'submitted_at = UTC_TIMESTAMP()', 'ask_papers = NULL');
  }
  if (sets.length) await execute(`UPDATE driver_join_requests SET ${sets.join(', ')} WHERE id = ?`, [...vals, requestId]);
  const view = await requestView(company.id, requestId);
  if (rang) await bellTeam(company, view).catch(() => {});
  return view;
}

/** One paper (a file already saved by the route): replaces the same type */
export async function savePaper(company, requestId, { doc_type, doc_number, expiry_date, file_url, file_name }) {
  await ensureJoinSchema();
  const [r] = await query('SELECT id, status FROM driver_join_requests WHERE id = ? AND tenant_id = ?', [requestId, company.id]);
  if (!r) throw new JoinError(404, 'NOT_FOUND', 'Start again from the link');
  if (!OPEN.includes(r.status)) throw new JoinError(409, 'CLOSED', 'This request is closed');
  if (!company.papers.some(p => p.type === doc_type)) throw new JoinError(400, 'BAD_TYPE', 'Choose which paper this is');
  // A real calendar day (31 February would pass a plain parse and then fail in MySQL)
  const exp = String(expiry_date || '').trim();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(exp) ? new Date(`${exp}T00:00:00Z`) : null;
  if (exp && (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== exp || day.getUTCFullYear() < 2000 || day.getUTCFullYear() > 2100)) {
    throw new JoinError(400, 'BAD_DATE', 'Check the end date');
  }
  await execute(
    `INSERT INTO driver_join_papers (request_id, tenant_id, doc_type, doc_number, expiry_date, file_url, file_name) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE doc_number = VALUES(doc_number), expiry_date = VALUES(expiry_date), file_url = VALUES(file_url), file_name = VALUES(file_name), created_at = CURRENT_TIMESTAMP`,
    [requestId, company.id, doc_type, String(doc_number || '').trim().slice(0, 80) || null, exp || null, file_url, String(file_name || '').slice(0, 255) || null]);
  return requestView(company.id, requestId);
}

async function bellTeam(company, view) {
  const staff = await query("SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher') AND is_active = TRUE", [company.id]);
  for (const u of staff) {
    await createInAppNotification({ tenantId: company.id, userId: u.id, title: `${view.full_name} wants to join as a driver`,
      body: `${view.papers.length} of ${company.papers.length} papers`, type: 'driver_join', icon: '🛵', link: `/drivers?tab=joining&req=${view.id}` });
  }
}

/* ── The team's side ─────────────────────────────────────────────────── */

/** Drivers › Joining: the link and the open requests (newest first), then the last 20 decided */
export async function joiningView(tenantId) {
  await ensureJoinSchema();
  const [t] = await query(
    `SELECT t.slug, t.country, (SELECT s.value FROM settings s WHERE s.tenant_id = t.id AND s.\`key\` = 'driver_join_paused' LIMIT 1) AS paused
     FROM tenants t WHERE t.id = ?`, [tenantId]);
  const rows = await query(
    `SELECT r.id, r.full_name, r.phone, r.vehicle_type, r.works_as, r.status, r.submitted_at, r.created_at, r.decided_at, r.driver_id,
            (SELECT COUNT(*) FROM driver_join_papers p WHERE p.request_id = r.id) AS papers
     FROM driver_join_requests r WHERE r.tenant_id = ? AND (r.status IN ('sent','needs_papers') OR (r.status IN ('approved','rejected') AND r.decided_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY))
     ORDER BY FIELD(r.status, 'sent', 'needs_papers', 'approved', 'rejected'), COALESCE(r.submitted_at, r.created_at) DESC LIMIT 200`, [tenantId]);
  const needed = papersFor(t?.country);
  return {
    link: { slug: t?.slug || null, paused: t?.paused === '1' || t?.paused === 'true' },
    papers: needed,
    waiting: rows.filter(r => r.status === 'sent' || r.status === 'needs_papers').length,
    requests: rows.map(r => ({ ...r, papers: Number(r.papers) || 0, required: needed.filter(p => p.required).length, total: needed.length })),
  };
}

export async function setLinkPaused(tenantId, paused) {
  await execute(
    "INSERT INTO settings (tenant_id, `key`, `value`) VALUES (?, 'driver_join_paused', ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)",
    [tenantId, paused ? '1' : '0']);
  return { paused: !!paused };
}

/** The checklist before approving (watched the app guide, test delivery, uniform and bag) */
const CHECKS = ['guide', 'test_delivery', 'uniform'];
export async function saveChecklist(tenantId, id, list) {
  await ensureJoinSchema();
  const clean = [...new Set((Array.isArray(list) ? list : []).filter(x => CHECKS.includes(x)))];
  const r = await execute('UPDATE driver_join_requests SET checklist = ? WHERE id = ? AND tenant_id = ?', [clean.join(',') || null, id, tenantId]);
  if (!r.affectedRows) throw new JoinError(404, 'NOT_FOUND', 'Request not found');
  return clean;
}

/**
 * Approve: make the driver like Add driver (createDriver is routes/drivers.js createDriverRecord, passed in to keep the
 * import one way), copy the papers to driver_documents (approved), mark the request. Returns the create answer.
 */
export async function approveRequest(tenantId, id, { zone_id = null, zone_ids = null, pay = {}, userId = null, subscription = null, createDriver }) {
  await ensureJoinSchema();
  const view = await requestView(tenantId, id);
  if (!view) throw new JoinError(404, 'NOT_FOUND', 'Request not found');
  if (!['sent', 'needs_papers'].includes(view.status)) throw new JoinError(409, 'CLOSED', 'This request is already decided');
  const lic = view.papers.find(p => p.doc_type === 'license');
  const nid = view.papers.find(p => p.doc_type === 'national_id');
  const made = await createDriver({
    tenantId, subscription, userId,
    body: {
      full_name: view.full_name, phone: view.phone, email: view.email || '', vehicle_type: view.vehicle_type || 'motorcycle',
      vehicle_plate: view.vehicle_plate || '', license_number: lic?.doc_number || '', national_id: nid?.doc_number || '',
      zone_id: zone_id || '', ...(Array.isArray(zone_ids) ? { zone_ids } : {}), status: 'offline', joined_at: new Date().toISOString().slice(0, 10),
      notes: view.works_as ? `Joined through the link as ${view.works_as}` : 'Joined through the link',
      ...(pay && pay.pay_rate !== undefined ? { pay_type: pay.pay_type, pay_rate: pay.pay_rate, pay_pickup: pay.pay_pickup } : {}),
    },
  });
  if (made.status !== 201) return made;
  const driverId = made.body.data.id;
  for (const p of view.papers) {
    await execute(
      `INSERT INTO driver_documents (tenant_id, driver_id, doc_type, file_url, file_name, expiry_date, status, reviewed_by, reviewed_at, notes)
       VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, UTC_TIMESTAMP(), ?)`,
      [tenantId, driverId, p.doc_type, p.file_url, p.file_name, p.expiry_date, userId, p.doc_number ? `No. ${p.doc_number}` : null]);
  }
  await execute(`UPDATE driver_join_requests SET status = 'approved', decided_by = ?, decided_at = UTC_TIMESTAMP(), driver_id = ? WHERE id = ?`, [userId, driverId, id]);
  return { status: 201, body: { ...made.body, request: await requestView(tenantId, id) } };
}

export async function askForPapers(tenantId, id, { doc_types = [], note = '', userId = null }) {
  await ensureJoinSchema();
  const view = await requestView(tenantId, id);
  if (!view) throw new JoinError(404, 'NOT_FOUND', 'Request not found');
  if (!['sent', 'needs_papers'].includes(view.status)) throw new JoinError(409, 'CLOSED', 'This request is already decided');
  const [t] = await query('SELECT country FROM tenants WHERE id = ?', [tenantId]);
  const known = papersFor(t?.country).map(p => p.type);
  const types = [...new Set((Array.isArray(doc_types) ? doc_types : []).filter(x => known.includes(x)))];
  if (!types.length) throw new JoinError(400, 'NO_PAPERS', 'Choose the papers to ask for');
  await execute(`UPDATE driver_join_requests SET status = 'needs_papers', ask_papers = ?, note_to_driver = ?, decided_by = ? WHERE id = ?`,
    [types.join(','), String(note || '').trim().slice(0, 500) || null, userId, id]);
  return requestView(tenantId, id);
}

export async function rejectRequest(tenantId, id, { reason = '', userId = null }) {
  await ensureJoinSchema();
  const view = await requestView(tenantId, id);
  if (!view) throw new JoinError(404, 'NOT_FOUND', 'Request not found');
  if (!['started', 'sent', 'needs_papers'].includes(view.status)) throw new JoinError(409, 'CLOSED', 'This request is already decided');
  await execute(`UPDATE driver_join_requests SET status = 'rejected', reject_reason = ?, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?`,
    [String(reason || '').trim().slice(0, 500) || null, userId, id]);
  return requestView(tenantId, id);
}
