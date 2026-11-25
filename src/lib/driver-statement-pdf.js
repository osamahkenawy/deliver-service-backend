/*
 * Driver statement PDF (Driver Earnings › Statements, lib/driver-statement.js).
 *
 * As the report PDF (lib/report-pdf.js): the words come from the page in the user's language
 * (`labels`), text goes through drawRich (Helvetica, Amiri for Arabic and Urdu), right to left
 * pages are mirrored. A header band, the commissions that apply, then per activity its summary
 * boxes and one row per shipment. Under each shipment its address on a light line of its own (Velora, Nov 19 2026: "add
 * the customer's address to the drivers' statement PDF"): the receiver's on a delivery, the pickup address on a pickup.
 */
import PDFDocument from 'pdfkit';
import { drawRich, widthOfRich, registerArabicFonts } from './pdf-common.js';
import { moneyFmt, fmtDayText, rangeLabel } from './report-pdf.js';
import { filterRows, addressText } from './driver-statement.js';

const NAVY = '#152748';
const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SUNKEN = '#f7f9fc';
const GREEN = '#15803d';
const RED = '#be123c';
const AMBER = '#b45309';
const BAND = '#f8fafc'; // the address line under a shipment
const SLATE = '#334155';
const RTL_LANGS = ['ar', 'ur', 'fa', 'he'];

/** Label lookup with {{name}} interpolation; falls back to the English default */
function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

/**
 * statement: the driverStatement() reply. activity: 'pickup' | 'delivery' | '' (both);
 * status / q: the same row filters as the page. Returns a Buffer.
 */
