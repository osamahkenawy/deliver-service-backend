/**
 * integrations/books-undo.js: a shipper payout undone in Traseallo (Nov 22 2026, lib/merchant-payouts.js voidPayout; owner:
 * MPAY-7 recorded AED 3,025 when 50 was paid) taken back out of the accounting app, once (books_links kind 'payout_void').
 * books-sync.js calls it after the other steps, for every style. What was sent for the payout is reversed:
 *   the payout       a journal (books-cash.js, or the ZB2 journals since their lines are kept): MPAY-n-VOID, the lines reversed;
 *                    COD as customer payments (books-pay.js): its refunds of the shipper's COD are deleted
 *   its fees         a payment of its own (Zoho or QuickBooks, journals style): deleted; the shipper's COD applied to the
 *                    invoice (payments style): taken back off the invoice; 'covered' (the COD payment of the order paid it):
 *                    nothing to do, the invoice stays paid by that order's COD in the app, as it was before the payout
 *   credit paid back the credit note's refund (payments style) is deleted; in the journals it is a line of the payout's journal
 * Links of the payout that never went are set aside ('skipped'), so they are never sent. A payout from before the app's start
 * was in the start's numbers: nothing of its own is in the app, so the activity says to correct it by hand (or to make the
 * start again). Deleted in the app already (NOT_FOUND): taken as done.
 */
import { query } from '../database.js';
import { StoreError } from './http.js';
import { jsonOf, logEvent } from './schema.js';
import { ledgerOf } from './ledger.js';
import { reversed, postJournal } from './books-cash.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const gone = (e) => e?.code === 'NOT_FOUND';

/**
 * One run's undone payouts (at most 20, each one call or a few). h: books-sync.js helpers { setLink, dayIn, fail, targetOf }.
 * startTs: when the app's COD start was (epoch seconds), or null when COD does not go to the app. Returns the budget left.
 */
