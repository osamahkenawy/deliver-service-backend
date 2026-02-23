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

// POST /api/wallet/collect-cod — driver collected COD, add to pending balance
router.post('/collect-cod', async (req, res) => {
  try {
    const { order_id, amount, note } = req.body;
    if (!order_id || !amount) return res.status(400).json({ success: false, message: 'order_id and amount required' });

    const [order] = await query(
      "SELECT * FROM orders WHERE id = ? AND tenant_id = ? AND payment_method = 'cash' AND status = 'delivered'",
      [order_id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Delivered COD order not found' });

    let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (!wallet) {
      await execute('INSERT INTO wallets (tenant_id, balance, cod_pending) VALUES (?, 0, 0)', [req.tenantId]);
      [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    }

    const codPending = parseFloat(wallet.cod_pending || 0) + parseFloat(amount);
    await execute('UPDATE wallets SET cod_pending = ? WHERE tenant_id = ?', [codPending, req.tenantId]);
    await execute(
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_by)
       VALUES (?, ?, 'cod_collected', ?, ?, ?, ?, ?, ?, ?)`,
      [wallet.id, req.tenantId, amount, wallet.balance, wallet.balance, order_id,
       `COD-${order.order_number}`, note || `COD collected for ${order.order_number}`, req.user.id]
    );
    await execute("UPDATE orders SET cod_collected = ?, cod_collected_at = NOW() WHERE id = ?", [amount, order_id]);

    return res.json({ success: true, message: 'COD collected', data: { cod_pending: codPending } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'COD collection failed' });
  }
});

// POST /api/wallet/settle-cod — settle COD pending into available balance (remittance)
router.post('/settle-cod', async (req, res) => {
  try {
    const { amount, reference, note } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ success: false, message: 'Valid amount required' });

    let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (!wallet || parseFloat(wallet.cod_pending || 0) < parseFloat(amount)) {
      return res.status(400).json({ success: false, message: 'Insufficient COD pending balance' });
    }

    const balanceBefore = parseFloat(wallet.balance);
    const balanceAfter  = balanceBefore + parseFloat(amount);
    const codPending    = parseFloat(wallet.cod_pending) - parseFloat(amount);

    await execute(
      'UPDATE wallets SET balance = ?, cod_pending = ? WHERE tenant_id = ?',
      [balanceAfter, codPending, req.tenantId]
    );
    await execute(
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
       VALUES (?, ?, 'cod_settled', ?, ?, ?, ?, ?, ?)`,
      [wallet.id, req.tenantId, amount, balanceBefore, balanceAfter, reference || null,
       note || 'COD settlement — moved to available balance', req.user.id]
    );

    return res.json({ success: true, data: { balance: balanceAfter, cod_pending: codPending } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'COD settlement failed' });
  }
});

// GET /api/wallet/cod-orders — list of delivered COD orders not yet collected
router.get('/cod-orders', async (req, res) => {
  try {
    const orders = await query(
      `SELECT o.id, o.order_number, o.recipient_name, o.cod_amount, o.cod_collected,
              o.cod_collected_at, o.created_at, o.delivery_fee,
              d.full_name as driver_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE o.tenant_id = ? AND o.payment_method = 'cash' AND o.status = 'delivered'
       ORDER BY o.created_at DESC LIMIT 100`,
      [req.tenantId]
    );
    return res.json({ success: true, data: orders });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch COD orders' });
  }
});

export default router;
