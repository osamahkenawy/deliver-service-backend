/**
 * integrations/books-cash.js: the company's cash in Zoho Books, one account per driver and one per hub (release ZB2c, owner
 * Nov 16 2026: "every driver his own account that money moves to, every hub its own account too"; docs/zoho-books-2026-11
 * PLAN.md ZB-D15 to ZB-D20). It takes over from the ZB2 COD journals when COD is saved in the settings again. Everything is a
 * journal in Zoho Books; nothing in Traseallo is written but the links.
 *
 * A driver's account = the COD the driver holds and what the driver owed at the start, less what was handed in, with each
 * closing's pay, expenses, fines and cash added when the closing is made; after a closing it is what the driver carries
 * forward. Advances wait in "Driver advances". A hub's account = its Hub cash page.
 *   start       cashSnapshot() when COD is saved (the settings route keeps it as cfg.cod_opening): each driver's open balance
 *               (COD held, carried, open pay, expenses, deductions, credits) Dr/Cr the driver; advances not paid back yet Dr
 *               "Driver advances"; each hub's Hub cash balance (box started), else the COD received and not paid out in the
 *               main hub; Cr "COD payable" what is owed to merchants and senders; what ZB2 had sent is taken back out of its
 *               accounts; the rest against "Traseallo opening balances"
 *   at the door each COD order whose cash was taken after the start: Dr the driver / Cr COD payable, one journal per driver a day
 *               (at most 50 orders), one COD payable line per order naming its merchant as the contact (Velora, Nov 16: "COD
 *               need to be posted each single transaction with each merchant not only total"); a payout's COD payable line
 *               names its merchant too, so Zoho Books shows what is owed to each merchant
 *   the stream  every move after the start in time order (lib/cash-box.js moves, closings, payouts, advances, fees):
 *               hand in Dr hub / Cr driver; closing: pay, expenses, credits Dr "Driver pay" or "Driver expenses" / Cr driver,
 *               fines and deductions Dr driver / Cr "Driver deductions", advances paid back Dr driver / Cr "Driver advances",
 *               the cash Dr hub (or the bank) / Cr driver; advance Dr "Driver advances" / Cr hub (or the bank); payout Dr COD
 *               payable / Cr hub (cash) or the payouts bank, fees Cr "Traseallo COD clearing"; sender paid back Dr COD payable
 *               / Cr hub; fee at the counter Dr hub / Cr clearing; fee out of the cash (door, payback) Dr COD payable / Cr
 *               clearing; expense Dr "Hub expenses"; deposit Dr the bank; counting difference against "Cash over and short";
 *               the cash box started later: each hub set to its count against "Traseallo opening balances"
 *   undone      a hand in, expense, deposit, advance or closing undone after it was sent: a reversing journal
 *   driver expenses (ZB2e, Velora Nov 16: "we need to integrate driver expense with Zoho Books as well"): each driver expense
 *               once approved, as a Zoho Books Expense dated the day it was spent, on an expense account for its kind (an
 *               account of theirs whose name says fuel, toll or Salik, parking, maintenance or repair, else Traseallo's own
 *               "Driver fuel", "Driver tolls", "Driver parking", "Vehicle maintenance", "Driver expenses"), paid through the
 *               driver's account (paid by the driver) or the payouts bank (paid by the company). A closing no longer sends
 *               its expense lines (each went on its own). Removed after it was sent: a reversing journal
 *
 * Zoho Books and QuickBooks (QB1, docs/quickbooks-2026-11/PLAN.md QB-D11): the same journals for both; the calls are made by the
 * connection's side of the accounting interface (ledger.js). Account types are named as Zoho names them; QuickBooks' side maps them
 */
import { query, execute } from '../database.js';
import { StoreError } from './http.js';
import { jsonOf, logEvent } from './schema.js';
import { ledgerOf } from './ledger.js';
import { hubMoves, hubMovesSince, hubContext } from '../cash-box.js';
import { overview as driversOverview, ADVANCE_CASH_CUTOVER } from '../driver-settlements.js';
import { codCashSql } from '../cod-cash.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const CASH_TYPES = ['cash', 'bank', 'other_current_asset'];
export const ACC = {
  driver_pay: ['Driver pay', 'expense'],
  driver_expenses: ['Driver expenses', 'expense'],
  driver_deductions: ['Driver deductions', 'other_income'],
  advances: ['Driver advances', 'other_current_asset'],
  hub_expenses: ['Hub expenses', 'expense'],
  over_short: ['Cash over and short', 'expense'],
  opening: ['Traseallo opening balances', 'equity'],
  refunds: ['Refunds paid for merchants', 'other_current_asset'],
};
export const HUB_KINDS = ['driver', 'sender', 'advance', 'expense', 'deposit', 'difference', 'opening', 'fee'];
/** Driver expense kinds (lib/driver-settlements.js EXPENSE_CATEGORIES): words that find their account, the name Traseallo gives one */
export const EXPENSE_ACC = {
  fuel: { words: ['fuel', 'petrol', 'diesel'], name: 'Driver fuel' },
  toll: { words: ['toll', 'tolls', 'salik', 'darb'], name: 'Driver tolls' },
  parking: { words: ['parking'], name: 'Driver parking' },
  maintenance: { words: ['maintenance', 'repair', 'repairs'], name: 'Vehicle maintenance' },
};
const EXPENSE_TYPES = ['expense', 'other_expense', 'cost_of_goods_sold'];
/** The expense account of theirs for a kind: one expense account whose name has one of the kind's words (only one such) */
export function matchExpenseAccount(accounts, category) {
  const want = EXPENSE_ACC[category]?.words;
  if (!want) return null;
  const hits = accounts.filter((a) => EXPENSE_TYPES.includes(a.type) && words(a.name).some((w) => want.includes(w)));
  return hits.length === 1 ? hits[0] : null;
}
const words = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);

/** An existing account that names this driver: every word of the driver's name is in the account's name (only one such) */
export function matchDriverAccount(accounts, name, taken = []) {
  const want = words(name);
  if (!want.length) return null;
  const hits = accounts.filter((a) => CASH_TYPES.includes(a.type) && !taken.includes(String(a.id)) && want.every((w) => words(a.name).includes(w)));
  return hits.length === 1 ? hits[0] : null;
}
export const driverAccountName = (name) => `Driver cash: ${String(name || 'driver').trim()}`.slice(0, 100);
export const hubAccountName = (name) => `Hub cash: ${String(name || 'Main office').trim()}`.slice(0, 100);

/* ── The start ───────────────────────────────────────────────────────── */

