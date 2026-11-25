/**
 * /api/whatsapp — connect the tenant's own Meta WhatsApp account (admin only; Settings › WhatsApp).
 *
 *   GET    /status       connection, number, templates (refreshed from Meta), options
 *   POST   /connect      { phone_number_id, waba_id, access_token, pin?, languages } → verify, register the
 *                         number for the API if needed (needs the 6-digit PIN), save, create templates
 *   PUT    /options      { enabled, events, default_language }
 *   POST   /templates    create missing templates again and refresh their status
 *   POST   /test         { to } → send a test message
 *   DELETE /             disconnect (removes the stored token)
 *
 * Messages (release T, Settings › Customer messages › Messages; lib/whatsapp-editor.js):
 *   GET    /messages                     every message and language with the version that sends and the newest one
 *   GET    /messages/:event/:lang        one message in one language: versions, the text to edit, our ready text
 *   POST   /messages/:event/:lang        { content } → a new version sent to Meta (422 { problems } when it breaks a rule)
 *   POST   /messages/:event/:lang/reset  our ready text as a new version
 *   POST   /languages                    { lang } → customers can get this language (our 12 get our text at once)
 *   PUT    /languages/default            { lang }
 *   DELETE /languages/:lang
 *
 * Customer replies (release A, lib/whatsapp-inbox.js):
 *   POST   /replies       { app_secret } → Meta sends this number's messages to our webhook (checked with the App secret)
 *   POST   /replies/off   Meta stops sending them here; chats stay
 */
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { encryptSecret } from '../lib/secrets.js';
import {
  getConfig, saveConfig, deleteConfig, publicConfig, verifyCredentials, registerNumber, ensureTemplates, fetchTemplateStatuses,
  sendTest, companyInfo, toWhatsAppNumber, explainMetaError, refreshTemplates, EVENTS, LANGUAGES, BULK_ONLY,
} from '../lib/whatsapp.js';
import { isLang } from '../lib/whatsapp-langs.js';
import {
  messagesOverview, messageDetail, saveVersion, resetVersion, addLanguage, removeLanguage, setDefaultLanguage,
} from '../lib/whatsapp-editor.js';
import { logAudit } from '../lib/audit.js';
import { turnRepliesOn, turnRepliesOff, turnRepliesOffAndSave } from '../lib/whatsapp-inbox.js';

const router = express.Router();
router.use(authMiddleware);

const strip = (cfg) => { const { token, ...rest } = cfg; return rest; }; // eslint-disable-line no-unused-vars
const fail = (res, e, status = 400) => res.status(status).json({ success: false, message: explainMetaError(e) });

router.get('/status', async (req, res) => {
  try {
    const cfg = await getConfig(req.tenantId);
    // all_events / all_languages are what can be chosen; "events" in the config is the saved on/off map
    // bulk_events: messages sent only from Orders › WhatsApp (no on/off switch)
    if (!cfg) return res.json({ success: true, data: { connected: false, all_events: EVENTS, bulk_events: BULK_ONLY, all_languages: LANGUAGES } });
    if (cfg.token && req.query.refresh !== '0') {
      try {
        // Version 1's map in the config, and every version's row (release T)
        await refreshTemplates(cfg, req.tenantId);
        cfg.templates_checked_at = new Date().toISOString();
      } catch (e) {
        cfg.last_error = explainMetaError(e);
      }
    }
    return res.json({ success: true, data: { ...publicConfig(cfg), all_events: EVENTS, bulk_events: BULK_ONLY, all_languages: LANGUAGES } });
  } catch (e) {
    console.error('[WhatsApp] status:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load WhatsApp settings' });
  }
});

