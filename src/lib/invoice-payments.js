/**
 * invoice-payments.js — every payment on a merchant's invoice, dated (invoice_payments), and the
 * days invoices were issued and voided (invoices.issued_at / voided_at). The merchant statement
 * (lib/merchant-statement.js) is built from them.
 *
 * Sources:
 *   payment        the merchant paid (Invoices › Record payment; a part paid before this table)
 *   status         Mark paid: the rest of the invoice
 *   payout         a merchant payout netted it from the COD (lib/merchant-payouts.js)
 *   credit_payout  a payout paid back credit on an overpaid or credited invoice (negative)
 *   balance        paid from the merchant's balance (lib/balance-pay.js, Velora Nov 19 2026): the next payout takes it
 * invoices.amount_paid stays the running total the rest of the app reads; a legacy "paid" invoice
 * marked paid without an amount keeps its amount_paid, its rows say what was paid.
 */
import pool, { query, execute } from './database.js';
import { runOnce } from './order-lifecycle.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const BACKFILL = '2026-11-02-invoice-payments';
export const SOURCES = ['payment', 'status', 'payout', 'credit_payout', 'balance'];
/** Delivery fee invoices and failed delivery charges (credit notes and others are not fees) */
export const FEE_TYPES = "COALESCE(i.invoice_type, 'invoice') IN ('invoice', 'failed_charge')";

