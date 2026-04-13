/**
 * Packages Routes — Enterprise Package-Level Tracking
 *
 * Implements the Order → Package → Stop → Barcode model used by
 * Aramex, DHL, Fetchr, and other enterprise logistics platforms.
 *
 * Each order can contain 1..N packages.  Each package is the atomic
 * trackable/scannable unit with its own barcode, recipient, destination,
 * weight, status, and proof-of-delivery.
 *
 * Mounted at: /api/packages
 *
 * Endpoints:
 *   POST   /api/packages/                           — Create packages for an order
 *   GET    /api/packages/order/:orderId              — List packages in an order
 *   GET    /api/packages/:id                         — Get single package detail
 *   PUT    /api/packages/:id                         — Update a package
 *   DELETE /api/packages/:id                         — Remove a pending package
 *   PATCH  /api/packages/:id/status                  — Update package status (driver/ops)
 *   POST   /api/packages/:id/scan                    — Log a scan event for a package
 *   GET    /api/packages/scan/:barcode               — Lookup package by barcode scan
 *   GET    /api/packages/:id/barcode                 — Generate barcode SVG
 *   POST   /api/packages/order/:orderId/auto-stops   — Auto-generate stops from packages
 *   GET    /api/packages/:id/label                   — Generate shipping label PDF for one package
 *   POST   /api/packages/labels                      — Batch shipping label PDF for multiple packages
 */

import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { notifyPackageStatus } from '../lib/notify.js';

const router = express.Router();
router.use(authMiddleware);

const UPLOADS_DIR = path.resolve('uploads');
const ensureDir = (dir) => { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); };
ensureDir(path.join(UPLOADS_DIR, 'signatures'));

async function saveBase64Signature(base64DataUrl, id) {
  const base64Data = String(base64DataUrl || '').replace(/^data:image\/\w+;base64,/, '');
  const buf = Buffer.from(base64Data, 'base64');
  if (!buf.length) throw new Error('Invalid signature data');
  if (buf.length > 5 * 1024 * 1024) throw new Error('Signature too large (max 5MB)');

  const filename = `pkg_sig_${id}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.png`;
  const localPath = path.join(UPLOADS_DIR, 'signatures', filename);
  fs.writeFileSync(localPath, buf);
  return `/uploads/signatures/${filename}`;
}

/* ═══════════════════════════════════════════════════════════════
   SCHEMA BOOTSTRAP — idempotent, runs once at startup
   ═══════════════════════════════════════════════════════════════ */