router.post('/connect', async (req, res) => {
  const phoneNumberId = String(req.body?.phone_number_id || '').trim();
  const wabaId = String(req.body?.waba_id || '').trim();
  const token = String(req.body?.access_token || '').trim();
  const pin = String(req.body?.pin || '').trim();
  const languages = (Array.isArray(req.body?.languages) ? req.body.languages : ['en']).filter((l) => isLang(l));
  if (!/^\d{5,25}$/.test(phoneNumberId) || !/^\d{5,25}$/.test(wabaId)) {
    return res.status(400).json({ success: false, message: 'The Phone number ID and WhatsApp Business Account ID are long numbers. Copy them from your Meta app: WhatsApp › API Setup.' });
  }
  if (token.length < 50) {
    return res.status(400).json({ success: false, message: 'That access token looks too short. Paste the permanent token you generated for your System User.' });
  }
  if (pin && !/^\d{6}$/.test(pin)) {
    return res.status(400).json({ success: false, field: 'pin', message: 'The PIN must be exactly 6 digits.' });
  }
  try {
    const { registered, ...number } = await verifyCredentials({ phoneNumberId, wabaId, token });
    if (!registered) {
      // Meta only lets a number be registered for the API through the API, so we do it here
      if (!pin) {
        return res.status(400).json({
          success: false, needs_pin: true, field: 'pin',
          message: 'One more step: this number isn\'t registered with the WhatsApp API yet. Enter a 6-digit PIN and click Connect again.',
        });
      }
      await registerNumber({ phoneNumberId, token, pin });
    }
    const prev = await getConfig(req.tenantId);
    // Languages added in Settings › Messages stay when the number is connected again
    const keep = (prev?.languages || []).filter((l) => isLang(l) && !languages.includes(l));
    const cfg = {
      phone_number_id: phoneNumberId,
      waba_id: wabaId,
      token_enc: encryptSecret(token),
      ...number,
      languages: [...(languages.length ? languages : ['en']), ...keep],
      default_language: prev?.default_language && [...languages, ...keep].includes(prev.default_language) ? prev.default_language : (languages.length ? languages : ['en'])[0],
      enabled: prev?.enabled ?? true,
      events: prev?.events || Object.fromEntries(EVENTS.map((e) => [e, true])),
      connected_at: new Date().toISOString(),
      connected_by: req.user?.id || null,
    };
    // Customer replies (release A): the same WhatsApp account keeps them (a new token, a reconnect); another account
    // first gets the old one's Meta address taken back
    if (prev?.webhook?.on || prev?.app_secret_enc) {
      if (String(prev.waba_id) === wabaId) {
        cfg.app_secret_enc = prev.app_secret_enc;
        cfg.webhook = prev.webhook;
      } else if (prev.webhook?.on) {
        await turnRepliesOff(req.tenantId, prev).catch(() => {});
      }
    }
    const { templates, errors } = await ensureTemplates({ ...cfg, token });
    cfg.templates = templates;
    cfg.templates_checked_at = new Date().toISOString();
    await saveConfig(req.tenantId, cfg);
    try { await refreshTemplates({ ...cfg, token }, req.tenantId); } catch (e) { console.error('[WhatsApp] versions after connect:', e.message); }
    return res.json({ success: true, data: publicConfig(cfg), template_errors: errors });
  } catch (e) {
    return fail(res, e);
  }
});

router.put('/options', async (req, res) => {
  try {
    const cfg = await getConfig(req.tenantId);
    if (!cfg) return res.status(404).json({ success: false, message: 'Connect WhatsApp first' });
    const next = strip(cfg);
    if (typeof req.body?.enabled === 'boolean') next.enabled = req.body.enabled;
    if (req.body?.events && typeof req.body.events === 'object' && !Array.isArray(req.body.events)) {
      // Only the events sent change; the rest keep their saved value
      const prev = next.events && typeof next.events === 'object' && !Array.isArray(next.events) ? next.events : {};
      next.events = Object.fromEntries(EVENTS.map((e) => [e, e in req.body.events ? req.body.events[e] !== false : prev[e] !== false]));
    }
    if (isLang(req.body?.default_language) && (next.languages || []).includes(req.body.default_language)) {
      next.default_language = req.body.default_language;
    }
    await saveConfig(req.tenantId, next);
    return res.json({ success: true, data: publicConfig(next) });
  } catch (e) {
    console.error('[WhatsApp] options:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t save the WhatsApp settings' });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const cfg = await getConfig(req.tenantId);
    if (!cfg?.token) return res.status(404).json({ success: false, message: 'Connect WhatsApp first' });
    const requested = (Array.isArray(req.body?.languages) ? req.body.languages : cfg.languages || ['en']).filter((l) => isLang(l));
    const languages = requested.length ? requested : ['en'];
    const { templates, errors } = await ensureTemplates({ ...cfg, languages });
    const next = { ...strip(cfg), languages, templates, templates_checked_at: new Date().toISOString() };
    if (!languages.includes(next.default_language)) next.default_language = languages[0];
    await saveConfig(req.tenantId, next);
    try { await refreshTemplates({ ...next, token: cfg.token }, req.tenantId); } catch (e) { console.error('[WhatsApp] versions after create:', e.message); }
    return res.json({ success: true, data: publicConfig(next), template_errors: errors });
  } catch (e) {
    return fail(res, e);
  }
});