let schemaReady = null;
export function ensureInvoiceLedgerSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await execute(`
        CREATE TABLE IF NOT EXISTS invoice_payments (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id   INT NOT NULL,
          invoice_id  INT NOT NULL,
          source      VARCHAR(20) NOT NULL DEFAULT 'payment',
          amount      DECIMAL(12,2) NOT NULL,
          method      VARCHAR(50) NULL,
          reference   VARCHAR(100) NULL,
          notes       VARCHAR(500) NULL,
          payout_id   INT NULL,
          paid_at     DATETIME NOT NULL,
          created_by  INT NULL,
          created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_ip_invoice (tenant_id, invoice_id),
          INDEX idx_ip_paid (tenant_id, paid_at),
          INDEX idx_ip_payout (tenant_id, payout_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      const cols = new Set((await query(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices'"
      )).map(c => c.COLUMN_NAME));
      if (!cols.has('issued_at')) await execute('ALTER TABLE invoices ADD COLUMN issued_at DATETIME NULL');
      if (!cols.has('voided_at')) await execute('ALTER TABLE invoices ADD COLUMN voided_at DATETIME NULL');
      // Credit notes are looked up by the invoice they credit (statements, payouts, the fill below)
      if (!(await query("SHOW INDEX FROM invoices WHERE Column_name = 'original_invoice_id'")).length) {
        await execute('ALTER TABLE invoices ADD INDEX idx_inv_original (tenant_id, original_invoice_id)');
      }
      await runOnce(BACKFILL, backfillInvoicePayments);
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

const parseJson = (v) => {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
};

/**
 * Once: the payments made before this table, so each invoice's rows add up to what it shows paid.
 * Per invoice, in order: the payments in the audit log (Record payment), then the payout that netted
 * it, then the rest (dated when it was paid). A "paid" invoice marked paid without an amount counts
 * the rest of it (after credit notes) as paid then. Only fills what rows don't cover yet, in one
 * transaction (a retry after a failure starts clean).
 */
export async function backfillInvoicePayments() {
  const invoices = await query(
    `SELECT i.id, i.tenant_id, i.total_amount, COALESCE(i.amount_paid, 0) AS amount_paid, i.status, i.payment_method,
            i.paid_at, i.updated_at, i.created_at,
            (SELECT COALESCE(SUM(-cn.total_amount), 0) FROM invoices cn
             WHERE cn.tenant_id = i.tenant_id AND cn.original_invoice_id = i.id AND cn.invoice_type = 'credit_note') AS credited,
            (SELECT COALESCE(SUM(p.amount), 0) FROM invoice_payments p WHERE p.tenant_id = i.tenant_id AND p.invoice_id = i.id) AS rows_paid
     FROM invoices i
     WHERE ${FEE_TYPES} AND (COALESCE(i.amount_paid, 0) > 0 OR i.status = 'paid')`
  );
  if (!invoices.length) return;
  const ids = invoices.map(i => i.id);
  const audit = await query(
    `SELECT entity_id, user_id, new_value, created_at FROM audit_logs
     WHERE action = 'invoice.payment_recorded' AND entity_type = 'invoice' AND entity_id IN (?)
     ORDER BY created_at, id`,
    [ids]
  ).catch(() => []);
  const auditByInvoice = new Map();
  for (const a of audit) {
    const v = parseJson(a.new_value) || {};
    if (!auditByInvoice.has(a.entity_id)) auditByInvoice.set(a.entity_id, []);
    auditByInvoice.get(a.entity_id).push({ amount: round2(v.amount), method: v.payment_method || null, reference: v.reference || null, at: a.created_at, user: a.user_id });
  }
  const payouts = await query('SELECT id, tenant_id, invoice_ids, created_at FROM merchant_payouts ORDER BY created_at, id').catch(() => []);
  const payoutByInvoice = new Map(); // the last payout that netted it
  for (const p of payouts) for (const id of (parseJson(p.invoice_ids) || [])) payoutByInvoice.set(`${p.tenant_id}:${id}`, p);

  const rows = [];
  for (const inv of invoices) {
    const total = round2(inv.total_amount);
    const paid = round2(inv.amount_paid);
    const target = round2(Math.max(0, inv.status === 'paid' ? Math.max(paid, total - round2(inv.credited)) : paid));
    let left = round2(target - round2(inv.rows_paid));
    if (left <= 0) continue;
    const add = (source, amount, extra) => {
      const a = round2(Math.min(amount, left));
      if (a <= 0) return;
      rows.push([inv.tenant_id, inv.id, source, a, extra.method || null, extra.reference ? String(extra.reference).slice(0, 100) : null,
        extra.notes || null, extra.payout || null, extra.at || inv.paid_at || inv.updated_at || inv.created_at, extra.user || null]);
      left = round2(left - a);
    };
    // What amount_paid records: the payments in the audit log first, then the payout that netted it
    let recorded = round2(Math.min(paid, left));
    for (const a of auditByInvoice.get(inv.id) || []) {
      if (recorded <= 0) break;
      const before = left;
      add('payment', Math.min(a.amount, recorded), { method: a.method, reference: a.reference, at: a.at, user: a.user });
      recorded = round2(recorded - (before - left));
    }
    if (recorded > 0) {
      const payout = inv.payment_method === 'cod_netting' ? payoutByInvoice.get(`${inv.tenant_id}:${inv.id}`) : null;
      if (payout) add('payout', recorded, { payout: payout.id, at: payout.created_at, method: 'cod_netting' });
      else add('payment', recorded, { method: inv.payment_method, notes: 'Recorded before payments were dated' });
    }
    // A "paid" invoice: the rest of it was paid when it was marked paid
    if (left > 0) add('status', left, { method: inv.payment_method, notes: 'Marked paid' });
  }
  if (!rows.length) return;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (let i = 0; i < rows.length; i += 500) {
      await conn.query(
        `INSERT INTO invoice_payments (tenant_id, invoice_id, source, amount, method, reference, notes, payout_id, paid_at, created_by) VALUES ?`,
        [rows.slice(i, i + 500)]
      );
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  console.log(`[InvoicePayments] ${rows.length} payment(s) from before payments were dated, on ${new Set(rows.map(r => r[1])).size} invoice(s)`);
}

/**
 * One payment row. `db` is a pool connection inside a transaction, or omitted (its own statement).
 * paidAt: a Date or 'YYYY-MM-DD HH:MM:SS' (default now).
 */
export async function addInvoicePayment(db, { tenantId, invoiceId, source = 'payment', amount, method = null, reference = null, notes = null, payoutId = null, userId = null, paidAt = null }) {
  if (!SOURCES.includes(source)) throw new Error(`Unknown payment source ${source}`);
  const sql = `INSERT INTO invoice_payments (tenant_id, invoice_id, source, amount, method, reference, notes, payout_id, paid_at, created_by)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW()), ?)`;
  const params = [tenantId, invoiceId, source, round2(amount), method ? String(method).slice(0, 50) : null,
    reference ? String(reference).slice(0, 100) : null, notes ? String(notes).slice(0, 500) : null, payoutId, paidAt, userId];
  if (db) return db.query(sql, params);
  return execute(sql, params);
}

/** For each invoice id: { paid (all rows), credited (credit notes against it, positive) } */
export async function invoiceMoney(tenantId, invoiceIds) {
  const out = new Map(invoiceIds.map(id => [Number(id), { paid: 0, credited: 0 }]));
  if (!invoiceIds.length) return out;
  const [paid, credited] = await Promise.all([
    query('SELECT invoice_id, COALESCE(SUM(amount), 0) AS paid FROM invoice_payments WHERE tenant_id = ? AND invoice_id IN (?) GROUP BY invoice_id', [tenantId, invoiceIds]),
    query(`SELECT original_invoice_id AS id, COALESCE(SUM(-total_amount), 0) AS credited FROM invoices
           WHERE tenant_id = ? AND invoice_type = 'credit_note' AND original_invoice_id IN (?) AND status NOT IN ('void', 'cancelled')
           GROUP BY original_invoice_id`, [tenantId, invoiceIds]),
  ]);
  for (const p of paid) out.get(Number(p.invoice_id)).paid = round2(p.paid);
  for (const c of credited) if (out.has(Number(c.id))) out.get(Number(c.id)).credited = round2(c.credited);
  return out;
}

/** The next free credit note number for an invoice: CN-INV-0001, then CN-INV-0001-2, -3… */
export async function nextCreditNoteNumber(tenantId, invoiceNumber) {
  const base = `CN-${invoiceNumber}`;
  const taken = new Set((await query(
    'SELECT invoice_number FROM invoices WHERE tenant_id = ? AND (invoice_number = ? OR invoice_number LIKE ?)',
    [tenantId, base, `${base}-%`]
  )).map(r => r.invoice_number));
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${Date.now()}`;
}

