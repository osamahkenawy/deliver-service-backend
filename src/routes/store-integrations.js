/**
 * /api/store-integrations: store integrations for the company's admins (the API keys route /api/integrations is another file) (docs/integrations-2026-11/PLAN.md, release I1).
 *
 *   GET    /                         every integration (no keys), today's numbers, the plan's limit
 *   POST   /check                    checks a store address and key, connects nothing
 *   POST   /                         checks and connects (plan limit D12, I-D15)
 *   GET    /:id                      one integration with its numbers
 *   PUT    /:id                      settings (who the orders belong to, pickup place, mode, statuses, status back) or a new key
 *   POST   /:id/pause | /:id/resume  stop or start new orders
 *   DELETE /:id                      disconnect: the key is wiped, the history stays
 *   POST   /:id/check-now            checks the store now
 *   GET    /:id/events               activity (newest first, ?before=<id>)
 *   GET    /:id/waiting              store orders waiting for review, and the failed ones
 *   POST   /:id/waiting/:rowId/accept | /skip, POST /:id/waiting/accept-all
 *   POST   /:id/events/:eventId/retry
 *   POST   /salla                    Salla (I5): a link code for one merchant (or the company); the store links itself when
 *                                    the merchant installs Traseallo in Salla and types the code (lib/integrations/salla-events.js)
 *   POST   /:id/salla-code           a new code (the old one stops working): before linking, or after the store removed the app
 *   POST   /sheets/check              Google Sheets (I2): reads a shared sheet (its tabs, the chosen tab's column names, 3 rows)
 *   POST   /sheets                    connects it: tab, matched columns, owner, auto or review, status language, old rows or not
 *   POST   /zoho-books/start          Zoho Books (ZB1): the address of Zoho's approval screen (back to /api/zoho-books/callback)
 *   GET    /:id/books-setup           organizations, VAT taxes and accounts in the company's Zoho Books (?org=)
 *   POST   /:id/books-setup           the organization, taxes, deposit account, start date: makes Traseallo's items and the COD
 *                                      clearing account in Books when missing, then sending starts
 *   POST   /quickbooks/start          QuickBooks (QB1, docs/quickbooks-2026-11/PLAN.md): the address of Intuit's approval screen
 *                                      (back to /api/quickbooks/callback); /:id/books-setup serves both apps (lib/integrations/qb-setup.js)
 *   GET    /:id/books-dry?since=&mode= what would go at once from that date (dry run, QB-D15), counted in Traseallo only
 *   One accounting app per company (QB-D2): QuickBooks or Zoho Books. GET books-setup?since= also counts what would go
 */
import express from 'express';
import { query, execute } from '../lib/database.js';
import { encryptSecret } from '../lib/secrets.js';
import { logAudit } from '../lib/audit.js';
import {
  ensureIntegrationSchema, storeLimitFor, PROVIDERS, PROVIDER_NAMES, logEvent, jsonOf, statusBackOf,
} from '../lib/integrations/schema.js';
import {
  CLIENTS, checkIntegration, loadIntegration, acceptWaiting, skipWaiting, retryEvent,
} from '../lib/integrations/engine.js';
import { StoreError } from '../lib/integrations/http.js';
import { newLinkCode, sallaEnabledFor } from '../lib/integrations/salla.js';
import { sheetsEnabled, sheetsEmail, parseSheetLink, sheetInfo, readTab, ensureOurColumns, sheetLink, SHEET_FIELDS, REQUIRED_FIELDS } from '../lib/integrations/sheets.js';
import { sheetsSkipExisting } from '../lib/integrations/engine.js';
import * as zb from '../lib/integrations/zoho-books.js';
import { booksNumbers, ensureBooksSchema, dryRun, adoptEarlierLinks } from '../lib/integrations/books-sync.js';
import * as qb from '../lib/integrations/quickbooks.js';
import { qbSetupRead, qbSetupSave } from '../lib/integrations/qb-setup.js';
import { isBooks } from '../lib/integrations/ledger.js';
import { syncAccountingAddon, addonTerms, agreementRecord } from '../lib/accounting-addon.js';
import { cashSnapshot, cashAccountsView } from '../lib/integrations/books-cash.js';

const router = express.Router();

const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, ...extra });
const MODES = ['auto', 'review'];
const WOO_STATUSES = ['processing', 'on-hold', 'pending'];

// The plan from the subscription loaded for every request (middleware/plan-gate.js loadSubscription)
async function usage(req) {
  const plan = req.subscription?.plan || 'trial';
  const limit = storeLimitFor(plan);
  // Accounting (Zoho Books, QuickBooks) does not count toward the plan's store integrations (ZB-D1, QB-D2)
  const [r] = await query("SELECT COUNT(*) AS n FROM store_integrations WHERE tenant_id = ? AND state <> 'disconnected' AND provider NOT IN ('zoho_books', 'quickbooks')", [req.tenantId]);
  return { plan, used: Number(r?.n) || 0, limit };
}

/** The keys a provider needs, from the body; null when one is missing */
function credentialsFrom(provider, body) {
  if (provider === 'shopify') {
    const token = String(body.token || '').trim();
    return token ? { token } : null;
  }
  if (provider === 'woocommerce') {
    const key = String(body.key || '').trim();
    const secret = String(body.secret || '').trim();
    return key && secret ? { key, secret } : null;
  }
  return null;
}
const hintOf = (creds) => {
  const v = creds.token || creds.key || '';
  return v ? `…${v.slice(-4)}` : null;
};

async function checkStore(provider, shopIn, creds) {
  const client = CLIENTS[provider];
  const shop = client.normalizeShop(shopIn);
  if (!shop) {
    throw new StoreError('BAD_ADDRESS', provider === 'shopify'
      ? 'Enter the store address that ends with .myshopify.com'
      : 'Enter the store address starting with https://');
  }
  const info = await client.verify({ shop, ...creds });
  return { shop, ...info };
}

/** Settings from a body, checked against this company's merchants and pickup places */
async function settingsFrom(tenantId, body, current = {}) {
  const out = {};
  if ('client_id' in body) {
    const id = Number(body.client_id) || null;
    if (id) {
      const [c] = await query('SELECT id FROM clients WHERE id = ? AND tenant_id = ?', [id, tenantId]);
      if (!c) throw new StoreError('BAD_MERCHANT', 'This merchant is not one of yours');
    }
    out.client_id = id;
  }
  if ('pickup_warehouse_id' in body) {
    const id = Number(body.pickup_warehouse_id) || null;
    if (id) {
      const [w] = await query('SELECT id FROM warehouses WHERE id = ? AND tenant_id = ?', [id, tenantId]).catch(() => []);
      if (!w) throw new StoreError('BAD_PLACE', 'This pickup place is not one of yours');
    }
    out.pickup_warehouse_id = id;
  }
  if ('mode' in body) {
    if (!MODES.includes(body.mode)) throw new StoreError('BAD_MODE', 'mode is auto or review');
    out.mode = body.mode;
  }
  if ('statuses' in body) {
    const list = (Array.isArray(body.statuses) ? body.statuses : []).filter((s) => WOO_STATUSES.includes(s));
    out.statuses = JSON.stringify(list.length ? [...new Set(list)] : ['processing']);
  }
  if ('status_back' in body && body.status_back && typeof body.status_back === 'object') {
    const was = statusBackOf(current);
    const sb = body.status_back;
    out.status_back = JSON.stringify({
      picked_up: 'picked_up' in sb ? !!sb.picked_up : was.picked_up,
      delivered: 'delivered' in sb ? !!sb.delivered : was.delivered,
      problems: 'problems' in sb ? !!sb.problems : was.problems,
      notify_customer: 'notify_customer' in sb ? !!sb.notify_customer : was.notify_customer,
    });
  }
  return out;
}

