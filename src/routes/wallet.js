import express from 'express';
import pool, { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { codHolders, settleDriverCod, CodSettleError } from '../lib/cod-settlement.js';
import { codCashSql, recordCashTaken, CashRecordError } from '../lib/cod-cash.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { cashBox, cashBoxCsv, startBox, addExpense, addDeposit, undoEntry, CashBoxError } from '../lib/cash-box.js';
import { hubCash, dayPreview, closeDay } from '../lib/hub-cash.js';
import { buildHubStatementPdf } from '../lib/hub-statement-pdf.js';
import { cashflowOverview, cashflowTabCounts } from '../lib/cashflow-overview.js';
import { cityFilter } from '../lib/order-city.js';
import { markPaidToShipper, PaidToShipperError } from '../lib/paid-to-shipper.js';

const router = express.Router();
router.use(authMiddleware);

// GET /api/wallet — get wallet info + recent transactions
router.get('/', async (req, res) => {
  try {
    let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (!wallet) {
      await execute('INSERT INTO wallets (tenant_id) VALUES (?)', [req.tenantId]);
      return res.json({ success: true, data: { balance: 0, cod_pending: 0, held_balance: 0, total_credited: 0, total_debited: 0, transactions: [] } });
    }

    // Compute aggregated totals from transactions
    const [agg] = await query(
      `SELECT
         COALESCE(SUM(CASE WHEN type IN ('topup','credit','cod_settled','release','prepaid_settled','driver_settlement_in','driver_advance_void','merchant_payout_void') THEN ABS(amount) ELSE 0 END), 0) AS total_credited,
         COALESCE(SUM(CASE WHEN type IN ('debit','charge','withdrawal','cod_unsettled','merchant_payout','sender_payback','customer_refund','driver_settlement_out','driver_advance') THEN ABS(amount) ELSE 0 END), 0) AS total_debited
       FROM wallet_transactions WHERE tenant_id = ?`,
      [req.tenantId]
    );

    const transactions = await query(
      `SELECT wt.*, o.order_number FROM wallet_transactions wt
       LEFT JOIN orders o ON wt.order_id = o.id
       WHERE wt.tenant_id = ? ORDER BY wt.created_at DESC LIMIT 50`,
      [req.tenantId]
    );
    return res.json({ success: true, data: { ...wallet, total_credited: agg.total_credited, total_debited: agg.total_debited, transactions } });
  } catch (err) {
    console.error('Wallet fetch error:', err);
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

// POST /api/wallet/collect-cod — driver collected COD, add to pending balance. One transaction with the order row locked
// (lib/cod-cash.js recordCashTaken, release 1.8f-f R14): two clicks or a merchant case at the same moment record it once;
// an order a case paid as a lost parcel is refused (409 CASE_CREDIT_PAID)
router.post('/collect-cod', async (req, res) => {
  const { order_id, amount, note } = req.body || {};
  if (!order_id || !amount) return res.status(400).json({ success: false, message: 'order_id and amount required' });
  let conn;
  try { conn = await pool.getConnection(); } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'COD collection failed' });
  }
  try {
    await conn.beginTransaction();
    const r = await recordCashTaken({ conn, tenantId: req.tenantId, orderId: order_id, amount: parseFloat(amount), note: note || null,
      userId: req.user?.id || null, uncollectedOnly: false });
    await conn.commit();
    return res.json({ success: true, message: 'COD collected', data: { cod_pending: r.cod_pending } });
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (err instanceof CashRecordError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.extra || {}) });
    if (err?.code === 'ER_LOCK_DEADLOCK' || err?.code === 'ER_LOCK_WAIT_TIMEOUT') {
      return res.status(409).json({ success: false, code: 'LOCKED', message: 'Someone changed this just now. Try again.' });
    }
    console.error(err);
    return res.status(500).json({ success: false, message: 'COD collection failed' });
  } finally {
    conn.release();
  }
});

