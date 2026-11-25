/*
 * Payout statement PDF (release 1.6b, COURIER-CLIENT-GAP C9; Figma Cashflow C5): the sheet a courier hands a merchant
 * with a payout. From lib/merchant-payouts.js payoutDocument() (a payout made) or payoutPreview() (the next one, a
 * draft marked "not paid yet").
 *
 * The number (MPAY-123) is printed as a barcode too, so scanning it finds the payout. One row per order: order number
 * and reference, customer and phone, area, the cash collected, its delivery fee and what the merchant gets; then the
 * other fees, refunds and credits, the totals, how it was paid, and the merchant's signature line.
 *
 * As the other PDFs (lib/merchant-statement-pdf.js): the words come from the page in the user's language (`labels`),
 * text goes through drawRich (Helvetica, Amiri for Arabic and Urdu), right to left pages are mirrored.
 *
 * Case credits (release 1.8f-f, R22): a line of kind 'case' with the order number and "Case 12: Missing cash on TRS-4688"
 * from the page's labels kind.case, case_line, case_titles.* and sum.cases (English from lib/merchant-case-strings.js
 * when a label is missing). A blank currency prints the amount alone, never another country's (C8, M9).
 */
import PDFDocument from 'pdfkit';
import bwipjs from 'bwip-js';
import { drawRich, registerArabicFonts } from './pdf-common.js';
import { moneyFmt, fmtDayText } from './report-pdf.js';
import { caseText } from './merchant-case-strings.js';

const NAVY = '#152748';
const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SUNKEN = '#f7f9fc';
const GREEN = '#15803d';
const RED = '#be123c';
const AMBER = '#b45309';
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
  fee: 'Delivery fee', failed: 'Failed delivery charge', return: 'Return trip', refund: 'Refund we paid a customer',
  credit: 'Credit paid back', previous: 'Balance from the previous system', balance_pay: 'Invoice paid from the balance',
  part_paid: 'Part payment made before',
};
const PLAIN_KINDS = ['wrong_price', 'other']; // titles with a _plain form when there is no reference

async function barcodePng(text) {
  try {
    return await bwipjs.toBuffer({ bcid: 'code128', text, scale: 2, height: 9, includetext: false, backgroundcolor: 'FFFFFF' });
  } catch { return null; }
}

