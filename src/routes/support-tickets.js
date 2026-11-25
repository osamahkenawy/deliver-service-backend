/**
 * Support tickets (lib/support-tickets.js has the tables, files and emails).
 *
 * Company side, /api/support (admins, dispatchers and the company's own staff roles; not drivers or
 * merchants). Every staff user of a company sees the company's dashboard tickets.
 *   GET  /meta                                   categories, priorities, file limits
 *   GET  /summary                                { active, waiting, unread, attention } (the sidebar badge)
 *   GET  /tickets?view=active|waiting|done|all&q=&page=&limit=
 *   POST /tickets                                multipart: subject, category, priority, description,
 *                                                order_number?, lang, files[] (up to 5, 5 MB each)
 *   GET  /tickets/:id                            the ticket and its thread (no internal notes)
 *   POST /tickets/:id/replies                    multipart: message, files[] (reopens a waiting,
 *                                                resolved or closed ticket)
 *   POST /tickets/:id/reopen
 *   GET  /tickets/:id/attachments/:attachmentId
 *
 * Super admin side, /api/super-admin/support (super admin token):
 *   GET   /summary                               counts for the nav badge
 *   GET   /companies                             companies that have tickets (for the filter)
 *   GET   /tickets?status=&priority=&category=&tenant_id=&assigned=&source=&q=&sort=&page=&limit=
 *   GET   /tickets/:id                           everything, internal notes included
 *   POST  /tickets/:id/replies                   multipart: message, internal (1 = note the company
 *                                                never sees), status (optional next status), files[]
 *   PATCH /tickets/:id                           { status, priority, category, assigned_to }
 *   GET   /tickets/:id/attachments/:attachmentId
 *
 * Text is sent as multipart so it is kept as typed (the API's global cleaner cuts everything after a
 * "<", which breaks pasted error messages); it is escaped wherever it is shown.
 */
import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { verifySuperAdmin, logAudit as logAdminAudit } from './super-admin-enhanced.js';
import {
  ensureSupportTicketSchema, TICKET_STATUSES, DONE_STATUSES, TICKET_PRIORITIES, TICKET_CATEGORIES, TENANT_CATEGORIES,
  SUBJECT_MAX, MESSAGE_MAX, MAX_FILES, MAX_FILE_BYTES, ALLOWED_EXTENSIONS,
  cleanText, cleanLine, cleanLang, checkFiles, saveFiles, sendAttachment, addEvent, loadThread, ticketNumber,
  ticketParticipants, notifyTenantInApp, emailSupportInbox, emailTenantUsers,
} from '../lib/support-tickets.js';

const ACTIVE = ['open', 'in_progress', 'waiting'];
const FILE_ERRORS = {
  FILE_TOO_LARGE: 'Each file can be up to 5 MB.',
  TOO_MANY_FILES: 'Attach up to 5 files at a time.',
  BAD_FILE_TYPE: 'That file type isn’t supported. Use images, PDF, CSV, TXT, XLSX or DOCX.',
  BAD_UPLOAD: 'The files couldn’t be read. Try again.',
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES, fields: 20, fieldSize: 64 * 1024, parts: 30 },
}).array('files', MAX_FILES);

/** Reads multipart bodies (text fields and files); JSON bodies pass through as they are */
function acceptFiles(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  return upload(req, res, (err) => {
    if (!err) return next();
    const code = err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE'
      : (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') ? 'TOO_MANY_FILES' : 'BAD_UPLOAD';
    return res.status(400).json({ success: false, code, message: FILE_ERRORS[code] });
  });
}
const fileError = (res, bad) => res.status(400).json({ success: false, code: bad.code, file: bad.name, message: FILE_ERRORS[bad.code] });

const schema = async (req, res, next) => {
  if (await ensureSupportTicketSchema()) return next();
  return res.status(503).json({ success: false, message: 'Support is busy right now. Try again in a minute.' });
};
const idOf = (v) => (/^\d{1,10}$/.test(String(v || '')) ? Number(v) : null);
const pageOf = (req) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  return { limit, page, offset: (page - 1) * limit };
};
const tooMany = (req, res) => res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Too many requests. Try again in a few minutes.' });
const sourceOf = 'COALESCE(t.source, IF(t.user_id IS NULL, \'support\', \'driver_app\'))';

