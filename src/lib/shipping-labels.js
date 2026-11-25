/**
 * ═══════════════════════════════════════════════════════════════
 * MODULE B — Shipping Label & AWB PDF Generator  (v6 – AWB grid)
 * ═══════════════════════════════════════════════════════════════
 *
 * Nov 23 2026 (owner, from the label Velora printed with its old provider): a dense carrier AWB, black on white,
 * every value in a ruled box. Top: the logo, the scan barcode, the AWB number and the shop's reference. Then
 * Origin | Destination | Product | Services, Weight | Description of goods | Payment, Zone | COD Value | PCs,
 * Account # | PickupDate, the Shipper details and the Consignee details (side titles written upwards, a second
 * barcode down the right edge) and at the bottom Remarks, the printed time and a small tracking QR code.
 * A box with nothing to show stays empty: nothing is made up.
 *
 * PCs is "box/total" on every label (1/1, 1/2, 2/2): an order sent whole prints one label per box.
 * Both barcodes carry the value the driver app scans (the box's own barcode, else the order's tracking token), as before.
 * COD Value is what the driver collects: cod_amount on a cash order (the delivery fee is already in it when the customer
 * pays it, lib/fee-payer.js), 0.00 otherwise. Remarks are the driver instructions (special_instructions), never the
 * team's internal notes. Arabic names and addresses use Amiri and sit right aligned in their box.
 *
 * Page formats (Nov 2026): generateShippingLabelPDF takes an optional `format` (FORMATS below):
 *   4x6, 4x4      thermal rolls, one label per page (4x4 uses a square layout with the same boxes, fewer of them)
 *   A6, A5        one label per page
 *   A4-1, A4-2, A4-4, LETTER-4   office paper with 1, 2 or 4 labels per sheet, light dashed cut lines between them
 * Without a format the company's label template decides the page (label_size A6 | A5 | 4x6), exactly as before.
 * Each label is drawn on its own "design" sheet about A6 wide and then placed in its spot on the page (scaled, and
 * turned a quarter for A4-2), so the typography keeps its proportions; barcodes and QR codes are rendered with more
 * pixels when a label is enlarged.
 *
 * Every print path (Orders, Dispatch, the order page, bulk labels, package labels, the merchant portal) comes here.
 * The order's own row is read once more for what the callers don't pass (shipper account, pickup date, second phone,
 * the order's AWB on a box label), so every path prints the same boxes.
 */

import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import bwipjs from 'bwip-js';
// Arabic text (Amiri, drawn word by word) and safe logo loading are shared with invoices
import { HAS_AMIRI, registerArabicFonts, drawRich, widthOfRich, loadLogo, prepareLogo } from './pdf-common.js';
import { query } from './database.js';

// ── helpers ────────────────────────────────────────────────────
// scale: bwip-js pixels per module (2 for a label at its own size; more when the label is printed larger).
// The number under the bars is drawn by PDFKit (sharp, and not stretched with the bars).
async function generateBarcodePNG(text, scale = 2, rotate = 'N') {
  try {
    return await bwipjs.toBuffer({
      bcid: 'code128', text, scale, height: 10, rotate,
      includetext: false, paddingwidth: 0, paddingheight: 0,
    });
  } catch (err) { console.error('[ShippingLabel] Barcode error:', err.message); return null; }
}

async function generateQRPNG(data, size = 150) {
  try {
    const dataUrl = await QRCode.toDataURL(data, {
      width: size, margin: 0,
      color: { dark: '#000000', light: '#ffffff' },
    });
    return Buffer.from(dataUrl.split(',')[1], 'base64');
  } catch (err) { console.error('[ShippingLabel] QR error:', err.message); return null; }
}

// ── Default template ───────────────────────────────────────────
const DEFAULT_TEMPLATE = {
  label_size: 'A6',
  show_logo: true,
  show_barcode: true,
  show_qr: true,
  show_sender: true,
  show_recipient: true,
  show_order_info: true,
  show_cod_badge: true,
  show_instructions: true,
  show_awb: true,
  cod_badge_color: '#dc2626',
  accent_color: '#111827',
  logo_position: 'left',
};

function mergeTemplate(t) { return t ? { ...DEFAULT_TEMPLATE, ...t } : { ...DEFAULT_TEMPLATE }; }

function getLabelSize(k) {
  return ({ 'A6': [297.64, 419.53], 'A5': [419.53, 595.28], '4x6': [288, 432] })[k] || [297.64, 419.53];
}

// ═══════════════════════════════════════════════════════════════
// FORMATS — page sizes in points (72 per inch)
// ═══════════════════════════════════════════════════════════════
const A6_WIDTH = 297.64;      // the width a label is designed at (its type sizes are set for it)
const MIN_DESIGN_H = 380;     // the least height the standard layout needs
const SHEET_MARGIN = 18;      // 1/4 in around a sheet (printers can't print the very edge)
const SHEET_GAP = 18;         // 1/4 in between labels, cut along its middle

const SPECS = {
  '4x6':      { label: '4×6 in thermal',      page: '4x6',    size: [288, 432],         cols: 1, rows: 1, base: 288 },
  '4x4':      { label: '4×4 in thermal',      page: '4x4',    size: [288, 288],         cols: 1, rows: 1, base: 288, compact: true },
  'A6':       { label: 'A6',                  page: 'A6',     size: [297.64, 419.53],   cols: 1, rows: 1 },
  'A5':       { label: 'A5',                  page: 'A5',     size: [419.53, 595.28],   cols: 1, rows: 1 },
  'A4-1':     { label: 'A4, 1 per page',      page: 'A4',     size: [595.28, 841.89],   cols: 1, rows: 1, sheet: true },
  'A4-2':     { label: 'A4, 2 per page',      page: 'A4',     size: [595.28, 841.89],   cols: 1, rows: 2, sheet: true },
  'A4-4':     { label: 'A4, 4 per page',      page: 'A4',     size: [595.28, 841.89],   cols: 2, rows: 2, sheet: true },
  'LETTER-4': { label: 'Letter, 4 per page',  page: 'Letter', size: [612, 792],         cols: 2, rows: 2, sheet: true },
};

/** The formats a request can ask for: { key, label, page, width, height (points), perPage } */
export const FORMATS = Object.freeze(Object.entries(SPECS).map(([key, f]) => Object.freeze({
  key, label: f.label, page: f.page, width: f.size[0], height: f.size[1], perPage: f.cols * f.rows,
})));
export const FORMAT_KEYS = Object.freeze(FORMATS.map((f) => f.key));
const BY_UPPER = new Map(FORMAT_KEYS.map((k) => [k.toUpperCase(), k]));

/** A format key from what a caller sent ('a4-2', '4X6', '4×6'), or null when it isn't one */
export function normalizeLabelFormat(value) {
  if (value == null || typeof value === 'object') return null;
  const s = String(value).trim().toUpperCase().replace(/×/g, 'X').replace(/\s+/g, '');
  return BY_UPPER.get(s) || null;
}

/** The format key matching a label template's label_size (what prints when no format is sent) */
export function templateFormat(template) {
  const k = mergeTemplate(template).label_size;
  return SPECS[k] ? k : 'A6';
}

