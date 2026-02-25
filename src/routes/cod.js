import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';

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
      settled_by  INT,
      settled_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant (tenant_id),
      INDEX idx_driver (driver_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

/* ── Ensure cod_collected column exists on orders ─────────── */
async function ensureCodCollectedColumn() {
  try {
    const cols = await query("SHOW COLUMNS FROM orders LIKE 'cod_collected'");
    if (!cols.length) {
      await execute("ALTER TABLE orders ADD COLUMN cod_collected TINYINT NOT NULL DEFAULT 0 AFTER cod_amount");
    }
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
         COALESCE(SUM(CASE WHEN o.cod_collected = 1 THEN o.cod_amount ELSE 0 END), 0) AS collected,
         COALESCE(SUM(CASE WHEN o.cod_collected = 0 OR o.cod_collected IS NULL THEN o.cod_amount ELSE 0 END), 0) AS pending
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
      `INSERT INTO cod_settlements (tenant_id, driver_id, amount, order_ids, notes, settled_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [req.tenantId, driver_id, settledAmount, JSON.stringify(settledIds), notes || null, req.user?.id || null]
    );

    // Mark orders as settled (optional: add cod_settled column or use a flag)
    // For now we mark cod_collected = 2 to indicate "settled"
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
      `INSERT INTO cod_settlements (tenant_id, driver_id, amount, order_ids, notes, settled_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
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

export default router;