/* ═══════════════════════════════ Company side ═══════════════════════════════ */

const router = express.Router();
router.use(authMiddleware, schema);

const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 15, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `support-new:${req.tenantId}`, handler: tooMany,
});
const replyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `support-reply:${req.user?.id}`, handler: tooMany,
});

const TENANT_FIELDS = `t.id, t.subject, t.description, t.category, t.priority, t.status, t.user_id, t.user_name, t.order_id,
  t.order_number, t.lang, t.created_at, t.updated_at, t.resolved_at, t.last_message_at, t.last_message_by`;

/** The company's own dashboard ticket, or null (driver app tickets and other companies' are never shown) */
async function tenantTicket(req) {
  const id = idOf(req.params.id);
  if (!id) return null;
  const [t] = await query(`SELECT ${TENANT_FIELDS}, t.tenant_id, t.tenant_name, t.source FROM support_tickets t
    WHERE t.id = ? AND t.tenant_id = ? AND t.source = 'dashboard'`, [id, req.tenantId]);
  return t || null;
}
const publicTicket = (t) => ({
  id: t.id, number: ticketNumber(t.id), subject: t.subject, description: t.description, category: t.category,
  priority: t.priority, status: t.status, user_id: t.user_id, user_name: t.user_name, order_id: t.order_id,
  order_number: t.order_number, created_at: t.created_at, updated_at: t.updated_at, resolved_at: t.resolved_at,
  last_message_at: t.last_message_at, last_message_by: t.last_message_by,
  unread: t.unread !== undefined ? !!Number(t.unread) : undefined,
  reply_count: t.reply_count !== undefined ? Number(t.reply_count) : undefined,
});
const actorOf = (req) => ({ type: 'tenant', id: req.user.id, name: req.user.full_name || req.user.username, email: req.user.email });
const UNREAD = "(t.last_message_by = 'support' AND (t.tenant_seen_at IS NULL OR t.last_message_at > t.tenant_seen_at))";

router.get('/meta', (_req, res) => res.json({ success: true, data: {
  categories: TENANT_CATEGORIES, priorities: TICKET_PRIORITIES, statuses: TICKET_STATUSES,
  max_files: MAX_FILES, max_file_mb: MAX_FILE_BYTES / 1024 / 1024, extensions: ALLOWED_EXTENSIONS,
  subject_max: SUBJECT_MAX, message_max: MESSAGE_MAX,
} }));

router.get('/summary', async (req, res) => {
  try {
    // attention: waiting on the company, or a support reply nobody there has read yet (the sidebar badge)
    const [row] = await query(`SELECT SUM(t.status IN ('open', 'in_progress', 'waiting')) AS active, SUM(t.status = 'waiting') AS waiting,
      SUM(${UNREAD} AND t.status <> 'closed') AS unread, SUM(t.status = 'waiting' OR (${UNREAD} AND t.status <> 'closed')) AS attention
      FROM support_tickets t WHERE t.tenant_id = ? AND t.source = 'dashboard'`, [req.tenantId]);
    const n = (k) => Number(row?.[k]) || 0;
    return res.json({ success: true, data: { active: n('active'), waiting: n('waiting'), unread: n('unread'), attention: n('attention') } });
  } catch (e) {
    console.error('[Support] summary:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t load your tickets. Try again.' });
  }
});