/**
 * The format a label request asks for: the body's `format`, else ?format=.
 *   { ok: true, format: undefined }   none sent: the company's label size, as before
 *   { ok: true, format: 'A4-4' }      a known format
 *   { ok: false, message }            anything else (the route answers 400)
 */
export function labelFormatFromRequest(req) {
  const raw = req?.body?.format ?? req?.query?.format;
  if (raw == null || raw === '') return { ok: true, format: undefined };
  const format = normalizeLabelFormat(raw);
  if (format) return { ok: true, format };
  return { ok: false, message: `Unknown label format. Use one of: ${FORMAT_KEYS.join(', ')}` };
}

// Where each label goes on a page. A cell: { x, y, w, h } on the page, the design size { dw, dh } the label is drawn
// at, its scale s and whether it is turned a quarter (a portrait label in a landscape spot).
function planFor(spec) {
  const [pageW, pageH] = spec.size;
  const margin = spec.sheet ? SHEET_MARGIN : 0;
  const gap = spec.sheet ? SHEET_GAP : 0;
  const cellW = (pageW - 2 * margin - (spec.cols - 1) * gap) / spec.cols;
  const cellH = (pageH - 2 * margin - (spec.rows - 1) * gap) / spec.rows;
  const cells = [];
  for (let r = 0; r < spec.rows; r++) {
    for (let c = 0; c < spec.cols; c++) {
      const x = margin + c * (cellW + gap);
      const y = margin + r * (cellH + gap);
      if (spec.compact) {
        // The square layout is designed at the cell's own size
        const s = cellW / (spec.base || cellW);
        cells.push({ x, y, w: cellW, h: cellH, rotate: false, s, dw: cellW / s, dh: cellH / s });
        continue;
      }
      const rotate = cellW > cellH;
      const across = rotate ? cellH : cellW;   // the label's width runs along this side
      const along = rotate ? cellW : cellH;
      const base = spec.base || A6_WIDTH;
      const s = Math.min(across / base, along / MIN_DESIGN_H);
      cells.push({ x, y, w: cellW, h: cellH, rotate, s, dw: across / s, dh: along / s });
    }
  }
  // Dashed cut lines through the middle of each gap, edge to edge
  const cuts = [];
  for (let c = 1; c < spec.cols; c++) {
    const x = margin + c * cellW + (c - 0.5) * gap;
    cuts.push([x, 0, x, pageH]);
  }
  for (let r = 1; r < spec.rows; r++) {
    const y = margin + r * cellH + (r - 0.5) * gap;
    cuts.push([0, y, pageW, y]);
  }
  return { pageW, pageH, cells, cuts, compact: !!spec.compact };
}

// ═══════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════
export async function generateShippingLabelPDF(res, { orders: given, tenant, template: templateOverride, format } = {}) {
  const template = mergeTemplate(templateOverride);

  // A format someone asked for must be one we have: never print another size instead
  let formatKey = null;
  if (format != null && format !== '') {
    formatKey = normalizeLabelFormat(format);
    if (!formatKey) {
      const err = new Error(`Unknown label format "${format}". Use one of: ${FORMAT_KEYS.join(', ')}`);
      err.status = 400; err.code = 'BAD_LABEL_FORMAT';
      throw err;
    }
  }

  let plan;
  if (formatKey) plan = planFor(SPECS[formatKey]);
  else {
    // No format: the template's page, one label filling it (as before formats existed). A page wider than A6 (A5)
    // gets the A6 design enlarged, so the boxes keep their proportions.
    const [W, H] = getLabelSize(template.label_size);
    const s = W > A6_WIDTH + 1 ? W / A6_WIDTH : 1;
    plan = { pageW: W, pageH: H, cells: [{ x: 0, y: 0, w: W, h: H, rotate: false, s, dw: W / s, dh: H / s }], cuts: [], compact: false };
  }
  // A label is one box ("PCs 1/2", "2/2"): an order sent whole (the merchant portal's order label) prints one label per
  // box, as the dashboard's order labels do. Never fatal: the order then prints as it came.
  let orders = given;
  try { orders = await oneLabelPerBox(given, tenant); } catch (err) { console.error('[ShippingLabel] boxes:', err.message); }
  const perPage = plan.cells.length;
  const pageCount = orders.length;
  const sheets = Math.ceil(pageCount / perPage);

  // What the callers don't pass, from the orders' own rows (never fatal: a label prints without it)
  try { await addOrderFacts(orders, tenant); } catch (err) { console.error('[ShippingLabel] order facts:', err.message); }

  // The PDF is built in memory and sent whole: an error while drawing then reaches the route's
  // error handler as a normal failure, instead of the browser saving a cut-off file
  const doc = new PDFDocument({ margin: 0, size: [plan.pageW, plan.pageH] });
  // A label never runs onto a page of its own: every text is fitted into its box
  doc.continueOnNewPage = function keepOnThisPage() { return this; };
  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const suffix = formatKey ? `-${formatKey.toLowerCase()}` : '';
  const filename = pageCount === 1
    ? `label-${orders[0].order_number || orders[0].id}${suffix}.pdf`
    : `labels-batch-${pageCount}${suffix}.pdf`;

  // Register Arabic-capable fonts (Amiri supports Arabic + Latin)
  registerArabicFonts(doc);

  // Pre-load tenant logo (try logo_url, then logo_url_white as fallback); embedded once, placed on every label
  let logo = null;
  if (template.show_logo) {
    let logoBuffer = await loadLogo(tenant?.logo_url);
    if (!logoBuffer && tenant?.logo_url_white) {
      logoBuffer = await loadLogo(tenant.logo_url_white);
    }
    // A logo on a big white canvas (Velora's) is cropped to its drawn part, so it fills its box
    const prepared = logoBuffer ? await prepareLogo(logoBuffer).catch(() => null) : null;
    if (logoBuffer) { try { logo = doc.openImage(prepared?.image || logoBuffer); } catch (_) { logo = null; } }
  }

  const baseUrl     = process.env.BACKEND_URL || process.env.BASE_URL || (process.env.NODE_ENV === 'production' ? 'https://delivery.traseallo.com' : `http://localhost:${process.env.PORT || 4001}`);
  const frontendUrl = process.env.FRONTEND_URL || baseUrl.replace(':4001', ':5173');

  const qrCache = new Map();   // the same tracking page (several boxes of one order) is embedded once
  const timeZone = validTimeZone(tenant?.timezone) || 'Asia/Dubai';
  const printedAt = printedText(new Date(), timeZone);
  const ctx = { doc, tenant, template, logo, frontendUrl, pageCount, qrCache, timeZone, printedAt };

  for (let idx = 0; idx < orders.length; idx++) {
    const slot = idx % perPage;
    if (slot === 0) {
      if (idx > 0) doc.addPage({ margin: 0, size: [plan.pageW, plan.pageH] });
      if (plan.cuts.length) drawCutLines(doc, plan.cuts);
    }
    const cell = plan.cells[slot];
    const label = { ...ctx, order: orders[idx], idx, W: cell.dw, H: cell.dh, s: cell.s };
    doc.save();
    if (cell.rotate) doc.transform(0, cell.s, -cell.s, 0, cell.x + cell.w, cell.y);   // a quarter turn clockwise
    else doc.transform(cell.s, 0, 0, cell.s, cell.x, cell.y);
    doc.rect(0, 0, cell.dw, cell.dh).clip();   // nothing spills into the next label
    if (plan.compact) await drawCompactLabel(label);
    else await drawStandardLabel(label);
    doc.restore();
  }

  doc.end();
  const pdf = await finished;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', pdf.length);
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('X-Label-Format', formatKey || `template-${template.label_size}`);
  res.setHeader('X-Label-Count', String(pageCount));
  res.setHeader('X-Label-Pages', String(sheets));
  res.setHeader('Access-Control-Expose-Headers', 'X-Label-Format, X-Label-Count, X-Label-Pages, Content-Disposition');
  res.end(pdf);
}

