/*
 * Merchant statement of account PDF (Clients › Statement, the merchant portal's Statement;
 * lib/merchant-statement.js).
 *
 * As the other PDFs (lib/driver-settlement-pdf.js): the words come from the page in the user's
 * language (`labels`), text goes through drawRich (Helvetica, Amiri for Arabic and Urdu), right to
 * left pages are mirrored. A header band, the balances, every line with the running balance, then
 * what makes up the balance now.
 *
 * Case credits (release 1.8f-f, R22): "Case 12: Missing cash on TRS-4688" from the page's labels kind.case_credit, case_line,
 * case_titles.*, memo.cases_plus and now.case_credits, English from lib/merchant-case-strings.js when a label is missing.
 * A blank currency prints the amount alone (C8).
 *
 * Net amount (owner, Nov 24 2026): the order lines' COD collected, delivery fee and net amount (the cash less the fee) side by
 * side, with their totals, and every money cell has a number (0.00, never blank). Nine columns need the page on its side
 * (landscape, as the driver statement since Nov 22). The cells are plain numbers and the currency is said once above the table.
 * Links made before this release keep their saved words, so the new words have their own fallbacks per language (NEW_WORDS).
 */
import PDFDocument from 'pdfkit';
import { drawRich, widthOfRich, registerArabicFonts } from './pdf-common.js';
import { moneyFmt, fmtDayText } from './report-pdf.js';
import { caseText } from './merchant-case-strings.js';

const NAVY = '#152748';
const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SUNKEN = '#f7f9fc';
const GREEN = '#15803d';
const RED = '#be123c';
const RTL_LANGS = ['ar', 'ur', 'fa', 'he'];

function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

const KIND_FALLBACK = {
  opening: 'Balance from the previous system', cod: 'COD collected', delivered: 'Delivered, no cash collected', cod_outside: 'COD paid out outside Traseallo', invoice: 'Delivery fee invoice', failed_charge: 'Failed delivery charge',
  credit_note: 'Credit note', void: 'Voided', payment: 'Payment', marked_paid: 'Marked paid', invoice_outside: 'Settled outside Traseallo',
  balance_pay: 'Taken from the balance',
  refund: 'Customer refund paid by the courier', payout: 'Payout',
};
// How a delivered order with no cash was paid (Nov 22 2026), from the page's labels paid.*
const PAID_FALLBACK = { paid_to_shipper: 'Paid to the shipper', no_cash: 'Nothing to collect', prepaid: 'Prepaid', bank_transfer: 'Bank transfer',
  card: 'Card', payment_link: 'Payment link', credit: 'Credit', wallet: 'Wallet' };
// The words this release adds, for statement links made before it (their saved labels lack them)
const NEW_WORDS = {
  en: { cod: 'COD collected', net: 'Net amount', amounts_in: 'Amounts in {{currency}}', net_note: 'Net amount is the cash collected less the delivery fee.' },
  ar: { cod: 'قيمة التحصيل', net: 'المبلغ الصافي', amounts_in: 'المبالغ بعملة {{currency}}', net_note: 'المبلغ الصافي هو قيمة التحصيل بعد خصم رسوم التوصيل.' },
  ur: { cod: 'وصول شدہ رقم', net: 'خالص رقم', amounts_in: 'رقوم {{currency}} میں', net_note: 'خالص رقم وصول شدہ رقم میں سے ڈلیوری فیس نکال کر بنتی ہے۔' },
  es: { cod: 'Cobrado contra reembolso', net: 'Monto neto', amounts_in: 'Importes en {{currency}}', net_note: 'El monto neto es lo cobrado menos la tarifa de entrega.' },
  fr: { cod: 'Montant encaissé', net: 'Montant net', amounts_in: 'Montants en {{currency}}', net_note: 'Le montant net est le montant encaissé moins les frais de livraison.' },
  pt: { cod: 'Valor cobrado', net: 'Valor líquido', amounts_in: 'Valores em {{currency}}', net_note: 'O valor líquido é o valor cobrado menos a taxa de entrega.' },
  tr: { cod: 'Tahsil edilen tutar', net: 'Net tutar', amounts_in: 'Tutarlar {{currency}} cinsinden', net_note: 'Net tutar, tahsil edilen tutardan teslimat ücreti düşülerek bulunur.' },
  sw: { cod: 'Kiasi kilichokusanywa', net: 'Kiasi halisi', amounts_in: 'Kiasi kwa {{currency}}', net_note: 'Kiasi halisi ni kiasi kilichokusanywa ukiondoa ada ya uwasilishaji.' },
  tl: { cod: 'Nakolektang halaga', net: 'Net na halaga', amounts_in: 'Mga halaga sa {{currency}}', net_note: 'Ang net na halaga ay ang nakolektang halaga bawas ang bayad sa delivery.' },
};
const PLAIN_KINDS = ['wrong_price', 'other']; // titles with a _plain form when there is no reference
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
/** The previous system's part of a payout line: its adjustments less the case credits it paid and plus the invoices paid
    from the balance it took (as lib/merchant-statement.js) */
