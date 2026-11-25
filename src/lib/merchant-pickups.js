/**
 * One merchant's pickups, the profile's Pickups tab (release 1.8d-a, Figma Merchants M4 219:989).
 *
 * - Pickup addresses: the merchant's own address (from their details) and the saved pickup places of their portal
 *   address book (client_saved_addresses), which staff can now add, change, make the default or remove. The New
 *   order sheet offers the same places (GET /orders/merchant-places).
 * - Next pickups: their orders still to collect, by day and place, with the window and the pickup driver (as the
 *   Pickups tab in Dispatch counts them).
 * - Last pickups: the last 14 days on the company's calendar, by day and place: parcels collected, pickups that
 *   failed and why.
 * Pickup schedules, portal pickup requests and the pickup rules come with the merchant portal (phase 8). Until then the
 * main address carries the merchant's pickup days and window (release 1.8e, R20: clients.pickup_plan), which inform
 * and book nothing.
 */
import { query, execute } from './database.js';
import { logAudit } from './audit.js';
import { localDate, dayKey, DAY_MS, tzOffsetMs, zoneOr } from './report-period.js';
import { ensureSignupColumns, parsePickupPlan } from './merchant-signup.js';

export class PickupPlaceError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const OPEN = ['pending', 'confirmed', 'assigned', 'accepted', 'pickup_assigned'];
const OPEN_PICKUP = ['pending_pickup', 'pickup_scheduled', 'en_route_to_pickup', 'driver_arrived', 'pickup_failed'];

let ready = null;
/** The portal's address book table (made by the portal or here, whichever comes first) */
export function ensureSavedAddresses() {
  ready ||= execute(`CREATE TABLE IF NOT EXISTS client_saved_addresses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      tenant_id INT NOT NULL,
      label VARCHAR(100) NOT NULL,
      contact_name VARCHAR(255),
      contact_phone VARCHAR(50),
      address_line1 VARCHAR(500) NOT NULL,
      area VARCHAR(100),
      city VARCHAR(100),
      emirate VARCHAR(50),
      lat DECIMAL(10,7),
      lng DECIMAL(10,7),
      is_default TINYINT(1) DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES clients(id)
    )`).catch((e) => { ready = null; throw e; });
  return ready;
}

const str = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const coord = (v, lim) => { if (v === '' || v == null) return null; const n = Number(v); return Number.isFinite(n) && Math.abs(n) <= lim && n !== 0 ? Math.round(n * 1e7) / 1e7 : NaN; };

async function merchantOf(tenantId, clientId) {
  await ensureSignupColumns();
  const [c] = await query('SELECT id, full_name, company_name, phone, address_line1, area, city, emirate, latitude, longitude, pickup_plan FROM clients WHERE id = ? AND tenant_id = ?', [clientId, tenantId]);
  if (!c) throw new PickupPlaceError(404, 'NOT_FOUND', 'Merchant not found');
  return c;
}

const placeOut = (a) => ({
  id: a.id, label: a.label, contact_name: a.contact_name || null, contact_phone: a.contact_phone || null,
  address: a.address_line1, area: a.area || null, city: a.city || null, emirate: a.emirate || null,
  lat: a.lat != null ? Number(a.lat) : null, lng: a.lng != null ? Number(a.lng) : null, has_pin: a.lat != null && a.lng != null && Number(a.lat) !== 0,
  is_default: !!a.is_default,
});

export async function listPlaces(tenantId, clientId) {
  await ensureSavedAddresses();
  const c = await merchantOf(tenantId, clientId);
  const rows = await query('SELECT * FROM client_saved_addresses WHERE client_id = ? AND tenant_id = ? ORDER BY is_default DESC, label ASC', [c.id, tenantId]);
  return {
    main: c.address_line1 || c.area || c.city ? {
      label: null, address: [c.address_line1, c.area, c.city].filter(Boolean).join(', '),
      has_pin: c.latitude != null && c.longitude != null && Number(c.latitude) !== 0, contact_phone: c.phone || null,
      pickup_plan: parsePickupPlan(c.pickup_plan), // { days, weekdays, from, to } or null
    } : null,
    places: rows.map(placeOut),
  };
}

function readPlace(body) {
  const label = str(body.label, 100);
  const address = str(body.address, 500);
  if (!label) throw new PickupPlaceError(400, 'NO_LABEL', 'Give the place a name');
  if (!address) throw new PickupPlaceError(400, 'NO_ADDRESS', 'Type the address');
  const lat = coord(body.lat, 90), lng = coord(body.lng, 180);
  if (Number.isNaN(lat) || Number.isNaN(lng) || (lat == null) !== (lng == null)) throw new PickupPlaceError(400, 'BAD_PIN', 'The pin isn’t a real place');
  return {
    label, address, lat, lng,
    contact_name: str(body.contact_name, 255), contact_phone: str(body.contact_phone, 50),
    area: str(body.area, 100), city: str(body.city, 100), emirate: str(body.emirate, 50),
  };
}

