/**
 * Traseallo AI, powered by Claude: the one door every Claude call goes through
 * (docs/claude-integration-2026-11/PLAN.md, release AI-0; D207 to D214 approved 2026-11-14).
 *
 * runAi() checks the platform switch, the company's switches and its monthly limit, calls Claude once,
 * records tokens and cost in ai_usage, and returns parsed JSON (structured outputs) or text. It never
 * logs what was sent or received: only counts, model, cost and an error code.
 *
 *   ANTHROPIC_API_KEY  server .env only (never ecosystem.config.js or git). No key = AI is "not available".
 *   AI_ENABLED=false   platform kill switch, no deploy needed.
 *   ANTHROPIC_BASE_URL read by the SDK itself; the local tests point it at a fake Claude.
 *
 * Callers must treat what customers or companies typed as data: put it in the user message, never in
 * `system`, and enforce every rule on the server (the model only drafts or reads).
 */
import Anthropic from '@anthropic-ai/sdk';
import { query, execute } from './database.js';

export const AI_MODELS = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
};

// USD per million tokens, Anthropic list prices (cached 2026-10-06; check before changing plans).
// Cache writes: 1.25x input for the 5 minute cache, 2x for the 1 hour one (see costUsd).
// Haiku 5.5 doubles past 100K prompt tokens: we never send that much.
const PRICES = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};
// Models that take the server side refusal fallback (`fallbacks: 'default'`); Haiku has none
const FALLBACK_MODELS = new Set([AI_MODELS.opus, AI_MODELS.sonnet]);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Every AI feature, one row each (D209: Opus 5.5 during the pilot; the WhatsApp agent will use Haiku 5.5).
 * defaultOn (D211): features a person clicks are on for every company; automatic ones start off.
 * customerData: true once the feature sends customer details (needs the privacy page subprocessor list first).
 */
export const AI_FEATURES = {
  // AI-1: Settings › WhatsApp › Messages, "Draft with AI" (company text only, no customer data)
  // timeoutMs: one try; deadlineMs: the whole call with retries (a retry-after can't stretch it past the page's patience)
  draft_message: { model: AI_MODELS.opus, effort: 'low', maxTokens: 6000, timeoutMs: 20000, deadlineMs: 30000, defaultOn: true, customerData: false },
  // AI-6a: the Traseallo AI assistant panel (how to use Traseallo + setup progress; no orders or money data), streamed
  assistant_chat: { model: AI_MODELS.opus, effort: 'low', maxTokens: 3000, timeoutMs: 60000, deadlineMs: 90000, defaultOn: true, customerData: false },
  // AI-3: New order from a pasted WhatsApp chat or a screenshot (the person attaches it: its customer details are sent)
  order_fill: { model: AI_MODELS.opus, effort: 'low', maxTokens: 2500, timeoutMs: 45000, deadlineMs: 60000, defaultOn: true, customerData: true },
  // AI-4: Imports, match a file's columns from its headers and up to 5 sample rows
  import_columns: { model: AI_MODELS.opus, effort: 'low', maxTokens: 3000, timeoutMs: 40000, deadlineMs: 55000, defaultOn: true, customerData: true },
};

// D210: AI actions per company per calendar month (UTC), by plan. Starting numbers: set from pilot costs.
// Counted: every answer Claude billed (a usable one, and a refused, cut off or unreadable one, so spending has a cap).
// Not counted: calls that never got an answer (busy, timeout, no key) and repair tries inside the same action.
export const AI_MONTHLY_ACTIONS = {
  trial: 50,
  starter: 300,
  growth: 1000,
  professional: 1000,
  enterprise: 5000,
  self_hosted: Infinity,
};

export class AiError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

// What the dashboard shows. Never names the provider's limits or our setup (tenant reply rule).
const MESSAGES = {
  not_configured: 'Traseallo AI isn’t available right now. Please try again later.',
  off: 'Traseallo AI is switched off for your company. An admin can switch it on in Settings.',
  limit: 'You have used this month’s AI actions. They start again on the 1st.',
  busy: 'Traseallo AI is busy right now. Please try again in a minute.',
  timeout: 'Traseallo AI took too long. Please try again.',
  refused: 'Traseallo AI couldn’t write this one. Please change the text and try again.',
  too_long: 'The answer was too long. Please try a shorter text.',
  bad_output: 'Traseallo AI gave an answer we couldn’t use. Please try again.',
  provider_error: 'Traseallo AI isn’t available right now. Please try again later.',
  daily_limit: 'Your company has used today’s Traseallo AI actions. They start again tomorrow.',
  person_limit: 'You have used your Traseallo AI actions for today. They start again tomorrow.',
  paused: 'Traseallo AI is taking a short break. Please try again later.',
};
const fail = (code, status, extra) => new AiError(code, status, MESSAGES[code] || MESSAGES.provider_error, extra);

