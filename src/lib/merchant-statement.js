/**
 * merchant-statement.js — a merchant's statement of account for a period (Clients › Statement and the
 * merchant portal's Statement): the opening balance, every dated line with the running balance, the
 * closing balance, and what makes up the balance now. + = the company owes the merchant.
 *
 * Lines:
 *   opening          the balance brought from the previous system (Import › Opening balances)  ±
 *   cod              COD collected from the merchant's customers, on the delivery day          +
 *                    (the cash the driver took, D17; an order already paid out: what its payout paid,
 *                    the planned amount for payouts made before release 1.6a; `planned` when less was taken)
 *   delivered        a delivered order with no cash through the company (prepaid, a bank         0
 *                    transfer, the customer paid the shipper, nothing to collect), on the delivery day,
 *                    so every delivered order shows (owner, Nov 22 2026); `paid` says how it was paid
 *   cod_outside      COD paid out outside Traseallo before payouts were tracked, same day      −
 *   invoice          delivery fee invoices, on the day issued (drafts never)                    −
 *   failed_charge    failed delivery charges, on the day issued                                 −
 *   credit_note      credit notes                                                               +
 *   void             an invoice voided, on the day voided (a voided credit note: −)            +
 *   payment          the merchant paid an invoice (Record payment; Mark paid = the rest)        +
 *                    (method 'balance': paid from their balance, Velora Nov 19 2026)
 *   balance_pay      what an invoice paid from the balance takes from it, the next payout      −
 *                    takes it from their cash (lib/balance-pay.js); with its payment it nets 0
 *   invoice_outside  the unpaid part of invoices of orders paid out outside Traseallo           +
 *   refund           cash the courier refunded a customer of the merchant                       −
 *   case_credit      a merchant case paid them for a parcel or missing cash (release 1.8f-f):  +
 *                    "Case 12: Missing cash on TRS-4688"; paid in their next payout
 *   payout           paid to the merchant (the net of the COD, fees, refunds and credit)        −
 *                    (`part`: a part payment, Nov 22 2026: an amount paid ahead of the rest, which the next payout
 *                    takes off; its own part_paid row is not a line. An undone payout is left out altogether.)
 * Invoices voided before voids were dated (no voided_at) are left out, with their payments and
 * credit notes. A payout's fee netting and the credit it pays back are not lines (lib/invoice-payments.js
 * keeps them as rows): the payout line is the net. Past orders imported from the previous system
 * (created_via 'import_history') are left out: their money is settled outside, and the opening
 * balance carries what was still owed. The closing balance of a statement that ends
 * today equals the balance now (tested).
 *
 * Net amount (owner, Nov 24 2026: "قيمة التحصيل ناقص رسوم التوصيل = المبلغ الصافي"): every order line carries `cod` (the cash
 * collected through the company), `fee` (its delivery fee) and `net` = cod less fee, what that order earns the shipper:
 *   cod             the cash taken less the fee. When the customer pays the fee at the door the cash holds it, so net = goods
 *   delivered       0 less the fee (prepaid, paid to the shipper, a bank transfer): the shipper owes the fee
 *   failed_charge   0 less the live failed delivery charge (a voided charge: nothing)
 * Shown only, like the fee: the money itself is the lines' own credit and debit. Other lines carry no net (0 on the page).
 * totals.cod / fee / net add them up for the period.
 */
import { query } from './database.js';
import { ensureInvoiceLedgerSchema } from './invoice-payments.js';
import { ensureMerchantPayoutSchema, isCaseCredit, nameCaseRows, PART_KIND } from './merchant-payouts.js';
import { ensureOrderSourceColumns } from './order-source.js';
import { statementPeriod, BOM, csvCell, csvTime } from './driver-statement.js';
import { codCashSql } from './cod-cash.js';
import { attachExtras } from './extra-charges.js';
import { caseLinksReady } from './merchant-case-schema.js';
import { caseText, caseTitle } from './merchant-case-strings.js';
import { fileStem } from './download-name.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
export const KINDS = ['opening', 'cod', 'delivered', 'cod_outside', 'invoice', 'failed_charge', 'credit_note', 'void', 'payment', 'balance_pay', 'invoice_outside', 'refund', 'case_credit', 'payout'];
const ORDER = Object.fromEntries(KINDS.map((k, i) => [k, i]));

