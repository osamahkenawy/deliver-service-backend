/**
 * integrations/ledger.js: the accounting interface (release QB1, docs/quickbooks-2026-11/PLAN.md QB-D1). The shared engine
 * (books-sync.js, books-cash.js) decides what goes and when; the connection's side makes the calls:
 *   zoho_books   ledger-zoho.js   Zoho Books, the same calls as before QB1
 *   quickbooks   ledger-qbo.js    QuickBooks Online
 * Each side: provider, name, enabledFor(tenantId), accountName(name), checkOrg, accounts, createAccount, findCustomer,
 * createCustomer, setCustomerPlace, getInvoice, findInvoices, createInvoice, updateInvoice, voidInvoice, createCredit,
 * applyCredit, createPayment, postJournal, postExpense (ledger-zoho.js lists the document shapes).
 */
import { zohoSide } from './ledger-zoho.js';
import { qbSide } from './ledger-qbo.js';

/** The accounting apps (one per company, QB-D2) */
export const BOOKS_PROVIDERS = ['zoho_books', 'quickbooks'];
export const isBooks = (provider) => BOOKS_PROVIDERS.includes(provider);
export const ledgerOf = (integ) => (integ?.provider === 'quickbooks' ? qbSide : zohoSide);