export const isAiConfigured = () => Boolean(process.env.ANTHROPIC_API_KEY) && process.env.AI_ENABLED !== 'false';

let client = null;
function getClient() {
  // One retry for 429/5xx/connection errors; each feature sets its own timeout per call
  if (!client) client = new Anthropic({ maxRetries: 1, timeout: 60000 });
  return client;
}

/* ── Table (created on first use, like ensureBillingSchema; no foreign keys, as with driver_documents) ── */
let schemaReady = null;
export function ensureAiSchema() {
  if (!schemaReady) {
    schemaReady = execute(`CREATE TABLE IF NOT EXISTS ai_usage (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NULL,
        feature VARCHAR(40) NOT NULL,
        model VARCHAR(60) NOT NULL,
        input_tokens INT NOT NULL DEFAULT 0,
        cache_read_tokens INT NOT NULL DEFAULT 0,
        cache_write_tokens INT NOT NULL DEFAULT 0,
        output_tokens INT NOT NULL DEFAULT 0,
        cost_usd DECIMAL(12,6) NOT NULL DEFAULT 0,
        ok TINYINT(1) NOT NULL DEFAULT 1,
        counts TINYINT(1) NOT NULL DEFAULT 1,
        error_code VARCHAR(40) NULL,
        duration_ms INT NULL,
        request_id VARCHAR(100) NULL,
        created_at DATETIME NOT NULL,
        KEY idx_ai_usage_tenant_time (tenant_id, created_at),
        KEY idx_ai_usage_time (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).catch((e) => {
      schemaReady = null; // try again on the next call
      throw e;
    });
  }
  return schemaReady;
}

/* ── Company switches: settings key 'ai' = { enabled, features: { <feature>: bool } } ── */
export async function getAiSettings(tenantId) {
  const rows = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'ai' LIMIT 1", [tenantId]);
  let raw = {};
  const v0 = rows[0]?.value;
  try { raw = v0 == null ? {} : typeof v0 === 'object' ? v0 : JSON.parse(v0); } catch { raw = {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const features = {};
  for (const [key, f] of Object.entries(AI_FEATURES)) {
    const v = raw.features && typeof raw.features === 'object' ? raw.features[key] : undefined;
    features[key] = typeof v === 'boolean' ? v : f.defaultOn;
  }
  const limits = raw.limits && typeof raw.limits === 'object' && !Array.isArray(raw.limits) ? raw.limits : {};
  return { enabled: raw.enabled !== false, features, limits };
}

export async function saveAiSettings(tenantId, patch = {}) {
  const cur = await getAiSettings(tenantId);
  const next = { enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled, features: { ...cur.features }, limits: { ...cur.limits } };
  // A super admin's own numbers for this company (null clears one); a company admin's PUT /api/ai/settings never sends them
  if (patch.limits && typeof patch.limits === 'object') {
    for (const k of ['monthly', 'daily', 'person_daily']) {
      if (patch.limits[k] === null) next.limits = Object.fromEntries(Object.entries(next.limits).filter(([key]) => key !== k));
      else if (Number.isInteger(patch.limits[k]) && patch.limits[k] >= 0 && patch.limits[k] <= 1000000) next.limits[k] = patch.limits[k];
    }
  }
  if (patch.features && typeof patch.features === 'object') {
    for (const key of Object.keys(AI_FEATURES)) {
      if (typeof patch.features[key] === 'boolean') next.features[key] = patch.features[key];
    }
  }
  const value = JSON.stringify(next);
  await execute(
    'INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE `value` = ?, `type` = ?',
    [tenantId, 'ai', value, 'json', value, 'json'],
  );
  return next;
}

export const monthlyLimit = (plan) => AI_MONTHLY_ACTIONS[plan] ?? AI_MONTHLY_ACTIONS.trial;

/*
 * Limits on top of the monthly count (owner, 2026-11-15: "put limit of the tenant and company to not use the claude too much"):
 *  - a company per day (UTC): 20% of its monthly actions, at least 20, so a month can't go in one day;
 *  - a person per day: AI_PERSON_DAILY (80), so one person, or a script with their login, can't use up the company's actions;
 *  - a company per month in money: AI_COST_PER_ACTION_CAP (US$0.10) times its monthly actions, for the long or screenshot
 *    heavy uses that cost more than an average action (shown as the monthly limit: "used this month's actions");
 *  - the whole platform per day: AI_PLATFORM_DAILY_USD (US$60). Over it every company waits until midnight UTC ("a short
 *    break") and the super admin gets one email that day.
 * A super admin can set a company's monthly, daily and per person numbers, or switch it off (settings key ai: limits).
 */
const envNum = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
export const AI_PERSON_DAILY = () => envNum(process.env.AI_PERSON_DAILY, 80);
export const AI_COST_PER_ACTION_CAP = () => envNum(process.env.AI_COST_PER_ACTION_CAP, 0.10);
export const AI_PLATFORM_DAILY_USD = () => envNum(process.env.AI_PLATFORM_DAILY_USD, 60);
const intOr = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

/** The limits that apply to a company (its plan, unless a super admin set its own numbers) */
export function companyLimits(plan, settings = {}) {
  const own = settings.limits || {};
  const monthly = intOr(own.monthly) ?? monthlyLimit(plan);
  const finite = Number.isFinite(monthly);
  const daily = intOr(own.daily) ?? (finite ? Math.max(20, Math.ceil(monthly * 0.2)) : Infinity);
  const person = intOr(own.person_daily) ?? AI_PERSON_DAILY();
  const costCap = finite ? Math.max(1, monthly * AI_COST_PER_ACTION_CAP()) : Infinity;
  return { monthly, daily, person, costCap };
}

/** This month's and today's use for a company (and one person), and the money spent this month */
export async function usageNow(tenantId, userId = null) {
  await ensureAiSchema();
  const [r] = await query(
    `SELECT COALESCE(SUM(counts = 1), 0) AS month, COALESCE(SUM(counts = 1 AND created_at >= UTC_DATE()), 0) AS today,
            COALESCE(SUM(counts = 1 AND created_at >= UTC_DATE() AND user_id = ?), 0) AS person, COALESCE(SUM(cost_usd), 0) AS cost
       FROM ai_usage WHERE tenant_id = ? AND created_at >= DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-01')`,
    [userId ?? -1, tenantId],
  );
  return { month: Number(r?.month || 0), today: Number(r?.today || 0), person: Number(r?.person || 0), cost: Number(r?.cost || 0) };
}

// The platform's spend today, read at most once a minute; the alert goes once a UTC day
let platformCache = { at: 0, usd: 0 };
let alertedDay = '';
async function platformSpendToday() {
  if (Date.now() - platformCache.at < envNum(process.env.AI_PLATFORM_CACHE_MS, 60000)) return platformCache.usd;
  await ensureAiSchema();
  const [r] = await query('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM ai_usage WHERE created_at >= UTC_DATE()');
  platformCache = { at: Date.now(), usd: Number(r?.usd || 0) };
  return platformCache.usd;
}
async function alertPlatformPause(usd, cap) {
  const day = new Date().toISOString().slice(0, 10);
  if (alertedDay === day) return;
  alertedDay = day;
  try {
    const [{ sendEmail }, { config }] = await Promise.all([import('./email.js'), import('../config.js')]);
    if (!config.superAdminEmail) return;
    await sendEmail({
      to: config.superAdminEmail, sender: 'support',
      subject: `Traseallo AI paused for today: US$${usd.toFixed(2)} spent (cap US$${cap})`,
      html: `<p>Traseallo AI reached the platform's daily spend cap (AI_PLATFORM_DAILY_USD = US$${cap}) on ${day} UTC and is paused for every company until midnight UTC.</p><p>Spent today: US$${usd.toFixed(2)}. GET /api/super-admin/console/ai-usage shows the companies behind it. Raise the cap in the backend .env if this was expected.</p>`,
    });
  } catch (e) { console.error('[ai] pause alert not sent:', e.message); }
}

/**
 * Every check before a call: the platform's daily cap, then the company's month (actions and money), its day, the person's day.
 * count = false (a repair try) checks only the platform. Returns { used, limit } for the remaining count.
 */
async function checkBudget({ tenantId, userId, plan, settings, count = true }) {
  const cap = AI_PLATFORM_DAILY_USD();
  if (cap > 0) {
    const usd = await platformSpendToday();
    if (usd >= cap) { alertPlatformPause(usd, cap); throw fail('paused', 503); }
  }
  const lim = companyLimits(plan, settings);
  const u = await usageNow(tenantId, userId);
  if (!count) return { used: u.month, limit: lim.monthly };
  if (u.month >= lim.monthly || u.cost >= lim.costCap) throw fail('limit', 429, { used: u.month, limit: Number.isFinite(lim.monthly) ? lim.monthly : null });
  if (u.today >= lim.daily) throw fail('daily_limit', 429);
  if (userId && u.person >= lim.person) throw fail('person_limit', 429);
  return { used: u.month, limit: lim.monthly };
}

export async function usedThisMonth(tenantId) {
  await ensureAiSchema();
  const rows = await query(
    "SELECT COUNT(*) AS n FROM ai_usage WHERE tenant_id = ? AND counts = 1 AND created_at >= DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-01')",
    [tenantId],
  );
  return Number(rows[0]?.n || 0);
}

/** What the dashboard needs to show the AI buttons and the count */
export async function aiStatus(tenantId, plan, userId = null) {
  const [settings, u] = await Promise.all([getAiSettings(tenantId), usageNow(tenantId, userId)]);
  const lim = companyLimits(plan, settings);
  const left = (cap, n) => (Number.isFinite(cap) ? Math.max(0, cap - n) : null);
  const today = [left(lim.daily, u.today), userId ? left(lim.person, u.person) : null].filter((v) => v !== null);
  return {
    available: isAiConfigured(),
    enabled: settings.enabled,
    features: settings.features,
    used: u.month,
    limit: Number.isFinite(lim.monthly) ? lim.monthly : null,
    remaining: left(lim.monthly, u.month),
    // what is left today for this person (the company's day and their own, whichever is lower)
    today_left: today.length ? Math.min(...today) : null,
  };
}

/** Super admin: a company's AI switches, its own limits (if any), the limits in force and its use (plan from subscriptions) */
export async function companyAiAdmin(tenantId) {
  const [t] = await query(
    `SELECT t.id, t.name, s.plan FROM tenants t
       LEFT JOIN subscriptions s ON s.tenant_id = t.id AND s.status IN ('active','trialing','trial_expired','past_due','suspended')
      WHERE t.id = ? LIMIT 1`, [tenantId]);
  if (!t) return null;
  const plan = t.plan || 'trial';
  const settings = await getAiSettings(tenantId);
  const lim = companyLimits(plan, settings);
  const fin = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
  return {
    tenant: { id: t.id, name: t.name, plan }, enabled: settings.enabled, features: settings.features, own_limits: settings.limits,
    limits: { monthly: fin(lim.monthly), daily: fin(lim.daily), person_daily: fin(lim.person), cost_cap_usd: fin(lim.costCap) },
    usage: await usageNow(tenantId), platform: { daily_cap_usd: AI_PLATFORM_DAILY_USD() },
  };
}

export function costUsd(model, u = {}) {
  const pr = PRICES[model] || PRICES[AI_MODELS.opus];
  // One hour cache writes cost 2x input, five minute ones 1.25x (the API splits them in usage.cache_creation)
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
  const write5m = (u.cache_creation_input_tokens || 0) - write1h;
  const usd = ((u.input_tokens || 0) * pr.input
    + (u.cache_read_input_tokens || 0) * pr.cacheRead
    + Math.max(0, write5m) * pr.cacheWrite + write1h * pr.input * 2
    + (u.output_tokens || 0) * pr.output) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

async function recordUsage(row) {
  try {
    await ensureAiSchema();
    await execute(
      `INSERT INTO ai_usage (tenant_id, user_id, feature, model, input_tokens, cache_read_tokens, cache_write_tokens,
         output_tokens, cost_usd, ok, counts, error_code, duration_ms, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
      [row.tenantId, row.userId ?? null, row.feature, row.model, row.input || 0, row.cacheRead || 0, row.cacheWrite || 0,
        row.output || 0, row.cost || 0, row.ok ? 1 : 0, row.counts === false ? 0 : 1, row.errorCode ?? null, row.ms ?? null, row.requestId ?? null],
    );
  } catch (e) {
    console.error('[ai] usage not recorded:', e.message);
  }
}

function mapProviderError(e) {
  if (e instanceof Anthropic.APIConnectionTimeoutError || e instanceof Anthropic.APIUserAbortError
    || e?.name === 'AbortError' || e?.name === 'TimeoutError') return fail('timeout', 504);
  if (e instanceof Anthropic.RateLimitError) return fail('busy', 503);
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return fail('not_configured', 503);
  if (e instanceof Anthropic.InternalServerError) return fail('busy', 503);
  if (e instanceof Anthropic.APIConnectionError) return fail('provider_error', 502);
  if (e instanceof Anthropic.BadRequestError) return fail('provider_error', 502, { cause: 'bad_request' });
  if (e instanceof Anthropic.APIError) return fail(e.status === 529 ? 'busy' : 'provider_error', e.status === 529 ? 503 : 502);
  return fail('provider_error', 502);
}

/**
 * One Claude call for one company action.
 *   feature   key of AI_FEATURES
 *   system    fixed instructions (cached); no per request data in here
 *   messages  Anthropic message params; company or customer text goes here, as data
 *   schema    JSON schema for structured outputs (then `data` is the parsed object)
 *   retries   SDK retries on 429/5xx/timeouts (default 1)
 *   count     false for a follow up call inside the same action (a repair try): recorded and billed, not counted
 *   deadlineMs  the whole call, retries included (default: the feature's)
 * Returns { data, text, model, costUsd, used, limit, remaining }. Throws AiError.
 */
export async function runAi({ tenantId, userId = null, plan = 'trial', feature, system, messages, schema = null, retries = 1, count = true, deadlineMs = null }) {
  const f = AI_FEATURES[feature];
  if (!f) throw new Error(`Unknown AI feature: ${feature}`);
  if (!tenantId) throw new Error('runAi needs a tenantId');
  if (!isAiConfigured()) throw fail('not_configured', 503);

  const settings = await getAiSettings(tenantId);
  if (!settings.enabled || !settings.features[feature]) throw fail('off', 403);

  const { used, limit } = await checkBudget({ tenantId, userId, plan, settings, count });

  const params = {
    model: f.model,
    max_tokens: f.maxTokens,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages,
    output_config: { effort: f.effort, ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
  };
  if (FALLBACK_MODELS.has(f.model)) {
    params.betas = [FALLBACK_BETA];
    params.fallbacks = 'default';
  }

  const started = Date.now();
  const base = { tenantId, userId, feature, model: f.model, counts: count };
  let res;
  try {
    // Screens wait on this: one retry at most (none for a repair try), each try capped at the feature's timeout
    res = await getClient().beta.messages.create(params, {
      timeout: f.timeoutMs, maxRetries: retries, signal: AbortSignal.timeout(deadlineMs || f.deadlineMs || f.timeoutMs * 2),
    });
  } catch (e) {
    const err = mapProviderError(e);
    console.error(`[ai] ${feature} tenant ${tenantId}: ${err.code}${e?.status ? ` (${e.status})` : ''}`);
    // No answer came back: not counted
    await recordUsage({ ...base, counts: false, ok: false, errorCode: err.code, ms: Date.now() - started, requestId: e?.request_id || null });
    throw err;
  }

  const model = res.model || f.model;
  const u = res.usage || {};
  const cost = costUsd(model, u);
  const row = {
    ...base, model,
    input: u.input_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, output: u.output_tokens,
    cost, ms: Date.now() - started, requestId: res._request_id || res.id || null,
  };

  // The answer is billed even when we can't use it, so it is recorded either way; only usable answers count
  let problem = null;
  if (res.stop_reason === 'refusal') problem = fail('refused', 422);
  else if (res.stop_reason === 'max_tokens') problem = fail('too_long', 422);
  // With fallbacks, text from a model that declined can come before a `fallback` block: read only what follows the last one
  const blocks = res.content || [];
  const lastFallback = blocks.map((b) => b.type).lastIndexOf('fallback');
  const text = blocks.slice(lastFallback + 1).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  let data = null;
  if (!problem && schema) {
    try { data = JSON.parse(text); } catch { problem = fail('bad_output', 502); }
    if (!problem && (!data || typeof data !== 'object')) problem = fail('bad_output', 502);
  }
  if (!problem && !schema && !text) problem = fail('bad_output', 502);

  // Billed either way: counted unless this is a repair try (count = false)
  await recordUsage({ ...row, ok: !problem, errorCode: problem?.code ?? null });
  if (problem) {
    console.error(`[ai] ${feature} tenant ${tenantId}: ${problem.code} (stop ${res.stop_reason})`);
    throw problem;
  }
  const usedNow = used + (count ? 1 : 0);
  return {
    data, text, model, costUsd: cost,
    used: usedNow,
    limit: Number.isFinite(limit) ? limit : null,
    remaining: Number.isFinite(limit) ? Math.max(0, limit - usedNow) : null,
  };
}

/** Super admin: calls and cost per company for one month ('YYYY-MM', UTC) */
export async function usageByTenant(month) {
  await ensureAiSchema();
  const m = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || '')) ? month : new Date().toISOString().slice(0, 7);
  const from = `${m}-01 00:00:00`;
  const rows = await query(
    `SELECT u.tenant_id, t.name AS tenant_name,
            COUNT(*) AS calls, SUM(u.ok = 1) AS ok_calls, SUM(u.ok = 0) AS failed_calls,
            SUM(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens) AS input_tokens,
            SUM(u.output_tokens) AS output_tokens, ROUND(SUM(u.cost_usd), 4) AS cost_usd,
            MAX(u.created_at) AS last_call
       FROM ai_usage u LEFT JOIN tenants t ON t.id = u.tenant_id
      WHERE u.created_at >= ? AND u.created_at < DATE_ADD(?, INTERVAL 1 MONTH)
      GROUP BY u.tenant_id, t.name
      ORDER BY cost_usd DESC`,
    [from, from],
  );
  const byFeature = await query(
    `SELECT feature, COUNT(*) AS calls, ROUND(SUM(cost_usd), 4) AS cost_usd
       FROM ai_usage WHERE created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 MONTH)
      GROUP BY feature ORDER BY cost_usd DESC`,
    [from, from],
  );
  const num = (v) => Number(v || 0);
  const companies = rows.map((r) => ({
    tenant_id: r.tenant_id, tenant_name: r.tenant_name, calls: num(r.calls), ok_calls: num(r.ok_calls),
    failed_calls: num(r.failed_calls), input_tokens: num(r.input_tokens), output_tokens: num(r.output_tokens),
    cost_usd: num(r.cost_usd), last_call: r.last_call,
  }));
  return {
    month: m,
    available: isAiConfigured(),
    total_calls: companies.reduce((s, c) => s + c.calls, 0),
    total_cost_usd: Math.round(companies.reduce((s, c) => s + c.cost_usd, 0) * 1e4) / 1e4,
    by_feature: byFeature.map((r) => ({ feature: r.feature, calls: num(r.calls), cost_usd: num(r.cost_usd) })),
    companies,
  };
}


/**
 * Streaming variant for chat (AI-6a). Same checks, counting and usage record as runAi; text is handed to onText as it
 * arrives. If Claude's refusal fallback takes over mid answer, onReset() is called so the page can drop what it showed.
 *   system    array of Anthropic system blocks (the caller marks the cached ones)
 *   signal    aborts the call (the person closed the panel)
 * Returns { text, model, costUsd, used, limit, remaining }. Throws AiError.
 */
export async function streamAi({ tenantId, userId = null, plan = 'trial', feature, system, messages, onText, onReset = () => {}, signal = null, tools = null, runTool = null, onTool = () => {}, maxToolRounds = 4 }) {
  const f = AI_FEATURES[feature];
  if (!f) throw new Error(`Unknown AI feature: ${feature}`);
  if (!tenantId) throw new Error('streamAi needs a tenantId');
  if (!isAiConfigured()) throw fail('not_configured', 503);
  const settings = await getAiSettings(tenantId);
  if (!settings.enabled || !settings.features[feature]) throw fail('off', 403);
  const { used, limit } = await checkBudget({ tenantId, userId, plan, settings, count: true });

  const params = {
    model: f.model,
    max_tokens: f.maxTokens,
    system,
    messages,
    output_config: { effort: f.effort },
  };
  // AI-6b: read only tools (lib/ai-tools.js). Claude asks, the server runs them for this company and this person's role,
  // and the answer continues with the results; at most maxToolRounds rounds, one counted question.
  if (tools?.length && runTool) params.tools = tools;
  if (FALLBACK_MODELS.has(f.model)) {
    params.betas = [FALLBACK_BETA];
    params.fallbacks = 'default';
  }
  const signals = [AbortSignal.timeout(f.deadlineMs || f.timeoutMs * 2)];
  if (signal) signals.push(signal);
  const started = Date.now();
  const base = { tenantId, userId, feature, model: f.model, counts: true };
  let text = '';
  let res;
  const sum = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } };
  let cost = 0;
  const toolsUsed = [];
  let convo = messages;
  try {
    for (let round = 0; ; round += 1) {
      const before = text; // the text of earlier rounds survives a fallback in this one
      const stream = getClient().beta.messages.stream({ ...params, messages: convo }, { timeout: f.timeoutMs, maxRetries: 1, signal: AbortSignal.any(signals) });
      stream.on('streamEvent', (ev) => {
        if (ev?.type === 'content_block_start' && ev.content_block?.type === 'fallback') { text = before; onReset(); if (before) onText(before); }
      });
      stream.on('text', (delta) => { text += delta; onText(delta); });
      res = await stream.finalMessage();
      const u = res.usage || {};
      cost += costUsd(res.model || f.model, u);
      for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) sum[k] += u[k] || 0;
      sum.cache_creation.ephemeral_1h_input_tokens += u.cache_creation?.ephemeral_1h_input_tokens || 0;
      sum.cache_creation.ephemeral_5m_input_tokens += u.cache_creation?.ephemeral_5m_input_tokens || 0;
      if (res.stop_reason !== 'tool_use' || !params.tools || round >= maxToolRounds) break;
      // Only what the last model wrote goes back (after a refusal fallback the earlier blocks belong to the other model)
      const blocks = res.content || [];
      const own = blocks.slice(blocks.map((x) => x.type).lastIndexOf('fallback') + 1);
      const results = [];
      for (const call of own.filter((x) => x.type === 'tool_use')) {
        onTool(call.name);
        let out;
        try { out = await runTool(call.name, call.input || {}); } catch (e) { console.error(`[ai] tool ${call.name}:`, e.message); out = { error: 'This data could not be read right now.' }; }
        toolsUsed.push(call.name);
        results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(out ?? null).slice(0, 24000) });
      }
      if (!results.length) break;
      convo = [...convo, { role: 'assistant', content: own }, { role: 'user', content: results }];
      if (text && !/\n\s*$/.test(text)) { text += '\n\n'; onText('\n\n'); }
    }
  } catch (e) {
    const err = signal?.aborted ? fail('timeout', 499, { cancelled: true }) : mapProviderError(e);
    console.error(`[ai] ${feature} tenant ${tenantId}: ${err.code}${e?.status ? ` (${e.status})` : ''}`);
    // A cancelled or failed stream may still have been billed for what was written: recorded, not counted
    await recordUsage({ ...base, counts: false, ok: false, errorCode: err.cancelled ? 'cancelled' : err.code, ms: Date.now() - started });
    throw err;
  }
  const model = res.model || f.model;
  let problem = null;
  if (res.stop_reason === 'refusal') problem = fail('refused', 422);
  else if (!text.trim()) problem = fail('bad_output', 502);
  await recordUsage({
    ...base, model, ok: !problem, errorCode: problem?.code ?? null,
    input: sum.input_tokens, cacheRead: sum.cache_read_input_tokens, cacheWrite: sum.cache_creation_input_tokens, output: sum.output_tokens,
    cost, ms: Date.now() - started, requestId: res._request_id || res.id || null,
  });
  if (problem) throw problem;
  const usedNow = used + 1;
  return {
    text, model, costUsd: cost, cutOff: res.stop_reason === 'max_tokens' || res.stop_reason === 'tool_use', toolsUsed,
    used: usedNow, limit: Number.isFinite(limit) ? limit : null, remaining: Number.isFinite(limit) ? Math.max(0, limit - usedNow) : null,
  };
}