export class StatementError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// The company's zone when Intl knows it, else UTC (release 1.8f-f, M9: never another country's)
const companyTz = (tz) => {
  if (!tz) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; }
};

async function companyOf(tenantId) {
  const [t] = await query('SELECT name, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  return { name: t?.name || '', currency: t?.currency || '', tz: companyTz(t?.timezone) };
}

// Delivered orders with no cash through the company (owner, Nov 22 2026). orders.cod_paid_by ('merchant': the customer paid
// the shipper, lib/paid-to-shipper.js) is read when the column is there
async function noCashOrders(tenantId, clientId, bySource) {
  const sql = (paidBy) => `SELECT o.id, o.order_number, ${bySource ? 'o.reference_id' : 'NULL'} AS reference_id, o.recipient_name, o.payment_method,
      o.delivery_fee, o.discount, o.vat_amount, ${paidBy ? 'o.cod_paid_by' : 'NULL'} AS cod_paid_by, UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts
    FROM orders o
    WHERE o.tenant_id = ? AND o.client_id = ? AND o.status = 'delivered' AND (o.payment_method <> 'cod' OR COALESCE(o.cod_amount, 0) <= 0)${bySource ? " AND COALESCE(o.created_via, '') <> 'import_history'" : ''}`;
  try { return await query(sql(true), [tenantId, clientId]); }
  catch (e) { if (e.code === 'ER_BAD_FIELD_ERROR') return query(sql(false), [tenantId, clientId]); throw e; }
}

/** Every line of a merchant's account (oldest first) and what is open now */
async function ledger(tenantId, clientId) {
  await ensureMerchantPayoutSchema();
  await ensureInvoiceLedgerSchema();
  const bySource = await ensureOrderSourceColumns();
  const links = await caseLinksReady(); // case_id and order_id of case credits only once they exist (release 1.8f-f)
  const [cod, docs, payments, refunds, payouts, adjustments] = await Promise.all([
    query(
      `SELECT o.id, o.order_number, ${bySource ? 'o.reference_id' : 'NULL'} AS reference_id, o.recipient_name, o.cod_amount, ${codCashSql('o')} AS cash, o.cod_collected, o.merchant_payout_id,
              o.delivery_fee, o.discount, o.vat_amount, UNIX_TIMESTAMP(COALESCE(o.delivered_at, o.updated_at)) AS ts
       FROM orders o
       WHERE o.tenant_id = ? AND o.client_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod'
         AND o.cod_amount > 0 AND o.cod_collected >= 1${bySource ? " AND COALESCE(o.created_via, '') <> 'import_history'" : ''}`,
      [tenantId, clientId]
    ),
    query(
      `SELECT i.id, i.invoice_number, COALESCE(i.invoice_type, 'invoice') AS invoice_type, i.total_amount, i.status,
              i.order_id, i.original_invoice_id, o.order_number, ${bySource ? 'o.reference_id' : 'NULL'} AS reference_id, o.merchant_payout_id, o.recipient_name,
              UNIX_TIMESTAMP(COALESCE(i.issued_at, i.created_at)) AS ts, UNIX_TIMESTAMP(i.voided_at) AS voided_ts
       FROM invoices i
       LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
       WHERE i.tenant_id = ? AND i.client_id = ? AND i.status <> 'draft'
         AND COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge', 'credit_note')`,
      [tenantId, clientId]
    ),
    query(
      `SELECT p.id, p.invoice_id, p.source, p.amount, p.method, p.reference, UNIX_TIMESTAMP(p.paid_at) AS ts
       FROM invoice_payments p
       JOIN invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id
       WHERE p.tenant_id = ? AND i.client_id = ?`,
      [tenantId, clientId]
    ),
    query(
      `SELECT r.id, r.refund_amount, r.refund_payout_id, UNIX_TIMESTAMP(r.refunded_at) AS ts, o.id AS order_id, o.order_number, ${bySource ? 'o.reference_id' : 'NULL'} AS reference_id
       FROM returns_requests r
       JOIN orders o ON o.id = r.order_id AND o.tenant_id = r.tenant_id
       WHERE r.tenant_id = ? AND o.client_id = ? AND r.refund_by = 'courier' AND r.refund_amount > 0 AND r.refunded_at IS NOT NULL`,
      [tenantId, clientId]
    ),
    query(
      `SELECT id, amount, cod_total, fees_applied, refunds_applied, credits_applied, adjustments_applied, method, reference, order_cash, part, balance_before,
              JSON_LENGTH(order_ids) AS order_count, UNIX_TIMESTAMP(created_at) AS ts
       FROM merchant_payouts WHERE tenant_id = ? AND client_id = ? AND voided_at IS NULL`,
      [tenantId, clientId]
    ),
    query(
      `SELECT id, kind, amount, notes, payout_id, UNIX_TIMESTAMP(happened_at) AS ts${links ? ', case_id, order_id' : ''}
       FROM merchant_adjustments WHERE tenant_id = ? AND client_id = ? AND voided_at IS NULL`,
      [tenantId, clientId]
    ),
  ]);

  const byId = new Map(docs.map(d => [d.id, d]));
  const voided = (d) => ['void', 'cancelled'].includes(d.status);
  const hiddenDoc = (d) => voided(d) && d.voided_ts == null; // voided before voids were dated
  const visible = (d) => {
    if (!d || hiddenDoc(d)) return false;
    const original = d.invoice_type === 'credit_note' && d.original_invoice_id ? byId.get(d.original_invoice_id) : null;
    return !(original && hiddenDoc(original));
  };
  const live = (d) => visible(d) && !voided(d);

  const lines = [];
  const add = (l) => { if (l.ts != null) lines.push({ ...l, amount: round2(l.amount) }); };

  // Case credits are their own line, named by their case and order (release 1.8f-f, R22); every other kind is the opening
  await nameCaseRows(tenantId, adjustments);
  for (const a of adjustments) {
    // A part payment's own row (Nov 22 2026): the part payment is the line; this only says the next payout takes it
    if (a.kind === PART_KIND) continue;
    if (a.kind === 'balance_pay') {
      // An invoice paid from the balance (notes hold its number): taken from what the company holds for them
      add({ ts: Number(a.ts), kind: 'balance_pay', amount: a.amount, id: a.id, invoice_number: a.notes || null });
    } else if (isCaseCredit(a)) {
      add({ ts: Number(a.ts), kind: 'case_credit', id: a.id, case_id: a.case_id ?? null, case_number: a.case_number ?? null, case_kind: a.case_kind ?? null,
        order_id: a.order_id ?? null, order_number: a.order_number ?? null, notes: a.notes || null, amount: a.amount });
    } else {
      add({ ts: Number(a.ts), kind: 'opening', amount: a.amount, id: a.id, notes: a.notes || null });
    }
  }

  // The cash each order counts for (D17): what its payout paid; before release 1.6a payouts paid the planned
  // amount, as did COD paid out outside Traseallo; an order not paid out yet, the cash the driver took
  const paidCash = new Map();
  for (const p of payouts) {
    let m = p.order_cash;
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch { m = null; } }
    if (m && typeof m === 'object') for (const [id, v] of Object.entries(m)) paidCash.set(Number(id), round2(v));
  }
  const cashOf = (o) => (paidCash.has(o.id) ? paidCash.get(o.id) : o.merchant_payout_id != null ? round2(o.cod_amount) : round2(o.cash));
  // Each order line shows its delivery fee (owner, Nov 22 2026): the live fee invoice's total, else the order's fee after
  // its discount with its VAT. Shown only: the fee itself is the invoice's own debit line
  const feeInvoice = new Map();
  for (const d of docs) {
    if (d.invoice_type === 'invoice' && d.order_id != null && !['void', 'cancelled'].includes(d.status)) feeInvoice.set(Number(d.order_id), Math.abs(round2(d.total_amount)));
  }
  const feeOf = (o) => (feeInvoice.has(Number(o.id)) ? feeInvoice.get(Number(o.id))
    : round2(Math.max(0, round2(o.delivery_fee) - round2(o.discount)) + Math.max(0, round2(o.vat_amount))));
  for (const o of cod) {
    const cash = cashOf(o);
    const fee = feeOf(o);
    // the net amount: the cash less the fee (owner, Nov 24 2026)
    add({ ts: Number(o.ts), kind: 'cod', amount: cash, id: o.id, order_id: o.id, order_number: o.order_number,
      order_reference: o.reference_id || null, recipient_name: o.recipient_name || null, cod: cash, fee, net: round2(cash - fee),
      ...(cash < round2(o.cod_amount) - 0.004 ? { planned: round2(o.cod_amount) } : {}) });
    if (o.merchant_payout_id === 0) add({ ts: Number(o.ts), kind: 'cod_outside', amount: -cash, id: o.id, order_id: o.id, order_number: o.order_number, order_reference: o.reference_id || null });
  }
  // A delivered order with no cash through the company: 0, with how it was paid
  for (const o of await noCashOrders(tenantId, clientId, bySource)) {
    const fee = feeOf(o);
    add({ ts: Number(o.ts), kind: 'delivered', amount: 0, id: o.id, order_id: o.id, order_number: o.order_number,
      order_reference: o.reference_id || null, recipient_name: o.recipient_name || null, cod: 0, fee, net: round2(-fee),
      paid: o.cod_paid_by === 'merchant' ? 'paid_to_shipper' : o.payment_method === 'cod' ? 'no_cash' : (o.payment_method || 'prepaid') });
  }

  const paid = new Map();     // invoice → all its payment rows (incl. payout netting and credit paid back)
  for (const p of payments) {
    const d = byId.get(p.invoice_id);
    if (!visible(d)) continue;
    paid.set(d.id, round2((paid.get(d.id) || 0) + round2(p.amount)));
    if (p.source === 'payment' || p.source === 'status' || p.source === 'balance') {
      add({ ts: Number(p.ts), kind: 'payment', amount: p.amount, id: p.id, invoice_id: d.id, invoice_number: d.invoice_number,
        order_id: d.order_id, order_number: d.order_number, order_reference: d.reference_id || null, method: p.method || null, reference: p.reference || null, source: p.source });
    }
  }
  const credited = new Map(); // invoice → its live credit notes
  for (const d of docs) {
    if (d.invoice_type !== 'credit_note' || !live(d) || !d.original_invoice_id) continue;
    credited.set(d.original_invoice_id, round2((credited.get(d.original_invoice_id) || 0) + Math.abs(round2(d.total_amount))));
  }

  for (const d of docs) {
    if (!visible(d)) continue;
    const total = Math.abs(round2(d.total_amount));
    const base = { id: d.id, invoice_id: d.id, invoice_number: d.invoice_number, order_id: d.order_id, order_number: d.order_number, order_reference: d.reference_id || null,
      recipient_name: d.recipient_name || null };
    if (d.invoice_type === 'credit_note') {
      add({ ...base, ts: Number(d.ts), kind: 'credit_note', amount: total, original_number: byId.get(d.original_invoice_id)?.invoice_number || null });
      if (d.voided_ts != null) add({ ...base, ts: Number(d.voided_ts), kind: 'void', amount: -total, voided_kind: 'credit_note' });
      continue;
    }
    // A live failed delivery charge is its order's fee: nothing collected, so its net is the charge as a minus (Nov 24 2026)
    const failedFee = d.invoice_type === 'failed_charge' && !voided(d) ? { cod: 0, fee: total, net: round2(-total) } : {};
    add({ ...base, ts: Number(d.ts), kind: d.invoice_type, amount: -total, ...failedFee });
    if (d.voided_ts != null) add({ ...base, ts: Number(d.voided_ts), kind: 'void', amount: total, voided_kind: d.invoice_type });
    if (!voided(d) && d.merchant_payout_id === 0) {
      // The COD of this order was paid out outside Traseallo: so was what is unpaid of its invoice
      const rest = round2(total - (paid.get(d.id) || 0) - (credited.get(d.id) || 0));
      if (rest > 0) add({ ...base, ts: Number(d.ts), kind: 'invoice_outside', amount: rest });
    }
  }

  for (const r of refunds) add({ ts: Number(r.ts), kind: 'refund', amount: -r.refund_amount, id: r.id, order_id: r.order_id, order_number: r.order_number, order_reference: r.reference_id || null });
  // The case credits each payout paid: part of adjustments_applied, the rest is the previous system's (release 1.8f-f)
  const casesPaid = new Map();
  const balancePaid = new Map(); // and the invoices paid from the balance it took (Velora, Nov 19 2026)
  const partPaid = new Map();    // and the part payments made before it that it took (Nov 22 2026)
  for (const a of adjustments) {
    if (a.payout_id != null && isCaseCredit(a)) casesPaid.set(Number(a.payout_id), round2((casesPaid.get(Number(a.payout_id)) || 0) + round2(a.amount)));
    if (a.payout_id != null && a.kind === 'balance_pay') balancePaid.set(Number(a.payout_id), round2((balancePaid.get(Number(a.payout_id)) || 0) - round2(a.amount)));
    if (a.payout_id != null && a.kind === PART_KIND) partPaid.set(Number(a.payout_id), round2((partPaid.get(Number(a.payout_id)) || 0) - round2(a.amount)));
  }
  for (const p of payouts) {
    add({ ts: Number(p.ts), kind: 'payout', amount: -p.amount, id: p.id, reference_number: `MPAY-${p.id}`, method: p.method || null, reference: p.reference || null,
      cod_total: round2(p.cod_total), fees_applied: round2(p.fees_applied), refunds_applied: round2(p.refunds_applied),
      credits_applied: round2(p.credits_applied), adjustments_applied: round2(p.adjustments_applied), case_credits_applied: casesPaid.get(Number(p.id)) || 0,
      balance_paid_applied: balancePaid.get(Number(p.id)) || 0, part_paid_applied: partPaid.get(Number(p.id)) || 0,
      part: !!Number(p.part), balance_before: p.balance_before == null ? null : round2(p.balance_before),
      order_count: Number(p.order_count) || 0 });
  }
  lines.sort((a, b) => a.ts - b.ts || ORDER[a.kind] - ORDER[b.kind] || a.id - b.id);

  // What is open now
  const now = { previous_balance: 0, case_credits: 0, balance_paid: 0, part_paid: 0, cod_handed_in: 0, cod_with_drivers: 0, invoices_due: 0, open_invoices: 0, credits_due: 0, refunds_due: 0 };
  for (const a of adjustments) {
    if (a.payout_id != null) continue;
    if (isCaseCredit(a)) now.case_credits = round2(now.case_credits + round2(a.amount)); // not paid out yet (release 1.8f-f)
    else if (a.kind === 'balance_pay') now.balance_paid = round2(now.balance_paid - round2(a.amount)); // the next payout takes it
    else if (a.kind === PART_KIND) now.part_paid = round2(now.part_paid - round2(a.amount)); // paid ahead; the next payout takes it
    else now.previous_balance = round2(now.previous_balance + round2(a.amount));
  }
  for (const o of cod) {
    if (o.merchant_payout_id != null) continue;
    if (Number(o.cod_collected) >= 2) now.cod_handed_in = round2(now.cod_handed_in + cashOf(o));
    else now.cod_with_drivers = round2(now.cod_with_drivers + cashOf(o));
  }
  for (const d of docs) {
    if (!live(d)) continue;
    if (d.invoice_type === 'credit_note') {
      // credit not against one of the merchant's live invoices is owed as it is
      if (!d.original_invoice_id || !live(byId.get(d.original_invoice_id))) now.credits_due = round2(now.credits_due + Math.abs(round2(d.total_amount)));
      continue;
    }
    const rest = round2(round2(d.total_amount) - (paid.get(d.id) || 0) - (credited.get(d.id) || 0));
    if (rest > 0.004 && d.merchant_payout_id !== 0) { now.invoices_due = round2(now.invoices_due + rest); now.open_invoices += 1; }
    else if (rest < -0.004) now.credits_due = round2(now.credits_due - rest);
  }
  for (const r of refunds) if (r.refund_payout_id == null) now.refunds_due = round2(now.refunds_due + round2(r.refund_amount));
  now.balance = round2(now.previous_balance + now.case_credits - now.balance_paid - now.part_paid + now.cod_handed_in + now.cod_with_drivers - now.invoices_due + now.credits_due - now.refunds_due);
  return { lines, now };
}

