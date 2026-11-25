import express from 'express';
import { query, execute } from '../lib/database.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { merchantBalances, payMerchant, listPayouts, PayoutError, payoutPreview, payoutDocument, payoutsSummary, voidPayout, payoutRange, payoutRangeTotals, merchantDays, payByDay } from '../lib/merchant-payouts.js';
import { buildPayoutPdf } from '../lib/merchant-payout-pdf.js';
import { dispatchCodSettled } from '../lib/webhook-dispatcher.js';
import { postCodSettled, postCodUnsettled } from '../lib/order-lifecycle.js';
import { ensureCodSettlementsTable, settleDriverCod, CodSettleError, lostBlocked, caseCreditPaidError } from '../lib/cod-settlement.js';
import { codCashSql } from '../lib/cod-cash.js';
import { sendersOwed, payBackSender, SenderPaybackError } from '../lib/sender-paybacks.js';
import { driversCash, collectPreview, collectCash } from '../lib/driver-cash.js';
import { HELD_SQL } from '../lib/cash-limit.js';
import { cityFilter } from '../lib/order-city.js';
import { setMoveHub } from '../lib/cash-box.js';
import { balancesWithControls, payOrAsk, confirmRequest, cancelRequest, holdMerchant, releaseHold, controlsForMerchant, controlsOf, secondAdminRule } from '../lib/payout-controls.js';
import { disposition, fileStem } from '../lib/download-name.js';

const router = express.Router();
router.use(authMiddleware);

/* ── Ensure cod_settlements table (lib/cod-settlement.js) ─── */
const ensureCODTable = () => ensureCodSettlementsTable();

/* ── Ensure cod_collected column exists on orders ─────────── */
async function ensureCodCollectedColumn() {
  try {
    const cols = await query("SHOW COLUMNS FROM orders LIKE 'cod_collected'");
    if (!cols.length) {
      await execute("ALTER TABLE orders ADD COLUMN cod_collected TINYINT NOT NULL DEFAULT 0 AFTER cod_amount");
    }
    // (A "legacy fix" here set cod_collected = 1 on every delivered COD order of every company on
    // each request, which erased a driver's "cash not collected". Uncollected cash is marked by hand
    // in Wallet › COD Uncollected.)
  } catch (e) { /* ignore if column already exists */ }
}

/* ══ Merchant payouts: COD received for a merchant, less the delivery fees it settles (lib/merchant-payouts.js).
   The schema is set up once the server listens (index.js), and again on first use if that failed. ══ */

/* ── GET /api/cod/merchants — what each merchant is owed ──── */
// The city filter on Cashflow lists (Nov 16 2026, lib/order-city.js): a driver or merchant is listed when an order in that city
// is part of the cash they hold or are owed. Their amounts stay whole, since Collect cash and Pay take all of it.
// Answers the ids to keep, or null when no city is asked for.
async function idsInCity(req, col, whereSql) {
  const cf = cityFilter(req.query?.city, 'o');
  if (!cf.sql) return null;
  const rows = await query(`SELECT DISTINCT ${col} AS id FROM orders o WHERE o.tenant_id = ? AND ${whereSql}${cf.sql}`, [req.tenantId, ...cf.params]);
  return new Set(rows.map(r => Number(r.id)));
}
const OWED_TO_MERCHANT = "o.client_id IS NOT NULL AND o.status = 'delivered' AND o.payment_method = 'cod' AND o.cod_amount > 0 AND o.merchant_payout_id IS NULL";

// ?from=&to= (owner, Nov 22 2026: "add date filter range here next to emirates"): the same for days, the company's days: a
// shipper is listed when an order delivered in those days is part of the cash they are owed; amounts stay whole, as with the city
async function idsInDays(req, days, whereSql) {
  if (!days) return null;
  const w = [days.start != null ? 'UNIX_TIMESTAMP(o.delivered_at) >= ?' : '', days.end != null ? 'UNIX_TIMESTAMP(o.delivered_at) < ?' : ''].filter(Boolean);
  const rows = await query(`SELECT DISTINCT o.client_id AS id FROM orders o WHERE o.tenant_id = ? AND ${whereSql} AND ${w.join(' AND ')}`,
    [req.tenantId, ...(days.start != null ? [days.start] : []), ...(days.end != null ? [days.end] : [])]);
  return new Set(rows.map(r => Number(r.id)));
}

router.get('/merchants', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const days = await payoutRange(req.tenantId, { from: req.query.from, to: req.query.to });
    if (days?.error) return res.status(400).json({ success: false, code: 'BAD_DAYS', message: days.error });
    const { rows } = await balancesWithControls(req.tenantId); // with each one's hold and waiting payout (release 2.1d)
    const keep = await idsInCity(req, 'o.client_id', OWED_TO_MERCHANT);
    const inDays = await idsInDays(req, days, OWED_TO_MERCHANT);
    const data = rows.filter(r => (!keep || keep.has(Number(r.client_id))) && (!inDays || inDays.has(Number(r.client_id))));
    res.json({ success: true, data, ...(days ? { days: { from: days.from, to: days.to } } : {}) });
  } catch (err) {
    console.error('GET /cod/merchants error:', err);
    res.status(500).json({ success: false, message: 'Failed to load merchant balances' });
  }
});