// ═══════════════════════════════════════════════════════════════
// DATA — the order's own row, and every box's value
// ═══════════════════════════════════════════════════════════════

// A box label (packages routes) carries the box's id with its order_id; an order label is the order row itself
const orderIdOf = (it) => Number(it?.order_id || it?.id) || null;

/**
 * Orders sent whole (no box on them) become one item per box, the box's values over the order's (as routes/orders.js
 * GET /:id/label builds them). Box labels and orders with no box rows stay as they are.
 */
async function oneLabelPerBox(items, tenant) {
  const tenantId = tenant?.id;
  const isWhole = (it) => !it._package_label && !it._package_barcode && orderIdOf(it);
  const ids = [...new Set((items || []).filter(isWhole).map(orderIdOf))];
  if (!tenantId || !ids.length) return items;
  const boxes = await query(
    `SELECT * FROM packages WHERE tenant_id = ? AND order_id IN (${ids.map(() => '?').join(',')}) ORDER BY order_id, sequence ASC`,
    [tenantId, ...ids]
  );
  if (!boxes.length) return items;
  const byOrder = new Map();
  for (const b of boxes) {
    const k = Number(b.order_id);
    if (!byOrder.has(k)) byOrder.set(k, []);
    byOrder.get(k).push(b);
  }
  const zones = new Map();
  const zoneIds = [...new Set(boxes.map((b) => Number(b.zone_id)).filter(Boolean))];
  if (zoneIds.length) {
    try {
      const rows = await query(`SELECT id, name FROM zones WHERE tenant_id = ? AND id IN (${zoneIds.map(() => '?').join(',')})`, [tenantId, ...zoneIds]);
      for (const z of rows) zones.set(Number(z.id), z.name);
    } catch (_) { /* the order's zone */ }
  }
  const out = [];
  for (const it of items) {
    const pkgs = isWhole(it) ? byOrder.get(orderIdOf(it)) : null;
    if (!pkgs?.length) { out.push(it); continue; }
    for (const pkg of pkgs) {
      out.push({
        ...it,
        _package_barcode: pkg.barcode,
        _package_sequence: pkg.sequence,
        _total_packages: pkgs.length,
        recipient_name: pkg.recipient_name || it.recipient_name,
        recipient_phone: pkg.recipient_phone || it.recipient_phone,
        recipient_address: pkg.address || it.recipient_address,
        recipient_area: pkg.area || it.recipient_area,
        recipient_emirate: pkg.emirate || it.recipient_emirate,
        payment_method: pkg.payment_method || it.payment_method,
        cod_amount: pkg.cod_amount ?? it.cod_amount,
        discount: pkg.discount ?? it.discount,
        // A box with no weight of its own shows the order's weight only when it is the order's one box
        weight_kg: pkg.weight_kg || (pkgs.length === 1 ? it.weight_kg : null),
        dimensions: pkg.dimensions || it.dimensions,
        category: pkg.category || it.category,
        special_instructions: pkg.special_instructions || it.special_instructions,
        description: pkg.description || it.description,
        order_type: pkg.order_type || it.order_type,
        zone_name: zones.get(Number(pkg.zone_id)) || it.zone_name,
      });
    }
  }
  return out;
}

/**
 * Adds to each label item, without changing what the caller set:
 *   _order          the order's row, with its shipper (_client_name, _client_company, _client_phone)
 *   _order_boxes    how many boxes the order has
 *   _pickup_place   the warehouse the order leaves from (orders.pickup_warehouse_id), when there is one
 */
async function addOrderFacts(items, tenant) {
  const tenantId = tenant?.id;
  if (!tenantId || !items?.length) return;
  const ids = [...new Set(items.map(orderIdOf).filter(Boolean))];
  if (!ids.length) return;
  const ph = ids.map(() => '?').join(',');
  const rows = await query(
    `SELECT o.*, c.full_name AS _client_name, c.company_name AS _client_company, c.phone AS _client_phone
       FROM orders o
       LEFT JOIN clients c ON c.id = o.client_id
      WHERE o.tenant_id = ? AND o.id IN (${ph})`,
    [tenantId, ...ids]
  );
  const byId = new Map(rows.map((r) => [Number(r.id), r]));

  const boxes = new Map();
  try {
    const counts = await query(
      `SELECT order_id, COUNT(*) AS n FROM packages WHERE tenant_id = ? AND order_id IN (${ph}) GROUP BY order_id`,
      [tenantId, ...ids]
    );
    for (const r of counts) boxes.set(Number(r.order_id), Number(r.n) || 0);
  } catch (_) { /* no packages table: the order's own count */ }

  const places = new Map();
  const placeIds = [...new Set(rows.map((r) => Number(r.pickup_warehouse_id)).filter(Boolean))];
  if (placeIds.length) {
    try {
      const wh = await query(
        `SELECT id, name, address, area, city, phone FROM warehouses WHERE tenant_id = ? AND id IN (${placeIds.map(() => '?').join(',')})`,
        [tenantId, ...placeIds]
      );
      for (const w of wh) places.set(Number(w.id), w);
    } catch (_) { /* no warehouses yet */ }
  }

  // The shipper's own record (its address and phone for the Shipper block), and the company's own details: an order sent
  // with no sender (Excel imports, the API, a dashboard order with no pickup) is given the company's name, phone and address
  // as its sender (routes/orders.js POST /), which is neither the shipper nor where the parcel comes from (owner, Nov 24)
  const shippers = new Map();
  const shipperIds = [...new Set(rows.map((r) => Number(r.client_id)).filter(Boolean))];
  if (shipperIds.length) {
    try {
      const cs = await query(
        `SELECT id, full_name, company_name, phone, address_line1, address_line2, area, city, emirate
           FROM clients WHERE tenant_id = ? AND id IN (${shipperIds.map(() => '?').join(',')})`,
        [tenantId, ...shipperIds]
      );
      for (const c of cs) shippers.set(Number(c.id), c);
    } catch (_) { /* the joined name and phone only */ }
  }
  let company = null;
  try {
    [company] = await query(
      'SELECT name, phone, address, building_name, floor, office_number, area, city, emirate, country FROM tenants WHERE id = ?',
      [tenantId]
    );
  } catch (_) { company = null; }

  for (const it of items) {
    const o = byId.get(orderIdOf(it));
    if (!o) continue;
    if (it._order === undefined) it._order = o;
    if (it._order_boxes === undefined) it._order_boxes = boxes.get(Number(o.id)) || 0;
    if (it._pickup_place === undefined) it._pickup_place = places.get(Number(o.pickup_warehouse_id)) || null;
    if (it._shipper === undefined) it._shipper = shippers.get(Number(o.client_id)) || null;
    if (it._company === undefined) it._company = company || null;
  }
}