/**
 * The picture when COD is saved: { at (seconds), drivers [{id, name, amount, cod, carried}], advances [{id, name, amount}],
 * hubs [{id, name, main, balance}], started, received_unpaid, owed, max {earning, expense, adjustment}, zb2 {payable, cash,
 * closings} }. Read only.
 */
export async function cashSnapshot(integ) {
  const tenantId = integ.tenant_id;
  const at = Math.floor(Date.now() / 1000);
  const max = {};
  for (const [k, t] of [['earning', 'driver_earnings'], ['expense', 'driver_expenses'], ['adjustment', 'driver_adjustments']]) {
    const [r] = await query(`SELECT COALESCE(MAX(id), 0) AS id FROM ${t} WHERE tenant_id = ?`, [tenantId]).catch(() => [{ id: 0 }]);
    max[k] = Number(r?.id) || 0;
  }
  // Each driver as a closing now would see it, advances apart
  const list = await driversOverview(tenantId).catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; });
  const adj = await query(
    `SELECT a.driver_id,
            COALESCE(SUM(CASE WHEN a.kind = 'deduction' THEN a.amount WHEN a.kind = 'credit' THEN -a.amount ELSE 0 END), 0) AS other,
            COALESCE(SUM(CASE WHEN a.kind = 'advance' THEN a.amount - (SELECT COALESCE(SUM(r.amount), 0) FROM driver_advance_repayments r WHERE r.advance_id = a.id) ELSE 0 END), 0) AS advance
     FROM driver_adjustments a WHERE a.tenant_id = ? AND a.settlement_id IS NULL AND a.voided_at IS NULL GROUP BY a.driver_id`, [tenantId]).catch(() => []);
  const A = new Map(adj.map((r) => [Number(r.driver_id), r]));
  const drivers = [];
  const advances = [];
  for (const d of list) {
    const other = round2(A.get(Number(d.id))?.other);
    const amount = round2(d.carried + d.cod.total - d.earnings.total - d.expenses.total + other);
    if (Math.abs(amount) > 0.004) drivers.push({ id: Number(d.id), name: d.full_name, amount, cod: d.cod.total, carried: d.carried });
    const adv = round2(A.get(Number(d.id))?.advance);
    if (adv > 0.004) advances.push({ id: Number(d.id), name: d.full_name, amount: adv });
  }
  // What is owed to merchants and senders: their COD taken and not paid out, less fees already taken out of it at the door
  const [o] = await query(
    `SELECT COALESCE(SUM(${codCashSql('o')}), 0) AS owed,
            COALESCE(SUM(CASE WHEN o.cod_collected >= 2 THEN ${codCashSql('o')} END), 0) AS received,
            COALESCE(SUM(CASE WHEN o.fee_paid_via = 'door' AND o.fee_paid_at IS NOT NULL THEN o.fee_paid_amount END), 0) AS fees
     FROM orders o
     WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1
       AND ((COALESCE(o.sender_type, '') <> 'person' AND o.client_id IS NOT NULL AND o.merchant_payout_id IS NULL)
         OR (o.sender_type = 'person' AND o.sender_payback_id IS NULL))`, [tenantId])
    .catch(async () => query( // before the senders columns exist
      `SELECT COALESCE(SUM(${codCashSql('o')}), 0) AS owed, COALESCE(SUM(CASE WHEN o.cod_collected >= 2 THEN ${codCashSql('o')} END), 0) AS received, 0 AS fees
       FROM orders o WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1
         AND o.client_id IS NOT NULL AND o.merchant_payout_id IS NULL`, [tenantId]));
  // The hubs: their Hub cash balance when the box is started
  const box = await hubMoves(tenantId);
  const hubs = box.ctx.hubs.map((h) => ({ id: h.id, name: h.name || 'Main office', main: h.main, balance: 0 }));
  if (box.opening) for (const r of box.rows) { const h = hubs.find((x) => x.id === r.hub); if (h) h.balance = round2(h.balance + r.in - r.out); }
  return {
    at, drivers, advances, hubs, started: !!box.opening, max,
    received_unpaid: round2(o?.received), owed: round2(round2(o?.owed) - round2(o?.fees)),
    zb2: await zb2Left(integ),
  };
}

/** What the ZB2 journals left in their accounts: payable (credit), the cash account and the closings account (debit) */
async function zb2Left(integ) {
  const out = { payable: 0, cash: 0, closings: 0 };
  const ins = await query(
    `SELECT s.amount, (SELECT ds.id FROM driver_settlements ds WHERE ds.tenant_id = s.tenant_id AND ds.cod_settlement_id = s.id LIMIT 1) AS closing_id
     FROM books_links l JOIN cod_settlements s ON s.id = CAST(l.local_id AS UNSIGNED) AND s.tenant_id = l.tenant_id
     WHERE l.integration_id = ? AND l.kind = 'cod_in' AND l.state = 'sent' AND l.remote_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM books_links v WHERE v.integration_id = l.integration_id AND v.kind = 'cod_void' AND v.local_id = l.local_id AND v.state = 'sent')`,
    [integ.id]).catch(() => []);
  for (const s of ins) {
    const a = round2(s.amount);
    out.payable = round2(out.payable + a);
    if (s.closing_id) out.closings = round2(out.closings + a); else out.cash = round2(out.cash + a);
  }
  // A payout's journal took cod + adjustments + invoices paid from the balance (Velora, Nov 19 2026) off COD payable
  const pays = await query(
    `SELECT p.cod_total, p.adjustments_applied, p.amount, p.refunds_applied, p.method, p.part,
            (SELECT COALESCE(SUM(-ma.amount), 0) FROM merchant_adjustments ma WHERE ma.tenant_id = p.tenant_id AND ma.payout_id = p.id AND ma.kind = 'balance_pay' AND ma.voided_at IS NULL) AS balance_paid
     FROM books_links l JOIN merchant_payouts p ON p.id = CAST(l.local_id AS UNSIGNED) AND p.tenant_id = l.tenant_id
     WHERE l.integration_id = ? AND l.kind = 'payout' AND l.state = 'sent' AND l.remote_id IS NOT NULL`, [integ.id]).catch(() => []);
  for (const p of pays) {
    // A part payment's journal took its amount off COD payable (Nov 22 2026)
    out.payable = round2(out.payable - (Number(p.part) ? round2(p.amount) : round2(round2(p.cod_total) + round2(p.adjustments_applied) + round2(p.balance_paid))));
    out.cash = round2(out.cash - round2(p.refunds_applied) - (String(p.method || '').toLowerCase() === 'cash' ? round2(p.amount) : 0));
  }
  return out;
}

