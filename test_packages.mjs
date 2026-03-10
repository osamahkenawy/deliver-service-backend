/**
 * Phase 1 — Packages Layer: Comprehensive Test Suite
 * 
 * Tests:
 *  1. Create packages for an order
 *  2. List packages in an order  
 *  3. Get single package detail
 *  4. Scan/lookup package by barcode
 *  5. Update package status (lifecycle)
 *  6. Auto-generate stops from packages
 *  7. Inline packages in order creation
 *  8. Partial delivery logic
 *  9. Package barcode SVG generation
 * 10. Delete a package
 */

const BASE = 'http://localhost:4001/api';
let TOKEN = '';
let TENANT_ID = 1;

// ── Test helpers ──────────────────────────────────────────────
let passed = 0, failed = 0, total = 0;

async function api(method, path, body = null) {
  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${TOKEN}`,
    },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}

function assert(condition, label, detail = '') {
  total++;
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ' — ' + detail : ''}`);
  }
}

function section(title) {
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  ${title}`);
  console.log('═'.repeat(60));
}

// ── Main ──────────────────────────────────────────────────────
async function run() {
  console.log('\n🧪 PHASE 1 — PACKAGES LAYER TEST SUITE\n');

  // Step 0: Login
  section('0. Authentication');
  const loginRes = await api('POST', '/auth/login', { username: 'admin', password: 'Test1234!' });
  assert(loginRes.success === true, 'Login successful');
  TOKEN = loginRes.data?.token;
  assert(!!TOKEN, 'Got JWT token');
  if (!TOKEN) { console.log('\n💀 Cannot continue without token'); process.exit(1); }

  // Step 1: Create an order (without inline packages) to test standalone package creation
  section('1. Create Test Order');
  const orderRes = await api('POST', '/orders', {
    recipient_name: 'Flower Shop Test',
    recipient_phone: '+971501234567',
    recipient_address: 'Abu Dhabi Warehouse',
    sender_name: 'Flower Shop',
    sender_phone: '+971509876543',
    sender_address: 'Dubai Office',
    order_type: 'standard',
    category: 'parcel',
    payment_method: 'cod',
    cod_amount: 150,
    delivery_fee: 25,
  });
  assert(orderRes.success === true, 'Order created', JSON.stringify(orderRes.message));
  const ORDER_ID = orderRes.data?.id;
  const ORDER_TRACKING = orderRes.data?.tracking_token;
  assert(!!ORDER_ID, `Order ID: ${ORDER_ID}`);
  assert(!!ORDER_TRACKING, `Tracking token: ${ORDER_TRACKING}`);

  // Step 2: Create packages for the order
  section('2. Create Packages for Order');
  const createPkgRes = await api('POST', '/packages', {
    order_id: ORDER_ID,
    packages: [
      {
        recipient_name: 'Ahmed',
        recipient_phone: '+971501111111',
        address: 'Al Reem Island, Tower 5, Apt 1204',
        area: 'Al Reem Island',
        emirate: 'Abu Dhabi',
        weight_kg: 1.5,
        category: 'fragile',
        cod_amount: 50,
        description: 'Glass vase with flowers',
      },
      {
        recipient_name: 'Sara',
        recipient_phone: '+971502222222',
        address: 'Khalifa City, Villa 22',
        area: 'Khalifa City',
        emirate: 'Abu Dhabi',
        weight_kg: 2.0,
        cod_amount: 60,
        description: 'Bouquet arrangement',
      },
      {
        recipient_name: 'Omar',
        recipient_phone: '+971503333333',
        address: 'Yas Island, Yas Mall Office 301',
        area: 'Yas Island',
        emirate: 'Abu Dhabi',
        weight_kg: 0.5,
        cod_amount: 40,
        description: 'Small gift box',
      },
    ],
  });
  assert(createPkgRes.success === true, 'Packages created', JSON.stringify(createPkgRes.message));
  assert(createPkgRes.data?.total_packages === 3, `Total packages: ${createPkgRes.data?.total_packages}`);
  assert(!!createPkgRes.data?.master_tracking, `Master tracking: ${createPkgRes.data?.master_tracking}`);
  
  const pkgs = createPkgRes.data?.packages || [];
  assert(pkgs.length === 3, `Created 3 packages`);
  
  // Verify tracking number format: master-1, master-2, master-3
  const PKG1 = pkgs[0];
  const PKG2 = pkgs[1];
  const PKG3 = pkgs[2];
  if (PKG1) {
    assert(PKG1.barcode.endsWith('-1'), `PKG1 barcode ends with -1: ${PKG1.barcode}`);
    assert(PKG1.recipient_name === 'Ahmed', `PKG1 recipient: Ahmed`);
    assert(PKG1.sequence === 1, `PKG1 sequence: 1`);
    assert(parseFloat(PKG1.cod_amount) === 50, `PKG1 COD: 50`);
  }
  if (PKG2) {
    assert(PKG2.barcode.endsWith('-2'), `PKG2 barcode ends with -2: ${PKG2.barcode}`);
    assert(PKG2.recipient_name === 'Sara', `PKG2 recipient: Sara`);
  }
  if (PKG3) {
    assert(PKG3.barcode.endsWith('-3'), `PKG3 barcode ends with -3: ${PKG3.barcode}`);
    assert(PKG3.recipient_name === 'Omar', `PKG3 recipient: Omar`);
  }

  // Step 3: List packages in order
  section('3. List Packages in Order');
  const listRes = await api('GET', `/packages/order/${ORDER_ID}`);
  assert(listRes.success === true, 'List packages successful');
  assert(listRes.data?.packages?.length === 3, `Found 3 packages in order`);
  assert(listRes.data?.summary?.total === 3, `Summary total: 3`);
  assert(listRes.data?.summary?.delivered === 0, `Summary delivered: 0`);
  assert(listRes.data?.summary?.in_progress === 3, `Summary in_progress: 3`);
  assert(!!listRes.data?.order?.master_tracking, `Order has master_tracking`);

  // Step 4: Get single package detail
  section('4. Get Single Package Detail');
  if (PKG1) {
    const detailRes = await api('GET', `/packages/${PKG1.id}`);
    assert(detailRes.success === true, 'Get package detail successful');
    assert(detailRes.data?.barcode === PKG1.barcode, `Barcode matches: ${PKG1.barcode}`);
    assert(detailRes.data?.recipient_name === 'Ahmed', 'Recipient: Ahmed');
    assert(detailRes.data?.status === 'created', 'Status: created');
    assert(Array.isArray(detailRes.data?.scan_logs), 'Has scan_logs array');
  }

  // Step 5: Barcode scan lookup
  section('5. Barcode Scan Lookup');
  if (PKG1) {
    const scanRes = await api('GET', `/packages/scan/${PKG1.barcode}`);
    assert(scanRes.success === true, 'Barcode scan found package');
    assert(scanRes.data?.id === PKG1.id, `Correct package ID: ${PKG1.id}`);
    assert(scanRes.data?.recipient_name === 'Ahmed', 'Correct recipient from scan');
    assert(scanRes.data?.order_number != null, `Includes order_number: ${scanRes.data?.order_number}`);
    assert(scanRes.data?.sibling_count === 2, `Sibling count: 2`);
  }

  // Step 5b: Non-existent barcode
  const notFoundRes = await api('GET', `/packages/scan/FAKE-BARCODE-999`);
  assert(notFoundRes.success === false, 'Non-existent barcode returns 404');

  // Step 6: Package status updates (lifecycle)
  section('6. Package Status Lifecycle');
  if (PKG1) {
    // created → warehouse_in
    let r = await api('PATCH', `/packages/${PKG1.id}/status`, { status: 'warehouse_in', note: 'Received at warehouse' });
    assert(r.success === true, 'PKG1: created → warehouse_in');

    // warehouse_in → picked_up
    r = await api('PATCH', `/packages/${PKG1.id}/status`, { status: 'picked_up', lat: 24.4539, lng: 54.3773 });
    assert(r.success === true, 'PKG1: warehouse_in → picked_up');

    // picked_up → in_transit
    r = await api('PATCH', `/packages/${PKG1.id}/status`, { status: 'in_transit' });
    assert(r.success === true, 'PKG1: picked_up → in_transit');

    // in_transit → out_for_delivery
    r = await api('PATCH', `/packages/${PKG1.id}/status`, { status: 'out_for_delivery' });
    assert(r.success === true, 'PKG1: in_transit → out_for_delivery');

    // out_for_delivery → delivered
    r = await api('PATCH', `/packages/${PKG1.id}/status`, { status: 'delivered', signature_url: '/uploads/sig_ahmed.png' });
    assert(r.success === true, 'PKG1: out_for_delivery → delivered');
    assert(r.progress?.delivered === 1, `Progress: 1/${r.progress?.total} delivered`);

    // Verify invalid transition
    r = await api('PATCH', `/packages/${PKG1.id}/status`, { status: 'picked_up' });
    assert(r.success === false, 'PKG1: delivered → picked_up REJECTED (correct)');
  }

  // Step 7: Log scan event
  section('7. Scan Event Logging');
  if (PKG2) {
    const scanEventRes = await api('POST', `/packages/${PKG2.id}/scan`, {
      scan_type: 'warehouse_in',
      lat: 24.4539,
      lng: 54.3773,
      note: 'Scanned at Abu Dhabi warehouse',
    });
    assert(scanEventRes.success === true, 'PKG2: warehouse_in scan logged');
    assert(scanEventRes.data?.new_status === 'warehouse_in', 'PKG2: auto-transitioned to warehouse_in');

    // Pickup scan
    const pickupScan = await api('POST', `/packages/${PKG2.id}/scan`, {
      scan_type: 'pickup_scan',
      note: 'Driver picked up',
    });
    assert(pickupScan.success === true, 'PKG2: pickup_scan logged');
    assert(pickupScan.data?.new_status === 'picked_up', 'PKG2: auto-transitioned to picked_up');
  }

  // Step 8: Auto-generate stops from packages
  section('8. Auto-Generate Stops from Packages');
  const autoStopsRes = await api('POST', `/packages/order/${ORDER_ID}/auto-stops`);
  assert(autoStopsRes.success === true, 'Auto-stops created', JSON.stringify(autoStopsRes.message));
  assert(autoStopsRes.data?.stops?.length === 3, `Created 3 stops`);
  assert(autoStopsRes.data?.total_stops >= 3, `Total stops: ${autoStopsRes.data?.total_stops}`);

  // Verify stops have package_id linked
  if (autoStopsRes.data?.stops?.[0]) {
    assert(autoStopsRes.data.stops[0].package_id != null, 'Stop 1 has package_id');
    assert(autoStopsRes.data.stops[0].contact_name != null, 'Stop 1 has contact_name');
  }

  // Step 8b: Re-running auto-stops should not duplicate
  const rerunRes = await api('POST', `/packages/order/${ORDER_ID}/auto-stops`);
  assert(rerunRes.success === true, 'Re-run auto-stops OK');
  assert(rerunRes.data?.stops?.length === 0, `No duplicate stops created: ${rerunRes.data?.stops?.length}`);

  // Step 9: Test inline packages in order creation
  section('9. Inline Packages in Order Creation');
  const inlineRes = await api('POST', '/orders', {
    recipient_name: 'Default Recipient',
    recipient_phone: '+971500000000',
    recipient_address: 'Default Address',
    sender_name: 'Restaurant ABC',
    sender_phone: '+971509999999',
    sender_address: 'Restaurant Location',
    order_type: 'express',
    category: 'food',
    payment_method: 'cod',
    cod_amount: 200,
    delivery_fee: 30,
    packages: [
      { recipient_name: 'Customer A', recipient_phone: '+971504444444', address: 'Apartment A, Building 5', cod_amount: 80 },
      { recipient_name: 'Customer B', recipient_phone: '+971505555555', address: 'Apartment B, Building 7', cod_amount: 70 },
      { recipient_name: 'Customer C', recipient_phone: '+971506666666', address: 'Office Tower, Floor 12', cod_amount: 50 },
    ],
  });
  assert(inlineRes.success === true, 'Inline order+packages created');
  assert(inlineRes.data?.packages?.length === 3, `3 inline packages created`);
  assert(!!inlineRes.data?.master_tracking, `Has master_tracking: ${inlineRes.data?.master_tracking}`);
  
  if (inlineRes.data?.packages?.[0]) {
    assert(inlineRes.data.packages[0].recipient_name === 'Customer A', 'Inline PKG1 recipient: Customer A');
    assert(inlineRes.data.packages[0].barcode.endsWith('-1'), `Inline PKG1 barcode ends with -1`);
  }

  // Verify order GET now includes packages
  const orderGetRes = await api('GET', `/orders/${inlineRes.data?.id}`);
  assert(orderGetRes.success === true, 'Order GET successful');
  assert(orderGetRes.data?.packages?.length === 3, 'Order GET returns packages[]');

  // Step 10: Partial delivery test
  section('10. Partial Delivery Logic');
  const INLINE_ORDER_ID = inlineRes.data?.id;
  const inlinePkgs = inlineRes.data?.packages || [];

  if (inlinePkgs.length === 3) {
    // First, advance the order to assigned status so packages can progress
    await api('PATCH', `/orders/${INLINE_ORDER_ID}/status`, { status: 'confirmed' });

    // Deliver PKG A
    await api('PATCH', `/packages/${inlinePkgs[0].id}/status`, { status: 'picked_up' });
    await api('PATCH', `/packages/${inlinePkgs[0].id}/status`, { status: 'in_transit' });
    let r = await api('PATCH', `/packages/${inlinePkgs[0].id}/status`, { status: 'delivered' });
    assert(r.success === true, 'Inline PKG A: delivered');
    assert(r.progress?.delivered === 1, 'Progress: 1/3 delivered');
    assert(r.order_status_updated === null, 'Order NOT auto-completed (2 remaining)');

    // Fail PKG B
    await api('PATCH', `/packages/${inlinePkgs[1].id}/status`, { status: 'picked_up' });
    await api('PATCH', `/packages/${inlinePkgs[1].id}/status`, { status: 'in_transit' });
    r = await api('PATCH', `/packages/${inlinePkgs[1].id}/status`, { status: 'failed', failure_reason: 'Customer not home' });
    assert(r.success === true, 'Inline PKG B: failed');
    assert(r.order_status_updated === null, 'Order NOT auto-completed (1 remaining)');

    // Deliver PKG C
    await api('PATCH', `/packages/${inlinePkgs[2].id}/status`, { status: 'picked_up' });
    await api('PATCH', `/packages/${inlinePkgs[2].id}/status`, { status: 'in_transit' });
    r = await api('PATCH', `/packages/${inlinePkgs[2].id}/status`, { status: 'delivered' });
    assert(r.success === true, 'Inline PKG C: delivered');
    assert(r.progress?.delivered === 2, 'Progress: 2/3 delivered');
    assert(r.order_status_updated === 'failed', 'Order auto-set to "failed" (partial: 2 delivered, 1 failed)');

    // Verify order status
    const finalOrder = await api('GET', `/orders/${INLINE_ORDER_ID}`);
    assert(finalOrder.data?.status === 'failed', `Order status is "failed" (partial delivery)`);
    assert(finalOrder.data?.delivered_packages === 2, `delivered_packages: 2`);
    assert(finalOrder.data?.total_packages === 3, `total_packages: 3`);
  }

  // Step 11: Barcode SVG generation
  section('11. Barcode SVG Generation');
  if (PKG1) {
    const barcodeRes = await fetch(`${BASE}/packages/${PKG1.id}/barcode`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert(barcodeRes.status === 200, 'Barcode SVG returned 200');
    assert(barcodeRes.headers.get('content-type')?.includes('svg'), 'Content-Type is SVG');
    const svgText = await barcodeRes.text();
    assert(svgText.includes('<svg'), 'Response contains SVG markup');
    assert(svgText.includes(PKG1.barcode), 'SVG contains barcode text');
  }

  // Step 12: Update a package
  section('12. Update Package Details');
  if (PKG3 && PKG3.status === 'created') {
    const updateRes = await api('PUT', `/packages/${PKG3.id}`, {
      weight_kg: 0.8,
      special_instructions: 'Handle with care — gift wrap',
      area: 'Yas Island Updated',
    });
    assert(updateRes.success === true, 'Package updated');
    assert(parseFloat(updateRes.data?.weight_kg) === 0.8, 'Weight updated to 0.8 kg');
    assert(updateRes.data?.special_instructions === 'Handle with care — gift wrap', 'Instructions updated');
  }

  // Step 13: Delete a package (only created status allowed)
  section('13. Delete Package');
  // Create a throwaway order + package to test deletion
  const tmpOrder = await api('POST', '/orders', {
    recipient_name: 'Temp', recipient_phone: '+971507777777', recipient_address: 'Temp Address',
    delivery_fee: 10, cod_amount: 0,
  });
  if (tmpOrder.data?.id) {
    const tmpPkgRes = await api('POST', '/packages', {
      order_id: tmpOrder.data.id,
      packages: [{ recipient_name: 'ToDelete', recipient_phone: '+97150888888', address: 'Delete Me' }],
    });
    const tmpPkg = tmpPkgRes.data?.packages?.[0];
    if (tmpPkg) {
      const delRes = await api('DELETE', `/packages/${tmpPkg.id}`);
      assert(delRes.success === true, 'Package deleted successfully');

      // Verify it's gone
      const verifyDel = await api('GET', `/packages/${tmpPkg.id}`);
      assert(verifyDel.success === false, 'Deleted package returns 404');
    }
  }

  // ── Summary ─────────────────────────────────────────────────
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  RESULTS: ${passed}/${total} passed, ${failed} failed`);
  console.log('═'.repeat(60));

  if (failed > 0) {
    console.log('\n⚠️  Some tests failed. Review output above.\n');
    process.exit(1);
  } else {
    console.log('\n🎉 ALL TESTS PASSED — Phase 1 is ready!\n');
    process.exit(0);
  }
}

run().catch(err => {
  console.error('Test suite error:', err);
  process.exit(1);
});
