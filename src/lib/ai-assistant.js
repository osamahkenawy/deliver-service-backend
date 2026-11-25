/**
 * AI-6a: the Traseallo AI assistant panel (docs/claude-integration-2026-11/PLAN.md section 9b, D215 to D220).
 * Answers how to use Traseallo from the user guide (src/ai-knowledge/guide-en.md, built by
 * docs/claude-integration-2026-11/ai-assistant/build-knowledge.py) plus the company's setup progress. It sees no orders,
 * customers or money figures in this release. Chats are kept per person (ai_chats, ai_chat_messages) and never deleted by
 * themselves (tenant data rule); a person can delete a chat (hidden with deleted_at).
 * Answers may end with [[open:/path]] lines for pages in src/ai-knowledge/pages.json; the panel shows those as buttons.
 * AI-6b adds read only data tools (lib/ai-tools.js); AI-7b adds confirm cards (lib/ai-actions.js): Claude proposes, the
 * person confirms on the card, and the panel runs the screen's own endpoint.
 */
import { query, execute } from './database.js';
import { streamAi } from './ai.js';
import { PAGES, SYSTEM } from './ai-assistant-prompt.js';
import { AI_TOOLS, TOOL_PAGES, runAiTool } from './ai-tools.js';
import { ACTION_TOOLS, ACTION_NAMES, runActionTool, attachActions, actionsForChat, actionLine } from './ai-actions.js';

export { PAGES };

const HISTORY_TURNS = 20; // messages of the chat sent back to Claude
const QUESTION_MAX = 2000;

