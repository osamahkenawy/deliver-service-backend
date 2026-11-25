import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { query, execute } from '../lib/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { ownOrder, orderOf, ownDriver } from '../middleware/driver-scope.js';
import { uploadToS3 } from '../lib/s3.js';

const router = express.Router();
router.use(authMiddleware);
// Driver privacy (2026-11-14, middleware/driver-scope.js): a driver uploads proof and signatures only for their own orders
// and stops (checked before the file is saved), and only their own photo.

/* ── Upload Directory Setup ─────────────────────────────────── */
const UPLOADS_DIR = path.resolve('uploads');
const ensureDir = (dir) => { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); };
ensureDir(path.join(UPLOADS_DIR, 'logos'));
ensureDir(path.join(UPLOADS_DIR, 'drivers'));
ensureDir(path.join(UPLOADS_DIR, 'proofs'));
ensureDir(path.join(UPLOADS_DIR, 'stop-proofs'));
ensureDir(path.join(UPLOADS_DIR, 'signatures'));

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
const stopProofPhoto = makeUpload('stop-proofs', 10);
const signaturePhoto = makeUpload('signatures', 5);

/* ── POST /api/uploads/logo/:variant — company logo upload (colored or white) ── */
// Only admins change the company logo (this router is also open to dispatchers and drivers)
const adminOnlyUpload = (req, res, next) => (['admin', 'superadmin', 'super_admin'].includes(req.user?.role)
  ? next()
  : res.status(403).json({ success: false, message: 'Only admins can change the company logo' }));

router.post('/logo/:variant?', adminOnlyUpload, logoUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

    const variant = req.params.variant || 'colored'; // 'colored' or 'white'
    const isWhite = variant === 'white';
    const dbColumn = isWhite ? 'logo_url_white' : 'logo_url';
    const settingKey = isWhite ? 'company_logo_white' : 'company_logo';
    const s3Folder = isWhite ? 'logos/white' : 'logos';

    // The local file is kept for serving via express.static
    const localUrl = `/uploads/logos/${req.file.filename}`;

    // Upload to S3 as backup (non-blocking)
    uploadToS3(
      fs.readFileSync(req.file.path), s3Folder, req.file.originalname, req.file.mimetype
    ).then(({ url }) => console.log(`✅ S3 backup: ${url}`))
     .catch(e => console.warn('S3 backup failed (non-critical):', e.message));

    // Store LOCAL url in DB (served via /uploads static)
    await execute(`UPDATE tenants SET ${dbColumn} = ? WHERE id = ?`, [localUrl, req.tenantId]);

    // Upsert tenant_settings (optional — table may not exist)
    try {
      const [existing] = await query(
        'SELECT id FROM tenant_settings WHERE tenant_id = ? AND key_name = ?', [req.tenantId, settingKey]
      );
      if (existing) {
        await execute('UPDATE tenant_settings SET value = ? WHERE tenant_id = ? AND key_name = ?',
          [localUrl, req.tenantId, settingKey]);
      } else {
        await execute(
          'INSERT INTO tenant_settings (tenant_id, key_name, value) VALUES (?, ?, ?)',
          [req.tenantId, settingKey, localUrl]
        );
      }
    } catch (settingsErr) {
      console.warn('tenant_settings upsert skipped:', settingsErr.message);
    }

    return res.json({ success: true, url: localUrl, variant, message: `${isWhite ? 'White' : 'Colored'} logo uploaded successfully` });
  } catch (err) {
    console.error('Logo upload error:', err);
    const localUrl = `/uploads/logos/${req.file?.filename}`;
    return res.json({ success: true, url: localUrl, message: 'Logo saved locally' });
  }
});

