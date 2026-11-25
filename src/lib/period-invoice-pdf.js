/*
 * Period invoice PDF (release 2.1e-a, INVOICES.md D99 to D107; Figma "Simplify · Cashflow" C6 188:1014): the invoice a
 * courier sends a merchant for a week or a month, from lib/period-invoices.js periodInvoice().
 *
 * The number (INV-2611-021) is printed as a barcode too. One row per line: the day, the order and its customer, the
 * fee, its VAT and the total; failed delivery charges and one off charges have their own label; credit notes come off.
 * Then the totals, what payouts took from COD, what was paid, what is left, how to pay (the company's bank account)
 * and the company's VAT number when it charges VAT.
 *
 * As the other PDFs (lib/merchant-payout-pdf.js): the words come from the page in the user's language (`labels`),
 * text goes through drawRich (Helvetica, Amiri for Arabic and Urdu), right to left pages are mirrored.
 */
import PDFDocument from 'pdfkit';
import bwipjs from 'bwip-js';
import { drawRich, widthOfRich, registerArabicFonts, loadLogo, prepareLogo } from './pdf-common.js';
import { moneyFmt, fmtDayText } from './report-pdf.js';

const NAVY = '#152748';
const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SUNKEN = '#f7f9fc';
const GREEN = '#15803d';
const RED = '#be123c';
const CORAL = '#cf3f26';
const RTL_LANGS = ['ar', 'ur', 'fa', 'he'];

function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

async function barcodePng(text) {
  try {
    return await bwipjs.toBuffer({ bcid: 'code128', text, scale: 2, height: 9, includetext: false, backgroundcolor: 'FFFFFF' });
  } catch { return null; }
}

const dayMs = (day) => Date.parse(`${day}T12:00:00Z`);

/** "2 to 8 Nov 2026", "November 2026" (a whole month) */
export function periodText(L, d, lang) {
  const whole = d.period_kind === 'month' && d.period_from.endsWith('-01')
    && new Date(Date.UTC(Number(d.period_to.slice(0, 4)), Number(d.period_to.slice(5, 7)), 0)).toISOString().slice(0, 10) === d.period_to;
  if (whole) {
    try { return new Intl.DateTimeFormat(!lang || String(lang).startsWith('en') ? 'en-GB' : lang, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(dayMs(d.period_from))); } catch { /* below */ }
  }
  if (d.period_from === d.period_to) return fmtDayText(dayMs(d.period_from), 'UTC', lang);
  return L('period', '{{from}} to {{to}}', { from: fmtDayText(dayMs(d.period_from), 'UTC', lang, d.period_from.slice(0, 4) !== d.period_to.slice(0, 4)), to: fmtDayText(dayMs(d.period_to), 'UTC', lang) });
}

/**
 * document: periodInvoice(); company: { name, phone, email, address, logo_url, currency, timezone, vat_number }; bank:
 * the company's bank account to pay to (or null). Returns a Buffer.
 *
 * Layout (Nov 18 2026, owner: "no logo, not professional"): white header with the company's logo (cropped to the mark,
 * its main colour used for thin accents) and contact lines, the title, number and barcode on the far side; a strip with
 * the dates and a status pill; Bill to beside an Amount due box; the lines under a navy header with zebra rows; the
 * totals and the bank account side by side; a footer with the company's contacts and the page.
 */