/* ── Accounts ────────────────────────────────────────────────────────── */

/** One run's accounts: found or made when first needed, and kept in the config (merged, a settings save may come meanwhile) */
export function accountsFor(integ, cfg) {
  const L = ledgerOf(integ);
  let list = null;
  const made = {};
  const all = async () => {
    if (!list) list = await L.accounts(integ);
    return list;
  };
  const create = async (wanted, type) => {
    // QuickBooks names can't hold a colon: "Driver cash: Omar" is "Driver cash Omar" there (Zoho keeps the name as it is)
    const name = L.accountName(wanted);
    const had = (await all()).find((a) => a.name.toLowerCase() === name.toLowerCase());
    if (had) return had.id;
    const id = String((await L.createAccount(integ, name, type)) || '');
    if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not make the account ${name}`);
    list.push({ id, name, type });
    return id;
  };
  const keep = (group, key, id) => {
    cfg[group] = { ...(cfg[group] || {}), [key]: id };
    made[group] = { ...(made[group] || {}), [key]: id };
  };
  const ours = () => [...Object.values(cfg.driver_accounts || {}), ...Object.values(cfg.hub_accounts || {})].map(String).filter((x) => x !== 'new');
  return {
    async acc(key) {
      if (cfg.acc?.[key]) return cfg.acc[key];
      const id = await create(...ACC[key]);
      keep('acc', key, id);
      return id;
    },
    async driver(id, name) {
      const k = String(id ?? 0);
      const kept = cfg.driver_accounts?.[k];
      if (kept && kept !== 'new') return kept;
      let label = name;
      if (!label && id) [{ full_name: label } = {}] = await query('SELECT full_name FROM drivers WHERE id = ? AND tenant_id = ?', [id, integ.tenant_id]);
      // 'new': chosen in the settings, a new account even when one has the driver's name
      const hit = kept === 'new' ? null : matchDriverAccount(await all(), label, ours());
      const acc = hit ? hit.id : await create(driverAccountName(label || `driver ${k}`), 'cash');
      keep('driver_accounts', k, acc);
      return acc;
    },
    async hub(id, name) {
      const k = String(id ?? 0);
      if (cfg.hub_accounts?.[k] && cfg.hub_accounts[k] !== 'new') return cfg.hub_accounts[k];
      let label = name;
      if (!label && Number(k)) [{ name: label } = {}] = await query('SELECT name FROM warehouses WHERE id = ? AND tenant_id = ?', [Number(k), integ.tenant_id]);
      const acc = await create(hubAccountName(label || 'Main office'), 'cash');
      keep('hub_accounts', k, acc);
      return acc;
    },
    /** The expense account for a driver expense kind: kept, theirs by name, or made */
    async expense(category) {
      const key = `exp_${EXPENSE_ACC[category] ? category : 'other'}`;
      if (cfg.acc?.[key]) return cfg.acc[key];
      let id;
      if (!EXPENSE_ACC[category]) id = await this.acc('driver_expenses');
      else id = matchExpenseAccount(await all(), category)?.id || await create(EXPENSE_ACC[category].name, 'expense');
      keep('acc', key, id);
      return id;
    },
    async bank(named) {
      const w = words(named);
      if (w.length) {
        const mine = ours();
        const hits = (await all()).filter((a) => ['bank', 'cash'].includes(a.type) && !mine.includes(a.id) && w.every((x) => words(a.name).includes(x)));
        if (hits.length === 1) return hits[0].id;
      }
      if (cfg.payout_bank_id) return cfg.payout_bank_id;
      throw new StoreError('SETUP', `Choose the bank account for payouts in the ${L.name} settings`);
    },
    async save() {
      if (!Object.keys(made).length) return;
      await execute('UPDATE store_integrations SET config = JSON_MERGE_PATCH(COALESCE(config, JSON_OBJECT()), CAST(? AS JSON)) WHERE id = ?',
        [JSON.stringify(made), integ.id]);
    },
  };
}

/* ── Journals ────────────────────────────────────────────────────────── */

export const dr = (account_id, amount, description, extra = {}) => ({ account_id: String(account_id), debit_or_credit: 'debit', amount: round2(amount), description: String(description || '').slice(0, 200), ...extra });
export const cr = (account_id, amount, description, extra = {}) => ({ account_id: String(account_id), debit_or_credit: 'credit', amount: round2(amount), description: String(description || '').slice(0, 200), ...extra });
/** A signed amount on one account: + debit, − credit */
export const signed = (account_id, v, description) => (v >= 0 ? dr(account_id, v, description) : cr(account_id, -v, description));
export const side = (lines, s) => round2(lines.filter((l) => l.debit_or_credit === s).reduce((a, l) => a + l.amount, 0));
/** Lines on the same account added up; a debit and a credit on one account netted */
export function merged(lines) {
  const m = new Map();
  for (const l of lines) {
    const k = `${l.account_id}|${l.customer_id || ''}`;
    const v = l.debit_or_credit === 'debit' ? round2(l.amount) : -round2(l.amount);
    const had = m.get(k);
    if (had) { had.v = round2(had.v + v); if (!had.d.includes(l.description)) had.d.push(l.description); } else m.set(k, { l, v, d: [l.description] });
  }
  return [...m.values()].filter((x) => Math.abs(x.v) > 0.004).map((x) => ({ ...signed(x.l.account_id, x.v, x.d.slice(0, 3).join(' · ')), ...(x.l.customer_id ? { customer_id: x.l.customer_id } : {}) }));
}
export const reversed = (lines) => lines.map((l) => ({ ...l, debit_or_credit: l.debit_or_credit === 'debit' ? 'credit' : 'debit', description: `Reversed: ${l.description || ''}`.slice(0, 200) }));

export async function postJournal(integ, body) {
  const lines = body.line_items.filter((l) => round2(l.amount) > 0.004).map((l) => ({ ...l, amount: round2(l.amount) }));
  if (!lines.length || side(lines, 'debit') <= 0) return null;
  if (Math.abs(side(lines, 'debit') - side(lines, 'credit')) > 0.004) {
    throw new StoreError('UNBALANCED', `The journal does not balance (debits ${side(lines, 'debit').toFixed(2)}, credits ${side(lines, 'credit').toFixed(2)})`);
  }
  const L = ledgerOf(integ);
  const id = await L.postJournal(integ, { ...body, reference_number: String(body.reference_number).slice(0, 50), status: 'published', line_items: lines });
  if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not return the journal`);
  return { id: String(id), total: side(lines, 'debit'), lines };
}

