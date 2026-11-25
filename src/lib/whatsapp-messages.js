/**
 * whatsapp-messages.js — each company's own WhatsApp messages, in any language, as versions (release T,
 * docs/ai-whatsapp-agent-2026-11/PLAN.md section 7, D202 to D205).
 *
 * A message (event) in a language is a Meta template. Version 1 is named traseallo_<event> (the name used
 * since Oct 2026), version N traseallo_<event>_v<N>. Saving never edits a template in place (Meta allows one
 * edit of an approved template a day and never a change of category): it creates the next version, and the
 * version that sends stays the highest approved one until Meta approves the new one (D203). A version Meta
 * filed as Marketing is not switched to while an earlier non marketing one exists (D205).
 *
 * Table wa_message_versions keeps every version with the company's text (content: header, body with
 * {field} tokens, footer, buttons), the order of its numbered variables (var_map) and its layout as Meta
 * holds it (shape, lib/whatsapp.js templateShape). Companies connected before release T have no rows until
 * their templates are read from Meta (syncVersions: Settings, the sync job, or a failed send); until then
 * sending works as before (lib/whatsapp.js legacy path).
 *
 * Which language a customer gets (D202): the order's language, else the language they last wrote to the
 * company in (release A, wa_contacts), else the company default, else English, else any approved one.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { query, execute } from './database.js';
import { FIELDS, sampleValue, readyContent, MESSAGE_EVENTS } from './whatsapp-texts.js';
import { isLang, readyBase, intlTag } from './whatsapp-langs.js';

const PREFIX = 'traseallo_';
let ready = false;
let ensuring = null;

/* ── Schema ────────────────────────────────────────────────── */
async function columnExists(table, column) {
  const rows = await query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
    [table, column]
  );
  return rows.length > 0;
}