const publicRow = (i, extra = {}) => ({
  id: i.id, provider: i.provider, provider_name: PROVIDER_NAMES[i.provider] || i.provider, shop: i.shop, name: i.name,
  currency: i.currency, key_hint: i.key_hint, client_id: i.client_id, pickup_warehouse_id: i.pickup_warehouse_id,
  mode: i.mode, statuses: jsonOf(i.statuses, ['processing']), status_back: statusBackOf(i), state: i.state,
  since: i.since, last_check_at: i.last_check_at, last_ok_at: i.last_ok_at, fail_count: i.fail_count,
  last_error: i.last_error, last_error_code: i.last_error_code, created_at: i.created_at,
  ...(i.provider === 'salla' ? { link_code: i.link_code || null } : {}),
  ...(i.provider === 'sheets' ? sheetPublic(i) : {}),
  ...(isBooks(i.provider) ? booksPublic(i) : {}), ...extra,
});
function booksPublic(i) {
  const c = jsonOf(i.config, {}) || {};
  const quick = i.provider === 'quickbooks';
  return { books: { org_id: c.org_id || null, org_name: c.org_name || null, currency: c.currency || null, since: c.since || null,
    tax_std: c.tax_std || null, tax_zero: c.tax_zero || null, tax_std_name: c.tax_std_name || null, tax_zero_name: c.tax_zero_name || null,
    deposit_account_id: c.deposit_account_id || null, deposit_name: c.deposit_name || null, place_default: c.place_default || null,
    clearing_name: c.clearing_name || null, invoice_mode: c.invoice_mode === 'order' ? 'order' : 'period', cod_on: !!c.cod_on, cod_since: c.cod_since || null, cod_payable_id: c.cod_payable_id || null, cod_payable_name: c.cod_payable_name || null,
    cod_cash_id: c.cod_cash_id || null, cod_cash_name: c.cod_cash_name || null, payout_bank_id: c.payout_bank_id || null, payout_bank_name: c.payout_bank_name || null,
    cash_started_at: c.cod_opening?.at || null, driver_accounts: Object.keys(c.driver_accounts || {}).length, hub_accounts: Object.keys(c.hub_accounts || {}).length,
    data_center: quick ? null : (String(i.shop || '').replace('https://www.zohoapis.', '') || null),
    // Connected before ZB2g: no permission for expenses yet (the page asks to connect again)
    needs_expenses_scope: !quick && !!i.credentials && (Number(zb.credsOfBooks(i)?.scope_v) || 1) < zb.scopeNeeded(c),
    // QuickBooks (QB1): the company id, sandbox or production, the country, the income account of Traseallo's items
    ...(quick ? { company_id: c.org_id || String(i.shop || '') || null, environment: (i.credentials && qb.credsOfQb(i)?.env) || null, country: c.country || null,
      us: !!c.us, no_tax: !!c.no_tax, income_account_id: c.income_account_id || null, income_name: c.income_name || null } : {}) } };
}
function sheetPublic(i) {
  const c = jsonOf(i.config, {}) || {};
  return { sheet: { tab: c.tab || null, columns: c.columns || {}, lang: c.lang || 'en', title: c.title || null, link: sheetLink(i.shop, c.gid ?? null) } };
}

async function numbersFor(tenantId, ids) {
  if (!ids.length) return new Map();
  const rows = await query(
    `SELECT integration_id,
            SUM(state = 'created' AND created_at >= CURDATE()) AS today,
            SUM(state = 'created' AND created_at >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)) AS week,
            SUM(state = 'waiting') AS waiting,
            SUM(state = 'failed') AS failed
       FROM store_integration_orders WHERE tenant_id = ? AND integration_id IN (${ids.map(() => '?').join(',')})
      GROUP BY integration_id`, [tenantId, ...ids]);
  return new Map(rows.map((r) => [r.integration_id, {
    today: Number(r.today) || 0, week: Number(r.week) || 0, waiting: Number(r.waiting) || 0, failed: Number(r.failed) || 0,
  }]));
}

async function namesFor(tenantId, rows) {
  const cids = [...new Set(rows.map((r) => r.client_id).filter(Boolean))];
  const wids = [...new Set(rows.map((r) => r.pickup_warehouse_id).filter(Boolean))];
  const clients = cids.length ? await query(`SELECT id, COALESCE(NULLIF(company_name, ''), full_name) AS name FROM clients WHERE tenant_id = ? AND id IN (${cids.map(() => '?').join(',')})`, [tenantId, ...cids]) : [];
  const places = wids.length ? await query(`SELECT id, name FROM warehouses WHERE tenant_id = ? AND id IN (${wids.map(() => '?').join(',')})`, [tenantId, ...wids]).catch(() => []) : [];
  return { clients: new Map(clients.map((c) => [c.id, c.name])), places: new Map(places.map((p) => [p.id, p.name])) };
}

router.use(async (_req, res, next) => {
  try { await ensureIntegrationSchema(); next(); } catch (e) {
    console.error('[integrations] schema:', e.message);
    fail(res, 500, 'SERVER', 'Integrations are not ready. Try again.');
  }
});

router.get('/', async (req, res) => {
  try {
    const rows = await query("SELECT * FROM store_integrations WHERE tenant_id = ? AND state <> 'disconnected' ORDER BY id", [req.tenantId]);
    const nums = await numbersFor(req.tenantId, rows.map((r) => r.id));
    const names = await namesFor(req.tenantId, rows);
    res.json({
      success: true,
      data: rows.map((r) => publicRow(r, {
        numbers: nums.get(r.id) || { today: 0, week: 0, waiting: 0, failed: 0 },
        client_name: r.client_id ? names.clients.get(r.client_id) || null : null,
        pickup_name: r.pickup_warehouse_id ? names.places.get(r.pickup_warehouse_id) || null : null,
      })),
      usage: await usage(req),
      providers: [...PROVIDERS, ...(sallaEnabledFor(req.tenantId) ? ['salla'] : []), ...(sheetsEnabled() ? ['sheets'] : []),
        ...(zb.booksEnabledFor(req.tenantId) ? ['zoho_books'] : []), ...(qb.qbEnabledFor(req.tenantId) ? ['quickbooks'] : [])],
      sheets_email: sheetsEnabled() ? sheetsEmail() : null,
    });
  } catch (e) {
    console.error('[integrations] list:', e.message);
    fail(res, 500, 'SERVER', 'Could not load integrations');
  }
});

