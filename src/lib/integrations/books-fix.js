/**
 * integrations/books-fix.js: a delivered order corrected in Traseallo (lib/delivered-change.js, Nov 23 2026: its driver changed,
 * or taken back from Delivered) taken out of the accounting app, once (books_links kind 'cod_fix', one per correction).
 *
 * The correction row (order_corrections) keeps what the app had of the order's cash when it was made (books: its COD payment
 * and driver journal links). Only that is undone, so an entry sent after the correction (the order as it is now) never is:
 *  - the driver's journal took the order's cash (books-cash.js COD at the door, or books-pay.js Driver Receivable): that
 *    share is reversed, Cr the driver the journal named / Dr the COD payable (with the shipper) or the COD account; its link
 *    steps aside ('cod_door_was'), so the order goes again under its driver now, or when it is delivered again;
 *  - an undone delivery in the payments style: the order's customer payment is deleted and its link steps aside
 *    ('cod_pay_was'), so a new payment goes when it is delivered again;
 *  - the order's cash was counted in the start (on the old driver): a driver change moves it, Dr the new driver / Cr the old
 *    (an undo of such an order is refused in Traseallo, BOOKS_START).
 * A journal sent and a payment step that failed is not sent twice: the journal's id is kept on the link ('failed', then Retry).
 * books-sync.js calls it after the cash step, for a company whose drivers' cash goes to the app (COD on, with its start).
 */
import { query, execute } from '../database.js';
import { jsonOf, logEvent } from './schema.js';
import { ledgerOf } from './ledger.js';
import { accountsFor, dr, cr, postJournal } from './books-cash.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const sentTo = (l) => !!l && l.state === 'sent' && !!l.remote_id && l.remote_id !== 'none';

/** The order's link steps aside (kept, under kind_was and order:correction), so the order can go again */
async function moveAside(integ, kind, orderId, fixId, remoteId) {
  await execute(
    `UPDATE books_links SET kind = ?, local_id = ?, updated_at = NOW()
     WHERE integration_id = ? AND kind = ? AND local_id = ? AND remote_id <=> ?`,
    [`${kind}_was`, `${orderId}:${fixId}`, integ.id, kind, String(orderId), remoteId]);
}

/**
 * One run's corrections (at most 20). h: books-sync.js helpers { setLink, linkOf, customerFor, dayIn, fail }. payments: the COD
 * as customer payments style (books-pay.js). Returns the budget left.
 */
