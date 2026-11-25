/**
 * shipper-orders.js — Orders › By shipper (owner, Nov 21 2026: "a filter for each shipper with their orders under it, and
 * I can send them their orders; one press downloads every shipper's orders, or I tick several shippers and get one file
 * per shipper, organised").
 *
 * The Orders page's tab and filters (lib/orders-page.js, routes/orders.js listFilters) pick the orders; this file splits
 * them by shipper (orders.client_id; orders with none are "our company", key 'none'):
 *   shipperGroups        one line per shipper: their orders, delivered, failed or returned, open, cash and fees
 *   shipperFiles         a file per shipper (PDF sheet or CSV), one file alone or all of them in one .zip
 *   makeShipperLinks     a link per shipper to their orders PDF, sent on WhatsApp (as Shippers › Send statements)
 *   shipperPdfByToken    the PDF behind a link (GET /api/statements/public/orders/:token, no sign in)
 *
 * By status (owner, Nov 21 2026: "حط كمان by status"): the same orders split by status instead (Delivered holds the old
 * Completed too), with the same files: statusGroups, statusFiles; a status's PDF has a Shipper column in place of Status.
 *
 * The day an order is filed under is the time the tab shows: when it closed on Completed and Incomplete, the day it is
 * planned for on Scheduled, the day it was placed on Current and History. A link keeps the orders it was made for (their
 * ids), so the shipper sees the same orders however the tabs move on, with each order's state when the link is opened.
 * The words on the PDF come from the dashboard in the language chosen (labels), so the server needs no translations.
 *
 * Net amount (owner, Nov 24 2026, after the shipper statement got it): each order's net = the cash to collect less its
 * delivery fee and the fee's VAT (when the customer pays the fee at the door the cash holds both, so the net is the goods;
 * prepaid: minus the fee). A failed, returned or cancelled order collects nothing: its net is minus what it is charged now
 * (its live fee invoice and failed delivery charge, with VAT). The PDF has To collect | Delivery fee | VAT (only when the
 * sheet has VAT) | Net amount, the totals in its header, and every money cell a number; the CSV a Net amount column.
 */
import crypto from 'crypto';
import PDFDocument from 'pdfkit';
import { query, execute } from './database.js';
import { config } from '../config.js';
import { drawRich, widthOfRich, registerArabicFonts, loadLogo, hasArabic } from './pdf-common.js';
import { moneyFmt, fmtDayText } from './report-pdf.js';
import { validTimeZone } from './report-period.js';
import { companyToday } from './order-status.js';
import { ensureSenderSchema } from './senders.js';
import { ensureOrderSourceColumns } from './order-source.js';
import { fullAddress } from './driver-jobs.js';
import { fileStem } from './download-name.js';
import { zipFiles } from './zip-files.js';

export class ShipperOrdersError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}

export const MAX_SHIPPERS = 300;      // shippers in one download
export const PDF_CAP = 5000;          // orders in one download of PDFs (all shippers together)
export const CSV_CAP = 50000;         // orders in one download of CSVs
export const LINK_SHIPPERS = 200;     // shippers in one round of links
export const LINK_ORDERS = 2000;      // orders behind one link (the newest kept)
const LINK_DAYS = 30;
const STAGES = ['current', 'scheduled', 'completed', 'incomplete', 'history'];
const CLOSED = ['delivered', 'completed', 'failed', 'returned', 'cancelled'];
const PROBLEM = ['failed', 'returned', 'cancelled']; // nothing collected: the net is what the order is charged

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const pos = (v) => Math.max(0, r2(v));

// When a closed order closed (as lib/orders-page.js reads it): delivered, failed, returned or cancelled
const CLOSED_AT = "(CASE o.status WHEN 'delivered' THEN COALESCE(o.delivered_at, o.updated_at) WHEN 'completed' THEN COALESCE(o.delivered_at, o.updated_at)"
  + " WHEN 'failed' THEN COALESCE(o.failed_at, o.updated_at) WHEN 'returned' THEN COALESCE(o.returned_at, o.updated_at)"
  + ' ELSE COALESCE(o.cancelled_at, o.updated_at) END)';
const timeSql = (stage) => (stage === 'completed' || stage === 'incomplete' ? CLOSED_AT : 'o.created_at');
const orderSql = (stage) => (stage === 'scheduled' ? 'day_key ASC, o.id ASC' : 'at_utc DESC, o.id DESC');

/** The shippers asked for: ids and 'none' (orders with no shipper), each once */
export function parseShipperIds(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  const ids = [];
  let none = false;
  for (const v of list) {
    const s = String(v ?? '').trim();
    if (s === 'none') none = true;
    else if (/^\d{1,10}$/.test(s) && Number(s) > 0 && !ids.includes(Number(s))) ids.push(Number(s));
  }
  return { ids, none };
}

/** " AND (o.client_id IN (…) OR o.client_id IS NULL)" for the shippers chosen */
function shipperSql({ ids, none }) {
  const parts = [];
  const params = [];
  if (ids.length) { parts.push(`o.client_id IN (${ids.map(() => '?').join(',')})`); params.push(...ids); }
  if (none) parts.push('o.client_id IS NULL');
  return { sql: parts.length ? ` AND (${parts.join(' OR ')})` : ' AND FALSE', params };
}

// By status: the steps in their order; Completed is an old word for Delivered and counts with it
export const STATUS_ORDER = ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned', 'picked_up', 'in_transit', 'delivery_assigned',
  'out_for_delivery', 'delivered', 'failed', 'returned', 'cancelled'];
const statusKey = (st) => (st === 'completed' ? 'delivered' : String(st || ''));
const STATUS_KEY_SQL = "(CASE WHEN o.status = 'completed' THEN 'delivered' ELSE o.status END)";

/** The statuses asked for, each once, known ones only, in the steps' order */
export function parseStatuses(raw) {
  const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(',')).map(v => statusKey(String(v ?? '').trim()));
  return STATUS_ORDER.filter(st => list.includes(st));
}

