/**
 * run-sheet.js — a driver's run sheet for a day or a range of days: the paper copy the driver takes.
 *   delivery  the orders the driver delivers those days (orders.delivery_date), one table per zone, as
 *             couriers print them: barcode, remarks, attempt, cash on delivery, area, mobile,
 *             receiver, shipper, tracking number, job number. In a zone the orders go by area (the Area
 *             column; Velora, Nov 19 2026: "sort the orders by area"), orders with no area last, then by day
 *   pickup    the orders the driver collects those days (orders.pickup_date), one table per merchant
 * Open orders without a day count as today's. A sheet of several days adds a Day column. Each sheet
 * (company, driver, first day, last day, kind) keeps the number it got when first printed:
 * DR0001, DR0002… per company.
 *
 * As the statement PDFs: the words come from the page in the user's language (`labels`), text goes
 * through drawRich (Helvetica, Amiri for Arabic and Urdu), right to left pages are mirrored.
 */
import PDFDocument from 'pdfkit';
import bwipjs from 'bwip-js';
import { query, execute } from './database.js';
import { drawRich, widthOfRich, registerArabicFonts, loadLogo, hasArabic } from './pdf-common.js';
import { moneyFmt, fmtDayText } from './report-pdf.js';
import { orderStepsReady, companyToday, planDay } from './order-status.js';
import { validTimeZone } from './report-period.js';
import { ensureSenderSchema } from './senders.js';
import { ensureOrderSourceColumns } from './order-source.js';

export class RunSheetError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const KINDS = ['delivery', 'pickup'];
const MAX_DAYS = 31;
// The area the sheet prints for an order (area, else the emirate or region), for sorting by it
const AREA_SQL = "COALESCE(NULLIF(TRIM(o.recipient_area), ''), NULLIF(TRIM(o.recipient_emirate), ''))";

let tableReady = null;
export function ensureRunSheetTable() {
  if (!tableReady) {
    tableReady = execute(`
      CREATE TABLE IF NOT EXISTS driver_run_sheets (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id     INT NOT NULL,
        number        INT NOT NULL,
        driver_id     INT NOT NULL,
        sheet_date    DATE NOT NULL,
        sheet_date_to DATE NOT NULL,
        kind          VARCHAR(10) NOT NULL,
        shipments     INT NOT NULL DEFAULT 0,
        print_count   INT NOT NULL DEFAULT 1,
        printed_by    INT NULL,
        first_printed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        printed_at    TIMESTAMP NULL DEFAULT NULL,
        UNIQUE KEY uq_rs_sheet (tenant_id, driver_id, sheet_date, sheet_date_to, kind),
        UNIQUE KEY uq_rs_number (tenant_id, number),
        INDEX idx_rs_tenant_day (tenant_id, sheet_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `).then(addLastDay).then(() => true).catch((err) => { tableReady = null; throw err; });
  }
  return tableReady;
}

