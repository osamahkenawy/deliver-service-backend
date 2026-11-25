/**
 * Driver closings (lib/driver-settlements.js): every driver's open balance, a closing's preview,
 * closing and undoing, past closings with their statement (CSV, PDF), and the expenses and
 * adjustments staff record for a driver. Mounted for admin and dispatcher; closing and undoing are
 * admin only.
 * Release 2.1f-a (Cashflow › Driver pay C7, DRIVERPAY.md D108 to D117): the week (GET /week, GET /week/:driverId,
 * POST /week/:driverId/close from the pay day on), earnings from before closings marked paid outside the system;
 * advances, deductions and credits are admins' now (D115).
 * Release 2.1f-b (D113, D114): expense claims with a receipt photo (staff add them, an admin approves or rejects; an
 * admin's own entry is approved as made), and advances with a repay plan and the hub whose cash they leave.
 */
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import {
  overview, preview, closeDriver, voidClosing, getClosing, listClosings, closingCsv,
  addExpense, voidExpense, listExpenses, addAdjustment, voidAdjustment, listAdjustments, SettlementError,
  decideExpense, pendingClaims,
} from '../lib/driver-settlements.js';
import { buildClosingPdf } from '../lib/driver-settlement-pdf.js';
import { setMoveHub } from '../lib/cash-box.js';
import { weekView, weekDriver, closeWeek, dismissEarlier } from '../lib/driver-pay.js';
import { driverAccount, driverAccountCsv, driverAccountStem, DriverAccountError } from '../lib/driver-account.js';
import { disposition } from '../lib/download-name.js';
import { buildDriverAccountPdf } from '../lib/driver-account-pdf.js';

const router = express.Router();
router.use(authMiddleware);
const adminOnly = requireRole('admin');
const isAdmin = (u) => ['admin', 'superadmin', 'super_admin'].includes(u?.role) || !!u?.permissions?.platform_owner;

// Receipt photos go where the cash box keeps its own (backend/uploads/receipts, served at /uploads/receipts)
const RECEIPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'uploads', 'receipts');
const receiptUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => { try { fs.mkdirSync(RECEIPTS_DIR, { recursive: true }); cb(null, RECEIPTS_DIR); } catch (e) { cb(e); } },
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => (/\.(jpe?g|png|webp)$/i.test(file.originalname) ? cb(null, true) : cb(new SettlementError(400, 'BAD_PHOTO', 'Only JPG, PNG or WEBP photos'))),
});