router.get('/tickets', async (req, res) => {
  try {
    const { limit, page, offset } = pageOf(req);
    const view = ['active', 'waiting', 'done', 'all'].includes(req.query.view) ? req.query.view : 'active';
    let where = "t.tenant_id = ? AND t.source = 'dashboard'";
    const params = [req.tenantId];
    if (view === 'active') where += " AND t.status IN ('open', 'in_progress', 'waiting')";
    if (view === 'waiting') where += " AND t.status = 'waiting'";
    if (view === 'done') where += " AND t.status IN ('resolved', 'closed')";
    const q = cleanLine(req.query.q, 100);
    if (q) {
      const num = /^#?\d+$/.test(q) ? Number(q.replace('#', '')) : null;
      where += ` AND (t.subject LIKE ? OR t.order_number LIKE ? OR t.user_name LIKE ?${num ? ' OR t.id = ?' : ''})`;
      params.push(`%${q}%`, `%${q}%`, `%${q}%`, ...(num ? [num] : []));
    }
    const rows = await query(`SELECT ${TENANT_FIELDS}, ${UNREAD} AS unread,
        (SELECT COUNT(*) FROM ticket_replies r WHERE r.ticket_id = t.id AND r.is_internal = 0) AS reply_count
      FROM support_tickets t WHERE ${where}
      ORDER BY COALESCE(t.last_message_at, t.created_at) DESC, t.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const [{ total } = {}] = await query(`SELECT COUNT(*) AS total FROM support_tickets t WHERE ${where}`, params);
    const counts = await query(`SELECT t.status, COUNT(*) AS n FROM support_tickets t WHERE t.tenant_id = ? AND t.source = 'dashboard' GROUP BY t.status`, [req.tenantId]);
    const by = Object.fromEntries(counts.map(c => [c.status, Number(c.n)]));
    return res.json({
      success: true,
      data: rows.map(publicTicket),
      counts: {
        active: ACTIVE.reduce((s, k) => s + (by[k] || 0), 0), waiting: by.waiting || 0,
        done: (by.resolved || 0) + (by.closed || 0), all: Object.values(by).reduce((s, n) => s + n, 0),
      },
      pagination: { page, limit, total: Number(total) || 0 },
    });
  } catch (e) {
    console.error('[Support] list:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t load your tickets. Try again.' });
  }
});

router.post('/tickets', createLimiter, acceptFiles, async (req, res) => {
  try {
    const b = req.body || {};
    const subject = cleanLine(b.subject, SUBJECT_MAX);
    const description = cleanText(b.description, MESSAGE_MAX);
    if (subject.length < 3) return res.status(400).json({ success: false, code: 'SUBJECT_REQUIRED', message: 'Add a short subject.' });
    if (description.length < 5) return res.status(400).json({ success: false, code: 'DESCRIPTION_REQUIRED', message: 'Tell us what happened.' });
    const bad = checkFiles(req.files);
    if (bad) return fileError(res, bad);
    const category = TENANT_CATEGORIES.includes(b.category) ? b.category : 'other';
    const priority = TICKET_PRIORITIES.includes(b.priority) ? b.priority : 'medium';
    const orderRef = cleanLine(b.order_number, 100).replace(/^#/, '');
    let order = null;
    if (orderRef) {
      [order] = await query('SELECT id, order_number FROM orders WHERE tenant_id = ? AND (order_number = ? OR tracking_token = ?) LIMIT 1', [req.tenantId, orderRef, orderRef]);
      if (!order) return res.status(400).json({ success: false, code: 'ORDER_NOT_FOUND', message: 'We couldn’t find that order in your account.' });
    }
    const [tenant] = await query('SELECT name FROM tenants WHERE id = ?', [req.tenantId]);
    const actor = actorOf(req);
    const result = await execute(
      `INSERT INTO support_tickets (tenant_id, tenant_name, user_id, user_name, requester_email, subject, description, category, priority, status,
         source, order_id, order_number, lang, last_message_at, last_message_by, tenant_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'dashboard', ?, ?, ?, NOW(3), 'tenant', NOW(3))`,
      [req.tenantId, tenant?.name || null, req.user.id, actor.name, req.user.email || null, subject, description, category, priority,
        order?.id || null, order?.order_number || null, cleanLang(b.lang)]
    );
    const id = result.insertId;
    const files = await saveFiles({ ticketId: id, files: req.files, uploaderType: 'tenant', uploaderId: req.user.id });
    await addEvent(id, actor, 'created', null, 'open');
    logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'support.ticket_created', entityType: 'support_ticket', entityId: id,
      newValue: { subject, category, priority, files: files.length }, ip: req.ip }).catch(() => {});
    const [ticket] = await query('SELECT * FROM support_tickets WHERE id = ?', [id]);
    // Emails go out after the answer: the ticket is saved whatever the mail server does
    (async () => {
      await emailSupportInbox({ ticket, kind: 'new', message: description, files, actor });
      await emailTenantUsers({ ticket, kind: 'received', users: await ticketParticipants(ticket) });
    })().catch(e => console.error('[Support] new ticket emails:', e.message));
    return res.status(201).json({ success: true, data: { id, number: ticketNumber(id), status: 'open', attachments: files } });
  } catch (e) {
    console.error('[Support] create:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t send your ticket. Try again.' });
  }
});

router.get('/tickets/:id', async (req, res) => {
  try {
    const t = await tenantTicket(req);
    if (!t) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Ticket not found' });
    const thread = await loadThread(t.id, { forSupport: false });
    // updated_at = updated_at: reading the ticket is not a change to it
    await execute('UPDATE support_tickets SET tenant_seen_at = NOW(3), updated_at = updated_at WHERE id = ?', [t.id]);
    return res.json({
      success: true,
      data: {
        ticket: publicTicket(t),
        replies: thread.replies.map(({ sender_id, ...r }) => ({ ...r, mine: r.sender_type === 'tenant' && Number(sender_id) === Number(req.user.id) })),
        attachments: thread.attachments,
        events: thread.events.map(ev => (ev.actor_type === 'support' ? { ...ev, actor_name: null } : ev)),
      },
    });
  } catch (e) {
    console.error('[Support] ticket:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t load the ticket. Try again.' });
  }
});

router.post('/tickets/:id/replies', replyLimiter, acceptFiles, async (req, res) => {
  try {
    const t = await tenantTicket(req);
    if (!t) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Ticket not found' });
    const message = cleanText(req.body?.message, MESSAGE_MAX);
    const bad = checkFiles(req.files);
    if (bad) return fileError(res, bad);
    if (!message && !req.files?.length) return res.status(400).json({ success: false, code: 'MESSAGE_REQUIRED', message: 'Write a reply or attach a file.' });
    const actor = actorOf(req);
    const r = await execute(
      "INSERT INTO ticket_replies (ticket_id, sender_type, sender_id, sender_name, message, is_internal) VALUES (?, 'tenant', ?, ?, ?, 0)",
      [t.id, req.user.id, actor.name, message]
    );
    const files = await saveFiles({ ticketId: t.id, replyId: r.insertId, files: req.files, uploaderType: 'tenant', uploaderId: req.user.id });
    // A reply puts a ticket that waits on the company, or was resolved or closed, back in front of support
    const reopen = ['waiting', ...DONE_STATUSES].includes(t.status);
    await execute(
      `UPDATE support_tickets SET status = IF(?, 'open', status), resolved_at = IF(?, NULL, resolved_at),
         last_message_at = NOW(3), last_message_by = 'tenant', tenant_seen_at = NOW(3) WHERE id = ?`,
      [reopen, reopen, t.id]
    );
    if (reopen) await addEvent(t.id, actor, DONE_STATUSES.includes(t.status) ? 'reopened' : 'status', t.status, 'open');
    logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'support.ticket_reply', entityType: 'support_ticket', entityId: t.id,
      newValue: { files: files.length, reopened: reopen && DONE_STATUSES.includes(t.status) }, ip: req.ip }).catch(() => {});
    const [ticket] = await query('SELECT * FROM support_tickets WHERE id = ?', [t.id]);
    emailSupportInbox({ ticket, kind: DONE_STATUSES.includes(t.status) ? 'reopened' : 'reply', message, files, actor })
      .catch(e => console.error('[Support] reply email:', e.message));
    return res.status(201).json({ success: true, data: { id: r.insertId, status: ticket.status, attachments: files } });
  } catch (e) {
    console.error('[Support] reply:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t send your reply. Try again.' });
  }
});

router.post('/tickets/:id/reopen', replyLimiter, async (req, res) => {
  try {
    const t = await tenantTicket(req);
    if (!t) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Ticket not found' });
    if (!DONE_STATUSES.includes(t.status)) return res.status(409).json({ success: false, code: 'NOT_CLOSED', message: 'This ticket is already open.' });
    const actor = actorOf(req);
    await execute(
      "UPDATE support_tickets SET status = 'open', resolved_at = NULL, last_message_at = NOW(3), last_message_by = 'tenant', tenant_seen_at = NOW(3) WHERE id = ?",
      [t.id]
    );
    await addEvent(t.id, actor, 'reopened', t.status, 'open');
    logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'support.ticket_reopened', entityType: 'support_ticket', entityId: t.id,
      oldValue: { status: t.status }, newValue: { status: 'open' }, ip: req.ip }).catch(() => {});
    const [ticket] = await query('SELECT * FROM support_tickets WHERE id = ?', [t.id]);
    emailSupportInbox({ ticket, kind: 'reopened', actor }).catch(e => console.error('[Support] reopen email:', e.message));
    return res.json({ success: true, data: { status: 'open' } });
  } catch (e) {
    console.error('[Support] reopen:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t reopen the ticket. Try again.' });
  }
});

router.get('/tickets/:id/attachments/:attachmentId', async (req, res) => {
  try {
    const t = await tenantTicket(req);
    const attId = idOf(req.params.attachmentId);
    if (!t || !attId) return res.status(404).json({ success: false, message: 'File not found' });
    const [att] = await query('SELECT * FROM support_ticket_attachments WHERE id = ? AND ticket_id = ? AND is_internal = 0', [attId, t.id]);
    if (!att) return res.status(404).json({ success: false, message: 'File not found' });
    return sendAttachment(res, att);
  } catch (e) {
    console.error('[Support] file:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t open the file.' });
  }
});

export default router;

/* ═══════════════════════════════ Super admin side ═══════════════════════════════ */

export const superAdminSupportRouter = express.Router();
const sa = superAdminSupportRouter;
sa.use('/support', verifySuperAdmin, schema);

const NEW_FOR_SUPPORT = `(COALESCE(t.last_message_by, 'driver') IN ('tenant', 'driver')
  AND (t.support_seen_at IS NULL OR COALESCE(t.last_message_at, t.created_at) > t.support_seen_at))`;
const adminActor = (req) => ({ type: 'support', id: req.superAdmin.id, name: req.superAdmin.full_name || req.superAdmin.username });

sa.get('/support/summary', async (_req, res) => {
  try {
    const [row] = await query(`SELECT SUM(t.status = 'open') AS open, SUM(t.status = 'in_progress') AS in_progress,
        SUM(t.status = 'waiting') AS waiting, SUM(t.status IN ('open', 'in_progress', 'waiting')) AS active,
        SUM(t.status IN ('open', 'in_progress', 'waiting') AND t.assigned_to IS NULL) AS unassigned,
        SUM(t.status IN ('open', 'in_progress') AND ${NEW_FOR_SUPPORT}) AS new_replies
      FROM support_tickets t`);
    const n = (k) => Number(row?.[k]) || 0;
    return res.json({ success: true, data: { open: n('open'), in_progress: n('in_progress'), waiting: n('waiting'), active: n('active'), unassigned: n('unassigned'), new_replies: n('new_replies') } });
  } catch (e) {
    console.error('[Support] admin summary:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load the ticket counts' });
  }
});

sa.get('/support/companies', async (_req, res) => {
  try {
    const rows = await query(`SELECT t.tenant_id AS id, COALESCE(MAX(te.name), MAX(t.tenant_name)) AS name, COUNT(*) AS tickets
      FROM support_tickets t LEFT JOIN tenants te ON te.id = t.tenant_id WHERE t.tenant_id IS NOT NULL
      GROUP BY t.tenant_id ORDER BY name`);
    return res.json({ success: true, data: rows.map(r => ({ id: r.id, name: r.name, tickets: Number(r.tickets) })) });
  } catch (e) {
    console.error('[Support] companies:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load the companies' });
  }
});

sa.get('/support/tickets', async (req, res) => {
  try {
    const { limit, page, offset } = pageOf(req);
    let where = '1=1';
    const params = [];
    const status = String(req.query.status || '');
    if (status === 'active') where += " AND t.status IN ('open', 'in_progress', 'waiting')";
    else if (status === 'new') where += ` AND t.status IN ('open', 'in_progress') AND ${NEW_FOR_SUPPORT}`;
    else if (TICKET_STATUSES.includes(status)) { where += ' AND t.status = ?'; params.push(status); }
    if (TICKET_PRIORITIES.includes(req.query.priority)) { where += ' AND t.priority = ?'; params.push(req.query.priority); }
    if (TICKET_CATEGORIES.includes(req.query.category)) { where += ' AND t.category = ?'; params.push(req.query.category); }
    if (idOf(req.query.tenant_id)) { where += ' AND t.tenant_id = ?'; params.push(idOf(req.query.tenant_id)); }
    if (['dashboard', 'driver_app', 'support'].includes(req.query.source)) { where += ` AND ${sourceOf} = ?`; params.push(req.query.source); }
    const assigned = String(req.query.assigned || '');
    if (assigned === 'me') { where += ' AND t.assigned_to = ?'; params.push(req.superAdmin.id); }
    else if (assigned === 'none') where += ' AND t.assigned_to IS NULL';
    else if (idOf(assigned)) { where += ' AND t.assigned_to = ?'; params.push(idOf(assigned)); }
    const q = cleanLine(req.query.q, 100);
    if (q) {
      const num = /^#?\d+$/.test(q) ? Number(q.replace('#', '')) : null;
      const like = `%${q}%`;
      where += ` AND (t.subject LIKE ? OR t.tenant_name LIKE ? OR t.user_name LIKE ? OR t.requester_email LIKE ? OR t.order_number LIKE ?${num ? ' OR t.id = ?' : ''})`;
      params.push(like, like, like, like, like, ...(num ? [num] : []));
    }
    const sort = {
      activity: 'COALESCE(t.last_message_at, t.created_at) DESC, t.id DESC',
      priority: "FIELD(t.priority, 'critical', 'high', 'medium', 'low'), COALESCE(t.last_message_at, t.created_at) DESC",
      newest: 't.created_at DESC, t.id DESC',
      oldest: 't.created_at ASC, t.id ASC',
    }[req.query.sort] || 'COALESCE(t.last_message_at, t.created_at) DESC, t.id DESC';
    const rows = await query(`SELECT t.id, t.tenant_id, t.tenant_name, t.user_id, t.user_name, t.subject, t.category, t.priority, t.status,
        ${sourceOf} AS source, t.assigned_to, t.assigned_name, t.order_number, t.created_at, t.updated_at,
        COALESCE(t.last_message_at, t.created_at) AS last_message_at, t.last_message_by, t.resolved_at, t.first_response_at,
        ${NEW_FOR_SUPPORT} AS has_new,
        (SELECT COUNT(*) FROM ticket_replies r WHERE r.ticket_id = t.id AND r.is_internal = 0) AS reply_count,
        (SELECT COUNT(*) FROM ticket_replies r WHERE r.ticket_id = t.id AND r.is_internal = 1) AS note_count
      FROM support_tickets t WHERE ${where} ORDER BY ${sort} LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const [{ total } = {}] = await query(`SELECT COUNT(*) AS total FROM support_tickets t WHERE ${where}`, params);
    const [stats] = await query(`SELECT SUM(t.status = 'open') AS open, SUM(t.status = 'in_progress') AS in_progress,
        SUM(t.status = 'waiting') AS waiting, SUM(t.status = 'resolved') AS resolved, SUM(t.status = 'closed') AS closed,
        SUM(t.status IN ('open', 'in_progress', 'waiting') AND t.assigned_to IS NULL) AS unassigned,
        SUM(t.status IN ('open', 'in_progress', 'waiting') AND t.priority = 'critical') AS urgent,
        SUM(t.status IN ('open', 'in_progress') AND ${NEW_FOR_SUPPORT}) AS new_replies, COUNT(*) AS all_tickets
      FROM support_tickets t`);
    return res.json({
      success: true,
      data: rows.map(r => ({ ...r, number: ticketNumber(r.id), has_new: !!Number(r.has_new), reply_count: Number(r.reply_count), note_count: Number(r.note_count) })),
      stats: Object.fromEntries(Object.entries(stats || {}).map(([k, v]) => [k, Number(v) || 0])),
      pagination: { page, limit, total: Number(total) || 0 },
    });
  } catch (e) {
    console.error('[Support] admin list:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load the tickets' });
  }
});

