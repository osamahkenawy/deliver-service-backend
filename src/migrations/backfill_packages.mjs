/**
 * Migration: Backfill packages for existing orders
 * 
 * Creates a package row for every existing order that doesn't have any packages.
 * Copies barcode/tracking_token from the order to the new package row.
 * 
 * Run: node src/migrations/backfill_packages.mjs
 */

import { query, execute, pool } from '../lib/database.js';

async function backfillPackages() {
  console.log('🔄 Starting package backfill migration...');

  // Find all orders with no packages
  const ordersWithout = await query(`
    SELECT o.id, o.tenant_id, o.tracking_token, o.barcode, o.order_number,
           o.recipient_name, o.recipient_phone, o.recipient_email,
           o.recipient_address, o.recipient_area, o.recipient_emirate,
           o.recipient_lat, o.recipient_lng,
           o.weight_kg, o.category, o.description, o.special_instructions,
           o.cod_amount, o.delivery_fee, o.status, o.master_tracking
    FROM orders o
    LEFT JOIN packages p ON p.order_id = o.id
    WHERE p.id IS NULL
    ORDER BY o.id ASC
  `);

  console.log(`📦 Found ${ordersWithout.length} orders without packages`);

  let created = 0;
  let skipped = 0;
  let errors = 0;

  for (const order of ordersWithout) {
    try {
      const masterTracking = order.master_tracking || order.tracking_token;
      const pkgBarcode = `${masterTracking}-1`;

      // Map order status to package status
      const STATUS_MAP = {
        pending: 'created',
        confirmed: 'created',
        assigned: 'assigned',
        picked_up: 'picked_up',
        in_transit: 'in_transit',
        delivered: 'delivered',
        failed: 'failed',
        returned: 'returned',
        cancelled: 'cancelled',
      };

      const pkgStatus = STATUS_MAP[order.status] || 'created';

      await execute(
        `INSERT INTO packages (
          tenant_id, order_id, barcode, tracking_number, sequence,
          recipient_name, recipient_phone, recipient_email,
          address, area, emirate, lat, lng,
          weight_kg, category, description, special_instructions,
          cod_amount, delivery_fee, status,
          picked_up_at, in_transit_at, delivered_at, failed_at, returned_at
        ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          (SELECT picked_up_at FROM orders WHERE id = ?),
          (SELECT in_transit_at FROM orders WHERE id = ?),
          (SELECT delivered_at FROM orders WHERE id = ?),
          (SELECT failed_at FROM orders WHERE id = ?),
          (SELECT returned_at FROM orders WHERE id = ?))`,
        [
          order.tenant_id, order.id, pkgBarcode, pkgBarcode,
          order.recipient_name, order.recipient_phone, order.recipient_email,
          order.recipient_address, order.recipient_area, order.recipient_emirate || 'Dubai',
          order.recipient_lat, order.recipient_lng,
          order.weight_kg, order.category || 'parcel',
          order.description, order.special_instructions,
          parseFloat(order.cod_amount) || 0, parseFloat(order.delivery_fee) || 0,
          pkgStatus,
          order.id, order.id, order.id, order.id, order.id,
        ]
      );

      // Update order master_tracking and package counts
      await execute(
        'UPDATE orders SET master_tracking = COALESCE(master_tracking, ?), total_packages = 1, delivered_packages = ? WHERE id = ?',
        [masterTracking, pkgStatus === 'delivered' ? 1 : 0, order.id]
      );

      created++;
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        skipped++;
      } else {
        errors++;
        console.error(`  ❌ Order ${order.id} (${order.order_number}): ${err.message}`);
      }
    }
  }

  console.log(`\n✅ Migration complete:`);
  console.log(`   Created: ${created} packages`);
  console.log(`   Skipped (duplicate): ${skipped}`);
  console.log(`   Errors: ${errors}`);
  console.log(`   Total orders processed: ${ordersWithout.length}`);
}

backfillPackages()
  .then(() => {
    console.log('\n🏁 Done.');
    process.exit(0);
  })
  .catch(err => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