// POST /api/wallet/cod-orders/:id/paid-to-shipper — the customer paid the shipper directly (owner, Nov 21 2026): a delivered
// cash order with no cash taken becomes a prepaid order whose shipper pays the fee (lib/paid-to-shipper.js). The fee then
// comes off the shipper's next payout, or shows on their account as owed. Errors: 404, 400 NO_SHIPPER, 409 CASH_RECORDED,
// PAID_OUT, CASE_CREDIT_PAID, LOCKED
router.post('/cod-orders/:id/paid-to-shipper', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Order not found' });
  try {
    const r = await markPaidToShipper({ tenantId: req.tenantId, orderId: id, userId: req.user?.id || null });
    return res.json({ success: true, data: r });
  } catch (err) {
    if (err instanceof PaidToShipperError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.extra || {}) });
    console.error('[Wallet] paid to shipper:', err);
    return res.status(500).json({ success: false, message: 'Couldn’t mark the order paid to the shipper' });
  }
});

// GET /api/wallet/cod-holders — drivers holding COD cash, with the orders it is for
router.get('/cod-holders', async (req, res) => {
  try {
    return res.json({ success: true, data: await codHolders(req.tenantId) });
  } catch (err) {
    console.error('[Wallet] cod-holders:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load the cash drivers hold' });
  }
});

// POST /api/wallet/settle-cod — a driver handed in cash: their orders are settled and the cash moves
// from COD pending to the available balance (lib/cod-settlement.js, as COD Reconciliation does).
// Body: { driver_id, order_ids?, reference?, note? }. A bare amount is refused: it moved money
// without settling any order, so Reports and COD Reconciliation still showed the cash with drivers.
router.post('/settle-cod', async (req, res) => {
  try {
    const { driver_id, order_ids, reference, note } = req.body;
    const notes = [reference ? `Ref: ${String(reference).slice(0, 100)}` : '', note ? String(note).slice(0, 500) : ''].filter(Boolean).join(' · ') || null;
    const r = await settleDriverCod({
      tenantId: req.tenantId, driverId: driver_id, orderIds: order_ids, notes,
      userId: req.user?.id || null, onlyCollected: true,
    });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'wallet.cod_settled', entityType: 'cod_settlement', entityId: r.settlementId,
      newValue: { driver_id, amount: r.amount, orders: r.orderIds.length, reference: reference || null } }).catch(() => {});
    const [wallet] = await query('SELECT balance, cod_pending FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    // Without order ids, orders a case paid as a lost parcel are left out (release 1.8f-f, R23)
    return res.json({ success: true, data: { amount: r.amount, order_count: r.orderIds.length, balance: wallet?.balance, cod_pending: wallet?.cod_pending, left_out: r.leftOut || [] } });
  } catch (err) {
    // Named orders a case paid as a lost parcel: 409 CASE_CREDIT_PAID { orders } (release 1.8f-f, R23)
    if (err instanceof CodSettleError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.extra || {}) });
    console.error('[Wallet] settle-cod:', err);
    return res.status(500).json({ success: false, message: 'COD settlement failed' });
  }
});

