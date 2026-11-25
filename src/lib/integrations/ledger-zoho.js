/**
 * integrations/ledger-zoho.js: the Zoho Books side of the accounting interface (lib/integrations/ledger.js, release QB1,
 * docs/quickbooks-2026-11/PLAN.md QB-D1). Each method is a call books-sync.js and books-cash.js made themselves before QB1, with
 * the same path, query and body, in the same order (checked call by call against docs/zoho-books-2026-11/mock-zoho.mjs).
 *
 * The documents are Traseallo's accounting documents as the shared engine builds them (Zoho Books' own shapes, kept as they were):
 *   invoice  {customer_id, invoice_number, reference_number, date, due_date, is_inclusive_tax, notes?, line_items[{item_id,
 *            description, rate, quantity, tax_id?}]}
 *   credit   {customer_id, creditnote_number, date, reference_number, reason_for_credit_debit_note?, is_inclusive_tax, line_items}
 *   payment  {customer_id, payment_mode, amount, date, reference_number, account_id, description, invoices[{invoice_id, amount_applied}]}
 *   journal  {journal_date, reference_number, notes, status, line_items[{account_id, debit_or_credit, amount, description, customer_id?}]}
 *   expense  {account_id, paid_through_account_id, date, amount, reference_number, description, place_of_supply?}
 * Account types are Zoho's names (cash, bank, other_current_asset, other_current_liability, expense, other_income, equity, …).
 */
import { StoreError } from './http.js';
import { books, booksEnabledFor } from './zoho-books.js';

