/**
 * whatsapp.js — order updates from the tenant's own WhatsApp Business number
 * (Meta WhatsApp Cloud API), sent automatically on order status changes.
 *
 * The tenant connects their own Meta account in Settings › WhatsApp by pasting
 * three values from their Meta app: phone number ID, WhatsApp Business Account
 * (WABA) ID and a permanent (System User) access token, plus a 6-digit PIN when the
 * number still needs registering for the API (Meta's dashboard can't do that). We
 * check them against Meta, store the token encrypted (lib/secrets.js), create our message
 * templates in their account (Meta approves them, usually within minutes), and
 * from then on send template messages from their number. Meta bills the tenant
 * directly. A number connected this way is API-only; keeping it in the WhatsApp
 * Business app at the same time needs Meta's Embedded Signup (Tech Provider).
 *
 * Config lives in the tenant's settings row `whatsapp` (JSON). GET /api/settings
 * never returns it; GET /api/whatsapp/status returns it without the token.
 *
 * Tenants may brand our templates in WhatsApp Manager (a logo header, a footer, call or
 * website buttons). An image header must then come with every message (the image in
 * WhatsApp Manager is only a sample for Meta's review), so we read each template's
 * layout, keep a copy of its header image and send whatever the layout needs.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { query, execute } from './database.js';
import { config } from '../config.js';
import { encryptSecret, decryptSecret } from './secrets.js';
import {
  compileTemplate, readyContentFor, syncVersions, listVersions, pickTemplate, languageOrder, fieldValues, paramsFor,
  quickReplies, ensureWhatsAppSchema, whatsappSchemaReady, contactLanguage, numberFields,
} from './whatsapp-messages.js';
import { MESSAGE_EVENTS } from './whatsapp-texts.js';
import { isLang } from './whatsapp-langs.js';

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v25.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const SETTINGS_KEY = 'whatsapp';

/* ── Templates ─────────────────────────────────────────────── */
// Order status → our template. Body params: {{1}} recipient, {{2}} order number,
// {{3}} company. The "Track your order" button appends the tracking token.
export const STATUS_TEMPLATE = {
  pending: 'order_received',
  in_transit: 'on_the_way',
  out_for_delivery: 'on_the_way', // sent once per order: at In transit or Out for delivery, whichever comes first
  delivered: 'delivered',
  failed: 'not_delivered',
};
export const EVENTS = ['order_received', 'on_the_way', 'delivered', 'not_delivered'];
// Sent only from Orders › WhatsApp (bulk), never on a status change: {{4}} is the delivery day
export const BULK_ONLY = ['delivery_date'];
// Sent by the team from a chat, never on a status change (release A): the reply that waits for a tap
export const SYSTEM_ONLY = ['follow_up'];
export const TEMPLATE_EVENTS = [...EVENTS, ...BULK_ONLY, ...SYSTEM_ONLY];
export const BULK_MESSAGES = ['delivery_date', 'order_received', 'on_the_way', 'not_delivered'];
const bodyVars = (event) => (event === 'delivery_date' ? 4 : 3);
export const LANGUAGES = ['en', 'ar'];
const PREFIX = 'traseallo_';

const TEXT = {
  order_received: {
    en: 'Hello {{1}}, your order {{2}} from {{3}} has been received. We will let you know when it is on its way.',
    ar: 'مرحبًا {{1}}، تم استلام طلبك {{2}} من {{3}}. سنُعلمك عندما يكون في الطريق إليك.',
  },
  on_the_way: {
    en: 'Hello {{1}}, your order {{2}} from {{3}} is on its way to you. Tap the button below to follow it live.',
    ar: 'مرحبًا {{1}}، طلبك {{2}} من {{3}} في الطريق إليك. اضغط الزر أدناه لمتابعته مباشرة.',
  },
  delivered: {
    en: 'Hello {{1}}, your order {{2}} from {{3}} has been delivered. Thank you!',
    ar: 'مرحبًا {{1}}، تم تسليم طلبك {{2}} من {{3}}. شكرًا لك!',
  },
  not_delivered: {
    en: 'Hello {{1}}, we could not deliver your order {{2}} from {{3}} today. We will contact you to arrange a new delivery time.',
    ar: 'مرحبًا {{1}}، لم نتمكن من تسليم طلبك {{2}} من {{3}} اليوم. سنتواصل معك لترتيب موعد توصيل جديد.',
  },
  delivery_date: {
    en: 'Hello {{1}}, your order {{2}} from {{3}} will be delivered on {{4}}. Tap the button below to follow it.',
    ar: 'مرحبًا {{1}}، سيتم توصيل طلبك {{2}} من {{3}} يوم {{4}}. اضغط الزر أدناه لمتابعته.',
  },
};
const BUTTON_TEXT = { en: 'Track your order', ar: 'تتبع طلبك' };
const WITH_BUTTON = ['order_received', 'on_the_way', 'not_delivered', 'delivery_date'];

function publicBase() {
  let base = config.frontendUrl || 'http://localhost:5173';
  if (process.env.NODE_ENV === 'production' && base.includes('localhost')) base = 'https://delivery.traseallo.com';
  return base.replace(/\/+$/, '');
}

export function trackingBase() {
  return `${publicBase()}/track/`;
}

/** Public link to a file under uploads/ (via /api/file, which nginx passes to the backend) */
function uploadsLink(rel) {
  return `${publicBase()}/api/file?path=${encodeURIComponent(rel)}`;
}

export function templateName(event) {
  return `${PREFIX}${event}`;
}

/**
 * The Graph API payload that creates version 1 of one of our templates in the tenant's account, from our
 * ready text (lib/whatsapp-texts.js, 12 languages and their country variants). English and Arabic are the
 * texts approved since Oct 2026, so the payload is the same as before release T.
 */
export function templatePayload(event, lang) {
  const content = readyContentFor(event, lang);
  if (content) return compileTemplate({ name: templateName(event), lang, content, trackingBase: trackingBase() }).payload;
  return legacyPayload(event, lang);
}