/* ── GET /api/cod/merchants/days — pay shippers by day (Athar, Nov 24 2026; lib/merchant-payouts.js merchantDays): one row per
   shipper and day with open money, newest day first, each with its hold and waiting payout. ?from=&to= keep those days (the
   company's), ?city= the shippers owed cash from an order there, ?client_id= one shipper. by_day: the company's setting ── */
router.get('/merchants/days', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const days = await payoutRange(req.tenantId, { from: req.query.from, to: req.query.to });
    if (days?.error) return res.status(400).json({ success: false, code: 'BAD_DAYS', message: days.error });
    const clientId = /^\d+$/.test(String(req.query.client_id || '')) ? parseInt(req.query.client_id, 10) : null;
    const [{ tz, rows }, c, rule, byDay] = await Promise.all([merchantDays(req.tenantId, { clientId }), controlsOf(req.tenantId), secondAdminRule(req.tenantId), payByDay(req.tenantId)]);
    const keep = await idsInCity(req, 'o.client_id', OWED_TO_MERCHANT);
    const data = rows
      .filter(r => (!keep || keep.has(Number(r.client_id))) && (!days?.from || r.day >= days.from) && (!days?.to || r.day <= days.to))
      .map(r => ({ ...r, hold: c.hold.get(r.client_id) || null, waiting: c.wait.get(r.client_id) || null }));
    res.json({ success: true, data, by_day: byDay, tz, second_admin: rule, ...(days ? { days: { from: days.from, to: days.to } } : {}) });
  } catch (err) {
    console.error('GET /cod/merchants/days error:', err);
    res.status(500).json({ success: false, message: 'Failed to load shipper days' });
  }
});

/* ── GET /api/cod/merchant-payouts — payout history ───────── */
router.get('/merchant-payouts', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const clientId = req.query.client_id ? parseInt(req.query.client_id, 10) : null;
    // ?from=&to= (YYYY-MM-DD, the company's days): the payouts made in those days and their totals (owner, Nov 22 2026)
    const days = await payoutRange(req.tenantId, { from: req.query.from, to: req.query.to });
    if (days?.error) return res.status(400).json({ success: false, code: 'BAD_DAYS', message: days.error });
    const data = await listPayouts(req.tenantId, { clientId, limit: req.query.limit, days });
    if (!days) return res.json({ success: true, data });
    res.json({ success: true, data, days: await payoutRangeTotals(req.tenantId, days, { clientId }) });
  } catch (err) {
    console.error('GET /cod/merchant-payouts error:', err);
    res.status(500).json({ success: false, message: 'Failed to load payouts' });
  }
});

/* ── POST /api/cod/merchants/:clientId/payout — pay a merchant (admin: money leaves the company) ── */
router.post('/merchants/:clientId/payout', requireRole('admin'), async (req, res) => {
  try {
    const clientId = parseInt(req.params.clientId, 10);
    if (!Number.isInteger(clientId)) return res.status(400).json({ success: false, message: 'Invalid merchant' });
    const { method, reference, notes, amount, day, expect } = req.body || {};
    // On hold: refused; above the second admin amount (D18, release 2.1d): it waits for another admin; else it is paid
    // (cash out of the hub that paid, release 2.1c, D93). amount below the balance: a part payment (Nov 22 2026)
    // day (pay shippers by day, Nov 24 2026): that day's money only
    const r = await payOrAsk({ tenantId: req.tenantId, clientId, method, reference, notes, warehouseId: req.body?.warehouse_id, userId: req.user?.id || null, amount, day, expect });
    if (r.waiting) {
      await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'merchant.payout_asked', entityType: 'merchant_payout_request', entityId: r.waiting.id,
        newValue: { client_id: clientId, amount: r.waiting.amount, above: r.waiting.above, ...(r.waiting.part ? { part: true } : {}), ...(r.waiting.day ? { day: r.waiting.day } : {}) } });
      return res.status(202).json({ success: true, waiting: true, message: 'Waits for a second admin', data: r.waiting });
    }
    const payout = r.payout;
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'merchant.payout', entityType: 'merchant_payout', entityId: payout.id,
      newValue: { client_id: clientId, cod_total: payout.cod_total, fees_applied: payout.fees_applied, amount: payout.amount, orders: payout.orders,
        ...(payout.part ? { part: true, balance_before: payout.balance_before } : {}), ...(payout.day ? { day: payout.day, from: payout.from } : {}),
        ...(r.single_admin ? { single_admin: true } : {}) } });
    res.json({ success: true, message: `Paid ${payout.amount.toFixed(2)}`, data: payout });
  } catch (err) {
    if (err instanceof PayoutError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.extra ? { data: err.extra } : {}) });
    console.error('POST /cod/merchants/:id/payout error:', err);
    res.status(500).json({ success: false, message: 'Payout failed' });
  }
});

