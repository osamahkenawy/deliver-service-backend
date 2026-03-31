/**
 * ═══════════════════════════════════════════════════════════════
 * MODULE B — Shipping Label & AWB PDF Generator  (v4 – Simple)
 * ═══════════════════════════════════════════════════════════════
 *
 * Clean, minimal A6 shipping label inspired by simple invoice
 * layouts. Flat sections, no heavy fills or oversized text.
 * Uses thin lines and small typography for a compact look.
 */

import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import bwipjs from 'bwip-js';
import https from 'https';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import arabicReshaper from 'arabic-reshaper';
const { convertArabic } = arabicReshaper;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── Arabic font support ───────────────────────────────────────
const AMIRI_REGULAR = path.join(__dirname, '../../assets/fonts/Amiri-Regular.ttf');
const AMIRI_BOLD = path.join(__dirname, '../../assets/fonts/Amiri-Bold.ttf');

function hasArabic(str) {
  if (!str) return false;
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(str);
}

// Reshape Arabic text so glyphs connect properly in PDF
function ar(str) {
  if (!str || typeof str !== 'string') return str || '';
  return hasArabic(str) ? convertArabic(str) : str;
}

// ── helpers ────────────────────────────────────────────────────
function fetchImageBuffer(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    client.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchImageBuffer(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function loadLogo(logoUrl) {
  if (!logoUrl) return null;
  try {
    if (logoUrl.startsWith('http')) {
      const buf = await fetchImageBuffer(logoUrl);
      return buf && buf.length > 100 ? buf : null;
    }
    const localPath = path.resolve(logoUrl.replace(/^\//, ''));
    if (fs.existsSync(localPath)) return fs.readFileSync(localPath);
  } catch (e) { console.error('[ShippingLabel] Logo load failed:', e.message); }
  return null;
}

async function generateBarcodePNG(text) {
  try {
    return await bwipjs.toBuffer({
      bcid: 'code128', text, scale: 2, height: 8,
      includetext: true, textxalign: 'center', textsize: 7,
      paddingwidth: 0, paddingheight: 1,
    });
  } catch (err) { console.error('[ShippingLabel] Barcode error:', err.message); return null; }
}

async function generateQRPNG(data, size = 150) {
  try {
    const dataUrl = await QRCode.toDataURL(data, {
      width: size, margin: 0,
      color: { dark: '#1e293b', light: '#ffffff' },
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
// MAIN — Simple / Invoice-style layout
// ═══════════════════════════════════════════════════════════════
export async function generateShippingLabelPDF(res, { orders, tenant, template: templateOverride }) {
  const template = mergeTemplate(templateOverride);
  const [W, H]   = getLabelSize(template.label_size);
  const M         = 14;            // outer margin
  const CW        = W - 2 * M;     // content width
  const RIGHT     = W - M;
  const pageCount = orders.length;

  const doc = new PDFDocument({ margin: 0, size: [W, H] });
  res.setHeader('Content-Type', 'application/pdf');
  const filename = pageCount === 1
    ? `label-${orders[0].order_number || orders[0].id}.pdf`
    : `labels-batch-${pageCount}.pdf`;
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  doc.pipe(res);

  // Register Arabic-capable fonts (Amiri supports Arabic + Latin)
  if (fs.existsSync(AMIRI_REGULAR)) doc.registerFont('Amiri', AMIRI_REGULAR);
  if (fs.existsSync(AMIRI_BOLD)) doc.registerFont('Amiri-Bold', AMIRI_BOLD);

  // Pre-load tenant logo (try logo_url, then logo_url_white as fallback)
  let logoBuffer = null;
  if (template.show_logo) {
    logoBuffer = await loadLogo(tenant?.logo_url);
    if (!logoBuffer && tenant?.logo_url_white) {
      logoBuffer = await loadLogo(tenant.logo_url_white);
    }
  }

  // ── Palette — monochrome / minimal ────────────────────────
  const INK       = '#111827';
  const GRAY      = '#6b7280';
  const LIGHT     = '#9ca3af';
  const LINE      = '#d1d5db';
  const WHITE     = '#ffffff';
  const COD_COLOR = template.cod_badge_color || '#dc2626';

  const baseUrl     = process.env.BACKEND_URL || process.env.BASE_URL || (process.env.NODE_ENV === 'production' ? 'https://delivery.traseallo.com' : `http://localhost:${process.env.PORT || 4001}`);
  const frontendUrl = process.env.FRONTEND_URL || baseUrl.replace(':4001', ':5173');

  // ── Helpers ─────────────────────────────────────────────────
  const hline = (y) => { doc.moveTo(M, y).lineTo(RIGHT, y).strokeColor(LINE).lineWidth(0.5).stroke(); };

  for (let idx = 0; idx < orders.length; idx++) {
    const order = orders[idx];
    if (idx > 0) doc.addPage({ margin: 0, size: [W, H] });

    doc.rect(0, 0, W, H).fill(WHITE);

    // Detect Arabic text → use Amiri font instead of Helvetica
    const _txt = [order.sender_name, order.sender_address, order.recipient_name,
      order.recipient_address, order.recipient_area, order.recipient_emirate,
      order.zone_name, order.special_instructions, tenant?.name].filter(Boolean).join('');
    const FR = hasArabic(_txt) ? 'Amiri' : 'Helvetica';
    const FB = hasArabic(_txt) ? 'Amiri-Bold' : 'Helvetica-Bold';

    let y = M;

    // ─────────────────────────────────────────────────────────
    // 1. HEADER — logo left, order number right
    // ─────────────────────────────────────────────────────────
    let headerTextX = M;
    if (logoBuffer) {
      try { doc.image(logoBuffer, M, y, { height: 14 }); } catch (_) {}
      headerTextX = M + 36;
    }
    doc.fillColor(INK).fontSize(7).font(FB)
       .text(ar(tenant?.name || 'Traseallo'), headerTextX, y + 2);

    // Order number + date on right
    const createdDate = order.created_at
      ? new Date(order.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
      : '';
    doc.fillColor(INK).fontSize(5.5).font(FB)
       .text(order.order_number || '', RIGHT - 80, y, { width: 80, align: 'right' });
    if (createdDate) {
      doc.fillColor(GRAY).fontSize(5).font(FR)
         .text(createdDate, RIGHT - 80, y + 8, { width: 80, align: 'right' });
    }

    y += 20;
    hline(y);
    y += 6;

    // ─────────────────────────────────────────────────────────
    // 2. BARCODE — centered, compact
    // ─────────────────────────────────────────────────────────
    const barcodeValue = order._package_barcode || order.tracking_token;
    if (template.show_barcode && barcodeValue) {
      const barcodePng = await generateBarcodePNG(barcodeValue);
      if (barcodePng) {
        const bW = CW * 0.65;
        const bX = M + (CW - bW) / 2;
        try { doc.image(barcodePng, bX, y, { width: bW, height: 26 }); } catch (_) {}
      }
      y += 30;
      hline(y);
      y += 5;
    }

    // ─────────────────────────────────────────────────────────
    // 3. ORDER META — single row: type badge + AWB + pkg count
    // ─────────────────────────────────────────────────────────
    const metaParts = [];
    if (order.order_type) metaParts.push((order.order_type || '').replace(/_/g, ' ').toUpperCase());
    if (template.show_awb && order.awb_number) metaParts.push(order.awb_number);
    if (order._package_sequence && order._total_packages) {
      metaParts.push(`PKG ${order._package_sequence}/${order._total_packages}`);
    }
    if (metaParts.length > 0) {
      doc.fillColor(GRAY).fontSize(5).font(FR)
         .text(metaParts.join('   ·   '), M, y, { width: CW, align: 'left' });
      y += 10;
    }

    // ─────────────────────────────────────────────────────────
    // 4. FROM — simple two-line
    // ─────────────────────────────────────────────────────────
    if (template.show_sender) {
      doc.fillColor(GRAY).fontSize(5).font(FB)
         .text('FROM', M, y);
      y += 8;
      const senderName = order.sender_name || tenant?.name || '—';
      const senderPhone = order.sender_phone ? `  ·  ${order.sender_phone}` : '';
      doc.fillColor(INK).fontSize(6).font(FB)
         .text(ar(senderName) + senderPhone, M, y, { width: CW });
      y += 8;
      if (order.sender_address) {
        doc.fillColor(GRAY).fontSize(5.5).font(FR)
           .text(ar(order.sender_address), M, y, { width: CW });
        y += 8;
      }
      y += 2;
      hline(y);
      y += 5;
    }

    // ─────────────────────────────────────────────────────────
    // 5. TO — clean section, no heavy box
    // ─────────────────────────────────────────────────────────
    if (template.show_recipient) {
      doc.fillColor(GRAY).fontSize(5).font(FB)
         .text('DELIVER TO', M, y);
      y += 8;

      // Recipient name
      const recipientName = order.recipient_name || '—';
      const recipientNameShaped = ar(recipientName);
      doc.fillColor(INK).fontSize(8.5).font(FB)
         .text(recipientNameShaped, M, y, { width: CW });
      y += doc.heightOfString(recipientNameShaped, { width: CW, fontSize: 8.5 }) + 2;

      // Phone
      if (order.recipient_phone) {
        doc.fillColor(INK).fontSize(7).font(FR)
           .text(order.recipient_phone, M, y, { width: CW });
        y += 10;
      }

      // Address
      if (order.recipient_address) {
        const addrShaped = ar(order.recipient_address);
        doc.fillColor(GRAY).fontSize(6).font(FR)
           .text(addrShaped, M, y, { width: CW, lineGap: 1 });
        y += doc.heightOfString(addrShaped, { width: CW, fontSize: 6 }) + 2;
      }

      // Area / Emirate
      const areaEmirate = [order.recipient_area, order.recipient_emirate].filter(Boolean).join(', ');
      if (areaEmirate) {
        doc.fillColor(INK).fontSize(6).font(FB)
           .text(ar(areaEmirate), M, y, { width: CW });
        y += 8;
      }

      // Zone
      if (order.zone_name) {
        doc.fillColor(LIGHT).fontSize(5).font(FR)
           .text(`Zone: ${ar(order.zone_name)}`, M, y, { width: CW });
        y += 8;
      }

      y += 2;
      hline(y);
      y += 5;
    }

    // ─────────────────────────────────────────────────────────
    // 6. DETAILS — weight / dims inline text
    // ─────────────────────────────────────────────────────────
    if (template.show_order_info) {
      const details = [];
      if (order.weight_kg) details.push(`${parseFloat(order.weight_kg).toFixed(1)} kg`);
      if (order.dimensions) details.push(order.dimensions);
      if (order.item_count) details.push(`${order.item_count} pcs`);
      if (details.length > 0) {
        doc.fillColor(GRAY).fontSize(5.5).font(FR)
           .text(details.join('   ·   '), M, y, { width: CW });
        y += 10;
      }
    }

    // ─────────────────────────────────────────────────────────
    // 7. COD / PAYMENT — simple line
    // ─────────────────────────────────────────────────────────
    if (template.show_cod_badge && order.payment_method === 'cod' && parseFloat(order.cod_amount) > 0) {
      const codAmount = `${order.currency || 'AED'} ${parseFloat(order.cod_amount).toFixed(2)}`;

      doc.fillColor(GRAY).fontSize(5).font(FR)
         .text('COLLECT ON DELIVERY', M, y);
      y += 7;

      doc.fillColor(COD_COLOR).fontSize(9).font(FB)
         .text(`COD  ${codAmount}`, M, y, { width: CW });
      y += 13;
      hline(y);
      y += 6;
    } else if (order.payment_method && order.payment_method !== 'cod') {
      const pmText = (order.payment_method || '').toUpperCase();
      doc.fillColor(INK).fontSize(5.5).font(FB)
         .text(`PREPAID — ${pmText}`, M, y, { width: CW });
      y += 10;
      hline(y);
      y += 6;
    }

    // ─────────────────────────────────────────────────────────
    // 8. SPECIAL INSTRUCTIONS — plain text
    // ─────────────────────────────────────────────────────────
    if (template.show_instructions && order.special_instructions) {
      const instrText = order.special_instructions.length > 140
        ? order.special_instructions.substring(0, 137) + '...'
        : order.special_instructions;
      doc.fillColor(GRAY).fontSize(5).font(FB)
         .text('NOTE:', M, y, { continued: true })
         .font(FR)
         .text(` ${ar(instrText)}`, { width: CW });
      y += 10;
    }

    // ─────────────────────────────────────────────────────────
    // 9. QR CODE — bottom-right, small
    // ─────────────────────────────────────────────────────────
    if (template.show_qr && order.tracking_token) {
      const qrSize = 30;
      const qrX = RIGHT - qrSize;
      const qrY = H - M - qrSize - 12;

      const trackUrl = `${frontendUrl}/track/${order.tracking_token}`;
      const qrPng = await generateQRPNG(trackUrl, 200);
      if (qrPng) {
        try { doc.image(qrPng, qrX, qrY, { width: qrSize, height: qrSize }); } catch (_) {}
      }
      doc.fillColor(LIGHT).fontSize(4).font(FR)
         .text('TRACK', qrX, qrY + qrSize + 1, { width: qrSize, align: 'center' });
    }

    // ─────────────────────────────────────────────────────────
    // 10. FOOTER — minimal line
    // ─────────────────────────────────────────────────────────
    const footerY = H - M - 8;
    hline(footerY);
    const ftY = footerY + 3;

    doc.fillColor(GRAY).fontSize(4.5).font(FR)
       .text(order.order_number || '', M, ftY);

    const footerDate = order.created_at
      ? new Date(order.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : '';
    doc.fillColor(GRAY).fontSize(4.5).font(FR)
       .text(footerDate, W / 2 - 25, ftY, { width: 50, align: 'center' });

    if (pageCount > 1) {
      doc.fillColor(INK).fontSize(5).font(FB)
         .text(`${idx + 1} / ${pageCount}`, RIGHT - 30, ftY, { width: 30, align: 'right' });
    }
  }

  doc.end();
}
