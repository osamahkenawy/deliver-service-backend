import express from 'express';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import crypto from 'crypto';
import pool, { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { getFinancialConfig } from '../lib/financial.js';
import { logAudit } from '../lib/audit.js';
import { registerArabicFonts, hasArabic, drawRich, widthOfRich, loadLogo } from '../lib/pdf-common.js';
import { ensureInvoiceLedgerSchema, addInvoicePayment, invoiceMoney, nextCreditNoteNumber, creditRoom } from '../lib/invoice-payments.js';
import { listCreditNotes, creditOptions } from '../lib/credit-notes.js';
import { splitNewInvoice } from '../lib/extra-charges.js';
import { payNewInvoiceIfFeeTaken } from '../lib/senders.js';
import {
  ensurePeriodInvoiceSchema, periodInvoices, periodInvoice, issueNow, recordPeriodPayment, setMerchantCycle, merchantsForNew,
  saveDocWords, docWords, invoiceDocParts, emailPeriodInvoice, PeriodInvoiceError, PAY_METHODS as PERIOD_PAY_METHODS,
} from '../lib/period-invoices.js';
import { buildPeriodInvoicePdf } from '../lib/period-invoice-pdf.js';
import { ensureOrderSourceColumns } from '../lib/order-source.js';
import { financeAfterClose, ensureCloseSchema } from '../lib/order-close.js';
import { BALANCE_METHOD, balanceRoom, checkBalance, addBalanceDebt, BalancePayError } from '../lib/balance-pay.js';
import { merchantFailedChargePct, ensureMerchantChargeColumns } from '../lib/merchant-prices.js';
import { ensureSignupColumns, notApprovedReply } from '../lib/merchant-signup.js';
import { floorOf } from '../lib/number-floors.js';

const router = express.Router();

// ── Auto-create tables if they don't exist ──
async function ensureTables() {
  await execute(`
    CREATE TABLE IF NOT EXISTS invoices (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      order_id INT,
      invoice_number VARCHAR(30) NOT NULL,
      client_id INT,
      subtotal DECIMAL(12,2) DEFAULT 0,
      discount_amount DECIMAL(12,2) DEFAULT 0,
      discount_type ENUM('fixed','percentage') DEFAULT 'fixed',
      tax_rate DECIMAL(5,2) DEFAULT 0,
      tax_amount DECIMAL(12,2) DEFAULT 0,
      total_amount DECIMAL(12,2) DEFAULT 0,
      amount_paid DECIMAL(12,2) DEFAULT 0,
      currency VARCHAR(10) DEFAULT 'AED',
      status ENUM('draft','sent','paid','partially_paid','overdue','void','cancelled') DEFAULT 'draft',
      payment_method VARCHAR(50),
      paid_at DATETIME NULL,
      due_date DATE NULL,
      notes TEXT,
      created_by INT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_inv_tenant (tenant_id),
      INDEX idx_inv_number (invoice_number),
      INDEX idx_inv_order (order_id),
      INDEX idx_inv_client (client_id),
      INDEX idx_inv_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await execute(`
    CREATE TABLE IF NOT EXISTS invoice_items (
      id INT AUTO_INCREMENT PRIMARY KEY,
      invoice_id INT NOT NULL,
      item_type ENUM('delivery','cod','discount','custom') DEFAULT 'delivery',
      description VARCHAR(255) NOT NULL,
      quantity INT DEFAULT 1,
      unit_price DECIMAL(12,2) DEFAULT 0,
      discount DECIMAL(12,2) DEFAULT 0,
      total DECIMAL(12,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ii_invoice (invoice_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // ── Migrations for columns added after initial create ──
  try { await execute(`ALTER TABLE invoices ADD COLUMN invoice_type VARCHAR(20) DEFAULT 'invoice'`); } catch (e) {}
  try { await execute(`ALTER TABLE invoices ADD COLUMN original_invoice_id INT DEFAULT NULL`); } catch (e) {}

  await upgradeLegacyInvoiceSchema();
}

/*
 * Installs built from migrations/trasealla_delivery.sql got §16's platform-billing `invoices`
 * table (period_start, tax_pct, status draft/issued/…, invoice_number UNIQUE across ALL tenants),
 * and CREATE TABLE IF NOT EXISTS above never replaced it. Every order invoice INSERT then failed
 * ("Unknown column 'discount_amount'"), so no tenant ever got an invoice. Add what order invoices
 * use, keeping every existing column, status value and row.
 */
const INVOICE_COLUMNS = [
  ['order_id', 'INT NULL'],
  ['client_id', 'INT NULL'],
  ['discount_amount', 'DECIMAL(12,2) DEFAULT 0'],
  ['discount_type', "ENUM('fixed','percentage') DEFAULT 'fixed'"],
  ['tax_rate', 'DECIMAL(5,2) DEFAULT 0'],
  ['amount_paid', 'DECIMAL(12,2) DEFAULT 0'],
  ['currency', "VARCHAR(10) DEFAULT 'AED'"],
  ['payment_method', 'VARCHAR(50) NULL'],
  ['created_by', 'INT NULL'],
  ['updated_at', 'TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
];
const INVOICE_STATUSES = ['draft', 'sent', 'paid', 'partially_paid', 'overdue', 'void', 'cancelled'];
const ITEM_TYPES = ['delivery', 'cod', 'discount', 'custom'];

/** 'enum('a','b')' → ['a', 'b'] */
const enumValues = (columnType) => (String(columnType || '').match(/'((?:[^']|'')*)'/g) || []).map(v => v.slice(1, -1));

async function widenEnum(table, column, needed, defaultValue) {
  const [col] = await query(
    'SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  if (!col || !/^enum\(/i.test(col.COLUMN_TYPE)) return;
  const have = enumValues(col.COLUMN_TYPE);
  const missing = needed.filter(v => !have.includes(v));
  if (!missing.length) return;
  const all = [...have, ...missing].map(v => `'${v.replace(/'/g, "''")}'`).join(',');
  await execute(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ENUM(${all}) DEFAULT '${defaultValue}'`);
  console.log(`[Invoices] ${table}.${column} now also allows: ${missing.join(', ')}`);
}

async function upgradeLegacyInvoiceSchema() {
  try {
    const cols = new Set((await query(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices'"
    )).map(c => c.COLUMN_NAME));
    for (const [name, def] of INVOICE_COLUMNS) {
      if (cols.has(name)) continue;
      await execute(`ALTER TABLE invoices ADD COLUMN \`${name}\` ${def}`);
      console.log(`[Invoices] added invoices.${name}`);
    }
    await widenEnum('invoices', 'status', INVOICE_STATUSES, 'draft');
    await widenEnum('invoice_items', 'item_type', ITEM_TYPES, 'delivery');

    // Invoice numbers restart at INV-0001 for every tenant, so they are unique per tenant only
    const idx = await query(
      `SELECT INDEX_NAME AS name, MAX(NON_UNIQUE) AS non_unique,
              GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
       FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices'
       GROUP BY INDEX_NAME`
    );
    if (!idx.some(i => i.cols === 'tenant_id,invoice_number' && Number(i.non_unique) === 0)) {
      await execute('ALTER TABLE invoices ADD UNIQUE KEY uq_invoices_tenant_number (tenant_id, invoice_number)');
      console.log('[Invoices] invoice numbers are now unique per tenant');
    }
    for (const i of idx) {
      if (i.cols === 'invoice_number' && Number(i.non_unique) === 0) {
        await execute(`ALTER TABLE invoices DROP INDEX \`${i.name}\``);
        await execute('ALTER TABLE invoices ADD INDEX idx_inv_number (invoice_number)').catch(() => {});
        console.log(`[Invoices] dropped the all-tenants unique index ${i.name} on invoice_number`);
      }
    }
    if (!idx.some(i => i.cols.split(',')[0] === 'order_id')) {
      await execute('ALTER TABLE invoices ADD INDEX idx_inv_order (order_id)');
    }
    if (!idx.some(i => i.cols.split(',')[0] === 'client_id')) {
      await execute('ALTER TABLE invoices ADD INDEX idx_inv_client (client_id)');
    }
  } catch (err) {
    console.error('[Invoices] legacy schema upgrade:', err.message);
  }
}

// Run once on startup
ensureTables().catch(e => console.error('Invoice tables init:', e.message));

// ── Generate secure public token for invoice QR
function generatePublicToken(tenantId, invoiceId) {
  const secret = process.env.JWT_SECRET || 'traseallo_delivery_secret_2026';
  const hmac = crypto.createHmac('sha256', secret).update(`${tenantId}-${invoiceId}`).digest('hex').slice(0, 16);
  return `${tenantId}-${invoiceId}-${hmac}`;
}

/**
 * The order invoice PDF's Payment info lines in words (Nov 21 2026: it printed the raw values in capitals, "Method:
 * BANK_TRANSFER", "Status: PARTIALLY_PAID", and "COD" for an invoice with no method at all). The same words as the
 * dashboard's English: invoices.payment_method is the order's payment method until a payment is recorded, then how the
 * invoice was paid (or cod_netting when a payout took it from the COD). null when neither the invoice nor its order has
 * one: the PDF then leaves the Method line out.
 */
const PDF_ORDER_METHODS = { cod: 'Cash on Delivery', prepaid: 'Prepaid', credit: 'Credit', wallet: 'Wallet', card: 'Credit card', payment_link: 'Payment link', bank_transfer: 'Bank transfer' };
const PDF_PAID_WITH = { bank_transfer: 'Bank transfer', cash: 'Cash', card: 'Card', cheque: 'Cheque', other: 'Other', balance: "From the shipper's balance", cod_netting: 'Netted from COD' };
const PDF_STATUS = { draft: 'Draft', sent: 'Issued', paid: 'Paid', partially_paid: 'Partly paid', overdue: 'Overdue', void: 'Void', cancelled: 'Cancelled' };
export function pdfPayMethod(invoice, order) {
  const m = String(invoice?.payment_method || order?.payment_method || '').trim().toLowerCase();
  if (!m) return null;
  const paid = parseFloat(invoice?.amount_paid) > 0 || ['paid', 'partially_paid'].includes(invoice?.status);
  if (paid && PDF_PAID_WITH[m]) return PDF_PAID_WITH[m];
  return PDF_ORDER_METHODS[m] || PDF_PAID_WITH[m] || m.replace(/_/g, ' ');
}
export const pdfStatus = (status) => PDF_STATUS[status] || (status ? String(status).replace(/_/g, ' ') : 'Issued');

// ═══════════════════════════════════════════════════════════════
// Shared Invoma-style PDF generator (used by auth + public routes)
// ═══════════════════════════════════════════════════════════════
async function generateInvoicePDF(res, { invoice, tenant, client, items, order, vatNumber, tenantId }) {
  // Built in memory and sent whole: an error while drawing reaches the route's error handler
  // instead of the browser saving a cut-off file
  const doc = new PDFDocument({ margin: 0, size: 'A4' });
  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const W = doc.page.width;   // 595.28
  const H = doc.page.height;  // 841.89
  const M = 50; // margin
  const RIGHT = W - M;
  const PAGE_BOTTOM = H - 70; // content stays above the page footer line (H - 50)

  // ── Color Palette (Invoma-inspired) ───────────────────────
  const PRIMARY    = '#111827';
  const ACCENT     = '#f97316';
  const GRAY_TEXT  = '#6b7280';
  const GRAY_BG    = '#f3f4f6';
  const GRAY_LINE  = '#e5e7eb';
  const WHITE      = '#ffffff';

  // Names, addresses and descriptions may be Arabic (or use letters such as "ş"): those lines are
  // drawn in Amiri, everything else stays in Helvetica
  const hasAmiri = registerArabicFonts(doc);
  const fonts = (bold) => ({
    font: bold ? 'Helvetica-Bold' : 'Helvetica',
    arabicFont: hasAmiri ? (bold ? 'Amiri-Bold' : 'Amiri') : undefined,
  });
  // Writes text at (x, y) and returns its height (drawRich in lib/pdf-common.js)
  const put = (text, x, y, { bold = false, size = 10, color = PRIMARY, ...opts } = {}) =>
    drawRich(doc, text, x, y, { ...fonts(bold), size, color, ...opts });
  const widthOf = (text, { bold = false, size = 10 } = {}) => widthOfRich(doc, text, { ...fonts(bold), size });

  const isCreditNote = invoice.invoice_type === 'credit_note';
  const currency = invoice.currency || 'AED';
  const fmtN = v => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money = v => `${currency} ${fmtN(v)}`;
  const createdDate = invoice.created_at
    ? new Date(invoice.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
    : '';
  // "Al Barsha, Dubai" / "البرشاء، دبي"
  const joinPlace = (...parts) => {
    const p = parts.filter(Boolean);
    return p.join(hasArabic(p.join('')) ? '، ' : ', ');
  };

  // ═══════════════════════════════════════════════════════════
  // HEADER — Logo left, "INVOICE" title right
  // ═══════════════════════════════════════════════════════════
  const title = isCreditNote ? 'CREDIT NOTE' : 'INVOICE';
  const brandW = RIGHT - M - doc.font('Helvetica-Bold').fontSize(38).widthOfString(title) - 20;

  let logoLoaded = false;
  const logoBuffer = await loadLogo(tenant?.logo_url);
  if (logoBuffer) {
    try {
      doc.image(logoBuffer, M, 35, { fit: [Math.min(120, brandW), 50], valign: 'center' });
      logoLoaded = true;
    } catch (e) { console.error('Logo load failed:', e.message); }
  }

  if (!logoLoaded) {
    // A long company name gets smaller (down to 16pt) instead of running into the title
    const name = tenant?.name || 'Traseallo';
    let size = 26;
    while (size > 16 && widthOf(name, { bold: true, size }) > brandW) size -= 1;
    put(name, M, 40 + (26 - size) / 2, { bold: true, size, single: true });
  }

  doc.fillColor(ACCENT).fontSize(38).font('Helvetica-Bold')
     .text(title, M, 35, { align: 'right', width: RIGHT - M });

  // ═══════════════════════════════════════════════════════════
  // SEPARATOR BAR + Invoice info
  // ═══════════════════════════════════════════════════════════
  const sepY = 95;
  doc.rect(M, sepY, RIGHT - M, 3).fill(GRAY_BG);

  const infoY = sepY + 12;
  doc.fillColor(PRIMARY).fontSize(10).font('Helvetica')
     .text(isCreditNote ? 'Credit Note No: ' : 'Invoice No: ', M, infoY, { continued: true })
     .font('Helvetica-Bold').fillColor(ACCENT)
     .text(invoice.invoice_number);
  doc.fillColor(PRIMARY).fontSize(10).font('Helvetica')
     .text('Date: ', 350, infoY, { continued: true })
     .font('Helvetica-Bold').fillColor(ACCENT)
     .text(createdDate);
  // The merchant's own order number (orders.reference_id), so they can match the invoice to their shop
  // (owner, Nov 21 2026). Read when the PDF is drawn, so invoices issued earlier show it too.
  let refY = infoY;
  if (order?.reference_id) {
    refY = infoY + 14;
    doc.fillColor(PRIMARY).fontSize(10).font('Helvetica')
       .text('Order Ref: ', M, refY, { continued: true })
       .font('Helvetica-Bold').fillColor(ACCENT)
       .text(String(order.reference_id));
  }

  // ═══════════════════════════════════════════════════════════
  // BILLING — "Invoice To" left, "Pay To" right; the table starts below the taller of the two
  // ═══════════════════════════════════════════════════════════
  const billY = refY + 30;
  const billW = 240;
  const payX = 330;
  const payW = RIGHT - payX;

  put('Invoice To:', M, billY, { bold: true, color: ACCENT });
  const clientName = client?.full_name || order?.recipient_name || 'Walk-in Customer';
  const clientAddr = [
    client?.address_line1 || order?.recipient_address || '',
    joinPlace(client?.area, client?.city, client?.emirate),
    client?.email || ''
  ].filter(Boolean).join('\n');
  let leftY = billY + 16;
  leftY += put(clientName, M, leftY, { width: billW }) + 2.5;
  leftY += put(clientAddr, M, leftY, { width: billW, lineGap: 2 });

  put('Pay To:', payX, billY, { bold: true, color: ACCENT, width: payW, align: 'right' });
  const companyAddr = [
    tenant?.address || '',
    joinPlace(tenant?.city, tenant?.country),
    tenant?.email || '',
    tenant?.phone || ''
  ].filter(Boolean).join('\n');
  let rightY = billY + 16;
  rightY += put(tenant?.name || 'Traseallo', payX, rightY, { width: payW, align: 'right' }) + 2.5;
  rightY += put(companyAddr, payX, rightY, { width: payW, align: 'right', lineGap: 2 });

  if (vatNumber) {
    rightY += 4 + put(`TRN: ${vatNumber}`, payX, rightY + 4, { size: 8, color: GRAY_TEXT, width: payW, align: 'right' });
  }

  // ═══════════════════════════════════════════════════════════
  // TABLE — Items (bordered, Invoma style)
  // ═══════════════════════════════════════════════════════════
  const tableW   = RIGHT - M;
  const colItem  = M + 12;
  const colDesc  = M + 48;
  // Number columns: [x, width], right-aligned, ending inside the table
  const colPrice = [RIGHT - 227, 75];
  const colQty   = [RIGHT - 142, 40];
  const colTotal = [RIGHT - 92, 80];
  const descW    = colPrice[0] - 12 - colDesc;
  const headH    = 28;

  const drawTableHeader = (top) => {
    doc.roundedRect(M, top, tableW, headH, 4).fill(GRAY_BG);
    doc.fillColor(ACCENT).fontSize(9).font('Helvetica-Bold');
    doc.text('Item',        colItem,     top + 8, { lineBreak: false });
    doc.text('Description', colDesc,     top + 8, { lineBreak: false });
    doc.text('Price',       colPrice[0], top + 8, { width: colPrice[1], align: 'right' });
    doc.text('Qty',         colQty[0],   top + 8, { width: colQty[1], align: 'right' });
    doc.text('Total',       colTotal[0], top + 8, { width: colTotal[1], align: 'right' });
    return top + headH;
  };

  const drawPageFooter = () => {
    doc.moveTo(M, H - 50).lineTo(RIGHT, H - 50).strokeColor(GRAY_LINE).lineWidth(0.5).stroke();
    const footer = ['Thank you for your business', tenant?.email || 'info@traseallo.com', tenant?.phone].filter(Boolean).join('  •  ');
    put(footer, M, H - 40, { size: 8, color: GRAY_TEXT, width: RIGHT - M, align: 'center', single: true });
  };
  // Long invoices continue on another page; returns where its content starts
  const newPage = () => {
    drawPageFooter();
    doc.addPage({ margin: 0, size: 'A4' });
    return M;
  };

  let rY = drawTableHeader(Math.max(billY + 120, Math.max(leftY, rightY) + 24));
  const lineItems = items.length > 0 ? items : [
    { description: `Delivery for order ${order?.order_number || invoice.order_id || ''}`, quantity: 1, unit_price: invoice.subtotal, total: invoice.subtotal }
  ];

  lineItems.forEach((item, idx) => {
    const desc = item.description || 'Service';
    // A row grows with its description; one that doesn't fit moves to a new page under the header again
    const rowH = Math.max(28, put(desc, colDesc, 0, { size: 9, width: descW, measure: true }) + 16);
    if (rY + rowH > PAGE_BOTTOM) rY = drawTableHeader(newPage());
    if (idx % 2 === 1) doc.rect(M, rY, tableW, rowH).fill('#fafafa');
    put(`${idx + 1}.`, colItem, rY + 8, { size: 9, single: true });
    put(desc, colDesc, rY + 8, { size: 9, width: descW });
    put(fmtN(item.unit_price), colPrice[0], rY + 8, { size: 9, width: colPrice[1], align: 'right', single: true });
    put(String(item.quantity || 1), colQty[0], rY + 8, { size: 9, width: colQty[1], align: 'right', single: true });
    put(fmtN(item.total), colTotal[0], rY + 8, { size: 9, width: colTotal[1], align: 'right', single: true });
    rY += rowH;
  });

  doc.moveTo(M, rY).lineTo(RIGHT, rY).strokeColor(GRAY_LINE).lineWidth(1).stroke();

  // ═══════════════════════════════════════════════════════════
  // FOOTER — Payment info left, Totals right (with the QR code and terms below: ~290pt)
  // ═══════════════════════════════════════════════════════════
  let footY = rY + 15;
  if (footY + 290 > PAGE_BOTTOM) footY = newPage();

  doc.fillColor(ACCENT).fontSize(10).font('Helvetica-Bold')
     .text('Payment info:', M, footY);
  const payMethod = pdfPayMethod(invoice, order);
  let payY = footY + 16;
  doc.fillColor(GRAY_TEXT).fontSize(9).font('Helvetica');
  if (payMethod) { doc.text(`Method: ${payMethod}`, M, payY); payY += 14; }
  doc.text(`Status: ${pdfStatus(invoice.status)}`, M, payY);
  if (invoice.status === 'paid' && invoice.paid_at) {
    doc.text(`Paid: ${new Date(invoice.paid_at).toLocaleDateString('en-GB')}`, M, payY + 14);
  }

  // Amounts stay on one line, right-aligned with the Total column; the labels end just left of
  // the widest amount
  const totalRows = [{ label: 'Subtotal', value: money(invoice.subtotal), bold: true, size: 10 }];
  if (parseFloat(invoice.discount_amount) > 0) {
    totalRows.push({ label: 'Discount', value: `-${money(invoice.discount_amount)}`, size: 9 });
  }
  if (parseFloat(invoice.tax_rate) > 0) {
    totalRows.push({ label: `Tax (${invoice.tax_rate}%)`, value: `+${money(invoice.tax_amount)}`, size: 9 });
  }
  const grandTotal = money(invoice.total_amount);
  const valueR = colTotal[0] + colTotal[1];
  const valueW = Math.max(70, widthOf(grandTotal, { bold: true, size: 13 }),
    ...totalRows.map(r => widthOf(r.value, { bold: r.bold, size: r.size })));
  const labelX = valueR - valueW - 14 - 100;   // labels: 100pt wide, right-aligned
  const totX = Math.min(350, labelX);

  let totY = footY;
  totalRows.forEach((r, i) => {
    if (i) totY += 18;
    put(r.label, labelX, totY, { bold: r.bold, size: r.size, color: ACCENT, width: 100, align: 'right', single: true });
    put(r.value, valueR - valueW, totY, { bold: r.bold, size: r.size, width: valueW, align: 'right', single: true });
  });

  totY += 22;
  doc.moveTo(totX, totY).lineTo(RIGHT, totY).strokeColor(GRAY_LINE).lineWidth(1).stroke();
  totY += 8;
  doc.moveTo(totX, totY + 20).lineTo(RIGHT, totY + 20).strokeColor(GRAY_LINE).lineWidth(1).stroke();

  put('Grand Total', labelX, totY, { bold: true, size: 13, width: 100, align: 'right', single: true });
  put(grandTotal, valueR - valueW, totY, { bold: true, size: 13, color: ACCENT, width: valueW, align: 'right', single: true });

  // ═══════════════════════════════════════════════════════════
  // QR CODE — bottom-left, scans to public PDF download
  // ═══════════════════════════════════════════════════════════
  const qrY = Math.max(totY + 50, footY + 80);
  try {
    const publicToken = generatePublicToken(tenantId, invoice.id);
    const baseUrl = process.env.BACKEND_URL || process.env.BASE_URL
      || (process.env.NODE_ENV === 'production' ? 'https://delivery.traseallo.com' : `http://localhost:${process.env.PORT || 4001}`);
    const publicUrl = `${baseUrl}/api/invoices/public/${publicToken}/pdf`;

    const qrDataUrl = await QRCode.toDataURL(publicUrl, {
      width: 120, margin: 1,
      color: { dark: PRIMARY, light: WHITE },
    });
    const qrBuffer = Buffer.from(qrDataUrl.split(',')[1], 'base64');
    doc.image(qrBuffer, M, qrY, { width: 90, height: 90 });
    doc.fillColor(GRAY_TEXT).fontSize(7).font('Helvetica')
       .text('Scan to download invoice', M, qrY + 92, { width: 90, align: 'center' });
  } catch (qrErr) {
    console.error('QR generation failed:', qrErr.message);
  }

  // ═══════════════════════════════════════════════════════════
  // TERMS & CONDITIONS
  // ═══════════════════════════════════════════════════════════
  const termsY = qrY + 115;
  doc.roundedRect(M, termsY, tableW, 55, 4).strokeColor(GRAY_LINE).lineWidth(1).stroke();
  doc.fillColor(ACCENT).fontSize(9).font('Helvetica-Bold')
     .text('Terms & Conditions:', M + 10, termsY + 8);
  doc.fillColor(GRAY_TEXT).fontSize(7.5).font('Helvetica')
     .text('• Payment is due upon receipt unless otherwise agreed. Late payments may incur additional charges.', M + 10, termsY + 22, { width: tableW - 20 })
     .text('• Delivery dates are estimates. The company is not liable for delays beyond reasonable control.', M + 10, termsY + 35, { width: tableW - 20 });

  // ═══════════════════════════════════════════════════════════
  // BOTTOM FOOTER
  // ═══════════════════════════════════════════════════════════
  drawPageFooter();

  doc.end();
  const pdf = await finished;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', pdf.length);
  res.setHeader('Content-Disposition', `inline; filename="${invoice.invoice_number}.pdf"`);
  res.end(pdf);
}

// ═══════════════════════════════════════════════════════════════
// PUBLIC ROUTER — Separate Express router (no auth middleware)
// ═══════════════════════════════════════════════════════════════
const publicRouter = express.Router();

publicRouter.get('/:token/pdf', async (req, res) => {
  try {
    const parts = req.params.token.split('-');
    if (parts.length < 3) return res.status(400).json({ success: false, message: 'Invalid token' });

    const tenantId = parseInt(parts[0]);
    const invoiceId = parseInt(parts[1]);
    const hash = parts.slice(2).join('-');

    const expected = generatePublicToken(tenantId, invoiceId).split('-').slice(2).join('-');
    if (hash !== expected) return res.status(403).json({ success: false, message: 'Invalid or expired link' });

    const [invoice] = await query('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, tenantId]);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    const [tenant] = await query('SELECT name, email, phone, address, city, country, logo_url FROM tenants WHERE id = ?', [tenantId]);
    const [client] = await query('SELECT full_name, email, phone, address_line1, area, city, emirate FROM clients WHERE id = ?', [invoice.client_id]);
    const items = await query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoice.id]);
    const [order] = invoice.order_id
      ? await query(`SELECT order_number, ${await ensureOrderSourceColumns().then(ok => (ok ? 'reference_id' : 'NULL'), () => 'NULL')} AS reference_id, recipient_name, recipient_phone, recipient_address, payment_method FROM orders WHERE id = ?`, [invoice.order_id])
      : [null];

    let vatNumber = '';
    try { const finCfg = await getFinancialConfig(tenantId); vatNumber = finCfg.vatNumber || ''; } catch {}

    await generateInvoicePDF(res, { invoice, tenant, client, items, order, vatNumber, tenantId });
  } catch (err) {
    console.error('Public invoice PDF error:', err);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate PDF' });
  }
});

// ═══════════════════════════════════════════════════════════════
// AUTHENTICATED ROUTES — Below this line requires auth
// ═══════════════════════════════════════════════════════════════
router.use(authMiddleware);

// ═══════════════════════════════════════════════════════════════
// Period invoices (release 2.1e-a, INVOICES.md D99 to D103, D107; lib/period-invoices.js): one invoice per merchant
// per week or month that groups the order fee invoices (its lines). Before the '/:id' routes, which would take
// '/period'. Cashflow › Invoices (C6) reads and acts on them here.
// ═══════════════════════════════════════════════════════════════
const periodFailed = (res, err, what) => {
  if (err instanceof PeriodInvoiceError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[PeriodInvoices] ${what}:`, err);
  return res.status(500).json({ success: false, message: `Couldn't ${what}` });
};
const wordsOf = (req) => ({
  labels: req.body && typeof req.body.labels === 'object' && req.body.labels ? req.body.labels : {},
  lang: String(req.body?.lang || 'en').slice(0, 8),
});
const periodDocParts = (tenantId, id) => invoiceDocParts(tenantId, id); // lib/period-invoices.js (the reminders use it too)

// GET /api/invoices/period: the Invoices tab (issues the ones due first)
router.get('/period', async (req, res) => {
  try {
    const data = await periodInvoices(req.tenantId);
    return res.json({ success: true, data });
  } catch (err) { return periodFailed(res, err, 'load the invoices'); }
});

// PUT /api/invoices/period/words { labels, lang }: the page's PDF and email words, kept for the reminders sent by
// themselves when none are kept yet (release 2.1e-b); a PDF or an email sent from the page replaces them
router.put('/period/words', async (req, res) => {
  try {
    const { labels, lang } = wordsOf(req);
    const kept = await docWords(req.tenantId);
    if (kept.labels && Object.keys(kept.labels).length) return res.json({ success: true, data: { kept: true, lang: kept.lang } });
    await saveDocWords(req.tenantId, { labels, lang, userId: req.user?.id || null });
    return res.json({ success: true, data: { kept: false, lang } });
  } catch (err) { return periodFailed(res, err, 'save the words'); }
});

// GET /api/invoices/period/merchants: New invoice's merchants, with the orders not invoiced yet
router.get('/period/merchants', async (req, res) => {
  try {
    return res.json({ success: true, data: await merchantsForNew(req.tenantId) });
  } catch (err) { return periodFailed(res, err, 'load the merchants'); }
});

// POST /api/invoices/period/new { client_id, include_orders, charge: { description, amount } }: a merchant's invoice now (D100)
router.post('/period/new', async (req, res) => {
  try {
    await ensurePeriodInvoiceSchema();
    await ensureSignupColumns();
    const clientId = parseInt(req.body?.client_id, 10);
    if (!clientId) return res.status(400).json({ success: false, code: 'NO_MERCHANT', message: 'Choose a merchant' });
    const [client] = await query('SELECT id, tax_exempt, full_name, company_name, approval FROM clients WHERE id = ? AND tenant_id = ?', [clientId, req.tenantId]);
    if (!client) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Merchant not found' });
    // A sign up the company hasn't OK'd isn't invoiced, one off charges included (release 1.8e, R9): 409
    // MERCHANT_NOT_APPROVED { approval, name }, worded 'OK {name} first in Merchants.' as for a new order
    if (client.approval !== 'approved') return notApprovedReply(res, client, 'team', { context: 'order' });
    const include = req.body?.include_orders !== false;
    const charge = req.body?.charge || null;
    const description = String(charge?.description || '').trim().slice(0, 200);
    const amount = Math.round((parseFloat(charge?.amount) || 0) * 100) / 100;
    if (charge && (description || amount) && (!description || !(amount > 0))) {
      return res.status(400).json({ success: false, code: 'BAD_CHARGE', message: 'A charge needs what it is for and an amount more than 0' });
    }
    // A one off charge is a line of its own: a fee invoice without an order, with the company's VAT
    const extra = [];
    if (description && amount > 0) {
      let fin; try { fin = await getFinancialConfig(req.tenantId); } catch { fin = { vatEnabled: false, vatRate: 0 }; }
      const taxRate = fin.vatEnabled && fin.applyVatOnDeliveryFee !== false && Number(client.tax_exempt) !== 1 ? (Number(fin.vatRate) || 0) : 0;
      const tax = Math.round(amount * taxRate) / 100;
      const [t] = await query('SELECT currency FROM tenants WHERE id = ?', [req.tenantId]);
      const dueDays = await invoiceDueDays(req.tenantId);
      const { result } = await insertWithInvoiceNumber(req.tenantId, (number) => execute(
        `INSERT INTO invoices (tenant_id, order_id, invoice_number, client_id, subtotal, discount_amount, tax_rate, tax_amount, total_amount,
          currency, status, payment_method, created_by, due_date, invoice_type, notes)
         VALUES (?, NULL, ?, ?, ?, 0, ?, ?, ?, ?, 'sent', NULL, ?, DATE_ADD(CURDATE(), INTERVAL ? DAY), 'invoice', ?)`,
        [req.tenantId, number, clientId, amount, taxRate, tax, Math.round((amount + tax) * 100) / 100, t?.currency || 'AED', req.user?.id || null,
          dueDays, description]
      ));
      await execute(
        "INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total) VALUES (?, 'custom', ?, 1, ?, ?)",
        [result.insertId, description, amount, amount]
      );
      extra.push(result.insertId);
    }
    const made = await issueNow(req.tenantId, clientId, { userId: req.user?.id || null, includeWaiting: include, extraLineIds: extra });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'period_invoice.issued', entityType: 'period_invoice', entityId: made.id,
      newValue: { number: made.number, client_id: clientId, include_orders: include, charge: extra.length ? { description, amount } : null } });
    return res.status(201).json({ success: true, data: await periodInvoice(req.tenantId, made.id), message: `Invoice ${made.number} issued` });
  } catch (err) { return periodFailed(res, err, 'issue the invoice'); }
});

// PUT /api/invoices/period/cycle { client_id, cycle: week|month }: a merchant's invoices weekly or monthly (D99, admins)
router.put('/period/cycle', async (req, res) => {
  try {
    if (req.user?.role !== 'admin') return res.status(403).json({ success: false, code: 'ADMIN_ONLY', message: 'Only an admin can change this' });
    const clientId = parseInt(req.body?.client_id, 10);
    const cycle = await setMerchantCycle(req.tenantId, clientId, String(req.body?.cycle || ''), req.user?.id || null);
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'period_invoice.cycle', entityType: 'client', entityId: clientId, newValue: { cycle } });
    return res.json({ success: true, data: { client_id: clientId, cycle } });
  } catch (err) { return periodFailed(res, err, 'save it'); }
});

// GET /api/invoices/period/:id: one period invoice, its lines and payments
router.get('/period/:id', async (req, res) => {
  try {
    const data = await periodInvoice(req.tenantId, parseInt(req.params.id, 10));
    // What the merchant's balance can pay on it now (Velora, Nov 19 2026): Record payment › From the balance
    data.balance_room = data.left > 0.004 && data.client_id
      ? await balanceRoom(req.tenantId, data.client_id, data.lines.filter(l => l.left > 0.004).map(l => l.id)).catch(() => null) : null;
    return res.json({ success: true, data });
  } catch (err) { return periodFailed(res, err, 'load the invoice'); }
});

// POST /api/invoices/period/:id/payment { amount, method, reference, notes }: pays its lines oldest first (D102)
router.post('/period/:id/payment', async (req, res) => {
  try {
    const method = req.body?.method ? String(req.body.method) : null;
    if (method && method !== BALANCE_METHOD && !PERIOD_PAY_METHODS.includes(method)) return res.status(400).json({ success: false, code: 'BAD_METHOD', message: 'Choose how it was paid' });
    const out = await recordPeriodPayment(req.tenantId, parseInt(req.params.id, 10), {
      amount: req.body?.amount, method, reference: req.body?.reference ? String(req.body.reference).trim() : null,
      notes: req.body?.notes ? String(req.body.notes).trim() : null, userId: req.user?.id || null,
    });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'period_invoice.payment_recorded', entityType: 'period_invoice', entityId: out.invoice.id,
      newValue: { number: out.invoice.number, amount: Math.round(parseFloat(req.body?.amount) * 100) / 100, method, reference: req.body?.reference || null, lines: out.lines, left: out.invoice.left } });
    return res.json({ success: true, data: out.invoice });
  } catch (err) { return periodFailed(res, err, 'record the payment'); }
});

