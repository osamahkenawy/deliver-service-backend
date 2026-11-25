/**
 * Driver Documents API (M1)  +  Min-version config (DM11)
 *
 * Mounted from index.js:
 *   app.use('/api/driver-documents',  …  driverDocsRoutes);
 *   app.use('/api/driver-app/config', …  driverAppConfigRoutes);
 *
 * Storage: uses the same /uploads/driver-docs folder as other media.
 */
import express from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { query, execute } from '../lib/database.js';
import { ensureJoinSchema } from '../lib/driver-join.js';

const router = express.Router();

/* ── Upload setup (PDF + image, 8 MB) ───────────────────────── */
const UPLOADS_DIR = path.resolve('uploads');
const DOCS_DIR = path.join(UPLOADS_DIR, 'driver-docs');
if (!fs.existsSync(DOCS_DIR)) fs.mkdirSync(DOCS_DIR, { recursive: true });

const ALLOWED_DOC_EXT  = /\.(jpg|jpeg|png|webp|pdf)$/i;
const ALLOWED_DOC_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);

const docStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, DOCS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  },
});
const docUpload = multer({
  storage: docStorage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_DOC_EXT.test(file.originalname)) return cb(new Error('PDF, JPG, PNG, WEBP only'));
    if (file.mimetype && !ALLOWED_DOC_MIME.has(file.mimetype.toLowerCase())) {
      return cb(new Error('PDF, JPG, PNG, WEBP only'));
    }
    cb(null, true);
  },
});

/* ── Helpers ───────────────────────────────────────────────── */
// 'visa' (release 1.9c-a: a UAE paper of its own; lib/driver-join.js ensureJoinSchema widens the column)
const VALID_DOC_TYPES   = ['national_id', 'license', 'insurance', 'registration', 'visa', 'other'];
const VALID_DOC_STATUS  = ['pending', 'approved', 'rejected'];

async function assertDriverInTenant(driverId, tenantId) {
  const [d] = await query(
    'SELECT id FROM drivers WHERE id = ? AND tenant_id = ? LIMIT 1',
    [driverId, tenantId]
  );
  return !!d;
}

/* ────────────────────────────────────────────────────────────
   GET /api/driver-documents?driver_id=&status=&expiring_in_days=
   ──────────────────────────────────────────────────────────── */
router.get('/', async (req, res) => {
  try {
    const { driver_id, status, doc_type, expiring_in_days } = req.query;
    let where = 'dd.tenant_id = ?'; const params = [req.tenantId];
    if (driver_id) { where += ' AND dd.driver_id = ?'; params.push(driver_id); }
    if (status && VALID_DOC_STATUS.includes(status)) { where += ' AND dd.status = ?'; params.push(status); }
    if (doc_type && VALID_DOC_TYPES.includes(doc_type)) { where += ' AND dd.doc_type = ?'; params.push(doc_type); }
    if (expiring_in_days) {
      const days = Math.min(365, Math.max(0, parseInt(expiring_in_days, 10) || 0));
      where += ' AND dd.expiry_date IS NOT NULL AND dd.expiry_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)';
      params.push(days);
    }
    const rows = await query(
      `SELECT dd.*, d.full_name AS driver_name
         FROM driver_documents dd
         JOIN drivers d ON d.id = dd.driver_id
        WHERE ${where}
        ORDER BY dd.expiry_date ASC, dd.created_at DESC
        LIMIT 500`,
      params
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[DriverDocs] list error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ────────────────────────────────────────────────────────────
   POST /api/driver-documents  (multipart: file, driver_id, doc_type, expiry_date?)
   ──────────────────────────────────────────────────────────── */
router.post('/', docUpload.single('file'), async (req, res) => {
  try {
    const { driver_id, doc_type, expiry_date, notes } = req.body;
    if (!driver_id || !doc_type) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ success: false, message: 'driver_id and doc_type required' });
    }
    if (!VALID_DOC_TYPES.includes(doc_type)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ success: false, message: 'Invalid doc_type' });
    }
    if (!req.file) return res.status(400).json({ success: false, message: 'File required' });
    if (doc_type === 'visa') await ensureJoinSchema(); // the column takes 'visa' from release 1.9c-a
    if (!await assertDriverInTenant(driver_id, req.tenantId)) {
      fs.unlink(req.file.path, () => {});
      return res.status(404).json({ success: false, message: 'Driver not found' });
    }
    const fileUrl = `/uploads/driver-docs/${req.file.filename}`;
    const result = await execute(
      `INSERT INTO driver_documents
        (tenant_id, driver_id, doc_type, file_url, file_name, expiry_date, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.tenantId, driver_id, doc_type, fileUrl, req.file.originalname,
       expiry_date || null, notes || null]
    );
    const [doc] = await query('SELECT * FROM driver_documents WHERE id = ?', [result.insertId]);
    res.status(201).json({ success: true, data: doc });
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    console.error('[DriverDocs] upload error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ────────────────────────────────────────────────────────────
   PATCH /api/driver-documents/:id   (admin review: approve/reject + notes)
   ──────────────────────────────────────────────────────────── */
router.patch('/:id', async (req, res) => {
  try {
    const { status, notes, expiry_date } = req.body;
    if (status && !VALID_DOC_STATUS.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const sets = []; const params = [];
    if (status) { sets.push('status = ?', 'reviewed_by = ?', 'reviewed_at = NOW()'); params.push(status, req.user?.id || null); }
    if (notes !== undefined)       { sets.push('notes = ?');       params.push(notes); }
    if (expiry_date !== undefined) { sets.push('expiry_date = ?'); params.push(expiry_date || null); }
    if (!sets.length) return res.status(400).json({ success: false, message: 'No fields to update' });
    params.push(req.params.id, req.tenantId);
    const result = await execute(
      `UPDATE driver_documents SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`,
      params
    );
    if (!result.affectedRows) return res.status(404).json({ success: false, message: 'Document not found' });
    const [doc] = await query('SELECT * FROM driver_documents WHERE id = ?', [req.params.id]);
    res.json({ success: true, data: doc });
  } catch (err) {
    console.error('[DriverDocs] patch error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ────────────────────────────────────────────────────────────
   DELETE /api/driver-documents/:id
   ──────────────────────────────────────────────────────────── */
router.delete('/:id', async (req, res) => {
  try {
    const [doc] = await query(
      'SELECT file_url FROM driver_documents WHERE id = ? AND tenant_id = ? LIMIT 1',
      [req.params.id, req.tenantId]
    );
    if (!doc) return res.status(404).json({ success: false, message: 'Document not found' });
    await execute('DELETE FROM driver_documents WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
    if (doc.file_url?.startsWith('/uploads/driver-docs/')) {
      const local = path.resolve('.' + doc.file_url);
      fs.unlink(local, () => {});
    }
    res.json({ success: true });
  } catch (err) {
    console.error('[DriverDocs] delete error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