/* ── Merchant payouts screen and statement sheet (release 1.6b, Figma Cashflow C4 and C5, COURIER-CLIENT-GAP C9) ── */
const payoutFailed = (res, err, what) => {
  if (err instanceof PayoutError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.extra ? { data: err.extra } : {}) });
  console.error(`[COD] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
// The company's zone when Intl knows it, else UTC (never another country's, release 1.8f-f M9)
const companyTz = (tz) => {
  if (!tz) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; }
};
/** The day a statement is for, on the company's calendar (a payout: the day it was made; a draft: today) */
const payoutDay = (tz, at) => {
  const ms = at ? Date.parse(String(at).replace(' ', 'T') + (/[zZ+]/.test(String(at)) ? '' : 'Z')) : Date.now();
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(Number.isFinite(ms) ? ms : Date.now()); }
  catch { return new Date().toISOString().slice(0, 10); }
};
async function sendPayoutPdf(req, res, document, fallback) {
  const [t] = await query('SELECT name, phone, currency, timezone FROM tenants WHERE id = ?', [req.tenantId]);
  const labels = req.body && typeof req.body.labels === 'object' ? req.body.labels : {};
  // The company's currency or none, its checked zone or UTC (release 1.8f-f, M9)
  const tz = companyTz(t?.timezone);
  const pdf = await buildPayoutPdf({ document, company: { name: t?.name || '', phone: t?.phone || '', currency: t?.currency || '', timezone: tz },
    labels, lang: String(req.body?.lang || 'en').slice(0, 8) });
  // The file carries the shipper's name and the statement's day (owner, Nov 21 2026), in Arabic too (lib/download-name.js)
  const who = document.client?.company_name || document.client?.name || '';
  // A day's statement or payout (pay shippers by day, Nov 24 2026) carries that day
  const forDay = document.payout?.day || document.day?.day || null;
  const stem = fileStem([who, forDay || payoutDay(tz, document.payout?.at || document.payout?.created_at), document.payout ? document.payout.number : null]);
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', disposition(stem, 'pdf', fallback));
  res.set('Cache-Control', 'no-store');
  return res.send(pdf);
}

// GET /api/cod/merchants/summary — owed to merchants, ready to pay, still with drivers, paid in 30 days, payout days
router.get('/merchants/summary', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const [s, { controls: c }] = await Promise.all([payoutsSummary(req.tenantId), balancesWithControls(req.tenantId)]);
    // Ready to pay leaves the merchants on hold out (release 2.1d); owed stays all of it
    return res.json({ success: true, data: { ...s, ready: c.ready.amount, ready_merchants: c.ready.merchants, on_hold: c.on_hold, waiting: c.waiting, second_admin: c.second_admin } });
  } catch (err) { return payoutFailed(res, err, 'merchants summary'); }
});

/* ── Payout controls (release 2.1d, Figma C4 and C5, F9, D18): hold a merchant's payouts, a second admin confirms ── */
// POST /api/cod/merchants/:clientId/hold { reason } · POST /api/cod/merchants/:clientId/release
router.post('/merchants/:clientId/hold', requireRole('admin'), async (req, res) => {
  try {
    const clientId = parseInt(req.params.clientId, 10);
    const h = await holdMerchant({ tenantId: req.tenantId, clientId, reason: req.body?.reason, userId: req.user?.id || null });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'merchant.payout_hold', entityType: 'client', entityId: clientId, newValue: { reason: h.reason } });
    return res.status(201).json({ success: true, data: h });
  } catch (err) { return payoutFailed(res, err, 'hold'); }
});
router.post('/merchants/:clientId/release', requireRole('admin'), async (req, res) => {
  try {
    const clientId = parseInt(req.params.clientId, 10);
    const h = await releaseHold({ tenantId: req.tenantId, clientId, userId: req.user?.id || null });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'merchant.payout_release', entityType: 'client', entityId: clientId, oldValue: { reason: h.reason } });
    return res.json({ success: true, data: h });
  } catch (err) { return payoutFailed(res, err, 'release'); }
});
// POST /api/cod/payout-requests/:id/confirm (another admin: the payout is made) · /cancel
router.post('/payout-requests/:id/confirm', requireRole('admin'), async (req, res) => {
  try {
    const r = await confirmRequest({ tenantId: req.tenantId, requestId: parseInt(req.params.id, 10) || 0, userId: req.user?.id || null });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'merchant.payout', entityType: 'merchant_payout', entityId: r.payout.id,
      newValue: { client_id: r.payout.client_id, amount: r.payout.amount, confirmed_request: r.request.id, asked_by: r.request.requested_by } });
    return res.json({ success: true, data: r.payout });
  } catch (err) { return payoutFailed(res, err, 'confirm payout'); }
});
router.post('/payout-requests/:id/cancel', requireRole('admin'), async (req, res) => {
  try {
    const r = await cancelRequest({ tenantId: req.tenantId, requestId: parseInt(req.params.id, 10) || 0, userId: req.user?.id || null });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'merchant.payout_request_cancelled', entityType: 'merchant_payout_request', entityId: r.id });
    return res.json({ success: true, data: r });
  } catch (err) { return payoutFailed(res, err, 'cancel payout'); }
});

// GET /api/cod/merchants/:clientId/preview — the next payout line by line, as Pay would make it now (nothing saved)
router.get('/merchants/:clientId/preview', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const clientId = parseInt(req.params.clientId, 10);
    if (!Number.isInteger(clientId)) return res.status(400).json({ success: false, message: 'Invalid merchant' });
    // ?day=YYYY-MM-DD (pay shippers by day, Nov 24 2026): that day's sheet
    const [preview, controls] = await Promise.all([payoutPreview(req.tenantId, clientId, { day: req.query.day || null }), controlsForMerchant(req.tenantId, clientId)]);
    return res.json({ success: true, data: { ...preview, controls } });
  } catch (err) { return payoutFailed(res, err, 'payout preview'); }
});

// POST /api/cod/merchants/:clientId/preview/pdf { labels, lang } — its PDF, marked not paid yet
router.post('/merchants/:clientId/preview/pdf', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const clientId = parseInt(req.params.clientId, 10);
    if (!Number.isInteger(clientId)) return res.status(400).json({ success: false, message: 'Invalid merchant' });
    const day = req.body?.day || null; // that day's statement (pay shippers by day, Nov 24 2026)
    return await sendPayoutPdf(req, res, await payoutPreview(req.tenantId, clientId, { day }), `payout-draft-${clientId}${day ? `-${String(day).slice(0, 10)}` : ''}`);
  } catch (err) { return payoutFailed(res, err, 'payout preview pdf'); }
});

// GET /api/cod/merchant-payouts/:id — a payout made, line by line
router.get('/merchant-payouts/:id', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Invalid payout' });
    return res.json({ success: true, data: await payoutDocument(req.tenantId, id) });
  } catch (err) { return payoutFailed(res, err, 'payout'); }
});

// POST /api/cod/merchant-payouts/:id/undo { reason, paid_amount } — undo a payout (admins; owner, Nov 22 2026: MPAY-7 recorded
// AED 3,025 when 50 was paid). paid_amount: "only part was paid", recorded in its place at the same time, method and hub
router.post('/merchant-payouts/:id/undo', requireRole('admin'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Invalid payout' });
    const r = await voidPayout({ tenantId: req.tenantId, payoutId: id, userId: req.user?.id || null, reason: req.body?.reason, partAmount: req.body?.paid_amount });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'merchant.payout_undone', entityType: 'merchant_payout', entityId: id,
      oldValue: { client_id: r.client_id, amount: r.amount, method: r.method },
      newValue: { reason: String(req.body?.reason || '').trim().slice(0, 300), reopened: r.reopened, ...(r.replacement ? { replaced_by: r.replacement.id, paid: r.replacement.amount } : {}) } });
    if (r.replacement) {
      await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'merchant.payout', entityType: 'merchant_payout', entityId: r.replacement.id,
        newValue: { client_id: r.client_id, amount: r.replacement.amount, part: true, replaces: id } });
    }
    return res.json({ success: true, data: r });
  } catch (err) { return payoutFailed(res, err, 'undo payout'); }
});

// POST /api/cod/merchant-payouts/:id/pdf { labels, lang } — its payout statement PDF (C9)
router.post('/merchant-payouts/:id/pdf', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Invalid payout' });
    const document = await payoutDocument(req.tenantId, id);
    return await sendPayoutPdf(req, res, document, document.payout.number);
  } catch (err) { return payoutFailed(res, err, 'payout pdf'); }
});

/* ══ Senders who aren't merchants (release 2.1s-b, D88, D89; Figma S3): the cash collected for them, paid back ══ */
const paybackFailed = (res, err, what) => {
  if (err instanceof SenderPaybackError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[COD] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};

// GET /api/cod/senders — what is owed to senders now, order by order, and the totals
router.get('/senders', requireRole('admin', 'dispatcher'), async (req, res) => {
  try { return res.json({ success: true, data: await sendersOwed(req.tenantId) }); }
  catch (err) { return paybackFailed(res, err, 'senders owed'); }
});

// POST /api/cod/senders/payback { order_ids, method: cash | bank_transfer, reference, notes } — pay a sender back (admins: money leaves)
router.post('/senders/payback', requireRole('admin'), async (req, res) => {
  try {
    const { order_ids, method, reference, notes } = req.body || {};
    const payback = await payBackSender({ tenantId: req.tenantId, orderIds: order_ids, method, reference, notes, userId: req.user?.id || null });
    if (method === 'cash') payback.hub_id = await setMoveHub(req.tenantId, 'sender_paybacks', payback.id, req.body?.warehouse_id); // release 2.1c, D93
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'sender.payback', entityType: 'sender_payback', entityId: payback.id,
      newValue: { sender: payback.sender, amount: payback.amount, method: payback.method, orders: payback.orders.map(o => o.order_number) } });
    return res.json({ success: true, message: `Paid back ${payback.amount.toFixed(2)}`, data: payback });
  } catch (err) { return paybackFailed(res, err, 'sender payback'); }
});

/* ══ Cashflow › Driver cash (release 2.1b, Figma C2, F5, F6, D16, D21): who holds cash, Collect cash ══ */
const collectFailed = (res, err, what) => {
  // extra: CASE_CREDIT_PAID { orders } (release 1.8f-f, R23)
  if (err instanceof CodSettleError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.extra || {}) });
  console.error(`[COD] ${what}:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};