// POST /api/invoices/period/:id/pdf { labels, lang }: its PDF
router.post('/period/:id/pdf', async (req, res) => {
  try {
    const { labels, lang } = wordsOf(req);
    const parts = await periodDocParts(req.tenantId, parseInt(req.params.id, 10));
    const pdf = await buildPeriodInvoicePdf({ ...parts, labels, lang });
    await saveDocWords(req.tenantId, { labels, lang, userId: req.user?.id || null }).catch(() => {});
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${parts.document.number}.pdf"`);
    return res.send(pdf);
  } catch (err) { return periodFailed(res, err, 'make the PDF'); }
});

// POST /api/invoices/period/:id/send { labels, lang, email, remind }: emails the PDF to the merchant (D105: Send; Remind)
router.post('/period/:id/send', async (req, res) => {
  try {
    const { labels, lang } = wordsOf(req);
    const remind = req.body?.remind === true;
    const parts = await periodDocParts(req.tenantId, parseInt(req.params.id, 10));
    const to = String(req.body?.email || parts.document.merchant.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ success: false, code: 'NO_EMAIL', message: 'This merchant has no email address' });
    const sent = await emailPeriodInvoice(req.tenantId, parts, { to, labels, lang, remind, manual: true });
    if (!sent.ok) return res.status(502).json({ success: false, code: 'NOT_SENT', message: 'The email could not be sent. Check the email settings.' });
    await saveDocWords(req.tenantId, { labels, lang, userId: req.user?.id || null }).catch(() => {});
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: remind ? 'period_invoice.reminded' : 'period_invoice.emailed', entityType: 'period_invoice',
      entityId: parts.document.id, newValue: { number: parts.document.number, email: to } });
    return res.json({ success: true, data: { email: to } });
  } catch (err) { return periodFailed(res, err, 'send the invoice'); }
});