export async function buildPeriodInvoicePdf({ document: d, company, bank = null, labels, lang = 'en', generatedAt = Date.now() }) {
  const L = makeL(labels);
  const currency = company.currency || d.currency || 'AED';
  const money = moneyFmt(currency);
  const m = (v) => money(v, false).replace(`${currency} `, '');
  const mc = (v) => money(v, false);
  const tz = company.timezone || d.timezone || 'UTC';
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const merchant = d.merchant.name || '';
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true,
    info: { Title: `${L('title', 'Invoice')} ${d.number} ${merchant}`.trim(), Author: company.name || 'Traseallo' } });
  const chunks = [];
  doc.on('data', ch => chunks.push(ch));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const hasAmiri = registerArabicFonts(doc);
  const fonts = (bold) => ({ font: bold ? 'Helvetica-Bold' : 'Helvetica', arabicFont: hasAmiri ? (bold ? 'Amiri-Bold' : 'Amiri') : undefined });
  const put = (text, x, y, { bold = false, size = 9, color = TEXT, ...o } = {}) => drawRich(doc, text, x, y, { ...fonts(bold), size, color, ...o });
  const widthOf = (text, { bold = false, size = 9 } = {}) => widthOfRich(doc, text, { ...fonts(bold), size });
  const PW = doc.page.width;
  const L0 = 40;
  const W = PW - 80;
  const BOTTOM = doc.page.height - 56;
  const align = rtl ? 'right' : 'left';
  const far = rtl ? 'left' : 'right';
  // x measured from the start edge (left in English, right in Arabic) for a box `w` wide
  const sx = (x, w) => (rtl ? L0 + W - x - w : L0 + x);
  const dayOf = (ts) => (ts ? fmtDayText(Number(ts) * 1000, tz, lang) : '');
  const dayText = (day) => (day ? fmtDayText(dayMs(day), 'UTC', lang) : '');
  const atText = (at) => { const ms = Date.parse(String(at || '').replace(' ', 'T') + (String(at || '').includes('Z') ? '' : 'Z')); return Number.isFinite(ms) ? fmtDayText(ms, tz, lang) : ''; };

  const logo = await prepareLogo(company.logo_buffer || await loadLogo(company.logo_url).catch(() => null)).catch(() => null);
  const ACCENT = logo?.accent || CORAL;
  const topStrip = () => { doc.rect(0, 0, PW, 5).fill(NAVY); doc.rect(rtl ? 0 : PW - 160, 0, 160, 5).fill(ACCENT); };

  // ── Header: the company on the start side, the title, number and barcode on the far side
  topStrip();
  const sideW = 190;
  const coW = W - sideW - 24;
  let yA = 30;
  let logoDrawn = false;
  if (logo?.image) {
    try {
      const box = [Math.min(170, coW), 62];
      const img = doc.openImage(logo.image);
      const scale = Math.min(box[0] / img.width, box[1] / img.height);
      const iw = img.width * scale, ih = img.height * scale;
      doc.image(img, sx(0, iw), yA, { width: iw, height: ih });
      yA += ih + 10;
      logoDrawn = true;
    } catch (e) { console.error('[PDF] Period invoice logo failed:', e.message); }
  }
  if (company.name) {
    yA += put(company.name, sx(0, coW), yA, { bold: true, size: logoDrawn ? 10.5 : 17, color: NAVY, width: coW, align, single: true }) + 3;
  }
  const contact = [company.address, [company.phone, company.email].filter(Boolean).join('   ·   ')].filter(Boolean);
  for (const line of contact) yA += put(line, sx(0, coW), yA, { size: 8, color: MUTED, width: coW, align, lineGap: 1 }) + 1.5;
  if (company.vat_number) yA += put(`${L('vat_number', 'VAT number')}  ${company.vat_number}`, sx(0, coW), yA + 1, { size: 8, color: MUTED, width: coW, align, single: true }) + 2;

  const fx = sx(W - sideW, sideW);
  let yB = 28;
  yB += put(L('title', 'Invoice'), fx, yB, { bold: true, size: 26, color: NAVY, width: sideW, align: far, single: true }) + 2;
  yB += put(d.number, fx, yB, { bold: true, size: 11, color: TEXT, width: sideW, align: far, single: true }) + 6;
  const png = await barcodePng(d.number);
  if (png) {
    const bw = 140, bh = 26;
    doc.image(png, rtl ? fx : fx + sideW - bw, yB, { width: bw, height: bh });
    yB += bh;
  }
  let y = Math.max(yA, yB) + 16;
  doc.moveTo(L0, y).lineTo(L0 + W, y).lineWidth(0.8).strokeColor(LINE).stroke();
  y += 14;

  // ── Dates strip: Issued | Due | Period | Status (pill)
  const statusKey = d.left <= 0.004 ? (d.status === 'cod' ? 'cod' : 'paid') : d.status === 'cod_next' ? 'cod_next' : d.status === 'overdue' ? 'overdue' : d.status === 'part' ? 'part' : 'issued';
  const statusText = statusKey === 'cod' ? L('status.cod', 'Taken from COD') : statusKey === 'paid' ? L('status.paid', 'Paid')
    : statusKey === 'cod_next' ? L('status.cod_next', 'Taken at the next payout')
      : statusKey === 'overdue' ? (d.overdue_days === 1 ? L('status.overdue_one', 'Overdue 1 day') : L('status.overdue', 'Overdue {{count}} days', { count: d.overdue_days }))
        : statusKey === 'part' ? L('status.part', 'Part paid') : L('status.issued', 'Issued');
  const PILL = { paid: ['#dcfce7', GREEN], cod: ['#dcfce7', GREEN], cod_next: ['#e0f2fe', '#0369a1'], overdue: ['#ffe4e6', RED], part: ['#fef3c7', '#b45309'], issued: ['#eef2f7', NAVY] }[statusKey];
  const strip = [
    [L('issued', 'Issued'), atText(d.issued_at)],
    [L('due', 'Due'), dayText(d.due_date)],
    [L('period_label', 'Period'), periodText(L, d, lang)],
    [L('status_label', 'Status'), null],
  ];
  const stripH = 46;
  doc.roundedRect(L0, y, W, stripH, 8).fill(SUNKEN);
  const cellW = W / strip.length;
  strip.forEach(([k, v], i) => {
    const cx = sx(i * cellW, cellW) + 14;
    const cw = cellW - 28;
    if (i) {
      const lx = rtl ? sx(i * cellW, cellW) + cellW : sx(i * cellW, cellW);
      doc.moveTo(lx, y + 10).lineTo(lx, y + stripH - 10).lineWidth(0.6).strokeColor(LINE).stroke();
    }
    put(String(k).toUpperCase(), cx, y + 10, { size: 6.5, color: MUTED, width: cw, align, single: true });
    if (v != null) {
      put(v, cx, y + 22, { size: 9.5, bold: true, width: cw, align, single: true });
    } else {
      const tw = Math.min(cw, widthOf(statusText, { bold: true, size: 8 }) + 16);
      const px = rtl ? cx + cw - tw : cx;
      doc.roundedRect(px, y + 20, tw, 16, 8).fill(PILL[0]);
      put(statusText, px, y + 24.5, { size: 8, bold: true, color: PILL[1], width: tw, align: 'center', single: true });
    }
  });
  y += stripH + 18;

  // ── Bill to (start side) and Amount due (far side)
  const dueW = 200;
  const billW = W - dueW - 20;
  const billTop = y;
  let yb = y;
  put(String(L('bill_to', 'Bill to')).toUpperCase(), sx(12, billW - 12), yb, { size: 6.5, color: MUTED, width: billW - 12, align, single: true });
  yb += 11;
  yb += put(merchant, sx(12, billW - 12), yb, { bold: true, size: 13, color: NAVY, width: billW - 12, align, single: true }) + 3;
  const who = [d.merchant.contact, d.merchant.phone].filter(Boolean).join('   ·   ');
  if (who) yb += put(who, sx(12, billW - 12), yb, { size: 8.5, width: billW - 12, align, single: true }) + 2;
  if (d.merchant.address) yb += put(d.merchant.address, sx(12, billW - 12), yb, { size: 8.5, color: MUTED, width: billW - 12, align, lineGap: 1 }) + 2;
  yb += put(`${L('orders', 'Orders')}  ${d.orders}`, sx(12, billW - 12), yb + 2, { size: 8.5, color: MUTED, width: billW - 12, align, single: true }) + 2;
  const billH = Math.max(yb - billTop, 64);
  doc.rect(sx(0, 3), billTop, 3, billH).fill(ACCENT);

  const settled = d.left <= 0.004;
  const nextPayout = d.status === 'cod_next' && !settled;
  const dueLabel = nextPayout ? L('sum.next_payout', 'Taken at the next payout') : settled ? statusText : L('sum.left', 'Left to pay');
  const dueX = sx(W - dueW, dueW);
  const boxH = Math.max(billH, 72);
  doc.roundedRect(dueX, billTop, dueW, boxH, 10).fill(NAVY);
  doc.rect(rtl ? dueX + dueW - 4 : dueX, billTop + 12, 4, boxH - 24).fill(ACCENT);
  put(String(dueLabel).toUpperCase(), dueX + 18, billTop + 14, { size: 7, color: '#b9c7dd', width: dueW - 36, align, single: true });
  put(mc(settled ? d.amount : d.left), dueX + 18, billTop + 28, { bold: true, size: 20, color: '#ffffff', width: dueW - 36, align, single: true });
  const dueNote = !settled && !nextPayout ? L('sum.due_by', 'Please pay by {{date}}', { date: dayText(d.due_date) }) : '';
  if (dueNote) put(dueNote, dueX + 18, billTop + boxH - 20, { size: 7.5, color: '#d6deea', width: dueW - 36, align, single: true });
  y = billTop + boxH + 24;

  // ── The lines
  const showVat = d.vat > 0.004;
  const columns = [
    { label: L('col.day', 'Day'), w: 0.95 },
    { label: L('col.order', 'Order'), w: 1.55 },
    { label: L('col.customer', 'Customer'), w: 2.1 },
    { label: L('col.fee', 'Fee'), w: 0.9, right: true },
    ...(showVat ? [{ label: L('col.vat', 'VAT'), w: 0.8, right: true }] : []),
    { label: L('col.total', 'Total'), w: 1, right: true },
  ];
  const cols = rtl ? [...columns].reverse() : columns;
  const totalW = cols.reduce((s, col) => s + col.w, 0);
  const widths = cols.map(col => (col.w / totalW) * W);
  const numAlign = (col) => (col.right ? far : align);
  const drawHead = () => {
    doc.roundedRect(L0, y, W, 24, 5).fill(NAVY);
    let x = L0;
    cols.forEach((col, i) => {
      const label = col.right && col.label === L('col.total', 'Total') ? `${col.label} (${currency})` : col.label;
      put(String(label).toUpperCase(), x + 8, y + 8.5, { size: 6.8, bold: true, color: '#ffffff', width: widths[i] - 16, align: numAlign(col), single: true });
      x += widths[i];
    });
    y += 24;
  };
  let zebra = 0;
  const row = (cellsIn, { bold = false, colors = [], sub = [] } = {}) => {
    const h = sub.some(Boolean) ? 30 : 22;
    if (y + h > BOTTOM) { doc.addPage(); topStrip(); y = 36; drawHead(); zebra = 0; }
    if (zebra++ % 2) doc.rect(L0, y, W, h).fill(SUNKEN);
    const cs = rtl ? [...cellsIn].reverse() : cellsIn;
    const cc = rtl ? [...colors].reverse() : colors;
    const ss = rtl ? [...sub].reverse() : sub;
    let x = L0;
    cs.forEach((cell, i) => {
      const a = numAlign(cols[i]);
      const last = cols[i].right && i === (rtl ? 0 : cs.length - 1);
      put(cell == null ? '' : String(cell), x + 8, y + 7, { size: 8, bold: bold || last, color: cc[i] || TEXT, width: widths[i] - 16, align: a, single: true });
      if (ss[i]) put(String(ss[i]), x + 8, y + 18, { size: 6.8, color: MUTED, width: widths[i] - 16, align: a, single: true });
      x += widths[i];
    });
    doc.moveTo(L0, y + h).lineTo(L0 + W, y + h).lineWidth(0.4).strokeColor(LINE).stroke();
    y += h;
  };
  const cells = (day, order, who2, fee, vat, total) => (showVat ? [day, order, who2, fee, vat, total] : [day, order, who2, fee, total]);
  if (y + 80 > BOTTOM) { doc.addPage(); topStrip(); y = 36; }
  put(L('lines', 'Every line'), sx(0, W), y, { bold: true, size: 11, color: NAVY, width: W, align, single: true });
  y += 18;
  drawHead();
  for (const l of d.lines) {
    const kind = l.kind === 'failed' ? L('kind.failed', 'Failed delivery charge') : l.kind === 'charge' ? L('kind.charge', 'Charge') : '';
    const ref = l.order_number || l.description || l.invoice_number;
    const name = l.kind === 'fee' ? (l.recipient_name || '') : kind;
    const nameSub = l.kind === 'fee' ? (l.area || '') : (l.kind === 'charge' ? '' : l.recipient_name || '');
    row(cells(dayOf(l.ts), ref, name, m(l.fee), m(l.vat), m(l.total)), {
      colors: [null, null, l.kind === 'fee' ? null : MUTED],
      sub: cells('', [l.order_number ? l.invoice_number : '', l.order_reference ? L('order_ref', 'Ref {{ref}}', { ref: l.order_reference }) : ''].filter(Boolean).join('  ·  '), nameSub, '', '', ''),
    });
  }
  for (const c of d.credit_notes) {
    const line = d.lines.find(l => l.id === c.line_id);
    row(cells(atText(c.at), c.number, L('kind.credit', 'Credit note'), '', '', `- ${m(c.amount)}`), {
      colors: cells(null, null, MUTED, null, null, RED), sub: cells('', line?.order_number || '', c.reason || '', '', '', ''),
    });
  }
  if (!d.lines.length) row(cells('', L('empty', 'No lines'), '', '', '', ''));

  // ── Totals (far side) and how to pay (start side)
  y += 18;
  const sumW = 250;
  const items = [
    [d.orders === 1 ? L('sum.fees_one', 'Delivery fees · 1 order') : L('sum.fees', 'Delivery fees · {{count}} orders', { count: d.orders }), d.fees],
    showVat ? [L('sum.vat', 'VAT'), d.vat] : null,
    d.credited > 0.004 ? [L('sum.credits', 'Credit notes'), -d.credited] : null,
  ].filter(Boolean);
  const after = [
    d.netted > 0.004 ? [L('sum.netted', 'Taken from COD at payouts'), -d.netted] : null,
    d.paid_other > 0.004 ? [L('sum.paid', 'Paid'), -d.paid_other] : null,
  ].filter(Boolean);
  const sumH = items.length * 18 + 34 + (after.length ? after.length * 18 + 34 : 0) + 8;
  const showBank = bank && d.left > 0.004 && d.status !== 'cod_next';
  if (y + Math.max(sumH, showBank ? 96 : 0) > BOTTOM) { doc.addPage(); topStrip(); y = 36; }
  const top = y;
  const tx = sx(W - sumW, sumW);
  const signed = (v) => (v < 0 ? `- ${m(-v)}` : m(v));
  // A long label (Arabic "taken from COD at payouts") gets smaller rather than running into its amount
  const labelFit = (label, amount, size, bold = false) => {
    const room = sumW - 20 - widthOf(amount, { bold: true, size }) - 14;
    let sz = size;
    while (sz > 6.5 && widthOf(label, { bold, size: sz }) > room) sz -= 0.25;
    return { size: sz, width: room };
  };
  const sumLine = (label, v, { color = TEXT, bold = false } = {}) => {
    const fit = labelFit(label, signed(v), 9);
    put(label, sx(W - sumW + 10, fit.width), y + (9 - fit.size) / 2, { size: fit.size, color: MUTED, width: fit.width, align, single: true });
    put(signed(v), tx + 10, y, { size: 9, bold, color, width: sumW - 20, align: far, single: true });
    y += 18;
  };
  for (const [label, v] of items) sumLine(label, v, { color: v < 0 ? RED : TEXT });
  doc.roundedRect(tx, y - 2, sumW, 28, 6).fill('#eef2f7');
  const totalFit = labelFit(L('sum.total', 'Invoice total'), mc(d.amount), 10.5, true);
  put(L('sum.total', 'Invoice total'), sx(W - sumW + 10, totalFit.width), y + 7, { size: Math.min(10, totalFit.size), bold: true, color: NAVY, width: totalFit.width, align, single: true });
  put(mc(d.amount), tx + 10, y + 7, { size: 10.5, bold: true, color: NAVY, width: sumW - 20, align: far, single: true });
  y += 34;
  if (after.length) {
    for (const [label, v] of after) sumLine(label, v, { color: GREEN, bold: true });
    doc.moveTo(tx, y - 2).lineTo(tx + sumW, y - 2).lineWidth(0.8).strokeColor(NAVY).stroke();
    y += 6;
    const leftLabel = nextPayout ? L('sum.next_payout', 'Taken at the next payout') : L('sum.left', 'Left to pay');
    const leftFit = labelFit(leftLabel, mc(d.left), 10.5, true);
    put(leftLabel, sx(W - sumW + 10, leftFit.width), y, { size: leftFit.size, bold: true, width: leftFit.width, align, single: true });
    put(mc(d.left), tx + 10, y, { size: 10.5, bold: true, color: d.left > 0.004 && !nextPayout ? CORAL : GREEN, width: sumW - 20, align: far, single: true });
    y += 22;
  }

  if (showBank) {
    const bw = W - sumW - 24;
    const bx = sx(0, bw);
    const bh = 86;
    doc.roundedRect(bx, top, bw, bh, 8).lineWidth(0.8).strokeColor(LINE).stroke();
    doc.rect(rtl ? bx + bw - 3 : bx, top + 12, 3, bh - 24).fill(ACCENT);
    put(String(L('pay_to', 'Pay by bank transfer to')).toUpperCase(), bx + 16, top + 12, { size: 6.5, color: MUTED, width: bw - 32, align, single: true });
    put([bank.account_holder, bank.bank_name].filter(Boolean).join('   ·   '), bx + 16, top + 25, { size: 9.5, bold: true, color: NAVY, width: bw - 32, align, single: true });
    const bl = [bank.iban ? `IBAN  ${bank.iban}` : null, bank.swift_code ? `SWIFT  ${bank.swift_code}` : null, L('pay_ref', 'Reference {{number}}', { number: d.number })].filter(Boolean);
    bl.forEach((t, i) => put(t, bx + 16, top + 42 + i * 13, { size: 8.3, width: bw - 32, align, single: true }));
    y = Math.max(y, top + bh + 10);
  }

  // ── Footer on every page: the company's contacts on the start side, the page on the far side
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const fy = doc.page.height - 38;
    doc.moveTo(L0, fy - 8).lineTo(L0 + W, fy - 8).lineWidth(0.5).strokeColor(LINE).stroke();
    const pageText = L('footer', 'Made {{date}} · Page {{page}} of {{pages}}', { date: fmtDayText(generatedAt, tz, lang), page: i + 1, pages: range.count });
    put([company.name, company.email, company.phone].filter(Boolean).join('   ·   '), sx(0, W * 0.6), fy, { size: 7, color: MUTED, width: W * 0.6, align, single: true });
    put(`${d.number}   ·   ${pageText}`, sx(W * 0.6, W * 0.4), fy, { size: 7, color: MUTED, width: W * 0.4, align: far, single: true });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return done;
}