/** Tables and columns of releases T and A. Safe to call again; never throws (returns false on failure). */
export async function ensureWhatsAppSchema() {
  if (ready) return true;
  if (ensuring) return ensuring;
  ensuring = (async () => {
    try {
      await execute(`CREATE TABLE IF NOT EXISTS wa_message_versions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        event VARCHAR(40) NOT NULL,
        lang VARCHAR(12) NOT NULL,
        version INT NOT NULL DEFAULT 1,
        name VARCHAR(120) NOT NULL,
        content MEDIUMTEXT NULL,
        var_map TEXT NULL,
        shape TEXT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
        category VARCHAR(20) NULL,
        reason VARCHAR(500) NULL,
        meta_id VARCHAR(40) NULL,
        source VARCHAR(12) NOT NULL DEFAULT 'company',
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        approved_at DATETIME NULL,
        UNIQUE KEY uq_wa_ver (tenant_id, event, lang, version),
        KEY idx_wa_ver_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      if (!(await columnExists('orders', 'recipient_language'))) {
        await execute('ALTER TABLE orders ADD COLUMN recipient_language VARCHAR(12) NULL');
      }
      ready = true;
      return true;
    } catch (e) {
      console.error('[WhatsApp] schema:', e.message);
      return false;
    } finally {
      ensuring = null;
    }
  })();
  return ensuring;
}
export const whatsappSchemaReady = () => ready;

/* ── Names ─────────────────────────────────────────────────── */
export const versionName = (event, v) => (v > 1 ? `${PREFIX}${event}_v${v}` : `${PREFIX}${event}`);

/** traseallo_on_the_way_v2 → { event: 'on_the_way', version: 2 }; not ours → null */
export function parseName(name) {
  const m = /^traseallo_([a-z_]+?)(?:_v(\d+))?$/.exec(String(name || ''));
  if (!m || !MESSAGE_EVENTS.includes(m[1])) return null;
  return { event: m[1], version: m[2] ? Number(m[2]) : 1 };
}

/** The variables of version 1 as lib/whatsapp.js always filled them (English and Arabic) */
export const defaultVarMap = (event) => (event === 'delivery_date'
  ? ['customer_name', 'order_number', 'merchant_name', 'delivery_day']
  : ['customer_name', 'order_number', 'company_name']);

/**
 * The field order of our ready text in a language: Hindi, Japanese, Turkish, Urdu and Chinese put the company before the
 * order number, so their {{2}} is not the order. English and Arabic are the default order. null without ready text.
 */
export function readyVarMap(event, lang) {
  const base = readyBase(lang);
  const r = base && readyContent(event, base);
  return r ? numberFields(r.body).var_map : null;
}

/**
 * The field order of a template read from Meta that has no row of ours (made before release T, by "Create missing
 * templates", or in WhatsApp Manager): version 1 in a language with ready text was made from that text; anything else
 * we can't know, so it doesn't send until the company sends it again from the editor.
 */
export function importVarMap(event, lang, version) {
  if (version === 1) return readyVarMap(event, lang) || null;
  return null;
}
const UNKNOWN_ORDER = 'Traseallo can’t tell which field goes where in this template. Open it in Settings › WhatsApp messages and send it to Meta again.';

/* ── Content: check and compile to Meta's template ─────────── */
const BUTTON_KINDS = ['track', 'link', 'call', 'talk', 'show_reply'];
const QUICK = ['talk', 'show_reply'];
const TOKEN = /\{([a-z_]+)\}/g;
const LINK = /(https?:\/\/|www\.)\S+/i;

/** A clean copy of what the editor sent; buttons in Meta's order (links, call, then quick replies) */
export function normalizeContent(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const htype = ['none', 'text', 'logo'].includes(c.header?.type) ? c.header.type : 'none';
  const buttons = (Array.isArray(c.buttons) ? c.buttons : [])
    .filter((b) => b && BUTTON_KINDS.includes(b.kind))
    .map((b) => ({ kind: b.kind, text: String(b.text || '').trim(), ...(b.kind === 'call' ? { phone: String(b.phone || '').replace(/[^\d+]/g, '').replace(/^00/, '+') } : {}), ...(b.kind === 'link' ? { url: String(b.url || '').trim() } : {}) }));
  const rank = (k) => (k === 'track' || k === 'link' ? 0 : k === 'call' ? 1 : 2);
  buttons.sort((a, b) => rank(a.kind) - rank(b.kind));
  return {
    header: { type: htype, text: htype === 'text' ? String(c.header?.text || '').trim() : '' },
    body: String(c.body || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    footer: String(c.footer || '').trim(),
    buttons,
  };
}

const p = (code, message, extra = {}) => ({ code, message, ...extra });

/** Problems that would make Meta refuse the text (or file it as Marketing), as { code, message } */
export function checkContent(content, { event } = {}) {
  const c = normalizeContent(content);
  const out = [];
  const body = c.body;
  if (!body) out.push(p('BODY_EMPTY', 'Write the message.'));
  if (body.length > 1024) out.push(p('BODY_TOO_LONG', 'The message can be up to 1,024 characters.', { max: 1024 }));
  if (/\{\{|\}\}/.test(body)) out.push(p('BRACES', 'Insert fields with the field buttons; double braces are not allowed.'));
  const tokens = [...body.matchAll(TOKEN)].map((m) => m[1]);
  const unknown = [...new Set(tokens.filter((t) => !FIELDS.includes(t)))];
  if (unknown.length) out.push(p('FIELD_UNKNOWN', `Unknown field: ${unknown.join(', ')}.`, { fields: unknown }));
  if (/^\{[a-z_]+\}/.test(body)) out.push(p('FIELD_AT_START', 'The message can’t start with a field. Put a word before it.'));
  if (/\{[a-z_]+\}$/.test(body)) out.push(p('FIELD_AT_END', 'The message can’t end with a field. Put a word or a full stop after it.'));
  if (/\}\s*\{/.test(body)) out.push(p('FIELDS_TOGETHER', 'Two fields can’t sit next to each other. Put a word between them.'));
  if (body && !body.replace(TOKEN, '').replace(/[\s\p{P}]/gu, '')) out.push(p('ONLY_FIELDS', 'The message needs some words, not only fields.'));
  if (LINK.test(body) || LINK.test(c.footer)) out.push(p('LINK_IN_TEXT', 'No links in the text. Use the Track your order button for the tracking link.'));
  if (event === 'follow_up' && !c.buttons.some((b) => b.kind === 'show_reply')) out.push(p('NEEDS_SHOW_REPLY', 'This message needs its Show reply button: the waiting reply is sent when the customer taps it.'));
  if (c.header.type === 'text') {
    if (!c.header.text) out.push(p('HEADER_EMPTY', 'Write the text for the top of the message, or choose None.'));
    if (c.header.text.length > 60) out.push(p('HEADER_TOO_LONG', 'The top line can be up to 60 characters.', { max: 60 }));
    if (/[{}]/.test(c.header.text)) out.push(p('HEADER_HAS_FIELD', 'The top line can’t have fields.'));
    if (/\n/.test(c.header.text)) out.push(p('HEADER_NEWLINE', 'The top line must be one line.'));
  }
  if (c.footer.length > 60) out.push(p('FOOTER_TOO_LONG', 'The small text can be up to 60 characters.', { max: 60 }));
  if (/[{}]/.test(c.footer)) out.push(p('FOOTER_HAS_FIELD', 'The small text can’t have fields.'));
  if (/\n/.test(c.footer)) out.push(p('FOOTER_NEWLINE', 'The small text must be one line.'));
  if (c.buttons.length > 3) out.push(p('BUTTON_TOO_MANY', 'Up to 3 buttons.', { max: 3 }));
  const texts = new Set();
  for (const b of c.buttons) {
    if (!b.text || b.text.length > 25) out.push(p('BUTTON_TEXT', 'Button text must be 1 to 25 characters.', { kind: b.kind, max: 25 }));
    if (/[{}]/.test(b.text)) out.push(p('BUTTON_HAS_FIELD', 'Button text can’t have fields.', { kind: b.kind }));
    if (texts.has(b.text.toLowerCase())) out.push(p('BUTTON_SAME', 'Two buttons have the same text.', { kind: b.kind }));
    texts.add(b.text.toLowerCase());
    if (b.kind === 'call' && !/^\+?\d{8,15}$/.test(b.phone)) out.push(p('CALL_PHONE', 'Add the phone number for the Call us button, with its country code.', { kind: b.kind }));
    if (b.kind === 'link' && !/^https:\/\/\S+$/.test(b.url)) out.push(p('LINK_URL', 'A website button needs a full https link.', { kind: b.kind }));
  }
  if (c.buttons.filter((b) => b.kind === 'track').length > 1) out.push(p('BUTTON_TOO_MANY', 'Only one Track your order button.'));
  // WhatsApp allows up to 2 website buttons and 1 phone button in a message
  if (c.buttons.filter((b) => b.kind === 'track' || b.kind === 'link').length > 2 || c.buttons.filter((b) => b.kind === 'call').length > 1) {
    out.push(p('BUTTON_KINDS', 'Up to 2 website buttons and 1 call button.'));
  }
  return out;
}

/** Fields in order of first use → Meta's {{1}} … {{n}}; returns { text, var_map } */
export function numberFields(body) {
  const order = [];
  const text = String(body || '').replace(TOKEN, (_, f) => {
    let i = order.indexOf(f);
    if (i === -1) { order.push(f); i = order.length - 1; }
    return `{{${i + 1}}}`;
  });
  return { text, var_map: order };
}

/**
 * The Graph API body that creates this version in the company's account. trackingBase: the link the
 * Track your order button opens (+ the order's tracking token). headerHandle: Meta's handle of the
 * uploaded logo (logo header only).
 */
export function compileTemplate({ name, lang, content, trackingBase, headerHandle = null }) {
  const c = normalizeContent(content);
  const { text, var_map } = numberFields(c.body);
  const components = [];
  if (c.header.type === 'text') components.push({ type: 'HEADER', format: 'TEXT', text: c.header.text });
  if (c.header.type === 'logo') components.push({ type: 'HEADER', format: 'IMAGE', example: { header_handle: [headerHandle] } });
  components.push({ type: 'BODY', text, ...(var_map.length ? { example: { body_text: [var_map.map((f) => sampleValue(f, lang))] } } : {}) });
  if (c.footer) components.push({ type: 'FOOTER', text: c.footer });
  if (c.buttons.length) {
    components.push({
      type: 'BUTTONS',
      buttons: c.buttons.map((b) => {
        if (b.kind === 'track') return { type: 'URL', text: b.text, url: `${trackingBase}{{1}}`, example: [`${trackingBase}TRS-1A2B3C4D`] };
        if (b.kind === 'link') return { type: 'URL', text: b.text, url: b.url };
        if (b.kind === 'call') return { type: 'PHONE_NUMBER', text: b.text, phone_number: b.phone.startsWith('+') ? b.phone : `+${b.phone}` };
        return { type: 'QUICK_REPLY', text: b.text };
      }),
    });
  }
  return { payload: { name, language: lang, category: 'UTILITY', components }, var_map, content: c };
}

/** A template as Meta holds it → the editor's content (for templates made before release T or in WhatsApp Manager) */
export function decompileTemplate(t, event, varMap = null) {
  const comps = t.components || [];
  const header = comps.find((x) => x.type === 'HEADER');
  const body = comps.find((x) => x.type === 'BODY');
  const footer = comps.find((x) => x.type === 'FOOTER');
  const btns = comps.find((x) => x.type === 'BUTTONS')?.buttons || [];
  const map = varMap || defaultVarMap(event);
  const toTokens = (s) => String(s || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (all, n) => (map[Number(n) - 1] ? `{${map[Number(n) - 1]}}` : all));
  return {
    header: header ? (header.format === 'TEXT' ? { type: 'text', text: toTokens(header.text).replace('{customer_name}', '{company_name}') } : { type: 'logo', text: '' }) : { type: 'none', text: '' },
    body: toTokens(body?.text),
    footer: footer?.text || '',
    // Buttons WhatsApp Manager allows that the editor doesn't (copy code, flows, voice call) are left out
    buttons: btns.map((b) => {
      if (b.type === 'URL') return /\{\{\s*1\s*\}\}/.test(b.url || '') ? { kind: 'track', text: b.text } : { kind: 'link', text: b.text, url: b.url };
      if (b.type === 'PHONE_NUMBER') return { kind: 'call', text: b.text, phone: b.phone_number || '' };
      if (b.type === 'QUICK_REPLY') return { kind: event === 'follow_up' ? 'show_reply' : 'talk', text: b.text };
      return null;
    }).filter(Boolean),
  };
}

/** Same words as our ready text? (then version 1 shows as "Traseallo text") */
export function isReadyText(event, lang, content) {
  const base = readyBase(lang);
  const r = base && readyContent(event, base);
  if (!r) return false;
  const a = normalizeContent(content);
  return a.body === r.body && a.header.type === 'none' && !a.footer
    && a.buttons.map((b) => b.kind).join() === r.buttons.map((b) => b.kind).join();
}

/* ── Versions in the table ─────────────────────────────────── */
const parseJson = (s, d = null) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
export function rowOut(r) {
  if (!r) return null;
  return {
    id: r.id, event: r.event, lang: r.lang, version: r.version, name: r.name, status: r.status, category: r.category, reason: r.reason,
    source: r.source, content: parseJson(r.content), var_map: parseJson(r.var_map, []), shape: parseJson(r.shape),
    created_at: r.created_at, approved_at: r.approved_at,
  };
}

export async function tenantHasVersions(tenantId) {
  if (!ready) return false;
  const [r] = await query('SELECT 1 AS x FROM wa_message_versions WHERE tenant_id = ? LIMIT 1', [tenantId]);
  return !!r;
}

export async function listVersions(tenantId, { event = null, lang = null } = {}) {
  if (!ready) return [];
  const where = ['tenant_id = ?']; const args = [tenantId];
  if (event) { where.push('event = ?'); args.push(event); }
  if (lang) { where.push('lang = ?'); args.push(lang); }
  return (await query(`SELECT * FROM wa_message_versions WHERE ${where.join(' AND ')} ORDER BY event, lang, version`, args)).map(rowOut);
}

/** The version that sends: the highest approved one, not one Meta filed as Marketing while another exists (D205) */
export function currentOf(versions) {
  const ok = versions.filter((v) => v.status === 'APPROVED');
  if (!ok.length) return null;
  const sorted = [...ok].sort((a, b) => b.version - a.version);
  return sorted.find((v) => v.category !== 'MARKETING') || sorted[0];
}
/** The newest version when it isn't the current one (waiting, refused, or filed as Marketing) */
export function latestOf(versions) {
  if (!versions.length) return null;
  const top = [...versions].sort((a, b) => b.version - a.version)[0];
  const cur = currentOf(versions);
  return cur && cur.version === top.version ? null : top;
}

/**
 * Reads the company's templates from Meta and brings the table up to date: statuses, categories, reasons
 * and layouts of our versions; templates made elsewhere (before release T, WhatsApp Manager) become rows.
 * graphGet(path) is lib/whatsapp.js's Graph call with the company's token; shapeOf(t, max) its templateShape.
 */
export async function syncVersions({ tenantId, cfg, graphGet, shapeOf, keepHeader }) {
  if (!(await ensureWhatsAppSchema())) return { synced: 0 };
  // Rows first, then Meta's list: a row saved while we read is never taken for one Meta doesn't have
  const startedAt = Date.now();
  const have = new Map((await listVersions(tenantId)).map((v) => [`${v.event}:${v.lang}:${v.version}`, v]));
  const all = [];
  let complete = false;
  let next = `/${encodeURIComponent(cfg.waba_id)}/message_templates?fields=id,name,language,status,category,rejected_reason,parameter_format,components&limit=200`;
  for (let page = 0; page < 20; page++) {
    const data = await graphGet(next);
    all.push(...(data.data || []));
    const after = data.paging?.cursors?.after;
    if (!data.paging?.next || !after) { complete = true; break; }
    next = `/${encodeURIComponent(cfg.waba_id)}/message_templates?fields=id,name,language,status,category,rejected_reason,parameter_format,components&limit=200&after=${encodeURIComponent(after)}`;
  }
  const seen = new Set();
  let synced = 0;
  for (const t of all) {
    const id = parseName(t.name);
    if (!id || !isLang(t.language)) continue;
    const key = `${id.event}:${t.language}:${id.version}`;
    seen.add(key);
    const row = have.get(key);
    const varMap = row?.var_map?.length ? row.var_map : importVarMap(id.event, t.language, id.version);
    const { problem: shapeProblem, header_sample: sample, ...shape } = shapeOf(t, varMap?.length || null);
    const problem = varMap ? shapeProblem : UNKNOWN_ORDER;
    const kept = keepHeader ? await keepHeader(key, shape, sample, row?.shape) : shape;
    const reason = t.rejected_reason && t.rejected_reason !== 'NONE' ? String(t.rejected_reason).slice(0, 500) : null;
    if (row) {
      const approvedNow = t.status === 'APPROVED' && row.status !== 'APPROVED';
      await execute(
        `UPDATE wa_message_versions SET status = ?, category = ?, reason = ?, meta_id = ?, shape = ?${approvedNow ? ', approved_at = NOW()' : ''} WHERE id = ?`,
        [t.status || 'PENDING', t.category || null, reason || (problem ? problem.slice(0, 500) : null), t.id || null, JSON.stringify({ ...kept, problem: problem || null }), row.id]
      );
    } else {
      const content = decompileTemplate(t, id.event, varMap);
      await execute(
        `INSERT IGNORE INTO wa_message_versions (tenant_id, event, lang, version, name, content, var_map, shape, status, category, reason, meta_id, source, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${t.status === 'APPROVED' ? 'NOW()' : 'NULL'})`,
        [tenantId, id.event, t.language, id.version, t.name, JSON.stringify(content), JSON.stringify(varMap || []),
          JSON.stringify({ ...kept, problem: problem || null }), t.status || 'PENDING', t.category || null,
          reason || (problem ? problem.slice(0, 500) : null), t.id || null, isReadyText(id.event, t.language, content) ? 'traseallo' : 'imported']
      );
    }
    synced++;
  }
  // A version Meta no longer has (deleted in WhatsApp Manager) never sends again; one still being created is left alone
  // (FAILED after 10 minutes). Only from a complete list.
  if (complete) {
    for (const [key, v] of have) {
      if (seen.has(key) || ['DELETED', 'FAILED'].includes(v.status)) continue;
      const made = v.created_at instanceof Date ? v.created_at.getTime() : Date.parse(`${String(v.created_at).replace(' ', 'T')}Z`);
      const age = startedAt - (Number.isFinite(made) ? made : startedAt);
      if (v.status === 'CREATING') {
        if (age > 10 * 60 * 1000) await execute("UPDATE wa_message_versions SET status = 'FAILED' WHERE id = ? AND status = 'CREATING'", [v.id]);
        continue;
      }
      await execute("UPDATE wa_message_versions SET status = 'DELETED' WHERE id = ? AND status <> 'CREATING'", [v.id]);
    }
  }
  return { synced };
}

export async function nextVersion(tenantId, event, lang) {
  const [r] = await query('SELECT MAX(version) AS v FROM wa_message_versions WHERE tenant_id = ? AND event = ? AND lang = ?', [tenantId, event, lang]);
  return (r?.v || 0) + 1;
}

/**
 * Reserves the next version's row before Meta hears of it (status CREATING, with its text and field order), so a sync
 * that sees the new template while we wait can't take it for one without a field order. The unique key settles two
 * saves of the same number.
 */
export async function reserveVersion({ tenantId, event, lang, version, name, content, var_map, shape, source, userId }) {
  await execute(
    `INSERT INTO wa_message_versions (tenant_id, event, lang, version, name, content, var_map, shape, status, category, source, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CREATING', 'UTILITY', ?, ?)`,
    [tenantId, event, lang, version, name, JSON.stringify(content), JSON.stringify(var_map), JSON.stringify(shape || null), source, userId || null]
  );
  const [row] = await query('SELECT * FROM wa_message_versions WHERE tenant_id = ? AND event = ? AND lang = ? AND version = ?', [tenantId, event, lang, version]);
  return rowOut(row);
}

/** Meta's answer to the reserved row: its id, status and category (a sync may have filled them already) */
export async function finishVersion(id, { status, category, metaId }) {
  await execute(
    `UPDATE wa_message_versions SET status = IF(status = 'CREATING', ?, status), category = COALESCE(category, ?), meta_id = COALESCE(meta_id, ?),
       approved_at = IF(? = 'APPROVED' AND approved_at IS NULL, NOW(), approved_at) WHERE id = ?`,
    [status || 'PENDING', category || null, metaId || null, status || 'PENDING', id]
  );
  const [row] = await query('SELECT * FROM wa_message_versions WHERE id = ?', [id]);
  return rowOut(row);
}

/** Meta refused the new version: its row goes, so the number is used again */
export async function dropVersion(id) {
  await execute("DELETE FROM wa_message_versions WHERE id = ? AND status = 'CREATING'", [id]);
}

/* ── Choosing what a customer gets ─────────────────────────── */
/** Languages to try, best first (D202). contactLang: the language they last wrote in (release A). */
export function languageOrder({ orderLang, contactLang, merchantLang, cfg }) {
  // Only the languages the company uses (a removed language is not sent any more); English last, if the company uses it
  const allowed = new Set([cfg?.default_language, ...(cfg?.languages || [])].filter((l) => isLang(l)));
  const out = [];
  for (const l of [orderLang, contactLang, merchantLang, cfg?.default_language, ...(cfg?.languages || []), 'en']) {
    if (l && isLang(l) && !out.includes(l) && (!allowed.size || allowed.has(l))) out.push(l);
  }
  return out.length ? out : ['en'];
}

/**
 * The template to send for an event: { name, lang, var_map, shape, content, version } or null.
 * versions: this company's rows for the event (listVersions); legacy: lib/whatsapp.js cfg.templates for
 * companies without rows yet.
 */
export function pickTemplate({ event, langs, versions, legacy }) {
  if (versions && versions.length) {
    for (const lang of langs) {
      // A row without its layout or field order never sends (the sync fills the layout; the order comes with the row):
      // the version before it does
      const usable = versions.filter((v) => v.event === event && v.lang === lang && v.shape && !v.shape.problem && v.var_map?.length);
      const cur = currentOf(usable);
      if (cur) return { name: cur.name, lang, var_map: cur.var_map, shape: cur.shape, content: cur.content, version: cur.version };
    }
    return null;
  }
  for (const lang of langs) {
    const info = legacy?.[`${event}:${lang}`];
    const varMap = readyVarMap(event, lang) || (['en', 'ar'].includes(lang) ? defaultVarMap(event) : null);
    if (info?.status === 'APPROVED' && !info.problem && varMap) return { name: `${PREFIX}${event}`, lang, var_map: varMap, shape: info.shape, content: null, version: 1 };
  }
  return null;
}

/** Meta refuses parameters with new lines, tabs or more than 4 spaces in a row */
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000) || '-';

/** "Tuesday 3 November" in the message's language */
export function dayIn(day, lang) {
  const d = new Date(`${String(day).slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(day || '');
  const tag = lang === 'en' ? 'en-GB' : intlTag(lang); // "Tuesday 3 November", as since Oct 2026
  try { return new Intl.DateTimeFormat(String(lang).startsWith('ar') ? `${tag}-u-nu-latn` : tag, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(d); }
  catch { return String(day).slice(0, 10); }
}

/** Values for every field, for one order (o: the order row with merchant and driver names when known) */
export function fieldValues({ order: o = {}, company = {}, lang = 'en', day = null }) {
  const ar = String(lang).startsWith('ar');
  const when = day || (o.delivery_date ? String(o.delivery_date).slice(0, 10) : o.scheduled_at ? new Date(o.scheduled_at).toISOString().slice(0, 10) : null);
  const cod = String(o.payment_method || '').toLowerCase() === 'cod' ? Number(o.cod_amount || 0) : 0;
  return {
    customer_name: clean(o.recipient_name || (ar ? 'عميلنا' : lang === 'ur' ? 'محترم گاہک' : 'there')),
    order_number: clean(o.order_number),
    company_name: clean(company.name),
    merchant_name: clean(o.merchant || company.name),
    delivery_day: clean(when ? dayIn(when, lang) : (ar ? 'قريبًا' : 'soon')),
    delivery_address: clean([o.recipient_address, o.recipient_area].filter(Boolean).join(', ') || '-'),
    cash_to_collect: clean(`${cod.toFixed(2)} ${company.currency || ''}`),
    driver_name: clean(o.driver_name || (ar ? 'المندوب' : 'our driver')),
  };
}
export const paramsFor = (varMap, values) => varMap.map((f) => values[f] ?? '-');

/**
 * Quick reply buttons of a version at their real index in the template (shape.quick, read from Meta's layout), with the
 * kind our content gives the button of that text (the payload ties a tap to the order: o:<id>:<kind>)
 */
export function quickReplies(content, shape) {
  const quick = Array.isArray(shape?.quick) ? shape.quick : [];
  const kinds = content ? normalizeContent(content).buttons.filter((b) => QUICK.includes(b.kind)) : [];
  return quick.map((q) => ({ index: q.index, kind: kinds.find((b) => b.text === q.text)?.kind || 'reply' }));
}

/* ── The company logo as Meta's header sample ──────────────── */
const UPLOADS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../uploads');

/** The logo's bytes (JPG or PNG, WhatsApp takes no other image type) or a reason it can't be used */
export async function logoBytes(logoUrl) {
  const url = String(logoUrl || '').trim();
  if (!url) return { error: 'Add your logo (JPG or PNG) in Settings › Company and country first.' };
  let buf; let type;
  if (url.startsWith('/uploads/')) {
    const file = path.resolve(UPLOADS_DIR, url.slice('/uploads/'.length).split('?')[0]);
    if (!file.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(file)) return { error: 'Your logo file wasn’t found. Upload it again in Settings › Company and country.' };
    buf = fs.readFileSync(file);
    type = /\.png$/i.test(file) ? 'image/png' : /\.jpe?g$/i.test(file) ? 'image/jpeg' : null;
  } else if (/^https:\/\//i.test(url)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return { error: 'Your logo couldn’t be read. Upload it again in Settings › Company and country.' };
      if (Number(res.headers.get('content-length') || 0) > 5 * 1024 * 1024) return { error: 'The logo must be smaller than 5 MB.' };
      type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      buf = Buffer.from(await res.arrayBuffer());
    } catch { return { error: 'Your logo couldn’t be read. Upload it again in Settings › Company and country.' }; }
  } else {
    return { error: 'Your logo couldn’t be read. Upload it again in Settings › Company and country.' };
  }
  if (!['image/png', 'image/jpeg', 'image/jpg'].includes(type)) return { error: 'WhatsApp takes a JPG or PNG logo. Upload one in Settings › Company and country.' };
  if (!buf.length || buf.length > 5 * 1024 * 1024) return { error: 'The logo must be smaller than 5 MB.' };
  return { buf, type: type === 'image/jpg' ? 'image/jpeg' : type };
}

/** Our ready text for a language or its base (ar_AE → ar), with the button texts of that base; else null */
export function readyContentFor(event, lang) {
  const base = readyBase(lang);
  return base ? readyContent(event, base) : null;
}

/**
 * The language a customer last wrote to the company in (release A keeps it in wa_contacts). null until
 * that table exists or when unknown. Never throws.
 */
export async function contactLanguage(tenantId, waId) {
  if (!ready || !tenantId || !waId) return null;
  try {
    const [r] = await query('SELECT language FROM wa_contacts WHERE tenant_id = ? AND wa_id = ? LIMIT 1', [tenantId, String(waId)]);
    return isLang(r?.language) ? r.language : null;
  } catch { return null; }
}
