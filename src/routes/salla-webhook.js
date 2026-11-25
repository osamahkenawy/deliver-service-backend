/**
 * Salla's calls to Traseallo (release I5, docs/integrations-2026-11/SALLA.md). Public (Salla calls them), mounted in
 * index.js BEFORE express.json(): the webhook is signed on the raw body.
 *
 *   POST /api/salla/webhook     every Salla event for stores with our app (X-Salla-Signature: HMAC SHA256 of the body
 *                               with the app's webhook secret). 200 when handled or not ours; 500 makes Salla send it again
 *   POST /api/salla/onboarding  the install step's function: { merchant, code } → the company's name, or why the code is
 *                               refused (in Arabic and English, shown under the field). Links nothing by itself
 *                               (lib/integrations/salla-events.js claimCode)
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import { signatureOk, sallaConfig } from '../lib/integrations/salla.js';
import { handleSallaEvent, claimCode } from '../lib/integrations/salla-events.js';

// Behind Cloudflare, Salla's posts come from a few addresses: generous, it only stops floods
const hookLimiter = rateLimit({ windowMs: 60 * 1000, max: 2000, standardHeaders: true, legacyHeaders: false, validate: false });
// The install step: each try is a code guess, so it is kept small per store and per address
const stepLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, validate: false,
  keyGenerator: (req) => `salla-step:${req.ip}:${Number(req.body?.merchant) || 0}`,
  handler: (_req, res) => res.status(429).json({ success: false, code: 'TOO_MANY',
    message: 'Too many tries. Wait 10 minutes and try again.', message_ar: 'محاولات كثيرة. انتظر 10 دقائق وحاول مرة ثانية.' }),
});

const stepIpLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false, validate: false });

const WHY = {
  FORMAT: ['The code looks like TRS-XXXX-XXXX. Check it with your delivery company.', 'الرمز يكون بهذا الشكل TRS-XXXX-XXXX. تأكد منه مع شركة التوصيل.'],
  UNKNOWN: ['This code is not right or was replaced. Ask your delivery company for the code again.', 'الرمز غير صحيح أو تم تغييره. اطلب الرمز من شركة التوصيل مرة ثانية.'],
  USED: ['This code is linked to another store. Ask your delivery company for a new code.', 'هذا الرمز مربوط بمتجر ثاني. اطلب رمز جديد من شركة التوصيل.'],
};

export function mountSallaWebhook(app) {
  app.post('/api/salla/webhook', hookLimiter, express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
    if (!sallaConfig().webhookSecret) return res.sendStatus(503);
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!signatureOk(raw, req.get('x-salla-signature'))) {
      console.warn(`[Salla] webhook: bad or missing signature (${req.get('x-salla-security-strategy') || 'no strategy'})`);
      return res.sendStatus(401);
    }
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return res.sendStatus(400); }
    try {
      const done = await handleSallaEvent(body);
      if (!['ignored', 'not_ours'].includes(done)) console.log(`[Salla] ${body.event} store ${body.merchant}: ${done}`);
      return res.status(200).json({ success: true });
    } catch (e) {
      // Salla sends it again in about 5 minutes; every handler is safe to run twice
      console.error(`[Salla] ${body?.event} store ${body?.merchant}:`, e.message);
      return res.sendStatus(500);
    }
  });

  app.post('/api/salla/onboarding', stepIpLimiter, express.json({ limit: '20kb' }), stepLimiter, async (req, res) => {
    try {
      const merchant = Number(req.body?.merchant) || null;
      if (!merchant) return res.status(400).json({ success: false, code: 'NO_STORE', message: 'No store', message_ar: 'لا يوجد متجر' });
      const r = await claimCode(merchant, req.body?.code);
      if (r.ok) {
        return res.json({ success: true, company: r.company, linked: !!r.linked,
          message: `Linked with ${r.company}. Shipments you create with Traseallo go to them.`,
          message_ar: `تم الربط مع ${r.company}. الشحنات اللي تنشئها مع Traseallo توصل لهم مباشرة.` });
      }
      const [en, ar] = WHY[r.reason] || WHY.UNKNOWN;
      return res.status(422).json({ success: false, code: r.reason, message: en, message_ar: ar });
    } catch (e) {
      console.error('[Salla] onboarding:', e.message);
      return res.status(500).json({ success: false, code: 'SERVER', message: 'Traseallo could not check the code. Try again.',
        message_ar: 'ما قدرنا نتحقق من الرمز. حاول مرة ثانية.' });
    }
  });
}