function legacyPayload(event, lang) {
  const components = [{
    type: 'BODY',
    text: TEXT[event][lang],
    example: { body_text: [[lang === 'ar' ? 'مريم' : 'Mariam', 'ORD-2026-04511', lang === 'ar' ? 'سويفت كورير' : 'Swift Courier',
      ...(event === 'delivery_date' ? [lang === 'ar' ? 'الثلاثاء 3 نوفمبر' : 'Tuesday 3 November'] : [])]] },
  }];
  if (WITH_BUTTON.includes(event)) {
    components.push({
      type: 'BUTTONS',
      buttons: [{ type: 'URL', text: BUTTON_TEXT[lang], url: `${trackingBase()}{{1}}`, example: [`${trackingBase()}TRS-1A2B3C4D`] }],
    });
  }
  return { name: templateName(event), language: lang, category: 'UTILITY', components };
}

/* ── Graph API ─────────────────────────────────────────────── */
export class MetaError extends Error {
  constructor(message, { status, code, subcode, details } = {}) {
    super(message);
    this.status = status; this.code = code; this.subcode = subcode; this.details = details;
  }
}

/** A GET with the company's token (lib/whatsapp-messages.js syncVersions) */
export const graphGetFor = (cfg) => (p) => graph(p, { token: cfg.token });

/** POST with the company's token (creating a template version) */
export const graphPostFor = (cfg) => (p, body) => graph(p, { token: cfg.token, method: 'POST', body });

/**
 * Uploads an image to Meta and returns the handle a template's image header needs as its sample
 * (Resumable Upload API on the company's own Meta app; the app id comes from the token).
 */