// Tables from before sheets could cover several days: a sheet's last day is its only day
async function addLastDay() {
  const [have] = await query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'driver_run_sheets' AND COLUMN_NAME = 'sheet_date_to'`
  );
  if (have) return;
  await execute('ALTER TABLE driver_run_sheets ADD COLUMN sheet_date_to DATE NULL AFTER sheet_date');
  await execute('UPDATE driver_run_sheets SET sheet_date_to = sheet_date');
  await execute(`ALTER TABLE driver_run_sheets MODIFY sheet_date_to DATE NOT NULL, DROP INDEX uq_rs_sheet,
    ADD UNIQUE KEY uq_rs_sheet (tenant_id, driver_id, sheet_date, sheet_date_to, kind)`);
}

const sheetNo = (n) => `DR${String(n).padStart(4, '0')}`;

/** The number of this driver/days/kind sheet (a new one the first time it is printed) */
async function claimNumber({ tenantId, driverId, day, dayTo, kind, shipments, userId }) {
  await ensureRunSheetTable();
  for (let attempt = 0; attempt < 4; attempt++) {
    const [have] = await query('SELECT id, number FROM driver_run_sheets WHERE tenant_id = ? AND driver_id = ? AND sheet_date = ? AND sheet_date_to = ? AND kind = ?',
      [tenantId, driverId, day, dayTo, kind]);
    if (have) {
      await execute('UPDATE driver_run_sheets SET print_count = print_count + 1, printed_at = NOW(), printed_by = ?, shipments = ? WHERE id = ?',
        [userId, shipments, have.id]);
      return have.number;
    }
    const [{ next }] = await query('SELECT COALESCE(MAX(number), 0) + 1 AS next FROM driver_run_sheets WHERE tenant_id = ?', [tenantId]);
    try {
      await execute(
        `INSERT INTO driver_run_sheets (tenant_id, number, driver_id, sheet_date, sheet_date_to, kind, shipments, printed_by, printed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [tenantId, next, driverId, day, dayTo, kind, shipments, userId]
      );
      return next;
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err; // printed at the same moment elsewhere: read again
    }
  }
  throw new RunSheetError(409, 'BUSY', 'The sheet is being printed elsewhere. Please try again.');
}