/**
 * The statement of one merchant for a period (from / to: YYYY-MM-DD in the company's time zone, both
 * included; default this month so far).
 */
export async function merchantStatement({ tenantId, clientId, from, to, now: nowMs = Date.now() }) {
  const company = await companyOf(tenantId);
  const period = statementPeriod({ from, to }, company.tz, nowMs);
  if (period.error) throw new StatementError(400, 'BAD_PERIOD', period.error);
  const [client] = await query(
    'SELECT id, full_name, company_name, phone, email FROM clients WHERE id = ? AND tenant_id = ?',
    [clientId, tenantId]
  );
  if (!client) throw new StatementError(404, 'NOT_FOUND', 'Merchant not found');

  const { lines, now } = await ledger(tenantId, client.id);
  const start = period.start / 1000;
  const end = period.end / 1000;
  let balance = 0;
  for (const l of lines) if (l.ts < start) balance = round2(balance + l.amount);
  const opening = balance;
  // cod / fee / net: the order lines' cash collected, delivery fees and net amounts (Nov 24 2026)
  const totals = { credit: 0, debit: 0, cod: 0, fee: 0, net: 0, by_kind: Object.fromEntries(KINDS.map(k => [k, 0])) };
  const inPeriod = [];
  for (const l of lines) {
    if (l.ts < start || l.ts >= end) continue;
    balance = round2(balance + l.amount);
    if (l.amount >= 0) totals.credit = round2(totals.credit + l.amount); else totals.debit = round2(totals.debit - l.amount);
    for (const k of ['cod', 'fee', 'net']) if (l[k] != null) totals[k] = round2(totals[k] + round2(l[k]));
    totals.by_kind[l.kind] = round2(totals.by_kind[l.kind] + l.amount);
    const { ts, ...rest } = l;
    inPeriod.push({ ...rest, date: new Date(ts * 1000).toISOString(), balance });
  }
  await attachExtras(tenantId, inPeriod, ['invoice']); // a fee invoice names its order's extra charges (release 1.6c)
  return {
    company: { name: company.name },
    currency: company.currency,
    timezone: company.tz,
    client: { id: client.id, name: client.full_name, company_name: client.company_name || null, phone: client.phone || null, email: client.email || null },
    period: { from: period.from, to: period.to },
    opening_balance: opening,
    closing_balance: balance,
    totals,
    lines: inPeriod,
    // What makes up the balance now: only for a statement that runs to today or later
    balance_now: period.end > nowMs ? now : null,
    generated_at: new Date(nowMs).toISOString(),
  };
}