export async function uploadHeaderHandle(cfg, buf, type) {
  let appId = null;
  try { appId = (await graph(`/debug_token?input_token=${encodeURIComponent(cfg.token)}`, { token: cfg.token })).data?.app_id || null; } catch { /* try /app */ }
  if (!appId) { try { appId = (await graph('/app', { token: cfg.token })).id || null; } catch { /* none */ } }
  if (!appId) throw new MetaError('Meta didn’t say which app this token belongs to, so the logo couldn’t be sent. Choose None or Text for the top of the message.');
  const session = await graph(`/${encodeURIComponent(appId)}/uploads?file_name=logo.${type === 'image/png' ? 'png' : 'jpg'}&file_length=${buf.length}&file_type=${encodeURIComponent(type)}`, { token: cfg.token, method: 'POST' });
  if (!session.id) throw new MetaError('Meta didn’t start the logo upload. Try again.');
  let res;
  try {
    res = await fetch(`${GRAPH}/${session.id}`, {
      method: 'POST',
      headers: { Authorization: `OAuth ${cfg.token}`, file_offset: '0', 'Content-Type': type },
      body: buf,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    throw new MetaError(`Couldn't reach Meta (${e.name === 'TimeoutError' ? 'timed out' : e.message}). Try again.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.h) throw new MetaError(data.error?.message || 'Meta didn’t take the logo. Try again, or choose None or Text for the top of the message.');
  return data.h;
}

async function graph(path, { token, method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`${GRAPH}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new MetaError(`Couldn't reach Meta (${e.name === 'TimeoutError' ? 'timed out' : e.message}). Try again.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const err = data.error || {};
    // error_data.details says what exactly is wrong, e.g. "header: Format mismatch, expected IMAGE, received UNKNOWN"
    const details = err.error_data?.details || '';
    const base = err.error_user_msg || err.message || `Meta returned ${res.status}`;
    throw new MetaError(details && !base.includes(details) ? `${base} (${details})` : base, {
      status: res.status, code: err.code, subcode: err.error_subcode, details,
    });
  }
  return data;
}

/** Plain-language reason for the errors tenants hit when connecting */
export function explainMetaError(e) {
  // Two-step verification PIN / registration (POST /{phone-number-id}/register)
  if (e.code === 133005) return 'That PIN doesn\'t match the two-step verification PIN already set on this number. Enter that PIN, or change it in WhatsApp Manager › Account tools › Phone numbers › your number › Two-step verification.';
  if (e.code === 133006) return 'Meta needs this number verified again. In your Meta app open WhatsApp › API Setup, choose the number and verify it with the code Meta sends, then connect again.';
  if (e.code === 133008 || e.code === 133009) return 'Too many PIN attempts. Wait a few hours, then try again with the right PIN.';
  if (e.code === 133010) return 'This number isn\'t registered with the WhatsApp API yet. Enter a 6-digit PIN and connect again.';
  if (e.code === 133015) return 'Meta is still setting up this number. Wait a few minutes, then connect again.';
  if (e.code === 133016) return 'Meta allows 10 registration attempts per number every 72 hours, and this number has reached that. Try again in 3 days.';
  if (e.code === 190) return 'The access token is not valid or has expired. Create a permanent token for a System User in Meta Business Settings and paste it again.';
  if (e.code === 10 || e.code === 200) return 'The access token is missing permissions. Give the System User the app and your WhatsApp account with "whatsapp_business_messaging" and "whatsapp_business_management".';
  if (e.code === 100 && e.status === 400) return 'Meta didn\'t recognise one of the IDs. Copy the Phone number ID and WhatsApp Business Account ID again from your Meta app (WhatsApp › API Setup).';
  // Sending: the template in WhatsApp Manager expects something the message doesn't carry
  if (e.code === 132000 || e.code === 132012) return `The message doesn't fit this template as it is in your WhatsApp Manager${e.details ? ` (${e.details})` : ''}. Keep the numbered variables {{1}}, {{2}} and {{3}} in the text; a logo header, a footer and call or website buttons are fine.`;
  return e.message;
}

/* ── Config (tenant settings row) ──────────────────────────── */
async function readRow(tenantId) {
  const [row] = await query('SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, SETTINGS_KEY]);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

export async function saveConfig(tenantId, cfg) {
  const value = JSON.stringify(cfg);
  await execute(
    'INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, \'json\') ON DUPLICATE KEY UPDATE `value` = ?, `type` = \'json\'',
    [tenantId, SETTINGS_KEY, value, value]
  );
}

export async function deleteConfig(tenantId) {
  await execute('DELETE FROM settings WHERE tenant_id = ? AND `key` = ?', [tenantId, SETTINGS_KEY]);
}

/** Stored config with the token decrypted (server use only) */
export async function getConfig(tenantId) {
  const cfg = await readRow(tenantId);
  if (!cfg) return null;
  return { ...cfg, token: decryptSecret(cfg.token_enc) };
}

/** What the dashboard may see: never the token */
export function publicConfig(cfg) {
  if (!cfg) return { connected: false };
  const { token_enc, token, app_secret_enc, webhook, ...rest } = cfg; // eslint-disable-line no-unused-vars
  // Customer replies (release A): on or off, since when and the last error; never the App secret, key or verify token
  const wb = webhook ? { on: !!webhook.on, since: webhook.since || null, error: webhook.error || null } : { on: false };
  return { ...rest, connected: true, token_ok: !!token || !!decryptSecret(token_enc), has_app_secret: !!app_secret_enc, webhook: wb };
}

/* ── Connect / templates / send ───────────────────────────── */
/** Checks the three values against Meta; returns the number's details */
export async function verifyCredentials({ phoneNumberId, wabaId, token }) {
  const phone = await graph(`/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name,quality_rating,name_status,code_verification_status,platform_type,status`, { token });
  const list = await graph(`/${encodeURIComponent(wabaId)}/phone_numbers?fields=id&limit=100`, { token });
  if (!(list.data || []).some((p) => String(p.id) === String(phoneNumberId))) {
    throw new MetaError('This phone number isn\'t in that WhatsApp Business Account. Check both IDs on the same WhatsApp › API Setup page.');
  }
  return {
    display_phone: phone.display_phone_number || '',
    verified_name: phone.verified_name || '',
    quality_rating: phone.quality_rating || null,
    name_status: phone.name_status || null,
    // Adding a number in Meta's dashboard doesn't register it for the API; that is only
    // possible through the API (registerNumber). Registered numbers report CLOUD_API.
    registered: phone.platform_type === 'CLOUD_API' || (!phone.platform_type && phone.status === 'CONNECTED'),
  };
}

/**
 * Registers the number for the Cloud API. `pin` is the number's 6-digit two-step
 * verification PIN: it becomes the PIN when none is set, and must match when one is.
 * Meta allows 10 attempts per number in 72 hours, so call it only when needed.
 */
export async function registerNumber({ phoneNumberId, token, pin }) {
  return graph(`/${encodeURIComponent(phoneNumberId)}/register`, {
    token,
    method: 'POST',
    body: { messaging_product: 'whatsapp', pin: String(pin) },
  });
}

/* ── Template layout (as the tenant may have changed it in WhatsApp Manager) ── */
const MEDIA_HEADERS = ['IMAGE', 'VIDEO', 'DOCUMENT'];

/**
 * What a send must carry for this template: { header, url_button, body_vars, problem }.
 * header: null | 'TEXT' (a {{1}} in the header text, filled with the company name) | 'IMAGE' |
 * 'VIDEO' | 'DOCUMENT'; url_button: index of the website button whose link ends in {{1}};
 * problem: why we can't fill it (we then don't send, and Settings shows the reason).
 */
export function templateShape(t, maxVars = null) {
  const comps = t.components || [];
  const header = comps.find((c) => c.type === 'HEADER');
  const body = comps.find((c) => c.type === 'BODY');
  const buttons = comps.find((c) => c.type === 'BUTTONS')?.buttons || [];
  // Versions written in the Messages editor (release T) carry their own number of fields
  const max = maxVars || (t.name === templateName('delivery_date') ? 4 : 3);
  const shape = { header: null, url_button: null, body_vars: max };
  const problems = [];

  const vars = (body?.text || '').match(/{{\s*[^}]*}}/g) || [];
  const numbers = [...new Set(vars.map((v) => v.replace(/[{}\s]/g, '')))];
  if (t.parameter_format === 'NAMED' || numbers.some((n) => !/^\d+$/.test(n))) {
    problems.push('the message text uses named variables; Traseallo fills numbered ones ({{1}} customer, {{2}} order number, {{3}} company)');
  } else if (numbers.length > max || numbers.some((n) => Number(n) < 1 || Number(n) > numbers.length)) {
    problems.push(max === 3 ? 'the message text has variables other than {{1}}, {{2}} and {{3}}' : `the message text has variables other than {{1}} to {{${max}}}`);
  } else {
    shape.body_vars = numbers.length;
  }

  if (header) {
    if (MEDIA_HEADERS.includes(header.format)) {
      shape.header = header.format;
      shape.header_sample = header.example?.header_handle?.[0] || null;
    } else if (header.format === 'TEXT' && /{{\s*1\s*}}/.test(header.text || '')) {
      shape.header = 'TEXT';
    } else if (header.format === 'LOCATION') {
      problems.push('it has a location header, which Traseallo can\'t fill');
    }
  }

  buttons.forEach((b, i) => {
    if (b.type !== 'URL' || !/{{\s*1\s*}}/.test(b.url || '')) return;
    if (shape.url_button === null) shape.url_button = i;
    else problems.push('it has more than one website button with a {{1}} link');
  });
  // Quick reply buttons at their real place (release A ties a tap to its order with a payload on these only)
  shape.quick = buttons.map((b, i) => (b.type === 'QUICK_REPLY' ? { index: i, text: b.text } : null)).filter(Boolean);

  shape.problem = problems.length ? `Traseallo can't send this template: ${problems.join('; ')}.` : null;
  return shape;
}

/* Header media: Meta needs the file with every message. We keep a copy of the template's own
   sample (its link from Meta expires) under uploads/whatsapp/<waba id>/ and send a link to it. */
const UPLOADS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../uploads');
const MEDIA_EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'application/pdf': 'pdf' };
const MEDIA_MAX = 16 * 1024 * 1024;

const withoutQuery = (url) => String(url || '').split('?')[0];

/**
 * For syncVersions: keeps a copy of a media header's sample (as fetchTemplateStatuses does for version 1)
 * and returns the shape with header_file. key: 'on_the_way:en:2'.
 */
export function keepHeaderFor(cfg) {
  return async (key, shape, sample, prev) => {
    if (!MEDIA_HEADERS.includes(shape.header)) return shape;
    const out = { ...shape };
    // A version saved with the company logo keeps that file (its sample may not be a link we can fetch)
    if (!/^https?:\/\//.test(String(sample || ''))) {
      if (prev?.header_file && fs.existsSync(path.join(UPLOADS_DIR, prev.header_file))) out.header_file = prev.header_file;
      return out;
    }
    const kept = prev?.header_src === withoutQuery(sample) && prev.header_file && fs.existsSync(path.join(UPLOADS_DIR, prev.header_file));
    try {
      // 'v_' keeps these files apart from version 1's copies, whose clean up removes files starting with 'on_the_way_en_'
      out.header_file = kept ? prev.header_file : await saveHeaderSample(cfg.waba_id, `v_${key.replace(/:/g, '_')}`, sample);
      out.header_src = withoutQuery(sample);
    } catch (e) {
      console.error(`[WhatsApp] header sample for ${key}:`, e.message);
      const [ev, lang, v] = key.split(':');
      const legacy = v === '1' ? cfg.templates?.[`${ev}:${lang}`]?.shape?.header_file : null;
      const keep = [prev?.header_file, legacy].find((f) => f && fs.existsSync(path.join(UPLOADS_DIR, f)));
      if (keep) out.header_file = keep;
    }
    return out;
  };
}

async function saveHeaderSample(wabaId, key, url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Meta returned ${res.status} for the header sample`);
  const ext = MEDIA_EXT[(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()];
  if (!ext) throw new Error(`unsupported header file type ${res.headers.get('content-type')}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MEDIA_MAX) throw new Error('header file is empty or too large');
  const folder = path.join('whatsapp', String(wabaId).replace(/\D/g, ''));
  const prefix = `${key.replace(':', '_')}_`;
  const name = `${prefix}${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12)}.${ext}`;
  const dir = path.join(UPLOADS_DIR, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), buf);
  // Only this key's own older copies (prefix + 12 hex): on_the_way_en_ must not take on_the_way_en_GB_'s file
  const own = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[0-9a-f]{12}\\.[a-z0-9]+$`);
  for (const f of fs.readdirSync(dir)) if (own.test(f) && f !== name) fs.rmSync(path.join(dir, f), { force: true });
  return path.join(folder, name).split(path.sep).join('/');
}

/** The company logo sent as a version's image header, kept like a sample so every send carries it (release T) */
export function saveHeaderBytes(wabaId, key, buf, type) {
  const ext = MEDIA_EXT[type];
  if (!ext) throw new Error(`unsupported header file type ${type}`);
  const folder = path.join('whatsapp', String(wabaId).replace(/\D/g, ''));
  const name = `v_${key.replace(/:/g, '_')}_${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12)}.${ext}`;
  const dir = path.join(UPLOADS_DIR, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), buf);
  return path.join(folder, name).split(path.sep).join('/');
}

/** Current state of our templates in the tenant's account: { 'on_the_way:en': { status, reason, shape }, … } */
export async function fetchTemplateStatuses(cfg) {
  // Every page: with versions in many languages an account passes 200 templates
  const list = [];
  const base = `/${encodeURIComponent(cfg.waba_id)}/message_templates?fields=name,language,status,rejected_reason,parameter_format,components&limit=200`;
  let next = base;
  for (let page = 0; page < 20; page++) {
    const data = await graph(next, { token: cfg.token });
    list.push(...(data.data || []));
    const after = data.paging?.cursors?.after;
    if (!data.paging?.next || !after) break;
    next = `${base}&after=${encodeURIComponent(after)}`;
  }
  const out = {};
  for (const t of list) {
    // Version 1 only (traseallo_<event>); later versions live in wa_message_versions (lib/whatsapp-messages.js)
    if (!t.name?.startsWith(PREFIX) || /_v\d+$/.test(t.name)) continue;
    const key = `${t.name.slice(PREFIX.length)}:${t.language}`;
    const { header_sample: sample, problem, ...shape } = templateShape(t);
    if (MEDIA_HEADERS.includes(shape.header) && sample) {
      const prev = cfg.templates?.[key]?.shape;
      const kept = prev?.header_src === withoutQuery(sample) && prev.header_file && fs.existsSync(path.join(UPLOADS_DIR, prev.header_file));
      try {
        shape.header_file = kept ? prev.header_file : await saveHeaderSample(cfg.waba_id, key, sample);
        shape.header_src = withoutQuery(sample);
      } catch (e) {
        console.error(`[WhatsApp] header sample for ${t.name} (${t.language}):`, e.message);
        if (prev?.header_file && fs.existsSync(path.join(UPLOADS_DIR, prev.header_file))) shape.header_file = prev.header_file;
      }
    }
    out[key] = { status: t.status, reason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null, shape, problem };
  }
  return out;
}

/** Creates any of our templates the account doesn't have yet (for the chosen languages) */
export async function ensureTemplates(cfg) {
  const have = await fetchTemplateStatuses(cfg);
  const errors = [];
  for (const lang of cfg.languages || ['en']) {
    for (const event of TEMPLATE_EVENTS) {
      // A language without our ready text is written by the company in Settings › Messages (release T)
      if (have[`${event}:${lang}`] || !readyContentFor(event, lang)) continue;
      try {
        await graph(`/${encodeURIComponent(cfg.waba_id)}/message_templates`, { token: cfg.token, method: 'POST', body: templatePayload(event, lang) });
      } catch (e) {
        errors.push(`${templateName(event)} (${lang}): ${e.message}`);
      }
    }
  }
  return { templates: await fetchTemplateStatuses(cfg), errors };
}

/**
 * E.164 digits for the recipient. Numbers already in international form
 * (+ or 00) are used as they are; local numbers get the company's country code.
 */
export function toWhatsAppNumber(raw, countryDial = '971') {
  let p = String(raw || '').replace(/[\s\-().]/g, '');
  if (!p) return null;
  if (p.startsWith('+')) p = p.slice(1);
  else if (p.startsWith('00')) p = p.slice(2);
  else if (countryDial) p = countryDial + p.replace(/^0+/, '');
  else return null;
  return /^\d{8,15}$/.test(p) ? p : null;
}

/** Logo from Settings › General, used when an image header has no saved file (WhatsApp takes JPG or PNG only) */
function logoLink(raw) {
  const url = String(raw || '').trim();
  if (!/\.(png|jpe?g)(\?|$)/i.test(url)) return null;
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/uploads/')) return uploadsLink(url.slice('/uploads/'.length));
  return null;
}

/**
 * The message components for a template's layout (templateShape). Configs saved before we
 * read layouts have none, and get our own layout: body {{1}}–{{3}}, Track button first.
 * quick / payload (release A): the quick reply buttons [{ index, kind }] of a version written in the
 * Messages editor get the payload `<payload>:<kind>`, so a tap comes back tied to its order.
 */
export function buildComponents({ shape, event, params, trackingToken, company = {}, quick = [], payload = null }) {
  const components = [];
  if (shape?.header === 'TEXT') {
    components.push({ type: 'header', parameters: [{ type: 'text', text: String(company.name || '-').slice(0, 60) }] });
  } else if (MEDIA_HEADERS.includes(shape?.header)) {
    const kind = shape.header.toLowerCase();
    const link = shape.header_file ? uploadsLink(shape.header_file) : kind === 'image' ? logoLink(company.logo) : null;
    if (!link) {
      throw new Error(`${templateName(event)} has ${kind === 'image' ? 'an image' : `a ${kind}`} header in WhatsApp Manager and Traseallo couldn't get its file. Click "Check approval" in Settings › WhatsApp${kind === 'image' ? ', or add a JPG or PNG logo in Settings › General' : ''}, then try again.`);
    }
    components.push({ type: 'header', parameters: [{ type: kind, [kind]: kind === 'document' ? { link, filename: `${templateName(event)}.pdf` } : { link } }] });
  }
  const vars = shape ? shape.body_vars : bodyVars(event);
  if (vars > 0) {
    components.push({ type: 'body', parameters: params.slice(0, vars).map((text) => ({ type: 'text', text: String(text || '-').slice(0, 1000) })) });
  }
  const button = shape ? shape.url_button : WITH_BUTTON.includes(event) ? 0 : null;
  if (button !== null && button !== undefined) {
    components.push({ type: 'button', sub_type: 'url', index: String(button), parameters: [{ type: 'text', text: trackingToken || '' }] });
  }
  if (payload) {
    for (const q of quick) components.push({ type: 'button', sub_type: 'quick_reply', index: String(q.index), parameters: [{ type: 'payload', payload: `${payload}:${q.kind}`.slice(0, 256) }] });
  }
  return components;
}

