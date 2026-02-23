import express from 'express';
import PDFDocument from 'pdfkit';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/invoices
router.get('/', async (req, res) => {
  try {
    const { status, page = 1, limit = 50 } = req.query;
    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;
    let where = 'WHERE tenant_id = ?';
    const params = [req.tenantId];
    if (status) { where += ' AND status = ?'; params.push(status); }
    const [{ total }] = await query(`SELECT COUNT(*) as total FROM invoices ${where}`, params);
    const invoices = await query(
      `SELECT * FROM invoices ${where} ORDER BY created_at DESC LIMIT ${lim} OFFSET ${offset}`,
      params
    );
    return res.json({ success: true, data: invoices, total });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch invoices' });
  }
});

// GET /api/invoices/:id
router.get('/:id', async (req, res) => {
  try {
    const [invoice] = await query('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
    const [tenant] = await query('SELECT name, email, phone, address, emirate FROM tenants WHERE id = ?', [req.tenantId]);
    return res.json({ success: true, data: { ...invoice, tenant } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch invoice' });
  }
});

// POST /api/invoices/generate — auto-generate invoice for a period
router.post('/generate', async (req, res) => {
  try {
    const { period_start, period_end } = req.body;
    if (!period_start || !period_end) {
      return res.status(400).json({ success: false, message: 'period_start and period_end required' });
    }

    const orders = await query(
      `SELECT COUNT(*) as total_orders, SUM(delivery_fee - discount) as subtotal
       FROM orders WHERE tenant_id = ? AND status = 'delivered'
       AND DATE(created_at) BETWEEN ? AND ?`,
      [req.tenantId, period_start, period_end]
    );
    const { total_orders, subtotal } = orders[0];
    const sub = parseFloat(subtotal || 0);
    const tax_amount = sub * 0.05;
    const total_amount = sub + tax_amount;
    const invoice_number = `INV-${req.tenantId}-${Date.now()}`;

    const result = await execute(
      `INSERT INTO invoices (tenant_id, invoice_number, period_start, period_end, total_orders,
        subtotal, tax_pct, tax_amount, total_amount, status, due_date)
       VALUES (?, ?, ?, ?, ?, ?, 5.00, ?, ?, 'issued', DATE_ADD(NOW(), INTERVAL 14 DAY))`,
      [req.tenantId, invoice_number, period_start, period_end, total_orders || 0, sub, tax_amount, total_amount]
    );
    const [invoice] = await query('SELECT * FROM invoices WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: invoice });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to generate invoice' });
  }
});

// PATCH /api/invoices/:id/status
router.patch('/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    const paidAt = status === 'paid' ? ', paid_at = NOW()' : '';
    await execute(
      `UPDATE invoices SET status = ? ${paidAt} WHERE id = ? AND tenant_id = ?`,
      [status, req.params.id, req.tenantId]
    );
    return res.json({ success: true, message: 'Invoice updated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update invoice' });
  }
});

