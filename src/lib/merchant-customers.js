/**
 * Their customers, the profile's Customers tab (release 1.8f-a, Figma Merchants M7 228:1272, D159 to D163;
 * docs/release-1.8f-2026-11/DESIGN-a.md). Read only: nothing is stored, copied or cached (D161), and no read writes.
 *
 * - One customer is the last 8 digits of a receiver's phone within one merchant of one company (D160, R4): phoneTail in
 *   JS, RIGHT(REGEXP_REPLACE(phone, '[^0-9]', ''), 8) in SQL. Under 7 digits is no customer; recipient_phone_alt never
 *   makes one. The name shown is the latest real name, the phone the latest row's phone as written.
 * - Whose orders (R5): the merchant's orders of all time, every status but cancelled, never customer return trips.
 *   Later stops of a multi stop order count from their packages (predicate L of R7), and stops added by hand in the
 *   order panel count too.
 * - Who is not a customer (R6): the merchant's own phone and second phone, their pickup places' contact phones, the
 *   company's phone and the 20 keys made of one digit repeated.
 * - Every number comes from one SQL builder (bookSql, R8): the tab's count, the cards, the rows and the card.
 * - Cost guard (R9): each grouped statement reads the merchant's orders once (NO_MERGE), carries MAX_EXECUTION_TIME and
 *   passes a gate in this process (2 run at once, 8 more wait up to 10 s, the rest get 503 CUSTOMERS_BUSY at once; the
 *   overview's count never waits and answers null).
 * - Country aware (R16): days on the company's calendar (UTC when its zone is NULL, empty or bad, never Asia/Dubai), the
 *   company's currency or none, never AED; no dial code is ever added.
 * - No money (R17): no fee, discount, total, invoice, payout, balance or margin is selected; only cash to collect.
 * - One merchant, one company (R18): every orders read has tenant_id and client_id; packages, stops and the log are read
 *   through the merchant's orders only.
 */
import { query } from './database.js';
import { phoneTail } from './senders.js';
import { localDate, dayKey } from './report-period.js';
import { codTakenSql } from './cod-cash.js';
import { smsConfigured } from './sms.js';
import { packagesSchemaReady } from '../routes/packages.js';

export class CustomerError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const PAGE = 25;                // rows a page (R11)
const TOP_DELIVERED = 5;        // "Top customer" from 5 delivered orders with the merchant (R12)
const CARD_ROWS = 5000;         // the card reads at most this many rows, then counts exactly (Q5)
const MESSAGE_ORDERS = 500;     // the card's messages look at their newest 500 orders with the merchant (R14)
const NOTE_CHARS = 120;         // the chip's note, cut by the server (R12)

// Time caps (R9): env for tests only, integers 1 to 30,000 (they go into the SQL text, so nothing else is taken)
const capMs = (name, fallback) => {
  const v = String(process.env[name] ?? '').trim();
  const n = /^\d{1,5}$/.test(v) ? Number(v) : NaN;
  return n >= 1 && n <= 30000 ? n : fallback;
};
const COUNT_MS = capMs('MERCHANT_CUSTOMERS_COUNT_MS', 800);
const BOOK_MS = capMs('MERCHANT_CUSTOMERS_MS', 5000);

/* ── The gate (R9): the pool has 10 connections shared with Dispatch and the driver app, and the backend runs as one
      process, so a gate in memory is enough ── */
const GATE_RUNNING = 2;
const GATE_QUEUE = 8;
const GATE_WAIT_MS = 10000;
let running = 0;
const queue = [];

function enterGate(wait) {
  if (running < GATE_RUNNING) { running++; return Promise.resolve(true); }
  if (!wait || queue.length >= GATE_QUEUE) return Promise.resolve(false);
  return new Promise((resolve) => {
    const entry = { go: null };
    const timer = setTimeout(() => {
      const i = queue.indexOf(entry);
      if (i >= 0) queue.splice(i, 1);
      resolve(false);
    }, GATE_WAIT_MS);
    entry.go = () => { clearTimeout(timer); resolve(true); };
    queue.push(entry);
  });
}
function leaveGate() {
  const next = queue.shift();
  if (next) next.go(); // the place passes straight to the next one waiting
  else running = Math.max(0, running - 1);
}

const busy = () => new CustomerError(503, 'CUSTOMERS_BUSY', 'This list is busy right now. Try again in a moment.');
// MySQL 3024: the time cap ended the statement; 1317: the statement was interrupted
const timedOut = (e) => !!e && (e.errno === 3024 || e.errno === 1317 || e.code === 'ER_QUERY_TIMEOUT' || e.code === 'ER_QUERY_INTERRUPTED');