async function adminTicket(id) {
  if (!id) return null;
  const [t] = await query(`SELECT t.*, ${sourceOf} AS source FROM support_tickets t WHERE t.id = ?`, [id]);
  return t || null;
}

sa.get('/support/tickets/:id', async (req, res) => {
  try {
    const t = await adminTicket(idOf(req.params.id));
    if (!t) return res.status(404).json({ success: false, message: 'Ticket not found' });
    const [thread, [tenant], [requester], admins] = await Promise.all([
      loadThread(t.id, { forSupport: true }),
      t.tenant_id ? query(`SELECT te.id, te.name, te.slug, te.email, te.phone, te.status, te.country, s.plan, s.status AS subscription_status
          FROM tenants te LEFT JOIN subscriptions s ON s.tenant_id = te.id WHERE te.id = ? LIMIT 1`, [t.tenant_id]).catch(() => [])
        : Promise.resolve([]),
      t.user_id ? query('SELECT id, full_name, username, email, role, is_active, last_login_at FROM users WHERE id = ?', [t.user_id]).catch(() => [])
        : Promise.resolve([]),
      // A limited super admin (lib/super-admin-scope.js) cannot open tickets, so is never offered as the assignee
      query('SELECT id, full_name, username, email FROM super_admins WHERE is_active = 1 AND limited = 0 ORDER BY full_name')
        .catch(() => query('SELECT id, full_name, username, email FROM super_admins WHERE is_active = 1 ORDER BY full_name')),
    ]);
    let order = null;
    if (t.order_id && t.tenant_id) [order] = await query('SELECT id, order_number, status, created_at FROM orders WHERE id = ? AND tenant_id = ?', [t.order_id, t.tenant_id]).catch(() => []);
    await execute('UPDATE support_tickets SET support_seen_at = NOW(3), updated_at = updated_at WHERE id = ?', [t.id]);
    return res.json({ success: true, data: {
      ticket: { ...t, number: ticketNumber(t.id) }, tenant: tenant || null, requester: requester || null, order: order || null,
      replies: thread.replies, attachments: thread.attachments, events: thread.events, admins,
    } });
  } catch (e) {
    console.error('[Support] admin ticket:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load the ticket' });
  }
});