/** " AND o.status IN (…)" for the statuses chosen (Delivered takes Completed with it) */
function statusSql(statuses) {
  const list = statuses.flatMap(st => (st === 'delivered' ? ['delivered', 'completed'] : [st]));
  return list.length ? { sql: ` AND o.status IN (${list.map(() => '?').join(',')})`, params: list } : { sql: ' AND FALSE', params: [] };
}

/**
 * One line per status for the page's tab and filters, in the steps' order:
 * { groups: [{ key, status, orders, shippers, no_shipper, cash, fees, vat }], orders, statuses }
 */
export async function statusGroups({ where, params }) {
  const rows = await query(
    `SELECT ${STATUS_KEY_SQL} AS st, COUNT(*) AS n_orders,
            COUNT(DISTINCT o.client_id) AS shippers, COALESCE(SUM(o.client_id IS NULL), 0) AS no_shipper,
            COALESCE(SUM(CASE WHEN o.payment_method = 'cod' THEN GREATEST(COALESCE(o.cod_amount, 0), 0) ELSE 0 END), 0) AS cash,
            COALESCE(SUM(GREATEST(COALESCE(o.delivery_fee, 0) - COALESCE(o.discount, 0), 0)), 0) AS fees,
            COALESCE(SUM(GREATEST(COALESCE(o.vat_amount, 0), 0)), 0) AS vat
     FROM orders o
     ${where}
     GROUP BY st`,
    params);
  const rank = (st) => { const i = STATUS_ORDER.indexOf(st); return i < 0 ? STATUS_ORDER.length : i; };
  const groups = rows.map(r => ({
    key: String(r.st || ''), status: String(r.st || ''), orders: Number(r.n_orders) || 0,
    shippers: Number(r.shippers) || 0, no_shipper: Number(r.no_shipper) || 0, cash: r2(r.cash), fees: r2(r.fees), vat: r2(r.vat),
  })).filter(g => g.key).sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  return { groups, orders: groups.reduce((a, g) => a + g.orders, 0), statuses: groups.length };
}

/**
 * One line per shipper for the page's tab and filters (where, params: routes/orders.js listFilters). Most orders first.
 * { groups: [{ key, client_id, name, contact, phone, orders, delivered, problems, open, cash, fees, vat }], orders, shippers }
 */
export async function shipperGroups({ where, params }) {
  const closed = CLOSED.map(() => '?').join(',');
  const rows = await query(
    `SELECT o.client_id,
            MAX(COALESCE(NULLIF(c.company_name, ''), c.full_name)) AS name, MAX(c.full_name) AS contact, MAX(c.phone) AS phone,
            COUNT(*) AS n_orders,
            COALESCE(SUM(o.status IN ('delivered', 'completed')), 0) AS delivered,
            COALESCE(SUM(o.status IN ('failed', 'returned', 'cancelled')), 0) AS problems,
            COALESCE(SUM(o.status NOT IN (${closed})), 0) AS open,
            COALESCE(SUM(CASE WHEN o.payment_method = 'cod' THEN GREATEST(COALESCE(o.cod_amount, 0), 0) ELSE 0 END), 0) AS cash,
            COALESCE(SUM(GREATEST(COALESCE(o.delivery_fee, 0) - COALESCE(o.discount, 0), 0)), 0) AS fees,
            COALESCE(SUM(GREATEST(COALESCE(o.vat_amount, 0), 0)), 0) AS vat
     FROM orders o LEFT JOIN clients c ON c.id = o.client_id
     ${where}
     GROUP BY o.client_id
     ORDER BY n_orders DESC, name ASC
     LIMIT 5000`,
    [...CLOSED, ...params]);
  const groups = rows.map(r => ({
    key: r.client_id == null ? 'none' : String(r.client_id),
    client_id: r.client_id == null ? null : Number(r.client_id),
    name: r.name || '', contact: r.contact || '', phone: r.phone || '',
    orders: Number(r.n_orders) || 0, delivered: Number(r.delivered) || 0, problems: Number(r.problems) || 0, open: Number(r.open) || 0,
    cash: r2(r.cash), fees: r2(r.fees), vat: r2(r.vat),
  }));
  // Our company's own orders (no shipper) last, whatever their count
  groups.sort((a, b) => (a.client_id == null) - (b.client_id == null));
  return { groups, orders: groups.reduce((s, g) => s + g.orders, 0), shippers: groups.filter(g => g.client_id != null).length };
}

/* ── The rows ─────────────────────────────────────────────────── */

