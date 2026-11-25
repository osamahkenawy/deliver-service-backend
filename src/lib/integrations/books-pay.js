/**
 * integrations/books-pay.js: COD as customer payments (release ZB4, docs/zoho-books-2026-11/zb4/PLAN.md). Velora, Nov 22 2026:
 * "the payment its going to JV not customer payment it has to be customer payment". Their accountant deleted every journal
 * and payment Traseallo sent and keeps the books the way their other system does. Zoho Books only, for a company whose
 * settings say cod_style 'payments' (QuickBooks and every other company keep the journals of books-cash.js). It starts at the
 * same moment as the driver and hub accounts (cfg.cod_opening) and sends, in their words:
 *   COD         each order's cash: a customer payment from its shipper (Cash, into the COD account cfg.cod_pay_account_id,
 *               the order number as the reference), applied to that order's fee invoice; what is left is the shipper's
 *               credit, which Zoho keeps as what the courier owes them
 *   driver      one journal per driver and day: Dr the driver's account / Cr the COD account ("Driver Receivable")
 *   fees        a fee taken from COD (payout, door, payback) or paid from the shipper's balance: the shipper's credit applied
 *               to the invoice, no second payment; a fee paid at the counter: a payment into that hub's account
 *   payout      refunds of the shipper's credit, from the hub (cash) or the payouts bank; credit notes paid back: refunded
 *   hand in     a transfer from the driver's account to the hub's; paid by card or transfer at the door: from the driver to
 *               the card or transfer account; a bank deposit: from the hub to the bank
 *   expenses    driver and hub expenses: Zoho Books expenses, paid through the driver's, hub's or bank account
 *   journals    the start, closings, advances, counting differences, the cash box start and reversals stay journals
 * The start (once, before anything else): Dr each driver's and hub's balance at the start / Cr the COD account with the COD
 * payments of the orders still owed to their shippers at the start, and with the fees taken from COD before the start (paid
 * with a payment into the COD account, since no COD payment of theirs is sent); the rest "Traseallo opening balances".
 * Nothing in Traseallo is written but the links (books_links) and, once, the start's lists (cfg.pay_opening).
 */
import { query, execute } from '../database.js';
import { StoreError } from './http.js';
import { jsonOf, logEvent } from './schema.js';
import { ledgerOf } from './ledger.js';
import { hubMovesSince, hubContext } from '../cash-box.js';
import { ADVANCE_CASH_CUTOVER } from '../driver-settlements.js';
import { codCashSql } from '../cod-cash.js';
import { HUB_KINDS, accountsFor, dr, cr, signed, side, merged, reversed, postJournal, closingLines, hubMoveUndone } from './books-cash.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
/** How the payment was made at the door (orders.cod_paid_by) as Zoho's payment and refund modes */
const MODE_OF = { cash: 'cash', card: 'creditcard', link: 'creditcard', payment_link: 'creditcard', bank_transfer: 'banktransfer', transfer: 'banktransfer' };
/** The invoice payments a COD payment of the shipper settles (not a payment of their own) */
const COD_FEE = "(p.source IN ('payout', 'balance') OR p.method IN ('fee_door', 'fee_payback', 'fee_counter', 'cod_netting'))";
const CASH_OF = (o) => `COALESCE((SELECT SUM(w.amount) FROM wallet_transactions w WHERE w.tenant_id = ${o}.tenant_id AND w.order_id = ${o}.id AND w.type = 'cod_collected'), ${codCashSql(o)})`;
const TAKEN_AT = (o) => `UNIX_TIMESTAMP(COALESCE((SELECT MAX(w.created_at) FROM wallet_transactions w WHERE w.tenant_id = ${o}.tenant_id AND w.order_id = ${o}.id AND w.type = 'cod_collected'), ${o}.delivered_at))`;

/** COD as customer payments: Zoho Books, COD on, cod_style 'payments' */
export const payStyle = (integ, cfg) => integ?.provider === 'zoho_books' && cfg?.cod_style === 'payments' && !!cfg?.cod_on;
/** An invoice payment the shipper's COD pays (books-sync.js leaves these to paySync in this style) */
export const isCodFee = (r) => ['payout', 'balance'].includes(String(r.source)) || /^(fee_(door|payback|counter)|cod_netting)$/.test(String(r.method || ''));

/** The orders still owed to their shippers at the start: their cash was taken before it and paid out (or back) after it */
async function owedAtStart(tenantId, from) {
  const full = `SELECT o.id, ${CASH_OF('o')} AS amount, ${TAKEN_AT('o')} AS ts
     FROM orders o
     WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1
       AND ((COALESCE(o.sender_type, '') <> 'person' AND o.client_id IS NOT NULL
             AND (o.merchant_payout_id IS NULL OR (SELECT UNIX_TIMESTAMP(p.created_at) FROM merchant_payouts p WHERE p.id = o.merchant_payout_id AND p.tenant_id = o.tenant_id) > ?))
         OR (o.sender_type = 'person'
             AND (o.sender_payback_id IS NULL OR (SELECT UNIX_TIMESTAMP(b.created_at) FROM sender_paybacks b WHERE b.id = o.sender_payback_id AND b.tenant_id = o.tenant_id) > ?)))
     HAVING ts <= ? ORDER BY ts, id`;
  const rows = await query(full, [tenantId, from, from, from]).catch(async (e) => {
    if (!['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE'].includes(e.code)) throw e;
    return query( // before the senders columns exist: merchants only
      `SELECT o.id, ${CASH_OF('o')} AS amount, ${TAKEN_AT('o')} AS ts FROM orders o
       WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1 AND o.client_id IS NOT NULL
         AND (o.merchant_payout_id IS NULL OR (SELECT UNIX_TIMESTAMP(p.created_at) FROM merchant_payouts p WHERE p.id = o.merchant_payout_id AND p.tenant_id = o.tenant_id) > ?)
       HAVING ts <= ? ORDER BY ts, id`, [tenantId, from, from]);
  });
  return rows.filter((r) => round2(r.amount) > 0.004).map((r) => ({ id: Number(r.id), amount: round2(r.amount) }));
}

/**
 * Fees taken from COD before the start whose COD no payment of ours carries: a payout before the start, a fee at the door or
 * paid back on an order not owed at the start, an invoice paid from the balance a payout took before the start. Only invoices in
 * the app (sent, or about to be made again): [{ id, amount, invoice_id }]
 */