const fail = (res, err, label) => {
  if (err instanceof SettlementError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[DriverSettlements] ${label}:`, err.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
const audit = (req, action, entityType, entityId, newValue) =>
  logAudit({ tenantId: req.tenantId, userId: req.user?.id, action, entityType, entityId, newValue }).catch(() => {});

// GET /api/driver-settlements/open — every driver's open balance (+ = the driver owes the company)
router.get('/open', async (req, res) => {
  try {
    return res.json({ success: true, data: await overview(req.tenantId) });
  } catch (err) { return fail(res, err, 'overview'); }
});

// ── A driver's statement of account (lib/driver-account.js, Nov 19 2026): every money move with the running balance ──
const accountFailed = (res, err) => {
  if (err instanceof DriverAccountError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error('[DriverSettlements] statement:', err.message);
  return res.status(500).json({ success: false, message: 'Failed to load the statement' });
};

// GET /api/driver-settlements/statement/:driverId?from&to[&format=csv]
router.get('/statement/:driverId', async (req, res) => {
  try {
    const st = await driverAccount({ tenantId: req.tenantId, driverId: req.params.driverId, from: req.query.from, to: req.query.to });
    if (req.query.format === 'csv') {
      const csv = driverAccountCsv(st);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', disposition(driverAccountStem(st), 'csv', csv.name.replace(/\.csv$/, '')));
      return res.send(csv.content);
    }
    return res.json({ success: true, data: st });
  } catch (err) { return accountFailed(res, err); }
});

// POST /api/driver-settlements/statement/:driverId/pdf?from&to { labels, lang }: the page sends the words in the user's language
router.post('/statement/:driverId/pdf', async (req, res) => {
  try {
    const st = await driverAccount({ tenantId: req.tenantId, driverId: req.params.driverId, from: req.query.from, to: req.query.to });
    const labels = req.body?.labels && typeof req.body.labels === 'object' ? req.body.labels : {};
    const pdf = await buildDriverAccountPdf({ statement: st, labels, lang: String(req.body?.lang || 'en').slice(0, 8) });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', disposition(driverAccountStem(st), 'pdf', driverAccountCsv(st).name.replace(/\.csv$/, '')));
    return res.send(pdf);
  } catch (err) { return accountFailed(res, err); }
});

// GET /api/driver-settlements/open/:driverId — what a closing would settle now
router.get('/open/:driverId', async (req, res) => {
  try {
    return res.json({ success: true, data: await preview(req.tenantId, req.params.driverId) });
  } catch (err) { return fail(res, err, 'preview'); }
});

// GET /api/driver-settlements/week?week=YYYY-MM-DD: the Driver pay tab (C7), the week of that day (the latest payable one when none);
// ?from=YYYY-MM-DD&to=YYYY-MM-DD: any dates instead of a week (Nov 18 2026)
const daysOf = (q) => ({ from: q.from || null, to: q.to || null });
router.get('/week', async (req, res) => {
  try {
    return res.json({ success: true, data: await weekView(req.tenantId, { week: req.query.week || null, ...daysOf(req.query) }) });
  } catch (err) { return fail(res, err, 'week'); }
});

// GET /api/driver-settlements/week/:driverId?week (or from&to)&take_cash=1&earlier=1: one driver's week or dates, as closing would pay it
router.get('/week/:driverId', async (req, res) => {
  try {
    return res.json({ success: true, data: await weekDriver(req.tenantId, req.params.driverId, {
      week: req.query.week || null, ...daysOf(req.query), takeCash: req.query.take_cash === '1', withEarlier: req.query.earlier === '1' }) });
  } catch (err) { return fail(res, err, 'week driver'); }
});

// POST /api/driver-settlements/week/:driverId/close { week (or from and to), take_cash, earlier, amount_received, method, warehouse_id, reference, notes, token }
router.post('/week/:driverId/close', adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const closing = await closeWeek(req.tenantId, req.params.driverId, {
      week: b.week, ...daysOf(b), takeCash: b.take_cash === true, withEarlier: b.earlier === true, amountReceived: b.amount_received,
      method: b.method || null, reference: b.reference || null, notes: b.notes || null, token: b.token || null, userId: req.user?.id || null,
    });
    // Cash paid or received is the hub's (release 2.1c, D93)
    if ((b.method || 'cash') === 'cash' && Number(closing.amount_received)) closing.hub_id = await setMoveHub(req.tenantId, 'driver_settlements', closing.id, b.warehouse_id);
    audit(req, 'driver_settlement.week_closed', 'driver_settlement', closing.id, { driver_id: closing.driver.id, week: [closing.period_from, closing.period_to],
      net_due: closing.net_due, amount_received: closing.amount_received, carried_forward: closing.carried_forward, cash_taken: closing.cash_taken });
    return res.status(201).json({ success: true, data: closing });
  } catch (err) { return fail(res, err, 'close week'); }
});

// POST /api/driver-settlements/earlier/:driverId/dismiss: earnings from before closings started, paid outside the system (D117)
router.post('/earlier/:driverId/dismiss', adminOnly, async (req, res) => {
  try {
    const r = await dismissEarlier(req.tenantId, req.params.driverId);
    audit(req, 'driver_earning.earlier_dismissed', 'driver', Number(req.params.driverId), r);
    return res.json({ success: true, data: r });
  } catch (err) { return fail(res, err, 'dismiss earlier'); }
});

// POST /api/driver-settlements/close/:driverId { amount_received, method, reference, notes, token }
router.post('/close/:driverId', adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const closing = await closeDriver({
      tenantId: req.tenantId, driverId: req.params.driverId, userId: req.user?.id || null,
      amountReceived: b.amount_received, method: b.method || null, reference: b.reference || null, notes: b.notes || null, token: b.token || null,
    });
    // Cash paid or received at the closing is the hub's (release 2.1c, D93; the main hub when none is said)
    if ((b.method || 'cash') === 'cash' && Number(closing.amount_received)) closing.hub_id = await setMoveHub(req.tenantId, 'driver_settlements', closing.id, b.warehouse_id);
    audit(req, 'driver_settlement.closed', 'driver_settlement', closing.id, { driver_id: closing.driver.id, net_due: closing.net_due, amount_received: closing.amount_received, carried_forward: closing.carried_forward });
    return res.status(201).json({ success: true, data: closing });
  } catch (err) { return fail(res, err, 'close'); }
});

// GET /api/driver-settlements?driver_id&limit — past closings, newest first
router.get('/', async (req, res) => {
  try {
    return res.json({ success: true, data: await listClosings(req.tenantId, { driverId: req.query.driver_id || null, limit: req.query.limit }) });
  } catch (err) { return fail(res, err, 'list'); }
});

/* ── Expenses (fuel, tolls…) and adjustments (advances, deductions, credits) ── */
// GET /api/driver-settlements/expenses?driver_id&open=1&limit&from&to: from and to (YYYY-MM-DD) give the expenses spent on those days
router.get('/expenses', async (req, res) => {
  try {
    return res.json({ success: true, data: await listExpenses(req.tenantId, { driverId: req.query.driver_id || null, open: req.query.open === '1', limit: req.query.limit,
      from: req.query.from || null, to: req.query.to || null }) });
  } catch (err) { return fail(res, err, 'expenses'); }
});
// POST /api/driver-settlements/expenses { driver_id, category, amount, spent_on, paid_by, notes, reference, photo_url }:
// a claim the driver paid waits for an admin unless an admin adds it (D113)
router.post('/expenses', async (req, res) => {
  try {
    const b = req.body || {};
    const row = await addExpense({
      tenantId: req.tenantId, userId: req.user?.id || null, driverId: b.driver_id, category: b.category, amount: b.amount,
      spentOn: b.spent_on, paidBy: b.paid_by || 'driver', notes: b.notes, reference: b.reference, photoUrl: b.photo_url, approved: isAdmin(req.user),
    });
    audit(req, 'driver_expense.added', 'driver_expense', row.id, { driver_id: row.driver_id, amount: row.amount, paid_by: row.paid_by, status: row.status });
    return res.status(201).json({ success: true, data: row });
  } catch (err) { return fail(res, err, 'add expense'); }
});

// POST /api/driver-settlements/expenses/photo (multipart "file"): a claim's receipt photo, then sent as photo_url
router.post('/expenses/photo', (req, res) => {
  receiptUpload.single('file')(req, res, (err) => {
    if (err) return fail(res, err instanceof SettlementError ? err : new SettlementError(400, 'BAD_PHOTO', err.code === 'LIMIT_FILE_SIZE' ? 'The photo is over 8 MB' : 'The photo could not be saved'), 'photo');
    if (!req.file) return res.status(400).json({ success: false, code: 'NO_FILE', message: 'No photo sent' });
    return res.json({ success: true, url: `/uploads/receipts/${req.file.filename}` });
  });
});

// GET /api/driver-settlements/claims?driver_id: claims waiting for an admin (the Expense claims card)
router.get('/claims', async (req, res) => {
  try {
    return res.json({ success: true, data: await pendingClaims(req.tenantId, { driverId: req.query.driver_id || null }) });
  } catch (err) { return fail(res, err, 'claims'); }
});

// POST /api/driver-settlements/expenses/:id/approve and /reject { reason }: admins (D113, D115)
router.post('/expenses/:id/approve', adminOnly, async (req, res) => {
  try {
    const row = await decideExpense({ tenantId: req.tenantId, id: req.params.id, userId: req.user?.id || null, approve: true });
    audit(req, 'driver_expense.approved', 'driver_expense', row.id, { driver_id: row.driver_id, amount: row.amount });
    return res.json({ success: true, data: row });
  } catch (err) { return fail(res, err, 'approve claim'); }
});
router.post('/expenses/:id/reject', adminOnly, async (req, res) => {
  try {
    const row = await decideExpense({ tenantId: req.tenantId, id: req.params.id, userId: req.user?.id || null, approve: false, reason: req.body?.reason });
    audit(req, 'driver_expense.rejected', 'driver_expense', row.id, { driver_id: row.driver_id, amount: row.amount, reason: row.reject_reason });
    return res.json({ success: true, data: row });
  } catch (err) { return fail(res, err, 'reject claim'); }
});
router.post('/expenses/:id/void', async (req, res) => {
  try {
    const r = await voidExpense({ tenantId: req.tenantId, id: req.params.id, userId: req.user?.id || null, reason: req.body?.reason });
    audit(req, 'driver_expense.voided', 'driver_expense', Number(req.params.id), { reason: req.body?.reason || null });
    return res.json({ success: true, data: r });
  } catch (err) { return fail(res, err, 'void expense'); }
});
router.get('/adjustments', async (req, res) => {
  try {
    return res.json({ success: true, data: await listAdjustments(req.tenantId, { driverId: req.query.driver_id || null, open: req.query.open === '1', limit: req.query.limit }) });
  } catch (err) { return fail(res, err, 'adjustments'); }
});
router.post('/adjustments', adminOnly, async (req, res) => { // advances move cash; fines and credits change pay: admins (D115)
  try {
    const b = req.body || {};
    const row = await addAdjustment({
      tenantId: req.tenantId, userId: req.user?.id || null, driverId: b.driver_id, kind: b.kind, amount: b.amount,
      happenedOn: b.happened_on, method: b.method || null, notes: b.notes, repayPerWeek: b.repay_per_week,
    });
    // A cash advance leaves a hub's cash (D114; the main hub when none is said)
    if (row.kind === 'advance' && row.method === 'cash') row.warehouse_id = await setMoveHub(req.tenantId, 'driver_adjustments', row.id, b.warehouse_id);
    audit(req, 'driver_adjustment.added', 'driver_adjustment', row.id, { driver_id: row.driver_id, kind: row.kind, amount: row.amount,
      repay_per_week: row.repay_per_week ?? null, method: row.method || null, warehouse_id: row.warehouse_id ?? null });
    return res.status(201).json({ success: true, data: row });
  } catch (err) { return fail(res, err, 'add adjustment'); }
});
router.post('/adjustments/:id/void', adminOnly, async (req, res) => {
  try {
    const r = await voidAdjustment({ tenantId: req.tenantId, id: req.params.id, userId: req.user?.id || null, reason: req.body?.reason });
    audit(req, 'driver_adjustment.voided', 'driver_adjustment', Number(req.params.id), { reason: req.body?.reason || null });
    return res.json({ success: true, data: r });
  } catch (err) { return fail(res, err, 'void adjustment'); }
});

/* ── One closing ── */
router.get('/:id', async (req, res) => {
  try {
    return res.json({ success: true, data: await getClosing(req.tenantId, req.params.id) });
  } catch (err) { return fail(res, err, 'detail'); }
});

router.get('/:id/csv', async (req, res) => {
  try {
    const csv = closingCsv(await getClosing(req.tenantId, req.params.id));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${csv.name}"`);
    return res.send(csv.content);
  } catch (err) { return fail(res, err, 'csv'); }
});

// POST /api/driver-settlements/:id/pdf { labels, lang } — the page sends the words in the user's language
router.post('/:id/pdf', async (req, res) => {
  try {
    const closing = await getClosing(req.tenantId, req.params.id);
    const labels = req.body?.labels && typeof req.body.labels === 'object' ? req.body.labels : {};
    const lang = String(req.body?.lang || 'en').slice(0, 8);
    const pdf = await buildClosingPdf({ closing, labels, lang });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${closingCsv(closing).name.replace(/\.csv$/, '.pdf')}"`);
    return res.send(pdf);
  } catch (err) { return fail(res, err, 'pdf'); }
});

// POST /api/driver-settlements/:id/void { reason } — the driver's latest closing only
router.post('/:id/void', adminOnly, async (req, res) => {
  try {
    const closing = await voidClosing({ tenantId: req.tenantId, id: req.params.id, userId: req.user?.id || null, reason: req.body?.reason || null });
    audit(req, 'driver_settlement.voided', 'driver_settlement', closing.id, { reason: req.body?.reason || null });
    return res.json({ success: true, data: closing });
  } catch (err) { return fail(res, err, 'void'); }
});

export default router;
