/**
 * The company's own names for the order statuses (Settings › Order statuses), per language:
 * settings key 'status_labels' = { "<lang>": { "<status>": "<name>" } }. A status without a name
 * keeps the default. Every signed in user of the company reads them (staff, drivers, merchants:
 * the dashboard and the merchant portal show them); only admins change them.
 *   GET /api/status-labels   { labels, statuses }
 *   PUT /api/status-labels   { labels }   (admin) → { labels } as saved
 */
import express from 'express';
import { query, execute } from '../lib/database.js';
import { logAudit } from '../lib/audit.js';

const router = express.Router();

export const LABEL_STATUSES = ['pending', 'confirmed', 'pickup_assigned', 'assigned', 'accepted', 'picked_up', 'in_transit',
  'delivery_assigned', 'out_for_delivery', 'delivered', 'failed', 'returned', 'cancelled'];
const LANGS = ['en', 'ar', 'es', 'fr', 'hi', 'ja', 'pt', 'sw', 'tl', 'tr', 'ur', 'zh'];
const MAX = 40;

/** Known languages and statuses only, plain text up to 40 characters, empty names dropped */
function clean(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [lang, map] of Object.entries(input)) {
    if (!LANGS.includes(lang) || !map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [status, raw] of Object.entries(map)) {
      if (!LABEL_STATUSES.includes(status)) continue;
      const name = String(raw ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX);
      if (name) (out[lang] ||= {})[status] = name;
    }
  }
  return out;
}

export async function getStatusLabels(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'status_labels'", [tenantId]);
  try { return clean(JSON.parse(row?.value || '{}')); } catch { return {}; }
}

router.get('/', async (req, res) => {
  try {
    return res.json({ success: true, data: { labels: await getStatusLabels(req.tenantId), statuses: LABEL_STATUSES } });
  } catch (e) {
    console.error('[StatusLabels] get:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t load the status names. Try again.' });
  }
});

router.put('/', async (req, res) => {
  if (req.user?.role !== 'admin' && !req.user?.permissions?.platform_owner) {
    return res.status(403).json({ success: false, message: 'Only admins can rename statuses' });
  }
  try {
    const before = await getStatusLabels(req.tenantId);
    const labels = clean(req.body?.labels);
    await execute(
      "INSERT INTO settings (tenant_id, `key`, `value`, `type`) VALUES (?, 'status_labels', ?, 'json') ON DUPLICATE KEY UPDATE `value` = VALUES(`value`), `type` = 'json'",
      [req.tenantId, JSON.stringify(labels)]
    );
    logAudit({ tenantId: req.tenantId, userId: req.user?.id, action: 'settings.status_labels', entityType: 'settings', entityId: null, oldValue: before, newValue: labels }).catch(() => {});
    return res.json({ success: true, data: { labels } });
  } catch (e) {
    console.error('[StatusLabels] save:', e.message);
    return res.status(500).json({ success: false, message: 'Couldn’t save the status names. Try again.' });
  }
});

export default router;
