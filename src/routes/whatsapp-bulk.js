/**
 * Orders › WhatsApp: one message to the recipients of the selected orders, from the company's
 * connected number (lib/whatsapp.js sendBulk). Mounted for admin and dispatcher (the rest of
 * /api/whatsapp, the connection itself, is admin only).
 *   GET  /api/whatsapp/bulk/options   connected, language, each message and Meta's approval
 *   POST /api/whatsapp/bulk           { ids, message, date? } → { sent, skipped, results }
 */
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { bulkOptions, sendBulk } from '../lib/whatsapp.js';

const router = express.Router();
router.use(authMiddleware);
const MAX = 200;

router.get('/options', async (req, res) => {
  try { return res.json({ success: true, data: await bulkOptions(req.tenantId) }); }
  catch (e) {
    console.error('[WhatsApp] bulk options:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t load WhatsApp. Please try again.' });
  }
});

router.post('/', async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map((v) => parseInt(v, 10)).filter((v) => v > 0))];
    if (!ids.length) return res.status(400).json({ success: false, code: 'NO_ORDERS', message: 'Select orders first' });
    if (ids.length > MAX) return res.status(400).json({ success: false, code: 'TOO_MANY', message: `Up to ${MAX} orders at a time` });
    const out = await sendBulk({ tenantId: req.tenantId, ids, message: req.body?.message, date: req.body?.date || null });
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'whatsapp.bulk', entityType: 'order', entityId: null, newValue: { message: req.body?.message, orders: ids.length, sent: out.sent } }).catch(() => {});
    return res.json({ success: true, ...out });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
    console.error('[WhatsApp] bulk:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t send. Please try again.' });
  }
});

export default router;