const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * The email that carries the PDF: Send (the invoice) or Remind (D104; overdue says how many days). The words come
 * from `labels.email` in the language of whoever sent it. Returns { subject, title, preheader, body } (body is HTML).
 */
export function invoiceEmailParts({ document: d, company, bank = null, labels, lang = 'en', remind = false }) {
  const L = makeL(labels);
  const money = moneyFmt(company.currency || d.currency || '');
  const m = (v) => money(v, false);
  const due = fmtDayText(dayMs(d.due_date), 'UTC', lang);
  const vars = { company: company.name || '', number: d.number, amount: m(d.amount), left: m(d.left), date: due, days: d.overdue_days,
    period: periodText(L, d, lang), count: d.orders, name: d.merchant.contact || d.merchant.name || '' };
  const overdue = d.status === 'overdue';
  const subject = !remind ? L('email.subject', 'Invoice {{number}} from {{company}} · {{amount}}', vars)
    : overdue ? L('email.subject_overdue', 'Invoice {{number}} is overdue · {{left}}', vars)
      : L('email.subject_remind', 'Reminder: invoice {{number}} · {{left}} due {{date}}', vars);
  const title = remind ? L('email.title_remind', 'A reminder about invoice {{number}}', vars) : L('email.title', 'Invoice {{number}}', vars);
  const intro = d.orders === 1 ? L('email.intro_one', 'Here is your invoice for {{period}}: 1 order, {{amount}}.', vars)
    : L('email.intro', 'Here is your invoice for {{period}}: {{count}} orders, {{amount}}.', vars);
  const lines = [
    vars.name ? L('email.hello', 'Hello {{name}},', vars) : null,
    intro,
    d.left > 0.004 ? (remind && overdue ? (d.overdue_days === 1 ? L('email.overdue_one', '{{left}} was due on {{date}}, 1 day ago.', vars) : L('email.overdue', '{{left}} was due on {{date}}, {{days}} days ago.', vars))
      : remind ? L('email.due', '{{left}} is due on {{date}}.', vars) : L('email.pay_by', 'Please pay {{left}} by {{date}}.', vars))
      : L('email.paid', 'It is paid. Thank you.', vars),
    bank && d.left > 0.004 ? L('email.bank', 'Pay by bank transfer to {{bank}}, IBAN {{iban}}, with the reference {{number}}.', { ...vars, bank: [bank.account_holder, bank.bank_name].filter(Boolean).join(', '), iban: bank.iban || '' }) : null,
    L('email.attached', 'The invoice is attached as a PDF.', vars),
  ].filter(Boolean);
  return {
    subject, title, preheader: intro,
    body: lines.map(s => `<p style="margin:0 0 12px">${escHtml(s)}</p>`).join(''),
  };
}
