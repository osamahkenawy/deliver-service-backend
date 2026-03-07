/**
 * ═══════════════════════════════════════════════════════════════
 * MODULE B — Shipping Label & AWB PDF Generator  (v2 – Pro UI)
 * ═══════════════════════════════════════════════════════════════
 *
 * Generates professional A6 shipping labels with:
 *   • Branded header band with logo + tenant name
 *   • Full-width CODE128 barcode
 *   • Split-column order info + QR code
 *   • Card-style FROM / TO address blocks
 *   • Bold COD collection banner
 *   • Order details pill row (weight / dims / pieces)
 *   • Special-instructions callout box
 *   • Branded footer strip with AWB + date + pagination
 */

import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import bwipjs from 'bwip-js';
import https from 'https';
import http from 'http';
import fs from 'fs';
import path from 'path';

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
      bcid: 'code128', text, scale: 3, height: 14,
      includetext: true, textxalign: 'center', textsize: 9,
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

// ── Hex colour helpers ─────────────────────────────────────────
function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.substring(0, 2), 16), parseInt(h.substring(2, 4), 16), parseInt(h.substring(4, 6), 16)];
}
function lighten(hex, pct = 0.92) {
  const [r, g, b] = hexToRgb(hex);
  const l = (c) => Math.round(c + (255 - c) * pct);
  return `#${[l(r), l(g), l(b)].map(c => c.toString(16).padStart(2, '0')).join('')}`;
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
  accent_color: '#f97316',
  logo_position: 'left',
};

function mergeTemplate(t) { return t ? { ...DEFAULT_TEMPLATE, ...t } : { ...DEFAULT_TEMPLATE }; }

function getLabelSize(k) {
  return ({ 'A6': [297.64, 419.53], 'A5': [419.53, 595.28], '4x6': [288, 432] })[k] || [297.64, 419.53];
}

// ── rounded-rect with optional stroke ──────────────────────────
function drawCard(doc, x, y, w, h, r, { fill, stroke, lineWidth = 0.5 } = {}) {
  if (fill) { doc.roundedRect(x, y, w, h, r).fill(fill); }
  if (stroke) { doc.roundedRect(x, y, w, h, r).strokeColor(stroke).lineWidth(lineWidth).stroke(); }
}