/**
 * Sends one template. tpl (pickTemplate): the version to send with its name, language and layout. Without
 * tpl (older callers) it is version 1 in `lang`, laid out as cfg.templates says.
 */
export async function sendTemplate(cfg, { to, event, lang, params, trackingToken, company, tpl = null, payload = null }) {
  const name = tpl?.name || templateName(event);
  const code = tpl?.lang || lang;
  const shape = tpl ? tpl.shape : cfg.templates?.[`${event}:${lang}`]?.shape;
  const quick = quickReplies(tpl?.content || null, shape);
  const components = buildComponents({ shape, event, params, trackingToken, company, quick, payload });
  const data = await graph(`/${encodeURIComponent(cfg.phone_number_id)}/messages`, {
    token: cfg.token,
    method: 'POST',
    body: { messaging_product: 'whatsapp', to, type: 'template', template: { name, language: { code }, components } },
  });
  return data.messages?.[0]?.id || null;
}

async function saveTemplates(tenantId, templates) {
  const row = await readRow(tenantId);
  if (row) await saveConfig(tenantId, { ...row, templates, templates_checked_at: new Date().toISOString() });
}

/** This company's versions of one message (none until its templates were read once, see syncVersions) */
async function versionsFor(tenantId, event) {
  if (!whatsappSchemaReady() || !tenantId) return [];
  try { return await listVersions(tenantId, { event }); } catch { return []; }
}

