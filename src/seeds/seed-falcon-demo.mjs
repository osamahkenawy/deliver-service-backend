/**
 * Falcon Delivery (tenant_id=4) — Demo Data Seeder
 * Adds: 15 drivers, 20 clients/merchants, 150 orders (mixed statuses/dates)
 *
 * Run on server:
 *   cd /var/www/dispatch/backend
 *   node src/seeds/seed-falcon-demo.mjs
 */
import { readFileSync } from 'fs';
import { createConnection } from 'mysql2/promise';
import { randomBytes } from 'crypto';

// ── Load env from .env file manually (no dotenv package needed) ──
const envFile = readFileSync('/var/www/dispatch/backend/.env', 'utf8');
for (const line of envFile.split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.+)$/);
  if (m) process.env[m[1]] = m[2].trim();
}

const TENANT_ID = 4;

const db = await createConnection({
  host:     process.env.DB_HOST || '127.0.0.1',
  port:     parseInt(process.env.DB_PORT || '3306'),
  user:     process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

const uid  = () => randomBytes(8).toString('hex');
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const rnd  = (min, max) => +(Math.random() * (max - min) + min).toFixed(2);
const rndInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const pastDate = (daysAgo) => {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString().slice(0, 19).replace('T', ' ');
};

// ── Data pools ──────────────────────────────────────────────────
const FIRST_NAMES = [
  'Ahmed','Mohammed','Omar','Khalid','Youssef','Hassan','Ali','Tariq','Saeed','Rashid',
  'Bilal','Nasser','Sultan','Hamad','Faisal','Sami','Ziad','Majid','Rami','Walid',
  'Raj','Amit','Vikram','Arjun','Priya','John','Michael','James','Carlos','Luis',
];
const LAST_NAMES = [
  'Al Rashidi','Al Mansoori','Hassan','Abdullah','Ibrahim','Khalifa','Ahmad','Al Shamsi',
  'Patel','Kumar','Singh','Sharma','Smith','Johnson','Garcia','Martinez','Khan','Ali',
];
const VEHICLES = ['motorcycle','car','van','motorcycle','car','motorcycle'];
const VEHICLE_MODELS = ['Honda CB150','Toyota Camry','Hyundai H1','Yamaha Aerox','Mitsubishi L200','Kia Carnival'];
const VEHICLE_COLORS = ['White','Black','Silver','Red','Blue','Grey'];
const AREAS = [
  'Downtown Dubai','Jumeirah','Deira','Bur Dubai','Al Barsha','Business Bay',
  'DIFC','Karama','Al Quoz','Mirdif','Silicon Oasis','Motor City',
  'Marina','JBR','Palm Jumeirah','Discovery Gardens','International City','Al Nahda',
];
const EMIRATES = ['Dubai','Dubai','Dubai','Sharjah','Abu Dhabi'];
const CLIENT_TYPES = ['business','ecommerce','restaurant','corporate','individual'];
const CLIENT_CATS  = ['ecommerce','restaurant','corporate','retail','food','logistics','healthcare','tech','other'];
const COMPANIES = [
  'Desert Rose Bakery','Falcon Express','Gulf Grocery','Al Noor Pharmacy','TechZone Retail',
  'Bites & Beyond','Swift Store','Marina Supermarket','Jumeirah Foods','Glow Cosmetics',
  'BlueSky Electronics','Pearl Fashion','Urban Eats','Citadel Books','Golden Spice',
  'Al Fares Trading','MedCare Supplies','FreshFarms','SkyMart','Neon Fitness',
];
const ORDER_TYPES  = ['standard','standard','standard','express','same_day','scheduled'];
const CATEGORIES   = ['parcel','parcel','parcel','document','food','grocery','medicine','electronics'];
const PAY_METHODS  = ['cod','cod','cod','prepaid','credit'];
const STATUSES     = [
  'pending','confirmed','assigned','picked_up','in_transit',
  'delivered','delivered','delivered','delivered','failed','cancelled','returned',
];
const DUBAI_COORDS = [
  { lat: 25.2048, lng: 55.2708 }, // Downtown
  { lat: 25.1123, lng: 55.1384 }, // Jumeirah
  { lat: 25.2697, lng: 55.3095 }, // Deira
  { lat: 25.2360, lng: 55.3150 }, // Bur Dubai
  { lat: 25.1074, lng: 55.1760 }, // Al Barsha
  { lat: 25.1870, lng: 55.2741 }, // Business Bay
  { lat: 25.2155, lng: 55.2820 }, // DIFC
  { lat: 25.2527, lng: 55.3072 }, // Karama
  { lat: 25.1574, lng: 55.2349 }, // Al Quoz
  { lat: 25.2048, lng: 55.4015 }, // Mirdif
];

// ── 1. Insert drivers ───────────────────────────────────────────
console.log('\n▶ Inserting 15 drivers...');
const driverIds = [];
for (let i = 1; i <= 15; i++) {
  const name  = `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`;
  const phone = `050${rndInt(1000000, 9999999)}`;
  const vtype = pick(VEHICLES);
  const coord = pick(DUBAI_COORDS);
  const status = pick(['available','available','busy','offline']);
  const joined = pastDate(rndInt(30, 365));
  const deliveries = rndInt(10, 800);

  const [r] = await db.execute(`
    INSERT INTO drivers
      (tenant_id, full_name, phone, email, vehicle_type, vehicle_plate, vehicle_model, vehicle_color,
       status, is_active, rating, total_deliveries, joined_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?)
  `, [
    TENANT_ID, name, phone, `driver${i}.falcon@yopmail.com`,
    vtype, `DXB-${rndInt(10000,99999)}`, pick(VEHICLE_MODELS), pick(VEHICLE_COLORS),
    status, rnd(3.8, 5.0), deliveries, joined, joined,
  ]);
  driverIds.push(r.insertId);
  process.stdout.write(`  ✓ ${name}\n`);
}

// ── 2. Insert clients / merchants ───────────────────────────────
console.log('\n▶ Inserting 20 clients/merchants...');
const clientIds = [];
for (let i = 0; i < 20; i++) {
  const company = COMPANIES[i] || `${pick(FIRST_NAMES)} Trading`;
  const contact = `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`;
  const phone   = `052${rndInt(1000000, 9999999)}`;
  const area    = pick(AREAS);
  const coord   = pick(DUBAI_COORDS);
  const type    = pick(CLIENT_TYPES);
  const cat     = pick(CLIENT_CATS);
  const created = pastDate(rndInt(10, 300));

  const [r] = await db.execute(`
    INSERT INTO clients
      (tenant_id, full_name, company_name, email, phone, type, client_category,
       address_line1, area, city, emirate, latitude, longitude, is_active, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
  `, [
    TENANT_ID, contact, company,
    `client${i + 1}.falcon@yopmail.com`, phone,
    type, cat,
    `${rndInt(1,50)} ${area} Road`, area, 'Dubai', pick(EMIRATES),
    coord.lat + (Math.random() - 0.5) * 0.02,
    coord.lng + (Math.random() - 0.5) * 0.02,
    created,
  ]);
  clientIds.push(r.insertId);
  process.stdout.write(`  ✓ ${company} (${contact})\n`);
}

// ── 3. Insert orders ────────────────────────────────────────────
console.log('\n▶ Inserting 150 orders...');
let inserted = 0;
for (let i = 0; i < 150; i++) {
  const clientId    = pick(clientIds);
  const driverId    = pick(driverIds);
  const status      = pick(STATUSES);
  const orderType   = pick(ORDER_TYPES);
  const cat         = pick(CATEGORIES);
  const payMethod   = pick(PAY_METHODS);
  const area        = pick(AREAS);
  const senderCoord = pick(DUBAI_COORDS);
  const recipCoord  = pick(DUBAI_COORDS);
  const daysAgo     = rndInt(0, 90);
  const createdAt   = pastDate(daysAgo);
  const codAmt      = payMethod === 'cod' ? rnd(25, 800) : 0;
  const deliveryFee = rnd(10, 65);
  const total       = +(codAmt + deliveryFee).toFixed(2);
  const orderNum    = `FAL-${Date.now()}-${uid().slice(0,6).toUpperCase()}`;
  const trackToken  = uid() + uid();
  const weight      = rnd(0.1, 15);

  // resolved timestamps based on status
  let pickedUpAt   = null;
  let deliveredAt  = null;
  let failedAt     = null;
  let payStatus    = 'pending';

  if (['picked_up','in_transit','delivered','failed','returned'].includes(status)) {
    pickedUpAt = pastDate(daysAgo - 0.5);
  }
  if (status === 'delivered') {
    deliveredAt = pastDate(daysAgo - 1);
    payStatus   = payMethod === 'cod' ? 'paid' : 'paid';
  }
  if (status === 'failed') {
    failedAt  = pastDate(daysAgo - 0.3);
    payStatus = 'pending';
  }

  const recipientName  = `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`;
  const recipientPhone = `055${rndInt(1000000, 9999999)}`;
  const senderName     = `${pick(FIRST_NAMES)} Sender`;

  try {
    await db.execute(`
      INSERT INTO orders
        (tenant_id, order_number, client_id, driver_id, status, order_type, category,
         sender_name, sender_phone, sender_address, sender_lat, sender_lng,
         recipient_name, recipient_phone, recipient_address, recipient_area, recipient_emirate,
         recipient_lat, recipient_lng,
         payment_method, payment_status, cod_amount, delivery_fee, total_amount,
         weight_kg, tracking_token,
         picked_up_at, delivered_at, failed_at,
         created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `, [
      TENANT_ID, orderNum, clientId, driverId, status, orderType, cat,
      senderName, `054${rndInt(1000000,9999999)}`,
      `${rndInt(1,50)} ${pick(AREAS)}, Dubai`,
      senderCoord.lat + (Math.random()-0.5)*0.01,
      senderCoord.lng + (Math.random()-0.5)*0.01,
      recipientName, recipientPhone,
      `${rndInt(1,100)} ${area} Street, Dubai`,
      area, pick(EMIRATES),
      recipCoord.lat + (Math.random()-0.5)*0.01,
      recipCoord.lng + (Math.random()-0.5)*0.01,
      payMethod, payStatus, codAmt, deliveryFee, total,
      weight, trackToken,
      pickedUpAt, deliveredAt, failedAt,
      createdAt, createdAt,
    ]);
    inserted++;
    if (inserted % 25 === 0) console.log(`  ✓ ${inserted} orders inserted...`);
  } catch (err) {
    console.warn(`  ⚠ order ${i+1} skipped: ${err.message}`);
  }

  // small delay to avoid duplicate order_number collisions
  await new Promise(r => setTimeout(r, 2));
}

// ── 4. Update driver total_deliveries from real data ────────────
await db.execute(`
  UPDATE drivers d
  SET total_deliveries = (
    SELECT COUNT(*) FROM orders o
    WHERE o.driver_id = d.id AND o.status = 'delivered'
  )
  WHERE tenant_id = ?
`, [TENANT_ID]);

// ── 5. Summary ──────────────────────────────────────────────────
const [[{ dc }]] = await db.execute('SELECT COUNT(*) dc FROM drivers WHERE tenant_id=?', [TENANT_ID]);
const [[{ cc }]] = await db.execute('SELECT COUNT(*) cc FROM clients WHERE tenant_id=?', [TENANT_ID]);
const [[{ oc }]] = await db.execute('SELECT COUNT(*) oc FROM orders  WHERE tenant_id=?', [TENANT_ID]);
const [statuses]  = await db.execute(
  'SELECT status, COUNT(*) n FROM orders WHERE tenant_id=? GROUP BY status ORDER BY n DESC',
  [TENANT_ID]
);

console.log(`\n✅ Done! Falcon Delivery (tenant_id=${TENANT_ID})`);
console.log(`   Drivers : ${dc}`);
console.log(`   Clients : ${cc}`);
console.log(`   Orders  : ${oc} (${inserted} new)`);
console.log('\n   Order status breakdown:');
for (const row of statuses) console.log(`     ${row.status.padEnd(14)} ${row.n}`);

await db.end();
