/*
 * Driver statement of account PDF (Drivers › a driver › Statement; lib/driver-account.js), Nov 19 2026.
 *
 * As the merchant statement PDF (lib/merchant-statement-pdf.js): the words come from the page in the user's language
 * (`labels`), text goes through drawRich (Helvetica, Amiri for Arabic and Urdu), right to left pages are mirrored. A header
 * band, the balances, every line with the running balance, then what makes up the balance now. A blank currency prints
 * the amount alone.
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

function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

const KIND_FALLBACK = {
  cod: 'Cash collected', handed_in: 'Cash handed in', delivery: 'Delivery', pickup: 'Pickup', bonus: 'Bonus', incentive: 'Incentive',
  extra: 'Extra pay', tip: 'Tip', penalty: 'Fine', expense: 'Expense', advance: 'Advance', deduction: 'Deduction', short: 'Short at the door',
  credit: 'Credit', closing: 'Pay closing',
};

/** st: the driverAccount() reply. Returns a Buffer. */
export function buildDriverAccountPdf({ statement: st, labels, lang = 'en', generatedAt = Date.now() }) {
  const L = makeL(labels);
  const fmt = moneyFmt(st.currency || '');
  const money = (v, sh) => fmt(v, sh).trim();
  const signed = (v) => (v < 0 ? `- ${money(-v, false)}` : money(v, false));
  const tz = st.timezone;
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const name = st.driver.name || '';
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: `${L('title', 'Driver statement of account')} ${name}`, Author: st.company.name || 'Traseallo' } });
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
  put(`${L('title', 'Driver statement of account')} · ${name}`, L0, 36, { bold: true, size: 18, color: '#ffffff', width: W, align, single: true });
  const contact = [st.driver.phone, st.driver.email].filter(Boolean).join(' · ');
  put([L('period', '{{from}} to {{to}}', { from: dayKey(st.period.from), to: dayKey(st.period.to) }), contact].filter(Boolean).join(' · '), L0, 64,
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
  const sideNote = (v) => (v > 0.004 ? L('sign.owed_to_driver', 'Owed to the driver') : v < -0.004 ? L('sign.driver_owes', 'The driver owes') : L('sign.settled', 'Settled'));
  boxes([
    { label: L('box.opening', 'Opening balance'), value: signed(st.opening_balance), note: sideNote(st.opening_balance) },
    { label: L('box.credit', 'Credits'), value: money(st.totals.credit, false), color: GREEN },
    { label: L('box.debit', 'Debits'), value: money(st.totals.debit, false), color: RED },
    { label: L('box.closing', 'Closing balance'), value: signed(st.closing_balance), note: sideNote(st.closing_balance), fill: '#eef2f8' },
  ]);

  // Lines
  put(L('lines', 'Transactions'), L0, y, { bold: true, size: 12, width: W, align, single: true });
  y += 20;
  const columns = [
    { label: L('col.date', 'Date'), w: 1.05 },
    { label: L('col.details', 'Details'), w: 3.4 },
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
  const row = (cells, { bold = false, colors = [] } = {}) => {
    if (y + 20 > BOTTOM) { doc.addPage(); y = 40; drawHead(); }
    const own = cells.map((_, i) => colors[i] || null);
    const cs = rtl ? [...cells].reverse() : cells;
    const cc = rtl ? own.reverse() : own;
    let x = L0;
    cs.forEach((cell, i) => {
      put(cell == null ? '' : String(cell), x + 6, y + 6, { size: 7.8, bold, color: cc[i] || TEXT, width: widths[i] - 12, align: cols[i].right ? 'right' : align, single: true });
      x += widths[i];
    });
    doc.moveTo(L0, y + 20).lineTo(L0 + W, y + 20).lineWidth(0.5).strokeColor(LINE).stroke();
    y += 20;
  };
  const method = (m) => (m ? L(`method.${m}`, m) : '');
  const category = (c) => (c ? L(`category.${c}`, c) : '');
  const details = (l) => {
    const kind = l.kind === 'deduction' && l.short ? 'short' : l.kind;
    const label = L(`kind.${kind}`, KIND_FALLBACK[kind] || kind);
    if (l.kind === 'cod') return [label, l.order_number, l.recipient_name].filter(Boolean).join(' · ');
    if (l.kind === 'handed_in') return [label, L('orders_n', '{{count}} orders', { count: l.orders }), l.reference_number].filter(Boolean).join(' · ');
    if (l.kind === 'closing') {
      return [label, l.reference_number, l.amount < 0 ? L('paid_to_driver', 'paid to the driver') : L('received_from_driver', 'received from the driver'),
        method(l.method), l.reference].filter(Boolean).join(' · ');
    }
    if (l.kind === 'expense') return [label, category(l.category), l.notes].filter(Boolean).join(' · ');
    if (l.kind === 'advance') return [label, method(l.method), l.notes].filter(Boolean).join(' · ');
    return [label, l.order_number, l.notes].filter(Boolean).join(' · ');
  };
  ensure(60);
  drawHead();
  row(['', L('opening_row', 'Opening balance'), '', '', signed(st.opening_balance)], { bold: true });
  for (const l of st.lines) {
    row([dayOf(l.date), details(l), l.amount > 0 ? money(l.amount, false) : '', l.amount < 0 ? money(-l.amount, false) : '', signed(l.balance)],
      { colors: [null, null, GREEN, RED, l.balance < 0 ? RED : null] });
  }
  if (!st.lines.length) row(['', L('empty', 'Nothing in this period'), '', '', '']);
  row(['', L('closing_row', 'Closing balance'), money(st.totals.credit, false), money(st.totals.debit, false), signed(st.closing_balance)], { bold: true });
  y += 8;
  ensure(24);
  put(L('sign_note', 'A positive balance is owed to the driver; a negative balance is owed by the driver.'), L0, y, { size: 7.5, color: MUTED, width: W, align });
  y += 20;

  // What makes up the balance now
  const now = st.balance_now;
  if (now) {
    ensure(140);
    put(L('now.title', 'What makes up the balance now'), L0, y, { bold: true, size: 12, width: W, align, single: true });
    y += 20;
    const items = [
      [L('now.carried', 'Carried from the last closing'), now.carried],
      [L('now.cash_held', 'Cash still with the driver'), now.cash_held],
      [L('now.pay_open', 'Pay not closed yet'), now.pay_open],
      [L('now.advances_left', 'Advances still owed'), now.advances_left],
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