// GET /api/cod/drivers-cash — every driver holding cash, the limit and the numbers on top
router.get('/drivers-cash', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const data = await driversCash(req.tenantId);
    // ?city=: the drivers holding cash from an order there, each with all of their cash; the totals follow the list
    const keep = await idsInCity(req, 'o.driver_id', `o.driver_id IS NOT NULL AND ${HELD_SQL('o')}`);
    if (keep) {
      const rows = data.rows.filter(r => keep.has(Number(r.driver_id)));
      data.rows = rows;
      data.summary = { ...data.summary, with_drivers: Math.round(rows.reduce((s, r) => s + r.held, 0) * 100) / 100, drivers: rows.length,
        over_limit: rows.filter(r => r.over).length,
        oldest_days: rows.reduce((m, r) => (r.oldest_days != null && (m == null || r.oldest_days > m) ? r.oldest_days : m), null) };
      data.city = true;
    }
    return res.json({ success: true, data });
  }
  catch (err) { return collectFailed(res, err, 'drivers cash'); }
});

// GET /api/cod/drivers/:id/collect — one driver's cash, order by order, with each short at the door
router.get('/drivers/:id/collect', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Invalid driver' });
    return res.json({ success: true, data: await collectPreview(req.tenantId, id) });
  } catch (err) { return collectFailed(res, err, 'collect preview'); }
});