async function companyOf(tenantId) {
  const [t] = await query('SELECT name, logo_url, currency, timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = validTimeZone(t?.timezone || 'Asia/Dubai');
  return { name: t?.name || '', logo_url: t?.logo_url || null, currency: t?.currency || 'AED', timezone: tz, today: companyToday(tz) };
}

/**
 * The orders of the shippers (or statuses) chosen, split per shipper (or status) and in day groups. `restrict` is the SQL
 * (" AND …") and params that pick the orders (the page's filters, or a link's ids). by: 'shipper' with pick { ids, none },
 * or 'status' with statuses. Returns { company, shippers: [{ key, client_id, status, name, contact, phone,
 * days: [{ day, rows, totals }], totals }], total } in the order they were asked for.
 */
async function shipperRows({ tenantId, restrict, params, stage, pick, cap, by = 'shipper', statuses = [] }) {
  const company = await companyOf(tenantId);
  const tz = company.timezone;
  const withPayer = await ensureSenderSchema().then(() => true, () => false);
  const withRef = await ensureOrderSourceColumns().then(() => true, () => false);
  const [steps] = await query("SHOW COLUMNS FROM orders LIKE 'delivery_date'").catch(() => []);
  const st = STAGES.includes(stage) ? stage : 'history';
  const byStatus = by === 'status';
  const who = byStatus ? statusSql(statuses) : shipperSql(pick);

  const [{ total }] = await query(`SELECT COUNT(*) AS total FROM orders o WHERE o.tenant_id = ?${restrict}${who.sql}`, [tenantId, ...params, ...who.params]);
  if (Number(total) > cap) {
    throw new ShipperOrdersError(413, 'TOO_MANY_ORDERS', `That is ${Number(total)} orders; at most ${cap} at a time`, { total: Number(total), cap });
  }
  // Scheduled: the day typed for it (scheduled_at is the company's wall clock; delivery_date a plain day), else when placed
  const dayKey = st === 'scheduled'
    ? `DATE_FORMAT(COALESCE(o.scheduled_at, ${steps ? 'o.delivery_date' : 'NULL'}, o.created_at), '%Y-%m-%d')`
    : 'NULL';
  const rows = await query(
    `SELECT o.id, o.client_id, o.order_number, o.awb_number, o.tracking_token, ${withRef ? 'o.reference_id' : 'NULL'} AS reference_id,
            o.status, o.order_type, o.payment_method, o.cod_amount, o.delivery_fee, o.discount, o.vat_amount, o.total_packages,
            ${withPayer ? 'o.fee_payer, o.item_price, o.sender_type,' : 'NULL AS fee_payer, NULL AS item_price, NULL AS sender_type,'}
            o.recipient_name, o.recipient_phone, o.recipient_area, o.recipient_emirate, o.recipient_address,
            o.building_name, o.floor_number, o.flat_number, o.special_instructions, o.failure_reason, o.scheduled_at,
            o.created_at, o.delivered_at, o.failed_at, o.returned_at, o.cancelled_at, o.sender_name,
            z.name AS zone_name, d.full_name AS driver_name, COALESCE(NULLIF(c.company_name, ''), c.full_name) AS shipper_name,
            ${timeSql(st)} AS at_utc, ${dayKey} AS day_key
     FROM orders o LEFT JOIN zones z ON z.id = o.zone_id LEFT JOIN drivers d ON d.id = o.driver_id LEFT JOIN clients c ON c.id = o.client_id
     WHERE o.tenant_id = ?${restrict}${who.sql}
     ORDER BY ${orderSql(st)}`,
    [tenantId, ...params, ...who.params]);

  const clients = !byStatus && pick.ids.length
    ? await query(`SELECT id, full_name, company_name, phone FROM clients WHERE tenant_id = ? AND id IN (${pick.ids.map(() => '?').join(',')})`, [tenantId, ...pick.ids])
    : [];
  const byClient = new Map(clients.map(c => [Number(c.id), c]));

  // What a failed, returned or cancelled order is charged now: its live fee invoices and failed delivery charges (Nov 24 2026)
  const charged = new Map();
  const problemIds = rows.filter(r => PROBLEM.includes(r.status)).map(r => Number(r.id));
  for (let i = 0; i < problemIds.length; i += 1000) {
    const ids = problemIds.slice(i, i + 1000);
    const inv = await query(
      `SELECT order_id, COALESCE(SUM(ABS(total_amount)), 0) AS total FROM invoices
       WHERE tenant_id = ? AND order_id IN (${ids.map(() => '?').join(',')}) AND status NOT IN ('void', 'cancelled', 'draft')
         AND COALESCE(invoice_type, 'invoice') IN ('invoice', 'failed_charge')
       GROUP BY order_id`, [tenantId, ...ids]).catch(() => []);
    for (const x of inv) charged.set(Number(x.order_id), r2(x.total));
  }

  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const asDate = (v) => (v == null ? null : new Date(`${String(v).replace(' ', 'T')}Z`));
  const ok = (d) => d && !Number.isNaN(d.getTime());
  const dayOf = (v) => { const d = asDate(v); return ok(d) ? dayFmt.format(d) : ''; };
  const timeOf = (v) => { const d = asDate(v); return ok(d) ? timeFmt.format(d) : ''; };
  // When (scheduled_at) is typed as the company's wall clock: shown as typed
  const wallTime = (v) => { const m = /\d{2}:\d{2}/.exec(String(v || '').slice(11)); return m ? m[0] : ''; };

  const shippers = new Map();
  if (byStatus) {
    for (const k of statuses) shippers.set(k, { key: k, client_id: null, status: k, name: '', contact: '', phone: '', days: [], byDay: new Map() });
  }
  const keyOrder = byStatus ? [] : [...pick.ids.map(String), ...(pick.none ? ['none'] : [])];
  for (const k of keyOrder) {
    const c = k === 'none' ? null : byClient.get(Number(k));
    if (k !== 'none' && !c) continue; // not this company's shipper
    shippers.set(k, {
      key: k, client_id: k === 'none' ? null : Number(k),
      name: c ? (c.company_name || c.full_name || '') : '', contact: c?.full_name || '', phone: c?.phone || '',
      days: [], byDay: new Map(),
    });
  }
  for (const r of rows) {
    const s = shippers.get(byStatus ? statusKey(r.status) : r.client_id == null ? 'none' : String(r.client_id));
    if (!s) continue;
    const cod = r.payment_method === 'cod' ? pos(r.cod_amount) : 0;
    const fee = pos(r2(r.delivery_fee) - r2(r.discount));
    const vat = pos(r.vat_amount);
    // The order total as the Orders list adds it (moneyOf): the goods plus the fee with its VAT. When the customer pays the
    // fee at the door (or a person sender's receiver does), the cash already holds the fee, so the goods are the item price
    let goods = cod;
    if (r.sender_type === 'person' || r.fee_payer === 'receiver') {
      const item = r.item_price == null || r.item_price === '' ? NaN : parseFloat(r.item_price);
      goods = Number.isFinite(item) && item >= 0 ? r2(item) : r.fee_payer === 'receiver' ? pos(cod - fee - vat) : cod;
    }
    const scheduled = st === 'scheduled';
    const day = scheduled ? (r.day_key || dayOf(r.created_at)) : (dayOf(r.at_utc) || dayOf(r.created_at) || company.today);
    const row = {
      id: r.id,
      order_number: r.order_number,
      // Tracking number is our order number (owner, Nov 24 2026, as on the run sheet); the AWB only when an order has none
      tracking_no: r.order_number || r.awb_number,
      reference: r.reference_id || '',
      status: r.status,
      day,
      time: scheduled ? wallTime(r.scheduled_at) : timeOf(r.at_utc),
      customer: r.recipient_name || '',
      phone: r.recipient_phone || '',
      address: r.recipient_address || '', building: r.building_name || '', floor: r.floor_number || '', flat: r.flat_number || '',
      area: r.recipient_area || '', city: r.recipient_emirate || '', zone: r.zone_name || '',
      driver: r.driver_name || '',
      shipper: r.client_id == null ? '' : (r.shipper_name || ''),
      packages: Number(r.total_packages) || 1,
      payment_method: r.payment_method || '',
      cod, fee, discount: pos(r.discount), vat, total: r2(goods + fee + vat),
      // the net amount: the cash less the fee and its VAT; a failed, returned or cancelled order: minus what it is charged
      net: PROBLEM.includes(r.status) ? r2(-(charged.get(Number(r.id)) || 0)) : r2(cod - fee - vat),
      reason: r.status === 'failed' ? (r.failure_reason || '') : '',
      note: r.special_instructions || '',
      // The days only: the files carry no times (owner, Nov 22 2026)
      created_at: dayOf(r.created_at),
      finished_at: dayOf(r.delivered_at || r.failed_at || r.returned_at || r.cancelled_at),
    };
    if (!s.byDay.has(day)) { const g = { day, rows: [] }; s.byDay.set(day, g); s.days.push(g); }
    s.byDay.get(day).rows.push(row);
  }
  const totalsOf = (list) => ({
    orders: list.length,
    delivered: list.filter(o => ['delivered', 'completed'].includes(o.status)).length,
    problems: list.filter(o => ['failed', 'returned', 'cancelled'].includes(o.status)).length,
    open: list.filter(o => !CLOSED.includes(o.status)).length,
    cod: r2(list.reduce((a, o) => a + o.cod, 0)),
    fees: r2(list.reduce((a, o) => a + o.fee, 0)),
    vat: r2(list.reduce((a, o) => a + o.vat, 0)),
    discount: r2(list.reduce((a, o) => a + o.discount, 0)),
    net: r2(list.reduce((a, o) => a + o.net, 0)),
    total: r2(list.reduce((a, o) => a + o.total, 0)),
    packages: list.reduce((a, o) => a + o.packages, 0),
  });
  const out = [...shippers.values()].map(({ byDay, ...s }) => {
    for (const g of s.days) g.totals = totalsOf(g.rows);
    return { ...s, totals: totalsOf(s.days.flatMap(g => g.rows)) };
  });
  return { company, stage: st, shippers: out, total: Number(total) };
}

/* ── CSV ──────────────────────────────────────────────────────── */

const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never a formula when opened in a spreadsheet
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const oneLine = (s) => String(s || '').replace(/\s*[\r\n]+\s*/g, ', ').replace(/\s{2,}/g, ' ').trim();
// Money as 0.00, never blank; a plain number (a minus net) goes out as a number, not behind the formula guard (Nov 24 2026)
const m2 = (v) => r2(v).toFixed(2);
const cellOf = (v) => (typeof v === 'string' && /^-?\d+\.\d{2}$/.test(v) ? v : csvCell(v));

/** One shipper's orders: a row per order, newest day first (soonest on Scheduled), and their totals at the end */
export function shipperCsv(s, company, { noShipper = 'Our company (no shipper)', name: groupName = '' } = {}) {
  const cur = company.currency || '';
  // A serial first; no Time and no Driver (owner, Nov 22 2026: "نشيل السايق ونحط السيريال ونشيل الوقت")
  const head = ['#', 'Day', 'Order number', 'Reference', 'Tracking number', 'Status', 'Shipper', 'Customer', 'Phone', 'Address', 'Area', 'City',
    'Zone', 'Packages', 'Payment', `Cash to collect (${cur})`, `Delivery fee (${cur})`, `Discount (${cur})`, `VAT (${cur})`,
    `Net amount (${cur})`, `Order total (${cur})`, 'Failure reason', 'Note', 'Placed', 'Finished'];
  const name = groupName || s.name || noShipper;
  const lines = [head];
  let serial = 0;
  for (const g of s.days) {
    for (const o of g.rows) {
      lines.push([++serial, g.day, o.order_number, o.reference, o.tracking_no, o.status, o.shipper || noShipper, o.customer, o.phone, fullAddress(o), o.area, o.city,
        o.zone, o.packages, o.payment_method, m2(o.cod), m2(o.fee), m2(o.discount), m2(o.vat), m2(o.net), m2(o.total), oneLine(o.reason), oneLine(o.note),
        o.created_at, o.finished_at]);
    }
  }
  const t = s.totals;
  lines.push([]);
  lines.push(['Total', '', `${t.orders} orders`, '', '', `${t.delivered} delivered · ${t.problems} failed, returned or cancelled · ${t.open} open`, name,
    '', '', '', '', '', '', t.packages, '', m2(t.cod), m2(t.fees), m2(t.discount), m2(t.vat), m2(t.net), m2(t.total), '', '', '', '']);
  return '﻿' + lines.map(l => l.map(cellOf).join(',')).join('\r\n');
}

/* ── PDF ──────────────────────────────────────────────────────── */

// The words the net amount adds, for links made before it (their saved labels lack them); the dashboard sends them now
const NEW_WORDS = {
  en: { net: 'Net amount', vat: 'VAT', net_note: 'Net amount is the cash to collect less the delivery fee and its VAT. A failed, returned or cancelled order shows only what it is charged.' },
  ar: { net: 'المبلغ الصافي', vat: 'ضريبة القيمة المضافة', net_note: 'المبلغ الصافي هو مبلغ التحصيل بعد خصم رسوم التوصيل وضريبتها. الطلب الفاشل أو المرتجع أو الملغي يظهر فيه بس المبلغ المحسوب عليه.' },
  ur: { net: 'خالص رقم', vat: 'ویٹ', net_note: 'خالص رقم وصولی کی رقم میں سے ڈلیوری فیس اور اس کا ویٹ نکال کر بنتی ہے۔ ناکام، واپس یا منسوخ آرڈر میں صرف لگنے والی رقم دکھائی جاتی ہے۔' },
  es: { net: 'Monto neto', vat: 'IVA', net_note: 'El monto neto es lo que se cobra menos la tarifa de entrega y su IVA. Un pedido fallido, devuelto o cancelado muestra solo lo que se le cobra.' },
  fr: { net: 'Montant net', vat: 'TVA', net_note: 'Le montant net est le montant à encaisser moins les frais de livraison et leur TVA. Une commande échouée, retournée ou annulée affiche seulement ce qui est facturé.' },
  pt: { net: 'Valor líquido', vat: 'IVA', net_note: 'O valor líquido é o valor a cobrar menos a taxa de entrega e o seu IVA. Um pedido que falhou, foi devolvido ou cancelado mostra só o que é cobrado.' },
  tr: { net: 'Net tutar', vat: 'KDV', net_note: 'Net tutar, tahsil edilecek tutardan teslimat ücreti ve KDV düşülerek bulunur. Başarısız, iade edilen veya iptal edilen siparişte yalnızca kesilen ücret görünür.' },
  sw: { net: 'Kiasi halisi', vat: 'VAT', net_note: 'Kiasi halisi ni kiasi cha kukusanya ukiondoa ada ya uwasilishaji na VAT yake. Oda iliyoshindwa, iliyorudishwa au iliyofutwa inaonyesha tu kiasi inachotozwa.' },
  tl: { net: 'Net na halaga', vat: 'VAT', net_note: 'Ang net na halaga ay ang kokolektahin bawas ang bayad sa delivery at ang VAT nito. Ang order na pumalya, ibinalik o kinansela ay nagpapakita lang ng singil dito.' },
};
const TEXT = '#0b1533';
const MUTED = '#64748b';
const LINE = '#94a3b8';
const BAND = '#f8fafc';
const RTL_LANGS = ['ar', 'ur', 'fa', 'he'];
const STATUS_EN = {
  pending: 'Pending', confirmed: 'Confirmed', assigned: 'Assigned', accepted: 'Accepted', pickup_assigned: 'Pickup assigned',
  picked_up: 'Picked up', in_transit: 'In transit', delivery_assigned: 'Delivery assigned', out_for_delivery: 'Out for delivery',
  delivered: 'Delivered', completed: 'Delivered', failed: 'Failed', returned: 'Returned', cancelled: 'Cancelled',
};

function makeL(labels = {}) {
  return (key, fallback, vars) => {
    let s = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), labels);
    if (typeof s !== 'string' || !s) s = fallback;
    if (vars) s = s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    return s;
  };
}

