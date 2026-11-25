/*
 * Report PDF (Reports page export and scheduled report emails).
 *
 * The words come from the page in the user's language (`labels`, built by the frontend's
 * reportLabels.js and saved with each schedule), so the server needs no translations. Text goes
 * through drawRich (lib/pdf-common.js): Helvetica, with Amiri for Arabic and Urdu. Pages: a header
 * band, KPI boxes, a daily chart where the report has one, then the report's tables.
 */
import PDFDocument from 'pdfkit';
import { drawRich, registerArabicFonts } from './pdf-common.js';

const NAVY = '#152748';
const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SUNKEN = '#f7f9fc';
const BAR = '#244066';
const BAR_LIGHT = '#c7d7ee';
const CORAL = '#eb5238';
const GREEN = '#15803d';
const RED = '#be123c';

const nf = new Intl.NumberFormat('en-US');
const num = (v) => nf.format(Math.round(Number(v) || 0));
const pct = (v, d = 1) => (v == null ? '-' : `${Number(v).toFixed(d)}%`);
const dur = (m) => {
  if (m == null) return '-';
  const v = Math.max(0, Math.round(m));
  if (v < 60) return `${v}m`;
  if (v < 1440) return `${Math.floor(v / 60)}h${v % 60 ? ` ${v % 60}m` : ''}`;
  return `${Math.floor(v / 1440)}d ${Math.round((v % 1440) / 60)}h`;
};

/** Label lookup with {{name}} interpolation; falls back to the English default */
function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

