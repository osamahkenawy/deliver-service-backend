/**
 * AI-7b: actions with a confirm card (docs/claude-integration-2026-11/ai-panel-v2; Figma RMbN B3 508:907, B8 509:1261).
 * Claude never changes anything. It can only PROPOSE one of three actions; the server checks the proposal against the
 * person's role and warehouses, builds a card from the company's own data and saves it (ai_actions). The panel shows the
 * card, and only the person's Confirm runs it, through the same endpoint the screen uses with the person's own session:
 *   assign_orders    POST /api/orders/bulk-assign          (Dispatch, Orders: the order bar's Assign driver)
 *   collect_cash     POST /api/cod/drivers/:id/collect     (Cashflow › Driver cash: Collect cash; only the simple case,
 *                    no short cash or open cases, and the counted amount must match: else the card opens the full count)
 *   whatsapp_update  POST /api/whatsapp/bulk               (Orders: WhatsApp the customers; Meta approved messages only)
 * A card can be confirmed once, within 30 minutes (POST /api/ai/assistant/actions/:id/start marks it running), and the
 * panel records the outcome (…/finish). Customer names, phone numbers and addresses never go to Claude here either.
 */
import { query, execute } from './database.js';
import { accessOf } from './pulse.js';
import { warehouseFilter } from './user-warehouses.js';
import { collectPreview } from './driver-cash.js';
import { bulkOptions, BULK_MESSAGES } from './whatsapp.js';
import { planDay } from './order-status.js';
import { endedLicences } from './driver-licence.js';
import { listWarehouses } from './warehouses.js';
import { OPEN, companyOf, wall, wallText } from './ai-tools.js';

export const ACTION_TTL_MIN = 30;
const MAX_ASSIGN = 50;
const MAX_WHATSAPP = 200;
const CLOSED = ['delivered', 'completed', 'failed', 'returned', 'cancelled'];
const NOT_OUT_YET = ['pending', 'confirmed', 'pickup_assigned', 'assigned', 'accepted'];

