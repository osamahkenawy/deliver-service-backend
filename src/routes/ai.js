/**
 * Traseallo AI routes (docs/claude-integration-2026-11/PLAN.md).
 *   GET  /api/ai/status            admin, dispatcher: available, switches, used / limit this month
 *   PUT  /api/ai/settings          admin: { enabled, features: { draft_message } }
 *   POST /api/ai/draft-message     admin: AI-1 Draft with AI (Settings › WhatsApp › Messages)
 *   GET  /api/ai/assistant/state   admin, dispatcher: AI-6a panel state (switches, opens by itself?, setup progress)
 *   GET  /api/ai/chats             the person's own chats;  GET /api/ai/chats/:id  one chat;  DELETE /api/ai/chats/:id
 *   POST /api/ai/chat              { chat_id?, message, lang } → text/event-stream (chat, text, reset, done | error)
 *   POST /api/ai/messages/:id/feedback  { value: 1 | -1 | 0 }
 *   POST /api/ai/assistant/actions/:id/start | /finish { status, result } | /cancel   AI-7b confirm cards (lib/ai-actions.js)
 *   POST /api/ai/order-fill        multipart { text?, image? }: AI-3 New order fields from a chat or screenshot (lib/ai-order-fill.js)
 *   POST /api/ai/import-columns    { headers, samples, fields }: AI-4 column match for Imports (lib/ai-import-columns.js)
 *   GET  /api/super-admin/console/ai-usage?month=YYYY-MM   super admin: calls and cost per company
 *   GET|PUT /api/super-admin/console/ai-limits/:tenantId   super admin: a company's AI limits { enabled, monthly, daily, person_daily }
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { briefFor } from '../lib/ai-tools.js';
import { startAction, finishAction, cancelAction, ActionError } from '../lib/ai-actions.js';
import { fillOrder, FillInputError, IMAGE_MAX_BYTES } from '../lib/ai-order-fill.js';
import { matchImportColumns, ColumnsInputError } from '../lib/ai-import-columns.js';
import { requireRole } from '../middleware/auth.js';
import { query } from '../lib/database.js';
import { verifySuperAdmin } from './super-admin-enhanced.js';
import { AiError, aiStatus, saveAiSettings, usageByTenant, companyAiAdmin } from '../lib/ai.js';
import { draftMessage, DraftInputError } from '../lib/ai-draft-message.js';
import {
  askAssistant, assistantState, listChats, chatMessages, deleteChat, setFeedback, AssistantInputError,
} from '../lib/ai-assistant.js';

const router = express.Router();
const planOf = (req) => req.subscription?.plan || 'trial';

// Per company, on top of the monthly limit: a burst of clicks or a script can't run up the bill
const draftLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.AI_DRAFTS_PER_MINUTE) || 12,
  keyGenerator: (req) => `ai-tenant-${req.tenantId}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ success: false, code: 'busy', message: 'Traseallo AI is busy right now. Please try again in a minute.' }),
});

// Per person: a chat question a few seconds apart is fine, a script is not
const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.AI_CHAT_PER_MINUTE) || 20,
  keyGenerator: (req) => `ai-user-${req.tenantId}-${req.user?.id}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ success: false, code: 'busy', message: 'Traseallo AI is busy right now. Please try again in a minute.' }),
});

function sendError(res, e, what) {
  if (e instanceof AiError || e instanceof DraftInputError || e instanceof AssistantInputError || e instanceof FillInputError || e instanceof ColumnsInputError) {
    return res.status(e.status).json({
      success: false, code: e.code, message: e.message,
      ...(e.limit !== undefined ? { used: e.used, limit: e.limit } : {}),
    });
  }
  console.error(`[ai] ${what}:`, e?.message);
  return res.status(500).json({ success: false, code: 'server_error', message: 'Something went wrong. Please try again.' });
}

router.get('/status', async (req, res) => {
  try {
    return res.json({ success: true, data: await aiStatus(req.tenantId, planOf(req), req.user?.id ?? null) });
  } catch (e) {
    return sendError(res, e, 'status');
  }
});

router.put('/settings', requireRole('admin'), async (req, res) => {
  try {
    const { enabled, features } = req.body || {};
    await saveAiSettings(req.tenantId, { enabled, features });
    return res.json({ success: true, data: await aiStatus(req.tenantId, planOf(req), req.user?.id ?? null) });
  } catch (e) {
    return sendError(res, e, 'settings');
  }
});

router.post('/draft-message', requireRole('admin'), draftLimiter, async (req, res) => {
  try {
    const { event, lang, from, note } = req.body || {};
    const data = await draftMessage({
      tenantId: req.tenantId, userId: req.user?.id ?? null, plan: planOf(req), event, lang, from, note,
    });
    return res.json({ success: true, data });
  } catch (e) {
    return sendError(res, e, 'draft-message');
  }
});

// AI-3 and AI-4: per person, like the chat (a screenshot a few seconds apart is fine, a script is not)
const readLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.AI_READS_PER_MINUTE) || 15,
  keyGenerator: (req) => `ai-read-${req.tenantId}-${req.user?.id}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ success: false, code: 'busy', message: 'Traseallo AI is busy right now. Please try again in a minute.' }),
});
// The screenshot comes as a file (the JSON limit is 100 KB): kept in memory for this request only, never saved
const screenshot = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMAGE_MAX_BYTES, files: 1, fields: 4, fieldSize: 64 * 1024 } }).single('image');

router.post('/order-fill', readLimiter, (req, res) => {
  screenshot(req, res, async (upErr) => {
    if (upErr) {
      const big = upErr.code === 'LIMIT_FILE_SIZE';
      return res.status(400).json({ success: false, code: big ? 'image_too_big' : 'bad_upload', message: big ? 'The screenshot is too large. Use one under 5 MB.' : 'The file could not be read. Try again.' });
    }
    try {
      const f = req.file;
      const data = await fillOrder({
        tenantId: req.tenantId, userId: req.user?.id ?? null, plan: planOf(req), text: req.body?.text || '',
        image: f ? { mediaType: f.mimetype, buffer: f.buffer } : null,
      });
      return res.json({ success: true, data });
    } catch (e) {
      return sendError(res, e, 'order-fill');
    }
  });
});

router.post('/import-columns', readLimiter, async (req, res) => {
  try {
    const { headers, samples, fields } = req.body || {};
    const data = await matchImportColumns({ tenantId: req.tenantId, userId: req.user?.id ?? null, plan: planOf(req), headers, samples, fields });
    return res.json({ success: true, data });
  } catch (e) {
    return sendError(res, e, 'import-columns');
  }
});

/* ── AI-6a assistant ── */
router.get('/assistant/state', async (req, res) => {
  try {
    const [status, state] = await Promise.all([aiStatus(req.tenantId, planOf(req)), assistantState(req.tenantId)]);
    return res.json({ success: true, data: { ...status, ...state } });
  } catch (e) {
    return sendError(res, e, 'assistant state');
  }
});