/** An account's balance from what we sent (debit +), for setting a hub to its count */
export async function sentBalance(integ, accountId) {
  const rows = await query("SELECT journal FROM books_links WHERE integration_id = ? AND journal IS NOT NULL AND state IN ('sent', 'voided')", [integ.id]);
  let b = 0;
  for (const r of rows) for (const l of jsonOf(r.journal, []) || []) if (String(l.account_id) === String(accountId)) b = round2(b + (l.debit_or_credit === 'debit' ? l.amount : -l.amount));
  return b;
}

/* ── The run ─────────────────────────────────────────────────────────── */

/**
 * One run of the cash journals. h: books-sync.js helpers { setLink, linkOf, customerFor, dayIn, fail }. Returns the budget left.
 */
export async function cashSync(integ, cfg, tz, budget, counts, h) {
  const L = ledgerOf(integ);
  const open = cfg.cod_opening;
  if (!open?.at) throw new StoreError('SETUP', `Save the ${L.name} settings again to start the driver and hub accounts`);
  if (!cfg.cod_payable_id || !cfg.clearing_account_id) throw new StoreError('SETUP', `Save the ${L.name} settings again (no COD payable account kept)`);
  const from = Number(open.at);
  const a = accountsFor(integ, cfg);
  const payable = cfg.cod_payable_id;
  const day = (ts) => h.dayIn(tz, new Date(Number(ts) * 1000));
  // The merchant's contact in Books, once a run each
  const contacts = new Map();
  const contactOf = async (clientId) => {
    if (!clientId) return null;
    if (!contacts.has(clientId)) contacts.set(clientId, await h.customerFor(integ, clientId, cfg));
    return contacts.get(clientId);
  };
  // One COD payable line per order, naming its merchant (a sender who is no merchant: no contact)
  const codLines = async (orders) => {
    const out = [];
    for (const o of orders) {
      const who = o.merchant || null;
      const customer_id = await contactOf(o.client_id);
      out.push(cr(payable, o.amount, `COD ${o.order_number}${who ? ` · ${who}` : ''}`, customer_id ? { customer_id } : {}));
    }
    return out;
  };
  const sent = async (kind, key, ref, j, message, detail, extra = {}) => {
    await h.setLink(integ, kind, key, { remoteId: j?.id || 'none', number: ref, journal: j?.lines || null, ...extra });
    if (j) await logEvent(integ, { kind: `books_${kind}`, number: String(ref).slice(0, 64), message, detail });
    counts.cod += 1;
  };
  try {
    // 0. The start, once: nothing else goes before it
    if (!(await h.linkOf(integ, 'cash_start', 'start'))?.remote_id) {
      if (budget <= 0) return budget;
      budget -= 1;
      try {
        const lines = [];
        for (const d of open.drivers || []) lines.push(signed(await a.driver(d.id, d.name), d.amount, `${d.name} at the start`));
        const adv = round2((open.advances || []).reduce((s, x) => s + x.amount, 0));
        if (adv > 0) lines.push(dr(await a.acc('advances'), adv, `Advances not paid back yet (${(open.advances || []).length} drivers)`));
        if (open.started) {
          for (const hb of open.hubs || []) if (Math.abs(hb.balance) > 0.004) lines.push(signed(await a.hub(hb.id, hb.name), hb.balance, `${hb.name} on its Hub cash page`));
        } else if (round2(open.received_unpaid) > 0) {
          const main = (open.hubs || []).find((x) => x.main) || { id: 0, name: 'Main office' };
          lines.push(dr(await a.hub(main.id, main.name), open.received_unpaid, 'COD received and not paid out yet'));
        }
        const z = open.zb2 || {};
        lines.push(signed(payable, -round2(round2(open.owed) - round2(z.payable)), 'COD owed to merchants and senders'));
        if (cfg.cod_cash_id && Math.abs(round2(z.cash)) > 0.004) lines.push(signed(cfg.cod_cash_id, -round2(z.cash), 'Moved to the hub accounts'));
        if (cfg.closings_account_id && Math.abs(round2(z.closings)) > 0.004) lines.push(signed(cfg.closings_account_id, -round2(z.closings), 'Moved to the driver accounts'));
        const gap = round2(side(lines, 'credit') - side(lines, 'debit'));
        if (Math.abs(gap) > 0.004) lines.push(signed(await a.acc('opening'), gap, 'Opening balances'));
        const j = await postJournal(integ, { journal_date: day(from), reference_number: 'TRS-START',
          notes: 'Traseallo: what each driver owes and each hub holds when the driver and hub accounts started', line_items: merged(lines) });
        await sent('cash_start', 'start', 'TRS-START', j, 'Sent the opening balances of the drivers and hubs',
          { drivers: (open.drivers || []).length, hubs: open.started ? (open.hubs || []).filter((x) => Math.abs(x.balance) > 0.004).length : (round2(open.received_unpaid) > 0 ? 1 : 0), owed: round2(open.owed) });
      } catch (e) {
        await h.fail('cash_start', 'start', 'the opening balances', 'TRS-START', e);
        return budget;
      }
    }

    // 1. COD taken at the door after the start, one journal per driver and day (the cash taken, as the closing counts it)
    if (budget > 0) {
      const orders = await query(
        `SELECT x.* FROM (
           SELECT o.id, o.order_number, o.driver_id, d.full_name AS driver, o.client_id, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant,
                  UNIX_TIMESTAMP(COALESCE((SELECT MAX(w.created_at) FROM wallet_transactions w WHERE w.tenant_id = o.tenant_id AND w.order_id = o.id AND w.type = 'cod_collected'), o.delivered_at)) AS ts,
                  COALESCE((SELECT SUM(w.amount) FROM wallet_transactions w WHERE w.tenant_id = o.tenant_id AND w.order_id = o.id AND w.type = 'cod_collected'), ${codCashSql('o')}) AS amount
           FROM orders o
           JOIN drivers d ON d.id = o.driver_id AND d.tenant_id = o.tenant_id
           LEFT JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id
           LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'cod_door' AND l.local_id = CAST(o.id AS CHAR)
           WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1
             AND o.updated_at >= FROM_UNIXTIME(?) AND (l.id IS NULL OR l.state = 'retry')) x
         WHERE x.ts > ? ORDER BY x.ts, x.id LIMIT 500`, [integ.id, integ.tenant_id, from, from]);
      const groups = new Map();
      for (const o of orders) {
        const base = `${o.driver_id}|${day(o.ts)}`;
        let n = 0;
        while ((groups.get(`${base}|${n}`)?.orders.length || 0) >= 50) n += 1;
        const k = `${base}|${n}`;
        const g = groups.get(k) || { driver_id: o.driver_id, driver: o.driver, date: day(o.ts), orders: [], amount: 0 };
        g.orders.push(o); g.amount = round2(g.amount + round2(o.amount));
        groups.set(k, g);
      }
      for (const g of groups.values()) {
        if (budget <= 0) break;
        budget -= 1;
        const ref = `COD-${g.driver_id}-${g.date.replace(/-/g, '')}-${g.orders[0].id}`;
        try {
          const j = await postJournal(integ, { journal_date: g.date, reference_number: ref,
            notes: `Traseallo: COD taken at the door by ${g.driver}: ${g.orders.map((o) => o.order_number).join(', ')}`.slice(0, 500),
            line_items: [dr(await a.driver(g.driver_id, g.driver), g.amount, `COD taken by ${g.driver}`), ...await codLines(g.orders)] });
          for (const o of g.orders) await h.setLink(integ, 'cod_door', o.id, { remoteId: j?.id || 'none', number: ref });
          if (j) await logEvent(integ, { kind: 'books_cod_door', number: ref, message: `Sent ${g.amount.toFixed(2)} of COD taken by ${g.driver} on ${g.date} (${g.orders.length} orders)`,
            detail: { amount: g.amount, driver: g.driver, orders: g.orders.length, date: g.date } });
          counts.cod += 1;
        } catch (e) {
          for (const o of g.orders.slice(1)) await h.setLink(integ, 'cod_door', o.id, { number: ref, state: 'failed', error: e.message });
          await h.fail('cod_door', g.orders[0].id, 'COD at the door', ref, e);
        }
      }
    }

    // 2. The stream: every move after the start, oldest first
    if (budget > 0) {
      const links = new Map((await query(
        "SELECT kind, local_id, state, remote_id, number, journal FROM books_links WHERE integration_id = ? AND kind IN ('hub', 'closing', 'payout', 'advance', 'fee', 'expense', 'hub_void', 'closing_void', 'advance_void', 'expense_void', 'door_paid')",
        [integ.id])).map((l) => [`${l.kind}:${l.local_id}`, l]));
      const due = (kind, key) => { const l = links.get(`${kind}:${key}`); return !l || l.state === 'retry'; };
      const events = [];
      const { rows, ctx } = await hubMovesSince(integ.tenant_id, from + 1);
      for (const r of rows) if (r.ts > from && HUB_KINDS.includes(r.kind) && due('hub', r.key)) events.push({ type: 'hub', key: r.key, ts: r.ts, r });
      const closings = await query(
        `SELECT s.id, s.driver_id, d.full_name AS driver, s.status, s.amount_received, s.method, s.warehouse_id, UNIX_TIMESTAMP(s.created_at) AS ts
         FROM driver_settlements s LEFT JOIN drivers d ON d.id = s.driver_id
         WHERE s.tenant_id = ? AND s.status IN ('closed', 'voided') AND UNIX_TIMESTAMP(s.created_at) > ? ORDER BY s.id`,
        [integ.tenant_id, from]).catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; });
      for (const c of closings) if (c.status === 'closed' && due('closing', c.id)) events.push({ type: 'closing', key: String(c.id), ts: Number(c.ts), c });
      // A part payment (part) and an undone payout (never sent) since Nov 22 2026; the old shape until those columns exist
      const paySql = (v2) => `SELECT p.id, p.client_id, p.cod_total, p.fees_applied, p.refunds_applied, p.credits_applied, p.adjustments_applied, p.amount,
                p.method, p.reference, p.warehouse_id, UNIX_TIMESTAMP(p.created_at) AS ts, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant, ${v2 ? 'p.part' : '0 AS part'},
                (SELECT COALESCE(SUM(-ma.amount), 0) FROM merchant_adjustments ma WHERE ma.tenant_id = p.tenant_id AND ma.payout_id = p.id AND ma.kind = 'balance_pay' AND ma.voided_at IS NULL) AS balance_paid
         FROM merchant_payouts p LEFT JOIN clients c ON c.id = p.client_id AND c.tenant_id = p.tenant_id
         WHERE p.tenant_id = ? AND UNIX_TIMESTAMP(p.created_at) > ?${v2 ? ' AND p.voided_at IS NULL' : ''} ORDER BY p.id`;
      const pays = await query(paySql(true), [integ.tenant_id, from]).catch((e) => {
        if (e.code === 'ER_NO_SUCH_TABLE') return [];
        if (e.code === 'ER_BAD_FIELD_ERROR') return query(paySql(false), [integ.tenant_id, from]);
        throw e;
      });
      for (const p of pays) if (due('payout', p.id)) events.push({ type: 'payout', key: String(p.id), ts: Number(p.ts), p });
      // Advances not paid from a hub's cash (bank or other): out of the payouts bank
      const advs = await query(
        `SELECT a.id, a.driver_id, d.full_name AS driver, a.amount, a.method, UNIX_TIMESTAMP(a.created_at) AS ts
         FROM driver_adjustments a LEFT JOIN drivers d ON d.id = a.driver_id
         WHERE a.tenant_id = ? AND a.kind = 'advance' AND a.voided_at IS NULL AND a.amount > 0 AND a.id > ? AND UNIX_TIMESTAMP(a.created_at) > ?
           AND NOT (COALESCE(a.method, '') = 'cash' AND a.created_at >= COALESCE((SELECT ran_at FROM app_migrations WHERE name = ?), '2100-01-01'))`,
        [integ.tenant_id, Number(open.max?.adjustment) || 0, from, ADVANCE_CASH_CUTOVER]).catch(() => []);
      for (const x of advs) if (due('advance', x.id)) events.push({ type: 'advance', key: String(x.id), ts: Number(x.ts), x });
      // Fees taken out of the cash at the door or from what is paid back: out of what is owed to the sender
      const fees = await query(
        `SELECT o.id, o.order_number, o.sender_name, o.fee_paid_via, o.fee_paid_amount, UNIX_TIMESTAMP(o.fee_paid_at) AS ts
         FROM orders o WHERE o.tenant_id = ? AND o.fee_paid_via IN ('door', 'payback') AND o.fee_paid_amount > 0 AND UNIX_TIMESTAMP(o.fee_paid_at) > ?`,
        [integ.tenant_id, from]).catch(() => []);
      for (const f of fees) if (due('fee', f.id)) events.push({ type: 'fee', key: String(f.id), ts: Number(f.ts), f });
      // Driver expenses approved after the start (or made after it): not in the opening, so each goes on its own
      const exps = await query(
        `SELECT x.id, x.driver_id, d.full_name AS driver, x.category, x.amount, x.paid_by, x.notes, x.reference, DATE_FORMAT(x.spent_on, '%Y-%m-%d') AS day,
                UNIX_TIMESTAMP(COALESCE(x.decided_at, x.created_at)) AS ts
         FROM driver_expenses x LEFT JOIN drivers d ON d.id = x.driver_id
         WHERE x.tenant_id = ? AND x.voided_at IS NULL AND (x.status IS NULL OR x.status = 'approved') AND x.amount > 0
           AND (x.id > ? OR UNIX_TIMESTAMP(x.decided_at) > ?)`,
        [integ.tenant_id, Number(open.max?.expense) || 0, from]).catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR') return []; throw e; });
      for (const x of exps) if (due('expense', x.id)) events.push({ type: 'expense', key: String(x.id), ts: Math.max(Number(x.ts) || 0, from + 1), x });
      // Paid by card, payment link or bank transfer at the door (Velora, Nov 19 2026; lib/driver-cash.js orders.cod_paid_by): a
      // hand in counts only the cash for the hub, so that part leaves the driver's account for the bank
      const doorPaid = await query(
        `SELECT s.id, s.driver_id, d.full_name AS driver, UNIX_TIMESTAMP(s.settled_at) AS ts, COUNT(o.id) AS n,
                COALESCE(SUM(${codCashSql('o')}), 0) AS amount, GROUP_CONCAT(DISTINCT o.cod_paid_by) AS methods
         FROM cod_settlements s
         JOIN orders o ON o.tenant_id = s.tenant_id AND o.cod_paid_by IS NOT NULL AND JSON_CONTAINS(s.order_ids, CAST(o.id AS JSON))
         LEFT JOIN drivers d ON d.id = s.driver_id
         WHERE s.tenant_id = ? AND s.status IN ('completed', 'approved') AND UNIX_TIMESTAMP(s.settled_at) > ?
           AND NOT EXISTS (SELECT 1 FROM driver_settlements ds WHERE ds.tenant_id = s.tenant_id AND ds.cod_settlement_id = s.id)
         GROUP BY s.id, s.driver_id, d.full_name, s.settled_at`,
        [integ.tenant_id, from]).catch(() => []);
      for (const x of doorPaid) if (round2(x.amount) > 0 && due('door_paid', x.id)) events.push({ type: 'door_paid', key: String(x.id), ts: Number(x.ts), x });
      events.sort((x, y) => x.ts - y.ts || (x.r?.kind === 'opening' ? -1 : 0) - (y.r?.kind === 'opening' ? -1 : 0));

      for (const ev of events) {
        if (budget <= 0) break;
        budget -= 1;
        if (ev.type === 'hub') {
          const r = ev.r;
          const ref = r.reference || `HUB-${r.key}`;
          try {
            const hub = await a.hub(r.hub);
            let lines;
            if (r.kind === 'driver') lines = [dr(hub, r.in, `Handed in by ${r.driver || 'a driver'}`), cr(await a.driver(r.driver_id, r.driver), r.in, `Handed in (${r.orders || 0} orders)`)];
            else if (r.kind === 'sender') lines = [dr(payable, r.out, `Paid back to ${r.sender || 'a sender'}`), cr(hub, r.out, `Paid back to ${r.sender || 'a sender'}`)];
            else if (r.kind === 'advance') lines = [dr(await a.acc('advances'), r.out, `Advance to ${r.driver || 'a driver'}`), cr(hub, r.out, `Advance to ${r.driver || 'a driver'}`)];
            else if (r.kind === 'expense') lines = [dr(await a.acc('hub_expenses'), r.out, `${r.category || 'other'}${r.note ? `: ${r.note}` : ''}`), cr(hub, r.out, `Expense: ${r.category || 'other'}`)];
            else if (r.kind === 'deposit') lines = [dr(await a.bank(r.bank), r.out, `Deposit${r.bank ? ` at ${r.bank}` : ''}`), cr(hub, r.out, 'Deposited at the bank')];
            else if (r.kind === 'difference') lines = r.in > 0 ? [dr(hub, r.in, 'Counted more than expected'), cr(await a.acc('over_short'), r.in, 'Cash over')] : [dr(await a.acc('over_short'), r.out, 'Cash short'), cr(hub, r.out, 'Counted less than expected')];
            else if (r.kind === 'fee') lines = [dr(hub, r.in, `Delivery fee paid at the counter${r.sender ? ` by ${r.sender}` : ''}`), cr(cfg.clearing_account_id, r.in, `Fee for ${r.reference}`)];
            else {
              // The cash box started: each hub set to its count (the opening's hub to the amount counted, the others to nothing)
              lines = [];
              for (const hb of ctx.hubs) {
                const acc = await a.hub(hb.id, hb.name);
                const gap = round2((hb.id === r.hub ? r.in : 0) - await sentBalance(integ, acc));
                if (Math.abs(gap) > 0.004) lines.push(signed(acc, gap, hb.id === r.hub ? 'Cash box started: the count' : 'Cash box started'));
              }
              const rest = round2(side(lines, 'debit') - side(lines, 'credit'));
              if (Math.abs(rest) > 0.004) lines.push(signed(await a.acc('opening'), -rest, 'Cash box started'));
            }
            const j = await postJournal(integ, { journal_date: day(r.ts), reference_number: ref, notes: `Traseallo hub cash: ${r.kind}${r.by ? ` by ${r.by}` : ''}`, line_items: lines });
            await sent('hub', r.key, ref, j, `Sent ${ref} (${r.kind}, ${round2(r.in || r.out).toFixed(2)})`, { move: r.kind, amount: round2(r.in || r.out), driver: r.driver || null });
          } catch (e) {
            await h.fail('hub', r.key, 'hub cash move', ref, e);
          }
        } else if (ev.type === 'closing') {
          const c = ev.c;
          const ref = `DS-${c.id}`;
          try {
            const j = await postJournal(integ, { journal_date: day(c.ts), reference_number: ref, notes: `Traseallo: driver closing ${ref} for ${c.driver}`,
              line_items: merged(await closingLines(integ, a, ctx, open, c)) });
            await sent('closing', c.id, ref, j, `Sent the driver closing ${ref} for ${c.driver}`, { driver: c.driver, received: round2(c.amount_received) });
          } catch (e) {
            await h.fail('closing', c.id, 'driver closing', ref, e);
          }
        } else if (ev.type === 'payout') {
          const p = ev.p;
          const ref = `MPAY-${p.id}`;
          const name = p.merchant || `merchant ${p.client_id}`;
          try {
            const cod = round2(p.cod_total); const fees = round2(p.fees_applied); const refunds = round2(p.refunds_applied);
            const credits = round2(p.credits_applied); const adj = round2(p.adjustments_applied); const paid = round2(p.amount);
            // Invoices paid from the balance this payout took (Velora, Nov 19 2026): their payment sits in the clearing account
            const bal = round2(p.balance_paid);
            const cash = String(p.method || '').toLowerCase() === 'cash';
            // A part payment (Nov 22 2026): that much of what is owed to the shipper, paid ahead of the rest
            const owedOff = Number(p.part) ? paid : round2(cod + adj + bal);
            const lines = [
              { ...signed(payable, owedOff, Number(p.part) ? `Part payment to ${name}` : `COD paid out to ${name}`), ...(p.client_id ? { customer_id: await contactOf(p.client_id) } : {}) },
              cr(cash ? await a.hub(ctx.hubOf(p.warehouse_id)) : await a.bank(null), paid, `Paid to ${name}${p.reference ? ` (${p.reference})` : ''}`),
              cr(cfg.clearing_account_id, fees, 'Delivery fees taken from the COD'),
              cr(cfg.clearing_account_id, bal, 'Invoices paid from the balance, taken from the COD'),
            ];
            if (refunds > 0.004) lines.push(cr(await a.acc('refunds'), refunds, 'Refunds paid to customers, taken back'));
            if (credits > 0.004) {
              if (!cfg.ar_account_id) throw new StoreError('SETUP', `Save the ${L.name} settings again (no Accounts Receivable account kept)`);
              lines.push(dr(cfg.ar_account_id, credits, 'Credit paid back to the merchant', { customer_id: await h.customerFor(integ, p.client_id, cfg) }));
            }
            const j = await postJournal(integ, { journal_date: day(p.ts), reference_number: ref,
              notes: `Traseallo: payout ${ref} to ${name}: COD ${cod.toFixed(2)}, fees ${fees.toFixed(2)}, paid ${paid.toFixed(2)}`, line_items: lines });
            await sent('payout', p.id, ref, j, `Sent payout ${ref} to ${name}: COD ${cod.toFixed(2)}, fees ${fees.toFixed(2)}, paid ${paid.toFixed(2)}`,
              { merchant: name, cod, fees, paid, refunds, credits, adjustments: adj, cash });
          } catch (e) {
            await h.fail('payout', p.id, 'payout', ref, e);
          }
        } else if (ev.type === 'door_paid') {
          const x = ev.x;
          const ref = `DOORPAY-${x.id}`;
          const amount = round2(x.amount);
          const how = String(x.methods || '').split(',').filter(Boolean).map(m => m.replace('_', ' ')).join(', ') || 'card';
          try {
            const bank = cfg.deposit_account_id || await a.bank(null);
            const j = await postJournal(integ, { journal_date: day(x.ts), reference_number: ref, notes: `Traseallo: paid by ${how} at the door, handed in by ${x.driver} with CODSET-${x.id}`.slice(0, 500),
              line_items: [dr(bank, amount, `Paid by ${how} at the door (${x.n} orders)`), cr(await a.driver(x.driver_id, x.driver), amount, `Paid by ${how} at the door (${x.n} orders)`)] });
            await sent('door_paid', x.id, ref, j, `Sent ${ref}: ${amount.toFixed(2)} paid by ${how} at the door`, { driver: x.driver, amount });
          } catch (e) {
            await h.fail('door_paid', x.id, 'payment at the door', ref, e);
          }
        } else if (ev.type === 'advance') {
          const x = ev.x;
          const ref = `DADV-${x.id}`;
          try {
            const j = await postJournal(integ, { journal_date: day(x.ts), reference_number: ref, notes: `Traseallo: advance to ${x.driver} (${x.method || 'not cash'})`,
              line_items: [dr(await a.acc('advances'), x.amount, `Advance to ${x.driver}`), cr(await a.bank(null), x.amount, `Advance to ${x.driver}`)] });
            await sent('advance', x.id, ref, j, `Sent the advance ${ref} to ${x.driver}`, { driver: x.driver, amount: round2(x.amount) });
          } catch (e) {
            await h.fail('advance', x.id, 'advance', ref, e);
          }
        } else if (ev.type === 'expense') {
          const x = ev.x;
          const ref = `DEXP-${x.id}`;
          try {
            const account = await a.expense(x.category);
            const through = x.paid_by === 'company' ? await a.bank(null) : await a.driver(x.driver_id, x.driver);
            const amount = round2(x.amount);
            const description = `${x.driver || 'Driver'}: ${x.category}${x.notes ? `, ${x.notes}` : ''}${x.paid_by === 'company' ? ' (paid by the company)' : ''}`.slice(0, 500);
            const body = { account_id: account, paid_through_account_id: through, date: x.day, amount, reference_number: ref, description,
              ...(cfg.uae && cfg.place_default ? { place_of_supply: cfg.place_default } : {}) };
            // Zoho Books: a connection made before ZB2g lacks the expenses permission (SCOPE, only this expense waits, ledger-zoho.js)
            const id = await L.postExpense(integ, body);
            if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not return the expense`);
            // Kept as journal lines: a removal reverses them, a hub count adds them up
            await sent('expense', x.id, ref, { id: String(id), lines: [dr(account, amount, description), cr(through, amount, description)] },
              `Sent the driver expense ${ref} (${x.driver}, ${x.category}, ${amount.toFixed(2)})`, { driver: x.driver, amount, category: x.category, paid_by: x.paid_by });
          } catch (e) {
            await h.fail('expense', x.id, 'driver expense', ref, e);
          }
        } else {
          const f = ev.f;
          const ref = `FEE-${f.order_number}`;
          try {
            const j = await postJournal(integ, { journal_date: day(f.ts), reference_number: ref,
              notes: `Traseallo: delivery fee for ${f.order_number} taken out of the cash ${f.fee_paid_via === 'door' ? 'at the door' : 'paid back'}`,
              line_items: [dr(payable, f.fee_paid_amount, `Fee for ${f.order_number}${f.sender_name ? ` (${f.sender_name})` : ''}`), cr(cfg.clearing_account_id, f.fee_paid_amount, `Fee for ${f.order_number}`)] });
            await sent('fee', f.id, ref, j, `Sent the fee ${ref} taken out of the cash`, { order: f.order_number, amount: round2(f.fee_paid_amount) });
          } catch (e) {
            await h.fail('fee', f.id, 'fee', ref, e);
          }
        }
      }

      // 3. Undone after it was sent: a reversing journal with the lines that were sent
      const undone = [];
      const live = new Set(rows.map((r) => r.key));
      for (const [k, l] of links) {
        if (l.state !== 'sent' || !l.journal) continue;
        const kind = k.split(':')[0];
        const key = k.slice(kind.length + 1);
        if (kind === 'hub' && !live.has(key) && due('hub_void', key) && (await hubMoveUndone(integ.tenant_id, key))) undone.push({ kind, key, l });
        if (kind === 'closing' && due('closing_void', key) && closings.some((c) => String(c.id) === key && c.status === 'voided')) undone.push({ kind, key, l });
        if (kind === 'expense' && due('expense_void', key)) {
          const [v] = await query('SELECT id FROM driver_expenses WHERE id = ? AND tenant_id = ? AND voided_at IS NOT NULL', [Number(key), integ.tenant_id]);
          if (v) undone.push({ kind, key, l });
        }
        if (kind === 'advance' && due('advance_void', key)) {
          const [v] = await query('SELECT id FROM driver_adjustments WHERE id = ? AND tenant_id = ? AND voided_at IS NOT NULL', [Number(key), integ.tenant_id]);
          if (v) undone.push({ kind, key, l });
        }
      }
      for (const u of undone) {
        if (budget <= 0) break;
        budget -= 1;
        const was = u.l.number || `${u.kind}-${u.key}`;
        const ref = `${was}-VOID`;
        try {
          const j = await postJournal(integ, { journal_date: h.dayIn(tz, new Date()), reference_number: ref, notes: `Traseallo: ${was} was undone`, line_items: reversed(jsonOf(u.l.journal, []) || []) });
          await sent(`${u.kind}_void`, u.key, ref, j, `Reversed ${was} (undone in Traseallo)`, { number: was });
          await h.setLink(integ, u.kind, u.key, { state: 'voided' });
        } catch (e) {
          await h.fail(`${u.kind}_void`, u.key, 'the reversal of', ref, e);
        }
      }
    }
  } finally {
    await a.save();
  }
  return budget;
}

/** A closing's journal lines (driver_settlement_lines): COD and carried are on the driver's account already */
export async function closingLines(integ, a, ctx, open, c) {
  const driverAcc = await a.driver(c.driver_id, c.driver);
  const parts = await query('SELECT kind, ref_id, amount FROM driver_settlement_lines WHERE settlement_id = ? AND tenant_id = ?', [c.id, integ.tenant_id]);
  const max = open.max || {};
  const lines = [];
  for (const p of parts) {
    const v = round2(p.amount);
    // COD and carried are on the driver's account already; each driver expense went on its own (ZB2e) or was in the opening
    if (Math.abs(v) <= 0.004 || ['cod', 'carried', 'expense'].includes(p.kind)) continue;
    if (p.kind === 'advance') { lines.push(dr(driverAcc, v, 'Advance paid back'), cr(await a.acc('advances'), v, `${c.driver}: advance paid back`)); continue; }
    // In the opening already: what was open before the start
    const table = p.kind === 'expense' ? 'expense' : ['deduction', 'credit'].includes(p.kind) ? 'adjustment' : 'earning';
    if (Number(p.ref_id) && Number(p.ref_id) <= Number(max[table] || 0)) continue;
    if (v < 0) lines.push(dr(await a.acc(p.kind === 'expense' ? 'driver_expenses' : 'driver_pay'), -v, `${c.driver}: ${p.kind}`), cr(driverAcc, -v, p.kind));
    else lines.push(dr(driverAcc, v, p.kind), cr(await a.acc('driver_deductions'), v, `${c.driver}: ${p.kind}`));
  }
  const got = round2(c.amount_received);
  const bank = ['bank_transfer', 'other'].includes(String(c.method || ''));
  const where = bank ? await a.bank(null) : await a.hub(ctx.hubOf(c.warehouse_id));
  if (got > 0) lines.push(dr(where, got, `Paid by ${c.driver} at the closing`), cr(driverAcc, got, 'Paid at the closing'));
  if (got < 0) lines.push(dr(driverAcc, -got, 'Paid to the driver at the closing'), cr(where, -got, `Paid to ${c.driver} at the closing`));
  return lines;
}

/** Whether a hub move that is gone from the ledger was undone (voided), not only out of the window */
export async function hubMoveUndone(tenantId, key) {
  const id = Number(String(key).slice(1));
  const one = async (sql) => (await query(sql, [id, tenantId]).catch(() => []))[0] || null;
  switch (String(key)[0]) {
    case 'e': return !!(await one('SELECT id FROM cash_box_entries WHERE id = ? AND tenant_id = ? AND voided_at IS NOT NULL'));
    case 's': return !!(await one("SELECT id FROM cod_settlements WHERE id = ? AND tenant_id = ? AND status NOT IN ('completed', 'approved')"));
    case 'a': return !!(await one('SELECT id FROM driver_adjustments WHERE id = ? AND tenant_id = ? AND voided_at IS NOT NULL'));
    default: return false;
  }
}

/** The settings page: each driver and hub with the account it goes to (kept, or the one that would be found or made) */
export async function cashAccountsView(integ, cfg, accounts) {
  const drivers = await query('SELECT id, full_name, is_active FROM drivers WHERE tenant_id = ? ORDER BY is_active DESC, full_name', [integ.tenant_id]);
  const ctx = await hubContext(integ.tenant_id);
  const taken = Object.values(cfg.driver_accounts || {}).map(String).filter((x) => x !== 'new');
  const out = { drivers: [], hubs: [] };
  for (const d of drivers) {
    const kept = cfg.driver_accounts?.[String(d.id)];
    const hit = kept ? null : matchDriverAccount(accounts, d.full_name, taken);
    if (hit) taken.push(hit.id);
    out.drivers.push({ id: Number(d.id), name: d.full_name, active: !!d.is_active, account_id: kept || hit?.id || 'new', found: !!hit, new_name: driverAccountName(d.full_name) });
  }
  for (const hb of ctx.hubs) {
    const kept = cfg.hub_accounts?.[String(hb.id)];
    out.hubs.push({ id: hb.id, name: hb.name || null, main: hb.main, account_id: kept || 'new', new_name: hubAccountName(hb.name) });
  }
  return out;
}
