/**
 * integrations/books-sync.js: Traseallo's invoices, payments and credit notes into a company's Zoho Books (release ZB1,
 * docs/zoho-books-2026-11/PLAN.md ZB-D2 to ZB-D11). Called by the integrations engine every 2 minutes for a connected
 * company. It only reads Traseallo's money tables; what was sent is kept in books_links (one row per Traseallo record).
 *
 *   invoices     what the merchant receives: period invoices (week or month, lib/period-invoices.js), and fee invoices
 *                issued outside a period (before the company's switch day). One Books invoice each, the same number, one
 *                line per order (one per day over 100 orders), the VAT tax chosen at connect. Changed before any payment:
 *                updated in Books; voided (outside a period): voided in Books
 *   credit notes each one on the Books invoice of its line (UAE reason consideration_adjustment), applied when it can be
 *   payments     each Traseallo payment event (the rows of one Record payment, Mark paid or payout) one Books payment on its
 *                invoice: into the deposit account, or "Traseallo COD clearing" for fees a payout took from COD (ZB-D7)
 *   COD (ZB2)    when the company turns it on (cfg.cod_on, ZB-D13), journals for the merchants' cash:
 *                - each COD hand in (cod_settlements): Dr the COD cash account (a driver closing's: "Traseallo driver
 *                  closings", emptied by ZB3) / Cr COD payable to merchants; a hand in voided later (its closing voided)
 *                  gets a reversing journal, nothing is deleted in Books
 *                - each merchant payout: Dr COD payable (the COD and the balances owed to the merchant), Dr receivable
 *                  (credit paid back) / Cr the account it was paid from (bank, or the COD cash account for cash), Cr
 *                  "Traseallo COD clearing" (the fees taken from COD, which the fee payments put there), Cr the COD cash
 *                  account (refunds the courier paid customers in cash). paid = COD + credits + balances − fees − refunds
 *
 * Zoho Books and QuickBooks (QB1, docs/quickbooks-2026-11/PLAN.md QB-D1): this file decides what goes and when for both; the
 * calls are made by the connection's side of the accounting interface (ledger.js: ledger-zoho.js, ledger-qbo.js)
 */
import crypto from 'node:crypto';
import { query, execute } from '../database.js';
import { StoreError, money } from './http.js';
import { jsonOf, logEvent } from './schema.js';
import { ledgerOf } from './ledger.js';
import { validTimeZone, localMidnight } from '../report-period.js';
import { cashSync } from './books-cash.js';
import { payStyle, isCodFee, paySync, payOnInvoice } from './books-pay.js';
import { undoSync } from './books-undo.js';
import { fixSync } from './books-fix.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const MAX_DOCS = 12;          // documents a run (each 1 to 4 Books calls): well under Zoho's 100 calls a minute
const GROUP_OVER = 100;       // lines: more orders than this on one invoice → one line per day

