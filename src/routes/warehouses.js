/**
 * Warehouses (lib/warehouses.js): the company's warehouses (hubs and pickup places), where its own
 * orders can leave from, the report of what each holds and what came in and went out, and one
 * warehouse's shipments (JSON or CSV). Mounted for admin and dispatcher; adding and changing
 * warehouses is admin only.
 */
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { listWarehouses, saveWarehouse, warehouseReport, warehouseShipments, shipmentsCsv, pickupPlaces, WarehouseError } from '../lib/warehouses.js';

const router = express.Router();
router.use(authMiddleware);

const fail = (res, err, label) => {
  if (err instanceof WarehouseError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[Warehouses] ${label}:`, err.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
const adminOnly = (req, res, next) => (req.user?.role === 'admin' ? next()
  : res.status(403).json({ success: false, code: 'ADMIN_ONLY', message: 'Only an admin can add or change warehouses' }));

const USES = ['hub', 'pickup', 'any'];

// GET /api/warehouses?all=1&use=hub|pickup|any — warehouses (active ones unless all) with what each
// holds now; hubs unless use says otherwise (the In Transit picker of an older dashboard asks for none)
router.get('/', async (req, res) => {
  try {
    const use = USES.includes(req.query.use) ? req.query.use : 'hub';
    return res.json({ success: true, data: await listWarehouses(req.tenantId, { all: req.query.all === '1', use }) });
  } catch (err) { return fail(res, err, 'list'); }
});

// GET /api/warehouses/places — where the company's own orders can leave from: { main, places }
router.get('/places', async (req, res) => {
  try { return res.json({ success: true, data: await pickupPlaces(req.tenantId) }); }
  catch (err) { return fail(res, err, 'places'); }
});

// GET /api/warehouses/report?from&to — per warehouse: now, came in, went out, delivered
router.get('/report', async (req, res) => {
  try { return res.json({ success: true, data: await warehouseReport({ tenantId: req.tenantId, from: req.query.from, to: req.query.to }) }); }
  catch (err) { return fail(res, err, 'report'); }
});

// GET /api/warehouses/:id/shipments?view=now|received|sent_out&from&to&format=csv
router.get('/:id/shipments', async (req, res) => {
  try {
    const list = await warehouseShipments({ tenantId: req.tenantId, warehouseId: parseInt(req.params.id, 10), view: req.query.view || 'now', from: req.query.from, to: req.query.to });
    if (req.query.format === 'csv') {
      const csv = shipmentsCsv(list);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="${csv.name}"`);
      return res.send(csv.content);
    }
    return res.json({ success: true, data: list });
  } catch (err) { return fail(res, err, 'shipments'); }
});

// POST /api/warehouses { name, code, address, area, city, phone, lat, lng, notes, is_pickup, is_hub }
// (a new warehouse is a hub unless the uses are sent; a pickup place needs its pin)
router.post('/', adminOnly, async (req, res) => {
  try {
    const w = await saveWarehouse(req.tenantId, req.user?.id || null, null, req.body || {});
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'warehouse.created', entityType: 'warehouse', entityId: w.id, newValue: { name: w.name } }).catch(() => {});
    return res.status(201).json({ success: true, data: w });
  } catch (err) { return fail(res, err, 'create'); }
});

// PUT /api/warehouses/:id { …fields, is_active, is_pickup, is_hub }
router.put('/:id', adminOnly, async (req, res) => {
  try {
    const w = await saveWarehouse(req.tenantId, req.user?.id || null, parseInt(req.params.id, 10), req.body || {});
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'warehouse.updated', entityType: 'warehouse', entityId: w.id, newValue: req.body || {} }).catch(() => {});
    return res.json({ success: true, data: w });
  } catch (err) { return fail(res, err, 'update'); }
});

export default router;
