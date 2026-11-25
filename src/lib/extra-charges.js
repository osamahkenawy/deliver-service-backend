/**
 * Extra charges (release 1.6c, COURIER-CLIENT-GAP C1, decisions D79 to D81).
 *
 * A company keeps a short list of extra charges (Pricing › Extra charges), each a name and an amount in its
 * currency. A dispatcher picks one on an order (the New order sheet, or the order panel later) and it is added
 * to the order's delivery fee as a named line (D79: one fee per order). The order keeps each extra's name and
 * amount as they were when it was added, so changing the list later doesn't change past orders.
 *
 * - The starter list (D81): Extra floor (no lift), Waiting over 15 minutes, Outside our areas, Return trip, in
 *   the company's language, with no amounts. A charge with no amount can't be picked.
 * - Changing an order's extras (D80): admins and dispatchers, while the order's invoice is unpaid and the order
 *   isn't in a merchant payout or cancelled. Orders are invoiced early (when confirmed or assigned), so the
 *   unpaid invoice is brought in line: its delivery line is the fee before extras, and each extra is its own line.
 * - A charge taken off the list is archived, never deleted: orders keep their lines.
 */
import pool, { query, execute } from './database.js';
import { getFinancialConfig, computeOrderFinancials } from './financial.js';
import { ensureFeePayerSchema, followFee } from './fee-payer.js';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const MAX_NAME = 80;
export const MAX_DESCRIPTION = 160;
export const MAX_EXTRAS = 30;

