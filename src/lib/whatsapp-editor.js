/**
 * whatsapp-editor.js — Settings › Customer messages › Messages (release T): what the page shows, and
 * saving a company's own text as a new version in Meta (lib/whatsapp-messages.js says how versions work).
 */
import {
  getConfig, saveConfig, companyInfo, trackingBase, graphPostFor, uploadHeaderHandle, refreshTemplates, explainMetaError, MetaError,
  templateShape, saveHeaderBytes,
} from './whatsapp.js';
import {
  ensureWhatsAppSchema, listVersions, currentOf, latestOf, checkContent, compileTemplate, normalizeContent,
  versionName, nextVersion, reserveVersion, finishVersion, dropVersion, readyContentFor, logoBytes,
} from './whatsapp-messages.js';
import { FIELDS, MESSAGES, MESSAGE_EVENTS, buttonText } from './whatsapp-texts.js';
import { META_LANGS, langName, isLang, readyBase, isRtl } from './whatsapp-langs.js';
import { query } from './database.js';

export const editorError = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

const strip = (cfg) => { const { token, ...rest } = cfg; return rest; }; // eslint-disable-line no-unused-vars
const summary = (v) => (v ? { version: v.version, status: v.status, category: v.category, reason: v.reason, source: v.source } : null);

async function connected(tenantId) {
  const cfg = await getConfig(tenantId);
  if (!cfg?.token) throw editorError(409, 'NOT_CONNECTED', 'Connect your WhatsApp number in Settings › WhatsApp first.');
  if (!(await ensureWhatsAppSchema())) throw editorError(503, 'NOT_READY', 'Messages are getting ready. Try again in a minute.');
  return cfg;
}

const langInfo = (code, cfg) => ({ code, name: langName(code), ready: !!readyBase(code), rtl: isRtl(code), default: cfg?.default_language === code });

/** Everything the Messages page lists. refresh: read Meta first (statuses, new templates) */
export async function messagesOverview(tenantId, { refresh = true } = {}) {
  const cfg = await getConfig(tenantId);
  const all_languages = META_LANGS.map(([code, name]) => ({ code, name, ready: !!readyBase(code), rtl: isRtl(code) }));
  if (!cfg?.token) return { connected: false, all_languages, fields: FIELDS };
  await ensureWhatsAppSchema();
  let syncError = null;
  if (refresh) {
    try { await refreshTemplates(cfg, tenantId); } catch (e) { syncError = explainMetaError(e); }
  }
  const versions = await listVersions(tenantId);
  const languages = [...new Set([cfg.default_language, ...(cfg.languages || [])].filter(isLang))];
  const events = MESSAGES.map(({ event, auto }) => {
    const langs = {};
    for (const l of languages) {
      const vs = versions.filter((v) => v.event === event && v.lang === l);
      const cur = currentOf(vs);
      const legacy = !vs.length ? cfg.templates?.[`${event}:${l}`] : null;
      langs[l] = {
        current: summary(cur) || (legacy?.status === 'APPROVED' ? { version: 1, status: 'APPROVED', source: 'traseallo' } : null),
        latest: summary(latestOf(vs)) || (legacy && legacy.status !== 'APPROVED' ? { version: 1, status: legacy.status, reason: legacy.reason || legacy.problem || null, source: 'traseallo' } : null),
        problem: cur?.shape?.problem || (legacy?.status === 'APPROVED' ? legacy.problem || null : null),
        can_write: true,
      };
    }
    return { event, auto, on: auto ? cfg.events?.[event] !== false : null, langs };
  });
  return {
    connected: true, enabled: !!cfg.enabled, default_language: cfg.default_language || 'en',
    languages: languages.map((l) => langInfo(l, cfg)), all_languages, fields: FIELDS, events,
    replies_on: !!cfg.webhook?.on, sync_error: syncError, checked_at: new Date().toISOString(),
  };
}

