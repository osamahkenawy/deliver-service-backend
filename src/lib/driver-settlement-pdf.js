/*
 * Driver closing statement PDF (Driver Earnings › Closing, lib/driver-settlements.js).
 *
 * As the other PDFs (lib/report-pdf.js): the words come from the page in the user's language
 * (`labels`), text goes through drawRich (Helvetica, Amiri for Arabic and Urdu), right to left pages
 * are mirrored. A header band, the totals, every line in "driver owes" / "owed to the driver"
 * columns, then signature lines for the hand over.
 * Velora, Nov 16 2026 ("how many pickups and deliveries he did, what COD he collected, who paid the fuel, who pays whom,
 * plus the method"): a This period row (deliveries, pickups, failed, returns, COD taken, handed in; getClosing().period),
 * one line saying who paid whom how much and how, and an Expenses table with who paid each (the company's are recorded,
 * not in the balance; getClosing().company_expenses).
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
  carried: 'Carried from the last closing', cod: 'COD collected', delivery: 'Delivery commission', pickup: 'Pickup commission',
  bonus: 'Bonus', incentive: 'Incentive', extra: 'Extra pay', tip: 'Tip', penalty: 'Penalty', expense: 'Expense paid by the driver',
  advance: 'Advance', deduction: 'Deduction', credit: 'Credit to the driver',
};

/** The rule a line was paid by (release 2.1f-b, D111): "12.4 km × AED 1.20", "20% of AED 25.00", a weekly bonus, an advance's part */
function ruleLine(L, r, money) {
  if (!r || typeof r !== 'object') return '';
  const num = (v) => (Number(v) || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (r.t === 'km') return L('rule.km', '{{km}} km × {{rate}}', { km: num(r.km), rate: money(r.r, false) });
  if (r.t === 'pct') return L('rule.pct', '{{rate}}% of {{fee}}', { rate: num(r.r), fee: money(r.f, false) });
  if (r.t === 'week_bonus') return L('rule.week_bonus', '{{count}} deliveries in the week', { count: num(r.n) });
  if (r.t === 'repay') return L('rule.repay', '{{now}} of {{total}}, {{left}} left', { now: money(r.now, false), total: money(r.total, false), left: money(r.left_after, false) });
  return '';
}

/** closing: the getClosing() reply. Returns a Buffer. */
export function buildClosingPdf({ closing: c, labels, lang = 'en', generatedAt = Date.now() }) {
  const L = makeL(labels);
  const money = moneyFmt(c.currency);
  const tz = c.timezone;
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: `${L('title', 'Driver closing')} ${c.number}`, Author: c.company || 'Traseallo' } });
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
  const day = (v) => (v ? fmtDayText(Date.parse(v), tz, lang) : '');
  let y = 40;
  const ensure = (h) => { if (y + h > BOTTOM) { doc.addPage(); y = 40; } };

  // Header band
  doc.rect(0, 0, doc.page.width, 92).fill(NAVY);
  put(c.company || '', L0, 20, { size: 10, color: '#c7d7ee', width: W, align, single: true });
  put(`${L('title', 'Driver closing')} ${c.number} · ${c.driver.full_name}`, L0, 36, { bold: true, size: 18, color: '#ffffff', width: W, align, single: true });
  const since = c.previous_at ? L('since', 'Since the closing of {{date}}', { date: day(c.previous_at) }) : L('first', 'First closing');
  const vehicle = [c.driver.vehicle_type ? L(`vehicle.${c.driver.vehicle_type}`, c.driver.vehicle_type) : '', c.driver.vehicle_plate, c.driver.phone].filter(Boolean).join(' · ');
  put([`${L('closed_on', 'Closed on {{date}}', { date: day(c.created_at) })}`, since, vehicle].filter(Boolean).join(' · '), L0, 64, { size: 9, color: '#cbd5e1', width: W, align, single: true });
  y = 106;

  if (c.status === 'voided') {
    doc.roundedRect(L0, y, W, 26, 6).fill('#fff1f2');
    put(L('voided', 'Undone on {{date}}', { date: day(c.voided_at) }) + (c.void_reason ? `: ${c.void_reason}` : ''), L0 + 10, y + 8, { bold: true, size: 9, color: RED, width: W - 20, align, single: true });
    y += 36;
  }

  // Totals
  const boxes = (items, h = 52, big = false) => {
    ensure(h + 14);
    const gap = 8;
    const bw = (W - gap * (items.length - 1)) / items.length;
    items.forEach((k, i) => {
      const x = startX(L0 + i * (bw + gap), bw);
      doc.roundedRect(x, y, bw, h, 6).fillAndStroke(k.fill || SUNKEN, LINE);
      put(String(k.label).toUpperCase(), x + 8, y + 8, { size: 6.5, color: k.labelColor || MUTED, width: bw - 16, align, single: true });
      put(k.value, x + 8, y + (big ? 24 : 22), { bold: true, size: big ? 15 : 12, color: k.color || TEXT, width: bw - 16, align, single: true });
      if (k.note) put(k.note, x + 8, y + h - 16, { size: 7, color: k.noteColor || MUTED, width: bw - 16, align, single: true });
    });
    y += h + 12;
  };
  const signed = (v) => (v < 0 ? `- ${money(-v, false)}` : money(v, false));
  if (c.period) {
    const p = c.period;
    put(L('summary.title', 'This period'), L0, y, { bold: true, size: 10, color: MUTED, width: W, align, single: true });
    y += 16;
    boxes([
      { label: L('summary.deliveries', 'Deliveries'), value: String(p.deliveries) },
      { label: L('summary.pickups', 'Pickups'), value: String(p.pickups) },
      { label: L('summary.failed', 'Failed attempts'), value: String(p.failed) },
      { label: L('summary.returned', 'Returns'), value: String(p.returned) },
      { label: L('summary.cod', 'COD taken'), value: money(p.cod.total, false), note: L('summary.cod_orders', 'Orders: {{count}}', { count: p.cod.orders }) },
      { label: L('summary.handed_in', 'Handed in'), value: money(p.handed_in.total, false), note: L('summary.handed_count', 'Times: {{count}}', { count: p.handed_in.count }) },
    ], 58);
  }
  boxes([
    { label: L('box.carried', 'Carried in'), value: signed(c.opening_balance) },
    { label: L('box.cod', 'COD collected'), value: money(c.cod_total, false) },
    { label: L('box.earnings', 'Commissions'), value: money(c.earnings_total, false) },
    { label: L('box.expenses', 'Expenses'), value: money(c.expenses_total, false) },
    { label: L('box.adjustments', 'Adjustments'), value: signed(c.adjustments_total) },
  ]);
  const netText = c.net_due >= 0 ? L('net.driver_pays', 'The driver pays') : L('net.company_pays', 'The company pays the driver');
  const recText = c.amount_received >= 0 ? L('received.from_driver', 'Received from the driver') : L('received.to_driver', 'Paid to the driver');
  boxes([
    { label: L('box.net', 'Net due'), value: money(Math.abs(c.net_due), false), note: netText, fill: '#eef2f8' },
    { label: L('box.received', 'Settled now'), value: money(Math.abs(c.amount_received), false), note: [recText, c.method ? L(`method.${c.method}`, c.method) : '', c.reference].filter(Boolean).join(' · '), color: GREEN },
    { label: L('box.carried_forward', 'Carried to the next closing'), value: signed(c.carried_forward), color: c.carried_forward ? RED : TEXT,
      note: c.carried_forward > 0 ? L('carried.driver_owes', 'The driver still owes this') : c.carried_forward < 0 ? L('carried.company_owes', 'The company still owes this') : L('carried.none', 'Nothing carried') },
  ], 62, true);
  // Who paid whom, how much and how, in one line
  {
    const amount = money(Math.abs(c.amount_received), false);
    const sentence = c.amount_received > 0.004 ? L('settle.driver_paid', 'The driver paid the company {{amount}}', { amount })
      : c.amount_received < -0.004 ? L('settle.company_paid', 'The company paid the driver {{amount}}', { amount }) : L('settle.nothing', 'Nothing was paid in this closing');
    const how = [Math.abs(c.amount_received) > 0.004 && c.method ? L(`method.${c.method}`, c.method) : '', c.reference ? L('settle.ref', 'Reference {{ref}}', { ref: c.reference }) : ''].filter(Boolean).join(' · ');
    ensure(36);
    doc.roundedRect(L0, y, W, 26, 6).fill('#ecfdf5');
    put([sentence, how].filter(Boolean).join(' · '), L0 + 10, y + 8, { bold: true, size: 9.5, color: GREEN, width: W - 20, align, single: true });
    y += 36;
  }

  // Lines
  put(L('lines', 'What this closing settles'), L0, y, { bold: true, size: 12, width: W, align, single: true });
  y += 20;
  const columns = [
    { label: L('col.date', 'Date'), w: 1.1 },
    { label: L('col.line', 'Line'), w: 3.3 },
    { label: L('col.driver_owes', 'Driver owes'), w: 1.2, right: true },
    { label: L('col.owed_to_driver', 'Owed to driver'), w: 1.2, right: true },
  ];
  const cols = rtl ? [...columns].reverse() : columns;
  const total = cols.reduce((s, col) => s + col.w, 0);
  const widths = cols.map(col => (col.w / total) * W);
  // The table heads: the lines', then the expenses' (same columns, other words); a page break repeats the one in use
  const headWith = (labels) => () => {
    doc.rect(L0, y, W, 20).fill(SUNKEN);
    let x = L0;
    const ls = rtl ? [...labels].reverse() : labels;
    cols.forEach((col, i) => {
      put(String(ls[i]).toUpperCase(), x + 6, y + 6, { size: 6.5, color: MUTED, width: widths[i] - 12, align: col.right ? 'right' : align, single: true });
      x += widths[i];
    });
    y += 20;
  };
  let drawHead = headWith(columns.map((col) => col.label));
  const row = (cells, { bold = false, colors = [] } = {}) => {
    if (y + 20 > BOTTOM) { doc.addPage(); y = 40; drawHead(); }
    const own = cells.map((_, i) => colors[i] || null);
    const cs = rtl ? [...cells].reverse() : cells;
    const cc = rtl ? own.reverse() : own;
    let x = L0;
    cs.forEach((cell, i) => {
      put(cell == null ? '' : String(cell), x + 6, y + 6, { size: 8, bold, color: cc[i] || TEXT, width: widths[i] - 12, align: cols[i].right ? 'right' : align, single: true });
      x += widths[i];
    });
    doc.moveTo(L0, y + 20).lineTo(L0 + W, y + 20).lineWidth(0.5).strokeColor(LINE).stroke();
    y += 20;
  };
  ensure(60);
  drawHead();
  let owes = 0, owed = 0;
  const expense = (d) => d.replace(/^(fuel|toll|parking|maintenance|other)(: )?/, (m, cat, sep) => `${L(`category.${cat}`, cat)}${sep || ''}`);
  for (const l of c.lines) {
    const label = l.kind === 'expense' && l.description
      ? `${L('kind.expense', KIND_FALLBACK.expense)} · ${expense(l.description)}`
      : [L(`kind.${l.kind}`, KIND_FALLBACK[l.kind] || l.kind), l.order_number, l.kind === 'carried' ? l.description : (l.kind !== 'cod' && l.description && !l.order_number ? l.description : '')].filter(Boolean).join(' · ');
    if (l.amount > 0) owes += l.amount; else owed -= l.amount;
    row([day(l.happened_at), [label, ruleLine(L, l.rule, money)].filter(Boolean).join(' · '), l.amount > 0 ? money(l.amount, false) : '', l.amount < 0 ? money(-l.amount, false) : ''], { colors: [null, null, null, GREEN] });
  }
  if (!c.lines.length) row(['', L('empty', 'Nothing was open'), '', '']);
  row(['', L('col.total', 'Total'), money(owes, false), money(owed, false)], { bold: true });
  y += 10;

  // Expenses, with who paid each: the driver's are in the lines above, the company's are recorded only
  const spent = [
    ...c.lines.filter((l) => l.kind === 'expense').map((l) => ({ day: l.happened_at, what: expense(l.description || ''), by: 'driver', amount: -l.amount })),
    ...(c.company_expenses || []).map((x) => ({ day: x.spent_on, what: [L(`category.${x.category}`, x.category), x.notes].filter(Boolean).join(': '), by: 'company', amount: x.amount })),
  ];
  if (spent.length) {
    ensure(70);
    y += 6;
    put(L('expenses.title', 'Expenses'), L0, y, { bold: true, size: 12, width: W, align, single: true });
    y += 20;
    drawHead = headWith([L('col.date', 'Date'), L('expenses.what', 'What for'), L('expenses.paid_by', 'Paid by'), L('expenses.amount', 'Amount')]);
    drawHead();
    for (const x of spent) {
      row([day(x.day), x.what, x.by === 'company' ? L('expenses.by_company', 'The company') : L('expenses.by_driver', 'The driver'), money(x.amount, false)]);
    }
    if (spent.some((x) => x.by === 'company')) {
      ensure(20);
      put(L('expenses.company_note', 'Expenses the company paid are recorded here and are not in the balance.'), L0, y + 4, { size: 7.5, color: MUTED, width: W, align });
      y += 18;
    }
    y += 6;
  }
  if (c.notes) {
    ensure(30);
    put(`${L('notes', 'Notes')}: ${c.notes}`, L0, y, { size: 8.5, color: MUTED, width: W, align });
    y += 24;
  }

  // Signatures
  ensure(70);
  y += 24;
  const sw = (W - 40) / 2;
  [[L('sign.driver', 'Driver'), c.driver.full_name], [L('sign.received_by', 'For the company'), c.created_by_name || '']].forEach(([label, name], i) => {
    const x = startX(L0 + i * (sw + 40), sw);
    doc.moveTo(x, y + 24).lineTo(x + sw, y + 24).lineWidth(0.7).strokeColor('#94a3b8').stroke();
    put(label, x, y + 30, { size: 8, color: MUTED, width: sw, align, single: true });
    put(name, x, y + 42, { size: 8.5, bold: true, width: sw, align, single: true });
  });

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