// POST /api/cod/drivers/:id/collect { order_ids?, counted, charge_shorts: [order ids], charge_handover, warehouse_id, settle_pay } — Collect cash
// settle_pay: false leaves the driver's pay open even when the company settles it at the hand in (driver_pay_cycle)
router.post('/drivers/:id/collect', requireRole('admin', 'dispatcher'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Invalid driver' });
    const b = req.body || {};
    const receipt = await collectCash({ tenantId: req.tenantId, driverId: id, orderIds: b.order_ids, counted: b.counted, chargeShorts: b.charge_shorts,
      chargeHandover: b.charge_handover !== false, warehouseId: parseInt(b.warehouse_id, 10) || null, userId: req.user?.id || null,
      paidBy: b.paid_by && typeof b.paid_by === 'object' ? b.paid_by : null, settlePay: b.settle_pay === false ? false : null });
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'driver.cash_collected', entityType: 'cod_settlement', entityId: receipt.settlement_id,
      newValue: { driver_id: id, counted: receipt.counted, taken: receipt.taken_total, orders: receipt.orders.length, charged: receipt.charged,
        ...(receipt.pay_now ? { pay_now: receipt.pay_now, closing: receipt.closing?.number || null } : {}) } });
    return res.json({ success: true, data: receipt });
  } catch (err) { return collectFailed(res, err, 'collect cash'); }
});

/* ── GET /api/cod — list COD orders ──────────────────────── */
router.get('/', async (req, res) => {
  try {
    await ensureCodCollectedColumn();
    const { status, driver_id, page = 1, limit = 50 } = req.query;
    let where = 'o.tenant_id = ? AND o.payment_method = \'cod\'';
    const params = [req.tenantId];

    if (status === 'pending') {
      where += ' AND (o.cod_collected = 0 OR o.cod_collected IS NULL)';
    } else if (status === 'collected') {
      where += ' AND o.cod_collected = 1';
    } else if (status === 'settled') {
      where += ' AND o.cod_collected = 2';
    }

    if (driver_id) {
      where += ' AND o.driver_id = ?';
      params.push(driver_id);
    }

    const pg = parseInt(page, 10) || 1;
    const lim = parseInt(limit, 10) || 50;
    const offset = (pg - 1) * lim;
    const rows = await query(
      `SELECT o.id, o.order_number, o.tracking_token, o.cod_amount, o.cod_collected,
              ${codCashSql('o')} AS cod_cash,
              o.status, o.recipient_name, o.recipient_phone, o.recipient_emirate,
              o.created_at, o.delivered_at,
              d.full_name AS driver_name, d.phone AS driver_phone
       FROM orders o
       LEFT JOIN drivers d ON o.driver_id = d.id
       WHERE ${where}
       ORDER BY o.created_at DESC
       LIMIT ${lim} OFFSET ${offset}`,
      params
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('GET /cod error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch COD orders' });
  }
});

