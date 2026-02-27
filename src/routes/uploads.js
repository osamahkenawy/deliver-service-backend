import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { uploadToS3 } from '../lib/s3.js';

const router = express.Router();
router.use(authMiddleware);

/* ── Upload Directory Setup ─────────────────────────────────── */
const UPLOADS_DIR = path.resolve('uploads');
const ensureDir = (dir) => { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); };
ensureDir(path.join(UPLOADS_DIR, 'logos'));
ensureDir(path.join(UPLOADS_DIR, 'drivers'));
ensureDir(path.join(UPLOADS_DIR, 'proofs'));

/* ── Multer Factories ─────────────────────────────────────── */
const ALLOWED_IMAGE = /\.(jpg|jpeg|png|webp)$/i;
const MB = 1024 * 1024;

function makeStorage(subfolder) {
  return multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, path.join(UPLOADS_DIR, subfolder)),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    },
  });
}

function makeUpload(subfolder, maxSizeMB = 5) {
  return multer({
    storage: makeStorage(subfolder),
    limits: { fileSize: maxSizeMB * MB },
    fileFilter: (_req, file, cb) => {
      if (!ALLOWED_IMAGE.test(file.originalname)) {
        return cb(new Error('Only JPG, PNG, WEBP images are allowed'));
      }
      cb(null, true);
    },
  });
}

const logoUpload  = makeUpload('logos', 2);
const driverPhoto = makeUpload('drivers', 5);
const proofPhoto  = makeUpload('proofs', 10);

/* ── POST /api/uploads/logo — company logo (uploads to S3) ──── */
router.post('/logo', logoUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

    // Upload to S3
    const fileBuffer = fs.readFileSync(req.file.path);
    const { url: s3Url } = await uploadToS3(
      fileBuffer, 'logos', req.file.originalname, req.file.mimetype
    );

    // Also update tenants.logo_url directly
    await execute('UPDATE tenants SET logo_url = ? WHERE id = ?', [s3Url, req.tenantId]);

    // Upsert tenant_settings
    const [existing] = await query(
      'SELECT id FROM tenant_settings WHERE tenant_id = ? AND key_name = ?', [req.tenantId, 'company_logo']
    );
    if (existing) {
      await execute('UPDATE tenant_settings SET value = ? WHERE tenant_id = ? AND key_name = ?',
        [s3Url, req.tenantId, 'company_logo']);
    } else {
      await execute(
        'INSERT INTO tenant_settings (tenant_id, key_name, value) VALUES (?, ?, ?)',
        [req.tenantId, 'company_logo', s3Url]
      );
    }

    // Clean up local temp file
    try { fs.unlinkSync(req.file.path); } catch {}

    return res.json({ success: true, url: s3Url, message: 'Logo uploaded to S3' });
  } catch (err) {
    console.error('Logo S3 upload error:', err);
    // Fallback to local URL
    const localUrl = `/uploads/logos/${req.file?.filename}`;
    return res.json({ success: true, url: localUrl, message: 'Logo saved locally (S3 unavailable)' });
  }
});

/* ── POST /api/uploads/drivers/:id/photo ───────────────────── */
router.post('/drivers/:id/photo', driverPhoto.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const [driver] = await query(
      'SELECT id FROM drivers WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]
    );
    if (!driver) return res.status(404).json({ success: false, message: 'Driver not found' });
    const url = `/uploads/drivers/${req.file.filename}`;
    await execute('UPDATE drivers SET photo_url = ? WHERE id = ? AND tenant_id = ?',
      [url, req.params.id, req.tenantId]);
    return res.json({ success: true, url, message: 'Driver photo uploaded' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || 'Photo upload failed' });
  }
});

/* ── POST /api/uploads/orders/:id/proof ────────────────────── */
router.post('/orders/:id/proof', proofPhoto.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const [order] = await query(
      'SELECT id, status FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const url = `/uploads/proofs/${req.file.filename}`;
    await execute('UPDATE orders SET proof_of_delivery_url = ? WHERE id = ? AND tenant_id = ?',
      [url, req.params.id, req.tenantId]);
    return res.json({ success: true, url, message: 'Proof of delivery uploaded' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || 'Proof upload failed' });
  }
});

/* ── Multer error handler ──────────────────────────────────── */
router.use((err, _req, res, _next) => {
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ success: false, message: 'File too large' });
  }
  return res.status(400).json({ success: false, message: err.message || 'Upload error' });
});

export default router;
