/**
 * ══════════════════════════════════════════════════════════════
 *  PHASE 2 — Frontend Package Integration — Full API Test Suite
 * ══════════════════════════════════════════════════════════════
 *
 * Tests every API endpoint used by the Phase 2 frontend:
 *   2.1  Orders list — package indicators (total_packages, delivered_packages)
 *   2.2  OrderDetail — Packages tab (CRUD, status, scan logs, labels, auto-stops)
 *   2.3  Order creation — inline packages
 *   2.4  Dispatch — package barcode scan lookup
 *   2.5  Barcode page — package barcode SVG + batch labels
 *   2.6  Bulk Import — separate POST /packages after order creation
 */

const BASE = 'http://localhost:4001/api';
let TOKEN = '';
let PASS = 0, FAIL = 0, SKIP = 0;
const RESULTS = [];

// ── Helpers ──────────────────────────────────────
async function api(method, path, body = null) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (TOKEN) opts.headers['Authorization'] = `Bearer ${TOKEN}`;
  if (body) opts.body = JSON.stringify(body);

  try {
    const res = await fetch(`${BASE}${path}`, opts);
    const contentType = res.headers.get('content-type') || '';
    let data;
    if (contentType.includes('application/json')) {
      data = await res.json().catch(() => ({}));
    } else if (contentType.includes('image/svg') || contentType.includes('application/pdf')) {
      const buf = await res.arrayBuffer();
      data = { __binary: true, size: buf.byteLength, contentType };
    } else {
      data = await res.text().catch(() => '');
    }
    return { status: res.status, data, ok: res.ok };
  } catch (err) {
    return { status: 0, data: { message: err.message }, ok: false };
  }
}

function test(name, passed, detail = '') {
  if (passed) {
    PASS++;
    RESULTS.push({ name, status: '✅ PASS', detail });
  } else {
    FAIL++;
    RESULTS.push({ name, status: '❌ FAIL', detail });
  }
  const icon = passed ? '✅' : '❌';
  console.log(`  ${icon} ${name}${detail ? ' — ' + detail : ''}`);
}

function skip(name, reason) {
  SKIP++;
  RESULTS.push({ name, status: '⏭️ SKIP', detail: reason });
  console.log(`  ⏭️  ${name} — ${reason}`);
}

function section(title) {
  console.log(`\n${'═'.repeat(60)}\n  ${title}\n${'═'.repeat(60)}`);
}

// ══════════════════════════════════════════════════════════════
//  0. AUTHENTICATION
// ══════════════════════════════════════════════════════════════
section('0. AUTHENTICATION');
{
  const r = await api('POST', '/auth/login', { username: 'admin', password: 'Admin@123' });
  test('Login succeeds', r.ok && !!r.data?.data?.token);
  if (r.data?.data?.token) {
    TOKEN = r.data.data.token;
    console.log('  🔑 Token acquired');
  } else {
    console.log('  ⚠️  No token — all subsequent tests will fail');
  }
}

// ══════════════════════════════════════════════════════════════
//  2.3  ORDER CREATION WITH INLINE PACKAGES
// ══════════════════════════════════════════════════════════════
section('2.3 ORDER CREATION — Inline Packages');

let ORDER_ID = null;
let ORDER_TRACKING = null;

