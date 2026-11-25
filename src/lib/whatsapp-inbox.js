/**
 * whatsapp-inbox.js — customers' replies on the company's own WhatsApp number (release A, docs/ai-whatsapp-agent-2026-11/
 * PLAN.md sections 3 to 6; Figma W3 479:9137). Until now a reply to our order updates reached nobody: a number connected
 * to the Cloud API can't be opened in the WhatsApp app, and Traseallo had no webhook.
 *
 * Meta posts every message and delivery receipt to /api/whatsapp/webhook/<key> (routes/whatsapp-webhook.js), signed with
 * the company's App secret. We keep each conversation (wa_contacts: one row per customer number and company) and every
 * message both ways (wa_messages), tie each message to an order (the message it answers, a button's payload, else the
 * customer's latest open order), and show it in Dispatch › Chats and the order panel's Chat tab. The team answers in free
 * text while Meta's 24 hour window is open (24 hours from the customer's last message); after that the answer waits and
 * the company's Follow up message (traseallo_follow_up) asks the customer to tap Show reply, which sends the waiting answer.
 */
import crypto from 'crypto';
import { query, execute } from './database.js';
import { getIO } from './socket.js';
import { detectZone } from './zone-detect.js';
import {
  getConfig, saveConfig, companyInfo, toWhatsAppNumber, graphGetFor, graphPostFor, sendEvent, refreshTemplates,
  explainMetaError, onTemplateSent, trackingBase,
} from './whatsapp.js';
import { languageOrder, fieldValues, normalizeContent, readyContentFor, ensureWhatsAppSchema } from './whatsapp-messages.js';
import { encryptSecret, decryptSecret } from './secrets.js';
import { config } from '../config.js';

const WINDOW_MS = 24 * 60 * 60 * 1000;
const MEDIA_MAX = 25 * 1024 * 1024;
const OPEN = ['delivered', 'cancelled', 'returned'];
let ready = false;
let ensuring = null;