// AI-6b: the morning brief in the panel (straight from the data: no AI call, nothing counted)
router.get('/assistant/brief', async (req, res) => {
  try {
    return res.json({ success: true, data: await briefFor(req) });
  } catch (e) {
    console.error('[ai] brief:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t load the brief.' });
  }
});

// AI-7b: a confirm card. start marks it running once (fresh, the person's own) and returns the saved card: the panel then
// calls the screen's own endpoint with it; finish records what happened; cancel closes it
const actionError = (res, e, label) => {
  if (e instanceof ActionError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
  console.error(`[ai] action ${label}:`, e?.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
const actionId = (req) => Number(req.params.id) || 0;
router.post('/assistant/actions/:id/start', async (req, res) => {
  try { return res.json({ success: true, data: await startAction(req.tenantId, req.user.id, actionId(req)) }); } catch (e) { return actionError(res, e, 'start'); }
});
router.post('/assistant/actions/:id/finish', async (req, res) => {
  try { return res.json({ success: true, data: await finishAction(req.tenantId, req.user.id, actionId(req), req.body || {}) }); } catch (e) { return actionError(res, e, 'finish'); }
});
router.post('/assistant/actions/:id/cancel', async (req, res) => {
  try { return res.json({ success: true, data: await cancelAction(req.tenantId, req.user.id, actionId(req)) }); } catch (e) { return actionError(res, e, 'cancel'); }
});

router.get('/chats', async (req, res) => {
  try { return res.json({ success: true, data: await listChats(req.tenantId, req.user.id) }); } catch (e) { return sendError(res, e, 'chats'); }
});

router.get('/chats/:id', async (req, res) => {
  try { return res.json({ success: true, data: await chatMessages(req.tenantId, req.user.id, Number(req.params.id)) }); } catch (e) { return sendError(res, e, 'chat'); }
});

router.delete('/chats/:id', async (req, res) => {
  try { await deleteChat(req.tenantId, req.user.id, Number(req.params.id)); return res.json({ success: true }); } catch (e) { return sendError(res, e, 'delete chat'); }
});

router.post('/messages/:id/feedback', async (req, res) => {
  try { await setFeedback(req.tenantId, req.user.id, Number(req.params.id), Number(req.body?.value)); return res.json({ success: true }); } catch (e) { return sendError(res, e, 'feedback'); }
});

router.post('/chat', chatLimiter, async (req, res) => {
  const { chat_id: chatId = null, message, lang } = req.body || {};
  const abort = new AbortController();
  let started = false;
  const begin = () => {
    if (started) return;
    started = true;
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no'); // nginx: pass each piece on at once
    res.flushHeaders?.();
  };
  const emit = (ev) => { begin(); res.write(`data: ${JSON.stringify(ev)}\n\n`); };
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });
  try {
    const [tenant] = await query('SELECT name FROM tenants WHERE id = ?', [req.tenantId]);
    await askAssistant({
      tenantId: req.tenantId, user: req.user, plan: planOf(req), tenantName: tenant?.name,
      lang: typeof lang === 'string' ? lang.slice(0, 8) : 'en',
      chatId: chatId ? Number(chatId) : null, question: message, emit, signal: abort.signal, req,
    });
    return res.end();
  } catch (e) {
    if (abort.signal.aborted) return res.end();
    if (!started) return sendError(res, e, 'chat');
    const known = e instanceof AiError || e instanceof AssistantInputError;
    if (!known) console.error('[ai] chat:', e?.message);
    emit({ type: 'error', code: known ? e.code : 'server_error', message: known ? e.message : 'Something went wrong. Please try again.' });
    return res.end();
  }
});

export default router;

export const superAdminAiRouter = express.Router();
// A company's AI limits (owner, 2026-11-15: "put limit of the tenant and company"): read, or set its own numbers
// ({ monthly, daily, person_daily }: a whole number, or null to go back to the plan's), or switch Traseallo AI on or off
superAdminAiRouter.get('/console/ai-limits/:tenantId', verifySuperAdmin, async (req, res) => {
  try {
    const data = await companyAiAdmin(Number(req.params.tenantId) || 0);
    if (!data) return res.status(404).json({ success: false, message: 'Company not found' });
    return res.json({ success: true, data });
  } catch (e) {
    console.error('[ai] limits read:', e?.message);
    return res.status(500).json({ success: false, message: 'Failed to load the AI limits' });
  }
});
superAdminAiRouter.put('/console/ai-limits/:tenantId', verifySuperAdmin, async (req, res) => {
  try {
    const id = Number(req.params.tenantId) || 0;
    if (!(await companyAiAdmin(id))) return res.status(404).json({ success: false, message: 'Company not found' });
    const b = req.body || {};
    const limits = {};
    for (const k of ['monthly', 'daily', 'person_daily']) {
      if (b[k] === null) limits[k] = null;
      else if (b[k] !== undefined) {
        if (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 1000000) return res.status(400).json({ success: false, message: `${k}: a whole number from 0, or null` });
        limits[k] = b[k];
      }
    }
    await saveAiSettings(id, { ...(typeof b.enabled === 'boolean' ? { enabled: b.enabled } : {}), limits });
    return res.json({ success: true, data: await companyAiAdmin(id) });
  } catch (e) {
    console.error('[ai] limits save:', e?.message);
    return res.status(500).json({ success: false, message: 'Failed to save the AI limits' });
  }
});

superAdminAiRouter.get('/console/ai-usage', verifySuperAdmin, async (req, res) => {
  try {
    return res.json({ success: true, data: await usageByTenant(req.query.month) });
  } catch (e) {
    console.error('[ai] usage report:', e?.message);
    return res.status(500).json({ success: false, message: 'Failed to load AI usage' });
  }
});