// GET /api/wallet/cod-orders — list of delivered COD orders not yet collected
router.get('/cod-orders', async (req, res) => {
  try {
    const cf = cityFilter(req.query.city, 'o'); // the city filter (Nov 16 2026, lib/order-city.js)
    const orders = await query(
      `SELECT o.id, o.order_number, o.recipient_name, o.cod_amount, o.cod_collected,
              o.created_at, o.delivered_at, o.delivery_fee, o.cod_collected_at,
              o.client_id, o.sender_type, o.discount, o.vat_amount, COALESCE(c.company_name, c.full_name) AS shipper_name,
              COALESCE(wt.collected_amount, ${codCashSql('o')}) AS collected_amount,
              d.full_name as driver_name
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       LEFT JOIN clients c ON c.id = o.client_id AND c.tenant_id = o.tenant_id
       LEFT JOIN (SELECT order_id, SUM(amount) AS collected_amount FROM wallet_transactions
                  WHERE tenant_id = ? AND type = 'cod_collected' AND order_id IS NOT NULL GROUP BY order_id) wt ON wt.order_id = o.id
       WHERE o.tenant_id = ? AND o.payment_method = 'cod' AND o.status = 'delivered'${cf.sql}
       ORDER BY o.created_at DESC LIMIT 100`,
      [req.tenantId, req.tenantId, ...cf.params]
    );
    return res.json({ success: true, data: orders });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch COD orders' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #66 — BANK ACCOUNTS CRUD
// ═══════════════════════════════════════════════════════════════

// GET /api/wallet/bank-accounts
router.get('/bank-accounts', async (req, res) => {
  try {
    const accounts = await query(
      'SELECT * FROM bank_accounts WHERE tenant_id = ? ORDER BY is_default DESC, created_at DESC',
      [req.tenantId]
    );
    return res.json({ success: true, data: accounts });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch bank accounts' });
  }
});

// POST /api/wallet/bank-accounts (admins: the accounts Close the day deposits into, release 2.1c, D97)
router.post('/bank-accounts', (req, res, next) => cashAdmin(req, res, next), async (req, res) => {
  try {
    const { account_holder, bank_name, iban, swift_code, currency, is_default } = req.body;
    if (!account_holder || !bank_name || !iban) {
      return res.status(400).json({ success: false, message: 'Account holder, bank name and IBAN required' });
    }
    if (is_default) {
      await execute('UPDATE bank_accounts SET is_default = 0 WHERE tenant_id = ?', [req.tenantId]);
    }
    const result = await execute(
      `INSERT INTO bank_accounts (tenant_id, account_holder, bank_name, iban, swift_code, currency, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, account_holder, bank_name, iban, swift_code || null, currency || (await query('SELECT currency FROM tenants WHERE id = ?', [req.tenantId]))[0]?.currency || null, is_default ? 1 : 0]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'bank_account.create', entityType: 'bank_account', entityId: result.insertId, newValue: { account_holder, bank_name, iban } });
    const [account] = await query('SELECT * FROM bank_accounts WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: account });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to add bank account' });
  }
});

// DELETE /api/wallet/bank-accounts/:id (admins)
router.delete('/bank-accounts/:id', (req, res, next) => cashAdmin(req, res, next), async (req, res) => {
  try {
    await execute('DELETE FROM bank_accounts WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Bank account deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete bank account' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #66 — WALLET WITHDRAWAL FLOW
// ═══════════════════════════════════════════════════════════════

// POST /api/wallet/withdraw — request a withdrawal
router.post('/withdraw', async (req, res) => {
  try {
    const { bank_account_id, amount, notes } = req.body;
    if (!bank_account_id || !amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'bank_account_id and positive amount required' });
    }
    const [bank] = await query('SELECT * FROM bank_accounts WHERE id = ? AND tenant_id = ?', [bank_account_id, req.tenantId]);
    if (!bank) return res.status(404).json({ success: false, message: 'Bank account not found' });

    let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (!wallet) return res.status(400).json({ success: false, message: 'No wallet found' });

    const available = parseFloat(wallet.balance) - parseFloat(wallet.held_balance || 0);
    if (available < parseFloat(amount)) {
      return res.status(400).json({ success: false, message: `Insufficient available balance. Available: ${available.toFixed(2)}` });
    }

    const result = await execute(
      `INSERT INTO withdrawal_requests (tenant_id, bank_account_id, amount, notes, requested_by)
       VALUES (?, ?, ?, ?, ?)`,
      [req.tenantId, bank_account_id, amount, notes || null, req.user?.id || null]
    );

    // Place hold on the withdrawal amount (#79)
    const newHeld = parseFloat(wallet.held_balance || 0) + parseFloat(amount);
    await execute('UPDATE wallets SET held_balance = ? WHERE tenant_id = ?', [newHeld, req.tenantId]);

    // Log transaction
    await execute(
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by, earning_type)
       VALUES (?, ?, 'withdrawal', ?, ?, ?, ?, ?, ?, 'withdrawal')`,
      [wallet.id, req.tenantId, -amount, wallet.balance, wallet.balance, `WD-${result.insertId}`,
       `Withdrawal request #${result.insertId} to ${bank.bank_name}`, req.user?.id || null]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'wallet.withdraw_request', entityType: 'withdrawal', entityId: result.insertId, newValue: { amount, bank_account_id } });

    return res.status(201).json({ success: true, message: 'Withdrawal request submitted', data: { id: result.insertId, amount, status: 'pending' } });
  } catch (err) {
    console.error('Withdrawal error:', err);
    return res.status(500).json({ success: false, message: 'Withdrawal failed' });
  }
});

// GET /api/wallet/withdrawals — list withdrawal requests
router.get('/withdrawals', async (req, res) => {
  try {
    const rows = await query(
      `SELECT w.*, b.bank_name, b.iban, b.account_holder
       FROM withdrawal_requests w
       LEFT JOIN bank_accounts b ON w.bank_account_id = b.id
       WHERE w.tenant_id = ? ORDER BY w.created_at DESC LIMIT 100`,
      [req.tenantId]
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch withdrawals' });
  }
});

// PATCH /api/wallet/withdrawals/:id — approve/reject (admin)
router.patch('/withdrawals/:id', async (req, res) => {
  try {
    const { status, notes } = req.body;
    if (!['approved', 'rejected', 'completed'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Status must be approved, rejected or completed' });
    }
    const [wd] = await query('SELECT * FROM withdrawal_requests WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (!wd) return res.status(404).json({ success: false, message: 'Withdrawal not found' });
    if (wd.status === 'completed' || wd.status === 'rejected') {
      return res.status(409).json({ success: false, message: `Withdrawal already ${wd.status}` });
    }

    const updates = { status };
    if (status === 'approved') { updates.approved_by = req.user?.id; updates.approved_at = new Date(); }
    if (status === 'completed') { updates.completed_at = new Date(); }

    await execute(
      `UPDATE withdrawal_requests SET status=?, notes=CONCAT(COALESCE(notes,''), ?), approved_by=?, approved_at=?, completed_at=?
       WHERE id = ?`,
      [status, notes ? `\n${notes}` : '', updates.approved_by || wd.approved_by || null,
       updates.approved_at || wd.approved_at || null, updates.completed_at || null, req.params.id]
    );

    // On completion or rejection, update wallet
    let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (wallet) {
      if (status === 'completed') {
        // Deduct from balance and release hold
        const newBalance = parseFloat(wallet.balance) - parseFloat(wd.amount);
        const newHeld = Math.max(0, parseFloat(wallet.held_balance || 0) - parseFloat(wd.amount));
        await execute('UPDATE wallets SET balance = ?, held_balance = ? WHERE tenant_id = ?', [newBalance, newHeld, req.tenantId]);
      } else if (status === 'rejected') {
        // Release hold only
        const newHeld = Math.max(0, parseFloat(wallet.held_balance || 0) - parseFloat(wd.amount));
        await execute('UPDATE wallets SET held_balance = ? WHERE tenant_id = ?', [newHeld, req.tenantId]);
      }
    }

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: `withdrawal.${status}`, entityType: 'withdrawal', entityId: parseInt(req.params.id), newValue: { status, amount: wd.amount } });

    return res.json({ success: true, message: `Withdrawal ${status}`, data: { id: wd.id, status } });
  } catch (err) {
    console.error('Withdrawal update error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update withdrawal' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #79 — HOLD / FREEZE WALLET BALANCE
// ═══════════════════════════════════════════════════════════════

// POST /api/wallet/hold — place a hold on funds
router.post('/hold', async (req, res) => {
  try {
    const { amount, reason } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ success: false, message: 'Valid amount required' });

    let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (!wallet) return res.status(400).json({ success: false, message: 'No wallet found' });

    const available = parseFloat(wallet.balance) - parseFloat(wallet.held_balance || 0);
    if (available < parseFloat(amount)) {
      return res.status(400).json({ success: false, message: 'Insufficient available balance for hold' });
    }

    const newHeld = parseFloat(wallet.held_balance || 0) + parseFloat(amount);
    await execute('UPDATE wallets SET held_balance = ? WHERE tenant_id = ?', [newHeld, req.tenantId]);

    await execute(
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
       VALUES (?, ?, 'hold', ?, ?, ?, ?, ?, ?)`,
      [wallet.id, req.tenantId, amount, wallet.balance, wallet.balance, null,
       reason || 'Funds held', req.user?.id || null]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'wallet.hold', entityType: 'wallet', entityId: wallet.id, newValue: { amount, reason } });

    return res.json({ success: true, message: 'Funds held', data: { held_balance: newHeld, available: parseFloat(wallet.balance) - newHeld } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to hold funds' });
  }
});

// POST /api/wallet/release — release held funds
router.post('/release', async (req, res) => {
  try {
    const { amount, reason } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ success: false, message: 'Valid amount required' });

    let [wallet] = await query('SELECT * FROM wallets WHERE tenant_id = ?', [req.tenantId]);
    if (!wallet) return res.status(400).json({ success: false, message: 'No wallet found' });

    const held = parseFloat(wallet.held_balance || 0);
    if (held < parseFloat(amount)) {
      return res.status(400).json({ success: false, message: `Only ${held.toFixed(2)} is held` });
    }

    const newHeld = Math.max(0, held - parseFloat(amount));
    await execute('UPDATE wallets SET held_balance = ? WHERE tenant_id = ?', [newHeld, req.tenantId]);

    await execute(
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by)
       VALUES (?, ?, 'release', ?, ?, ?, ?, ?, ?)`,
      [wallet.id, req.tenantId, amount, wallet.balance, wallet.balance, null,
       reason || 'Funds released', req.user?.id || null]
    );

    return res.json({ success: true, message: 'Funds released', data: { held_balance: newHeld } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to release funds' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #69 — NON-COD SETTLEMENT (credit prepaid earnings into wallet)
// ═══════════════════════════════════════════════════════════════

// POST /api/wallet/settle-prepaid — settle prepaid order earnings
router.post('/settle-prepaid', async (req, res) => {
  try {
    const { order_ids, amount, note } = req.body;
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
      `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, reference, description, created_by, earning_type)
       VALUES (?, ?, 'prepaid_settled', ?, ?, ?, ?, ?, ?, 'prepaid')`,
      [wallet.id, req.tenantId, amount, balanceBefore, balanceAfter,
       order_ids?.length ? `PREPAID-${order_ids.length}` : null,
       note || `Prepaid order earnings settlement`, req.user?.id || null]
    );

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'wallet.settle_prepaid', entityType: 'wallet', entityId: wallet.id, newValue: { amount, order_ids } });

    return res.json({ success: true, data: { balance: balanceAfter }, message: `Settled ${parseFloat(amount).toFixed(2)} in prepaid earnings` });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Prepaid settlement failed' });
  }
});

// ═══════════════════════════════════════════════════════════════
// THE COMPANY CASH BOX (release 1.6d, decisions D82 to D84; lib/cash-box.js). Cashflow's first tab.
// Read: admins and dispatchers (whose role has Cashflow). Start, expenses, deposits, undo, photos: admins only.
// ═══════════════════════════════════════════════════════════════
const cashAdmin = (req, res, next) => (['admin', 'superadmin', 'super_admin'].includes(req.user?.role) || req.user?.permissions?.platform_owner
  ? next() : res.status(403).json({ success: false, code: 'ADMIN_ONLY', message: 'Only admins record cash box moves' }));
const cashFail = (res, err, what) => {
  if (err instanceof CashBoxError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[CashBox] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong with the cash box' });
};
// The folder index.js serves at /uploads (backend/uploads), whatever the process's working folder
const RECEIPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'uploads', 'receipts');
const receiptUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => { try { fs.mkdirSync(RECEIPTS_DIR, { recursive: true }); cb(null, RECEIPTS_DIR); } catch (e) { cb(e); } },
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => (/\.(jpe?g|png|webp)$/i.test(file.originalname) ? cb(null, true) : cb(new CashBoxError(400, 'BAD_PHOTO', 'Only JPG, PNG or WEBP photos'))),
});

// Cashflow · Overview (release 2.1a, Figma C1) and the counts beside Cashflow's tabs (C0): company staff only
const cashflowStaff = (req, res, next) => (['admin', 'dispatcher', 'superadmin', 'super_admin'].includes(req.user?.role) || req.user?.permissions?.platform_owner
  ? next() : res.status(403).json({ success: false, message: 'Not allowed' }));
const isCashAdmin = (u) => ['admin', 'superadmin', 'super_admin'].includes(u?.role) || !!u?.permissions?.platform_owner;
router.get('/overview', cashflowStaff, async (req, res) => {
  try { return res.json({ success: true, data: await cashflowOverview(req.tenantId, { driverPay: isCashAdmin(req.user) }) }); } catch (err) {
    console.error('[Cashflow] overview:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the Cashflow overview' });
  }
});
router.get('/tab-counts', cashflowStaff, async (req, res) => {
  try { return res.json({ success: true, data: await cashflowTabCounts(req.tenantId, { driverPay: isCashAdmin(req.user) }) }); } catch (err) {
    console.error('[Cashflow] tab counts:', err);
    return res.status(500).json({ success: false, message: 'Failed to load the counts' });
  }
});

// GET /api/wallet/cash-box?period=today|7d|30d|all&hub=<id>: the company's cash, or one hub's (release 2.1c, D98)
router.get('/cash-box', async (req, res) => {
  try {
    return res.json({ success: true, data: await cashBox(req.tenantId, { period: String(req.query.period || '7d'), hub: req.query.hub ?? null,
      from: req.query.from ? String(req.query.from) : null, to: req.query.to ? String(req.query.to) : null }) });
  } catch (err) { return cashFail(res, err, 'GET'); }
});

/* ── Hub cash and close the day (release 2.1c, Figma C3, HUBCASH.md D91 to D98) ── */
// GET /api/wallet/hub-cash: the hub cards, the numbers on top, the closings of 14 days and the days not closed
router.get('/hub-cash', cashflowStaff, async (req, res) => {
  try { return res.json({ success: true, data: await hubCash(req.tenantId) }); }
  catch (err) { return cashFail(res, err, 'hub cash'); }
});
// GET /api/wallet/hub-cash/:hub/days/:day: one hub's day before closing it (expected, the hand ins, can it close)
router.get('/hub-cash/:hub/days/:day', cashflowStaff, async (req, res) => {
  try { return res.json({ success: true, data: await dayPreview(req.tenantId, parseInt(req.params.hub, 10) || 0, req.params.day) }); }
  catch (err) { return cashFail(res, err, 'day preview'); }
});
// POST /api/wallet/hub-cash/:hub/days/:day/close { counted, reason, deposit: { bank_account_id, amount, photo_url, reference } | null }
router.post('/hub-cash/:hub/days/:day/close', cashAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const c = await closeDay({ tenantId: req.tenantId, hubId: parseInt(req.params.hub, 10) || 0, day: req.params.day, counted: b.counted, reason: b.reason,
      deposit: b.deposit && typeof b.deposit === 'object' ? b.deposit : null, userId: req.user.id });
    await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'cash_box.close_day', entityType: 'cash_box_closing', entityId: c.id,
      newValue: { hub: c.hub?.name || null, day: c.day, expected: c.expected, counted: c.counted, difference: c.difference, outcome: c.outcome, deposit: c.deposit } });
    return res.status(201).json({ success: true, data: c });
  } catch (err) { return cashFail(res, err, 'close day'); }
});