// ── GET /api/invoices/:id/pdf — Authenticated PDF download
router.get('/:id/pdf', async (req, res) => {
  try {
    const tenantId = req.tenantId;
    const invoiceId = parseInt(req.params.id);

    const [invoice] = await query('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, tenantId]);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    const [tenant] = await query('SELECT name, email, phone, address, city, country, logo_url FROM tenants WHERE id = ?', [tenantId]);
    const [client] = await query('SELECT full_name, email, phone, address_line1, area, city, emirate FROM clients WHERE id = ?', [invoice.client_id]);
    const items = await query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoice.id]);
    const [order] = invoice.order_id
      ? await query(`SELECT order_number, ${await ensureOrderSourceColumns().then(ok => (ok ? 'reference_id' : 'NULL'), () => 'NULL')} AS reference_id, recipient_name, recipient_phone, recipient_address, payment_method FROM orders WHERE id = ?`, [invoice.order_id])
      : [null];

    let vatNumber = '';
    try { const finCfg = await getFinancialConfig(tenantId); vatNumber = finCfg.vatNumber || ''; } catch {}

    await generateInvoicePDF(res, { invoice, tenant, client, items, order, vatNumber, tenantId });
  } catch (err) {
    console.error('Invoice PDF error:', err);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate PDF' });
  }
});

