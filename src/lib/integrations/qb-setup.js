/**
 * integrations/qb-setup.js: the QuickBooks setup screen (release QB1, docs/quickbooks-2026-11/PLAN.md QB-D4 to QB-D11, QB-D15).
 * Like the Zoho Books setup in routes/store-integrations.js, with QuickBooks' own rules:
 *   - one QuickBooks company per connection (chosen on Intuit's screen; another company = connect again)
 *   - Traseallo's numbers need QuickBooks' "Custom transaction numbers" on; everything goes in the home currency, which must be
 *     the Traseallo company's currency
 *   - tax codes: the VAT code for delivery fees and the code for merchants without VAT (also used on driver expenses); a US
 *     company: taxable or not (QuickBooks works out sales tax itself); a company without VAT or GST: none
 *   - Traseallo's three Service items need an income account (chosen, or a new "Delivery income")
 *   - COD, drivers and hubs: as Zoho Books (books-cash.js); the start is taken once when COD is saved
 * Nothing already in the company's books is changed: Traseallo only adds its items and the accounts it needs.
 */
import { query } from '../database.js';
import { StoreError } from './http.js';
import { jsonOf } from './schema.js';
import { qbSide } from './ledger-qbo.js';
import { companyInfo, preferences, qboQuery, qboWrite, esc, qbConfig, credsOfQb } from './quickbooks.js';
import { cashSnapshot, cashAccountsView } from './books-cash.js';
import { dryRun } from './books-sync.js';

const CLEARING = 'Traseallo COD clearing';
const INCOME = 'Delivery income';
const ITEMS = { fee: 'Delivery fee', failed: 'Failed delivery charge', other: 'Other charge' };
const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const isUndeposited = (a) => a.sub === 'UndepositedFunds' || /undeposited/i.test(a.name);

/** A refusal or QuickBooks being busy or down: worth one more try a moment later (never a rule QuickBooks keeps refusing) */
const passing = (e) => ['FORBIDDEN', 'RATE', 'NETWORK'].includes(e?.code) || (e?.code === 'STORE' && Number(e.httpStatus) >= 500);
export const SETUP_RETRY_MS = 3000;

/** What the setup needs from QuickBooks: 5 reads. Right after Intuit's approval the real UK sandbox refused one setup read
 *  ("no permission", Nov 20 2026) and took it a minute later: such a refusal is tried once more after a short pause (a person
 *  waits on this screen), with Intuit's request id in the log for Intuit's support */
async function readCompany(integ, { wait = SETUP_RETRY_MS } = {}) {
  try {
    return await readCompanyOnce(integ);
  } catch (e) {
    if (!passing(e)) throw e;
    console.warn(`[QuickBooks] setup read for connection ${integ.id}: ${e.code}${e.tid ? ` (intuit_tid ${e.tid})` : ''}, trying once more`);
    await new Promise((r) => setTimeout(r, wait));
    return readCompanyOnce(integ);
  }
}

async function readCompanyOnce(integ) {
  // The tax codes and rates may be missing for a company (kept as none), but a refusal or an outage must not read as
  // "this company has no VAT": that would let the setup save no tax codes for a VAT company
  const soft = (p) => p.then((rows) => ({ rows }), (error) => ({ rows: [], error }));
  const [info, prefs, codesR, ratesR, accounts] = await Promise.all([
    companyInfo(integ), preferences(integ),
    soft(qboQuery(integ, 'select * from TaxCode', 'TaxCode')),
    soft(qboQuery(integ, 'select * from TaxRate', 'TaxRate')),
    qbSide.accounts(integ),
  ]);
  for (const r of [codesR, ratesR]) if (r.error && passing(r.error)) throw r.error;
  const codes = codesR.rows; const rates = ratesR.rows;
  if (!info) throw new StoreError('SETUP', 'QuickBooks did not answer with the company. Connect again');
  const country = String(info.Country || info.CompanyAddr?.Country || '').toUpperCase();
  const us = ['US', 'USA', 'UNITED STATES'].includes(country);
  const home = String(prefs?.CurrencyPrefs?.HomeCurrency?.value || '').toUpperCase() || null;
  const rateOf = new Map(rates.map((r) => [String(r.Id), Number(r.RateValue) || 0]));
  const taxes = us
    ? [{ id: 'NON', name: 'Not taxable', percent: 0, is_default: true }, { id: 'TAX', name: 'Taxable', percent: 0, is_default: false }]
    : codes.filter((c) => c.Active !== false && !['TAX', 'NON'].includes(String(c.Id))).map((c) => {
      const list = c.SalesTaxRateList?.TaxRateDetail || [];
      return { id: String(c.Id), name: c.Name, percent: r2(list.reduce((s, d) => s + (rateOf.get(String(d.TaxRateRef?.value)) || 0), 0)), is_default: false, sales: list.length > 0 };
    });
  const taxOn = us || (prefs?.TaxPrefs?.UsingSalesTax !== false && taxes.length > 0);
  return {
    info, prefs, accounts, taxes, country, us, home, taxOn,
    multi: !!prefs?.CurrencyPrefs?.MultiCurrencyEnabled,
    customNumbers: prefs?.SalesFormsPrefs?.CustomTxnNumbers === true,
  };
}