// ═══════════════════════════════════════════════════════════════
// MAIN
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

  // Pre-load logo once
  let logoBuffer = null;
  if (template.show_logo) logoBuffer = await loadLogo(tenant?.logo_url);

  // ── Colour palette ────────────────────────────────────────
  const ACCENT    = template.accent_color || '#f97316';
  const COD_COLOR = template.cod_badge_color || '#dc2626';
  const INK       = '#1e293b';   // near-black text
  const GRAY      = '#64748b';   // secondary text
  const LIGHT_BG  = '#f8fafc';   // subtle card fill
  const LINE      = '#e2e8f0';   // separator colour
  const WHITE     = '#ffffff';
  const ACCENT_BG = lighten(ACCENT, 0.90);   // very light accent

  const baseUrl     = process.env.BACKEND_URL || process.env.BASE_URL || (process.env.NODE_ENV === 'production' ? 'https://delivery.traseallo.com' : `http://localhost:${process.env.PORT || 4001}`);
  const frontendUrl = process.env.FRONTEND_URL || baseUrl.replace(':4001', ':5173');

  for (let idx = 0; idx < orders.length; idx++) {
    const order = orders[idx];
    if (idx > 0) doc.addPage({ margin: 0, size: [W, H] });

    let y = 0;

    // ═════════════════════════════════════════════════════════
    // 1. BRANDED HEADER BAND  (light bg + dark text)
    // ═════════════════════════════════════════════════════════
    const headerH = 38;
    doc.rect(0, 0, W, headerH).fill(LIGHT_BG);

    // Accent strip at bottom of header
    doc.rect(0, headerH - 2.5, W, 2.5).fill(ACCENT);

    const logoW = 44; const logoH = 18;
    let textStartX = M;

    if (logoBuffer) {
      const logoX = template.logo_position === 'center' ? (W - logoW) / 2
                   : template.logo_position === 'right' ? RIGHT - logoW
                   : M;
      try { doc.image(logoBuffer, logoX, 7, { width: logoW, height: logoH }); } catch (_) {}
      if (template.logo_position !== 'center') textStartX = logoX + logoW + 6;
    }

    if (template.logo_position !== 'center') {
      doc.fillColor(INK).fontSize(10).font('Helvetica-Bold')
         .text(tenant?.name || 'Traseallo', textStartX, 8, { width: RIGHT - textStartX - 4 });
      const contactParts = [tenant?.phone, tenant?.email].filter(Boolean).join('  ·  ');
      if (contactParts) {
        doc.fillColor(GRAY).fontSize(5.5).font('Helvetica')
           .text(contactParts, textStartX, 20, { width: RIGHT - textStartX - 4 });
      }
    } else {
      // logo centred → put name + contact below logo row
      doc.fillColor(INK).fontSize(9).font('Helvetica-Bold')
         .text(tenant?.name || 'Traseallo', M, 26, { width: CW, align: 'center' });
    }

    y = headerH + 6;

    // ═════════════════════════════════════════════════════════
    // 2. BARCODE (full-width card)
    // ═════════════════════════════════════════════════════════
    if (template.show_barcode && order.tracking_token) {
      const barcodeCardH = 50;
      drawCard(doc, M, y, CW, barcodeCardH, 4, { fill: WHITE, stroke: LINE });

      const barcodePng = await generateBarcodePNG(order.tracking_token);
      if (barcodePng) {
        const bW = Math.min(CW - 16, 240);
        const bX = M + (CW - bW) / 2;
        try { doc.image(barcodePng, bX, y + 4, { width: bW, height: barcodeCardH - 8 }); } catch (_) {}
      }
      y += barcodeCardH + 5;
    }

    // ═════════════════════════════════════════════════════════
    // 3. ORDER INFO ROW  (left: order# + AWB + badge)  (right: QR)
    // ═════════════════════════════════════════════════════════
    const qrBlockW = template.show_qr ? 62 : 0;
    const infoW    = CW - qrBlockW - (qrBlockW ? 6 : 0);
    const infoX    = M;
    const qrX      = RIGHT - qrBlockW;

    const rowStartY = y;

    // Order number – big and bold
    doc.fillColor(INK).fontSize(11).font('Helvetica-Bold')
       .text(order.order_number || '—', infoX, y, { width: infoW });
    y += 14;

    // AWB chip
    if (template.show_awb && order.awb_number) {
      const awbText = order.awb_number;
      const awbW = doc.font('Helvetica-Bold').fontSize(6.5).widthOfString(awbText) + 12;
      drawCard(doc, infoX, y, awbW, 13, 3, { fill: ACCENT_BG, stroke: ACCENT, lineWidth: 0.4 });
      doc.fillColor(ACCENT).fontSize(6.5).font('Helvetica-Bold')
         .text(awbText, infoX + 6, y + 3);
      y += 16;
    }

    // Order-type badge
    if (template.show_order_info && order.order_type) {
      const typeText = (order.order_type || 'standard').replace(/_/g, ' ').toUpperCase();
      const tW = doc.font('Helvetica-Bold').fontSize(6).widthOfString(typeText) + 14;
      doc.roundedRect(infoX, y, tW, 13, 3).fill(ACCENT);
      doc.fillColor(WHITE).fontSize(6).font('Helvetica-Bold')
         .text(typeText, infoX + 7, y + 3);
      y += 16;
    }

    // QR Code with border card
    if (template.show_qr && order.tracking_token) {
      const qrCardSize = qrBlockW;
      drawCard(doc, qrX, rowStartY, qrCardSize, qrCardSize, 4, { fill: WHITE, stroke: LINE });
      const trackUrl = `${frontendUrl}/track/${order.tracking_token}`;
      const qrPng = await generateQRPNG(trackUrl, 300);
      if (qrPng) {
        try { doc.image(qrPng, qrX + 4, rowStartY + 4, { width: qrCardSize - 8, height: qrCardSize - 8 }); } catch (_) {}
      }
      // small caption
      doc.fillColor(GRAY).fontSize(4.5).font('Helvetica')
         .text('SCAN TO TRACK', qrX, rowStartY + qrCardSize + 1, { width: qrCardSize, align: 'center' });
    }

    y = Math.max(y, rowStartY + qrBlockW + 8) + 2;

    // ═════════════════════════════════════════════════════════
    // 4. FROM (sender) — card style
    // ═════════════════════════════════════════════════════════
    if (template.show_sender) {
      const senderLines = [];
      senderLines.push(order.sender_name || tenant?.name || '—');
      if (order.sender_phone) senderLines.push(order.sender_phone);
      if (order.sender_address) senderLines.push(order.sender_address);
      const sLineCount = senderLines.length;

      const cardH = 12 + sLineCount * 10 + 4;
      drawCard(doc, M, y, CW, cardH, 4, { fill: LIGHT_BG, stroke: LINE });

      // "FROM" label chip
      const chipW = 36; const chipH = 12;
      doc.roundedRect(M + 5, y + 4, chipW, chipH, 2).fill(ACCENT);
      doc.fillColor(WHITE).fontSize(5.5).font('Helvetica-Bold')
         .text('FROM', M + 5 + 2, y + 7, { width: chipW - 4, align: 'center' });

      let sy = y + 4;
      // Name (bold, next to chip)
      doc.fillColor(INK).fontSize(7.5).font('Helvetica-Bold')
         .text(senderLines[0], M + 5 + chipW + 4, sy + 2, { width: CW - chipW - 18 });
      sy += 13;
      // Phone + address
      for (let li = 1; li < senderLines.length; li++) {
        doc.fillColor(GRAY).fontSize(6.5).font('Helvetica')
           .text(senderLines[li], M + 8, sy, { width: CW - 16 });
        sy += 10;
      }
      y += cardH + 4;
    }

    // ── Dashed cut line ──────────────────────────────────────
    doc.save();
    doc.moveTo(M + 4, y).lineTo(RIGHT - 4, y)
       .strokeColor(LINE).lineWidth(0.6).dash(3, { space: 2 }).stroke();
    doc.restore();
    doc.undash();
    y += 5;

    // ═════════════════════════════════════════════════════════
    // 5. TO (recipient) — prominent card
    // ═════════════════════════════════════════════════════════
    if (template.show_recipient) {
      const rLines = [];
      rLines.push(order.recipient_name || '—');
      if (order.recipient_phone) rLines.push(order.recipient_phone);
      if (order.recipient_address) rLines.push(order.recipient_address);
      const areaEmirate = [order.recipient_area, order.recipient_emirate].filter(Boolean).join(', ');
      if (areaEmirate) rLines.push(areaEmirate);

      const cardH = 14 + rLines.length * 11 + (order.zone_name ? 14 : 0) + 4;
      drawCard(doc, M, y, CW, cardH, 4, { fill: WHITE, stroke: ACCENT, lineWidth: 0.7 });

      // "TO" label chip
      const chipW = 24; const chipH = 12;
      doc.roundedRect(M + 5, y + 5, chipW, chipH, 2).fill(INK);
      doc.fillColor(WHITE).fontSize(6).font('Helvetica-Bold')
         .text('TO', M + 5 + 2, y + 8, { width: chipW - 4, align: 'center' });

      let ry = y + 5;
      // Recipient name — big bold
      doc.fillColor(INK).fontSize(9).font('Helvetica-Bold')
         .text(rLines[0], M + 5 + chipW + 5, ry + 1, { width: CW - chipW - 18 });
      ry += 15;
      // Phone + address + area
      for (let li = 1; li < rLines.length; li++) {
        const isPhone = li === 1 && order.recipient_phone;
        doc.fillColor(isPhone ? INK : GRAY).fontSize(isPhone ? 7.5 : 6.5).font(isPhone ? 'Helvetica-Bold' : 'Helvetica')
           .text(rLines[li], M + 8, ry, { width: CW - 16, lineGap: 1 });
        ry += 11;
      }

      // Zone pill
      if (order.zone_name) {
        const zText = order.zone_name;
        const zW = doc.font('Helvetica-Bold').fontSize(6).widthOfString(zText) + 14;
        doc.roundedRect(M + 8, ry, zW, 12, 3).fill(ACCENT_BG);
        doc.fillColor(ACCENT).fontSize(6).font('Helvetica-Bold')
           .text(zText, M + 8 + 7, ry + 3);
        ry += 14;
      }

      y += cardH + 5;
    }

    // ═════════════════════════════════════════════════════════
    // 6. ORDER DETAIL PILLS  (weight / dims / pieces)
    // ═════════════════════════════════════════════════════════
    if (template.show_order_info) {
      const pills = [];
      if (order.weight_kg) pills.push(`${parseFloat(order.weight_kg).toFixed(1)} kg`);
      if (order.dimensions) pills.push(order.dimensions);
      if (order.item_count) pills.push(`${order.item_count} pcs`);

      if (pills.length > 0) {
        let px = M;
        for (const pill of pills) {
          const pw = doc.font('Helvetica').fontSize(6).widthOfString(pill) + 12;
          drawCard(doc, px, y, pw, 13, 3, { fill: LIGHT_BG, stroke: LINE, lineWidth: 0.3 });
          doc.fillColor(GRAY).fontSize(6).font('Helvetica')
             .text(pill, px + 6, y + 3);
          px += pw + 4;
        }
        y += 17;
      }
    }

    // ═════════════════════════════════════════════════════════
    // 7. COD COLLECTION BANNER
    // ═════════════════════════════════════════════════════════
    if (template.show_cod_badge && order.payment_method === 'cod' && parseFloat(order.cod_amount) > 0) {
      const codH = 26;
      doc.roundedRect(M, y, CW, codH, 5).fill(COD_COLOR);

      // Inner white border effect
      doc.roundedRect(M + 1.5, y + 1.5, CW - 3, codH - 3, 4)
         .strokeColor('rgba(255,255,255,0.3)').lineWidth(0.6).stroke();

      const codLabel = 'COLLECT';
      const codAmount = `${order.currency || 'AED'} ${parseFloat(order.cod_amount).toFixed(2)}`;
      doc.fillColor(WHITE).fontSize(7).font('Helvetica').text(codLabel, M + 10, y + 4, { width: CW - 20 });
      doc.fillColor(WHITE).fontSize(13).font('Helvetica-Bold').text(codAmount, M + 10, y + 12, { width: CW - 20 });

      // "COD" badge on right
      const codBadgeW = 32;
      doc.roundedRect(RIGHT - codBadgeW - 6, y + 5, codBadgeW, 16, 3).fill(WHITE);
      doc.fillColor(COD_COLOR).fontSize(8).font('Helvetica-Bold')
         .text('COD', RIGHT - codBadgeW - 6, y + 9, { width: codBadgeW, align: 'center' });

      y += codH + 5;
    } else if (order.payment_method && order.payment_method !== 'cod') {
      // Prepaid chip
      const pmText = order.payment_method.toUpperCase();
      const pmW = doc.font('Helvetica-Bold').fontSize(6).widthOfString(pmText) + 12;
      drawCard(doc, M, y, pmW, 13, 3, { fill: '#ecfdf5', stroke: '#10b981', lineWidth: 0.4 });
      doc.fillColor('#059669').fontSize(6).font('Helvetica-Bold')
         .text(pmText, M + 6, y + 3);
      y += 17;
    }

    // ═════════════════════════════════════════════════════════
    // 8. SPECIAL INSTRUCTIONS
    // ═════════════════════════════════════════════════════════
    if (template.show_instructions && order.special_instructions) {
      const instrText = order.special_instructions.length > 120
        ? order.special_instructions.substring(0, 117) + '...'
        : order.special_instructions;
      const instrH = 20;
      drawCard(doc, M, y, CW, instrH, 3, { fill: '#fffbeb', stroke: '#f59e0b', lineWidth: 0.4 });
      doc.fillColor('#92400e').fontSize(6).font('Helvetica-Bold')
         .text('NOTE: ' + instrText, M + 6, y + 5, { width: CW - 12 });
      y += instrH + 4;
    }

    // ═════════════════════════════════════════════════════════
    // 9. FOOTER BAND  (light bg + dark text)
    // ═════════════════════════════════════════════════════════
    const footerH = 18;
    const footerY = H - footerH;
    doc.rect(0, footerY, W, footerH).fill(LIGHT_BG);
    // thin accent line at top of footer
    doc.rect(0, footerY, W, 2).fill(ACCENT);

    const createdDate = order.created_at
      ? new Date(order.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : new Date().toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });

    const footerTextY = footerY + 6;
    doc.fillColor(GRAY).fontSize(5.5).font('Helvetica');

    if (template.show_awb && order.awb_number) {
      doc.font('Helvetica-Bold').fillColor(ACCENT).text(order.awb_number, M, footerTextY);
    }
    doc.font('Helvetica').fillColor(GRAY)
       .text(createdDate, W / 2 - 25, footerTextY, { width: 50, align: 'center' });
    if (pageCount > 1) {
      doc.text(`${idx + 1} / ${pageCount}`, RIGHT - 40, footerTextY, { width: 40, align: 'right' });
    }
  }

  doc.end();
}
