/**
 * The cash a driver may hold (release 2.1b; CASHFLOW.md F6, decision D21, approved Nov 9 2026).
 *
 * The company sets one limit (Settings › Order limits, settings key driver_cash_limit, in its own currency); there is
 * no default: no limit set = no limit (the suggested 1,000 is only a hint on the setting). A limit per driver comes
 * with the Drivers module (1.9). A driver over it shows on Cashflow › Driver cash and in the Overview's Needs you now,
 * and the team's bell rings once, on the delivery that takes the driver over it.
 */
import { query } from './database.js';
import { codCashSql, CASH_PAID_SQL } from './cod-cash.js';
import { createInAppNotification } from './notify.js';

// The cash-paid rule lives in cod-cash.js (codHeldSql uses it); driver-cash.js and the driver app read it from here
export { CASH_PAID_SQL };

const round2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

/** The company's cash limit per driver, or null when none is set */
export async function cashLimitOf(tenantId) {
  const [row] = await query("SELECT `value` FROM settings WHERE tenant_id = ? AND `key` = 'driver_cash_limit'", [tenantId]);
  const n = Number(String(row?.value ?? '').replace(',', '.').trim());
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
}

/** SQL: a delivered cash order the driver took the cash for and hasn't handed in (cod_collected = 1) */
export const HELD_SQL = (a = 'o') => `${a}.status = 'delivered' AND ${a}.payment_method = 'cod' AND ${a}.cod_collected = 1 AND ${a}.cod_amount > 0`;

/**
 * Called when a cash order is delivered: when this delivery took the driver over the limit, the team's bell says so
 * (admins, managers, dispatchers). Never throws.
 */
export async function tellCashLimitCrossed(tenantId, orderId) {
  try {
    const limit = await cashLimitOf(tenantId);
    if (!limit) return false;
    // Only cash counts: an order paid by card or bank transfer at the door takes nobody over the limit
    const [o] = await query(`SELECT o.driver_id, ${codCashSql('o')} AS cash FROM orders o WHERE o.id = ? AND o.tenant_id = ? AND ${HELD_SQL('o')} AND ${CASH_PAID_SQL('o')}`, [orderId, tenantId]);
    if (!o?.driver_id) return false;
    const [[held], [d], [t]] = await Promise.all([
      query(`SELECT COALESCE(SUM(${codCashSql('o')}), 0) AS amount FROM orders o WHERE o.tenant_id = ? AND o.driver_id = ? AND ${HELD_SQL('o')} AND ${CASH_PAID_SQL('o')}`, [tenantId, o.driver_id]),
      query('SELECT full_name FROM drivers WHERE id = ? AND tenant_id = ?', [o.driver_id, tenantId]),
      query('SELECT currency FROM tenants WHERE id = ?', [tenantId]),
    ]);
    const after = round2(held?.amount);
    const before = round2(after - round2(o.cash));
    if (!(before <= limit && after > limit)) return false;
    const money = (n) => `${t?.currency || ''} ${round2(n).toFixed(2)}`.trim();
    const staff = await query("SELECT id FROM users WHERE tenant_id = ? AND role IN ('admin','manager','dispatcher') AND is_active = TRUE", [tenantId]);
    for (const u of staff) {
      await createInAppNotification({
        tenantId, userId: u.id, type: 'warning', icon: '💵',
        title: 'Driver over the cash limit',
        body: `${d?.full_name || 'A driver'} holds ${money(after)}, over the ${money(limit)} limit. Collect the cash in Cashflow › Driver cash.`,
        link: `/cod?driver=${o.driver_id}`,
      }).catch(() => {});
    }
    return true;
  } catch (err) {
    console.error('[Cash limit] alert:', err.message);
    return false;
  }
}