let ready = null;
export function ensureBooksSchema() {
  if (!ready) {
    ready = execute(`
      CREATE TABLE IF NOT EXISTS books_links (
        id             INT AUTO_INCREMENT PRIMARY KEY,
        integration_id INT NOT NULL,
        tenant_id      INT NOT NULL,
        kind           VARCHAR(20) NOT NULL,
        local_id       VARCHAR(40) NOT NULL,
        remote_id      VARCHAR(40) NULL,
        number         VARCHAR(60) NULL,
        hash           VARCHAR(40) NULL,
        state          VARCHAR(12) NOT NULL DEFAULT 'sent',
        error          VARCHAR(500) NULL,
        created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_bl (integration_id, kind, local_id),
        KEY idx_bl_remote (integration_id, kind, remote_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
      // The journal lines sent (ZB2c, lib/integrations/books-cash.js): a reversal sends them back, a hub's balance adds them up
      .then(() => execute('ALTER TABLE books_links ADD COLUMN journal JSON NULL').catch((e) => { if (e.code !== 'ER_DUP_FIELDNAME') throw e; }))
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}

export const cfgOf = (integ) => jsonOf(integ.config, {}) || {};

/**
 * The first setup of a connection to books the company had connected before (it pressed Disconnect, then connected the same
 * QuickBooks company or Zoho Books organization again): what the earlier connection sent stays known, so nothing goes twice.
 * Invoices are found again by their number, but payments, credit notes and journals are not: on the real QuickBooks sandbox
 * (Nov 20 2026) a reconnect would have sent a payment and a credit memo a second time. The newest link of each record wins.
 * Returns how many records were taken over (0 for a company that never disconnected: nothing changes for it).
 */
export async function adoptEarlierLinks(integ, orgId) {
  if (!orgId) return 0;
  await ensureBooksSchema();
  const olds = await query(
    `SELECT id FROM store_integrations WHERE tenant_id = ? AND provider = ? AND id <> ? AND state = 'disconnected'
       AND (shop = ? OR JSON_UNQUOTE(JSON_EXTRACT(config, '$.org_id')) = ?)
     ORDER BY id DESC`, [integ.tenant_id, integ.provider, integ.id, String(orgId), String(orgId)]);
  let n = 0;
  for (const o of olds) {
    const r = await execute(
      `INSERT IGNORE INTO books_links (integration_id, tenant_id, kind, local_id, remote_id, number, hash, state, error, journal)
       SELECT ?, tenant_id, kind, local_id, remote_id, number, hash, state, error, journal FROM books_links WHERE integration_id = ? AND tenant_id = ?`,
      [integ.id, o.id, integ.tenant_id]);
    n += Number(r?.affectedRows) || 0;
  }
  // The server log only: the company's activity has no words for it in its 12 languages, and nothing changes for the company
  if (n) console.log(`[books] connection ${integ.id} (company ${integ.tenant_id}) kept ${n} records sent by earlier connection(s) ${olds.map((o) => o.id).join(', ')}`);
  return n;
}

async function linkOf(integ, kind, localId) {
  const [r] = await query('SELECT * FROM books_links WHERE integration_id = ? AND kind = ? AND local_id = ?', [integ.id, kind, String(localId)]);
  return r || null;
}
async function setLink(integ, kind, localId, { remoteId = null, number = null, hash = null, state = 'sent', error = null, journal = null }) {
  await execute(
    `INSERT INTO books_links (integration_id, tenant_id, kind, local_id, remote_id, number, hash, state, error, journal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE remote_id = COALESCE(VALUES(remote_id), remote_id), number = COALESCE(VALUES(number), number),
       hash = COALESCE(VALUES(hash), hash), state = VALUES(state), error = VALUES(error), journal = COALESCE(VALUES(journal), journal), updated_at = NOW()`,
    [integ.id, integ.tenant_id, kind, String(localId), remoteId, number, hash, state, error ? String(error).slice(0, 500) : null,
      journal ? JSON.stringify(journal) : null]);
}

const dayIn = (tz, d) => {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(String(d).includes('T') ? d : `${String(d).replace(' ', 'T')}Z`);
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date); }
  catch { return date.toISOString().slice(0, 10); }
};
const hashOf = (v) => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex');

/* ── Customers ───────────────────────────────────────────────────────── */

const EMIRATE = { dubai: 'DU', 'abu dhabi': 'AB', sharjah: 'SH', ajman: 'AJ', 'umm al quwain': 'UM', 'umm al-quwain': 'UM', fujairah: 'FU',
  'ras al khaimah': 'RA', 'ras al-khaimah': 'RA', rak: 'RA', uaq: 'UM', 'al ain': 'AB' };

async function customerFor(integ, clientId, cfg) {
  const link = await linkOf(integ, 'contact', clientId);
  if (link?.remote_id) return link.remote_id;
  const [c] = await query('SELECT id, full_name, company_name, email, phone, emirate, city, address_line1, area, tax_exempt FROM clients WHERE id = ? AND tenant_id = ?', [clientId, integ.tenant_id]);
  if (!c) throw new StoreError('NOT_FOUND', `Merchant ${clientId} not found`);
  const name = String(c.company_name || c.full_name || `Merchant ${c.id}`).trim().slice(0, 190);
  const L = ledgerOf(integ);
  // Found by email, then by name, else made (the side builds the customer its app wants)
  let id = await L.findCustomer(integ, { email: c.email || null, name });
  if (!id) id = await L.createCustomer(integ, { c, name, place: placeOf(c, cfg), cfg });
  if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not return the customer`);
  await setLink(integ, 'contact', clientId, { remoteId: String(id), number: name.slice(0, 60) });
  return String(id);
}

/** The merchant's emirate as Zoho's code (AB AJ DU FU RA SH UM), else the company's "Emirate for merchants without one" */
function placeOf(c, cfg) {
  return EMIRATE[String(c?.emirate || c?.city || '').trim().toLowerCase()] || cfg.place_default || null;
}

/**
 * A UAE organization refuses a document for a customer without a place of supply ("Please add Place of supply in
 * contact"): the customer gets its emirate (the contact's country_code, SPEC.md) and the call is made once more. Without an
 * emirate to give, the refusal says what to fill in
 */
async function withPlace(integ, cfg, clientId, customerId, call) {
  try {
    return await call();
  } catch (e) {
    if (!(e instanceof StoreError) || !/place of supply/i.test(e.message || '')) throw e;
    const [c] = await query('SELECT id, full_name, company_name, emirate, city FROM clients WHERE id = ? AND tenant_id = ?', [clientId, integ.tenant_id]);
    const place = placeOf(c, cfg);
    const name = String(c?.company_name || c?.full_name || `Merchant ${clientId}`).trim();
    const L = ledgerOf(integ);
    if (!place) {
      throw new StoreError('NO_PLACE', `${L.name} needs the emirate of ${name}. Add it to the merchant in Traseallo, or choose "Emirate for merchants without one" in the ${L.name} settings, then Retry`);
    }
    await L.setCustomerPlace(integ, customerId, name, place);
    await logEvent(integ, { kind: 'books_place', number: name.slice(0, 64), message: `Gave ${name} the emirate ${place} in ${L.name}`, detail: { merchant: name, place } });
    return call();
  }
}

/* ── Invoices ────────────────────────────────────────────────────────── */

const LINE_TS = `CASE WHEN i.order_id IS NULL OR o.id IS NULL OR i.invoice_type = 'failed_charge'
    THEN COALESCE(i.issued_at, i.created_at) ELSE COALESCE(o.delivered_at, o.updated_at) END`;

function lineOf(l, tz) {
  const net = round2(round2(l.subtotal) - round2(l.discount));
  const pct = round2(l.tax_rate) || (round2(l.tax) > 0 && net > 0 ? Math.round((round2(l.tax) / net) * 10000) / 100 : 0);
  const day = dayIn(tz, l.ts);
  // The Books item of the line: cfg.items.fee, .failed or .other (a charge without an order)
  const kind = l.invoice_type === 'failed_charge' ? 'failed' : l.order_id ? 'fee' : 'other';
  const desc = kind === 'failed' ? `Failed delivery charge ${l.order_number || ''}`.trim()
    : kind === 'fee' ? [`Delivery ${l.order_number || l.invoice_number}`, l.recipient_area, day].filter(Boolean).join(' · ')
      : String(l.custom || `Charge ${l.invoice_number}`);
  return { kind, desc: desc.slice(0, 2000), net, pct, day };
}

function linesFor(rows, tz, cfg) {
  let lines = rows.map((l) => lineOf(l, tz));
  if (lines.length > GROUP_OVER) {
    const byKey = new Map();
    for (const l of lines) {
      const k = `${l.day}|${l.kind}|${l.pct}`;
      const g = byKey.get(k) || { kind: l.kind, pct: l.pct, day: l.day, net: 0, n: 0 };
      g.net = round2(g.net + l.net); g.n += 1;
      byKey.set(k, g);
    }
    lines = [...byKey.values()].map((g) => ({ kind: g.kind, pct: g.pct, net: g.net,
      desc: g.kind === 'fee' ? `Deliveries on ${g.day}: ${g.n} orders` : g.kind === 'failed' ? `Failed delivery charges on ${g.day}: ${g.n}` : `Charges on ${g.day}: ${g.n}` }));
  }
  return lines.map((l) => ({
    item_id: cfg.items?.[l.kind] || cfg.items?.other || cfg.items?.fee, description: l.desc, rate: l.net, quantity: 1,
    ...(l.pct > 0 ? (cfg.tax_std ? { tax_id: cfg.tax_std } : {}) : (cfg.tax_zero ? { tax_id: cfg.tax_zero } : {})),
  }));
}

async function tzOf(tenantId) {
  // The company's own time zone, checked like lib/period-invoices.js does (its days decide which invoices are grouped)
  const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  return t?.timezone && validTimeZone(t.timezone) === t.timezone ? t.timezone : 'UTC';
}
/** The start of a company day (YYYY-MM-DD in its time zone) as seconds, the way lib/period-invoices.js counts it */
const dayStartSec = (tz, day) => { const [y, m, d] = day.split('-').map(Number); return Math.floor(localMidnight(tz, y, m - 1, d) / 1000); };

/** A period invoice as Books should hold it */
async function periodDoc(integ, piId, tz, cfg) {
  const [pi] = await query(
    `SELECT pi.id, pi.number, pi.client_id, pi.period_kind, DATE_FORMAT(pi.period_from, '%Y-%m-%d') AS pf, DATE_FORMAT(pi.period_to, '%Y-%m-%d') AS pt,
            DATE_FORMAT(pi.due_date, '%Y-%m-%d') AS dd, pi.issued_at
     FROM period_invoices pi WHERE pi.id = ? AND pi.tenant_id = ?`, [piId, integ.tenant_id]);
  if (!pi) return null;
  const rows = await query(
    `SELECT i.id, i.invoice_number, COALESCE(i.invoice_type, 'invoice') AS invoice_type, i.order_id, i.subtotal, COALESCE(i.discount_amount, 0) AS discount,
            COALESCE(i.tax_amount, 0) AS tax, i.tax_rate, i.total_amount, o.order_number, o.recipient_area,
            (SELECT GROUP_CONCAT(ii.description SEPARATOR ' · ') FROM invoice_items ii WHERE ii.invoice_id = i.id AND ii.item_type = 'custom') AS custom,
            ${LINE_TS} AS ts
     FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     WHERE i.tenant_id = ? AND i.period_invoice_id = ? AND i.status NOT IN ('void', 'cancelled') ORDER BY ts, i.id`, [integ.tenant_id, piId]);
  const line_items = linesFor(rows, tz, cfg);
  const body = {
    invoice_number: pi.number, reference_number: 'Traseallo', date: dayIn(tz, pi.issued_at), due_date: pi.dd, is_inclusive_tax: false,
    notes: `Traseallo ${pi.period_kind === 'month' ? 'monthly' : 'weekly'} invoice, ${pi.pf} to ${pi.pt}: ${rows.length} line${rows.length === 1 ? '' : 's'}`,
    line_items,
  };
  return { kind: 'period', localId: `p${pi.id}`, clientId: pi.client_id, number: pi.number, body, lineIds: rows.map((r) => r.id),
    total: round2(rows.reduce((s, r) => s + round2(r.total_amount), 0)), hash: hashOf([pi.client_id, body]) };
}

/** A fee invoice issued outside a period */
async function singleDoc(integ, invId, tz, cfg) {
  const [i] = await query(
    `SELECT i.id, i.invoice_number, COALESCE(i.invoice_type, 'invoice') AS invoice_type, i.order_id, i.client_id, i.subtotal, COALESCE(i.discount_amount, 0) AS discount,
            COALESCE(i.tax_amount, 0) AS tax, i.tax_rate, i.total_amount, i.status, DATE_FORMAT(i.due_date, '%Y-%m-%d') AS dd, COALESCE(i.issued_at, i.created_at) AS issued,
            o.order_number, o.recipient_area,
            (SELECT GROUP_CONCAT(ii.description SEPARATOR ' · ') FROM invoice_items ii WHERE ii.invoice_id = i.id AND ii.item_type = 'custom') AS custom,
            ${LINE_TS} AS ts
     FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id WHERE i.id = ? AND i.tenant_id = ?`, [invId, integ.tenant_id]);
  if (!i) return null;
  const date = dayIn(tz, i.issued);
  const body = { invoice_number: i.invoice_number, reference_number: 'Traseallo', date, due_date: i.dd && i.dd >= date ? i.dd : date, is_inclusive_tax: false,
    line_items: linesFor([i], tz, cfg) };
  return { kind: 'single', localId: `i${i.id}`, clientId: i.client_id, number: i.invoice_number, body, lineIds: [i.id], status: i.status,
    total: round2(i.total_amount), hash: hashOf([i.client_id, body]) };
}

async function pushInvoice(integ, doc, cfg) {
  const L = ledgerOf(integ);
  const link = await linkOf(integ, 'invoice', doc.localId);
  if (link?.state === 'sent' && link.hash === doc.hash) {
    // Nothing that Books shows changed (a payment touched its lines): looked at, so not picked again until the next change
    await execute('UPDATE books_links SET updated_at = NOW() WHERE id = ?', [link.id]);
    return 'same';
  }
  if (!doc.body.line_items.length) {
    // Every line voided: voided in Books when it was sent (Zoho refuses while a payment is on it), else nothing to send
    if (link?.remote_id && link.state === 'sent') {
      await L.voidInvoice(integ, link.remote_id);
      await setLink(integ, 'invoice', doc.localId, { hash: doc.hash, state: 'voided' });
      await logEvent(integ, { kind: 'books_void', number: doc.number, message: `Voided ${doc.number} in ${L.name} (no lines left)`, detail: { number: doc.number } });
      return 'voided';
    }
    await setLink(integ, 'invoice', doc.localId, { number: doc.number, hash: doc.hash, state: 'empty' });
    return 'empty';
  }
  const customer_id = await customerFor(integ, doc.clientId, cfg);
  const body = { ...doc.body, customer_id };
  // Sent before (a change, or a change that failed and is tried again): updated, never a second invoice
  let cur = null;
  if (link?.remote_id && link.state !== 'voided') {
    try {
      cur = await L.getInvoice(integ, link.remote_id);
    } catch (e) {
      if (e.code !== 'NOT_FOUND') throw e; // deleted in Books: made again below (by number, or new)
    }
  }
  if (cur) {
    // Changed after it was sent: only while nothing is paid on it in Books (ZB-D9)
    const paidThere = round2(cur.total) - round2(cur.balance);
    if (paidThere > 0.004) {
      await setLink(integ, 'invoice', doc.localId, { hash: doc.hash, state: 'sent', error: `Changed in Traseallo after a payment: not changed in ${L.name}` });
      await logEvent(integ, { kind: 'books_changed_paid', ok: false, number: doc.number, message: `${doc.number} changed in Traseallo after a payment in ${L.name}: not changed there`, detail: { number: doc.number } });
      return 'kept';
    }
    // A UAE organization refuses a change to a sent invoice without a reason ("Please enter the reason for updating a sent
    // invoice", Velora Nov 16 2026)
    const upd = cfg.uae && cur.status && cur.status !== 'draft' ? { ...body, reason: 'Changed in Traseallo' } : body;
    await withPlace(integ, cfg, doc.clientId, customer_id, () => L.updateInvoice(integ, link.remote_id, upd, cur));
    await setLink(integ, 'invoice', doc.localId, { hash: doc.hash, number: doc.number });
    await logEvent(integ, { kind: 'books_invoice_updated', number: doc.number, message: `Updated ${doc.number} in ${L.name}`, detail: { number: doc.number } });
    return 'updated';
  }
  // Sent before but the link was lost, or a number Books already has: use that invoice (never a second one)
  const found = await L.findInvoices(integ, doc.number);
  const same = (found || []).find((x) => String(x.invoice_number) === doc.number) || null;
  if (same && String(same.customer_id) !== String(customer_id)) {
    throw new StoreError('NUMBER_TAKEN', `${L.name} already has an invoice ${doc.number} for another customer (${same.customer_name || same.customer_id}). Change the invoice number prefix in ${L.name}, then Retry`);
  }
  let remote = same?.invoice_id || null;
  if (!remote) {
    remote = await withPlace(integ, cfg, doc.clientId, customer_id, () => L.createInvoice(integ, body));
    if (!remote) throw new StoreError('BAD_ANSWER', `${L.name} did not return the invoice`);
  }
  await setLink(integ, 'invoice', doc.localId, { remoteId: String(remote), number: doc.number, hash: doc.hash });
  await logEvent(integ, { kind: 'books_invoice', number: doc.number, message: `Sent ${doc.number} to ${L.name}`, detail: { number: doc.number, total: doc.total } });
  return 'sent';
}

/* ── Which records are due ───────────────────────────────────────────── */

/** The start date as seconds: midnight of that day in the company's time zone (not UTC) */
function sinceOf(integ, cfg, tz) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(cfg.since || ''))) return dayStartSec(tz, cfg.since);
  const at = Date.parse(`${String(integ.since || '').replace(' ', 'T')}Z`);
  return Number.isFinite(at) ? Math.floor(at / 1000) : Math.floor(Date.now() / 1000);
}