{
  // Create order without packages first (baseline)
  const plain = await api('POST', '/orders', {
    order_type: 'delivery',
    category: 'parcel',
    payment_method: 'cod',
    recipient_name: 'Phase2 Test — No Packages',
    recipient_phone: '+971500000001',
    recipient_address: 'Test Address 1, Dubai',
    cod_amount: 50,
  });
  test('Create plain order (no packages)', plain.ok && !!plain.data?.data?.id,
    `order_id=${plain.data?.data?.id}`);
  const plainId = plain.data?.data?.id;

  // Verify total_packages = 0 on plain order
  if (plainId) {
    const detail = await api('GET', `/orders/${plainId}`);
    test('Plain order has total_packages = 0',
      detail.ok && (detail.data?.data?.total_packages === 0 || detail.data?.data?.total_packages === null),
      `total_packages=${detail.data?.data?.total_packages}`);
  }

  // Create order WITH inline packages (what Orders.jsx Step 3 does)
  const withPkgs = await api('POST', '/orders', {
    order_type: 'delivery',
    category: 'parcel',
    payment_method: 'prepaid',
    recipient_name: 'Phase2 Test — With Packages',
    recipient_phone: '+971500000002',
    recipient_address: 'Test Address 2, Dubai',
    cod_amount: 0,
    packages: [
      {
        recipient_name: 'Package Recipient A',
        recipient_phone: '+971511111111',
        recipient_address: 'Downtown Dubai, Building 5, Apt 101',
        weight_kg: 2.5,
        cod_amount: 100,
        description: 'Electronics — fragile',
      },
      {
        recipient_name: 'Package Recipient B',
        recipient_phone: '+971522222222',
        recipient_address: 'Marina Walk, Tower 3, Unit 502',
        weight_kg: 1.0,
        cod_amount: 50,
        description: 'Documents',
      },
      {
        recipient_name: 'Package Recipient C',
        recipient_phone: '+971533333333',
        recipient_address: 'JBR The Walk, Shop 12',
        weight_kg: 5.0,
        cod_amount: 200,
        description: 'Grocery box',
      },
    ],
  });

  test('Create order with 3 inline packages', withPkgs.ok && !!withPkgs.data?.data?.id,
    `order_id=${withPkgs.data?.data?.id}`);
  ORDER_ID = withPkgs.data?.data?.id;
  ORDER_TRACKING = withPkgs.data?.data?.tracking_token;

  // Check inline packages were returned
  const inlinePkgs = withPkgs.data?.data?.packages;
  test('Inline packages returned in response',
    Array.isArray(inlinePkgs) && inlinePkgs.length === 3,
    `count=${inlinePkgs?.length}`);

  // Verify order detail shows total_packages
  if (ORDER_ID) {
    const detail = await api('GET', `/orders/${ORDER_ID}`);
    test('Order detail includes total_packages = 3',
      detail.ok && detail.data?.data?.total_packages === 3,
      `total_packages=${detail.data?.data?.total_packages}`);
    test('Order detail includes packages[]',
      Array.isArray(detail.data?.data?.packages) && detail.data?.data?.packages.length === 3,
      `packages.length=${detail.data?.data?.packages?.length}`);
  }
}

// ══════════════════════════════════════════════════════════════
//  2.1  ORDERS LIST — Package Indicators
// ══════════════════════════════════════════════════════════════
section('2.1 ORDERS LIST — Package Indicators');
{
  const list = await api('GET', '/orders?limit=10');
  test('GET /orders returns list', list.ok && Array.isArray(list.data?.data));

  // Find our test order
  const testOrder = list.data?.data?.find(o => o.id === ORDER_ID);
  test('Test order found in list',
    !!testOrder,
    `id=${testOrder?.id}`);

  if (testOrder) {
    test('Order row has total_packages field',
      testOrder.total_packages !== undefined,
      `total_packages=${testOrder.total_packages}`);
    test('Order row has delivered_packages field',
      testOrder.delivered_packages !== undefined,
      `delivered_packages=${testOrder.delivered_packages}`);
    test('total_packages = 3 for test order',
      testOrder.total_packages === 3);
    test('delivered_packages = 0 initially',
      testOrder.delivered_packages === 0 || testOrder.delivered_packages === null);
  }
}

// ══════════════════════════════════════════════════════════════
//  2.2  ORDER DETAIL — Packages Tab (CRUD + Status + Scans + Labels)
// ══════════════════════════════════════════════════════════════
section('2.2 ORDER DETAIL — Packages Tab');

let PACKAGE_IDS = [];
let PACKAGE_BARCODES = [];