/** How much more can be credited on an invoice (its total less the credit notes already on it) */
export async function creditRoom(tenantId, invoice) {
  const [row] = await query(
    `SELECT COALESCE(SUM(-total_amount), 0) AS credited FROM invoices
     WHERE tenant_id = ? AND original_invoice_id = ? AND invoice_type = 'credit_note' AND status NOT IN ('void', 'cancelled')`,
    [tenantId, invoice.id]
  );
  return round2(Math.max(0, round2(invoice.total_amount) - round2(row?.credited)));
}

/* ════════ A credit note from a merchant case (release 1.8f-f, R17; CONTRACT 1.2) ════════ */
export class CreditNoteError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

/**
 * A credit note on a fee invoice, the same row POST /invoices/:id/credit-note writes (routes/invoices.js), on the caller's
 * connection inside its open transaction: it never begins, commits, rolls back or releases, and writes no audit row (the
 * caller writes invoice.credit_note after its commit, C7). The invoice row is locked first, so two credits from here
 * can't both take the last of it: the room is read on the same connection (its own uncommitted credit notes) and on the
 * pool (credit notes committed after the caller's first plain read), and the smaller one counts. No shared lock on the
 * credit notes: it would hold index gaps other invoices' credit notes insert into.
 * Errors (CreditNoteError): 404 INVOICE_NOT_FOUND, 409 NOT_A_FEE_INVOICE, 409 NOT_ISSUED, 400 BAD_AMOUNT, 409 OVER_ROOM { room }.
 * -> { id, invoice_number, amount, original: { id, invoice_number, client_id, order_id, total, room_before, room_after } }
 */
export async function addCreditNote(conn, { tenantId, invoiceId, amount, reason, userId = null }) {
  if (!conn) throw new Error('addCreditNote runs on the caller’s connection');
  const [[original]] = await conn.query('SELECT * FROM invoices WHERE id = ? AND tenant_id = ? FOR UPDATE', [invoiceId, tenantId]);
  if (!original) throw new CreditNoteError(404, 'INVOICE_NOT_FOUND', 'Invoice not found');
  if (original.invoice_type === 'credit_note') throw new CreditNoteError(409, 'NOT_A_FEE_INVOICE', 'Cannot create credit note from another credit note');
  if (['draft', 'void', 'cancelled'].includes(original.status)) throw new CreditNoteError(409, 'NOT_ISSUED', 'Only an issued invoice can be credited');

  // The room: its total less the credit notes already on it (the creditRoom rule)
  const [[row]] = await conn.query(
    `SELECT COALESCE(SUM(-total_amount), 0) AS credited FROM invoices
     WHERE tenant_id = ? AND original_invoice_id = ? AND invoice_type = 'credit_note' AND status NOT IN ('void', 'cancelled')`,
    [tenantId, original.id]
  );
  const total = round2(original.total_amount);
  const room = round2(Math.min(Math.max(0, total - round2(row?.credited)), await creditRoom(tenantId, original)));
  const n = typeof amount === 'number' ? amount : Number(amount);
  const creditAmount = Number.isFinite(n) ? round2(n) : NaN;
  if (!Number.isFinite(creditAmount) || creditAmount <= 0) throw new CreditNoteError(400, 'BAD_AMOUNT', 'Enter an amount more than 0');
  if (creditAmount > room + 0.004) throw new CreditNoteError(409, 'OVER_ROOM', `At most ${room.toFixed(2)} can still be credited on ${original.invoice_number}`, { room });

  const invoiceNumber = await nextCreditNoteNumber(tenantId, original.invoice_number);
  const [ins] = await conn.query(
    `INSERT INTO invoices (tenant_id, order_id, invoice_number, client_id,
      subtotal, discount_amount, tax_rate, tax_amount, total_amount,
      currency, status, payment_method, notes, created_by, invoice_type, original_invoice_id)
     VALUES (?,?,?,?, ?,?,?,?,?, ?,?,?,?,?,?,?)`,
    [tenantId, original.order_id, invoiceNumber, original.client_id,
      -creditAmount, 0, original.tax_rate, -(creditAmount * (original.tax_rate / 100) / (1 + original.tax_rate / 100)),
      -creditAmount, original.currency, 'paid', original.payment_method,
      reason || `Credit note for ${original.invoice_number}`, userId, 'credit_note', original.id]
  );
  return {
    id: ins.insertId, invoice_number: invoiceNumber, amount: creditAmount,
    original: { id: original.id, invoice_number: original.invoice_number, client_id: original.client_id ?? null, order_id: original.order_id ?? null,
      total, room_before: room, room_after: round2(Math.max(0, room - creditAmount)) },
  };
}