/**
 * One shipper's orders as a printed sheet: landscape A4, a table per day, each order's address on a band under it,
 * right to left pages mirrored, Arabic through Amiri. labels: the dashboard's words (labels.scope says which orders:
 * the tab and its days). Returns a Buffer.
 */
export async function buildShipperPdf({ shipper: s, company, labels = {}, lang = 'en', logo, by = 'shipper' }) {
  const L = makeL(labels);
  const money = moneyFmt(company.currency);
  const amount = (v) => money(v, false).replace(`${company.currency} `, '');
  const rtl = RTL_LANGS.includes(String(lang).slice(0, 2));
  const statusName = (st) => L(`status.${st}`, STATUS_EN[st] || st);
  const byStatus = by === 'status';
  const noShipper = L('no_shipper', 'Our company (no shipper)');
  // A status's sheet is headed by the status and has a Shipper column in place of Status
  const name = byStatus ? statusName(s.status) : (s.name || noShipper);
  const scope = L('scope', '');

  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true, info: { Title: `${L('title', 'Orders')} · ${name}`, Author: company.name || 'Traseallo' } });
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
  const t = s.totals;
  const NEW = NEW_WORDS[String(lang).slice(0, 2)] || NEW_WORDS.en;
  const withVat = s.days.some(g => g.rows.some(o => o.vat > 0)); // a VAT column only when the sheet has VAT

  const counts = [
    t.orders === 1 ? L('order_1', '1 order') : L('orders_n', '{{n}} orders', { n: t.orders }),
    ...(t.delivered ? [L('delivered_n', '{{n}} delivered', { n: t.delivered })] : []),
    ...(t.problems ? [L('problems_n', '{{n}} failed, returned or cancelled', { n: t.problems })] : []),
    // Open orders are said only beside finished ones (on the open tabs every order is open)
    ...(t.open && t.open < t.orders ? [L('open_n', '{{n}} still open', { n: t.open })] : []),
  ];
  const facts = [
    { text: `${L('title', 'Orders')}: ${name}`, bold: true, size: 12 },
    ...(s.phone ? [{ text: `${L('shipper_mobile', 'Shipper mobile')}: ${s.phone}` }] : []),
    ...(scope ? [{ text: scope }] : []),
    { text: counts.join(' · ') },
    // the cash, the fees and the net amount always, 0.00 when there is none (Nov 24 2026)
    { text: `${L('total_cash', 'Cash to collect')}: ${money(t.cod, false)}`, bold: true },
    { text: `${L('total_fees', 'Delivery fees')}: ${money(t.fees, false)}${t.vat ? ` · ${L('vat', 'VAT')}: ${money(t.vat, false)}` : ''}` },
    { text: `${L('total_net', NEW.net)}: ${t.net < 0 ? '- ' : ''}${money(Math.abs(t.net), false)}`, bold: true },
  ];
  const factsX = L0 + W * 0.3;
  const factsW = W * 0.7;
  if (logo) {
    try { doc.image(logo, rtl ? L0 + W - 120 : L0, y, { fit: [120, 52] }); } catch { /* not an image PDFKit reads */ }
  } else {
    put(company.name, rtl ? L0 + W * 0.7 : L0, y + 10, { bold: true, size: 14, width: W * 0.3, align: rtl ? 'right' : 'left' });
  }
  let fy = y;
  for (const f of facts) fy += put(f.text, rtl ? L0 : factsX, fy, { bold: f.bold, size: f.size || 9.5, width: factsW, align }) + 3;
  y = Math.max(fy, y + 56) + 6;
  doc.moveTo(L0, y).lineTo(L0 + W, y).lineWidth(1.2).strokeColor(TEXT).stroke();
  y += 12;

  const columns = [
    // A serial in place of the time, and no Driver column (owner, Nov 22 2026)
    { key: 'serial', label: L('col.serial', '#'), w: 0.38 },
    { key: 'order_number', label: L('col.order', 'Order'), w: 1.25, size: 8 },
    byStatus ? { key: 'shipper', label: L('col.shipper', 'Shipper'), w: 1.1 } : { key: 'status', label: L('col.status', 'Status'), w: 0.95 },
    { key: 'customer', label: L('col.customer', 'Customer'), w: 1.2 },
    { key: 'phone', label: L('col.mobile', 'Mobile'), w: 1.05, size: 8 },
    { key: 'area', label: L('col.area', 'Area'), w: 1.1 },
    { key: 'packages', label: L('col.packages', 'Packages'), w: 0.6 },
    // To collect less the delivery fee (and its VAT) = the net amount (owner, Nov 24 2026)
    { key: 'cod', label: L('col.collect', 'To collect'), w: 0.85 },
    { key: 'fee', label: L('col.fee', 'Delivery fee'), w: 0.75 },
    ...(withVat ? [{ key: 'vat', label: L('col.vat', NEW.vat), w: 0.6 }] : []),
    { key: 'net', label: L('col.net', NEW.net), w: 0.85 },
    { key: 'remarks', label: L('col.remarks', 'Remarks'), w: withVat ? 1.05 : 1.2 },
  ];
  const cols = rtl ? [...columns].reverse() : columns;
  const sum = cols.reduce((a, c) => a + c.w, 0);
  const widths = cols.map(c => (c.w / sum) * W);
  const refLabel = L('col.reference', 'Ref');
  const cellText = (o, c) => {
    // every money cell a number, 0.00 when there is none (Nov 24 2026)
    if (c.key === 'cod') return amount(o.cod);
    if (c.key === 'fee') return amount(o.fee);
    if (c.key === 'vat') return amount(o.vat);
    if (c.key === 'net') return o.net < 0 ? `- ${amount(-o.net)}` : amount(o.net);
    if (c.key === 'status') return statusName(o.status);
    if (c.key === 'shipper') return o.shipper || noShipper;
    if (c.key === 'packages') return String(o.packages);
    if (c.key === 'serial') return String(o.serial || '');
    if (c.key === 'order_number') return o.reference ? `${o.order_number}\n${refLabel}: ${o.reference}` : o.order_number;
    if (c.key === 'area') return [o.area, o.city].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
    if (c.key === 'remarks') return [o.reason, o.note].filter(Boolean).join(' · ');
    return o[c.key] || '';
  };

  const clip = (v, n) => { const x = String(v || '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1).trimEnd()}…` : x; };
  const clipLines = (v, n) => String(v || '').split('\n').map(line => clip(line, n)).join('\n');
  const wordByWord = (v) => hasArabic(v) || /[Ā-ɏ]/.test(v);
  const breakLong = (text, width, size, bold = false) => {
    const str = String(text || '');
    if (!wordByWord(str)) return str;
    const f = { ...fonts(bold), size };
    return str.split(/(\s+)/).map((tok) => {
      if (!tok.trim() || widthOfRich(doc, tok, f) <= width) return tok;
      const parts = [];
      let cur = '';
      for (const ch of tok) { if (cur && widthOfRich(doc, cur + ch, f) > width) { parts.push(cur); cur = ch; } else cur += ch; }
      if (cur) parts.push(cur);
      return parts.join(' ');
    }).join('');
  };
  const TEXT_MAX = { remarks: 200, area: 90, customer: 90, order_number: 90, shipper: 90 };

  // The address on a line of its own under each order, across the whole table
  const addrLabel = `${L('col.address', 'Address')}:`;
  const addrLabelW = widthOfRich(doc, addrLabel, { ...fonts(true), size: 7.5 });
  const addrW = W - 12 - addrLabelW - 6;

  const layout = (o) => {
    const texts = cols.map((c, i) => breakLong(TEXT_MAX[c.key] ? clipLines(cellText(o, c), TEXT_MAX[c.key]) : cellText(o, c), widths[i] - 6, c.size || 8.5));
    let cellsH = 0;
    cols.forEach((c, i) => {
      cellsH = Math.max(cellsH, put(texts[i], 0, 0, { size: c.size || 8.5, width: widths[i] - 6, align: 'center', measure: true }) + 12);
    });
    const address = clip(fullAddress(o), 400);
    const addrText = address ? breakLong(address, addrW, 8.5) : '';
    const bandH = addrText ? Math.max(put(addrText, 0, 0, { size: 8.5, width: addrW, align: rtl ? 'right' : 'left', measure: true }), 11) + 10 : 0;
    cellsH = Math.max(cellsH, 20);
    return { texts, cellsH, bandH, addrText, h: cellsH + bandH };
  };
  const drawRow = (R) => {
    const by = y + R.cellsH;
    if (R.bandH) doc.rect(L0, by, W, R.bandH).fill(BAND);
    let x = L0;
    cols.forEach((c, i) => {
      doc.rect(x, y, widths[i], R.cellsH).lineWidth(0.6).strokeColor(LINE).stroke();
      put(R.texts[i], x + 3, y + 6, { size: c.size || 8.5, width: widths[i] - 6, align: 'center' });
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
    const gt = g.totals;
    const bits = [gt.orders === 1 ? L('order_1', '1 order') : L('orders_n', '{{n}} orders', { n: gt.orders })];
    if (gt.delivered) bits.push(L('delivered_n', '{{n}} delivered', { n: gt.delivered }));
    if (gt.problems) bits.push(L('problems_n', '{{n}} failed, returned or cancelled', { n: gt.problems }));
    if (gt.cod) bits.push(L('cash_n', '{{amount}} cash', { amount: money(gt.cod, false) }));
    const title = `${dayText(g.day)} · ${bits.join(' · ')}`;
    const h = put(breakLong(title, W, 10.5, true), L0, y, { bold: true, size: 10.5, width: W, align: rtl ? 'right' : 'left', measure }) + 4;
    if (!measure) y += h;
    return h;
  };

  if (!t.orders) put(L('empty', 'No orders for this shipper here.'), L0, y + 10, { size: 10, color: MUTED, width: W, align: 'center' });
  let serial = 0;
  for (const g of s.days) {
    const blocks = g.rows.map(o => layout({ ...o, serial: ++serial }));
    if (y > 28 && y + dayTitle(g, true) + 24 + (blocks[0]?.h || 0) > BOTTOM) { doc.addPage(); y = 28; }
    dayTitle(g);
    drawHead();
    g.rows.forEach((o, k) => {
      if (y + blocks[k].h > BOTTOM) { doc.addPage(); y = 28; drawHead(); }
      drawRow(blocks[k]);
    });
    y += 14;
  }
  // What the net amount is (Nov 24 2026)
  if (t.orders) {
    if (y + 30 > BOTTOM) { doc.addPage(); y = 28; }
    put(L('net_note', NEW.net_note), L0, y, { size: 8, color: MUTED, width: W, align: rtl ? 'right' : 'left' });
  }

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.page.margins.bottom = 0;
    put([name, scope, L('page', 'Page {{n}} of {{total}}', { n: i + 1, total: range.count })].filter(Boolean).join(' · '),
      L0, doc.page.height - 30, { size: 7.5, color: MUTED, width: W, align: 'center' });
  }
  doc.end();
  return done;
}

/* ── Downloads ────────────────────────────────────────────────── */

/** The name of a file, without the extension: the shipper's (or the status's) name and the days (or today) */
const stemOf = (s, L, day, by = 'shipper') => fileStem([
  by === 'status' ? L(`status.${s.status}`, STATUS_EN[s.status] || s.status) : (s.name || L('no_shipper', 'Our company (no shipper)')), day,
], 110) || 'orders';

/** A file per group (shipper or status) with orders; one group = that file alone, more = one .zip */
async function filesOf({ data, by, format, labels, lang, day, zipLabel, zipFallback }) {
  const pdf = format !== 'csv';
  const L = makeL(labels);
  const stamp = day || data.company.today;
  const list = data.shippers.filter(s => s.totals.orders > 0);
  if (!list.length) return { buffer: null, name: '', mime: '', files: 0, orders: 0 };
  const logo = pdf ? await loadLogo(data.company.logo_url).catch(() => null) : null;
  const noShipper = L('no_shipper', 'Our company (no shipper)');
  const files = [];
  for (const s of list) {
    const stem = stemOf(s, L, stamp, by);
    files.push(pdf
      ? { name: `${stem}.pdf`, data: await buildShipperPdf({ shipper: s, company: data.company, labels, lang, logo, by }) }
      : { name: `${stem}.csv`, data: Buffer.from(shipperCsv(s, data.company, {
        noShipper, name: by === 'status' ? L(`status.${s.status}`, STATUS_EN[s.status] || s.status) : '',
      }), 'utf8') });
  }
  const orders = list.reduce((a, s) => a + s.totals.orders, 0);
  if (files.length === 1) {
    const f = files[0];
    return { buffer: f.data, name: f.name, mime: pdf ? 'application/pdf' : 'text/csv; charset=utf-8', files: 1, orders };
  }
  const zipName = `${fileStem([L(zipLabel, zipFallback), stamp], 110) || 'orders'}.zip`;
  return { buffer: zipFiles(files), name: zipName, mime: 'application/zip', files: files.length, orders };
}

/**
 * A file per shipper chosen, for the page's tab and filters (restrict / params from listFilters, without client_id).
 * format: 'pdf' | 'csv'. day: the text the names end with (the days picked, or today). One shipper = that file alone;
 * more = one .zip. Returns { buffer, name, mime, files, orders }.
 */
export async function shipperFiles({ tenantId, restrict, params, stage, clientIds, format = 'pdf', labels = {}, lang = 'en', day = '' }) {
  const pick = parseShipperIds(clientIds);
  const count = pick.ids.length + (pick.none ? 1 : 0);
  if (!count) throw new ShipperOrdersError(400, 'NO_SHIPPERS', 'Choose the shippers');
  if (count > MAX_SHIPPERS) throw new ShipperOrdersError(400, 'TOO_MANY_SHIPPERS', `Choose at most ${MAX_SHIPPERS} shippers at a time`);
  const data = await shipperRows({ tenantId, restrict, params, stage, pick, cap: format !== 'csv' ? PDF_CAP : CSV_CAP });
  return filesOf({ data, by: 'shipper', format, labels, lang, day, zipLabel: 'zip_name', zipFallback: 'Orders by shipper' });
}

/**
 * A file per status chosen (By status, Nov 21 2026), for the page's tab and filters (without a status of their own).
 * The same files as shipperFiles, named after the status ("Delivered 2026-11-21.pdf"), a Shipper column on the PDF.
 */
export async function statusFiles({ tenantId, restrict, params, stage, statuses, format = 'pdf', labels = {}, lang = 'en', day = '' }) {
  const list = parseStatuses(statuses);
  if (!list.length) throw new ShipperOrdersError(400, 'NO_STATUSES', 'Choose the statuses');
  const data = await shipperRows({ tenantId, restrict, params, stage, pick: { ids: [], none: false }, cap: format !== 'csv' ? PDF_CAP : CSV_CAP, by: 'status', statuses: list });
  return filesOf({ data, by: 'status', format, labels, lang, day, zipLabel: 'zip_name_status', zipFallback: 'Orders by status' });
}

/* ── Links sent on WhatsApp ───────────────────────────────────── */

let ready = null;
export function ensureShipperOrderLinks() {
  if (!ready) {
    ready = execute(`
      CREATE TABLE IF NOT EXISTS shipper_order_links (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        token        CHAR(32) NOT NULL,
        tenant_id    INT NOT NULL,
        client_id    INT NOT NULL,
        stage        VARCHAR(20) NOT NULL DEFAULT 'history',
        order_ids    MEDIUMTEXT NOT NULL,
        orders       INT NOT NULL DEFAULT 0,
        lang         VARCHAR(8) NOT NULL DEFAULT 'en',
        labels       MEDIUMTEXT NULL,
        file_day     VARCHAR(40) NULL,
        created_by   INT NULL,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at   DATETIME NOT NULL,
        opened_at    DATETIME NULL,
        opens        INT NOT NULL DEFAULT 0,
        UNIQUE KEY uq_shipper_order_token (token),
        INDEX idx_shipper_order_links_client (tenant_id, client_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `).catch((err) => { ready = null; throw err; });
  }
  return ready;
}

/** The address people open: the dashboard's host, whose /api/ goes to this server (as the statement links) */
function publicBase() {
  let base = config.frontendUrl || 'http://localhost:5173';
  if (process.env.NODE_ENV === 'production' && base.includes('localhost')) base = 'https://delivery.traseallo.com';
  return base.replace(/\/+$/, '');
}
export const shipperLink = (token) => `${publicBase()}/api/statements/public/orders/${token}`;

/**
 * A link per shipper (orders with no shipper have nobody to send to) to their orders PDF: the orders the page's tab and
 * filters show now (at most LINK_ORDERS each, the newest kept). Returns, per shipper with orders: their name and phone,
 * the orders and cash, the currency, the company's name and the link.
 */
export async function makeShipperLinks({ tenantId, restrict, params, stage, clientIds, lang = 'en', labels = {}, day = '', userId = null }) {
  await ensureShipperOrderLinks();
  const pick = parseShipperIds(clientIds);
  pick.none = false;
  if (!pick.ids.length) throw new ShipperOrdersError(400, 'NO_SHIPPERS', 'Choose the shippers');
  if (pick.ids.length > LINK_SHIPPERS) throw new ShipperOrdersError(400, 'TOO_MANY_SHIPPERS', `Choose at most ${LINK_SHIPPERS} shippers at a time`);
  const st = STAGES.includes(stage) ? stage : 'history';
  const who = shipperSql(pick);
  const rows = await query(
    `SELECT o.id, o.client_id FROM orders o WHERE o.tenant_id = ?${restrict}${who.sql} ORDER BY ${timeSql(st)} DESC, o.id DESC`,
    [tenantId, ...params, ...who.params]);
  const idsOf = new Map();
  for (const r of rows) {
    const k = Number(r.client_id);
    if (!idsOf.has(k)) idsOf.set(k, []);
    idsOf.get(k).push(Number(r.id));
  }
  const company = await companyOf(tenantId);
  const clients = await query(
    `SELECT id, full_name, company_name, phone FROM clients WHERE tenant_id = ? AND id IN (${pick.ids.map(() => '?').join(',')})`, [tenantId, ...pick.ids]);
  const byId = new Map(clients.map(c => [Number(c.id), c]));
  const words = labels && typeof labels === 'object' ? JSON.stringify(labels).slice(0, 200000) : null;
  const out = [];
  for (const id of pick.ids) {
    const c = byId.get(id);
    const all = idsOf.get(id) || [];
    if (!c || !all.length) continue;
    const ids = all.slice(0, LINK_ORDERS);
    const token = crypto.randomBytes(16).toString('hex');
    await execute(
      `INSERT INTO shipper_order_links (token, tenant_id, client_id, stage, order_ids, orders, lang, labels, file_day, created_by, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ${LINK_DAYS} DAY)`,
      [token, tenantId, id, st, ids.join(','), ids.length, String(lang || 'en').slice(0, 8), words, String(day || company.today).slice(0, 40), userId]);
    const [m] = await query(
      `SELECT COALESCE(SUM(CASE WHEN o.payment_method = 'cod' THEN GREATEST(COALESCE(o.cod_amount, 0), 0) ELSE 0 END), 0) AS cash
       FROM orders o WHERE o.tenant_id = ? AND o.id IN (${ids.map(() => '?').join(',')})`, [tenantId, ...ids]);
    out.push({
      client_id: id, name: c.full_name || null, company_name: c.company_name || null, phone: c.phone || null,
      orders: ids.length, capped: all.length > ids.length, cash: r2(m?.cash), currency: company.currency || '', company: company.name || '',
      url: shipperLink(token), expires_in_days: LINK_DAYS,
    });
  }
  return out;
}

/** The PDF behind a link (null when the token is unknown or the link ended): the link's orders as they are now */
export async function shipperPdfByToken(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return null;
  await ensureShipperOrderLinks();
  const [l] = await query(
    'SELECT id, tenant_id, client_id, stage, order_ids, lang, labels, file_day FROM shipper_order_links WHERE token = ? AND expires_at > NOW()', [token]);
  if (!l) return null;
  let labels = {};
  try { labels = l.labels ? JSON.parse(l.labels) : {}; } catch { labels = {}; }
  const ids = String(l.order_ids || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);
  const restrict = ids.length ? ` AND o.id IN (${ids.map(() => '?').join(',')})` : ' AND FALSE';
  const data = await shipperRows({ tenantId: l.tenant_id, restrict, params: ids, stage: l.stage, pick: { ids: [Number(l.client_id)], none: false }, cap: LINK_ORDERS + 10 });
  const s = data.shippers[0];
  if (!s) return null; // the shipper is gone
  const logo = await loadLogo(data.company.logo_url).catch(() => null);
  const pdf = await buildShipperPdf({ shipper: s, company: data.company, labels, lang: l.lang || 'en', logo });
  await execute('UPDATE shipper_order_links SET opened_at = COALESCE(opened_at, NOW()), opens = opens + 1 WHERE id = ?', [l.id]).catch(() => {});
  return { pdf, stem: stemOf(s, makeL(labels), l.file_day || data.company.today) };
}