/** The company's address as routes/orders.js writes it into an order sent with no sender */
function companyAddress(t) {
  if (!t) return '';
  return [t.building_name, t.floor ? `Floor ${t.floor}` : null, t.office_number ? `Office ${t.office_number}` : null,
    t.address, t.area, t.city, t.emirate, t.country].filter(Boolean).join(', ');
}

const sameText = (a, b) => {
  const f = (v) => String(v ?? '').toLowerCase().replace(/[\s,.\-]+/g, ' ').trim();
  return !!f(a) && f(a) === f(b);
};

// ── Emirates: short codes for Origin and Destination ──────────
// Other countries' regions are shown as they are written (no code is made up for them)
const REGIONS = [
  { code: 'AAN', name: 'Al Ain',         names: ['al ain', 'alain', 'العين'] },
  { code: 'AUH', name: 'Abu Dhabi',      names: ['abu dhabi', 'abudhabi', 'abu zabi', 'ابوظبي', 'ابو ظبي'] },
  { code: 'DXB', name: 'Dubai',          names: ['dubai', 'دبي'] },
  { code: 'SHJ', name: 'Sharjah',        names: ['sharjah', 'الشارقه'] },
  { code: 'AJM', name: 'Ajman',          names: ['ajman', 'عجمان'] },
  { code: 'UAQ', name: 'Umm Al Quwain',  names: ['umm al quwain', 'umm al qaiwain', 'umm al quwwain', 'ام القيوين'] },
  { code: 'RAK', name: 'Ras Al Khaimah', names: ['ras al khaimah', 'ras alkhaimah', 'راس الخيمه'] },
  { code: 'FUJ', name: 'Fujairah',       names: ['fujairah', 'fujeirah', 'الفجيره'] },
];
// Lower case, Arabic letter forms folded (أ إ آ → ا, ة → ه, ى → ي), marks and punctuation to spaces
function foldPlace(s) {
  return String(s || '').toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/[-_.,،/\\()]+/g, ' ').replace(/\s+/g, ' ').trim();
}
const REGION_INDEX = REGIONS.flatMap((r) => r.names.map((n) => ({ r, n: foldPlace(n) })));

/** The emirate a region field names exactly ('Dubai', 'دبي', 'abu-dhabi'), or null */
function regionNamed(value) {
  const f = foldPlace(value);
  if (!f) return null;
  const hit = REGION_INDEX.find((x) => x.n === f);
  return hit ? hit.r : null;
}
/** The emirate an address mentions: the last one written ("Al Barsha, Dubai, UAE"); Al Ain over Abu Dhabi */
function regionInText(text) {
  const f = ` ${foldPlace(text)} `;
  if (f.trim() === '') return null;
  let best = null;
  for (const { r, n } of REGION_INDEX) {
    const at = f.lastIndexOf(` ${n} `);
    if (at < 0) continue;
    if (!best || at > best.at) best = { r, at };
  }
  if (best && best.r.code === 'AUH' && f.includes(' al ain ')) return REGIONS[0];
  if (best && best.r.code === 'AUH' && f.includes(' العين ')) return REGIONS[0];
  return best ? best.r : null;
}

const clean = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());
const words = (v) => clean(v).replace(/_/g, ' ').toUpperCase();