export function moneyFmt(currency) {
  return (v, short = true) => {
    const n = Number(v) || 0;
    const big = short && Math.abs(n) >= 1000;
    return `${currency} ${n.toLocaleString('en-US', big ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };
}

const localeFor = (lang) => (!lang || String(lang).startsWith('en') ? 'en-GB' : lang);
export function fmtDayText(ms, timeZone, lang, withYear = true) {
  try { return new Intl.DateTimeFormat(localeFor(lang), { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone }).format(new Date(ms)); } catch { return new Date(ms).toISOString().slice(0, 10); }
}
export function rangeLabel(L, fromMs, toMs, timeZone, lang) {
  return L('range_text', '{{from}} to {{to}}', { from: fmtDayText(fromMs, timeZone, lang, false), to: fmtDayText(toMs, timeZone, lang, true) });
}

const RTL_LANGS = ['ar', 'ur', 'fa', 'he'];
const REASON_KEYS = ['no_answer', 'wrong_address', 'refused', 'not_available', 'damaged', 'reschedule', 'incomplete_address', 'security_issue', 'other'];

/**
 * sections: [{ tab, data }] where data is the GET /reports/v2/:tab reply.
 * Returns a Buffer.
 */
export function buildReportPdf({ company, sections, labels, lang = 'en', currency = 'AED', timeZone = 'Asia/Dubai', generatedAt = Date.now() }) {
  const L = makeL(labels);
  const money = moneyFmt(currency);
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: L('title', 'Reports'), Author: company || 'Traseallo' } });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const hasAmiri = registerArabicFonts(doc);
  const fonts = (bold) => ({ font: bold ? 'Helvetica-Bold' : 'Helvetica', arabicFont: hasAmiri ? (bold ? 'Amiri-Bold' : 'Amiri') : undefined });
  const put = (text, x, y, { bold = false, size = 9, color = TEXT, ...o } = {}) => drawRich(doc, text, x, y, { ...fonts(bold), size, color, ...o });
  const L0 = 40;
  const W = doc.page.width - 80;
  const BOTTOM = doc.page.height - 50;
  const startX = (x, w) => (rtl ? L0 + W - (x - L0) - w : x); // mirror a box for RTL pages
  let y = 40;

  const ensure = (h) => { if (y + h > BOTTOM) { doc.addPage(); y = 40; } };

  const header = (tabKey, meta) => {
    doc.rect(0, 0, doc.page.width, 92).fill(NAVY);
    put(company || '', L0, 22, { size: 10, color: '#c7d7ee', width: W, align: rtl ? 'right' : 'left', single: true });
    put(`${L('title', 'Reports')} · ${L(`tabs.${tabKey}`, tabKey)}`, L0, 38, { bold: true, size: 18, color: '#ffffff', width: W, align: rtl ? 'right' : 'left', single: true });
    const period = rangeLabel(L, meta.from, meta.to - 1, timeZone, lang);
    const compared = meta.compare !== 'none'
      ? L('compared_with', 'Compared with {{range}}', { range: rangeLabel(L, meta.prev_from, meta.prev_to - 1, timeZone, lang) })
      : L('not_compared', 'Not compared');
    put(`${period} · ${compared}${meta.filtered ? ` · ${L('export.filtered', 'with your filters')}` : ''}`, L0, 64, { size: 9, color: '#cbd5e1', width: W, align: rtl ? 'right' : 'left', single: true });
    y = 112;
  };

  const sectionTitle = (text) => {
    ensure(40);
    put(text, L0, y, { bold: true, size: 12, width: W, align: rtl ? 'right' : 'left', single: true });
    y += 20;
  };

  const kpiBoxes = (items) => {
    ensure(70);
    const gap = 8;
    const bw = (W - gap * (items.length - 1)) / items.length;
    items.forEach((k, i) => {
      const x = startX(L0 + i * (bw + gap), bw);
      doc.roundedRect(x, y, bw, 60, 6).fillAndStroke(SUNKEN, LINE);
      const al = rtl ? 'right' : 'left';
      put(String(k.label).toUpperCase(), x + 8, y + 8, { size: 6.5, color: MUTED, width: bw - 16, align: al, single: true });
      put(k.value, x + 8, y + 21, { bold: true, size: 13, width: bw - 16, align: al, single: true });
      if (k.note) put(k.note, x + 8, y + 42, { size: 7, color: k.tone === 'good' ? GREEN : k.tone === 'bad' ? RED : MUTED, width: bw - 16, align: al, single: true });
    });
    y += 74;
  };

  /** columns: [{ label, w (share of width), align: 'right' }]; rows: arrays of cell text */
  const table = (columns, rows, { emptyText } = {}) => {
    const cols = rtl ? [...columns].reverse() : columns;
    const total = cols.reduce((s, c) => s + c.w, 0);
    const widths = cols.map(c => (c.w / total) * W);
    const drawHead = () => {
      doc.rect(L0, y, W, 20).fill(SUNKEN);
      let x = L0;
      cols.forEach((c, i) => {
        put(String(c.label).toUpperCase(), x + 6, y + 6, { size: 6.5, color: MUTED, width: widths[i] - 12, align: c.align === 'right' ? 'right' : (rtl ? 'right' : 'left'), single: true });
        x += widths[i];
      });
      y += 20;
    };
    ensure(44);
    drawHead();
    if (!rows.length) { put(emptyText || '—', L0 + 6, y + 6, { size: 8, color: MUTED, width: W - 12, align: rtl ? 'right' : 'left' }); y += 24; return; }
    for (const row of rows) {
      const cells = rtl ? [...row].reverse() : row;
      if (y + 20 > BOTTOM) { doc.addPage(); y = 40; drawHead(); }
      let x = L0;
      cells.forEach((cell, i) => {
        const c = cols[i];
        put(cell == null ? '' : String(cell), x + 6, y + 6, { size: 8, width: widths[i] - 12, align: c.align === 'right' ? 'right' : (rtl ? 'right' : 'left'), single: true, bold: i === (rtl ? cells.length - 1 : 0) && c.bold });
        x += widths[i];
      });
      doc.moveTo(L0, y + 20).lineTo(L0 + W, y + 20).lineWidth(0.5).strokeColor(LINE).stroke();
      y += 20;
    }
    y += 14;
  };

  /** Simple stacked daily bars: series rows with `parts` keys */
  const chart = (series, parts, colors, valueFmt) => {
    if (!series?.length) return;
    ensure(130);
    const H = 100;
    const max = Math.max(1, ...series.map(s => parts.reduce((t, p) => t + (Number(s[p]) || 0), 0)));
    const slot = W / series.length;
    const bw = Math.max(1.5, Math.min(14, slot * 0.6));
    doc.moveTo(L0, y + H).lineTo(L0 + W, y + H).lineWidth(0.5).strokeColor(LINE).stroke();
    series.forEach((s, i) => {
      let base = y + H;
      const idx = rtl ? series.length - 1 - i : i;
      parts.forEach((p, k) => {
        const h = ((Number(s[p]) || 0) / max) * H;
        if (h > 0) { doc.rect(L0 + idx * slot + (slot - bw) / 2, base - h, bw, h).fill(colors[k]); base -= h; }
      });
    });
    put(valueFmt(max), L0, y - 2, { size: 6.5, color: MUTED, width: 80, align: rtl ? 'right' : 'left', single: true });
    put(series[0].date, rtl ? L0 + W - 80 : L0, y + H + 4, { size: 6.5, color: MUTED, width: 80, align: rtl ? 'right' : 'left', single: true });
    put(series[series.length - 1].date, rtl ? L0 : L0 + W - 80, y + H + 4, { size: 6.5, color: MUTED, width: 80, align: rtl ? 'left' : 'right', single: true });
    y += H + 22;
  };

  const delta = (cur, prev, kind) => {
    if (cur == null || prev == null) return null;
    if (kind === 'pts') { const d = Math.round((cur - prev) * 10) / 10; return { note: `${d >= 0 ? '+' : '-'}${Math.abs(d).toFixed(1)} ${L('pts', 'pts')}`, tone: d >= 0 ? 'good' : 'bad' }; }
    if (kind === 'min') { const d = Math.round(cur - prev); return { note: d <= 0 ? L('delta.faster', '{{value}} faster', { value: dur(-d) }) : L('delta.slower', '{{value}} slower', { value: dur(d) }), tone: d <= 0 ? 'good' : 'bad' }; }
    if (!prev) return null;
    const p = ((cur - prev) / prev) * 100;
    return { note: `${p >= 0 ? '+' : '-'}${Math.abs(p).toFixed(1)}%`, tone: p >= 0 ? 'good' : 'bad' };
  };
  const reason = (r) => (!r || r === 'unspecified' ? L('reason_unspecified', 'No reason given') : REASON_KEYS.includes(r) ? L(`reasons.${r}`, r.replace(/_/g, ' ')) : r);
  const grade = (g) => (g ? L(`grade.${g}`, g) : '—');
  const deliveryKpis = (k) => [
    { label: L('kpi.orders', 'Orders'), value: num(k.cur.orders), ...delta(k.cur.orders, k.prev?.orders, 'pct') },
    { label: L('kpi.delivered', 'Delivered'), value: num(k.cur.delivered), note: `${pct(k.cur.success_rate)} ${L('kpi.success_rate', 'success rate')}` },
    { label: L('kpi.on_time', 'On time'), value: pct(k.cur.on_time_rate), ...delta(k.cur.on_time_rate, k.prev?.on_time_rate, 'pts') },
    { label: L('kpi.avg_delivery', 'Avg delivery'), value: dur(k.cur.avg_delivery_min), ...delta(k.cur.avg_delivery_min, k.prev?.avg_delivery_min, 'min') },
    { label: L('kpi.revenue', 'Revenue'), value: money(k.cur.revenue), ...delta(k.cur.revenue, k.prev?.revenue, 'pct') },
  ];
  const col = (key, fallback, w, align) => ({ label: L(`col.${key}`, fallback), w, align });

  const merchantsTable = (m, limit) => table(
    [col('merchant', 'Merchant', 3), col('orders', 'Orders', 1, 'right'), col('success', 'Success', 1, 'right'), col('revenue', 'Revenue', 1.4, 'right'), col('cod_due', 'COD due', 1.4, 'right')],
    m.rows.slice(0, limit).map(r => [r.name || L('no_merchant', 'No merchant'), num(r.orders), pct(r.success_rate), money(r.revenue), money(r.cod_due)]));
  const driversTable = (d, limit, full) => table(
    full
      ? [col('driver', 'Driver', 2.6), col('delivered', 'Delivered', 1, 'right'), col('failed', 'Failed', 0.9, 'right'), col('success', 'Success', 1, 'right'), col('on_time', 'On time', 1, 'right'), col('avg_time', 'Avg time', 1, 'right'), col('cod_held', 'COD held', 1.3, 'right'), col('earnings', 'Earnings', 1.3, 'right'), col('grade', 'Grade', 1.2)]
      : [col('driver', 'Driver', 3), col('delivered', 'Delivered', 1, 'right'), col('success', 'Success', 1, 'right'), col('on_time', 'On time', 1, 'right'), col('grade', 'Grade', 1.3)],
    d.rows.slice(0, limit).map(r => (full
      ? [r.name, num(r.delivered), num(r.failed), pct(r.success_rate), pct(r.on_time_rate), dur(r.avg_delivery_min), money(r.cod_held), r.earnings == null ? '—' : money(r.earnings), grade(r.grade)]
      : [r.name, num(r.delivered), pct(r.success_rate), pct(r.on_time_rate), grade(r.grade)])));
  const zonesTable = (z, limit) => table(
    [col('zone', 'Zone', 3), col('orders', 'Orders', 1, 'right'), col('success', 'Success', 1, 'right'), col('on_time', 'On time', 1, 'right'), col('avg_time', 'Avg time', 1, 'right'), col('failed', 'Failed', 1, 'right'), col('share', 'Share of orders', 1.2, 'right')],
    z.rows.slice(0, limit).map(r => [r.name || L('no_zone', 'No zone'), num(r.orders), pct(r.success_rate), pct(r.on_time_rate), dur(r.avg_delivery_min), num(r.failed), pct(r.share, 0)]));
  const reasonsTable = (reasons, k) => {
    const failed = k.cur.failed + k.cur.returned;
    table([col('reason', 'Reason', 4), col('orders', 'Orders', 1, 'right'), col('share', 'Share', 1, 'right')],
      reasons.map(r => [reason(r.reason), num(r.count), pct(failed ? (r.count / failed) * 100 : 0, 0)]), { emptyText: L('reasons.none_title', 'No failed deliveries') });
  };

  sections.forEach(({ tab, data }, idx) => {
    if (idx > 0) doc.addPage();
    header(tab, data.meta);
    if (tab === 'overview' || tab === 'deliveries') {
      kpiBoxes(deliveryKpis(data.kpis));
      sectionTitle(L('chart.title', 'Orders over time'));
      chart(data.series, ['delivered', 'failed', 'other'], [BAR, CORAL, BAR_LIGHT], num);
      const c = data.kpis.cur;
      sectionTitle(L('outcome.title', 'Delivery outcomes'));
      table([col('outcome', 'Outcome', 4), col('orders', 'Orders', 1, 'right'), col('share', 'Share', 1, 'right')],
        [['delivered', c.delivered], ['failed', c.failed], ['returned', c.returned], ['cancelled', c.cancelled], ['open', c.in_progress]]
          .map(([k, v]) => [L(`outcome.${k}`, k), num(v), pct(c.orders ? (v / c.orders) * 100 : 0)]));
      sectionTitle(L('reasons.title', 'Why deliveries failed'));
      reasonsTable(data.reasons, data.kpis);
    }
    if (tab === 'overview') {
      sectionTitle(L('merchants.top', 'Top merchants')); merchantsTable(data.merchants, 5);
      sectionTitle(L('drivers.top', 'Top drivers')); driversTable(data.drivers, 5, false);
      sectionTitle(L('zones.title', 'Zones')); zonesTable(data.zones, 10);
    }
    if (tab === 'deliveries') {
      sectionTitle(L('types.title', 'Order types'));
      table([col('type', 'Type', 3), col('orders', 'Orders', 1, 'right'), col('success', 'Success', 1, 'right'), col('avg_time', 'Avg time', 1, 'right')],
        data.order_types.map(x => [L(`order_type.${x.type}`, x.type), num(x.orders), pct(x.success_rate), dur(x.avg_delivery_min)]));
      sectionTitle(L('time.title', 'Delivery time'));
      table([col('time', 'Time', 3), col('orders', 'Orders', 1, 'right'), col('share', 'Share', 1, 'right')],
        data.delivery_time.buckets.map(b => [L(`time.${b.key}`, b.key), num(b.count), pct(b.share, 0)]));
    }
    if (tab === 'drivers') {
      const k = data.kpis;
      kpiBoxes([
        { label: L('kpi.active_drivers', 'Active drivers'), value: num(k.cur.drivers), note: L('kpi.of_team', 'of {{count}}', { count: data.team }) },
        { label: L('kpi.success', 'Success rate'), value: pct(k.cur.success_rate), ...delta(k.cur.success_rate, k.prev?.success_rate, 'pts') },
        { label: L('kpi.on_time', 'On time'), value: pct(k.cur.on_time_rate), ...delta(k.cur.on_time_rate, k.prev?.on_time_rate, 'pts') },
        { label: L('kpi.avg_delivery', 'Avg delivery'), value: dur(k.cur.avg_delivery_min), ...delta(k.cur.avg_delivery_min, k.prev?.avg_delivery_min, 'min') },
        { label: L('kpi.delivered', 'Delivered'), value: num(k.cur.delivered), ...delta(k.cur.delivered, k.prev?.delivered, 'pct') },
      ]);
      sectionTitle(L('drivers.board', 'Driver leaderboard'));
      driversTable(data.leaderboard, 60, true);
    }
    if (tab === 'merchants') {
      kpiBoxes(deliveryKpis(data.kpis));
      sectionTitle(L('merchants.all', 'Merchants'));
      merchantsTable(data.merchants, 100);
    }
    if (tab === 'zones') {
      kpiBoxes(deliveryKpis(data.kpis));
      sectionTitle(L('zones.title', 'Zones'));
      zonesTable(data.zones, 100);
    }
    if (tab === 'finance') {
      const c = data.kpis.cur;
      kpiBoxes([
        { label: L('kpi.revenue', 'Revenue'), value: money(c.revenue), ...delta(c.revenue, data.kpis.prev?.revenue, 'pct') },
        { label: L('kpi.driver_earnings', 'Driver earnings'), value: money(data.earnings.cur.amount) },
        { label: L('kpi.margin', 'Margin'), value: money(data.margin.cur), note: pct(data.margin.cur_pct) },
        { label: L('kpi.cod_collected', 'COD collected'), value: money(c.cod.collected), note: num(c.cod.collected_count) },
        { label: L('kpi.cod_open', 'COD not settled'), value: money(c.cod.with_drivers), note: num(c.cod.with_drivers_count), tone: c.cod.with_drivers ? 'bad' : null },
      ]);
      sectionTitle(L('fin.chart_title', 'Revenue and driver pay'));
      chart(data.series.map(s => ({ ...s, kept: Math.max(0, s.revenue - s.driver_earnings), drv: Math.min(s.revenue, s.driver_earnings) })), ['kept', 'drv'], [BAR, BAR_LIGHT], v => money(v));
      sectionTitle(L('fin.pl', 'Profit and loss'));
      const st = data.statement;
      table([col('line', 'Line', 4), col('amount', 'Amount', 1.5, 'right')], [
        [L('fin.fees', 'Delivery fees charged'), money(st.fees, false)],
        [L('fin.less_discounts', 'Less discounts given'), money(st.discounts, false)],
        [L('fin.revenue', 'Revenue'), money(st.revenue, false)],
        [L('fin.less_drivers', 'Less driver earnings'), money(st.driver_earnings, false)],
        [L('fin.kept', 'Kept after driver pay'), money(st.kept, false)],
        ...(st.vat?.enabled ? [[L('fin.vat_line', 'VAT collected ({{rate}}%)', { rate: st.vat.rate }), money(st.vat.amount, false)]] : []),
      ]);
      sectionTitle(L('cod.title', 'Cash on delivery'));
      table([col('stage', 'Stage', 4), col('orders', 'Orders', 1, 'right'), col('amount', 'Amount', 1.5, 'right')], [
        [L('cod.collected', 'Collected from customers'), num(c.cod.collected_count), money(c.cod.collected)],
        [L('cod.settled', 'Handed in to the office'), num(c.cod.settled_count), money(c.cod.settled)],
        [L('cod.with_drivers', 'Still with drivers'), num(c.cod.with_drivers_count), money(c.cod.with_drivers)],
      ]);
      if (data.cod.holders.rows.length) {
        table([col('driver', 'Driver', 3), col('orders', 'Orders', 1, 'right'), col('amount', 'Amount', 1.4, 'right'), col('oldest', 'Oldest', 1, 'right')],
          data.cod.holders.rows.map(h => [h.name || '—', num(h.orders), money(h.amount), L('cod.days', '{{count}} days', { count: h.oldest_days })]));
      }
      sectionTitle(L('fin.by_merchant', 'Revenue by merchant'));
      table([col('merchant', 'Merchant', 3), col('fees', 'Fees', 1.2, 'right'), col('discounts', 'Discounts', 1.2, 'right'), col('cod_collected', 'COD collected', 1.4, 'right'), col('cod_due', 'COD due', 1.2, 'right')],
        data.merchants.rows.map(r => [r.name || L('no_merchant', 'No merchant'), money(r.fees), money(r.discounts), money(r.cod_collected), money(r.cod_due)]));
      sectionTitle(L('payment.title', 'Payment methods'));
      table([col('method', 'Method', 3), col('orders', 'Orders', 1, 'right'), col('share', 'Share', 1, 'right')],
        data.payment_methods.map(m => [L(`payment.${m.method}`, m.method), num(m.orders), pct(m.share)]));
    }
  });

  // Footer on every page
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const text = L('pdf.footer', 'Made {{date}} · Page {{page}} of {{pages}}', { date: fmtDayText(generatedAt, timeZone, lang), page: i + 1, pages: range.count });
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // the footer sits below the text area; don't let it start a page
    put(text, L0, doc.page.height - 32, { size: 7, color: MUTED, width: W, align: rtl ? 'left' : 'right', single: true });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return done;
}