/* ── The tools Claude sees ─────────────────────────────────────────────── */
const SHOWS = 'It only shows the person a confirm card: nothing changes until they press Confirm on it.';
export const ACTION_TOOLS = [
  {
    name: 'propose_assign_orders',
    description: `Propose giving orders to one delivery driver. ${SHOWS} Use it when the person asks to assign or give orders to a driver. Use order numbers and the driver's name exactly as a data tool returned them (call one first if you don't have them). day: "today" (the default), "tomorrow" or YYYY-MM-DD, the day of the driver's run sheet.`,
    input_schema: {
      type: 'object',
      properties: {
        order_numbers: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_ASSIGN, description: 'Order numbers as the company writes them, for example ABC-20261116-4821: the company letters first (older orders start with TRS).' },
        driver: { type: 'string', description: 'The driver\'s name as the data tools show it.' },
        day: { type: 'string', description: '"today", "tomorrow" or YYYY-MM-DD.' },
      },
      required: ['order_numbers', 'driver'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_collect_cash',
    description: `Propose taking a driver's cash in at the desk (Cashflow › Driver cash, Collect cash): all the cash the driver holds now. ${SHOWS} The person counts the cash and confirms on the card.`,
    input_schema: {
      type: 'object',
      properties: { driver: { type: 'string', description: 'The driver\'s name as the data tools show it.' } },
      required: ['driver'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_whatsapp_update',
    description: `Propose sending one of the company's WhatsApp messages to the customers of some orders, from its own WhatsApp number. ${SHOWS} The messages: on_the_way (the order is on its way, with a live tracking button: for orders picked up or out for delivery), delivery_date (the day the order arrives: give date, or leave it out to use each order's own delivery day), not_delivered (we couldn't deliver today and will call to arrange a new time), order_received. There is no "running late" message: for late orders on their way use on_the_way; for late orders moving to another day use delivery_date.`,
    input_schema: {
      type: 'object',
      properties: {
        order_numbers: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_WHATSAPP, description: 'Order numbers.' },
        message: { type: 'string', enum: BULK_MESSAGES },
        date: { type: 'string', description: 'YYYY-MM-DD, only for delivery_date.' },
      },
      required: ['order_numbers', 'message'],
      additionalProperties: false,
    },
  },
];
export const ACTION_NAMES = new Set(ACTION_TOOLS.map((t) => t.name));
const KIND = { propose_assign_orders: 'assign_orders', propose_collect_cash: 'collect_cash', propose_whatsapp_update: 'whatsapp_update' };

/* ── Storage ───────────────────────────────────────────────────────────── */
let schemaReady = null;
export function ensureActionsSchema() {
  if (!schemaReady) {
    schemaReady = execute(`CREATE TABLE IF NOT EXISTS ai_actions (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NOT NULL,
        chat_id BIGINT NOT NULL,
        message_id BIGINT NULL,
        kind VARCHAR(30) NOT NULL,
        card MEDIUMTEXT NOT NULL,
        status VARCHAR(12) NOT NULL DEFAULT 'proposed',
        result MEDIUMTEXT NULL,
        created_at DATETIME NOT NULL,
        decided_at DATETIME NULL,
        KEY idx_ai_actions_chat (chat_id, id),
        KEY idx_ai_actions_user (tenant_id, user_id, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

const parse = (v) => { try { return JSON.parse(v); } catch { return null; } };
const utcMs = (v) => (v == null ? null : v instanceof Date ? v.getTime() : Date.parse(`${String(v).replace(' ', 'T').slice(0, 19)}Z`));

/** An ai_actions row as the panel gets it (expired: a proposal older than 30 minutes) */
export function actionView(r) {
  const card = parse(r.card) || {};
  const created = utcMs(r.created_at);
  const expired = r.status === 'proposed' && created != null && Date.now() - created > ACTION_TTL_MIN * 60000;
  return { id: Number(r.id), message_id: r.message_id == null ? null : Number(r.message_id), kind: r.kind, status: expired ? 'expired' : r.status,
    card, result: parse(r.result), created_at: r.created_at };
}

export async function actionsForChat(tenantId, chatId) {
  await ensureActionsSchema();
  const rows = await query('SELECT * FROM ai_actions WHERE chat_id = ? AND tenant_id = ? AND message_id IS NOT NULL ORDER BY id', [chatId, tenantId]);
  return rows.map(actionView);
}

/** One line per card for Claude's view of the chat history, so a later question knows what happened to it */
export function actionLine(a) {
  const c = a.card || {};
  const what = a.kind === 'assign_orders' ? `assign ${c.rows?.length || 0} orders to ${c.driver?.name || 'a driver'} for ${c.day || 'today'}`
    : a.kind === 'collect_cash' ? `take in ${c.expected ?? ''} ${c.currency || ''} from ${c.driver?.name || 'a driver'}`.replace(/\s+/g, ' ')
      : a.kind === 'whatsapp_update' ? `WhatsApp "${c.message}" to the customers of ${c.rows?.length || 0} orders` : a.kind;
  const res = a.result?.summary ? `: ${a.result.summary}` : '';
  return `[Confirm card shown: ${what}. Status: ${a.status}${res}]`;
}

async function saveCard(ctx, kind, card) {
  await ensureActionsSchema();
  const r = await execute(
    "INSERT INTO ai_actions (tenant_id, user_id, chat_id, kind, card, status, created_at) VALUES (?, ?, ?, ?, ?, 'proposed', UTC_TIMESTAMP())",
    [ctx.tenantId, ctx.userId, ctx.chatId, kind, JSON.stringify(card)],
  );
  return Number(r.insertId);
}

/** After the answer is saved: its cards belong to it (only cards of a saved answer are ever shown) */
export async function attachActions(tenantId, ids, messageId) {
  if (!ids.length) return;
  await execute(`UPDATE ai_actions SET message_id = ? WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [messageId, tenantId, ...ids]);
}

export class ActionError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}

async function ownAction(tenantId, userId, id) {
  await ensureActionsSchema();
  const [r] = await query('SELECT * FROM ai_actions WHERE id = ? AND tenant_id = ? AND user_id = ?', [id, tenantId, userId]);
  if (!r) throw new ActionError('not_found', 'This card was not found.', 404);
  return r;
}

/** Confirm pressed: the card becomes "running" once, if it is still fresh. Returns the saved card (the request to make). */
export async function startAction(tenantId, userId, id) {
  await ensureActionsSchema();
  const r = await execute(
    `UPDATE ai_actions SET status = 'running', decided_at = UTC_TIMESTAMP()
      WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'proposed' AND message_id IS NOT NULL
        AND created_at > UTC_TIMESTAMP() - INTERVAL ${ACTION_TTL_MIN} MINUTE`,
    [id, tenantId, userId],
  );
  const row = await ownAction(tenantId, userId, id);
  if (!r.affectedRows) {
    const v = actionView(row);
    if (v.status === 'expired') throw new ActionError('expired', 'This card is more than 30 minutes old. Ask again for fresh numbers.');
    throw new ActionError('already', 'This card was already used.');
  }
  return actionView(row);
}

/** The outcome, as the panel saw it: { status: done | failed, result: { summary, ... } } */
export async function finishAction(tenantId, userId, id, { status, result }) {
  const st = status === 'done' ? 'done' : 'failed';
  let json = JSON.stringify(result && typeof result === 'object' ? result : {});
  if (json.length > 20000) json = JSON.stringify({ summary: String(result?.summary || '').slice(0, 500) });
  const r = await execute("UPDATE ai_actions SET status = ?, result = ? WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'running'", [st, json, id, tenantId, userId]);
  if (!r.affectedRows) throw new ActionError('not_running', 'This card is not waiting for a result.');
  return actionView(await ownAction(tenantId, userId, id));
}

export async function cancelAction(tenantId, userId, id) {
  await ensureActionsSchema();
  const r = await execute("UPDATE ai_actions SET status = 'cancelled', decided_at = UTC_TIMESTAMP() WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'proposed'", [id, tenantId, userId]);
  const row = await ownAction(tenantId, userId, id);
  if (!r.affectedRows && row.status !== 'cancelled') throw new ActionError('already', 'This card was already used.');
  return actionView(row);
}

/* ── Building the cards ────────────────────────────────────────────────── */
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const money = (v) => (v == null ? null : Math.round(Number(v) * 100) / 100);
const canChange = (req) => ['admin', 'dispatcher'].includes(req.user?.role) || !!req.user?.permissions?.platform_owner;
const noCard = (problem, extra = {}) => ({ forClaude: { card_shown: false, problem, ...extra }, card: null });

async function findDriver(tenantId, name, { activeOnly = true } = {}) {
  const q = norm(name);
  if (!q) return { problem: 'Name the driver.' };
  const rows = await query(`SELECT id, full_name, status, vehicle_type, is_active FROM drivers WHERE tenant_id = ?${activeOnly ? ' AND is_active = 1' : ''}`, [tenantId]);
  const exact = rows.filter((r) => norm(r.full_name) === q);
  const list = exact.length ? exact : rows.filter((r) => norm(r.full_name).includes(q));
  if (!list.length) return { problem: `No ${activeOnly ? 'active ' : ''}driver called "${name}". Check the name with a data tool.` };
  if (list.length > 1) return { problem: `More than one driver matches "${name}": ${list.slice(0, 6).map((r) => r.full_name).join(', ')}. Ask which one.` };
  return { driver: list[0] };
}

async function findOrders(req, numbers, max) {
  const nums = [...new Set((Array.isArray(numbers) ? numbers : []).map((s) => String(s || '').trim().replace(/^#/, '')).filter(Boolean))].slice(0, max);
  if (!nums.length) return { rows: [], missing: [] };
  const wf = await warehouseFilter(req, null);
  const rows = await query(
    `SELECT o.id, o.order_number, o.status, o.driver_id, o.payment_method, o.cod_amount, o.scheduled_at, o.recipient_phone, z.name AS zone
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id
      WHERE o.tenant_id = ? AND o.order_number IN (?)${wf.sql}`,
    [req.tenantId, nums, ...wf.params],
  );
  const by = new Map(rows.map((r) => [String(r.order_number), r]));
  return { rows: nums.map((n) => by.get(n)).filter(Boolean), missing: nums.filter((n) => !by.has(n)) };
}

function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

async function assignCard(req, input, head) {
  const { tz, currency } = head;
  const today = wall(tz, Date.now()).slice(0, 10);
  const want = norm(input.day);
  const plan = await planDay(req.tenantId, !want || want === 'today' ? null : want === 'tomorrow' ? addDays(today, 1) : want);
  if (plan.error) return noCard(`${plan.error} (the day must be "today", "tomorrow" or YYYY-MM-DD within a year).`);
  const f = await findDriver(req.tenantId, input.driver);
  if (f.problem) return noCard(f.problem);
  const d = f.driver;
  const ended = await endedLicences(req.tenantId, { driverIds: [Number(d.id)] });
  if (ended.has(Number(d.id))) return noCard(`${d.full_name}'s driving licence ended on ${ended.get(Number(d.id))}, so they can't get new orders until a new licence is added on the driver's Papers tab.`);

  const { rows, missing } = await findOrders(req, input.order_numbers, MAX_ASSIGN);
  const issues = [];
  if (missing.length) issues.push(`Not found (or not in this person's warehouses), left out: ${missing.join(', ')}`);
  const closed = rows.filter((o) => CLOSED.includes(o.status));
  if (closed.length) issues.push(`Finished orders can't get a driver, left out: ${closed.map((o) => `${o.order_number} (${o.status})`).join(', ')}`);
  const already = rows.filter((o) => !CLOSED.includes(o.status) && Number(o.driver_id) === Number(d.id));
  if (already.length) issues.push(`Already with ${d.full_name}, left out: ${already.map((o) => o.order_number).join(', ')}`);
  const take = rows.filter((o) => !CLOSED.includes(o.status) && Number(o.driver_id) !== Number(d.id));
  if (!take.length) return noCard(`No order to assign. ${issues.join('. ')}`.trim());

  const [{ n } = {}] = await query(`SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND driver_id = ? AND status IN (${OPEN.map(() => '?').join(',')})`, [req.tenantId, d.id, ...OPEN]);
  const warnings = [];
  if (d.status === 'offline' || !['available', 'busy', 'on_break'].includes(d.status)) warnings.push({ code: 'offline' });
  if (d.status === 'on_break') warnings.push({ code: 'on_break' });
  for (const o of take) {
    const due = wallText(o.scheduled_at);
    if (due && due.slice(0, 10) !== plan.day) warnings.push({ code: 'planned_other_day', order: o.order_number, day: due.slice(0, 10) });
    if (o.driver_id) warnings.push({ code: 'has_driver', order: o.order_number });
  }
  const card = {
    kind: 'assign_orders', currency, day: plan.day, today: plan.day === today,
    driver: { id: Number(d.id), name: d.full_name, status: d.status || null, vehicle: d.vehicle_type || null, open_orders: Number(n) || 0 },
    rows: take.map((o) => ({ id: Number(o.id), order: o.order_number, zone: o.zone || null, status: o.status,
      cash: o.payment_method === 'cod' ? money(o.cod_amount) : null })),
    warnings: warnings.slice(0, 12),
    request: { path: '/orders/bulk-assign', body: { ids: take.map((o) => Number(o.id)), driver_id: Number(d.id), delivery_date: plan.day } },
  };
  return {
    card,
    forClaude: { card_shown: true, action: 'assign_orders', driver: d.full_name, day: plan.day, orders: take.map((o) => o.order_number),
      notes: [...issues, ...warnings.map((w) => (w.code === 'planned_other_day' ? `${w.order} is planned for ${w.day}` : w.code === 'has_driver' ? `${w.order} moves from its current driver` : `${d.full_name} is ${w.code.replace('_', ' ')}`))] },
  };
}

async function cashCard(req, input, head) {
  const f = await findDriver(req.tenantId, input.driver, { activeOnly: false });
  if (f.problem) return noCard(f.problem);
  const d = f.driver;
  const p = await collectPreview(req.tenantId, Number(d.id));
  if (!p.orders.length || !(p.taken_total > 0)) return noCard(`${d.full_name} has no cash to hand in right now.`);
  const simple = !p.shorts.length && !p.left_out.length && !p.case_decided.length;
  let hubs = [];
  try { hubs = (await listWarehouses(req.tenantId)).map((w) => ({ id: Number(w.id), name: w.name })); } catch { hubs = []; }
  const card = {
    kind: 'collect_cash', currency: head.currency, simple,
    driver: { id: Number(d.id), name: d.full_name }, expected: money(p.taken_total), planned: money(p.planned_total), orders: p.orders.length,
    shorts: p.shorts.length, cases: p.left_out.length + p.case_decided.length, hubs, page: `/cod?driver=${Number(d.id)}`,
    request: { path: `/cod/drivers/${Number(d.id)}/collect`, body: { order_ids: p.orders.map((o) => Number(o.id)), charge_shorts: [], charge_handover: true } },
  };
  return {
    card,
    forClaude: { card_shown: true, action: 'collect_cash', driver: d.full_name, cash_to_take_in: money(p.taken_total), currency: head.currency, orders: p.orders.length,
      notes: simple ? ['The person types the amount they counted and confirms on the card.']
        : ['Some orders have short cash or an open merchant case, so the card sends the person to the full count on Cashflow › Driver cash.'] },
  };
}

async function whatsappCard(req, input) {
  const message = String(input.message || '');
  if (!BULK_MESSAGES.includes(message)) return noCard(`Unknown message. Use one of: ${BULK_MESSAGES.join(', ')}.`);
  let date = null;
  if (message === 'delivery_date' && input.date) {
    const plan = await planDay(req.tenantId, input.date);
    if (plan.error) return noCard(`${plan.error}.`);
    date = plan.day;
  }
  const opts = await bulkOptions(req.tenantId);
  if (!opts.connected) return noCard('WhatsApp is not connected for this company yet (Settings › WhatsApp).', { code: 'NOT_CONNECTED' });
  if (!opts.enabled) return noCard('WhatsApp messages are switched off in Settings › WhatsApp.', { code: 'NOT_ENABLED' });
  const m = (opts.messages || []).find((x) => x.key === message);
  if (!m?.approved) return noCard('Meta has not approved this message for the company\'s number yet (Settings › WhatsApp shows where it is).', { code: 'NOT_APPROVED' });

  const { rows, missing } = await findOrders(req, input.order_numbers, MAX_WHATSAPP);
  if (!rows.length) return noCard(`None of these orders were found in this person's warehouses: ${missing.join(', ')}.`);
  const warnings = [];
  const noPhone = rows.filter((o) => !String(o.recipient_phone || '').trim());
  if (noPhone.length) warnings.push({ code: 'no_phone', orders: noPhone.map((o) => o.order_number) });
  if (message === 'on_the_way') {
    const notOut = rows.filter((o) => NOT_OUT_YET.includes(o.status));
    if (notOut.length) warnings.push({ code: 'not_out', orders: notOut.map((o) => o.order_number) });
  }
  const finished = rows.filter((o) => CLOSED.includes(o.status));
  if (finished.length && message !== 'not_delivered') warnings.push({ code: 'finished', orders: finished.map((o) => o.order_number) });
  const card = {
    kind: 'whatsapp_update', message, date, language: opts.language || 'en', text: m.text || '',
    rows: rows.map((o) => ({ id: Number(o.id), order: o.order_number, status: o.status })),
    missing, warnings,
    request: { path: '/whatsapp/bulk', body: { ids: rows.map((o) => Number(o.id)), message, ...(date ? { date } : {}) } },
  };
  return {
    card,
    forClaude: { card_shown: true, action: 'whatsapp_update', message, date, orders: rows.length,
      notes: [missing.length ? `Not found, left out: ${missing.join(', ')}` : null,
        noPhone.length ? `${noPhone.length} orders have no mobile number and will be skipped` : null,
        warnings.some((w) => w.code === 'not_out') ? 'Some orders are not picked up yet' : null].filter(Boolean) },
  };
}

/**
 * Runs one propose_* tool for the person (req) inside a chat. Returns { forClaude, card } where card (with its saved id)
 * is null when nothing can be proposed; forClaude goes back to Claude as the tool result.
 */
export async function runActionTool(req, name, input = {}, { chatId }) {
  const kind = KIND[name];
  if (!kind) return noCard(`Unknown tool ${name}`);
  const access = await accessOf(req);
  const allowed = canChange(req) && (kind === 'collect_cash' ? access.cod : access.orders);
  if (!allowed) return noCard('This person\'s role can\'t make this change. They can ask an admin.', { no_access: true });
  const { tz, currency } = await companyOf(req.tenantId);
  const head = { tz, currency };
  const built = kind === 'assign_orders' ? await assignCard(req, input, head)
    : kind === 'collect_cash' ? await cashCard(req, input, head) : await whatsappCard(req, input);
  if (!built.card) return built;
  const id = await saveCard({ tenantId: req.tenantId, userId: req.user.id, chatId }, kind, built.card);
  return { card: { id, kind, status: 'proposed', card: built.card, result: null }, forClaude: { ...built.forClaude, as_of: wall(tz, Date.now()) } };
}