// GET /api/invoices/:id/pdf — generate and stream PDF
router.get('/:id/pdf', async (req, res) => {
  try {
    const [invoice] = await query(
      'SELECT * FROM invoices WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    const [tenant] = await query(
      'SELECT name, email, phone, address, emirate, logo_url FROM tenants WHERE id = ?',
      [req.tenantId]
    );

    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.invoice_number}.pdf"`);
    doc.pipe(res);

    // ── Header ──────────────────────────────────────────────────────
    const ORANGE = '#f97316';
    const NAVY   = '#1e293b';
    const GRAY   = '#64748b';

    doc.rect(0, 0, doc.page.width, 90).fill(NAVY);
    doc.fillColor('#ffffff').fontSize(24).font('Helvetica-Bold')
       .text(tenant?.name || 'Delivery Services', 50, 28);
    doc.fontSize(10).font('Helvetica').fillColor('#94a3b8')
       .text(tenant?.email || '', 50, 58)
       .text(tenant?.phone || '', 200, 58);

    doc.fillColor(ORANGE).fontSize(22).font('Helvetica-Bold')
       .text('INVOICE', 400, 30, { align: 'right', width: 145 });
    doc.fillColor('#ffffff').fontSize(11).font('Helvetica')
       .text(invoice.invoice_number, 400, 58, { align: 'right', width: 145 });

    // ── Invoice meta ─────────────────────────────────────────────────
    doc.moveDown(3);
    const metaY = 110;
    doc.fillColor(NAVY).fontSize(10).font('Helvetica-Bold');
    doc.text('Billing Period', 50,  metaY);
    doc.text('Issue Date',     200, metaY);
    doc.text('Due Date',       350, metaY);
    doc.text('Status',         480, metaY);

    doc.fillColor(GRAY).font('Helvetica');
    doc.text(`${invoice.period_start} → ${invoice.period_end}`, 50,  metaY + 16);
    doc.text(invoice.created_at?.toISOString?.().slice(0,10) || '', 200, metaY + 16);
    doc.text(invoice.due_date   ? new Date(invoice.due_date).toISOString().slice(0,10) : '—', 350, metaY + 16);
    doc.fillColor(invoice.status === 'paid' ? '#16a34a' : ORANGE).font('Helvetica-Bold')
       .text(invoice.status?.toUpperCase() || '—', 480, metaY + 16);

    // ── Divider ───────────────────────────────────────────────────────
    doc.moveTo(50, metaY + 40).lineTo(doc.page.width - 50, metaY + 40)
       .strokeColor('#e2e8f0').lineWidth(1).stroke();

    // ── Summary table ────────────────────────────────────────────────
    const tY = metaY + 60;
    doc.fillColor(NAVY).rect(50, tY, doc.page.width - 100, 26).fill();
    doc.fillColor('#ffffff').fontSize(10).font('Helvetica-Bold')
       .text('Description',   60, tY + 8)
       .text('Orders',        350, tY + 8, { width: 80, align: 'right' })
       .text('Amount (AED)',  450, tY + 8, { width: 95, align: 'right' });

    const rowY = tY + 30;
    doc.fillColor(NAVY).font('Helvetica').fontSize(10)
       .text(`Delivery Services: ${invoice.period_start} to ${invoice.period_end}`, 60, rowY)
       .text(String(invoice.total_orders || 0),       350, rowY, { width: 80, align: 'right' })
       .text(parseFloat(invoice.subtotal || 0).toFixed(2), 450, rowY, { width: 95, align: 'right' });

    doc.moveTo(50, rowY + 20).lineTo(doc.page.width - 50, rowY + 20)
       .strokeColor('#f1f5f9').lineWidth(1).stroke();

    // ── Totals ────────────────────────────────────────────────────────
    const totY = rowY + 35;
    const fmtN = v => parseFloat(v || 0).toFixed(2);
    doc.fillColor(GRAY).fontSize(10);
    doc.text('Subtotal',    350, totY,    { width: 100, align: 'right' });
    doc.text(fmtN(invoice.subtotal),  450, totY, { width: 95, align: 'right' });
    doc.text(`VAT (${invoice.tax_pct || 5}%)`, 350, totY + 18, { width: 100, align: 'right' });
    doc.text(fmtN(invoice.tax_amount), 450, totY + 18, { width: 95, align: 'right' });

    doc.moveTo(350, totY + 36).lineTo(doc.page.width - 50, totY + 36)
       .strokeColor('#e2e8f0').lineWidth(1).stroke();

    doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(13)
       .text('TOTAL DUE',  350, totY + 44, { width: 100, align: 'right' })
       .fillColor(ORANGE)
       .text(`AED ${fmtN(invoice.total_amount)}`, 450, totY + 44, { width: 95, align: 'right' });

    // ── Footer ────────────────────────────────────────────────────────
    doc.moveTo(50, doc.page.height - 60).lineTo(doc.page.width - 50, doc.page.height - 60)
       .strokeColor('#e2e8f0').lineWidth(1).stroke();
    doc.fillColor(GRAY).fontSize(9).font('Helvetica')
       .text('Thank you for your business. For inquiries contact ' + (tenant?.email || 'support@trasealla.com'),
             50, doc.page.height - 48, { align: 'center', width: doc.page.width - 100 });

    doc.end();
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate PDF' });
  }
});

export default router;