/** The sheet's orders: { company, driver, day, day_to, kind, groups, totals }. dateTo: the last day, else just `date`. */
export async function runSheetData({ tenantId, driverId, date, dateTo = null, kind = 'delivery', includeDone = false }) {
  if (!KINDS.includes(kind)) throw new RunSheetError(400, 'BAD_KIND', 'Unknown run sheet');
  if (!orderStepsReady()) throw new RunSheetError(503, 'NOT_READY', 'Run sheets are not available yet. Please try again in a minute.');
  const [driver] = await query('SELECT id, full_name, phone, vehicle_type, vehicle_plate FROM drivers WHERE id = ? AND tenant_id = ?', [driverId, tenantId]);
  if (!driver) throw new RunSheetError(404, 'DRIVER_NOT_FOUND', 'Driver not found');
  const plan = await planDay(tenantId, date);
  if (plan.error) throw new RunSheetError(400, 'BAD_DATE', plan.error);
  const end = dateTo ? await planDay(tenantId, dateTo) : plan;
  if (end.error) throw new RunSheetError(400, 'BAD_DATE', end.error);
  const day = plan.day;
  const dayTo = end.day;
  const days = (Date.parse(dayTo) - Date.parse(day)) / 86400000 + 1;
  if (days < 1 || days > MAX_DAYS) throw new RunSheetError(400, 'BAD_RANGE', `Choose a first day before the last, up to ${MAX_DAYS} days`);
  const [t] = await query('SELECT name, logo_url, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = validTimeZone(t?.timezone || 'Asia/Dubai');
  const today = companyToday(tz);
  const hasToday = day <= today && today <= dayTo;
  // Who pays the delivery fee (lib/fee-payer.js): orders.fee_payer and item_price, made on first use
  const withPayer = await ensureSenderSchema().then(() => true, () => false);
  // orders.reference_id — the merchant's own order number (owner, Nov 21 2026: it belongs on every sheet)
  const withRef = await ensureOrderSourceColumns().then(() => true, () => false);

  const F = `o.id, o.order_number, o.awb_number,${withRef ? ' o.reference_id,' : ' NULL AS reference_id,'} o.status, o.payment_method, o.cod_amount, o.total_packages,${withPayer ? ' o.fee_payer, o.item_price,' : ''}
    o.recipient_name, o.recipient_phone, o.recipient_area, o.recipient_emirate, o.recipient_address,
    o.building_name, o.floor_number, o.flat_number,
    o.special_instructions, o.pickup_notes, o.sender_name, o.sender_phone, o.sender_address,
    o.delivery_date, o.pickup_date,
    o.client_id, COALESCE(NULLIF(c.company_name, ''), c.full_name, o.sender_name) AS merchant, c.phone AS merchant_phone,
    z.name AS zone_name,
    (SELECT COUNT(*) FROM order_status_logs l WHERE l.order_id = o.id AND l.status = 'failed') AS failed_attempts`;
  const J = 'FROM orders o LEFT JOIN clients c ON c.id = o.client_id LEFT JOIN zones z ON z.id = o.zone_id';
  let rows;
  if (kind === 'delivery') {
    // Theirs to deliver: Assigned / Accepted (they collect it too) and every collected step; a pickup
    // they do themselves (Pickup assigned to the same driver) as well
    const open = "o.status IN ('assigned','accepted','picked_up','in_transit','delivery_assigned','out_for_delivery') OR (o.status = 'pickup_assigned' AND o.pickup_driver_id = o.driver_id)";
    const done = includeDone ? " OR o.status IN ('delivered','failed','returned')" : '';
    rows = await query(
      `SELECT ${F} ${J}
       WHERE o.tenant_id = ? AND o.driver_id = ? AND (${open}${done})
         AND (o.delivery_date BETWEEN ? AND ?${hasToday ? ' OR (o.delivery_date IS NULL AND o.status NOT IN (\'delivered\',\'failed\',\'returned\'))' : ''})
       ORDER BY z.name IS NULL, z.name, ${AREA_SQL} IS NULL, ${AREA_SQL}, COALESCE(o.delivery_date, ?), o.id`,
      [tenantId, driverId, day, dayTo, today]
    );
  } else {
    const open = "o.status IN ('pending','confirmed','assigned','accepted','pickup_assigned') AND COALESCE(o.pickup_status, 'none') NOT IN ('picked_up','pickup_failed')";
    const done = includeDone ? " OR o.pickup_status = 'picked_up'" : '';
    rows = await query(
      `SELECT ${F} ${J}
       WHERE o.tenant_id = ? AND o.pickup_driver_id = ? AND o.pickup_driver_explicit = 1 AND ((${open})${done})
         AND (o.pickup_date BETWEEN ? AND ?${hasToday ? ' OR o.pickup_date IS NULL' : ''})
       ORDER BY merchant, COALESCE(o.pickup_date, ?), o.id`,
      [tenantId, driverId, day, dayTo, today]
    );
  }

  const groups = [];
  const byKey = new Map();
  rows.forEach((r) => {
    const key = kind === 'delivery' ? (r.zone_name || '') : String(r.client_id || r.merchant || '');
    if (!byKey.has(key)) {
      const g = kind === 'delivery'
        ? { key, name: r.zone_name || null, rows: [] }
        : { key, name: r.merchant || null, phone: r.merchant_phone || r.sender_phone || null, address: r.sender_address || null, rows: [] };
      byKey.set(key, g);
      groups.push(g);
    }
    byKey.get(key).rows.push(r);
  });
  let job = 0;
  const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
  // The cash the driver collects at the door (Velora, Nov 19 2026: "total cash driver must collect, not only the COD"):
  // when the customer pays the delivery fee, cod_amount already is the goods + the fee after discount + VAT
  // (lib/fee-payer.js); the goods part is item_price, the rest is the fee and VAT
  const cod = (r) => (r.payment_method === 'cod' ? r2(r.cod_amount) : 0);
  const goodsOf = (r) => { const c = cod(r); return r.fee_payer === 'receiver' && r.item_price != null && c > 0 ? Math.min(c, Math.max(0, r2(r.item_price))) : c; };
  for (const g of groups) {
    g.rows = g.rows.map(r => ({
      // Tracking No is our order number (owner, Nov 24 2026); the AWB only for an order with no number. The row's
      // barcode carries the same value: the driver app and dashboard scans find an order by its number
      job: ++job, id: r.id, order_number: r.order_number, tracking_no: r.order_number || r.awb_number,
      reference: r.reference_id || '', status: r.status,
      // The note for the driver (pickup notes on a pickup sheet). Never orders.notes: the team's own note stays off the
      // paper the driver takes
      remarks: (kind === 'pickup' ? r.pickup_notes : r.special_instructions) || '',
      attempt: (Number(r.failed_attempts) || 0) + 1, cod: cod(r), goods: goodsOf(r), fee: r2(cod(r) - goodsOf(r)),
      area: r.recipient_area || r.recipient_emirate || '', mobile: r.recipient_phone || '', receiver: r.recipient_name || '',
      shipper: r.merchant || '', packages: Number(r.total_packages) || 1,
      day: String((kind === 'pickup' ? r.pickup_date : r.delivery_date) || today).slice(0, 10),
      // Where the driver goes (owner, Nov 19 2026: "add address in driver sheet"): the receiver's address and door on a
      // delivery sheet; on a pickup sheet the pickup address, only when it isn't the shipper's address in the group title
      ...(kind === 'delivery'
        ? { address: r.recipient_address || '', building: r.building_name || '', floor: r.floor_number || '', flat: r.flat_number || '' }
        : { address: r.sender_address && r.sender_address !== g.address ? r.sender_address : '', building: '', floor: '', flat: '' }),
    }));
  }
  const all = groups.flatMap(g => g.rows);
  return {
    company: { name: t?.name || '', logo_url: t?.logo_url || null, currency: t?.currency || 'AED', timezone: tz },
    driver, day, day_to: dayTo, kind,
    groups,
    // cod: the cash to collect; goods: the merchants' COD in it; fees: the delivery fees and VAT the customers pay
    totals: { shipments: all.length, cod: r2(all.reduce((s, r) => s + r.cod, 0)), goods: r2(all.reduce((s, r) => s + r.goods, 0)),
      fees: r2(all.reduce((s, r) => s + r.fee, 0)), packages: all.reduce((s, r) => s + r.packages, 0) },
  };
}

/* ── PDF ─────────────────────────────────────────────────────── */

const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#94a3b8';
const HEAD = '#f1f5f9';
const BAND = '#f8fafc'; // the address line under an order
const RTL_LANGS = ['ar', 'ur', 'fa', 'he'];

function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

async function barcode(text) {
  try {
    return await bwipjs.toBuffer({ bcid: 'code128', text: String(text), scale: 2, height: 9, includetext: false, paddingwidth: 0, paddingheight: 0 });
  } catch { return null; }
}

/**
 * Prints the sheet (and gives it its number). Returns { buffer, number, name }.
 * labels: the page's words in the user's language; lang: that language.
 */
export async function buildRunSheetPdf({ tenantId, userId, driverId, date, dateTo = null, kind = 'delivery', includeDone = false, labels = {}, lang = 'en' }) {
  const data = await runSheetData({ tenantId, driverId, date, dateTo, kind, includeDone });
  const number = await claimNumber({ tenantId, driverId, day: data.day, dayTo: data.day_to, kind, shipments: data.totals.shipments, userId });
  const L = makeL(labels);
  const money = moneyFmt(data.company.currency);
  const amount = (v) => money(v, false).replace(`${data.company.currency} `, '');
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const logo = await loadLogo(data.company.logo_url).catch(() => null);
  const codes = new Map();
  await Promise.all(data.groups.flatMap(g => g.rows).map(async (r) => { codes.set(r.id, await barcode(r.tracking_no)); }));

  const doc = new PDFDocument({ size: 'A4', margin: 28, bufferPages: true, info: { Title: `${L('title', 'Driver Run Sheet')} ${sheetNo(number)}`, Author: data.company.name || 'Traseallo' } });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const hasAmiri = registerArabicFonts(doc);
  const fonts = (bold) => ({ font: bold ? 'Helvetica-Bold' : 'Helvetica', arabicFont: hasAmiri ? (bold ? 'Amiri-Bold' : 'Amiri') : undefined });
  const put = (text, x, y, { bold = false, size = 8, color = TEXT, ...o } = {}) => drawRich(doc, text, x, y, { ...fonts(bold), size, color, ...o });
  const L0 = 28;
  const W = doc.page.width - 56;
  const BOTTOM = doc.page.height - 40;
  const align = rtl ? 'left' : 'right'; // the header block sits opposite the logo
  let y = 28;

  // Header: the company logo on one side, the sheet's facts on the other (as their paper sheet)
  const manyDays = data.day !== data.day_to;
  const dayText = (d) => fmtDayText(Date.parse(`${d}T12:00:00Z`), 'UTC', lang);
  const dated = manyDays ? L('dated_range', '{{from}} to {{to}}', { from: dayText(data.day), to: dayText(data.day_to) }) : dayText(data.day);
  const shortDay = (d) => {
    try { return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : lang, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${d}T12:00:00Z`)); }
    catch { return d; }
  };
  const dayColumn = manyDays ? [{ key: 'day', label: L('col.day', 'Day'), w: 0.75, center: true, size: 8 }] : [];
  const facts = [
    { text: `${L('title', 'Driver Run Sheet')}: ${sheetNo(number)} | ${data.driver.full_name}`, bold: true, size: 12 },
    { text: `${L('driver_mobile', 'Driver Mobile')}: ${data.driver.phone || '-'}` },
    { text: `${L(kind === 'delivery' ? 'total_shipments' : 'total_pickups', kind === 'delivery' ? 'Total Shipments' : 'Total Pickups')}: ${data.totals.shipments}` },
    // A delivery sheet says the cash to collect, and what is the merchants' COD and the fees when customers pay them
    ...(data.totals.cod && kind === 'delivery' ? [
      { text: `${L('total_collect', 'Total to collect')}: ${money(data.totals.cod, false)}`, bold: true },
      ...(data.totals.fees > 0.004 ? [{ text: L('collect_split_total', 'COD for merchants {{cod}} + fees and VAT {{fee}}', { cod: money(data.totals.goods, false), fee: money(data.totals.fees, false) }) }] : []),
    ] : data.totals.cod ? [{ text: `${L('total_cod', 'Total COD')}: ${money(data.totals.cod, false)}` }] : []),
    { text: `${L('dated', 'Dated')}: ${dated}` },
    { text: `${L(kind === 'delivery' ? 'zone_names' : 'merchants', kind === 'delivery' ? 'Zone Names' : 'Merchants')}: ${data.groups.map(g => g.name || L('no_zone', 'No zone')).join(', ') || '-'}` },
  ];
  const factsX = L0 + W * 0.3;
  const factsW = W * 0.7;
  if (logo) {
    try { doc.image(logo, rtl ? L0 + W - 120 : L0, y, { fit: [120, 52] }); } catch { /* not an image PDFKit reads */ }
  } else {
    put(data.company.name, rtl ? L0 + W * 0.7 : L0, y + 10, { bold: true, size: 14, width: W * 0.3, align: rtl ? 'right' : 'left' });
  }
  let fy = y;
  for (const f of facts) {
    fy += put(f.text, rtl ? L0 : factsX, fy, { bold: f.bold, size: f.size || 9.5, width: factsW, align }) + 3;
  }
  y = Math.max(fy, y + 56) + 6;
  doc.moveTo(L0, y).lineTo(L0 + W, y).lineWidth(1.2).strokeColor(TEXT).stroke();
  y += 12;

  const columns = kind === 'delivery'
    ? [
      { key: 'barcode', label: L('col.barcode', 'Barcode'), w: manyDays ? 1.5 : 1.75 },
      { key: 'remarks', label: L('col.remarks', 'Remarks'), w: 1.15 },
      { key: 'attempt', label: L('col.attempt', 'Attempt'), w: 0.8, center: true },
      { key: 'cod', label: L('col.collect', 'To collect'), w: 1, center: true },
      { key: 'area', label: L('col.area', 'Area'), w: 1.1, center: true },
      { key: 'mobile', label: L('col.mobile', 'Mobile'), w: manyDays ? 1.65 : 1.45, center: true, size: 8 },
      { key: 'receiver', label: L('col.receiver', 'Receiver'), w: 1.2, center: true },
      { key: 'shipper', label: L('col.shipper', 'Shipper'), w: 1.2, center: true },
      ...dayColumn,
      { key: 'tracking_no', label: L('col.tracking', 'Tracking No'), w: 1.95, center: true, size: 7.5 },
      { key: 'job', label: L('col.job', 'Job No'), w: 0.55, center: true },
    ]
    : [
      { key: 'barcode', label: L('col.barcode', 'Barcode'), w: 1.85 },
      { key: 'remarks', label: L('col.remarks', 'Remarks'), w: 1.6 },
      { key: 'packages', label: L('col.packages', 'Packages'), w: 0.95, center: true },
      { key: 'cod', label: L('col.cod', 'COD'), w: 0.9, center: true },
      { key: 'receiver', label: L('col.receiver', 'Receiver'), w: 1.3, center: true },
      { key: 'area', label: L('col.area', 'Area'), w: 1.15, center: true },
      ...dayColumn,
      { key: 'tracking_no', label: L('col.tracking', 'Tracking No'), w: 1.95, center: true, size: 7.5 },
      { key: 'job', label: L('col.job', 'Job No'), w: 0.55, center: true },
    ];
  const cols = rtl ? [...columns].reverse() : columns;
  const sum = cols.reduce((s, c) => s + c.w, 0);
  const widths = cols.map(c => (c.w / sum) * W);
  const refLabel = L('col.reference', 'Ref');
  const cellText = (r, c) => {
    // The merchant's own number under the tracking number (owner, Nov 21 2026)
    if (c.key === 'tracking_no') return r.reference ? `${r.tracking_no}\n${refLabel}: ${r.reference}` : r.tracking_no;
    if (c.key === 'cod') return amount(r.cod);
    if (c.key === 'day') return shortDay(r.day);
    if (c.key === 'attempt' || c.key === 'job' || c.key === 'packages') return String(r[c.key]);
    return r[c.key] || '';
  };

  // Long text never runs out of its cell or past a page: clipped to what a row can hold, and on the word by word path
  // (Arabic, Turkish letters) a word wider than its cell is cut in pieces; PDFKit does that itself for other lines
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
      for (const ch of tok) {
        if (cur && widthOfRich(doc, cur + ch, f) > width) { parts.push(cur); cur = ch; } else cur += ch;
      }
      if (cur) parts.push(cur);
      return parts.join(' ');
    }).join('');
  };
  const TEXT_MAX = { remarks: 300, area: 120, receiver: 120, shipper: 120, tracking_no: 90 };

  // The address: a line of its own under each order, from the barcode to the table's edge, so a long address wraps on
  // the whole width and never squeezes the columns (owner, Nov 19 2026: "in a nice way no overlapping")
  const oneLine = (s) => String(s || '').replace(/\s*[\r\n]+\s*/g, ', ').replace(/\s{2,}/g, ' ').trim();
  const addressOf = (r) => {
    const addr = oneLine(r.address);
    const parts = [addr];
    const building = oneLine(r.building);
    if (building && !addr.toLowerCase().includes(building.toLowerCase())) parts.push(building);
    const floor = oneLine(r.floor);
    if (floor) parts.push(/floor|flr|طابق|دور/i.test(floor) ? floor : L('floor', 'Floor {{n}}', { n: floor }));
    const flat = oneLine(r.flat);
    if (flat) parts.push(/flat|apt|apartment|unit|villa|office|شق|فيلا|مكتب/i.test(flat) ? flat : L('flat', 'Flat {{n}}', { n: flat }));
    return clip(parts.filter(Boolean).join(' · '), 500);
  };
  const bi = cols.findIndex(c => c.key === 'barcode');
  const bandX = bi === 0 ? L0 + widths[bi] : L0; // the barcode sits first (last on right to left sheets)
  const bandW = W - widths[bi];
  const addrLabel = `${L('col.address', 'Address')}:`;
  const addrLabelW = widthOfRich(doc, addrLabel, { ...fonts(true), size: 7.5 });
  const addrW = bandW - 12 - addrLabelW - 6;
  const splitText = (r) => L('collect_split', '{{cod}} + {{fee}} fee', { cod: amount(r.goods), fee: amount(r.fee) });
  const hasSplit = (r, c) => c.key === 'cod' && kind === 'delivery' && r.fee > 0.004;

  // One order's block: its cells, as tall as the longest one, and the address line under them; at least the barcode's height
  const layout = (r) => {
    const texts = cols.map((c, i) => (c.key === 'barcode' ? ''
      : breakLong(TEXT_MAX[c.key] ? clipLines(cellText(r, c), TEXT_MAX[c.key]) : cellText(r, c), widths[i] - 6, c.size || 8.5)));
    let cellsH = 0;
    cols.forEach((c, i) => {
      if (c.key === 'barcode') return;
      let ch = put(texts[i], 0, 0, { size: c.size || 8.5, width: widths[i] - 6, align: 'center', measure: true }) + 12;
      if (hasSplit(r, c)) ch = Math.max(ch, 19 + put(splitText(r), 0, 0, { size: 6.5, width: widths[i] - 6, align: 'center', measure: true }) + 6);
      cellsH = Math.max(cellsH, ch);
    });
    const address = addressOf(r);
    const addrText = address ? breakLong(address, addrW, 8.5) : '';
    const bandH = addrText ? Math.max(put(addrText, 0, 0, { size: 8.5, width: addrW, align: rtl ? 'right' : 'left', measure: true }), 11) + 10 : 0;
    cellsH = Math.max(cellsH, addrText ? 30 : 46, 46 - bandH);
    return { texts, cellsH, bandH, addrText, h: cellsH + bandH };
  };
  const drawRow = (r, R) => {
    const by = y + R.cellsH;
    if (R.bandH) doc.rect(bandX, by, bandW, R.bandH).fill(BAND);
    let x = L0;
    cols.forEach((c, i) => {
      doc.rect(x, y, widths[i], c.key === 'barcode' ? R.h : R.cellsH).lineWidth(0.6).strokeColor(LINE).stroke();
      if (c.key === 'barcode') {
        const png = codes.get(r.id);
        if (png) { try { doc.image(png, x + 5, y + 6, { fit: [widths[i] - 10, R.h - 12] }); } catch { /* skip */ } }
      } else if (hasSplit(r, c)) {
        // The total in bold, then the merchant's COD and the fee with VAT under it
        put(amount(r.cod), x + 3, y + 6, { bold: true, size: 9, width: widths[i] - 6, align: 'center' });
        put(splitText(r), x + 3, y + 19, { size: 6.5, color: MUTED, width: widths[i] - 6, align: 'center' });
      } else {
        put(R.texts[i], x + 3, y + 6, { size: c.size || 8.5, width: widths[i] - 6, align: 'center' });
      }
      x += widths[i];
    });
    if (R.bandH) {
      doc.rect(bandX, by, bandW, R.bandH).lineWidth(0.6).strokeColor(LINE).stroke();
      put(addrLabel, rtl ? bandX + bandW - 6 - addrLabelW : bandX + 6, by + 5.7, { bold: true, size: 7.5, color: MUTED, width: addrLabelW + 1, single: true, align: rtl ? 'right' : 'left' });
      put(R.addrText, rtl ? bandX + 6 : bandX + 6 + addrLabelW + 6, by + 5, { size: 8.5, width: addrW, align: rtl ? 'right' : 'left' });
    }
    y += R.h;
  };

  // A header word never breaks in two: its size shrinks until the longest word fits the column
  const headSize = (label, width) => {
    let size = 8.5;
    const words = String(label).split(/\s+/).filter(Boolean);
    while (size > 6.5 && words.some(w => widthOfRich(doc, w, { ...fonts(true), size }) > width)) size -= 0.5;
    return size;
  };
  const drawHead = () => {
    const h = 30;
    let x = L0;
    cols.forEach((c, i) => {
      doc.rect(x, y, widths[i], h).lineWidth(0.8).strokeColor(TEXT).stroke();
      put(c.label, x + 3, y + 5, { bold: true, size: headSize(c.label, widths[i] - 6), width: widths[i] - 6, align: 'center' });
      x += widths[i];
    });
    y += h;
  };
  // The group's title, as tall as it wraps (a shipper's long address on a pickup sheet used to run into the table)
  const groupTitle = (g, measure = false) => {
    const title = kind === 'delivery'
      ? `${L('zone_name', 'Zone Name')}: ${g.name || L('no_zone', 'No zone')}`
      : `${L('merchant', 'Merchant')}: ${g.name || '-'}${g.phone ? ` · ${g.phone}` : ''}${g.address ? ` · ${oneLine(g.address)}` : ''}`;
    const h = put(breakLong(clip(title, 400), W, 10.5, true), L0, y, { bold: true, size: 10.5, width: W, align: rtl ? 'left' : 'right', measure }) + 4;
    if (!measure) y += h;
    return h;
  };

  if (!data.totals.shipments) {
    const emptyKey = `empty_${kind}${manyDays ? '_range' : ''}`;
    const emptyText = `No ${kind === 'delivery' ? 'deliveries' : 'pickups'} for this driver ${manyDays ? 'in these days' : 'on this day'}.`;
    put(L(emptyKey, emptyText),
      L0, y + 10, { size: 10, color: MUTED, width: W, align: 'center' });
  }
  for (const g of data.groups) {
    const blocks = g.rows.map(layout);
    // A group's title, its column heads and its first order stay together on one page
    if (y > 28 && y + groupTitle(g, true) + 30 + (blocks[0]?.h || 0) > BOTTOM) { doc.addPage(); y = 28; }
    groupTitle(g);
    drawHead();
    g.rows.forEach((r, k) => {
      // an order's block (its cells and its address line) never splits across pages
      if (y + blocks[k].h > BOTTOM) { doc.addPage(); y = 28; drawHead(); }
      drawRow(r, blocks[k]);
    });
    y += 14;
  }

  // Signatures: the driver takes the sheet, the team checks what comes back
  if (y + 70 > BOTTOM) { doc.addPage(); y = 28; }
  y += 18;
  const sigW = (W - 40) / 3;
  [L('sign.driver', 'Driver signature'), L('sign.dispatcher', 'Dispatcher signature'), L('sign.cash', 'Cash handed in')].forEach((label, i) => {
    const x = L0 + i * (sigW + 20);
    doc.moveTo(x, y + 30).lineTo(x + sigW, y + 30).lineWidth(0.6).strokeColor(TEXT).stroke();
    put(label, x, y + 35, { size: 8, color: MUTED, width: sigW, align: 'center' });
  });

  // Page numbers
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.page.margins.bottom = 0; // (text below the margin would start a new page)
    put(`${sheetNo(number)} · ${L('page', 'Page {{n}} of {{total}}', { n: i + 1, total: range.count })}`, L0, doc.page.height - 30, { size: 7.5, color: MUTED, width: W, align: 'center' });
  }
  doc.end();
  const buffer = await done;
  const safe = (s) => String(s || '').replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').slice(0, 40);
  return { buffer, number: sheetNo(number), name: `run-sheet-${sheetNo(number)}-${safe(data.driver.full_name)}-${data.day}${manyDays ? `_${data.day_to}` : ''}.pdf` };
}
