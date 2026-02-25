import express from 'express';
import PDFDocument from 'pdfkit';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();

// ── Auto-create tables if they don't exist ──
async function ensureTables() {
  await execute(`
    CREATE TABLE IF NOT EXISTS invoices (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      order_id INT,
      invoice_number VARCHAR(30) NOT NULL,
      client_id INT,
      subtotal DECIMAL(12,2) DEFAULT 0,
      discount_amount DECIMAL(12,2) DEFAULT 0,
      discount_type ENUM('fixed','percentage') DEFAULT 'fixed',
      tax_rate DECIMAL(5,2) DEFAULT 0,
      tax_amount DECIMAL(12,2) DEFAULT 0,
      total_amount DECIMAL(12,2) DEFAULT 0,
      amount_paid DECIMAL(12,2) DEFAULT 0,
      currency VARCHAR(10) DEFAULT 'AED',
      status ENUM('draft','sent','paid','partially_paid','overdue','void','cancelled') DEFAULT 'draft',
      payment_method VARCHAR(50),
      paid_at DATETIME NULL,
      due_date DATE NULL,
      notes TEXT,
      created_by INT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_inv_tenant (tenant_id),
      INDEX idx_inv_number (invoice_number),
      INDEX idx_inv_order (order_id),
      INDEX idx_inv_client (client_id),
      INDEX idx_inv_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await execute(`
    CREATE TABLE IF NOT EXISTS invoice_items (
      id INT AUTO_INCREMENT PRIMARY KEY,
      invoice_id INT NOT NULL,
      item_type ENUM('delivery','cod','discount','custom') DEFAULT 'delivery',
      description VARCHAR(255) NOT NULL,
      quantity INT DEFAULT 1,
      unit_price DECIMAL(12,2) DEFAULT 0,
      discount DECIMAL(12,2) DEFAULT 0,
      total DECIMAL(12,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ii_invoice (invoice_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

// Run once on startup
ensureTables().catch(e => console.error('Invoice tables init:', e.message));

router.use(authMiddleware);

// ── Generate next invoice number for tenant
async function getNextInvoiceNumber(tenantId) {
  const [last] = await query(
    "SELECT invoice_number FROM invoices WHERE tenant_id = ? ORDER BY id DESC LIMIT 1",
    [tenantId]
  );
  if (!last || !last.invoice_number) return 'INV-0001';
  const num = parseInt(last.invoice_number.replace('INV-', '')) || 0;
  return `INV-${String(num + 1).padStart(4, '0')}`;
}

// ── Auto-create invoice from confirmed order (exported for orders.js to use)
async function createInvoiceFromOrder(orderId, tenantId, createdBy) {
  try {
    const [order] = await query(
      `SELECT o.*, c.full_name as client_name, c.email as client_email 
       FROM orders o
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE o.id = ? AND o.tenant_id = ?`,
      [orderId, tenantId]
    );

    if (!order) return null;

    // Check if invoice already exists
    const [existing] = await query(
      'SELECT id FROM invoices WHERE order_id = ? AND tenant_id = ?',
      [orderId, tenantId]
    );
    if (existing) return existing;

    const invoiceNumber = await getNextInvoiceNumber(tenantId);
    
    // Get tenant info
    const [tenant] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]);
    const currency = tenant?.currency || 'AED';

    // Build invoice from order details
    const subtotal = order.delivery_fee || 0;
    const discountAmount = order.discount || 0;
    const taxAmount = 0; // No tax on delivery fees typically
    const totalAmount = subtotal - discountAmount + taxAmount;

    const result = await execute(
      `INSERT INTO invoices (tenant_id, order_id, invoice_number, client_id, 
        subtotal, discount_amount, tax_rate, tax_amount, total_amount, 
        currency, status, payment_method, created_by)
       VALUES (?,?,?,?, ?,?,?,?,?, ?,?,?,?)`,
      [tenantId, orderId, invoiceNumber, order.client_id,
       subtotal, discountAmount, 0, taxAmount, totalAmount,
       currency, 'sent', order.payment_method || 'cod', createdBy || null]
    );

    const invoiceId = result.insertId;

    // Add delivery fee as line item
    await execute(
      `INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total)
       VALUES (?,?,?,?,?,?)`,
      [invoiceId, 'delivery', `Delivery for order ${order.order_number}`, 1, subtotal, subtotal]
    );

    // Add discount if present
    if (discountAmount > 0) {
      await execute(
        `INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total, discount)
         VALUES (?,?,?,?,?,?,?)`,
        [invoiceId, 'discount', `Discount`, 1, 0, -discountAmount, discountAmount]
      );
    }

    return { id: invoiceId, invoice_number: invoiceNumber };
  } catch (error) {
    console.error('Error creating invoice from order:', error);
    return null;
  }
}

// ── Expose for order routes to call
export { createInvoiceFromOrder };

// ── GET /api/invoices/stats
router.get('/stats', async (req, res) => {
  try {
    const t = req.tenantId;
    const [stats] = await query(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status = 'paid' THEN total_amount ELSE 0 END) as total_paid,
        SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) as paid_count,
        SUM(CASE WHEN status IN ('draft','sent') THEN total_amount ELSE 0 END) as total_pending,
        SUM(CASE WHEN status IN ('draft','sent') THEN 1 ELSE 0 END) as pending_count,
        SUM(CASE WHEN status = 'overdue' THEN total_amount ELSE 0 END) as total_overdue,
        SUM(CASE WHEN status = 'overdue' THEN 1 ELSE 0 END) as overdue_count,
        SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) as void_count
      FROM invoices WHERE tenant_id = ?
    `, [t]);
    res.json({ success: true, data: stats });
  } catch (error) {
    console.error('Invoice stats error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── GET /api/invoices — list invoices with pagination & filters
router.get('/', async (req, res) => {
  try {
    const t = req.tenantId;
    const { 
      status, client_id, from_date, to_date, search, page = 1, limit = 20 
    } = req.query;
    
    let where = 'WHERE i.tenant_id = ?';
    const params = [t];

    if (status) { where += ' AND i.status = ?'; params.push(status); }
    if (client_id) { where += ' AND i.client_id = ?'; params.push(client_id); }
    if (from_date) { where += ' AND DATE(i.created_at) >= ?'; params.push(from_date); }
    if (to_date) { where += ' AND DATE(i.created_at) <= ?'; params.push(to_date); }
    if (search) {
      where += ' AND (i.invoice_number LIKE ? OR c.full_name LIKE ? OR o.order_number LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM invoices i 
       LEFT JOIN clients c ON i.client_id = c.id
       LEFT JOIN orders o ON i.order_id = o.id
       ${where}`, params
    );

    const pg = parseInt(page); 
    const lm = parseInt(limit);
    const offset = (pg - 1) * lm;

    const invoices = await query(`
      SELECT i.*,
        c.full_name as client_name, c.email as client_email,
        o.order_number, o.recipient_name, o.status as order_status
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      LEFT JOIN orders o ON i.order_id = o.id
      ${where}
      ORDER BY i.created_at DESC
      LIMIT ${lm} OFFSET ${offset}
    `, params);

    res.json({ 
      success: true, 
      data: invoices, 
      pagination: { 
        page: pg, 
        limit: lm, 
        total, 
        totalPages: Math.ceil(total / lm) 
      } 
    });
  } catch (error) {
    console.error('List invoices error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── GET /api/invoices/:id — get single invoice with items
router.get('/:id', async (req, res) => {
  try {
    const [invoice] = await query(`
      SELECT i.*,
        c.full_name as client_name, c.email as client_email, c.phone as client_phone,
        o.order_number, o.recipient_name, o.recipient_phone, o.recipient_address
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      LEFT JOIN orders o ON i.order_id = o.id
      WHERE i.id = ? AND i.tenant_id = ?
    `, [req.params.id, req.tenantId]);

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    const items = await query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoice.id]);
    invoice.items = items;

    res.json({ success: true, data: invoice });
  } catch (error) {
    console.error('Get invoice error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── POST /api/invoices — manually create invoice
router.post('/', async (req, res) => {
  try {
    const {
      client_id, order_id, items = [], notes, payment_method,
      discount_amount = 0, discount_type = 'fixed',
      tax_rate = 0, due_date, currency,
    } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one line item required' });
    }

    const invoiceNumber = await getNextInvoiceNumber(req.tenantId);

    let curr = currency;
    if (!curr) {
      const [tenant] = await query('SELECT currency FROM tenants WHERE id = ?', [req.tenantId]);
      curr = tenant?.currency || 'AED';
    }

    // Calculate totals from items
    const subtotal = items.reduce(
      (sum, item) => sum + (parseFloat(item.unit_price) || 0) * (parseInt(item.quantity) || 1), 0
    );
    const discAmt = Math.max(0, parseFloat(discount_amount) || 0);
    const rate    = Math.max(0, parseFloat(tax_rate) || 0);
    const taxAmt  = rate > 0 ? (subtotal - discAmt) * (rate / 100) : 0;
    const total   = Math.max(0, subtotal - discAmt + taxAmt);

    const result = await execute(
      `INSERT INTO invoices
         (tenant_id, order_id, invoice_number, client_id,
          subtotal, discount_amount, discount_type, tax_rate, tax_amount, total_amount,
          currency, status, payment_method, notes, due_date, created_by)
       VALUES (?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?,?)`,
      [req.tenantId, order_id || null, invoiceNumber, client_id || null,
       subtotal, discAmt, discount_type, rate, taxAmt, total,
       curr, 'draft', payment_method || null, notes || null, due_date || null, req.user.id]
    );

    const invoiceId = result.insertId;

    for (const item of items) {
      const qty       = Math.max(1, parseInt(item.quantity) || 1);
      const unitPrice = parseFloat(item.unit_price) || 0;
      await execute(
        `INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total)
         VALUES (?,?,?,?,?,?)`,
        [invoiceId, item.item_type || 'custom', item.description || 'Service', qty, unitPrice, qty * unitPrice]
      );
    }

    const [invoice] = await query('SELECT * FROM invoices WHERE id = ?', [invoiceId]);
    invoice.items   = await query('SELECT * FROM invoice_items WHERE invoice_id = ?', [invoiceId]);

    return res.status(201).json({ success: true, data: invoice, message: `Invoice ${invoiceNumber} created` });
  } catch (err) {
    console.error('Create invoice error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create invoice' });
  }
});

// ── PATCH /api/invoices/:id/status — update invoice status
router.patch('/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = ['draft', 'sent', 'paid', 'partially_paid', 'overdue', 'void', 'cancelled'];
    
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const [invoice] = await query(
      'SELECT id FROM invoices WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    const updates = { status };
    if (status === 'paid') {
      updates.paid_at = new Date();
    }

    await execute(
      'UPDATE invoices SET status = ?, paid_at = ? WHERE id = ?',
      [status, updates.paid_at || null, req.params.id]
    );

    res.json({ 
      success: true, 
      message: `Invoice marked as ${status}`,
      data: { id: req.params.id, status }
    });
  } catch (error) {
    console.error('Update invoice status error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ── GET /api/invoices/:id/pdf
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
    doc.text('Created',   50,  metaY);
    doc.text('Invoice #', 200, metaY);
    doc.text('Due Date',  350, metaY);
    doc.text('Status',    480, metaY);

    doc.fillColor(GRAY).font('Helvetica');
    doc.text(invoice.created_at?.toISOString?.().slice(0,10) || '', 50,  metaY + 16);
    doc.text(invoice.invoice_number, 200, metaY + 16);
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
       .text('Qty',           350, tY + 8, { width: 50, align: 'right' })
       .text('Amount (' + invoice.currency + ')',  450, tY + 8, { width: 95, align: 'right' });

    const rowY = tY + 30;
    doc.fillColor(NAVY).font('Helvetica').fontSize(10)
       .text(`Delivery Service`, 60, rowY)
       .text('1',       350, rowY, { width: 50, align: 'right' })
       .text(parseFloat(invoice.subtotal || 0).toFixed(2), 450, rowY, { width: 95, align: 'right' });

    doc.moveTo(50, rowY + 20).lineTo(doc.page.width - 50, rowY + 20)
       .strokeColor('#f1f5f9').lineWidth(1).stroke();

    // ── Totals ────────────────────────────────────────────────────────
    const totY = rowY + 35;
    const fmtN = v => parseFloat(v || 0).toFixed(2);
    doc.fillColor(GRAY).fontSize(10);
    doc.text('Subtotal',    350, totY,    { width: 100, align: 'right' });
    doc.text(fmtN(invoice.subtotal),  450, totY, { width: 95, align: 'right' });
    if (invoice.discount_amount > 0) {
      doc.text('Discount', 350, totY + 18, { width: 100, align: 'right' });
      doc.text('-' + fmtN(invoice.discount_amount), 450, totY + 18, { width: 95, align: 'right' });
    }
    if (invoice.tax_rate > 0) {
      doc.text(`Tax (${invoice.tax_rate}%)`, 350, totY + 36, { width: 100, align: 'right' });
      doc.text(fmtN(invoice.tax_amount), 450, totY + 36, { width: 95, align: 'right' });
    }

    doc.moveTo(350, totY + 54).lineTo(doc.page.width - 50, totY + 54)
       .strokeColor('#e2e8f0').lineWidth(1).stroke();

    doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(13)
       .text('TOTAL DUE',  350, totY + 62, { width: 100, align: 'right' })
       .fillColor(ORANGE)
       .text(`${invoice.currency} ${fmtN(invoice.total_amount)}`, 450, totY + 62, { width: 95, align: 'right' });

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

// ── DELETE /api/invoices/:id
router.delete('/:id', async (req, res) => {
  try {
    const [invoice] = await query(
      'SELECT id FROM invoices WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    await execute('DELETE FROM invoices WHERE id = ?', [req.params.id]);

    res.json({ success: true, message: 'Invoice deleted' });
  } catch (error) {
    console.error('Delete invoice error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

export default router;