async function companyCurrency(tenantId) {
  const [t] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]).catch(() => []);
  return String(t?.currency || '').toUpperCase() || null;
}
const firstOfMonth = () => `${new Date().toISOString().slice(0, 7)}-01`;

/** GET /store-integrations/:id/books-setup for a QuickBooks connection (the route adds `config`) */
export async function qbSetupRead(integ, { since } = {}) {
  const c = await readCompany(integ);
  const cfg = jsonOf(integ.config, {}) || {};
  const realm = String(credsOfQb(integ)?.realm_id || integ.shop || '');
  const mine = await companyCurrency(integ.tenant_id);
  // The accounts payments can go into: banks, cash on hand and QuickBooks' own Undeposited Funds
  const deposits = c.accounts.filter((a) => ['bank', 'cash'].includes(a.type) || isUndeposited(a));
  const kept = [...Object.values(cfg.driver_accounts || {}), ...Object.values(cfg.hub_accounts || {})].map(String);
  const holders = c.accounts.filter((a) => (['bank', 'cash'].includes(a.type) && !isUndeposited(a)) || kept.includes(a.id));
  const cash = { ...(await cashAccountsView(integ, cfg, holders)), holders, started_at: cfg.cod_opening?.at || null };
  // The settings page shows QuickBooks' names (no colon there)
  for (const x of [...cash.drivers, ...cash.hubs]) x.new_name = qbSide.accountName(x.new_name);
  if (!cfg.cod_opening?.at) {
    const snap = await cashSnapshot(integ);
    cash.start = { drivers: snap.drivers, advances: snap.advances, hubs: snap.hubs, started: snap.started, received_unpaid: snap.received_unpaid, owed: snap.owed };
  }
  const [sw] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'period_invoices_from'", [integ.tenant_id]).catch(() => []);
  const dayWanted = /^\d{4}-\d{2}-\d{2}$/.test(String(since || '')) ? String(since) : (cfg.since || firstOfMonth());
  return {
    organizations: [{ id: realm, name: c.info.CompanyName || 'QuickBooks', currency: c.home, is_default: true, plan: null }],
    org_id: realm, taxes: c.taxes, accounts: deposits,
    liabilities: c.accounts.filter((a) => /liability/.test(a.type) && a.type !== 'accounts_payable'),
    income_accounts: c.accounts.filter((a) => a.type === 'income'), cash, period_invoices: !!sw?.value,
    qb: {
      country: c.country || null, us: c.us, custom_numbers: c.customNumbers, tax_on: c.taxOn, currency: c.home, multi_currency: c.multi,
      company_currency: mine, currency_ok: !mine || !c.home || mine === c.home, environment: credsOfQb(integ)?.env || qbConfig().env,
    },
    dry: await dryRun(integ, cfg, dayWanted),
  };
}

/** An item Traseallo uses on every line of a kind: found by its name, else made (Service, on the income account) */
async function ensureItem(integ, name, incomeId) {
  const hit = (await qboQuery(integ, `select * from Item where Name = '${esc(name)}'`, 'Item')).find((i) => String(i.Name).toLowerCase() === name.toLowerCase());
  if (hit) return String(hit.Id);
  return String((await qboWrite(integ, 'Item', { Name: name, Type: 'Service', IncomeAccountRef: { value: String(incomeId) } })).Id);
}

