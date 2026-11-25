/**
 * integrations/ledger-qbo.js: the QuickBooks Online side of the accounting interface (lib/integrations/ledger.js, release QB1,
 * docs/quickbooks-2026-11/PLAN.md QB-D5 to QB-D11, SPEC.md). It takes the shared engine's documents (ledger-zoho.js lists their
 * shapes) and makes QuickBooks' own: Customer, Invoice, Payment, CreditMemo (applied through a zero payment), JournalEntry,
 * Purchase, Account, Item.
 *
 * The connection's settings (store_integrations.config) it reads: us (a US company: QuickBooks works out sales tax itself),
 * no_tax (a company without VAT or GST), tax_std / tax_std_pct / tax_zero (the tax codes chosen at setup).
 */
import crypto from 'node:crypto';
import { StoreError } from './http.js';
import { jsonOf } from './schema.js';
import { qbEnabledFor, qboQuery, qboRead, qboWrite, companyInfo, esc } from './quickbooks.js';

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const cfgOf = (integ) => jsonOf(integ.config, {}) || {};

/** QuickBooks names can't hold a colon (it separates sub accounts and sub customers) or a double quote */
const qbName = (name, max = 100) => String(name || '').replace(/[:"\t\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Journal and expense numbers: 21 characters at most; a longer reference keeps its start and a short hash (unique) */
export function shortRef(ref) {
  const s = String(ref || '').trim();
  if (s.length <= 21) return s;
  return `${s.slice(0, 15)}-${crypto.createHash('sha1').update(s).digest('hex').slice(0, 5)}`;
}

/* ── Accounts: QuickBooks' types ↔ the engine's (Zoho's) names ───────── */

const TYPE_OF = {
  Bank: 'bank', 'Other Current Asset': 'other_current_asset', 'Fixed Asset': 'fixed_asset', 'Other Asset': 'other_asset',
  'Accounts Receivable': 'accounts_receivable', Equity: 'equity', Expense: 'expense', 'Other Expense': 'other_expense',
  'Cost of Goods Sold': 'cost_of_goods_sold', 'Accounts Payable': 'accounts_payable', 'Credit Card': 'credit_card',
  'Long Term Liability': 'long_term_liability', 'Other Current Liability': 'other_current_liability', Income: 'income', 'Other Income': 'other_income',
};
/** A QuickBooks account as the engine sees it; a bank account of the Cash on hand kind is 'cash' */
export const neutralAccount = (a) => ({
  id: String(a.Id), name: a.FullyQualifiedName || a.Name,
  type: a.AccountType === 'Bank' && a.AccountSubType === 'CashOnHand' ? 'cash' : (TYPE_OF[a.AccountType] || String(a.AccountType || '').toLowerCase().replace(/\s+/g, '_')),
  sub: a.AccountSubType || null,
});
const MAKE = {
  cash: ['Bank', 'CashOnHand'], bank: ['Bank', 'Checking'],
  other_current_asset: ['Other Current Asset', 'OtherCurrentAssets'], other_current_liability: ['Other Current Liability', 'OtherCurrentLiabilities'],
  expense: ['Expense', 'OtherMiscellaneousServiceCost'], other_expense: ['Other Expense', 'OtherMiscellaneousExpense'],
  other_income: ['Other Income', 'OtherMiscellaneousIncome'], income: ['Income', 'ServiceFeeIncome'], equity: ['Equity', 'OpeningBalanceEquity'],
};

/* ── Documents ───────────────────────────────────────────────────────── */

/** The tax code of a line: the one the engine chose, else the code for no VAT; US companies: TAX or NON */
function taxRef(cfg, taxId) {
  if (cfg.no_tax) return {};
  const v = taxId || cfg.tax_zero || (cfg.us ? 'NON' : null);
  return v ? { TaxCodeRef: { value: String(v) } } : {};
}
const globalTax = (cfg, inclusive) => (cfg.us ? {} : { GlobalTaxCalculation: cfg.no_tax ? 'NotApplicable' : (inclusive ? 'TaxInclusive' : 'TaxExcluded') });

/** The percent of a tax code the engine used (to take an amount with VAT back to the amount before it) */
const pctOf = (cfg, taxId) => (taxId && String(taxId) === String(cfg.tax_std) ? Number(cfg.tax_std_pct) || 0 : 0);

function salesLines(cfg, lines, { inclusive = false } = {}) {
  return (lines || []).map((l) => {
    const qty = Number(l.quantity) || 1;
    // QuickBooks takes amounts before tax here (TaxExcluded): an amount with VAT (a credit note) is taken back to it
    const rate = inclusive ? round2(round2(l.rate) / (1 + pctOf(cfg, l.tax_id) / 100)) : round2(l.rate);
    return {
      DetailType: 'SalesItemLineDetail', Amount: round2(rate * qty), Description: String(l.description || '').slice(0, 4000),
      SalesItemLineDetail: { ItemRef: { value: String(l.item_id) }, Qty: qty, UnitPrice: rate, ...taxRef(cfg, l.tax_id) },
    };
  });
}

function invoiceOf(cfg, b) {
  if (String(b.invoice_number || '').length > 21) {
    throw new StoreError('LONG_NUMBER', `QuickBooks takes invoice numbers of 21 characters at most: ${b.invoice_number} is longer`);
  }
  return {
    CustomerRef: { value: String(b.customer_id) }, DocNumber: String(b.invoice_number), TxnDate: b.date, DueDate: b.due_date || b.date,
    PrivateNote: `${b.reference_number || 'Traseallo'} ${b.invoice_number}`.trim().slice(0, 4000),
    ...(b.notes ? { CustomerMemo: { value: String(b.notes).slice(0, 1000) } } : {}),
    ...globalTax(cfg, false),
    Line: salesLines(cfg, b.line_items),
  };
}

// The total of a credit memo just made: applying it then needs no read
const creditTotals = new Map();

const neutralInvoice = (r) => ({
  invoice_id: String(r.Id), invoice_number: r.DocNumber || null, total: round2(r.TotalAmt), balance: round2(r.Balance),
  customer_id: String(r.CustomerRef?.value || ''), customer_name: r.CustomerRef?.name || null, _sync: r.SyncToken,
});

export const qbSide = {
  provider: 'quickbooks',
  name: 'QuickBooks',
  enabledFor: qbEnabledFor,
  accountName: (name) => qbName(name, 100),

  /** Once an hour and on Check now: the company still answers (a refused token or an ended subscription stops here) */
  async checkOrg(integ, cfg) {
    const info = await companyInfo(integ);
    if (!info) throw new StoreError('SETUP', `The QuickBooks company ${cfg.org_name || cfg.org_id} could not be read. Connect again`);
  },

  async accounts(integ) {
    return (await qboQuery(integ, 'select * from Account where Active = true', 'Account')).map(neutralAccount);
  },
  async createAccount(integ, name, type) {
    const n = qbName(name, 100);
    // The opening's difference goes to QuickBooks' own Opening Balance Equity (QB-D11), never a new equity account
    if (type === 'equity') {
      const obe = (await this.accounts(integ)).find((a) => a.sub === 'OpeningBalanceEquity');
      if (obe) return obe.id;
    }
    const [AccountType, AccountSubType] = MAKE[type] || MAKE.other_current_asset;
    try {
      return String((await qboWrite(integ, 'Account', { Name: n, AccountType, AccountSubType })).Id);
    } catch (e) {
      if (e.code === 'DUP_NAME') {
        const had = (await qboQuery(integ, `select * from Account where Name = '${esc(n)}'`, 'Account'))[0];
        if (had?.Id) return String(had.Id);
      }
      // A kind this country's QuickBooks does not have: QuickBooks picks the kind for the type
      if (e.code === 'STORE' && Number(e.httpStatus) === 400 && /subtype|sub type|AccountSubType/i.test(e.message)) {
        return String((await qboWrite(integ, 'Account', { Name: n, AccountType })).Id);
      }
      throw e;
    }
  },

  /** By email first (when QuickBooks lets us search by it), then by the exact name */
  async findCustomer(integ, { email, name }) {
    let id = null;
    if (email) {
      try {
        id = (await qboQuery(integ, `select * from Customer where PrimaryEmailAddr = '${esc(email)}'`, 'Customer'))[0]?.Id || null;
      } catch (e) {
        if (!(e.code === 'STORE' && Number(e.httpStatus) === 400)) throw e;
      }
    }
    if (!id) {
      const n = qbName(name, 500);
      const rows = await qboQuery(integ, `select * from Customer where DisplayName = '${esc(n)}'`, 'Customer');
      id = rows.find((r) => String(r.DisplayName).toLowerCase() === n.toLowerCase())?.Id || null;
    }
    return id ? String(id) : null;
  },
  /** A name is unique across customers, suppliers and employees: when a supplier or employee has it, "<name> (merchant)" */
  async createCustomer(integ, { c, name }) {
    const n = qbName(name, 480);
    const body = {
      DisplayName: n, ...(c.company_name ? { CompanyName: qbName(c.company_name, 100) } : {}),
      ...(c.email ? { PrimaryEmailAddr: { Address: String(c.email).slice(0, 100) } } : {}),
      ...(c.phone ? { PrimaryPhone: { FreeFormNumber: String(c.phone).slice(0, 30) } } : {}),
      BillAddr: { Line1: [c.address_line1, c.area].filter(Boolean).join(', ').slice(0, 500) || undefined, City: c.city || undefined },
      Notes: 'Traseallo merchant',
    };
    try {
      return String((await qboWrite(integ, 'Customer', body)).Id);
    } catch (e) {
      if (e.code !== 'DUP_NAME') throw e;
      return String((await qboWrite(integ, 'Customer', { ...body, DisplayName: `${n} (merchant)` })).Id);
    }
  },
  async setCustomerPlace() {
    throw new StoreError('NO_PLACE', 'QuickBooks asked for a place of supply for this customer. Add it to the customer in QuickBooks, then Retry');
  },

  async getInvoice(integ, id) {
    const r = await qboRead(integ, 'Invoice', id);
    return r ? neutralInvoice(r) : null;
  },
  async findInvoices(integ, number) {
    return (await qboQuery(integ, `select * from Invoice where DocNumber = '${esc(number)}'`, 'Invoice')).map(neutralInvoice);
  },
  async createInvoice(integ, body) {
    return String((await qboWrite(integ, 'Invoice', invoiceOf(cfgOf(integ), body))).Id);
  },
  /** Only the fields Traseallo keeps (sparse): the lines sent replace the old ones. An old SyncToken: read again, once.
   *  VAT companies: an empty TxnTaxDetail makes QuickBooks work the VAT out again from the new lines; without it a sparse
   *  update keeps the old VAT (seen on the real UK sandbox, Nov 20 2026: 25 + the old 3.60 instead of 25 + 5.00) */
  async updateInvoice(integ, id, body, cur) {
    const cfg = cfgOf(integ);
    const doc = { ...invoiceOf(cfg, body), ...(cfg.us || cfg.no_tax ? {} : { TxnTaxDetail: {} }) };
    let sync = cur?._sync ?? (await qboRead(integ, 'Invoice', id))?.SyncToken;
    try {
      await qboWrite(integ, 'Invoice', { ...doc, Id: String(id), SyncToken: sync, sparse: true });
    } catch (e) {
      if (e.code !== 'STALE') throw e;
      sync = (await qboRead(integ, 'Invoice', id))?.SyncToken;
      await qboWrite(integ, 'Invoice', { ...doc, Id: String(id), SyncToken: sync, sparse: true });
    }
  },
  async voidInvoice(integ, id) {
    const cur = await qboRead(integ, 'Invoice', id);
    await qboWrite(integ, 'Invoice', { Id: String(id), SyncToken: cur?.SyncToken }, { operation: 'void' });
  },

  /** A credit memo with Traseallo's number (amounts with VAT taken back to the amount before it) */
  async createCredit(integ, b) {
    const cfg = cfgOf(integ);
    const r = await qboWrite(integ, 'CreditMemo', {
      CustomerRef: { value: String(b.customer_id) }, DocNumber: String(b.creditnote_number).slice(0, 21), TxnDate: b.date,
      PrivateNote: `Traseallo credit note for ${b.reference_number || ''}`.trim().slice(0, 4000),
      ...globalTax(cfg, false), Line: salesLines(cfg, b.line_items, { inclusive: !!b.is_inclusive_tax }),
    });
    creditTotals.set(String(r.Id), round2(r.Balance ?? r.TotalAmt));
    if (creditTotals.size > 200) creditTotals.delete(creditTotals.keys().next().value);
    return String(r.Id);
  },
  /** QuickBooks' way to apply a credit memo: a payment of 0 linking the invoice and the credit memo */
  async applyCredit(integ, { creditId, invoiceId, amount, customerId, date }) {
    const left = creditTotals.has(String(creditId)) ? creditTotals.get(String(creditId)) : (await qboRead(integ, 'CreditMemo', creditId).then((cm) => round2(cm?.Balance ?? cm?.TotalAmt ?? amount)));
    const amt = round2(Math.min(round2(amount), left));
    if (amt <= 0.004) return;
    await qboWrite(integ, 'Payment', {
      CustomerRef: { value: String(customerId) }, TotalAmt: 0, TxnDate: date || new Date().toISOString().slice(0, 10),
      PrivateNote: 'Traseallo: credit note applied to its invoice',
      Line: [{ Amount: amt, LinkedTxn: [{ TxnId: String(invoiceId), TxnType: 'Invoice' }] }, { Amount: amt, LinkedTxn: [{ TxnId: String(creditId), TxnType: 'CreditMemo' }] }],
    });
  },

  /** A payment on its invoice (what is not applied stays as the customer's credit) */
  async createPayment(integ, b) {
    const r = await qboWrite(integ, 'Payment', {
      CustomerRef: { value: String(b.customer_id) }, TotalAmt: round2(b.amount), TxnDate: b.date,
      PaymentRefNum: String(b.reference_number || '').slice(0, 21), DepositToAccountRef: { value: String(b.account_id) },
      PrivateNote: `${b.description || 'Traseallo payment'}${b.payment_mode ? ` (${b.payment_mode})` : ''}`.slice(0, 4000),
      Line: (b.invoices || []).filter((i) => round2(i.amount_applied) > 0.004).map((i) => ({ Amount: round2(i.amount_applied), LinkedTxn: [{ TxnId: String(i.invoice_id), TxnType: 'Invoice' }] })),
    });
    return String(r.Id);
  },

  /** A payout undone in Traseallo (Nov 22 2026, books-undo.js): the fee payment it made comes out again */
  async deletePayment(integ, id) {
    const cur = await qboRead(integ, 'Payment', id);
    if (!cur) throw new StoreError('NOT_FOUND', 'Not found in QuickBooks (it may have been deleted there)');
    await qboWrite(integ, 'Payment', { Id: String(id), SyncToken: cur.SyncToken }, { operation: 'delete' });
  },
  /** Refunds of a customer's COD go to Zoho Books only (COD as customer payments): never made in QuickBooks */
  async deleteRefund() { throw new StoreError('SETUP', 'QuickBooks has no COD refunds from Traseallo'); },
  async deleteCreditRefund() { throw new StoreError('SETUP', 'QuickBooks has no credit note refunds from Traseallo'); },

  async postJournal(integ, b) {
    const r = await qboWrite(integ, 'JournalEntry', {
      TxnDate: b.journal_date, DocNumber: shortRef(b.reference_number),
      PrivateNote: `${b.reference_number}: ${b.notes || ''}`.slice(0, 4000),
      Line: (b.line_items || []).map((l) => ({
        DetailType: 'JournalEntryLineDetail', Amount: round2(l.amount), Description: String(l.description || '').slice(0, 4000),
        JournalEntryLineDetail: {
          PostingType: l.debit_or_credit === 'debit' ? 'Debit' : 'Credit', AccountRef: { value: String(l.account_id) },
          ...(l.customer_id ? { Entity: { Type: 'Customer', EntityRef: { value: String(l.customer_id) } } } : {}),
        },
      })),
    });
    return String(r.Id);
  },

  /** A driver expense: an Expense paid from the driver's account or the payouts bank, on the account for its kind */
  async postExpense(integ, b) {
    const cfg = cfgOf(integ);
    const r = await qboWrite(integ, 'Purchase', {
      PaymentType: 'Cash', AccountRef: { value: String(b.paid_through_account_id) }, TxnDate: b.date,
      DocNumber: shortRef(b.reference_number), PrivateNote: String(b.description || '').slice(0, 4000), ...globalTax(cfg, false),
      Line: [{
        DetailType: 'AccountBasedExpenseLineDetail', Amount: round2(b.amount), Description: String(b.description || '').slice(0, 4000),
        AccountBasedExpenseLineDetail: { AccountRef: { value: String(b.account_id) }, ...(cfg.us ? {} : taxRef(cfg, cfg.tax_zero)) },
      }],
    });
    return String(r.Id);
  },
};