async function switchDayOf(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'period_invoices_from'", [tenantId]);
  return /^\d{4}-\d{2}-\d{2}$/.test(String(row?.value)) ? String(row.value) : null;
}

/** The Books invoice a Traseallo fee invoice (a line) belongs to: its period invoice's, or its own */
async function targetOf(integ, invoiceId) {
  const [i] = await query('SELECT id, period_invoice_id, client_id FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, integ.tenant_id]);
  if (!i) return null;
  // The line's own Books invoice when it went alone (each order's invoice, ZB2f), else its weekly or monthly invoice's
  for (const local of [`i${i.id}`, ...(i.period_invoice_id ? [`p${i.period_invoice_id}`] : [])]) {
    const link = await linkOf(integ, 'invoice', local);
    if (link?.remote_id && link.state === 'sent') return { remoteId: link.remote_id, number: link.number, clientId: i.client_id };
  }
  return null;
}

const PAY_MODE = { cash: 'cash', bank_transfer: 'banktransfer', bank: 'banktransfer', card: 'creditcard', cheque: 'check', check: 'check' };

/* ── One run ─────────────────────────────────────────────────────────── */

// The connection is looked at on Check now and at least once an hour, also when there is nothing to send (one call):
// access removed in Zoho, or the organization gone, shows as Needs attention without waiting for the next invoice
const looked = new Map();
async function lookAtConnection(integ, cfg, manual) {
  if (!manual && Date.now() - (looked.get(integ.id) || 0) < 60 * 60 * 1000) return;
  await ledgerOf(integ).checkOrg(integ, cfg);
  looked.set(integ.id, Date.now());
}

export async function booksSync(integ, { manual = false } = {}) {
  await ensureBooksSchema();
  const cfg = cfgOf(integ);
  const L = ledgerOf(integ);
  const counts = { invoices: 0, updated: 0, credits: 0, payments: 0, voided: 0, cod: 0, failed: 0 };
  // COD as customer payments (ZB4, books-pay.js): the shipper's COD pays its fees, so those payments are not sent here
  const ps = payStyle(integ, cfg);
  // Switched off on the server (ZOHO_* or QBO_* removed, or the company taken out of ZOHO_BOOKS_ENABLED or QUICKBOOKS_ENABLED):
  // nothing is sent, no call made
  if (!L.enabledFor(integ.tenant_id)) return { ...counts, off: true };
  if (!cfg.org_id || !cfg.items?.fee) throw new StoreError('SETUP', `Finish the ${L.name} setup first`);
  await lookAtConnection(integ, cfg, manual);
  const tz = await tzOf(integ.tenant_id);
  const since = sinceOf(integ, cfg, tz);
  let budget = manual ? MAX_DOCS * 2 : MAX_DOCS;
  // A refusal about one record (Zoho's words, 4xx) marks that record failed: it waits for Retry in the activity, or for a
  // change in Traseallo. Anything about the connection (refused, no permission, slow down, Zoho down, no network) stops
  // the run and leaves the record as it was, so the next run (2 minutes) tries it again by itself.
  const fail = async (kind, localId, what, number, e) => {
    const code = e instanceof StoreError ? e.code : 'SERVER';
    if (['AUTH', 'FORBIDDEN', 'RATE', 'NETWORK', 'SETUP'].includes(code) || (code === 'STORE' && Number(e.httpStatus) >= 500)) throw e;
    if (code === 'SERVER') console.error('[ZohoBooks] sync:', e.message);
    counts.failed += 1;
    await setLink(integ, kind, localId, { number, state: 'failed', error: e.message });
    // QuickBooks: Intuit's request id goes with the refusal, for their support (QB-D14)
    await logEvent(integ, { kind: 'books_failed', ok: false, number, message: `Could not send ${what} ${number || ''} to ${L.name}: ${e.message}`.slice(0, 500),
      detail: { what, code, reason: String(e.message).slice(0, 300), ...(e?.tid ? { tid: String(e.tid).slice(0, 80) } : {}) }, retry: { type: 'books', kind, local_id: String(localId) } });
  };

  // 1. Period invoices issued since the start, not sent or changed since. In 'order' mode (ZB2f: each order's invoice goes
  // as it is made) none; never one with a line that went alone
  const orderMode = cfg.invoice_mode === 'order';
  const periods = orderMode ? [] : await query(
    `SELECT pi.id FROM period_invoices pi
     LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'invoice' AND l.local_id = CONCAT('p', pi.id)
     WHERE pi.tenant_id = ? AND UNIX_TIMESTAMP(pi.issued_at) >= ?
       AND NOT EXISTS (SELECT 1 FROM invoices x JOIN books_links lx ON lx.integration_id = ? AND lx.kind = 'invoice' AND lx.local_id = CONCAT('i', x.id) AND lx.state = 'sent'
                       WHERE x.tenant_id = pi.tenant_id AND x.period_invoice_id = pi.id)
       AND (l.id IS NULL OR l.state = 'retry'
       OR (l.state IN ('sent', 'empty') AND EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id = pi.tenant_id AND i.period_invoice_id = pi.id AND i.updated_at >= l.updated_at))
       OR (l.state = 'failed' AND EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id = pi.tenant_id AND i.period_invoice_id = pi.id AND i.updated_at > l.updated_at)))
     ORDER BY pi.issued_at, pi.id LIMIT ?`, [integ.id, integ.tenant_id, since, integ.id, budget]);
  for (const p of periods) {
    if (budget <= 0) break;
    budget -= 1;
    const doc = await periodDoc(integ, p.id, tz, cfg);
    if (!doc) continue;
    try {
      const r = await pushInvoice(integ, doc, cfg);
      if (r === 'sent') counts.invoices += 1; else if (r === 'updated') counts.updated += 1; else if (r === 'voided') counts.voided += 1;
    } catch (e) {
      await fail('invoice', doc.localId, 'invoice', doc.number, e);
    }
  }

  // 2. Fee invoices issued outside a period (their day before the switch day): sent, and voided when Traseallo voids them.
  // The day is counted exactly like lib/period-invoices.js waitingLines (UNIX_TIMESTAMP of the line's time against the
  // start of the switch day in the company's time zone): a line it groups into a weekly or monthly invoice is never sent alone
  const switchDay = await switchDayOf(integ.tenant_id);
  const switchSec = switchDay ? dayStartSec(tz, switchDay) : null;
  if (budget > 0) {
    const singles = await query(
      `SELECT i.id, i.status, l.id AS link_id, l.state AS link_state, l.remote_id FROM invoices i
       LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
       LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'invoice' AND l.local_id = CONCAT('i', i.id)
       WHERE i.tenant_id = ? AND i.client_id IS NOT NULL AND COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge')
         AND (i.period_invoice_id IS NULL OR (? = 1 AND NOT EXISTS (SELECT 1 FROM books_links lp WHERE lp.integration_id = ? AND lp.kind = 'invoice'
               AND lp.local_id = CONCAT('p', i.period_invoice_id) AND lp.state IN ('sent', 'empty'))))
         AND i.status <> 'draft' AND UNIX_TIMESTAMP(COALESCE(i.issued_at, i.created_at)) >= ?
         AND (? IS NULL OR UNIX_TIMESTAMP(${LINE_TS}) < ?)
         AND ((i.status NOT IN ('void', 'cancelled') AND (l.id IS NULL OR l.state = 'retry' OR (l.state = 'sent' AND i.updated_at >= l.updated_at) OR (l.state = 'failed' AND i.updated_at > l.updated_at)))
           OR (i.status IN ('void', 'cancelled') AND (l.state = 'sent' OR (l.state = 'retry' AND l.remote_id IS NOT NULL))))
       ORDER BY i.id LIMIT ?`, [integ.id, integ.tenant_id, orderMode ? 1 : 0, integ.id, since, orderMode ? null : switchSec, orderMode ? null : switchSec, budget]);
    for (const s of singles) {
      if (budget <= 0) break;
      budget -= 1;
      const doc = await singleDoc(integ, s.id, tz, cfg);
      if (!doc) continue;
      try {
        if (['void', 'cancelled'].includes(s.status)) {
          await L.voidInvoice(integ, s.remote_id);
          await setLink(integ, 'invoice', doc.localId, { state: 'voided' });
          await logEvent(integ, { kind: 'books_void', number: doc.number, message: `Voided ${doc.number} in ${L.name}`, detail: { number: doc.number } });
          counts.voided += 1;
        } else {
          const r = await pushInvoice(integ, doc, cfg);
          if (r === 'sent') counts.invoices += 1; else if (r === 'updated') counts.updated += 1;
          if (r === 'sent' && ps) await payOnInvoice(integ, s.id, { linkOf, targetOf });
        }
      } catch (e) {
        await fail('invoice', doc.localId, ['void', 'cancelled'].includes(s.status) ? 'the void of' : 'invoice', doc.number, e);
      }
    }
  }

  // 3. Credit notes on lines whose invoice is in Books
  if (budget > 0) {
    // Only those whose invoice is in Books (one before the start never is: its credit notes stay out too)
    const cns = await query(
      `SELECT cn.id, cn.invoice_number, cn.original_invoice_id, cn.total_amount, cn.tax_rate, cn.notes, cn.created_at, cn.client_id
       FROM invoices cn
       JOIN invoices o ON o.id = cn.original_invoice_id AND o.tenant_id = cn.tenant_id
       JOIN books_links li ON li.integration_id = ? AND li.kind = 'invoice' AND li.state = 'sent'
         AND li.local_id IN (CONCAT('i', o.id), CONCAT('p', o.period_invoice_id))
       LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'credit' AND l.local_id = CAST(cn.id AS CHAR)
       WHERE cn.tenant_id = ? AND cn.invoice_type = 'credit_note' AND cn.status NOT IN ('void', 'cancelled')
         AND (l.id IS NULL OR l.state = 'retry')
       ORDER BY cn.id LIMIT ?`, [integ.id, integ.id, integ.tenant_id, budget]);
    for (const cn of cns) {
      if (budget <= 0) break;
      const target = await targetOf(integ, cn.original_invoice_id);
      if (!target) continue;
      budget -= 1;
      try {
        const amount = round2(-cn.total_amount);
        const customer_id = await customerFor(integ, cn.client_id || target.clientId, cfg);
        const body = {
          customer_id, creditnote_number: cn.invoice_number, date: dayIn(tz, cn.created_at), reference_number: target.number,
          ...(cfg.uae ? { reason_for_credit_debit_note: 'consideration_adjustment' } : {}), is_inclusive_tax: true,
          line_items: [{ item_id: cfg.items.other || cfg.items.fee, description: String(cn.notes || `Credit for ${target.number}`).slice(0, 2000), rate: amount, quantity: 1,
            ...(round2(cn.tax_rate) > 0 ? (cfg.tax_std ? { tax_id: cfg.tax_std } : {}) : (cfg.tax_zero ? { tax_id: cfg.tax_zero } : {})) }],
        };
        const remote = await withPlace(integ, cfg, cn.client_id || target.clientId, customer_id, () => L.createCredit(integ, body, target.remoteId));
        if (!remote) throw new StoreError('BAD_ANSWER', `${L.name} did not return the credit note`);
        // Applied to its invoice when the invoice still has room; else it stays as the customer's credit (ZB-D8)
        const inv = await L.getInvoice(integ, target.remoteId);
        const room = round2(inv?.balance);
        if (room > 0.004) await L.applyCredit(integ, { creditId: remote, invoiceId: target.remoteId, amount: Math.min(room, amount), customerId: customer_id, date: body.date }).catch(() => {});
        await setLink(integ, 'credit', cn.id, { remoteId: String(remote), number: cn.invoice_number });
        await logEvent(integ, { kind: 'books_credit', number: cn.invoice_number, message: `Sent credit note ${cn.invoice_number} to ${L.name}`, detail: { number: cn.invoice_number, invoice: target.number, amount } });
        counts.credits += 1;
      } catch (e) {
        await fail('credit', cn.id, 'credit note', cn.invoice_number, e);
      }
    }
  }

  // 4. Payments: each event (the rows of one payment, Mark paid or payout on one Books invoice) once
  if (budget > 0) {
    // Only those on an invoice in Books: a payment on an invoice from before the start is not Books' business
    const rows = await query(
      `SELECT p.id, p.invoice_id, p.source, p.amount, p.method, p.reference, p.payout_id, p.paid_at,
              (SELECT UNIX_TIMESTAMP(o.fee_paid_at) FROM orders o WHERE o.id = i.order_id AND o.tenant_id = i.tenant_id) AS fee_ts
       FROM invoice_payments p
       JOIN invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id
       JOIN books_links li ON li.integration_id = ? AND li.kind = 'invoice' AND li.state = 'sent'
         AND li.local_id IN (CONCAT('i', i.id), CONCAT('p', i.period_invoice_id))
       LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'payment' AND l.local_id = CAST(p.id AS CHAR)
       WHERE p.tenant_id = ? AND (l.id IS NULL OR l.state = 'retry')
       ORDER BY p.paid_at, p.id LIMIT 400`, [integ.id, integ.id, integ.tenant_id]);
    const groups = new Map();
    for (const r of rows) {
      if (ps && isCodFee(r)) continue; // paid from the shipper's COD payment (books-pay.js)
      const target = await targetOf(integ, r.invoice_id);
      if (!target) continue; // its invoice is not in Books yet: waits
      if (round2(r.amount) < 0 || r.source === 'credit_payout') {
        // Credit paid back to the merchant: a payout matter (ZB2)
        await setLink(integ, 'payment', r.id, { state: 'skipped', error: 'Credit paid back: sent with the payout (ZB2)' });
        continue;
      }
      const key = [target.remoteId, r.source, r.method || '', r.reference || '', r.payout_id || '', String(r.paid_at)].join('|');
      const g = groups.get(key) || { target, rows: [], amount: 0, r };
      g.rows.push(r); g.amount = round2(g.amount + round2(r.amount));
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      if (budget <= 0) break;
      budget -= 1;
      const r = g.r;
      // Paid from the merchant's balance (Velora, Nov 19 2026): like fees taken from COD, into the clearing account the
      // payout that takes the debt empties (books-cash.js)
      const fromBalance = r.source === 'balance';
      const fromCod = r.source === 'payout' || fromBalance;
      // A sender's fee taken in cash (counter, door, payback) once the driver and hub accounts run (ZB2c): its cash is on a
      // hub's or driver's account, so the payment sits in the clearing account those journals empty
      const feeInCash = /^fee_(counter|door|payback)$/.test(String(r.method || '')) && cfg.cod_opening?.at && Number(r.fee_ts) > Number(cfg.cod_opening.at);
      const account = fromCod || feeInCash ? cfg.clearing_account_id : cfg.deposit_account_id;
      const label = fromBalance ? `BAL-${g.target.number}` : fromCod ? `MPAY-${r.payout_id}` : (r.reference || g.target.number);
      try {
        if (!account) throw new StoreError('SETUP', fromCod ? 'No COD clearing account set' : 'No deposit account set');
        const customer_id = await customerFor(integ, g.target.clientId, cfg);
        const inv = await L.getInvoice(integ, g.target.remoteId);
        const room = round2(inv?.balance);
        const applied = Math.max(0, Math.min(room, g.amount));
        const body = {
          customer_id, payment_mode: fromCod ? 'others' : (PAY_MODE[String(r.method || '').toLowerCase()] || 'others'), amount: g.amount,
          date: dayIn(tz, r.paid_at), reference_number: String(label).slice(0, 100), account_id: account,
          description: fromBalance ? `Paid from the merchant's balance, taken at their next payout (Traseallo)`
            : fromCod ? `Fees taken from COD by payout MPAY-${r.payout_id} (Traseallo)` : `Traseallo payment on ${g.target.number}`,
          invoices: applied > 0.004 ? [{ invoice_id: g.target.remoteId, amount_applied: applied }] : [],
        };
        const remote = await L.createPayment(integ, body);
        for (const row of g.rows) await setLink(integ, 'payment', row.id, { remoteId: remote ? String(remote) : null, number: label });
        await logEvent(integ, { kind: 'books_payment', number: g.target.number, message: `Sent a payment of ${g.amount.toFixed(2)} on ${g.target.number} to ${L.name}`,
          detail: { number: g.target.number, amount: g.amount, from_cod: fromCod, payout: r.payout_id || null } });
        counts.payments += 1;
      } catch (e) {
        for (const row of g.rows.slice(1)) await setLink(integ, 'payment', row.id, { number: label, state: 'failed', error: e.message });
        await fail('payment', r.id, 'payment on', g.target.number, e);
      }
    }
  }
  // 5. Cash: an account per driver and per hub (ZB2c, books-cash.js) once COD is saved again; before that the ZB2 journals.
  // COD as customer payments (ZB4): books-pay.js instead
  if (ps && budget > 0) {
    budget = await paySync(integ, cfg, tz, budget, counts, { setLink, linkOf, customerFor, dayIn, fail, targetOf });
  } else if (cfg.cod_on && cfg.cod_opening?.at && budget > 0) {
    budget = await cashSync(integ, cfg, tz, budget, counts, { setLink, linkOf, customerFor, dayIn, fail });
  } else if (cfg.cod_on && cfg.cod_payable_id && cfg.cod_cash_id && budget > 0) {
    // COD has its own start (cod_since, the day it was turned on, or the date chosen), else the invoices' start
    const codSince = /^\d{4}-\d{2}-\d{2}$/.test(String(cfg.cod_since || '')) ? dayStartSec(tz, cfg.cod_since) : since;
    budget = await codSync(integ, cfg, tz, codSince, budget, counts, fail);
  }
  // 5b. Delivered orders corrected in Traseallo (Nov 23 2026, lib/delivered-change.js): their driver changed or the delivery
  // undone, what was sent of their cash comes out again and the order goes again as it is now (books-fix.js)
  if (cfg.cod_on && cfg.cod_opening?.at && budget > 0) {
    budget = await fixSync(integ, cfg, tz, budget, counts, { setLink, linkOf, customerFor, dayIn, fail }, { payments: !!ps });
  }
  // 6. Shipper payouts undone in Traseallo (Nov 22 2026): what was sent for them comes out again (books-undo.js)
  if (budget > 0) {
    const codStart = !cfg.cod_on ? null : cfg.cod_opening?.at ? Number(cfg.cod_opening.at)
      : (/^\d{4}-\d{2}-\d{2}$/.test(String(cfg.cod_since || '')) ? dayStartSec(tz, cfg.cod_since) : since);
    budget = await undoSync(integ, cfg, tz, budget, counts, { setLink, dayIn, fail, targetOf }, { startTs: codStart });
  }
  return counts;
}

/* ── COD and merchant payouts (ZB2, ZB-D13) ───────────────────────────── */

const DAY_FROM = (tz, at) => dayIn(tz, at);

async function postJournal(integ, body) {
  const lines = body.line_items.filter((l) => round2(l.amount) > 0.004).map((l) => ({ ...l, amount: round2(l.amount) }));
  const dr = round2(lines.filter((l) => l.debit_or_credit === 'debit').reduce((a, l) => a + l.amount, 0));
  const cr = round2(lines.filter((l) => l.debit_or_credit === 'credit').reduce((a, l) => a + l.amount, 0));
  if (!lines.length || dr <= 0) return null;
  if (Math.abs(dr - cr) > 0.004) throw new StoreError('UNBALANCED', `The journal does not balance (debits ${dr.toFixed(2)}, credits ${cr.toFixed(2)})`);
  const L = ledgerOf(integ);
  const id = await L.postJournal(integ, { ...body, status: 'published', line_items: lines });
  if (!id) throw new StoreError('BAD_ANSWER', `${L.name} did not return the journal`);
  return { id: String(id), total: dr, lines };
}

async function arAccountOf(integ, cfg) {
  if (cfg.ar_account_id) return cfg.ar_account_id;
  const L = ledgerOf(integ);
  const ar = (await L.accounts(integ)).find((a) => a.type === 'accounts_receivable');
  if (!ar) throw new StoreError('SETUP', `${L.name} has no Accounts Receivable account`);
  return String(ar.id);
}

async function codSync(integ, cfg, tz, since, budget, counts, fail) {
  // a) Hand ins since the start (completed), and the ones voided after they were sent
  const ins = await query(
    `SELECT s.id, s.driver_id, s.amount, s.order_ids, s.status, s.settled_at, d.full_name AS driver_name,
            (SELECT ds.id FROM driver_settlements ds WHERE ds.tenant_id = s.tenant_id AND ds.cod_settlement_id = s.id LIMIT 1) AS closing_id,
            l.state AS link_state, l.remote_id
     FROM cod_settlements s
     LEFT JOIN drivers d ON d.id = s.driver_id
     LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'cod_in' AND l.local_id = CAST(s.id AS CHAR)
     LEFT JOIN books_links v ON v.integration_id = ? AND v.kind = 'cod_void' AND v.local_id = CAST(s.id AS CHAR)
     WHERE s.tenant_id = ? AND UNIX_TIMESTAMP(s.settled_at) >= ? AND s.amount > 0
       AND ((s.status = 'completed' AND (l.id IS NULL OR l.state = 'retry'))
         OR (s.status = 'voided' AND l.state = 'sent' AND (v.id IS NULL OR v.state = 'retry')))
     ORDER BY s.id LIMIT ?`, [integ.id, integ.id, integ.tenant_id, since, budget]).catch((e) => {
    if (e.code === 'ER_NO_SUCH_TABLE') return [];
    throw e;
  });
  for (const s of ins) {
    if (budget <= 0) break;
    budget -= 1;
    const orders = (jsonOf(s.order_ids, []) || []).length;
    const via = s.closing_id ? cfg.closings_account_id : cfg.cod_cash_id;
    const who = s.driver_name || `driver ${s.driver_id}`;
    const amount = round2(s.amount);
    if (s.status === 'voided') {
      try {
        const j = await postJournal(integ, { journal_date: DAY_FROM(tz, s.settled_at), reference_number: `COD-${s.id}-VOID`,
          notes: `Traseallo: COD hand in COD-${s.id} by ${who} voided (its driver closing was voided)`,
          line_items: [
            { account_id: cfg.cod_payable_id, debit_or_credit: 'debit', amount, description: `COD-${s.id} voided` },
            { account_id: via || cfg.cod_cash_id, debit_or_credit: 'credit', amount, description: `COD-${s.id} voided` },
          ] });
        await setLink(integ, 'cod_void', s.id, { remoteId: j?.id || null, number: `COD-${s.id}` });
        await logEvent(integ, { kind: 'books_cod_void', number: `COD-${s.id}`, message: `Reversed COD-${s.id} in ${ledgerOf(integ).name} (the hand in was voided)`, detail: { amount, driver: who } });
        counts.cod += 1;
      } catch (e) {
        await fail('cod_void', s.id, 'the reversal of', `COD-${s.id}`, e);
      }
      continue;
    }
    try {
      if (s.closing_id && !cfg.closings_account_id) throw new StoreError('SETUP', `Save the ${ledgerOf(integ).name} settings again to make the driver closings account`);
      const j = await postJournal(integ, { journal_date: DAY_FROM(tz, s.settled_at), reference_number: `COD-${s.id}`,
        notes: `Traseallo: COD handed in by ${who}${s.closing_id ? ` in driver closing ${s.closing_id}` : ''}, ${orders} order${orders === 1 ? '' : 's'}`,
        line_items: [
          { account_id: via, debit_or_credit: 'debit', amount, description: `COD handed in by ${who}` },
          { account_id: cfg.cod_payable_id, debit_or_credit: 'credit', amount, description: `COD owed to merchants (${orders} order${orders === 1 ? '' : 's'})` },
        ] });
      await setLink(integ, 'cod_in', s.id, { remoteId: j?.id || null, number: `COD-${s.id}` });
      await logEvent(integ, { kind: 'books_cod_in', number: `COD-${s.id}`, message: `Sent COD-${s.id}: ${amount.toFixed(2)} handed in by ${who}`,
        detail: { amount, driver: who, orders, closing: s.closing_id || null } });
      counts.cod += 1;
    } catch (e) {
      await fail('cod_in', s.id, 'COD hand in', `COD-${s.id}`, e);
    }
  }

  // b) Merchant payouts since the start
  if (budget > 0) {
    // A part payment (part) and an undone payout (never sent) since Nov 22 2026; the old shape until those columns exist
    const paySql = (v2) => `SELECT p.id, p.client_id, p.cod_total, p.fees_applied, p.refunds_applied, p.credits_applied, p.adjustments_applied, p.amount,
              p.method, p.reference, p.created_at, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS merchant, ${v2 ? 'p.part' : '0 AS part'},
              (SELECT COALESCE(SUM(-ma.amount), 0) FROM merchant_adjustments ma WHERE ma.tenant_id = p.tenant_id AND ma.payout_id = p.id AND ma.kind = 'balance_pay' AND ma.voided_at IS NULL) AS balance_paid
       FROM merchant_payouts p
       LEFT JOIN clients c ON c.id = p.client_id AND c.tenant_id = p.tenant_id
       LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'payout' AND l.local_id = CAST(p.id AS CHAR)
       WHERE p.tenant_id = ? AND UNIX_TIMESTAMP(p.created_at) >= ? AND (l.id IS NULL OR l.state = 'retry')${v2 ? ' AND p.voided_at IS NULL' : ''}
       ORDER BY p.id LIMIT ?`;
    const pays = await query(paySql(true), [integ.id, integ.tenant_id, since, budget]).catch((e) => {
      if (e.code === 'ER_NO_SUCH_TABLE') return [];
      if (e.code === 'ER_BAD_FIELD_ERROR') return query(paySql(false), [integ.id, integ.tenant_id, since, budget]);
      throw e;
    });
    for (const p of pays) {
      if (budget <= 0) break;
      budget -= 1;
      const ref = `MPAY-${p.id}`;
      const name = p.merchant || `merchant ${p.client_id}`;
      try {
        const cod = round2(p.cod_total); const fees = round2(p.fees_applied); const refunds = round2(p.refunds_applied);
        const credits = round2(p.credits_applied); const adj = round2(p.adjustments_applied); const paid = round2(p.amount);
        // Invoices paid from the balance this payout took: their payment sits in the clearing account, emptied here
        const bal = round2(p.balance_paid);
        // the COD, plus balances owed to the merchant (minus balances the merchant owed); a part payment: its amount (Nov 22 2026)
        const owed = Number(p.part) ? paid : round2(cod + adj + bal);
        const cash = String(p.method || '').toLowerCase() === 'cash';
        const lines = [
          { account_id: cfg.cod_payable_id, debit_or_credit: owed >= 0 ? 'debit' : 'credit', amount: Math.abs(owed), description: `COD paid out to ${name}` },
          { account_id: cash ? cfg.cod_cash_id : (cfg.payout_bank_id || cfg.cod_cash_id), debit_or_credit: 'credit', amount: paid, description: `Paid to ${name}${p.reference ? ` (${p.reference})` : ''}` },
          { account_id: cfg.clearing_account_id, debit_or_credit: 'credit', amount: fees, description: 'Delivery fees taken from the COD' },
          { account_id: cfg.clearing_account_id, debit_or_credit: 'credit', amount: bal, description: 'Invoices paid from the balance, taken from the COD' },
          { account_id: cfg.cod_cash_id, debit_or_credit: 'credit', amount: refunds, description: 'Refunds paid to customers in cash' },
        ];
        if (credits > 0.004) {
          lines.push({ account_id: await arAccountOf(integ, cfg), debit_or_credit: 'debit', amount: credits, customer_id: await customerFor(integ, p.client_id, cfg), description: 'Credit paid back to the merchant' });
        }
        const j = await postJournal(integ, { journal_date: DAY_FROM(tz, p.created_at), reference_number: ref,
          notes: `Traseallo: payout ${ref} to ${name}: COD ${cod.toFixed(2)}, fees ${fees.toFixed(2)}, paid ${paid.toFixed(2)}`, line_items: lines });
        // The lines are kept since Nov 22 2026, so an undone payout can be reversed (books-undo.js)
        await setLink(integ, 'payout', p.id, { remoteId: j?.id || null, number: ref, journal: j?.lines || null });
        await logEvent(integ, { kind: 'books_payout', number: ref, message: `Sent payout ${ref} to ${name}: COD ${cod.toFixed(2)}, fees ${fees.toFixed(2)}, paid ${paid.toFixed(2)}`,
          detail: { merchant: name, cod, fees, paid, refunds, credits, adjustments: adj } });
        counts.cod += 1;
      } catch (e) {
        await fail('payout', p.id, 'payout', ref, e);
      }
    }
  }
  return budget;
}

/** The numbers on the connection's page */
export async function booksNumbers(integ) {
  await ensureBooksSchema();
  const rows = await query(
    `SELECT kind, state, COUNT(*) AS n FROM books_links WHERE integration_id = ? GROUP BY kind, state`, [integ.id]);
  const out = { invoices: 0, credits: 0, payments: 0, customers: 0, cod: 0, payouts: 0, cash: 0, failed: 0 };
  for (const r of rows) {
    if (r.state === 'failed') out.failed += Number(r.n);
    else if (r.state === 'sent' || r.state === 'voided') {
      if (r.kind === 'invoice') out.invoices += Number(r.n);
      if (r.kind === 'credit') out.credits += Number(r.n);
      if (r.kind === 'payment' || r.kind === 'cod_pay') out.payments += Number(r.n);
      if (r.kind === 'contact') out.customers += Number(r.n);
      if (r.kind === 'cod_in') out.cod += Number(r.n);
      if (r.kind === 'payout') out.payouts += Number(r.n);
    }
  }
  // ZB2c: the journals of the driver and hub accounts (one COD at the door journal covers several orders)
  const [c] = await query(
    `SELECT COUNT(DISTINCT remote_id) AS n FROM books_links WHERE integration_id = ? AND state IN ('sent', 'voided') AND remote_id <> 'none'
       AND kind IN ('cash_start', 'cod_door', 'cod_door_was', 'cod_fix', 'hub', 'closing', 'advance', 'fee', 'expense', 'hub_void', 'closing_void', 'advance_void', 'expense_void')`, [integ.id]);
  out.cash = Number(c?.n) || 0;
  // Order invoices that wait for their weekly or monthly invoice (after the switch to period invoices each order's invoice is
  // a line of one, and only that one goes to Zoho Books, when it is issued): said on the page, so nobody looks for them
  out.waiting_lines = 0;
  try {
    const cfg = cfgOf(integ);
    const switchDay = await switchDayOf(integ.tenant_id);
    if (cfg.org_id && switchDay && cfg.invoice_mode !== 'order') {
      const tz = await tzOf(integ.tenant_id);
      const [w] = await query(
        `SELECT COUNT(*) AS n FROM invoices i LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
         WHERE i.tenant_id = ? AND i.client_id IS NOT NULL AND COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge')
           AND i.period_invoice_id IS NULL AND i.status NOT IN ('draft', 'void', 'cancelled')
           AND UNIX_TIMESTAMP(COALESCE(i.issued_at, i.created_at)) >= ? AND UNIX_TIMESTAMP(${LINE_TS}) >= ?`,
        [integ.tenant_id, sinceOf(integ, cfg, tz), dayStartSec(tz, switchDay)]);
      out.waiting_lines = Number(w?.n) || 0;
    }
  } catch (e) {
    console.error('[ZohoBooks] waiting lines:', e.message);
  }
  return out;
}

/**
 * Dry run (QB1, docs/quickbooks-2026-11/PLAN.md QB-D15): what goes at once from a start date, counted in Traseallo only (no call
 * to the app). The run's rules, simplified: invoices issued since that day and not sent yet (weekly or monthly invoices, or each
 * order's invoice in 'order' mode, and fee invoices from before the switch day); payments and credit notes not sent yet on those
 * invoices or on invoices already sent. → { since, invoices, payments, credits }
 */
export async function dryRun(integ, cfg, sinceDay) {
  await ensureBooksSchema();
  const tz = await tzOf(integ.tenant_id);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(sinceDay || '')) ? String(sinceDay) : null;
  const since = day ? dayStartSec(tz, day) : sinceOf(integ, cfg, tz);
  const om = cfg.invoice_mode === 'order' ? 1 : 0;
  const switchDay = await switchDayOf(integ.tenant_id);
  const sw = om || !switchDay ? null : dayStartSec(tz, switchDay);
  const open = "(l.id IS NULL OR l.state IN ('failed', 'retry'))";
  // The invoice i (a line) is in the app already, or would go: in its weekly or monthly invoice, or alone
  const goes = `(EXISTS (SELECT 1 FROM books_links li WHERE li.integration_id = ? AND li.kind = 'invoice' AND li.state = 'sent'
                         AND li.local_id IN (CONCAT('i', i.id), CONCAT('p', i.period_invoice_id)))
      OR (? = 0 AND pi.id IS NOT NULL AND UNIX_TIMESTAMP(pi.issued_at) >= ?)
      OR ((? = 1 OR i.period_invoice_id IS NULL) AND i.client_id IS NOT NULL AND COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge')
          AND i.status NOT IN ('draft', 'void', 'cancelled') AND UNIX_TIMESTAMP(COALESCE(i.issued_at, i.created_at)) >= ?
          AND (? IS NULL OR UNIX_TIMESTAMP(${LINE_TS}) < ?)))`;
  const goesArgs = [integ.id, om, since, om, since, sw, sw];
  const joins = `LEFT JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
     LEFT JOIN period_invoices pi ON pi.id = i.period_invoice_id AND pi.tenant_id = i.tenant_id`;
  const n = (rows) => Number(rows?.[0]?.n) || 0;
  const periods = om ? 0 : n(await query(
    `SELECT COUNT(*) AS n FROM period_invoices pi LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'invoice' AND l.local_id = CONCAT('p', pi.id)
     WHERE pi.tenant_id = ? AND UNIX_TIMESTAMP(pi.issued_at) >= ? AND ${open}`, [integ.id, integ.tenant_id, since]));
  const singles = n(await query(
    `SELECT COUNT(*) AS n FROM invoices i ${joins}
     LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'invoice' AND l.local_id = CONCAT('i', i.id)
     WHERE i.tenant_id = ? AND i.client_id IS NOT NULL AND COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge')
       AND i.status NOT IN ('draft', 'void', 'cancelled') AND UNIX_TIMESTAMP(COALESCE(i.issued_at, i.created_at)) >= ?
       AND (? = 1 OR i.period_invoice_id IS NULL) AND (? IS NULL OR UNIX_TIMESTAMP(${LINE_TS}) < ?) AND ${open}`,
    [integ.id, integ.tenant_id, since, om, sw, sw]));
  const payments = n(await query(
    `SELECT COUNT(DISTINCT p.id) AS n FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id ${joins}
     LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'payment' AND l.local_id = CAST(p.id AS CHAR)
     WHERE p.tenant_id = ? AND p.amount > 0 AND COALESCE(p.source, '') <> 'credit_payout' AND ${open} AND ${goes}`,
    [integ.id, integ.tenant_id, ...goesArgs]));
  const credits = n(await query(
    `SELECT COUNT(DISTINCT cn.id) AS n FROM invoices cn JOIN invoices i ON i.id = cn.original_invoice_id AND i.tenant_id = cn.tenant_id ${joins}
     LEFT JOIN books_links l ON l.integration_id = ? AND l.kind = 'credit' AND l.local_id = CAST(cn.id AS CHAR)
     WHERE cn.tenant_id = ? AND cn.invoice_type = 'credit_note' AND cn.status NOT IN ('void', 'cancelled') AND ${open} AND ${goes}`,
    [integ.id, integ.tenant_id, ...goesArgs]));
  return { since: day || cfg.since || null, invoices: periods + singles, payments, credits };
}

/** Retry from the activity: the record is marked to go again on the next run */
export async function booksRetry(integ, retry) {
  await ensureBooksSchema();
  if (!retry?.kind || !retry.local_id) return { ok: false, code: 'NOTHING_TO_RETRY' };
  const [l] = await query('SELECT * FROM books_links WHERE integration_id = ? AND kind = ? AND local_id = ?', [integ.id, retry.kind, String(retry.local_id)]);
  if (!l || l.state !== 'failed') return { ok: false, code: 'NOTHING_TO_RETRY', message: 'This was sent already, or is waiting to go' };
  // A payment's rows that failed with it go again together
  if (retry.kind === 'payment') await execute("UPDATE books_links SET state = 'retry' WHERE integration_id = ? AND kind = 'payment' AND state = 'failed' AND number <=> ?", [integ.id, l.number]);
  await execute("UPDATE books_links SET state = 'retry' WHERE id = ?", [l.id]);
  return { ok: true };
}

export { money };