async function ensurePackagesSchema() {
  // 1. packages table
  await execute(`
    CREATE TABLE IF NOT EXISTS packages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      order_id INT NOT NULL,
      barcode VARCHAR(60) NOT NULL,
      tracking_number VARCHAR(60) NOT NULL,
      sequence INT NOT NULL DEFAULT 1,
      recipient_name VARCHAR(255),
      recipient_phone VARCHAR(50),
      recipient_email VARCHAR(255),
      address TEXT,
      area VARCHAR(100),
      emirate VARCHAR(100) DEFAULT 'Dubai',
      lat DECIMAL(10,8) DEFAULT NULL,
      lng DECIMAL(11,8) DEFAULT NULL,
      weight_kg DECIMAL(8,3) DEFAULT NULL,
      dimensions VARCHAR(100),
      category ENUM('parcel','document','food','grocery','medicine','electronics','fragile','other') DEFAULT 'parcel',
      description TEXT,
      special_instructions TEXT,
      cod_amount DECIMAL(10,2) DEFAULT 0.00,
      cod_collected TINYINT DEFAULT 0,
      delivery_fee DECIMAL(10,2) DEFAULT 0.00,
      status ENUM('created','warehouse_in','assigned','picked_up','in_transit','out_for_delivery','delivered','failed','returned','cancelled') DEFAULT 'created',
      picked_up_at TIMESTAMP NULL DEFAULT NULL,
      in_transit_at TIMESTAMP NULL DEFAULT NULL,
      delivered_at TIMESTAMP NULL DEFAULT NULL,
      failed_at TIMESTAMP NULL DEFAULT NULL,
      returned_at TIMESTAMP NULL DEFAULT NULL,
      failure_reason TEXT,
      signature_url VARCHAR(500),
      proof_photo_url VARCHAR(500),
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_barcode (barcode),
      UNIQUE KEY uk_tracking_number (tracking_number),
      INDEX idx_pkg_tenant (tenant_id),
      INDEX idx_pkg_order (order_id),
      INDEX idx_pkg_status (status),
      INDEX idx_pkg_recipient_phone (recipient_phone),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // 2. package_sequences table
  await execute(`
    CREATE TABLE IF NOT EXISTS package_sequences (
      tenant_id INT NOT NULL PRIMARY KEY,
      last_sequence INT NOT NULL DEFAULT 0,
      tenant_code VARCHAR(10) NOT NULL DEFAULT '',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // 3. Add package_id column to order_stops (if not exists)
  try {
    await execute(`ALTER TABLE order_stops ADD COLUMN package_id INT NULL AFTER order_id`);
  } catch (_) { /* column already exists */ }
  try {
    await execute(`ALTER TABLE order_stops ADD INDEX idx_stops_package (package_id)`);
  } catch (_) { /* index already exists */ }

  // 4. Add package_id column to order_scan_logs (if not exists)
  try {
    await execute(`ALTER TABLE order_scan_logs ADD COLUMN package_id INT NULL AFTER order_id`);
  } catch (_) { /* column already exists */ }
  try {
    await execute(`ALTER TABLE order_scan_logs ADD INDEX idx_scan_package (package_id)`);
  } catch (_) { /* index already exists */ }

  // 5. Add total_packages column to orders (if not exists)
  try {
    await execute(`ALTER TABLE orders ADD COLUMN total_packages INT DEFAULT 0 AFTER total_stops`);
  } catch (_) { /* column already exists */ }
  try {
    await execute(`ALTER TABLE orders ADD COLUMN delivered_packages INT DEFAULT 0 AFTER total_packages`);
  } catch (_) { /* column already exists */ }
  try {
    await execute(`ALTER TABLE orders ADD COLUMN master_tracking VARCHAR(60) NULL AFTER tracking_token`);
  } catch (_) { /* column already exists */ }
  try {
    await execute(`ALTER TABLE orders ADD INDEX idx_master_tracking (master_tracking)`);
  } catch (_) { /* index already exists */ }

  // 6. package_status_logs table — per-package status change history
  await execute(`
    CREATE TABLE IF NOT EXISTS package_status_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      package_id INT NOT NULL,
      order_id INT NOT NULL,
      tenant_id INT NOT NULL,
      status VARCHAR(30) NOT NULL,
      changed_by INT NULL,
      note TEXT,
      lat DECIMAL(10,8) NULL,
      lng DECIMAL(11,8) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_psl_package (package_id),
      INDEX idx_psl_order (order_id),
      INDEX idx_psl_tenant (tenant_id),
      FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE CASCADE,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // 7. Add package_id column to pregenerated_tokens (if not exists)
  try {
    await execute(`ALTER TABLE pregenerated_tokens ADD COLUMN package_id INT NULL AFTER order_id`);
  } catch (_) { /* column already exists */ }
  try {
    await execute(`ALTER TABLE pregenerated_tokens ADD INDEX idx_pregen_pkg (package_id)`);
  } catch (_) { /* index already exists */ }
}

ensurePackagesSchema().catch(e => console.error('Packages schema init:', e.message));


/* ═══════════════════════════════════════════════════════════════
   TRACKING NUMBER GENERATION
   Format:  {ORDER_TRACKING}-{SEQUENCE}
   Example: TRS-AB12CD34-1, TRS-AB12CD34-2, TRS-AB12CD34-3
   
   For standalone generation (pre-order):
   Format: PKG-{TENANT_CODE}-{0000001}
   ═══════════════════════════════════════════════════════════════ */
async function generatePackageTracking(tenantId, orderTrackingToken, sequence) {
  // If the order has a tracking token, derive child tracking numbers
  if (orderTrackingToken) {
    const barcode = `${orderTrackingToken}-${sequence}`;
    return { barcode, tracking_number: barcode };
  }

  // Fallback: generate sequential package tracking number
  const [tenant] = await query('SELECT id, name FROM tenants WHERE id = ?', [tenantId]);
  const tenantCode = (tenant?.name || 'TRS').replace(/[^A-Z0-9]/gi, '').substring(0, 5).toUpperCase() || 'TRS';

  await execute(
    `INSERT INTO package_sequences (tenant_id, last_sequence, tenant_code)
     VALUES (?, LAST_INSERT_ID(1), ?)
     ON DUPLICATE KEY UPDATE last_sequence = LAST_INSERT_ID(last_sequence + 1), tenant_code = VALUES(tenant_code)`,
    [tenantId, tenantCode]
  );
  const [seq] = await query('SELECT LAST_INSERT_ID() as last_sequence');
  const seqNum = String(seq.last_sequence).padStart(7, '0');
  const barcode = `PKG-${tenantCode}-${seqNum}`;
  return { barcode, tracking_number: barcode };
}


/* ═══════════════════════════════════════════════════════════════
   Helper: Sync order-level package counters
   ═══════════════════════════════════════════════════════════════ */
async function syncOrderPackageCounts(orderId) {
  const [total] = await query(
    'SELECT COUNT(*) as cnt FROM packages WHERE order_id = ?',
    [orderId]
  );
  const [delivered] = await query(
    "SELECT COUNT(*) as cnt FROM packages WHERE order_id = ? AND status = 'delivered'",
    [orderId]
  );
  await execute(
    'UPDATE orders SET total_packages = ?, delivered_packages = ? WHERE id = ?',
    [total.cnt, delivered.cnt, orderId]
  );
  return { total: total.cnt, delivered: delivered.cnt };
}


/* ═══════════════════════════════════════════════════════════════
   Helper: Compute partial delivery status for the order
   If all packages delivered → order = delivered
   If some delivered, some failed → order stays in_transit (partial)
   ═══════════════════════════════════════════════════════════════ */
async function evaluateOrderStatus(orderId, tenantId) {
  const pkgs = await query(
    'SELECT status FROM packages WHERE order_id = ?',
    [orderId]
  );
  if (!pkgs.length) return null;

  const statuses = pkgs.map(p => p.status);
  const allDelivered = statuses.every(s => s === 'delivered');
  const allTerminal = statuses.every(s => ['delivered', 'failed', 'returned', 'cancelled'].includes(s));
  const someDelivered = statuses.some(s => s === 'delivered');

  if (allDelivered) {
    // All packages delivered → mark order delivered
    await execute(
      "UPDATE orders SET status = 'delivered', delivered_at = NOW() WHERE id = ? AND tenant_id = ? AND status NOT IN ('delivered','cancelled')",
      [orderId, tenantId]
    );
    await execute(
      "INSERT INTO order_status_logs (order_id, status, note) VALUES (?, 'delivered', 'All packages delivered')",
      [orderId]
    );
    return 'delivered';
  }

  if (allTerminal && !allDelivered) {
    // Mix of delivered/failed/returned — partial delivery, keep as failed or returned
    const hasFailed = statuses.includes('failed');
    const newStatus = hasFailed ? 'failed' : 'returned';
    await execute(
      `UPDATE orders SET status = ? WHERE id = ? AND tenant_id = ? AND status NOT IN ('delivered','cancelled')`,
      [newStatus, orderId, tenantId]
    );
    await execute(
      `INSERT INTO order_status_logs (order_id, status, note) VALUES (?, ?, ?)`,
      [orderId, newStatus, `Partial delivery: ${statuses.filter(s => s === 'delivered').length}/${pkgs.length} delivered`]
    );
    return newStatus;
  }

  return null; // not all packages at terminal state yet
}


/* ═══════════════════════════════════════════════════════════════
   1. POST /api/packages/
      Create one or more packages for an order.
      Body: {
        order_id: number,
        packages: [{
          recipient_name, recipient_phone, address, area?, emirate?,
          lat?, lng?, weight_kg?, dimensions?, category?, description?,
          special_instructions?, cod_amount?, delivery_fee?, notes?
        }]
      }
   ═══════════════════════════════════════════════════════════════ */
router.post('/', async (req, res) => {
  try {
    const { order_id, packages: pkgList } = req.body;
    if (!order_id) {
      return res.status(400).json({ success: false, message: 'order_id is required' });
    }
    if (!Array.isArray(pkgList) || !pkgList.length) {
      return res.status(400).json({ success: false, message: 'packages array is required (at least 1)' });
    }

    // Verify order exists and belongs to this tenant
    const [order] = await query(
      'SELECT id, tenant_id, tracking_token, status FROM orders WHERE id = ? AND tenant_id = ?',
      [order_id, req.tenantId]
    );
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Get current max sequence for this order
    const [maxSeq] = await query(
      'SELECT COALESCE(MAX(sequence), 0) as maxSeq FROM packages WHERE order_id = ?',
      [order_id]
    );
    let seq = maxSeq.maxSeq;

    // Set master tracking on order if not set
    if (!order.master_tracking) {
      const masterTracking = order.tracking_token || `TRX-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      await execute(
        'UPDATE orders SET master_tracking = ? WHERE id = ? AND tenant_id = ?',
        [masterTracking, order_id, req.tenantId]
      );
    }

    // Reload to get master_tracking
    const [refreshedOrder] = await query(
      'SELECT tracking_token, master_tracking FROM orders WHERE id = ?', [order_id]
    );
    const masterToken = refreshedOrder.master_tracking || refreshedOrder.tracking_token;

    const created = [];
    for (const pkg of pkgList) {
      seq++;
      const { barcode, tracking_number } = await generatePackageTracking(
        req.tenantId, masterToken, seq
      );

      const result = await execute(
        `INSERT INTO packages (
          tenant_id, order_id, barcode, tracking_number, sequence,
          recipient_name, recipient_phone, recipient_email,
          address, area, emirate, lat, lng,
          weight_kg, dimensions, category, description, special_instructions,
          cod_amount, delivery_fee, payment_method, discount, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.tenantId, order_id, barcode, tracking_number, seq,
          pkg.recipient_name || null, pkg.recipient_phone || null, pkg.recipient_email || null,
          pkg.recipient_address || pkg.address || null,
          pkg.recipient_area || pkg.area || null,
          pkg.recipient_emirate || pkg.emirate || 'Dubai',
          pkg.recipient_lat || pkg.lat || null,
          pkg.recipient_lng || pkg.lng || null,
          pkg.weight_kg ? parseFloat(pkg.weight_kg) : null,
          pkg.dimensions || null,
          pkg.category || 'parcel',
          pkg.description || null,
          pkg.special_instructions || null,
          parseFloat(pkg.cod_amount) || 0,
          parseFloat(pkg.delivery_fee) || 0,
          pkg.payment_method || 'cod',
          parseFloat(pkg.discount) || 0,
          pkg.notes || null,
        ]
      );

      const [insertedPkg] = await query('SELECT * FROM packages WHERE id = ?', [result.insertId]);
      created.push(insertedPkg);
    }

    // Sync order counters
    const counts = await syncOrderPackageCounts(order_id);

    return res.status(201).json({
      success: true,
      message: `Created ${created.length} package(s)`,
      data: {
        master_tracking: masterToken,
        total_packages: counts.total,
        packages: created,
      },
    });
  } catch (err) {
    console.error('[Packages] Create error:', err);
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'Duplicate barcode/tracking number. Please try again.' });
    }
    return res.status(500).json({ success: false, message: 'Failed to create packages' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   2. GET /api/packages/order/:orderId
      List all packages for an order
   ═══════════════════════════════════════════════════════════════ */
router.get('/order/:orderId', async (req, res) => {
  try {
    const [order] = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.master_tracking, o.status,
              o.total_packages, o.delivered_packages,
              o.sender_name, o.sender_phone, o.sender_address,
              DATE_ADD(o.created_at, INTERVAL 4 HOUR) AS created_at,
              DATE_ADD(o.scheduled_at, INTERVAL 4 HOUR) AS scheduled_at,
              DATE_ADD(COALESCE(oa.assigned_at, osl.created_at, o.created_at), INTERVAL 4 HOUR) AS assigned_at
       FROM orders o
       LEFT JOIN order_assignments oa ON oa.order_id = o.id AND oa.driver_id = o.driver_id AND oa.is_current = TRUE
       LEFT JOIN (SELECT order_id, MIN(created_at) AS created_at FROM order_status_logs WHERE status = 'assigned' GROUP BY order_id) osl ON osl.order_id = o.id
       WHERE o.id = ? AND o.tenant_id = ?`,
      [req.params.orderId, req.tenantId]
    );
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const packages = await query(
      'SELECT * FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
      [req.params.orderId, req.tenantId]
    );

    return res.json({
      success: true,
      data: {
        order,
        packages,
        summary: {
          total: packages.length,
          delivered: packages.filter(p => p.status === 'delivered').length,
          failed: packages.filter(p => p.status === 'failed').length,
          in_progress: packages.filter(p => !['delivered', 'failed', 'returned', 'cancelled'].includes(p.status)).length,
        },
      },
    });
  } catch (err) {
    console.error('[Packages] List error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch packages' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   3. GET /api/packages/scan/:barcode
      Lookup a package by barcode (driver scanner)
   ═══════════════════════════════════════════════════════════════ */
router.get('/scan/:barcode', async (req, res) => {
  try {
    const barcode = req.params.barcode.trim().toUpperCase();

    const [pkg] = await query(
      `SELECT p.*, o.order_number, o.tracking_token, o.master_tracking,
              o.sender_name, o.sender_phone, o.sender_address,
              o.driver_id, o.status as order_status,
              d.full_name as driver_name
       FROM packages p
       JOIN orders o ON p.order_id = o.id
       LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE (p.barcode = ? OR p.tracking_number = ?) AND p.tenant_id = ?`,
      [barcode, barcode, req.tenantId]
    );

    if (!pkg) {
      return res.status(404).json({ success: false, message: 'No package found for this barcode' });
    }

    // Also get sibling packages count
    const [siblings] = await query(
      'SELECT COUNT(*) as cnt FROM packages WHERE order_id = ? AND id != ?',
      [pkg.order_id, pkg.id]
    );

    return res.json({
      success: true,
      data: {
        ...pkg,
        sibling_count: siblings.cnt,
      },
    });
  } catch (err) {
    console.error('[Packages] Scan lookup error:', err);
    return res.status(500).json({ success: false, message: 'Scan lookup failed' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   4. GET /api/packages/:id
      Get single package detail with scan logs
   ═══════════════════════════════════════════════════════════════ */
router.get('/:id', async (req, res) => {
  try {
    const [pkg] = await query(
      `SELECT p.*, o.order_number, o.tracking_token, o.master_tracking,
              o.sender_name, o.sender_phone, o.sender_address,
              o.driver_id, o.status as order_status
       FROM packages p
       JOIN orders o ON p.order_id = o.id
       WHERE p.id = ? AND p.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!pkg) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }

    // Get scan logs for this package
    const scanLogs = await query(
      `SELECT * FROM order_scan_logs WHERE package_id = ? ORDER BY scanned_at DESC LIMIT 50`,
      [req.params.id]
    ).catch(() => []);

    // Get the linked stop (if any)
    const [stop] = await query(
      'SELECT * FROM order_stops WHERE package_id = ? LIMIT 1',
      [req.params.id]
    ).catch(() => [null]);

    return res.json({
      success: true,
      data: { ...pkg, scan_logs: scanLogs, stop: stop || null },
    });
  } catch (err) {
    console.error('[Packages] Get error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch package' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   5. PUT /api/packages/:id
      Update package details (only when status allows)
   ═══════════════════════════════════════════════════════════════ */
router.put('/:id', async (req, res) => {
  try {
    const [pkg] = await query(
      'SELECT * FROM packages WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!pkg) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }
    // Only allow edits on packages not yet in transit
    const editableStatuses = ['created', 'warehouse_in', 'assigned'];
    if (!editableStatuses.includes(pkg.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot edit package in "${pkg.status}" status. Editable statuses: ${editableStatuses.join(', ')}`,
      });
    }

    const {
      recipient_name, recipient_phone, recipient_email,
      address, area, emirate, lat, lng,
      weight_kg, dimensions, category, description, special_instructions,
      cod_amount, delivery_fee, notes,
    } = req.body;

    await execute(
      `UPDATE packages SET
        recipient_name = COALESCE(?, recipient_name),
        recipient_phone = COALESCE(?, recipient_phone),
        recipient_email = COALESCE(?, recipient_email),
        address = COALESCE(?, address),
        area = COALESCE(?, area),
        emirate = COALESCE(?, emirate),
        lat = COALESCE(?, lat),
        lng = COALESCE(?, lng),
        weight_kg = COALESCE(?, weight_kg),
        dimensions = COALESCE(?, dimensions),
        category = COALESCE(?, category),
        description = COALESCE(?, description),
        special_instructions = COALESCE(?, special_instructions),
        cod_amount = COALESCE(?, cod_amount),
        delivery_fee = COALESCE(?, delivery_fee),
        notes = COALESCE(?, notes)
       WHERE id = ?`,
      [
        recipient_name ?? null, recipient_phone ?? null, recipient_email ?? null,
        address ?? null, area ?? null, emirate ?? null,
        lat ?? null, lng ?? null,
        weight_kg != null ? parseFloat(weight_kg) : null,
        dimensions ?? null, category ?? null,
        description ?? null, special_instructions ?? null,
        cod_amount != null ? parseFloat(cod_amount) : null,
        delivery_fee != null ? parseFloat(delivery_fee) : null,
        notes ?? null,
        req.params.id,
      ]
    );

    const [updated] = await query('SELECT * FROM packages WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: updated });
  } catch (err) {
    console.error('[Packages] Update error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update package' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   6. DELETE /api/packages/:id
      Remove a package (only created/warehouse_in status)
   ═══════════════════════════════════════════════════════════════ */
router.delete('/:id', async (req, res) => {
  try {
    const [pkg] = await query(
      'SELECT * FROM packages WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!pkg) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }
    if (!['created', 'warehouse_in'].includes(pkg.status)) {
      return res.status(400).json({ success: false, message: 'Can only delete packages in created or warehouse_in status' });
    }

    // Delete any linked stops
    await execute('DELETE FROM order_stops WHERE package_id = ?', [req.params.id]);
    // Delete package
    await execute('DELETE FROM packages WHERE id = ?', [req.params.id]);

    // Re-sequence remaining packages
    const remaining = await query(
      'SELECT id FROM packages WHERE order_id = ? ORDER BY sequence ASC',
      [pkg.order_id]
    );
    for (let i = 0; i < remaining.length; i++) {
      await execute('UPDATE packages SET sequence = ? WHERE id = ?', [i + 1, remaining[i].id]);
    }

    // Sync counts
    await syncOrderPackageCounts(pkg.order_id);

    return res.json({ success: true, message: 'Package removed' });
  } catch (err) {
    console.error('[Packages] Delete error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete package' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   7. PATCH /api/packages/:id/status
      Update package status (driver/ops workflow)
      Body: { status, failure_reason?, notes?, lat?, lng?,
              signature_url?, proof_photo_url?, cod_collected? }
   ═══════════════════════════════════════════════════════════════ */
const PKG_TRANSITIONS = {
  created:          ['warehouse_in', 'assigned', 'picked_up', 'cancelled'],
  warehouse_in:     ['assigned', 'picked_up', 'cancelled'],
  assigned:         ['picked_up', 'cancelled'],
  picked_up:        ['in_transit', 'failed', 'returned'],
  in_transit:       ['out_for_delivery', 'delivered', 'failed', 'returned'],
  out_for_delivery: ['delivered', 'failed', 'returned'],
  delivered:        [],
  failed:           ['returned', 'created'],  // allow retry via reset to created
  returned:         [],
  cancelled:        ['created'],              // allow reactivation
};

router.patch('/:id/status', async (req, res) => {
  try {
    const { status, failure_reason, notes, lat, lng, signature_url, proof_photo_url, cod_collected, signature } = req.body;
    if (!status) {
      return res.status(400).json({ success: false, message: 'status is required' });
    }

    const [pkg] = await query(
      'SELECT p.*, o.tenant_id as order_tenant_id, o.order_number FROM packages p JOIN orders o ON p.order_id = o.id WHERE p.id = ? AND p.tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!pkg) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }

    const resolvedSignatureUrl = signature_url || (signature ? await saveBase64Signature(signature, pkg.id) : null);

    // Validate transition
    const allowed = PKG_TRANSITIONS[pkg.status] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change package from "${pkg.status}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`,
      });
    }

    // Build update
    const sets = ['status = ?'];
    const vals = [status];

    if (status === 'picked_up') { sets.push('picked_up_at = NOW()'); }
    if (status === 'in_transit') { sets.push('in_transit_at = NOW()'); }
    if (status === 'delivered') {
      sets.push('delivered_at = NOW()');
      if (pkg.cod_amount > 0) { sets.push('cod_collected = 1'); }
    }
    if (status === 'failed') {
      sets.push('failed_at = NOW()');
      if (failure_reason) { sets.push('failure_reason = ?'); vals.push(failure_reason); }
    }
    if (status === 'returned') { sets.push('returned_at = NOW()'); }
    if (status === 'created') {
      // Reset — clear all timestamps
      sets.push('picked_up_at = NULL, in_transit_at = NULL, delivered_at = NULL, failed_at = NULL, returned_at = NULL, failure_reason = NULL');
    }
    if (resolvedSignatureUrl) { sets.push('signature_url = ?'); vals.push(resolvedSignatureUrl); }
    if (proof_photo_url) { sets.push('proof_photo_url = ?'); vals.push(proof_photo_url); }
    if (notes) { sets.push('notes = ?'); vals.push(notes); }
    if (cod_collected !== undefined) { sets.push('cod_collected = ?'); vals.push(cod_collected ? 1 : 0); }

    vals.push(req.params.id);
    await execute(`UPDATE packages SET ${sets.join(', ')} WHERE id = ?`, vals);

    if (resolvedSignatureUrl) {
      await execute(
        'UPDATE orders SET signature_url = COALESCE(signature_url, ?) WHERE id = ? AND tenant_id = ?',
        [resolvedSignatureUrl, pkg.order_id, req.tenantId]
      ).catch(() => {});
    }

    // Log scan event
    await execute(
      `INSERT INTO order_scan_logs (order_id, package_id, tenant_id, scanned_by, scan_type, lat, lng, note, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [pkg.order_id, pkg.id, req.tenantId, req.user?.id || null, `status_${status}`, lat || null, lng || null, notes || `Package status → ${status}`]
    ).catch(() => {}); // non-blocking

    // Log package status change
    await execute(
      `INSERT INTO package_status_logs (package_id, order_id, tenant_id, status, changed_by, note, lat, lng)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [pkg.id, pkg.order_id, req.tenantId, status, req.user?.id || null, notes || `Package status → ${status}`, lat || null, lng || null]
    ).catch(() => {}); // non-blocking

    // Sync order counters
    const counts = await syncOrderPackageCounts(pkg.order_id);

    // Evaluate if all packages reached terminal state → auto-update order
    const orderStatus = await evaluateOrderStatus(pkg.order_id, req.tenantId);

    // Per-package notification (non-blocking)
    const [parentOrder] = await query(
      'SELECT id, order_number, tracking_token, master_tracking, recipient_name, recipient_phone, driver_id FROM orders WHERE id = ?',
      [pkg.order_id]
    ).catch(() => [null]);
    if (parentOrder) {
      notifyPackageStatus({
        order: parentOrder, pkg: { ...pkg, status },
        newStatus: status, tenantId: req.tenantId,
        changedBy: req.user?.id,
        delivered: counts.delivered, total: counts.total,
      }).catch(() => {});
    }

    const [updated] = await query('SELECT * FROM packages WHERE id = ?', [req.params.id]);
    return res.json({
      success: true,
      data: updated,
      order_status_updated: orderStatus,
      progress: { delivered: counts.delivered, total: counts.total },
    });
  } catch (err) {
    console.error('[Packages] Status error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update package status' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   8. POST /api/packages/:id/scan
      Log a barcode scan event for a package
      Body: { scan_type, lat?, lng?, note? }
      scan_types: driver_scan, warehouse_in, warehouse_out,
                  pickup_scan, delivery_scan, return_scan
   ═══════════════════════════════════════════════════════════════ */
router.post('/:id/scan', async (req, res) => {
  try {
    const { scan_type = 'driver_scan', lat, lng, note } = req.body;

    const [pkg] = await query(
      'SELECT p.*, o.order_number, o.status as order_status FROM packages p JOIN orders o ON p.order_id = o.id WHERE p.id = ? AND p.tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!pkg) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }

    // Log the scan
    await execute(
      `INSERT INTO order_scan_logs (order_id, package_id, tenant_id, scanned_by, scan_type, lat, lng, note, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [pkg.order_id, pkg.id, req.tenantId, req.user?.id || null, scan_type, lat || null, lng || null, note || null]
    );

    // Auto-status transitions
    const autoTransitions = {
      warehouse_in:   { from: ['created'],                        to: 'warehouse_in' },
      pickup_scan:    { from: ['created', 'warehouse_in', 'assigned'], to: 'picked_up' },
      delivery_scan:  { from: ['in_transit', 'out_for_delivery'], to: 'delivered' },
      return_scan:    { from: ['failed'],                         to: 'returned' },
    };

    let newStatus = null;
    if (autoTransitions[scan_type]) {
      const t = autoTransitions[scan_type];
      if (t.from.includes(pkg.status)) {
        newStatus = t.to;
        const sets = ['status = ?'];
        const vals = [newStatus];
        if (newStatus === 'picked_up') sets.push('picked_up_at = NOW()');
        if (newStatus === 'delivered') { sets.push('delivered_at = NOW()'); if (pkg.cod_amount > 0) sets.push('cod_collected = 1'); }
        if (newStatus === 'returned') sets.push('returned_at = NOW()');
        vals.push(pkg.id);
        await execute(`UPDATE packages SET ${sets.join(', ')} WHERE id = ?`, vals);

        // Reevaluate order
        await syncOrderPackageCounts(pkg.order_id);
        await evaluateOrderStatus(pkg.order_id, req.tenantId);
      }
    }

    return res.json({
      success: true,
      data: {
        package_id: pkg.id,
        barcode: pkg.barcode,
        order_number: pkg.order_number,
        scan_type,
        new_status: newStatus,
      },
      message: newStatus ? `Scanned – package status updated to ${newStatus}` : 'Scan logged',
    });
  } catch (err) {
    console.error('[Packages] Scan error:', err);
    return res.status(500).json({ success: false, message: 'Scan failed' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   9. POST /api/packages/order/:orderId/auto-stops
      Auto-generate delivery stops from packages in an order.
      Each package with a unique address becomes a stop.
   ═══════════════════════════════════════════════════════════════ */
router.post('/order/:orderId/auto-stops', async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id, tenant_id FROM orders WHERE id = ? AND tenant_id = ?',
      [req.params.orderId, req.tenantId]
    );
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const packages = await query(
      'SELECT * FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence ASC',
      [req.params.orderId, req.tenantId]
    );

    if (!packages.length) {
      return res.status(400).json({ success: false, message: 'No packages in this order' });
    }

    // Get current max stop sequence
    const [maxSeq] = await query(
      'SELECT COALESCE(MAX(sequence_number), 0) as maxSeq FROM order_stops WHERE order_id = ?',
      [req.params.orderId]
    );
    let seq = maxSeq.maxSeq;

    const createdStops = [];
    for (const pkg of packages) {
      // Check if stop already exists for this package
      const [existing] = await query(
        'SELECT id FROM order_stops WHERE package_id = ? AND order_id = ?',
        [pkg.id, req.params.orderId]
      );
      if (existing) continue; // skip — stop already created

      if (!pkg.address) continue; // skip packages without address

      seq++;
      const result = await execute(
        `INSERT INTO order_stops
         (tenant_id, order_id, package_id, sequence_number, stop_type,
          contact_name, contact_phone, address, area, emirate, lat, lng,
          special_instructions, cod_amount, notes)
         VALUES (?, ?, ?, ?, 'delivery', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.tenantId, req.params.orderId, pkg.id, seq,
          pkg.recipient_name, pkg.recipient_phone,
          pkg.address, pkg.area, pkg.emirate,
          pkg.lat, pkg.lng,
          pkg.special_instructions,
          pkg.cod_amount || 0,
          `Package ${pkg.sequence}: ${pkg.barcode}`,
        ]
      );
      createdStops.push(result.insertId);
    }

    // Update order multi-stop flags
    const [totalRow] = await query(
      'SELECT COUNT(*) as cnt FROM order_stops WHERE order_id = ?',
      [req.params.orderId]
    );
    await execute(
      'UPDATE orders SET is_multi_stop = ?, total_stops = ? WHERE id = ?',
      [totalRow.cnt > 1 ? 1 : 0, totalRow.cnt, req.params.orderId]
    );

    const stops = createdStops.length
      ? await query('SELECT * FROM order_stops WHERE id IN (?) ORDER BY sequence_number', [createdStops])
      : [];

    return res.status(201).json({
      success: true,
      message: `Created ${stops.length} stop(s) from ${packages.length} package(s)`,
      data: { stops, total_stops: totalRow.cnt },
    });
  } catch (err) {
    console.error('[Packages] Auto-stops error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate stops from packages' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   10. GET /api/packages/:id/barcode
       Generate barcode SVG for a single package
   ═══════════════════════════════════════════════════════════════ */
router.get('/:id/barcode', async (req, res) => {
  try {
    const [pkg] = await query(
      'SELECT id, barcode, tracking_number, recipient_name FROM packages WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!pkg) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }

    const text = pkg.barcode;
    const barWidth = 2;
    const barCount = text.length * 8;
    const width = barCount * barWidth + 20;
    const height = 80;

    let bars = '';
    let x = 10;
    for (let i = 0; i < text.length; i++) {
      const byte = text.charCodeAt(i);
      for (let bit = 7; bit >= 0; bit--) {
        const fill = (byte >> bit) & 1 ? '#000' : '#fff';
        bars += `<rect x="${x}" y="5" width="${barWidth}" height="60" fill="${fill}"/>`;
        x += barWidth;
      }
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#fff"/>
  ${bars}
  <text x="${width / 2}" y="${height - 6}" font-family="monospace" font-size="10" text-anchor="middle" fill="#000">${text}</text>
</svg>`;

    res.set('Content-Type', 'image/svg+xml');
    res.send(svg);
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to generate barcode' });
  }
});


/* ═══════════════════════════════════════════════════════════════
   11. GET /api/packages/:id/label
       Generate shipping label PDF for one package
   ═══════════════════════════════════════════════════════════════ */
router.get('/:id/label', async (req, res) => {
  try {
    const [pkg] = await query(
      `SELECT p.*, o.order_number, o.tracking_token, o.master_tracking,
              o.sender_name, o.sender_phone, o.sender_address,
              o.client_id, z.name as zone_name,
              c.full_name as client_name
       FROM packages p
       JOIN orders o ON p.order_id = o.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE p.id = ? AND p.tenant_id = ?`,
      [req.params.id, req.tenantId]
    );
    if (!pkg) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }

    // Map package data to label-compatible format
    const labelOrder = {
      ...pkg,
      order_number: pkg.order_number,
      tracking_token: pkg.barcode,
      awb_number: pkg.tracking_number,
      recipient_name: pkg.recipient_name,
      recipient_phone: pkg.recipient_phone,
      recipient_address: pkg.address,
      recipient_area: pkg.area,
      recipient_emirate: pkg.emirate,
      weight_kg: pkg.weight_kg,
      item_count: 1,
      // Extra label info
      _package_label: true,
      _package_sequence: `${pkg.sequence}/${pkg.total_packages || '?'}`,
    };

    const [tenant] = await query('SELECT * FROM tenants WHERE id = ?', [req.tenantId]);

    // Try to use the shipping label PDF generator if available
    try {
      const { generateShippingLabelPDF } = await import('../lib/shipping-labels.js');
      const template = null; // use defaults
      await generateShippingLabelPDF(res, { orders: [labelOrder], tenant, template });
    } catch (labelErr) {
      // Fallback: return JSON label data
      return res.json({
        success: true,
        data: {
          tenant_name: tenant?.name || 'TRASEALLO',
          order_number: pkg.order_number,
          master_tracking: pkg.master_tracking,
          package_barcode: pkg.barcode,
          package_sequence: `${pkg.sequence}`,
          recipient_name: pkg.recipient_name,
          recipient_phone: pkg.recipient_phone,
          address: pkg.address,
          area: pkg.area,
          emirate: pkg.emirate,
          weight_kg: pkg.weight_kg,
          cod_amount: pkg.cod_amount,
        },
      });
    }
  } catch (err) {
    console.error('[Packages] Label error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: 'Failed to generate package label' });
    }
  }
});


/* ═══════════════════════════════════════════════════════════════
   12. POST /api/packages/labels
       Batch shipping labels for multiple packages
       Body: { package_ids: [1, 2, 3] }
   ═══════════════════════════════════════════════════════════════ */
router.post('/labels', async (req, res) => {
  try {
    const { package_ids } = req.body;
    if (!package_ids || !Array.isArray(package_ids) || !package_ids.length) {
      return res.status(400).json({ success: false, message: 'package_ids array required' });
    }
    if (package_ids.length > 200) {
      return res.status(400).json({ success: false, message: 'Maximum 200 labels per batch' });
    }

    const placeholders = package_ids.map(() => '?').join(',');
    const packages = await query(
      `SELECT p.*, o.order_number, o.tracking_token, o.master_tracking,
              o.sender_name, o.sender_phone, o.sender_address,
              z.name as zone_name, c.full_name as client_name
       FROM packages p
       JOIN orders o ON p.order_id = o.id
       LEFT JOIN zones z ON o.zone_id = z.id
       LEFT JOIN clients c ON o.client_id = c.id
       WHERE p.id IN (${placeholders}) AND p.tenant_id = ?
       ORDER BY p.order_id, p.sequence`,
      [...package_ids, req.tenantId]
    );

    if (!packages.length) {
      return res.status(404).json({ success: false, message: 'No packages found' });
    }

    // Map to label format
    const labelOrders = packages.map(pkg => ({
      ...pkg,
      tracking_token: pkg.barcode,
      awb_number: pkg.tracking_number,
      recipient_name: pkg.recipient_name,
      recipient_phone: pkg.recipient_phone,
      recipient_address: pkg.address,
      recipient_area: pkg.area,
      recipient_emirate: pkg.emirate,
      item_count: 1,
      _package_label: true,
      _package_sequence: `${pkg.sequence}`,
    }));

    const [tenant] = await query('SELECT * FROM tenants WHERE id = ?', [req.tenantId]);

    try {
      const { generateShippingLabelPDF } = await import('../lib/shipping-labels.js');
      await generateShippingLabelPDF(res, { orders: labelOrders, tenant, template: null });
    } catch (labelErr) {
      return res.json({
        success: true,
        message: `${packages.length} package label(s) data`,
        data: labelOrders.map(p => ({
          package_id: p.id,
          barcode: p.barcode,
          tracking_number: p.tracking_number,
          recipient_name: p.recipient_name,
          address: p.address,
        })),
      });
    }
  } catch (err) {
    console.error('[Packages] Batch labels error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: 'Failed to generate package labels' });
    }
  }
});


export default router;
