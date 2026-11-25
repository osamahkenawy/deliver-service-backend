/**
 * Driver run sheets (lib/run-sheet.js): a driver's deliveries or pickups for a day or a range, as the
 * printed sheet the driver takes. Mounted for admin and dispatcher.
 *   GET  /api/run-sheets/preview?driver_id&date&date_to&kind=delivery|pickup&include_done=1
 *        the totals, and each group (zone or merchant) with its orders, as the dialog lists and searches them
 *        (Nov 23 2026, owner: "also in driver run sheet add search filter")
 *   POST /api/run-sheets/pdf { driver_id, date, date_to, kind, include_done, labels, lang } → PDF
 */
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { runSheetData, buildRunSheetPdf, RunSheetError } from '../lib/run-sheet.js';

const router = express.Router();
router.use(authMiddleware);

const fail = (res, err, label) => {
  if (err instanceof RunSheetError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[RunSheet] ${label}:`, err.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
// An order of the sheet as the dialog lists it (the PDF has every column; the list needs only these)
const previewOrder = (r) => ({
  id: r.id, job: r.job, order_number: r.order_number, tracking_no: r.tracking_no, reference: r.reference, status: r.status,
  receiver: r.receiver, mobile: r.mobile, area: r.area, shipper: r.shipper, cod: r.cod, packages: r.packages, day: r.day,
});
const args = (src, req) => ({
  tenantId: req.tenantId,
  driverId: parseInt(src.driver_id, 10) || 0,
  date: src.date || null,
  dateTo: src.date_to || null,
  kind: src.kind === 'pickup' ? 'pickup' : 'delivery',
  includeDone: src.include_done === true || src.include_done === '1' || src.include_done === 1,
});

router.get('/preview', async (req, res) => {
  try {
    const d = await runSheetData(args(req.query, req));
    return res.json({ success: true, data: {
      driver: { id: d.driver.id, full_name: d.driver.full_name, phone: d.driver.phone }, day: d.day, day_to: d.day_to, kind: d.kind, totals: d.totals,
      groups: d.groups.map(g => ({ name: g.name, shipments: g.rows.length, orders: g.rows.map(previewOrder) })),
    } });
  } catch (err) { return fail(res, err, 'preview'); }
});

router.post('/pdf', async (req, res) => {
  try {
    const body = req.body || {};
    const labels = body.labels && typeof body.labels === 'object' && !Array.isArray(body.labels) ? body.labels : {};
    const out = await buildRunSheetPdf({ ...args(body, req), userId: req.user?.id || null, labels, lang: String(body.lang || 'en').slice(0, 5) });
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'run_sheet.printed', entityType: 'driver', entityId: parseInt(body.driver_id, 10) || null, newValue: { number: out.number, date: body.date || null, date_to: body.date_to || null, kind: body.kind || 'delivery' } }).catch(() => {});
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="${out.name}"`);
    res.set('X-Run-Sheet', out.number);
    return res.send(out.buffer);
  } catch (err) { return fail(res, err, 'pdf'); }
});

export default router;
