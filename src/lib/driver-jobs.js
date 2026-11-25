/**
 * driver-jobs.js — a driver's jobs over a range of days (Driver profile › Jobs, Nov 21 2026).
 *
 * The job day: the day the driver worked the order, on the company's calendar — when it closed
 * (delivered, failed, returned, cancelled), else when the driver picked it up, else the day the
 * order was made. The Collected filter counts the pickup day instead (picked_up_at), because that
 * is the work being listed. JOB_AT / COLLECTED_AT give that instant in SQL, so the Jobs list, the
 * CSV and the PDF all agree on which day a job belongs to.
 *
 * Exports
 *   JOB_AT, COLLECTED_AT, jobRange   the day a job belongs to, and a picked range as UTC bounds
 *   driverJobsData                   the rows for a driver and a range, in day groups
 *   driverJobsCsv                    one row per job, with the address and the order's details
 *   buildDriverJobsPdf               the same as a printed sheet, a table per day
 */
import PDFDocument from 'pdfkit';
import { query } from './database.js';
import { drawRich, widthOfRich, registerArabicFonts, loadLogo, hasArabic } from './pdf-common.js';
import { moneyFmt, fmtDayText } from './report-pdf.js';
import { validTimeZone, localMidnight } from './report-period.js';
import { companyToday } from './order-status.js';
import { canPickupSql, canPickupParams } from './pickup-assignment.js';
import { ensureSenderSchema } from './senders.js';
import { ensureOrderSourceColumns } from './order-source.js';

export class DriverJobsError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export const MAX_JOB_DAYS = 366;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The instant a driver's job counts as done (orders aliased `a`) */
export const JOB_AT = (a = 'o') => `(CASE
  WHEN ${a}.status IN ('delivered', 'completed') THEN COALESCE(${a}.delivered_at, ${a}.updated_at)
  WHEN ${a}.status = 'failed' THEN COALESCE(${a}.failed_at, ${a}.updated_at)
  WHEN ${a}.status = 'returned' THEN COALESCE(${a}.returned_at, ${a}.updated_at)
  WHEN ${a}.status = 'cancelled' THEN COALESCE(${a}.cancelled_at, ${a}.updated_at)
  ELSE COALESCE(${a}.picked_up_at, ${a}.created_at) END)`;

/** The Collected filter lists pickups, so its day is the pickup day */
export const COLLECTED_AT = (a = 'o') => `COALESCE(${a}.picked_up_at, ${a}.created_at)`;

const realDay = (v) => {
  const s = String(v || '').trim();
  if (!DAY.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
};
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const sqlUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const midnightOf = (tz, day) => localMidnight(tz, Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));

/**
 * The days picked, as the company's days and as UTC bounds: { from, to, fromUtc, toUtc }
 * (toUtc is the start of the day after `to`). null when neither day was sent.
 * Only one day sent → that one day. At most a year, the latest days kept.
 */
export function jobRange(fromRaw, toRaw, tz) {
  let from = realDay(fromRaw);
  let to = realDay(toRaw);
  if (!from && !to) return null;
  if (!to) to = from;
  if (!from) from = to;
  if (from > to) [from, to] = [to, from];
  if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > MAX_JOB_DAYS * 86400000) from = addDays(to, -MAX_JOB_DAYS);
  const zone = validTimeZone(tz || 'Asia/Dubai');
  return { from, to, fromUtc: sqlUtc(midnightOf(zone, from)), toUtc: sqlUtc(midnightOf(zone, addDays(to, 1))) };
}

/* ── Data ─────────────────────────────────────────────────────── */

// The Jobs tab's chips, as the dashboard sends them
const IN_HAND = ['assigned', 'accepted', 'pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned', 'out_for_delivery'];
export const JOB_FILTERS = {
  all: null, hand: IN_HAND, delivered: ['delivered', 'completed'], failed: ['failed', 'returned'], collected: null,
};

const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

/**
 * A driver's jobs for the days picked, grouped by day (newest day first, newest job first in a day).
 * filter: all | hand | delivered | failed | collected (Collected = what this driver picked up).
 * No days picked = every job of that driver, as the Jobs tab shows with no dates; `limit` caps the rows
 * and `capped` says the file was cut, so the page can ask for narrower dates.
 */