/* ── Schema ────────────────────────────────────────────────── */
export async function ensureInboxSchema() {
  if (ready) return true;
  if (ensuring) return ensuring;
  ensuring = (async () => {
    try {
      if (!(await ensureWhatsAppSchema())) return false;
      await execute(`CREATE TABLE IF NOT EXISTS wa_contacts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        wa_id VARCHAR(20) NOT NULL,
        name VARCHAR(150) NULL,
        language VARCHAR(12) NULL,
        last_in_at DATETIME NULL,
        last_out_at DATETIME NULL,
        last_text VARCHAR(300) NULL,
        last_dir VARCHAR(3) NULL,
        last_order_id INT NULL,
        needs_reply TINYINT(1) NOT NULL DEFAULT 0,
        needs_reply_since DATETIME NULL,
        answered_by INT NULL,
        unread INT NOT NULL DEFAULT 0,
        follow_up_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_wa_contact (tenant_id, wa_id),
        KEY idx_wa_contact_reply (tenant_id, needs_reply, last_in_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await execute(`CREATE TABLE IF NOT EXISTS wa_messages (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        wa_id VARCHAR(20) NOT NULL,
        direction VARCHAR(3) NOT NULL,
        wamid VARCHAR(160) NULL,
        order_id INT NULL,
        kind VARCHAR(20) NOT NULL DEFAULT 'text',
        body TEXT NULL,
        payload TEXT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'received',
        error VARCHAR(500) NULL,
        user_id INT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        status_at DATETIME NULL,
        UNIQUE KEY uq_wa_msg (tenant_id, wamid),
        KEY idx_wa_msg_contact (tenant_id, wa_id, created_at),
        KEY idx_wa_msg_order (tenant_id, order_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      const [fu] = await query("SELECT 1 AS x FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wa_contacts' AND COLUMN_NAME = 'follow_up_at'");
      if (!fu) await execute('ALTER TABLE wa_contacts ADD COLUMN follow_up_at DATETIME NULL');
      ready = true;
      return true;
    } catch (e) {
      console.error('[WhatsApp] inbox schema:', e.message);
      return false;
    } finally {
      ensuring = null;
    }
  })();
  return ensuring;
}
export const inboxReady = () => ready;

const parse = (s, d = null) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
/**
 * Tells open dashboards a conversation changed. The company room also holds drivers, so it carries no phone number: only
 * the conversation's row id and the direction ('in', 'out', 'done', 'status').
 */
async function emit(tenantId, waId, direction) {
  try {
    const [c] = await query('SELECT id FROM wa_contacts WHERE tenant_id = ? AND wa_id = ?', [tenantId, waId]);
    getIO()?.to(`tenant:${tenantId}`).emit('whatsapp:chat', { contact_id: c?.id || null, direction });
  } catch { /* no socket */ }
}
const stripToken = (cfg) => { const { token, ...rest } = cfg || {}; return rest; }; // eslint-disable-line no-unused-vars

/* ── Replies switched on: App secret, webhook key, Meta subscription ── */
/** The address Meta posts to (WHATSAPP_WEBHOOK_BASE overrides it for a test rig) */
export function webhookUrl(key) {
  const base = (process.env.WHATSAPP_WEBHOOK_BASE || trackingBase().replace(/\/track\/$/, '')).replace(/\/+$/, '');
  return `${base}/api/whatsapp/webhook/${key}`;
}

/**
 * Turns customer replies on: saves the App secret (encrypted), makes this company's webhook key and verify token, and
 * asks Meta to send this WhatsApp account's messages to our address (POST /{waba}/subscribed_apps with
 * override_callback_uri; Meta checks the address at once with the verify token).
 */
export async function turnRepliesOn(tenantId, appSecret) {
  const cfg = await getConfig(tenantId);
  if (!cfg?.token) throw Object.assign(new Error('Connect your WhatsApp number first.'), { status: 409, code: 'NOT_CONNECTED' });
  const secret = String(appSecret || '').trim();
  if (!/^[a-f0-9]{32}$/i.test(secret) && !(cfg.app_secret_enc && !secret)) {
    throw Object.assign(new Error('The App secret is 32 letters and numbers. Copy it from your Meta app: App settings › Basic › App secret.'), { status: 400, code: 'BAD_SECRET', field: 'app_secret' });
  }
  if (!(await ensureInboxSchema())) throw Object.assign(new Error('Replies are getting ready. Try again in a minute.'), { status: 503, code: 'NOT_READY' });
  // Meta keeps one address per WhatsApp account: a second company on the same account would take the first one's messages
  const others = await query(
    "SELECT tenant_id FROM settings WHERE `key` = 'whatsapp' AND tenant_id <> ? AND (CASE WHEN JSON_VALID(`value`) THEN JSON_UNQUOTE(JSON_EXTRACT(`value`, '$.waba_id')) END) = ? AND (CASE WHEN JSON_VALID(`value`) THEN JSON_EXTRACT(`value`, '$.webhook.on') END) = true",
    [tenantId, String(cfg.waba_id)]
  );
  if (others.length) throw Object.assign(new Error('Another company on Traseallo already gets the replies of this WhatsApp account. Each company needs its own WhatsApp account.'), { status: 409, code: 'WABA_TAKEN' });
  const stored = stripToken(cfg);
  const webhook = { key: cfg.webhook?.key || crypto.randomBytes(24).toString('hex'), verify_token: crypto.randomBytes(18).toString('hex'), on: false };
  const next = { ...stored, app_secret_enc: secret ? encryptSecret(secret) : cfg.app_secret_enc, webhook };
  await saveConfig(tenantId, next); // saved first: Meta checks the address while we ask
  try {
    await graphPostFor(cfg)(`/${encodeURIComponent(cfg.waba_id)}/subscribed_apps`, { override_callback_uri: webhookUrl(webhook.key), verify_token: webhook.verify_token });
  } catch (e) {
    await saveConfig(tenantId, { ...next, webhook: { ...webhook, on: false, error: explainMetaError(e) } });
    throw Object.assign(new Error(`Meta didn’t turn replies on: ${explainMetaError(e)}`), { status: 502, code: 'META' });
  }
  const on = { ...webhook, on: true, since: new Date().toISOString(), error: null };
  await saveConfig(tenantId, { ...next, webhook: on });
  return { on: true, since: on.since };
}

/**
 * Stops replies: subscribes the app again without the override, so Meta posts to the app's own callback (if any) again;
 * chats stay. We stop taking posts at once either way. Returns Meta's error when it refused, for the company to see.
 * cfg: pass the old connection when it is about to be replaced or removed (reconnect, disconnect).
 */
export async function turnRepliesOff(tenantId, cfg = null) {
  cfg = cfg || await getConfig(tenantId);
  if (!cfg) return { on: false };
  let metaError = null;
  if (cfg.token && cfg.waba_id && cfg.webhook?.on) {
    try { await graphPostFor(cfg)(`/${encodeURIComponent(cfg.waba_id)}/subscribed_apps`, {}); }
    catch (e) { metaError = explainMetaError(e); }
  }
  return { on: false, meta_error: metaError, webhook: { ...(cfg.webhook || {}), on: false, error: metaError ? `Meta may still send this number's messages here: ${metaError}` : null } };
}

/** turnRepliesOff, then saved */
export async function turnRepliesOffAndSave(tenantId) {
  const cfg = await getConfig(tenantId);
  const out = await turnRepliesOff(tenantId, cfg);
  if (cfg) await saveConfig(tenantId, { ...stripToken(cfg), webhook: out.webhook });
  return { on: false, meta_error: out.meta_error };
}

/** The company whose webhook key this is (the key is in the address Meta posts to) */
export async function tenantForKey(key) {
  if (!/^[a-f0-9]{48}$/.test(String(key || ''))) return null;
  const rows = await query(
    "SELECT tenant_id FROM settings WHERE `key` = 'whatsapp' AND (CASE WHEN JSON_VALID(`value`) THEN JSON_UNQUOTE(JSON_EXTRACT(`value`, '$.webhook.key')) END) = ? LIMIT 1",
    [key]
  );
  if (!rows[0]) return null;
  const cfg = await getConfig(rows[0].tenant_id);
  return cfg ? { tenantId: rows[0].tenant_id, cfg } : null;
}

/** Meta's X-Hub-Signature-256: HMAC SHA-256 of the raw body with the App secret */
export function signatureOk(cfg, rawBody, header) {
  const secret = decryptSecret(cfg.app_secret_enc);
  if (!secret || !Buffer.isBuffer(rawBody)) return false;
  const want = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const got = Buffer.from(String(header || ''));
  const exp = Buffer.from(want);
  return got.length === exp.length && crypto.timingSafeEqual(got, exp);
}

/** M5: a post whose signature doesn't match the saved App secret: noted on the company's status (at most every 10 min) */
const badSigAt = new Map();
export async function noteBadSignature(tenantId) {
  if (Date.now() - (badSigAt.get(tenantId) || 0) < 10 * 60 * 1000) return;
  badSigAt.set(tenantId, Date.now());
  try {
    const cfg = await getConfig(tenantId);
    if (!cfg?.webhook) return;
    await saveConfig(tenantId, { ...stripToken(cfg), webhook: { ...cfg.webhook, error: 'Messages from Meta don’t match your App secret, so they can’t be read. Paste the App secret again (App settings › Basic › App secret, not the Client token).', error_at: new Date().toISOString() } });
  } catch (e) { console.error('[WhatsApp] note bad signature:', e.message); }
}

/** A correctly signed post after a bad one: the note on the status goes away by itself */
export async function clearWebhookError(tenantId) {
  try {
    const cfg = await getConfig(tenantId);
    if (!cfg?.webhook?.on || !cfg.webhook.error) return;
    badSigAt.delete(tenantId);
    await saveConfig(tenantId, { ...stripToken(cfg), webhook: { ...cfg.webhook, error: null, error_at: null } });
  } catch (e) { console.error('[WhatsApp] clear webhook note:', e.message); }
}

/** Template approvals by webhook: one refresh per company at a time, at most every 30 seconds (Meta posts in bursts) */
const refreshTimers = new Map();
function scheduleRefresh(tenantId) {
  if (refreshTimers.has(tenantId)) return;
  refreshTimers.set(tenantId, setTimeout(async () => {
    try {
      const cfg = await getConfig(tenantId);
      if (cfg?.token) await refreshTemplates(cfg, tenantId);
    } catch (e) { console.error('[WhatsApp] template update:', e.message); }
    finally { refreshTimers.delete(tenantId); }
  }, Number(process.env.WHATSAPP_REFRESH_DELAY_MS || 30000)));
}

/* ── Language from the script a customer writes in (D202; release B's assistant reads it properly) ── */
export function scriptLanguage(text) {
  const s = String(text || '');
  if (/[؀-ۿ]/.test(s)) return /[ٹڈڑںےھگکپچژ]/.test(s) ? 'ur' : 'ar';
  if (/[ऀ-ॿ]/.test(s)) return 'hi';
  if (/[぀-ヿ]/.test(s)) return 'ja';
  if (/[一-鿿]/.test(s)) return 'zh_CN';
  return null; // Latin and others: unknown, the order's or the company's language applies
}

/* ── Orders of a customer ──────────────────────────────────── */
/** This customer's orders (by the recipient phone), newest first; open ones first */
export async function ordersForNumber(tenantId, waId, dial, limit = 10) {
  const tail = String(waId).slice(-9);
  // The last 180 days only (tenant_id + created_at index), so a company with many orders isn't scanned in full
  const rows = await query(
    `SELECT id, order_number, status, recipient_name, recipient_phone, created_at FROM orders
     WHERE tenant_id = ? AND created_at > NOW() - INTERVAL 180 DAY
       AND REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(recipient_phone, ' ', ''), '-', ''), '(', ''), ')', ''), '.', '') LIKE ?
     ORDER BY created_at DESC LIMIT 50`,
    [tenantId, `%${tail}`]
  );
  const mine = rows.filter((o) => toWhatsAppNumber(o.recipient_phone, dial) === String(waId));
  mine.sort((a, b) => (OPEN.includes(a.status) - OPEN.includes(b.status)) || (new Date(b.created_at) - new Date(a.created_at)));
  return mine.slice(0, limit);
}

/* ── Saving messages ───────────────────────────────────────── */
/** Creates or updates a conversation; a field left null keeps its value (needs_reply 1/0 sets or clears; unread 0 clears) */
async function upsertContact(tenantId, waId, p) {
  const v = {
    name: p.name ?? null, language: p.language ?? null, last_in_at: p.last_in_at ?? null, last_out_at: p.last_out_at ?? null,
    last_text: p.last_text ? String(p.last_text).slice(0, 300) : null, last_dir: p.last_dir ?? null, last_order_id: p.last_order_id ?? null,
    needs: p.needs_reply ?? null, unread: p.unread ?? null,
  };
  await execute(
    `INSERT INTO wa_contacts (tenant_id, wa_id, name, language, last_in_at, last_out_at, last_text, last_dir, last_order_id, needs_reply, needs_reply_since, unread)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), IF(? = 1, NOW(), NULL), COALESCE(?, 0))
     ON DUPLICATE KEY UPDATE
       name = COALESCE(?, name), language = COALESCE(?, language), last_in_at = GREATEST(COALESCE(?, last_in_at), COALESCE(last_in_at, '1970-01-02')),
       last_out_at = COALESCE(?, last_out_at), last_text = COALESCE(?, last_text), last_dir = COALESCE(?, last_dir),
       last_order_id = COALESCE(?, last_order_id),
       needs_reply_since = IF(? = 1, COALESCE(needs_reply_since, NOW()), IF(? = 0, NULL, needs_reply_since)),
       needs_reply = COALESCE(?, needs_reply),
       unread = IF(? IS NULL, unread, IF(? = 0, 0, unread + ?))`,
    [tenantId, waId, v.name, v.language, v.last_in_at, v.last_out_at, v.last_text, v.last_dir, v.last_order_id, v.needs, v.needs, v.unread,
      v.name, v.language, v.last_in_at, v.last_out_at, v.last_text, v.last_dir, v.last_order_id, v.needs, v.needs, v.needs, v.unread, v.unread, v.unread]
  );
}

async function insertMessage(m) {
  const res = await execute(
    `INSERT IGNORE INTO wa_messages (tenant_id, wa_id, direction, wamid, order_id, kind, body, payload, status, error, user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP(3)))`,
    [m.tenantId, m.waId, m.direction, m.wamid || null, m.orderId || null, m.kind || 'text', m.body ?? null,
      m.payload ? JSON.stringify(m.payload) : null, m.status || (m.direction === 'in' ? 'received' : 'sent'), m.error || null, m.userId || null, m.at || null]
  );
  return res?.insertId || null;
}

/** Template sent by lib/whatsapp.js (status change, bulk, follow up): kept in the chat with its words filled in */
export async function recordTemplate({ tenantId, to, orderId, event, tpl, values, wamid }) {
  if (!(await ensureInboxSchema())) return;
  const content = tpl?.content || readyContentFor(event, tpl?.lang || 'en');
  const c = content ? normalizeContent(content) : null;
  const body = c ? c.body.replace(/\{([a-z_]+)\}/g, (all, f) => values?.[f] ?? all) : event;
  await insertMessage({ tenantId, waId: to, direction: 'out', wamid, orderId, kind: 'template', body, payload: { event, name: tpl?.name, lang: tpl?.lang, buttons: c?.buttons?.map((b) => b.text) || [] }, status: 'sent' });
  await upsertContact(tenantId, to, { last_out_at: new Date(), last_order_id: orderId || null });
  // No live event: automatic and bulk messages would reload every open chat list (the thread shows it on its next load)
}
onTemplateSent((info) => recordTemplate(info));

/** What the customer sent, as the chat shows it */
function readInbound(m) {
  switch (m.type) {
    case 'text': return { kind: 'text', body: m.text?.body || '' };
    case 'button': return { kind: 'button', body: m.button?.text || '', payload: { button: m.button?.payload || null } };
    case 'interactive': {
      const r = m.interactive?.button_reply || m.interactive?.list_reply || {};
      return { kind: 'button', body: r.title || '', payload: { button: r.id || null } };
    }
    case 'location': return { kind: 'location', body: [m.location?.name, m.location?.address].filter(Boolean).join(', '), payload: { lat: m.location?.latitude, lng: m.location?.longitude, name: m.location?.name || null, address: m.location?.address || null } };
    case 'image': case 'video': case 'audio': case 'document': case 'sticker': {
      const media = m[m.type] || {};
      return { kind: m.type, body: media.caption || media.filename || '', payload: { media_id: media.id || null, mime: media.mime_type || null } };
    }
    case 'reaction': return { kind: 'reaction', body: m.reaction?.emoji || '', payload: { to: m.reaction?.message_id || null } };
    default: return { kind: 'unsupported', body: '', payload: { type: m.type } };
  }
}

/** The order a customer's message is about */
async function orderFor(tenantId, waId, msg, read, dial) {
  if (msg.context?.id) {
    const [r] = await query('SELECT order_id FROM wa_messages WHERE tenant_id = ? AND wamid = ? LIMIT 1', [tenantId, msg.context.id]);
    if (r?.order_id) return r.order_id;
  }
  const m = /^o:(\d+)(?::|$)/.exec(String(read.payload?.button || ''));
  if (m) {
    const [o] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [Number(m[1]), tenantId]);
    if (o) return o.id;
  }
  const mine = await ordersForNumber(tenantId, waId, dial, 1);
  if (mine[0]) return mine[0].id;
  const [c] = await query('SELECT last_order_id FROM wa_contacts WHERE tenant_id = ? AND wa_id = ?', [tenantId, waId]);
  return c?.last_order_id || null;
}

/** Sends the team's answers that waited for the customer to open the window again (they tapped Show reply or wrote) */
async function sendWaiting(tenantId, cfg, waId) {
  const waiting = await query("SELECT id, body FROM wa_messages WHERE tenant_id = ? AND wa_id = ? AND direction = 'out' AND status = 'waiting' ORDER BY id", [tenantId, waId]);
  let sent = 0;
  for (const w of waiting) {
    // Claimed first: two posts at the same moment never send the same answer twice
    const claim = await execute("UPDATE wa_messages SET status = 'sending' WHERE id = ? AND status = 'waiting'", [w.id]);
    if (!claim?.affectedRows) continue;
    sent++;
    try {
      const res = await graphPostFor(cfg)(`/${encodeURIComponent(cfg.phone_number_id)}/messages`, { messaging_product: 'whatsapp', to: waId, type: 'text', text: { body: w.body, preview_url: false } });
      await execute("UPDATE wa_messages SET status = 'sent', wamid = ?, status_at = NOW() WHERE id = ?", [res.messages?.[0]?.id || null, w.id]);
    } catch (e) {
      await execute("UPDATE wa_messages SET status = 'failed', error = ? WHERE id = ?", [explainMetaError(e).slice(0, 500), w.id]);
    }
  }
  if (sent) {
    await execute('UPDATE wa_contacts SET follow_up_at = NULL WHERE tenant_id = ? AND wa_id = ?', [tenantId, waId]);
    await emit(tenantId, waId, 'out');
  }
}

/**
 * One webhook post from Meta (already signature checked). Messages, delivery receipts and template approvals.
 * Repeats (Meta retries) are ignored by the unique wamid. Never throws for a single bad item.
 */
export async function handleWebhook(tenantId, cfg, body) {
  if (!(await ensureInboxSchema())) throw new Error('inbox not ready');
  const company = await companyInfo(tenantId);
  let templateChanged = false;
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      if (change.field === 'message_template_status_update' || change.field === 'template_category_update') { templateChanged = true; continue; }
      if (change.field !== 'messages') continue;
      // Only this connection's number (another number of the same WhatsApp account, or none named, is not ours)
      if (String(v.metadata?.phone_number_id || '') !== String(cfg.phone_number_id)) continue;
      const names = Object.fromEntries((v.contacts || []).map((c) => [String(c.wa_id), c.profile?.name || null]));
      for (const m of v.messages || []) {
        try {
          const waId = String(m.from || '').replace(/\D/g, '');
          if (!waId) continue;
          if (!m.id) continue;
          const [seen] = await query('SELECT id FROM wa_messages WHERE tenant_id = ? AND wamid = ? LIMIT 1', [tenantId, m.id]);
          if (seen) continue;
          const read = readInbound(m);
          const orderId = await orderFor(tenantId, waId, m, read, company.dial);
          const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
          // Meta's time has whole seconds only: the time we got it keeps the chat in order, unless Meta's is clearly older
          // (a late delivery), which then places it where it belongs
          const shownAt = Date.now() - at.getTime() > 3000 ? at : null;
          // The insert decides: a retry that raced the first delivery adds nothing and stops here
          const inserted = await insertMessage({ tenantId, waId, direction: 'in', wamid: m.id, orderId, kind: read.kind, body: read.body, payload: { ...(read.payload || {}), context: m.context?.id || null }, at: shownAt });
          if (!inserted) continue;
          const showReply = read.kind === 'button' && /:show_reply$/.test(String(read.payload?.button || ''));
          const quiet = read.kind === 'reaction';
          await upsertContact(tenantId, waId, {
            name: names[waId] || null, language: read.kind === 'text' ? scriptLanguage(read.body) : null,
            last_in_at: at, last_text: read.body || `[${read.kind}]`, last_dir: 'in', last_order_id: orderId,
            needs_reply: quiet || showReply ? null : 1, unread: quiet ? null : 1,
          });
          // Waiting answers go out only in the reply window that this message opened (not for a reaction or a late old one)
          if (!quiet && windowOf(at).open) await sendWaiting(tenantId, cfg, waId);
          await emit(tenantId, waId, 'in');
        } catch (e) {
          console.error('[WhatsApp] inbound:', e.message);
        }
      }
      for (const s of v.statuses || []) {
        try {
          const err = s.errors?.[0] ? `${s.errors[0].code || ''} ${s.errors[0].title || s.errors[0].message || ''}`.trim().slice(0, 500) : null;
          // Statuses come in any order: never step back from read to delivered
          await execute(
            `UPDATE wa_messages SET status = ?, error = COALESCE(?, error), status_at = NOW()
             WHERE tenant_id = ? AND wamid = ? AND direction = 'out'
               AND NOT (status = 'read' AND ? IN ('sent', 'delivered')) AND NOT (status = 'delivered' AND ? = 'sent')`,
            [s.status, err, tenantId, s.id, s.status, s.status]
          );
          if (s.status === 'failed') {
            // The notifications log row of that send: its order and message (indexed), not a text search
            const [mm] = await query("SELECT wa_id, order_id, kind, payload FROM wa_messages WHERE tenant_id = ? AND wamid = ? AND direction = 'out' LIMIT 1", [tenantId, s.id]);
            const ev = mm?.kind === 'template' ? parse(mm.payload, {}).event : null;
            if (mm?.order_id && ev) {
              await execute("UPDATE notifications SET status = 'failed', error_message = ? WHERE tenant_id = ? AND order_id = ? AND type = 'whatsapp' AND template_key = ? ORDER BY id DESC LIMIT 1",
                [err, tenantId, mm.order_id, `whatsapp_${ev}`]);
            }
            // A Follow up that didn't arrive: the next answer may send another
            if (ev === 'follow_up') await execute('UPDATE wa_contacts SET follow_up_at = NULL WHERE tenant_id = ? AND wa_id = ?', [tenantId, mm.wa_id]);
            if (mm) await emit(tenantId, mm.wa_id, 'status');
          }
        } catch (e) {
          console.error('[WhatsApp] status:', e.message);
        }
      }
    }
  }
  if (templateChanged) scheduleRefresh(tenantId);
}