async function feesBeforeStart(integ, from, startIds) {
  const rows = await query(
    `SELECT p.id, p.invoice_id, p.amount, p.source, p.method, i.order_id, i.invoice_number
     FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id
     WHERE p.tenant_id = ? AND p.amount > 0 AND UNIX_TIMESTAMP(p.paid_at) <= ? AND p.method <> 'fee_counter' AND ${COD_FEE}
       AND EXISTS (SELECT 1 FROM books_links li WHERE li.integration_id = ? AND li.kind = 'invoice' AND li.state IN ('sent', 'retry')
                   AND li.local_id IN (CONCAT('i', i.id), CONCAT('p', i.period_invoice_id)))
     ORDER BY p.id`, [integ.tenant_id, from, integ.id]);
  const out = [];
  for (const r of rows) {
    let before = false;
    if (r.source === 'payout' || r.method === 'cod_netting') before = true;
    else if (r.source === 'balance') {
      const [t] = await query(
        `SELECT UNIX_TIMESTAMP(p.created_at) AS ts FROM merchant_adjustments ma JOIN merchant_payouts p ON p.id = ma.payout_id AND p.tenant_id = ma.tenant_id
         WHERE ma.tenant_id = ? AND ma.kind = 'balance_pay' AND ma.notes = ? AND ma.voided_at IS NULL ORDER BY ma.id LIMIT 1`,
        [integ.tenant_id, r.invoice_number]).catch(() => []);
      before = !!t && Number(t.ts) <= from;
    } else before = !startIds.has(Number(r.order_id));
    if (before) out.push({ id: Number(r.id), amount: round2(r.amount), invoice_id: Number(r.invoice_id) });
  }
  return out;
}

/**
 * One run in this style (books-sync.js step 5 for such a company). h: books-sync.js helpers { setLink, linkOf, customerFor,
 * dayIn, fail, targetOf }. Returns the budget left.
 */
