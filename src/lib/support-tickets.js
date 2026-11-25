/**
 * Support tickets (Nov 2026). A company user opens a ticket from the dashboard (Support); it shows in
 * the super admin panel (Support tickets) and is emailed to support@traseallo.com. Support replies to
 * the company or adds internal notes the company never sees, and moves the ticket through
 * open, in progress, waiting on customer, resolved and closed. Driver app tickets share the tables
 * (source driver_app) and stay between the driver and support: companies don't see them.
 *
 * Tables: support_tickets and ticket_replies (first made by routes/super-admin-enhanced.js, extended
 * here), support_ticket_attachments and support_ticket_events (new). Ticket data is never deleted
 * automatically. Files live outside the public uploads folder and are served only by the ticket
 * routes (routes/support-tickets.js), after the same access check as the ticket.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { config } from '../config.js';
import { query, execute } from './database.js';
import { sendEmail } from './email.js';
import { ticketCustomerEmail, ticketInboxEmail } from './email-templates.js';
import { raw } from './email-kit.js';
import { createInAppNotification } from './notify.js';
import { supportText, SUPPORT_LANGS } from './support-ticket-strings.js';

export const TICKET_STATUSES = ['open', 'in_progress', 'waiting', 'resolved', 'closed'];
export const DONE_STATUSES = ['resolved', 'closed'];
export const TICKET_PRIORITIES = ['low', 'medium', 'high', 'critical'];
// Every category the table accepts (the driver app sends some of these); the dashboard offers TENANT_CATEGORIES
export const TICKET_CATEGORIES = ['bug', 'feature_request', 'billing', 'account', 'technical', 'other',
  'order_issue', 'app_bug', 'payment', 'navigation', 'integrations', 'question'];
export const TENANT_CATEGORIES = ['bug', 'order_issue', 'app_bug', 'billing', 'account', 'integrations', 'feature_request', 'question', 'other'];
export const SUPPORT_INBOX = process.env.SUPPORT_TICKETS_EMAIL || 'support@traseallo.com';
// New tickets are copied to the super admin too, like the contact form (SUPPORT_TICKETS_BCC='' turns it off)
const NEW_TICKET_BCC = process.env.SUPPORT_TICKETS_BCC !== undefined ? process.env.SUPPORT_TICKETS_BCC : config.superAdminEmail;
export const FIRST_TICKET_NUMBER = 1001;
export const SUBJECT_MAX = 150;
export const MESSAGE_MAX = 10000;
export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

const FILES_ROOT = path.resolve(process.env.SUPPORT_FILES_DIR || 'private-uploads/support-tickets');
const DASHBOARD_URL = (/^https?:\/\//.test(config.frontendUrl || '') && !/localhost:5173$/.test(config.frontendUrl)
  ? config.frontendUrl
  : (config.env === 'production' ? 'https://dispatch.traseallo.com' : 'http://localhost:5173')).replace(/\/$/, '');

export const ticketNumber = (id) => `#${id}`;
export const ticketUrl = (id) => `${DASHBOARD_URL}/support/${id}`;
export const adminTicketUrl = (id) => `${DASHBOARD_URL}/super-admin/tickets/${id}`;
const isPlainEmail = (v) => typeof v === 'string' && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v) && v.length <= 254;
const escapeHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Ticket text is kept as typed (shown escaped everywhere): line breaks tidied, control characters dropped */
export function cleanText(v, max) {
  return String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\n{4,}/g, '\n\n\n').trim().slice(0, max);
}
export const cleanLine = (v, max) => cleanText(v, max * 2).replace(/\s+/g, ' ').trim().slice(0, max);
export const cleanLang = (v) => (SUPPORT_LANGS.includes(String(v || '').slice(0, 2)) ? String(v).slice(0, 2) : 'en');

/* ── Schema ─────────────────────────────────────────────────────────────── */

const CATEGORY_ENUM = `ENUM(${TICKET_CATEGORIES.map(c => `'${c}'`).join(',')})`;
let schemaReady = null;

export function ensureSupportTicketSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await buildSchema();
          return true;
        } catch (err) {
          console.error(`[Support] tickets schema (try ${attempt}):`, err.message);
          await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      }
      schemaReady = null; // the next use tries again
      return false;
    })();
  }
  return schemaReady;
}