export function buildDriverStatementPdf({ statement: st, labels, lang = 'en', activity = '', status = '', q = '', generatedAt = Date.now() }) {
  const L = makeL(labels);
  const money = moneyFmt(st.currency);
  const tz = st.timezone;
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  // Landscape since Nov 22 2026: a delivery now shows its order price and delivery fee too (nine columns)
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 40, bufferPages: true, info: { Title: L('title', 'Driver statement'), Author: st.company || 'Traseallo' } });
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
  const startX = (x, w) => (rtl ? L0 + W - (x - L0) - w : x); // mirror a box for RTL pages
  let y = 40;
  const ensure = (h) => { if (y + h > BOTTOM) { doc.addPage(); y = 40; } };
  const day = (iso) => (iso ? fmtDayText(Date.parse(iso), tz, lang) : '');

  // Header band
  const d = st.driver;
  doc.rect(0, 0, doc.page.width, 92).fill(NAVY);
  put(st.company || '', L0, 20, { size: 10, color: '#c7d7ee', width: W, align, single: true });
  put(`${L('title', 'Driver statement')} · ${d.full_name}`, L0, 36, { bold: true, size: 18, color: '#ffffff', width: W, align, single: true });
  // One day (Today) prints the day alone
  const period = st.period.from === st.period.to ? fmtDayText(Date.parse(st.period.start), tz, lang)
    : rangeLabel(L, Date.parse(st.period.start), Date.parse(st.period.end) - 1, tz, lang);
  const vehicle = [d.vehicle_type ? L(`vehicle.${d.vehicle_type}`, d.vehicle_type) : '', d.vehicle_plate, d.phone].filter(Boolean).join(' · ');
  put([period, vehicle].filter(Boolean).join(' · '), L0, 64, { size: 9, color: '#cbd5e1', width: W, align, single: true });
  y = 110;

  // The commissions that apply, and what was earned
  const r = st.rates;
  const deliveryRate = r.delivery.rate > 0
    ? (r.delivery.type === 'percentage'
      ? L('rates.delivery_pct', '{{pct}}% of the delivery fee per delivery', { pct: r.delivery.rate })
      : L('rates.delivery_fixed', '{{amount}} per delivery', { amount: money(r.delivery.rate, false) }))
    : L('rates.none', 'None');
  const codRate = r.delivery.cod_pct > 0 ? ` ${L('rates.cod_pct', '+ {{pct}}% of the COD collected', { pct: r.delivery.cod_pct })}` : '';
  const pickupRate = r.pickup > 0 ? L('rates.pickup', '{{amount}} per pickup', { amount: money(r.pickup, false) }) : L('rates.none', 'None');
  put(`${L('rates.delivery', 'Delivery commission')}: ${deliveryRate}${codRate}`, L0, y, { size: 9, color: MUTED, width: W, align, single: true });
  put(`${L('rates.pickup_title', 'Pickup commission')}: ${pickupRate}`, L0, y + 14, { size: 9, color: MUTED, width: W, align, single: true });
  put(`${L('total', 'Total commission')}: ${money(st.total_commission, false)}`, L0, y + 32, { bold: true, size: 12, width: W, align, single: true });
  y += 58;
  if (status || q) {
    const parts = [status ? L(`outcome.${status}`, status) : '', q ? `"${q}"` : ''].filter(Boolean).join(' · ');
    put(L('filtered', 'Rows shown: {{filter}}', { filter: parts }), L0, y - 8, { size: 8, color: AMBER, width: W, align, single: true });
    y += 8;
  }

  const sectionTitle = (text) => {
    ensure(40);
    put(text, L0, y, { bold: true, size: 13, width: W, align, single: true });
    y += 22;
  };

  const kpiBoxes = (items) => {
    ensure(70);
    const gap = 8;
    const bw = (W - gap * (items.length - 1)) / items.length;
    items.forEach((k, i) => {
      const x = startX(L0 + i * (bw + gap), bw);
      doc.roundedRect(x, y, bw, 52, 6).fillAndStroke(SUNKEN, LINE);
      put(String(k.label).toUpperCase(), x + 8, y + 8, { size: 6.5, color: MUTED, width: bw - 16, align, single: true });
      put(k.value, x + 8, y + 22, { bold: true, size: 13, color: k.color || TEXT, width: bw - 16, align, single: true });
    });
    y += 66;
  };

  // The address line: from the Order column to the table's edge, so a long address wraps there and never squeezes the cells
  const addrLabel = `${L('col.address', 'Address')}:`;
  const addrLabelW = widthOfRich(doc, addrLabel, { ...fonts(true), size: 7 });
  const clip = (v, n) => { const t = String(v || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };

  /** columns: [{ label, w (share of width), align: 'right' }], the date first; rows: [{ cells, colors?, band? }] */
  const table = (columns, rows, emptyText) => {
    const cols = rtl ? [...columns].reverse() : columns;
    const total = cols.reduce((s, c) => s + c.w, 0);
    const widths = cols.map(c => (c.w / total) * W);
    const cellAlign = (c) => (c.align === 'right' ? 'right' : align); // amounts stay right aligned, as in the report PDF
    const dateW = rtl ? widths[widths.length - 1] : widths[0]; // the date sits first (last on right to left pages)
    const bandX = rtl ? L0 : L0 + dateW;
    const bandW = W - dateW;
    const textW = bandW - 12 - addrLabelW - 5;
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
    drawHead();
    if (!rows.length) { put(emptyText, L0 + 6, y + 6, { size: 8, color: MUTED, width: W - 12, align }); y += 26; return; }
    for (const row of rows) {
      const cells = rtl ? [...row.cells].reverse() : row.cells;
      const own = row.cells.map((_, i) => row.colors?.[i] || null); // one per cell, so mirroring keeps them in place
      const colors = rtl ? own.reverse() : own;
      const band = row.band ? clip(row.band, 300) : '';
      const bandH = band ? Math.max(put(band, 0, 0, { size: 7.5, width: textW, align, measure: true }), 9) + 7 : 0;
      if (y + 20 + bandH > BOTTOM) { doc.addPage(); y = 40; drawHead(); } // a shipment and its address stay on one page
      let x = L0;
      cells.forEach((cell, i) => {
        put(cell == null ? '' : String(cell), x + 6, y + 6, { size: 8, color: colors[i] || TEXT, width: widths[i] - 12, align: cellAlign(cols[i]), single: true });
        x += widths[i];
      });
      if (bandH) {
        doc.rect(bandX, y + 20, bandW, bandH).fill(BAND);
        put(addrLabel, rtl ? bandX + bandW - 6 - addrLabelW : bandX + 6, y + 23.5, { bold: true, size: 7, color: MUTED, width: addrLabelW + 1, single: true, align });
        put(band, rtl ? bandX + 6 : bandX + 6 + addrLabelW + 5, y + 23, { size: 7.5, color: SLATE, width: textW, align });
      }
      doc.moveTo(L0, y + 20 + bandH).lineTo(L0 + W, y + 20 + bandH).lineWidth(0.5).strokeColor(LINE).stroke();
      y += 20 + bandH;
    }
    y += 16;
  };

  const outcomeText = (row) => {
    if (row.outcome === 'pending') return `${L('outcome.pending', 'Pending')} · ${L(`step.${row.step}`, String(row.step || '').replace(/_/g, ' '))}`;
    if (row.outcome === 'failed') {
      return row.failed_attempts > 1
        ? L('outcome.failed_times', 'Failed ({{count}} times)', { count: row.failed_attempts })
        : L('outcome.failed', 'Failed');
    }
    return L('outcome.completed', 'Completed');
  };
  const outcomeColor = (row) => (row.outcome === 'completed' ? GREEN : row.outcome === 'failed' ? RED : AMBER);
  const col = (key, fallback, w, alignTo) => ({ label: L(`col.${key}`, fallback), w, align: alignTo });

  const sections = [
    ['pickup', st.pickups, L('pickups', 'Pickups')],
    ['delivery', st.deliveries, L('deliveries', 'Deliveries')],
  ].filter(([key]) => !activity || activity === key);

  sections.forEach(([key, part, title], idx) => {
    if (idx > 0) ensure(200);
    sectionTitle(title);
    const s = part.summary;
    kpiBoxes([
      { label: L('kpi.assigned', 'Assigned'), value: String(s.assigned) },
      { label: L('kpi.completed', 'Completed'), value: String(s.completed), color: GREEN },
      { label: L('kpi.pending', 'Pending'), value: String(s.pending), color: AMBER },
      { label: L('kpi.failed', 'Failed'), value: String(s.failed), color: RED },
      ...(key === 'delivery' ? [{ label: L('kpi.cod', 'COD collected'), value: money(s.cod_collected) }] : []),
      { label: L('kpi.commission', 'Commission'), value: money(s.commission) },
    ]);
    const rows = filterRows(part.rows, { status, q });
    const isPickup = key === 'pickup';
    // The merchant's own order number gets a column only when these rows carry one (owner, Nov 21 2026),
    // so statements for merchants who don't use references look exactly as they did
    const hasRef = rows.some((r) => r.order_reference);
    table(
      [
        col('date', 'Date', 1.15),
        col('order', 'Order', 1.6),
        ...(hasRef ? [col('reference', 'Reference', 1.35)] : []),
        isPickup ? col('merchant', 'Merchant', 2.2) : col('recipient', 'Recipient', 2.2),
        col('status', 'Status', 1.7),
        // a delivery's order price and delivery fee (owner, Nov 22 2026), then the cash
        ...(isPickup ? [] : [col('order_price', 'Order price', 1, 'right'), col('fee', 'Delivery fee', 1, 'right'), col('cod', 'COD', 1, 'right')]),
        col('commission', 'Commission', 1.05, 'right'),
      ],
      rows.map((row) => {
        const who = isPickup ? (row.merchant || '') : [row.recipient_name, row.area].filter(Boolean).join(', ');
        const cells = [day(row.date), row.order_number, ...(hasRef ? [row.order_reference || ''] : []), who, outcomeText(row),
          ...(isPickup ? [] : [row.order_price ? money(row.order_price, false) : '', row.delivery_fee ? money(row.delivery_fee, false) : '',
            row.cod_amount ? money(row.cod_amount, false) : '']), row.commission ? money(row.commission, false) : ''];
        const colors = [null, null, ...(hasRef ? [null] : []), null, outcomeColor(row)];
        return { cells, colors, band: addressText(row, L) };
      }),
      L('empty', 'Nothing in this period')
    );
  });

  // Footer on every page
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const text = L('footer', 'Made {{date}} · Page {{page}} of {{pages}}', { date: fmtDayText(generatedAt, tz, lang), page: i + 1, pages: range.count });
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // the footer sits below the text area; don't let it start a page
    put(text, L0, doc.page.height - 32, { size: 7, color: MUTED, width: W, align: rtl ? 'left' : 'right', single: true });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return done;
}
