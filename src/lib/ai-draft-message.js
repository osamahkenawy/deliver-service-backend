/**
 * AI-1 "Draft with AI" for Settings › WhatsApp › Messages (docs/claude-integration-2026-11/PLAN.md;
 * the editor is Release T of docs/ai-whatsapp-agent-2026-11). Claude writes one message in another
 * language from the company's own text. Only that text goes to Claude: no customer data.
 *
 * The draft is never saved here. The editor shows it, the company reads and fixes it, and saving goes
 * through the editor's normal path (checkContent again, then Meta review). Every draft is checked with the
 * same rules as a save, plus "the same fields as the source"; a draft that fails gets one fresh try with the
 * problems listed, then comes back with its problems for the company to fix.
 */
import { runAi, AiError } from './ai.js';
import { normalizeContent, checkContent } from './whatsapp-messages.js';
import { FIELDS } from './whatsapp-texts.js';
import { isLang, langName } from './whatsapp-langs.js';
import { SYSTEM, SCHEMA } from './ai-draft-prompt.js';

const EVENTS = {
  order_received: 'Order received: sent when the order is created.',
  on_the_way: 'On the way: sent when the driver leaves for the customer.',
  delivered: 'Delivered: sent when the order is delivered.',
  not_delivered: 'Not delivered: sent when a delivery attempt fails.',
  delivery_date: 'Delivery day: tells the customer which day the order arrives.',
  follow_up: 'Follow up: a team reply after the 24 hour reply window closed; the customer taps the Show reply button to get it.',
  confirm_location: 'Confirm location: asks the customer to share their location pin.',
};
const FIELD_MEANINGS = {
  customer_name: "the customer's name",
  order_number: 'the order number',
  company_name: "the delivery company's name",
  merchant_name: "the shop's name (who the parcel is from)",
  delivery_day: 'the delivery day',
  delivery_address: 'the delivery address',
  cash_to_collect: 'the cash amount the driver collects',
  driver_name: "the driver's first name",
};
const TOKEN = /\{([a-z_]+)\}/g;
const NOTE_MAX = 300;
const REPAIR_IF_FIRST_UNDER_MS = 12000;
const REPAIR_DEADLINE_MS = 20000; // with the first try's 12 s, the page gets its answer well inside a minute
// Source problems that would make every call long and costly: refused before calling Claude
const SOURCE_BLOCKERS = ['BODY_TOO_LONG', 'HEADER_TOO_LONG', 'FOOTER_TOO_LONG', 'BUTTON_TEXT', 'BUTTON_TOO_MANY'];
// A link (with or without http/www) or a phone number (7+ digits)
const LINK_LIKE = /(https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(com|net|org|io|ae|sa|qa|kw|bh|om|eg|co|me|app|info|biz|shop|store)\b/i;
const PHONE_LIKE = /\+?\d[\d\s().]{5,}\d/;

export class DraftInputError extends Error {
  constructor(code, message) { super(message); this.code = code; this.status = 400; }
}

const oneLine = (s) => String(s || '').replace(/\s*\n+\s*/g, ' ').trim();
const fieldsIn = (body) => [...new Set([...String(body || '').matchAll(TOKEN)].map((m) => m[1]))];

/** The source as Claude sees it (texts only; phone numbers and links stay with us) */
function sourceView(src) {
  return {
    header_text: src.header.type === 'text' ? src.header.text : '',
    body: src.body,
    footer: src.footer,
    buttons: src.buttons.map((b) => ({ kind: b.kind, text: b.text })),
  };
}

/** Claude's texts on the source's structure: header type, button kinds, phones and links never come from the model */
export function mergeDraft(src, d) {
  const used = new Set();
  const textFor = (kind, i) => {
    const list = Array.isArray(d.buttons) ? d.buttons : [];
    let j = list[i] && list[i].kind === kind && !used.has(i) ? i : list.findIndex((b, k) => !used.has(k) && b && b.kind === kind);
    if (j === -1) return null;
    used.add(j);
    return oneLine(list[j].text);
  };
  return normalizeContent({
    header: src.header.type === 'text' ? { type: 'text', text: oneLine(d.header_text) } : { type: src.header.type },
    body: String(d.body || ''),
    footer: src.footer ? oneLine(d.footer) : '',
    buttons: src.buttons.map((b, i) => ({ ...b, text: textFor(b.kind, i) || b.text })),
  });
}

/** Text parts of a message (not phones or urls of buttons) */
const textsOf = (c) => [c.header.type === 'text' ? c.header.text : '', c.body.replace(TOKEN, ' '), c.footer, ...c.buttons.map((b) => b.text)];

/** Release T's own checks, plus "same fields as the source" and "no link or phone number the source doesn't have" */
export function draftProblems(src, out, event) {
  const problems = checkContent(out, { event });
  const srcText = textsOf(src).join(' ');
  const added = textsOf(out).some((t) => (LINK_LIKE.test(t) && !LINK_LIKE.test(srcText)) || (PHONE_LIKE.test(t) && !PHONE_LIKE.test(srcText)));
  if (added) problems.push({ code: 'CONTACT_ADDED', message: 'Remove the link or phone number: the source doesn\'t have it.' });
  const want = fieldsIn(src.body);
  const got = fieldsIn(out.body);
  for (const f of want.filter((x) => !got.includes(x))) {
    problems.push({ code: 'FIELD_MISSING', message: `Keep the field {${f}}.`, field: f });
  }
  for (const f of got.filter((x) => !want.includes(x) && FIELDS.includes(x))) {
    problems.push({ code: 'FIELD_ADDED', message: `Remove the field {${f}}: the source doesn't have it.`, field: f });
  }
  return problems;
}

function userMessage({ event, lang, fromLang, src, note, previous }) {
  const fields = fieldsIn(src.body).map((f) => `{${f}} = ${FIELD_MEANINGS[f] || f}`).join('; ') || 'none';
  const parts = [
    `Write this WhatsApp message in ${langName(lang)} (WhatsApp language code ${lang}).`,
    `Which message: ${EVENTS[event]}`,
    `Fields in it: ${fields}.`,
    `<source language="${langName(fromLang)}">\n${JSON.stringify(sourceView(src), null, 2)}\n</source>`,
  ];
  if (note) parts.push(`<note>\n${note}\n</note>`);
  if (previous) {
    parts.push(`<previous_draft>\n${JSON.stringify(sourceView(previous.content), null, 2)}\n</previous_draft>`);
    parts.push(`That draft failed these checks:\n${previous.problems.map((p) => `- ${p.message}`).join('\n')}\nWrite the whole message again so every check passes.`);
  }
  return parts.join('\n\n');
}

/**
 * POST /api/ai/draft-message body: { event, lang, from: { lang, content }, note? }
 * Returns { content, problems, lang, from_lang, used, limit, remaining }.
 */
export async function draftMessage({ tenantId, userId, plan, event, lang, from = {}, note = '' }) {
  if (!EVENTS[event]) throw new DraftInputError('BAD_EVENT', 'Unknown message.');
  if (!isLang(lang)) throw new DraftInputError('BAD_LANG', 'Choose a language WhatsApp supports.');
  const fromLang = isLang(from.lang) ? from.lang : 'en';
  if (fromLang === lang) throw new DraftInputError('SAME_LANG', 'Choose a different language from the one you start from.');
  const src = normalizeContent(from.content);
  if (!src.body) throw new DraftInputError('NO_SOURCE', 'Write the message first, then draft it in another language.');
  if (src.body.length > 1024) throw new DraftInputError('SOURCE_TOO_LONG', 'The message can be up to 1,024 characters.');
  const srcProblems = checkContent(src, { event });
  const blockers = srcProblems.filter((p) => SOURCE_BLOCKERS.includes(p.code));
  if (blockers.length) {
    throw new DraftInputError('SOURCE_INVALID', `Fix your English text first: ${blockers.map((p) => p.message).join(' ')}`);
  }
  // Problems the source already has (no Show reply button, a bad call number ...) are the company's to fix: a repair can't
  const srcCodes = new Set(srcProblems.map((p) => p.code));
  const fixable = (list) => list.filter((p) => !srcCodes.has(p.code));
  const cleanNote = String(note || '').trim().slice(0, NOTE_MAX);

  const call = (previous) => runAi({
    tenantId, userId, plan, feature: 'draft_message', retries: previous ? 0 : 1, count: !previous, // one click = one draft
    deadlineMs: previous ? REPAIR_DEADLINE_MS : undefined,
    system: SYSTEM,
    messages: [{ role: 'user', content: userMessage({ event, lang, fromLang, src, note: cleanNote, previous }) }],
    schema: SCHEMA,
  });

  const started = Date.now();
  let r = await call(null);
  let content = mergeDraft(src, r.data);
  let problems = draftProblems(src, content, event);
  // One repair try, only when the first answer came quickly: the page waits on this request
  if (fixable(problems).length && Date.now() - started < REPAIR_IF_FIRST_UNDER_MS) {
    try {
      const r2 = await call({ content, problems: fixable(problems) });
      const c2 = mergeDraft(src, r2.data);
      const p2 = draftProblems(src, c2, event);
      r = r2;
      if (fixable(p2).length <= fixable(problems).length) { content = c2; problems = p2; }
    } catch (e) {
      // Whatever went wrong, the first draft (already counted) is still useful: return it with its problems
      if (!(e instanceof AiError)) console.error('[ai] draft repair:', e?.message);
    }
  }
  return { content, problems, lang, from_lang: fromLang, used: r.used, limit: r.limit, remaining: r.remaining };
}