let schemaReady = null;
export function ensureAssistantSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await execute(`CREATE TABLE IF NOT EXISTS ai_chats (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          tenant_id INT NOT NULL,
          user_id INT NOT NULL,
          title VARCHAR(160) NOT NULL,
          created_at DATETIME NOT NULL,
          updated_at DATETIME NOT NULL,
          deleted_at DATETIME NULL,
          KEY idx_ai_chats_user (tenant_id, user_id, updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await execute(`CREATE TABLE IF NOT EXISTS ai_chat_messages (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          chat_id BIGINT NOT NULL,
          tenant_id INT NOT NULL,
          role VARCHAR(12) NOT NULL,
          content MEDIUMTEXT NOT NULL,
          feedback TINYINT NULL,
          created_at DATETIME NOT NULL,
          KEY idx_ai_chat_messages_chat (chat_id, id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

export class AssistantInputError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

/** The same counts as the setup guide (routes/stats.js setupStatusHandler) */
export async function setupProgress(tenantId) {
  const one = async (sql) => Number((await query(sql, [tenantId]))[0]?.count || 0);
  const [phone, zones, prices, drivers, merchants, orders] = await Promise.all([
    one("SELECT COUNT(*) AS count FROM tenants WHERE id = ? AND TRIM(COALESCE(phone, '')) <> ''"),
    one('SELECT COUNT(*) AS count FROM zones WHERE tenant_id = ?'),
    one('SELECT COUNT(*) AS count FROM pricing_rules WHERE tenant_id = ?'),
    one('SELECT COUNT(*) AS count FROM drivers WHERE tenant_id = ? AND is_active = 1'),
    one("SELECT COUNT(*) AS count FROM clients WHERE tenant_id = ? AND is_active = 1 AND approval = 'approved'"),
    one('SELECT COUNT(*) AS count FROM orders WHERE tenant_id = ?'),
  ]);
  return { company_phone: phone > 0, zones, prices, drivers, merchants, orders };
}

/** For the panel: should it open by itself, and which starter questions fit */
export async function assistantState(tenantId) {
  const [t] = await query('SELECT created_at FROM tenants WHERE id = ?', [tenantId]);
  const seenRows = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'onboarding_seen' LIMIT 1", [tenantId]);
  const v = seenRows[0]?.value;
  const onboardingSeen = v === true || v === 1 || v === '1' || v === 'true';
  const created = t?.created_at ? new Date(t.created_at) : null;
  const companyNew = !!created && (Date.now() - created.getTime()) < 14 * 864e5;
  const progress = await setupProgress(tenantId);
  const setupDone = progress.zones > 0 && progress.prices > 0 && progress.drivers > 0 && progress.orders > 0;
  return { company_new: companyNew, onboarding_seen: onboardingSeen, setup_done: setupDone, progress };
}

const firstName = (u) => String(u?.full_name || u?.username || '').trim().split(/\s+/)[0] || '';

function contextBlock({ user, tenantName, lang, progress }) {
  const p = progress;
  return `<context>
Company: ${tenantName || 'unknown'}
Person: ${firstName(user) || 'unknown'}, role ${user?.role || 'unknown'}
Dashboard language: ${lang || 'en'}
Today: ${new Date().toISOString().slice(0, 10)}
Setup progress: company phone ${p.company_phone ? 'added' : 'missing'}, zones ${p.zones}, price rules ${p.prices}, active drivers ${p.drivers}, merchants ${p.merchants}, orders so far ${p.orders}
</context>`;
}

/** [[open:/path]] lines → page buttons; unknown paths are dropped, and the lines are removed from the text */
export function splitAnswer(raw) {
  const pages = [];
  // A stray control tag the model sometimes writes (seen once: <budget:thinking_budget>5</budget:thinking_budget>) never reaches the person
  const text = String(raw || '').replace(/<budget:[a-z_]+>[^<]{0,40}<\/budget:[a-z_]+>/gi, '').replace(/<\/?budget:[a-z_]+>/gi, '').replace(/\[\[open:([^\]\s]+)\]\]/g, (_, p) => {
    if (PAGES[p] && !pages.includes(p) && pages.length < 2) pages.push(p);
    return '';
  }).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, pages };
}

export async function listChats(tenantId, userId) {
  await ensureAssistantSchema();
  return query(
    'SELECT id, title, updated_at FROM ai_chats WHERE tenant_id = ? AND user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 50',
    [tenantId, userId],
  );
}

async function ownChat(tenantId, userId, chatId) {
  const rows = await query('SELECT id, title FROM ai_chats WHERE id = ? AND tenant_id = ? AND user_id = ? AND deleted_at IS NULL', [chatId, tenantId, userId]);
  return rows[0] || null;
}

export async function chatMessages(tenantId, userId, chatId) {
  await ensureAssistantSchema();
  const chat = await ownChat(tenantId, userId, chatId);
  if (!chat) throw new AssistantInputError('not_found', 'Chat not found.', 404);
  const rows = await query('SELECT id, role, content, feedback, created_at FROM ai_chat_messages WHERE chat_id = ? AND tenant_id = ? ORDER BY id', [chat.id, tenantId]);
  const cards = groupCards(await actionsForChat(tenantId, chat.id));
  return { id: chat.id, title: chat.title, messages: rows.map((r) => (r.role === 'assistant'
    ? { ...r, ...splitAnswer(r.content), actions: cards.get(Number(r.id)) || [] } : { ...r, text: r.content, pages: [] })) };
}

function groupCards(list) {
  const by = new Map();
  for (const a of list) { const k = Number(a.message_id); if (!by.has(k)) by.set(k, []); by.get(k).push(a); }
  return by;
}

export async function deleteChat(tenantId, userId, chatId) {
  await ensureAssistantSchema();
  const r = await execute('UPDATE ai_chats SET deleted_at = UTC_TIMESTAMP() WHERE id = ? AND tenant_id = ? AND user_id = ? AND deleted_at IS NULL', [chatId, tenantId, userId]);
  if (!r.affectedRows) throw new AssistantInputError('not_found', 'Chat not found.', 404);
}

export async function setFeedback(tenantId, userId, messageId, value) {
  await ensureAssistantSchema();
  const v = value === 1 || value === -1 ? value : null;
  const r = await execute(
    `UPDATE ai_chat_messages m JOIN ai_chats c ON c.id = m.chat_id
        SET m.feedback = ?
      WHERE m.id = ? AND m.tenant_id = ? AND m.role = 'assistant' AND c.user_id = ? AND c.deleted_at IS NULL`,
    [v, messageId, tenantId, userId],
  );
  if (!r.affectedRows) throw new AssistantInputError('not_found', 'Message not found.', 404);
}

/**
 * One question → a streamed answer. emit(event) gets { type: 'chat', chat_id } first, then { type: 'text', text } pieces,
 * { type: 'reset' } if the answer restarts, and finally { type: 'done', message_id, pages, remaining }.
 */
export async function askAssistant({ tenantId, user, plan, tenantName, lang, chatId = null, question, emit, signal, req = null }) {
  await ensureAssistantSchema();
  const q = String(question || '').trim();
  if (!q) throw new AssistantInputError('empty', 'Write a question first.');
  if (q.length > QUESTION_MAX) throw new AssistantInputError('too_long', 'Please keep the question under 2,000 characters.');

  let chat = chatId ? await ownChat(tenantId, user.id, chatId) : null;
  if (chatId && !chat) throw new AssistantInputError('not_found', 'Chat not found.', 404);
  const history = chat
    ? await query('SELECT id, role, content FROM ai_chat_messages WHERE chat_id = ? AND tenant_id = ? ORDER BY id DESC LIMIT ?', [chat.id, tenantId, HISTORY_TURNS])
    : [];
  history.reverse();
  // AI-7b: what happened to each card shown in this chat (confirmed, cancelled, still waiting)
  const shown = chat ? groupCards(await actionsForChat(tenantId, chat.id)) : new Map();

  const progress = await setupProgress(tenantId);
  const messages = [];
  for (const h of history) {
    const role = h.role === 'assistant' ? 'assistant' : 'user';
    // Keep strict user/assistant turns: merge repeats (a question whose answer failed)
    const cardLines = role === 'assistant' ? (shown.get(Number(h.id)) || []).map(actionLine) : [];
    const body = cardLines.length ? `${h.content}\n\n${cardLines.join('\n')}` : h.content;
    if (messages.length && messages[messages.length - 1].role === role) messages[messages.length - 1].content += `\n\n${role === 'user' ? h.content : body}`;
    else messages.push({ role, content: role === 'user' ? `<question>\n${h.content}\n</question>` : body });
  }
  if (messages.length && messages[0].role !== 'user') messages.shift();
  const turn = `${contextBlock({ user, tenantName, lang, progress })}\n\n<question>\n${q}\n</question>`;
  if (messages.length && messages[messages.length - 1].role === 'user') messages[messages.length - 1].content += `\n\n${turn}`;
  else messages.push({ role: 'user', content: turn });

  if (!chat) {
    const title = q.replace(/\s+/g, ' ').slice(0, 80);
    const r = await execute('INSERT INTO ai_chats (tenant_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())', [tenantId, user.id, title]);
    chat = { id: r.insertId, title };
  }
  await execute("INSERT INTO ai_chat_messages (chat_id, tenant_id, role, content, created_at) VALUES (?, ?, 'user', ?, UTC_TIMESTAMP())", [chat.id, tenantId, q]);
  emit({ type: 'chat', chat_id: chat.id, title: chat.title });

  // AI-6b: the company's own numbers through read only tools, run with this person's role and warehouses (lib/ai-tools.js).
  // AI-7b: propose_* tools only build confirm cards (lib/ai-actions.js), at most two per answer
  const cards = [];
  const runTool = async (name, input) => {
    if (!ACTION_NAMES.has(name)) return runAiTool(req, name, input);
    if (cards.length >= 2) return { card_shown: false, problem: 'Two cards are already shown in this answer. Let the person confirm those first.' };
    const out = await runActionTool(req, name, input, { chatId: chat.id });
    if (out.card) cards.push(out.card);
    return out.forClaude;
  };
  const r = await streamAi({
    tenantId, userId: user.id, plan, feature: 'assistant_chat', system: SYSTEM, messages, signal,
    tools: req ? [...AI_TOOLS, ...ACTION_TOOLS] : null, runTool: req ? runTool : null,
    onTool: (name) => emit({ type: 'tool', name }),
    onText: (text) => emit({ type: 'text', text }),
    onReset: () => emit({ type: 'reset' }),
  });
  const { text, pages } = splitAnswer(r.text);
  // The page that shows the data the answer used gets its button too (at most three buttons)
  for (const t of r.toolsUsed || []) { const pg = TOOL_PAGES[t]; if (pg && PAGES[pg] && !pages.includes(pg) && pages.length < 3) pages.push(pg); }
  const fromData = (r.toolsUsed || []).length > 0;
  const ins = await execute("INSERT INTO ai_chat_messages (chat_id, tenant_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, UTC_TIMESTAMP())", [chat.id, tenantId, r.text]);
  await execute('UPDATE ai_chats SET updated_at = UTC_TIMESTAMP() WHERE id = ?', [chat.id]);
  await attachActions(tenantId, cards.map((c) => c.id), ins.insertId);
  const actions = cards.map((c) => ({ ...c, message_id: Number(ins.insertId), created_at: new Date().toISOString() }));
  emit({ type: 'done', message_id: ins.insertId, text, pages, from_data: fromData, actions, cut_off: r.cutOff, used: r.used, limit: r.limit, remaining: r.remaining });
}