/** Runs grouped statements inside the gate. wait = false answers busy at once when 2 already run */
async function gated(wait, run) {
  if (!(await enterGate(wait))) throw busy();
  try { return await run(); }
  catch (e) { throw timedOut(e) ? busy() : e; }
  finally { leaveGate(); }
}

/* ── The SQL builder (section 4): the only place SQL text for the book is built ── */
// Digits only, compared as bytes; text as unicode_ci. Tables may differ in collation (section 5).
const DIG = (c) => `CONVERT(REGEXP_REPLACE(COALESCE(${c}, ''), '[^0-9]', '') USING utf8mb4) COLLATE utf8mb4_bin`;
const TXT = (c) => `CONVERT(${c} USING utf8mb4) COLLATE utf8mb4_unicode_ci`;
const KEY = (c) => `RIGHT(${DIG(c)}, 8)`;
// Not blank as JS sees it (clean() uses String.prototype.trim): MySQL's TRIM drops spaces only, so a note or a name made of a
// newline, a tab or a no break space would win the note or name row in SQL and then show nothing (fix A3). ICU's White_Space
// covers what JS trims but U+FEFF, which [:Cf:] adds (with the other invisible marks). The TRIM test first skips the regular
// expression for NULL and empty values
const FILLED = (c) => `(TRIM(COALESCE(${c}, '')) <> '' AND REGEXP_LIKE(COALESCE(${c}, ''), '[^[:White_Space:][:Cf:]]'))`;
// Her orders through the client index (R9). Without it MySQL may take idx_orders_tenant for a big merchant and read every
// order of the company (load check 41: 150,000 rows instead of 50,000, the count 410 ms instead of 280). An optimizer hint,
// not FORCE INDEX: a server without one of these indexes only gets a warning, never an error (integrator, Nov 13)
const BY_MERCHANT = '/*+ INDEX(o idx_orders_merchant_payout, idx_orders_client) */';

/**
 * The book CTE (mo, d, b). Parameters in order: tenant, merchant, tenant, tenant, the excluded keys (an array, never
 * empty), and with withKey the key. The marker names the statement in the process list: mcu-book (a page), mcu-card,
 * mcu-count. ref is 34 digits: 11 for the order's created time, 11 for the order id, 1 for the row kind (1 the order's
 * own receiver, 2 a later stop's package, 3 a stop added by hand), 11 for the row id. Exported for the load check.
 */
export function bookSql({ withKey = false, marker = withKey ? 'mcu-card' : 'mcu-book' } = {}) {
  return `/* ${marker} */ WITH mo AS (
  SELECT ${BY_MERCHANT} o.id, COALESCE(UNIX_TIMESTAMP(o.created_at), 0) AS ts, (o.status = 'delivered') AS done,
         ${DIG('o.recipient_phone')} AS dg, ${TXT('o.recipient_name')} AS nm,
         ${FILLED('o.recipient_name')} AS has_name,
         ${FILLED('o.special_instructions')} AS has_note
  FROM orders o
  WHERE o.tenant_id = ? AND o.client_id = ? AND o.status <> 'cancelled' AND COALESCE(o.order_type, '') <> 'return'
),
d AS (
  SELECT /*+ NO_MERGE(mo) */ '1' AS src, mo.id AS row_id, mo.id AS order_id, mo.ts, mo.dg, mo.nm,
         mo.done, mo.has_name, mo.has_note
  FROM mo
  UNION ALL
  SELECT /*+ NO_MERGE(mo) */ '2', p.id, mo.id, mo.ts, ${DIG('p.recipient_phone')}, ${TXT('p.recipient_name')},
         (p.status = 'delivered'),
         (${FILLED('p.recipient_name')} AND NOT (${TXT('p.recipient_name')} <=> mo.nm)),
         ${FILLED('p.special_instructions')}
  FROM mo JOIN packages p ON p.order_id = mo.id AND p.tenant_id = ?
  WHERE p.status <> 'cancelled'
    AND ${KEY('p.recipient_phone')} <> RIGHT(mo.dg, 8)
    AND (p.stop_seq >= 2
         OR (p.stop_seq IS NULL AND p.sequence >= 2
             AND ${KEY('p.recipient_phone')} <> COALESCE((
                   SELECT ${KEY('p1.recipient_phone')} FROM packages p1
                   WHERE p1.order_id = p.order_id AND p1.tenant_id = p.tenant_id
                   ORDER BY p1.sequence, p1.id LIMIT 1), '')))
  UNION ALL
  SELECT /*+ NO_MERGE(mo) */ '3', s.id, mo.id, mo.ts, ${DIG('s.contact_phone')}, ${TXT('s.contact_name')},
         (s.status = 'completed'), ${FILLED('s.contact_name')},
         ${FILLED('s.special_instructions')}
  FROM mo JOIN order_stops s ON s.order_id = mo.id AND s.tenant_id = ?
  WHERE s.package_id IS NULL AND s.stop_type = 'delivery' AND ${KEY('s.contact_phone')} <> RIGHT(mo.dg, 8)
),
b AS (
  SELECT d.*, RIGHT(d.dg, 8) AS k,
         CONCAT(LPAD(d.ts, 11, '0'), LPAD(d.order_id, 11, '0'), d.src, LPAD(d.row_id, 11, '0')) AS ref
  FROM d
  WHERE CHAR_LENGTH(d.dg) >= 7 AND RIGHT(d.dg, 8) NOT IN (?)${withKey ? ' AND RIGHT(d.dg, 8) = ?' : ''}
)`;
}
const bookParams = (tenantId, clientId, excluded) => [tenantId, clientId, tenantId, tenantId, excluded];

