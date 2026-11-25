/**
 * Dispatch › Chats and the order panel's Chat tab (release A, lib/whatsapp-inbox.js). Mounted at /api/whatsapp/inbox for
 * admins and dispatchers (the rest of /api/whatsapp, the connection, is admin only).
 *   GET  /chats?state=needs_reply|answered|all     the list with counts
 *   GET  /chats/:waId                              one conversation (clears its unread count)
 *   GET  /orders/:orderId                          the conversation of this order's customer
 *   POST /chats/:waId/reply   { text, order_id? }  sent now in the 24 hour window, else waits for the Follow up tap
 *   POST /chats/:waId/done                         nothing to answer
 *   POST /messages/:id/use-location { order_id }   the shared location becomes the order's pin
 *   GET  /media/:id                                a photo, voice note or file the customer sent
 */
import express from 'express';
import { Readable } from 'stream';
import { authMiddleware } from '../middleware/auth.js';
import { listChats, chatDetail, chatForOrder, markRead, markDone, sendReply, useLocation, mediaFor } from '../lib/whatsapp-inbox.js';

const router = express.Router();
router.use(authMiddleware);
const WA = /^\d{8,15}$/;
const fail = (res, e, where) => {
  if (e.status) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
  console.error(`[WhatsApp] inbox ${where}:`, e.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
};

router.get('/chats', async (req, res) => {
  try {
    const state = ['needs_reply', 'answered', 'all'].includes(req.query.state) ? req.query.state : 'needs_reply';
    return res.json({ success: true, data: await listChats(req.tenantId, { state, limit: req.query.limit }) });
  } catch (e) { return fail(res, e, 'list'); }
});

router.get('/chats/:waId', async (req, res) => {
  try {
    if (!WA.test(req.params.waId)) return res.status(400).json({ success: false, message: 'Bad number' });
    const data = await chatDetail(req.tenantId, req.params.waId);
    await markRead(req.tenantId, req.params.waId);
    return res.json({ success: true, data });
  } catch (e) { return fail(res, e, 'chat'); }
});

router.get('/orders/:orderId', async (req, res) => {
  try {
    const data = await chatForOrder(req.tenantId, Number(req.params.orderId));
    if (!data) return res.status(404).json({ success: false, message: 'Order not found' });
    if (data.wa_id) await markRead(req.tenantId, data.wa_id);
    return res.json({ success: true, data });
  } catch (e) { return fail(res, e, 'order chat'); }
});

router.post('/chats/:waId/reply', async (req, res) => {
  try {
    if (!WA.test(req.params.waId)) return res.status(400).json({ success: false, message: 'Bad number' });
    const out = await sendReply(req.tenantId, req.params.waId, { text: req.body?.text, orderId: Number(req.body?.order_id) || null, userId: req.user?.id });
    return res.json({ success: true, data: { ...out, chat: await chatDetail(req.tenantId, req.params.waId) } });
  } catch (e) { return fail(res, e, 'reply'); }
});

router.post('/chats/:waId/done', async (req, res) => {
  try {
    if (!WA.test(req.params.waId)) return res.status(400).json({ success: false, message: 'Bad number' });
    await markDone(req.tenantId, req.params.waId, req.user?.id);
    return res.json({ success: true });
  } catch (e) { return fail(res, e, 'done'); }
});

router.post('/messages/:id/use-location', async (req, res) => {
  try {
    const out = await useLocation(req.tenantId, Number(req.params.id), Number(req.body?.order_id), req.user?.id);
    return res.json({ success: true, data: out });
  } catch (e) { return fail(res, e, 'use location'); }
});

router.get('/media/:id', async (req, res) => {
  try {
    const m = await mediaFor(req.tenantId, Number(req.params.id));
    if (!m) return res.status(404).json({ success: false, message: 'Not found' });
    if (m.tooBig) return res.status(413).json({ success: false, code: 'TOO_BIG', message: 'This file is too big to open here. Ask the customer to send it smaller.' });
    // Pictures, sound, video and PDF open in the page; anything else downloads (never rendered as a page)
    const inline = /^(image\/(jpeg|png|webp)|audio\/|video\/|application\/pdf$)/.test(m.type);
    res.set('Content-Type', inline ? m.type : 'application/octet-stream');
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('Content-Disposition', inline ? 'inline' : 'attachment');
    res.set('X-Content-Type-Options', 'nosniff');
    return Readable.fromWeb(m.body).on('error', () => res.destroy()).pipe(res);
  } catch (e) { return fail(res, e, 'media'); }
});

export default router;