export async function driverJobsData({ tenantId, driverId, from, to, filter = 'all', limit = 20000 }) {
  if (!JOB_FILTERS[filter] && filter !== 'all' && filter !== 'collected') throw new DriverJobsError(400, 'BAD_FILTER', 'Unknown jobs filter');
  const [driver] = await query('SELECT id, full_name, phone, vehicle_type, vehicle_plate FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  if (!driver) throw new DriverJobsError(404, 'DRIVER_NOT_FOUND', 'Driver not found');
  const [t] = await query('SELECT name, logo_url, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = validTimeZone(t?.timezone || 'Asia/Dubai');
  const today = companyToday(tz);
  const range = jobRange(from, to, tz);
  const collected = filter === 'collected';
  const at = collected ? COLLECTED_AT('o') : JOB_AT('o');
  const withPayer = await ensureSenderSchema().then(() => true, () => false);
  // orders.reference_id — the merchant's own order number (lib/order-source.js), on every sheet and file
  const withRef = await ensureOrderSourceColumns().then(() => true, () => false);

  const where = [];
  const params = [tenantId];
  if (collected) {
    // What this driver collected: the same rule the Jobs list uses (lib/pickup-assignment.js)
    where.push(`o.picked_up_at IS NOT NULL AND ${canPickupSql('o')}`);
    params.push(...canPickupParams(driverId));
  } else {
    where.push('o.driver_id = ?');
    params.push(driverId);
    const statuses = JOB_FILTERS[filter];
    if (statuses?.length) { where.push(`o.status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses); }
  }
  if (range) { where.push(`${at} >= ? AND ${at} < ?`); params.push(range.fromUtc, range.toUtc); }

  const cap = Math.floor(Math.max(1, Math.min(50000, Number(limit) || 20000)));
  const rows = await query(
    `SELECT o.id, o.order_number, o.awb_number, o.tracking_token, ${withRef ? 'o.reference_id' : 'NULL'} AS reference_id,
            o.status, o.order_type, o.payment_method,
            o.cod_amount, o.delivery_fee, o.discount, o.total_packages,${withPayer ? ' o.fee_payer, o.item_price,' : ''}
            o.recipient_name, o.recipient_phone, o.recipient_area, o.recipient_emirate, o.recipient_address,
            o.building_name, o.floor_number, o.flat_number, o.special_instructions,
            o.sender_name, o.sender_phone, o.sender_address,
            o.created_at, o.picked_up_at, o.delivered_at, o.failed_at, o.returned_at, o.cancelled_at,
            COALESCE(NULLIF(c.company_name, ''), c.full_name, o.sender_name) AS merchant,
            z.name AS zone_name, ${at} AS job_at,
            (SELECT COUNT(*) FROM order_status_logs l WHERE l.order_id = o.id AND l.status = 'failed') AS failed_attempts
     FROM orders o LEFT JOIN clients c ON c.id = o.client_id LEFT JOIN zones z ON z.id = o.zone_id
     WHERE o.tenant_id = ? AND ${where.join(' AND ')}
     ORDER BY job_at DESC, o.id DESC LIMIT ${cap + 1}`,
    params
  );
  const capped = rows.length > cap;
  if (capped) rows.length = cap;

  // The cash the driver takes at the door: when the customer pays the fee, cod_amount already holds
  // the goods plus the fee after discount and VAT (lib/fee-payer.js); item_price is the goods part
  const codOf = (r) => (r.payment_method === 'cod' ? r2(r.cod_amount) : 0);
  const goodsOf = (r) => { const c = codOf(r); return r.fee_payer === 'receiver' && r.item_price != null && c > 0 ? Math.min(c, Math.max(0, r2(r.item_price))) : c; };
  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const asDate = (v) => (v == null ? null : (v instanceof Date ? v : new Date(`${String(v).replace(' ', 'T')}Z`)));
  const dayOf = (v) => { const d = asDate(v); return d && !Number.isNaN(d.getTime()) ? dayFmt.format(d) : null; };
  const timeOf = (v) => { const d = asDate(v); return d && !Number.isNaN(d.getTime()) ? timeFmt.format(d) : ''; };
  const stamp = (v) => { const d = dayOf(v); return d ? `${d} ${timeOf(v)}` : ''; };

  const days = [];
  const byDay = new Map();
  const fallbackDay = range?.to || today;
  for (const r of rows) {
    const cod = codOf(r);
    const goods = goodsOf(r);
    const job = {
      id: r.id,
      order_number: r.order_number,
      // Tracking number is our order number (owner, Nov 24 2026, as on the run sheet); the AWB only when an order has none
      tracking_no: r.order_number || r.awb_number,
      tracking_token: r.tracking_token || '',
      reference: r.reference_id || '',
      status: r.status,
      order_type: r.order_type || 'delivery',
      day: dayOf(r.job_at) || dayOf(r.created_at) || fallbackDay,
      time: timeOf(r.job_at),
      customer: r.recipient_name || '',
      phone: r.recipient_phone || '',
      address: r.recipient_address || '',
      building: r.building_name || '',
      floor: r.floor_number || '',
      flat: r.flat_number || '',
      area: r.recipient_area || '',
      city: r.recipient_emirate || '',
      zone: r.zone_name || '',
      shipper: r.merchant || '',
      shipper_phone: r.sender_phone || '',
      pickup_address: r.sender_address || '',
      payment_method: r.payment_method || '',
      cod, goods, fee_in_cod: r2(cod - goods),
      delivery_fee: r2(r.delivery_fee),
      discount: r2(r.discount),
      packages: Number(r.total_packages) || 1,
      attempt: (Number(r.failed_attempts) || 0) + 1,
      note: r.special_instructions || '',
      created_at: stamp(r.created_at),
      picked_up_at: stamp(r.picked_up_at),
      finished_at: stamp(r.delivered_at || r.failed_at || r.returned_at || r.cancelled_at),
    };
    if (!byDay.has(job.day)) { const g = { day: job.day, rows: [] }; byDay.set(job.day, g); days.push(g); }
    byDay.get(job.day).rows.push(job);
  }
  const totalsOf = (list) => ({
    jobs: list.length,
    delivered: list.filter(j => ['delivered', 'completed'].includes(j.status)).length,
    failed: list.filter(j => ['failed', 'returned'].includes(j.status)).length,
    cod: r2(list.reduce((s, j) => s + j.cod, 0)),
    goods: r2(list.reduce((s, j) => s + j.goods, 0)),
    fees: r2(list.reduce((s, j) => s + j.fee_in_cod, 0)),
    packages: list.reduce((s, j) => s + j.packages, 0),
  });
  for (const g of days) g.totals = totalsOf(g.rows);

  // With no days picked the sheet is headed by the days the jobs actually fall on
  const seen = days.map(g => g.day).sort();
  return {
    company: { name: t?.name || '', logo_url: t?.logo_url || null, currency: t?.currency || 'AED', timezone: tz },
    driver,
    from: range?.from || seen[0] || today,
    to: range?.to || seen[seen.length - 1] || today,
    picked: !!range, filter, today, capped,
    days, totals: totalsOf(days.flatMap(g => g.rows)),
  };
}

/* ── CSV ──────────────────────────────────────────────────────── */

const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never a formula when opened in a spreadsheet
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const oneLine = (s) => String(s || '').replace(/\s*[\r\n]+\s*/g, ', ').replace(/\s{2,}/g, ' ').trim();

/** The full address on one line: the street, then the building, floor and flat */
export function fullAddress(j) {
  const addr = oneLine(j.address);
  const parts = [addr];
  const building = oneLine(j.building);
  if (building && !addr.toLowerCase().includes(building.toLowerCase())) parts.push(building);
  const floor = oneLine(j.floor);
  if (floor) parts.push(/floor|flr|طابق|دور/i.test(floor) ? floor : `Floor ${floor}`);
  const flat = oneLine(j.flat);
  if (flat) parts.push(/flat|apt|apartment|unit|villa|office|شق|فيلا|مكتب/i.test(flat) ? flat : `Flat ${flat}`);
  return parts.filter(Boolean).join(' · ');
}

/** One row per job, newest day first, with a totals row under each day */
export function driverJobsCsv(data) {
  const cur = data.company.currency || '';
  const head = ['Day', 'Time', 'Order number', 'Reference', 'Tracking number', 'Status', 'Type', 'Attempt', 'Shipper', 'Customer', 'Phone',
    'Address', 'Area', 'City', 'Zone', 'Packages', 'Payment', `Cash to collect (${cur})`, `Goods (${cur})`, `Fee in cash (${cur})`,
    `Delivery fee (${cur})`, `Discount (${cur})`, 'Note', 'Created', 'Picked up', 'Finished'];
  const lines = [head];
  for (const g of data.days) {
    for (const j of g.rows) {
      lines.push([g.day, j.time, j.order_number, j.reference, j.tracking_no, j.status, j.order_type, j.attempt, j.shipper, j.customer, j.phone,
        fullAddress(j), j.area, j.city, j.zone, j.packages, j.payment_method, j.cod, j.goods, j.fee_in_cod,
        j.delivery_fee, j.discount, oneLine(j.note), j.created_at, j.picked_up_at, j.finished_at]);
    }
    lines.push([g.day, '', `${g.totals.jobs} jobs`, '', '', `${g.totals.delivered} delivered · ${g.totals.failed} failed or returned`, '', '', '', '', '',
      '', '', '', '', g.totals.packages, '', g.totals.cod, g.totals.goods, g.totals.fees, '', '', '', '', '', '']);
    lines.push([]);
  }
  return '\ufeff' + lines.map(l => l.map(csvCell).join(',')).join('\r\n');
}

/* ── PDF ──────────────────────────────────────────────────────── */

const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#94a3b8';
const BAND = '#f8fafc';
const RTL_LANGS = ['ar', 'ur', 'fa', 'he'];

function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

const STATUS_EN = {
  pending: 'Pending', confirmed: 'Confirmed', assigned: 'Assigned', accepted: 'Accepted', pickup_assigned: 'Pickup assigned',
  picked_up: 'Picked up', in_transit: 'In transit', delivery_assigned: 'Delivery assigned', out_for_delivery: 'Out for delivery',
  delivered: 'Delivered', completed: 'Delivered', failed: 'Failed', returned: 'Returned', cancelled: 'Cancelled',
};

/**
 * The driver's jobs as a printed sheet: one table per day, each order with its address line under it.
 * labels: the page's words in the user's language; lang: that language. Returns { buffer, name }.
 */
export async function buildDriverJobsPdf({ data, labels = {}, lang = 'en' }) {
  const L = makeL(labels);
  const money = moneyFmt(data.company.currency);
  const amount = (v) => money(v, false).replace(`${data.company.currency} `, '');
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const logo = await loadLogo(data.company.logo_url).catch(() => null);
  const statusName = (s) => L(`status.${s}`, STATUS_EN[s] || s);

  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true, info: { Title: `${L('title', 'Driver jobs')} · ${data.driver.full_name}`, Author: data.company.name || 'Traseallo' } });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const hasAmiri = registerArabicFonts(doc);
  const fonts = (bold) => ({ font: bold ? 'Helvetica-Bold' : 'Helvetica', arabicFont: hasAmiri ? (bold ? 'Amiri-Bold' : 'Amiri') : undefined });
  const put = (text, x, y, { bold = false, size = 8, color = TEXT, ...o } = {}) => drawRich(doc, text, x, y, { ...fonts(bold), size, color, ...o });
  const L0 = 28;
  const W = doc.page.width - 56;
  const BOTTOM = doc.page.height - 40;
  const align = rtl ? 'left' : 'right';
  let y = 28;

  const dayText = (d) => fmtDayText(Date.parse(`${d}T12:00:00Z`), 'UTC', lang);
  const oneDay = data.from === data.to;
  const dated = oneDay ? dayText(data.from) : L('dated_range', '{{from}} to {{to}}', { from: dayText(data.from), to: dayText(data.to) });
  const filterName = L(`filter.${data.filter}`, { all: 'All jobs', hand: 'In hand', collected: 'Collected', delivered: 'Delivered', failed: 'Failed or returned' }[data.filter] || 'All jobs');

  const facts = [
    { text: `${L('title', 'Driver jobs')}: ${data.driver.full_name}`, bold: true, size: 12 },
    { text: `${L('driver_mobile', 'Driver Mobile')}: ${data.driver.phone || '-'}` },
    { text: `${L('dated', 'Dated')}: ${dated} · ${filterName}` },
    { text: `${L('total_jobs', 'Total jobs')}: ${data.totals.jobs} · ${L('delivered_n', '{{n}} delivered', { n: data.totals.delivered })} · ${L('failed_n', '{{n}} failed or returned', { n: data.totals.failed })}` },
    ...(data.totals.cod ? [{ text: `${L('total_collect', 'Total cash')}: ${money(data.totals.cod, false)}`, bold: true }] : []),
  ];
  const factsX = L0 + W * 0.3;
  const factsW = W * 0.7;
  if (logo) {
    try { doc.image(logo, rtl ? L0 + W - 120 : L0, y, { fit: [120, 52] }); } catch { /* not an image PDFKit reads */ }
  } else {
    put(data.company.name, rtl ? L0 + W * 0.7 : L0, y + 10, { bold: true, size: 14, width: W * 0.3, align: rtl ? 'right' : 'left' });
  }
  let fy = y;
  for (const f of facts) fy += put(f.text, rtl ? L0 : factsX, fy, { bold: f.bold, size: f.size || 9.5, width: factsW, align }) + 3;
  y = Math.max(fy, y + 56) + 6;
  doc.moveTo(L0, y).lineTo(L0 + W, y).lineWidth(1.2).strokeColor(TEXT).stroke();
  y += 12;

  const columns = [
    { key: 'time', label: L('col.time', 'Time'), w: 0.5, center: true },
    { key: 'order_number', label: L('col.order', 'Order'), w: 1.25, size: 8 },
    { key: 'status', label: L('col.status', 'Status'), w: 1, center: true },
    { key: 'customer', label: L('col.customer', 'Customer'), w: 1.2, center: true },
    { key: 'phone', label: L('col.mobile', 'Mobile'), w: 1.1, center: true, size: 8 },
    { key: 'area', label: L('col.area', 'Area'), w: 1, center: true },
    { key: 'zone', label: L('col.zone', 'Zone'), w: 0.85, center: true },
    { key: 'shipper', label: L('col.shipper', 'Shipper'), w: 1.1, center: true },
    { key: 'packages', label: L('col.packages', 'Packages'), w: 0.6, center: true },
    { key: 'attempt', label: L('col.attempt', 'Attempt'), w: 0.55, center: true },
    { key: 'cod', label: L('col.collect', 'To collect'), w: 0.9, center: true },
    { key: 'delivery_fee', label: L('col.fee', 'Delivery fee'), w: 0.75, center: true },
    { key: 'note', label: L('col.remarks', 'Remarks'), w: 1.25 },
  ];
  const cols = rtl ? [...columns].reverse() : columns;
  const sum = cols.reduce((s, c) => s + c.w, 0);
  const widths = cols.map(c => (c.w / sum) * W);
  // The merchant's own number sits under ours in the Order cell, so it costs the table no width
  const refLabel = L('col.reference', 'Ref');
  const cellText = (r, c) => {
    if (c.key === 'cod') return r.cod ? amount(r.cod) : '';
    if (c.key === 'delivery_fee') return r.delivery_fee ? amount(r.delivery_fee) : '';
    if (c.key === 'status') return statusName(r.status);
    if (c.key === 'packages' || c.key === 'attempt') return String(r[c.key]);
    if (c.key === 'order_number') return r.reference ? `${r.order_number}\n${refLabel}: ${r.reference}` : r.order_number;
    return r[c.key] || '';
  };

  const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
  const clipLines = (s, n) => String(s || '').split('\n').map(line => clip(line, n)).join('\n');
  const wordByWord = (s) => hasArabic(s) || /[Ā-ɏ]/.test(s);
  const breakLong = (text, width, size, bold = false) => {
    const s = String(text || '');
    if (!wordByWord(s)) return s;
    const f = { ...fonts(bold), size };
    return s.split(/(\s+)/).map((tok) => {
      if (!tok.trim() || widthOfRich(doc, tok, f) <= width) return tok;
      const parts = [];
      let cur = '';
      for (const ch of tok) { if (cur && widthOfRich(doc, cur + ch, f) > width) { parts.push(cur); cur = ch; } else cur += ch; }
      if (cur) parts.push(cur);
      return parts.join(' ');
    }).join('');
  };
  const TEXT_MAX = { note: 200, area: 90, customer: 90, shipper: 90, zone: 60, order_number: 90 };

  // The address on a line of its own under each job, across the whole table, so a long one never squeezes the columns
  const addrLabel = `${L('col.address', 'Address')}:`;
  const addrLabelW = widthOfRich(doc, addrLabel, { ...fonts(true), size: 7.5 });
  const addrW = W - 12 - addrLabelW - 6;

  const layout = (r) => {
    const texts = cols.map((c, i) => breakLong(TEXT_MAX[c.key] ? clipLines(cellText(r, c), TEXT_MAX[c.key]) : cellText(r, c), widths[i] - 6, c.size || 8.5));
    let cellsH = 0;
    cols.forEach((c, i) => {
      cellsH = Math.max(cellsH, put(texts[i], 0, 0, { size: c.size || 8.5, width: widths[i] - 6, align: 'center', measure: true }) + 12);
    });
    const address = clip(fullAddress(r), 400);
    const addrText = address ? breakLong(address, addrW, 8.5) : '';
    const bandH = addrText ? Math.max(put(addrText, 0, 0, { size: 8.5, width: addrW, align: rtl ? 'right' : 'left', measure: true }), 11) + 10 : 0;
    cellsH = Math.max(cellsH, 20);
    return { texts, cellsH, bandH, addrText, h: cellsH + bandH };
  };
  const drawRow = (r, R) => {
    const by = y + R.cellsH;
    if (R.bandH) doc.rect(L0, by, W, R.bandH).fill(BAND);
    let x = L0;
    cols.forEach((c, i) => {
      doc.rect(x, y, widths[i], R.cellsH).lineWidth(0.6).strokeColor(LINE).stroke();
      put(R.texts[i], x + 3, y + 6, { size: c.size || 8.5, width: widths[i] - 6, align: c.center === false ? (rtl ? 'right' : 'left') : 'center' });
      x += widths[i];
    });
    if (R.bandH) {
      doc.rect(L0, by, W, R.bandH).lineWidth(0.6).strokeColor(LINE).stroke();
      put(addrLabel, rtl ? L0 + W - 6 - addrLabelW : L0 + 6, by + 5.7, { bold: true, size: 7.5, color: MUTED, width: addrLabelW + 1, single: true, align: rtl ? 'right' : 'left' });
      put(R.addrText, rtl ? L0 + 6 : L0 + 6 + addrLabelW + 6, by + 5, { size: 8.5, width: addrW, align: rtl ? 'right' : 'left' });
    }
    y += R.h;
  };

  const headSize = (label, width) => {
    let size = 8.5;
    const words = String(label).split(/\s+/).filter(Boolean);
    while (size > 6.5 && words.some(w => widthOfRich(doc, w, { ...fonts(true), size }) > width)) size -= 0.5;
    return size;
  };
  const drawHead = () => {
    const h = 24;
    let x = L0;
    cols.forEach((c, i) => {
      doc.rect(x, y, widths[i], h).lineWidth(0.8).strokeColor(TEXT).stroke();
      put(c.label, x + 3, y + 5, { bold: true, size: headSize(c.label, widths[i] - 6), width: widths[i] - 6, align: 'center' });
      x += widths[i];
    });
    y += h;
  };
  const dayTitle = (g, measure = false) => {
    const bits = [g.totals.jobs === 1 ? L('job_1', '1 job') : L('jobs_n', '{{n}} jobs', { n: g.totals.jobs })];
    if (g.totals.delivered) bits.push(L('delivered_n', '{{n}} delivered', { n: g.totals.delivered }));
    if (g.totals.failed) bits.push(L('failed_n', '{{n}} failed or returned', { n: g.totals.failed }));
    if (g.totals.cod) bits.push(L('cash_n', '{{amount}} cash', { amount: money(g.totals.cod, false) }));
    const title = `${dayText(g.day)} · ${bits.join(' · ')}`;
    const h = put(breakLong(title, W, 10.5, true), L0, y, { bold: true, size: 10.5, width: W, align: rtl ? 'right' : 'left', measure }) + 4;
    if (!measure) y += h;
    return h;
  };

  if (!data.totals.jobs) {
    put(L(oneDay ? 'empty' : 'empty_range', oneDay ? 'No jobs for this driver on this day.' : 'No jobs for this driver in these days.'),
      L0, y + 10, { size: 10, color: MUTED, width: W, align: 'center' });
  }
  for (const g of data.days) {
    const blocks = g.rows.map(layout);
    if (y > 28 && y + dayTitle(g, true) + 24 + (blocks[0]?.h || 0) > BOTTOM) { doc.addPage(); y = 28; }
    dayTitle(g);
    drawHead();
    g.rows.forEach((r, k) => {
      if (y + blocks[k].h > BOTTOM) { doc.addPage(); y = 28; drawHead(); }
      drawRow(r, blocks[k]);
    });
    y += 14;
  }

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.page.margins.bottom = 0;
    put(`${data.driver.full_name} · ${dated} · ${L('page', 'Page {{n}} of {{total}}', { n: i + 1, total: range.count })}`,
      L0, doc.page.height - 30, { size: 7.5, color: MUTED, width: W, align: 'center' });
  }
  doc.end();
  const buffer = await done;
  const safe = (s) => String(s || '').replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').slice(0, 40);
  return { buffer, name: `driver-jobs-${safe(data.driver.full_name)}-${data.from}${oneDay ? '' : `_${data.to}`}.pdf` };
}