let internalColumn = false;
/** Whether ticket_replies.is_internal exists, so readers can leave internal notes out (when the
 *  check itself fails it answers yes: a failed query beats showing a note) */
export async function hasInternalNotesColumn() {
  if (internalColumn) return true;
  try {
    const [row] = await query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ticket_replies' AND COLUMN_NAME = 'is_internal'");
    internalColumn = Number(row?.n) > 0;
    return internalColumn;
  } catch {
    return true;
  }
}

async function buildSchema() {
  // Same tables routes/super-admin-enhanced.js makes, whichever runs first
  await execute(`
    CREATE TABLE IF NOT EXISTS support_tickets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT,
      tenant_name VARCHAR(255),
      user_id INT,
      user_name VARCHAR(255),
      subject VARCHAR(500) NOT NULL,
      description TEXT,
      category ${CATEGORY_ENUM} DEFAULT 'other',
      priority ENUM('low','medium','high','critical') DEFAULT 'medium',
      status ENUM('open','in_progress','waiting','resolved','closed') DEFAULT 'open',
      assigned_to INT,
      assigned_name VARCHAR(200),
      resolution TEXT,
      resolved_at DATETIME,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_status (status),
      INDEX idx_priority (priority),
      INDEX idx_tenant (tenant_id),
      INDEX idx_assigned (assigned_to)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await execute(`
    CREATE TABLE IF NOT EXISTS ticket_replies (
      id INT AUTO_INCREMENT PRIMARY KEY,
      ticket_id INT NOT NULL,
      sender_type ENUM('admin','tenant','driver','support') DEFAULT 'admin',
      sender_id INT,
      sender_name VARCHAR(200),
      message TEXT NOT NULL,
      attachments JSON,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ticket (ticket_id),
      FOREIGN KEY (ticket_id) REFERENCES support_tickets(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await execute(`
    CREATE TABLE IF NOT EXISTS support_ticket_attachments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      ticket_id INT NOT NULL,
      reply_id INT NULL,
      uploaded_by_type VARCHAR(20) NOT NULL,
      uploaded_by_id INT NULL,
      is_internal TINYINT(1) NOT NULL DEFAULT 0,
      original_name VARCHAR(255) NOT NULL,
      stored_name VARCHAR(120) NOT NULL,
      mime_type VARCHAR(120) NOT NULL,
      size_bytes INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_sta_ticket (ticket_id),
      INDEX idx_sta_reply (reply_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await execute(`
    CREATE TABLE IF NOT EXISTS support_ticket_events (
      id INT AUTO_INCREMENT PRIMARY KEY,
      ticket_id INT NOT NULL,
      actor_type VARCHAR(20) NOT NULL,
      actor_id INT NULL,
      actor_name VARCHAR(200) NULL,
      event VARCHAR(30) NOT NULL,
      from_value VARCHAR(100) NULL,
      to_value VARCHAR(100) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ste_ticket (ticket_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  const columnsOf = async (table) => new Map((await query(
    'SELECT COLUMN_NAME AS c, COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]
  )).map(r => [r.c, String(r.t)]));
  const indexesOf = async (table) => new Set((await query(
    'SELECT DISTINCT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]
  )).map(r => r.i));

  const t = await columnsOf('support_tickets');
  const add = [
    ['source', 'VARCHAR(20) NULL'],             // dashboard | driver_app | support (made in the super admin panel)
    ['order_id', 'INT NULL'],
    ['order_number', 'VARCHAR(100) NULL'],
    ['requester_email', 'VARCHAR(255) NULL'],
    ['lang', 'VARCHAR(10) NULL'],               // the requester's dashboard language: their emails use it
    ['last_message_at', 'DATETIME(3) NULL'],    // milliseconds: "unread" compares it with the seen times
    ['last_message_by', 'VARCHAR(20) NULL'],    // tenant | driver | support
    ['first_response_at', 'DATETIME NULL'],
    ['tenant_seen_at', 'DATETIME(3) NULL'],
    ['support_seen_at', 'DATETIME(3) NULL'],
  ].filter(([c]) => !t.has(c)).map(([c, type]) => `ADD COLUMN \`${c}\` ${type}`);
  if (add.length) {
    await execute(`ALTER TABLE support_tickets ${add.join(', ')}`);
    console.log(`[DB] support_tickets: ${add.length} columns added`);
  }
  // A reply and a look at the ticket in the same second must still read as unread / read correctly
  const precise = ['last_message_at', 'tenant_seen_at', 'support_seen_at'].filter(c => t.has(c) && t.get(c) === 'datetime');
  if (precise.length) await execute(`ALTER TABLE support_tickets ${precise.map(c => `MODIFY COLUMN \`${c}\` DATETIME(3) NULL`).join(', ')}`);
  const category = t.get('category') || '';
  if (TICKET_CATEGORIES.some(c => !category.includes(`'${c}'`))) {
    await execute(`ALTER TABLE support_tickets MODIFY COLUMN category ${CATEGORY_ENUM} DEFAULT 'other'`);
  }
  const ti = await indexesOf('support_tickets');
  if (!ti.has('idx_st_tenant_source')) await execute('ALTER TABLE support_tickets ADD INDEX idx_st_tenant_source (tenant_id, source, status)').catch(() => {});
  if (!ti.has('idx_st_last_message')) await execute('ALTER TABLE support_tickets ADD INDEX idx_st_last_message (last_message_at)').catch(() => {});

  const r = await columnsOf('ticket_replies');
  if (!r.has('is_internal')) {
    await execute('ALTER TABLE ticket_replies ADD COLUMN is_internal TINYINT(1) NOT NULL DEFAULT 0');
    console.log('[DB] ticket_replies.is_internal added');
  }

  // Tickets from before: made in the super admin panel (no user) or by the driver app (the only other writer)
  await execute("UPDATE support_tickets SET source = IF(user_id IS NULL, 'support', 'driver_app') WHERE source IS NULL");
  await execute(`
    UPDATE support_tickets t SET
      t.last_message_at = COALESCE((SELECT MAX(r.created_at) FROM ticket_replies r WHERE r.ticket_id = t.id), t.created_at),
      t.last_message_by = COALESCE(
        (SELECT IF(r.sender_type IN ('admin', 'support'), 'support', r.sender_type) FROM ticket_replies r
          WHERE r.ticket_id = t.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1),
        CASE t.source WHEN 'driver_app' THEN 'driver' WHEN 'support' THEN 'support' ELSE 'tenant' END)
    WHERE t.last_message_at IS NULL
  `);
  // Ticket numbers start at #1001 (old tickets keep theirs)
  const [{ m } = {}] = await query('SELECT MAX(id) AS m FROM support_tickets');
  if ((Number(m) || 0) < FIRST_TICKET_NUMBER - 1) await execute(`ALTER TABLE support_tickets AUTO_INCREMENT = ${FIRST_TICKET_NUMBER}`);
}

/* ── Files ──────────────────────────────────────────────────────────────── */

const ZIP = (b) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const TEXT = (b) => !b.subarray(0, 8192).includes(0);
// Extension → type, how the first bytes must look, and whether the browser may show it in place
const FILE_TYPES = {
  '.png': { mime: 'image/png', ok: b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47, inline: true },
  '.jpg': { mime: 'image/jpeg', ok: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, inline: true },
  '.jpeg': { mime: 'image/jpeg', ok: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, inline: true },
  '.gif': { mime: 'image/gif', ok: b => b.subarray(0, 4).toString('latin1') === 'GIF8', inline: true },
  '.webp': { mime: 'image/webp', ok: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP', inline: true },
  '.pdf': { mime: 'application/pdf', ok: b => b.subarray(0, 5).toString('latin1') === '%PDF-', inline: true },
  '.txt': { mime: 'text/plain; charset=utf-8', ok: TEXT },
  '.csv': { mime: 'text/csv; charset=utf-8', ok: TEXT },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ok: ZIP },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ok: ZIP },
};
export const ALLOWED_EXTENSIONS = Object.keys(FILE_TYPES);

/** Multer gives UTF-8 file names as latin1: read them back as UTF-8, keep a safe base name */
function cleanFileName(name) {
  let n = String(name || 'file');
  const utf8 = Buffer.from(n, 'latin1').toString('utf8');
  if (!utf8.includes('�')) n = utf8;
  n = path.basename(n).replace(/[\u0000-\u001F\u007F<>:"/\\|?*]/g, '_').trim() || 'file';
  if (n.length > 120) { const ext = path.extname(n).slice(0, 10); n = n.slice(0, 120 - ext.length) + ext; }
  return n;
}

/** null when every file is allowed, else { code, name } (the files are checked before anything is saved) */
export function checkFiles(files) {
  if (!Array.isArray(files) || !files.length) return null;
  if (files.length > MAX_FILES) return { code: 'TOO_MANY_FILES' };
  for (const f of files) {
    const name = cleanFileName(f.originalname);
    const type = FILE_TYPES[path.extname(name).toLowerCase()];
    if (!type || !f.buffer?.length) return { code: 'BAD_FILE_TYPE', name };
    if (f.buffer.length > MAX_FILE_BYTES) return { code: 'FILE_TOO_LARGE', name };
    if (!type.ok(f.buffer)) return { code: 'BAD_FILE_TYPE', name };
  }
  return null;
}

/** Saves checked files for a ticket (replyId null = the ticket's first message); returns their rows */
export async function saveFiles({ ticketId, replyId = null, files, uploaderType, uploaderId, internal = false }) {
  const saved = [];
  if (!Array.isArray(files) || !files.length) return saved;
  const dir = path.join(FILES_ROOT, String(ticketId));
  await fs.promises.mkdir(dir, { recursive: true });
  for (const f of files) {
    const name = cleanFileName(f.originalname);
    const ext = path.extname(name).toLowerCase();
    const stored = `${crypto.randomBytes(16).toString('hex')}${ext}`;
    await fs.promises.writeFile(path.join(dir, stored), f.buffer, { mode: 0o640 });
    const result = await execute(
      `INSERT INTO support_ticket_attachments (ticket_id, reply_id, uploaded_by_type, uploaded_by_id, is_internal, original_name, stored_name, mime_type, size_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [ticketId, replyId, uploaderType, uploaderId || null, internal ? 1 : 0, name, stored, FILE_TYPES[ext].mime, f.buffer.length]
    );
    saved.push({ id: result.insertId, reply_id: replyId, original_name: name, mime_type: FILE_TYPES[ext].mime, size_bytes: f.buffer.length, is_internal: internal ? 1 : 0 });
  }
  return saved;
}

/** Streams one attachment (the caller has checked the user may see it) */
export function sendAttachment(res, att) {
  const file = path.join(FILES_ROOT, String(att.ticket_id), path.basename(att.stored_name));
  if (!file.startsWith(FILES_ROOT + path.sep) || !fs.existsSync(file)) return res.status(404).json({ success: false, message: 'File not found' });
  const type = FILE_TYPES[path.extname(att.stored_name).toLowerCase()];
  const safe = String(att.original_name || 'file').replace(/["\\\r\n]/g, '_');
  const ascii = safe.replace(/[^\x20-\x7E]/g, '_');
  res.setHeader('Content-Type', type?.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${type?.inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
  return fs.createReadStream(file).on('error', () => { if (!res.headersSent) res.status(404).end(); else res.end(); }).pipe(res);
}

/* ── History ────────────────────────────────────────────────────────────── */

export async function addEvent(ticketId, actor, event, fromValue = null, toValue = null) {
  try {
    await execute(
      'INSERT INTO support_ticket_events (ticket_id, actor_type, actor_id, actor_name, event, from_value, to_value) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [ticketId, actor.type, actor.id || null, actor.name || null, event, fromValue, toValue]
    );
  } catch (e) {
    console.error('[Support] event:', e.message);
  }
}

/**
 * The thread of a ticket: messages, files and history. The company sees no internal notes, no files
 * on them and only the status history (not priority, category or assignee changes).
 */
export async function loadThread(ticketId, { forSupport }) {
  const replies = await query(
    `SELECT id, sender_type, sender_id, sender_name, message, is_internal, created_at FROM ticket_replies
      WHERE ticket_id = ? ${forSupport ? '' : 'AND is_internal = 0'} ORDER BY created_at ASC, id ASC`, [ticketId]);
  const attachments = await query(
    `SELECT id, reply_id, original_name, mime_type, size_bytes, is_internal, uploaded_by_type, created_at FROM support_ticket_attachments
      WHERE ticket_id = ? ${forSupport ? '' : 'AND is_internal = 0'} ORDER BY id ASC`, [ticketId]);
  const events = await query(
    `SELECT id, actor_type, actor_name, event, from_value, to_value, created_at FROM support_ticket_events
      WHERE ticket_id = ? ${forSupport ? '' : "AND event IN ('created', 'status', 'reopened')"} ORDER BY created_at ASC, id ASC`, [ticketId]);
  return {
    replies: replies.map(r => ({ ...r, sender_type: r.sender_type === 'admin' ? 'support' : r.sender_type, is_internal: Number(r.is_internal) ? 1 : 0 })),
    attachments: attachments.map(a => ({ ...a, is_internal: Number(a.is_internal) ? 1 : 0 })),
    events,
  };
}

/* ── Who hears about it ─────────────────────────────────────────────────── */

/** The requester, then the other company users who wrote on the ticket (active, at most 6) */
export async function ticketParticipants(ticket) {
  const writers = await query(
    "SELECT DISTINCT sender_id AS id FROM ticket_replies WHERE ticket_id = ? AND sender_type = 'tenant' AND sender_id IS NOT NULL", [ticket.id]);
  const ids = [...new Set([ticket.user_id, ...writers.map(w => w.id)].filter(Boolean).map(Number))].slice(0, 6);
  if (!ids.length) return [];
  const rows = await query('SELECT id, tenant_id, email, full_name, username, role, is_active FROM users WHERE id IN (?) AND tenant_id = ?', [ids, ticket.tenant_id]);
  const allowed = ticket.source === 'driver_app' ? ['driver'] : null;
  return ids.map(id => rows.find(r => Number(r.id) === id))
    .filter(u => u && Number(u.is_active) && (allowed ? allowed.includes(u.role) : !['driver', 'client'].includes(u.role)));
}

/** In-app notice (the bell) for the company users on the ticket. kind: reply | <status> */
export async function notifyTenantInApp(ticket, kind, users) {
  const lang = cleanLang(ticket.lang);
  const key = kind === 'reply' ? 'n_reply' : `n_${kind}`;
  for (const u of users) {
    await createInAppNotification({
      tenantId: ticket.tenant_id, userId: u.id, type: 'support', icon: 'support',
      title: supportText(lang, key, { number: ticketNumber(ticket.id) }).slice(0, 255),
      body: String(ticket.subject || '').slice(0, 500),
      link: ticket.source === 'driver_app' ? null : `/support/${ticket.id}`,
    }).catch(() => {});
  }
}

/* ── Emails ─────────────────────────────────────────────────────────────── */

const threadId = (id, side) => `<ticket-${id}.${side}@traseallo.com>`;
const LABELS = {
  priority: { low: 'Low', medium: 'Normal', high: 'High', critical: 'Urgent' },
  category: {
    bug: 'Something is not working', order_issue: 'Orders and dispatch', app_bug: 'Driver app', billing: 'Billing and plan',
    account: 'Account and users', integrations: 'Integrations and API', feature_request: 'Feature request', question: 'Question',
    other: 'Something else', technical: 'Technical', payment: 'Payment', navigation: 'Navigation',
  },
  source: { dashboard: 'Dashboard', driver_app: 'Driver app', support: 'Super admin panel' },
};
export const priorityLabel = (p) => LABELS.priority[p] || p;
export const categoryLabel = (c) => LABELS.category[c] || c;

/**
 * Tells support@ about a new ticket, a company reply or a reopened ticket. Sent from the main mailbox
 * with Reply-To set to the person who wrote (an explicit Reply-To, so support can answer them by email
 * too); new tickets are copied to the super admin. Same subject and References for one ticket, so the
 * mail client keeps them in one thread.
 */
export async function emailSupportInbox({ ticket, kind, message = '', files = [], actor }) {
  try {
    const number = ticketNumber(ticket.id);
    const heading = { new: 'New ticket', reply: 'New reply from the customer', reopened: 'Ticket reopened by the customer' }[kind] || 'Ticket update';
    const rows = [
      ['Company', `${escapeHtml(ticket.tenant_name || '')}${ticket.tenant_id ? ` <span style="color:#94a3b8;">(ID ${Number(ticket.tenant_id)})</span>` : ''}`],
      ['From', `${escapeHtml(actor?.name || ticket.user_name || '')}${isPlainEmail(actor?.email) ? ` &lt;${escapeHtml(actor.email)}&gt;` : ''}`],
      ['Category', escapeHtml(categoryLabel(ticket.category))],
      ['Priority', escapeHtml(priorityLabel(ticket.priority))],
      ticket.order_number ? ['Order', escapeHtml(ticket.order_number)] : null,
      ['Source', escapeHtml(LABELS.source[ticket.source] || ticket.source || '')],
    ].filter(Boolean);
    // Email kit (Traseallo look), English: it's for the support team
    const html = ticketInboxEmail({
      heading, number, subject: ticket.subject, rows: rows.map(([k, v]) => [k, raw(v)]),
      message, files: files.map(f => f.original_name), url: adminTicketUrl(ticket.id),
    });
    const text = [
      `${heading} ${number}: ${ticket.subject}`,
      ...rows.map(([k, v]) => `${k}: ${v.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")}`),
      '', message || '', files.length ? `\nFiles: ${files.map(f => f.original_name).join(', ')}` : '',
      '', `Open in the super admin panel: ${adminTicketUrl(ticket.id)}`,
    ].join('\n');
    const bcc = kind === 'new' && isPlainEmail(NEW_TICKET_BCC) && NEW_TICKET_BCC.toLowerCase() !== SUPPORT_INBOX.toLowerCase() ? NEW_TICKET_BCC : undefined;
    return await sendEmail({
      to: SUPPORT_INBOX, bcc, subject: `[Ticket ${number}] ${ticket.subject}`, html, text,
      fromName: 'Traseallo Support Desk',
      replyTo: isPlainEmail(actor?.email) ? actor.email : undefined,
      references: threadId(ticket.id, 'support'),
    });
  } catch (e) {
    console.error('[Support] inbox email:', e.message);
    return { success: false, error: e.message };
  }
}

/**
 * Emails the company users on a ticket, in the ticket's language: received (to the requester),
 * replied (support's reply, maybe resolved with it) or resolved. Traseallo's own email: from the
 * support mailbox with no tenant, so Reply-To is support@ (the usual rule for Traseallo emails).
 */
export async function emailTenantUsers({ ticket, kind, message = '', fileCount = 0, resolvedToo = false, users }) {
  const lang = cleanLang(ticket.lang);
  const L = (key, vars) => supportText(lang, key, vars);
  const number = ticketNumber(ticket.id);
  const title = { received: L('received_title'), replied: L('replied_title'), resolved: L('resolved_title') }[kind];
  const results = [];
  for (const u of users) {
    if (!isPlainEmail(u.email)) continue;
    const name = u.full_name || u.username || '';
    // Email kit, Traseallo look, in the ticket's language (Figma ticket reply 291:148)
    const { html } = ticketCustomerEmail({
      lang, kind, number, subject: ticket.subject, name, message, fileCount, resolvedToo, url: ticketUrl(ticket.id),
    });
    const text = [
      `${L('ticket')} ${number}`, title, '', L('hi', { name }),
      kind === 'received' ? L('received_body', { number }) : '',
      kind === 'replied' ? `${L('replied_intro', { number })}\n\n${message}${fileCount ? `\n\n${L('files', { count: fileCount })}` : ''}${resolvedToo ? `\n\n${L('resolved_also')}` : ''}\n\n${L('reply_hint')}` : '',
      kind === 'resolved' ? L('resolved_body', { number }) : '',
      '', `${L('subject_label')}: ${ticket.subject}`, `${L('view')}: ${ticketUrl(ticket.id)}`, '', L('team'),
    ].filter(v => v !== '').join('\n');
    // eslint-disable-next-line no-await-in-loop
    results.push(await sendEmail({
      to: u.email, subject: `[${L('ticket')} ${number}] ${ticket.subject}`, html, text,
      fromName: 'Traseallo Support', sender: 'support',
      references: threadId(ticket.id, 'customer'),
    }).catch(e => ({ success: false, error: e.message })));
  }
  return results;
}