// POST /api/wallet/cash-box/start { amount, note }: the cash counted in the office now (once)
router.post('/cash-box/start', cashAdmin, async (req, res) => {
  try {
    const id = await startBox(req.tenantId, req.body || {}, req.user.id);
    await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'cash_box.start', entityType: 'cash_box', entityId: id, newValue: { amount: req.body?.amount } });
    return res.status(201).json({ success: true, data: await cashBox(req.tenantId, {}) });
  } catch (err) { return cashFail(res, err, 'start'); }
});

// POST /api/wallet/cash-box/expenses { category, amount, spent_on, note, photo_url } (spent_on: the day it was paid, YYYY-MM-DD, today when none)
router.post('/cash-box/expenses', cashAdmin, async (req, res) => {
  try {
    const e = await addExpense(req.tenantId, req.body || {}, req.user.id);
    await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'cash_box.expense', entityType: 'cash_box', entityId: e.id, newValue: e });
    return res.status(201).json({ success: true, data: e });
  } catch (err) { return cashFail(res, err, 'expense'); }
});

// POST /api/wallet/cash-box/deposits { amount, bank, reference, note, photo_url }
router.post('/cash-box/deposits', cashAdmin, async (req, res) => {
  try {
    const d = await addDeposit(req.tenantId, req.body || {}, req.user.id);
    await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'cash_box.deposit', entityType: 'cash_box', entityId: d.id, newValue: d });
    return res.status(201).json({ success: true, data: d });
  } catch (err) { return cashFail(res, err, 'deposit'); }
});