export async function paySync(integ, cfg, tz, budget, counts, h) {
  const L = ledgerOf(integ);
  const open = cfg.cod_opening;
  if (!open?.at) throw new StoreError('SETUP', `Save the ${L.name} settings again to start the driver and hub accounts`);
  const codAcc = cfg.cod_pay_account_id || cfg.clearing_account_id;
  if (!codAcc) throw new StoreError('SETUP', `Choose the account COD payments go into in the ${L.name} settings`);
  const z = open.zb2 || {};
  if ([z.payable, z.cash, z.closings].some((v) => Math.abs(round2(v)) > 0.004)) {
    throw new StoreError('SETUP', `COD as customer payments needs a start without the earlier COD journals. Ask Traseallo to start it again`);
  }
  const from = Number(open.at);
  const a = accountsFor(integ, cfg);
  const day = (ts) => h.dayIn(tz, new Date(Number(ts) * 1000));
  const cur = cfg.currency || '';
  const contacts = new Map();
  // The shipper's Zoho customer: the merchant, or one "Senders (Traseallo)" customer for people who send (no merchant)
  const contactOf = async (clientId) => {
    const k = clientId ? String(clientId) : 'senders';
    if (!contacts.has(k)) contacts.set(k, clientId ? await h.customerFor(integ, clientId, cfg) : await sendersContact(integ, cfg, h));
    return contacts.get(k);
  };
  const sent = async (kind, key, ref, doc, message, detail, extra = {}) => {
    await h.setLink(integ, kind, key, { remoteId: doc?.id || 'none', number: ref, journal: doc?.lines || null, ...extra });
    if (doc) await logEvent(integ, { kind: `books_${kind}`, number: String(ref).slice(0, 64), message, detail });
    counts.cod += 1;
  };
  /** The order's fee invoice in the app: { id (Traseallo), total, target } or null */
  const invoiceOfOrder = async (orderId) => {
    const [i] = await query(
      `SELECT id, total_amount FROM invoices WHERE tenant_id = ? AND order_id = ? AND COALESCE(invoice_type, 'invoice') = 'invoice'
         AND status NOT IN ('void', 'cancelled', 'draft') ORDER BY id DESC LIMIT 1`, [integ.tenant_id, orderId]);
    if (!i) return null;
    const target = await h.targetOf(integ, i.id);
    return target ? { id: Number(i.id), total: round2(i.total_amount), target } : null;
  };
  /** The invoice in the app, or null when it is gone there (deleted by someone) */
  const remoteInvoice = async (id) => L.getInvoice(integ, id).catch((e) => { if (e?.code === 'NOT_FOUND') return null; throw e; });

  try {
    // 0. The start, once: nothing else goes before it
    if (!(await h.linkOf(integ, 'cash_start', 'start'))?.remote_id) {
      if (budget <= 0) return budget;
      budget -= 1;
      try {
        // Invoices deleted in the app by someone (Velora's accountant deleted some): made again when the company asked for it
        // (cfg.resend_missing_invoices, set with the switch); a voided one is only marked voided
        if (cfg.resend_missing_invoices) {
          const ls = await query(
            `SELECT l.local_id, l.remote_id, i.status FROM books_links l JOIN invoices i ON CONCAT('i', i.id) = l.local_id AND i.tenant_id = l.tenant_id
             WHERE l.integration_id = ? AND l.kind = 'invoice' AND l.state IN ('sent', 'failed') AND l.remote_id IS NOT NULL`, [integ.id]);
          for (const l of ls) {
            if (await remoteInvoice(l.remote_id)) continue;
            const gone = ['void', 'cancelled'].includes(l.status);
            await execute('UPDATE books_links SET state = ?, error = ?, updated_at = NOW() WHERE integration_id = ? AND kind = \'invoice\' AND local_id = ?',
              [gone ? 'voided' : 'retry', `Not in ${L.name} any more (deleted there)${gone ? '' : ': made again'}`, integ.id, l.local_id]);
          }
        }
        const owed = await owedAtStart(integ.tenant_id, from);
        const fees = await feesBeforeStart(integ, from, new Set(owed.map((o) => o.id)));
        // A fee whose invoice is gone from the app (deleted there) is left out: nothing to pay it on
        const kept = [];
        for (const f of fees) {
          const t = await h.targetOf(integ, f.invoice_id);
          const link = t ? null : await query("SELECT state FROM books_links WHERE integration_id = ? AND kind = 'invoice' AND state = 'retry' AND local_id IN (?)",
            [integ.id, [`i${f.invoice_id}`]]).then((r) => r[0]).catch(() => null);
          if (link || (t && (await remoteInvoice(t.remoteId)))) kept.push(f);
          else await h.setLink(integ, 'payment', f.id, { state: 'skipped', error: `Its invoice is not in ${L.name} (deleted there)` });
        }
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
        const owedSum = round2(owed.reduce((s, o) => s + o.amount, 0));
        const feeSum = round2(kept.reduce((s, f) => s + f.amount, 0));
        if (owedSum > 0) lines.push(cr(codAcc, owedSum, `COD owed to shippers at the start (${owed.length} orders, each a customer payment)`));
        if (feeSum > 0) lines.push(cr(codAcc, feeSum, `Fees taken from COD before the start (${kept.length}, each a customer payment)`));
        const gap = round2(side(lines, 'credit') - side(lines, 'debit'));
        if (Math.abs(gap) > 0.004) lines.push(signed(await a.acc('opening'), gap, 'Opening balances'));
        // The lists the start counted: their payments take exactly these amounts (kept before the journal: a run that stops
        // between the two sends the same start again, never a second list)
        const po = { at: from, orders: Object.fromEntries(owed.map((o) => [o.id, o.amount])), fees: Object.fromEntries(kept.map((f) => [f.id, f.amount])) };
        await execute('UPDATE store_integrations SET config = JSON_SET(COALESCE(config, JSON_OBJECT()), \'$.pay_opening\', CAST(? AS JSON)) WHERE id = ?', [JSON.stringify(po), integ.id]);
        cfg.pay_opening = po;
        const j = await postJournal(integ, { journal_date: day(from), reference_number: 'TRS-START',
          notes: 'Traseallo: what each driver owes and each hub holds at the start, and the COD owed to shippers then (each a customer payment)', line_items: merged(lines) });
        await sent('cash_start', 'start', 'TRS-START', j, 'Sent the opening balances of the drivers and hubs',
          { drivers: (open.drivers || []).length, hubs: open.started ? (open.hubs || []).filter((x) => Math.abs(x.balance) > 0.004).length : (round2(open.received_unpaid) > 0 ? 1 : 0), owed: owedSum, fees: feeSum });
      } catch (e) {
        await h.fail('cash_start', 'start', 'the opening balances', 'TRS-START', e);
        return budget;
      }
    }
    const po = cfg.pay_opening || { orders: {}, fees: {} };
    const startIds = Object.keys(po.orders || {}).map(Number);

    // 1. COD: each order's cash a customer payment from its shipper, applied to its fee invoice
    if (budget > 0) {
      const cols = `o.id, o.order_number, o.driver_id, d.full_name AS driver, o.client_id, o.cod_paid_by, ${TAKEN_AT('o')} AS ts, ${CASH_OF('o')} AS amount,
                    COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant`;
      const joins = `LEFT JOIN drivers d ON d.id = o.driver_id AND d.tenant_id = o.tenant_id
         LEFT JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id
         LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'cod_pay' AND l.local_id = CAST(o.id AS CHAR)`;
      const after = await query(
        `SELECT x.* FROM (SELECT ${cols} FROM orders o ${joins}
           WHERE o.tenant_id = ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1
             AND o.updated_at >= FROM_UNIXTIME(?) AND (l.id IS NULL OR l.state = 'retry')) x
         WHERE x.ts > ? ORDER BY x.ts, x.id LIMIT 200`, [integ.id, integ.tenant_id, from, from]);
      const before = startIds.length ? await query(
        `SELECT ${cols} FROM orders o ${joins} WHERE o.tenant_id = ? AND o.id IN (?) AND (l.id IS NULL OR l.state = 'retry') ORDER BY o.id`,
        [integ.id, integ.tenant_id, startIds]) : [];
      for (const o of [...before.map((x) => ({ ...x, start: true })), ...after]) {
        if (budget <= 0) break;
        const amount = o.start ? round2(po.orders[String(o.id)]) : round2(o.amount);
        if (amount <= 0.004) continue;
        budget -= 1;
        try {
          const customer_id = await contactOf(o.client_id);
          // Paid by card, link or transfer and known already: that mode and its account; else cash, into the COD account. An
          // order of the start always into the COD account: the start took exactly that out of it
          const how = o.start ? 'cash' : (MODE_OF[String(o.cod_paid_by || 'cash')] || 'cash');
          const account = how === 'cash' ? codAcc : how === 'banktransfer' ? (cfg.transfer_account_id || cfg.deposit_account_id) : (cfg.card_account_id || cfg.deposit_account_id);
          // Its own fee invoice paid from it when the app has it (the way their books do it); never more than this order's fee
          let invoices = [];
          const inv = o.client_id ? await invoiceOfOrder(o.id) : null;
          if (inv && String(inv.target.clientId) === String(o.client_id)) {
            const zi = await remoteInvoice(inv.target.remoteId);
            const take = round2(Math.min(round2(zi?.balance), inv.total, amount));
            if (take > 0.004) invoices = [{ invoice_id: inv.target.remoteId, amount_applied: take }];
          }
          const body = { customer_id, payment_mode: how, amount, date: day(o.ts), reference_number: String(o.order_number).slice(0, 100), account_id: account,
            description: `COD ${o.order_number} taken by ${o.driver || 'the driver'} (Traseallo)`.slice(0, 500), invoices };
          const remote = await L.createPayment(integ, body);
          if (!remote) throw new StoreError('BAD_ANSWER', `${L.name} did not return the payment`);
          // hash: how it was paid ('cash' goes through the driver's account)
          await h.setLink(integ, 'cod_pay', o.id, { remoteId: String(remote), number: String(o.order_number).slice(0, 60), hash: how });
          await logEvent(integ, { kind: 'books_payment', number: String(o.order_number).slice(0, 64), message: `Sent the COD of ${o.order_number} (${amount.toFixed(2)}, ${o.merchant || 'a sender'}) to ${L.name} as a customer payment`,
            detail: { number: o.order_number, amount, merchant: o.merchant || null, applied: invoices[0]?.amount_applied || 0, cod: true } });
          counts.payments += 1;
        } catch (e) {
          await h.fail('cod_pay', o.id, 'payment on', o.order_number, e);
        }
      }
    }

    // 2. The driver's account: one journal per driver and day for the cash taken after the start (its payment sent)
    if (budget > 0) {
      const orders = await query(
        `SELECT o.id, o.order_number, o.driver_id, d.full_name AS driver, ${TAKEN_AT('o')} AS ts, ${CASH_OF('o')} AS amount
         FROM books_links p JOIN orders o ON o.id = CAST(p.local_id AS UNSIGNED) AND o.tenant_id = p.tenant_id
         JOIN drivers d ON d.id = o.driver_id AND d.tenant_id = o.tenant_id
         LEFT JOIN books_links l ON l.integration_id = p.integration_id AND l.kind = 'cod_door' AND l.local_id = p.local_id
         WHERE p.integration_id = ? AND p.kind = 'cod_pay' AND p.state = 'sent' AND p.hash = 'cash' AND (l.id IS NULL OR l.state = 'retry')
         ORDER BY o.id LIMIT 500`, [integ.id]);
      const groups = new Map();
      for (const o of orders) {
        if (Number(o.ts) <= from || startIds.includes(Number(o.id))) {
          // Its cash is in the start's driver and hub balances: no journal of its own, and not read again
          await h.setLink(integ, 'cod_door', o.id, { remoteId: 'none', number: 'TRS-START', state: 'skipped', error: 'In the start' });
          continue;
        }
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
        const ref = `RCV-${g.driver_id}-${g.date.replace(/-/g, '')}-${g.orders[0].id}`;
        try {
          const what = `Driver Receivable ${g.driver} ${g.date}`;
          const j = await postJournal(integ, { journal_date: g.date, reference_number: ref,
            notes: `Driver Receivable - ${g.driver}: COD taken on ${g.date} (${g.orders.map((o) => o.order_number).join(', ')})`.slice(0, 500),
            line_items: [dr(await a.driver(g.driver_id, g.driver), g.amount, `${what} - Debit`), cr(codAcc, g.amount, `${what} - Credit`)] });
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

    // 3. Fees the shipper's COD pays: their credit applied to the invoice; a fee paid at the counter: a payment into that hub
    if (budget > 0) {
      const rows = await query(
        `SELECT p.id, p.invoice_id, p.source, p.amount, p.method, p.payout_id, UNIX_TIMESTAMP(p.paid_at) AS ts,
                i.order_id, i.client_id, i.invoice_number, o.order_number, o.pickup_warehouse_id
         FROM invoice_payments p
         JOIN invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id
         LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
         JOIN books_links li ON li.integration_id = ? AND li.kind = 'invoice' AND li.state = 'sent' AND li.local_id IN (CONCAT('i', i.id), CONCAT('p', i.period_invoice_id))
         LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'payment' AND l.local_id = CAST(p.id AS CHAR)
         WHERE p.tenant_id = ? AND p.amount > 0 AND ${COD_FEE} AND (l.id IS NULL OR l.state = 'retry')
         ORDER BY p.paid_at, p.id LIMIT 200`, [integ.id, integ.id, integ.tenant_id]).catch((e) => {
        if (e.code === 'ER_BAD_FIELD_ERROR') return []; // before the pickup hub column exists
        throw e;
      });
      let ctx = null;
      for (const r of rows) {
        if (budget <= 0) break;
        const target = await h.targetOf(integ, r.invoice_id);
        if (!target) continue;
        budget -= 1;
        const amount = round2(r.amount);
        const label = r.source === 'payout' ? `MPAY-${r.payout_id}` : r.source === 'balance' ? `BAL-${r.invoice_number}` : `FEE-${r.order_number || r.invoice_number}`;
        try {
          const zi = await remoteInvoice(target.remoteId);
          if (!zi) {
            await h.setLink(integ, 'payment', r.id, { number: label, state: 'skipped', error: `Its invoice is not in ${L.name} (deleted there)` });
            continue;
          }
          const room = round2(zi.balance);
          const customer_id = await contactOf(target.clientId);
          if (r.method === 'fee_counter' || po.fees?.[String(r.id)] != null) {
            // Its own payment: at the counter into that hub's account; a fee before the start into the COD account (the start took it out)
            if (!ctx) ctx = await hubContext(integ.tenant_id);
            const counter = r.method === 'fee_counter';
            const pay = counter ? amount : round2(po.fees[String(r.id)]);
            // A counter fee before the start: into the deposit account, as before (that hub's cash is in the start already)
            const account = counter ? (Number(r.ts) > from ? await a.hub(ctx.hubOf(r.pickup_warehouse_id)) : cfg.deposit_account_id) : codAcc;
            if (!account) throw new StoreError('SETUP', `Choose the account payments go into in the ${L.name} settings`);
            const take = round2(Math.min(room, pay));
            const remote = await L.createPayment(integ, { customer_id, payment_mode: counter ? 'cash' : 'others', amount: pay, date: h.dayIn(tz, new Date(Number(r.ts) * 1000)),
              reference_number: label.slice(0, 100), account_id: account, invoices: take > 0.004 ? [{ invoice_id: target.remoteId, amount_applied: take }] : [],
              description: (counter ? `Delivery fee for ${r.order_number || r.invoice_number} paid at the counter (Traseallo)` : `Fee taken from COD before Traseallo sent COD to ${L.name} (${label})`).slice(0, 500) });
            await h.setLink(integ, 'payment', r.id, { remoteId: remote ? String(remote) : null, number: label, journal: counter && Number(r.ts) > from ? [dr(account, pay, `Fee paid at the counter: ${label}`)] : null });
            await logEvent(integ, { kind: 'books_payment', number: target.number, message: `Sent a payment of ${pay.toFixed(2)} on ${target.number} to ${L.name}`, detail: { number: target.number, amount: pay } });
            counts.payments += 1;
            continue;
          }
          const need0 = round2(Math.min(room, amount));
          if (need0 <= 0.004) {
            // Paid in the app already (the order's own COD payment took it)
            await h.setLink(integ, 'payment', r.id, { remoteId: 'covered', number: label });
            continue;
          }
          // The shipper's COD payments with something left: this order's, this payout's, then the oldest
          const sources = await query(
            `SELECT l.remote_id FROM books_links l JOIN orders o ON o.id = CAST(l.local_id AS UNSIGNED) AND o.tenant_id = l.tenant_id
             WHERE l.integration_id = ? AND l.kind = 'cod_pay' AND l.state = 'sent' AND o.client_id <=> ?
             ORDER BY (o.id <=> ?) DESC, (o.merchant_payout_id <=> ?) DESC, o.id LIMIT 60`,
            [integ.id, target.clientId, r.order_id ?? null, r.payout_id ?? null]);
          let need = need0;
          let first = null;
          for (const s of sources) {
            if (need <= 0.004) break;
            const pay = await L.getPayment(integ, s.remote_id).catch((e) => { if (e?.code === 'NOT_FOUND') return null; throw e; });
            const left = round2(pay?.unused_amount);
            if (!pay || left <= 0.004) continue;
            const take = round2(Math.min(left, need));
            const list = (pay.invoices || []).map((x) => ({ invoice_id: String(x.invoice_id), amount_applied: round2(x.amount_applied) }));
            const had = list.find((x) => x.invoice_id === String(target.remoteId));
            if (had) had.amount_applied = round2(had.amount_applied + take); else list.push({ invoice_id: String(target.remoteId), amount_applied: take });
            await L.applyPayment(integ, s.remote_id, pay, list);
            need = round2(need - take);
            first = first || s.remote_id;
          }
          if (need > 0.004) {
            // Its COD payment may still be on its way (this run, or a refusal waiting for Retry): wait for it; else say so
            const [w] = await query(
              `SELECT COUNT(*) AS n FROM orders o LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'cod_pay' AND l.local_id = CAST(o.id AS CHAR)
               WHERE o.tenant_id = ? AND o.client_id <=> ? AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.cod_collected >= 1
                 AND (${TAKEN_AT('o')} > ? OR o.id IN (?)) AND (l.id IS NULL OR l.state <> 'sent')`,
              [integ.id, integ.tenant_id, target.clientId, from, startIds.length ? startIds : [0]]);
            if (Number(w?.n) > 0) continue;
            throw new StoreError('NO_CREDIT', `${round2(need0 - need) > 0 ? `${round2(need0 - need).toFixed(2)} was paid; ` : ''}${need.toFixed(2)} of ${target.number} has no COD of the shipper left in ${L.name} to pay it`);
          }
          await h.setLink(integ, 'payment', r.id, { remoteId: String(first), number: label });
          await logEvent(integ, { kind: 'books_payment', number: target.number, message: `Paid ${need0.toFixed(2)} on ${target.number} from the shipper's COD in ${L.name}`,
            detail: { number: target.number, amount: need0, ...(r.source === 'payout' ? { from_cod: true, payout: r.payout_id } : {}) } });
          counts.payments += 1;
        } catch (e) {
          await h.fail('payment', r.id, 'payment on', target.number, e);
        }
      }
    }

    // 4. The stream: every move after the start, oldest first
    if (budget > 0) {
      const links = new Map((await query(
        "SELECT kind, local_id, state, remote_id, number, hash, journal FROM books_links WHERE integration_id = ? AND kind IN ('hub', 'closing', 'payout', 'advance', 'fee', 'expense', 'hub_void', 'closing_void', 'advance_void', 'expense_void', 'door_paid')",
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
                p.method, p.reference, p.warehouse_id, UNIX_TIMESTAMP(p.created_at) AS ts, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant, ${v2 ? 'p.part' : '0 AS part'}
         FROM merchant_payouts p LEFT JOIN clients c ON c.id = p.client_id AND c.tenant_id = p.tenant_id
         WHERE p.tenant_id = ? AND UNIX_TIMESTAMP(p.created_at) > ?${v2 ? ' AND p.voided_at IS NULL' : ''} ORDER BY p.id`;
      const pays = await query(paySql(true), [integ.tenant_id, from]).catch((e) => {
        if (e.code === 'ER_NO_SUCH_TABLE') return [];
        if (e.code === 'ER_BAD_FIELD_ERROR') return query(paySql(false), [integ.tenant_id, from]);
        throw e;
      });
      for (const p of pays) if (due('payout', p.id)) events.push({ type: 'payout', key: String(p.id), ts: Number(p.ts), p });
      const advs = await query(
        `SELECT a.id, a.driver_id, d.full_name AS driver, a.amount, a.method, UNIX_TIMESTAMP(a.created_at) AS ts
         FROM driver_adjustments a LEFT JOIN drivers d ON d.id = a.driver_id
         WHERE a.tenant_id = ? AND a.kind = 'advance' AND a.voided_at IS NULL AND a.amount > 0 AND a.id > ? AND UNIX_TIMESTAMP(a.created_at) > ?
           AND NOT (COALESCE(a.method, '') = 'cash' AND a.created_at >= COALESCE((SELECT ran_at FROM app_migrations WHERE name = ?), '2100-01-01'))`,
        [integ.tenant_id, Number(open.max?.adjustment) || 0, from, ADVANCE_CASH_CUTOVER]).catch(() => []);
      for (const x of advs) if (due('advance', x.id)) events.push({ type: 'advance', key: String(x.id), ts: Number(x.ts), x });
      // A fee taken out of the cash at the door or from what is paid back: in the shipper's COD payment already (step 3)
      const fees = await query(
        `SELECT o.id, o.order_number FROM orders o WHERE o.tenant_id = ? AND o.fee_paid_via IN ('door', 'payback') AND o.fee_paid_amount > 0 AND UNIX_TIMESTAMP(o.fee_paid_at) > ?`,
        [integ.tenant_id, from]).catch(() => []);
      for (const f of fees) if (due('fee', f.id)) await h.setLink(integ, 'fee', f.id, { number: `FEE-${f.order_number}`, state: 'skipped', error: 'In the shipper\'s COD payment' });
      const exps = await query(
        `SELECT x.id, x.driver_id, d.full_name AS driver, x.category, x.amount, x.paid_by, x.notes, x.reference, DATE_FORMAT(x.spent_on, '%Y-%m-%d') AS day,
                UNIX_TIMESTAMP(COALESCE(x.decided_at, x.created_at)) AS ts
         FROM driver_expenses x LEFT JOIN drivers d ON d.id = x.driver_id
         WHERE x.tenant_id = ? AND x.voided_at IS NULL AND (x.status IS NULL OR x.status = 'approved') AND x.amount > 0
           AND (x.id > ? OR UNIX_TIMESTAMP(x.decided_at) > ?)`,
        [integ.tenant_id, Number(open.max?.expense) || 0, from]).catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR') return []; throw e; });
      for (const x of exps) if (due('expense', x.id)) events.push({ type: 'expense', key: String(x.id), ts: Math.max(Number(x.ts) || 0, from + 1), x });
      // Paid by card, link or transfer at the door (known at the hand in): that part leaves the driver's account, by how it was paid
      const doorPaid = await query(
        `SELECT s.id, s.driver_id, d.full_name AS driver, UNIX_TIMESTAMP(s.settled_at) AS ts, o.cod_paid_by AS method, COUNT(o.id) AS n,
                COALESCE(SUM(${codCashSql('o')}), 0) AS amount
         FROM cod_settlements s
         JOIN orders o ON o.tenant_id = s.tenant_id AND o.cod_paid_by IS NOT NULL AND JSON_CONTAINS(s.order_ids, CAST(o.id AS JSON))
         JOIN books_links pl ON pl.integration_id = ? AND pl.kind = 'cod_pay' AND pl.local_id = CAST(o.id AS CHAR) AND pl.state = 'sent' AND pl.hash = 'cash'
         LEFT JOIN drivers d ON d.id = s.driver_id
         WHERE s.tenant_id = ? AND s.status IN ('completed', 'approved') AND UNIX_TIMESTAMP(s.settled_at) > ?
           AND NOT EXISTS (SELECT 1 FROM driver_settlements ds WHERE ds.tenant_id = s.tenant_id AND ds.cod_settlement_id = s.id)
         GROUP BY s.id, s.driver_id, d.full_name, s.settled_at, o.cod_paid_by`,
        [integ.id, integ.tenant_id, from]).catch(() => []);
      for (const x of doorPaid) {
        const key = `${x.id}:${x.method}`;
        if (round2(x.amount) > 0 && due('door_paid', key)) events.push({ type: 'door_paid', key, ts: Number(x.ts), x });
      }
      events.sort((x, y) => x.ts - y.ts || (x.r?.kind === 'opening' ? -1 : 0) - (y.r?.kind === 'opening' ? -1 : 0));

      /** A transfer, kept with journal lines (a hub's count and a reversal read them) */
      const transfer = async (fromAcc, toAcc, amount, date, ref, description) => {
        if (round2(amount) <= 0.004) return null; // nothing moved (a hand in of card payments only)
        const id = await L.transfer(integ, { from_account_id: String(fromAcc), to_account_id: String(toAcc), amount: round2(amount), date, reference_number: String(ref).slice(0, 50), description: String(description).slice(0, 500) });
        if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not return the transfer`);
        return { id: String(id), lines: [dr(toAcc, amount, description), cr(fromAcc, amount, description)] };
      };
      /** Refunds of a customer's COD payments (these orders first, then the oldest) up to amount; refuses before any refund when too little is left */
      const refundFrom = async (kind, key, clientId, orderSql, orderArgs, amount, fromAcc, mode, date, ref, description) => {
        const done = await query(`SELECT local_id, journal FROM books_links WHERE integration_id = ? AND kind = 'refund' AND local_id LIKE ? AND state = 'sent'`, [integ.id, `${kind}${key}:%`]);
        const gone = round2(done.reduce((s, d) => s + side(jsonOf(d.journal, []) || [], 'credit'), 0));
        let left = round2(amount - gone);
        if (left <= 0.004) return [];
        const sources = await query(
          `SELECT l.remote_id FROM books_links l JOIN orders o ON o.id = CAST(l.local_id AS UNSIGNED) AND o.tenant_id = l.tenant_id
           WHERE l.integration_id = ? AND l.kind = 'cod_pay' AND l.state = 'sent' AND ${clientId ? 'o.client_id = ?' : "o.sender_type = 'person'"}
           ORDER BY (${orderSql}) DESC, o.id LIMIT 120`, [integ.id, ...(clientId ? [clientId] : []), ...orderArgs]);
        const plan = [];
        for (const s of sources) {
          if (left <= 0.004) break;
          const pay = await L.getPayment(integ, s.remote_id).catch((e) => { if (e?.code === 'NOT_FOUND') return null; throw e; });
          const u = round2(pay?.unused_amount);
          if (!pay || u <= 0.004) continue;
          const take = round2(Math.min(u, left));
          plan.push({ id: s.remote_id, amount: take });
          left = round2(left - take);
        }
        if (left > 0.004) throw new StoreError('NO_CREDIT', `Only ${round2(amount - gone - left).toFixed(2)} of ${round2(amount - gone).toFixed(2)} is left of the shipper's COD in ${L.name}`);
        const made = [];
        for (const x of plan) {
          const rid = await L.refundPayment(integ, x.id, { date, amount: x.amount, from_account_id: String(fromAcc), refund_mode: mode, reference_number: String(ref).slice(0, 100), description: String(description).slice(0, 500) });
          if (!rid) throw new StoreError('BAD_ANSWER', `${L.name} did not return the refund`);
          await h.setLink(integ, 'refund', `${kind}${key}:${x.id}`, { remoteId: String(rid), number: ref, journal: [cr(fromAcc, x.amount, description)] });
          made.push(String(rid));
        }
        return made;
      };

      for (const ev of events) {
        if (budget <= 0) break;
        budget -= 1;
        if (ev.type === 'hub') {
          const r = ev.r;
          const ref = r.reference || `HUB-${r.key}`;
          try {
            const hub = await a.hub(r.hub);
            const date = day(r.ts);
            let doc;
            if (r.kind === 'driver') doc = await transfer(await a.driver(r.driver_id, r.driver), hub, r.in, date, ref, `Handed in by ${r.driver || 'a driver'} (${r.orders || 0} orders)`);
            else if (r.kind === 'deposit') doc = await transfer(hub, await a.bank(r.bank), r.out, date, ref, `Deposit${r.bank ? ` at ${r.bank}` : ''}`);
            else if (r.kind === 'sender') {
              const rid = await refundFrom('b', String(r.key).slice(1), null, 'o.sender_payback_id <=> ?', [Number(String(r.key).slice(1))], r.out, hub, 'cash', date, ref, `Paid back to ${r.sender || 'a sender'} (Traseallo)`);
              doc = { id: rid[0] || 'none', lines: [cr(hub, r.out, `Paid back to ${r.sender || 'a sender'}`)] };
            } else if (r.kind === 'expense') {
              const account = await a.acc('hub_expenses');
              const description = `${r.category || 'other'}${r.note ? `: ${r.note}` : ''}`.slice(0, 500);
              const id = await L.postExpense(integ, { account_id: account, paid_through_account_id: hub, date, amount: round2(r.out), reference_number: String(ref).slice(0, 50), description,
                ...(cfg.uae && cfg.place_default ? { place_of_supply: cfg.place_default } : {}) });
              if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not return the expense`);
              doc = { id: String(id), lines: [dr(account, r.out, description), cr(hub, r.out, description)] };
            } else if (r.kind === 'fee') {
              // A fee paid at the counter: its payment went into this hub already (step 3), else (a sender's fee) a journal as before
              const orderId = Number(String(r.key).slice(1));
              const [paid] = await query(
                `SELECT l.remote_id FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id
                 JOIN books_links l ON l.integration_id = ? AND l.kind = 'payment' AND l.local_id = CAST(p.id AS CHAR) AND l.state = 'sent'
                 WHERE p.tenant_id = ? AND i.order_id = ? AND p.method = 'fee_counter' LIMIT 1`, [integ.id, integ.tenant_id, orderId]);
              if (paid) { await h.setLink(integ, 'hub', r.key, { remoteId: 'none', number: ref, state: 'skipped', error: 'In the fee payment' }); continue; }
              doc = await postJournal(integ, { journal_date: date, reference_number: ref, notes: `Traseallo hub cash: fee${r.by ? ` by ${r.by}` : ''}`,
                line_items: [dr(hub, r.in, `Delivery fee paid at the counter${r.sender ? ` by ${r.sender}` : ''}`), cr(cfg.clearing_account_id, r.in, `Fee for ${r.reference}`)] });
            } else {
              let lines;
              if (r.kind === 'advance') lines = [dr(await a.acc('advances'), r.out, `Advance to ${r.driver || 'a driver'}`), cr(hub, r.out, `Advance to ${r.driver || 'a driver'}`)];
              else if (r.kind === 'difference') lines = r.in > 0 ? [dr(hub, r.in, 'Counted more than expected'), cr(await a.acc('over_short'), r.in, 'Cash over')] : [dr(await a.acc('over_short'), r.out, 'Cash short'), cr(hub, r.out, 'Counted less than expected')];
              else {
                // The cash box started: each hub set to its count (what was sent to the hub accounts read back from the links)
                lines = [];
                const sentTo = async (acc) => {
                  const ls = await query("SELECT journal FROM books_links WHERE integration_id = ? AND journal IS NOT NULL AND state IN ('sent', 'voided')", [integ.id]);
                  let b = 0;
                  for (const x of ls) for (const l of jsonOf(x.journal, []) || []) if (String(l.account_id) === String(acc)) b = round2(b + (l.debit_or_credit === 'debit' ? l.amount : -l.amount));
                  return b;
                };
                for (const hb of ctx.hubs) {
                  const acc = await a.hub(hb.id, hb.name);
                  const gap = round2((hb.id === r.hub ? r.in : 0) - await sentTo(acc));
                  if (Math.abs(gap) > 0.004) lines.push(signed(acc, gap, hb.id === r.hub ? 'Cash box started: the count' : 'Cash box started'));
                }
                const rest = round2(side(lines, 'debit') - side(lines, 'credit'));
                if (Math.abs(rest) > 0.004) lines.push(signed(await a.acc('opening'), -rest, 'Cash box started'));
              }
              doc = await postJournal(integ, { journal_date: date, reference_number: ref, notes: `Traseallo hub cash: ${r.kind}${r.by ? ` by ${r.by}` : ''}`, line_items: lines });
            }
            await sent('hub', r.key, ref, doc, `Sent ${ref} (${r.kind}, ${round2(r.in || r.out).toFixed(2)})`, { move: r.kind, amount: round2(r.in || r.out), driver: r.driver || null },
              doc?.lines && ['driver', 'deposit'].includes(r.kind) ? { hash: 'transfer' } : {});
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
            const cod = round2(p.cod_total); const fees = round2(p.fees_applied); const paid = round2(p.amount);
            // The fees this payout took are paid from the credit first (step 3); until then its refunds wait
            const [w] = await query(
              `SELECT COUNT(*) AS n FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id AND i.tenant_id = ip.tenant_id
               JOIN books_links li ON li.integration_id = ? AND li.kind = 'invoice' AND li.state = 'sent' AND li.local_id IN (CONCAT('i', i.id), CONCAT('p', i.period_invoice_id))
               LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'payment' AND l.local_id = CAST(ip.id AS CHAR)
               WHERE ip.tenant_id = ? AND ip.payout_id = ? AND ip.source = 'payout' AND ip.amount > 0 AND (l.id IS NULL OR l.state IN ('retry', 'failed'))`,
              [integ.id, integ.id, integ.tenant_id, p.id]);
            if (Number(w?.n) > 0) { budget += 1; continue; }
            const cash = String(p.method || '').toLowerCase() === 'cash';
            const fromAcc = cash ? await a.hub(ctx.hubOf(p.warehouse_id)) : await a.bank(null);
            const description = `Payment to ${name} ${paid.toFixed(2)}${cur ? ` ${cur}` : ''} (Traseallo ${ref})`;
            // Credit notes paid back in this payout: refunded from the credit note itself first
            let credited = 0;
            if (round2(p.credits_applied) > 0.004) {
              const cns = await query(
                `SELECT l.remote_id, -ip.amount AS amount FROM invoice_payments ip
                 JOIN invoices cn ON cn.original_invoice_id = ip.invoice_id AND cn.tenant_id = ip.tenant_id AND cn.invoice_type = 'credit_note' AND cn.status NOT IN ('void', 'cancelled')
                 JOIN books_links l ON l.integration_id = ? AND l.kind = 'credit' AND l.local_id = CAST(cn.id AS CHAR) AND l.state = 'sent'
                 WHERE ip.tenant_id = ? AND ip.payout_id = ? AND ip.source = 'credit_payout'`, [integ.id, integ.tenant_id, p.id]);
              for (const c of cns) {
                // 'pc<payout>:<credit note>' (never matched by the payout's own 'p<payout>:%' refunds below)
                const key = `pc${p.id}:${c.remote_id}`;
                if ((await h.linkOf(integ, 'refund', key))?.state !== 'sent') {
                  const rid = await L.refundCredit(integ, c.remote_id, { date: day(p.ts), amount: round2(c.amount), from_account_id: String(fromAcc), refund_mode: cash ? 'cash' : 'banktransfer',
                    reference_number: ref, description });
                  if (!rid) throw new StoreError('BAD_ANSWER', `${L.name} did not return the refund`);
                  await h.setLink(integ, 'refund', key, { remoteId: String(rid), number: ref, journal: [cr(fromAcc, round2(c.amount), description)] });
                }
                credited = round2(credited + round2(c.amount));
              }
            }
            // A part payment (Nov 22 2026) has no orders: from the shipper's COD waiting to be paid out first
            const rid = paid - credited > 0.004
              ? (Number(p.part)
                ? await refundFrom('p', String(p.id), p.client_id, '(o.merchant_payout_id IS NULL AND o.cod_collected >= 2)', [], round2(paid - credited), fromAcc, cash ? 'cash' : 'banktransfer', day(p.ts), ref, description)
                : await refundFrom('p', String(p.id), p.client_id, 'o.merchant_payout_id <=> ?', [p.id], round2(paid - credited), fromAcc, cash ? 'cash' : 'banktransfer', day(p.ts), ref, description))
              : [];
            await sent('payout', p.id, ref, { id: rid[0] || 'none', lines: null }, `Sent payout ${ref} to ${name}: COD ${cod.toFixed(2)}, fees ${fees.toFixed(2)}, paid ${paid.toFixed(2)}`,
              { merchant: name, cod, fees, paid, refunds: round2(p.refunds_applied), credits: round2(p.credits_applied), adjustments: round2(p.adjustments_applied), cash });
          } catch (e) {
            await h.fail('payout', p.id, 'payout', ref, e);
          }
        } else if (ev.type === 'door_paid') {
          const x = ev.x;
          const ref = `DOORPAY-${x.id}`;
          const amount = round2(x.amount);
          const how = String(x.method || 'card').replace('_', ' ');
          try {
            const mode = MODE_OF[String(x.method)] || 'creditcard';
            const to = mode === 'banktransfer' ? (cfg.transfer_account_id || cfg.deposit_account_id || await a.bank(null)) : (cfg.card_account_id || cfg.deposit_account_id || await a.bank(null));
            const doc = await transfer(await a.driver(x.driver_id, x.driver), to, amount, day(x.ts), ref, `Paid by ${how} at the door (${x.n} orders), handed in by ${x.driver} with CODSET-${x.id}`);
            await sent('door_paid', ev.key, ref, doc, `Sent ${ref}: ${amount.toFixed(2)} paid by ${how} at the door`, { driver: x.driver, amount }, { hash: 'transfer' });
          } catch (e) {
            await h.fail('door_paid', ev.key, 'payment at the door', ref, e);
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
            const id = await L.postExpense(integ, { account_id: account, paid_through_account_id: through, date: x.day, amount, reference_number: ref, description,
              ...(cfg.uae && cfg.place_default ? { place_of_supply: cfg.place_default } : {}) });
            if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not return the expense`);
            await sent('expense', x.id, ref, { id: String(id), lines: [dr(account, amount, description), cr(through, amount, description)] },
              `Sent the driver expense ${ref} (${x.driver}, ${x.category}, ${amount.toFixed(2)})`, { driver: x.driver, amount, category: x.category, paid_by: x.paid_by });
          } catch (e) {
            await h.fail('expense', x.id, 'driver expense', ref, e);
          }
        }
      }

      // 5. Undone after it was sent: a transfer goes back the other way, anything else gets a reversing journal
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
          const lines = jsonOf(u.l.journal, []) || [];
          let doc;
          if (u.l.hash === 'transfer') {
            const to = lines.find((x) => x.debit_or_credit === 'debit'); const fromL = lines.find((x) => x.debit_or_credit === 'credit');
            doc = await transfer(to.account_id, fromL.account_id, to.amount, h.dayIn(tz, new Date()), ref, `Back: ${was} was undone in Traseallo`);
          } else {
            doc = await postJournal(integ, { journal_date: h.dayIn(tz, new Date()), reference_number: ref, notes: `Traseallo: ${was} was undone`, line_items: reversed(lines) });
          }
          await sent(`${u.kind}_void`, u.key, ref, doc, `Reversed ${was} (undone in Traseallo)`, { number: was }, u.l.hash === 'transfer' ? { hash: 'transfer' } : {});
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

/**
 * After an order's invoice reaches the app (books-sync.js step 2): the order's COD payment, sent before the invoice, pays it
 * now (the way the payment does when the invoice is there first). Never throws: the fee rows pay it later otherwise.
 */
export async function payOnInvoice(integ, invoiceId, h) {
  try {
    const L = ledgerOf(integ);
    const [i] = await query('SELECT id, order_id, client_id, total_amount FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, integ.tenant_id]);
    if (!i?.order_id) return;
    const link = await h.linkOf(integ, 'cod_pay', i.order_id);
    const target = await h.targetOf(integ, i.id);
    if (!link?.remote_id || link.state !== 'sent' || !target || String(target.clientId) !== String(i.client_id)) return;
    const pay = await L.getPayment(integ, link.remote_id);
    const zi = await L.getInvoice(integ, target.remoteId);
    const take = round2(Math.min(round2(pay?.unused_amount), round2(zi?.balance), round2(i.total_amount)));
    if (!pay || take <= 0.004) return;
    const list = (pay.invoices || []).map((x) => ({ invoice_id: String(x.invoice_id), amount_applied: round2(x.amount_applied) }));
    list.push({ invoice_id: String(target.remoteId), amount_applied: take });
    await L.applyPayment(integ, link.remote_id, pay, list);
  } catch (e) {
    console.error('[ZohoBooks] COD payment on a new invoice:', e.message);
  }
}

/** The one customer for people who send (no merchant): found by its name, else made */
async function sendersContact(integ, cfg, h) {
  const link = await h.linkOf(integ, 'contact', 'senders');
  if (link?.remote_id) return link.remote_id;
  const L = ledgerOf(integ);
  const name = 'Senders (Traseallo)';
  let id = await L.findCustomer(integ, { email: null, name });
  if (!id) id = await L.createCustomer(integ, { c: { full_name: name, company_name: null }, name, place: cfg.place_default || null, cfg });
  if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not return the customer`);
  await h.setLink(integ, 'contact', 'senders', { remoteId: String(id), number: name });
  return String(id);
}
