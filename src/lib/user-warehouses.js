/**
 * user-warehouses.js — dispatchers limited to some warehouses (release 1.4b, decision D14) and the Dispatch
 * warehouse switcher's server filter.
 *
 * user_warehouses (user_id, warehouse_id): a team member with rows here works with those warehouses only. No rows
 * (and every admin) = all warehouses, as before. Settings › Users sets them (PUT /settings/users/:id warehouse_ids).
 *
 * What a limited person sees: orders at one of their warehouses or sent from one, and orders tied to no warehouse
 * at all (most orders have none until the nearest warehouse is picked for new orders, decision D15, phase 12);
 * never the orders of another warehouse. The switcher (?warehouse_id=) narrows to one warehouse: orders at it or
 * sent from it; a limited person can only pick one of theirs.
 */
import { query, execute } from './database.js';
import { ensureWarehouseSchema, warehouseColumnsReady, pickupColumnsReady } from './warehouses.js';

let ready = null;
export function ensureUserWarehouses() {
  if (!ready) {
    ready = execute(`
      CREATE TABLE IF NOT EXISTS user_warehouses (
        user_id      INT NOT NULL,
        tenant_id    INT NOT NULL,
        warehouse_id INT NOT NULL,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, warehouse_id),
        INDEX idx_uw_tenant (tenant_id, user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `).then(() => true).catch((err) => { ready = null; console.error('[DB] user_warehouses:', err.message); return false; });
  }
  return ready;
}

/** The warehouse ids a team member is limited to ([] = all) */
export async function userWarehouseIds(tenantId, userId) {
  if (!(await ensureUserWarehouses())) return [];
  return (await query('SELECT warehouse_id FROM user_warehouses WHERE tenant_id = ? AND user_id = ? ORDER BY warehouse_id', [tenantId, userId]))
    .map(r => r.warehouse_id);
}

/** A request's limit: null (all warehouses) or the list of ids. Admins are never limited. Kept on the request. */
export async function scopeOf(req) {
  if (req._warehouseScope !== undefined) return req._warehouseScope;
  let scope = null;
  if (req.user && req.user.role !== 'admin' && !req.user.permissions?.platform_owner) {
    const ids = await userWarehouseIds(req.tenantId, req.user.id);
    scope = ids.length ? ids : null;
  }
  req._warehouseScope = scope;
  return scope;
}

export class ScopeError extends Error {
  constructor() { super('Choose one of your warehouses'); this.status = 403; this.code = 'WAREHOUSE_NOT_YOURS'; }
}

/**
 * SQL to append to a WHERE on orders (alias a): the request's limit, and the switcher's warehouse when picked
 * (picked: one of the company's, and of the person's when limited, else ScopeError). '' when neither applies.
 */
export async function warehouseFilter(req, picked = req.query?.warehouse_id, a = 'o') {
  const scope = await scopeOf(req);
  const one = parseInt(picked, 10) || null;
  if (!scope && !one) return { sql: '', params: [] };
  await ensureWarehouseSchema();
  const cols = [warehouseColumnsReady() ? `${a}.warehouse_id` : null, pickupColumnsReady() ? `${a}.pickup_warehouse_id` : null].filter(Boolean);
  if (!cols.length) return { sql: '', params: [] };
  if (one) {
    if (scope && !scope.includes(one)) throw new ScopeError();
    return { sql: ` AND (${cols.map(c => `${c} = ?`).join(' OR ')})`, params: cols.map(() => one) };
  }
  const list = scope.map(() => '?').join(',');
  return {
    sql: ` AND ((${cols.map(c => `${c} IS NULL`).join(' AND ')}) OR ${cols.map(c => `${c} IN (${list})`).join(' OR ')})`,
    params: cols.flatMap(() => scope),
  };
}

/** Is this order one the request may see? (true when the person is not limited) */
export async function orderInScope(req, orderId) {
  const scope = await scopeOf(req);
  if (!scope) return true;
  const f = await warehouseFilter(req, null);
  const [row] = await query(`SELECT o.id FROM orders o WHERE o.id = ? AND o.tenant_id = ?${f.sql}`, [orderId, req.tenantId, ...f.params]);
  return !!row;
}

/** Settings › Users: replace a team member's warehouses ([] = all). Ids must be this company's warehouses. */
export async function setUserWarehouses(tenantId, userId, ids) {
  if (!(await ensureUserWarehouses())) throw new Error('user_warehouses is missing');
  await ensureWarehouseSchema();
  const want = [...new Set((Array.isArray(ids) ? ids : []).map(v => parseInt(v, 10)).filter(Boolean))];
  if (want.length) {
    const found = await query(`SELECT id FROM warehouses WHERE tenant_id = ? AND id IN (${want.map(() => '?').join(',')})`, [tenantId, ...want]);
    if (found.length !== want.length) return { error: 'Choose your company\'s warehouses' };
  }
  await execute('DELETE FROM user_warehouses WHERE tenant_id = ? AND user_id = ?', [tenantId, userId]);
  for (const w of want) await execute('INSERT INTO user_warehouses (user_id, tenant_id, warehouse_id) VALUES (?, ?, ?)', [userId, tenantId, w]);
  return { ids: want };
}

/** Every team member's warehouses, for the Users list: { user_id: [ids] } */
export async function warehousesByUser(tenantId) {
  if (!(await ensureUserWarehouses())) return {};
  const out = {};
  for (const r of await query('SELECT user_id, warehouse_id FROM user_warehouses WHERE tenant_id = ? ORDER BY warehouse_id', [tenantId])) {
    (out[r.user_id] = out[r.user_id] || []).push(r.warehouse_id);
  }
  return out;
}
