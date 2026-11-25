/**
 * Super admins, and the companies a limited one may see (System › Super admins; lib/super-admin-scope.js has the
 * rules). Owner, Nov 23 2026: "create a superadmin user this superadmin user can see only the companies that [the
 * owner] will assign it to him". Only a full super admin calls these: the scope gate refuses limited logins before
 * they get here, and fullOnly checks again.
 *
 *   GET    /console/team                 every super admin, with the companies of the limited ones
 *   GET    /console/team/companies       every company to choose from
 *   POST   /console/team                 add a limited super admin { full_name, email, password, company_ids }
 *   PUT    /console/team/:id             a limited one { full_name?, password?, is_active? }
 *   PUT    /console/team/:id/companies   a limited one's companies { company_ids }
 *   DELETE /console/team/:id             remove a limited one (their audit log rows stay)
 *
 * Full super admins are never changed here. The password is chosen by the person adding (it is never sent back);
 * the new login signs in at /super-admin/login with the email.
 */
import express from 'express';
import bcrypt from 'bcryptjs';
import pool, { query } from '../lib/database.js';
import { verifySuperAdmin, logAudit } from './super-admin-enhanced.js';
import { validatePassword } from '../lib/validation.js';
import { ensureScopeSchema, scopeOf } from '../lib/super-admin-scope.js';

const router = express.Router();

async function fullOnly(req, res, next) {
  try {
    await ensureScopeSchema();
    const s = await scopeOf(req.superAdmin.id);
    if (s.limited) return res.status(403).json({ success: false, error: 'Only a full super admin can do this.' });
    return next();
  } catch (err) {
    console.error('[SA team] check:', err.message);
    return res.status(500).json({ success: false, error: 'Could not check your access' });
  }
}
const guard = [verifySuperAdmin, fullOnly];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const cleanName = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 255);
const cleanIds = (v) => [...new Set((Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 5000);

/** The ids of these that are real companies */
async function realCompanies(ids) {
  if (!ids.length) return [];
  const rows = await query('SELECT id FROM tenants WHERE id IN (?)', [ids]);
  return rows.map((r) => Number(r.id));
}

/** A limited super admin by id, or null (full ones are never returned: they are not changed here) */
async function limitedAdmin(id) {
  const [a] = await query('SELECT id, full_name, username, email, is_active, limited FROM super_admins WHERE id = ?', [id]);
  return a && Number(a.limited) ? a : null;
}

async function setCompanies(conn, adminId, ids, by) {
  await conn.query('DELETE FROM super_admin_companies WHERE admin_id = ?', [adminId]);
  if (ids.length) {
    await conn.query('INSERT INTO super_admin_companies (admin_id, tenant_id, added_by) VALUES ?', [ids.map((t) => [adminId, t, by])]);
  }
}

async function inTransaction(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    try { await conn.rollback(); } catch { /* the error below is the one that matters */ }
    throw err;
  } finally {
    conn.release();
  }
}

const fail = (res, where, err) => {
  console.error(`[SA team] ${where}:`, err.message);
  return res.status(500).json({ success: false, error: 'That did not work. Try again.' });
};

router.get('/console/team', ...guard, async (req, res) => {
  try {
    const admins = await query(
      'SELECT id, full_name, username, email, limited, is_active, last_login, created_at FROM super_admins ORDER BY limited ASC, created_at ASC');
    const links = await query(
      `SELECT sac.admin_id, t.id, t.name, t.city, t.country
         FROM super_admin_companies sac JOIN tenants t ON t.id = sac.tenant_id
        ORDER BY t.name`);
    const by = new Map();
    for (const l of links) {
      if (!by.has(l.admin_id)) by.set(l.admin_id, []);
      by.get(l.admin_id).push({ id: l.id, name: l.name, city: l.city, country: l.country });
    }
    res.set('Cache-Control', 'private, no-cache');
    res.json({
      success: true,
      me: req.superAdmin.id,
      data: admins.map((a) => ({
        id: a.id, full_name: a.full_name, username: a.username, email: a.email,
        limited: !!Number(a.limited), is_active: !!Number(a.is_active), last_login: a.last_login, created_at: a.created_at,
        companies: Number(a.limited) ? (by.get(a.id) || []) : null,
      })),
    });
  } catch (err) { fail(res, 'list', err); }
});

router.get('/console/team/companies', ...guard, async (_req, res) => {
  try {
    const rows = await query('SELECT id, name, city, country, status FROM tenants ORDER BY name ASC LIMIT 5000');
    res.set('Cache-Control', 'private, no-cache');
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 'companies', err); }
});