/* ── GET /api/cod/summary — COD overview per driver ───────── */
router.get('/summary', async (req, res) => {
  try {
    await ensureCodCollectedColumn();
    const rows = await query(
      `SELECT
         d.id AS driver_id,
         d.full_name AS driver_name,
         d.phone AS driver_phone,
         COUNT(o.id) AS total_orders,
         SUM(CASE WHEN o.status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
         COALESCE(SUM(o.cod_amount), 0) AS total_cod,
         COALESCE(SUM(CASE WHEN o.status = 'delivered' AND o.cod_collected < 2 THEN ${codCashSql('o')} ELSE 0 END), 0) AS collected,
         COALESCE(SUM(CASE WHEN o.status NOT IN ('delivered','failed','returned','cancelled') THEN o.cod_amount ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN o.cod_collected >= 2 THEN ${codCashSql('o')} ELSE 0 END), 0) AS settled
       FROM orders o
       INNER JOIN drivers d ON o.driver_id = d.id
       WHERE o.tenant_id = ? AND o.payment_method = 'cod'
       GROUP BY d.id
       ORDER BY pending DESC`,
      [req.tenantId]
    );
    res.json({ success: true, drivers: rows });
  } catch (err) {
    console.error('GET /cod/summary error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch COD summary' });
  }
});

/* ── GET /api/cod/settlements — settlement history ────────── */
router.get('/settlements', async (req, res) => {
  try {
    await ensureCODTable(req.tenantId);
    const rows = await query(
      `SELECT s.*, d.full_name AS driver_name
       FROM cod_settlements s
       LEFT JOIN drivers d ON s.driver_id = d.id
       WHERE s.tenant_id = ?
       ORDER BY s.settled_at DESC
       LIMIT 100`,
      [req.tenantId]
    );
    res.json({ success: true, settlements: rows });
  } catch (err) {
    console.error('GET /cod/settlements error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch settlements' });
  }
});

/* ── POST /api/cod/settle — settle COD for a driver (lib/cod-settlement.js) ── */
router.post('/settle', async (req, res) => {
  try {
    await ensureCodCollectedColumn();
    const { driver_id, order_ids, amount, notes, warehouse_id } = req.body;
    const r = await settleDriverCod({
      tenantId: req.tenantId, driverId: driver_id, orderIds: order_ids, amount, notes, userId: req.user?.id || null,
    });
    await setMoveHub(req.tenantId, 'cod_settlements', r.settlementId, warehouse_id); // the hub that received it (release 2.1c, D93)
    res.json({
      success: true,
      message: `Settled ${r.amount.toFixed(2)} for ${r.orderIds.length} orders`,
      settlement: { driver_id, amount: r.amount, order_count: r.orderIds.length },
      // orders a case paid as lost parcels, left out of this hand in (release 1.8f-f, R23)
      left_out: r.leftOut || [],
    });
  } catch (err) {
    // named orders a case paid as lost parcels: 409 CASE_CREDIT_PAID { orders } (release 1.8f-f, R23)
    if (err instanceof CodSettleError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.extra || {}) });
    console.error('POST /cod/settle error:', err);
    res.status(500).json({ success: false, message: 'Failed to settle COD' });
  }
});