/* ── Dispatch › Chats and the order panel ──────────────────── */
const windowOf = (lastIn) => {
  const t = lastIn ? new Date(lastIn).getTime() : 0;
  const closes = t ? t + WINDOW_MS : 0;
  return { open: !!t && closes > Date.now(), closes_at: closes ? new Date(closes).toISOString() : null };
};

/** Chats for the Chats tab: needs_reply (waiting for the team), answered, all; with each one's order */
export async function listChats(tenantId, { state = 'needs_reply', limit = 50 } = {}) {
  const cfg = await getConfig(tenantId);
  const repliesOn = !!cfg?.webhook?.on;
  if (!(await ensureInboxSchema())) return { chats: [], counts: { needs_reply: 0, answered: 0, all: 0 }, replies_on: repliesOn };
  const where = state === 'needs_reply' ? 'AND c.needs_reply = 1' : state === 'answered' ? 'AND c.needs_reply = 0 AND c.last_in_at IS NOT NULL' : 'AND c.last_in_at IS NOT NULL';
  const rows = await query(
    `SELECT c.id AS contact_id, c.wa_id, c.name, c.language, c.last_in_at, c.last_out_at, c.last_text, c.last_dir, c.needs_reply, c.needs_reply_since, c.unread,
            c.last_order_id, o.order_number, o.status AS order_status, o.recipient_name, u.full_name AS answered_by_name
     FROM wa_contacts c
     LEFT JOIN orders o ON o.id = c.last_order_id AND o.tenant_id = c.tenant_id
     LEFT JOIN users u ON u.id = c.answered_by
     WHERE c.tenant_id = ? ${where}
     ORDER BY c.needs_reply DESC, COALESCE(c.needs_reply_since, c.last_in_at) ${state === 'needs_reply' ? 'ASC' : 'DESC'}
     LIMIT ${Math.min(Math.max(Number(limit) || 50, 1), 200)}`,
    [tenantId]
  );
  const [counts] = await query(
    `SELECT SUM(needs_reply = 1) AS needs_reply, SUM(needs_reply = 0 AND last_in_at IS NOT NULL) AS answered, SUM(last_in_at IS NOT NULL) AS all_chats
     FROM wa_contacts WHERE tenant_id = ?`,
    [tenantId]
  );
  return {
    chats: rows.map((r) => ({ ...r, name: r.name || r.recipient_name || null, window: windowOf(r.last_in_at) })),
    counts: { needs_reply: Number(counts?.needs_reply || 0), answered: Number(counts?.answered || 0), all: Number(counts?.all_chats || 0) },
    replies_on: repliesOn,
  };
}