// ── Generate next invoice number for tenant
// The highest INV-<n> so far, not the newest row: a credit note (CN-INV-0003) or a number in another
// format was read as 0 and handed out INV-0001 again, which the unique key then refused.
async function getNextInvoiceNumber(tenantId) {
  const [last] = await query(
    `SELECT MAX(CAST(SUBSTRING(invoice_number, 5) AS UNSIGNED)) AS n
     FROM invoices WHERE tenant_id = ? AND invoice_number REGEXP '^INV-[0-9]+$'`,
    [tenantId]
  );
  // Never below the company's floor: a company that started fresh (lib/company-reset.js) goes on after its old numbers
  const num = Math.max(Number(last?.n) || 0, await floorOf(tenantId, 'inv'));
  return `INV-${String(num + 1).padStart(4, '0')}`;
}

// INSERT with the next free number; two invoices created at the same moment can draw the same one
async function insertWithInvoiceNumber(tenantId, insert) {
  for (let attempt = 1; ; attempt++) {
    const invoiceNumber = await getNextInvoiceNumber(tenantId);
    try {
      const result = await insert(invoiceNumber);
      return { result, invoiceNumber };
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY' || attempt >= 5) throw err;
    }
  }
}

// ── Payment terms: an invoice is due this many days after it is issued (Settings › Delivery ›
// Billing; 15 when not set). Invoices used to have no due date, so none ever became Overdue.
export const DEFAULT_INVOICE_DUE_DAYS = 15;
export async function invoiceDueDays(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'invoice_due_days'", [tenantId]).catch(() => []);
  const n = parseInt(row?.value, 10);
  return Number.isInteger(n) && n >= 0 && n <= 365 ? n : DEFAULT_INVOICE_DUE_DAYS;
}

// ── Issued invoices past their due date are Overdue (run before invoices are listed or counted). A merchant's order fee
// made since period invoices started (release 2.1e-a) waits for its period invoice, which sets its due date.
export async function markOverdueInvoices(tenantId) {
  try {
    await ensurePeriodInvoiceSchema(); // invoices.period_invoice_id
    await execute(
      `UPDATE invoices SET status = 'overdue'
       WHERE tenant_id = ? AND status = 'sent' AND due_date IS NOT NULL AND due_date < CURDATE()
         AND COALESCE(invoice_type, 'invoice') <> 'credit_note'
         AND NOT (client_id IS NOT NULL AND period_invoice_id IS NULL AND created_at >= COALESCE(
           (SELECT STR_TO_DATE(s.\`value\`, '%Y-%m-%d') FROM settings s WHERE s.tenant_id = invoices.tenant_id AND s.\`key\` = 'period_invoices_from'), '9999-12-31'))`,
      [tenantId]
    );
  } catch (err) {
    console.error('[Invoices] overdue sweep:', err.message);
  }
}

// ── Once: open invoices issued before due dates existed get the default terms from their issue date
export async function backfillInvoiceDueDates() {
  const r = await execute(
    `UPDATE invoices SET due_date = DATE(DATE_ADD(created_at, INTERVAL ${DEFAULT_INVOICE_DUE_DAYS} DAY))
     WHERE due_date IS NULL AND status IN ('sent', 'partially_paid', 'overdue')
       AND COALESCE(invoice_type, 'invoice') <> 'credit_note'`
  );
  if (r.affectedRows) console.log(`[Invoices] ${r.affectedRows} open invoice(s) given a due date (${DEFAULT_INVOICE_DUE_DAYS} days after issue)`);
}

// ── Failed or returned deliveries: billed at the company's failed-delivery charge (Settings ›
// Delivery › Billing), a share of the fee; blank = not billed. An order's invoice is issued when it
// gets its driver, so one that then failed kept its full fee invoiced (the merchant billed 298.86
// for a parcel never delivered). An order with some parcels delivered (the rest failed or came
// back) was a delivery and keeps its invoice.
const PARTLY_DELIVERED = "EXISTS (SELECT 1 FROM packages p WHERE p.order_id = o.id AND p.status = 'delivered')";