router.post('/test', async (req, res) => {
  try {
    const cfg = await getConfig(req.tenantId);
    if (!cfg?.token) return res.status(404).json({ success: false, message: 'Connect WhatsApp first' });
    const to = toWhatsAppNumber(req.body?.to, null);
    if (!to) return res.status(400).json({ success: false, message: 'Enter the number with its country code, for example +971 50 123 4567.' });
    const sent = await sendTest(cfg, to, await companyInfo(req.tenantId), req.tenantId);
    return res.json({ success: true, data: sent });
  } catch (e) {
    return fail(res, e);
  }
});

/* ── Messages (release T) ─────────────────────────────────── */
const editorFail = (res, e, where) => {
  if (e.status && e.status < 500) return res.status(e.status).json({ success: false, code: e.code, message: e.message, ...(e.problems ? { problems: e.problems } : {}) });
  if (e.status === 502 || e.status === 503) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
  console.error(`[WhatsApp] ${where}:`, e.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
};

router.get('/messages', async (req, res) => {
  try { return res.json({ success: true, data: await messagesOverview(req.tenantId, { refresh: req.query.refresh !== '0' }) }); }
  catch (e) { return editorFail(res, e, 'messages'); }
});

router.get('/messages/:event/:lang', async (req, res) => {
  try { return res.json({ success: true, data: await messageDetail(req.tenantId, req.params.event, req.params.lang) }); }
  catch (e) { return editorFail(res, e, 'message'); }
});

router.post('/messages/:event/:lang', async (req, res) => {
  try {
    const row = await saveVersion({ tenantId: req.tenantId, userId: req.user?.id, event: req.params.event, lang: req.params.lang, content: req.body?.content });
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'whatsapp_message_version', entityType: 'whatsapp', entityId: row.id, newValue: { event: row.event, lang: row.lang, version: row.version, status: row.status }, ip: req.ip }).catch(() => {});
    return res.json({ success: true, data: { saved: { version: row.version, status: row.status, category: row.category }, detail: await messageDetail(req.tenantId, req.params.event, req.params.lang) } });
  } catch (e) { return editorFail(res, e, 'save message'); }
});

router.post('/messages/:event/:lang/reset', async (req, res) => {
  try {
    const row = await resetVersion({ tenantId: req.tenantId, userId: req.user?.id, event: req.params.event, lang: req.params.lang });
    return res.json({ success: true, data: { saved: { version: row.version, status: row.status, category: row.category }, detail: await messageDetail(req.tenantId, req.params.event, req.params.lang) } });
  } catch (e) { return editorFail(res, e, 'reset message'); }
});

router.post('/languages', async (req, res) => {
  try { return res.json({ success: true, data: await addLanguage({ tenantId: req.tenantId, userId: req.user?.id, lang: String(req.body?.lang || '') }) }); }
  catch (e) { return editorFail(res, e, 'add language'); }
});

router.put('/languages/default', async (req, res) => {
  try { return res.json({ success: true, data: await setDefaultLanguage({ tenantId: req.tenantId, lang: String(req.body?.lang || '') }) }); }
  catch (e) { return editorFail(res, e, 'default language'); }
});

router.delete('/languages/:lang', async (req, res) => {
  try { return res.json({ success: true, data: await removeLanguage({ tenantId: req.tenantId, lang: req.params.lang }) }); }
  catch (e) { return editorFail(res, e, 'remove language'); }
});

/* ── Customer replies (release A) ─────────────────────────── */
router.post('/replies', async (req, res) => {
  try {
    const out = await turnRepliesOn(req.tenantId, req.body?.app_secret);
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'whatsapp_replies_on', entityType: 'whatsapp', entityId: null, ip: req.ip }).catch(() => {});
    return res.json({ success: true, data: out });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ success: false, code: e.code, field: e.field, message: e.message });
    console.error('[WhatsApp] replies on:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t turn replies on. Try again.' });
  }
});

router.post('/replies/off', async (req, res) => {
  try {
    const out = await turnRepliesOffAndSave(req.tenantId);
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'whatsapp_replies_off', entityType: 'whatsapp', entityId: null, ip: req.ip }).catch(() => {});
    return res.json({ success: true, data: out });
  } catch (e) {
    console.error('[WhatsApp] replies off:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t turn replies off. Try again.' });
  }
});

router.delete('/', async (req, res) => {
  try {
    // Meta stops posting customer replies here first (the app's own address gets them again)
    const prev = await getConfig(req.tenantId);
    if (prev?.webhook?.on) await turnRepliesOff(req.tenantId, prev).catch(() => {});
    await deleteConfig(req.tenantId);
    return res.json({ success: true });
  } catch (e) {
    console.error('[WhatsApp] disconnect:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t disconnect WhatsApp. Try again.' });
  }
});

export default router;