/* ── POST /api/uploads/drivers/:id/photo ───────────────────── */
router.post('/drivers/:id/photo', ownDriver('id'), driverPhoto.single('file'), async (req, res) => {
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

/* ── Helper: check if S3 is configured ───────────────── */
const isS3Configured = () => !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);

/* ── Helper: save base64 signature (S3 with local fallback) ─ */
async function saveBase64Signature(base64DataUrl, orderId) {
  // Strip data URI prefix if present
  const base64Data = base64DataUrl.replace(/^data:image\/\w+;base64,/, '');
  const buf = Buffer.from(base64Data, 'base64');
  // Limit to 5MB
  if (buf.length > 5 * 1024 * 1024) throw new Error('Signature too large (max 5MB)');
  const filename = `sig_${orderId}_${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`;
  // Try S3 first; fall back to local disk
  if (isS3Configured()) {
    try {
      const { url } = await uploadToS3(buf, 'signatures', filename, 'image/png');
      return url;
    } catch (s3Err) {
      console.warn('[Uploads] S3 signature upload failed, falling back to local:', s3Err.message);
    }
  }
  const localPath = path.join(UPLOADS_DIR, 'signatures', filename);
  fs.writeFileSync(localPath, buf);
  return `/uploads/signatures/${filename}`;
}

/* ── POST /api/uploads/orders/:id/proof ────────────────────── */
router.post('/orders/:id/proof', ownOrder(orderOf.param('id')), proofPhoto.single('file'), async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id, status FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Handle base64 signature sent as JSON (from mobile driver app)
    if (!req.file && req.body?.signature) {
      const url = await saveBase64Signature(req.body.signature, req.params.id);
      try {
        await execute('UPDATE orders SET signature_url = ? WHERE id = ? AND tenant_id = ?',
          [url, req.params.id, req.tenantId]);
      } catch (colErr) {
        await execute(
          `UPDATE orders SET notes = CONCAT(COALESCE(notes,''), '\nSignature: ', ?) WHERE id = ? AND tenant_id = ?`,
          [url, req.params.id, req.tenantId]
        );
      }
      return res.json({ success: true, url, message: 'Signature uploaded' });
    }

    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const url = `/uploads/proofs/${req.file.filename}`;
    await execute('UPDATE orders SET proof_of_delivery_url = ? WHERE id = ? AND tenant_id = ?',
      [url, req.params.id, req.tenantId]);
    return res.json({ success: true, url, message: 'Proof of delivery uploaded' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || 'Proof upload failed' });
  }
});

/* ── POST /api/uploads/stops/:stopId/proof — Per-stop proof photo ── */
router.post('/stops/:stopId/proof', ownOrder(orderOf.stop('stopId')), stopProofPhoto.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const [stop] = await query(
      `SELECT os.id, os.order_id FROM order_stops os
       JOIN orders o ON o.id = os.order_id
       WHERE os.id = ? AND o.tenant_id = ?`, [req.params.stopId, req.tenantId]
    );
    if (!stop) return res.status(404).json({ success: false, message: 'Stop not found' });
    const url = `/uploads/stop-proofs/${req.file.filename}`;
    await execute('UPDATE order_stops SET proof_photo_url = ? WHERE id = ?', [url, req.params.stopId]);
    return res.json({ success: true, url, message: 'Stop proof photo uploaded' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || 'Stop proof upload failed' });
  }
});

/* ── POST /api/uploads/orders/:id/signature — Recipient signature capture ── */
router.post('/orders/:id/signature', ownOrder(orderOf.param('id')), signaturePhoto.single('file'), async (req, res) => {
  try {
    const [order] = await query(
      'SELECT id, status FROM orders WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]
    );
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    let url;
    // Handle base64 signature sent as JSON (from mobile driver app)
    if (!req.file && req.body?.signature) {
      url = await saveBase64Signature(req.body.signature, req.params.id);
    } else if (req.file) {
      // Try S3; fall back to local
      if (isS3Configured()) {
        try {
          const { url: s3Url } = await uploadToS3(
            fs.readFileSync(req.file.path), 'signatures', req.file.filename, req.file.mimetype || 'image/png'
          );
          url = s3Url;
          fs.unlink(req.file.path, () => {});
        } catch (s3Err) {
          console.warn('[Uploads] S3 signature file upload failed, using local:', s3Err.message);
          url = `/uploads/signatures/${req.file.filename}`;
        }
      } else {
        url = `/uploads/signatures/${req.file.filename}`;
      }
    } else {
      return res.status(400).json({ success: false, message: 'No file or signature data provided' });
    }

    try {
      await execute('UPDATE orders SET signature_url = ? WHERE id = ? AND tenant_id = ?',
        [url, req.params.id, req.tenantId]);
    } catch (colErr) {
      await execute(
        `UPDATE orders SET notes = CONCAT(COALESCE(notes,''), '\nSignature: ', ?) WHERE id = ? AND tenant_id = ?`,
        [url, req.params.id, req.tenantId]
      );
    }
    return res.json({ success: true, url, message: 'Signature uploaded' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || 'Signature upload failed' });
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