/** Tells the company users about a status support set (the reply email covers a status set with a reply) */
async function tellStatus(ticket, status) {
  if (!['dashboard', 'driver_app'].includes(ticket.source)) return;
  const users = await ticketParticipants(ticket);
  if (!users.length) return;
  await notifyTenantInApp(ticket, status, users);
  if (status === 'resolved' && ticket.source === 'dashboard') await emailTenantUsers({ ticket, kind: 'resolved', users });
}

sa.post('/support/tickets/:id/replies', acceptFiles, async (req, res) => {
  try {
    const t = await adminTicket(idOf(req.params.id));
    if (!t) return res.status(404).json({ success: false, message: 'Ticket not found' });
    const internal = ['1', 'true', 'on', 1, true].includes(req.body?.internal);
    const message = cleanText(req.body?.message, MESSAGE_MAX);
    const bad = checkFiles(req.files);
    if (bad) return fileError(res, bad);
    if (!message && !req.files?.length) return res.status(400).json({ success: false, code: 'MESSAGE_REQUIRED', message: 'Write a reply or attach a file.' });
    let next = TICKET_STATUSES.includes(req.body?.status) ? req.body.status : null;
    if (!internal && !next && t.status === 'open') next = 'in_progress';
    if (next === t.status) next = null;
    const actor = adminActor(req);
    const r = await execute(
      "INSERT INTO ticket_replies (ticket_id, sender_type, sender_id, sender_name, message, is_internal) VALUES (?, 'support', ?, ?, ?, ?)",
      [t.id, actor.id, actor.name, message, internal ? 1 : 0]
    );
    const files = await saveFiles({ ticketId: t.id, replyId: r.insertId, files: req.files, uploaderType: 'support', uploaderId: actor.id, internal });
    await execute(
      `UPDATE support_tickets SET support_seen_at = NOW(3)
         ${internal ? '' : ", last_message_at = NOW(3), last_message_by = 'support', first_response_at = COALESCE(first_response_at, NOW())"}
         ${next ? `, status = ?, resolved_at = ${DONE_STATUSES.includes(next) ? 'NOW()' : 'NULL'}` : ''}
       WHERE id = ?`,
      next ? [next, t.id] : [t.id]
    );
    if (next) await addEvent(t.id, actor, 'status', t.status, next);
    await logAdminAudit(req, internal ? 'ticket_note_added' : 'ticket_reply_added', 'support_ticket', t.id, { files: files.length, status: next || undefined });
    const ticket = await adminTicket(t.id);
    (async () => {
      if (internal) { if (next) await tellStatus(ticket, next); return; }
      const users = ['dashboard', 'driver_app'].includes(ticket.source) ? await ticketParticipants(ticket) : [];
      if (!users.length) return;
      await notifyTenantInApp(ticket, 'reply', users);
      if (ticket.source === 'dashboard') {
        await emailTenantUsers({ ticket, kind: 'replied', message, fileCount: files.length, resolvedToo: next === 'resolved', users });
      }
    })().catch(e => console.error('[Support] reply notices:', e.message));
    return res.status(201).json({ success: true, data: { id: r.insertId, status: ticket.status, attachments: files } });
  } catch (e) {
    console.error('[Support] admin reply:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to send the reply' });
  }
});