/** One message in one language: its versions, the text to start editing from, our ready text */
export async function messageDetail(tenantId, event, lang) {
  if (!MESSAGE_EVENTS.includes(event)) throw editorError(404, 'NOT_FOUND', 'Unknown message.');
  if (!isLang(lang)) throw editorError(400, 'BAD_LANGUAGE', 'Unknown language.');
  const cfg = await connected(tenantId);
  const versions = await listVersions(tenantId, { event, lang });
  const cur = currentOf(versions);
  const latest = latestOf(versions);
  const ready = readyContentFor(event, lang);
  const english = currentOf(await listVersions(tenantId, { event, lang: 'en' }))?.content || readyContentFor(event, 'en');
  const company = await companyInfo(tenantId);
  // Start from: the newest version (so a refused or waiting text can be fixed), else what sends now, else our
  // ready text, else the English text (a language we have no ready text for, D204)
  const start = latest?.content || cur?.content || ready || english;
  return {
    event, lang: langInfo(lang, cfg), versions: versions.map((v) => ({ ...summary(v), created_at: v.created_at, approved_at: v.approved_at })).reverse(),
    current: cur ? { ...summary(cur), content: cur.content } : null,
    latest: latest ? { ...summary(latest), content: latest.content } : null,
    content: normalizeContent(start), ready, english, from_english: !latest && !cur && !ready,
    company: { name: company.name, phone: company.phone || '', currency: company.currency || '', has_logo: /\.(png|jpe?g)(\?|$)/i.test(company.logo || '') },
    // Button words in this language (ours, else English) for buttons switched on in the editor
    button_texts: Object.fromEntries(['track', 'talk', 'call', 'show_reply'].map((k) => [k, buttonText(k, readyBase(lang) || 'en')])),
    replies_on: !!cfg.webhook?.on,
  };
}

/**
 * Sends the company's text to Meta as the next version of this message in this language (D203). Returns the
 * new version. 422 with { problems } when the text breaks Meta's rules.
 */
export async function saveVersion({ tenantId, userId, event, lang, content, source = 'company' }) {
  if (!MESSAGE_EVENTS.includes(event)) throw editorError(404, 'NOT_FOUND', 'Unknown message.');
  if (!isLang(lang)) throw editorError(400, 'BAD_LANGUAGE', 'Unknown language.');
  const cfg = await connected(tenantId);
  const c = normalizeContent(content);
  const problems = checkContent(c, { event });
  if (!cfg.webhook?.on && c.buttons.some((b) => b.kind === 'talk')) {
    problems.push({ code: 'TALK_NEEDS_REPLIES', message: 'The Talk to us button needs customer replies turned on in Settings › WhatsApp.' });
  }
  if (problems.length) throw editorError(422, 'CHECK_FAILED', problems[0].message, { problems });
  let handle = null; let logo = null;
  if (c.header.type === 'logo') {
    const company = await companyInfo(tenantId);
    logo = await logoBytes(company.logo);
    if (logo.error) throw editorError(422, 'LOGO', logo.error, { problems: [{ code: 'LOGO', message: logo.error }] });
    try { handle = await uploadHeaderHandle(cfg, logo.buf, logo.type); } catch (e) { throw editorError(502, 'META', explainMetaError(e)); }
  }
  let version = await nextVersion(tenantId, event, lang);
  for (let attempt = 0; attempt < 4; attempt++) {
    const name = versionName(event, version);
    const { payload, var_map } = compileTemplate({ name, lang, content: c, trackingBase: trackingBase(), headerHandle: handle });
    // The layout it is sent with, known now (Meta may approve it at once): the logo kept as the header file
    const { problem, header_sample: _s, ...shape } = templateShape({ name, components: payload.components }, var_map.length); // eslint-disable-line no-unused-vars
    if (logo) shape.header_file = saveHeaderBytes(cfg.waba_id, `${event}:${lang}:${version}`, logo.buf, logo.type);
    let row;
    try {
      row = await reserveVersion({ tenantId, event, lang, version, name, content: c, var_map, shape: { ...shape, problem: problem || null }, source, userId });
    } catch (e) {
      if (/Duplicate entry/i.test(e.message) && attempt < 3) { version += 1; continue; } // saved at the same moment elsewhere
      throw e;
    }
    try {
      const res = await graphPostFor(cfg)(`/${encodeURIComponent(cfg.waba_id)}/message_templates`, payload);
      return await finishVersion(row.id, { status: res.status || 'PENDING', category: res.category || 'UTILITY', metaId: res.id });
    } catch (e) {
      // No answer from Meta: the row stays CREATING and the sync settles it (FAILED after 10 minutes if Meta has none)
      if (e instanceof MetaError && !e.code && /Couldn't reach Meta/.test(e.message)) {
        throw editorError(504, 'META_TIMEOUT', 'Meta didn’t answer in time. Check the list in a minute: it shows the version once Meta has it.');
      }
      await dropVersion(row.id);
      // The name is taken in this language (made in WhatsApp Manager, or deleted less than 30 days ago): next number
      const taken = e instanceof MetaError && (e.subcode === 2388023 || e.subcode === 2388024 || /already exists|being deleted|name.*(exists|use)/i.test(e.message));
      if (taken && attempt < 3) { version += 1; continue; }
      throw editorError(e instanceof MetaError ? 502 : 500, 'META', explainMetaError(e));
    }
  }
  throw editorError(502, 'META', 'Meta didn’t take the message. Try again.');
}

