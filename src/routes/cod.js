import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';

const router = express.Router();
router.use(authMiddleware);

/* ── Ensure cod_settlements table ─────────────────────────── */
async function ensureCODTable(tenantId) {
  await execute(`
    CREATE TABLE IF NOT EXISTS cod_settlements (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id   INT NOT NULL,
      driver_id   INT NOT NULL,
      amount      DECIMAL(12,2) NOT NULL DEFAULT 0,
      order_ids   JSON,
      notes       TEXT,
      status      VARCHAR(20) DEFAULT 'pending',
      settled_by  INT,
      settled_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id),
      INDEX idx_driver (driver_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  // Ensure status column exists (migration for existing tables)
  try {
    const cols = await query("SHOW COLUMNS FROM cod_settlements LIKE 'status'");
    if (!cols.length) {
      await execute("ALTER TABLE cod_settlements ADD COLUMN status VARCHAR(20) DEFAULT 'pending' AFTER notes");
    }
  } catch (_) { /* ignore */ }
}

/* ── Ensure cod_collected column exists on orders ─────────── */
async function ensureCodCollectedColumn() {
  try {
    const cols = await query("SHOW COLUMNS FROM orders LIKE 'cod_collected'");
    if (!cols.length) {
      await execute("ALTER TABLE orders ADD COLUMN cod_collected TINYINT NOT NULL DEFAULT 0 AFTER cod_amount");
    }
    // Fix legacy: delivered COD orders that still have cod_collected=0
    await execute(
      "UPDATE orders SET cod_collected = 1 WHERE payment_method = 'cod' AND status = 'delivered' AND (cod_collected = 0 OR cod_collected IS NULL)"
    ).catch(() => {});
  } catch (e) { /* ignore if column already exists */ }
}

/* ── GET /api/cod — list COD orders ──────────────────────── */
router.get('/', async (req, res) => {
  try {
    await ensureCodCollectedColumn();
    const { status, driver_id, page = 1, limit = 50 } = req.query;
    let where = 'o.tenant_id = ? AND o.payment_method = \'cod\'';
    const params = [req.tenantId];

    if (status === 'pending') {
      where += ' AND (o.cod_collected = 0 OR o.cod_collected IS NULL)';
    } else if (status === 'collected') {
      where += ' AND o.cod_collected = 1';
    } else if (status === 'settled') {
      where += ' AND o.cod_collected = 2';
    }

    if (driver_id) {
      where += ' AND o.driver_id = ?';
      params.push(driver_id);
    }

    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;
    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.cod_amount, o.cod_collected,
              o.status, o.recipient_name, o.recipient_phone, o.recipient_emirate,
              o.created_at, o.delivered_at,
              d.full_name AS driver_name, d.phone AS driver_phone
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE ${where}
       ORDER BY o.created_at DESC
       LIMIT ${lim} OFFSET ${offset}`,
      params
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('GET /cod error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch COD orders' });
  }
});

/* ── GET /api/cod/summary — COD overview per driver ───────── */
router.get('/summary', async (req, res) => {
  try {
    await ensureCodCollectedColumn();
    const rows = await query(
      `SELECT
         d.id AS driver_id,
         d.full_name AS driver_name,
         d.phone AS driver_phone,
         COUNT(o.id) AS total_orders,
         SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
         COALESCE(SUM(o.cod_amount), 0) AS total_cod,
         COALESCE(SUM(CASE WHEN o.status = 'delivered' AND o.cod_collected < 2 THEN o.cod_amount ELSE 0 END), 0) AS collected,
         COALESCE(SUM(CASE WHEN o.status NOT IN ('delivered','failed','returned','cancelled') THEN o.cod_amount ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN o.cod_collected >= 2 THEN o.cod_amount ELSE 0 END), 0) AS settled
       FROM orders o
       INNER JOIN drivers d ON o.driver_id = d.id
       WHERE o.tenant_id = ? AND o.payment_method = 'cod'
       GROUP BY d.id
       ORDER BY pending DESC`,
      [req.tenantId]
    );
    res.json({ success: true, drivers: rows });
  } catch (err) {
    console.error('GET /cod/summary error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch COD summary' });
  }
});