/** Reads the templates from Meta again: version 1's map in the config, and every version's row */
export async function refreshTemplates(cfg, tenantId) {
  const templates = await fetchTemplateStatuses(cfg);
  cfg.templates = templates;
  if (tenantId) {
    await saveTemplates(tenantId, templates);
    if (await ensureWhatsAppSchema()) {
      await syncVersions({ tenantId, cfg, graphGet: graphGetFor(cfg), shapeOf: templateShape, keepHeader: keepHeaderFor(cfg) });
    }
  }
  return templates;
}

/** Why nothing can be sent for this message (for the log and the bulk answer) */
function notReadyReason(cfg, versions, event, langs) {
  for (const l of langs) {
    const v = versions.filter((x) => x.event === event && x.lang === l && x.status === 'APPROVED').find((x) => x.shape?.problem);
    if (v) return v.shape.problem;
    const info = cfg.templates?.[`${event}:${l}`];
    if (info?.status === 'APPROVED' && info.problem) return info.problem;
  }
  return `Template ${templateName(event)} (${langs[0] || 'en'}) is not approved by Meta yet`;
}

/**
 * Sends a message in the best language this customer can get (langs, best first). When Meta says the
 * message doesn't fit the template (the tenant changed it in WhatsApp Manager since we last read it, or a
 * version went away), reads the templates again and retries once. Returns { id, tpl }.
 */