export async function failedDeliveryChargePct(tenantId, clientId = null) {
  // A merchant's own charge (release 1.8c-a, D29) wins over the company's
  if (clientId) {
    const own = await merchantFailedChargePct(tenantId, clientId).catch(() => null);
    if (own != null) return own;
  }
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'failed_delivery_charge_pct'", [tenantId]).catch(() => []);
  const n = parseFloat(row?.value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 0;
}

// The failed-delivery charge for one order (once): pct of its fee after discount, VAT as on invoices
async function createFailedChargeInvoice(order, tenantId, createdBy, pct) {
  const [existing] = await query(
    `SELECT id FROM invoices WHERE order_id = ? AND tenant_id = ? AND invoice_type = 'failed_charge'
       AND status NOT IN ('void', 'cancelled')`,
    [order.id, tenantId]
  );
  if (existing) return existing;
  const base = Math.round(Math.max(0, (parseFloat(order.delivery_fee) || 0) - (parseFloat(order.discount) || 0)) * pct) / 100;
  if (!(base > 0)) return null;
  const [tenant] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]);
  let finConfig;
  try { finConfig = await getFinancialConfig(tenantId); } catch { finConfig = { vatEnabled: false, vatRate: 0 }; }
  let taxExempt = false;
  try {
    const [c] = await query('SELECT tax_exempt FROM clients WHERE id = ? AND tenant_id = ?', [order.client_id, tenantId]);
    taxExempt = c?.tax_exempt === 1;
  } catch {}
  const taxRate = (finConfig.vatEnabled && !taxExempt) ? (finConfig.vatRate || 0) : 0;
  const taxAmount = taxRate > 0 ? Math.round(base * (taxRate / 100) * 100) / 100 : 0;
  const dueDays = await invoiceDueDays(tenantId);
  const label = `Failed delivery charge (${pct}%) for order ${order.order_number}`;
  const { result, invoiceNumber } = await insertWithInvoiceNumber(tenantId, (number) => execute(
    `INSERT INTO invoices (tenant_id, order_id, invoice_number, client_id,
      subtotal, discount_amount, tax_rate, tax_amount, total_amount,
      currency, status, payment_method, notes, created_by, due_date, invoice_type)
     VALUES (?,?,?,?, ?,0,?,?,?, ?,'sent',?,?,?, DATE_ADD(CURDATE(), INTERVAL ? DAY), 'failed_charge')`,
    [tenantId, order.id, number, order.client_id,
     base, taxRate, taxAmount, Math.round((base + taxAmount) * 100) / 100,
     tenant?.currency || 'AED', order.payment_method || 'cod', label, createdBy || null, dueDays]
  ));
  await execute(
    `INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total) VALUES (?, 'custom', ?, 1, ?, ?)`,
    [result.insertId, label, base, base]
  );
  return { id: result.insertId, invoice_number: invoiceNumber };
}

/**
 * Bring failed / returned orders' invoices in line with that charge: the unpaid full invoice is
 * voided and, when the company charges for failed deliveries, the charge is issued in its place.
 * An invoice with a payment on it is left for the team. One order (orderId), or all of a tenant's
 * (run before invoices are listed, so every path that fails an order is covered).
 */
export async function applyFailedDeliveryBilling(tenantId, { orderId = null, userId = null } = {}) {
  try {
    const rows = await query(
      `SELECT i.id, i.order_id FROM invoices i
       JOIN orders o ON o.id = i.order_id AND o.tenant_id = i.tenant_id
       WHERE i.tenant_id = ? AND o.status IN ('failed', 'returned')
         AND COALESCE(i.invoice_type, 'invoice') = 'invoice'
         AND i.status IN ('draft', 'sent', 'overdue') AND COALESCE(i.amount_paid, 0) = 0
         AND NOT ${PARTLY_DELIVERED}
         ${orderId ? 'AND i.order_id = ?' : ''}`,
      orderId ? [tenantId, orderId] : [tenantId]
    );
    if (!rows.length) return 0;
    for (const r of rows) {
      const upd = await execute(
        `UPDATE invoices SET voided_at = IF(status = 'draft', NULL, NOW()), status = 'void', notes = TRIM(CONCAT(COALESCE(notes, ''), ' ', ?))
         WHERE id = ? AND tenant_id = ? AND status IN ('draft', 'sent', 'overdue') AND COALESCE(amount_paid, 0) = 0`,
        ['Voided: the delivery failed.', r.id, tenantId]
      );
      if (!upd.affectedRows) continue;
      const [order] = await query('SELECT * FROM orders WHERE id = ? AND tenant_id = ?', [r.order_id, tenantId]);
      if (!order) continue;
      const pct = await failedDeliveryChargePct(tenantId, order.client_id); // the merchant's own, else the company's
      if (pct > 0) await createFailedChargeInvoice(order, tenantId, userId, pct);
    }
    return rows.length;
  } catch (err) {
    console.error('[Invoices] failed-delivery billing:', err.message);
    return 0;
  }
}

// ── Auto-create invoice from confirmed order (exported for orders.js to use)
async function createInvoiceFromOrder(orderId, tenantId, createdBy) {
  try {
    // Finance waits for Closed (Velora, Nov 19 2026; lib/order-close.js): with the company's setting on, an order's invoice
    // (or a return's failed delivery charge) is made when the order is closed, so Zoho Books gets it then
    const waitClose = await financeAfterClose(tenantId);
    if (waitClose) await ensureCloseSchema();
    const [order] = await query(
      `SELECT o.*, c.full_name as client_name, c.email as client_email 
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.id = ? AND o.tenant_id = ?`,
      [orderId, tenantId]
    );

    if (!order) return null;
    if (waitClose && !order.closed_at) return null;

    // A delivery that failed or came back is billed at the company's failed-delivery charge, if any
    // (one with some parcels delivered is billed as a delivery)
    if (['failed', 'returned'].includes(order.status)) {
      const [partly] = await query("SELECT id FROM packages WHERE order_id = ? AND status = 'delivered' LIMIT 1", [order.id]);
      if (!partly) {
        const pct = await failedDeliveryChargePct(tenantId, order.client_id);
        return pct > 0 ? createFailedChargeInvoice(order, tenantId, createdBy, pct) : null;
      }
    }

    // Check if invoice already exists (a voided one doesn't count: an order cancelled and then
    // reopened is billed again; nor does a failed-delivery charge: a retried order that is then
    // delivered is billed for the delivery)
    const [existing] = await query(
      `SELECT id FROM invoices WHERE order_id = ? AND tenant_id = ?
         AND status NOT IN ('void', 'cancelled') AND COALESCE(invoice_type, 'invoice') = 'invoice'`,
      [orderId, tenantId]
    );
    if (existing) return existing;

    // Get tenant info
    const [tenant] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]);
    const currency = tenant?.currency || 'AED';

    // Build invoice from order details — use real VAT from tenant config (#61)
    const subtotal = order.delivery_fee || 0;
    const discountAmount = order.discount || 0;

    // Read financial config for VAT
    let finConfig;
    try { finConfig = await getFinancialConfig(tenantId); } catch { finConfig = { vatEnabled: false, vatRate: 0 }; }

    // #88 — Tax-exempt client handling
    let clientTaxExempt = false;
    try {
      const [clientInfo] = await query('SELECT tax_exempt FROM clients WHERE id = ? AND tenant_id = ?', [order.client_id, tenantId]);
      clientTaxExempt = clientInfo?.tax_exempt === 1;
    } catch {}

    const taxRate = (finConfig.vatEnabled && !clientTaxExempt) ? (finConfig.vatRate || 0) : 0;
    const taxableBase = Math.max(0, subtotal - discountAmount);
    const taxAmount = taxRate > 0 ? Math.round(taxableBase * (taxRate / 100) * 100) / 100 : 0;
    const totalAmount = taxableBase + taxAmount;

    // Issued at once (shown as "Issued"), due after the company's payment terms
    const dueDays = await invoiceDueDays(tenantId);
    const { result, invoiceNumber } = await insertWithInvoiceNumber(tenantId, (number) => execute(
      `INSERT INTO invoices (tenant_id, order_id, invoice_number, client_id,
        subtotal, discount_amount, tax_rate, tax_amount, total_amount,
        currency, status, payment_method, created_by, due_date)
       VALUES (?,?,?,?, ?,?,?,?,?, ?,?,?,?, DATE_ADD(CURDATE(), INTERVAL ? DAY))`,
      [tenantId, orderId, number, order.client_id,
       subtotal, discountAmount, taxRate, taxAmount, totalAmount,
       currency, 'sent', order.payment_method || 'cod', createdBy || null, dueDays]
    ));

    const invoiceId = result.insertId;

    // Add delivery fee as line item
    await execute(
      `INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total)
       VALUES (?,?,?,?,?,?)`,
      [invoiceId, 'delivery', `Delivery for order ${order.order_number}`, 1, subtotal, subtotal]
    );
    // An order with extra charges (release 1.6c): the delivery line is the fee before them, each extra its own line
    await splitNewInvoice(tenantId, invoiceId, orderId);

    // Add discount if present
    if (discountAmount > 0) {
      await execute(
        `INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total, discount)
         VALUES (?,?,?,?,?,?,?)`,
        [invoiceId, 'discount', `Discount`, 1, 0, -discountAmount, discountAmount]
      );
    }
    // The fee was taken already (a sender at the counter, a receiver at the door: release 2.1s-a, D87): paid at once
    await payNewInvoiceIfFeeTaken(tenantId, orderId, createdBy || null);

    return { id: invoiceId, invoice_number: invoiceNumber };
  } catch (error) {
    console.error('Error creating invoice from order:', error);
    return null;
  }
}

// ── Expose for order routes to call
export { createInvoiceFromOrder, generatePublicToken };

// ── POST /api/invoices/generate-missing — retroactively create invoices for delivered orders without one
router.post('/generate-missing', async (req, res) => {
  try {
    // A failed order is missing its charge when its merchant's own charge, else the company's, is set (release 1.8c-a)
    await ensureMerchantChargeColumns();
    const companyPct = await failedDeliveryChargePct(req.tenantId);
    // Missing = no live invoice of the kind the order's status calls for, as createInvoiceFromOrder
    // sees it: a failed-delivery charge counts only while the order is failed / returned (a retried
    // order that was then delivered is still owed its delivery invoice)
    const orders = await query(
      `SELECT o.id FROM orders o
       LEFT JOIN invoices i ON i.order_id = o.id AND i.tenant_id = o.tenant_id
         AND i.status NOT IN ('void', 'cancelled')
         AND (COALESCE(i.invoice_type, 'invoice') = 'invoice' OR (i.invoice_type = 'failed_charge' AND o.status IN ('failed', 'returned')))
       WHERE o.tenant_id = ?
         AND (o.status IN ('confirmed','assigned','accepted','pickup_assigned','picked_up','in_transit','delivery_assigned','out_for_delivery','delivered')
              OR (o.status IN ('failed','returned') AND (COALESCE((SELECT c.failed_charge_pct FROM clients c WHERE c.id = o.client_id AND c.tenant_id = o.tenant_id), ?) > 0 OR ${PARTLY_DELIVERED})))
         AND i.id IS NULL
       ORDER BY o.id`,
      [req.tenantId, companyPct]
    );

    let created = 0, failed = 0;
    for (const o of orders) {
      try {
        const inv = await createInvoiceFromOrder(o.id, req.tenantId, req.user?.id);
        if (inv) created++;
        else failed++;
      } catch { failed++; }
    }

    return res.json({
      success: true,
      message: `Generated ${created} invoice(s)${failed ? `, ${failed} failed` : ''}`,
      data: { created, failed, total_missing: orders.length },
    });
  } catch (err) {
    console.error('[Invoices] Generate missing error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate missing invoices' });
  }
});