/* ── GET /api/cod/settlements — settlement history ────────── */
router.get('/settlements', async (req, res) => {
  try {
    await ensureCODTable(req.tenantId);
    const rows = await query(
      `SELECT s.*, d.full_name AS driver_name
       FROM cod_settlements s
       LEFT JOIN drivers d ON s.driver_id = d.id
       WHERE s.tenant_id = ?
       ORDER BY s.settled_at DESC
       LIMIT 100`,
      [req.tenantId]
    );
    res.json({ success: true, settlements: rows });
  } catch (err) {
    console.error('GET /cod/settlements error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch settlements' });
  }
});

/* ── POST /api/cod/settle — settle COD for a driver ───────── */
router.post('/settle', async (req, res) => {
  try {
    await ensureCODTable(req.tenantId);
    await ensureCodCollectedColumn();
    const { driver_id, order_ids, amount, notes } = req.body;

    if (!driver_id) {
      return res.status(400).json({ success: false, message: 'driver_id is required' });
    }
    // Reject negative settlement amounts
    if (amount !== undefined && amount !== null && Number(amount) < 0) {
      return res.status(400).json({ success: false, message: 'Settlement amount cannot be negative' });
    }

    // Get all unsettled COD orders for the driver
    // cod_collected: 0 = not collected, 1 = collected by driver, 2 = settled with admin
    // Accept both 0 and 1 for settlement (delivered orders where cash should be with driver)
    let targetOrders;
    if (order_ids && order_ids.length) {
      targetOrders = await query(
        `SELECT id, cod_amount FROM orders
         WHERE tenant_id = ? AND driver_id = ? AND payment_method = 'cod'
           AND cod_collected != 2 AND status = 'delivered'
           AND id IN (${order_ids.map(() => '?').join(',')})`,
        [req.tenantId, driver_id, ...order_ids]
      );
    } else {
      targetOrders = await query(
        `SELECT id, cod_amount FROM orders
         WHERE tenant_id = ? AND driver_id = ? AND payment_method = 'cod'
           AND cod_collected != 2 AND status = 'delivered'`,
        [req.tenantId, driver_id]
      );
    }

    if (!targetOrders.length) {
      return res.status(400).json({ success: false, message: 'No COD orders to settle for this driver' });
    }

    const settledAmount = amount || targetOrders.reduce((sum, o) => sum + Number(o.cod_amount || 0), 0);
    const settledIds = targetOrders.map(o => o.id);

    // Record settlement
    await execute(
      `INSERT INTO cod_settlements (tenant_id, driver_id, amount, order_ids, notes, status, settled_by)
       VALUES (?, ?, ?, ?, ?, 'completed', ?)`,
      [req.tenantId, driver_id, settledAmount, JSON.stringify(settledIds), notes || null, req.user?.id || null]
    );

    // Mark orders as settled (cod_collected = 2)
    if (settledIds.length) {
      await execute(
        `UPDATE orders SET cod_collected = 2
         WHERE tenant_id = ? AND id IN (${settledIds.map(() => '?').join(',')})`,
        [req.tenantId, ...settledIds]
      );
    }

    res.json({
      success: true,
      message: `Settled ${settledAmount.toFixed(2)} for ${settledIds.length} orders`,
      settlement: { driver_id, amount: settledAmount, order_count: settledIds.length },
    });
  } catch (err) {
    console.error('POST /cod/settle error:', err);
    res.status(500).json({ success: false, message: 'Failed to settle COD' });
  }
});