/** document: payoutDocument() or payoutPreview(); company: { name, phone, currency, timezone }. Returns a Buffer. */
export async function buildPayoutPdf({ document: d, company, labels, lang = 'en', generatedAt = Date.now() }) {
  const L = makeL(labels);
  const fmt = moneyFmt(company.currency || '');
  const money = (v, sh) => fmt(v, sh).trim();
  const signed = (v) => (v < 0 ? `- ${money(-v, false)}` : money(v, false));
  const tz = company.timezone || 'UTC';
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const merchant = d.client.company_name || d.client.name || '';
  const paid = d.status === 'paid' && d.payout;
  const number = paid ? d.payout.number : null;
  // A part payment and an undone payout (Nov 22 2026)
  const part = !!(paid && d.payout.part);
  const undone = paid ? d.payout.undone || null : null;
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true,
    info: { Title: `${L('title', 'Payout statement')} ${number || ''} ${merchant}`.trim(), Author: company.name || 'Traseallo' } });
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
  const far = rtl ? 'left' : 'right';
  const startX = (x, w) => (rtl ? L0 + W - (x - L0) - w : x);
  const dayOf = (ts) => (ts ? fmtDayText(Number(ts) * 1000, tz, lang) : '');
  const method = (m) => (m ? L(`method.${m}`, m.replace(/_/g, ' ')) : '');
  let y = 40;
  const ensure = (h) => { if (y + h > BOTTOM) { doc.addPage(); y = 40; } };

  // Header band: the company, the title, the number and its barcode
  doc.rect(0, 0, doc.page.width, 96).fill(NAVY);
  const codeW = 150;
  const textW = W - codeW - 16;
  const textX = rtl ? L0 + codeW + 16 : L0;
  put(company.name || '', textX, 20, { size: 10, color: '#c7d7ee', width: textW, align, single: true });
  put(undone ? L('undone_title', 'Payout statement, undone') : part ? L('part_title', 'Part payment') : paid ? L('title', 'Payout statement') : L('draft_title', 'Payout statement, not paid yet'),
    textX, 36, { bold: true, size: 18, color: '#ffffff', width: textW, align, single: true });
  put(merchant, textX, 62, { size: 11, color: '#e2e8f0', width: textW, align, single: true });
  const codeX = rtl ? L0 : L0 + W - codeW;
  if (number) {
    const png = await barcodePng(number);
    doc.roundedRect(codeX, 16, codeW, 62, 6).fill('#ffffff');
    if (png) doc.image(png, codeX + 10, 22, { width: codeW - 20, height: 34 });
    put(number, codeX, 60, { bold: true, size: 9, color: TEXT, width: codeW, align: 'center', single: true });
  } else {
    doc.roundedRect(codeX, 28, codeW, 34, 6).fill('#fdf2e7');
    put(L('draft', 'Draft'), codeX, 40, { bold: true, size: 11, color: AMBER, width: codeW, align: 'center', single: true });
  }
  y = 112;

  // Merchant and payout details
  const days = d.lines.map(l => Number(l.ts)).filter(Boolean);
  const period = days.length ? L('period', '{{from}} to {{to}}', { from: dayOf(Math.min(...days)), to: dayOf(Math.max(...days)) }) : '';
  // A day's statement or payout (pay shippers by day, Nov 24 2026): the day it is for (from the first day carried into it)
  const forDay = d.payout?.day || d.day?.day || null;
  const forFrom = d.payout?.from || d.day?.from || forDay;
  const keyText = (k) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(k || '')); return m ? fmtDayText(Date.UTC(+m[1], +m[2] - 1, +m[3], 12), 'UTC', lang) : ''; }; // a calendar date: no zone shift
  const dayText = forDay ? (forFrom && forFrom < forDay ? L('period', '{{from}} to {{to}}', { from: keyText(forFrom), to: keyText(forDay) }) : keyText(forDay)) : '';
  const left = [
    [L('merchant', 'Merchant'), [d.client.company_name && d.client.name ? `${d.client.company_name} · ${d.client.name}` : merchant, d.client.phone].filter(Boolean).join(' · ')],
    d.client.address ? [L('address', 'Address'), d.client.address] : null,
    forDay ? [L('for_day', 'Day'), dayText] : null,
    period && !forDay ? [L('orders_from', 'Orders'), period] : null,
  ].filter(Boolean);
  const at = (v) => dayOf(Date.parse(String(v).replace(' ', 'T') + (/[zZ+]/.test(String(v)) ? '' : 'Z')) / 1000);
  const right = paid ? [
    [L('paid_on', 'Paid on'), at(d.payout.at)],
    d.payout.method ? [L('paid_by', 'Paid by'), [method(d.payout.method), d.payout.reference].filter(Boolean).join(' · ')] : null,
    d.payout.by ? [L('made_by', 'Made by'), d.payout.by] : null,
    undone ? [L('status', 'Status'), [L('undone_on', 'Undone {{date}}', { date: at(undone.at) }), undone.by].filter(Boolean).join(' · ')] : null,
  ].filter(Boolean) : [[L('status', 'Status'), L('not_paid', 'Not paid yet')]];
  const colW = (W - 20) / 2;
  const block = (items, x) => {
    let yy = y;
    for (const [k, v] of items) {
      put(String(k).toUpperCase(), x, yy, { size: 6.5, color: MUTED, width: colW, align, single: true });
      put(v || '', x, yy + 9, { size: 9.5, bold: true, width: colW, align, single: true });
      yy += 26;
    }
    return yy;
  };
  const y1 = block(left, startX(L0, colW));
  const y2 = block(right, startX(L0 + colW + 20, colW));
  y = Math.max(y1, y2) + 6;

  // The lines
  const columns = [
    { label: L('col.order', 'Order'), w: 1.6 },
    { label: L('col.customer', 'Customer'), w: 2.1 },
    { label: L('col.area', 'Area'), w: 1.1 },
    { label: L('col.collected', 'Collected'), w: 1, right: true },
    { label: L('col.fee', 'Fee'), w: 0.85, right: true },
    // A day's statement says Net amount, as the shipper's statement does (Nov 24 2026)
    { label: forDay ? L('col.net', 'Net amount') : L('col.due', 'To the merchant'), w: 1.15, right: true },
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
  const row = (cells, { bold = false, colors = [], sub = [] } = {}) => {
    const h = sub.some(Boolean) ? 28 : 20;
    if (y + h > BOTTOM) { doc.addPage(); y = 40; drawHead(); }
    const cs = rtl ? [...cells].reverse() : cells;
    const cc = rtl ? [...colors].reverse() : colors;
    const ss = rtl ? [...sub].reverse() : sub;
    let x = L0;
    cs.forEach((cell, i) => {
      const right = cols[i].right;
      put(cell == null ? '' : String(cell), x + 6, y + 6, { size: 7.8, bold, color: cc[i] || TEXT, width: widths[i] - 12, align: right ? 'right' : align, single: true });
      if (ss[i]) put(String(ss[i]), x + 6, y + 16, { size: 6.6, color: MUTED, width: widths[i] - 12, align: right ? 'right' : align, single: true });
      x += widths[i];
    });
    doc.moveTo(L0, y + h).lineTo(L0 + W, y + h).lineWidth(0.5).strokeColor(LINE).stroke();
    y += h;
  };
  ensure(60);
  put(L('lines', 'Every line'), L0, y, { bold: true, size: 12, width: W, align, single: true });
  y += 20;
  drawHead();
  const ordered = [...d.lines].sort((a, b) => (a.ts || 0) - (b.ts || 0));
  // The extra charges in a line's fee (release 1.6c): "Extra floor, no lift + 5"
  const extrasText = (l) => (l.extras || []).map(x => `${x.name} + ${money(x.amount, false)}`).join(' · ');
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
  for (const l of ordered) {
    if (l.kind === 'case') {
      // The order number, then the case under it; positive like a credit
      const label = L('kind.case', caseText('en', 'kind_case_credit'));
      const named = caseLine(l) || l.notes || '';
      row([l.order_number || named || label, l.order_number ? (named || label) : (named ? label : ''), '', '', '', signed(l.net)], {
        colors: [null, MUTED, null, null, null, l.net < 0 ? RED : GREEN], sub: [dayOf(l.ts), l.order_number && named ? label : '', '', '', '', ''],
      });
    } else if (l.kind === 'cod') {
      row([l.order_number, l.recipient_name || '', l.area || '', money(l.cod, false), l.fee ? money(l.fee, false) : '0', signed(l.net)], {
        colors: [null, null, null, null, null, l.net < 0 ? RED : null],
        sub: [[dayOf(l.ts), l.reference_id].filter(Boolean).join(' · '), l.recipient_phone || '', extrasText(l),
          l.planned ? L('planned', 'planned {{amount}}', { amount: money(l.planned, false) }) : '', '', ''],
      });
    } else {
      const label = L(`kind.${l.kind}`, KIND_FALLBACK[l.kind] || l.kind);
      const ref = l.order_number || l.invoice_number || l.payout_number || l.notes || '';
      row([ref || label, ref ? label : '', '', '', l.fee ? money(l.fee, false) : '', signed(l.net)], {
        colors: [null, MUTED, null, null, null, l.net < 0 ? RED : GREEN], sub: [dayOf(l.ts), extrasText(l), '', '', '', ''],
      });
    }
  }
  // A part payment has no lines: one row for the amount paid ahead of the rest (Nov 22 2026)
  if (part) row([number, L('part_row', 'Part of the balance, paid ahead'), '', '', '', signed(d.payout.amount)], { colors: [null, MUTED, null, null, null, GREEN] });
  else if (!d.lines.length) row([L('empty', 'Nothing to pay'), '', '', '', '', '']);

  // Totals
  y += 10;
  ensure(186);
  const s = d.summary;
  const half = W * 0.58;
  const x0 = startX(L0 + W - half, half);
  const items = [
    [L('sum.cod', 'Cash collected · {{count}} orders', { count: s.cod.orders }), s.cod.amount],
    [L('sum.fees', 'Delivery fees · {{count}}', { count: s.fees.orders }), -s.fees.amount],
    [L('sum.failed', 'Failed delivery charges · {{count}}', { count: s.failed.orders }), -s.failed.amount],
    [L('sum.returns', 'Return trips · {{count}}', { count: s.returns.orders }), -s.returns.amount],
    [L('sum.refunds', 'Refunds we paid customers · {{count}}', { count: s.refunds.count }), -s.refunds.amount],
    [L('sum.credits', 'Credit paid back'), s.credits],
    // case credits apart from the previous system's balance (release 1.8f-f)
    [L('sum.cases', caseText('en', 'sum_cases', { count: s.cases?.count || 0 }), { count: s.cases?.count || 0 }), s.cases?.amount || 0],
    // invoices paid from the balance this payout takes (Velora, Nov 19 2026)
    [L('sum.balance_pay', 'Invoices paid from the balance · {{count}}', { count: s.balance_pay?.count || 0 }), -(s.balance_pay?.amount || 0)],
    // part payments made before, which this payout takes off (Nov 22 2026)
    [L('sum.part_paid', 'Part payments made before · {{count}}', { count: s.part_paid?.count || 0 }), -(s.part_paid?.amount || 0)],
    [L('sum.previous', 'Balance from the previous system'), s.previous],
  ].filter(([, v], i) => i === 0 || Math.abs(v) > 0.004);
  // A part payment: what was ready before it, instead of the lines' totals
  if (part) items.splice(0, items.length, [L('sum.ready_before', 'Ready to pay before this payment'), d.payout.balance_before ?? s.to_pay]);
  for (const [label, v] of items) {
    put(label, x0, y, { size: 9, width: half - 110, align, single: true });
    put(signed(v), x0, y, { size: 9, bold: true, color: v < 0 ? RED : TEXT, width: half, align: far, single: true });
    y += 16;
  }
  doc.moveTo(x0, y + 2).lineTo(x0 + half, y + 2).lineWidth(0.8).strokeColor('#94a3b8').stroke();
  y += 8;
  // A day the shipper owes (pay shippers by day, Nov 24 2026): what they owe, carried into their next day
  const owes = !paid && Number(s.to_pay) < -0.004;
  put(paid ? L('sum.paid', 'Paid to the merchant') : owes ? L('sum.owes', 'The shipper owes, taken off their next day') : L('sum.to_pay', 'To pay now'),
    x0, y, { size: 11, bold: true, width: half - 110, align, single: true });
  put(money(owes ? -s.to_pay : s.to_pay, false), x0, y, { size: 11, bold: true, color: undone ? MUTED : owes ? RED : GREEN, width: half, align: far, single: true });
  y += 20;
  if (part && d.payout.left != null) {
    put(L('sum.left', 'Still owed, paid at the next payout'), x0, y, { size: 8.5, color: AMBER, width: half - 110, align, single: true });
    put(money(d.payout.left, false), x0, y, { size: 8.5, bold: true, color: AMBER, width: half, align: far, single: true });
    y += 16;
  }
  if (undone) {
    put(L('undone_note', 'Undone: nothing of this payout counts any more.'), x0, y, { size: 8.5, bold: true, color: RED, width: half, align, single: true });
    y += 14;
    // The reason the admin gave, on its own lines (it can be long)
    if (undone.reason) {
      ensure(40);
      y += (Number(put(String(undone.reason).slice(0, 300), x0, y, { size: 8.5, color: RED, width: half, align })) || 12) + 6;
    }
  }
  if (!paid && s.with_drivers?.amount > 0) {
    put(L('sum.with_drivers', 'Still with drivers, paid next time · {{count}} orders', { count: s.with_drivers.orders }), x0, y, { size: 8.5, color: AMBER, width: half - 110, align, single: true });
    put(money(s.with_drivers.amount, false), x0, y, { size: 8.5, bold: true, color: AMBER, width: half, align: far, single: true });
    y += 16;
  }

  // Signatures
  y += 18;
  ensure(70);
  const sw = (W - 30) / 2;
  [[L('sign.merchant', 'Received by the merchant'), 0], [L('sign.company', 'Paid by'), 1]].forEach(([label, i]) => {
    const x = startX(L0 + i * (sw + 30), sw);
    doc.moveTo(x, y + 30).lineTo(x + sw, y + 30).lineWidth(0.7).strokeColor('#94a3b8').stroke();
    put(`${label} · ${L('sign.name_date', 'name, signature and date')}`, x, y + 36, { size: 7.5, color: MUTED, width: sw, align, single: true });
  });
  y += 56;

  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const text = L('footer', 'Made {{date}} · Page {{page}} of {{pages}}', { date: fmtDayText(generatedAt, tz, lang), page: i + 1, pages: range.count });
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    put([number, text].filter(Boolean).join(' · '), L0, doc.page.height - 32, { size: 7, color: MUTED, width: W, align: far, single: true });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return done;
}
