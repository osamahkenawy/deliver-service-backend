/**
 * The join link's public calls (release 1.9c-a, D42; lib/driver-join.js), mounted at /api/public/join by routes/public-api.js
 * (behind its limiter). No sign in: the WhatsApp code gives a join token, which every later call carries.
 *   GET  /:slug                 the company (name, logo, the papers for its country, paused)
 *   POST /:slug/code            { name, phone, lang }        send a 6 digit code on WhatsApp
 *   POST /:slug/check           { phone, code, name, lang }  the code; answers { token, request }
 *   GET  /:slug/request         (X-Join-Token)               the request as saved
 *   PUT  /:slug/request         (X-Join-Token) details; { submit: true } sends it to the team
 *   POST /:slug/papers          (X-Join-Token) multipart: file, doc_type, doc_number, expiry_date
 */
import express from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import rateLimit from 'express-rate-limit';
import { companyBySlug, sendJoinCode, checkJoinCode, readToken, requestView, saveDetails, savePaper, JoinError, ensureJoinSchema } from '../lib/driver-join.js';

const router = express.Router();

const DIR = path.join(path.resolve('uploads'), 'driver-join');
const EXT = /\.(jpg|jpeg|png|webp|pdf)$/i;
const MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => { try { fs.mkdirSync(DIR, { recursive: true }); cb(null, DIR); } catch (e) { cb(e); } },
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!EXT.test(file.originalname) || (file.mimetype && !MIME.has(file.mimetype.toLowerCase()))) return cb(new JoinError(400, 'BAD_FILE', 'A photo (JPG, PNG, WEBP) or a PDF only'));
    return cb(null, true);
  },
});

// Codes cost a WhatsApp message: 10 asks per 15 minutes per visitor on top of the per number limits
const codeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  message: { success: false, code: 'TOO_MANY', message: 'Too many tries. Please try again later.' } });

const fail = (res, err, what) => {
  if (err instanceof JoinError) return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...err.extra });
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ success: false, code: 'TOO_BIG', message: 'The file is over 8 MB' });
  console.error(`[Join] ${what} error:`, err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
};
const tokenOf = (req) => req.get('x-join-token') || req.body?.token || '';

router.get('/:slug', async (req, res) => {
  try {
    await ensureJoinSchema();
    const c = await companyBySlug(req.params.slug);
    return res.json({ success: true, data: { name: c.name, logo: c.logo, country: c.country, papers: c.papers, paused: c.paused } });
  } catch (err) { return fail(res, err, 'company'); }
});

router.post('/:slug/code', codeLimiter, async (req, res) => {
  try {
    const c = await companyBySlug(req.params.slug);
    const r = await sendJoinCode(c, { phone: req.body?.phone, name: req.body?.name, lang: req.body?.lang });
    return res.json({ success: true, data: r });
  } catch (err) { return fail(res, err, 'code'); }
});

router.post('/:slug/check', codeLimiter, async (req, res) => {
  try {
    const c = await companyBySlug(req.params.slug);
    if (c.paused) throw new JoinError(403, 'PAUSED', 'This company is not taking new drivers right now');
    const r = await checkJoinCode(c, { phone: req.body?.phone, code: req.body?.code, name: req.body?.name, lang: req.body?.lang });
    return res.json({ success: true, data: r });
  } catch (err) { return fail(res, err, 'check'); }
});

router.get('/:slug/request', async (req, res) => {
  try {
    const c = await companyBySlug(req.params.slug);
    const id = readToken(tokenOf(req), c.id);
    const view = await requestView(c.id, id);
    if (!view) throw new JoinError(404, 'NOT_FOUND', 'Start again from the link');
    return res.json({ success: true, data: publicView(view) });
  } catch (err) { return fail(res, err, 'request'); }
});

router.put('/:slug/request', async (req, res) => {
  try {
    const c = await companyBySlug(req.params.slug);
    const id = readToken(tokenOf(req), c.id);
    const { full_name, vehicle_type, vehicle_plate, works_as, email, language, submit } = req.body || {};
    const body = Object.fromEntries(Object.entries({ full_name, vehicle_type, vehicle_plate, works_as, email, language }).filter(([, v]) => v !== undefined));
    const view = await saveDetails(c, id, { ...body, submit: !!submit });
    return res.json({ success: true, data: publicView(view) });
  } catch (err) { return fail(res, err, 'details'); }
});

router.post('/:slug/papers', (req, res) => {
  upload.single('file')(req, res, async (upErr) => {
    const drop = () => { if (req.file) fs.unlink(req.file.path, () => {}); };
    try {
      if (upErr) throw upErr;
      const c = await companyBySlug(req.params.slug);
      const id = readToken(tokenOf(req), c.id);
      if (!req.file) throw new JoinError(400, 'NO_FILE', 'Add a photo or a PDF of the paper');
      const view = await savePaper(c, id, { doc_type: req.body?.doc_type, doc_number: req.body?.doc_number, expiry_date: req.body?.expiry_date,
        file_url: `/uploads/driver-join/${req.file.filename}`, file_name: req.file.originalname });
      return res.json({ success: true, data: publicView(view) });
    } catch (err) { drop(); return fail(res, err, 'paper'); }
  });
});

/** What the driver sees of their own request (no team notes, no decision details) */
function publicView(v) {
  return {
    id: v.id, full_name: v.full_name, phone: v.phone, email: v.email, vehicle_type: v.vehicle_type, vehicle_plate: v.vehicle_plate,
    works_as: v.works_as, status: v.status, ask_papers: v.ask_papers, note_to_driver: v.note_to_driver,
    papers: v.papers.map(p => ({ doc_type: p.doc_type, doc_number: p.doc_number, expiry_date: p.expiry_date, file_name: p.file_name })),
  };
}

export default router;