/* ── POST /api/cod/:id/settle — settle a single COD order ─── */
router.post('/:id/settle', async (req, res) => {
  try {
    await ensureCODTable(req.tenantId);
    await ensureCodCollectedColumn();
    const { settlement_method, notes } = req.body;
    const orderId = req.params.id;

    const [order] = await query(
      `SELECT id, cod_amount, driver_id, payment_method, cod_collected
       FROM orders WHERE id = ? AND tenant_id = ? AND payment_method = 'cod'`,
      [orderId, req.tenantId]
    );
    if (!order) {
      return res.status(404).json({ success: false, message: 'COD order not found' });
    }
    if (order.cod_collected >= 2) {
      return res.status(409).json({ success: false, message: 'Order already settled' });
    }

    // Mark as collected (1) then settled (2)
    await execute(
      'UPDATE orders SET cod_collected = 2 WHERE id = ? AND tenant_id = ?',
      [orderId, req.tenantId]
    );

    // Log settlement record
    await execute(
      `INSERT INTO cod_settlements (tenant_id, driver_id, amount, order_ids, notes, status, settled_by)
       VALUES (?, ?, ?, ?, ?, 'completed', ?)`,
      [req.tenantId, order.driver_id || null, order.cod_amount || 0,
       JSON.stringify([parseInt(orderId)]),
       notes ? `${settlement_method || ''}: ${notes}` : (settlement_method || null),
       req.user?.id || null]
    );

    res.json({
      success: true,
      message: `Order #${orderId} COD settled`,
      order_id: parseInt(orderId),
      amount: order.cod_amount,
    });
  } catch (err) {
    console.error('POST /cod/:id/settle error:', err);
    res.status(500).json({ success: false, message: 'Failed to settle COD order' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #67 — SETTLEMENT SCHEDULE MANAGEMENT
// ═══════════════════════════════════════════════════════════════

// GET /api/cod/schedules — list settlement schedules
router.get('/schedules', async (req, res) => {
  try {
    const rows = await query(
      'SELECT * FROM settlement_schedules WHERE tenant_id = ? ORDER BY created_at DESC',
      [req.tenantId]
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch schedules' });
  }
});

// POST /api/cod/schedules — create settlement schedule
router.post('/schedules', async (req, res) => {
  try {
    const { frequency = 'weekly', payment_method = 'bank_transfer' } = req.body;
    const freqDays = { daily: 1, weekly: 7, biweekly: 14, monthly: 30 };
    const nextRun = new Date();
    nextRun.setDate(nextRun.getDate() + (freqDays[frequency] || 7));

    const result = await execute(
      `INSERT INTO settlement_schedules (tenant_id, frequency, next_run, payment_method) VALUES (?, ?, ?, ?)`,
      [req.tenantId, frequency, nextRun, payment_method]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'settlement_schedule.create', entityType: 'settlement_schedule', entityId: result.insertId, newValue: { frequency, payment_method } });
    const [schedule] = await query('SELECT * FROM settlement_schedules WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: schedule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to create schedule' });
  }
});

// PUT /api/cod/schedules/:id
router.put('/schedules/:id', async (req, res) => {
  try {
    const { frequency, payment_method, is_active } = req.body;
    await execute(
      'UPDATE settlement_schedules SET frequency=?, payment_method=?, is_active=? WHERE id=? AND tenant_id=?',
      [frequency || 'weekly', payment_method || 'bank_transfer', is_active !== undefined ? is_active : 1, req.params.id, req.tenantId]
    );
    const [schedule] = await query('SELECT * FROM settlement_schedules WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: schedule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update schedule' });
  }
});

// DELETE /api/cod/schedules/:id
router.delete('/schedules/:id', async (req, res) => {
  try {
    await execute('DELETE FROM settlement_schedules WHERE id=? AND tenant_id=?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Schedule deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete schedule' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #68 — SETTLEMENT APPROVAL WORKFLOW
// ═══════════════════════════════════════════════════════════════

// PATCH /api/cod/settlements/:id/approve — approve/reject settlement
router.patch('/settlements/:id/approve', async (req, res) => {
  try {
    const { action, notes } = req.body; // action: 'approve' | 'reject'
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: 'Action must be approve or reject' });
    }

    const [settlement] = await query(
      'SELECT * FROM cod_settlements WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!settlement) return res.status(404).json({ success: false, message: 'Settlement not found' });

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    await execute(
      'UPDATE cod_settlements SET status = ?, notes = CONCAT(COALESCE(notes,""), ?) WHERE id = ?',
      [newStatus, notes ? `\n[${action}] ${notes}` : '', req.params.id]
    );

    // If rejected, un-settle the orders back to collected status
    if (action === 'reject' && settlement.order_ids) {
      try {
        const orderIds = JSON.parse(settlement.order_ids);
        if (orderIds.length) {
          await execute(
            `UPDATE orders SET cod_collected = 1 WHERE tenant_id = ? AND id IN (${orderIds.map(() => '?').join(',')})`,
            [req.tenantId, ...orderIds]
          );
        }
      } catch (e) { /* ignore parse error */ }
    }

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: `settlement.${action}`, entityType: 'cod_settlement', entityId: parseInt(req.params.id), newValue: { status: newStatus, amount: settlement.amount } });

    return res.json({ success: true, message: `Settlement ${newStatus}`, data: { id: settlement.id, status: newStatus } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update settlement' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #81 — SETTLEMENT EXPORT (CSV / JSON summary)
// ═══════════════════════════════════════════════════════════════

// GET /api/cod/settlements/export — export settlement history
router.get('/settlements/export', async (req, res) => {
  try {
    const { format = 'csv', from_date, to_date } = req.query;

    let dateFilter = '';
    const params = [req.tenantId];
    if (from_date && to_date) {
      dateFilter = ' AND DATE(s.settled_at) BETWEEN ? AND ?';
      params.push(from_date, to_date);
    }

    const rows = await query(
      `SELECT s.id, s.amount, s.settled_at, s.notes, s.status,
              d.full_name as driver_name, d.phone as driver_phone,
              s.order_ids
       FROM cod_settlements s
       LEFT JOIN drivers d ON s.driver_id = d.id
       WHERE s.tenant_id = ?${dateFilter}
       ORDER BY s.settled_at DESC`,
      params
    );

    if (format === 'csv') {
      const header = 'ID,Driver,Phone,Amount,Status,Date,Orders,Notes\n';
      const csvRows = rows.map(r =>
        `${r.id},"${r.driver_name || ''}","${r.driver_phone || ''}",${r.amount},${r.status || 'completed'},"${r.settled_at}","${r.order_ids || ''}","${(r.notes || '').replace(/"/g, '""')}"`
      ).join('\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="settlements.csv"');
      return res.send(header + csvRows);
    }

    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to export settlements' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #109 — LATE SETTLEMENT PENALTY CHECK
// ═══════════════════════════════════════════════════════════════

// POST /api/cod/check-late-penalties — check and apply late fees
router.post('/check-late-penalties', async (req, res) => {
  try {
    // Get late fee config from settings
    const [lateFeeConfig] = await query(
      "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'late_settlement_fee_pct'",
      [req.tenantId]
    );
    const lateFeeRate = lateFeeConfig ? parseFloat(lateFeeConfig.value) || 0 : 0;
    if (lateFeeRate <= 0) {
      return res.json({ success: true, message: 'Late fee not configured', penalties_applied: 0 });
    }

    // Get overdue COD orders (delivered > 3 days ago, still not settled)
    const overdueOrders = await query(
      `SELECT id, cod_amount, delivered_at FROM orders
       WHERE tenant_id = ? AND payment_method = 'cod' AND status = 'delivered'
       AND cod_collected < 2 AND delivered_at < DATE_SUB(NOW(), INTERVAL 3 DAY)`,
      [req.tenantId]
    );

    let penaltiesApplied = 0;
    for (const order of overdueOrders) {
      const daysLate = Math.floor((Date.now() - new Date(order.delivered_at).getTime()) / (1000 * 60 * 60 * 24)) - 3;
      if (daysLate > 0) {
        const penalty = Math.round(parseFloat(order.cod_amount) * (lateFeeRate / 100) * daysLate * 100) / 100;
        // Log the penalty (don't deduct automatically, just flag)
        await logAudit({ tenantId: req.tenantId, action: 'settlement.late_penalty', entityType: 'order', entityId: order.id,
          newValue: { days_late: daysLate, penalty_amount: penalty, rate: lateFeeRate } });
        penaltiesApplied++;
      }
    }

    return res.json({ success: true, message: `Checked ${overdueOrders.length} overdue orders`, penalties_applied: penaltiesApplied });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to check late penalties' });
  }
});

export default router;
