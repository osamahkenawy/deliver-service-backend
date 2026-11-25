/**
 * credit-notes.js: Finance › Credit notes (Nov 22 2026; owner: "add credit note module, nice and catchy, reflect what we have
 * there, and simple"). Read only. The credit notes a company made (invoices.invoice_type 'credit_note', each on one order or
 * charge invoice: from the invoice sheet, a merchant case, or the page's New credit note) and where each one went; and the
 * invoices a shipper can still be credited on. Making one stays POST /invoices/:id/credit-note (admins).
 *
 * Where a credit note went, from the invoice it credits (total T, paid P, paid back B in payouts, its credit notes C oldest first):
 *   off    taken off what the shipper still owed on it: the first min(C, T − P) of its credit notes
 *   back   owed back to the shipper and paid back in a payout (the invoice's credit_payout rows, MPAY-n)
 *   next   owed back and not paid yet: it goes with the shipper's next payout
 * A credit note can be split between them; its state is the one still open (next), else back, else off.
 */
import { query } from './database.js';

const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
/** Delivery fee invoices and failed delivery charges: what a credit note can be made on */
const CREDITABLE = "COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge') AND i.status NOT IN ('draft', 'void', 'cancelled')";
const CREDITED_ON = (i) => `COALESCE((SELECT SUM(-cn.total_amount) FROM invoices cn WHERE cn.tenant_id = ${i}.tenant_id AND cn.original_invoice_id = ${i}.id
  AND cn.invoice_type = 'credit_note' AND cn.status NOT IN ('void', 'cancelled')), 0)`;

/** The company's accounting app, when one is connected: 'zoho_books' or 'quickbooks' */
async function booksApp(tenantId) {
  const [b] = await query(
    "SELECT provider FROM store_integrations WHERE tenant_id = ? AND provider IN ('zoho_books', 'quickbooks') AND state <> 'disconnected' ORDER BY id DESC LIMIT 1",
    [tenantId]).catch(() => []);
  return b?.provider || null;
}

/** { rows, app }: every credit note, newest first (at most 1000), with where it went and whether it reached the accounting app */
export async function listCreditNotes(tenantId) {
  const rows = await query(
    `SELECT cn.id, cn.invoice_number AS number, cn.created_at, -cn.total_amount AS amount, cn.notes AS reason, cn.status, cn.client_id,
            COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant, o.id AS on_id, o.invoice_number AS on_number, o.total_amount AS on_total,
            o.period_invoice_id, pi.number AS period_number, ord.order_number, u.full_name AS made_by
     FROM invoices cn
     JOIN invoices o ON o.id = cn.original_invoice_id AND o.tenant_id = cn.tenant_id
     LEFT JOIN clients c ON c.id = cn.client_id AND c.tenant_id = cn.tenant_id
     LEFT JOIN period_invoices pi ON pi.id = o.period_invoice_id AND pi.tenant_id = o.tenant_id
     LEFT JOIN orders ord ON ord.id = o.order_id AND ord.tenant_id = o.tenant_id
     LEFT JOIN users u ON u.id = cn.created_by
     WHERE cn.tenant_id = ? AND cn.invoice_type = 'credit_note'
     ORDER BY cn.created_at DESC, cn.id DESC LIMIT 1000`, [tenantId]);
  const app = await booksApp(tenantId);
  if (!rows.length) return { rows: [], app };

  // The invoices they credit: what was paid on each, what payouts paid back, and all their credit notes (oldest first)
  const onIds = [...new Set(rows.map((r) => Number(r.on_id)))];
  const [pays, credits, books] = await Promise.all([
    query(`SELECT invoice_id, source, payout_id, SUM(amount) AS amount FROM invoice_payments WHERE tenant_id = ? AND invoice_id IN (?)
           GROUP BY invoice_id, source, payout_id ORDER BY invoice_id, payout_id`, [tenantId, onIds]).catch(() => []),
    query(`SELECT id, original_invoice_id AS on_id, -total_amount AS amount FROM invoices
           WHERE tenant_id = ? AND invoice_type = 'credit_note' AND status NOT IN ('void', 'cancelled') AND original_invoice_id IN (?)
           ORDER BY created_at, id`, [tenantId, onIds]),
    app ? query(`SELECT bl.local_id, bl.state FROM books_links bl JOIN store_integrations si ON si.id = bl.integration_id AND si.state <> 'disconnected'
                 WHERE bl.tenant_id = ? AND bl.kind = 'credit'`, [tenantId]).catch(() => []) : [],
  ]);
  const inBooks = new Map(books.map((b) => [String(b.local_id), b.state]));
  const split = new Map(); // credit note id → { off, back [{payout, amount}], next }
  for (const onId of onIds) {
    const total = r2(rows.find((r) => Number(r.on_id) === onId)?.on_total);
    const mine = pays.filter((p) => Number(p.invoice_id) === onId);
    const paid = r2(mine.filter((p) => p.source !== 'credit_payout' && Number(p.amount) > 0).reduce((s, p) => s + Number(p.amount), 0));
    const backs = mine.filter((p) => p.source === 'credit_payout').map((p) => ({ payout: p.payout_id ? Number(p.payout_id) : null, amount: r2(-p.amount) })).filter((b) => b.amount > 0.004);
    let offLeft = r2(Math.max(0, total - paid));
    for (const c of credits.filter((x) => Number(x.on_id) === onId)) {
      let left = r2(c.amount);
      const s = { off: 0, back: [], next: 0 };
      const off = r2(Math.min(left, offLeft)); s.off = off; offLeft = r2(offLeft - off); left = r2(left - off);
      while (left > 0.004 && backs.length) {
        const b = backs[0];
        const take = r2(Math.min(left, b.amount));
        s.back.push({ payout: b.payout, amount: take });
        b.amount = r2(b.amount - take); left = r2(left - take);
        if (b.amount <= 0.004) backs.shift();
      }
      s.next = left;
      split.set(Number(c.id), s);
    }
  }
  return {
    app,
    rows: rows.map((r) => {
      const s = split.get(Number(r.id)) || { off: 0, back: [], next: 0 };
      const back = r2(s.back.reduce((t, b) => t + b.amount, 0));
      const voided = ['void', 'cancelled'].includes(r.status);
      const state = voided ? 'void' : s.next > 0.004 ? 'next' : back > 0.004 ? 'back' : 'off';
      return {
        id: Number(r.id), number: r.number, created_at: r.created_at, amount: r2(r.amount), reason: r.reason || null,
        client_id: r.client_id ? Number(r.client_id) : null, merchant: r.merchant || null, made_by: r.made_by || null,
        on: { id: Number(r.on_id), number: r.on_number, period_invoice_id: r.period_invoice_id ? Number(r.period_invoice_id) : null, period_number: r.period_number || null, order_number: r.order_number || null },
        state, off: r2(s.off), back, next: r2(s.next), payout: s.back.length ? s.back[s.back.length - 1].payout : null,
        books: app ? (inBooks.get(String(r.id)) || null) : null,
      };
    }),
  };
}

