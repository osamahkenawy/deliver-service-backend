import express from 'express';
import { query } from '../lib/database.js';

const router = express.Router();

// In-memory cache (countries rarely change)
let cache = null;
let cacheTime = 0;
const CACHE_TTL = 10 * 60 * 1000; // 10 minutes

// GET /api/countries — list all active countries
router.get('/', async (_req, res) => {
  try {
    const now = Date.now();
    if (cache && now - cacheTime < CACHE_TTL) {
      return res.json({ success: true, data: cache });
    }

    const rows = await query(
      'SELECT id, name, iso, phone_code, flag, region, sort_order FROM countries WHERE is_active = 1 ORDER BY sort_order, name'
    );
    cache = rows;
    cacheTime = now;
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[Countries] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch countries' });
  }
});

export default router;