sa.patch('/support/tickets/:id', async (req, res) => {
  try {
    const t = await adminTicket(idOf(req.params.id));
    if (!t) return res.status(404).json({ success: false, message: 'Ticket not found' });
    const b = req.body || {};
    const sets = [];
    const params = [];
    const changes = [];
    if (b.status !== undefined && b.status !== t.status) {
      if (!TICKET_STATUSES.includes(b.status)) return res.status(400).json({ success: false, message: 'Unknown status' });
      sets.push('status = ?', `resolved_at = ${DONE_STATUSES.includes(b.status) ? 'NOW()' : 'NULL'}`);
      params.push(b.status);
      changes.push(['status', t.status, b.status]);
    }
    if (b.priority !== undefined && b.priority !== t.priority) {
      if (!TICKET_PRIORITIES.includes(b.priority)) return res.status(400).json({ success: false, message: 'Unknown priority' });
      sets.push('priority = ?'); params.push(b.priority);
      changes.push(['priority', t.priority, b.priority]);
    }
    if (b.category !== undefined && b.category !== t.category) {
      if (!TICKET_CATEGORIES.includes(b.category)) return res.status(400).json({ success: false, message: 'Unknown category' });
      sets.push('category = ?'); params.push(b.category);
      changes.push(['category', t.category, b.category]);
    }
    if (b.assigned_to !== undefined) {
      const to = b.assigned_to === null || b.assigned_to === '' ? null : idOf(b.assigned_to);
      if (b.assigned_to !== null && b.assigned_to !== '' && !to) return res.status(400).json({ success: false, message: 'Unknown assignee' });
      if ((to || null) !== (t.assigned_to || null)) {
        let name = null;
        if (to) {
          const [admin] = await query('SELECT id, full_name, username FROM super_admins WHERE id = ? AND is_active = 1 AND limited = 0', [to])
            .catch(() => query('SELECT id, full_name, username FROM super_admins WHERE id = ? AND is_active = 1', [to]));
          if (!admin) return res.status(400).json({ success: false, message: 'Unknown assignee' });
          name = admin.full_name || admin.username;
        }
        sets.push('assigned_to = ?', 'assigned_name = ?'); params.push(to, name);
        changes.push(['assignee', t.assigned_name || null, name]);
      }
    }
    if (!sets.length) return res.json({ success: true, data: { changed: [] } });
    await execute(`UPDATE support_tickets SET ${sets.join(', ')} WHERE id = ?`, [...params, t.id]);
    const actor = adminActor(req);
    for (const [event, from, to] of changes) await addEvent(t.id, actor, event, from, to);
    await logAdminAudit(req, 'ticket_updated', 'support_ticket', t.id, Object.fromEntries(changes.map(([k, from, to]) => [k, { from, to }])));
    const ticket = await adminTicket(t.id);
    const status = changes.find(c => c[0] === 'status');
    if (status) tellStatus(ticket, status[2]).catch(e => console.error('[Support] status notices:', e.message));
    return res.json({ success: true, data: { changed: changes.map(c => c[0]), ticket: { ...ticket, number: ticketNumber(ticket.id) } } });
  } catch (e) {
    console.error('[Support] admin update:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to update the ticket' });
  }
});

sa.get('/support/tickets/:id/attachments/:attachmentId', async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const attId = idOf(req.params.attachmentId);
    const [att] = id && attId ? await query('SELECT * FROM support_ticket_attachments WHERE id = ? AND ticket_id = ?', [attId, id]) : [];
    if (!att) return res.status(404).json({ success: false, message: 'File not found' });
    return sendAttachment(res, att);
  } catch (e) {
    console.error('[Support] admin file:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to open the file' });
  }
});