export async function sendEvent({ cfg, tenantId, event, langs, to, values, trackingToken, company, payload = null }) {
  let versions = await versionsFor(tenantId, event);
  let tpl = pickTemplate({ event, langs, versions, legacy: cfg.templates });
  if (!tpl) throw Object.assign(new Error(notReadyReason(cfg, versions, event, langs)), { code: 'NOT_APPROVED' });
  // values: the field values, or a function of the language (dates are written in the message's language)
  const valuesIn = (l) => (typeof values === 'function' ? values(l) : values);
  const send = (t) => sendTemplate(cfg, { to, event, params: paramsFor(t.var_map, valuesIn(t.lang)), trackingToken, company, tpl: t, payload });
  try {
    return { id: await send(tpl), tpl };
  } catch (e) {
    if (!(e instanceof MetaError) || ![132000, 132001, 132012].includes(e.code)) throw e;
    try { await refreshTemplates(cfg, tenantId); } catch { throw e; }
    versions = await versionsFor(tenantId, event);
    tpl = pickTemplate({ event, langs, versions, legacy: cfg.templates });
    if (!tpl) throw new Error(notReadyReason(cfg, versions, event, langs));
    return { id: await send(tpl), tpl };
  }
}

/**
 * Sends; when Meta says the message doesn't fit the template, reads the templates again and retries once.
 * (Kept for callers that send version 1 in a set language with ready params.)
 */
export async function sendFresh(cfg, tenantId, args) {
  try {
    return await sendTemplate(cfg, args);
  } catch (e) {
    if (!(e instanceof MetaError) || ![132000, 132012].includes(e.code)) throw e;
    let templates;
    try { templates = await refreshTemplates(cfg, tenantId); } catch { throw e; }
    const problem = templates[`${args.event}:${args.lang}`]?.problem;
    if (problem) throw new Error(problem);
    return sendTemplate(cfg, args);
  }
}

/** Test message: our "on the way" message when approved (the company's current text), else Meta's built-in hello_world */
export async function sendTest(cfg, to, company, tenantId) {
  const langs = languageOrder({ cfg });
  const versions = await versionsFor(tenantId, 'on_the_way');
  const tpl = pickTemplate({ event: 'on_the_way', langs, versions, legacy: cfg.templates });
  if (tpl) {
    const values = (l) => fieldValues({ order: { recipient_name: 'Test', order_number: 'ORD-TEST', merchant: company.name }, company, lang: l });
    const { id, tpl: sent } = await sendEvent({ cfg, tenantId, event: 'on_the_way', langs: [tpl.lang, ...langs], to, values, trackingToken: 'TRS-TEST', company });
    return { id, template: sent.name };
  }
  if (cfg.templates?.[`on_the_way:${langs[0]}`]?.status === 'APPROVED' && cfg.templates[`on_the_way:${langs[0]}`].problem) {
    throw new Error(cfg.templates[`on_the_way:${langs[0]}`].problem);
  }
  const data = await graph(`/${encodeURIComponent(cfg.phone_number_id)}/messages`, {
    token: cfg.token,
    method: 'POST',
    body: { messaging_product: 'whatsapp', to, type: 'template', template: { name: 'hello_world', language: { code: 'en_US' } } },
  });
  return { id: data.messages?.[0]?.id || null, template: 'hello_world' };
}

/* Country code for local numbers, by the company country saved in Settings › General
   (every country in that list, plus the short forms older accounts carry) */
const DIAL = {
  'united arab emirates': '971', uae: '971', ae: '971', 'saudi arabia': '966', ksa: '966', sa: '966', kuwait: '965', kw: '965',
  bahrain: '973', bh: '973', oman: '968', om: '968', qatar: '974', qa: '974', jordan: '962', jo: '962', egypt: '20', eg: '20',
  iraq: '964', lebanon: '961', syria: '963', yemen: '967', libya: '218', sudan: '249', tunisia: '216', algeria: '213',
  morocco: '212', mauritania: '222', somalia: '252', djibouti: '253', comoros: '269', palestine: '970',
  'united states': '1', usa: '1', us: '1', canada: '1', 'united kingdom': '44', uk: '44', gb: '44', ireland: '353',
  india: '91', pakistan: '92', bangladesh: '880', 'sri lanka': '94', nepal: '977', afghanistan: '93', philippines: '63',
  turkey: '90', germany: '49', france: '33', italy: '39', spain: '34', netherlands: '31', belgium: '32', portugal: '351',
  greece: '30', austria: '43', finland: '358', switzerland: '41', sweden: '46', norway: '47', denmark: '45', poland: '48',
  romania: '40', 'czech republic': '420', hungary: '36', ukraine: '380', georgia: '995', russia: '7',
  australia: '61', 'new zealand': '64', 'south africa': '27', nigeria: '234', kenya: '254', ghana: '233',
  brazil: '55', mexico: '52', colombia: '57', argentina: '54', chile: '56', peru: '51',
  singapore: '65', malaysia: '60', indonesia: '62', thailand: '66', vietnam: '84', china: '86', japan: '81',
  'south korea': '82', myanmar: '95', cambodia: '855', 'hong kong': '852', taiwan: '886',
};

export async function companyInfo(tenantId) {
  const [t] = await query('SELECT name, country, logo_url, currency, phone FROM tenants WHERE id = ?', [tenantId]);
  const country = String(t?.country || '').trim().toLowerCase();
  return { name: t?.name || '', logo: t?.logo_url || '', currency: t?.currency || '', phone: t?.phone || '', dial: country ? (DIAL[country] || null) : '971' };
}

async function log({ tenantId, phone, event, orderId, status, error, message }) {
  try {
    await execute(
      `INSERT INTO notifications (tenant_id, type, recipient_phone, template_key, message, order_id, status, error_message, sent_at)
       VALUES (?, 'whatsapp', ?, ?, ?, ?, ?, ?, ${status === 'sent' ? 'NOW()' : 'NULL'})`,
      [tenantId, phone || null, `whatsapp_${event}`, message || templateName(event), orderId || null, status, error || null]
    );
  } catch (e) {
    console.error('[WhatsApp] log failed:', e.message);
  }
}

/**
 * After a template went out (release A keeps it in the chat): functions registered here get
 * { tenantId, to, orderId, event, tpl, values, wamid }. They must never throw.
 */
const sentHooks = [];
export const onTemplateSent = (fn) => { sentHooks.push(fn); };
async function afterSent(info) {
  for (const fn of sentHooks) {
    try { await fn(info); } catch (e) { console.error('[WhatsApp] after send:', e.message); }
  }
}