/* ── POST /api/cod/:id/settle — settle a single COD order ─── */
router.post('/:id/settle', async (req, res) => {
  try {
    await ensureCODTable(req.tenantId);
    await ensureCodCollectedColumn();
    const { settlement_method, notes } = req.body;
    const orderId = req.params.id;

    const [order] = await query(
      `SELECT id, ${codCashSql('orders')} AS cod_amount, driver_id, payment_method, cod_collected
       FROM orders WHERE id = ? AND tenant_id = ? AND payment_method = 'cod'`,
      [orderId, req.tenantId]
    );
    if (!order) {
      return res.status(404).json({ success: false, message: 'COD order not found' });
    }
    if (order.cod_collected >= 2) {
      return res.status(409).json({ success: false, message: 'Order already settled' });
    }
    // A lost parcel a case paid the merchant for: its cash stays out of every hand in (release 1.8f-f, R23, M5)
    const blocked = await lostBlocked(req.tenantId, [order.id]);
    if (blocked.length) {
      const e = caseCreditPaidError(blocked);
      return res.status(e.status).json({ success: false, code: e.code, message: e.message, ...e.extra });
    }

    // Mark as collected (1) then settled (2)
    await execute(
      'UPDATE orders SET cod_collected = 2 WHERE id = ? AND tenant_id = ?',
      [orderId, req.tenantId]
    );

    // Log settlement record
    const settlement = await execute(
      `INSERT INTO cod_settlements (tenant_id, driver_id, amount, order_ids, notes, status, settled_by)
       VALUES (?, ?, ?, ?, ?, 'completed', ?)`,
      [req.tenantId, order.driver_id || null, order.cod_amount || 0,
       JSON.stringify([parseInt(orderId)]),
       notes ? `${settlement_method || ''}: ${notes}` : (settlement_method || null),
       req.user?.id || null]
    );
    dispatchCodSettled(req.tenantId, settlement.insertId);
    await postCodSettled({ tenantId: req.tenantId, orderIds: [order.id], reference: `CODSET-${settlement.insertId}`, userId: req.user?.id || null });

    res.json({
      success: true,
      message: `Order #${orderId} COD settled`,
      order_id: parseInt(orderId),
      amount: order.cod_amount,
    });
  } catch (err) {
    console.error('POST /cod/:id/settle error:', err);
    res.status(500).json({ success: false, message: 'Failed to settle COD order' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #67 — SETTLEMENT SCHEDULE MANAGEMENT
// ═══════════════════════════════════════════════════════════════

// GET /api/cod/schedules — list settlement schedules
router.get('/schedules', async (req, res) => {
  try {
    const rows = await query(
      'SELECT * FROM settlement_schedules WHERE tenant_id = ? ORDER BY created_at DESC',
      [req.tenantId]
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch schedules' });
  }
});

// POST /api/cod/schedules — create settlement schedule
router.post('/schedules', async (req, res) => {
  try {
    const { frequency = 'weekly', payment_method = 'bank_transfer' } = req.body;
    const freqDays = { daily: 1, weekly: 7, biweekly: 14, monthly: 30 };
    const nextRun = new Date();
    nextRun.setDate(nextRun.getDate() + (freqDays[frequency] || 7));

    const result = await execute(
      `INSERT INTO settlement_schedules (tenant_id, frequency, next_run, payment_method) VALUES (?, ?, ?, ?)`,
      [req.tenantId, frequency, nextRun, payment_method]
    );
    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'settlement_schedule.create', entityType: 'settlement_schedule', entityId: result.insertId, newValue: { frequency, payment_method } });
    const [schedule] = await query('SELECT * FROM settlement_schedules WHERE id = ?', [result.insertId]);
    return res.status(201).json({ success: true, data: schedule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to create schedule' });
  }
});

// PUT /api/cod/schedules/:id
router.put('/schedules/:id', async (req, res) => {
  try {
    const { frequency, payment_method, is_active } = req.body;
    await execute(
      'UPDATE settlement_schedules SET frequency=?, payment_method=?, is_active=? WHERE id=? AND tenant_id=?',
      [frequency || 'weekly', payment_method || 'bank_transfer', is_active !== undefined ? is_active : 1, req.params.id, req.tenantId]
    );
    const [schedule] = await query('SELECT * FROM settlement_schedules WHERE id = ?', [req.params.id]);
    return res.json({ success: true, data: schedule });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update schedule' });
  }
});

// DELETE /api/cod/schedules/:id
router.delete('/schedules/:id', async (req, res) => {
  try {
    await execute('DELETE FROM settlement_schedules WHERE id=? AND tenant_id=?', [req.params.id, req.tenantId]);
    return res.json({ success: true, message: 'Schedule deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete schedule' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #68 — SETTLEMENT APPROVAL WORKFLOW
// ═══════════════════════════════════════════════════════════════

// PATCH /api/cod/settlements/:id/approve — approve/reject settlement
router.patch('/settlements/:id/approve', async (req, res) => {
  try {
    const { action, notes } = req.body; // action: 'approve' | 'reject'
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: 'Action must be approve or reject' });
    }

    const [settlement] = await query(
      'SELECT * FROM cod_settlements WHERE id = ? AND tenant_id = ?',
      [req.params.id, req.tenantId]
    );
    if (!settlement) return res.status(404).json({ success: false, message: 'Settlement not found' });

    // Sending cash back to "with the driver": only a hand-in that is still settled, isn't part of a
    // driver closing (undoing the closing does that) and hasn't gone out to a merchant
    const settledIds = (() => {
      try { const raw = settlement.order_ids; return (Array.isArray(raw) ? raw : JSON.parse(raw || '[]')).map(Number).filter(Number.isInteger); }
      catch { return []; }
    })();
    if (action === 'reject') {
      if (['rejected', 'voided'].includes(settlement.status)) {
        return res.status(409).json({ success: false, code: 'ALREADY_REJECTED', message: 'This hand-in was already sent back' });
      }
      const [closing] = await query(
        "SELECT id FROM driver_settlements WHERE tenant_id = ? AND cod_settlement_id = ? AND status = 'closed'",
        [req.tenantId, settlement.id]
      ).catch(() => []);
      if (closing) {
        return res.status(409).json({ success: false, code: 'IN_CLOSING', message: `This cash was handed in at driver closing DS-${closing.id}: undo the closing instead` });
      }
      if (settledIds.length) {
        const [paid] = await query('SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND id IN (?) AND merchant_payout_id > 0', [req.tenantId, settledIds]);
        if (Number(paid?.n)) return res.status(409).json({ success: false, code: 'PAID_OUT', message: 'Some of this cash was already paid out to a merchant' });
      }
    }

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    await execute(
      'UPDATE cod_settlements SET status = ?, notes = CONCAT(COALESCE(notes,""), ?) WHERE id = ?',
      [newStatus, notes ? `\n[${action}] ${notes}` : '', req.params.id]
    );

    // If rejected, un-settle the orders back to collected status
    if (action === 'reject' && settlement.order_ids) {
      try {
        // order_ids is a JSON column: mysql2 already returns it parsed. JSON.parse([12]) gave the
        // number 12 (no .length), so a rejected settlement never reopened its orders.
        const orderIds = settledIds;
        if (orderIds.length) {
          await execute(
            `UPDATE orders SET cod_collected = 1 WHERE tenant_id = ? AND cod_collected = 2 AND id IN (${orderIds.map(() => '?').join(',')})`,
            [req.tenantId, ...orderIds]
          );
        }
      } catch (e) { /* ignore parse error */ }
      await postCodUnsettled({ tenantId: req.tenantId, reference: `CODSET-${settlement.id}`, userId: req.user?.id || null });
    }

    await logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: `settlement.${action}`, entityType: 'cod_settlement', entityId: parseInt(req.params.id), newValue: { status: newStatus, amount: settlement.amount } });

    return res.json({ success: true, message: `Settlement ${newStatus}`, data: { id: settlement.id, status: newStatus } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update settlement' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #81 — SETTLEMENT EXPORT (CSV / JSON summary)
// ═══════════════════════════════════════════════════════════════

// GET /api/cod/settlements/export — export settlement history
router.get('/settlements/export', async (req, res) => {
  try {
    const { format = 'csv', from_date, to_date } = req.query;

    let dateFilter = '';
    const params = [req.tenantId];
    if (from_date && to_date) {
      dateFilter = ' AND DATE(s.settled_at) BETWEEN ? AND ?';
      params.push(from_date, to_date);
    }

    const rows = await query(
      `SELECT s.id, s.amount, s.settled_at, s.notes, s.status,
              d.full_name as driver_name, d.phone as driver_phone,
              s.order_ids
       FROM cod_settlements s
       LEFT JOIN drivers d ON s.driver_id = d.id
       WHERE s.tenant_id = ?${dateFilter}
       ORDER BY s.settled_at DESC`,
      params
    );

    if (format === 'csv') {
      const header = 'ID,Driver,Phone,Amount,Status,Date,Orders,Notes\n';
      const csvRows = rows.map(r =>
        `${r.id},"${r.driver_name || ''}","${r.driver_phone || ''}",${r.amount},${r.status || 'completed'},"${r.settled_at}","${r.order_ids || ''}","${(r.notes || '').replace(/"/g, '""')}"`
      ).join('\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="settlements.csv"');
      return res.send(header + csvRows);
    }

    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to export settlements' });
  }
});

// ═══════════════════════════════════════════════════════════════
// #109 — LATE SETTLEMENT PENALTY CHECK
// ═══════════════════════════════════════════════════════════════

// POST /api/cod/check-late-penalties — check and apply late fees
router.post('/check-late-penalties', async (req, res) => {
  try {
    // Get late fee config from settings
    const [lateFeeConfig] = await query(
      "SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'late_settlement_fee_pct'",
      [req.tenantId]
    );
    const lateFeeRate = lateFeeConfig ? parseFloat(lateFeeConfig.value) || 0 : 0;
    if (lateFeeRate <= 0) {
      return res.json({ success: true, message: 'Late fee not configured', penalties_applied: 0 });
    }

    // Get overdue COD orders (delivered > 3 days ago, still not settled)
    const overdueOrders = await query(
      `SELECT id, cod_amount, delivered_at FROM orders
       WHERE tenant_id = ? AND payment_method = 'cod' AND status = 'delivered'
       AND cod_collected < 2 AND delivered_at < DATE_SUB(NOW(), INTERVAL 3 DAY)`,
      [req.tenantId]
    );

    let penaltiesApplied = 0;
    for (const order of overdueOrders) {
      const daysLate = Math.floor((Date.now() - new Date(order.delivered_at).getTime()) / (1000 * 60 * 60 * 24)) - 3;
      if (daysLate > 0) {
        const penalty = Math.round(parseFloat(order.cod_amount) * (lateFeeRate / 100) * daysLate * 100) / 100;
        // Log the penalty (don't deduct automatically, just flag)
        await logAudit({ tenantId: req.tenantId, action: 'settlement.late_penalty', entityType: 'order', entityId: order.id,
          newValue: { days_late: daysLate, penalty_amount: penalty, rate: lateFeeRate } });
        penaltiesApplied++;
      }
    }

    return res.json({ success: true, message: `Checked ${overdueOrders.length} overdue orders`, penalties_applied: penaltiesApplied });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to check late penalties' });
  }
});

export default router;