// ── GET /api/invoices/stats
router.get('/stats', async (req, res) => {
  try {
    const t = req.tenantId;
    await applyFailedDeliveryBilling(t, { userId: req.user?.id });
    await markOverdueInvoices(t);
    const [stats] = await query(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status = 'paid' THEN total_amount ELSE 0 END) as total_paid,
        SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) as paid_count,
        SUM(CASE WHEN status IN ('draft','sent') THEN total_amount ELSE 0 END) as total_pending,
        SUM(CASE WHEN status IN ('draft','sent') THEN 1 ELSE 0 END) as pending_count,
        SUM(CASE WHEN status = 'overdue' THEN total_amount ELSE 0 END) as total_overdue,
        SUM(CASE WHEN status = 'overdue' THEN 1 ELSE 0 END) as overdue_count,
        SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) as void_count
      FROM invoices WHERE tenant_id = ?
    `, [t]);
    res.json({ success: true, data: stats });
  } catch (error) {
    console.error('Invoice stats error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── GET /api/invoices — list invoices with pagination & filters
router.get('/', async (req, res) => {
  try {
    const t = req.tenantId;
    await applyFailedDeliveryBilling(t, { userId: req.user?.id });
    await markOverdueInvoices(t);
    const { 
      status, client_id, from_date, to_date, search, page = 1, limit = 20 
    } = req.query;
    
    let where = 'WHERE i.tenant_id = ?';
    const params = [t];

    if (status) { where += ' AND i.status = ?'; params.push(status); }
    if (client_id) { where += ' AND i.client_id = ?'; params.push(client_id); }
    if (from_date) { where += ' AND DATE(i.created_at) >= ?'; params.push(from_date); }
    if (to_date) { where += ' AND DATE(i.created_at) <= ?'; params.push(to_date); }
    if (search) {
      where += ' AND (i.invoice_number LIKE ? OR c.full_name LIKE ? OR o.order_number LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM invoices i 
       LEFT JOIN clients c ON i.client_id = c.id
       LEFT JOIN orders o ON i.order_id = o.id
       ${where}`, params
    );

    const pg = parseInt(page); 
    const lm = parseInt(limit);
    const offset = (pg - 1) * lm;

    const invoices = await query(`
      SELECT i.*,
        c.full_name as client_name, c.email as client_email,
        o.order_number, o.recipient_name, o.status as order_status
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      LEFT JOIN orders o ON i.order_id = o.id
      ${where}
      ORDER BY i.created_at DESC
      LIMIT ${lm} OFFSET ${offset}
    `, params);

    res.json({ 
      success: true, 
      data: invoices, 
      pagination: { 
        page: pg, 
        limit: lm, 
        total, 
        totalPages: Math.ceil(total / lm) 
      } 
    });
  } catch (error) {
    console.error('List invoices error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── GET /api/invoices/:id — get single invoice with items
// ═══════════════════════════════════════════════════════════════
// Finance › Credit notes (Nov 22 2026, lib/credit-notes.js): every credit note with where it went, and what a shipper can
// still be credited on. Staff, not drivers. Making one stays POST /:id/credit-note (admins)
// ═══════════════════════════════════════════════════════════════

router.get('/credit-notes', async (req, res) => {
  try {
    if (req.user?.role === 'driver') return res.status(403).json({ success: false, code: 'STAFF_ONLY', message: 'Not allowed' });
    return res.json({ success: true, data: await listCreditNotes(req.tenantId) });
  } catch (err) {
    console.error('[Invoices] credit notes:', err.message);
    return res.status(500).json({ success: false, message: 'Couldn’t load the credit notes' });
  }
});

router.get('/credit-notes/options', async (req, res) => {
  try {
    if (req.user?.role === 'driver') return res.status(403).json({ success: false, code: 'STAFF_ONLY', message: 'Not allowed' });
    const clientId = /^\d+$/.test(String(req.query.client_id || '')) ? Number(req.query.client_id) : null;
    return res.json({ success: true, data: await creditOptions(req.tenantId, clientId) });
  } catch (err) {
    console.error('[Invoices] credit options:', err.message);
    return res.status(500).json({ success: false, message: 'Couldn’t load what can be credited' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const [invoice] = await query(`
      SELECT i.*,
        c.full_name as client_name, c.email as client_email, c.phone as client_phone,
        o.order_number, o.recipient_name, o.recipient_phone, o.recipient_address
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      LEFT JOIN orders o ON i.order_id = o.id
      WHERE i.id = ? AND i.tenant_id = ?
    `, [req.params.id, req.tenantId]);

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    const items = await query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoice.id]);
    invoice.items = items;

    res.json({ success: true, data: invoice });
  } catch (error) {
    console.error('Get invoice error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── POST /api/invoices — manually create invoice
router.post('/', async (req, res) => {
  try {
    const {
      client_id, order_id, items = [], notes, payment_method,
      discount_amount = 0, discount_type = 'fixed',
      tax_rate = 0, due_date, currency,
    } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one line item required' });
    }

    let curr = currency;
    if (!curr) {
      const [tenant] = await query('SELECT currency FROM tenants WHERE id = ?', [req.tenantId]);
      curr = tenant?.currency || 'AED';
    }

    // Calculate totals from items
    const subtotal = items.reduce(
      (sum, item) => sum + (parseFloat(item.unit_price) || 0) * (parseInt(item.quantity) || 1), 0
    );
    const discAmt = Math.max(0, parseFloat(discount_amount) || 0);
    const rate    = Math.max(0, parseFloat(tax_rate) || 0);
    const taxAmt  = rate > 0 ? (subtotal - discAmt) * (rate / 100) : 0;
    const total   = Math.max(0, subtotal - discAmt + taxAmt);

    const { result, invoiceNumber } = await insertWithInvoiceNumber(req.tenantId, (number) => execute(
      `INSERT INTO invoices
         (tenant_id, order_id, invoice_number, client_id,
          subtotal, discount_amount, discount_type, tax_rate, tax_amount, total_amount,
          currency, status, payment_method, notes, due_date, created_by)
       VALUES (?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?,?)`,
      [req.tenantId, order_id || null, number, client_id || null,
       subtotal, discAmt, discount_type, rate, taxAmt, total,
       curr, 'draft', payment_method || null, notes || null, due_date || null, req.user.id]
    ));

    const invoiceId = result.insertId;

    for (const item of items) {
      const qty       = Math.max(1, parseInt(item.quantity) || 1);
      const unitPrice = parseFloat(item.unit_price) || 0;
      await execute(
        `INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total)
         VALUES (?,?,?,?,?,?)`,
        [invoiceId, item.item_type || 'custom', item.description || 'Service', qty, unitPrice, qty * unitPrice]
      );
    }

    const [invoice] = await query('SELECT * FROM invoices WHERE id = ?', [invoiceId]);
    invoice.items   = await query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoiceId]);

    return res.status(201).json({ success: true, data: invoice, message: `Invoice ${invoiceNumber} created` });
  } catch (err) {
    console.error('Create invoice error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create invoice' });
  }
});

// ── PATCH /api/invoices/:id/status — update invoice status
// Mark paid records the rest of the invoice as paid (a dated payment the merchant statement shows);
// an invoice with money on it can only be marked paid (a credit note corrects it). Issuing a draft and
// voiding are dated too.
router.patch('/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = ['draft', 'sent', 'paid', 'overdue', 'void', 'cancelled'];

    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: status === 'partially_paid' ? 'Use Record payment for a part payment' : 'Invalid status' });
    }

    const [invoice] = await query(
      'SELECT id, status, due_date, total_amount, COALESCE(amount_paid, 0) AS amount_paid, invoice_type, payment_method FROM invoices WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    if (invoice.status === status && status !== 'paid') {
      return res.json({ success: true, message: `Invoice marked as ${status}`, data: { id: req.params.id, status } });
    }
    await ensureInvoiceLedgerSchema();
    const money = (await invoiceMoney(req.tenantId, [invoice.id])).get(invoice.id);
    const hasMoney = ['paid', 'partially_paid'].includes(invoice.status) || parseFloat(invoice.amount_paid) > 0 || money.paid !== 0;
    if (hasMoney && status !== 'paid') {
      return res.status(409).json({ success: false, code: 'HAS_PAYMENTS', message: 'This invoice has payments on it, so it can’t be changed. Issue a credit note instead.' });
    }

    if (status === 'paid') {
      // The rest of the invoice (after payments and credit notes) is paid now
      const rest = Math.round(Math.max(0, parseFloat(invoice.total_amount) - money.paid - money.credited) * 100) / 100;
      if (rest > 0 && invoice.invoice_type !== 'credit_note') {
        await addInvoicePayment(null, { tenantId: req.tenantId, invoiceId: invoice.id, source: 'status', amount: rest, method: invoice.payment_method, userId: req.user?.id || null, notes: 'Marked paid' });
      }
      await execute(
        `UPDATE invoices SET issued_at = IF(status = 'draft', NOW(), issued_at),
           status = 'paid', paid_at = NOW(), amount_paid = COALESCE(amount_paid, 0) + ? WHERE id = ? AND tenant_id = ?`,
        [invoice.invoice_type === 'credit_note' ? 0 : rest, invoice.id, req.tenantId]
      );
      await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'invoice.marked_paid', entityType: 'invoice', entityId: invoice.id, newValue: { rest } }).catch(() => {});
    } else {
      const voiding = ['void', 'cancelled'].includes(status);
      await execute(
        // (MySQL assigns left to right: the dated columns read the old status, so they come first)
        `UPDATE invoices SET
           voided_at = ${voiding ? "IF(status = 'draft', NULL, NOW())" : 'NULL'},
           issued_at = IF(status = 'draft' AND ? NOT IN ('draft', 'void', 'cancelled'), NOW(), issued_at),
           status = ?, paid_at = NULL
         WHERE id = ? AND tenant_id = ?`,
        [status, status, invoice.id, req.tenantId]
      );
    }
    // Issued without a due date (a draft): due after the payment terms from today
    if (status === 'sent' && !invoice.due_date) {
      await execute('UPDATE invoices SET due_date = DATE_ADD(CURDATE(), INTERVAL ? DAY) WHERE id = ?',
        [await invoiceDueDays(req.tenantId), req.params.id]);
    }

    res.json({ 
      success: true, 
      message: `Invoice marked as ${status}`,
      data: { id: req.params.id, status }
    });
  } catch (error) {
    console.error('Update invoice status error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── DELETE /api/invoices/:id
router.delete('/:id', async (req, res) => {
  try {
    const [invoice] = await query(
      'SELECT id, status, COALESCE(amount_paid, 0) AS amount_paid FROM invoices WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }
    // Paid or part paid invoices (and credit notes) stay: the merchant's statement is built from them
    await ensureInvoiceLedgerSchema();
    const money = (await invoiceMoney(req.tenantId, [invoice.id])).get(invoice.id);
    if (['paid', 'partially_paid'].includes(invoice.status) || parseFloat(invoice.amount_paid) > 0 || money.paid !== 0) {
      return res.status(409).json({ success: false, code: 'HAS_PAYMENTS', message: 'A paid invoice can’t be deleted. Issue a credit note instead.' });
    }

    await execute('DELETE FROM invoice_items WHERE invoice_id = ?', [req.params.id]);
    await execute('DELETE FROM invoices WHERE id = ?', [req.params.id]);

    res.json({ success: true, message: 'Invoice deleted' });
  } catch (error) {
    console.error('Delete invoice error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #76 — REFUND & CANCELLATION FINANCIAL ADJUSTMENT
// ═══════════════════════════════════════════════════════════════

router.post('/refund', async (req, res) => {
  try {
    const { order_id, invoice_id, amount, reason, refund_method } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ success: false, message: 'Valid amount required' });

    let invoice = null;
    if (invoice_id) {
      [invoice] = await query('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [invoice_id, req.tenantId]);
    } else if (order_id) {
      [invoice] = await query('SELECT * FROM invoices WHERE order_id = ? AND tenant_id = ?', [order_id, req.tenantId]);
    }

    const refundAmount = invoice ? Math.min(parseFloat(amount), parseFloat(invoice.total_amount)) : parseFloat(amount);

    const result = await execute(
      `INSERT INTO refunds (tenant_id, order_id, invoice_id, amount, reason, refund_method, status, requested_by, created_at)
       VALUES (?,?,?,?,?,?,?,?, NOW())`,
      [req.tenantId, order_id || invoice?.order_id || null, invoice?.id || null,
       refundAmount, reason || '', refund_method || 'original', 'pending', req.user?.id]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'refund.created', entityType: 'refund', entityId: result.insertId,
      newValue: { amount: refundAmount, order_id, reason } });

    return res.status(201).json({ success: true, data: { id: result.insertId, amount: refundAmount, status: 'pending' } });
  } catch (err) {
    console.error('Refund error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create refund' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #85 — REFUND APPROVAL WORKFLOW
// ═══════════════════════════════════════════════════════════════

router.get('/refunds/list', async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    let where = 'r.tenant_id = ?';
    const params = [req.tenantId];
    if (status) { where += ' AND r.status = ?'; params.push(status); }

    const refunds = await query(
      `SELECT r.*, i.invoice_number, o.order_number, c.full_name as client_name
       FROM refunds r
       LEFT JOIN invoices i ON r.invoice_id = i.id
       LEFT JOIN orders o ON r.order_id = o.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE ${where} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), offset]
    );
    const [{ total }] = await query(`SELECT COUNT(*) as total FROM refunds r WHERE ${where}`, params);

    return res.json({ success: true, data: refunds, pagination: { page: parseInt(page), limit: parseInt(limit), total } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch refunds' });
  }
});

router.patch('/refunds/:id', async (req, res) => {
  try {
    const { action, notes } = req.body; // action: approve | reject
    if (!['approve', 'reject'].includes(action)) return res.status(400).json({ success: false, message: 'action must be approve or reject' });

    const [refund] = await query('SELECT * FROM refunds WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!refund) return res.status(404).json({ success: false, message: 'Refund not found' });
    if (refund.status !== 'pending') return res.status(400).json({ success: false, message: `Refund already ${refund.status}` });

    const newStatus = action === 'approve' ? 'approved' : 'rejected';

    await execute(
      'UPDATE refunds SET status = ?, approved_by = ?, approved_at = NOW(), notes = ? WHERE id = ?',
      [newStatus, req.user?.id, notes || null, refund.id]
    );

    // If approved and linked to invoice, create a credit note or adjust invoice
    if (action === 'approve' && refund.invoice_id) {
      const [inv] = await query('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [refund.invoice_id, req.tenantId]);
      const room = inv ? await creditRoom(req.tenantId, inv) : 0;
      if (inv && room > 0) {
        const cnAmount = Math.min(parseFloat(refund.amount), room); // credit notes never exceed what is left to credit
        const cnNumber = await nextCreditNoteNumber(req.tenantId, inv.invoice_number);
        await execute(
          `INSERT INTO invoices (tenant_id, order_id, invoice_number, client_id,
            subtotal, discount_amount, tax_rate, tax_amount, total_amount,
            currency, status, notes, created_by, invoice_type, original_invoice_id)
           VALUES (?,?,?,?, ?,?,?,?,?, ?,?,?,?,?,?)`,
          [req.tenantId, inv.order_id, cnNumber, inv.client_id,
           -cnAmount, 0, inv.tax_rate, -(cnAmount * (inv.tax_rate / 100) / (1 + inv.tax_rate / 100)),
           -cnAmount, inv.currency, 'paid', `Refund #${refund.id}: ${notes || refund.reason}`,
           req.user?.id, 'credit_note', inv.id]
        );
      }
    }

    // If approved, credit merchant wallet
    if (action === 'approve' && refund.order_id) {
      try {
        const [order] = await query('SELECT client_id FROM orders WHERE id = ?', [refund.order_id]);
        if (order?.client_id) {
          await execute('UPDATE wallets SET balance = balance - ? WHERE tenant_id = ? AND client_id = ?',
            [refund.amount, req.tenantId, order.client_id]);
        }
      } catch {}
    }

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: `refund.${action}d`, entityType: 'refund', entityId: refund.id,
      oldValue: { status: 'pending' }, newValue: { status: newStatus, amount: refund.amount } });

    return res.json({ success: true, message: `Refund ${newStatus}`, data: { id: refund.id, status: newStatus } });
  } catch (err) {
    console.error('Refund approval error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process refund' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #89 — CREDIT NOTES GENERATION
// ═══════════════════════════════════════════════════════════════

router.post('/:id/credit-note', async (req, res) => {
  try {
    // A credit note gives money back: admins only (Nov 19 2026, the invoice sheet's Credit note button)
    if (!(['admin', 'superadmin', 'super_admin'].includes(req.user?.role) || req.user?.permissions?.platform_owner || req.impersonatedBy)) {
      return res.status(403).json({ success: false, code: 'ADMIN_ONLY', message: 'Only an admin can make a credit note' });
    }
    const [original] = await query(
      'SELECT * FROM invoices WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!original) return res.status(404).json({ success: false, message: 'Invoice not found' });
    if (original.invoice_type === 'credit_note') {
      return res.status(400).json({ success: false, message: 'Cannot create credit note from another credit note' });
    }
    if (['draft', 'void', 'cancelled'].includes(original.status)) {
      return res.status(400).json({ success: false, code: 'NOT_ISSUED', message: 'Only an issued invoice can be credited' });
    }

    // At most what is left to credit on the invoice (its total less the credit notes already on it)
    const { amount, reason } = req.body;
    const room = await creditRoom(req.tenantId, original);
    if (!(room > 0)) return res.status(400).json({ success: false, code: 'FULLY_CREDITED', message: 'This invoice is already fully credited' });
    if (amount != null && amount !== '' && !(parseFloat(amount) > 0)) return res.status(400).json({ success: false, message: 'Enter an amount more than 0' });
    const creditAmount = Math.round((amount ? Math.min(parseFloat(amount), room) : room) * 100) / 100;

    const invoiceNumber = await nextCreditNoteNumber(req.tenantId, original.invoice_number);

    const result = await execute(
      `INSERT INTO invoices (tenant_id, order_id, invoice_number, client_id,
        subtotal, discount_amount, tax_rate, tax_amount, total_amount,
        currency, status, payment_method, notes, created_by, invoice_type, original_invoice_id)
       VALUES (?,?,?,?, ?,?,?,?,?, ?,?,?,?,?,?,?)`,
      [req.tenantId, original.order_id, invoiceNumber, original.client_id,
       -creditAmount, 0, original.tax_rate, -(creditAmount * (original.tax_rate / 100) / (1 + original.tax_rate / 100)),
       -creditAmount, original.currency, 'paid', original.payment_method,
       reason || `Credit note for ${original.invoice_number}`, req.user?.id, 'credit_note', original.id]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'invoice.credit_note', entityType: 'invoice', entityId: result.insertId, oldValue: { original_invoice: original.invoice_number }, newValue: { credit_note: invoiceNumber, amount: -creditAmount } });

    const [creditNote] = await query('SELECT * FROM invoices WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: creditNote, message: `Credit note ${invoiceNumber} created` });
  } catch (err) {
    console.error('Credit note error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create credit note' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #90 — INVOICE EMAIL DELIVERY
// ═══════════════════════════════════════════════════════════════

router.post('/:id/send-email', async (req, res) => {
  try {
    const [invoice] = await query(
      `SELECT i.*, c.email as client_email, c.full_name as client_name
       FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
       WHERE i.id = ? AND i.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    const email = req.body.email || invoice.client_email;
    if (!email) return res.status(400).json({ success: false, message: 'No email address available' });

    // Try to use the email service
    try {
      const { sendEmail: send, getTenantBranding } = await import('../lib/email.js');
      const branding = await getTenantBranding(req.tenantId);
      await send({
        to: email,
        subject: `Invoice ${invoice.invoice_number} — ${branding?.name || 'Delivery Service'}`,
        html: `<h2>Invoice ${invoice.invoice_number}</h2>
               <p>Dear ${invoice.client_name || 'Customer'},</p>
               <p>Please find your invoice details:</p>
               <table><tr><td>Subtotal:</td><td>${invoice.currency} ${invoice.subtotal}</td></tr>
               ${invoice.tax_amount > 0 ? `<tr><td>VAT (${invoice.tax_rate}%):</td><td>${invoice.currency} ${invoice.tax_amount}</td></tr>` : ''}
               <tr><td><strong>Total:</strong></td><td><strong>${invoice.currency} ${invoice.total_amount}</strong></td></tr></table>
               <p>Status: ${invoice.status}</p>
               <p>Thank you for your business.</p>`,
      }, req.tenantId);
    } catch (emailErr) {
      console.error('Email send failed:', emailErr.message);
      return res.status(500).json({ success: false, message: 'Email delivery failed — check SMTP settings' });
    }

    // Emailing a draft issues it: 'sent', due after the payment terms if it has no due date
    if (invoice.status === 'draft') {
      await execute(
        'UPDATE invoices SET status = ?, due_date = COALESCE(due_date, DATE_ADD(CURDATE(), INTERVAL ? DAY)) WHERE id = ?',
        ['sent', await invoiceDueDays(req.tenantId), invoice.id]
      );
    }

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'invoice.email_sent', entityType: 'invoice', entityId: invoice.id, newValue: { email } });

    return res.json({ success: true, message: `Invoice emailed to ${email}` });
  } catch (err) {
    console.error('Invoice email error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send invoice email' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #91 — INVOICE AGING REPORT
// ═══════════════════════════════════════════════════════════════

router.get('/aging/report', async (req, res) => {
  try {
    // Failed deliveries at the company's charge; auto-flag overdue invoices (issued ones: a draft hasn't been sent to anyone)
    await applyFailedDeliveryBilling(req.tenantId, { userId: req.user?.id });
    await markOverdueInvoices(req.tenantId);

    const aging = await query(
      `SELECT
         SUM(CASE WHEN due_date IS NULL OR due_date >= CURDATE() THEN total_amount ELSE 0 END) as current_amount,
         SUM(CASE WHEN due_date < CURDATE() AND due_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY) THEN total_amount ELSE 0 END) as days_30,
         SUM(CASE WHEN due_date < DATE_SUB(CURDATE(), INTERVAL 30 DAY) AND due_date >= DATE_SUB(CURDATE(), INTERVAL 60 DAY) THEN total_amount ELSE 0 END) as days_60,
         SUM(CASE WHEN due_date < DATE_SUB(CURDATE(), INTERVAL 60 DAY) AND due_date >= DATE_SUB(CURDATE(), INTERVAL 90 DAY) THEN total_amount ELSE 0 END) as days_90,
         SUM(CASE WHEN due_date < DATE_SUB(CURDATE(), INTERVAL 90 DAY) THEN total_amount ELSE 0 END) as over_90,
         COUNT(CASE WHEN status = 'overdue' THEN 1 END) as overdue_count,
         COALESCE(SUM(CASE WHEN status = 'overdue' THEN total_amount ELSE 0 END), 0) as overdue_total
       FROM invoices WHERE tenant_id = ? AND status NOT IN ('paid','void','cancelled')`,
      [req.tenantId]
    );

    const overdueInvoices = await query(
      `SELECT i.*, c.full_name as client_name, DATEDIFF(CURDATE(), i.due_date) as days_overdue
       FROM invoices i LEFT JOIN clients c ON i.client_id = c.id
       WHERE i.tenant_id = ? AND i.status = 'overdue'
       ORDER BY i.due_date ASC LIMIT 50`,
      [req.tenantId]
    );

    return res.json({ success: true, data: { buckets: aging[0] || {}, overdue_invoices: overdueInvoices } });
  } catch (err) {
    console.error('Invoice aging error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate aging report' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #80 — SETTLEMENT INVOICE (auto-generate from settlement)
// ═══════════════════════════════════════════════════════════════

router.post('/from-settlement', async (req, res) => {
  try {
    const { settlement_id, period_start, period_end, order_count, gross_amount, commission, net_paid, reference } = req.body;
    if (!gross_amount) return res.status(400).json({ success: false, message: 'gross_amount required' });

    const [tenant] = await query('SELECT currency FROM tenants WHERE id = ?', [req.tenantId]);

    const { result, invoiceNumber } = await insertWithInvoiceNumber(req.tenantId, (number) => execute(
      `INSERT INTO invoices (tenant_id, invoice_number, subtotal, discount_amount, tax_rate, tax_amount, total_amount,
        currency, status, notes, created_by, invoice_type)
       VALUES (?,?,?,?,?,?,?, ?,?,?,?,?)`,
      [req.tenantId, number, gross_amount, commission || 0, 0, 0, net_paid || gross_amount,
       tenant?.currency || 'AED', 'paid', `Settlement invoice. Period: ${period_start || '?'} — ${period_end || '?'}. Orders: ${order_count || 0}. Ref: ${reference || ''}`,
       req.user?.id, 'invoice']
    ));

    // Add line items
    await execute(
      'INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total) VALUES (?,?,?,?,?,?)',
      [result.insertId, 'delivery', `Delivery services (${order_count || 0} orders)`, order_count || 1, gross_amount, gross_amount]
    );
    if (commission > 0) {
      await execute(
        'INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total, discount) VALUES (?,?,?,?,?,?,?)',
        [result.insertId, 'discount', 'Platform commission', 1, 0, -commission, commission]
      );
    }

    return res.status(201).json({ success: true, data: { id: result.insertId, invoice_number: invoiceNumber }, message: `Settlement invoice ${invoiceNumber} created` });
  } catch (err) {
    console.error('Settlement invoice error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create settlement invoice' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #92 — PAYMENT-TO-INVOICE RECONCILIATION
// ═══════════════════════════════════════════════════════════════

// GET /api/invoices/:id/balance-room: what the merchant's balance can pay on this invoice now (Velora, Nov 19 2026)
router.get('/:id/balance-room', async (req, res) => {
  try {
    const [inv] = await query('SELECT id, client_id FROM invoices WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!inv) return res.status(404).json({ success: false, message: 'Invoice not found' });
    return res.json({ success: true, data: { balance_room: inv.client_id ? await balanceRoom(req.tenantId, inv.client_id, [inv.id]) : 0 } });
  } catch (err) {
    console.error('[Invoices] balance room:', err.message);
    return res.status(500).json({ success: false, message: 'Couldn\'t read the balance' });
  }
});

/**
 * An order invoice paid from the merchant's balance (Velora, Nov 19 2026; lib/balance-pay.js): at most what is left on
 * it and what the balance holds; the payment row (source 'balance') and the debt the next payout takes, in one transaction.
 */
async function payInvoiceFromBalance(tenantId, invoice, { amount, reference, notes, userId }) {
  await balanceRoom(tenantId, invoice.client_id, []); // the tables it needs, made before anything is locked
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[inv]] = await conn.query('SELECT id, client_id, invoice_number, total_amount, status FROM invoices WHERE id = ? AND tenant_id = ? FOR UPDATE', [invoice.id, tenantId]);
    const money = (await invoiceMoney(tenantId, [inv.id])).get(Number(inv.id)) || { paid: 0, credited: 0 };
    const left = Math.round((parseFloat(inv.total_amount) - money.paid - money.credited) * 100) / 100;
    if (left <= 0.004) throw new BalancePayError(400, 'PAID', 'This invoice is paid already');
    if (amount > left + 0.004) throw new BalancePayError(400, 'TOO_MUCH', `Only ${left.toFixed(2)} is left to pay on this invoice`);
    await checkBalance(conn, { tenantId, clientId: inv.client_id, invoiceIds: [inv.id], amount });
    await addInvoicePayment(conn, { tenantId, invoiceId: inv.id, source: 'balance', amount, method: BALANCE_METHOD, reference: reference || null,
      notes: notes || `Invoice ${inv.invoice_number}`, userId });
    const full = amount >= left - 0.004;
    await conn.query(
      `UPDATE invoices SET amount_paid = COALESCE(amount_paid, 0) + ?, status = ?, payment_method = ?, paid_at = ${full ? 'NOW()' : 'paid_at'} WHERE id = ? AND tenant_id = ?`,
      [amount, full ? 'paid' : 'partially_paid', BALANCE_METHOD, inv.id, tenantId]);
    await addBalanceDebt(conn, { tenantId, clientId: inv.client_id, amount, number: inv.invoice_number, userId });
    await conn.commit();
    const [after] = await query('SELECT amount_paid, status FROM invoices WHERE id = ? AND tenant_id = ?', [inv.id, tenantId]);
    return { amount_paid: Math.round(parseFloat(after.amount_paid) * 100) / 100, status: after.status };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

router.post('/:id/record-payment', async (req, res) => {
  try {
    const { amount, payment_method, reference, notes } = req.body;
    if (!amount || !(parseFloat(amount) > 0)) return res.status(400).json({ success: false, message: 'Valid amount required' });

    const [invoice] = await query('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
    if (['draft', 'void', 'cancelled'].includes(invoice.status) || invoice.invoice_type === 'credit_note') {
      return res.status(400).json({ success: false, code: 'NOT_PAYABLE', message: 'Only an issued invoice can take a payment' });
    }

    // A dated payment (the merchant statement shows it); amount_paid stays the running total
    await ensureInvoiceLedgerSchema();
    const paidNow = Math.round(parseFloat(amount) * 100) / 100;
    if (payment_method === BALANCE_METHOD) {
      try {
        const out = await payInvoiceFromBalance(req.tenantId, invoice, { amount: paidNow, reference, notes, userId: req.user?.id || null });
        await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'invoice.payment_recorded', entityType: 'invoice', entityId: invoice.id,
          newValue: { amount: paidNow, payment_method, reference, new_total_paid: out.amount_paid, status: out.status } });
        return res.json({ success: true, message: `Payment of ${paidNow} recorded from the balance. Invoice ${out.status}.`, data: out });
      } catch (e) {
        if (e instanceof BalancePayError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
        throw e;
      }
    }
    await addInvoicePayment(null, { tenantId: req.tenantId, invoiceId: invoice.id, source: 'payment', amount: paidNow, method: payment_method || null, reference: reference || null, notes: notes || null, userId: req.user?.id || null });
    const money = (await invoiceMoney(req.tenantId, [invoice.id])).get(invoice.id);
    const newPaid = Math.round((parseFloat(invoice.amount_paid || 0) + paidNow) * 100) / 100;
    const totalDue = parseFloat(invoice.total_amount);
    const newStatus = money.paid + money.credited >= totalDue - 0.004 ? 'paid' : 'partially_paid';

    await execute(
      'UPDATE invoices SET amount_paid = ?, status = ?, payment_method = ?, paid_at = ? WHERE id = ?',
      [newPaid, newStatus, payment_method || invoice.payment_method, newStatus === 'paid' ? new Date() : null, invoice.id]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'invoice.payment_recorded', entityType: 'invoice', entityId: invoice.id,
      newValue: { amount: paidNow, payment_method, reference, new_total_paid: newPaid, status: newStatus } });

    return res.json({ success: true, message: `Payment of ${paidNow} recorded. Invoice ${newStatus}.`, data: { amount_paid: newPaid, status: newStatus } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to record payment' });
  }
});

export default router;
export { publicRouter as invoicePublicRouter };