// POST /api/wallet/cash-box/entries/:id/undo: an expense or deposit recorded by mistake (kept, marked undone)
router.post('/cash-box/entries/:id/undo', cashAdmin, async (req, res) => {
  try {
    const e = await undoEntry(req.tenantId, parseInt(req.params.id) || 0, req.user.id);
    await logAudit({ tenantId: req.tenantId, userId: req.user.id, action: 'cash_box.undo', entityType: 'cash_box', entityId: e.id, oldValue: e });
    return res.json({ success: true, data: e });
  } catch (err) { return cashFail(res, err, 'undo'); }
});

// POST /api/wallet/cash-box/photo (multipart "file"): a receipt or deposit slip photo, then sent as photo_url
router.post('/cash-box/photo', cashAdmin, (req, res) => {
  receiptUpload.single('file')(req, res, (err) => {
    if (err) return cashFail(res, err instanceof CashBoxError ? err : new CashBoxError(400, 'BAD_PHOTO', err.code === 'LIMIT_FILE_SIZE' ? 'The photo is over 8 MB' : 'The photo could not be saved'), 'photo');
    if (!req.file) return res.status(400).json({ success: false, code: 'NO_FILE', message: 'No photo sent' });
    return res.json({ success: true, url: `/uploads/receipts/${req.file.filename}` });
  });
});