/** Our ready text again, as a new version (Reset to Traseallo text) */
export async function resetVersion({ tenantId, userId, event, lang }) {
  const ready = readyContentFor(event, lang);
  if (!ready) throw editorError(409, 'NO_READY_TEXT', 'There is no Traseallo text in this language. Write your own.');
  return saveVersion({ tenantId, userId, event, lang, content: ready, source: 'traseallo' });
}

/**
 * Adds a language customers can get. Our 12 (and their country variants) get version 1 of every message from
 * our ready text right away; any other language is written by the company message by message (D204).
 */
export async function addLanguage({ tenantId, userId, lang }) {
  if (!isLang(lang)) throw editorError(400, 'BAD_LANGUAGE', 'Unknown language.');
  const cfg = await connected(tenantId);
  const languages = [...new Set([...(cfg.languages || []), lang])];
  await saveConfig(tenantId, { ...strip(cfg), languages, default_language: cfg.default_language || lang });
  const created = []; const errors = [];
  if (readyBase(lang)) {
    const have = new Set((await listVersions(tenantId, { lang })).map((v) => v.event));
    for (const event of MESSAGE_EVENTS) {
      if (have.has(event)) continue;
      try { created.push((await saveVersion({ tenantId, userId, event, lang, content: readyContentFor(event, lang), source: 'traseallo' })).event); }
      catch (e) { errors.push({ event, message: e.message }); }
    }
  }
  return { lang: langInfo(lang, { ...cfg, languages }), created, errors };
}

/** Customers stop getting this language (its templates stay in Meta; the default can't be removed) */
export async function removeLanguage({ tenantId, lang }) {
  const cfg = await connected(tenantId);
  if (cfg.default_language === lang) throw editorError(409, 'IS_DEFAULT', 'Choose another default language first.');
  await saveConfig(tenantId, { ...strip(cfg), languages: (cfg.languages || []).filter((l) => l !== lang) });
  return { removed: lang };
}

export async function setDefaultLanguage({ tenantId, lang }) {
  if (!isLang(lang)) throw editorError(400, 'BAD_LANGUAGE', 'Unknown language.');
  const cfg = await connected(tenantId);
  const languages = [...new Set([...(cfg.languages || []), lang])];
  await saveConfig(tenantId, { ...strip(cfg), languages, default_language: lang });
  return { default_language: lang };
}

/** Companies with versions waiting for Meta (the sync job reads them every 10 minutes) */
export async function tenantsWaiting() {
  if (!(await ensureWhatsAppSchema())) return [];
  return (await query("SELECT DISTINCT tenant_id FROM wa_message_versions WHERE status IN ('PENDING','IN_APPEAL','CREATING')")).map((r) => r.tenant_id);
}

/** Reads Meta for every company with something waiting; once an hour also every connected company without rows */
let syncTimer = null;
let lastFull = 0;
export function startWhatsAppSync() {
  if (syncTimer) return;
  const run = async () => {
    try {
      const ids = new Set(await tenantsWaiting());
      if (Date.now() - lastFull > 3600000) {
        lastFull = Date.now();
        const rows = await query("SELECT tenant_id FROM settings WHERE `key` = 'whatsapp'");
        for (const r of rows) {
          const [has] = await query('SELECT 1 AS x FROM wa_message_versions WHERE tenant_id = ? LIMIT 1', [r.tenant_id]);
          if (!has) ids.add(r.tenant_id);
        }
      }
      for (const id of ids) {
        const cfg = await getConfig(id);
        if (!cfg?.token) continue;
        try { await refreshTemplates(cfg, id); } catch (e) { console.error(`[WhatsApp] sync tenant ${id}:`, e.message); }
      }
    } catch (e) {
      console.error('[WhatsApp] sync:', e.message);
    }
  };
  setTimeout(run, 60 * 1000);
  syncTimer = setInterval(run, 10 * 60 * 1000);
}