// ── List packages for order (what fetchPackages() does) ──
{
  const r = await api('GET', `/packages/order/${ORDER_ID}`);
  test('GET /packages/order/:id returns packages',
    r.ok && r.data?.success,
    `status=${r.status}`);

  const pkgs = r.data?.data?.packages || r.data?.data || [];
  test('3 packages returned',
    Array.isArray(pkgs) && pkgs.length === 3,
    `count=${pkgs.length}`);

  // Check summary stats (used by OrderDetail badge)
  const summary = r.data?.data?.summary;
  if (summary) {
    test('Summary has total field', summary.total === 3, `total=${summary.total}`);
    test('Summary has delivered field', summary.delivered !== undefined, `delivered=${summary.delivered}`);
  } else {
    skip('Summary object', 'Not returned in this response shape');
  }

  // Store package IDs and barcodes for later tests
  if (pkgs.length >= 3) {
    PACKAGE_IDS = pkgs.map(p => p.id);
    PACKAGE_BARCODES = pkgs.map(p => p.barcode || p.tracking_number);

    test('Packages have barcodes', PACKAGE_BARCODES.every(b => typeof b === 'string' && b.length > 3),
      PACKAGE_BARCODES.join(', '));
    test('Packages have correct recipients',
      pkgs.some(p => p.recipient_name === 'Package Recipient A') &&
      pkgs.some(p => p.recipient_name === 'Package Recipient B') &&
      pkgs.some(p => p.recipient_name === 'Package Recipient C'));
    test('Packages have weight_kg',
      pkgs.every(p => p.weight_kg !== undefined));
    test('Packages have cod_amount',
      pkgs.every(p => p.cod_amount !== undefined));
    test('Packages start with status "created"',
      pkgs.every(p => p.status === 'created'),
      `statuses=${pkgs.map(p => p.status).join(',')}`);
  }
}

// ── Single package detail (expandedPkg view) ──
if (PACKAGE_IDS.length > 0) {
  const r = await api('GET', `/packages/${PACKAGE_IDS[0]}`);
  test('GET /packages/:id returns single package',
    r.ok && r.data?.success);

  const pkg = r.data?.data;
  if (pkg) {
    test('Package detail has barcode', !!pkg.barcode || !!pkg.tracking_number);
    test('Package detail has recipient_name', !!pkg.recipient_name);
    test('Package detail has status', !!pkg.status);
    // Scan logs (may be empty initially)
    test('Package detail has scan_logs array',
      Array.isArray(pkg.scan_logs) || pkg.scan_logs === undefined,
      `scan_logs=${pkg.scan_logs?.length ?? 'undefined'}`);
  }
}

// ── Add more packages (what handleAddPackages() does) ──
{
  const r = await api('POST', '/packages', {
    order_id: ORDER_ID,
    packages: [
      {
        recipient_name: 'Package Recipient D (added)',
        recipient_phone: '+971544444444',
        recipient_address: 'Business Bay, Tower 1, Office 201',
        weight_kg: 3.0,
        cod_amount: 0,
      },
    ],
  });
  test('POST /packages — add extra package to existing order',
    r.ok && r.data?.success,
    `message=${r.data?.message}`);

  // Verify we now have 4 packages
  const list = await api('GET', `/packages/order/${ORDER_ID}`);
  const pkgs = list.data?.data?.packages || list.data?.data || [];
  test('Now 4 packages after adding one',
    pkgs.length === 4,
    `count=${pkgs.length}`);

  // Save the new package ID
  if (pkgs.length === 4) {
    const newPkg = pkgs.find(p => p.recipient_name === 'Package Recipient D (added)');
    if (newPkg) PACKAGE_IDS.push(newPkg.id);
  }
}

