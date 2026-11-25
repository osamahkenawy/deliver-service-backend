/**
 * imports.js — bringing a company's data from its previous system (Operations › Import,
 * routes/imports.js): merchants, drivers, past orders and merchant opening balances, row by row.
 *
 * Each kind answers the same for a check (dry run: nothing is saved) and an import, so what the check
 * says is what the import does: per row create / update / skip / error, with a code and a message.
 * Merchants and drivers are created through the same functions as Clients › Add and Drivers › Add.
 * Past orders are saved as they were, with no notifications, webhooks, invoices, wallet entries or
 * commissions, and are not counted in the plan's monthly orders (created_via 'import_history').
 * Open orders (Dispatch › Import, release 1.3) are checked here like typed orders (checkOpenOrders: phone with
 * the company calling code, merchant, zone from the pin or the area, price, already uploaded) and then created
 * one by one through POST /orders by the window; recordRun keeps the upload in import_runs.
 */
import crypto from 'crypto';
import pool, { query, execute } from './database.js';
import { createClientRecord } from '../routes/clients.js';
import { createDriverRecord, payFields, savePay } from '../routes/drivers.js';
import { moveDrivers } from './driver-zones.js';
import { saveMerchantFees } from '../routes/pricing.js';
import { uniqueOrderNumber } from './tenant-time.js';
import { validTimeZone, localMidnight, localDate } from './report-period.js';
import { priceDelivery } from './pricing.js';
import { detectZone } from './zone-detect.js';
import { phoneProblem } from './validation.js';
import { ensureMerchantPayoutSchema } from './merchant-payouts.js';
import { getUsageStats } from '../middleware/plan-gate.js';
import { COUNTRY_DEFAULTS } from './country-defaults.js';
import { ensureOrderSourceColumns } from './order-source.js';
import { pickupPlaces } from './warehouses.js';
import { ensureSignupColumns } from './merchant-signup.js';
import { merchantFeePayer, totalShort } from './fee-payer.js';
import { getFinancialConfig, computeOrderFinancials } from './financial.js';
import { merchantDiscount, discountAmount } from './merchant-discount.js';

export const KINDS = ['merchants', 'drivers', 'history', 'balances', 'orders'];
export const MAX_ROWS = 500;        // an import call
export const MAX_CHECK_ROWS = 5000; // a check: the whole file at once, so repeated rows are found across it
const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
const clean = (v) => (v == null ? '' : String(v).trim());
const cut = (v, n) => (clean(v) ? clean(v).slice(0, n) : null);

