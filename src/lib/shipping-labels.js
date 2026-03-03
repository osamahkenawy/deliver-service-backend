/**
 * ═══════════════════════════════════════════════════════════════
 * MODULE B — Shipping Label & AWB PDF Generator
 * ═══════════════════════════════════════════════════════════════
 *
 * Generates professional A6 (4×6 inch) shipping labels with:
 *   • Tenant logo + company name
 *   • CODE128 barcode of tracking token
 *   • QR code linking to public tracking page
 *   • Sender & recipient blocks
 *   • Order info (number, type, weight, dimensions)
 *   • COD badge (highlighted)
 *   • Special instructions
 *   • AWB number + date + page numbering
 */

import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import bwipjs from 'bwip-js';
import https from 'https';
import http from 'http';
import fs from 'fs';
import path from 'path';

// ── Fetch remote image buffer ──────────────────────────────────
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

// ── Load logo buffer (URL or local path) ───────────────────────
async function loadLogo(logoUrl) {
  if (!logoUrl) return null;
  try {
    if (logoUrl.startsWith('http')) {
      const buf = await fetchImageBuffer(logoUrl);
      return buf && buf.length > 100 ? buf : null;
    }
    const localPath = path.resolve(logoUrl.replace(/^\//, ''));
    if (fs.existsSync(localPath)) {
      return fs.readFileSync(localPath);
    }
  } catch (e) {
    console.error('[ShippingLabel] Logo load failed:', e.message);
  }
  return null;
}

// ── Generate CODE128 barcode as PNG buffer ─────────────────────
async function generateBarcodePNG(text, opts = {}) {
  const width = opts.width || 4;
  const height = opts.height || 50;
  try {
    const png = await bwipjs.toBuffer({
      bcid: 'code128',
      text: text,
      scale: 3,
      height: height / 3,
      includetext: true,
      textxalign: 'center',
      textsize: 10,
      paddingwidth: 2,
      paddingheight: 2,
    });
    return png;
  } catch (err) {
    console.error('[ShippingLabel] Barcode generation failed:', err.message);
    return null;
  }
}

// ── Generate QR code as PNG buffer ─────────────────────────────
async function generateQRPNG(data, size = 120) {
  try {
    const dataUrl = await QRCode.toDataURL(data, {
      width: size,
      margin: 1,
      color: { dark: '#111827', light: '#ffffff' },
    });
    return Buffer.from(dataUrl.split(',')[1], 'base64');
  } catch (err) {
    console.error('[ShippingLabel] QR generation failed:', err.message);
    return null;
  }
}

// ── Default label template ─────────────────────────────────────
const DEFAULT_TEMPLATE = {
  label_size: 'A6',          // A6 = 4.13×5.83 in (297.64×419.53 pt) OR '4x6' = 288×432 pt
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
  accent_color: '#f97316',
  logo_position: 'left',      // 'left' | 'center'
};

// ── Merge user template with defaults ──────────────────────────
function mergeTemplate(userTemplate) {
  if (!userTemplate) return { ...DEFAULT_TEMPLATE };
  return { ...DEFAULT_TEMPLATE, ...userTemplate };
}

// ── Page dimensions by label size ──────────────────────────────
function getLabelSize(sizeKey) {
  const sizes = {
    'A6':  [297.64, 419.53],
    'A5':  [419.53, 595.28],
    '4x6': [288, 432],
  };
  return sizes[sizeKey] || sizes['A6'];
}

// ═══════════════════════════════════════════════════════════════
// MAIN: Generate shipping label PDF for one or more orders
// ═══════════════════════════════════════════════════════════════
export async function generateShippingLabelPDF(res, { orders, tenant, template: templateOverride }) {
  const template = mergeTemplate(templateOverride);
  const [W, H] = getLabelSize(template.label_size);
  const M = 16; // margin
  const RIGHT = W - M;
  const pageCount = orders.length;

  const doc = new PDFDocument({ margin: 0, size: [W, H] });
  res.setHeader('Content-Type', 'application/pdf');
  const filename = pageCount === 1
    ? `label-${orders[0].order_number || orders[0].id}.pdf`
    : `labels-batch-${pageCount}.pdf`;
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  doc.pipe(res);

  // Pre-load logo once
  let logoBuffer = null;
  if (template.show_logo) {
    logoBuffer = await loadLogo(tenant?.logo_url);
  }

  // Color palette
  const PRIMARY    = '#111827';
  const ACCENT     = template.accent_color || '#f97316';
  const GRAY_TEXT  = '#6b7280';
  const GRAY_LINE  = '#d1d5db';
  const WHITE      = '#ffffff';
  const COD_COLOR  = template.cod_badge_color || '#dc2626';

  const baseUrl = process.env.BACKEND_URL || process.env.BASE_URL
    || (process.env.NODE_ENV === 'production' ? 'https://delivery.trasealla.com' : `http://localhost:${process.env.PORT || 4001}`);
  const frontendUrl = process.env.FRONTEND_URL || baseUrl.replace(':4001', ':5173');

  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];
    if (i > 0) doc.addPage({ margin: 0, size: [W, H] });

    let y = M;

    // ═════════════════════════════════════════════════════════
    // HEADER: Logo + Tenant Name
    // ═════════════════════════════════════════════════════════
    if (logoBuffer) {
      try {
        doc.image(logoBuffer, M, y, { width: 60, height: 25 });
      } catch (_) {}
    }

    doc.fillColor(PRIMARY).fontSize(11).font('Helvetica-Bold')
       .text(tenant?.name || 'Trasealla', logoBuffer ? M + 65 : M, y + 4, { width: RIGHT - M - 80 });

    // Tenant phone/email small
    if (tenant?.phone || tenant?.email) {
      doc.fillColor(GRAY_TEXT).fontSize(6).font('Helvetica')
         .text([tenant.phone, tenant.email].filter(Boolean).join(' • '), logoBuffer ? M + 65 : M, y + 17, { width: RIGHT - M - 80 });
    }

    y += 30;
    doc.moveTo(M, y).lineTo(RIGHT, y).strokeColor(GRAY_LINE).lineWidth(0.5).stroke();
    y += 6;

    // ═════════════════════════════════════════════════════════
    // BARCODE (CODE128)
    // ═════════════════════════════════════════════════════════
    if (template.show_barcode && order.tracking_token) {
      const barcodePng = await generateBarcodePNG(order.tracking_token);
      if (barcodePng) {
        const barcodeWidth = Math.min(RIGHT - M, 230);
        const barcodeX = M + (RIGHT - M - barcodeWidth) / 2;
        try {
          doc.image(barcodePng, barcodeX, y, { width: barcodeWidth, height: 48 });
        } catch (_) { }
      }
      y += 52;
    }

    // ═════════════════════════════════════════════════════════
    // ORDER NUMBER + QR (side by side)
    // ═════════════════════════════════════════════════════════
    const orderInfoX = M;
    const qrSize = 65;
    const qrX = RIGHT - qrSize;

    // Order number
    doc.fillColor(PRIMARY).fontSize(10).font('Helvetica-Bold')
       .text(order.order_number || '', orderInfoX, y);
    if (order.awb_number) {
      doc.fillColor(ACCENT).fontSize(7).font('Helvetica-Bold')
         .text(`AWB: ${order.awb_number}`, orderInfoX, y + 13);
    }

    // Order type badge
    const typeBadgeY = y + (order.awb_number ? 24 : 13);
    if (template.show_order_info && order.order_type) {
      const typeText = (order.order_type || 'standard').replace(/_/g, ' ').toUpperCase();
      doc.roundedRect(orderInfoX, typeBadgeY, 70, 14, 3).fill(ACCENT);
      doc.fillColor(WHITE).fontSize(7).font('Helvetica-Bold')
         .text(typeText, orderInfoX + 3, typeBadgeY + 3, { width: 64, align: 'center' });
    }

    // QR Code (right side)
    if (template.show_qr && order.tracking_token) {
      const trackUrl = `${frontendUrl}/track/${order.tracking_token}`;
      const qrPng = await generateQRPNG(trackUrl, 200);
      if (qrPng) {
        try {
          doc.image(qrPng, qrX, y, { width: qrSize, height: qrSize });
        } catch (_) {}
      }
      doc.fillColor(GRAY_TEXT).fontSize(5).font('Helvetica')
         .text('Scan to track', qrX, y + qrSize + 1, { width: qrSize, align: 'center' });
    }

    y += qrSize + 10;
    doc.moveTo(M, y).lineTo(RIGHT, y).strokeColor(GRAY_LINE).lineWidth(0.5).stroke();
    y += 6;

    // ═════════════════════════════════════════════════════════
    // SENDER BLOCK (FROM)
    // ═════════════════════════════════════════════════════════
    if (template.show_sender) {
      doc.fillColor(ACCENT).fontSize(7).font('Helvetica-Bold').text('FROM:', M, y);
      y += 10;
      doc.fillColor(PRIMARY).fontSize(8).font('Helvetica-Bold')
         .text(order.sender_name || tenant?.name || '—', M, y, { width: RIGHT - M });
      y += 11;
      if (order.sender_phone) {
        doc.fillColor(GRAY_TEXT).fontSize(7).font('Helvetica')
           .text(order.sender_phone, M, y);
        y += 9;
      }
      if (order.sender_address) {
        doc.fillColor(GRAY_TEXT).fontSize(6.5).font('Helvetica')
           .text(order.sender_address, M, y, { width: RIGHT - M, lineGap: 1 });
        y += 14;
      }
      y += 2;
      doc.moveTo(M, y).lineTo(RIGHT, y).strokeColor(GRAY_LINE).lineWidth(0.5).dash(2, { space: 2 }).stroke();
      doc.undash();
      y += 6;
    }

    // ═════════════════════════════════════════════════════════
    // RECIPIENT BLOCK (TO) — larger, prominent
    // ═════════════════════════════════════════════════════════
    if (template.show_recipient) {
      doc.fillColor(ACCENT).fontSize(7).font('Helvetica-Bold').text('TO:', M, y);
      y += 10;
      doc.fillColor(PRIMARY).fontSize(10).font('Helvetica-Bold')
         .text(order.recipient_name || '—', M, y, { width: RIGHT - M });
      y += 14;
      if (order.recipient_phone) {
        doc.fillColor(PRIMARY).fontSize(8).font('Helvetica')
           .text(order.recipient_phone, M, y);
        y += 11;
      }
      if (order.recipient_address) {
        doc.fillColor(PRIMARY).fontSize(7).font('Helvetica')
           .text(order.recipient_address, M, y, { width: RIGHT - M, lineGap: 1 });
        y += 14;
      }
      const areaEmirate = [order.recipient_area, order.recipient_emirate].filter(Boolean).join(', ');
      if (areaEmirate) {
        doc.fillColor(GRAY_TEXT).fontSize(7).font('Helvetica-Bold')
           .text(areaEmirate, M, y);
        y += 10;
      }
      if (order.zone_name) {
        doc.fillColor(ACCENT).fontSize(6.5).font('Helvetica-Bold')
           .text(`Zone: ${order.zone_name}`, M, y);
        y += 10;
      }
      y += 2;
      doc.moveTo(M, y).lineTo(RIGHT, y).strokeColor(GRAY_LINE).lineWidth(0.5).stroke();
      y += 6;
    }

    // ═════════════════════════════════════════════════════════
    // ORDER DETAILS ROW: Weight | Dimensions | Pieces
    // ═════════════════════════════════════════════════════════
    if (template.show_order_info) {
      const details = [];
      if (order.weight_kg) details.push(`${parseFloat(order.weight_kg).toFixed(1)} kg`);
      if (order.dimensions) details.push(order.dimensions);
      if (order.item_count) details.push(`${order.item_count} pcs`);

      if (details.length > 0) {
        doc.fillColor(GRAY_TEXT).fontSize(7).font('Helvetica')
           .text(details.join('  •  '), M, y, { width: RIGHT - M });
        y += 11;
      }
    }

    // ═════════════════════════════════════════════════════════
    // COD BADGE (prominent red/orange block if COD)
    // ═════════════════════════════════════════════════════════
    if (template.show_cod_badge && order.payment_method === 'cod' && parseFloat(order.cod_amount) > 0) {
      const codText = `COD: ${order.currency || 'AED'} ${parseFloat(order.cod_amount).toFixed(2)}`;
      const codW = RIGHT - M;
      doc.roundedRect(M, y, codW, 22, 4).fill(COD_COLOR);
      doc.fillColor(WHITE).fontSize(11).font('Helvetica-Bold')
         .text(codText, M, y + 5, { width: codW, align: 'center' });
      y += 28;
    } else if (order.payment_method && order.payment_method !== 'cod') {
      doc.fillColor(GRAY_TEXT).fontSize(7).font('Helvetica')
         .text(`Payment: ${order.payment_method.toUpperCase()}`, M, y);
      y += 12;
    }

    // ═════════════════════════════════════════════════════════
    // SPECIAL INSTRUCTIONS
    // ═════════════════════════════════════════════════════════
    if (template.show_instructions && order.special_instructions) {
      const instrText = order.special_instructions.length > 100
        ? order.special_instructions.substring(0, 97) + '...'
        : order.special_instructions;
      doc.roundedRect(M, y, RIGHT - M, 18, 3).fill('#fef3c7');
      doc.fillColor('#92400e').fontSize(6.5).font('Helvetica-Bold')
         .text('⚠ ' + instrText, M + 4, y + 4, { width: RIGHT - M - 8 });
      y += 22;
    }

    // ═════════════════════════════════════════════════════════
    // FOOTER: AWB + Date + Page X of Y
    // ═════════════════════════════════════════════════════════
    const footerY = H - M - 16;
    doc.moveTo(M, footerY - 4).lineTo(RIGHT, footerY - 4).strokeColor(GRAY_LINE).lineWidth(0.5).stroke();

    const createdDate = order.created_at
      ? new Date(order.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : new Date().toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });

    doc.fillColor(GRAY_TEXT).fontSize(6).font('Helvetica');
    if (template.show_awb && order.awb_number) {
      doc.text(order.awb_number, M, footerY);
    }
    doc.text(createdDate, M + 80, footerY);
    if (pageCount > 1) {
      doc.text(`Page ${i + 1} of ${pageCount}`, RIGHT - 60, footerY, { width: 60, align: 'right' });
    }
  }

  doc.end();
}