const previousOf = (l) => round2((l.adjustments_applied || 0) - (l.case_credits_applied || 0) + (l.balance_paid_applied || 0) + (l.part_paid_applied || 0));

/** st: the merchantStatement() reply. Returns a Buffer. */
export function buildMerchantStatementPdf({ statement: st, labels, lang = 'en', generatedAt = Date.now() }) {
  const L = makeL(labels);
  const fmt = moneyFmt(st.currency || ''); // the company's currency or none, never a default (C8, M9)
  const money = (v, sh) => fmt(v, sh).trim();
  const signed = (v) => (v < 0 ? `- ${money(-v, false)}` : money(v, false));
  // A table cell: the number alone, 0.00 when there is nothing (the currency is said above the table, Nov 24 2026)
  const num = (v) => Math.abs(round2(v)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const signedNum = (v) => (round2(v) < 0 ? `- ${num(v)}` : num(v));
  const tz = st.timezone;
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const NEW = NEW_WORDS[String(lang).slice(0, 2)] || NEW_WORDS.en;
  const merchant = st.client.company_name || st.client.name || '';
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 40, bufferPages: true, info: { Title: `${L('title', 'Statement of account')} ${merchant}`, Author: st.company.name || 'Traseallo' } });
  const chunks = [];
  doc.on('data', ch => chunks.push(ch));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const hasAmiri = registerArabicFonts(doc);
  const fonts = (bold) => ({ font: bold ? 'Helvetica-Bold' : 'Helvetica', arabicFont: hasAmiri ? (bold ? 'Amiri-Bold' : 'Amiri') : undefined });
  const put = (text, x, y, { bold = false, size = 9, color = TEXT, ...o } = {}) => drawRich(doc, text, x, y, { ...fonts(bold), size, color, ...o });
  const L0 = 40;
  const W = doc.page.width - 80;
  const BOTTOM = doc.page.height - 50;
  const align = rtl ? 'right' : 'left';
  const startX = (x, w) => (rtl ? L0 + W - (x - L0) - w : x);
  const dayOf = (iso) => (iso ? fmtDayText(Date.parse(iso), tz, lang) : '');
  const dayKey = (key) => { const [y, m, d] = key.split('-').map(Number); return fmtDayText(Date.UTC(y, m - 1, d, 12), 'UTC', lang); };
  let y = 40;
  const ensure = (h) => { if (y + h > BOTTOM) { doc.addPage(); y = 40; } };

  // Header band
  doc.rect(0, 0, doc.page.width, 92).fill(NAVY);
  put(st.company.name || '', L0, 20, { size: 10, color: '#c7d7ee', width: W, align, single: true });
  put(`${L('title', 'Statement of account')} · ${merchant}`, L0, 36, { bold: true, size: 18, color: '#ffffff', width: W, align, single: true });
  const contact = [st.client.company_name && st.client.name ? st.client.name : '', st.client.phone, st.client.email].filter(Boolean).join(' · ');
  // One day (the statement's Day filter, Velora Nov 19 2026) prints the day alone
  const period = st.period.from === st.period.to ? dayKey(st.period.from) : L('period', '{{from}} to {{to}}', { from: dayKey(st.period.from), to: dayKey(st.period.to) });
  put([period, contact].filter(Boolean).join(' · '), L0, 64,
    { size: 9, color: '#cbd5e1', width: W, align, single: true });
  y = 108;

  // Balances
  const boxes = (items, h = 56) => {
    ensure(h + 14);
    const gap = 8;
    const bw = (W - gap * (items.length - 1)) / items.length;
    items.forEach((k, i) => {
      const x = startX(L0 + i * (bw + gap), bw);
      doc.roundedRect(x, y, bw, h, 6).fillAndStroke(k.fill || SUNKEN, LINE);
      put(String(k.label).toUpperCase(), x + 8, y + 8, { size: 6.5, color: MUTED, width: bw - 16, align, single: true });
      put(k.value, x + 8, y + 22, { bold: true, size: 13, color: k.color || TEXT, width: bw - 16, align, single: true });
      if (k.note) put(k.note, x + 8, y + h - 16, { size: 7, color: MUTED, width: bw - 16, align, single: true });
    });
    y += h + 12;
  };
  const sideNote = (v) => (v > 0.004 ? L('sign.owed_to_merchant', 'Owed to the merchant') : v < -0.004 ? L('sign.merchant_owes', 'The merchant owes') : L('sign.settled', 'Settled'));
  boxes([
    { label: L('box.opening', 'Opening balance'), value: signed(st.opening_balance), note: sideNote(st.opening_balance) },
    { label: L('box.credit', 'Credits'), value: money(st.totals.credit, false), color: GREEN },
    { label: L('box.debit', 'Debits'), value: money(st.totals.debit, false), color: RED },
    { label: L('box.closing', 'Closing balance'), value: signed(st.closing_balance), note: sideNote(st.closing_balance), fill: '#eef2f8' },
  ]);

  // Lines, with the currency the table's numbers are in (Nov 24 2026)
  put(L('lines', 'Transactions'), L0, y, { bold: true, size: 12, width: W, align, single: true });
  if (st.currency) put(L('amounts_in', NEW.amounts_in, { currency: st.currency }), L0, y + 3, { size: 8, color: MUTED, width: W, align: rtl ? 'left' : 'right', single: true });
  y += 20;
  const columns = [
    // Details carries the order's reference too now, so it takes the slack the money columns don't use:
    // measured at 7.8pt, a date needs 44pt and "AED 526.25" 42pt, which these widths still clear.
    // A serial and each order's delivery fee (owner, Nov 22 2026): the fee is shown only, its debit is the invoice line
    // Details wraps now (up to three lines) instead of being cut, so the other columns keep their old widths
    // COD collected, delivery fee and net amount side by side (owner, Nov 24 2026), the page on its side for room
    { label: L('col.serial', '#'), w: 0.45 },
    { label: L('col.date', 'Date'), w: 1.05 },
    { label: L('col.details', 'Details'), w: 3.6, wrap: true },
    { label: L('col.cod', NEW.cod), w: 1.05, right: true },
    { label: L('col.fee', 'Delivery fee'), w: 1.0, right: true },
    { label: L('col.net', NEW.net), w: 1.05, right: true },
    { label: L('col.credit', 'Credit'), w: 1.05, right: true },
    { label: L('col.debit', 'Debit'), w: 1.05, right: true },
    { label: L('col.balance', 'Balance'), w: 1.15, right: true },
  ];
  const cols = rtl ? [...columns].reverse() : columns;
  const total = cols.reduce((s, col) => s + col.w, 0);
  const widths = cols.map(col => (col.w / total) * W);
  const drawHead = () => {
    doc.rect(L0, y, W, 20).fill(SUNKEN);
    let x = L0;
    cols.forEach((col, i) => {
      put(String(col.label).toUpperCase(), x + 6, y + 6, { size: 6.5, color: MUTED, width: widths[i] - 12, align: col.right ? 'right' : align, single: true });
      x += widths[i];
    });
    y += 20;
  };
  // One line per cell and no wrapping: anything too long is cut with an ellipsis so it never runs
  // into the next column (Nov 21 2026, after the order reference made Details longer)
  const fit = (text, width, bold = false) => {
    const str = String(text ?? '').replace(/\s+/g, ' ').trim();
    const f = { ...fonts(bold), size: 7.8 };
    if (!str || widthOfRich(doc, str, f) <= width) return str;
    let lo = 0, hi = str.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (widthOfRich(doc, `${str.slice(0, mid).trimEnd()}…`, f) <= width) lo = mid; else hi = mid - 1;
    }
    return `${str.slice(0, lo).trimEnd()}…`;
  };
  // A wrapping cell (Details) takes up to three lines; the row grows to fit it (Nov 22 2026)
  const lines3 = (text, width, bold) => {
    const str = String(text ?? '').replace(/\s+/g, ' ').trim();
    const f = { ...fonts(bold), size: 7.8 };
    if (put(str, 0, 0, { size: 7.8, bold, width, align, measure: true }) <= 31) return str;
    let lo = 0, hi = str.length; // the longest start that still fits in three lines, then an ellipsis
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (put(`${str.slice(0, mid).trimEnd()}…`, 0, 0, { ...f, size: 7.8, bold, width, align, measure: true }) <= 31) lo = mid; else hi = mid - 1;
    }
    return `${str.slice(0, lo).trimEnd()}…`;
  };
  const row = (cells, { bold = false, colors = [] } = {}) => {
    const own = cells.map((_, i) => colors[i] || null);
    const cs = rtl ? [...cells].reverse() : cells;
    const cc = rtl ? own.reverse() : own;
    const texts = cs.map((cell, i) => (cols[i].wrap ? lines3(cell, widths[i] - 12, bold) : fit(cell, widths[i] - 12, bold)));
    const h = Math.max(20, ...cs.map((_, i) => (cols[i].wrap && texts[i]
      ? put(texts[i], 0, 0, { size: 7.8, bold, width: widths[i] - 12, align, measure: true }) + 11 : 20)));
    if (y + h > BOTTOM) { doc.addPage(); y = 40; drawHead(); }
    let x = L0;
    cs.forEach((cell, i) => {
      put(texts[i], x + 6, y + 6, { size: 7.8, bold, color: cc[i] || TEXT, width: widths[i] - 12, align: cols[i].right ? 'right' : align, ...(cols[i].wrap ? {} : { single: true }) });
      x += widths[i];
    });
    doc.moveTo(L0, y + h).lineTo(L0 + W, y + h).lineWidth(0.5).strokeColor(LINE).stroke();
    y += h;
  };
  const method = (m) => (m ? L(`method.${m}`, m) : '');
  // "Case 12: Missing cash on TRS-4688" (release 1.8f-f), or null when the case isn't known (the credit's note is shown)
  const caseLine = (l) => {
    if (l.case_number == null || !l.case_kind) return null;
    const ref = l.order_number || '';
    const key = PLAIN_KINDS.includes(l.case_kind) && !ref ? `${l.case_kind}_plain` : l.case_kind;
    const tv = { order: l.order_number || '', day: '', ref };
    const title = L(`case_titles.${key}`, caseText('en', `title_${key}`, tv), tv);
    const vars = { number: l.case_number, title };
    return L('case_line', caseText('en', 'case_line', vars), vars);
  };
  // The merchant's own order number (orders.reference_id), right after ours (owner, Nov 21 2026)
  const ordRef = (l) => (l.order_reference ? L('order_ref', 'Ref {{ref}}', { ref: l.order_reference }) : '');
  const details = (l) => {
    const kind = l.kind === 'payment' && l.source === 'status' ? 'marked_paid' : l.kind;
    const label = L(`kind.${kind}`, kind === 'case_credit' ? caseText('en', 'kind_case_credit') : (KIND_FALLBACK[kind] || kind));
    if (l.kind === 'case_credit') return [label, caseLine(l) || l.notes].filter(Boolean).join(' · ');
    if (l.kind === 'payout' && l.part) {
      // A part payment (Nov 22 2026): an amount paid ahead of the rest, which the next payout takes off
      return [L('kind.part_payout', 'Part payment'), l.reference_number,
        l.balance_before != null ? L('memo.part_of', 'of {{amount}} ready', { amount: money(l.balance_before, false) }) : '', l.reference].filter(Boolean).join(' · ');
    }
    if (l.kind === 'payout') {
      const prev = previousOf(l);
      const memo = [L('memo.cod', 'COD {{amount}}', { amount: money(l.cod_total, false) }),
        l.fees_applied > 0 ? L('memo.fees', 'less fees {{amount}}', { amount: money(l.fees_applied, false) }) : '',
        l.refunds_applied > 0 ? L('memo.refunds', 'less refunds {{amount}}', { amount: money(l.refunds_applied, false) }) : '',
        l.credits_applied > 0 ? L('memo.credits', 'plus credit {{amount}}', { amount: money(l.credits_applied, false) }) : '',
        // case credits apart from the previous system's balance (release 1.8f-f)
        l.case_credits_applied > 0 ? L('memo.cases_plus', caseText('en', 'memo_cases_plus', { amount: money(l.case_credits_applied, false) }), { amount: money(l.case_credits_applied, false) }) : '',
        l.balance_paid_applied > 0 ? L('memo.balance_paid', 'less invoices paid from the balance {{amount}}', { amount: money(l.balance_paid_applied, false) }) : '',
        l.part_paid_applied > 0 ? L('memo.part_paid', 'less part payments made before {{amount}}', { amount: money(l.part_paid_applied, false) }) : '',
        prev > 0 ? L('memo.previous_plus', 'plus balance from the previous system {{amount}}', { amount: money(prev, false) }) : '',
        prev < 0 ? L('memo.previous_less', 'less balance from the previous system {{amount}}', { amount: money(-prev, false) }) : ''].filter(Boolean).join(', ');
      return [label, l.reference_number, memo, l.reference].filter(Boolean).join(' · ');
    }
    if (l.kind === 'payment') return [label, l.invoice_number, l.method === 'balance' ? L('method.balance', 'From the balance') : method(l.method), l.reference].filter(Boolean).join(' · ');
    if (l.kind === 'balance_pay') return [label, l.invoice_number ? L('for_invoice', 'for {{number}}', { number: l.invoice_number }) : ''].filter(Boolean).join(' · ');
    if (l.kind === 'credit_note') return [label, l.invoice_number, l.original_number ? L('for_invoice', 'for {{number}}', { number: l.original_number }) : ''].filter(Boolean).join(' · ');
    if (l.kind === 'cod') return [label, l.order_number, ordRef(l), l.recipient_name,
      l.planned ? L('memo.planned', 'planned {{amount}}', { amount: money(l.planned, false) }) : ''].filter(Boolean).join(' · ');
    if (l.kind === 'opening') return [label, l.notes].filter(Boolean).join(' · ');
    if (l.kind === 'delivered') return [label, l.order_number, ordRef(l), l.recipient_name, l.paid ? L(`paid.${l.paid}`, PAID_FALLBACK[l.paid] || l.paid) : ''].filter(Boolean).join(' · ');
    // A fee invoice names its order's extra charges (release 1.6c): "Extra floor, no lift + 5"
    const extras = (l.extras || []).map(x => `${x.name} + ${money(x.amount, false)}`).join(' · ');
    return [label, l.invoice_number, l.order_number, ordRef(l), l.recipient_name, extras].filter(Boolean).join(' · ');
  };
  ensure(60);
  drawHead();
  const Z = num(0);
  row(['', '', L('opening_row', 'Opening balance'), Z, Z, Z, Z, Z, signedNum(st.opening_balance)], { bold: true });
  st.lines.forEach((l, i) => {
    // a serial and the order's delivery fee (Nov 22 2026); the cash collected and the net amount, every money cell a number (Nov 24 2026)
    const net = round2(l.net);
    const tone = (v, color) => (Math.abs(round2(v)) < 0.005 ? MUTED : color); // a 0 cell is grey
    row([String(i + 1), dayOf(l.date), details(l), num(l.cod), num(l.fee), signedNum(net), num(l.amount > 0 ? l.amount : 0),
      num(l.amount < 0 ? -l.amount : 0), signedNum(l.balance)],
      { colors: [MUTED, null, null, tone(l.cod, TEXT), MUTED, tone(net, net < 0 ? RED : TEXT), tone(l.amount > 0 ? l.amount : 0, GREEN),
        tone(l.amount < 0 ? l.amount : 0, RED), l.balance < 0 ? RED : null] });
  });
  if (!st.lines.length) row(['', '', L('empty', 'Nothing in this period'), Z, Z, Z, Z, Z, signedNum(st.opening_balance)]);
  const tot = st.totals || {};
  row(['', '', L('closing_row', 'Closing balance'), num(tot.cod), num(tot.fee), signedNum(tot.net), num(st.totals.credit), num(st.totals.debit), signedNum(st.closing_balance)],
    { bold: true, colors: [null, null, null, null, null, round2(tot.net) < 0 ? RED : null] });
  y += 8;
  ensure(36);
  put(L('net_note', NEW.net_note), L0, y, { size: 7.5, color: MUTED, width: W, align });
  y += 12;
  put(L('sign_note', 'A positive balance is owed to the merchant; a negative balance is owed by the merchant.'), L0, y, { size: 7.5, color: MUTED, width: W, align });
  y += 20;

  // What makes up the balance now
  const now = st.balance_now;
  if (now) {
    ensure(186); // case credits not paid out yet (release 1.8f-f), invoices paid from the balance (Nov 19 2026)
    put(L('now.title', 'What makes up the balance now'), L0, y, { bold: true, size: 12, width: W, align, single: true });
    y += 20;
    const items = [
      [L('now.previous_balance', 'Balance from the previous system'), now.previous_balance || 0],
      [L('now.case_credits', caseText('en', 'now_case_credits')), now.case_credits || 0],
      [L('now.balance_paid', 'Invoices paid from the balance, taken at the next payout'), -(now.balance_paid || 0)],
      [L('now.part_paid', 'Part payments made, taken off the next payout'), -(now.part_paid || 0)],
      [L('now.cod_handed_in', 'COD handed in, not paid out yet'), now.cod_handed_in],
      [L('now.cod_with_drivers', 'COD still with drivers'), now.cod_with_drivers],
      [L('now.invoices_due', 'Invoices and charges not paid'), -now.invoices_due],
      [L('now.credits_due', 'Credit to pay back'), now.credits_due],
      [L('now.refunds_due', 'Refunds to recover'), -now.refunds_due],
    ].filter(([, v]) => Math.abs(v) > 0.004);
    const half = W * 0.62;
    const x0 = startX(L0, half);
    for (const [label, v] of items) {
      put(label, x0, y, { size: 9, color: TEXT, width: half - 110, align, single: true });
      put(signed(v), x0, y, { size: 9, bold: true, color: v < 0 ? RED : TEXT, width: half, align: rtl ? 'left' : 'right', single: true });
      y += 16;
    }
    doc.moveTo(x0, y + 2).lineTo(x0 + half, y + 2).lineWidth(0.7).strokeColor('#94a3b8').stroke();
    y += 8;
    put(L('now.balance', 'Balance now'), x0, y, { size: 10, bold: true, width: half - 110, align, single: true });
    put(signed(now.balance), x0, y, { size: 10, bold: true, color: now.balance < 0 ? RED : GREEN, width: half, align: rtl ? 'left' : 'right', single: true });
    y += 18;
  }

  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const text = L('footer', 'Made {{date}} · Page {{page}} of {{pages}}', { date: fmtDayText(generatedAt, tz, lang), page: i + 1, pages: range.count });
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    put(text, L0, doc.page.height - 32, { size: 7, color: MUTED, width: W, align: rtl ? 'left' : 'right', single: true });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return done;
}