/**
 * Q2, a page: the first page, a search or Show more. The window sums run after WHERE: matches is every customer on a
 * first page, the matches of a search, the customers left after a cursor. Parameters: the book's, then the search
 * (a LIKE pattern or digits), then the key of a phone with 8 or more digits, then the cursor. Exported for the load check.
 */
export function pageSql({ search = null, after = false } = {}) {
  const kind = search?.kind || null;
  // A name hits only on rows whose name counts (has_name, as name_ref): a later stop's copy of the order's name is not that
  // receiver's name (R11), so it never lists them under stop 1's name (fix A2)
  const hit = kind === 'name' ? ', MAX(b.has_name AND b.nm LIKE ?) AS hit' : kind === 'phone' ? ', MAX(LOCATE(?, b.dg) > 0) AS hit' : '';
  const match = kind === 'name' ? ' AND g.hit = 1'
    : kind === 'phone' ? (search.key ? ' AND (g.hit = 1 OR g.k = ?)' : ' AND g.hit = 1') : '';
  return `${bookSql()},
g AS (
  SELECT b.k, COUNT(DISTINCT b.order_id) AS orders, COUNT(DISTINCT CASE WHEN b.done THEN b.order_id END) AS delivered,
         MAX(b.ref) AS last_ref, MAX(CASE WHEN b.has_note THEN b.ref END) AS note_ref,
         MAX(CASE WHEN b.has_name THEN b.ref END) AS name_ref${hit}
  FROM b GROUP BY b.k
)
SELECT /*+ MAX_EXECUTION_TIME(${BOOK_MS}) */ g.*, COUNT(*) OVER () AS matches, SUM(g.orders >= 2) OVER () AS repeaters
FROM g WHERE TRUE${match}${after ? ' AND g.last_ref < ?' : ''}
ORDER BY g.last_ref DESC LIMIT ${PAGE}`;
}

/* ── Small helpers ── */
const clean = (v) => { const s = v == null ? '' : String(v).trim(); return s || null; };
const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const mailOf = (v) => String(v ?? '').trim().toLowerCase();
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

/** The merchant id from the URL: a positive integer, else 0 (404) */
const merchantId = (raw) => {
  const s = String(raw ?? '');
  const n = /^\d{1,10}$/.test(s) ? Number(s) : 0;
  return n > 0 && n <= 2147483647 ? n : 0;
};
const merchantMissing = () => new CustomerError(404, 'MERCHANT_NOT_FOUND', 'Merchant not found');

/** A ref (34 digits) -> { ts, orderId, src, rowId }, or null */
const parseRef = (ref) => {
  const s = ref == null ? '' : String(ref);
  if (!/^\d{34}$/.test(s)) return null;
  return { ts: Number(s.slice(0, 11)), orderId: Number(s.slice(11, 22)), src: s[22], rowId: Number(s.slice(23, 34)) };
};