/** One conversation: its messages (oldest first), the 24 hour window, the customer's orders */
export async function chatDetail(tenantId, waId) {
  if (!(await ensureInboxSchema())) return null;
  const cfg = await getConfig(tenantId);
  const company = await companyInfo(tenantId);
  const [c] = await query('SELECT * FROM wa_contacts WHERE tenant_id = ? AND wa_id = ?', [tenantId, waId]);
  const msgs = await query(
    `SELECT m.id, m.direction, m.order_id, m.kind, m.body, m.payload, m.status, m.error, m.created_at, m.status_at, u.full_name AS user_name
     FROM wa_messages m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.tenant_id = ? AND m.wa_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 200`,
    [tenantId, waId]
  );
  return {
    wa_id: waId, contact_id: c?.id || null, last_order_id: c?.last_order_id || null,
    name: c?.name || null, language: c?.language || null, needs_reply: !!c?.needs_reply, unread: c?.unread || 0,
    window: windowOf(c?.last_in_at), replies_on: !!cfg?.webhook?.on,
    orders: await ordersForNumber(tenantId, waId, company.dial, 10),
    messages: msgs.reverse().map((m) => ({ ...m, payload: parse(m.payload, {}) })),
  };
}

/** The conversation of an order's customer (the order panel's Chat tab) */
export async function chatForOrder(tenantId, orderId) {
  const [o] = await query('SELECT id, recipient_phone FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
  if (!o) return null;
  const company = await companyInfo(tenantId);
  const waId = toWhatsAppNumber(o.recipient_phone, company.dial);
  if (!waId) return { wa_id: null, messages: [], window: { open: false }, orders: [] };
  return chatDetail(tenantId, waId);
}

/** Opening a chat clears its unread count */
export async function markRead(tenantId, waId) {
  if (!(await ensureInboxSchema())) return;
  await execute('UPDATE wa_contacts SET unread = 0 WHERE tenant_id = ? AND wa_id = ?', [tenantId, waId]);
}

/** Done without a reply (nothing to answer) */
export async function markDone(tenantId, waId, userId) {
  await execute('UPDATE wa_contacts SET needs_reply = 0, needs_reply_since = NULL, answered_by = ?, unread = 0 WHERE tenant_id = ? AND wa_id = ?', [userId || null, tenantId, waId]);
  await emit(tenantId, waId, 'done');
}

/**
 * The team's answer. In the 24 hour window: sent as text now. After it: kept as waiting, and the company's Follow up
 * message goes out (once while answers wait); the answers are sent when the customer taps Show reply or writes again.
 */
export async function sendReply(tenantId, waId, { text, orderId = null, userId }) {
  const body = String(text || '').trim();
  if (!body) throw Object.assign(new Error('Write a reply.'), { status: 400, code: 'EMPTY' });
  if (body.length > 4096) throw Object.assign(new Error('A WhatsApp message can be up to 4,096 characters.'), { status: 400, code: 'TOO_LONG' });
  if (!(await ensureInboxSchema())) throw Object.assign(new Error('Replies are getting ready. Try again in a minute.'), { status: 503, code: 'NOT_READY' });
  const cfg = await getConfig(tenantId);
  if (!cfg?.token) throw Object.assign(new Error('Connect your WhatsApp number first.'), { status: 409, code: 'NOT_CONNECTED' });
  const [c] = await query('SELECT * FROM wa_contacts WHERE tenant_id = ? AND wa_id = ?', [tenantId, waId]);
  // Only someone who wrote to the company (a contact row also exists for everyone who got an automatic message)
  if (!c?.last_in_at) throw Object.assign(new Error('This customer hasn’t written to you yet.'), { status: 404, code: 'NO_CHAT' });
  if (orderId) {
    const [o] = await query('SELECT id FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
    if (!o) orderId = null;
  }
  orderId = orderId || c.last_order_id || null;
  const win = windowOf(c.last_in_at);
  if (win.open) {
    let wamid = null; let status = 'sent'; let error = null;
    try {
      const res = await graphPostFor(cfg)(`/${encodeURIComponent(cfg.phone_number_id)}/messages`, { messaging_product: 'whatsapp', to: waId, type: 'text', text: { body, preview_url: false } });
      wamid = res.messages?.[0]?.id || null;
    } catch (e) {
      status = 'failed'; error = explainMetaError(e);
    }
    await insertMessage({ tenantId, waId, direction: 'out', wamid, orderId, kind: 'text', body, status, error, userId });
    if (status === 'failed') throw Object.assign(new Error(error), { status: 502, code: 'META' });
    await execute('UPDATE wa_contacts SET needs_reply = 0, needs_reply_since = NULL, answered_by = ?, unread = 0, last_out_at = NOW(), last_text = ?, last_dir = ? WHERE tenant_id = ? AND wa_id = ?',
      [userId || null, body.slice(0, 300), 'out', tenantId, waId]);
    await emit(tenantId, waId, 'out');
    return { sent: true, waiting: false };
  }
  // Window closed. With replies off the customer's Show reply tap would never reach us: refuse instead of waiting forever
  if (!cfg.webhook?.on) throw Object.assign(new Error('More than 24 hours have passed and customer replies are off, so this answer can’t reach them. Turn replies on in Settings › WhatsApp.'), { status: 409, code: 'REPLIES_OFF' });
  // The answer waits; the Follow up message asks the customer to open the chat again. One Follow up per day per customer,
  // claimed atomically (two people answering at once send one), sent again when the last one failed (follow_up_at cleared)
  const claim = await execute(
    'UPDATE wa_contacts SET follow_up_at = NOW() WHERE tenant_id = ? AND wa_id = ? AND (follow_up_at IS NULL OR follow_up_at < NOW() - INTERVAL 24 HOUR)',
    [tenantId, waId]
  );
  if (claim?.affectedRows) {
    const company = await companyInfo(tenantId);
    const [order] = orderId ? await query(
      `SELECT o.*, COALESCE(NULLIF(cl.company_name, ''), cl.full_name) AS merchant FROM orders o LEFT JOIN clients cl ON cl.id = o.client_id WHERE o.id = ? AND o.tenant_id = ?`,
      [orderId, tenantId]
    ) : [null];
    const langs = languageOrder({ orderLang: order?.recipient_language, contactLang: c.language, cfg });
    try {
      const { id, tpl } = await sendEvent({
        cfg, tenantId, event: 'follow_up', langs, to: waId, trackingToken: order?.tracking_token || '', company,
        values: (l) => fieldValues({ order: order || { recipient_name: c.name, order_number: '-' }, company, lang: l }),
        payload: orderId ? `o:${orderId}` : 'c:0',
      });
      await recordTemplate({ tenantId, to: waId, orderId, event: 'follow_up', tpl, values: fieldValues({ order: order || { recipient_name: c.name, order_number: '-' }, company, lang: tpl.lang }), wamid: id });
    } catch (e) {
      await execute('UPDATE wa_contacts SET follow_up_at = NULL WHERE tenant_id = ? AND wa_id = ?', [tenantId, waId]);
      const why = e.code === 'NOT_APPROVED' ? 'Your Follow up message isn’t approved by Meta yet, so the customer can’t be reached after 24 hours. Check Settings › WhatsApp messages.' : explainMetaError(e);
      throw Object.assign(new Error(why), { status: e.code === 'NOT_APPROVED' ? 409 : 502, code: e.code === 'NOT_APPROVED' ? 'FOLLOW_UP_NOT_APPROVED' : 'META' });
    }
  }
  await insertMessage({ tenantId, waId, direction: 'out', orderId, kind: 'text', body, status: 'waiting', userId });
  await execute('UPDATE wa_contacts SET needs_reply = 0, needs_reply_since = NULL, answered_by = ?, unread = 0, last_text = ?, last_dir = ? WHERE tenant_id = ? AND wa_id = ?',
    [userId || null, body.slice(0, 300), 'out', tenantId, waId]);
  await emit(tenantId, waId, 'out');
  return { sent: false, waiting: true, follow_up_sent: !!claim?.affectedRows };
}

/** A location the customer shared becomes the order's delivery pin (the team's choice); the zone follows the pin */
export async function useLocation(tenantId, messageId, orderId, userId) {
  const [m] = await query("SELECT id, wa_id, payload, kind FROM wa_messages WHERE id = ? AND tenant_id = ? AND direction = 'in'", [messageId, tenantId]);
  if (!m || m.kind !== 'location') throw Object.assign(new Error('That message isn’t a shared location.'), { status: 404, code: 'NOT_LOCATION' });
  const p = parse(m.payload, {});
  const lat = Number(p.lat); const lng = Number(p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw Object.assign(new Error('The location has no usable pin.'), { status: 400, code: 'BAD_PIN' });
  const [o] = await query('SELECT id, status, zone_id, recipient_phone FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
  if (!o) throw Object.assign(new Error('Order not found.'), { status: 404, code: 'NOT_FOUND' });
  if (OPEN.includes(o.status)) throw Object.assign(new Error('This order is closed; its pin can’t change.'), { status: 409, code: 'CLOSED' });
  const zone = await detectZone(tenantId, lat, lng).catch(() => null);
  await execute('UPDATE orders SET recipient_lat = ?, recipient_lng = ?, zone_id = COALESCE(?, zone_id) WHERE id = ? AND tenant_id = ?', [lat, lng, zone, orderId, tenantId]);
  const { logAudit } = await import('./audit.js');
  await logAudit({ tenantId, userId, action: 'order.pin_from_whatsapp', entityType: 'order', entityId: orderId, oldValue: { zone_id: o.zone_id }, newValue: { lat, lng, zone_id: zone || o.zone_id, message_id: m.id } });
  try { getIO()?.to(`tenant:${tenantId}`).emit('order:updated', { order_id: orderId }); } catch { /* no socket */ }
  return { order_id: orderId, lat, lng, zone_changed: !!zone && zone !== o.zone_id, zone_id: zone || o.zone_id };
}

/** A photo, voice note or file the customer sent, fetched from Meta with the company's token */
export async function mediaFor(tenantId, messageId) {
  const [m] = await query('SELECT payload FROM wa_messages WHERE id = ? AND tenant_id = ?', [messageId, tenantId]);
  const p = parse(m?.payload, {});
  if (!p.media_id) return null;
  const cfg = await getConfig(tenantId);
  if (!cfg?.token) return null;
  const meta = await graphGetFor(cfg)(`/${encodeURIComponent(p.media_id)}`);
  if (!meta.url) return null;
  // Up to 25 MB through Traseallo (WhatsApp files can be 100 MB); streamed, never held in memory
  if (Number(meta.file_size || 0) > MEDIA_MAX) return { tooBig: true };
  const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(60000) });
  if (!res.ok || !res.body) return null;
  if (Number(res.headers.get('content-length') || 0) > MEDIA_MAX) return { tooBig: true };
  return { type: meta.mime_type || p.mime || 'application/octet-stream', body: res.body };
}

export const _test = { windowOf, readInbound, config };