/** "Case 12: Missing cash on TRS-4688" in English, or null when the case isn't known (release 1.8f-f) */
const caseLineEn = (l) => (l.case_number != null && l.case_kind
  ? caseText('en', 'case_line', { number: l.case_number, title: caseTitle('en', { kind: l.case_kind, order_number: l.order_number || null, happened_on: null, about: null }) })
  : null);

/** One line in words (CSV; the pages and the PDF use their own language) */
// How a delivered order with no cash was paid, in the CSV
const PAID_EN = { paid_to_shipper: 'paid to the shipper', no_cash: 'nothing to collect', prepaid: 'prepaid', bank_transfer: 'bank transfer',
  card: 'card', payment_link: 'payment link', credit: 'credit', wallet: 'wallet' };
export function lineText(l) {
  const order = l.order_number ? ` · ${l.order_number}` : '';
  switch (l.kind) {
    case 'opening': return `Balance from the previous system${l.notes ? ` · ${l.notes}` : ''}`;
    case 'case_credit': return [caseText('en', 'kind_case_credit'), caseLineEn(l) || l.notes].filter(Boolean).join(' · ');
    case 'cod': return `COD collected${order}${l.recipient_name ? ` · ${l.recipient_name}` : ''}${l.planned ? ` · planned ${Number(l.planned).toFixed(2)}` : ''}`;
    case 'delivered': return `Delivered, no cash collected${order}${l.recipient_name ? ` · ${l.recipient_name}` : ''}${l.paid ? ` · ${PAID_EN[l.paid] || l.paid}` : ''}`;
    case 'cod_outside': return `COD paid out outside Traseallo${order}`;
    case 'invoice': return `Delivery fee invoice ${l.invoice_number}${order}`;
    case 'failed_charge': return `Failed delivery charge ${l.invoice_number}${order}`;
    case 'credit_note': return `Credit note ${l.invoice_number}${l.original_number ? ` for ${l.original_number}` : ''}`;
    case 'void': return `${l.voided_kind === 'credit_note' ? 'Credit note' : 'Invoice'} ${l.invoice_number} voided`;
    case 'payment': return `${l.source === 'status' ? 'Marked paid' : 'Payment'} for ${l.invoice_number}${l.method ? ` · ${l.method === 'balance' ? 'from the balance' : l.method}` : ''}${l.reference ? ` · ${l.reference}` : ''}`;
    case 'balance_pay': return `Taken from the balance for ${l.invoice_number || 'an invoice'}`;
    case 'invoice_outside': return `Settled outside Traseallo with the COD · ${l.invoice_number}`;
    case 'refund': return `Customer refund paid by the courier${order}`;
    case 'payout': return l.part
      ? `Part payment ${l.reference_number}${l.balance_before != null ? ` of ${Number(l.balance_before).toFixed(2)} ready` : ''}${l.reference ? ` · ${l.reference}` : ''}`
      : `Payout ${l.reference_number}: COD ${l.cod_total.toFixed(2)} less fees ${l.fees_applied.toFixed(2)}`
      + (l.refunds_applied > 0 ? ` and refunds ${l.refunds_applied.toFixed(2)}` : '')
      + (l.credits_applied > 0 ? `, plus credit ${l.credits_applied.toFixed(2)}` : '')
      + (l.case_credits_applied > 0 ? `, plus case credits ${l.case_credits_applied.toFixed(2)}` : '')
      + (l.balance_paid_applied > 0 ? `, less invoices paid from the balance ${l.balance_paid_applied.toFixed(2)}` : '')
      + (l.part_paid_applied > 0 ? `, less part payments made before ${l.part_paid_applied.toFixed(2)}` : '')
      + (previousOf(l) ? `, ${previousOf(l) > 0 ? 'plus' : 'less'} balance from the previous system ${Math.abs(previousOf(l)).toFixed(2)}` : '')
      + (l.reference ? ` · ${l.reference}` : '');
    default: return l.kind;
  }
}