/**
 * POST /store-integrations/:id/books-setup for a QuickBooks connection: checks the choices, makes Traseallo's items and the
 * accounts it needs, takes the COD start once. → { config, orgName, currency } (the route saves and logs, as for Zoho Books)
 */
export async function qbSetupSave(integ, b) {
  const c = await readCompany(integ);
  const was = jsonOf(integ.config, {}) || {};
  const realm = String(credsOfQb(integ)?.realm_id || integ.shop || '');
  if (!c.customNumbers) {
    throw new StoreError('CUSTOM_NUMBERS', 'Turn on Custom transaction numbers in QuickBooks (Settings, Account and settings, Sales), then save again. Traseallo\'s invoice numbers go to QuickBooks as they are');
  }
  const mine = await companyCurrency(integ.tenant_id);
  if (mine && c.home && mine !== c.home) {
    throw new StoreError('CURRENCY', `This QuickBooks company keeps its books in ${c.home} and Traseallo in ${mine}. Connect a QuickBooks company in ${mine}`);
  }
  // Tax codes (QB-D6)
  let taxStd = null; let taxZero = null; const noTax = !c.taxOn;
  if (c.us) {
    taxStd = String(b.tax_std) === 'TAX' ? 'TAX' : 'NON';
    taxZero = 'NON';
  } else if (!noTax) {
    if (b.tax_std) {
      taxStd = c.taxes.find((t) => t.id === String(b.tax_std));
      if (!taxStd) throw new StoreError('BAD_TAX', 'Choose one of the tax codes in QuickBooks');
    }
    taxZero = c.taxes.find((t) => t.id === String(b.tax_zero || ''));
    if (!taxZero) throw new StoreError('BAD_TAX', 'Choose the tax code for merchants without VAT (QuickBooks needs a tax code on every line)');
  }
  const taxRow = (x) => (x && typeof x === 'object' ? x : c.taxes.find((t) => t.id === x) || null);
  const std = taxRow(taxStd); const zero = taxRow(taxZero);
  // Where payments go (QB-D8)
  const deposit = c.accounts.find((a) => a.id === String(b.deposit_account_id || '') && (['bank', 'cash'].includes(a.type) || isUndeposited(a)));
  if (!deposit) throw new StoreError('BAD_ACCOUNT', 'Choose the bank account, or Undeposited Funds, that payments go into');
  // Traseallo's items need an income account
  let incomeId;
  if (!b.income_account_id || b.income_account_id === 'new') {
    incomeId = c.accounts.find((a) => a.type === 'income' && a.name.toLowerCase() === INCOME.toLowerCase())?.id || await qbSide.createAccount(integ, INCOME, 'income');
  } else {
    incomeId = c.accounts.find((a) => a.id === String(b.income_account_id) && a.type === 'income')?.id;
    if (!incomeId) throw new StoreError('BAD_ACCOUNT', 'Choose an income account for delivery fees');
  }
  const items = {};
  for (const [k, name] of Object.entries(ITEMS)) items[k] = await ensureItem(integ, name, incomeId);
  const clearingId = c.accounts.find((a) => a.name.toLowerCase() === CLEARING.toLowerCase())?.id || await qbSide.createAccount(integ, CLEARING, 'other_current_asset');
  const since = /^\d{4}-\d{2}-\d{2}$/.test(String(b.since || '')) ? String(b.since) : new Date().toISOString().slice(0, 10);

  // COD, drivers and hubs: as the Zoho Books setup (ZB2, ZB2c); 'new' makes Traseallo's own account
  const cod = {};
  if (b.cod_on) {
    const pick = async (value, okTypes, newName, newType, label) => {
      if (value === 'new') return c.accounts.find((a) => a.name.toLowerCase() === qbSide.accountName(newName).toLowerCase())?.id || qbSide.createAccount(integ, newName, newType);
      const a = c.accounts.find((x) => x.id === String(value || '') && okTypes(x.type));
      if (!a) throw new StoreError('BAD_ACCOUNT', `Choose ${label}`);
      return a.id;
    };
    cod.cod_payable_id = await pick(b.cod_payable_id, (t) => /liability/.test(t) && t !== 'accounts_payable', 'COD payable to merchants', 'other_current_liability', 'the account the merchants\' COD is owed on');
    cod.payout_bank_id = b.payout_bank_id ? await pick(b.payout_bank_id, (t) => ['cash', 'bank'].includes(t), 'Traseallo payouts', 'bank', 'the account payouts leave from') : was.payout_bank_id;
    if (!cod.payout_bank_id) throw new StoreError('BAD_ACCOUNT', 'Choose the bank account payouts and bank deposits go to');
    const keptIds = [...Object.values(was.driver_accounts || {}), ...Object.values(was.hub_accounts || {})].map(String);
    const holders = c.accounts.filter((a) => (['bank', 'cash'].includes(a.type) && !isUndeposited(a)) || keptIds.includes(a.id)).map((a) => a.id);
    const mapOf = (given, kept, label) => {
      const out = { ...(kept || {}) };
      for (const [k, v] of Object.entries(given && typeof given === 'object' ? given : {})) {
        if (!/^\d+$/.test(k)) continue;
        if (v === 'new' || v === '' || v == null) { out[k] = 'new'; continue; }
        if (!holders.includes(String(v)) || [cod.cod_payable_id, cod.payout_bank_id, clearingId].includes(String(v))) throw new StoreError('BAD_ACCOUNT', `Choose a cash or bank account for each ${label}`);
        out[k] = String(v);
      }
      return out;
    };
    cod.driver_accounts = mapOf(b.driver_accounts, was.driver_accounts, 'driver');
    cod.hub_accounts = mapOf(b.hub_accounts, was.hub_accounts, 'hub');
    const used = [...Object.values(cod.driver_accounts), ...Object.values(cod.hub_accounts)].filter((v) => v !== 'new');
    if (new Set(used).size !== used.length) throw new StoreError('SAME_ACCOUNT', 'Each driver and each hub needs an account of its own');
    cod.ar_account_id = c.accounts.find((a) => a.type === 'accounts_receivable')?.id || null;
    const fresh = await qbSide.accounts(integ);
    const nameOf = (id) => fresh.find((a) => a.id === String(id))?.name || null;
    Object.assign(cod, { cod_on: true, cod_payable_name: nameOf(cod.cod_payable_id), payout_bank_name: nameOf(cod.payout_bank_id) });
    // The start of the driver and hub accounts, taken once (ZB2c)
    if (!was.cod_opening?.at) cod.cod_opening = await cashSnapshot(integ);
    const [tz] = await query('SELECT timezone FROM tenants WHERE id = ?', [integ.tenant_id]);
    let today; try { today = new Intl.DateTimeFormat('en-CA', { timeZone: tz?.timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); } catch { today = new Date().toISOString().slice(0, 10); }
    cod.cod_since = /^\d{4}-\d{2}-\d{2}$/.test(String(b.cod_since || '')) ? String(b.cod_since) : (was.cod_on && was.cod_since ? was.cod_since : today);
  } else {
    cod.cod_on = false;
  }

  const nameOfAcc = (id) => c.accounts.find((a) => a.id === String(id))?.name || (String(id) === String(incomeId) ? INCOME : null);
  const config = {
    ...was, org_id: realm, org_name: c.info.CompanyName || 'QuickBooks', currency: c.home, country: c.country || null, us: c.us, no_tax: noTax,
    // Zoho Books' UAE rules (place of supply, credit note reason) are not QuickBooks'
    uae: false, place_default: null,
    tax_std: std ? std.id : (c.us ? taxStd : null), tax_zero: zero ? zero.id : (c.us ? taxZero : null),
    tax_std_pct: std ? Number(std.percent) || 0 : 0,
    tax_std_name: std ? `${std.name}${c.us ? '' : ` (${std.percent}%)`}` : null, tax_zero_name: zero ? `${zero.name}${c.us ? '' : ` (${zero.percent}%)`}` : null,
    income_account_id: incomeId, income_name: nameOfAcc(incomeId), deposit_account_id: deposit.id, deposit_name: deposit.name,
    clearing_account_id: clearingId, clearing_name: CLEARING, items, since, ...cod,
    invoice_mode: ['order', 'period'].includes(b.invoice_mode) ? b.invoice_mode : (was.invoice_mode === 'order' ? 'order' : 'period'),
  };
  return { config, orgName: config.org_name, currency: c.home };
}