/** The company's calendar and currency (R16): its zone when Intl accepts it, else UTC (never Asia/Dubai); its currency, else '' */
export function companyClock(tenantRow) {
  const zone = tenantRow?.timezone;
  let tz = 'UTC';
  if (typeof zone === 'string' && zone !== '') {
    try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); tz = zone; } catch { /* a bad name: UTC */ }
  }
  const cur = tenantRow?.currency;
  return { tz, currency: typeof cur === 'string' && cur.trim() ? cur.trim() : '' };
}

// The 20 keys made of one digit repeated: 0000000 to 9999999 and 00000000 to 99999999
const REPEATED = [];
for (let i = 0; i <= 9; i++) REPEATED.push(String(i).repeat(7), String(i).repeat(8));

/** Keys that never enter the book (R6): the merchant's phones, their pickup places' contact phones, the company's phone and the 20
    placeholders. Built per request with phoneTail; never empty */
export function excludedKeys({ client, tenant, pickupPhones = [] } = {}) {
  const keys = new Set(REPEATED);
  for (const phone of [client?.phone, client?.phone_alt, tenant?.phone, ...(Array.isArray(pickupPhones) ? pickupPhones : [])]) {
    const k = phoneTail(phone);
    if (k.length >= 7) keys.add(k);
  }
  return [...keys];
}

/**
 * The search box (R15), at most 60 characters. Arabic Indic and Persian digits become 0 to 9 first. Text made only of
 * digits, spaces, +, -, (, ) and . is a phone: its digits without leading zeros, 3 at least; with 8 or more, the key too.
 * Anything else is a name, 2 characters at least, as a LIKE pattern with %, _ and \ escaped.
 * -> { kind: 'phone', digits, key } | { kind: 'name', like } | { kind: null }, with searched
 */