router.post('/check', async (req, res) => {
  const provider = String(req.body?.provider || '');
  if (!PROVIDERS.includes(provider)) return fail(res, 400, 'PROVIDER', 'Unknown integration');
  const creds = credentialsFrom(provider, req.body || {});
  if (!creds) return fail(res, 400, 'MISSING_KEY', 'Enter the key');
  try {
    const info = await checkStore(provider, req.body?.shop, creds);
    res.json({ success: true, data: { shop: info.shop, name: info.name, currency: info.currency } });
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    fail(res, code === 'SERVER' ? 500 : 400, code, e instanceof StoreError ? e.message : 'Could not check the store');
  }
});

router.post('/', async (req, res) => {
  const body = req.body || {};
  const provider = String(body.provider || '');
  if (!PROVIDERS.includes(provider)) return fail(res, 400, 'PROVIDER', 'Unknown integration');
  const creds = credentialsFrom(provider, body);
  if (!creds) return fail(res, 400, 'MISSING_KEY', 'Enter the key');
  try {
    const u = await usage(req);
    if (u.limit != null && u.used >= u.limit) {
      return fail(res, 403, 'PLAN_LIMIT', `Your plan includes ${u.limit} store integration${u.limit === 1 ? '' : 's'}`, { usage: u });
    }
    const info = await checkStore(provider, body.shop, creds);
    const [dup] = await query("SELECT id FROM store_integrations WHERE tenant_id = ? AND provider = ? AND shop = ? AND state <> 'disconnected'", [req.tenantId, provider, info.shop]);
    if (dup) return fail(res, 409, 'ALREADY_CONNECTED', 'This store is connected already', { id: dup.id });
    const settings = await settingsFrom(req.tenantId, { mode: 'auto', ...body });
    // "Also bring open orders from the last 3 days" (I-D5)
    const days = body.bring_days ? Math.min(7, Math.max(0, Number(body.bring_days) || 0)) : 0;
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);
    const r = await execute(
      `INSERT INTO store_integrations (tenant_id, provider, shop, name, currency, credentials, key_hint, client_id, pickup_warehouse_id,
         mode, statuses, status_back, state, since, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [req.tenantId, provider, info.shop, String(info.name || '').slice(0, 190) || null, info.currency || null,
        encryptSecret(JSON.stringify(creds)), hintOf(creds), settings.client_id ?? null, settings.pickup_warehouse_id ?? null,
        settings.mode || 'auto', settings.statuses || JSON.stringify(['processing']),
        settings.status_back || JSON.stringify({ picked_up: true, delivered: true, problems: true, notify_customer: false }),
        since, req.user?.id || null]);
    const [integ] = await query('SELECT * FROM store_integrations WHERE id = ?', [r.insertId]);
    await logEvent(integ, { kind: 'connected', message: `Connected ${PROVIDER_NAMES[provider]} ${integ.name || integ.shop}`, detail: { by: req.user?.full_name || null, days } });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id || null, action: 'integration.connected', entityType: 'integration', entityId: integ.id,
      newValue: { provider, shop: integ.shop, client_id: integ.client_id, mode: integ.mode }, ip: req.ip }).catch(() => {});
    // The first check right away, in the background
    checkIntegration(integ).catch((e) => console.error('[integrations] first check:', e.message));
    res.status(201).json({ success: true, data: publicRow(integ), usage: await usage(req) });
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    if (code === 'SERVER') console.error('[integrations] connect:', e.message);
    fail(res, code === 'SERVER' ? 500 : 400, code, e instanceof StoreError ? e.message : 'Could not connect the store');
  }
});

/* ── Salla (I5): the company makes a code, the merchant types it when installing Traseallo in Salla ── */

async function freshCode() {
  for (let i = 0; i < 5; i += 1) {
    const code = newLinkCode();
    const [hit] = await query('SELECT id FROM store_integrations WHERE link_code = ?', [code]);
    if (!hit) return code;
  }
  throw new Error('no free link code');
}

router.post('/salla', async (req, res) => {
  try {
    if (!sallaEnabledFor(req.tenantId)) return fail(res, 403, 'NOT_AVAILABLE', 'Salla is not open for your company yet');
    const u = await usage(req);
    if (u.limit != null && u.used >= u.limit) {
      return fail(res, 403, 'PLAN_LIMIT', `Your plan includes ${u.limit} store integration${u.limit === 1 ? '' : 's'}`, { usage: u });
    }
    const body = req.body || {};
    // A merchant's store (client_id), or the company's own (from a pickup place, or its main address when none)
    const settings = await settingsFrom(req.tenantId, { mode: 'auto', ...body });
    const code = await freshCode();
    const r = await execute(
      `INSERT INTO store_integrations (tenant_id, provider, shop, name, link_code, client_id, pickup_warehouse_id, mode, statuses, status_back,
         state, since, created_by)
       VALUES (?, 'salla', '', NULL, ?, ?, ?, ?, NULL, ?, 'pending', NOW(), ?)`,
      [req.tenantId, code, settings.client_id ?? null, settings.pickup_warehouse_id ?? null, settings.mode || 'auto',
        JSON.stringify({ picked_up: true, delivered: true, problems: true, notify_customer: false }), req.user?.id || null]);
    const [integ] = await query('SELECT * FROM store_integrations WHERE id = ?', [r.insertId]);
    await logEvent(integ, { kind: 'salla_code', message: 'Made a link code for Salla', detail: { by: req.user?.full_name || null } });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id || null, action: 'integration.salla_code', entityType: 'integration', entityId: integ.id,
      newValue: { provider: 'salla', client_id: integ.client_id, mode: integ.mode }, ip: req.ip }).catch(() => {});
    const names = await namesFor(req.tenantId, [integ]);
    res.status(201).json({ success: true, data: publicRow(integ, {
      client_name: integ.client_id ? names.clients.get(integ.client_id) || null : null,
      pickup_name: integ.pickup_warehouse_id ? names.places.get(integ.pickup_warehouse_id) || null : null,
    }), usage: await usage(req) });
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    if (code === 'SERVER') console.error('[integrations] salla code:', e.message);
    fail(res, code === 'SERVER' ? 500 : 400, code, e instanceof StoreError ? e.message : 'Could not make the code');
  }
});

/* ── Google Sheets (I2) ── */

function sheetColumns(input, headers) {
  const out = {};
  for (const f of SHEET_FIELDS) {
    const h = input?.[f];
    if (h && headers.includes(String(h))) out[f] = String(h);
  }
  return out;
}

async function openSheet(body, { tabRequired = false } = {}) {
  if (!sheetsEnabled()) throw new StoreError('NOT_AVAILABLE', 'Google Sheets is not open yet');
  const link = parseSheetLink(body.url);
  if (!link) throw new StoreError('BAD_ADDRESS', 'Paste the link of the Google sheet (it starts with https://docs.google.com/spreadsheets/)');
  const info = await sheetInfo(link.id);
  const want = body.tab ? info.tabs.find((t) => t.title === String(body.tab)) : info.tabs.find((t) => t.id === link.gid) || info.tabs[0];
  if (!want) throw new StoreError(tabRequired ? 'BAD_TAB' : 'NOT_FOUND', 'This tab is not in the sheet');
  return { link, info, tab: want };
}

router.post('/sheets/check', async (req, res) => {
  try {
    const { link, info, tab } = await openSheet(req.body || {});
    const { headers, rows } = await readTab(link.id, tab.title);
    res.json({ success: true, data: { id: link.id, title: info.title, tabs: info.tabs, tab: tab.title, headers: headers.filter(Boolean),
      sample: rows.slice(0, 3).map((r) => r.cells), rows: rows.length } });
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    if (code === 'SERVER') console.error('[integrations] sheets check:', e.message);
    fail(res, code === 'SERVER' ? 500 : 400, code, e instanceof StoreError ? e.message : 'Could not read the sheet', { email: sheetsEmail() });
  }
});

router.post('/sheets', async (req, res) => {
  const body = req.body || {};
  try {
    const u = await usage(req);
    if (u.limit != null && u.used >= u.limit) {
      return fail(res, 403, 'PLAN_LIMIT', `Your plan includes ${u.limit} store integration${u.limit === 1 ? '' : 's'}`, { usage: u });
    }
    const { link, info, tab } = await openSheet(body, { tabRequired: true });
    const { headers } = await readTab(link.id, tab.title);
    const columns = sheetColumns(body.columns, headers);
    const missing = REQUIRED_FIELDS.filter((f) => !columns[f]);
    if (missing.length) return fail(res, 400, 'MISSING_COLUMNS', 'Match the customer name, phone and address columns', { missing });
    const [dup] = await query("SELECT id FROM store_integrations WHERE tenant_id = ? AND provider = 'sheets' AND shop = ? AND JSON_UNQUOTE(JSON_EXTRACT(config, '$.tab')) = ? AND state <> 'disconnected'",
      [req.tenantId, link.id, tab.title]);
    if (dup) return fail(res, 409, 'ALREADY_CONNECTED', 'This tab of the sheet is connected already', { id: dup.id });
    // Writing our 3 column names is also the Editor check: a Viewer share stops here with NOT_SHARED
    await ensureOurColumns(link.id, tab.title, headers);
    const settings = await settingsFrom(req.tenantId, { mode: 'auto', ...body });
    const config = { tab: tab.title, gid: tab.id ?? null, columns, lang: body.lang === 'ar' ? 'ar' : 'en', title: info.title };
    const r = await execute(
      `INSERT INTO store_integrations (tenant_id, provider, shop, name, credentials, client_id, pickup_warehouse_id, mode, status_back, config, state, since, created_by)
       VALUES (?, 'sheets', ?, ?, ?, ?, ?, ?, ?, ?, 'active', NOW(), ?)`,
      [req.tenantId, link.id, `${info.title} › ${tab.title}`.slice(0, 190), encryptSecret(JSON.stringify({ sheet: link.id })),
        settings.client_id ?? null, settings.pickup_warehouse_id ?? null, settings.mode || 'auto',
        JSON.stringify({ picked_up: true, delivered: true, problems: true, notify_customer: false }), JSON.stringify(config), req.user?.id || null]);
    const [integ] = await query('SELECT * FROM store_integrations WHERE id = ?', [r.insertId]);
    const skipped = body.bring_existing ? 0 : await sheetsSkipExisting(integ);
    await logEvent(integ, { kind: 'connected', message: `Connected Google Sheets ${integ.name}`, detail: { by: req.user?.full_name || null, skipped } });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id || null, action: 'integration.connected', entityType: 'integration', entityId: integ.id,
      newValue: { provider: 'sheets', sheet: link.id, tab: tab.title, client_id: integ.client_id, mode: integ.mode }, ip: req.ip }).catch(() => {});
    checkIntegration(integ).catch((e) => console.error('[integrations] first sheet check:', e.message));
    res.status(201).json({ success: true, data: publicRow(integ), usage: await usage(req), skipped });
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    if (code === 'SERVER') console.error('[integrations] sheets connect:', e.message);
    fail(res, code === 'SERVER' ? 500 : 400, code, e instanceof StoreError ? e.message : 'Could not connect the sheet', { email: sheetsEmail() });
  }
});

/* ── Zoho Books (ZB1) ── */

/** One accounting app per company (QB-D2): the other app, connected (or waiting for its setup), or none */
async function otherBooks(tenantId, provider) {
  const [row] = await query("SELECT id, provider FROM store_integrations WHERE tenant_id = ? AND provider IN ('zoho_books', 'quickbooks') AND provider <> ? AND state <> 'disconnected' LIMIT 1", [tenantId, provider]);
  return row || null;
}

router.post('/zoho-books/start', async (req, res) => {
  if (!zb.booksEnabledFor(req.tenantId)) return fail(res, 403, 'NOT_AVAILABLE', 'Zoho Books is not open for your company yet');
  if (await otherBooks(req.tenantId, 'zoho_books')) return fail(res, 409, 'OTHER_BOOKS', 'QuickBooks is connected. Disconnect it first: one accounting app per company');
  // The nonce in the state is also this browser's cookie (checked on Zoho's way back, routes/zoho-books-callback.js)
  const nonce = zb.newNonce();
  res.cookie('zb_nonce', nonce, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/api/zoho-books', maxAge: 15 * 60 * 1000 });
  res.json({ success: true, data: { url: zb.authorizeUrl(zb.makeState(req.tenantId, req.user?.id, nonce)) } });
});

/* ── QuickBooks (QB1) ── */

router.post('/quickbooks/start', async (req, res) => {
  if (!qb.qbEnabledFor(req.tenantId)) return fail(res, 403, 'NOT_AVAILABLE', 'QuickBooks is not open for your company yet');
  if (await otherBooks(req.tenantId, 'quickbooks')) return fail(res, 409, 'OTHER_BOOKS', 'Zoho Books is connected. Disconnect it first: one accounting app per company');
  // The nonce in the state is also this browser's cookie (checked on Intuit's way back, routes/quickbooks-callback.js)
  const nonce = qb.newNonce();
  res.cookie('qb_nonce', nonce, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/api/quickbooks', maxAge: 15 * 60 * 1000 });
  res.json({ success: true, data: { url: qb.authorizeUrl(qb.makeState(req.tenantId, req.user?.id, nonce)) } });
});

async function ownBooks(req, res) {
  const integ = await own(req, res);
  if (!integ) return null;
  if (!isBooks(integ.provider)) { fail(res, 400, 'PROVIDER', 'Not an accounting connection'); return null; }
  return integ;
}

router.get('/:id/books-setup', async (req, res) => {
  try {
    const integ = await ownBooks(req, res);
    if (!integ) return;
    // What the first setup asks the company to agree to before the accounting connector add-on is charged (QB-D26)
    const addonTermsNow = await addonTerms(req.tenantId, integ).catch(() => ({ needed: false }));
    if (integ.provider === 'quickbooks') {
      return res.json({ success: true, data: { ...(await qbSetupRead(integ, { since: req.query.since })), config: booksPublic(integ).books, addon_terms: addonTermsNow } });
    }
    const orgs = await zb.organizations(integ);
    const cfg = jsonOf(integ.config, {}) || {};
    const org = String(req.query.org || cfg.org_id || (orgs.find((o) => o.is_default) || orgs[0])?.id || '');
    const [taxes, accounts] = org ? await Promise.all([zb.taxes(integ, org), zb.accounts(integ, org)]) : [[], []];
    // ZB2c: each driver and hub with its account, the accounts they can go to, and (before the start) what the start would send
    // Cash and bank accounts only (Zoho refuses tax and system accounts in journals: "Involved account types are not
    // applicable", Velora Nov 16), never Undeposited Funds; an account already chosen stays in the list
    const kept = [...Object.values(cfg.driver_accounts || {}), ...Object.values(cfg.hub_accounts || {})].map(String);
    const holders = accounts.filter((a) => (['bank', 'cash'].includes(a.type) && !/undeposited/i.test(a.name)) || kept.includes(a.id));
    const cash = { ...(await cashAccountsView(integ, cfg, holders)), holders, started_at: cfg.cod_opening?.at || null };
    if (!cfg.cod_opening?.at) {
      const snap = await cashSnapshot(integ);
      cash.start = { drivers: snap.drivers, advances: snap.advances, hubs: snap.hubs, started: snap.started, received_unpaid: snap.received_unpaid, owed: snap.owed };
    }
    // Weekly or monthly invoices on (lib/period-invoices.js switch day): the setup asks which invoices go to Books (ZB2f)
    const [sw] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'period_invoices_from'", [req.tenantId]).catch(() => []);
    // What would go at once from the start date asked for (QB-D15), counted in Traseallo
    const sinceAsked = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.since || '')) ? String(req.query.since) : cfg.since;
    const dry = await dryRun(integ, cfg, sinceAsked).catch((e) => { console.error('[integrations] dry run:', e.message); return null; });
    res.json({ success: true, data: { organizations: orgs, org_id: org, taxes, accounts: accounts.filter((a) => ['bank', 'cash'].includes(a.type)),
      liabilities: accounts.filter((a) => /liability/.test(a.type) && a.type !== 'accounts_payable'), cash, period_invoices: !!sw?.value, config: booksPublic(integ).books, dry,
      addon_terms: addonTermsNow } });
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    if (code === 'SERVER') console.error('[integrations] books setup read:', e.message);
    fail(res, code === 'SERVER' ? 500 : 400, code, e instanceof StoreError ? e.message : 'Could not read Zoho Books');
  }
});

/** What would go at once from a start date (QB-D15): counted in Traseallo only, no call to the app (the setup asks it as the date
 *  or the invoice choice changes, without reading the app again) */
router.get('/:id/books-dry', async (req, res) => {
  try {
    const integ = await ownBooks(req, res);
    if (!integ) return;
    const cfg = jsonOf(integ.config, {}) || {};
    const mode = ['order', 'period'].includes(String(req.query.mode || '')) ? String(req.query.mode) : cfg.invoice_mode;
    res.json({ success: true, data: await dryRun(integ, { ...cfg, invoice_mode: mode }, req.query.since) });
  } catch (e) {
    console.error('[integrations] books dry run:', e.message);
    fail(res, 500, 'SERVER', 'Could not count');
  }
});

router.post('/:id/books-setup', async (req, res) => {
  try {
    const integ = await ownBooks(req, res);
    if (!integ) return;
    const b = req.body || {};
    // The accounting connector add-on is never charged without the company's agreement (QB-D26): the first setup asks for it
    // when the add-on would be charged (now or from the first paid month); nothing is made in the accounting app without it
    const terms = await addonTerms(req.tenantId, integ);
    if (terms.needed && b.accept_addon !== true) {
      const per = terms.cycle === 'yearly' ? `${terms.amount} ${terms.currency} a year` : `${terms.monthly} ${terms.currency} a month`;
      return fail(res, 409, 'ADDON_TERMS', `Agree to the accounting connector price first (${per})`, { addon_terms: terms });
    }
    const agreed = terms.needed ? agreementRecord(terms, req.user) : null;
    const keepAgreement = async (row) => {
      if (!agreed) return;
      await logAudit({ tenantId: req.tenantId, userId: req.user?.id || null, action: 'billing.addon_agreed', entityType: 'integration',
        entityId: row.id, newValue: { provider: row.provider, ...agreed }, ip: req.ip }).catch(() => {});
    };
    if (integ.provider === 'quickbooks') {
      // QuickBooks (QB1): its own checks and accounts (lib/integrations/qb-setup.js), then saved and logged as Zoho Books is
      const { config: qbConfigSaved, orgName, currency } = await qbSetupSave(integ, b);
      if (agreed) qbConfigSaved.addon_agreed = agreed;
      const firstQb = integ.state === 'setup';
      await execute("UPDATE store_integrations SET config = ?, name = ?, currency = ?, state = IF(state = 'setup', 'active', state), since = IF(state = 'setup', NOW(), since) WHERE id = ?",
        [JSON.stringify(qbConfigSaved), String(orgName || 'QuickBooks').slice(0, 190), currency || null, integ.id]);
      const [freshQb] = await query('SELECT * FROM store_integrations WHERE id = ?', [integ.id]);
      await logEvent(freshQb, { kind: firstQb ? 'connected' : 'settings_changed', message: firstQb ? `Connected QuickBooks ${orgName}` : 'Settings were changed',
        detail: { by: req.user?.full_name || null, since: qbConfigSaved.since } });
      await logAudit({ tenantId: req.tenantId, userId: req.user?.id || null, action: firstQb ? 'integration.connected' : 'integration.updated', entityType: 'integration',
        entityId: integ.id, newValue: { provider: 'quickbooks', company: qbConfigSaved.org_id, since: qbConfigSaved.since }, ip: req.ip }).catch(() => {});
      await keepAgreement(freshQb);
      await ensureBooksSchema();
      // Connected again after a Disconnect: what was sent to this QuickBooks company stays known (never sent twice)
      if (firstQb) await adoptEarlierLinks(freshQb, qbConfigSaved.org_id);
      checkIntegration(freshQb).catch((e) => console.error('[integrations] first QuickBooks run:', e.message));
      // The accounting connector add-on starts with the first setup (QB-D19; never throws, the hourly check catches up)
      if (firstQb) syncAccountingAddon(req.tenantId, 'QuickBooks connected');
      return res.json({ success: true, data: publicRow(freshQb) });
    }
    const orgs = await zb.organizations(integ);
    const org = orgs.find((o) => o.id === String(b.org_id || ''));
    if (!org) return fail(res, 400, 'BAD_ORG', 'Choose one of your Zoho Books organizations');
    const [taxes, accounts] = await Promise.all([zb.taxes(integ, org.id), zb.accounts(integ, org.id)]);
    const taxStd = b.tax_std ? taxes.find((t) => t.id === String(b.tax_std)) : null;
    const taxZero = b.tax_zero ? taxes.find((t) => t.id === String(b.tax_zero)) : null;
    if (b.tax_std && !taxStd) return fail(res, 400, 'BAD_TAX', 'Choose one of the taxes in Zoho Books');
    const deposit = accounts.find((a) => a.id === String(b.deposit_account_id || '') && ['bank', 'cash'].includes(a.type));
    if (!deposit) return fail(res, 400, 'BAD_ACCOUNT', 'Choose the bank or cash account payments go into');
    const since = /^\d{4}-\d{2}-\d{2}$/.test(String(b.since || '')) ? String(b.since) : new Date().toISOString().slice(0, 10);
    // Traseallo's items and the COD clearing account (a cash account: Books only takes payments into cash or bank, ZB-D7)
    const itemTax = taxStd?.id || null;
    const items = {
      fee: await zb.ensureItem(integ, org.id, 'Delivery fee', itemTax),
      failed: await zb.ensureItem(integ, org.id, 'Failed delivery charge', itemTax),
      other: await zb.ensureItem(integ, org.id, 'Other charge', itemTax),
    };
    const CLEARING = 'Traseallo COD clearing';
    let clearing = accounts.find((a) => a.name === CLEARING);
    const clearingId = clearing ? clearing.id : await zb.createAccount(integ, org.id, CLEARING, 'cash');
    // COD and merchant payouts (ZB2, ZB-D13): the liability the merchants' COD is owed on, the cash account hand ins go to,
    // the account bank payouts leave from; 'new' makes Traseallo's own. A driver closing's COD waits in "Traseallo driver
    // closings" until driver pay (ZB3) empties it
    const cod = {};
    if (b.cod_on) {
      const pick = async (value, okTypes, newName, newType, label) => {
        if (value === 'new') {
          const had = accounts.find((a) => a.name === newName);
          return had ? had.id : zb.createAccount(integ, org.id, newName, newType);
        }
        const a = accounts.find((x) => x.id === String(value || '') && okTypes(x.type));
        if (!a) throw new StoreError('BAD_ACCOUNT', `Choose ${label}`);
        return a.id;
      };
      const was = jsonOf(integ.config, {}) || {};
      cod.cod_payable_id = await pick(b.cod_payable_id, (t) => /liability/.test(t) && t !== 'accounts_payable', 'COD payable to merchants', 'other_current_liability', 'the account the merchants\' COD is owed on');
      // ZB2c: the cash is on each hub's and driver's own account; the ZB2 cash account is only kept (its journals move out at the start)
      if (b.cod_cash_id) cod.cod_cash_id = await pick(b.cod_cash_id, (t) => ['cash', 'bank'].includes(t), 'Traseallo COD cash', 'cash', 'the cash account COD handed in goes to');
      cod.payout_bank_id = b.payout_bank_id ? await pick(b.payout_bank_id, (t) => ['cash', 'bank'].includes(t), 'Traseallo payouts', 'bank', 'the account payouts leave from') : was.payout_bank_id;
      if (!cod.payout_bank_id) throw new StoreError('BAD_ACCOUNT', 'Choose the bank account payouts and bank deposits go to');
      // The account of each driver and hub: one of the company's cash, bank or current asset accounts, or 'new' (made when
      // first needed); one account is one driver's or one hub's only
      const keptIds = [...Object.values(was.driver_accounts || {}), ...Object.values(was.hub_accounts || {})].map(String);
      const holders = accounts.filter((a) => (['bank', 'cash'].includes(a.type) && !/undeposited/i.test(a.name)) || keptIds.includes(a.id)).map((a) => a.id);
      const mapOf = (given, kept, label) => {
        const out = { ...(kept || {}) };
        for (const [k, v] of Object.entries(given && typeof given === 'object' ? given : {})) {
          if (!/^\d+$/.test(k)) continue;
          if (v === 'new' || v === '' || v == null) { out[k] = 'new'; continue; }
          if (!holders.includes(String(v)) || [cod.cod_payable_id, cod.payout_bank_id, was.clearing_account_id].includes(String(v))) throw new StoreError('BAD_ACCOUNT', `Choose a cash or bank account for each ${label}`);
          out[k] = String(v);
        }
        return out;
      };
      cod.driver_accounts = mapOf(b.driver_accounts, was.driver_accounts, 'driver');
      cod.hub_accounts = mapOf(b.hub_accounts, was.hub_accounts, 'hub');
      const used = [...Object.values(cod.driver_accounts), ...Object.values(cod.hub_accounts)].filter((v) => v !== 'new');
      if (new Set(used).size !== used.length) throw new StoreError('SAME_ACCOUNT', 'Each driver and each hub needs an account of its own');
      const ar = accounts.find((a) => a.type === 'accounts_receivable');
      cod.ar_account_id = ar ? ar.id : null;
      const fresh = await zb.accounts(integ, org.id);
      const nameOf = (id) => fresh.find((a) => a.id === id)?.name || null;
      Object.assign(cod, { cod_on: true, cod_payable_name: nameOf(cod.cod_payable_id), payout_bank_name: nameOf(cod.payout_bank_id),
        ...(cod.cod_cash_id ? { cod_cash_name: nameOf(cod.cod_cash_id) } : {}) });
      // The start of the driver and hub accounts (ZB2c), taken once: what each driver owes and each hub holds now. Everything
      // after it is sent move by move; turned off and on again, it goes on from the same start
      if (!was.cod_opening?.at) cod.cod_opening = await cashSnapshot(integ);
      // COD's own start: the date asked for, else kept, else the day it is turned on (the company's day): shown on the page
      const tzRow = await query('SELECT timezone FROM tenants WHERE id = ?', [req.tenantId]);
      let today; try { today = new Intl.DateTimeFormat('en-CA', { timeZone: tzRow[0]?.timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); } catch { today = new Date().toISOString().slice(0, 10); }
      cod.cod_since = /^\d{4}-\d{2}-\d{2}$/.test(String(b.cod_since || '')) ? String(b.cod_since) : (was.cod_on && was.cod_since ? was.cod_since : today);
    } else {
      cod.cod_on = false;
    }
    const config = { ...(jsonOf(integ.config, {}) || {}), org_id: org.id, org_name: org.name, currency: org.currency, uae: org.currency === 'AED',
      tax_std: taxStd?.id || null, tax_zero: taxZero?.id || null, tax_std_name: taxStd ? `${taxStd.name} (${taxStd.percent}%)` : null,
      tax_zero_name: taxZero ? `${taxZero.name} (${taxZero.percent}%)` : null, deposit_account_id: deposit.id, deposit_name: deposit.name,
      clearing_account_id: clearingId, clearing_name: CLEARING, items, since, ...cod,
      // ZB2f: 'order' sends each order's invoice as it is made; 'period' (the default) the weekly or monthly invoice
      invoice_mode: ['order', 'period'].includes(b.invoice_mode) ? b.invoice_mode : ((jsonOf(integ.config, {}) || {}).invoice_mode === 'order' ? 'order' : 'period'),
      place_default: ['AB', 'AJ', 'DU', 'FU', 'RA', 'SH', 'UM'].includes(String(b.place_default || '')) ? String(b.place_default) : null,
      ...(agreed ? { addon_agreed: agreed } : {}) };
    const first = integ.state === 'setup';
    await execute("UPDATE store_integrations SET config = ?, name = ?, currency = ?, state = IF(state = 'setup', 'active', state), since = IF(state = 'setup', NOW(), since) WHERE id = ?",
      [JSON.stringify(config), String(org.name || 'Zoho Books').slice(0, 190), org.currency || null, integ.id]);
    const [fresh] = await query('SELECT * FROM store_integrations WHERE id = ?', [integ.id]);
    await logEvent(fresh, { kind: first ? 'connected' : 'settings_changed', message: first ? `Connected Zoho Books ${org.name}` : 'Settings were changed',
      detail: { by: req.user?.full_name || null, since } });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id || null, action: first ? 'integration.connected' : 'integration.updated', entityType: 'integration',
      entityId: integ.id, newValue: { provider: 'zoho_books', org: org.id, since }, ip: req.ip }).catch(() => {});
    await keepAgreement(fresh);
    await ensureBooksSchema();
    // Connected again after a Disconnect: what was sent to this Zoho Books organization stays known (never sent twice)
    if (first) await adoptEarlierLinks(fresh, org.id);
    checkIntegration(fresh).catch((e) => console.error('[integrations] first books run:', e.message));
    // The accounting connector add-on starts with the first setup (QB-D19); a connection made before it started stays free
    if (first) syncAccountingAddon(req.tenantId, 'Zoho Books connected');
    res.json({ success: true, data: publicRow(fresh) });
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    if (code === 'SERVER') console.error('[integrations] books setup:', e.message);
    fail(res, code === 'SERVER' ? 500 : 400, code, e instanceof StoreError ? e.message : 'Could not save the Zoho Books setup');
  }
});

async function own(req, res) {
  const integ = await loadIntegration(req.tenantId, Number(req.params.id));
  if (!integ || integ.state === 'disconnected') { fail(res, 404, 'NOT_FOUND', 'Integration not found'); return null; }
  return integ;
}

router.get('/:id', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    const nums = await numbersFor(req.tenantId, [integ.id]);
    const names = await namesFor(req.tenantId, [integ]);
    if (isBooks(integ.provider)) return res.json({ success: true, data: publicRow(integ, { numbers: { today: 0, week: 0, waiting: 0, failed: 0 }, books_numbers: await booksNumbers(integ) }) });
    res.json({ success: true, data: publicRow(integ, {
      numbers: nums.get(integ.id) || { today: 0, week: 0, waiting: 0, failed: 0 },
      client_name: integ.client_id ? names.clients.get(integ.client_id) || null : null,
      pickup_name: integ.pickup_warehouse_id ? names.places.get(integ.pickup_warehouse_id) || null : null,
    }) });
  } catch (e) {
    console.error('[integrations] one:', e.message);
    fail(res, 500, 'SERVER', 'Could not load the integration');
  }
});

router.put('/:id', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    const body = req.body || {};
    const sets = await settingsFrom(req.tenantId, body, integ);
    if (integ.provider === 'sheets' && (body.columns || body.lang)) {
      const cfg = jsonOf(integ.config, {}) || {};
      if (body.columns) {
        const { headers } = await readTab(integ.shop, cfg.tab);
        const columns = sheetColumns(body.columns, headers);
        if (REQUIRED_FIELDS.some((f) => !columns[f])) throw new StoreError('MISSING_COLUMNS', 'Match the customer name, phone and address columns');
        cfg.columns = columns;
      }
      if (body.lang) cfg.lang = body.lang === 'ar' ? 'ar' : 'en';
      sets.config = JSON.stringify(cfg);
    }
    const creds = credentialsFrom(integ.provider, body);
    if (creds) {
      const info = await checkStore(integ.provider, integ.shop, creds);
      sets.credentials = encryptSecret(JSON.stringify(creds));
      sets.key_hint = hintOf(creds);
      sets.name = String(info.name || '').slice(0, 190) || integ.name;
      if (integ.state === 'error') { sets.state = 'active'; sets.fail_count = 0; sets.last_error = null; sets.last_error_code = null; sets.alerted_at = null; }
    }
    const keys = Object.keys(sets);
    if (!keys.length) return fail(res, 400, 'NOTHING', 'Nothing to change');
    await execute(`UPDATE store_integrations SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND tenant_id = ?`, [...keys.map((k) => sets[k]), integ.id, req.tenantId]);
    const [fresh] = await query('SELECT * FROM store_integrations WHERE id = ?', [integ.id]);
    await logEvent(fresh, { kind: creds ? 'key_changed' : 'settings_changed', message: creds ? 'The key was changed' : 'Settings were changed',
      detail: { fields: keys.filter((k) => !['credentials', 'key_hint', 'name'].includes(k)), by: req.user?.full_name || null } });
    res.json({ success: true, data: publicRow(fresh) });
  } catch (e) {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    if (code === 'SERVER') console.error('[integrations] update:', e.message);
    fail(res, code === 'SERVER' ? 500 : 400, code, e instanceof StoreError ? e.message : 'Could not save');
  }
});

for (const [path, state, kind, words] of [['pause', 'paused', 'paused', 'New orders paused'], ['resume', 'active', 'resumed', 'New orders on again']]) {
  router.post(`/:id/${path}`, async (req, res) => {
    try {
      const integ = await own(req, res);
      if (!integ) return;
      if (integ.state === 'pending') return fail(res, 409, 'PENDING', 'The store has not linked yet');
      await execute('UPDATE store_integrations SET state = ?, fail_count = 0, alerted_at = NULL WHERE id = ? AND tenant_id = ?', [state, integ.id, req.tenantId]);
      await logEvent(integ, { kind, message: words, detail: { by: req.user?.full_name || null } });
      res.json({ success: true, data: { state } });
    } catch (e) {
      console.error(`[integrations] ${path}:`, e.message);
      fail(res, 500, 'SERVER', 'Could not save');
    }
  });
}

router.delete('/:id', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    if (integ.provider === 'zoho_books') await zb.revoke(integ);
    if (integ.provider === 'quickbooks') await qb.revoke(integ);
    // The key is wiped; orders, their links to the store and the activity stay (tenant data is never deleted)
    await execute("UPDATE store_integrations SET state = 'disconnected', credentials = NULL, key_hint = NULL WHERE id = ? AND tenant_id = ?", [integ.id, req.tenantId]);
    await logEvent(integ, { kind: 'disconnected', message: 'Disconnected', detail: { by: req.user?.full_name || null } });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id || null, action: 'integration.disconnected', entityType: 'integration', entityId: integ.id,
      newValue: { provider: integ.provider, shop: integ.shop }, ip: req.ip }).catch(() => {});
    // The accounting connector add-on ends with the accounting app (prorated; never throws)
    if (isBooks(integ.provider)) syncAccountingAddon(req.tenantId, `${integ.provider} disconnected`);
    res.json({ success: true });
  } catch (e) {
    console.error('[integrations] disconnect:', e.message);
    fail(res, 500, 'SERVER', 'Could not disconnect');
  }
});

router.post('/:id/salla-code', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    if (integ.provider !== 'salla') return fail(res, 400, 'PROVIDER', 'Only a Salla store has a link code');
    // A linked store that works keeps its link: a new code is for before linking, or after the store removed the app
    const lost = integ.state === 'error' && (!integ.credentials || ['AUTH', 'UNINSTALLED'].includes(integ.last_error_code));
    if (integ.state !== 'pending' && !lost) {
      return fail(res, 409, 'LINKED', 'This store is linked. Disconnect it first to link another store.');
    }
    const code = await freshCode();
    await execute("UPDATE store_integrations SET link_code = ?, shop = '', state = 'pending', credentials = NULL, fail_count = 0, last_error = NULL, last_error_code = NULL, alerted_at = NULL WHERE id = ? AND tenant_id = ?",
      [code, integ.id, req.tenantId]);
    const [fresh] = await query('SELECT * FROM store_integrations WHERE id = ?', [integ.id]);
    await logEvent(fresh, { kind: 'salla_code', message: 'Made a new link code for Salla', detail: { by: req.user?.full_name || null, again: true } });
    res.json({ success: true, data: publicRow(fresh) });
  } catch (e) {
    console.error('[integrations] salla new code:', e.message);
    fail(res, 500, 'SERVER', 'Could not make the code');
  }
});

router.post('/:id/check-now', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    if (integ.state === 'pending') return fail(res, 409, 'PENDING', 'The store has not linked yet');
    if (integ.state === 'paused') return fail(res, 409, 'PAUSED', 'New orders are paused. Turn them on first.');
    if (integ.state === 'setup') return fail(res, 409, 'SETUP', `Finish the ${PROVIDER_NAMES[integ.provider] || 'Zoho Books'} setup first`);
    const r = await checkIntegration(integ, { manual: true });
    res.json({ success: r.ok, data: r, ...(r.ok ? {} : { code: r.code, message: r.message }) });
  } catch (e) {
    console.error('[integrations] check now:', e.message);
    fail(res, 500, 'SERVER', 'Could not check the store');
  }
});

router.get('/:id/events', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    const before = Number(req.query.before) || null;
    const onlyProblems = req.query.problems === '1';
    const rows = await query(
      `SELECT e.id, e.kind, e.ok, e.external_number, e.order_id, e.message, e.detail, e.retry IS NOT NULL AS can_retry, e.retried_at,
              e.created_at, o.order_number
         FROM store_integration_events e LEFT JOIN orders o ON o.id = e.order_id AND o.tenant_id = e.tenant_id
        WHERE e.integration_id = ? AND e.tenant_id = ? ${before ? 'AND e.id < ?' : ''} ${onlyProblems ? 'AND e.ok = 0' : ''}
        ORDER BY e.id DESC LIMIT 50`, [integ.id, req.tenantId, ...(before ? [before] : [])]);
    res.json({ success: true, data: rows.map((r) => ({ ...r, ok: !!r.ok, can_retry: !!r.can_retry && !r.retried_at, detail: jsonOf(r.detail, null) })) });
  } catch (e) {
    console.error('[integrations] events:', e.message);
    fail(res, 500, 'SERVER', 'Could not load the activity');
  }
});

router.get('/:id/waiting', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    const rows = await query(
      `SELECT id, external_id, external_number, state, summary, error, error_code, created_at
         FROM store_integration_orders WHERE integration_id = ? AND tenant_id = ? AND state IN ('waiting', 'failed')
        ORDER BY id DESC LIMIT 200`, [integ.id, req.tenantId]);
    res.json({ success: true, data: rows.map((r) => ({ ...r, summary: jsonOf(r.summary, {}) })) });
  } catch (e) {
    console.error('[integrations] waiting:', e.message);
    fail(res, 500, 'SERVER', 'Could not load the waiting orders');
  }
});

router.post('/:id/waiting/accept-all', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    const rows = await query("SELECT id FROM store_integration_orders WHERE integration_id = ? AND tenant_id = ? AND state = 'waiting' ORDER BY id LIMIT 200", [integ.id, req.tenantId]);
    let created = 0; let failed = 0;
    for (const r of rows) {
      const out = await acceptWaiting(integ, r.id);
      if (out.ok) created += 1; else failed += 1;
    }
    res.json({ success: true, data: { created, failed } });
  } catch (e) {
    console.error('[integrations] accept all:', e.message);
    fail(res, 500, 'SERVER', 'Could not accept the orders');
  }
});

for (const [path, fn] of [['accept', acceptWaiting], ['skip', skipWaiting]]) {
  router.post(`/:id/waiting/:rowId/${path}`, async (req, res) => {
    try {
      const integ = await own(req, res);
      if (!integ) return;
      const r = await fn(integ, Number(req.params.rowId));
      if (!r.ok) return fail(res, r.code === 'NOT_WAITING' ? 409 : 400, r.code || 'REFUSED', r.message || (r.code === 'NOT_WAITING' ? 'This order is not waiting any more' : 'Could not do it'));
      res.json({ success: true, data: r });
    } catch (e) {
      console.error(`[integrations] ${path}:`, e.message);
      fail(res, 500, 'SERVER', 'Could not do it');
    }
  });
}

router.post('/:id/events/:eventId/retry', async (req, res) => {
  try {
    const integ = await own(req, res);
    if (!integ) return;
    const r = await retryEvent(integ, Number(req.params.eventId));
    if (!r.ok) return fail(res, 400, r.code || 'REFUSED', r.message || 'It did not work this time');
    res.json({ success: true, data: r });
  } catch (e) {
    console.error('[integrations] retry:', e.message);
    fail(res, 500, 'SERVER', 'Could not retry');
  }
});

export default router;
