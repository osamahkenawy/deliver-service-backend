import express from 'express';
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

export default router;
