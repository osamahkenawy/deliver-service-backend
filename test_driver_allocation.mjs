#!/usr/bin/env node
/**
 * Driver Allocation E2E Test
 * Creates an isolated tenant + drivers + orders, then exercises every
 * scenario from DRIVER_ALLOCATION_SCENARIOS.txt against the live API.
 *
 * Usage:  node test_driver_allocation.mjs
 * Pre-req: backend running on localhost:4001, MySQL up.
 */
import mysql from 'mysql2/promise';
import jwt from 'jsonwebtoken';

const BASE = 'http://localhost:4001/api';
const JWT_SECRET = 'traseallo_delivery_secret_2026';
const DB = { host: '127.0.0.1', port: 3306, user: 'root', password: 'RootPassword123!', database: 'traseallo_delivery' };

const SUFFIX = `dalloc_${Date.now()}`;
let TENANT_ID, USER_ID, TOKEN;
const drivers = {};         // alias → { id, ... }
const orders  = {};         // alias → { id, order_number, ... }
const created = { tenants: [], users: [], drivers: [], orders: [], settings: [] };

let pool;
const log = (...a) => console.log(...a);

const passLog = [], failLog = [];
async function test(label, fn) {
  process.stdout.write(`  · ${label} … `);
  try { await fn(); console.log('\x1b[32mPASS\x1b[0m'); passLog.push(label); }
  catch (e) { console.log('\x1b[31mFAIL\x1b[0m  ' + (e.message || e)); failLog.push({ label, err: e.message }); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function assertEq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'assertEq'}: expected ${b}, got ${a}`); }

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

/* ── Setup helpers ── */
async function setupTenant() {
  const [r1] = await pool.execute(
    "INSERT INTO tenants (name, slug, industry, country, currency, timezone, status) VALUES (?,?,?,?,?,?, 'active')",
    [`Test ${SUFFIX}`, SUFFIX, 'logistics', 'AE', 'AED', 'Asia/Dubai']
  );
  TENANT_ID = r1.insertId; created.tenants.push(TENANT_ID);

  const [r2] = await pool.execute(
    'INSERT INTO users (tenant_id, full_name, username, email, password, role, is_active) VALUES (?,?,?,?,?,?,1)',
    [TENANT_ID, 'Test Admin', `admin_${SUFFIX}`, `admin_${SUFFIX}@test.local`, '$2a$10$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQR', 'admin']
  );
  USER_ID = r2.insertId; created.users.push(USER_ID);
  TOKEN = jwt.sign({ id: USER_ID, username: `admin_${SUFFIX}`, role: 'admin', tenant_id: TENANT_ID }, JWT_SECRET, { expiresIn: '1h' });
}

async function seedDriver(alias, { name, vehicle_type='motorcycle', rating=5.0, status='available', is_active=1, lat=null, lng=null }) {
  const [r] = await pool.execute(
    'INSERT INTO drivers (tenant_id, full_name, phone, vehicle_type, status, is_active, rating) VALUES (?,?,?,?,?,?,?)',
    [TENANT_ID, name, `+9715${Math.floor(10000000+Math.random()*89999999)}`, vehicle_type, status, is_active, rating]
  );
  const id = r.insertId; created.drivers.push(id);
  if (lat != null && lng != null) {
    await pool.execute('INSERT INTO driver_locations (driver_id, lat, lng) VALUES (?,?,?)', [id, lat, lng]);
  }
  drivers[alias] = { id, name, vehicle_type, rating, status, lat, lng };
  return drivers[alias];
}

async function seedOrder(alias, { weight_kg=5, sender_lat=25.20, sender_lng=55.27, recipient_lat=25.21, recipient_lng=55.28, status='pending' }={}) {
  const orderNumber = `T-${SUFFIX}-${alias}`;
  const [r] = await pool.execute(
    `INSERT INTO orders (tenant_id, order_number, recipient_name, recipient_phone, recipient_address, recipient_emirate,
                         sender_lat, sender_lng, recipient_lat, recipient_lng, weight_kg, status, payment_method)
     VALUES (?,?,?,?,?,'Dubai',?,?,?,?,?,?, 'cod')`,
    [TENANT_ID, orderNumber, `Recv ${alias}`, '+971500000000', '123 Test St', sender_lat, sender_lng, recipient_lat, recipient_lng, weight_kg, status]
  );
  const id = r.insertId; created.orders.push(id);
  orders[alias] = { id, order_number: orderNumber, weight_kg };
  return orders[alias];
}

async function setSetting(key, value) {
  await pool.execute(
    'INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE `value`=VALUES(`value`)',
    [TENANT_ID, key, String(value), typeof value === 'boolean' ? 'boolean' : (typeof value === 'number' ? 'number' : 'string')]
  );
  if (!created.settings.includes(key)) created.settings.push(key);
}
async function clearSettings() {
  await pool.execute('DELETE FROM settings WHERE tenant_id = ?', [TENANT_ID]);
}

async function resetOrder(alias) {
  await pool.execute("UPDATE orders SET driver_id=NULL, status='pending' WHERE id=?", [orders[alias].id]);
  await pool.execute('UPDATE order_assignments SET is_current=FALSE WHERE order_id=?', [orders[alias].id]);
}
async function resetDriver(alias, status='available') {
  await pool.execute('UPDATE drivers SET status=?, is_active=TRUE WHERE id=?', [status, drivers[alias].id]);
}
async function activeOrdersFor(driverId) {
  const [rows] = await pool.execute(
    "SELECT COUNT(*) c FROM orders WHERE driver_id=? AND status IN ('assigned','accepted','picked_up','in_transit')",
    [driverId]
  );
  return rows[0].c;
}

/* Wipe all orders/assignments/packages for our tenant (used between batch tests). */
async function purgeOrders() {
  await pool.execute('DELETE FROM order_assignments WHERE order_id IN (SELECT id FROM orders WHERE tenant_id=?)', [TENANT_ID]);
  await pool.execute('DELETE FROM order_status_logs WHERE order_id IN (SELECT id FROM orders WHERE tenant_id=?)', [TENANT_ID]);
  await pool.execute('DELETE FROM packages WHERE tenant_id=?', [TENANT_ID]).catch(()=>{});
  await pool.execute('DELETE FROM invoices WHERE tenant_id=?', [TENANT_ID]).catch(()=>{});
  await pool.execute('DELETE FROM orders WHERE tenant_id=?', [TENANT_ID]);
  for (const k of Object.keys(orders)) delete orders[k];
}

/* ── Cleanup ── */
async function cleanup() {
  if (!TENANT_ID) return;
  await pool.execute('DELETE FROM order_assignments WHERE order_id IN (SELECT id FROM orders WHERE tenant_id=?)', [TENANT_ID]);
  await pool.execute('DELETE FROM order_status_logs WHERE order_id IN (SELECT id FROM orders WHERE tenant_id=?)', [TENANT_ID]);
  await pool.execute('DELETE FROM packages WHERE tenant_id=?', [TENANT_ID]);
  await pool.execute('DELETE FROM invoices WHERE tenant_id=?', [TENANT_ID]).catch(()=>{});
  await pool.execute('DELETE FROM orders WHERE tenant_id=?', [TENANT_ID]);
  await pool.execute('DELETE FROM driver_locations WHERE driver_id IN (SELECT id FROM drivers WHERE tenant_id=?)', [TENANT_ID]);
  await pool.execute('DELETE FROM drivers WHERE tenant_id=?', [TENANT_ID]);
  await pool.execute('DELETE FROM settings WHERE tenant_id=?', [TENANT_ID]);
  await pool.execute('DELETE FROM users WHERE tenant_id=?', [TENANT_ID]);
  await pool.execute('DELETE FROM tenants WHERE id=?', [TENANT_ID]);
}

/* ═════════════════════ MAIN ═════════════════════ */
async function main() {
  pool = await mysql.createPool(DB);
  log(`\n🧪 Driver Allocation E2E Test  (tenant suffix: ${SUFFIX})\n`);

  await setupTenant();
  log(`   tenant_id=${TENANT_ID}  user_id=${USER_ID}\n`);

  /* Seed pool of drivers — Dubai area:
     Downtown (25.20, 55.27) | Marina (25.08, 55.14) | Sharjah (25.34, 55.40) */
  await seedDriver('moto_close',    { name: 'Moto Close',  vehicle_type: 'motorcycle', rating: 4.8, lat: 25.205, lng: 55.275 });
  await seedDriver('car_far',       { name: 'Car Far',     vehicle_type: 'car',        rating: 4.9, lat: 25.080, lng: 55.140 });
  await seedDriver('van_med',       { name: 'Van Med',     vehicle_type: 'van',        rating: 3.5, lat: 25.230, lng: 55.300 });
  await seedDriver('truck_far',     { name: 'Truck Far',   vehicle_type: 'truck',      rating: 4.2, lat: 25.340, lng: 55.400 });
  await seedDriver('moto_offline',  { name: 'Moto Offline',vehicle_type: 'motorcycle', rating: 5.0, status: 'offline', lat: 25.21, lng: 55.27 });
  await seedDriver('moto_inactive', { name: 'Moto Inactive',vehicle_type: 'motorcycle', rating: 5.0, is_active: 0, lat: 25.21, lng: 55.27 });

  /* ───────────── GROUP A — Manual Assign ───────────── */
  log('\nGROUP A — Manual /assign');
  await seedOrder('A1', { weight_kg: 3 });
  await test('A1 happy path: assign moto_close to A1', async () => {
    const r = await api('POST', '/dispatch/assign', { order_id: orders.A1.id, driver_id: drivers.moto_close.id });
    assertEq(r.status, 200, 'status'); assert(r.data.success, 'success');
    const [[row]] = [await pool.execute('SELECT driver_id, status FROM orders WHERE id=?', [orders.A1.id])];
    assertEq(row[0].driver_id, drivers.moto_close.id, 'driver_id stored');
    assertEq(row[0].status, 'assigned', 'status=assigned');
    const [drv] = await pool.execute('SELECT status FROM drivers WHERE id=?', [drivers.moto_close.id]);
    assertEq(drv[0].status, 'busy', 'driver flipped busy');
  });

  await test('A2 validation: missing driver_id → 400', async () => {
    const r = await api('POST', '/dispatch/assign', { order_id: orders.A1.id });
    assertEq(r.status, 400);
  });

  await test('A3 cross-tenant order → 404', async () => {
    const [other] = await pool.execute("SELECT id FROM orders WHERE tenant_id != ? LIMIT 1", [TENANT_ID]);
    const r = await api('POST', '/dispatch/assign', { order_id: other[0].id, driver_id: drivers.moto_close.id });
    assertEq(r.status, 404);
  });

  await test('A5 reassign: moto_close → car_far, only one is_current row', async () => {
    const r = await api('POST', '/dispatch/assign', { order_id: orders.A1.id, driver_id: drivers.car_far.id });
    assertEq(r.status, 200);
    const [rows] = await pool.execute('SELECT COUNT(*) c FROM order_assignments WHERE order_id=? AND is_current=TRUE', [orders.A1.id]);
    assertEq(rows[0].c, 1, 'exactly one current assignment');
  });

  /* ───────────── GROUP B — Manual Unassign ───────────── */
  log('\nGROUP B — Manual /unassign');
  await test('B1 unassign: status→confirmed, driver_id null, driver back to available', async () => {
    const r = await api('POST', '/dispatch/unassign', { order_id: orders.A1.id, reason: 'qa-test' });
    assertEq(r.status, 200);
    const [[o]] = [await pool.execute('SELECT driver_id, status FROM orders WHERE id=?', [orders.A1.id])];
    assertEq(o[0].driver_id, null, 'driver_id null');
    assertEq(o[0].status, 'confirmed', 'status=confirmed');
    // car_far had no other active orders so should be back to available
    const [drv] = await pool.execute('SELECT status FROM drivers WHERE id=?', [drivers.car_far.id]);
    assertEq(drv[0].status, 'available', 'driver back to available');
  });

  await test('B3 audit: unassign reason persisted to status logs', async () => {
    const [logs] = await pool.execute("SELECT note FROM order_status_logs WHERE order_id=? AND status='confirmed' ORDER BY id DESC LIMIT 1", [orders.A1.id]);
    assert(logs.length && /qa-test/.test(logs[0].note), 'reason captured');
  });

  /* ───────────── GROUP C — Single Auto-Assign ───────────── */
  log('\nGROUP C — Single /auto-assign');

  // Reset and prepare
  await resetOrder('A1');
  await Promise.all(['moto_close','car_far','van_med','truck_far'].map(a => resetDriver(a)));
  await clearSettings();

  await test('C1 happy: nearest motorbike (moto_close) wins for light parcel near Downtown', async () => {
    await seedOrder('C1', { weight_kg: 2, sender_lat: 25.205, sender_lng: 55.275 });
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C1.id });
    assertEq(r.status, 200); assert(r.data.success, 'success');
    const [[o]] = [await pool.execute('SELECT driver_id FROM orders WHERE id=?', [orders.C1.id])];
    assertEq(o[0].driver_id, drivers.moto_close.id, 'closest driver picked');
  });

  await test('C5 already-assigned → 404', async () => {
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C1.id });
    assertEq(r.status, 404);
  });

  await test('C7 cap=1 + closest already at cap → next driver wins', async () => {
    await setSetting('max_orders_per_driver', 1);  // moto_close already has C1, so now capped
    await seedOrder('C7', { weight_kg: 2, sender_lat: 25.205, sender_lng: 55.275 });
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C7.id });
    assertEq(r.status, 200);
    const [[o]] = [await pool.execute('SELECT driver_id FROM orders WHERE id=?', [orders.C7.id])];
    assert(o[0].driver_id !== drivers.moto_close.id, 'moto_close excluded by cap');
  });

  await test('C7b all at cap or no avail → 409', async () => {
    await setSetting('max_orders_per_driver', 1);
    // C1 + C7 already gave 2 drivers a load of 1; assign 2 more to fill the rest
    await seedOrder('C7c', { weight_kg: 2 });
    await seedOrder('C7d', { weight_kg: 2 });
    await api('POST', '/dispatch/auto-assign', { order_id: orders.C7c.id });
    await api('POST', '/dispatch/auto-assign', { order_id: orders.C7d.id });
    await seedOrder('C7e', { weight_kg: 2 });
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C7e.id });
    assertEq(r.status, 409, 'expect 409');
    // Either the cap filter triggered (rejected.capped) or all drivers became 'busy'
    // (no available) — both are valid hard-stop paths under cap=1.
    const cap = r.data?.data?.rejected?.capped || 0;
    const noAvail = /no available drivers/i.test(r.data?.message || '');
    assert(cap > 0 || noAvail, 'expected cap rejection or no-available path');
  });

  await test('C8 min_driver_rating filter blocks low-rated drivers', async () => {
    await clearSettings();
    // Reset all assignments
    await pool.execute('UPDATE orders SET driver_id=NULL, status=\'pending\' WHERE tenant_id=?', [TENANT_ID]);
    await pool.execute('UPDATE order_assignments SET is_current=FALSE WHERE order_id IN (SELECT id FROM orders WHERE tenant_id=?)', [TENANT_ID]);
    await Promise.all(['moto_close','car_far','van_med','truck_far'].map(a => resetDriver(a)));
    await setSetting('min_driver_rating', 4.6);  // van_med (3.5) and truck_far (4.2) excluded
    await seedOrder('C8', { weight_kg: 2, sender_lat: 25.205, sender_lng: 55.275 });
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C8.id });
    assertEq(r.status, 200);
    const [[o]] = [await pool.execute('SELECT driver_id FROM orders WHERE id=?', [orders.C8.id])];
    const picked = o[0].driver_id;
    assert([drivers.moto_close.id, drivers.car_far.id].includes(picked), 'only high-rated driver picked');
  });

  await test('C8b min_driver_rating=4.95 → no eligible → 409', async () => {
    await setSetting('min_driver_rating', 4.95);
    await pool.execute('UPDATE orders SET driver_id=NULL, status=\'pending\' WHERE tenant_id=?', [TENANT_ID]);
    await Promise.all(['moto_close','car_far','van_med','truck_far'].map(a => resetDriver(a)));
    await seedOrder('C8b', { weight_kg: 2 });
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C8b.id });
    assertEq(r.status, 409);
    assert((r.data?.data?.rejected?.rating || 0) > 0, 'rating rejection counted');
  });

  await test('C9b vehicle capacity: 300 kg order → only truck_far eligible', async () => {
    await clearSettings();
    await pool.execute('UPDATE orders SET driver_id=NULL, status=\'pending\' WHERE tenant_id=?', [TENANT_ID]);
    await Promise.all(['moto_close','car_far','van_med','truck_far'].map(a => resetDriver(a)));
    await seedOrder('C9b', { weight_kg: 300, sender_lat: 25.34, sender_lng: 55.40 });
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C9b.id });
    assertEq(r.status, 200);
    const [[o]] = [await pool.execute('SELECT driver_id FROM orders WHERE id=?', [orders.C9b.id])];
    assertEq(o[0].driver_id, drivers.truck_far.id, 'only truck driver eligible');
  });

  await test('C9a vehicle capacity: 300 kg + no truck → 409 capacity', async () => {
    await pool.execute('UPDATE drivers SET status=\'offline\' WHERE id=?', [drivers.truck_far.id]);
    await pool.execute('UPDATE orders SET driver_id=NULL, status=\'pending\' WHERE id=?', [orders.C9b.id]);
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C9b.id });
    assertEq(r.status, 409);
    assert((r.data?.data?.rejected?.capacity || 0) > 0, 'capacity rejection counted');
    await resetDriver('truck_far'); // restore
  });

  await test('C10a max distance 1 km, all drivers > 1 km from Sharjah → 409 out-of-range', async () => {
    await clearSettings();
    await setSetting('max_assign_distance_km', 1);
    await pool.execute('UPDATE orders SET driver_id=NULL, status=\'pending\' WHERE tenant_id=?', [TENANT_ID]);
    await Promise.all(['moto_close','car_far','van_med','truck_far'].map(a => resetDriver(a)));
    await seedOrder('C10a', { weight_kg: 1, sender_lat: 24.470, sender_lng: 54.370 });  // Abu Dhabi corniche, far
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C10a.id });
    assertEq(r.status, 409);
    assert(/within/i.test(r.data.message || ''), 'mentions distance');
  });

  await test('C6 no available drivers → 409', async () => {
    await pool.execute("UPDATE drivers SET status='offline' WHERE tenant_id=?", [TENANT_ID]);
    await clearSettings();
    await pool.execute('UPDATE orders SET driver_id=NULL, status=\'pending\' WHERE tenant_id=?', [TENANT_ID]);
    await seedOrder('C6', { weight_kg: 2 });
    const r = await api('POST', '/dispatch/auto-assign', { order_id: orders.C6.id });
    assertEq(r.status, 409);
    await Promise.all(['moto_close','car_far','van_med','truck_far'].map(a => resetDriver(a)));
  });

  /* ───────────── GROUP D — Batch ───────────── */
  log('\nGROUP D — /auto-assign-all');

  await test('D1 happy: 4 light orders distributed across drivers', async () => {
    await clearSettings();
    await purgeOrders();
    await Promise.all(['moto_close','car_far','van_med','truck_far'].map(a => resetDriver(a)));
    for (let i=0;i<4;i++) await seedOrder(`D1_${i}`, { weight_kg: 2, sender_lat: 25.205, sender_lng: 55.275 });
    const r = await api('POST', '/dispatch/auto-assign-all', {});
    assertEq(r.status, 200);
    assertEq(r.data.assigned, 4, `assigned=4`);
    assert(r.data.config && typeof r.data.config.maxOrdersPerDriver === 'number', 'config echoed');
  });

  await test('D4 cap counts pre-existing load (regression)', async () => {
    await clearSettings();
    await setSetting('max_orders_per_driver', 5);
    await purgeOrders();
    await Promise.all(['moto_close','car_far','van_med','truck_far'].map(a => resetDriver(a)));
    // Pre-load moto_close with 4 active orders manually
    for (let i=0;i<4;i++) {
      const o = await seedOrder(`D4_pre_${i}`, { weight_kg: 1 });
      await pool.execute("UPDATE orders SET driver_id=?, status='assigned' WHERE id=?", [drivers.moto_close.id, o.id]);
    }
    // Make only moto_close eligible for fresh batch
    await pool.execute("UPDATE drivers SET status='offline' WHERE id IN (?,?,?)", [drivers.car_far.id, drivers.van_med.id, drivers.truck_far.id]);
    // Now seed 3 new pending orders → cap=5, pre=4, so only 1 should fit; 2 skipped
    for (let i=0;i<3;i++) await seedOrder(`D4_new_${i}`, { weight_kg: 1 });
    await pool.execute("UPDATE drivers SET status='available' WHERE id=?", [drivers.moto_close.id]);
    const r = await api('POST', '/dispatch/auto-assign-all', {});
    assertEq(r.status, 200);
    assertEq(r.data.assigned, 1, 'only 1 new order fits under cap');
    assertEq(r.data.skipped_count, 2, '2 skipped due to cap');
    assert(r.data.skipped.every(s => s.reason === 'no_eligible_driver'), 'reason=no_eligible_driver');
    const c = await activeOrdersFor(drivers.moto_close.id);
    assertEq(c, 5, 'moto_close exactly at cap');
    await Promise.all(['car_far','van_med','truck_far'].map(a => resetDriver(a)));
  });

  await test('D5 mixed weights: heavy order skipped if no truck available', async () => {
    await clearSettings();
    await purgeOrders();
    await Promise.all(['moto_close','car_far','van_med'].map(a => resetDriver(a)));
    await pool.execute("UPDATE drivers SET status='offline' WHERE id=?", [drivers.truck_far.id]);
    await seedOrder('D5_light', { weight_kg: 2 });
    await seedOrder('D5_heavy', { weight_kg: 300 });
    const r = await api('POST', '/dispatch/auto-assign-all', {});
    assertEq(r.status, 200);
    assertEq(r.data.assigned, 1, 'only light assigned');
    assert(r.data.skipped.some(s => s.order_number.includes('D5_heavy')), 'heavy skipped');
    await resetDriver('truck_far');
  });

  /* ───────────── GROUP G — Security ───────────── */
  log('\nGROUP G — Security / tenant isolation');
  await test('G4 unauth → 401', async () => {
    const res = await fetch(BASE + '/dispatch');
    assertEq(res.status, 401);
  });

  /* ───────────── GROUP F — Settings round-trip ───────────── */
  log('\nGROUP F — Config round-trip');
  await test('F2 PUT /settings persists config & GET reads back', async () => {
    const put = await api('PUT', '/settings', {
      settings: { max_orders_per_driver: 7, min_driver_rating: 4.0, max_assign_distance_km: 25, enforce_vehicle_capacity: false },
    });
    assertEq(put.status, 200);
    const get = await api('GET', '/settings');
    assertEq(get.status, 200);
    const s = get.data?.data?.settings || {};
    assertEq(Number(s.max_orders_per_driver), 7);
    assertEq(Number(s.min_driver_rating), 4);
    assertEq(Number(s.max_assign_distance_km), 25);
    assertEq(s.enforce_vehicle_capacity, false);
  });

  /* ───────────── Summary ───────────── */
  log('\n══════════════════════════════════════');
  log(`PASSED: ${passLog.length}    FAILED: ${failLog.length}`);
  if (failLog.length) {
    log('\nFailures:');
    failLog.forEach(f => log(`  ✗ ${f.label}\n      ${f.err}`));
  }
  log('══════════════════════════════════════\n');

  await cleanup();
  await pool.end();
  process.exit(failLog.length ? 1 : 0);
}

main().catch(async e => {
  console.error('\nFATAL', e);
  try { await cleanup(); await pool?.end(); } catch {}
  process.exit(2);
});
