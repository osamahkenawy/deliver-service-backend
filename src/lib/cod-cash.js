/**
 * cod-cash.js — the cash a driver took for a cash on delivery order.
 *
 *   orders.cod_amount            what the merchant asked the recipient to pay (planned; never changed
 *                                by a delivery)
 *   orders.cod_collected_amount  what the driver took: the amount typed on the driver app's delivery
 *                                screen, or the amount recorded in Wallet › COD Uncollected. NULL when
 *                                nobody said, which means the full cod_amount (every order before this
 *                                column, and deliveries from the dashboard)
 *
 * The wallet ledger's cod_collected entry holds the same amount, so the Wallet, driver closings and
 * COD settlements ask the driver for the cash they took. Reports read codCashSql() wherever they mean
 * cash collected, settled or still with drivers; amounts expected (not delivered yet) stay cod_amount.
 * Merchant payouts pay the cash taken too (D17, lib/merchant-payouts.js).
 *
 * The column is added once at startup (index.js), again on first use if that failed. Until it's
 * there, codCashSql() is plain cod_amount and deliveries record no amount (as before).
 *
 * recordCashTaken (release 1.8f-f, R14): records the cash a driver took on a delivered order with no cash recorded,
 * on the caller's connection, for Wallet › COD Uncollected and a merchant case. This file never imports
 * cod-settlement.js (that one imports this).
 */
import { query, execute } from './database.js';
import { createInAppNotification } from './notify.js';
import { caseLinksReady } from './merchant-case-schema.js';
import { lostCreditOrders } from './case-money.js';

let ready = null;
let usable = false;

/** Whether orders.cod_collected_amount can be read and written now */
export const codCashReady = () => usable;

export function ensureCodCollectedAmountColumn() {
  if (!ready) {
    ready = (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const [col] = await query(
            `SELECT 1 AS ok FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'cod_collected_amount'`
          );
          if (!col) {
            await execute('ALTER TABLE orders ADD COLUMN cod_collected_amount DECIMAL(10,2) NULL DEFAULT NULL');
            console.log('[DB] orders.cod_collected_amount added');
          }
          usable = true;
          return true;
        } catch (err) {
          console.error(`[DB] orders.cod_collected_amount (try ${attempt}):`, err.message);
          await new Promise(r => setTimeout(r, 1500 * attempt));
        }
      }
      ready = null; // the next use tries again
      return false;
    })();
  }
  return ready;
}

/* One meaning of the cash states everywhere (release 1.1, N1). orders.cod_collected: 0 not recorded yet,
   1 collected by the driver, 2 settled (handed in). The COD page, Home, Reports and the scheduled report
   all use these, so their numbers agree. */
/**
 * SQL: the customer paid that order in cash. Paid by card, payment link or bank transfer at the door (orders.cod_paid_by,
 * lib/driver-cash.js DOOR_METHODS; the driver app asks at the door since 2.0.3) is no cash in the driver's hand: such an
 * order still waits for the next hand in, where the office confirms it with the method already chosen (Collect cash), but
 * it never counts as cash held, in a driver closing either. Needs orders.cod_paid_by (made at start, ensurePaidByColumn).
 */
export const CASH_PAID_SQL = (a = 'o') => `(${a}.cod_paid_by IS NULL OR ${a}.cod_paid_by = 'cash')`;

/** SQL: a delivered cash order whose cash is not settled yet, so a driver (or a hub) still holds it. Paid by card or
 *  bank transfer at the door is no cash held (CASH_PAID_SQL) */
export const codHeldSql = (a = 'o') =>
  `${a}.status = 'delivered' AND ${a}.payment_method = 'cod' AND COALESCE(${a}.cod_amount, 0) > 0 AND COALESCE(${a}.cod_collected, 0) < 2 AND ${CASH_PAID_SQL(a)}`;
/** SQL: a cash order whose cash is settled (handed in) */
export const codSettledSql = (a = 'o') => `${a}.payment_method = 'cod' AND ${a}.cod_collected = 2`;
/** SQL: a delivered cash order (the cash was taken at the door, settled or not) */
export const codTakenSql = (a = 'o') => `${a}.status = 'delivered' AND ${a}.payment_method = 'cod' AND COALESCE(${a}.cod_amount, 0) > 0`;

/** SQL: the cash taken for an order (what the driver said, else the planned amount) */
export const codCashSql = (a = 'o') => (usable ? `COALESCE(${a}.cod_collected_amount, ${a}.cod_amount)` : `${a}.cod_amount`);

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/**
 * The amount a driver says they collected, checked against the planned amount.
 *   { amount: null }    nothing usable sent (blank, not a number, negative): the planned amount, as before
 *   { amount: 0 }       no cash taken (handled as "cash not collected")
 *   { amount: n }       0 < n <= planned
 *   { error, planned }  more than planned
 */
export function readCollectedAmount(raw, planned) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean' || typeof raw === 'object') return { amount: null };
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) return { amount: null };
  const amount = round2(n);
  const plan = round2(planned || 0);
  if (amount > plan) return { error: 'MORE_THAN_COD', planned: plan };
  return { amount };
}