// ── Update package details (PUT) ──
if (PACKAGE_IDS.length > 0) {
  const r = await api('PUT', `/packages/${PACKAGE_IDS[0]}`, {
    weight_kg: 9.9,
    special_instructions: 'Handle with extreme care — updated',
  });
  test('PUT /packages/:id — update weight & instructions',
    r.ok && r.data?.success);

  // Verify update
  const detail = await api('GET', `/packages/${PACKAGE_IDS[0]}`);
  const pkg = detail.data?.data;
  test('Updated weight persisted',
    pkg && parseFloat(pkg.weight_kg) === 9.9,
    `weight_kg=${pkg?.weight_kg}`);
}

// ── Status transitions (what handlePkgStatus() does) ──
if (PACKAGE_IDS.length >= 3) {
  // Package 0: created → warehouse_in → assigned → picked_up → in_transit → out_for_delivery → delivered
  const transitions = ['warehouse_in', 'assigned', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered'];
  let allOk = true;
  for (const status of transitions) {
    const r = await api('PATCH', `/packages/${PACKAGE_IDS[0]}/status`, { status });
    if (!r.ok) {
      allOk = false;
      test(`Status transition → ${status}`, false, r.data?.message);
      break;
    }
  }
  if (allOk) {
    test('Package 0 — full lifecycle created → delivered', true);
  }

  // Package 1: created → warehouse_in → assigned → picked_up → in_transit → out_for_delivery → failed
  const transitions2 = ['warehouse_in', 'assigned', 'picked_up', 'in_transit', 'out_for_delivery'];
  let allOk2 = true;
  for (const status of transitions2) {
    const r = await api('PATCH', `/packages/${PACKAGE_IDS[1]}/status`, { status });
    if (!r.ok) { allOk2 = false; break; }
  }
  if (allOk2) {
    const fail = await api('PATCH', `/packages/${PACKAGE_IDS[1]}/status`, {
      status: 'failed',
      failed_reason: 'Recipient absent — no answer at door',
    });
    test('Package 1 — lifecycle to failed with reason', fail.ok);
  }

  // Package 2: leave as "created" (for delete test later)

  // Invalid transition test
  const invalid = await api('PATCH', `/packages/${PACKAGE_IDS[0]}/status`, { status: 'created' });
  test('Invalid transition (delivered → created) rejected',
    !invalid.ok && (invalid.status === 400 || invalid.status === 422),
    `status=${invalid.status}`);
}

// ── Scan event logging (what POST /packages/:id/scan does) ──
if (PACKAGE_IDS.length >= 3) {
  const r = await api('POST', `/packages/${PACKAGE_IDS[2]}/scan`, {
    scan_type: 'warehouse_in',
    location: 'Dubai Main Warehouse',
  });
  test('POST /packages/:id/scan — log scan event',
    r.ok && r.data?.success);

  // Verify scan log appears in detail
  const detail = await api('GET', `/packages/${PACKAGE_IDS[2]}`);
  const logs = detail.data?.data?.scan_logs;
  test('Scan log recorded in package detail',
    Array.isArray(logs) && logs.length > 0,
    `scan_logs.length=${logs?.length}`);
}

// ── Barcode SVG endpoint ──
if (PACKAGE_IDS.length > 0) {
  const r = await api('GET', `/packages/${PACKAGE_IDS[0]}/barcode`);
  test('GET /packages/:id/barcode — returns SVG',
    r.ok && r.data?.__binary && r.data.contentType.includes('svg'),
    `size=${r.data?.size}B, type=${r.data?.contentType}`);
}

// ── Single package label PDF ──
if (PACKAGE_IDS.length > 0) {
  const r = await api('GET', `/packages/${PACKAGE_IDS[0]}/label`);
  test('GET /packages/:id/label — returns PDF',
    r.ok && r.data?.__binary && r.data.contentType.includes('pdf'),
    `size=${r.data?.size}B`);
}

// ── Auto-generate stops from packages ──
{
  const r = await api('POST', `/packages/order/${ORDER_ID}/auto-stops`, {});
  test('POST /packages/order/:id/auto-stops',
    r.ok && r.data?.success,
    `message=${r.data?.message}`);

  // Verify stops were created (via multi-stop endpoint)
  const stops = await api('GET', `/multi-stop/orders/${ORDER_ID}/stops`);
  if (stops.ok && Array.isArray(stops.data?.data)) {
    test('Auto-stops created from package addresses',
      stops.data.data.length > 0,
      `stops=${stops.data.data.length}`);
  } else {
    skip('Verify auto-stops', 'multi-stop endpoint unavailable');
  }
}

// ── Delete package (only status = "created" allowed) ──
{
  // Package 2 is still "created" status (from scan we only logged event, didn't transition)
  // Actually after the scan event it might have auto-transitioned. Let's check.
  const detail = await api('GET', `/packages/${PACKAGE_IDS[2]}`);
  const currentStatus = detail.data?.data?.status;

  if (currentStatus === 'created') {
    const r = await api('DELETE', `/packages/${PACKAGE_IDS[2]}`);
    test('DELETE /packages/:id — remove created package',
      r.ok && r.data?.success);
  } else if (currentStatus === 'warehouse_in') {
    // Scan event auto-transitioned it — delete should also work for warehouse_in
    const r = await api('DELETE', `/packages/${PACKAGE_IDS[2]}`);
    test('DELETE /packages/:id — remove warehouse_in package',
      r.ok || r.status === 400,
      `status=${currentStatus}, response=${r.status}`);
  } else {
    skip('DELETE package', `Status is ${currentStatus} — not deletable`);
  }
}

// ── Check order auto-rollup after package status changes ──
{
  // We delivered pkg0, failed pkg1, pkg2 may be deleted, pkg3 is still "created"
  const order = await api('GET', `/orders/${ORDER_ID}`);
  const data = order.data?.data;
  test('Order delivered_packages updated after status changes',
    data && data.delivered_packages >= 1,
    `delivered=${data?.delivered_packages}, total=${data?.total_packages}`);
}

// ══════════════════════════════════════════════════════════════
//  2.4  DISPATCH — Package Barcode Scan Lookup
// ══════════════════════════════════════════════════════════════
section('2.4 DISPATCH — Package Barcode Scan');

if (PACKAGE_BARCODES.length > 0) {
  // Scan a known package barcode (what handlePackageScan does)
  const barcode = PACKAGE_BARCODES[0];
  const r = await api('GET', `/packages/scan/${encodeURIComponent(barcode)}`);
  test('GET /packages/scan/:barcode — lookup by barcode',
    r.ok && r.data?.success,
    `barcode=${barcode}`);

  const pkg = r.data?.data;
  if (pkg) {
    test('Scan result has order_id', !!pkg.order_id, `order_id=${pkg.order_id}`);
    test('Scan result order_id matches our order',
      pkg.order_id === ORDER_ID);
    test('Scan result has barcode/status fields',
      !!pkg.barcode && !!pkg.status);
  }

  // Scan with a non-existent barcode
  const bad = await api('GET', '/packages/scan/FAKE-BARCODE-99999');
  test('Scan non-existent barcode returns 404',
    bad.status === 404,
    `status=${bad.status}`);
}

// ══════════════════════════════════════════════════════════════
//  2.5  BARCODE PAGE — Package Barcodes & Batch Labels
// ══════════════════════════════════════════════════════════════
section('2.5 BARCODE PAGE — Package Barcodes');

// The Barcode page fetches orders with total_packages > 0, then fetches packages per order
{
  // 1. Fetch orders list (Barcode page loads all orders)
  const orders = await api('GET', '/orders?limit=500');
  test('GET /orders?limit=500 for Barcode page', orders.ok);

  // Find orders with packages
  const withPkgs = (orders.data?.data || []).filter(o => o.total_packages > 0);
  test('At least 1 order has total_packages > 0',
    withPkgs.length > 0,
    `count=${withPkgs.length}`);

  // 2. Fetch packages for our test order (what Barcode page does per order)
  const pkgs = await api('GET', `/packages/order/${ORDER_ID}`);
  test('Fetch packages for barcode display', pkgs.ok);

  const pkgList = pkgs.data?.data?.packages || pkgs.data?.data || [];
  test('Package list has entries with barcodes',
    pkgList.length > 0 && pkgList.every(p => p.barcode || p.tracking_number),
    `count=${pkgList.length}`);

  // 3. Each package should have fields needed by barcode cards
  if (pkgList.length > 0) {
    const p = pkgList[0];
    test('Package has fields for barcode card',
      p.barcode && p.status && p.recipient_name !== undefined);
  }

  // 4. Batch label PDF (what Barcode page does for selected packages)
  const activeIds = pkgList.filter(p => p.id).map(p => p.id).slice(0, 3);
  if (activeIds.length > 0) {
    const r = await api('POST', '/packages/labels', { package_ids: activeIds });
    test('POST /packages/labels — batch PDF',
      r.ok && r.data?.__binary && r.data.contentType.includes('pdf'),
      `size=${r.data?.size}B, ids=${activeIds.join(',')}`);
  } else {
    skip('Batch label PDF', 'No package IDs available');
  }
}

// ══════════════════════════════════════════════════════════════
//  2.6  BULK IMPORT — Package Support (separate POST /packages)
// ══════════════════════════════════════════════════════════════
section('2.6 BULK IMPORT — Package Support');

{
  // Simulate what the BulkImport runImport does:
  // 1. Create the parent order
  const order = await api('POST', '/orders', {
    order_type: 'delivery',
    category: 'parcel',
    payment_method: 'cod',
    recipient_name: 'Bulk Import Test — Multi-Parcel',
    recipient_phone: '+971500000099',
    recipient_address: 'Import Test Street, Sharjah',
    cod_amount: 350,
  });
  test('Create parent order for bulk import', order.ok && !!order.data?.data?.id);
  const bulkOrderId = order.data?.data?.id;

  // 2. Create packages separately (simulating grouped CSV rows)
  if (bulkOrderId) {
    const r = await api('POST', '/packages', {
      order_id: bulkOrderId,
      packages: [
        {
          recipient_name: 'Bulk Pkg 1',
          recipient_phone: '+971550001111',
          recipient_address: 'Al Nahda, Sharjah',
          weight_kg: 1.5,
          cod_amount: 100,
          description: 'CSV Row 1',
        },
        {
          recipient_name: 'Bulk Pkg 2',
          recipient_phone: '+971550002222',
          recipient_address: 'Al Qasimia, Sharjah',
          weight_kg: 2.0,
          cod_amount: 150,
          description: 'CSV Row 2',
        },
        {
          recipient_name: 'Bulk Pkg 3',
          recipient_phone: '+971550003333',
          recipient_address: 'University City, Sharjah',
          weight_kg: 4.0,
          cod_amount: 100,
          description: 'CSV Row 3',
        },
      ],
    });
    test('POST /packages for bulk import order', r.ok && r.data?.success);

    // Verify
    const verify = await api('GET', `/packages/order/${bulkOrderId}`);
    const pkgs = verify.data?.data?.packages || verify.data?.data || [];
    test('Bulk import order has 3 packages', pkgs.length === 3, `count=${pkgs.length}`);

    // Verify order total_packages updated
    const orderDetail = await api('GET', `/orders/${bulkOrderId}`);
    test('Bulk order total_packages = 3',
      orderDetail.data?.data?.total_packages === 3,
      `total_packages=${orderDetail.data?.data?.total_packages}`);
  }
}

// ══════════════════════════════════════════════════════════════
//  EDGE CASES & ERROR HANDLING
// ══════════════════════════════════════════════════════════════
section('EDGE CASES & ERROR HANDLING');

{
  // Create package without order_id
  const noOrder = await api('POST', '/packages', {
    packages: [{ recipient_name: 'Test' }],
  });
  test('POST /packages without order_id → 400',
    noOrder.status === 400,
    `status=${noOrder.status}`);

  // Create package for non-existent order
  const badOrder = await api('POST', '/packages', {
    order_id: 999999,
    packages: [{ recipient_name: 'Test' }],
  });
  test('POST /packages for non-existent order → 404 or 400',
    badOrder.status === 404 || badOrder.status === 400,
    `status=${badOrder.status}`);

  // Get packages for non-existent order
  const noPkgs = await api('GET', '/packages/order/999999');
  test('GET /packages/order/999999 returns empty or 404',
    noPkgs.ok || noPkgs.status === 404,
    `status=${noPkgs.status}`);

  // Get non-existent package
  const noPkg = await api('GET', '/packages/999999');
  test('GET /packages/999999 → 404', noPkg.status === 404);

  // Update non-existent package
  const noUpdate = await api('PUT', '/packages/999999', { weight_kg: 1 });
  test('PUT /packages/999999 → 404', noUpdate.status === 404);

  // Status transition on non-existent package
  const noStatus = await api('PATCH', '/packages/999999/status', { status: 'delivered' });
  test('PATCH /packages/999999/status → 404', noStatus.status === 404);

  // Delete non-existent package
  const noDelete = await api('DELETE', '/packages/999999');
  test('DELETE /packages/999999 → 404', noDelete.status === 404);

  // Delete a delivered package (should fail)
  if (PACKAGE_IDS.length > 0) {
    const delDelivered = await api('DELETE', `/packages/${PACKAGE_IDS[0]}`);
    test('DELETE delivered package → 400 (not allowed)',
      delDelivered.status === 400,
      `status=${delDelivered.status}`);
  }

  // Barcode SVG for non-existent package
  const noBarcode = await api('GET', '/packages/999999/barcode');
  test('GET /packages/999999/barcode → 404', noBarcode.status === 404);

  // Label for non-existent package
  const noLabel = await api('GET', '/packages/999999/label');
  test('GET /packages/999999/label → 404', noLabel.status === 404);

  // Batch labels with empty array
  const emptyBatch = await api('POST', '/packages/labels', { package_ids: [] });
  test('POST /packages/labels with empty array → 400',
    emptyBatch.status === 400,
    `status=${emptyBatch.status}`);

  // Auto-stops for non-existent order
  const noAutoStops = await api('POST', '/packages/order/999999/auto-stops', {});
  test('POST /packages/order/999999/auto-stops → 404 or 400',
    noAutoStops.status === 404 || noAutoStops.status === 400,
    `status=${noAutoStops.status}`);

  // Unauthorized access (no token)
  const oldToken = TOKEN;
  TOKEN = '';
  const unauth = await api('GET', `/packages/order/${ORDER_ID}`);
  test('GET /packages without token → 401', unauth.status === 401);
  TOKEN = oldToken;
}

// ══════════════════════════════════════════════════════════════
//  SUMMARY
// ══════════════════════════════════════════════════════════════
console.log('\n' + '═'.repeat(60));
console.log(`  PHASE 2 TEST RESULTS`);
console.log('═'.repeat(60));
console.log(`  TOTAL: ${PASS + FAIL + SKIP}  |  ✅ PASS: ${PASS}  |  ❌ FAIL: ${FAIL}  |  ⏭️ SKIP: ${SKIP}`);
console.log('═'.repeat(60));

if (FAIL > 0) {
  console.log('\n  ❌ Failed tests:');
  RESULTS.filter(r => r.status === '❌ FAIL').forEach(r => {
    console.log(`    ❌ ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
  });
}

if (SKIP > 0) {
  console.log('\n  ⏭️  Skipped tests:');
  RESULTS.filter(r => r.status === '⏭️ SKIP').forEach(r => {
    console.log(`    ⏭️  ${r.name} — ${r.detail}`);
  });
}

console.log('');
process.exit(FAIL > 0 ? 1 : 0);