/* One status change can reach us from two places (e.g. the driver app's package update and its
   order update), so the same message for the same order within 10 minutes is skipped. The
   backend runs as one process, so memory is enough. */
const RECENT = new Map();
const REPEAT_MS = 10 * 60 * 1000;
function claimSend(key) {
  const now = Date.now();
  for (const [k, at] of RECENT) if (now - at > REPEAT_MS) RECENT.delete(k);
  if (RECENT.has(key)) return false;
  RECENT.set(key, now);
  return true;
}

/** An order with what the message fields need: merchant and driver names, cash, day, language */
async function orderForMessage(tenantId, orderId) {
  const [o] = await query(
    `SELECT o.*, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant, d.full_name AS driver_name
     FROM orders o LEFT JOIN clients c ON c.id = o.client_id LEFT JOIN drivers d ON d.id = o.driver_id
     WHERE o.id = ? AND o.tenant_id = ?`,
    [orderId, tenantId]
  );
  return o || null;
}

/** The customer's languages, best first (D202): the order's, the one they last wrote in, the company's */
async function customerLangs(tenantId, cfg, order, to) {
  const orderLang = isLang(order?.recipient_language) ? order.recipient_language : null;
  const contactLang = to ? await contactLanguage(tenantId, to) : null;
  return languageOrder({ orderLang, contactLang, cfg });
}

/** Called on every order status change (lib/notify.js). Never throws. */
export async function notifyWhatsApp({ order, status, tenantId }) {
  try {
    const event = STATUS_TEMPLATE[status];
    if (!event || !order?.recipient_phone) return null;
    const cfg = await getConfig(tenantId);
    if (!cfg || !cfg.enabled || !cfg.token) return null;
    if (cfg.events && cfg.events[event] === false) return null;
    const company = await companyInfo(tenantId);
    const to = toWhatsAppNumber(order.recipient_phone, company.dial);
    if (!to) {
      await log({ tenantId, phone: order.recipient_phone, event, orderId: order.id, status: 'failed', error: 'Phone number needs a country code (for example +971…)' });
      return null;
    }
    const full = (order.id && await orderForMessage(tenantId, order.id).catch(() => null)) || order;
    const langs = await customerLangs(tenantId, cfg, full, to);
    const versions = await versionsFor(tenantId, event);
    if (!pickTemplate({ event, langs, versions, legacy: cfg.templates })) {
      await log({ tenantId, phone: to, event, orderId: order.id, status: 'failed', error: notReadyReason(cfg, versions, event, langs) });
      return null;
    }
    const key = `${tenantId}:${order.id}:${event}`;
    if (order.id && !claimSend(key)) return null;
    if (event === 'on_the_way' && order.id) {
      const [sent] = await query(
        "SELECT id FROM notifications WHERE tenant_id = ? AND order_id = ? AND type = 'whatsapp' AND template_key = 'whatsapp_on_the_way' AND status = 'sent' LIMIT 1",
        [tenantId, order.id]
      );
      if (sent) return null;
    }
    let res;
    try {
      res = await sendEvent({
        cfg, tenantId, event, langs, to, trackingToken: full.tracking_token || order.tracking_token, company,
        values: (l) => fieldValues({ order: full, company, lang: l }), payload: order.id ? `o:${order.id}` : null,
      });
    } catch (e) {
      RECENT.delete(key); // a later status change may try again
      throw e;
    }
    const values = fieldValues({ order: full, company, lang: res.tpl.lang });
    await log({ tenantId, phone: to, event, orderId: order.id, status: 'sent', message: `${res.tpl.name} (${res.tpl.lang}) ${res.id || ''}`.trim() });
    await afterSent({ tenantId, to, orderId: order.id || null, event, tpl: res.tpl, values, wamid: res.id });
    return res.id;
  } catch (e) {
    console.error('[WhatsApp] send failed:', e.message);
    await log({ tenantId, phone: order?.recipient_phone, event: STATUS_TEMPLATE[status], orderId: order?.id, status: 'failed', error: e.message });
    return null;
  }
}

/* ── Bulk (Orders › WhatsApp): one message to the recipients of the selected orders ── */

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const bulkError = (status, code, message) => Object.assign(new Error(message), { status, code });

