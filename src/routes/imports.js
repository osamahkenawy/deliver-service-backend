/**
 * Imports (lib/imports.js): merchants, drivers, past orders and merchant opening balances from another
 * system, checked first (dry_run) and then imported in batches; open orders checked only (the Dispatch window
 * creates them through POST /orders and records the upload with POST /runs); the Orders tab's lookups; recent
 * imports. Mounted for admin and dispatcher; past orders and opening balances are admin only.
 */
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { runImport, resolve, listRuns, recordRun, ImportError, KINDS } from '../lib/imports.js';

const router = express.Router();
router.use(authMiddleware);
const ADMIN_ONLY = new Set(['history', 'balances']);

const fail = (res, err, label) => {
  if (err instanceof ImportError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  console.error(`[Imports] ${label}:`, err.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};

// GET /api/imports/runs — recent imports
router.get('/runs', async (req, res) => {
  try {
    return res.json({ success: true, data: await listRuns(req.tenantId, req.query.limit) });
  } catch (err) { return fail(res, err, 'runs'); }
});

// POST /api/imports/runs { kind: 'orders', file_name, total, created, skipped, failed, run_id } — an open orders
// upload the Dispatch window created through POST /orders (release 1.3), kept in the upload history
router.post('/runs', async (req, res) => {
  try {
    const b = req.body || {};
    const id = await recordRun({ tenantId: req.tenantId, userId: req.user?.id || null },
      { kind: b.kind, fileName: b.file_name, total: b.total, created: b.created, skipped: b.skipped, failed: b.failed, runId: b.run_id });
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'import.orders', entityType: 'import_run', entityId: id,
      newValue: { file: b.file_name || null, created: b.created || 0, skipped: b.skipped || 0, failed: b.failed || 0 } }).catch(() => {});
    return res.json({ success: true, data: { run_id: id } });
  } catch (err) { return fail(res, err, 'record'); }
});

// POST /api/imports/resolve { merchants, drivers, zones, references } — the Orders tab's lookups
router.post('/resolve', async (req, res) => {
  try {
    return res.json({ success: true, data: await resolve(req.tenantId, req.body || {}) });
  } catch (err) { return fail(res, err, 'resolve'); }
});

// POST /api/imports/:kind { rows, options, dry_run, file_name, run_id } — a check (dry_run, the default) or an import
router.post('/:kind', async (req, res) => {
  try {
    const { kind } = req.params;
    if (!KINDS.includes(kind)) return res.status(404).json({ success: false, code: 'UNKNOWN_KIND', message: 'Unknown import' });
    if (ADMIN_ONLY.has(kind) && req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, code: 'ADMIN_ONLY', message: 'Only an admin can import past orders and opening balances' });
    }
    const b = req.body || {};
    const dryRun = b.dry_run !== false;
    const out = await runImport(
      { tenantId: req.tenantId, userId: req.user?.id || null, ip: req.ip, subscription: req.subscription },
      kind, { rows: b.rows, options: b.options, dryRun, fileName: b.file_name, runId: b.run_id }
    );
    if (!dryRun) {
      logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: `import.${kind}`, entityType: 'import_run', entityId: out.run_id,
        newValue: { file: b.file_name || null, ...out.summary } }).catch(() => {});
    }
    // New logins' passwords are in the answer: never cached
    if (out.results.some(r => r.credentials)) res.set('Cache-Control', 'no-store');
    return res.json({ success: true, data: out });
  } catch (err) { return fail(res, err, 'run'); }
});

export default router;