function validTimeZone(tz) {
  if (!tz) return null;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return tz; } catch { return null; }
}
// A DATETIME from the database ('2026-11-23 09:41:00', UTC) or a Date
function toDate(v) {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const s = String(v).trim();
  const d = new Date(/^\d{4}-\d{2}-\d{2} \d/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
  return Number.isNaN(d.getTime()) ? null : d;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// '23 Nov 2026': a DATE stays the day it is; a time is shown on the company's clock
function dayText(v, timeZone) {
  if (!v) return '';
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  const d = toDate(v);
  if (!d) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'numeric', year: 'numeric' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${Number(p.day)} ${MONTHS[Number(p.month) - 1]} ${p.year}`;
}
// '23/11/2026 19:20' on the company's clock
function printedText(d, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}
const money = (n, currency) => `${currency} ${(Number(n) || 0).toFixed(2)}`;
function weightText(v) {
  const n = parseFloat(v);
  return n > 0 ? String(Number(n.toFixed(2))) : '';
}

/** Every value the label shows, worked out once (package values win over the order's) */
function labelData(ctx) {
  const { order: it, tenant, template, timeZone } = ctx;
  const o = it._order || {};
  const pick = (...vals) => vals.find((v) => v != null && clean(v) !== '') ?? '';
  const isBox = !!it._package_label;

  const orderNo = clean(pick(it.order_number, o.order_number));
  // The AWB box carries our order number (owner, Nov 23 round 3); the AWB numbers made at assignment are not printed.
  // Only an order with no number at all falls back to its AWB (a box label's awb_number is the box's tracking number).
  const awb = orderNo || clean(isBox ? pick(o.awb_number, it.awb_number) : pick(it.awb_number, o.awb_number));

  const recipientRegion = clean(pick(it.recipient_emirate, o.recipient_emirate));
  const recipientAddress = clean(pick(it.recipient_address, o.recipient_address));
  const dest = regionNamed(recipientRegion) || (!recipientRegion ? regionInText(recipientAddress) : null);

  // The Shipper block names the shipper (the order's merchant, as the order panel does), with the sender's address and
  // phone only when someone really typed them. Sender fields holding the company's own name or address came from
  // routes/orders.js filling a missing sender (Excel imports, the API) or from a pickup place: then the shipper's own
  // address and phone, and the Origin from the pickup place or the shipper, never from the company's address (owner, Nov 24:
  // "the data that is coming from excel sheet it list correctly in the list but in the label its shown wrong")
  const place = it._pickup_place || null;
  const shipperRow = it._shipper || null;
  const company = it._company || null;
  const placeAddress = place ? [place.address, place.area, place.city].filter((v) => clean(v)).join(', ') : '';
  const sName = clean(pick(it.sender_name, o.sender_name));
  const sAddress = clean(pick(it.sender_address, o.sender_address));
  const sPhone = clean(pick(it.sender_phone, o.sender_phone));
  const senderIsCompany = !!place || (!!company && (sameText(sName, company.name) || sameText(sAddress, companyAddress(company))));
  const shipperName = clean(pick(o._client_company, shipperRow?.company_name, o._client_name, shipperRow?.full_name, it.client_name));
  const hasShipper = !!shipperName;
  const shipperOwn = [];
  for (const v of [shipperRow?.address_line1, shipperRow?.address_line2, shipperRow?.area, shipperRow?.city || shipperRow?.emirate]) {
    const c = clean(v);
    if (c && !shipperOwn.some((x) => x.toLowerCase().includes(c.toLowerCase()))) shipperOwn.push(c);
  }
  const shipperOwnAddress = shipperOwn.join(', ');
  const shipperRegion = shipperRow
    ? regionNamed(shipperRow.emirate) || regionNamed(shipperRow.city) || regionInText(shipperOwnAddress) || regionInText(shipperRow.area)
    : null;

  let senderAddress, shipperTel, addressRegion;
  if (!senderIsCompany && sAddress) {
    senderAddress = sAddress;
    shipperTel = clean(pick(sPhone, o._client_phone, shipperRow?.phone));
    addressRegion = regionInText(sAddress);
  } else if (hasShipper) {
    senderAddress = shipperOwnAddress || placeAddress;
    shipperTel = clean(pick(o._client_phone, shipperRow?.phone, place?.phone, !senderIsCompany ? sPhone : ''));
    addressRegion = shipperOwnAddress ? shipperRegion : (place ? regionNamed(place.city) || regionInText(placeAddress) : null);
  } else {
    // No shipper: the company (or whoever was typed) sends it
    senderAddress = sAddress || placeAddress;
    shipperTel = clean(pick(sPhone, place?.phone));
    addressRegion = regionInText(senderAddress);
  }
  // Origin: where the parcel starts. A pickup place, else a sender address someone typed, else the shipper's own region;
  // the company's own address only when there is no shipper (the company sends it). Empty when nothing says.
  const origin = place
    ? regionNamed(place.city) || regionInText(place.area) || regionInText(placeAddress)
    : (!senderIsCompany && sAddress) ? regionInText(sAddress)
      : hasShipper ? shipperRegion
        : regionInText(sAddress);

  // How it is paid: the order's method, as the order panel and statements show it. A box keeps the method it was made
  // with, so an order changed later to a bank transfer or card can leave its box on 'cod' (VEL-20261124-2783 printed
  // COD). A box's own method counts only inside a cash order (a split cash order).
  const orderPay = clean(o.payment_method).toLowerCase();
  const itemPay = clean(it.payment_method).toLowerCase();
  const payment = orderPay && orderPay !== 'cod' ? orderPay : (itemPay || orderPay);
  const isCod = payment === 'cod';
  const currency = clean(pick(it.currency, o.currency, tenant?.currency)) || 'AED';
  const codAmount = isCod ? parseFloat(pick(it.cod_amount, o.cod_amount)) || 0 : 0;

  // PCs: this box of the order's boxes, always "box/total" (owner, Nov 23): 1/1 for one box, 1/2 and 2/2 for two.
  // Only an old order with no box rows (one label for all of it) shows its piece count alone.
  const seq = parseInt(String(it._package_sequence ?? ''), 10) || null;
  const seqTotal = parseInt(String(it._package_sequence ?? '').split('/')[1], 10) || null;
  const total = Number(it._total_packages) || seqTotal || Number(it._order_boxes) || Number(o.total_packages) || Number(it.total_packages) || 1;
  const pcs = seq ? `${seq}/${Math.max(seq, total)}` : (total > 1 ? String(total) : '1/1');

  const tel1 = clean(pick(it.recipient_phone, o.recipient_phone));
  const alt = clean(pick(it.recipient_phone_alt, o.recipient_phone_alt));
  const trackToken = clean(isBox ? pick(o.tracking_token, it.tracking_token) : pick(it.tracking_token, o.tracking_token));

  return {
    scan: clean(it._package_barcode || it.tracking_token),
    awb,
    ref: clean(pick(it.reference_id, o.reference_id)),
    origin: origin ? origin.code : '',
    destination: dest ? dest.code : recipientRegion,
    product: words(pick(it.category, o.category)),
    services: words(pick(it.order_type, o.order_type)),
    weight: template.show_order_info !== false ? weightText(pick(it.weight_kg, o.weight_kg)) : '',
    description: template.show_order_info !== false ? clean(pick(it.description, o.description)) : '',
    payment: isCod ? 'COD' : words(payment),
    zone: clean(pick(it.zone_name, o.zone_name)),
    cod: template.show_cod_badge !== false ? (isCod ? money(codAmount, currency) : '0.00') : '',
    pcs: template.show_order_info !== false ? pcs : '',
    account: clean(pick(o.client_id, it.client_id)),
    // The day it was picked up from the shipper, else the day planned for it
    pickupDate: dayText(pick(o.pickup_confirmed_at, it.pickup_confirmed_at, o.picked_up_at, it.picked_up_at, o.pickup_date, it.pickup_date), timeZone),
    shipper: {
      name: hasShipper ? shipperName : clean(pick(sName, place?.name, company?.name, tenant?.name)),
      address: senderAddress,
      city: addressRegion ? addressRegion.name : clean(shipperRow?.city || shipperRow?.emirate || place?.city || (origin ? origin.name : '')),
      tel: shipperTel,
    },
    consignee: {
      name: clean(pick(it.recipient_name, o.recipient_name)),
      address: recipientAddress,
      area: clean(pick(it.recipient_area, o.recipient_area)),
      city: recipientRegion || (dest ? dest.name : ''),
      tel1,
      tel2: alt && alt !== tel1 ? alt : '',
    },
    remarks: template.show_instructions !== false ? clean(pick(it.special_instructions, o.special_instructions)) : '',
    trackUrl: template.show_qr && trackToken ? `${ctx.frontendUrl}/track/${trackToken}` : '',
  };
}

// ═══════════════════════════════════════════════════════════════
// DRAWING — black on white, ruled boxes
// ═══════════════════════════════════════════════════════════════
const INK   = '#000000';
const SOFT  = '#222222';   // field names
const WHITE = '#ffffff';
const THIN  = 0.6;
const BOLD_RULE = 1.1;

function drawCutLines(doc, cuts) {
  doc.save();
  doc.lineWidth(0.5).strokeColor('#c4c9d1').dash(3, { space: 3 });
  for (const [x1, y1, x2, y2] of cuts) doc.moveTo(x1, y1).lineTo(x2, y2).stroke();
  doc.undash();
  doc.restore();
}

// Helvetica for English, Amiri for the Arabic words of the same line
const fontsOf = (bold) => ({
  font: bold ? 'Helvetica-Bold' : 'Helvetica',
  arabicFont: HAS_AMIRI ? (bold ? 'Amiri-Bold' : 'Amiri') : (bold ? 'Helvetica-Bold' : 'Helvetica'),
});

// Text that starts with an Arabic (or Hebrew) letter reads right to left: it sits on the box's right
const RTL_LETTER = /[֐-׿ؠ-يٮ-ۓەۺ-ۿݐ-ݿࢠ-ࣿיִ-﷿ﹰ-﻿]/;
const LTR_LETTER = /[A-Za-zÀ-ɏ]/;
function readsRtl(str) {
  for (const ch of String(str || '')) {
    if (RTL_LETTER.test(ch)) return true;
    if (LTR_LETTER.test(ch)) return false;
  }
  return false;
}

/**
 * Fits `text` into a w×h box: at most `maxLines` lines (fewer when the box is shorter), the type shrinking from
 * `size` to `minSize` in half points, then cut with "..." at the smallest size.
 * → { text, size, lineH, lines (lines used) } or null for no text
 */
function fitText(doc, text, { w, h, size, minSize = size, bold = false, maxLines = 1 }) {
  const str = clean(text);
  if (!str || w <= 2) return null;
  const F = fontsOf(bold);
  const opts = (sz) => ({ ...F, size: sz, color: INK, measure: true });
  for (let sz = size; ; sz = Math.max(minSize, sz - 0.5)) {
    const lineH = drawRich(doc, str, 0, 0, { ...opts(sz), single: true });
    const lines = Math.max(1, Math.min(maxLines, Math.floor((h + 0.5) / lineH)));
    const used = lines === 1
      ? (widthOfRich(doc, str, { ...F, size: sz }) <= w ? lineH : Infinity)
      : drawRich(doc, str, 0, 0, { ...opts(sz), width: w });
    if (used <= lines * lineH + 0.5) return { text: str, size: sz, lineH, lines: Math.max(1, Math.round(used / lineH)) };
    if (sz <= minSize) return { text: cutText(doc, str, { w, sz, F, lines, lineH }), size: sz, lineH, lines };
  }
}
// The longest start of `str` (whole words when it can) that fits in `lines` lines with "..."
function cutText(doc, str, { w, sz, F, lines, lineH }) {
  const fits = (s) => (lines === 1
    ? widthOfRich(doc, s, { ...F, size: sz }) <= w
    : drawRich(doc, s, 0, 0, { ...F, size: sz, color: INK, width: w, measure: true }) <= lines * lineH + 0.5);
  let ws = str.split(' ');
  while (ws.length > 1 && !fits(`${ws.join(' ')}...`)) ws = ws.slice(0, -1);
  let out = ws.join(' ');
  if (ws.length === 1) while (out.length > 1 && !fits(`${out}...`)) out = out.slice(0, -1);
  return `${out.trimEnd()}...`;
}

/** Draws text fitted into a box. align: 'left' | 'center' | 'right' | 'auto' (right for Arabic); valign: 'top' | 'middle' */
function boxText(doc, text, x, y, w, h, { size, minSize, bold = false, maxLines = 1, align = 'auto', valign = 'middle', color = INK } = {}) {
  const fit = fitText(doc, text, { w, h, size, minSize, bold, maxLines });
  if (!fit) return 0;
  const used = fit.lines * fit.lineH;
  const ty = valign === 'middle' ? y + Math.max(0, (h - used) / 2) : y;
  const al = align === 'auto' ? (readsRtl(fit.text) ? 'right' : 'left') : align;
  doc.save();
  doc.rect(x, y - 1, w, h + 2).clip();
  drawRich(doc, fit.text, x, ty, { ...fontsOf(bold), size: fit.size, color, width: w, align: al, single: fit.lines === 1 });
  doc.restore();
  return used;
}

// A field name, small, at the top left of its box
function fieldName(doc, text, x, y, size = 6) {
  doc.font('Helvetica').fontSize(size).fillColor(SOFT).text(text, x, y, { lineBreak: false });
}

// Text written upwards in a narrow strip (x, y, w, h), centred: "Shipper Details", "Consignee Details"
function sideTitle(doc, text, x, y, w, h, size = 6) {
  doc.save();
  doc.font('Helvetica').fontSize(size).fillColor(SOFT);
  let t = text;
  while (t.length > 3 && doc.widthOfString(t) > h - 4) t = t.slice(0, -1);
  const tw = doc.widthOfString(t);
  doc.rotate(-90, { origin: [x, y + h] });
  doc.text(t, x + (h - tw) / 2, y + h + (w - size) / 2 - 0.5, { lineBreak: false });
  doc.restore();
}

// Images for one label, sharper when the label is printed larger than its design
async function barcodeImage(value, s, rotate = 'N') {
  return generateBarcodePNG(value, Math.max(2, Math.ceil(2 * s)), rotate);
}
async function qrImage(ctx, trackUrl) {
  const size = s => (s > 1.2 ? 400 : 200);
  const key = `${trackUrl}|${size(ctx.s)}`;
  if (!ctx.qrCache.has(key)) {
    const png = await generateQRPNG(trackUrl, size(ctx.s));
    let img = null;
    if (png) { try { img = ctx.doc.openImage(png); } catch (_) { img = null; } }
    ctx.qrCache.set(key, img);
  }
  return ctx.qrCache.get(key);
}

// The barcode across the top with its value under it
async function topBarcode(ctx, value, x, y, w, barsH) {
  const { doc } = ctx;
  const png = await barcodeImage(value, ctx.s);
  if (png) { try { doc.image(png, x, y, { width: w, height: barsH }); } catch (_) {} }
  boxText(doc, value, x, y + barsH + 1, w, 8, { size: 7.5, minSize: 5, align: 'center' });
}

// The second barcode down the right edge, its value beside it reading downwards
async function sideBarcode(ctx, value, x, y, w, h) {
  const { doc } = ctx;
  if (h < 50) return;
  const textW = 8;
  const png = await barcodeImage(value, ctx.s, 'R');
  // 8 pt clear at each end: room for the scanner (the quiet zone)
  if (png) { try { doc.image(png, x + 2, y + 8, { width: w - textW - 4, height: h - 16 }); } catch (_) {} }
  doc.save();
  doc.font('Helvetica').fontSize(6.5).fillColor(INK);
  let t = value;
  while (t.length > 3 && doc.widthOfString(t) > h - 16) t = t.slice(0, -1);
  const tw = doc.widthOfString(t);
  const ox = x + w - 1;
  doc.rotate(90, { origin: [ox, y] });
  doc.text(t, ox + (h - tw) / 2, y, { lineBreak: false });
  doc.restore();
}

// The logo, or the company's name where there is none
function logoBox(ctx, x, y, w, h) {
  const { doc, logo, tenant, template } = ctx;
  if (template.show_logo && logo) {
    try { doc.image(logo, x, y, { fit: [w, h], align: 'left', valign: 'center' }); return; } catch (_) {}
  }
  boxText(doc, tenant?.name || 'Traseallo', x, y, w, h, { size: 8, minSize: 5.5, bold: true, maxLines: 3 });
}

/**
 * Rows of "Name    value" inside a block. rows: [{ name, value, h, size, minSize, bold, maxLines }]
 * Drawn from (x, y), field names in a column `nameW` wide (no rules between the rows, as on a carrier AWB).
 */
function fieldRows(doc, rows, x, y, w, nameW) {
  let cy = y;
  rows.forEach((r) => {
    doc.font('Helvetica').fontSize(r.nameSize || 6.5).fillColor(SOFT)
      .text(r.name, x + 3, cy + Math.min(3, (r.h - 7) / 2), { lineBreak: false });
    boxText(doc, r.value, x + nameW, cy + 1, w - nameW - 3, r.h - 2, {
      size: r.size, minSize: r.minSize ?? Math.min(r.size, 6), bold: !!r.bold, maxLines: r.maxLines || 1,
      valign: (r.maxLines || 1) > 1 ? 'top' : 'middle',
    });
    cy += r.h;
  });
  return cy - y;
}

// A grid box: its name at the top left, the value under it
function gridCell(doc, x, y, w, h, name, value, { size = 10.5, minSize = 6, bold = true, maxLines = 1, align = 'center' } = {}) {
  fieldName(doc, name, x + 2.5, y + 2);
  boxText(doc, value, x + 3, y + 9, w - 6, h - 10.5, { size, minSize, bold, maxLines, align });
}

// ═══════════════════════════════════════════════════════════════
// STANDARD LAYOUT — the AWB grid (A6, A5, 4x6, sheets). Drawn at (0, 0) on a W×H design sheet (W about 288 to 298).
// ═══════════════════════════════════════════════════════════════
async function drawStandardLabel(ctx) {
  const { doc, template, W, H } = ctx;
  const d = labelData(ctx);
  const M = 8;
  const L = M, R = W - M, CW = R - L;
  const hl = (y, lw = THIN, x1 = L, x2 = R) => doc.moveTo(x1, y).lineTo(x2, y).lineWidth(lw).strokeColor(INK).stroke();
  const vl = (x, y1, y2, lw = THIN) => doc.moveTo(x, y1).lineTo(x, y2).lineWidth(lw).strokeColor(INK).stroke();

  doc.rect(0, 0, W, H).fill(WHITE);
  let y = M;

  // 1. Logo and the scan barcode
  const headH = 42;
  const logoW = 62;
  logoBox(ctx, L, y + 2, logoW - 8, headH - 12);
  if (template.show_barcode && d.scan) await topBarcode(ctx, d.scan, L + logoW, y, CW - logoW - 4, 30);
  y += headH;

  // 2. AWB, large (our order number); 3. Ref # (the shop's number), the whole width
  const top = y;
  const awbH = 24;
  doc.font('Helvetica').fontSize(10).fillColor(INK).text('AWB', L + 4, y + (awbH - 10) / 2 + 1, { lineBreak: false });
  boxText(doc, d.awb, L + 40, y + 2, CW - 44, awbH - 4, { size: 17, minSize: 9, bold: true, align: 'center' });
  y += awbH;
  hl(y, BOLD_RULE);
  const refH = 14;
  const half = CW / 2;
  fieldName(doc, 'Ref #', L + 3, y + 3.8, 6.5);
  boxText(doc, d.ref, L + 27, y + 1.5, CW - 30, refH - 3, { size: 10, minSize: 6, bold: true });
  y += refH;
  hl(y);

  // 4. The grid
  const rowA = 23, rowB = 23, rowC = 25, rowD = 14;
  const q = CW / 4;
  gridCell(doc, L, y, q, rowA, 'Origin', d.origin, { size: 11 });
  gridCell(doc, L + q, y, q, rowA, 'Destination', d.destination, { size: 11 });
  gridCell(doc, L + 2 * q, y, q, rowA, 'Product', d.product, { size: 8.5, minSize: 5.5 });
  gridCell(doc, L + 3 * q, y, q, rowA, 'Services', d.services, { size: 8.5, minSize: 5.5 });
  [1, 2, 3].forEach((i) => vl(L + i * q, y, y + rowA));
  y += rowA; hl(y);

  gridCell(doc, L, y, q, rowB, 'Weight (kg)', d.weight, { size: 10 });
  gridCell(doc, L + q, y, 2 * q, rowB, 'Description of goods', d.description, { size: 7, minSize: 5.5, bold: false, maxLines: 2, align: 'auto' });
  gridCell(doc, L + 3 * q, y, q, rowB, 'Payment', d.payment, { size: 9, minSize: 5.5 });
  vl(L + q, y, y + rowB); vl(L + 3 * q, y, y + rowB);
  y += rowB; hl(y);

  const t3 = CW / 3;
  gridCell(doc, L, y, t3, rowC, 'Zone', d.zone, { size: 8, minSize: 5.5, maxLines: 2, align: 'auto' });
  gridCell(doc, L + t3, y, t3, rowC, 'COD Value', d.cod, { size: 13, minSize: 7 });
  gridCell(doc, L + 2 * t3, y, t3, rowC, 'PCs', d.pcs, { size: 13, minSize: 7 });
  vl(L + t3, y, y + rowC); vl(L + 2 * t3, y, y + rowC);
  y += rowC; hl(y);

  fieldName(doc, 'Account #', L + 3, y + 3.8, 6.5);
  boxText(doc, d.account, L + 40, y + 1.5, half - 43, rowD - 3, { size: 8.5, minSize: 6, bold: true });
  fieldName(doc, 'PickupDate', L + half + 3, y + 3.8, 6.5);
  boxText(doc, d.pickupDate, L + half + 44, y + 1.5, half - 47, rowD - 3, { size: 8.5, minSize: 6, bold: true });
  vl(L + half, y, y + rowD);
  y += rowD; hl(y, BOLD_RULE);

  // 5. Shipper and consignee, a side title on the left and the second barcode on the right
  const bottomH = 36;                    // Remarks + Printed
  const blocksBottom = H - M - bottomH;
  const stripW = 11;
  const codeW = template.show_barcode && d.scan ? 30 : 0;
  const bx = L + stripW;
  const bw = CW - stripW - codeW;
  const nameW = 38;
  const blocksTop = y;

  let shipperH = 0;
  if (template.show_sender) {
    const rows = [
      { name: 'Name', value: d.shipper.name, h: 12, size: 8.5, bold: true },
      { name: 'Address', value: d.shipper.address, h: 20, size: 7, minSize: 5.5, maxLines: 2 },
      { name: 'City', value: d.shipper.city, h: 11, size: 7.5 },
      { name: 'Tel', value: d.shipper.tel, h: 11, size: 7.5 },
    ];
    shipperH = fieldRows(doc, rows, bx, y + 1, bw, nameW) + 2;
    sideTitle(doc, 'Shipper Details', L, y, stripW, shipperH);
    y += shipperH;
    hl(y, THIN, L, R - codeW);
  }

  // The consignee block takes the rest; the address grows into it (up to 4 lines)
  const fixed = 17 + 12 + 12 + 15 + 12 + 4;   // name, area, city, tel1, tel2, padding
  const addrH = Math.max(20, Math.min(blocksBottom - y - fixed, 64));
  const consigneeRows = [
    { name: 'Name', value: d.consignee.name, h: 17, size: 12.5, minSize: 8, bold: true },
    { name: 'Address', value: d.consignee.address, h: addrH, size: 10.5, minSize: 7, bold: true, maxLines: 4 },
    { name: 'Area', value: d.consignee.area, h: 12, size: 9, minSize: 6.5, bold: true },
    { name: 'City', value: d.consignee.city, h: 12, size: 9, minSize: 6.5, bold: true },
    { name: 'Tel1', value: d.consignee.tel1, h: 15, size: 11.5, minSize: 8, bold: true },
    { name: 'Tel2', value: d.consignee.tel2, h: 12, size: 9, minSize: 6.5, bold: true },
  ];
  fieldRows(doc, consigneeRows, bx, y + 2, bw, nameW);
  sideTitle(doc, 'Consignee Details', L, y, stripW, blocksBottom - y);
  vl(L + stripW, blocksTop, blocksBottom);
  if (codeW) {
    vl(R - codeW, blocksTop, blocksBottom);
    await sideBarcode(ctx, d.scan, R - codeW, blocksTop, codeW, blocksBottom - blocksTop);
  }
  y = blocksBottom;
  hl(y, BOLD_RULE);

  // 6. Remarks, the printed time, the tracking QR code
  const qrW = d.trackUrl ? bottomH : 0;
  fieldName(doc, 'Remarks', L + 3, y + 3, 6.5);
  boxText(doc, d.remarks, L + 40, y + 2, CW - 43 - qrW, bottomH - 13, { size: 7, minSize: 5.5, maxLines: 3, valign: 'top' });
  hl(y + bottomH - 11, THIN, L, R - qrW);
  fieldName(doc, 'Printed', L + 3, y + bottomH - 8.5, 6.5);
  doc.font('Helvetica').fontSize(7).fillColor(INK).text(ctx.printedAt, L + 40, y + bottomH - 9, { lineBreak: false });
  if (qrW) {
    vl(R - qrW, y, y + bottomH);
    const qr = await qrImage(ctx, d.trackUrl);
    if (qr) { try { doc.image(qr, R - qrW + 3, y + 3, { width: qrW - 6, height: qrW - 6 }); } catch (_) {} }
  }

  // The frame
  doc.rect(L, top, CW, H - M - top).lineWidth(BOLD_RULE).strokeColor(INK).stroke();
}

// ═══════════════════════════════════════════════════════════════
// SQUARE LAYOUT — 4x4 thermal: the same boxes, fewer of them
// ═══════════════════════════════════════════════════════════════
async function drawCompactLabel(ctx) {
  const { doc, template, W, H } = ctx;
  const d = labelData(ctx);
  const M = 7;
  const L = M, R = W - M, CW = R - L;
  const hl = (y, lw = THIN, x1 = L, x2 = R) => doc.moveTo(x1, y).lineTo(x2, y).lineWidth(lw).strokeColor(INK).stroke();
  const vl = (x, y1, y2, lw = THIN) => doc.moveTo(x, y1).lineTo(x, y2).lineWidth(lw).strokeColor(INK).stroke();

  doc.rect(0, 0, W, H).fill(WHITE);
  let y = M;

  // 1. Logo and the scan barcode
  const headH = 34;
  const logoW = 52;
  logoBox(ctx, L, y + 1, logoW - 8, headH - 8);
  if (template.show_barcode && d.scan) await topBarcode(ctx, d.scan, L + logoW, y, CW - logoW - 4, 24);
  y += headH;

  // 2. AWB and Ref #
  const top = y;
  const awbH = 19;
  doc.font('Helvetica').fontSize(8.5).fillColor(INK).text('AWB', L + 3, y + 6, { lineBreak: false });
  boxText(doc, d.awb, L + 30, y + 1.5, CW - 33, awbH - 3, { size: 14, minSize: 8, bold: true, align: 'center' });
  y += awbH; hl(y, BOLD_RULE);
  const refH = 12;
  fieldName(doc, 'Ref #', L + 3, y + 3.5, 6);
  boxText(doc, d.ref, L + 24, y + 1, CW - 27, refH - 2, { size: 8.5, minSize: 5.5, bold: true });
  y += refH; hl(y);

  // 3. Two rows of boxes
  const rowA = 22;
  const colsA = [['Origin', d.origin, 0.16, 10], ['Destination', d.destination, 0.2, 10], ['Payment', d.payment, 0.18, 8],
    ['COD Value', d.cod, 0.28, 11], ['PCs', d.pcs, 0.18, 11]];
  let cx = L;
  colsA.forEach(([name, value, f, size], i) => {
    const w = CW * f;
    gridCell(doc, cx, y, w, rowA, name, value, { size, minSize: 5.5 });
    if (i) vl(cx, y, y + rowA);
    cx += w;
  });
  y += rowA; hl(y);
  const rowB = 20;
  const colsB = [['Zone', d.zone, 0.34, 7.5], ['Services', d.services, 0.22, 7.5], ['Account #', d.account, 0.18, 8],
    ['PickupDate', d.pickupDate, 0.26, 7.5]];
  cx = L;
  colsB.forEach(([name, value, f, size], i) => {
    const w = CW * f;
    gridCell(doc, cx, y, w, rowB, name, value, { size, minSize: 5, align: i === 0 ? 'auto' : 'center' });
    if (i) vl(cx, y, y + rowB);
    cx += w;
  });
  y += rowB; hl(y, BOLD_RULE);

  // 4. Consignee (most of the room), then the shipper, a side title on the left and the second barcode on the right
  const bottomH = 20;
  const blocksBottom = H - M - bottomH;
  const stripW = 10;
  const codeW = template.show_barcode && d.scan ? 24 : 0;
  const bx = L + stripW;
  const bw = CW - stripW - codeW;
  const nameW = 30;
  const blocksTop = y;
  const shipperH = template.show_sender ? 3 * 9.5 + 2 : 0;
  const consBottom = blocksBottom - shipperH;
  const tel = [d.consignee.tel1, d.consignee.tel2].filter(Boolean).join('  /  ');
  const fixed = 14 + 10 + 10 + 12 + 3;
  const addrH = Math.max(11, Math.min(consBottom - y - fixed, 44));
  fieldRows(doc, [
    { name: 'Name', value: d.consignee.name, h: 14, size: 11, minSize: 7, bold: true, nameSize: 6 },
    { name: 'Address', value: d.consignee.address, h: addrH, size: 9, minSize: 6.5, bold: true, maxLines: 4, nameSize: 6 },
    { name: 'Area', value: d.consignee.area, h: 10, size: 7.5, minSize: 5.5, bold: true, nameSize: 6 },
    { name: 'City', value: d.consignee.city, h: 10, size: 7.5, minSize: 5.5, bold: true, nameSize: 6 },
    { name: 'Tel', value: tel, h: 12, size: 9.5, minSize: 6.5, bold: true, nameSize: 6 },
  ], bx, y + 1.5, bw, nameW);
  sideTitle(doc, 'Consignee', L, y, stripW, consBottom - y, 5.5);
  y = consBottom;
  if (shipperH) {
    hl(y, THIN, L, R - codeW);
    fieldRows(doc, [
      { name: 'Shipper', value: d.shipper.name, h: 9.5, size: 7, minSize: 5, bold: true, nameSize: 5.5 },
      { name: 'Address', value: [d.shipper.address, d.shipper.city && !clean(d.shipper.address).includes(d.shipper.city) ? d.shipper.city : ''].filter(Boolean).join(', '), h: 9.5, size: 6, minSize: 5, nameSize: 5.5 },
      { name: 'Tel', value: d.shipper.tel, h: 9.5, size: 6.5, minSize: 5, nameSize: 5.5 },
    ], bx, y + 1, bw, nameW);
    sideTitle(doc, 'Shipper', L, y, stripW, shipperH, 5.5);
  }
  vl(L + stripW, blocksTop, blocksBottom);
  if (codeW) {
    vl(R - codeW, blocksTop, blocksBottom);
    await sideBarcode(ctx, d.scan, R - codeW, blocksTop, codeW, blocksBottom - blocksTop);
  }
  y = blocksBottom; hl(y, BOLD_RULE);

  // 5. Remarks and the printed time
  fieldName(doc, 'Remarks', L + 3, y + 2.5, 5.5);
  boxText(doc, d.remarks, L + 30, y + 1, CW - 33, 9, { size: 6, minSize: 5 });
  hl(y + 10.5, THIN);
  fieldName(doc, 'Printed', L + 3, y + 12.5, 5.5);
  doc.font('Helvetica').fontSize(6).fillColor(INK).text(ctx.printedAt, L + 30, y + 12.5, { lineBreak: false });

  doc.rect(L, top, CW, H - M - top).lineWidth(BOLD_RULE).strokeColor(INK).stroke();
}