export async function undoSync(integ, cfg, tz, budget, counts, h, { startTs = null } = {}) {
  const L = ledgerOf(integ);
  const rows = await query(
    `SELECT p.id, p.client_id, p.amount, p.part, p.method, p.void_detail, UNIX_TIMESTAMP(p.created_at) AS ts, p.replaced_by,
            (SELECT r.amount FROM merchant_payouts r WHERE r.id = p.replaced_by AND r.tenant_id = p.tenant_id) AS replaced_amount,
            COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant
     FROM merchant_payouts p
     LEFT JOIN clients c ON c.id = p.client_id AND c.tenant_id = p.tenant_id
     LEFT JOIN books_links v ON v.integration_id = ? AND v.kind = 'payout_void' AND v.local_id = CAST(p.id AS CHAR)
     WHERE p.tenant_id = ? AND p.voided_at IS NOT NULL AND (v.id IS NULL OR v.state = 'retry')
     ORDER BY p.voided_at, p.id LIMIT 20`, [integ.id, integ.tenant_id]).catch((e) => {
    if (['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE'].includes(e.code)) return []; // before undo exists
    throw e;
  });
  for (const p of rows) {
    if (budget <= 0) break;
    const ref = `MPAY-${p.id}`;
    const name = p.merchant || `shipper ${p.client_id}`;
    const detail = jsonOf(p.void_detail, {}) || {};
    // The invoice payments the undo removed: [{ id, invoice_id, amount, source }]
    const payments = (detail.payments || []).filter((x) => x && typeof x === 'object' && Number(x.id));
    const ids = payments.map((x) => String(x.id));
    const links = await query(
      `SELECT * FROM books_links WHERE integration_id = ? AND ((kind = 'payout' AND local_id = ?) OR (kind = 'refund' AND (local_id LIKE ? OR local_id LIKE ?))
         ${ids.length ? "OR (kind = 'payment' AND local_id IN (?))" : ''})`,
      [integ.id, String(p.id), `p${p.id}:%`, `pc${p.id}:%`, ...(ids.length ? [ids] : [])]);
    const sentOnes = links.filter((l) => l.state === 'sent');
    // What never went never goes now: those records are undone or gone
    for (const l of links.filter((x) => !['sent', 'voided', 'skipped'].includes(x.state))) {
      await h.setLink(integ, l.kind, l.local_id, { state: 'skipped', error: 'Undone in Traseallo' });
    }
    const payoutLink = links.find((l) => l.kind === 'payout') || null;
    if (!sentOnes.length) {
      // Nothing of it in the app. Made before the start of COD in the app (and so counted in the start as paid): by hand
      const inStart = startTs != null && Number(p.ts) <= Number(startTs) && !payoutLink;
      if (inStart) {
        // Undone with "only part was paid": the part payment in its place is from before the start too
        const kept = p.replaced_by ? round2(p.replaced_amount) : 0;
        const diff = round2(round2(p.amount) - kept);
        const cash = String(p.method || '').toLowerCase() === 'cash';
        await logEvent(integ, { kind: 'books_payout_undone_start', ok: false, number: ref,
          message: (`${ref} (${round2(p.amount).toFixed(2)} to ${name}) was undone in Traseallo${p.replaced_by ? `, with MPAY-${p.replaced_by} of ${kept.toFixed(2)} in its place` : ''}. `
            + `It was made before ${L.name} started getting COD, so the start counted it as paid: in ${L.name} add ${diff.toFixed(2)} back to the ${cash ? 'hub cash' : 'bank'} account `
            + `and to what is owed to ${name}, or ask Traseallo to make the start again`).slice(0, 500),
          detail: { number: ref, merchant: name, amount: round2(p.amount), kept, difference: diff, method: p.method || null, replaced_by: p.replaced_by ? `MPAY-${p.replaced_by}` : null } });
      }
      await h.setLink(integ, 'payout_void', p.id, { number: `${ref}-VOID`, state: 'skipped', error: inStart ? 'Made before the start: corrected by hand' : 'Nothing of it was sent' });
      continue;
    }
    budget -= 1;
    try {
      // 1. Refunds of the shipper's COD (payments style) and of credit notes: deleted
      for (const l of sentOnes.filter((x) => x.kind === 'refund')) {
        const [head, target] = String(l.local_id).split(':');
        const del = head.startsWith('pc') ? L.deleteCreditRefund(integ, target, l.remote_id) : L.deleteRefund(integ, target, l.remote_id);
        await del.catch((e) => { if (!gone(e)) throw e; });
        await h.setLink(integ, 'refund', l.local_id, { state: 'voided' });
      }
      // 2. The fees it settled: a payment of its own is deleted (one per invoice, several rows can share it); the shipper's
      //    COD applied to an invoice is taken back off it; 'covered' stays
      const feeLinks = sentOnes.filter((x) => x.kind === 'payment');
      const done = new Set();
      for (const l of feeLinks) {
        const remote = String(l.remote_id || '');
        if (remote && remote !== 'covered' && !done.has(remote)) {
          const [codPay] = await query("SELECT 1 AS y FROM books_links WHERE integration_id = ? AND kind = 'cod_pay' AND remote_id = ? LIMIT 1", [integ.id, remote]);
          if (!codPay) {
            await L.deletePayment(integ, remote).catch((e) => { if (!gone(e)) throw e; });
            done.add(remote);
          } else {
            const row = payments.find((x) => String(x.id) === String(l.local_id));
            const target = row?.invoice_id ? await h.targetOf(integ, row.invoice_id) : null;
            if (target && round2(row.amount) > 0.004) {
              const left = await unapply(integ, L, p.client_id, target.remoteId, round2(row.amount));
              if (left > 0.004) throw new StoreError('NO_CREDIT', `${left.toFixed(2)} of the fee on ${target.number} could not be taken back off the shipper's COD in ${L.name}`);
            }
          }
        }
        await h.setLink(integ, 'payment', l.local_id, { state: 'voided' });
      }
      // 3. The payout's own journal, reversed with the lines that were sent
      let voidJournal = null;
      if (payoutLink?.state === 'sent') {
        const lines = jsonOf(payoutLink.journal, null);
        if (Array.isArray(lines) && lines.length) {
          voidJournal = await postJournal(integ, { journal_date: h.dayIn(tz, new Date()), reference_number: `${ref}-VOID`,
            notes: `Traseallo: payout ${ref} to ${name} was undone`, line_items: reversed(lines) });
        } else if (payoutLink.remote_id && payoutLink.remote_id !== 'none' && !sentOnes.some((x) => x.kind === 'refund')) {
          // An old ZB2 journal without its lines: nothing to reverse it with here, so the activity asks for it by hand
          await logEvent(integ, { kind: 'books_payout_undone_start', ok: false, number: ref,
            message: `${ref} (${round2(p.amount).toFixed(2)} to ${name}) was undone in Traseallo. It went to ${L.name} as journal ${payoutLink.remote_id} before its lines were kept: delete or reverse that journal by hand`.slice(0, 500),
            detail: { number: ref, merchant: name, amount: round2(p.amount), journal: String(payoutLink.remote_id) } });
        }
        await h.setLink(integ, 'payout', p.id, { state: 'voided' });
      }
      await h.setLink(integ, 'payout_void', p.id, { remoteId: voidJournal?.id || 'done', number: `${ref}-VOID`, journal: voidJournal?.lines || null });
      await logEvent(integ, { kind: 'books_payout_void', number: `${ref}-VOID`, message: `Reversed ${ref} to ${name} (undone in Traseallo)`,
        detail: { number: ref, merchant: name, amount: round2(p.amount) } });
      counts.voided = (counts.voided || 0) + 1;
    } catch (e) {
      await h.fail('payout_void', p.id, 'the reversal of', ref, e);
    }
  }
  return budget;
}

/**
 * Takes `amount` of the shipper's COD applied to one invoice back off it (payments style): the shipper's COD payments that pay
 * that invoice, newest first. Returns what could not be taken back.
 */
async function unapply(integ, L, clientId, invoiceRemoteId, amount) {
  let need = round2(amount);
  const sources = await query(
    `SELECT DISTINCT l.remote_id, o.id FROM books_links l JOIN orders o ON o.id = CAST(l.local_id AS UNSIGNED) AND o.tenant_id = l.tenant_id
     WHERE l.integration_id = ? AND l.kind = 'cod_pay' AND l.state = 'sent' AND o.client_id <=> ? ORDER BY o.id DESC LIMIT 120`,
    [integ.id, clientId]);
  for (const s of sources) {
    if (need <= 0.004) break;
    const pay = await L.getPayment(integ, s.remote_id).catch((e) => { if (gone(e)) return null; throw e; });
    if (!pay) continue;
    const list = (pay.invoices || []).map((x) => ({ invoice_id: String(x.invoice_id), amount_applied: round2(x.amount_applied) }));
    const hit = list.find((x) => x.invoice_id === String(invoiceRemoteId));
    if (!hit || hit.amount_applied <= 0.004) continue;
    const take = round2(Math.min(hit.amount_applied, need));
    hit.amount_applied = round2(hit.amount_applied - take);
    await L.applyPayment(integ, s.remote_id, pay, list.filter((x) => x.amount_applied > 0.004));
    need = round2(need - take);
  }
  return need;
}