/**
 * What can be credited. Without a shipper: the shippers with an invoice that can still be credited [{ id, name, invoices }].
 * With one: their invoices newest first (at most 200) [{ id, number, kind, at, total, paid, room, order_number, period_number, customer }]
 * (Nov 22 2026, the dialog's invoice filters: kind 'invoice' or 'failed_charge', paid = what the shipper paid on it, not counting
 * credits paid back in payouts, and the order's customer; a new credit comes off the invoice up to room − paid, the rest goes
 * back with the next payout)
 */
export async function creditOptions(tenantId, clientId = null) {
  if (!clientId) {
    return query(
      `SELECT i.client_id AS id, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS name, COUNT(*) AS invoices
       FROM invoices i JOIN clients c ON c.id = i.client_id AND c.tenant_id = i.tenant_id
       WHERE i.tenant_id = ? AND i.client_id IS NOT NULL AND ${CREDITABLE} AND i.total_amount - ${CREDITED_ON('i')} > 0.004
       GROUP BY i.client_id, name ORDER BY name LIMIT 2000`, [tenantId]).then((rs) => rs.map((x) => ({ id: Number(x.id), name: x.name, invoices: Number(x.invoices) })));
  }
  const rows = await query(
    `SELECT i.id, i.invoice_number AS number, COALESCE(i.invoice_type, 'invoice') AS kind, COALESCE(i.issued_at, i.created_at) AS at, i.total_amount AS total,
            i.total_amount - ${CREDITED_ON('i')} AS room, o.order_number, o.recipient_name AS customer, pi.number AS period_number
     FROM invoices i
     LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     LEFT JOIN period_invoices pi ON pi.id = i.period_invoice_id AND pi.tenant_id = i.tenant_id
     WHERE i.tenant_id = ? AND i.client_id = ? AND ${CREDITABLE}
     HAVING room > 0.004 ORDER BY at DESC, i.id DESC LIMIT 200`, [tenantId, clientId]);
  const ids = rows.map((x) => Number(x.id));
  const paid = new Map((ids.length ? await query(
    `SELECT invoice_id, SUM(amount) AS paid FROM invoice_payments WHERE tenant_id = ? AND invoice_id IN (?) AND COALESCE(source, '') <> 'credit_payout' AND amount > 0
     GROUP BY invoice_id`, [tenantId, ids]).catch(() => []) : []).map((p) => [Number(p.invoice_id), r2(p.paid)]));
  return rows.map((x) => ({
    id: Number(x.id), number: x.number, kind: x.kind === 'failed_charge' ? 'failed_charge' : 'invoice', at: x.at, total: r2(x.total),
    paid: Math.min(r2(x.total), paid.get(Number(x.id)) || 0), room: r2(x.room),
    order_number: x.order_number || null, period_number: x.period_number || null, customer: x.customer || null,
  }));
}
