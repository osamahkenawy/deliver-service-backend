/**
 * statements-public.js: GET /api/statements/public/:token, a shipper's statement PDF from the link sent on WhatsApp
 * (lib/statement-links.js; Velora, Nov 19 2026). No sign in: the token is the key; a link works for 30 days.
 */
import express from 'express';
import { statementPdfByToken } from '../lib/statement-links.js';
import { shipperPdfByToken } from '../lib/shipper-orders.js';
import { disposition } from '../lib/download-name.js';

const router = express.Router();

// GET /api/statements/public/orders/:token — a shipper's orders PDF from the link sent on WhatsApp (Orders › By shipper,
// lib/shipper-orders.js, Nov 21 2026): the orders the link was made for, each as it is now. Works for 30 days.
router.get('/orders/:token', async (req, res) => {
  try {
    const out = await shipperPdfByToken(req.params.token);
    if (!out) return res.status(404).type('text/plain').send('This orders link has ended or is not right. Ask the company for a new one.');
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', disposition(out.stem, 'pdf', 'orders').replace(/^attachment/, 'inline'));
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Robots-Tag', 'noindex');
    return res.send(out.pdf);
  } catch (err) {
    console.error('[Statements] public orders PDF:', err.message);
    return res.status(500).type('text/plain').send('Could not make the orders sheet. Try again later.');
  }
});

router.get('/:token', async (req, res) => {
  try {
    const out = await statementPdfByToken(req.params.token);
    if (!out) return res.status(404).type('text/plain').send('This statement link has ended or is not right. Ask the company for a new one.');
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="${out.name}"`);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Robots-Tag', 'noindex');
    return res.send(out.pdf);
  } catch (err) {
    console.error('[Statements] public PDF:', err.message);
    return res.status(500).type('text/plain').send('Could not make the statement. Try again later.');
  }
});

export default router;