/** The team's bell when a driver took less cash than planned (none at all: Wallet › COD Uncollected) */
export async function tellCashShort({ tenantId, orderId, orderNumber, driverName, collected, planned }) {
  try {
    const [t] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]);
    const cur = t?.currency || ''; // the company's currency or none (release 1.8f-f, M9)
    const money = (n) => [cur, round2(n).toFixed(2)].filter(Boolean).join(' ');
    const none = !(collected > 0);
    const staff = await query(
      "SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher') AND is_active = TRUE",
      [tenantId]
    );
    for (const u of staff) {
      await createInAppNotification({
        tenantId, userId: u.id, orderId, type: 'warning', icon: '💵',
        title: none ? 'No cash collected on delivery' : 'Cash short on delivery',
        body: none
          ? `Order ${orderNumber}: ${driverName || 'the driver'} collected no cash (${money(planned)} due). It is in Wallet › COD Uncollected.`
          : `Order ${orderNumber}: ${driverName || 'the driver'} collected ${money(collected)} of ${money(planned)} (${money(planned - collected)} short).`,
        link: none ? '/wallet' : '/cod',
      }).catch(() => {});
    }
  } catch (e) {
    console.error('[COD] cash short notice:', e.message);
  }
}

/* ════════ Recording the cash taken (release 1.8f-f, R14; CONTRACT 1.2) ════════ */
export class CashRecordError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

/**
 * Records the cash a driver took on a delivered cash order, as Wallet › COD Uncollected always did: COD pending goes up,
 * one 'cod_collected' ledger row, the order marked collected with the cash taken. On the caller's connection, inside the
 * caller's open transaction: it never begins, commits, rolls back or releases. The order row is locked first (M3:
 * orders, then the wallet).
 *   uncollectedOnly  a merchant case: only an order with no cash recorded at all (cod_collected = 0)
 * Errors (CashRecordError): 404 ORDER_NOT_FOUND, 400 BAD_AMOUNT, 409 ALREADY_RECORDED, 409 CASE_CREDIT_PAID { case: { number } }
 * (a case paid the merchant for this lost parcel, R23).
 */
export async function recordCashTaken({ conn, tenantId, orderId, amount, note = null, userId = null, uncollectedOnly = false }) {
  if (!conn) throw new Error('recordCashTaken runs on the caller’s connection');
  const [[order]] = await conn.query(
    `SELECT id, order_number, client_id, driver_id, cod_amount, cod_collected, merchant_payout_id FROM orders
     WHERE id = ? AND tenant_id = ? AND payment_method = 'cod' AND status = 'delivered' FOR UPDATE`,
    [orderId, tenantId]
  );
  if (!order) throw new CashRecordError(404, 'ORDER_NOT_FOUND', 'Delivered COD order not found');

  const n = typeof amount === 'number' ? amount : Number(amount);
  const cash = Number.isFinite(n) ? round2(n) : NaN;
  if (!Number.isFinite(cash) || cash <= 0 || cash > 10000000) throw new CashRecordError(400, 'BAD_AMOUNT', 'Type the cash taken, more than 0');

  // Deliveries post their COD to the ledger themselves (lib/order-lifecycle.js): never twice. Read with the order locked
  // (a plain read: a shared lock here would hold ledger gaps other hand ins insert into); the case path also needs
  // cod_collected = 0, read from the locked row
  const [[already]] = await conn.query(
    "SELECT id FROM wallet_transactions WHERE tenant_id = ? AND order_id = ? AND type = 'cod_collected' LIMIT 1",
    [tenantId, order.id]
  );
  if (already || (uncollectedOnly && Number(order.cod_collected) !== 0)) {
    throw new CashRecordError(409, 'ALREADY_RECORDED', 'COD for this order is already recorded');
  }

  // A live lost parcel credit keeps this order's cash out of every hand in (R23, M5). Read with the order locked;
  // lock: true reads the newest rows even when the caller's transaction holds an older read view
  if (await caseLinksReady()) {
    const lost = await lostCreditOrders(tenantId, [order.id], { conn, lock: true });
    const hit = lost.get(Number(order.id));
    if (hit) {
      throw new CashRecordError(409, 'CASE_CREDIT_PAID', `Case ${hit.case_number} paid the merchant for ${order.order_number}. Ask an admin.`,
        { case: { number: hit.case_number } });
    }
  }

  await conn.query('INSERT IGNORE INTO wallets (tenant_id) VALUES (?)', [tenantId]);
  const [[wallet]] = await conn.query('SELECT id, balance, cod_pending FROM wallets WHERE tenant_id = ? FOR UPDATE', [tenantId]);
  await conn.query('UPDATE wallets SET cod_pending = COALESCE(cod_pending, 0) + ? WHERE id = ?', [cash, wallet.id]);
  const [tx] = await conn.query(
    `INSERT INTO wallet_transactions (wallet_id, tenant_id, type, amount, balance_before, balance_after, order_id, reference, description, created_by)
     VALUES (?, ?, 'cod_collected', ?, ?, ?, ?, ?, ?, ?)`,
    [wallet.id, tenantId, cash, wallet.balance, wallet.balance, order.id, `COD-${order.order_number}`,
      note || `COD collected for ${order.order_number}`, userId]
  );
  // cod_collected is a stage (0 not collected, 1 collected, 2 settled), the amount is the cash taken (this file)
  const keepCash = codCashReady();
  await conn.query(
    `UPDATE orders SET cod_collected = IF(cod_collected = 2, 2, 1), cod_collected_at = NOW()${keepCash ? ', cod_collected_amount = ?' : ''}
     WHERE id = ? AND tenant_id = ?`,
    [...(keepCash ? [cash] : []), order.id, tenantId]
  );
  return {
    wallet_tx_id: tx.insertId,
    amount: cash,
    cod_pending: round2((parseFloat(wallet.cod_pending) || 0) + cash),
    order: { id: order.id, order_number: order.order_number, client_id: order.client_id, driver_id: order.driver_id,
      cod_amount: round2(order.cod_amount), cod_collected_before: Number(order.cod_collected) || 0 },
  };
}
