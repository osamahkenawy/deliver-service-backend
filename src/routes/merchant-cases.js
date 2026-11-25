/**
 * Merchant Cases, the team's side (release 1.8f-f; lib/merchant-cases.js has the rules, CONTRACT 3.1 the shapes).
 * Mounted at /api/merchant-cases behind requireRole('admin', 'dispatcher') and roleAreaGate ('clients' or 'cod').
 *
 *   GET  /meta                                    kinds, limits, file types
 *   GET  /?client_id=&status=open|closed|all&page=&limit=
 *   POST /                                        multipart: client_id, kind, order_number?, happened_on?, parcels?, about?,
 *                                                 amount_asked?, message, internal, client_key, files[] (30 an hour)
 *   GET  /:id                                     the case, its thread, order, photos, events, hold and actions
 *   POST /:id/messages                            multipart: message, internal, client_key, files[] (60 per 15 minutes)
 *   POST /:id/messages/:messageId/email           Email again (60 per 15 minutes)
 *   POST /:id/proof                               JSON { photo_id } (60 per 15 minutes)
 *   GET  /:id/files/:fileId                       the bytes of a case file
 *   POST /:id/pay                                 JSON { path, amount, charge_driver?, amount_asked?, token }
 *   POST /:id/close                               multipart: outcome, note
 *   POST /:id/reopen
 *   POST /:id/undo                                multipart: reason (admins)
 *   POST /:id/hold                                (admins)
 * Anything else under the prefix answers 404 (nothing is ever deleted, R30).
 *
 * Order on every route (C4): sign in, then the role check (403 ROLE_PAGE_HIDDEN, fails closed), then the schema (503
 * CASES_NOT_READY until it is ready; the next request tries again). Free text comes as multipart, so the API's global
 * cleaner never rewrites it (R10). Money and close actions have no rate limit: the case lock guards them (R36).
 */
import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { authMiddleware } from '../middleware/auth.js';
import { canWorkCases } from '../lib/role-areas.js';
import { notApprovedReply } from '../lib/merchant-signup.js';
import { ensureMerchantCaseSchema } from '../lib/merchant-case-schema.js';
import {
  CaseError, accessOf, caseMeta, listCases, openCase, caseDetail, addMessage, emailAgain, copyProof, streamFile, payCase,
  closeCase, reopenCase, undoPayment, holdForCase,
} from '../lib/merchant-cases.js';

const isProd = process.env.NODE_ENV === 'production';
const LOCK_CODES = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
const FILE_ERRORS = {
  FILE_TOO_LARGE: 'Each file can be up to 5 MB.',
  TOO_MANY_FILES: 'Add up to 5 files.',
  BAD_UPLOAD: 'The files couldn’t be read. Try again.',
};

const router = express.Router();

/* ── Sign in, role, schema (C4) ─────────────────────────────────────────── */

async function roleCheck(req, res, next) {
  try {
    if (req.impersonatedBy || await canWorkCases(req.user)) return next();
  } catch {
    // fails closed
  }
  return res.status(403).json({
    success: false, code: 'ROLE_PAGE_HIDDEN', area: 'merchants',
    message: 'Your role doesn’t include this page. An admin can add it in Settings › Team and roles.',
  });
}
async function schemaCheck(_req, res, next) {
  if (await ensureMerchantCaseSchema()) return next();
  return res.status(503).json({ success: false, code: 'CASES_NOT_READY', message: 'Cases are getting ready. Try again in a minute.' });
}
router.use(authMiddleware, roleCheck, schemaCheck);

/* ── Limits (R36) ───────────────────────────────────────────────────────── */

const tooMany = (_req, res) => res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Too many requests. Try again in a few minutes.' });
const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: isProd ? 30 : 1000, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `mcase-new:${req.user?.id}`, handler: tooMany,
});
const messageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: isProd ? 60 : 2000, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `mcase-msg:${req.user?.id}`, handler: tooMany,
});

/* ── Multipart (in memory; checked before anything is saved, R11) ──────── */

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 5, fields: 20, fieldSize: 64 * 1024, parts: 30 },
}).array('files', 5);
const textOnly = multer({ limits: { files: 0, fields: 20, fieldSize: 64 * 1024, parts: 20 } }).none();