export class ImportError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let schemaReady = null;
export function ensureImportSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await execute(`
        CREATE TABLE IF NOT EXISTS import_runs (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          tenant_id   INT NOT NULL,
          kind        VARCHAR(20) NOT NULL,
          file_name   VARCHAR(255) NULL,
          total       INT NOT NULL DEFAULT 0,
          created     INT NOT NULL DEFAULT 0,
          updated     INT NOT NULL DEFAULT 0,
          skipped     INT NOT NULL DEFAULT 0,
          failed      INT NOT NULL DEFAULT 0,
          created_by  INT NULL,
          created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at  TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_ir_tenant (tenant_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      await ensureMerchantPayoutSchema(); // merchant_adjustments (opening balances) lives with payouts
      if (!(await ensureOrderSourceColumns())) throw new Error('orders.reference_id / created_via are missing');
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

/* ── Matching ── */
export const digitsOf = (v) => clean(v).replace(/\D/g, '');
const phoneKey = (v) => digitsOf(v).replace(/^00/, '').replace(/^0+/, '');
/** The same number written differently: 050 123 4567, +971 50 123 4567, 00971501234567 */
export function samePhone(a, b) {
  const x = phoneKey(a), y = phoneKey(b);
  if (x.length < 7 || y.length < 7) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 8 ? long.endsWith(short) : short === long;
}
const tail8 = (v) => phoneKey(v).slice(-8);
const lower = (v) => clean(v).toLowerCase();

/** Records found by phone (any format), email, a small id number or their exact name */
function directory(rows, { phones = ['phone'], names = ['full_name'], email = null } = {}) {
  const byTail = new Map();
  const index = (r) => {
    for (const f of phones) {
      if (!r[f] || phoneKey(r[f]).length < 7) continue;
      const k = tail8(r[f]);
      if (!byTail.has(k)) byTail.set(k, []);
      byTail.get(k).push(r);
    }
  };
  rows.forEach(index);
  const byPhone = (phone) => (byTail.get(tail8(phone)) || []).find(r => phones.some(f => r[f] && samePhone(r[f], phone))) || null;
  const byEmail = (e) => (email && lower(e) ? rows.find(r => lower(r[email]) === lower(e)) || null : null);
  return {
    rows, byPhone, byEmail,
    add(r) { rows.push(r); index(r); },
    /** { record } | { error: 'NOT_FOUND' | 'AMBIGUOUS' } | {} for an empty key */
    find(key) {
      const k = clean(key);
      if (!k) return {};
      if (/^\d{1,7}$/.test(k)) {
        const r = rows.find(x => x.id === Number(k));
        if (r) return { record: r };
      }
      if (email && k.includes('@')) {
        const r = byEmail(k);
        return r ? { record: r } : { error: 'NOT_FOUND' };
      }
      if (digitsOf(k).length >= 7 && /^[\d\s+\-().]+$/.test(k)) {
        const r = byPhone(k);
        return r ? { record: r } : { error: 'NOT_FOUND' };
      }
      const hits = rows.filter(r => names.some(f => lower(r[f]) === lower(k)));
      if (hits.length === 1) return { record: hits[0] };
      return { error: hits.length ? 'AMBIGUOUS' : 'NOT_FOUND' };
    },
  };
}
// The merchants the company OK'd (release 1.8e, R8): a sign up through the company link that waits for the OK, or was
// declined, is not found by past orders, opening balances, open orders or resolve. { approved: false }: those sign ups
const merchantRows = async (tenantId, { approved = true } = {}) => {
  await ensureSignupColumns();
  return query(
    `SELECT id, full_name, company_name, phone, phone_alt, email, password_hash IS NOT NULL AS has_portal FROM clients
     WHERE tenant_id = ? AND approval ${approved ? '=' : '<>'} 'approved'`, [tenantId]);
};
const merchantDirectory = async (tenantId) => directory(await merchantRows(tenantId), { phones: ['phone', 'phone_alt'], names: ['company_name', 'full_name'], email: 'email' });
const driverDirectory = async (tenantId) => directory(
  await query('SELECT id, full_name, phone, email, is_active FROM drivers WHERE tenant_id = ?', [tenantId]), { phones: ['phone'], names: ['full_name'], email: 'email' });
async function zoneDirectory(tenantId) {
  const zones = await query('SELECT id, name, is_active FROM zones WHERE tenant_id = ?', [tenantId]);
  return {
    find(key) {
      const k = clean(key);
      if (!k) return {};
      const z = zones.find(x => String(x.id) === k) || zones.find(x => lower(x.name) === lower(k));
      return z ? { record: z } : { error: 'NOT_FOUND' };
    },
  };
}
const labelOf = (m) => (m ? m.company_name || m.full_name : null);

// Calling codes of the countries an account can have (lib/country-defaults.js `dial`); tenants.country holds the English name
const DIAL_BY_NAME = new Map([['uae', '971'], ...Object.values(COUNTRY_DEFAULTS).map((c) => [c.name.toLowerCase(), c.dial])]
  .filter(([, dial]) => dial));
/**
 * A mobile number as the company writes it → international: with a UAE account 050 123 4567 and
 * 50 123 4567 become +971501234567, 00966… becomes +966…; a number already starting with + keeps
 * its code. Unknown country: as written.
 */
export function intlPhone(v, dial) {
  const s = clean(v);
  const digits = s.replace(/\D/g, '');
  if (!digits) return s;
  if (s.startsWith('+')) return `+${digits}`;
  if (digits.startsWith('00')) return `+${digits.slice(2)}`;
  if (!dial) return s;
  if (digits.startsWith('0')) return `+${dial}${digits.replace(/^0+/, '')}`;
  if (digits.startsWith(dial) && digits.length > dial.length + 7) return `+${digits}`;
  return `+${dial}${digits}`;
}

/* ── Values ── */
/** "AED 1,234.50", "1234,5" … → number; '' → null; NaN when it isn't a number ("abc", "ten") */
export function parseAmount(v) {
  if (!clean(v)) return null;
  let s = clean(v).replace(/[^\d.,\-]/g, '');
  if (!/\d/.test(s)) return NaN;
  if (s.includes(',') && !s.includes('.') && /,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  s = s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? round2(n) : NaN;
}
export function parseBool(v) {
  const s = lower(v);
  if (!s) return null;
  if (['yes', 'y', 'true', '1', 'نعم'].includes(s)) return true;
  if (['no', 'n', 'false', '0', 'لا'].includes(s)) return false;
  return undefined;
}
/**
 * A date (and time) written in the company's time zone → epoch ms. Accepts 2026-10-31, 2026-10-31 14:05,
 * 31/10/2026, 31-10-26 2:05 pm (day first, or month first with order 'mdy').
 */
export function parseDay(v, tz, order = 'dmy') {
  const s = clean(v);
  if (!s) return { empty: true };
  let y, m, d, h = 0, mi = 0, ampm;
  let x = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(am|pm)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (x) { [, y, m, d, h = 0, mi = 0, ampm] = x; } else {
    x = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:[ T,]+(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?)?$/i.exec(s);
    if (!x) return { error: 'BAD_DATE' };
    const [, a, b, yy, hh = 0, mm = 0, ap] = x;
    [d, m] = order === 'mdy' ? [b, a] : [a, b];
    y = yy.length === 2 ? `20${yy}` : yy; h = hh; mi = mm; ampm = ap;
  }
  y = Number(y); m = Number(m); d = Number(d); h = Number(h); mi = Number(mi);
  if (ampm) { const pm = ampm.toLowerCase() === 'pm'; if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
  const check = new Date(Date.UTC(y, m - 1, d));
  if (m < 1 || m > 12 || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d || h > 23 || mi > 59 || y < 2000) return { error: 'BAD_DATE' };
  return { ms: localMidnight(tz, y, m - 1, d) + (h * 60 + mi) * 60000 };
}

async function companyOf(tenantId) {
  const [t] = await query('SELECT timezone, country FROM tenants WHERE id = ?', [tenantId]);
  return { tz: validTimeZone(t?.timezone || 'Asia/Dubai'), dial: DIAL_BY_NAME.get(lower(t?.country || 'UAE')) || null };
}

/* ── Results ── */
const result = (row, action, extra = {}) => ({ row, action, ...extra });
const fail = (row, code, message, extra = {}) => result(row, 'error', { code, message, ...extra });
// Each answer has a code and, where it names something, params (the page words it in the user's
// language from these; message is the English fallback)
const MESSAGES = {
  EXISTS: 'Already in Traseallo',
  AMBIGUOUS: 'More than one record has this name; use the phone or email',
  BAD_DATE: 'Not a date (use 2026-10-31 or 31/10/2026)',
};
const duplicate = (row, earlier, label) => result(row, 'skip', { code: 'DUPLICATE_IN_FILE', message: `The same as row ${earlier} of this file`, params: { row: earlier }, label });
const notFound = (row, code, what, value, label) => fail(row, code, `No ${what} "${value}"`, { params: { value }, label });
/** The answer for a merchant / driver that wasn't found, or whose name is used more than once */
const lookupFail = (row, f, code, what, value, label) => (f.error === 'AMBIGUOUS'
  ? fail(row, 'AMBIGUOUS', MESSAGES.AMBIGUOUS, { params: { value, field: what }, label })
  : notFound(row, code, what, value, label));
/** createClientRecord / createDriverRecord refusals → a code */
function refusal(r) {
  const msg = r.body?.message || 'Not valid';
  if (r.status === 409) return ['EXISTS', msg];
  if (r.status === 403) return ['USER_LIMIT', msg];
  if (/phone/i.test(msg)) return ['BAD_PHONE', msg];
  if (/email/i.test(msg)) return ['BAD_EMAIL', msg];
  if (/latitude|longitude/i.test(msg)) return ['BAD_PIN', msg];
  if (/password/i.test(msg)) return ['BAD_PASSWORD', msg];
  return ['INVALID', msg];
}

/* ════════ Merchants ════════ */
// The types and categories Clients › Add offers (pages/Clients.jsx TYPE_META, CATEGORIES)
const CLIENT_TYPES = ['individual', 'ecommerce', 'restaurant', 'corporate', 'other'];
const TYPE_ALIASES = { business: 'corporate', company: 'corporate', corporation: 'corporate', shop: 'other', store: 'other', 'e-commerce': 'ecommerce',
  online: 'ecommerce', 'online store': 'ecommerce', person: 'individual', personal: 'individual', food: 'restaurant', cafe: 'restaurant' };
const CLIENT_CATEGORIES = ['retail', 'wholesale', 'food', 'logistics', 'healthcare', 'tech', 'other'];
const MERCHANT_FEE_MAX = 99999;

async function importMerchants(ctx, rows, options, dryRun) {
  const dir = await merchantDirectory(ctx.tenantId);
  // Sign ups the company hasn't OK'd (release 1.8e): a row with their phone or email is never a second merchant
  const signups = directory(await merchantRows(ctx.tenantId, { approved: false }), { phones: ['phone', 'phone_alt'], names: [], email: 'email' });
  const zones = await zoneDirectory(ctx.tenantId);
  const zoneIds = new Set((await query('SELECT id FROM zones WHERE tenant_id = ?', [ctx.tenantId])).map(z => String(z.id)));
  const updateExisting = options.existing === 'update';
  const portal = ['invite', 'password'].includes(options.portal) ? options.portal : 'none';
  const mustChange = options.must_change !== false;
  const { dial } = await companyOf(ctx.tenantId);
  const seen = [];
  const out = [];
  for (const raw of rows) {
    const row = raw._row;
    const full_name = clean(raw.full_name) || clean(raw.company_name);
    const phone = intlPhone(raw.phone, dial);
    const email = lower(raw.email);
    const shown = clean(raw.company_name) || full_name || phone || null; // the row's name in the answers
    if (!full_name || !phone) { out.push(fail(row, 'NEED_NAME_PHONE', 'Name and phone are needed', { label: shown })); continue; }
    const earlier = seen.find(s => samePhone(s.phone, phone) || (email && s.email === email));
    if (earlier) { out.push(duplicate(row, earlier.row, shown)); continue; }
    seen.push({ row, phone, email });

    // Columns as Clients › Add takes them
    const fields = {};
    const bad = [];
    const set = (k, v) => { if (v !== null && v !== undefined && v !== '') fields[k] = v; };
    set('company_name', cut(raw.company_name, 255));
    set('email', email ? email.slice(0, 255) : null);
    set('phone_alt', cut(intlPhone(raw.phone_alt, dial), 50));
    for (const k of ['address_line1', 'address_line2']) set(k, cut(raw[k], 1000));
    for (const k of ['area', 'city', 'emirate']) set(k, cut(raw[k], 100));
    set('notes', cut(raw.notes, 5000));
    if (clean(raw.type)) {
      const t = TYPE_ALIASES[lower(raw.type)] || lower(raw.type);
      if (CLIENT_TYPES.includes(t)) fields.type = t; else bad.push(['BAD_TYPE', `Type must be one of: ${CLIENT_TYPES.join(', ')}`, { allowed: CLIENT_TYPES.join(', ') }]);
    }
    if (clean(raw.client_category)) {
      const c = lower(raw.client_category);
      if (CLIENT_CATEGORIES.includes(c)) fields.client_category = c; else bad.push(['BAD_CATEGORY', `Category must be one of: ${CLIENT_CATEGORIES.join(', ')}`, { allowed: CLIENT_CATEGORIES.join(', ') }]);
    }
    if (clean(raw.zone)) {
      const z = zones.find(raw.zone);
      if (z.record) fields.zone_id = z.record.id; else bad.push(['ZONE_NOT_FOUND', `No zone called "${clean(raw.zone)}"`, { value: clean(raw.zone) }]);
    }
    for (const k of ['latitude', 'longitude']) if (clean(raw[k])) fields[k] = clean(raw[k]);
    if (clean(raw.credit_limit)) {
      const n = parseAmount(raw.credit_limit);
      if (Number.isNaN(n) || n < 0) bad.push(['BAD_NUMBER', 'Credit limit: a number of 0 or more', { field: 'credit_limit' }]); else fields.credit_limit = n;
    }
    if (clean(raw.tax_exempt)) {
      const b = parseBool(raw.tax_exempt);
      if (b === undefined) bad.push(['BAD_BOOL', 'Tax exempt: yes or no', { field: 'tax_exempt' }]); else fields.tax_exempt = b ? 1 : 0;
    }
    // Delivery fee per zone: { all, <zone id>: fee }
    const fees = [];
    let allZones;
    for (const [k, v] of Object.entries(raw.fees && typeof raw.fees === 'object' ? raw.fees : {})) {
      if (!clean(v)) continue;
      const n = parseAmount(v);
      if (Number.isNaN(n) || n < 0 || n > MERCHANT_FEE_MAX) { bad.push(['BAD_FEE', `Delivery fees go from 0 to ${MERCHANT_FEE_MAX}`, { max: MERCHANT_FEE_MAX }]); break; }
      if (k === 'all') allZones = n;
      else if (zoneIds.has(String(k))) fees.push({ zone_id: Number(k), fee: n });
    }
    if (bad.length) { out.push(fail(row, bad[0][0], bad[0][1], { label: shown, ...(bad[0][2] ? { params: bad[0][2] } : {}) })); continue; }
    const hasFees = fees.length > 0 || allZones !== undefined;

    const existing = dir.byPhone(phone) || (email ? dir.byEmail(email) : null);
    if (existing) {
      if (!updateExisting) { out.push(result(row, 'skip', { id: existing.id, label: labelOf(existing), code: 'EXISTS', message: MESSAGES.EXISTS })); continue; }
      if (fields.email && existing.has_portal) delete fields.email; // the portal sign-in stays as it is
      if (clean(raw.full_name)) fields.full_name = cut(raw.full_name, 255);
      if (!dryRun) {
        const cols = Object.keys(fields);
        if (cols.length) {
          await execute(`UPDATE clients SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ? AND tenant_id = ?`, [...cols.map(c => fields[c]), existing.id, ctx.tenantId]);
        }
        if (hasFees) await saveMerchantFees({ tenantId: ctx.tenantId, userId: ctx.userId, clientId: existing.id, zones: fees, allZones });
      }
      out.push(result(row, 'update', { id: existing.id, label: labelOf(existing) }));
      continue;
    }
    // Their phone or email belongs to a sign up waiting for the OK (or declined): it fails and changes nothing, as
    // Clients › Add answers 409 (R22); the team OKs or declines it in Merchants
    if (signups.byPhone(phone) || (email && signups.byEmail(email))) { out.push(fail(row, 'EXISTS', MESSAGES.EXISTS, { label: shown })); continue; }

    const body = {
      full_name: cut(full_name, 255), phone, ...fields,
      invite: portal === 'invite',
      ...(portal === 'password' ? { portal_access: 'password', must_change: mustChange } : {}),
    };
    const r = await createClientRecord({ tenantId: ctx.tenantId, userId: ctx.userId, ip: ctx.ip, body, checkOnly: dryRun });
    if (r.status >= 400) { const [code, msg] = refusal(r); out.push(fail(row, code, msg, { label: shown })); continue; }
    if (dryRun) { out.push(result(row, 'create', { label: fields.company_name || full_name })); continue; }
    const c = r.body.data;
    if (fields.tax_exempt !== undefined) await execute('UPDATE clients SET tax_exempt = ? WHERE id = ? AND tenant_id = ?', [fields.tax_exempt, c.id, ctx.tenantId]);
    if (hasFees) await saveMerchantFees({ tenantId: ctx.tenantId, userId: ctx.userId, clientId: c.id, zones: fees, allZones });
    dir.add({ id: c.id, full_name: c.full_name, company_name: c.company_name, phone: c.phone, phone_alt: c.phone_alt, email: c.email, has_portal: portal === 'password' ? 1 : 0 });
    const extra = { id: c.id, label: c.company_name || c.full_name };
    if (r.body.credentials?.password) extra.credentials = { login: r.body.credentials.login, password: r.body.credentials.password };
    if (portal === 'invite') extra.invited = !!r.body.invite?.invited;
    out.push(result(row, 'create', extra));
  }
  return out;
}

/* ════════ Drivers ════════ */
const VEHICLES = { motorcycle: 'motorcycle', motorbike: 'motorcycle', bike: 'motorcycle', scooter: 'motorcycle', moto: 'motorcycle', car: 'car', sedan: 'car', van: 'van', truck: 'truck', lorry: 'truck', pickup: 'truck' };

async function importDrivers(ctx, rows, options, dryRun) {
  const dir = await driverDirectory(ctx.tenantId);
  const zones = await zoneDirectory(ctx.tenantId);
  const { tz, dial } = await companyOf(ctx.tenantId);
  const updateExisting = options.existing === 'update';
  const emailCredentials = options.email_credentials === true;
  // Drivers count as users: the plan's seats, as Drivers › Add counts them
  let seatsLeft = Infinity;
  if (ctx.subscription && !ctx.subscription.bypass) {
    const usage = await getUsageStats(ctx.tenantId);
    seatsLeft = Math.max(0, (ctx.subscription.limits?.max_users || 5) - usage.active_users);
  }
  const seen = [];
  const out = [];
  for (const raw of rows) {
    const row = raw._row;
    const full_name = clean(raw.full_name);
    const phone = intlPhone(raw.phone, dial);
    if (!full_name || !phone) { out.push(fail(row, 'NEED_NAME_PHONE', 'Name and phone are needed', { label: full_name || phone || null })); continue; }
    const earlier = seen.find(s => samePhone(s.phone, phone));
    if (earlier) { out.push(duplicate(row, earlier.row, full_name)); continue; }
    seen.push({ row, phone });

    const fields = {};
    const bad = [];
    const set = (k, v) => { if (v !== null && v !== undefined && v !== '') fields[k] = v; };
    set('email', lower(raw.email) ? lower(raw.email).slice(0, 255) : null);
    set('vehicle_plate', cut(raw.vehicle_plate, 50));
    set('vehicle_model', cut(raw.vehicle_model, 100));
    set('vehicle_color', cut(raw.vehicle_color, 50));
    set('national_id', cut(raw.national_id, 100));
    set('license_number', cut(raw.license_number, 100));
    set('notes', cut(raw.notes, 5000));
    if (clean(raw.vehicle_type)) {
      const v = VEHICLES[lower(raw.vehicle_type)];
      if (v) fields.vehicle_type = v; else bad.push(['BAD_VEHICLE', 'Vehicle must be motorcycle, car, van or truck']);
    }
    if (clean(raw.zone)) {
      const z = zones.find(raw.zone);
      if (z.record && Number(z.record.is_active)) fields.zone_id = z.record.id; else bad.push(['ZONE_NOT_FOUND', `No zone called "${clean(raw.zone)}"`, { value: clean(raw.zone) }]);
    }
    if (clean(raw.joined_at)) {
      const d = parseDay(raw.joined_at, tz, options.date_order);
      if (d.error) bad.push(['BAD_DATE', `Joined: ${MESSAGES.BAD_DATE}`, { field: 'joined_at' }]);
      else fields.joined_at = new Date(d.ms + 12 * 3600000).toISOString().slice(0, 10);
    }
    const payBody = {};
    if (clean(raw.pay_type) || clean(raw.pay_rate) || clean(raw.pay_pickup)) {
      payBody.pay_type = ['percentage', 'percent', '%'].includes(lower(raw.pay_type)) ? 'percentage' : 'fixed';
      payBody.pay_rate = clean(raw.pay_rate) ? parseAmount(raw.pay_rate) : '';
      payBody.pay_pickup = clean(raw.pay_pickup) ? parseAmount(raw.pay_pickup) : '';
      const pay = payFields(payBody);
      if (pay?.error || Number.isNaN(payBody.pay_rate) || Number.isNaN(payBody.pay_pickup)) bad.push(['BAD_COMMISSION', pay?.error || 'Commission must be a number of 0 or more']);
    }
    if (bad.length) { out.push(fail(row, bad[0][0], bad[0][1], { label: full_name, ...(bad[0][2] ? { params: bad[0][2] } : {}) })); continue; }

    const existing = dir.byPhone(phone);
    // A deactivated driver is restored from the inactive list (Drivers), never updated or created again here
    if (existing && !Number(existing.is_active)) {
      out.push(result(row, 'skip', { id: existing.id, label: existing.full_name, code: 'INACTIVE_DRIVER',
        message: 'A deactivated driver has this mobile number: restore them from the inactive drivers instead' }));
      continue;
    }
    if (existing) {
      if (!updateExisting) { out.push(result(row, 'skip', { id: existing.id, label: existing.full_name, code: 'EXISTS', message: MESSAGES.EXISTS })); continue; }
      if (!dryRun) {
        delete fields.email; // the app sign-in stays as it is
        const { zone_id: zoneId, ...driverFields } = fields; // a zone change is logged and the driver told
        const cols = Object.keys(driverFields);
        if (cols.length) await execute(`UPDATE drivers SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ? AND tenant_id = ?`, [...cols.map(c => driverFields[c]), existing.id, ctx.tenantId]);
        if (zoneId) await moveDrivers({ tenantId: ctx.tenantId, driverIds: [existing.id], toZoneId: zoneId, reason: 'Driver import', movedBy: ctx.userId });
        if (payBody.pay_type) await savePay(payFields(payBody), existing.id, ctx.tenantId);
      }
      out.push(result(row, 'update', { id: existing.id, label: existing.full_name }));
      continue;
    }
    if (seatsLeft <= 0) { out.push(fail(row, 'USER_LIMIT', 'The plan’s user limit is reached (drivers count as users)', { label: full_name })); continue; }

    const body = { full_name: cut(full_name, 255), phone, ...fields, ...payBody };
    const r = await createDriverRecord({ tenantId: ctx.tenantId, subscription: ctx.subscription, body, emailCredentials, checkOnly: dryRun, userId: ctx.userId });
    if (r.status >= 400) {
      const [code, msg] = refusal(r);
      // A deactivated driver with this phone is restored from the inactive list, not created again
      out.push(fail(row, code === 'EXISTS' && r.body?.is_active === false ? 'INACTIVE_DRIVER' : code, msg, { label: full_name }));
      continue;
    }
    seatsLeft -= 1;
    if (dryRun) { out.push(result(row, 'create', { label: full_name })); continue; }
    const d = r.body.data;
    dir.add({ id: d.id, full_name: d.full_name, phone: d.phone, email: d.email, is_active: 1 });
    out.push(result(row, 'create', {
      id: d.id, label: d.full_name, emailed: !!r.body.emailed,
      ...(r.body.account ? { credentials: { login: r.body.account.username, password: r.body.account.password } } : {}),
    }));
  }
  return out;
}

/* ════════ Past orders ════════ */
const FINAL = { delivered: 'delivered', completed: 'delivered', done: 'delivered', success: 'delivered', failed: 'failed', undelivered: 'failed', 'not delivered': 'failed',
  returned: 'returned', rto: 'returned', 'returned to sender': 'returned', 'return to origin': 'returned', cancelled: 'cancelled', canceled: 'cancelled' };
// Credit card, payment link, bank transfer (lib/payment-methods.js, Velora Nov 16 2026), in the words a file may use
const NEW_PAY_WORDS = { card: 'card', 'credit card': 'card', 'debit card': 'card', visa: 'card', mastercard: 'card', 'بطاقة': 'card',
  payment_link: 'payment_link', 'payment link': 'payment_link', link: 'payment_link', 'pay link': 'payment_link', 'رابط دفع': 'payment_link',
  bank_transfer: 'bank_transfer', 'bank transfer': 'bank_transfer', transfer: 'bank_transfer', bank: 'bank_transfer', 'تحويل بنكي': 'bank_transfer' };
const PAYMENTS = { cod: 'cod', cash: 'cod', 'cash on delivery': 'cod', prepaid: 'prepaid', paid: 'prepaid', online: 'prepaid', credit: 'credit', wallet: 'wallet', ...NEW_PAY_WORDS };
const STAMP = { delivered: 'delivered_at', failed: 'failed_at', returned: 'returned_at', cancelled: 'cancelled_at' };

async function importHistory(ctx, rows, options, dryRun) {
  const merchants = await merchantDirectory(ctx.tenantId);
  const drivers = await driverDirectory(ctx.tenantId);
  const zones = await zoneDirectory(ctx.tenantId);
  const { tz, dial } = await companyOf(ctx.tenantId);
  const refs = rows.map(r => cut(r.reference, 100)).filter(Boolean);
  const taken = new Map(refs.length
    ? (await query('SELECT reference_id, order_number FROM orders WHERE tenant_id = ? AND reference_id IN (?)', [ctx.tenantId, refs])).map(o => [o.reference_id, o.order_number])
    : []);
  const seenRefs = new Map();
  const now = Date.now();
  const out = [];
  for (const raw of rows) {
    const row = raw._row;
    const reference = cut(raw.reference, 100);
    const recipient_name = clean(raw.recipient_name), recipient_phone = intlPhone(raw.recipient_phone, dial), recipient_address = clean(raw.recipient_address);
    const label = reference || recipient_name;
    if (!recipient_name || !recipient_phone || !recipient_address) { out.push(fail(row, 'NEED_RECIPIENT', 'Recipient name, phone and address are needed', { label })); continue; }
    const status = FINAL[lower(raw.status)];
    if (!status) { out.push(fail(row, 'BAD_STATUS', 'Status must be delivered, failed, returned or cancelled', { label, params: { value: clean(raw.status) } })); continue; }
    if (reference && taken.has(reference)) { out.push(result(row, 'skip', { code: 'IMPORTED_BEFORE', message: `Already imported as ${taken.get(reference)}`, params: { number: taken.get(reference) }, label })); continue; }
    if (reference && seenRefs.has(reference)) { out.push(duplicate(row, seenRefs.get(reference), label)); continue; }

    const created = parseDay(raw.created_at, tz, options.date_order);
    const finished = parseDay(raw.status_at, tz, options.date_order);
    if (created.error || finished.error) { out.push(fail(row, 'BAD_DATE', MESSAGES.BAD_DATE, { label, params: { field: created.error ? 'created_at' : 'status_at' } })); continue; }
    if (created.empty && finished.empty) { out.push(fail(row, 'DATE_NEEDED', 'A date is needed (created, or when it was delivered, failed, returned or cancelled)', { label })); continue; }
    const createdMs = created.ms ?? finished.ms;
    const finishedMs = finished.ms ?? created.ms;
    if (createdMs > now + 3600000 || finishedMs > now + 3600000) { out.push(fail(row, 'FUTURE_DATE', 'A past order can’t be dated in the future', { label })); continue; }
    if (finishedMs < createdMs) { out.push(fail(row, 'BAD_DATES', 'It finished before it was created', { label })); continue; }

    const m = merchants.find(raw.merchant);
    if (m.error) { out.push(lookupFail(row, m, 'MERCHANT_NOT_FOUND', 'merchant', clean(raw.merchant), label)); continue; }
    const d = drivers.find(raw.driver);
    if (d.error) { out.push(lookupFail(row, d, 'DRIVER_NOT_FOUND', 'driver', clean(raw.driver), label)); continue; }
    const z = zones.find(raw.zone);
    if (z.error) { out.push(notFound(row, 'ZONE_NOT_FOUND', 'zone', clean(raw.zone), label)); continue; }
    const cod = clean(raw.cod_amount) ? parseAmount(raw.cod_amount) : 0;
    const fee = clean(raw.delivery_fee) ? parseAmount(raw.delivery_fee) : 0;
    const weight = clean(raw.weight_kg) ? parseAmount(raw.weight_kg) : null;
    const badNumber = [['cod_amount', cod], ['delivery_fee', fee], ['weight_kg', weight]].find(([, n]) => Number.isNaN(n) || n < 0);
    if (badNumber) { out.push(fail(row, 'BAD_NUMBER', 'COD, fee and weight: numbers of 0 or more', { label, params: { field: badNumber[0] } })); continue; }
    let payment = clean(raw.payment_method) ? PAYMENTS[lower(raw.payment_method)] : (cod > 0 ? 'cod' : 'prepaid');
    if (!payment) { out.push(fail(row, 'BAD_PAYMENT', 'Payment must be cod, prepaid, credit, wallet, card, payment link or bank transfer', { label, params: { value: clean(raw.payment_method) } })); continue; }
    if (payment !== 'cod' && cod > 0) payment = 'cod';
    if (reference) seenRefs.set(reference, row);
    if (dryRun) { out.push(result(row, 'create', { label })); continue; }

    // Saved as it was: the COD of a delivered order was handed in and paid out outside Traseallo
    const merchant = m.record || null;
    const merchantFull = merchant ? (await query('SELECT full_name, company_name, phone, address_line1 FROM clients WHERE id = ?', [merchant.id]))[0] : null;
    const collected = status === 'delivered' && payment === 'cod' && cod > 0;
    const token = crypto.randomBytes(6).toString('hex').toUpperCase();
    const orderNumber = await uniqueOrderNumber(ctx.tenantId, new Date(createdMs));
    const cs = Math.floor(createdMs / 1000), fs = Math.floor(finishedMs / 1000);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query(
        `INSERT INTO orders (tenant_id, order_number, client_id, driver_id, zone_id, order_type, category,
           sender_name, sender_phone, sender_address, recipient_name, recipient_phone, recipient_address, recipient_area, recipient_emirate,
           weight_kg, description, payment_method, cod_amount, cod_collected, delivery_fee, discount, total_amount,
           status, tracking_token, master_tracking, total_packages, delivered_packages, notes, failure_reason,
           ${STAMP[status]}, picked_up_at, created_at, updated_at, reference_id, created_via, merchant_payout_id, cod_collected_at)
         VALUES (?, ?, ?, ?, ?, 'standard', 'parcel', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?, ?, ?,
           FROM_UNIXTIME(?), FROM_UNIXTIME(?), FROM_UNIXTIME(?), FROM_UNIXTIME(?), ?, 'import_history', ?, FROM_UNIXTIME(?))`,
        [ctx.tenantId, orderNumber, merchant?.id || null, d.record?.id || null, z.record?.id || null,
         cut(raw.sender_name, 255) || (merchantFull ? merchantFull.company_name || merchantFull.full_name : null),
         cut(intlPhone(raw.sender_phone, dial), 50) || merchantFull?.phone || null, clean(raw.sender_address) || merchantFull?.address_line1 || null,
         recipient_name.slice(0, 255), recipient_phone.slice(0, 50), recipient_address, cut(raw.recipient_area, 100), cut(raw.recipient_emirate, 100),
         weight, clean(raw.description) || null, payment, cod, collected ? 2 : 0, fee, fee,
         status, token, token, status === 'delivered' ? 1 : 0, clean(raw.notes) || null,
         status === 'failed' || status === 'returned' ? clean(raw.failure_reason) || null : null,
         fs, status === 'delivered' || status === 'returned' ? fs : null, cs, fs, reference,
         collected ? 0 : null, collected ? fs : null]
      );
      const orderId = ins.insertId;
      await conn.query(
        `INSERT INTO packages (tenant_id, order_id, barcode, tracking_number, sequence, recipient_name, recipient_phone, address, area, emirate,
           cod_amount, cod_collected, delivery_fee, status, ${STAMP[status] === 'cancelled_at' ? 'notes' : STAMP[status]}, payment_method, zone_id, created_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${STAMP[status] === 'cancelled_at' ? '?' : 'FROM_UNIXTIME(?)'}, ?, ?, FROM_UNIXTIME(?))`,
        [ctx.tenantId, orderId, `${token}-1`, `${token}-1`, recipient_name.slice(0, 255), recipient_phone.slice(0, 50), recipient_address,
         cut(raw.recipient_area, 100), cut(raw.recipient_emirate, 100), cod, collected ? 1 : 0, fee, status,
         STAMP[status] === 'cancelled_at' ? 'Cancelled (imported)' : fs, payment, z.record?.id || null, cs]
      );
      await conn.query(
        'INSERT INTO order_status_logs (order_id, status, changed_by, note, created_at) VALUES (?, ?, ?, ?, FROM_UNIXTIME(?))',
        [orderId, status, ctx.userId, 'Imported from the previous system', fs]
      );
      await conn.commit();
      out.push(result(row, 'create', { id: orderId, label: orderNumber, reference }));
    } catch (err) {
      await conn.rollback().catch(() => {});
      out.push(fail(row, 'SAVE_FAILED', 'Couldn’t save this row', { label }));
      console.error('[Imports] past order:', err.message);
    } finally {
      conn.release();
    }
  }
  return out;
}

/* ════════ Opening balances ════════ */
async function importBalances(ctx, rows, options, dryRun) {
  const merchants = await merchantDirectory(ctx.tenantId);
  const { tz } = await companyOf(ctx.tenantId);
  const replace = options.existing === 'replace';
  const opening = new Map((await query(
    "SELECT id, client_id, amount, payout_id FROM merchant_adjustments WHERE tenant_id = ? AND kind = 'opening' AND voided_at IS NULL", [ctx.tenantId]
  )).map(a => [a.client_id, a]));
  const seen = new Map();
  const out = [];
  for (const raw of rows) {
    const row = raw._row;
    const m = merchants.find(raw.merchant);
    if (!clean(raw.merchant)) { out.push(fail(row, 'NEED_MERCHANT', 'The merchant is needed')); continue; }
    if (m.error) { out.push(lookupFail(row, m, 'MERCHANT_NOT_FOUND', 'merchant', clean(raw.merchant), clean(raw.merchant))); continue; }
    const merchant = m.record;
    const label = labelOf(merchant);
    // + = the company owed the merchant; either one signed amount, or "owed to the merchant" / "the merchant owes"
    let amount = null;
    if (clean(raw.amount)) amount = parseAmount(raw.amount);
    else if (clean(raw.owed_to_merchant) || clean(raw.merchant_owes)) {
      const a = clean(raw.owed_to_merchant) ? parseAmount(raw.owed_to_merchant) : 0;
      const b = clean(raw.merchant_owes) ? parseAmount(raw.merchant_owes) : 0;
      amount = Number.isNaN(a) || Number.isNaN(b) || a < 0 || b < 0 ? NaN : round2(a - b);
    }
    if (amount === null) { out.push(fail(row, 'NEED_AMOUNT', 'The amount is needed', { label })); continue; }
    if (Number.isNaN(amount)) { out.push(fail(row, 'BAD_NUMBER', 'The amount is not a number', { label, params: { field: clean(raw.amount) ? 'amount' : clean(raw.owed_to_merchant) ? 'owed_to_merchant' : 'merchant_owes' } })); continue; }
    if (amount === 0) { out.push(result(row, 'skip', { code: 'ZERO', message: 'Nothing to carry over (0)', label })); continue; }
    const day = parseDay(raw.date, tz, options.date_order);
    if (day.error) { out.push(fail(row, 'BAD_DATE', MESSAGES.BAD_DATE, { label, params: { field: 'date' } })); continue; }
    if (day.ms && day.ms > Date.now() + 3600000) { out.push(fail(row, 'FUTURE_DATE', 'The date can’t be in the future', { label })); continue; }
    if (seen.has(merchant.id)) { out.push(duplicate(row, seen.get(merchant.id), label)); continue; }
    seen.set(merchant.id, row);
    const before = opening.get(merchant.id);
    if (before && !replace) { out.push(result(row, 'skip', { id: before.id, code: 'HAS_OPENING', message: `Has an opening balance already (${round2(before.amount).toFixed(2)})`, params: { amount: round2(before.amount).toFixed(2) }, label })); continue; }
    if (before && before.payout_id) { out.push(fail(row, 'SETTLED', 'Its opening balance was settled in a payout already', { label })); continue; }
    if (dryRun) { out.push(result(row, before ? 'update' : 'create', { label, amount })); continue; }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (before) await conn.query('UPDATE merchant_adjustments SET voided_at = NOW(), voided_by = ? WHERE id = ? AND tenant_id = ? AND payout_id IS NULL', [ctx.userId, before.id, ctx.tenantId]);
      const [ins] = await conn.query(
        `INSERT INTO merchant_adjustments (tenant_id, client_id, kind, amount, happened_at, notes, created_by)
         VALUES (?, ?, 'opening', ?, ${day.ms ? 'FROM_UNIXTIME(?)' : 'NOW()'}, ?, ?)`,
        [ctx.tenantId, merchant.id, amount, ...(day.ms ? [Math.floor(day.ms / 1000)] : []), cut(raw.notes, 500), ctx.userId]
      );
      await conn.commit();
      opening.set(merchant.id, { id: ins.insertId, client_id: merchant.id, amount, payout_id: null });
      out.push(result(row, before ? 'update' : 'create', { id: ins.insertId, label, amount }));
    } catch (err) {
      await conn.rollback().catch(() => {});
      out.push(fail(row, 'SAVE_FAILED', 'Couldn’t save this row', { label }));
      console.error('[Imports] opening balance:', err.message);
    } finally {
      conn.release();
    }
  }
  return out;
}

/* ════════ Open orders: the check (release 1.3) ════════ */
const ORDER_TYPE_WORDS = { standard: 'standard', normal: 'standard', regular: 'standard', express: 'express', urgent: 'express',
  'same day': 'same_day', same_day: 'same_day', sameday: 'same_day', scheduled: 'scheduled', 'عادي': 'standard', 'سريع': 'express' };
const PAY_WORDS = { cod: 'cod', cash: 'cod', 'cash on delivery': 'cod', collect: 'cod', 'كاش': 'cod', 'الدفع عند الاستلام': 'cod',
  prepaid: 'prepaid', paid: 'prepaid', online: 'prepaid', 'مدفوع': 'prepaid', credit: 'credit', wallet: 'wallet', ...NEW_PAY_WORDS };
const ORDER_CATEGORIES = ['parcel', 'document', 'food', 'grocery', 'medicine', 'electronics', 'fragile', 'other'];
const squash = (v) => lower(v).normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '');
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
/** The one merchant whose name is close to what was written ("Laila boutique" → Layla Boutique), else null */
function closeMerchant(rows, value) {
  const v = squash(value);
  if (v.length < 3) return null;
  const hits = rows.filter(r => [r.company_name, r.full_name].some(n => {
    const x = squash(n);
    if (!x) return false;
    if (x.length >= 4 && v.length >= 4 && (x.includes(v) || v.includes(x))) return true;
    return editDistance(x, v) <= Math.max(1, Math.floor(Math.min(x.length, v.length) / 5));
  }));
  return hits.length === 1 ? hits[0] : null;
}
const addressKey = (phone, address) => `${tail8(phone)}|${squash(address)}`;
// One drop-off of a grouped order, counted the way POST /orders counts stops for the plan (name and address)
const stopKey = (name, address) => `${lower(name)}|${lower(address)}`;
// What a package row of a grouped order may leave out: the customer and the merchant come from the
// order's first row, and the address with its area and pin too when the package goes to the same place
const GROUP_CUSTOMER = ['recipient_name', 'recipient_phone', 'recipient_phone_alt', 'merchant', 'pickup', 'payment_method', 'order_type', 'category'];
const GROUP_ADDRESS = ['recipient_address', 'recipient_area', 'recipient_emirate', 'latitude', 'longitude', 'zone'];
// A printed barcode as Settings › Printed barcodes stores it (tracking_token, upper case)
const barcodeOf = (v) => clean(v).toUpperCase().replace(/\s+/g, '').slice(0, 40);
const GROUP_MESSAGES = {
  MULTI_STOP_PLAN: 'Your plan delivers each order to one address: give this package its own reference number',
  TOO_MANY_STOPS: 'More stops than your plan allows in one order',
};

/**
 * Each row of an open orders file, checked like a typed order and nothing saved: create (ready, or with asks the
 * user answers: a merchant spelled differently, no pin, outside the areas, no price), skip (already uploaded:
 * the same reference, or the same phone and address today) or error (a fix is needed). options: merchant_id
 * and pickup_id for every row; group: the rows sharing a reference are one order with a package per row
 * (release 1.5d). The rows may carry latitude / longitude found by the window's map search, and a printed
 * barcode (barcode), checked against Settings › Printed barcodes.
 */
async function checkOpenOrders(ctx, rows, options, dryRun) {
  if (!dryRun) throw new ImportError(400, 'CHECK_ONLY', 'Open orders are created from the upload window, one by one');
  const tenantId = ctx.tenantId;
  const mRows = await merchantRows(tenantId);
  const merchants = directory([...mRows], { phones: ['phone', 'phone_alt'], names: ['company_name', 'full_name'], email: 'email' });
  const pins = new Map((await query('SELECT id, latitude, longitude FROM clients WHERE tenant_id = ?', [tenantId]))
    .map(c => [c.id, { lat: parseFloat(c.latitude), lng: parseFloat(c.longitude) }]));
  const zones = await query('SELECT id, name, is_active FROM zones WHERE tenant_id = ?', [tenantId]);
  const activeZones = zones.filter(z => z.is_active !== 0);
  const { tz, dial } = await companyOf(tenantId);
  const { main, places } = await pickupPlaces(tenantId);
  const placeFind = (k) => places.find(p => String(p.id) === clean(k) || lower(p.name) === lower(k) || (p.code && lower(p.code) === lower(k))) || null;
  const merchantFor = options.merchant_id ? mRows.find(m => String(m.id) === String(options.merchant_id)) || null : null;
  if (options.merchant_id && !merchantFor) throw new ImportError(400, 'MERCHANT_NOT_FOUND', 'Choose one of your merchants');
  const placeFor = options.pickup_id ? placeFind(options.pickup_id) : null;
  if (options.pickup_id && !placeFor) throw new ImportError(400, 'PICKUP_NOT_FOUND', 'Choose one of your pickup places');

  // The file's cash is the total the customer pays (owner, Nov 21 2026, docs/cash-total-2026-11-21; the window sends
  // cod_is_total): who pays the fee (the merchant's setting, else the company's), the merchant's amount (the total less
  // the fee after the shipper's standing discount and the VAT, when the customer pays the fee) and what the driver
  // collects, as POST /orders works them out. short: what the total has to cover at least, when it doesn't.
  const finConfig = await getFinancialConfig(tenantId).catch(() => null);
  const payerOf = new Map(), discOf = new Map();
  const rowMoney = async (clientId, payment, total, feeIn) => {
    const key = clientId || 0;
    if (!payerOf.has(key)) payerOf.set(key, await merchantFeePayer(tenantId, clientId || null).catch(() => 'sender'));
    if (clientId && !discOf.has(key)) discOf.set(key, await merchantDiscount(tenantId, clientId).catch(() => null));
    const payer = payerOf.get(key) === 'receiver' ? 'receiver' : 'sender';
    const fee = round2(feeIn || 0);
    const discount = clientId ? round2(discountAmount(discOf.get(key), fee) || 0) : 0;
    const cash = payment === 'cod' ? round2(total || 0) : 0;
    const vat = finConfig ? computeOrderFinancials({ deliveryFee: fee, discount, codAmount: cash, config: finConfig }).vatAmount : 0;
    if (payer !== 'receiver') return { fee_payer: payer, goods: cash, collect: cash, short: null };
    const feeVat = round2(Math.max(0, fee - discount) + vat);
    if (payment !== 'cod') return { fee_payer: payer, goods: 0, collect: feeVat, short: null };
    return { fee_payer: payer, goods: round2(Math.max(0, cash - feeVat)), collect: cash, short: totalShort({ total: cash, fee, discount, vat }) };
  };

  // Already uploaded: the same reference (any day), or the same phone and address today (the company's day)
  const refs = [...new Set(rows.map(r => clean(r.reference).slice(0, 100)).filter(Boolean))];
  const usedRefs = new Map();
  if (refs.length && await ensureOrderSourceColumns()) {
    for (let i = 0; i < refs.length; i += 1000) {
      for (const o of await query('SELECT reference_id, order_number FROM orders WHERE tenant_id = ? AND reference_id IN (?)', [tenantId, refs.slice(i, i + 1000)])) {
        usedRefs.set(lower(o.reference_id), o.order_number);
      }
    }
  }
  const today = localDate(tz, Date.now());
  const todayStart = Math.floor(localMidnight(tz, today.y, today.m, today.d) / 1000);
  const todays = new Map();
  for (const o of await query('SELECT order_number, recipient_phone, recipient_address FROM orders WHERE tenant_id = ? AND created_at >= FROM_UNIXTIME(?)', [tenantId, todayStart])) {
    todays.set(addressKey(o.recipient_phone, o.recipient_address), o.order_number);
  }

  // Several packages per order (options.group): the rows sharing a reference are one order. Its first
  // row is the order's own, and every row is one package; a package row may leave out what it shares.
  const groupOf = new Map(); // _row → the order's first row (orders of 2 rows or more)
  if (options.group) {
    const byRef = new Map();
    for (const raw of rows) {
      const r = lower(clean(raw.reference).slice(0, 100));
      if (r) byRef.set(r, [...(byRef.get(r) || []), raw]);
    }
    for (const list of byRef.values()) {
      if (list.length < 2) continue;
      const head = list[0];
      for (const raw of list) {
        groupOf.set(raw._row, head._row);
        if (raw === head) continue;
        const sameAddress = !clean(raw.recipient_address) || squash(raw.recipient_address) === squash(head.recipient_address);
        for (const f of GROUP_CUSTOMER) if (!clean(raw[f])) raw[f] = head[f];
        if (sameAddress) for (const f of GROUP_ADDRESS) if (!clean(raw[f])) raw[f] = head[f];
      }
    }
  }
  // Printed barcodes in the file: each one known, not used, not expired, and on one order only
  const codes = [...new Set(rows.map(r => barcodeOf(r.barcode)).filter(Boolean))];
  const labels = new Map();
  for (let i = 0; i < codes.length; i += 1000) {
    for (const p of await query(`SELECT pt.tracking_token, pt.is_used, pt.expires_at, o.order_number FROM pregenerated_tokens pt
      LEFT JOIN orders o ON o.id = pt.order_id AND o.tenant_id = pt.tenant_id WHERE pt.tenant_id = ? AND pt.tracking_token IN (?)`, [tenantId, codes.slice(i, i + 1000)])) {
      labels.set(String(p.tracking_token).toUpperCase(), p);
    }
  }

  const seenRef = new Map(), seenAddr = new Map(), seenCode = new Map(), groupCode = new Map(), orderOf = new Map(), priceLater = new Map();
  const out = [];
  for (const raw of rows) {
    const row = raw._row;
    const head = groupOf.get(row) ?? null;      // the order's first row, for a grouped order
    const first = head == null || head === row; // the order's own row (not one of its other packages)
    const name = clean(raw.recipient_name), address = clean(raw.recipient_address);
    const phoneIn = clean(raw.recipient_phone);
    const label = name || phoneIn || null;
    const missing = !name ? 'recipient_name' : !phoneIn ? 'recipient_phone' : !address ? 'recipient_address' : null;
    if (missing) { out.push(fail(row, 'MISSING', 'A customer name, phone and address are needed', { params: { field: missing }, label })); continue; }
    const phone = intlPhone(phoneIn, dial);
    if (phoneProblem(phone)) { out.push(fail(row, 'BAD_PHONE', phoneProblem(phone), { params: { value: phoneIn, field: 'recipient_phone' }, label, data: { recipient_phone: phone } })); continue; }
    const altIn = clean(raw.recipient_phone_alt);
    const phoneAlt = altIn ? intlPhone(altIn, dial) : '';
    if (phoneAlt && phoneProblem(phoneAlt)) { out.push(fail(row, 'BAD_PHONE', phoneProblem(phoneAlt), { params: { value: altIn, field: 'recipient_phone_alt' }, label })); continue; }
    const nums = {};
    let bad = null;
    for (const f of ['cod_amount', 'delivery_fee', 'weight_kg']) {
      const n = parseAmount(raw[f]);
      if (Number.isNaN(n) || (n != null && n < 0)) { bad = f; break; }
      nums[f] = n;
    }
    if (bad) { out.push(fail(row, 'BAD_NUMBER', 'Not a number', { params: { field: bad, value: clean(raw[bad]) }, label })); continue; }

    // Already uploaded, or twice in this file
    const ref = clean(raw.reference).slice(0, 100);
    const key = addressKey(phone, address);
    if (ref && usedRefs.has(lower(ref))) { out.push(result(row, 'skip', { code: 'ALREADY_UPLOADED', message: `Already in Traseallo as ${usedRefs.get(lower(ref))}`, params: { order: usedRefs.get(lower(ref)), by: 'reference' }, label })); continue; }
    if (ref && head == null && seenRef.has(lower(ref))) { out.push(duplicate(row, seenRef.get(lower(ref)), label)); continue; }
    if (first && todays.has(key)) { out.push(result(row, 'skip', { code: 'ALREADY_UPLOADED', message: `Already in Traseallo today as ${todays.get(key)}`, params: { order: todays.get(key), by: 'today' }, label })); continue; }
    if (first && seenAddr.has(key)) { out.push(duplicate(row, seenAddr.get(key), label)); continue; }

    // Printed barcode: one per order (a grouped order's rows may repeat it or leave it out)
    const code = barcodeOf(raw.barcode);
    if (code) {
      const p = labels.get(code), owner = seenCode.get(code), mine = head != null ? groupCode.get(head) : null;
      const bad = !p ? ['BARCODE_UNKNOWN', `No printed barcode "${code}"`]
        : p.is_used ? ['BARCODE_USED', `Barcode ${code} is already on ${p.order_number || 'an order'}`]
        : p.expires_at && new Date(p.expires_at) <= new Date() ? ['BARCODE_EXPIRED', `Barcode ${code} has expired`]
        : owner && (head == null || owner.head !== head) ? ['BARCODE_TWICE', `Barcode ${code} is on row ${owner.row} too`]
        : mine && mine.code !== code ? ['BARCODE_GROUP', `Its order has barcode ${mine.code} on row ${mine.row}`]
        : null;
      if (bad) {
        out.push(fail(row, bad[0], bad[1], { params: { value: code, order: p?.order_number || null, row: owner?.row ?? mine?.row ?? null, other: mine?.code || null }, label }));
        continue;
      }
      if (!owner) seenCode.set(code, { row, head });
      if (head != null && !mine) groupCode.set(head, { code, row });
    }

    const asks = [];
    // Merchant: the column, else the one chosen for every row, else the company sends it
    let merchant = merchantFor;
    const mIn = clean(raw.merchant);
    if (mIn) {
      const f = merchants.find(mIn);
      if (f.record) merchant = f.record;
      else if (f.error === 'AMBIGUOUS') { out.push(fail(row, 'AMBIGUOUS', MESSAGES.AMBIGUOUS, { params: { value: mIn, field: 'merchant' }, label })); continue; }
      else {
        const close = closeMerchant(mRows, mIn);
        if (!close) { out.push(notFound(row, 'MERCHANT_NOT_FOUND', 'merchant', mIn, label)); continue; }
        merchant = close;
        asks.push({ code: 'MERCHANT_SUGGEST', params: { value: mIn, id: close.id, name: labelOf(close) } });
      }
    }
    // Pickup place: for the company's own orders
    let place = placeFor;
    const pIn = clean(raw.pickup);
    if (pIn) {
      place = placeFind(pIn);
      if (!place) { out.push(fail(row, 'PICKUP_NOT_FOUND', `No pickup place "${pIn}"`, { params: { value: pIn }, label })); continue; }
    }
    if (place && merchant) { out.push(fail(row, 'PICKUP_WITH_MERCHANT', 'A pickup place is for orders your company sends', { params: { value: place.name }, label })); continue; }
    // A grouped order has one merchant and one pickup place: its first row's
    if (head != null) {
      if (first) orderOf.set(row, { merchant: merchant?.id || null, place: place?.id || null });
      else {
        const o = orderOf.get(head);
        const field = !o ? null : o.merchant !== (merchant?.id || null) ? 'merchant' : o.place !== (place?.id || null) ? 'pickup' : null;
        if (field) { out.push(fail(row, 'GROUP_DIFFERENT', `Its order (row ${head}) has another ${field}`, { params: { field, row: head }, label })); continue; }
      }
    }

    // Pin, then zone: the column, else under the pin, else the area's name
    const la = parseFloat(raw.latitude), ln = parseFloat(raw.longitude);
    const hasPin = Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180 && !(la === 0 && ln === 0);
    if (!hasPin) asks.push({ code: 'NO_PIN' });
    let zone = null;
    const zIn = clean(raw.zone);
    if (zIn) {
      zone = zones.find(z => String(z.id) === zIn) || zones.find(z => lower(z.name) === lower(zIn)) || null;
      if (!zone) { out.push(fail(row, 'ZONE_NOT_FOUND', `No zone "${zIn}"`, { params: { value: zIn }, label })); continue; }
    }
    if (!zone && hasPin) {
      let id = null;
      try { id = await detectZone(tenantId, la, ln); } catch { id = null; }
      zone = id ? zones.find(z => z.id === id) || null : null;
    }
    const area = clean(raw.recipient_area);
    if (!zone && area) {
      const a = squash(area);
      zone = activeZones.find(z => squash(z.name) === a)
        || (a.length >= 4 ? activeZones.find(z => { const n = squash(z.name); return n.length >= 4 && (n.includes(a) || a.includes(n)); }) : null) || null;
    }
    if (!zone && activeZones.length) asks.push({ code: 'OUTSIDE_AREAS' });

    const typeIn = lower(raw.order_type);
    const order_type = ORDER_TYPE_WORDS[typeIn] || 'standard';
    const payIn = lower(raw.payment_method);
    const payment_method = PAY_WORDS[payIn] || (nums.cod_amount > 0 ? 'cod' : payIn ? 'cod' : 'prepaid');
    const category = ORDER_CATEGORIES.includes(lower(raw.category)) ? lower(raw.category) : 'parcel';

    // Price: the file's fee, else the pricing rules as for a typed order (a grouped order: per stop, below)
    let fee = nums.delivery_fee, feeSource = 'file';
    if (fee == null) {
      const from = place ? { lat: place.lat, lng: place.lng } : merchant ? pins.get(merchant.id) : main ? { lat: main.lat, lng: main.lng } : null;
      const priceIn = {
        zone_id: zone?.id || null, client_id: merchant?.id || null, order_type, weight_kg: nums.weight_kg, cod_amount: nums.cod_amount,
        payment_method, pickup_lat: Number.isFinite(from?.lat) ? from.lat : null, pickup_lng: Number.isFinite(from?.lng) ? from.lng : null,
        delivery_lat: hasPin ? la : null, delivery_lng: hasPin ? ln : null,
      };
      if (head != null) { priceLater.set(row, priceIn); feeSource = 'stop'; }
      else {
        const p = await priceDelivery(tenantId, priceIn);
        fee = p.fee; feeSource = p.source;
        if (!zone && p.zone_id) zone = zones.find(z => z.id === p.zone_id) || null;
      }
    }
    if (head == null && (fee == null || feeSource === 'none')) asks.push({ code: 'UNPRICED' });

    // One row, one order: the total has to cover the fee and its VAT when the customer pays them (a grouped order is
    // checked by POST /orders when it is created)
    const cash = head == null ? await rowMoney(merchant?.id || null, payment_method, nums.cod_amount ?? 0, fee) : null;
    if (cash?.short != null) {
      out.push(fail(row, 'TOTAL_BELOW_FEE', `The total is less than the delivery fee with its VAT (${cash.short.toFixed(2)})`,
        { params: { owed: cash.short }, label }));
      continue;
    }

    if (ref && head == null) seenRef.set(lower(ref), row);
    if (first) seenAddr.set(key, row);
    out.push(result(row, 'create', {
      label, asks,
      data: {
        reference: ref || null, barcode: code || null, group: head, stop: null,
        recipient_name: name, recipient_address: address, recipient_area: area || null, recipient_emirate: clean(raw.recipient_emirate) || null,
        recipient_phone: phone, recipient_phone_alt: phoneAlt || null,
        client_id: merchant?.id || null, client_name: merchant ? labelOf(merchant) : null,
        pickup_warehouse_id: place?.id || null, pickup_name: place?.name || null,
        zone_id: zone?.id || null, zone_name: zone?.name || null, lat: hasPin ? la : null, lng: hasPin ? ln : null,
        fee: fee == null ? null : round2(fee), fee_source: feeSource, fee_from_file: nums.delivery_fee != null,
        order_type, payment_method, category, cod_amount: nums.cod_amount ?? 0, weight_kg: nums.weight_kg,
        ...(cash ? { fee_payer: cash.fee_payer, goods: cash.goods, collect: cash.collect } : {}),
      },
    }));
  }
  if (groupOf.size) await finishGroups(ctx, out, groupOf, priceLater, zones);
  return out;
}

/**
 * Grouped orders, once every row is checked: a package of an order already uploaded is skipped with it;
 * the stops (name and address) are numbered and held to the plan (multi stop, stops per order); each stop
 * is priced once with its packages' weight and cash, on its first package (a stop with a fee in the file
 * keeps the file's fees), the same as POST /orders prices packages sent without a fee. An ask the order's
 * first row already carries (the merchant spelled differently; no pin or outside the areas at the same
 * stop) is asked there only.
 */
async function finishGroups(ctx, out, groupOf, priceLater, zones) {
  const at = new Map(out.map((r, i) => [r.row, i]));
  const orders = new Map(); // first row → its rows, in file order
  for (const [row, head] of groupOf) orders.set(head, [...(orders.get(head) || []), row]);
  const sub = ctx.subscription || {};
  const max = sub.bypass ? Infinity : sub.features?.multi_stop ? Math.max(1, parseInt(sub.features.max_stops_per_order, 10) || 1) : 1;
  for (const [head, list] of orders) {
    const h = out[at.get(head)];
    if (h?.action === 'skip') {
      for (const row of list) {
        const r = out[at.get(row)];
        if (row !== head && r.action === 'create') out[at.get(row)] = result(row, 'skip', { code: h.code, message: h.message, params: h.params, label: r.label });
      }
      continue;
    }
    const stops = new Map();
    for (const row of list) {
      const r = out[at.get(row)];
      if (r.action !== 'create') continue;
      const k = stopKey(r.data.recipient_name, r.data.recipient_address);
      stops.set(k, [...(stops.get(k) || []), r]);
    }
    let n = 0;
    for (const members of stops.values()) {
      n += 1;
      if (n > max) {
        const code = sub.features?.multi_stop ? 'TOO_MANY_STOPS' : 'MULTI_STOP_PLAN';
        for (const r of members) out[at.get(r.row)] = fail(r.row, code, GROUP_MESSAGES[code], { params: { max, row: head }, label: r.label });
        continue;
      }
      for (const r of members) r.data.stop = n;
      // Asks the order's first row already carries
      if (h?.action === 'create') {
        const headAsks = new Set(h.asks.map(a => a.code));
        for (const r of members) {
          if (r === h) continue;
          r.asks = r.asks.filter(a => !(headAsks.has(a.code) && (a.code === 'MERCHANT_SUGGEST' || n === h.data.stop)));
        }
      }
      if (members.some(r => r.data.fee_from_file)) {
        for (const r of members) if (!r.data.fee_from_file) { r.data.fee = 0; r.data.fee_source = 'file'; }
        continue;
      }
      const [one] = members;
      const sum = (k) => members.reduce((a, r) => a + (parseFloat(r.data[k]) || 0), 0);
      const p = await priceDelivery(ctx.tenantId, { ...priceLater.get(one.row), weight_kg: sum('weight_kg') || null, cod_amount: sum('cod_amount') });
      members.forEach((r, i) => {
        r.data.fee = i === 0 ? (p.fee == null ? null : round2(p.fee)) : 0;
        r.data.fee_source = i === 0 ? p.source : 'stop';
      });
      if (p.fee == null || p.source === 'none') one.asks.push({ code: 'UNPRICED' });
      if (!one.data.zone_id && p.zone_id) {
        const z = zones.find(x => x.id === p.zone_id);
        if (z) for (const r of members) if (!r.data.zone_id) { r.data.zone_id = z.id; r.data.zone_name = z.name; }
      }
    }
  }
}

/** An open orders upload the window created through POST /orders, kept in import_runs (runId adds to the same run) */
export async function recordRun(ctx, { kind, fileName = null, total = 0, created = 0, skipped = 0, failed = 0, runId = null } = {}) {
  if (kind !== 'orders') throw new ImportError(400, 'UNKNOWN_KIND', 'Only open order uploads are recorded this way');
  await ensureImportSchema();
  const n = (v) => Math.max(0, Math.min(1000000, parseInt(v, 10) || 0));
  const [mine] = runId ? await query('SELECT id FROM import_runs WHERE id = ? AND tenant_id = ? AND kind = ?', [runId, ctx.tenantId, kind]) : [];
  if (mine) {
    await execute('UPDATE import_runs SET total = total + ?, created = created + ?, skipped = skipped + ?, failed = failed + ? WHERE id = ?',
      [n(total), n(created), n(skipped), n(failed), mine.id]);
    return mine.id;
  }
  const ins = await execute(
    'INSERT INTO import_runs (tenant_id, kind, file_name, total, created, updated, skipped, failed, created_by) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)',
    [ctx.tenantId, kind, cut(fileName, 255), n(total), n(created), n(skipped), n(failed), ctx.userId]);
  return ins.insertId;
}

const RUNNERS = { merchants: importMerchants, drivers: importDrivers, history: importHistory, balances: importBalances, orders: checkOpenOrders };

/**
 * One batch of rows of one kind. ctx: { tenantId, userId, ip, subscription }. A check (dryRun) saves
 * nothing; an import logs itself in import_runs (runId continues the same file's run).
 */
export async function runImport(ctx, kind, { rows, options = {}, dryRun = true, fileName = null, runId = null }) {
  if (!KINDS.includes(kind)) throw new ImportError(404, 'UNKNOWN_KIND', 'Unknown import');
  if (!Array.isArray(rows) || !rows.length) throw new ImportError(400, 'NO_ROWS', 'No rows to import');
  const max = dryRun ? MAX_CHECK_ROWS : MAX_ROWS;
  if (rows.length > max) throw new ImportError(400, 'TOO_MANY_ROWS', `At most ${max} rows at a time`);
  await ensureImportSchema();
  const clean_rows = rows.map((r, i) => ({ ...(r && typeof r === 'object' ? r : {}), _row: Number.isInteger(r?._row) ? r._row : i + 2 }));
  const results = await RUNNERS[kind](ctx, clean_rows, options || {}, !!dryRun);
  const summary = { create: 0, update: 0, skip: 0, error: 0 };
  for (const r of results) summary[r.action] += 1;
  if (kind === 'orders') {
    summary.ask = results.filter(r => r.action === 'create' && r.asks?.length).length;
    // What the plan still allows this month (the window says so before creating more than that)
    if (ctx.subscription && !ctx.subscription.bypass) {
      const max = ctx.subscription.limits?.max_orders_per_month || 1000;
      summary.plan_left = Math.max(0, max - ((await getUsageStats(ctx.tenantId)).orders_this_month || 0));
    }
  }
  let run = null;
  if (!dryRun) {
    const [mine] = runId ? await query('SELECT id FROM import_runs WHERE id = ? AND tenant_id = ? AND kind = ?', [runId, ctx.tenantId, kind]) : [];
    if (mine) {
      await execute('UPDATE import_runs SET total = total + ?, created = created + ?, updated = updated + ?, skipped = skipped + ?, failed = failed + ? WHERE id = ?',
        [results.length, summary.create, summary.update, summary.skip, summary.error, mine.id]);
      run = mine.id;
    } else {
      const ins = await execute(
        'INSERT INTO import_runs (tenant_id, kind, file_name, total, created, updated, skipped, failed, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [ctx.tenantId, kind, cut(fileName, 255), results.length, summary.create, summary.update, summary.skip, summary.error, ctx.userId]);
      run = ins.insertId;
    }
  }
  return { results, summary, run_id: run };
}

/**
 * For the Orders tab: names, phones, emails or ids of merchants, drivers and zones → records, references
 * already used, and the company's pickup places (warehouses its own orders leave from: active, with a pin),
 * which the page matches a row's pickup place to by name or code, any case
 */
export async function resolve(tenantId, { merchants = [], drivers = [], zones = [], references = [] } = {}) {
  const list = (v) => [...new Set((Array.isArray(v) ? v : []).map(clean).filter(Boolean))].slice(0, 5000);
  const out = { merchants: {}, drivers: {}, zones: {}, references: {}, warehouses: [] };
  if (list(merchants).length) {
    const dir = await merchantDirectory(tenantId);
    for (const k of list(merchants)) { const f = dir.find(k); out.merchants[k] = f.record ? { id: f.record.id, name: labelOf(f.record) } : { error: f.error }; }
  }
  if (list(drivers).length) {
    const dir = await driverDirectory(tenantId);
    for (const k of list(drivers)) { const f = dir.find(k); out.drivers[k] = f.record ? { id: f.record.id, name: f.record.full_name } : { error: f.error }; }
  }
  if (list(zones).length) {
    const dir = await zoneDirectory(tenantId);
    for (const k of list(zones)) { const f = dir.find(k); out.zones[k] = f.record ? { id: f.record.id, name: f.record.name } : { error: f.error }; }
  }
  const refs = list(references).map(r => r.slice(0, 100));
  if (refs.length && await ensureOrderSourceColumns()) {
    for (const o of await query('SELECT reference_id, order_number FROM orders WHERE tenant_id = ? AND reference_id IN (?)', [tenantId, refs])) out.references[o.reference_id] = o.order_number;
  }
  out.warehouses = (await pickupPlaces(tenantId)).places.map(p => ({ id: p.id, name: p.name, code: p.code || null }));
  return out;
}

export async function listRuns(tenantId, limit = 20) {
  await ensureImportSchema();
  return query(
    `SELECT r.id, r.kind, r.file_name, r.total, r.created, r.updated, r.skipped, r.failed, r.created_at, u.full_name AS created_by_name
     FROM import_runs r LEFT JOIN users u ON u.id = r.created_by
     WHERE r.tenant_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT ${Math.min(100, Math.max(1, parseInt(limit, 10) || 20))}`,
    [tenantId]
  );
}