router.post('/console/team', ...guard, async (req, res) => {
  try {
    const fullName = cleanName(req.body?.full_name);
    const email = String(req.body?.email ?? '').trim().toLowerCase().slice(0, 255);
    const password = req.body?.password;
    if (!fullName) return res.status(400).json({ success: false, error: 'Write their name' });
    if (!EMAIL.test(email) || email.length > 100) return res.status(400).json({ success: false, error: 'Write a valid email' });
    const pw = validatePassword(password);
    if (!pw.ok) return res.status(400).json({ success: false, error: pw.message });
    const ids = await realCompanies(cleanIds(req.body?.company_ids));

    const [taken] = await query('SELECT id FROM super_admins WHERE username = ? OR email = ? LIMIT 1', [email, email]);
    if (taken) return res.status(409).json({ success: false, error: 'This email already has a super admin login' });

    const hash = await bcrypt.hash(password, 12);
    const id = await inTransaction(async (conn) => {
      const [r] = await conn.query(
        'INSERT INTO super_admins (username, email, password, full_name, is_active, limited) VALUES (?, ?, ?, ?, 1, 1)',
        [email, email, hash, fullName]);
      await setCompanies(conn, r.insertId, ids, req.superAdmin.id);
      return r.insertId;
    });
    await logAudit(req, 'limited_admin_added', 'super_admin', id, { email, companies: ids });
    res.status(201).json({ success: true, data: { id, full_name: fullName, email, companies: ids.length } });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ success: false, error: 'This email already has a super admin login' });
    fail(res, 'add', err);
  }
});

router.put('/console/team/:id/companies', ...guard, async (req, res) => {
  try {
    const a = await limitedAdmin(parseInt(req.params.id, 10) || 0);
    if (!a) return res.status(404).json({ success: false, error: 'Not found' });
    const ids = await realCompanies(cleanIds(req.body?.company_ids));
    await inTransaction((conn) => setCompanies(conn, a.id, ids, req.superAdmin.id));
    await logAudit(req, 'limited_admin_companies', 'super_admin', a.id, { companies: ids });
    res.json({ success: true, data: { id: a.id, companies: ids.length } });
  } catch (err) { fail(res, 'companies', err); }
});

router.put('/console/team/:id', ...guard, async (req, res) => {
  try {
    const a = await limitedAdmin(parseInt(req.params.id, 10) || 0);
    if (!a) return res.status(404).json({ success: false, error: 'Not found' });
    const sets = [];
    const params = [];
    const changed = [];
    if (req.body?.full_name !== undefined) {
      const name = cleanName(req.body.full_name);
      if (!name) return res.status(400).json({ success: false, error: 'Write their name' });
      sets.push('full_name = ?'); params.push(name); changed.push('name');
    }
    let endSessions = false;
    if (req.body?.is_active !== undefined) {
      sets.push('is_active = ?'); params.push(req.body.is_active ? 1 : 0); changed.push(req.body.is_active ? 'switched_on' : 'switched_off');
      if (!req.body.is_active) endSessions = true;
    }
    if (req.body?.password !== undefined) {
      const pw = validatePassword(req.body.password);
      if (!pw.ok) return res.status(400).json({ success: false, error: pw.message });
      sets.push('password = ?'); params.push(await bcrypt.hash(req.body.password, 12)); changed.push('password');
      endSessions = true;
    }
    // A new password or switching off ends the sessions they have (the scope gate refuses tokens made before this second)
    if (endSessions) { sets.push('sessions_after = ?'); params.push(Math.floor(Date.now() / 1000)); }
    if (!sets.length) return res.status(400).json({ success: false, error: 'Nothing to change' });
    params.push(a.id);
    await pool.query(`UPDATE super_admins SET ${sets.join(', ')} WHERE id = ? AND limited = 1`, params);
    await logAudit(req, 'limited_admin_changed', 'super_admin', a.id, { changed });
    res.json({ success: true });
  } catch (err) { fail(res, 'change', err); }
});

router.delete('/console/team/:id', ...guard, async (req, res) => {
  try {
    const a = await limitedAdmin(parseInt(req.params.id, 10) || 0);
    if (!a) return res.status(404).json({ success: false, error: 'Not found' });
    await inTransaction(async (conn) => {
      await conn.query('DELETE FROM super_admin_companies WHERE admin_id = ?', [a.id]);
      await conn.query('DELETE FROM super_admins WHERE id = ? AND limited = 1', [a.id]);
    });
    await logAudit(req, 'limited_admin_removed', 'super_admin', a.id, { email: a.email });
    res.json({ success: true });
  } catch (err) { fail(res, 'remove', err); }
});

export default router;
