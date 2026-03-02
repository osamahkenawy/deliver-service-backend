#!/usr/bin/env node
/**
 * ══════════════════════════════════════════════════════════════
 * DEMO DATA SEED SCRIPT — Trasealla Delivery Service
 * ══════════════════════════════════════════════════════════════
 * Creates realistic demo data for stress-testing & demo purposes:
 *   • 10 Drivers (with user accounts)
 *   • 15 Clients (mix of business types)
 *   • 50 Orders  (various statuses, types, payment methods)
 *
 * Usage:
 *   LOCAL:  node seed_demo_data.mjs
 *   PROD:   API_URL=https://delivery.trasealla.com/api node seed_demo_data.mjs
 *
 * Requires login credentials (hardcoded for demo tenant below).
 * All emails use @yopmail.com
 * ══════════════════════════════════════════════════════════════
 */

const API = process.env.API_URL || 'http://localhost:4001/api';

// ── Login credentials (admin of the demo tenant) ──
const LOGIN_USERNAME = process.env.LOGIN_USER || 'admin';
const LOGIN_PASSWORD = process.env.LOGIN_PASS || 'Demo@2026';

// ── Helpers ──────────────────────────────────────────────────
async function api(method, path, body, token) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (token) opts.headers['Authorization'] = `Bearer ${token}`;
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(`${API}${path}`, opts);
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ...json };
}

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function rand(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
function randDec(min, max, decimals = 2) { return parseFloat((Math.random() * (max - min) + min).toFixed(decimals)); }

// ── UAE realistic data ───────────────────────────────────────
const UAE_AREAS = [
  { area: 'Deira', emirate: 'Dubai', lat: 25.2697, lng: 55.3095 },
  { area: 'Bur Dubai', emirate: 'Dubai', lat: 25.2532, lng: 55.2929 },
  { area: 'JBR', emirate: 'Dubai', lat: 25.0777, lng: 55.1338 },
  { area: 'Dubai Marina', emirate: 'Dubai', lat: 25.0804, lng: 55.1403 },
  { area: 'Downtown Dubai', emirate: 'Dubai', lat: 25.1972, lng: 55.2744 },
  { area: 'Jumeirah', emirate: 'Dubai', lat: 25.2171, lng: 55.2538 },
  { area: 'Business Bay', emirate: 'Dubai', lat: 25.1858, lng: 55.2625 },
  { area: 'Al Barsha', emirate: 'Dubai', lat: 25.1134, lng: 55.1948 },
  { area: 'Silicon Oasis', emirate: 'Dubai', lat: 25.1184, lng: 55.3804 },
  { area: 'Al Quoz', emirate: 'Dubai', lat: 25.1557, lng: 55.2331 },
  { area: 'JLT', emirate: 'Dubai', lat: 25.0736, lng: 55.1467 },
  { area: 'Al Karama', emirate: 'Dubai', lat: 25.2458, lng: 55.3027 },
  { area: 'Al Majaz', emirate: 'Sharjah', lat: 25.3387, lng: 55.3900 },
  { area: 'Al Nahda Sharjah', emirate: 'Sharjah', lat: 25.3050, lng: 55.3718 },
  { area: 'Khalifa City', emirate: 'Abu Dhabi', lat: 24.4195, lng: 54.5773 },
  { area: 'Ajman Downtown', emirate: 'Ajman', lat: 25.4052, lng: 55.4447 },
  { area: 'International City', emirate: 'Dubai', lat: 25.1631, lng: 55.4054 },
  { area: 'Discovery Gardens', emirate: 'Dubai', lat: 25.0400, lng: 55.1385 },
  { area: 'Motor City', emirate: 'Dubai', lat: 25.0483, lng: 55.2317 },
  { area: 'Sports City', emirate: 'Dubai', lat: 25.0374, lng: 55.2225 },
];

const FIRST_NAMES = ['Ahmed', 'Mohammed', 'Ali', 'Hassan', 'Omar', 'Khalid', 'Saeed', 'Youssef', 'Ibrahim', 'Faisal', 'Rashid', 'Nasser', 'Hamdan', 'Sultan', 'Tariq'];
const LAST_NAMES  = ['Al-Maktoum', 'Al-Nahyan', 'Al-Qasimi', 'Al-Sharqi', 'Al-Mualla', 'Al-Nuaimi', 'Al-Falasi', 'Al-Marri', 'Al-Suwaidi', 'Al-Shamsi', 'Al-Khoury', 'Al-Balooshi', 'Al-Bloushi', 'Al-Hashimi', 'Al-Zaabi'];

const COMPANY_NAMES = [
  'Emirates Fresh Market', 'Dubai Spice Bazaar', 'Al Reef Pharmacy', 'Gulf Electronics Hub',
  'Sharjah Books & More', 'Palm Couture Fashion', 'Desert Rose Restaurant', 'Marina Gourmet',
  'Al Barsha Hardware', 'JBR Flower Shop', 'Falcon Auto Parts', 'Pearl Jewelry Trading',
  'Heritage Sweets', 'Tech Solutions FZCO', 'Green Valley Organics',
];

const VEHICLE_TYPES  = ['motorcycle', 'car', 'van', 'truck'];
const VEHICLE_COLORS = ['White', 'Silver', 'Black', 'Red', 'Blue', 'Grey'];
const VEHICLE_MODELS = ['Toyota Hilux', 'Nissan Sunny', 'Honda PCX', 'Yamaha NMAX', 'Mitsubishi L300', 'Suzuki APV', 'Toyota Yaris', 'Hyundai Accent', 'KTM Duke', 'Piaggio MP3'];
const PLATE_PREFIXES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z'];
const ORDER_TYPES    = ['standard', 'express', 'same_day'];
const CATEGORIES     = ['parcel', 'document', 'food', 'grocery', 'electronics', 'fragile', 'other'];
const PAY_METHODS    = ['cod', 'cod', 'cod', 'prepaid', 'credit'];  // weighted towards COD
const ORDER_STATUSES = ['pending', 'confirmed', 'assigned', 'picked_up', 'in_transit', 'delivered', 'delivered', 'delivered', 'failed', 'returned']; // weighted towards delivered
const CLIENT_TYPES   = ['business', 'ecommerce', 'restaurant', 'corporate', 'individual'];
const CLIENT_CATS    = ['ecommerce', 'restaurant', 'corporate', 'retail', 'wholesale', 'food', 'logistics', 'healthcare', 'tech', 'other'];

const ITEM_NAMES = [
  'Electronics Package', 'Food Container', 'Document Envelope', 'Medicine Box',
  'Clothing Bundle', 'Spare Parts Kit', 'Fresh Flowers Bouquet', 'Cake Box',
  'Books Bundle', 'Perfume Set', 'Phone Accessories', 'Laptop Bag',
  'Kitchen Supplies', 'Cosmetics Package', 'Jewelry Box',
];

// ── Phone generator (UAE format) ─────────────────────────────
function genPhone() {
  const prefixes = ['050', '052', '054', '055', '056', '058'];
  return `${pick(prefixes)}${rand(1000000, 9999999)}`;
}

function genLicensePlate() {
  return `${pick(PLATE_PREFIXES)} ${rand(10000, 99999)}`;
}

// ══════════════════════════════════════════════════════════════
// MAIN
// ══════════════════════════════════════════════════════════════
async function main() {
  console.log('═══════════════════════════════════════════');
  console.log(' Trasealla Demo Data Seeder');
  console.log(`  API: ${API}`);
  console.log('═══════════════════════════════════════════\n');

  // ── 1. Login ───────────────────────────────────────────────
  console.log('🔐 Logging in...');
  const loginRes = await api('POST', '/auth/login', {
    username: LOGIN_USERNAME,
    password: LOGIN_PASSWORD,
  });
  if (!loginRes.success || !loginRes.data?.token) {
    console.error('❌ Login failed:', loginRes.message || 'No token returned');
    console.error('  → Set LOGIN_USER and LOGIN_PASS env vars if needed');
    process.exit(1);
  }
  const token = loginRes.data.token;
  const user = loginRes.data;
  console.log(`✅ Logged in as ${user.full_name || LOGIN_USERNAME} (tenant: ${user.tenant_name || '?'})\n`);

  // ── 2. Fetch existing zones ────────────────────────────────
  console.log('📍 Fetching zones...');
  const zonesRes = await api('GET', '/zones', null, token);
  const zones = zonesRes.data || [];
  console.log(`   Found ${zones.length} zone(s)\n`);

  // ── 3. Create Drivers ──────────────────────────────────────
  console.log('🚚 Creating 10 drivers...');
  const driverIds = [];
  const drivers = [
    { first: 'Ahmed',    last: 'Al-Falasi',  vehicle: 'motorcycle', model: 'Honda PCX',       color: 'Red' },
    { first: 'Mohammed', last: 'Al-Marri',   vehicle: 'motorcycle', model: 'Yamaha NMAX',     color: 'Blue' },
    { first: 'Ali',      last: 'Al-Shamsi',  vehicle: 'car',        model: 'Toyota Yaris',    color: 'White' },
    { first: 'Hassan',   last: 'Al-Suwaidi', vehicle: 'car',        model: 'Hyundai Accent',  color: 'Silver' },
    { first: 'Omar',     last: 'Al-Khoury',  vehicle: 'van',        model: 'Mitsubishi L300', color: 'White' },
    { first: 'Khalid',   last: 'Al-Balooshi',vehicle: 'motorcycle', model: 'KTM Duke',        color: 'Black' },
    { first: 'Saeed',    last: 'Al-Hashimi', vehicle: 'car',        model: 'Nissan Sunny',    color: 'Grey' },
    { first: 'Youssef',  last: 'Al-Zaabi',   vehicle: 'van',        model: 'Suzuki APV',      color: 'White' },
    { first: 'Ibrahim',  last: 'Al-Nuaimi',  vehicle: 'truck',      model: 'Toyota Hilux',    color: 'Silver' },
    { first: 'Faisal',   last: 'Al-Bloushi', vehicle: 'motorcycle', model: 'Piaggio MP3',     color: 'Black' },
  ];

  for (let i = 0; i < drivers.length; i++) {
    const d = drivers[i];
    const fullName = `${d.first} ${d.last}`;
    const email = `${d.first.toLowerCase()}.${d.last.toLowerCase().replace(/['-]/g, '')}@yopmail.com`;
    const phone = genPhone();
    const res = await api('POST', '/drivers', {
      full_name: fullName,
      phone,
      email,
      vehicle_type: d.vehicle,
      vehicle_plate: genLicensePlate(),
      vehicle_model: d.model,
      vehicle_color: d.color,
      national_id: `784-${rand(1900, 2005)}-${rand(1000000, 9999999)}-${rand(1, 9)}`,
      license_number: `DRV-${rand(100000, 999999)}`,
      zone_id: zones.length ? pick(zones).id : null,
      notes: `Demo driver #${i + 1}`,
      joined_at: `2025-${String(rand(1, 12)).padStart(2, '0')}-${String(rand(1, 28)).padStart(2, '0')}`,
      password: 'Driver@123',
    }, token);

    if (res.success) {
      driverIds.push(res.data.id);
      console.log(`   ✅ ${fullName} (${d.vehicle}) — ${email}`);
    } else {
      console.log(`   ⚠️  ${fullName}: ${res.message}`);
      // If duplicate, try to find existing
      if (res.status === 409) {
        const list = await api('GET', '/drivers', null, token);
        const existing = (list.data || []).find(dr => dr.full_name === fullName);
        if (existing) driverIds.push(existing.id);
      }
    }
  }
  console.log(`   → ${driverIds.length} drivers ready\n`);

  // ── 4. Create Clients ──────────────────────────────────────
  console.log('👥 Creating 15 clients...');
  const clientIds = [];
  const clients = [
    { name: 'Sara Al-Maktoum',      company: 'Emirates Fresh Market',     type: 'business',    cat: 'food',       area: 'Deira' },
    { name: 'Layla Al-Nahyan',      company: 'Dubai Spice Bazaar',        type: 'business',    cat: 'retail',     area: 'Bur Dubai' },
    { name: 'Fatima Al-Qasimi',     company: 'Al Reef Pharmacy',          type: 'corporate',   cat: 'healthcare', area: 'Al Barsha' },
    { name: 'Mariam Al-Sharqi',     company: 'Gulf Electronics Hub',      type: 'ecommerce',   cat: 'tech',       area: 'Silicon Oasis' },
    { name: 'Noura Al-Mualla',      company: 'Palm Couture Fashion',      type: 'ecommerce',   cat: 'ecommerce',  area: 'JBR' },
    { name: 'Reem Al-Falasi',       company: 'Desert Rose Restaurant',    type: 'restaurant',  cat: 'restaurant', area: 'Dubai Marina' },
    { name: 'Hessa Al-Suwaidi',     company: 'Marina Gourmet',            type: 'restaurant',  cat: 'food',       area: 'JLT' },
    { name: 'Amna Al-Marri',        company: 'Al Barsha Hardware',        type: 'business',    cat: 'retail',     area: 'Al Quoz' },
    { name: 'Maitha Al-Khoury',     company: 'JBR Flower Shop',           type: 'individual',  cat: 'other',      area: 'Jumeirah' },
    { name: 'Shamma Al-Balooshi',   company: 'Falcon Auto Parts',         type: 'corporate',   cat: 'logistics',  area: 'International City' },
    { name: 'Salama Al-Hashimi',    company: 'Pearl Jewelry Trading',     type: 'business',    cat: 'wholesale',  area: 'Downtown Dubai' },
    { name: 'Mozah Al-Zaabi',       company: 'Heritage Sweets',           type: 'restaurant',  cat: 'food',       area: 'Al Karama' },
    { name: 'Aisha Al-Nuaimi',      company: 'Tech Solutions FZCO',       type: 'corporate',   cat: 'tech',       area: 'Business Bay' },
    { name: 'Khawla Al-Shamsi',     company: 'Green Valley Organics',     type: 'ecommerce',   cat: 'food',       area: 'Motor City' },
    { name: 'Dana Al-Bloushi',      company: 'Sharjah Books & More',      type: 'business',    cat: 'retail',     area: 'Al Majaz' },
  ];

  for (let i = 0; i < clients.length; i++) {
    const c = clients[i];
    const email = `${c.name.split(' ')[0].toLowerCase()}.${c.name.split(' ').pop().toLowerCase().replace(/['-]/g, '')}@yopmail.com`;
    const phone = genPhone();
    const loc = UAE_AREAS.find(a => a.area === c.area) || pick(UAE_AREAS);

    const res = await api('POST', '/clients', {
      full_name: c.name,
      company_name: c.company,
      email,
      phone,
      phone_alt: rand(0, 1) ? genPhone() : undefined,
      type: c.type,
      client_category: c.cat,
      address_line1: `Building ${rand(1, 50)}, ${loc.area}`,
      area: loc.area,
      city: loc.emirate === 'Dubai' ? 'Dubai' : loc.emirate,
      emirate: loc.emirate,
      latitude: loc.lat + randDec(-0.01, 0.01, 6),
      longitude: loc.lng + randDec(-0.01, 0.01, 6),
      zone_id: zones.length ? pick(zones).id : null,
      credit_limit: c.type === 'corporate' ? rand(5000, 20000) : rand(0, 5000),
      notes: `Demo client #${i + 1} — ${c.company}`,
    }, token);

    if (res.success) {
      clientIds.push(res.data.id);
      console.log(`   ✅ ${c.name} (${c.company}) — ${email}`);
    } else {
      console.log(`   ⚠️  ${c.name}: ${res.message}`);
      if (res.status === 409) {
        const list = await api('GET', '/clients', null, token);
        const existing = (list.data || []).find(cl => cl.full_name === c.name);
        if (existing) clientIds.push(existing.id);
      }
    }
  }
  console.log(`   → ${clientIds.length} clients ready\n`);

  // ── 5. Create Orders ──────────────────────────────────────
  console.log('📦 Creating 50 orders...');
  let orderCount = 0;
  let codCount = 0;
  const createdOrderIds = [];

  const RECIPIENT_NAMES = [
    'Rashid Bin Saeed', 'Hamad Al-Shamsi', 'Tariq Al-Mualla', 'Sultan Al-Balooshi',
    'Nasser Al-Falasi', 'Abdulla Al-Khoury', 'Majed Al-Suwaidi', 'Saif Al-Hashimi',
    'Hamdan Al-Marri', 'Mansoor Al-Zaabi', 'Waleed Al-Nuaimi', 'Fahad Al-Bloushi',
    'Jaber Al-Qasimi', 'Thani Al-Nahyan', 'Zayed Al-Sharqi', 'Rashed Al-Maktoum',
    'Mubarak Al-Ketbi', 'Obaid Al-Ali', 'Humaid Al-Tayer', 'Nawaf Al-Shamsi',
    'Hind Al-Otaiba', 'Maryam Al-Mheiri', 'Jawaher Al-Qasimi', 'Sheikha Al-Ketbi',
    'Latifa Al-Maktoum', 'Shamsa Al-Dhaheri', 'Lubna Al-Qasimi', 'Badria Al-Ali',
  ];

  for (let i = 0; i < 50; i++) {
    const senderLoc = pick(UAE_AREAS);
    const recipientLoc = pick(UAE_AREAS);
    const payMethod = pick(PAY_METHODS);
    const codAmt = payMethod === 'cod' ? rand(20, 500) : 0;
    const deliveryFee = randDec(10, 50);
    const recipientName = pick(RECIPIENT_NAMES);
    const recipientEmail = `${recipientName.split(' ')[0].toLowerCase()}.${recipientName.split(' ').pop().toLowerCase().replace(/['-]/g, '')}@yopmail.com`;
    const orderType = pick(ORDER_TYPES);

    const orderData = {
      client_id: clientIds.length ? pick(clientIds) : null,
      zone_id: zones.length ? pick(zones).id : null,
      order_type: orderType,
      category: pick(CATEGORIES),
      sender_name: clientIds.length ? pick(clients).name : 'Trasealla Warehouse',
      sender_phone: genPhone(),
      sender_address: `${senderLoc.area}, ${senderLoc.emirate === 'Dubai' ? 'Dubai' : senderLoc.emirate}`,
      sender_lat: senderLoc.lat + randDec(-0.005, 0.005, 6),
      sender_lng: senderLoc.lng + randDec(-0.005, 0.005, 6),
      recipient_name: recipientName,
      recipient_phone: genPhone(),
      recipient_email: recipientEmail,
      recipient_address: `Apt ${rand(1, 30)}, Building ${rand(1, 100)}, Street ${rand(1, 50)}, ${recipientLoc.area}`,
      recipient_area: recipientLoc.area,
      recipient_emirate: recipientLoc.emirate,
      recipient_lat: recipientLoc.lat + randDec(-0.005, 0.005, 6),
      recipient_lng: recipientLoc.lng + randDec(-0.005, 0.005, 6),
      weight_kg: randDec(0.1, 25, 1),
      description: pick(ITEM_NAMES),
      special_instructions: rand(0, 3) === 0 ? pick(['Ring doorbell', 'Leave at reception', 'Call before delivery', 'Handle with care', 'Deliver after 5 PM']) : undefined,
      payment_method: payMethod,
      cod_amount: codAmt,
      delivery_fee: deliveryFee,
      discount: rand(0, 5) === 0 ? randDec(1, 10) : 0,
      notes: `Demo order #${i + 1}`,
      items: [{
        name: pick(ITEM_NAMES),
        quantity: rand(1, 5),
        unit_price: randDec(10, 200),
      }],
    };

    const res = await api('POST', '/orders', orderData, token);
    if (res.success) {
      orderCount++;
      createdOrderIds.push({ id: res.data.id, orderNumber: res.data.order_number });
      if (payMethod === 'cod') codCount++;
      console.log(`   ✅ #${res.data.order_number} → ${recipientName} (${recipientLoc.area}) [${payMethod}${codAmt ? ' AED ' + codAmt : ''}]`);
    } else {
      console.log(`   ⚠️  Order #${i + 1}: ${res.message}`);
    }
  }
  console.log(`   → ${orderCount} orders created (${codCount} COD)\n`);

  // ── 6. Progress some orders through statuses ──────────────
  console.log('📊 Progressing orders through statuses...');
  let statusUpdates = 0;

  for (let i = 0; i < createdOrderIds.length; i++) {
    const targetStatus = pick(ORDER_STATUSES);
    const o = createdOrderIds[i];

    // Walk through the status chain to reach the target
    const statusChain = {
      'pending':    [],
      'confirmed':  ['confirmed'],
      'assigned':   ['confirmed', 'assigned'],
      'picked_up':  ['confirmed', 'assigned', 'picked_up'],
      'in_transit': ['confirmed', 'assigned', 'picked_up', 'in_transit'],
      'delivered':  ['confirmed', 'assigned', 'picked_up', 'in_transit', 'delivered'],
      'failed':     ['confirmed', 'assigned', 'picked_up', 'failed'],
      'returned':   ['confirmed', 'assigned', 'picked_up', 'returned'],
    };

    const chain = statusChain[targetStatus] || [];
    let driverId = driverIds.length ? pick(driverIds) : null;

    for (const status of chain) {
      const updateBody = { status };

      // Assign driver when confirming/assigning
      if (status === 'assigned' && driverId) {
        updateBody.driver_id = driverId;
      }
      if (status === 'confirmed' && driverId) {
        updateBody.driver_id = driverId;
      }
      if (status === 'failed') {
        updateBody.failure_reason = pick(['Customer not available', 'Wrong address', 'Refused delivery', 'Area inaccessible']);
      }

      const upRes = await api('PATCH', `/orders/${o.id}/status`, updateBody, token);
      if (upRes.success) {
        statusUpdates++;
      }
    }
  }
  console.log(`   → ${statusUpdates} status transitions applied\n`);

  // ── 7. Summary ─────────────────────────────────────────────
  console.log('═══════════════════════════════════════════');
  console.log(' ✅ SEED COMPLETE');
  console.log(`   Drivers:  ${driverIds.length}`);
  console.log(`   Clients:  ${clientIds.length}`);
  console.log(`   Orders:   ${orderCount} (${codCount} COD)`);
  console.log(`   Status transitions: ${statusUpdates}`);
  console.log('═══════════════════════════════════════════');
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