/** "Tuesday 3 November" in the template's language */
export function dayText(day, lang) {
  const d = new Date(`${String(day).slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(day || '');
  try { return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-AE-u-nu-latn' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(d); }
  catch { return String(day).slice(0, 10); }
}

const lastEnsure = new Map(); // tenant → when we last asked Meta to create its missing templates

/** The words of a message for the bulk dialog: the version that sends in the company default, else our text */
function messageText(versions, key, lang) {
  const cur = pickTemplate({ event: key, langs: [lang], versions, legacy: null });
  // The dialog names {{1}} customer, {{2}} order, {{3}} merchant, {{4}} day; other fields are shown by name
  const BLANK = { customer_name: '{{1}}', order_number: '{{2}}', company_name: '{{3}}', merchant_name: '{{3}}', delivery_day: '{{4}}' };
  if (cur?.content?.body) return cur.content.body.replace(/\{([a-z_]+)\}/g, (all, f) => BLANK[f] || `[${f.replace(/_/g, ' ')}]`);
  return TEXT[key]?.[lang] || TEXT[key]?.en || '';
}

/**
 * What the bulk dialog needs: whether WhatsApp is connected and on, the language, and each message
 * with Meta's approval. Missing templates (the delivery date one, for companies connected before
 * it existed) are created at most once an hour. Each order then goes out in its customer's language.
 */
export async function bulkOptions(tenantId) {
  const cfg = await getConfig(tenantId);
  if (!cfg || !cfg.token) return { connected: false, enabled: false, messages: [] };
  const lang = cfg.default_language || (cfg.languages || ['en'])[0];
  let templates = cfg.templates || {};
  try {
    const missing = BULK_MESSAGES.some((e) => !templates[`${e}:${lang}`]);
    if (missing && Date.now() - (lastEnsure.get(tenantId) || 0) > 3600000) {
      lastEnsure.set(tenantId, Date.now());
      ({ templates } = await ensureTemplates(cfg));
      cfg.templates = templates;
      await refreshTemplates(cfg, tenantId);
    } else {
      templates = await refreshTemplates(cfg, tenantId);
    }
  } catch (e) {
    console.error('[WhatsApp] bulk options:', e.message);
  }
  const langs = languageOrder({ cfg });
  const out = [];
  for (const key of BULK_MESSAGES) {
    const versions = await versionsFor(tenantId, key);
    const tpl = pickTemplate({ event: key, langs, versions, legacy: cfg.templates });
    const t = templates[`${key}:${lang}`];
    const problem = tpl ? null : notReadyReason(cfg, versions, key, langs);
    out.push({
      key, status: tpl ? 'APPROVED' : (t?.status || 'MISSING'), approved: !!tpl,
      problem: tpl || /not approved by Meta yet$/.test(problem || '') ? null : problem,
      text: messageText(versions, key, tpl?.lang || lang),
    });
  }
  return { connected: true, enabled: !!cfg.enabled, language: lang, messages: out };
}

/**
 * Sends `message` to the recipient of each order (ids, at most 200): Meta approved templates only,
 * not the same message to the same order twice within 10 minutes, each in its customer's language.
 * date (YYYY-MM-DD) is the day for the delivery date message, else each order's delivery_date.
 * Returns { sent, skipped, results }.
 */
export async function sendBulk({ tenantId, ids, message, date = null }) {
  if (!BULK_MESSAGES.includes(message)) throw bulkError(400, 'BAD_MESSAGE', 'Unknown message');
  if (date != null && date !== '' && !DAY_RE.test(String(date))) throw bulkError(400, 'BAD_DATE', 'Choose a valid date');
  const cfg = await getConfig(tenantId);
  if (!cfg || !cfg.token) throw bulkError(409, 'NOT_CONNECTED', 'Connect your WhatsApp number in Settings › WhatsApp first');
  if (!cfg.enabled) throw bulkError(409, 'NOT_ENABLED', 'WhatsApp messages are switched off in Settings › WhatsApp');
  const allLangs = languageOrder({ cfg });
  let versions = await versionsFor(tenantId, message);
  if (!pickTemplate({ event: message, langs: allLangs, versions, legacy: cfg.templates })) {
    try { await refreshTemplates(cfg, tenantId); versions = await versionsFor(tenantId, message); } catch { /* keep what we have */ }
  }
  if (!pickTemplate({ event: message, langs: allLangs, versions, legacy: cfg.templates })) {
    const why = notReadyReason(cfg, versions, message, allLangs);
    if (/not approved by Meta yet$/.test(why)) throw bulkError(409, 'NOT_APPROVED', 'Meta has not approved this message for your number yet');
    throw bulkError(409, 'TEMPLATE_PROBLEM', why);
  }

  const company = await companyInfo(tenantId);
  const rows = ids.length ? await query(
    `SELECT o.*, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant, d.full_name AS driver_name
     FROM orders o LEFT JOIN clients c ON c.id = o.client_id LEFT JOIN drivers d ON d.id = o.driver_id
     WHERE o.tenant_id = ? AND o.id IN (${ids.map(() => '?').join(',')})`,
    [tenantId, ...ids]
  ) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const one = async (id) => {
    const o = byId.get(id);
    if (!o) return { id, order_number: null, ok: false, code: 'NOT_FOUND' };
    const base = { id, order_number: o.order_number };
    if (!o.recipient_phone) return { ...base, ok: false, code: 'NO_PHONE' };
    const to = toWhatsAppNumber(o.recipient_phone, company.dial);
    if (!to) return { ...base, ok: false, code: 'BAD_PHONE' };
    let day = null;
    if (message === 'delivery_date') {
      day = date || (o.delivery_date ? String(o.delivery_date).slice(0, 10) : null);
      if (!day) return { ...base, ok: false, code: 'NO_DATE' };
    }
    const key = `${tenantId}:${o.id}:${message}`;
    if (!claimSend(key)) return { ...base, ok: false, code: 'RECENT' };
    try {
      const langs = await customerLangs(tenantId, cfg, o, to);
      const { id: msgId, tpl } = await sendEvent({ cfg, tenantId, event: message, langs, to, values: (l) => fieldValues({ order: o, company, lang: l, day }), trackingToken: o.tracking_token, company, payload: `o:${o.id}` });
      const values = fieldValues({ order: o, company, lang: tpl.lang, day });
      await log({ tenantId, phone: to, event: message, orderId: o.id, status: 'sent', message: `${tpl.name} (${tpl.lang}) ${msgId || ''}`.trim() });
      await afterSent({ tenantId, to, orderId: o.id, event: message, tpl, values, wamid: msgId });
      return { ...base, ok: true };
    } catch (e) {
      RECENT.delete(key);
      const why = explainMetaError(e);
      await log({ tenantId, phone: to, event: message, orderId: o.id, status: 'failed', error: why });
      return { ...base, ok: false, code: 'SEND_FAILED', message: why };
    }
  };
  const results = [];
  for (let i = 0; i < ids.length; i += 4) results.push(...await Promise.all(ids.slice(i, i + 4).map(one)));
  const sent = results.filter((r) => r.ok).length;
  return { sent, skipped: results.length - sent, results };
}

/**
 * For the places that change an order's status without notifyOrderStatus: the driver app, the
 * package and stop roll-ups, and merchant-portal / API order creation. Loads the order, then
 * sends. Never throws, so callers don't await it.
 */
export async function notifyWhatsAppForOrder(orderId, status, tenantId) {
  try {
    if (!STATUS_TEMPLATE[status] || !orderId || !tenantId) return null;
    const cfg = await readRow(tenantId);
    if (!cfg?.enabled) return null;
    const [order] = await query(
      'SELECT id, order_number, tracking_token, recipient_name, recipient_phone FROM orders WHERE id = ? AND tenant_id = ?',
      [orderId, tenantId]
    );
    return order ? await notifyWhatsApp({ order, status, tenantId }) : null;
  } catch (e) {
    console.error(`[WhatsApp] order ${orderId} (${status}):`, e.message);
    return null;
  }
}

export { encryptSecret };
