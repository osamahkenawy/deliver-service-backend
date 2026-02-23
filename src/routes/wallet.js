import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/wallet — get wallet info + recent transactions
router.get('/', async (req, res) => {
  try {
    const [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (!wallet) {
      await execute('INSERT INTO wallets (tenant_id) VALUES (?)', [req.tenantId]);
      return res.json({ success: true, data: { balance: 0, cod_pending: 0, transactions: [] } });
    }
    const transactions = await query(
      `SELECT wt.*, o.order_number FROM wallet_transactions wt
       LEFT JOIN orders o ON wt.order_id = o.id
       WHERE wt.tenant_id = ? ORDER BY wt.created_at DESC LIMIT 50`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { ...wallet, transactions } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch wallet' });
  }
});

// POST /api/wallet/topup — add balance (admin action)
router.post('/topup', async (req, res) => {
  try {
    const { amount, reference, description } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ success: false, message: 'Valid amount required' });
    let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (!wallet) {
      await execute('INSERT INTO wallets (tenant_id) VALUES (?)', [req.tenantId]);
      [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    }
    const balanceBefore = parseFloat(wallet.balance);
    const balanceAfter = balanceBefore + parseFloat(amount);
    await execute('UPDATE wallets SET balance = ? WHERE tenant_id = ?', [balanceAfter, req.tenantId]);
    await execute(
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
       VALUES (?, ?, 'topup', ?, ?, ?, ?, ?, ?)`,
      [wallet.id, req.tenantId, amount, balanceBefore, balanceAfter, reference || null, description || 'Manual top-up', req.user.id]
    );
    return res.json({ success: true, data: { balance: balanceAfter } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Top-up failed' });
  }
});

// GET /api/wallet/transactions
router.get('/transactions', async (req, res) => {
  try {
    const { type, page = 1, limit = 50 } = req.query;
    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;
    let where = 'WHERE wt.tenant_id = ?';
    const params = [req.tenantId];
    if (type) { where += ' AND wt.type = ?'; params.push(type); }

    const [{ total }] = await query(
      `SELECT COUNT(*) as total FROM wallet_transactions wt ${where}`, params
    );
    const txns = await query(
      `SELECT wt.*, o.order_number FROM wallet_transactions wt
       LEFT JOIN orders o ON wt.order_id = o.id
       ${where} ORDER BY wt.created_at DESC LIMIT ${lim} OFFSET ${offset}`,
      params
    );
    return res.json({ success: true, data: txns, total });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch transactions' });
  }
});

export default router;