const multipart = (parser) => (req, res, next) => {
  if (!req.is('multipart/form-data')) {
    req.body = {}; // free text is read from multipart only, never from a cleaned JSON body (R10)
    return next();
  }
  return parser(req, res, (err) => {
    if (!err) return next();
    const code = err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE'
      : (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') ? 'TOO_MANY_FILES' : 'BAD_UPLOAD';
    return res.status(400).json({ success: false, code, message: FILE_ERRORS[code] });
  });
};
const withFiles = multipart(upload);
const withText = multipart(textOnly);

/* ── Answers ────────────────────────────────────────────────────────────── */

const ctxOf = async (req) => ({ tenantId: req.tenantId, user: req.user, can: await accessOf(req.user) });

function fail(res, err, where) {
  if (err instanceof CaseError) {
    if (err.code === 'MERCHANT_NOT_APPROVED' && err.client) return notApprovedReply(res, err.client, 'team');
    return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.extra || {}) });
  }
  if (LOCK_CODES.has(err?.code)) {
    return res.status(409).json({ success: false, code: 'LOCKED', message: 'Someone changed this just now. Try again.' });
  }
  console.error(`[MerchantCases] ${where}:`, err);
  return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Something went wrong. Try again.' });
}
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
const ID = '\\d{1,10}';

/* ── Routes ─────────────────────────────────────────────────────────────── */

router.get('/meta', (_req, res) => ok(res, caseMeta()));

router.get('/', async (req, res) => {
  try {
    return ok(res, await listCases(await ctxOf(req), req.query || {}));
  } catch (err) { return fail(res, err, 'list'); }
});

router.post('/', createLimiter, withFiles, async (req, res) => {
  try {
    const r = await openCase(await ctxOf(req), req.body || {}, req.files || []);
    return ok(res, r.data, r.created ? 201 : 200);
  } catch (err) { return fail(res, err, 'open'); }
});

router.get(`/:id(${ID})`, async (req, res) => {
  try {
    return ok(res, await caseDetail(await ctxOf(req), req.params.id));
  } catch (err) { return fail(res, err, 'case'); }
});

router.post(`/:id(${ID})/messages`, messageLimiter, withFiles, async (req, res) => {
  try {
    const r = await addMessage(await ctxOf(req), req.params.id, req.body || {}, req.files || []);
    return ok(res, r.data, r.created ? 201 : 200);
  } catch (err) { return fail(res, err, 'message'); }
});

router.post(`/:id(${ID})/messages/:messageId(${ID})/email`, messageLimiter, async (req, res) => {
  try {
    return ok(res, await emailAgain(await ctxOf(req), req.params.id, req.params.messageId));
  } catch (err) { return fail(res, err, 'email again'); }
});

router.post(`/:id(${ID})/proof`, messageLimiter, async (req, res) => {
  try {
    const r = await copyProof(await ctxOf(req), req.params.id, req.body || {});
    return ok(res, r.data, r.created ? 201 : 200);
  } catch (err) { return fail(res, err, 'proof'); }
});

router.get(`/:id(${ID})/files/:fileId(${ID})`, async (req, res) => {
  try {
    return await streamFile(req.tenantId, req.params.id, req.params.fileId, res);
  } catch (err) {
    if (res.headersSent) return res.end();
    return fail(res, err, 'file');
  }
});

router.post(`/:id(${ID})/pay`, async (req, res) => {
  try {
    return ok(res, await payCase(await ctxOf(req), req.params.id, req.body || {}));
  } catch (err) { return fail(res, err, 'pay'); }
});

router.post(`/:id(${ID})/close`, withText, async (req, res) => {
  try {
    return ok(res, await closeCase(await ctxOf(req), req.params.id, req.body || {}));
  } catch (err) { return fail(res, err, 'close'); }
});

router.post(`/:id(${ID})/reopen`, async (req, res) => {
  try {
    return ok(res, await reopenCase(await ctxOf(req), req.params.id));
  } catch (err) { return fail(res, err, 'reopen'); }
});

router.post(`/:id(${ID})/undo`, withText, async (req, res) => {
  try {
    return ok(res, await undoPayment(await ctxOf(req), req.params.id, req.body || {}));
  } catch (err) { return fail(res, err, 'undo'); }
});

router.post(`/:id(${ID})/hold`, async (req, res) => {
  try {
    const r = await holdForCase(await ctxOf(req), req.params.id);
    return ok(res, r.data, r.created ? 201 : 200);
  } catch (err) { return fail(res, err, 'hold'); }
});

// Every other method or path under the prefix (DELETE, PUT, PATCH, ids that aren't digits): 404 (R30)
router.use((_req, res) => res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Not found.' }));

export default router;