// Invisible direction and spacing marks that come with a copied phone or name (fix A1): WhatsApp wraps a number in U+202A and
// U+202C, right to left apps add U+200E, U+200F or U+061C, the dashboard's own ltr() and iso() add U+2066 to U+2069, plus
// U+200B, U+2060 and U+FEFF. They are dropped before the 60 character cut, so it counts what can be seen. ZWNJ and ZWJ
// (U+200C, U+200D) stay: they are part of how some Persian, Urdu and Hindi names are spelt
const MARKS = /[\u00AD\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

export function parseSearch(raw) {
  const text = [...(typeof raw === 'string' ? raw.replace(MARKS, '').trim() : '')].slice(0, 60).join('')
    .replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
    .trim();
  if (!text) return { kind: null, searched: false };
  if (/^[\d\s+\-().]+$/.test(text)) {
    const digits = text.replace(/\D/g, '').replace(/^0+/, '');
    if (digits.length < 3) return { kind: null, searched: false };
    return { kind: 'phone', searched: true, digits, key: digits.length >= 8 ? digits.slice(-8) : null };
  }
  if ([...text].length < 2) return { kind: null, searched: false };
  return { kind: 'name', searched: true, like: `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` };
}

/* ── Q0: the merchant, the company and the excluded keys (every read, after the role check) ── */
async function merchantContext(tenantId, clientId) {
  const [client] = await query('SELECT id, company_name, full_name, phone, phone_alt, email FROM clients WHERE id = ? AND tenant_id = ?',
    [clientId, tenantId]);
  if (!client) return null;
  const [[tenant], places] = await Promise.all([
    query('SELECT phone, timezone, currency FROM tenants WHERE id = ?', [tenantId]),
    // Read only: never ensureSavedAddresses, which creates the table
    query('SELECT contact_phone FROM client_saved_addresses WHERE client_id = ? AND tenant_id = ?', [clientId, tenantId])
      .catch((e) => { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; }),
  ]);
  return {
    client,
    clock: companyClock(tenant),
    excluded: excludedKeys({ client, tenant, pickupPhones: places.map((p) => p.contact_phone) }),
  };
}

/* ── Q4 and Q6: the details of rows by primary key, the merchant's orders only. Area (R11): an order's own area, else its zone's
      name; a later stop's own area unless it is a copy of the order's, else its own zone's name; a hand stop's own area;
      never the emirate. Building (R13): a later stop's building equal to the order's is a copy; hand stops have none ── */
async function rowDetails(tenantId, clientId, refs, { fullNote = false } = {}) {
  const ids = { 1: new Set(), 2: new Set(), 3: new Set() };
  for (const r of refs) if (r && ids[r.src]) ids[r.src].add(r.rowId);
  const note = (col) => (fullNote ? col : `LEFT(${col}, ${NOTE_CHARS})`);
  const [orders, packages, stops] = await Promise.all([
    ids[1].size ? query(
      `SELECT o.id, o.order_number, o.recipient_name, o.recipient_phone, o.recipient_area, o.building_name, o.recipient_address,
              ${note('o.special_instructions')} AS note, z.name AS zone
       FROM orders o LEFT JOIN zones z ON z.id = o.zone_id AND z.tenant_id = o.tenant_id
       WHERE o.tenant_id = ? AND o.client_id = ? AND o.id IN (?)`, [tenantId, clientId, [...ids[1]]]) : [],
    ids[2].size ? query(
      `SELECT p.id, o.order_number, p.recipient_name, p.recipient_phone, p.area, p.building_name, p.address,
              ${note('p.special_instructions')} AS note, o.recipient_area AS order_area, o.building_name AS order_building,
              zp.name AS zone
       FROM packages p JOIN orders o ON o.id = p.order_id AND o.tenant_id = p.tenant_id
       LEFT JOIN zones zp ON zp.id = p.zone_id AND zp.tenant_id = p.tenant_id
       WHERE p.tenant_id = ? AND o.client_id = ? AND p.id IN (?)`, [tenantId, clientId, [...ids[2]]]) : [],
    ids[3].size ? query(
      `SELECT s.id, o.order_number, s.contact_name, s.contact_phone, s.area, s.address,
              ${note('s.special_instructions')} AS note, s.cod_amount
       FROM order_stops s JOIN orders o ON o.id = s.order_id AND o.tenant_id = s.tenant_id
       WHERE s.tenant_id = ? AND o.client_id = ? AND s.id IN (?)`, [tenantId, clientId, [...ids[3]]]) : [],
  ]);
  const found = new Map();
  for (const o of orders) {
    found.set(`1:${o.id}`, { order_number: o.order_number, name: o.recipient_name, phone: o.recipient_phone,
      area: clean(o.recipient_area) || clean(o.zone), building: clean(o.building_name), address: o.recipient_address, note: o.note });
  }
  for (const p of packages) {
    const own = clean(p.area), ownBuilding = clean(p.building_name);
    found.set(`2:${p.id}`, { order_number: p.order_number, name: p.recipient_name, phone: p.recipient_phone,
      area: own && norm(own) !== norm(p.order_area) ? own : clean(p.zone),
      building: ownBuilding && norm(ownBuilding) !== norm(p.order_building) ? ownBuilding : null,
      address: p.address, note: p.note });
  }
  for (const s of stops) {
    found.set(`3:${s.id}`, { order_number: s.order_number, name: s.contact_name, phone: s.contact_phone,
      area: clean(s.area), building: null, address: s.address, note: s.note, cash: s.cod_amount });
  }
  return (ref) => (ref ? found.get(`${ref.src}:${ref.rowId}`) || null : null);
}

/** Their customers for the overview's pill (Q0, Q1): never throws; null on a time out, with the gate full or on any error */
export async function merchantCustomerCount(tenantId, clientId) {
  try {
    const id = merchantId(clientId);
    if (!id) return null;
    await packagesSchemaReady; // the startup columns stop_seq and zone_id
    const ctx = await merchantContext(tenantId, id);
    if (!ctx) return null;
    const [row] = await gated(false, () => query(
      `${bookSql({ marker: 'mcu-count' })}
SELECT /*+ MAX_EXECUTION_TIME(${COUNT_MS}) */ COUNT(DISTINCT b.k) AS customers FROM b`,
      bookParams(tenantId, id, ctx.excluded)));
    return Number(row?.customers) || 0;
  } catch (e) {
    if (!(e instanceof CustomerError)) console.error('[MerchantCustomers] count:', e.message);
    return null;
  }
}

/**
 * GET /clients/:id/customers: the book, 25 a page, newest first (Q0, Q2, Q3 on a first page, Q4).
 * { search, after } from the query. Throws CustomerError 404 MERCHANT_NOT_FOUND, 400 BAD_CURSOR, 503 CUSTOMERS_BUSY.
 */
export async function merchantCustomers(tenantId, clientId, { search, after } = {}) {
  const id = merchantId(clientId);
  if (!id) throw merchantMissing();
  await packagesSchemaReady; // the startup columns stop_seq and zone_id
  const ctx = await merchantContext(tenantId, id);
  if (!ctx) throw merchantMissing();
  let cursor = null;
  if (after !== undefined && after !== null && after !== '') {
    if (typeof after !== 'string' || !/^\d{34}$/.test(after)) {
      throw new CustomerError(400, 'BAD_CURSOR', 'This page link is not valid. Load their customers again.');
    }
    cursor = after;
  }
  const s = parseSearch(search);
  const first = !cursor && !s.searched; // the three numbers only here
  const params = [
    ...bookParams(tenantId, id, ctx.excluded),
    ...(s.kind === 'name' ? [s.like] : s.kind === 'phone' ? [s.digits] : []),
    ...(s.kind === 'phone' && s.key ? [s.key] : []),
    ...(cursor ? [cursor] : []),
  ];
  const groups = await gated(true, () => query(pageSql({ search: s, after: !!cursor }), params));
  // Q3, Average cash order: the merchant's delivered cash orders of all time, not return trips (no gate, no regular
  // expression). After Q2, so a request the gate turns away or keeps waiting holds no connection for it
  const cash = first ? await query(
    `SELECT ${BY_MERCHANT} COUNT(*) AS cash_orders, ROUND(AVG(o.cod_amount), 2) AS avg_cash FROM orders o
     WHERE o.tenant_id = ? AND o.client_id = ? AND ${codTakenSql('o')} AND COALESCE(o.order_type, '') <> 'return'`,
    [tenantId, id]) : null;

  const { tz, currency } = ctx.clock;
  const dayOf = (ts) => dayKey(localDate(tz, ts * 1000));
  const matches = groups.length ? Number(groups[0].matches) || 0 : 0;
  const refs = groups.map((g) => ({ last: parseRef(g.last_ref), note: parseRef(g.note_ref), name: parseRef(g.name_ref) }));
  const detail = groups.length
    ? await rowDetails(tenantId, id, refs.flatMap((r) => [r.last, r.note, r.name]))
    : () => null;

  const rows = groups.map((g, i) => {
    const at = detail(refs[i].last);
    const delivered = Number(g.delivered) || 0;
    const top = delivered >= TOP_DELIVERED;
    const note = clean(detail(refs[i].note)?.note);
    return {
      key: String(g.k),
      name: clean(detail(refs[i].name)?.name),
      phone: clean(at?.phone),
      area: at?.area || null,
      orders: Number(g.orders) || 0,
      delivered,
      top,
      last_day: refs[i].last ? dayOf(refs[i].last.ts) : null,
      // One chip a row (R12): the latest note for drivers, else Top customer
      chip: note ? { kind: 'note', text: note } : top ? { kind: 'top' } : null,
    };
  });
  const more = Math.max(0, matches - rows.length);

  let numbers = null;
  if (first) {
    const repeat = groups.length ? Number(groups[0].repeaters) || 0 : 0;
    const cashOrders = Number(cash?.[0]?.cash_orders) || 0;
    numbers = {
      customers: matches,
      repeat,
      order_again_pct: matches > 0 ? Math.round((repeat / matches) * 100) : null,
      cash_orders: cashOrders,
      avg_cash: cashOrders > 0 && cash[0].avg_cash != null ? round2(cash[0].avg_cash) : null,
    };
  }
  return {
    rows,
    total: cursor ? null : matches,
    more,
    next: more > 0 && groups.length ? String(groups[groups.length - 1].last_ref) : null,
    numbers,
    searched: s.searched,
    today: dayKey(localDate(tz, Date.now())),
    currency,
  };
}

/** L of R7 in JS: a later stop's package (the order's packages come sorted by sequence, then id; the first one counts
    even when cancelled, as in the SQL) */
function isLaterStop(p, orderKey, firstKey) {
  if (p.status == null || p.status === 'cancelled') return false;
  const key = phoneTail(p.recipient_phone);
  if (key === orderKey) return false;
  if (p.stop_seq != null) return Number(p.stop_seq) >= 2;
  return Number(p.sequence) >= 2 && key !== firstKey;
}

/** This customer's own cash on their last order (R13), or null: no cash when the order is not cash; 0 shows no amount */
function cashOn({ order, packages }, ref, key, stop) {
  if (!order || order.payment_method !== 'cod') return null;
  let cash;
  if (ref.src === '3') cash = round2(stop?.cash);
  else {
    const orderKey = phoneTail(order.recipient_phone);
    const firstKey = packages.length ? phoneTail(packages[0].recipient_phone) : '';
    const later = (p) => isLaterStop(p, orderKey, firstKey);
    const total = (list) => round2(list.reduce((t, p) => t + (parseFloat(p.cod_amount) || 0), 0));
    if (ref.src === '2') cash = total(packages.filter((p) => later(p) && phoneTail(p.recipient_phone) === key));
    else if (packages.some(later)) cash = total(packages.filter((p) => p.status !== 'cancelled' && !later(p)));
    else cash = round2(order.cod_amount);
  }
  return cash > 0 ? cash : null;
}

/** Q8: the company's WhatsApp language while its WhatsApp is on (enabled and a stored token, never decrypted), else null */
async function whatsappLanguage(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'whatsapp' LIMIT 1", [tenantId]);
  let cfg = null;
  try { cfg = row?.value ? JSON.parse(row.value) : null; } catch { cfg = null; }
  if (!cfg || typeof cfg !== 'object' || !cfg.enabled || !cfg.token_enc) return null;
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return pick(cfg.default_language) || (Array.isArray(cfg.languages) ? pick(cfg.languages[0]) : null) || 'en';
}

/**
 * Q7, Messages (R14): the log rows of their orders with the merchant that record a real result. WhatsApp: a whatsapp_ template to
 * their phone. SMS: to their phone, order_, driver_assigned or custom; package_ only while SMS is set up on the server;
 * never cod_collected. Email: order_ or custom, on an order where they are the order's own receiver, to that order's own
 * email and not to the merchant's. In the order WhatsApp, SMS, Email.
 */
async function messagesOf({ tenantId, clientId, key, orderIds, ownOrders, merchantEmail }) {
  const logs = await query(
    `SELECT n.type, n.template_key, n.recipient_phone, n.recipient_email, n.order_id, o.recipient_email AS order_email
     FROM notifications n JOIN orders o ON o.id = n.order_id AND o.tenant_id = n.tenant_id AND o.client_id = ?
     WHERE n.tenant_id = ? AND n.order_id IN (?) AND n.status IN ('sent', 'delivered') AND n.type IN ('sms', 'whatsapp', 'email')
     ORDER BY n.id DESC LIMIT 3000`, [clientId, tenantId, orderIds]);
  const smsOn = smsConfigured();
  const theirs = mailOf(merchantEmail);
  const seen = new Set();
  for (const n of logs) {
    const tpl = String(n.template_key || '');
    if (n.type === 'whatsapp') {
      if (tpl.startsWith('whatsapp_') && phoneTail(n.recipient_phone) === key) seen.add('whatsapp');
    } else if (n.type === 'sms') {
      if (phoneTail(n.recipient_phone) === key
        && (tpl.startsWith('order_') || tpl === 'driver_assigned' || tpl === 'custom' || (smsOn && tpl.startsWith('package_')))) seen.add('sms');
    } else if (n.type === 'email') {
      const to = mailOf(n.recipient_email), own = mailOf(n.order_email);
      if ((tpl.startsWith('order_') || tpl === 'custom') && ownOrders.has(Number(n.order_id)) && own && to === own && to !== theirs) seen.add('email');
    }
  }
  const channels = ['whatsapp', 'sms', 'email'].filter((c) => seen.has(c));
  return { channels, whatsapp_lang: seen.has('whatsapp') ? await whatsappLanguage(tenantId) : null };
}

/**
 * GET /clients/:id/customers/:key: one customer's card (Q0, Q5, Q6, Q7, Q8). key = 7 or 8 digits.
 * Throws CustomerError 404 MERCHANT_NOT_FOUND, 400 BAD_KEY, 404 CUSTOMER_NOT_FOUND, 503 CUSTOMERS_BUSY.
 */
export async function merchantCustomer(tenantId, clientId, key) {
  const id = merchantId(clientId);
  if (!id) throw merchantMissing();
  await packagesSchemaReady; // the startup columns stop_seq and zone_id
  const ctx = await merchantContext(tenantId, id);
  if (!ctx) throw merchantMissing();
  if (typeof key !== 'string' || !/^\d{7,8}$/.test(key)) {
    throw new CustomerError(400, 'BAD_KEY', 'A customer is the last 7 or 8 digits of their phone number.');
  }
  const params = [...bookParams(tenantId, id, ctx.excluded), key];

  // Q5: this customer's rows only, newest first. 5,001 rows (a placeholder that slipped through): one more statement over
  // the same book gives the exact counts and refs
  const { rows, sum } = await gated(true, async () => {
    const list = await query(
      `${bookSql({ withKey: true })}
SELECT /*+ MAX_EXECUTION_TIME(${BOOK_MS}) */ b.src, b.row_id, b.order_id, b.ref, b.done, b.has_note, b.has_name
FROM b ORDER BY b.ref DESC LIMIT ${CARD_ROWS + 1}`, params);
    if (list.length <= CARD_ROWS) {
      const orders = new Set(), delivered = new Set();
      let noteRef = null, nameRef = null;
      for (const r of list) {
        orders.add(Number(r.order_id));
        if (Number(r.done) === 1) delivered.add(Number(r.order_id));
        if (!noteRef && Number(r.has_note) === 1) noteRef = r.ref;
        if (!nameRef && Number(r.has_name) === 1) nameRef = r.ref;
      }
      return { rows: list, sum: { orders: orders.size, delivered: delivered.size, last_ref: list[0]?.ref ?? null, note_ref: noteRef, name_ref: nameRef } };
    }
    const [all] = await query(
      `${bookSql({ withKey: true })}
SELECT /*+ MAX_EXECUTION_TIME(${BOOK_MS}) */ COUNT(DISTINCT b.order_id) AS orders,
       COUNT(DISTINCT CASE WHEN b.done THEN b.order_id END) AS delivered, MAX(b.ref) AS last_ref,
       MAX(CASE WHEN b.has_note THEN b.ref END) AS note_ref, MAX(CASE WHEN b.has_name THEN b.ref END) AS name_ref
FROM b`, params);
    return { rows: list, sum: { orders: Number(all?.orders) || 0, delivered: Number(all?.delivered) || 0,
      last_ref: all?.last_ref ?? null, note_ref: all?.note_ref ?? null, name_ref: all?.name_ref ?? null } };
  });
  const lastRef = parseRef(sum.last_ref);
  if (!rows.length || !lastRef) {
    throw new CustomerError(404, 'CUSTOMER_NOT_FOUND', 'No orders from this number with this merchant.');
  }
  const noteRef = parseRef(sum.note_ref), nameRef = parseRef(sum.name_ref);

  // Their orders with the merchant, newest first (at most 500), and the ones where they are the order's own receiver
  const orderIds = [];
  const listed = new Set();
  const ownOrders = new Set();
  for (const r of rows) {
    const oid = Number(r.order_id);
    if (r.src === '1') ownOrders.add(oid);
    if (orderIds.length < MESSAGE_ORDERS && !listed.has(oid)) { listed.add(oid); orderIds.push(oid); }
  }

  // Q6: the latest, note and name rows; the latest order and, for its cash, its packages (R13 with the JS L). Q7, Q8.
  const [detail, last, messages] = await Promise.all([
    rowDetails(tenantId, id, [lastRef, noteRef, nameRef], { fullNote: true }),
    (async () => {
      const [order] = await query(
        'SELECT id, order_number, status, payment_method, cod_amount, recipient_phone FROM orders WHERE id = ? AND tenant_id = ? AND client_id = ?',
        [lastRef.orderId, tenantId, id]);
      const packages = order && order.payment_method === 'cod' && lastRef.src !== '3'
        ? await query('SELECT id, sequence, stop_seq, recipient_phone, cod_amount, status FROM packages WHERE order_id = ? AND tenant_id = ? ORDER BY sequence, id',
          [order.id, tenantId])
        : [];
      return { order: order || null, packages };
    })(),
    messagesOf({ tenantId, clientId: id, key, orderIds, ownOrders, merchantEmail: ctx.client.email }),
  ]);

  const { tz, currency } = ctx.clock;
  const dayOf = (ts) => dayKey(localDate(tz, ts * 1000));
  const at = detail(lastRef);
  const noted = detail(noteRef);
  const noteText = clean(noted?.note);
  return {
    key,
    name: clean(detail(nameRef)?.name),
    phone: clean(at?.phone),
    area: at?.area || null,
    building: at?.building || null,
    orders: sum.orders,
    delivered: sum.delivered,
    top: sum.delivered >= TOP_DELIVERED,
    last_day: dayOf(lastRef.ts),
    last_address: clean(at?.address),
    note: noteText ? { text: noteText, order_number: noted.order_number || null, day: dayOf(noteRef.ts), from_last: noteRef.orderId === lastRef.orderId } : null,
    last_order: last.order
      ? { id: last.order.id, order_number: last.order.order_number, status: last.order.status, cash: cashOn(last, lastRef, key, at) }
      : null,
    messages,
    today: dayKey(localDate(tz, Date.now())),
    currency,
  };
}
