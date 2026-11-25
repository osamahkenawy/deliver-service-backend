/*
 * Hub cash statement PDF (Velora, Nov 18 2026: "Financial Statement for each Hub"). From lib/cash-box.js cashBox() for
 * one hub (or the company's whole cash) and a period (today, 7d, 30d, all, or chosen days): the balance at the start,
 * money in and out by kind, the balance at the end, then every move oldest first with the balance after it.
 *
 * As the other statements (lib/driver-statement-pdf.js): the words come from the page in the user's language
 * (`labels`), text goes through drawRich (Helvetica, Amiri for Arabic and Urdu), right to left pages are mirrored.
 * A blank currency prints the amount alone, never another country's.
 * A move's note (an expense's "what for", a deposit's or a difference's note) is a small line under its What cell
 * (Velora, Nov 19 2026: "show the expense notes in the export"), as the CSV's Note column.
 */
import PDFDocument from 'pdfkit';
import { drawRich, registerArabicFonts } from './pdf-common.js';
import { moneyFmt, fmtDayText } from './report-pdf.js';

const NAVY = '#152748';
const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SUNKEN = '#f7f9fc';
const GREEN = '#15803d';
const RED = '#be123c';
const RTL_LANGS = ['ar', 'ur', 'fa', 'he'];

/** Label lookup with {{name}} interpolation; falls back to the English default */
function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = labels[key];
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

/** What a move was, in the page's words (the same kinds as the cash box page and its CSV) */
function whatOf(L, r) {
  switch (r.kind) {
    case 'driver': return L('kind.driver', 'Cash from {{name}}', { name: r.driver || '' });
    case 'closing': return L('kind.closing', 'Driver closing, {{name}}', { name: r.driver || '' });
    case 'merchant': return L('kind.merchant', 'Paid {{name}} in cash', { name: r.merchant || '' });
    case 'expense': return `${L('kind.expense', 'Expense')} · ${L(`cat.${r.category}`, r.category || '')}`;
    case 'fee': return L('kind.fee', 'Delivery fee from {{name}}', { name: r.sender || '' });
    case 'sender': return L('kind.sender', 'Paid back to {{name}} in cash', { name: r.sender || '' });
    case 'advance': return L('kind.advance', 'Advance to {{name}} in cash', { name: r.driver || '' });
    case 'difference': return L('kind.difference', 'Difference at closing');
    case 'deposit': return [L('kind.deposit', 'Bank deposit'), r.bank].filter(Boolean).join(' · ');
    default: return L('kind.opening', 'Opening count');
  }
}