export async function fixSync(integ, cfg, tz, budget, counts, h, { payments = false } = {}) {
  const L = ledgerOf(integ);
  if (!(Number(cfg.cod_opening?.at) > 0) || budget <= 0) return budget;
  const rows = await query(
    `SELECT c.id, c.order_id, c.kind, c.from_driver_id, c.to_driver_id, c.cash, c.books, UNIX_TIMESTAMP(c.created_at) AS ts,
            o.order_number, o.client_id, COALESCE(NULLIF(cl.company_name, ''), cl.full_name) AS merchant,
            df.full_name AS from_name, dt.full_name AS to_name
     FROM order_corrections c
     JOIN orders o ON o.id = c.order_id AND o.tenant_id = c.tenant_id
     LEFT JOIN clients cl ON cl.id = o.client_id AND cl.tenant_id = o.tenant_id
     LEFT JOIN drivers df ON df.id = c.from_driver_id AND df.tenant_id = c.tenant_id
     LEFT JOIN drivers dt ON dt.id = c.to_driver_id AND dt.tenant_id = c.tenant_id
     LEFT JOIN books_links v ON v.integration_id = ? AND v.kind = 'cod_fix' AND v.local_id = CAST(c.id AS CHAR)
     WHERE c.tenant_id = ? AND c.cash > 0 AND c.books IS NOT NULL AND (v.id IS NULL OR v.state = 'retry')
     ORDER BY c.id LIMIT 20`, [integ.id, integ.tenant_id]).catch((e) => {
    if (e.code === 'ER_NO_SUCH_TABLE') return []; // before the first correction
    throw e;
  });
  if (!rows.length) return budget;
  const a = accountsFor(integ, cfg);
  const codAcc = payments ? (cfg.cod_pay_account_id || cfg.clearing_account_id) : cfg.cod_payable_id;
  try {
    for (const c of rows) {
      if (budget <= 0) break;
      const snap = (jsonOf(c.books, []) || []).find((b) => Number(b.integration_id) === Number(integ.id));
      const ref = `FIX-${c.id}-${c.order_number}`.slice(0, 50);
      if (!snap) { // made before this connection had the order's cash: nothing of it to take out
        await h.setLink(integ, 'cod_fix', c.id, { remoteId: 'none', number: ref, state: 'skipped', error: `Nothing of it was in ${L.name}` });
        continue;
      }
      budget -= 1;
      const cash = round2(c.cash);
      const fromName = c.from_name || 'the driver';
      const toName = c.to_name || 'the driver';
      try {
        const done = await h.linkOf(integ, 'cod_fix', c.id);
        let journalId = done?.remote_id && done.remote_id !== 'none' ? done.remote_id : null;
        // What the app has now of the order, if it is still what it had when the order was corrected
        const door = await h.linkOf(integ, 'cod_door', c.order_id);
        const doorSent = sentTo(door) && sentTo(snap.cod_door) && String(door.remote_id) === String(snap.cod_door.remote_id);
        const pay = await h.linkOf(integ, 'cod_pay', c.order_id);
        const paySent = payments && c.kind === 'back' && sentTo(pay) && sentTo(snap.cod_pay) && String(pay.remote_id) === String(snap.cod_pay.remote_id);
        let lines = null;
        if (snap.in_start) {
          if (c.kind === 'driver' && c.from_driver_id && c.to_driver_id) {
            lines = [dr(await a.driver(c.to_driver_id, toName), cash, `${c.order_number}: COD moved from ${fromName}`),
              cr(await a.driver(c.from_driver_id, fromName), cash, `${c.order_number}: COD moved to ${toName}`)];
          }
        } else if (doorSent) {
          // The driver the journal named (its number says which: COD-<driver>-… or RCV-<driver>-…)
          const named = Number((String(door.number || '').match(/^(?:RCV|COD)-(\d+)-/) || [])[1]) || Number(c.from_driver_id);
          const namedName = named === Number(c.from_driver_id) ? fromName
            : ((await query('SELECT full_name FROM drivers WHERE id = ? AND tenant_id = ?', [named, integ.tenant_id]))[0]?.full_name || fromName);
          let other;
          if (payments) other = dr(codAcc, cash, `${c.order_number}: Driver Receivable reversed`);
          else {
            const customer_id = c.client_id ? await h.customerFor(integ, c.client_id, cfg) : null;
            other = dr(codAcc, cash, `COD ${c.order_number}${c.merchant ? ` · ${c.merchant}` : ''} reversed`, customer_id ? { customer_id } : {});
          }
          lines = [cr(await a.driver(named, namedName), cash, `${c.order_number}: COD taken by ${namedName} reversed`), other];
        }
        if (lines && !journalId) {
          const j = await postJournal(integ, { journal_date: h.dayIn(tz, new Date(Number(c.ts) * 1000)), reference_number: ref,
            notes: `Traseallo: ${c.order_number} ${c.kind === 'driver' ? `was delivered by ${toName}, not ${fromName}` : 'was taken back from Delivered'} (corrected after delivery)`.slice(0, 500),
            line_items: lines });
          journalId = j?.id || null;
          // Kept at once: a payment step that fails next never sends this journal twice
          if (journalId) await h.setLink(integ, 'cod_fix', c.id, { remoteId: journalId, number: ref, state: 'failed', error: 'Half done: the rest goes on Retry', journal: j.lines });
        }
        if (doorSent) await moveAside(integ, 'cod_door', c.order_id, c.id, door.remote_id);
        let paymentDeleted = false;
        if (paySent) {
          await L.deletePayment(integ, pay.remote_id).catch((e) => { if (e?.code !== 'NOT_FOUND') throw e; });
          await moveAside(integ, 'cod_pay', c.order_id, c.id, pay.remote_id);
          paymentDeleted = true;
        }
        await h.setLink(integ, 'cod_fix', c.id, { remoteId: journalId || 'none', number: ref, state: 'sent', error: null });
        if (journalId || paymentDeleted) {
          const message = c.kind === 'driver'
            ? `${c.order_number}: its COD ${cash.toFixed(2)} moved from ${fromName} to ${toName} in ${L.name} (driver changed in Traseallo)`
            : `${c.order_number}: its COD ${cash.toFixed(2)} taken out of ${L.name}${paymentDeleted ? ', its customer payment deleted' : ''} (delivery undone in Traseallo)`;
          await logEvent(integ, { kind: 'books_cod_fix', number: String(c.order_number).slice(0, 64), message,
            detail: { kind: c.kind, from: fromName, to: c.kind === 'driver' ? toName : null, amount: cash, payment_deleted: paymentDeleted, start: !!snap.in_start, ref } });
          counts.cod += 1;
        }
      } catch (e) {
        await h.fail('cod_fix', c.id, 'the reversal of', c.order_number, e);
      }
    }
  } finally {
    await a.save();
  }
  return budget;
}