// POST /api/wallet/cash-box/export { period, labels }: the period's moves as CSV (labels in the page's language)
router.post('/cash-box/export', async (req, res) => {
  try {
    // Every move of the period (the page shows the latest 500 and says "Export for all of them")
    const box = await cashBox(req.tenantId, { period: String(req.body?.period || '7d'), hub: req.body?.hub ?? null,
      from: req.body?.from ? String(req.body.from) : null, to: req.body?.to ? String(req.body.to) : null, maxRows: null });
    if (!box.started) return res.status(409).json({ success: false, code: 'NOT_STARTED', message: 'The cash box is not started' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="cash-box-${box.period}-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(cashBoxCsv(box, req.body?.labels || {}));
  } catch (err) { return cashFail(res, err, 'export'); }
});

// POST /api/wallet/cash-box/statement-pdf { period, from, to, hub, labels, lang }: the hub's (or the company's) cash
// statement for the period: opening balance, money in and out by kind, every move, closing balance (Velora, Nov 18 2026)
router.post('/cash-box/statement-pdf', cashflowStaff, async (req, res) => {
  try {
    const b = req.body || {};
    const box = await cashBox(req.tenantId, { period: String(b.period || '7d'), hub: b.hub ?? null,
      from: b.from ? String(b.from) : null, to: b.to ? String(b.to) : null, maxRows: null });
    if (!box.started) return res.status(409).json({ success: false, code: 'NOT_STARTED', message: 'The cash box is not started' });
    const [t] = await query('SELECT name FROM tenants WHERE id = ?', [req.tenantId]);
    const pdf = await buildHubStatementPdf({ box, company: t?.name || '', labels: b.labels && typeof b.labels === 'object' ? b.labels : {},
      lang: String(b.lang || 'en').slice(0, 5) });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="cash-statement-${box.from_day || box.period}${box.to_day ? `-${box.to_day}` : ''}.pdf"`);
    return res.send(pdf);
  } catch (err) { return cashFail(res, err, 'statement pdf'); }
});

export default router;