/** box: cashBox() with maxRows null. Returns a Buffer. */
export function buildHubStatementPdf({ box, company = '', labels = {}, lang = 'en', generatedAt = Date.now() }) {
  const L = makeL(labels);
  const fmt = moneyFmt(box.currency);
  const money = (v) => fmt(v, false).trim(); // exact amounts, never rounded to thousands
  const tz = box.timezone;
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const hubName = box.hub ? (box.hub.name || L('main_office', 'Main office')) : L('all_hubs', 'All hubs');
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: L('title', 'Cash statement'), Author: company || 'Traseallo' } });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const hasAmiri = registerArabicFonts(doc);
  const fonts = (bold) => ({ font: bold ? 'Helvetica-Bold' : 'Helvetica', arabicFont: hasAmiri ? (bold ? 'Amiri-Bold' : 'Amiri') : undefined });
  const put = (text, x, y, { bold = false, size = 9, color = TEXT, ...o } = {}) => drawRich(doc, text, x, y, { ...fonts(bold), size, color, ...o });
  const L0 = 40;
  const W = doc.page.width - 80;
  const BOTTOM = doc.page.height - 50;
  const align = rtl ? 'right' : 'left';
  const startX = (x, w) => (rtl ? L0 + W - (x - L0) - w : x);
  let y = 40;
  const ensure = (h) => { if (y + h > BOTTOM) { doc.addPage(); y = 40; } };
  const dayOf = (ms) => fmtDayText(ms, tz, lang);
  const timeOf = (iso) => {
    const ms = Date.parse(iso);
    let hm = '';
    try { hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms)); } catch { hm = ''; }
    return `${dayOf(ms)} ${hm}`.trim();
  };

  // The period in words: chosen days, else from the period's start to today
  const fromMs = box.from ? Date.parse(box.from) : (box.started_at ? Date.parse(box.started_at) : null);
  const toMs = box.to ? Date.parse(box.to) - 1 : generatedAt;
  // One day (Today, or a day chosen twice) prints the day alone
  const period = fromMs != null && dayOf(fromMs) !== dayOf(toMs) ? L('period', '{{from}} to {{to}}', { from: dayOf(fromMs), to: dayOf(toMs) }) : dayOf(toMs);

  // Header band
  doc.rect(0, 0, doc.page.width, 92).fill(NAVY);
  put(company, L0, 20, { size: 10, color: '#c7d7ee', width: W, align, single: true });
  put(`${L('title', 'Cash statement')} · ${hubName}`, L0, 36, { bold: true, size: 18, color: '#ffffff', width: W, align, single: true });
  put(period, L0, 64, { size: 9, color: '#cbd5e1', width: W, align, single: true });
  y = 112;

  // Summary: start, in, out, end
  const tot = box.totals || {};
  const boxes = [
    { label: L('opening', 'Balance at the start'), value: money(box.opening_balance) },
    { label: L('in', 'Money in'), value: money(tot.in || 0), color: GREEN },
    { label: L('out', 'Money out'), value: money(tot.out || 0), color: RED },
    { label: L('closing', 'Balance at the end'), value: money(box.closing_balance), color: box.closing_balance < 0 ? RED : TEXT },
  ];
  const gap = 8;
  const bw = (W - gap * (boxes.length - 1)) / boxes.length;
  boxes.forEach((k, i) => {
    const x = startX(L0 + i * (bw + gap), bw);
    doc.roundedRect(x, y, bw, 52, 6).fillAndStroke(SUNKEN, LINE);
    put(String(k.label).toUpperCase(), x + 8, y + 8, { size: 6.5, color: MUTED, width: bw - 16, align, single: true });
    put(k.value, x + 8, y + 22, { bold: true, size: 13, color: k.color || TEXT, width: bw - 16, align, single: true });
  });
  y += 68;

  // Where it came from and went: only the kinds with an amount
  const lines = [
    [L('t.from_drivers', 'From drivers'), tot.in_from_drivers, GREEN],
    [L('t.expenses', 'Expenses'), tot.expenses, RED],
    [L('t.deposits', 'Bank deposits'), tot.deposits, RED],
    [L('t.to_merchants', 'Paid to merchants'), tot.to_merchants, RED],
    [L('t.to_senders', 'Paid back to senders'), tot.to_senders, RED],
    [L('t.to_drivers', 'Paid to drivers'), tot.to_drivers, RED],
    [L('t.differences', 'Differences at closing'), tot.differences, (tot.differences || 0) < 0 ? RED : GREEN],
  ].filter(([, v]) => Math.abs(Number(v) || 0) >= 0.005);
  for (const [label, value, color] of lines) {
    ensure(18);
    const valueW = 140;
    put(label, rtl ? L0 + valueW : L0, y, { size: 9, color: MUTED, width: W - valueW, align, single: true });
    put(money(value), rtl ? L0 : L0 + W - valueW, y, { bold: true, size: 9, color, width: valueW, align: rtl ? 'left' : 'right', single: true });
    y += 16;
  }
  y += 12;

  // Every move, oldest first, with the balance after it
  const columns = [
    { label: L('col.when', 'When'), w: 1.35 },
    { key: 'what', label: L('col.what', 'What'), w: 2.9 },
    { label: L('col.reference', 'Reference'), w: 1.2 },
    { label: L('col.in', 'In'), w: 1, align: 'right' },
    { label: L('col.out', 'Out'), w: 1, align: 'right' },
    { label: L('col.balance', 'Balance'), w: 1.1, align: 'right' },
  ];
  const cols = rtl ? [...columns].reverse() : columns;
  const total = cols.reduce((s, c) => s + c.w, 0);
  const widths = cols.map(c => (c.w / total) * W);
  const cellAlign = (c) => (c.align === 'right' ? 'right' : align);
  const drawHead = () => {
    doc.rect(L0, y, W, 20).fill(SUNKEN);
    let x = L0;
    cols.forEach((c, i) => {
      put(String(c.label).toUpperCase(), x + 6, y + 6, { size: 6.5, color: MUTED, width: widths[i] - 12, align: cellAlign(c), single: true });
      x += widths[i];
    });
    y += 20;
  };
  ensure(44);
  put(L('moves', 'Every move'), L0, y, { bold: true, size: 12, width: W, align, single: true });
  y += 20;
  drawHead();
  const rows = box.rows.slice().reverse();
  if (!rows.length) {
    put(L('empty', 'No cash moved in this period.'), L0 + 6, y + 6, { size: 8, color: MUTED, width: W - 12, align });
    y += 26;
  }
  const wi = cols.findIndex(c => c.key === 'what');
  const whatX = L0 + widths.slice(0, wi).reduce((a, b) => a + b, 0);
  const noteW = widths[wi] - 12;
  const clip = (v, n) => { const t = String(v || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
  for (const r of rows) {
    const note = r.note ? clip(r.note, 255) : ''; // the whole note (the box keeps 255 characters)
    const noteH = note ? put(note, 0, 0, { size: 7, width: noteW, align, measure: true }) + 3 : 0;
    if (y + 20 + noteH > BOTTOM) { doc.addPage(); y = 40; drawHead(); } // a move and its note stay on one page
    const cellsLtr = [timeOf(r.at), whatOf(L, r), r.reference || '', r.in ? money(r.in) : '', r.out ? money(r.out) : '', money(r.balance)];
    const colorsLtr = [MUTED, TEXT, MUTED, GREEN, RED, r.balance < 0 ? RED : TEXT];
    const cells = rtl ? [...cellsLtr].reverse() : cellsLtr;
    const colors = rtl ? [...colorsLtr].reverse() : colorsLtr;
    let x = L0;
    cells.forEach((cell, i) => {
      put(String(cell), x + 6, y + 6, { size: 8, color: colors[i], width: widths[i] - 12, align: cellAlign(cols[i]), single: true });
      x += widths[i];
    });
    if (note) put(note, whatX + 6, y + 17, { size: 7, color: MUTED, width: noteW, align });
    doc.moveTo(L0, y + 20 + noteH).lineTo(L0 + W, y + 20 + noteH).lineWidth(0.5).strokeColor(LINE).stroke();
    y += 20 + noteH;
  }

  // Footer on every page: when it was made and the page number
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const footer = `${L('generated', 'Made {{date}}', { date: timeOf(new Date(generatedAt).toISOString()) })} · ${i + 1}/${range.count}`;
    put(footer, L0, doc.page.height - 34, { size: 7, color: MUTED, width: W, align, single: true });
  }
  doc.end();
  return done;
}