/** Staff: a new pickup place (the first one, or one asked for, becomes the default) */
export async function addPlace({ tenantId, clientId, userId = null, body = {} }) {
  await ensureSavedAddresses();
  const c = await merchantOf(tenantId, clientId);
  const p = readPlace(body);
  const [{ n }] = await query('SELECT COUNT(*) AS n FROM client_saved_addresses WHERE client_id = ? AND tenant_id = ?', [c.id, tenantId]);
  if (Number(n) >= 30) throw new PickupPlaceError(400, 'TOO_MANY', 'A merchant can keep 30 pickup places');
  const makeDefault = !!body.is_default || Number(n) === 0;
  if (makeDefault) await execute('UPDATE client_saved_addresses SET is_default = 0 WHERE client_id = ? AND tenant_id = ?', [c.id, tenantId]);
  const r = await execute(
    `INSERT INTO client_saved_addresses (client_id, tenant_id, label, contact_name, contact_phone, address_line1, area, city, emirate, lat, lng, is_default)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [c.id, tenantId, p.label, p.contact_name, p.contact_phone, p.address, p.area, p.city, p.emirate, p.lat, p.lng, makeDefault ? 1 : 0]);
  await logAudit({ tenantId, userId, action: 'pickup_place.create', entityType: 'client', entityId: c.id, newValue: { id: r.insertId, ...p, is_default: makeDefault } });
  const [row] = await query('SELECT * FROM client_saved_addresses WHERE id = ?', [r.insertId]);
  return placeOut(row);
}

async function placeRow(tenantId, clientId, id) {
  await ensureSavedAddresses();
  const [a] = await query('SELECT * FROM client_saved_addresses WHERE id = ? AND client_id = ? AND tenant_id = ?', [id, clientId, tenantId]);
  if (!a) throw new PickupPlaceError(404, 'PLACE_NOT_FOUND', 'Pickup place not found');
  return a;
}

/** Staff: change a pickup place, or make it the default */
export async function updatePlace({ tenantId, clientId, id, userId = null, body = {} }) {
  const a = await placeRow(tenantId, clientId, id);
  const p = readPlace({
    label: 'label' in body ? body.label : a.label, address: 'address' in body ? body.address : a.address_line1,
    lat: 'lat' in body ? body.lat : a.lat, lng: 'lng' in body ? body.lng : a.lng,
    contact_name: 'contact_name' in body ? body.contact_name : a.contact_name, contact_phone: 'contact_phone' in body ? body.contact_phone : a.contact_phone,
    area: 'area' in body ? body.area : a.area, city: 'city' in body ? body.city : a.city, emirate: 'emirate' in body ? body.emirate : a.emirate,
  });
  if (body.is_default) await execute('UPDATE client_saved_addresses SET is_default = 0 WHERE client_id = ? AND tenant_id = ?', [a.client_id, tenantId]);
  await execute(
    `UPDATE client_saved_addresses SET label = ?, contact_name = ?, contact_phone = ?, address_line1 = ?, area = ?, city = ?, emirate = ?, lat = ?, lng = ?,
       is_default = ? WHERE id = ?`,
    [p.label, p.contact_name, p.contact_phone, p.address, p.area, p.city, p.emirate, p.lat, p.lng, body.is_default ? 1 : (a.is_default ? 1 : 0), a.id]);
  await logAudit({ tenantId, userId, action: 'pickup_place.update', entityType: 'client', entityId: a.client_id, oldValue: placeOut(a), newValue: { id: a.id, ...p, is_default: !!body.is_default || !!a.is_default } });
  const [row] = await query('SELECT * FROM client_saved_addresses WHERE id = ?', [a.id]);
  return placeOut(row);
}

/** Staff: remove a pickup place from the address book (orders keep their own address); the next one becomes the default */
export async function removePlace({ tenantId, clientId, id, userId = null }) {
  const a = await placeRow(tenantId, clientId, id);
  await execute('DELETE FROM client_saved_addresses WHERE id = ?', [a.id]);
  if (a.is_default) {
    const [next] = await query('SELECT id FROM client_saved_addresses WHERE client_id = ? AND tenant_id = ? ORDER BY label ASC, id ASC LIMIT 1', [a.client_id, tenantId]);
    if (next) await execute('UPDATE client_saved_addresses SET is_default = 1 WHERE id = ?', [next.id]);
  }
  await logAudit({ tenantId, userId, action: 'pickup_place.delete', entityType: 'client', entityId: a.client_id, oldValue: placeOut(a) });
  return { id: a.id, removed: true };
}

const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

/** The Pickups tab: the places, the next pickups and the last 14 days */
export async function merchantPickups(tenantId, clientId) {
  const book = await listPlaces(tenantId, clientId);
  const [t] = await query('SELECT timezone FROM tenants WHERE id = ?', [tenantId]);
  const tz = zoneOr(t?.timezone);
  const now = Date.now();
  const today = dayKey(localDate(tz, now));
  const since = Math.floor((now - 14 * DAY_MS) / 1000);
  const localDay = (ts) => (ts ? dayKey(localDate(tz, Number(ts) * 1000)) : null);
  const localTime = (ts) => {
    if (!ts) return null;
    const ms = Number(ts) * 1000;
    const d = new Date(ms + tzOffsetMs(tz, ms));
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  };
  // The place an order is collected from: a saved place with the same address, else the order's own pickup address
  const byAddress = new Map(book.places.map(p => [norm(p.address), p.label]));
  const placeName = (addr) => byAddress.get(norm(addr)) || (addr ? String(addr).slice(0, 120) : null);

  const [next, picked, failed] = await Promise.all([
    query(
      `SELECT o.sender_address, o.pickup_date, UNIX_TIMESTAMP(o.pickup_scheduled_at) AS win_from, UNIX_TIMESTAMP(o.pickup_scheduled_end) AS win_to,
              o.pickup_status, d.full_name AS driver
       FROM orders o LEFT JOIN drivers d ON d.id = COALESCE(o.pickup_driver_id, o.driver_id)
       WHERE o.tenant_id = ? AND o.client_id = ? AND o.status IN (?) AND o.pickup_status IN (?)`,
      [tenantId, clientId, OPEN, OPEN_PICKUP]),
    query(
      `SELECT o.sender_address, UNIX_TIMESTAMP(o.picked_up_at) AS ts FROM orders o
       WHERE o.tenant_id = ? AND o.client_id = ? AND o.picked_up_at IS NOT NULL AND o.picked_up_at >= FROM_UNIXTIME(?)`,
      [tenantId, clientId, since]),
    query(
      `SELECT o.sender_address, UNIX_TIMESTAMP(o.updated_at) AS ts, o.pickup_notes FROM orders o
       WHERE o.tenant_id = ? AND o.client_id = ? AND o.pickup_status = 'pickup_failed' AND o.updated_at >= FROM_UNIXTIME(?)`,
      [tenantId, clientId, since]),
  ]);

  // Next: by day (or not scheduled) and place
  const groups = new Map();
  for (const o of next) {
    const day = o.pickup_date ? (typeof o.pickup_date === 'string' ? o.pickup_date.slice(0, 10) : dayKey(localDate(tz, new Date(o.pickup_date).getTime()))) : null;
    const place = placeName(o.sender_address) || null;
    const key = `${day || ''}|${place || ''}`;
    const g = groups.get(key) || { day, place, parcels: 0, failed: 0, drivers: new Set(), from: null, to: null };
    g.parcels++;
    if (o.pickup_status === 'pickup_failed') g.failed++;
    if (o.driver) g.drivers.add(o.driver);
    if (o.win_from) g.from = localTime(o.win_from);
    if (o.win_to) g.to = localTime(o.win_to);
    groups.set(key, g);
  }
  const nextOut = [...groups.values()]
    .map(g => ({ day: g.day, place: g.place, parcels: g.parcels, failed: g.failed, drivers: [...g.drivers].slice(0, 3), window: g.from ? { from: g.from, to: g.to } : null, overdue: !!(g.day && g.day < today) }))
    .sort((a, b) => (a.day || '9999').localeCompare(b.day || '9999') || String(a.place).localeCompare(String(b.place)));

  // Last 14 days: by day and place
  const last = new Map();
  const slot = (ts, addr) => {
    const day = localDay(ts);
    const place = placeName(addr) || null;
    const key = `${day}|${place || ''}`;
    if (!last.has(key)) last.set(key, { day, place, picked: 0, failed: 0, last_at: null, reason: null });
    return last.get(key);
  };
  for (const o of picked) { const s = slot(o.ts, o.sender_address); s.picked++; const t2 = localTime(o.ts); if (!s.last_at || t2 > s.last_at) s.last_at = t2; }
  for (const o of failed) { const s = slot(o.ts, o.sender_address); s.failed++; if (o.pickup_notes) s.reason = String(o.pickup_notes).slice(0, 160); }
  const lastOut = [...last.values()].sort((a, b) => b.day.localeCompare(a.day) || String(a.place).localeCompare(String(b.place))).slice(0, 10);

  return { today, ...book, next: nextOut, last: lastOut };
}