export const zohoSide = {
  provider: 'zoho_books',
  name: 'Zoho Books',
  enabledFor: booksEnabledFor,
  /** Zoho takes any account name */
  accountName: (name) => name,

  /** Once an hour and on Check now: the organization is still open to the Zoho user (one call) */
  async checkOrg(integ, cfg) {
    const d = await books(integ, 'GET', '/organizations', { orgId: null });
    if (!(d.organizations || []).some((o) => String(o.organization_id) === String(cfg.org_id))) {
      throw new StoreError('SETUP', `The Zoho Books organization ${cfg.org_name || cfg.org_id} is not open to this Zoho user any more. Connect again or choose another organization`);
    }
  },

  async accounts(integ) {
    const d = await books(integ, 'GET', '/chartofaccounts', { query: { filter_by: 'AccountType.Active' } });
    return (d.chartofaccounts || []).map((a) => ({ id: String(a.account_id), name: a.account_name, type: a.account_type }));
  },
  async createAccount(integ, name, type) {
    const d = await books(integ, 'POST', '/chartofaccounts', { body: { account_name: name, account_type: type } });
    return String(d.chart_of_account?.account_id || d.chartofaccount?.account_id || '');
  },

  /** By email first, then by the exact name */
  async findCustomer(integ, { email, name }) {
    let id = null;
    if (email) {
      const d = await books(integ, 'GET', '/contacts', { query: { email, contact_type: 'customer' } });
      id = d.contacts?.[0]?.contact_id || null;
    }
    if (!id) {
      const d = await books(integ, 'GET', '/contacts', { query: { contact_name: name, contact_type: 'customer' } });
      id = (d.contacts || []).find((x) => String(x.contact_name).toLowerCase() === name.toLowerCase())?.contact_id || null;
    }
    return id;
  },
  /** c: the merchant row; place: its emirate code (UAE organizations) */
  async createCustomer(integ, { c, name, place, cfg }) {
    const uae = cfg.uae;
    const body = {
      contact_name: name, company_name: c.company_name || undefined, contact_type: 'customer', customer_sub_type: 'business',
      ...(uae ? { tax_treatment: 'vat_not_registered', ...(place ? { country_code: place } : {}) } : {}),
      billing_address: { address: [c.address_line1, c.area].filter(Boolean).join(', ').slice(0, 250) || undefined, city: c.city || undefined, phone: c.phone || undefined },
      contact_persons: c.email || c.phone ? [{ first_name: String(c.full_name || name).slice(0, 100), email: c.email || undefined, phone: c.phone || undefined, is_primary_contact: true }] : undefined,
      notes: 'Traseallo merchant',
    };
    const d = await books(integ, 'POST', '/contacts', { body });
    return d.contact?.contact_id || null;
  },
  /** A UAE organization's "Please add Place of supply in contact": the contact gets its emirate */
  async setCustomerPlace(integ, customerId, name, place) {
    const cur = await books(integ, 'GET', `/contacts/${customerId}`);
    await books(integ, 'PUT', `/contacts/${customerId}`, { body: { contact_name: cur.contact?.contact_name || name, country_code: place } });
  },

  /** {invoice_id, total, balance, customer_id, …} */
  async getInvoice(integ, id) {
    const d = await books(integ, 'GET', `/invoices/${id}`);
    return d.invoice || null;
  },
  /** [{invoice_id, invoice_number, customer_id, customer_name}] */
  async findInvoices(integ, number) {
    const d = await books(integ, 'GET', '/invoices', { query: { invoice_number: number } });
    return d.invoices || [];
  },
  async createInvoice(integ, body) {
    const d = await books(integ, 'POST', '/invoices', { query: { ignore_auto_number_generation: 'true' }, body });
    const id = d.invoice?.invoice_id;
    if (!id) throw new StoreError('BAD_ANSWER', 'Zoho Books did not return the invoice');
    await books(integ, 'POST', `/invoices/${id}/status/sent`).catch(() => {});
    return String(id);
  },
  async updateInvoice(integ, id, body) {
    await books(integ, 'PUT', `/invoices/${id}`, { query: { ignore_auto_number_generation: 'true' }, body });
  },
  async voidInvoice(integ, id) {
    await books(integ, 'POST', `/invoices/${id}/status/void`);
  },

  async createCredit(integ, body, invoiceId) {
    const d = await books(integ, 'POST', '/creditnotes', { query: { ignore_auto_number_generation: 'true', invoice_id: invoiceId }, body });
    return d.creditnote?.creditnote_id || null;
  },
  async applyCredit(integ, { creditId, invoiceId, amount }) {
    await books(integ, 'POST', `/creditnotes/${creditId}/invoices`, { body: { invoices: [{ invoice_id: invoiceId, amount_applied: amount }] } });
  },

  async createPayment(integ, body) {
    const d = await books(integ, 'POST', '/customerpayments', { body });
    return d.payment?.payment_id || d.customerpayment?.payment_id || null;
  },
  async postJournal(integ, body) {
    const d = await books(integ, 'POST', '/journals', { body });
    return d.journal?.journal_id || null;
  },

  /* COD as customer payments (ZB4, docs/zoho-books-2026-11/zb4/PLAN.md): the shipper's COD is a customer payment, a payout
     refunds what is left of it, cash moves between accounts are transfers (the way Velora's own books record them) */
  /** {payment_id, customer_id, payment_mode, amount, unused_amount, date, account_id, reference_number, description, invoices[{invoice_id, amount_applied}]} */
  async getPayment(integ, id) {
    const d = await books(integ, 'GET', `/customerpayments/${id}`);
    return d.payment || null;
  },
  /** The payment applied to these invoices (the whole list: Zoho replaces it) */
  async applyPayment(integ, id, pay, invoices) {
    await books(integ, 'PUT', `/customerpayments/${id}`, { body: {
      customer_id: pay.customer_id, payment_mode: pay.payment_mode, amount: pay.amount, date: pay.date, account_id: pay.account_id,
      reference_number: pay.reference_number || undefined, description: pay.description || undefined,
      invoices: invoices.map((x) => ({ invoice_id: x.invoice_id, amount_applied: x.amount_applied })),
    } });
  },
  /** Part of a payment's unused amount paid back to the customer: {date, amount, from_account_id, refund_mode, reference_number, description} */
  async refundPayment(integ, id, body) {
    const d = await books(integ, 'POST', `/customerpayments/${id}/refunds`, { body });
    return d.payment_refund?.payment_refund_id || d.payment_refunds?.[0]?.payment_refund_id || null;
  },
  /** A credit note's balance paid back to the customer: the same body as refundPayment */
  async refundCredit(integ, id, body) {
    const d = await books(integ, 'POST', `/creditnotes/${id}/refunds`, { body });
    return d.creditnote_refund?.creditnote_refund_id || d.creditnote_refunds?.[0]?.creditnote_refund_id || null;
  },
  /* A payout undone in Traseallo (Nov 22 2026, books-undo.js): what it sent comes out again */
  async deletePayment(integ, id) {
    await books(integ, 'DELETE', `/customerpayments/${id}`);
  },
  async deleteRefund(integ, paymentId, refundId) {
    await books(integ, 'DELETE', `/customerpayments/${paymentId}/refunds/${refundId}`);
  },
  async deleteCreditRefund(integ, creditId, refundId) {
    await books(integ, 'DELETE', `/creditnotes/${creditId}/refunds/${refundId}`);
  },
  /** Cash moved from one cash or bank account to another: {from_account_id, to_account_id, amount, date, reference_number, description} */
  async transfer(integ, body) {
    if (!(Math.round((Number(body.amount) || 0) * 100) > 0)) return null; // nothing moved: nothing to send
    // A connection approved before ZB4 has no banking permission: Zoho answers 401 even with a fresh token. Only this move
    // waits (SCOPE, with Retry) until the company connects again; the rest goes on
    const d = await books(integ, 'POST', '/banktransactions', { body: { ...body, transaction_type: 'transfer_fund' } }).catch((e) => {
      if (e instanceof StoreError && e.code === 'AUTH') {
        throw new StoreError('SCOPE', 'To send cash moves as transfers, Zoho Books needs one more permission. Press Connect again on this page, approve, then Retry');
      }
      throw e;
    });
    const t = d.banktransaction || d.bank_transaction || d.transaction || {};
    return t.transaction_id || null;
  },
  async postExpense(integ, body) {
    // A connection made before ZB2g has no permission for expenses: Zoho answers 401 even with a fresh token. Only this
    // expense waits (SCOPE, with Retry); the connection itself works, so nothing else stops
    const d = await books(integ, 'POST', '/expenses', { body }).catch((e) => {
      if (e instanceof StoreError && e.code === 'AUTH') {
        throw new StoreError('SCOPE', 'To send driver expenses, Zoho Books needs one more permission. Press Connect again on this page, approve, then Retry');
      }
      throw e;
    });
    return d.expense?.expense_id || null;
  },
};