/** The previous system's part of a payout line: its adjustments less the case credits it paid (release 1.8f-f), the
    invoices paid from the balance it took (Velora, Nov 19 2026) and the part payments made before it (Nov 22 2026) */
export const previousOf = (l) => round2((l.adjustments_applied || 0) - (l.case_credits_applied || 0) + (l.balance_paid_applied || 0) + (l.part_paid_applied || 0));

const referenceOf = (l) => (l.kind === 'payout' ? l.reference_number : l.invoice_number || l.order_number || '');

/** CSV: the opening balance, every line (credit / debit / balance), the closing balance */
/**
 * The name a downloaded statement carries: the shipper's own name and the days it covers (owner, Nov 21 2026).
 * Arabic is kept here; lib/download-name.js writes the header so every browser gets it.
 */
export function statementStem(st) {
  const who = String(st.client?.company_name || st.client?.name || '').trim() || `merchant ${st.client?.id || ''}`.trim();
  return fileStem([who, st.period.from, st.period.to]);
}

export function statementCsv(st) {
  const at = csvTime(st.timezone);
  // Every money cell has a number, 0.00 when there is nothing (owner, Nov 24 2026: "the empty cell shows zero")
  const money = (v) => Math.abs(Number(v) || 0).toFixed(2);
  const plain = (v) => round2(v).toFixed(2);
  // A plain number (a minus net or balance) goes out as a number: only text gets the formula guard (Nov 24 2026)
  const cell = (v) => (typeof v === 'string' && /^-?\d+\.\d{2}$/.test(v) ? v : csvCell(v));
  const tot = st.totals || {};
  // order_reference is the merchant's OWN order number; `reference` stays the payment/payout reference
  // A serial, the customer and each order's delivery fee (owner, Nov 22 2026); delivery_fee is shown only, the debit is the invoice line
  // The cash collected and the net amount around it (owner, Nov 24 2026): net_amount = cod_collected less delivery_fee
  const lines = [['#', 'date', 'type', 'reference', 'order', 'order_reference', 'customer', 'description', 'cod_collected', 'delivery_fee', 'net_amount', 'credit', 'debit', 'balance'].join(',')];
  lines.push(['', '', 'opening_balance', '', '', '', '', `Opening balance on ${st.period.from}`, '0.00', '0.00', '0.00', '0.00', '0.00', st.opening_balance.toFixed(2)].map(cell).join(','));
  st.lines.forEach((l, i) => {
    lines.push([i + 1, at(l.date), l.kind, referenceOf(l), l.order_number || '', l.order_reference || '', l.recipient_name || '', lineText(l),
      plain(l.cod), plain(l.fee), plain(l.net), l.amount > 0 ? money(l.amount) : '0.00', l.amount < 0 ? money(l.amount) : '0.00', l.balance.toFixed(2)].map(cell).join(','));
  });
  lines.push(['', '', 'closing_balance', '', '', '', '', `Closing balance on ${st.period.to}`, plain(tot.cod), plain(tot.fee), plain(tot.net),
    st.totals.credit.toFixed(2), st.totals.debit.toFixed(2), st.closing_balance.toFixed(2)].map(cell).join(','));
  // ASCII only: a header can't carry other letters (an Arabic name falls back to the merchant number)
  const who = String(st.client.company_name || st.client.name || '').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-') || `merchant-${st.client.id}`;
  return { name: `statement-${who}-${st.period.from}-to-${st.period.to}.csv`, content: BOM + lines.join('\r\n') + '\r\n' };
}
