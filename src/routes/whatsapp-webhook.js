/**
 * Meta's WhatsApp webhook for each company's own number (release A, lib/whatsapp-inbox.js). Mounted in index.js BEFORE
 * express.json(): the signature is checked on the raw body. Public (Meta calls it), found by the company's secret key in
 * the address; every post must carry X-Hub-Signature-256 made with that company's App secret.
 *   GET  /api/whatsapp/webhook/:key   Meta's check: hub.mode=subscribe and the verify token → the challenge
 *   POST /api/whatsapp/webhook/:key   messages, delivery receipts, template approvals
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import { tenantForKey, signatureOk, handleWebhook, noteBadSignature, clearWebhookError } from '../lib/whatsapp-inbox.js';

// Per company address, not per IP (behind Cloudflare every post comes from a few edge addresses)
const limiter = rateLimit({ windowMs: 60 * 1000, max: 1200, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `wa:${req.params.key}`, validate: false });
// The company first (a cheap lookup), so an unknown address never gets its body read
const company = async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{48}$/.test(String(req.params.key || ''))) return res.sendStatus(404);
    req.waHit = await tenantForKey(req.params.key);
    return req.waHit ? next() : res.sendStatus(404);
  } catch (e) {
    console.error('[WhatsApp] webhook lookup:', e.message);
    return res.sendStatus(500);
  }
};

export function mountWhatsAppWebhook(app) {
  app.get('/api/whatsapp/webhook/:key', limiter, async (req, res) => {
    try {
      const hit = await tenantForKey(req.params.key);
      const wb = hit?.cfg?.webhook;
      if (hit && req.query['hub.mode'] === 'subscribe' && wb?.verify_token && req.query['hub.verify_token'] === wb.verify_token) {
        return res.status(200).type('text/plain').send(String(req.query['hub.challenge'] || ''));
      }
      return res.sendStatus(403);
    } catch (e) {
      console.error('[WhatsApp] webhook check:', e.message);
      return res.sendStatus(500);
    }
  });

  app.post('/api/whatsapp/webhook/:key', company, limiter, express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
    try {
      const hit = req.waHit;
      if (!signatureOk(hit.cfg, req.body, req.get('x-hub-signature-256'))) {
        console.error(`[WhatsApp] webhook: bad signature for tenant ${hit.tenantId}`);
        noteBadSignature(hit.tenantId);
        return res.sendStatus(401);
      }
      // Replies switched off: Meta may still post for a while; nothing is taken (200 so it doesn't retry)
      if (!hit.cfg.webhook?.on) return res.sendStatus(200);
      if (hit.cfg.webhook.error) clearWebhookError(hit.tenantId);
      let body;
      try { body = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
      if (body?.object !== 'whatsapp_business_account') return res.sendStatus(200);
      await handleWebhook(hit.tenantId, hit.cfg, body);
      return res.sendStatus(200);
    } catch (e) {
      // Meta tries again later; repeats are ignored by the message id
      console.error('[WhatsApp] webhook:', e.message);
      return res.sendStatus(500);
    }
  });
}