export class ExtraChargeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let ready = null;
export function ensureExtraChargeSchema() {
  if (!ready) {
    ready = (async () => {
      await execute(`CREATE TABLE IF NOT EXISTS extra_charges (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        name VARCHAR(80) NOT NULL,
        description VARCHAR(160) NULL,
        amount DECIMAL(10,2) NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        sort_order INT NOT NULL DEFAULT 0,
        archived_at DATETIME NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_xc_tenant (tenant_id, archived_at)
      )`);
      await execute(`CREATE TABLE IF NOT EXISTS order_extra_charges (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id INT NOT NULL,
        order_id INT NOT NULL,
        extra_charge_id INT NULL,
        name VARCHAR(80) NOT NULL,
        amount DECIMAL(10,2) NOT NULL,
        added_by INT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_oxc_order (tenant_id, order_id)
      )`);
      // An invoice's line for an order's extra (so the line can follow the extra)
      const cols = await query("SHOW COLUMNS FROM invoice_items LIKE 'order_extra_id'");
      if (!cols.length) await execute('ALTER TABLE invoice_items ADD COLUMN order_extra_id INT NULL DEFAULT NULL');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// The starter list (D81) in the company's language. [name, what it is for]
const STARTER = {
  en: [['Extra floor, no lift', 'Stairs above the second floor'], ['Waiting over 15 minutes', 'The driver waited at the door'],
    ['Outside our areas', 'A drop off beyond our delivery areas'], ['Return trip', 'The parcel goes back to the shipper']],
  ar: [['طابق إضافي بلا مصعد', 'درج فوق الطابق الثاني'], ['انتظار أكثر من 15 دقيقة', 'انتظر السائق عند الباب'],
    ['خارج مناطقنا', 'توصيل خارج مناطق التوصيل لدينا'], ['رحلة إرجاع', 'تعود الشحنة إلى التاجر']],
  fr: [['Étage sans ascenseur', 'Escaliers après le deuxième étage'], ['Attente de plus de 15 minutes', 'Le livreur a attendu à la porte'],
    ['Hors de nos zones', 'Une livraison hors de nos zones'], ['Trajet retour', 'Le colis retourne au marchand']],
  es: [['Piso extra sin ascensor', 'Escaleras por encima del segundo piso'], ['Espera de más de 15 minutos', 'El repartidor esperó en la puerta'],
    ['Fuera de nuestras zonas', 'Una entrega fuera de nuestras zonas'], ['Viaje de devolución', 'El paquete vuelve al comercio']],
  pt: [['Andar extra sem elevador', 'Escadas acima do segundo andar'], ['Espera de mais de 15 minutos', 'O entregador esperou na porta'],
    ['Fora das nossas áreas', 'Uma entrega fora das nossas áreas'], ['Viagem de devolução', 'A encomenda volta ao lojista']],
  tr: [['Asansörsüz ek kat', 'İkinci katın üstünde merdiven'], ['15 dakikadan uzun bekleme', 'Sürücü kapıda bekledi'],
    ['Bölgelerimizin dışında', 'Teslimat bölgelerimizin dışında bir teslimat'], ['İade seferi', 'Paket satıcıya geri döner']],
  ur: [['اضافی منزل، لفٹ نہیں', 'دوسری منزل سے اوپر سیڑھیاں'], ['15 منٹ سے زیادہ انتظار', 'ڈرائیور نے دروازے پر انتظار کیا'],
    ['ہمارے علاقوں سے باہر', 'ہمارے ڈیلیوری علاقوں سے باہر ڈیلیوری'], ['واپسی کا سفر', 'پارسل مرچنٹ کو واپس جاتا ہے']],
  hi: [['अतिरिक्त मंज़िल, लिफ़्ट नहीं', 'दूसरी मंज़िल से ऊपर सीढ़ियाँ'], ['15 मिनट से ज़्यादा इंतज़ार', 'ड्राइवर ने दरवाज़े पर इंतज़ार किया'],
    ['हमारे क्षेत्रों से बाहर', 'हमारे डिलीवरी क्षेत्रों से बाहर डिलीवरी'], ['वापसी यात्रा', 'पार्सल व्यापारी को वापस जाता है']],
  ja: [['エレベーターなしの階上配達', '3階以上の階段'], ['15分を超える待機', 'ドライバーが玄関で待機'],
    ['配達エリア外', '当社の配達エリア外への配達'], ['返送', '荷物を加盟店へ返送']],
  zh: [['无电梯加层', '二楼以上走楼梯'], ['等待超过 15 分钟', '司机在门口等候'],
    ['超出配送区域', '送往我们配送区域以外'], ['退回运送', '包裹退回商家']],
  sw: [['Ghorofa ya ziada bila lifti', 'Ngazi juu ya ghorofa ya pili'], ['Kusubiri zaidi ya dakika 15', 'Dereva alisubiri mlangoni'],
    ['Nje ya maeneo yetu', 'Usafirishaji nje ya maeneo yetu'], ['Safari ya kurudisha', 'Kifurushi kinarudi kwa mfanyabiashara']],
  tl: [['Dagdag na palapag, walang elevator', 'Hagdan lampas sa ikalawang palapag'], ['Paghihintay nang higit 15 minuto', 'Naghintay ang driver sa pinto'],
    ['Labas sa aming mga lugar', 'Paghahatid sa labas ng aming mga lugar'], ['Pagbabalik ng parsela', 'Ibinabalik ang parsela sa merchant']],
};

const seeded = new Set();
/** The starter list, once per company: only when it has never had a charge (archived ones count) */
async function seedStarter(tenantId) {
  if (seeded.has(tenantId)) return;
  const [had] = await query('SELECT COUNT(*) AS n FROM extra_charges WHERE tenant_id = ?', [tenantId]);
  if (Number(had?.n) === 0) {
    // The company's language: Settings › Company's default language (the settings table)
    const [set] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'default_language' LIMIT 1", [tenantId]).catch(() => []);
    const lang = String(set?.value || 'en').replace(/"/g, '').slice(0, 2).toLowerCase();
    const list = STARTER[lang] || STARTER.en;
    const values = list.map(([name, description], i) => [tenantId, name, description, null, 1, i + 1]);
    // Two first visits at once: only one list (the second insert finds the first's rows)
    await execute(
      `INSERT INTO extra_charges (tenant_id, name, description, amount, is_active, sort_order)
       SELECT * FROM (${values.map(() => 'SELECT ? AS a, ? AS b, ? AS c, ? AS d, ? AS e, ? AS f').join(' UNION ALL ')}) s
       WHERE NOT EXISTS (SELECT 1 FROM extra_charges WHERE tenant_id = ?)`,
      [...values.flat(), tenantId]
    );
  }
  seeded.add(tenantId);
}

const chargeOut = (c) => {
  const amount = c.amount == null ? null : round2(c.amount);
  const active = Number(c.is_active) === 1;
  return { id: c.id, name: c.name, description: c.description || '', amount, is_active: active, pickable: active && amount > 0, sort_order: Number(c.sort_order) || 0 };
};

/** The company's list (Pricing › Extra charges, and the chips): archived ones left out */
export async function listCharges(tenantId) {
  await ensureExtraChargeSchema();
  await seedStarter(tenantId);
  const rows = await query(
    'SELECT * FROM extra_charges WHERE tenant_id = ? AND archived_at IS NULL ORDER BY sort_order, id',
    [tenantId]
  );
  return rows.map(chargeOut);
}

/** Checks a charge sent by Pricing: { name, description, amount (blank = not set yet), is_active } */
function cleanCharge(body = {}, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
    if (!name) throw new ExtraChargeError(400, 'NAME_REQUIRED', 'Give the charge a name');
    if (name.length > MAX_NAME) throw new ExtraChargeError(400, 'NAME_TOO_LONG', `Keep the name under ${MAX_NAME} characters`);
    out.name = name;
  }
  if (!partial || body.description !== undefined) {
    out.description = String(body.description ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_DESCRIPTION) || null;
  }
  if (!partial || body.amount !== undefined) {
    const raw = body.amount;
    if (raw === null || raw === undefined || String(raw).trim() === '') out.amount = null;
    else {
      const n = Number(String(raw).replace(',', '.'));
      if (!Number.isFinite(n) || n < 0) throw new ExtraChargeError(400, 'BAD_AMOUNT', 'The amount must be a number, 0 or more');
      if (n > 99999) throw new ExtraChargeError(400, 'BAD_AMOUNT', 'The amount is too large');
      out.amount = round2(n);
    }
  }
  if (!partial || body.is_active !== undefined) out.is_active = body.is_active === false || body.is_active === 0 || body.is_active === '0' ? 0 : 1;
  return out;
}

export async function createCharge(tenantId, body) {
  await ensureExtraChargeSchema();
  await seedStarter(tenantId); // a first visit that adds one keeps the starter list too
  const c = cleanCharge(body);
  const [live] = await query('SELECT COUNT(*) AS n FROM extra_charges WHERE tenant_id = ? AND archived_at IS NULL', [tenantId]);
  if (Number(live?.n) >= MAX_EXTRAS) throw new ExtraChargeError(400, 'TOO_MANY', `A company can keep up to ${MAX_EXTRAS} extra charges`);
  const [last] = await query('SELECT COALESCE(MAX(sort_order), 0) AS m FROM extra_charges WHERE tenant_id = ?', [tenantId]);
  const r = await execute(
    'INSERT INTO extra_charges (tenant_id, name, description, amount, is_active, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
    [tenantId, c.name, c.description, c.amount, c.is_active, (Number(last?.m) || 0) + 1]
  );
  const [row] = await query('SELECT * FROM extra_charges WHERE id = ?', [r.insertId]);
  return chargeOut(row);
}

export async function updateCharge(tenantId, id, body) {
  await ensureExtraChargeSchema();
  const [was] = await query('SELECT * FROM extra_charges WHERE id = ? AND tenant_id = ? AND archived_at IS NULL', [id, tenantId]);
  if (!was) throw new ExtraChargeError(404, 'NOT_FOUND', 'Extra charge not found');
  const c = cleanCharge(body, { partial: true });
  const keys = Object.keys(c);
  if (keys.length) {
    await execute(`UPDATE extra_charges SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ? AND tenant_id = ?`, [...keys.map(k => c[k]), id, tenantId]);
  }
  const [row] = await query('SELECT * FROM extra_charges WHERE id = ?', [id]);
  return { before: chargeOut(was), after: chargeOut(row) };
}

/** Off the list. Archived, not deleted: orders that have it keep their line */
export async function archiveCharge(tenantId, id) {
  await ensureExtraChargeSchema();
  const r = await execute('UPDATE extra_charges SET archived_at = NOW(), is_active = 0 WHERE id = ? AND tenant_id = ? AND archived_at IS NULL', [id, tenantId]);
  if (!r.affectedRows) throw new ExtraChargeError(404, 'NOT_FOUND', 'Extra charge not found');
}

/** The charges that can be picked among ids (on, with an amount), in list order. Unknown ids are an error */
export async function pickable(tenantId, ids) {
  const want = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!want.length) return [];
  if (want.length > MAX_EXTRAS) throw new ExtraChargeError(400, 'TOO_MANY', 'Too many extra charges');
  await ensureExtraChargeSchema();
  const rows = await query(
    'SELECT * FROM extra_charges WHERE tenant_id = ? AND id IN (?) AND archived_at IS NULL ORDER BY sort_order, id',
    [tenantId, want]
  );
  const ok = rows.map(chargeOut).filter(c => c.pickable);
  if (ok.length !== want.length) throw new ExtraChargeError(400, 'EXTRA_NOT_PICKABLE', 'An extra charge is off, has no amount yet, or was removed. Reload and pick again');
  return ok;
}

/** Extras of orders: Map(order_id → [{ id, extra_charge_id, name, amount, added_by_name, created_at }]) */
export async function extrasOf(tenantId, orderIds) {
  const ids = [...new Set((orderIds || []).map(Number).filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;
  await ensureExtraChargeSchema();
  const rows = await query(
    `SELECT x.id, x.order_id, x.extra_charge_id, x.name, x.amount, x.created_at, u.full_name AS added_by_name
     FROM order_extra_charges x LEFT JOIN users u ON u.id = x.added_by
     WHERE x.tenant_id = ? AND x.order_id IN (?) ORDER BY x.id`,
    [tenantId, ids]
  );
  for (const r of rows) {
    const list = out.get(r.order_id) || [];
    list.push({ id: r.id, extra_charge_id: r.extra_charge_id, name: r.name, amount: round2(r.amount), added_by_name: r.added_by_name || null, created_at: r.created_at });
    out.set(r.order_id, list);
  }
  return out;
}

/** Each statement or payout line about an order gets the order's extras ({ name, amount }), when it has any */
export async function attachExtras(tenantId, lines, kinds) {
  const want = lines.filter(l => l.order_id && (!kinds || kinds.includes(l.kind)));
  if (!want.length) return lines;
  let map;
  try { map = await extrasOf(tenantId, want.map(l => l.order_id)); } catch (e) { console.error('[ExtraCharges] attach:', e.message); return lines; }
  for (const l of want) {
    const xs = map.get(Number(l.order_id));
    if (xs?.length) l.extras = xs.map(x => ({ name: x.name, amount: x.amount }));
  }
  return lines;
}

const LIVE_INVOICE = `SELECT id, status, amount_paid, tax_rate, discount_amount FROM invoices
  WHERE order_id = ? AND tenant_id = ? AND COALESCE(invoice_type, 'invoice') = 'invoice' AND status NOT IN ('void', 'cancelled')
  ORDER BY id DESC LIMIT 1`;

/**
 * Why an order's extras can't change now, or null. order: { id, status, merchant_payout_id }.
 * PAID_OUT: in a merchant payout (or settled in the previous system); INVOICE_PAID: its invoice has a payment.
 */
export async function extrasLock(tenantId, order, q = null) {
  if (order.status === 'cancelled') return 'CANCELLED';
  if (order.merchant_payout_id != null) return 'PAID_OUT';
  const run = q ? async (sql, p) => (await q.query(sql, p))[0] : query;
  const [inv] = await run(LIVE_INVOICE, [order.id, tenantId]);
  if (inv && (Number(inv.amount_paid) > 0 || ['paid', 'partially_paid', 'partial'].includes(inv.status))) return 'INVOICE_PAID';
  return null;
}

/**
 * An invoice's lines in step with its order's extras: the delivery line is the fee before extras and each extra
 * is its own line. With totals = true (an unpaid invoice whose order fee changed) the invoice's subtotal, VAT
 * and total follow the order's fee too. q: a connection inside a transaction, or null for the pool.
 */
export async function syncInvoiceExtras(tenantId, invoiceId, orderId, { totals = false, q = null } = {}) {
  await ensureExtraChargeSchema();
  const run = q ? async (sql, p) => (await q.query(sql, p))[0] : query;
  const [order] = await run('SELECT delivery_fee FROM orders WHERE id = ? AND tenant_id = ?', [orderId, tenantId]);
  if (!order) return;
  const xs = await run('SELECT id, name, amount FROM order_extra_charges WHERE tenant_id = ? AND order_id = ? ORDER BY id', [tenantId, orderId]);
  const fee = round2(order.delivery_fee);
  const extrasTotal = round2(xs.reduce((s, x) => s + round2(x.amount), 0));
  const base = round2(fee - extrasTotal);
  if (totals) {
    const [inv] = await run('SELECT tax_rate, discount_amount FROM invoices WHERE id = ? AND tenant_id = ?', [invoiceId, tenantId]);
    if (!inv) return;
    const taxable = Math.max(0, round2(fee - round2(inv.discount_amount)));
    const tax = Number(inv.tax_rate) > 0 ? round2(taxable * Number(inv.tax_rate) / 100) : 0;
    await run('UPDATE invoices SET subtotal = ?, tax_amount = ?, total_amount = ? WHERE id = ? AND tenant_id = ?',
      [fee, tax, round2(taxable + tax), invoiceId, tenantId]);
  }
  await run('DELETE FROM invoice_items WHERE invoice_id = ? AND order_extra_id IS NOT NULL', [invoiceId]);
  // A fee typed below its extras (Edit order) stays one line, as before extras
  const split = xs.length && base >= 0;
  await run("UPDATE invoice_items SET unit_price = ?, total = ? WHERE invoice_id = ? AND item_type = 'delivery'", [split ? base : fee, split ? base : fee, invoiceId]);
  if (!split) return;
  for (const x of xs) {
    await run(
      "INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, total, order_extra_id) VALUES (?, 'custom', ?, 1, ?, ?, ?)",
      [invoiceId, x.name, round2(x.amount), round2(x.amount), x.id]
    );
  }
}

/** After createInvoiceFromOrder: an order made with extras gets its lines split (no-op without extras) */
export async function splitNewInvoice(tenantId, invoiceId, orderId) {
  try {
    await ensureExtraChargeSchema();
    const [has] = await query('SELECT 1 AS y FROM order_extra_charges WHERE tenant_id = ? AND order_id = ? LIMIT 1', [tenantId, orderId]);
    if (has) await syncInvoiceExtras(tenantId, invoiceId, orderId);
  } catch (e) { console.error('[ExtraCharges] invoice lines:', e.message); }
}

/** Saves the extras an order was made with (POST /orders: the fee already includes them) */
export async function saveOrderExtras(tenantId, orderId, charges, userId) {
  if (!charges?.length) return;
  await execute(
    `INSERT INTO order_extra_charges (tenant_id, order_id, extra_charge_id, name, amount, added_by) VALUES ${charges.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`,
    charges.flatMap(c => [tenantId, orderId, c.id, c.name, c.amount, userId || null])
  );
}

/**
 * Adds a charge to an order or takes one off (the order panel): the order's fee, VAT, commission and total move
 * with it, and its unpaid invoice too. One transaction with the order row locked.
 * change: { add: chargeId } or { remove: orderExtraId }. Returns { extra, fee }.
 */
export async function changeOrderExtra(tenantId, orderId, change, userId) {
  await ensureExtraChargeSchema();
  await ensureFeePayerSchema(); // orders.fee_payer and item_price, read below
  const toAdd = change.add != null ? (await pickable(tenantId, [change.add]))[0] : null;
  if (change.add != null && !toAdd) throw new ExtraChargeError(400, 'EXTRA_NOT_PICKABLE', 'Pick an extra charge');
  let config;
  try { config = await getFinancialConfig(tenantId); } catch { config = { commissionPercent: 0, vatEnabled: false, vatRate: 0, applyVatOnDeliveryFee: true, applyVatOnCod: false }; }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const hasPayout = (await conn.query("SHOW COLUMNS FROM orders LIKE 'merchant_payout_id'"))[0].length > 0;
    const [[order]] = await conn.query(
      `SELECT id, status, delivery_fee, discount, cod_amount, fee_payer, item_price${hasPayout ? ', merchant_payout_id' : ''} FROM orders WHERE id = ? AND tenant_id = ? FOR UPDATE`,
      [orderId, tenantId]
    );
    if (!order) throw new ExtraChargeError(404, 'NOT_FOUND', 'Order not found');
    const lock = await extrasLock(tenantId, order, conn);
    if (lock) throw new ExtraChargeError(409, lock, lockMessage(lock));

    let extra;
    let fee = round2(order.delivery_fee);
    if (toAdd) {
      const [[dup]] = await conn.query('SELECT id FROM order_extra_charges WHERE tenant_id = ? AND order_id = ? AND extra_charge_id = ? LIMIT 1', [tenantId, orderId, toAdd.id]);
      if (dup) throw new ExtraChargeError(409, 'ALREADY_ADDED', 'This extra charge is already on the order');
      const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM order_extra_charges WHERE tenant_id = ? AND order_id = ?', [tenantId, orderId]);
      if (Number(n) >= MAX_EXTRAS) throw new ExtraChargeError(400, 'TOO_MANY', 'Too many extra charges on this order');
      const [r] = await conn.query(
        'INSERT INTO order_extra_charges (tenant_id, order_id, extra_charge_id, name, amount, added_by) VALUES (?, ?, ?, ?, ?, ?)',
        [tenantId, orderId, toAdd.id, toAdd.name, toAdd.amount, userId || null]
      );
      extra = { id: r.insertId, extra_charge_id: toAdd.id, name: toAdd.name, amount: toAdd.amount };
      fee = round2(fee + toAdd.amount);
    } else {
      const [[row]] = await conn.query('SELECT id, extra_charge_id, name, amount FROM order_extra_charges WHERE id = ? AND tenant_id = ? AND order_id = ?', [change.remove, tenantId, orderId]);
      if (!row) throw new ExtraChargeError(404, 'NOT_FOUND', 'This extra charge is not on the order');
      extra = { id: row.id, extra_charge_id: row.extra_charge_id, name: row.name, amount: round2(row.amount) };
      fee = Math.max(0, round2(fee - extra.amount));
      if (round2(order.discount) > fee + 0.004) throw new ExtraChargeError(400, 'DISCOUNT_ABOVE_FEE', 'The order’s discount would be more than its fee. Lower the discount first');
      await conn.query('DELETE FROM order_extra_charges WHERE id = ? AND tenant_id = ?', [row.id, tenantId]);
    }

    // The goods price when the customer pays the fee (its cash holds the fee and VAT too: docs/fee-payer-2026-11)
    const goods = order.fee_payer === 'receiver' && order.item_price != null ? round2(order.item_price) : round2(order.cod_amount);
    const fin = computeOrderFinancials({ deliveryFee: fee, discount: round2(order.discount), codAmount: goods, config });
    await conn.query(
      `UPDATE orders SET delivery_fee = ?, total_amount = ?, commission_rate = ?, commission_amount = ?, vat_rate = ?, vat_amount = ?,
              platform_fee = ?, net_payable = ? WHERE id = ? AND tenant_id = ?`,
      [fee, fin.totalAmount, fin.commissionRate, fin.commissionAmount, fin.vatRate, fin.vatAmount, fin.platformFee, fin.netPayable, orderId, tenantId]
    );
    const [[inv]] = await conn.query(LIVE_INVOICE, [orderId, tenantId]);
    if (inv) await syncInvoiceExtras(tenantId, inv.id, orderId, { totals: true, q: conn });
    await conn.commit();
    // The customer pays the fee at the door: the cash follows the new fee and VAT
    await followFee(tenantId, orderId).catch((err) => console.error('[extras] fee payer:', err.message));
    return { extra, fee };
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

export function lockMessage(code) {
  return code === 'CANCELLED' ? 'The order is cancelled'
    : code === 'PAID_OUT' ? 'The order is in a merchant payout, so its fee can’t change'
    : code === 'INVOICE_PAID' ? 'The order’s invoice has a payment, so its fee can’t change'
    : 'The order’s fee can’t change now';
}
