/**
 * accounting-addon.js: the "Accounting connector" add-on on a company's Traseallo subscription (QB1,
 * docs/quickbooks-2026-11/PLAN.md QB-D18 to QB-D24). While an accounting app (QuickBooks or Zoho Books) is set up, the company's
 * Stripe subscription carries one more line at ACCOUNTING_ADDON's price, in the subscription's own currency and interval.
 * Never without the company's agreement (QB-D26): the first setup of the connection asks for it (addonTerms), the connection
 * keeps it (config.addon_agreed: who, when, the price), and a connection without it is never charged.
 *
 *   addonStatus(tenantId)          what the company pays for it: charged | free_enterprise | free_trial | free_before | not_agreed
 *   addonTerms(tenantId, integ)    what the first setup of `integ` asks the company to agree to (needed, the price)
 *   agreementRecord(terms, user)   the agreement kept on the connection
 *   dueAtCheckout(tenantId, plan)  a first checkout for `plan` should carry the line (the add-on joins the first paid month)
 *   addonPrice(stripe, cur, cycle) the Stripe price (found by its metadata, else made, like the plan prices in routes/stripe.js)
 *   planItemOf / addonItemOf       which line of a subscription is which (the plan's has no traseallo_addon metadata)
 *   addonOps(stripe, sub, due, cycle)  the items changes that bring a subscription to what is due
 *   syncAccountingAddon(tenantId)  adds or removes the line now (prorated by Stripe); never throws: connecting and disconnecting
 *                                  never fail because of billing, the hourly sweep (sweepAccountingAddons) catches up
 */
import Stripe from 'stripe';
import { query, execute } from './database.js';
import { ACCOUNTING_ADDON, YEARLY_MONTHS_CHARGED, billingCurrencyFor, accountingAddonFrom } from './billing-config.js';

let client = null;
const stripeClient = () => (client ||= process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null);

export const ADDON_KEY = 'accounting';
const BOOKS = ['zoho_books', 'quickbooks'];
export const isAddonItem = (item) => item?.price?.metadata?.traseallo_addon === ADDON_KEY;
export const planItemOf = (sub) => (sub?.items?.data || []).find((i) => !isAddonItem(i)) || sub?.items?.data?.[0] || null;
export const addonItemOf = (sub) => (sub?.items?.data || []).find(isAddonItem) || null;
const cycleOfItem = (item) => (item?.price?.recurring?.interval === 'year' ? 'yearly' : 'monthly');

/** The add-on's price in minor units, or null when there is none in that currency */
export function addonAmount(currency, cycle) {
  const m = ACCOUNTING_ADDON.monthly[String(currency || '').toUpperCase()];
  if (m == null) return null;
  return Math.round(Number(m) * 100) * (cycle === 'yearly' ? YEARLY_MONTHS_CHARGED : 1);
}

const dayOf = (v) => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

/** Made before the add-on started (ACCOUNTING_ADDON_FROM): never charged, never asked (Velora's Zoho Books) */
const madeBefore = (row) => { const d = dayOf(row?.created_at); return !!d && d < accountingAddonFrom(); };

/** The company's agreement kept on the connection at its first setup: { at, by, user_id, status, amount, monthly, currency, cycle } */
export function agreementOf(row) {
  let c = row?.config;
  if (typeof c === 'string') { try { c = JSON.parse(c); } catch { c = null; } }
  const a = c && typeof c === 'object' ? c.addon_agreed : null;
  return a && a.at ? a : null;
}

/** The company's accounting connection once it is set up (QuickBooks or Zoho Books), else null */
async function setUpConnection(tenantId) {
  const [row] = await query(
    `SELECT id, provider, created_at, config FROM store_integrations
     WHERE tenant_id = ? AND provider IN (?, ?) AND state NOT IN ('disconnected', 'setup') ORDER BY id DESC LIMIT 1`,
    [tenantId, ...BOOKS]).catch(() => []);
  return row || null;
}

/**
 * What the company pays for the add-on now (or would pay if it connected now):
 *   { status, connected, provider, amount, monthly, currency, cycle, agreed: { at, by } | null }
 *   status: charged (paying, set up, agreed) | free_enterprise | free_trial (agreed, or not connected yet) | free_before (set up
 *   before the add-on started) | not_agreed (set up without the company's agreement: never charged)
 * amount: per cycle in whole units of `currency`; monthly: the monthly figure (the yearly one is 10 of them)
 */
export async function addonStatus(tenantId) {
  const conn = await setUpConnection(tenantId);
  const [sub] = await query(
    'SELECT plan, status, billing_cycle, currency, stripe_subscription_id FROM subscriptions WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
    [tenantId]).catch(() => []);
  const [tenant] = await query('SELECT currency FROM tenants WHERE id = ?', [tenantId]).catch(() => []);
  const paying = !!sub?.stripe_subscription_id && ['active', 'past_due'].includes(sub.status);
  let currency = paying && sub.currency ? String(sub.currency).toUpperCase() : billingCurrencyFor(tenant?.currency);
  if (addonAmount(currency, 'monthly') == null) currency = 'AED';
  const cycle = paying && sub.billing_cycle === 'yearly' ? 'yearly' : 'monthly';
  const agreed = agreementOf(conn);
  let status = 'charged';
  if (conn && madeBefore(conn)) status = 'free_before';
  else if (sub?.plan && ACCOUNTING_ADDON.freePlans.includes(sub.plan) && paying) status = 'free_enterprise';
  else if (conn && !agreed) status = 'not_agreed';
  else if (!paying) status = 'free_trial';
  return {
    status, connected: !!conn, provider: conn?.provider || null, currency, cycle,
    amount: addonAmount(currency, cycle) / 100, monthly: addonAmount(currency, 'monthly') / 100,
    agreed: agreed ? { at: agreed.at, by: agreed.by || null } : null,
  };
}

/**
 * What the first setup of an accounting connection asks the company to agree to (QB-D26): needed when the add-on would be
 * charged, now or from the first paid month. The setup is refused (ADDON_TERMS) until it is agreed, so nothing is ever charged
 * without it. Not asked on Enterprise, for a connection made before the add-on started, or once the setup is done.
 */
export async function addonTerms(tenantId, integ) {
  if (!integ || !BOOKS.includes(integ.provider) || integ.state !== 'setup') return { needed: false };
  if (madeBefore(integ)) return { needed: false, status: 'free_before' };
  const st = await addonStatus(tenantId); // the connection being set up is not counted in it yet
  if (!['charged', 'free_trial'].includes(st.status)) return { needed: false, status: st.status };
  return { needed: true, status: st.status, amount: st.amount, monthly: st.monthly, currency: st.currency, cycle: st.cycle };
}

/** The agreement kept on the connection (config.addon_agreed): who agreed, when, to what price */
export function agreementRecord(terms, user) {
  return {
    at: new Date().toISOString(), by: user?.full_name || user?.username || null, user_id: user?.id || null,
    status: terms.status, amount: terms.amount, monthly: terms.monthly, currency: terms.currency, cycle: terms.cycle,
  };
}

/** A first checkout for `plan` carries the add-on: an accounting app is set up and agreed to (since the add-on started), not a free plan */
export async function dueAtCheckout(tenantId, plan) {
  if (ACCOUNTING_ADDON.freePlans.includes(plan)) return false;
  const conn = await setUpConnection(tenantId);
  return !!conn && !madeBefore(conn) && !!agreementOf(conn);
}

const priceCache = new Map();
/** The add-on's Stripe price for a currency and cycle: an active one with its metadata and amount, else made */
export async function addonPrice(stripe, currency, cycle) {
  const cur = String(currency || 'aed').toLowerCase();
  const unit = addonAmount(cur, cycle);
  if (unit == null) throw new Error(`No accounting add-on price in ${cur.toUpperCase()}`);
  const interval = cycle === 'yearly' ? 'year' : 'month';
  const key = `${cur}_${cycle}_${unit}`;
  if (priceCache.has(key)) return priceCache.get(key);
  const found = await stripe.prices.search({
    query: `active:'true' AND currency:'${cur}' AND metadata['traseallo_addon']:'${ADDON_KEY}' AND metadata['traseallo_cycle']:'${cycle}'`, limit: 10 });
  const hit = (found.data || []).find((p) => p.unit_amount === unit && p.recurring?.interval === interval);
  if (hit) { priceCache.set(key, hit.id); return hit.id; }
  const prods = await stripe.products.search({ query: `active:'true' AND metadata['traseallo_addon']:'${ADDON_KEY}'`, limit: 1 });
  const product = prods.data?.[0] || await stripe.products.create({
    name: `Traseallo ${ACCOUNTING_ADDON.name}`, description: 'QuickBooks or Zoho Books, kept in step with Traseallo', metadata: { traseallo_addon: ADDON_KEY } });
  const price = await stripe.prices.create({
    product: product.id, unit_amount: unit, currency: cur, recurring: { interval }, metadata: { traseallo_addon: ADDON_KEY, traseallo_cycle: cycle } });
  priceCache.set(key, price.id);
  console.log(`[Billing] Created the accounting add-on price ${price.id} (${cur.toUpperCase()} ${unit / 100} a ${interval})`);
  return price.id;
}

/** The subscription items changes (Stripe `items` entries) that bring `sub` to `due`, for the plan's `cycle` */
export async function addonOps(stripe, sub, due, cycle) {
  const item = addonItemOf(sub);
  if (!due) return item ? [{ id: item.id, deleted: true }] : [];
  const priceId = await addonPrice(stripe, sub.currency, cycle);
  if (!item) return [{ price: priceId, quantity: 1 }];
  return item.price?.id === priceId ? [] : [{ id: item.id, price: priceId }];
}

/**
 * A plan change moves an existing add-on line to the plan's new cycle, in the same change (Stripe keeps every line of a
 * subscription on one interval). Adding or removing the line is not part of a change that waits on its payment
 * (pending_if_incomplete): syncAccountingAddon does it once the change is paid
 */
export async function addonSwapOps(stripe, sub, cycle) {
  const item = addonItemOf(sub);
  if (!item) return [];
  const priceId = await addonPrice(stripe, sub.currency, cycle);
  return item.price?.id === priceId ? [] : [{ id: item.id, price: priceId }];
}

/** The subscription line of a checkout that carries the add-on */
export async function addonLineItem(stripe, currency, cycle) {
  return { price: await addonPrice(stripe, currency, cycle), quantity: 1 };
}

async function logAddon(tenantId, subscriptionId, details) {
  try {
    await execute(
      `INSERT INTO platform_invoices (tenant_id, subscription_id, invoice_number, amount, currency, status, billing_period_start, billing_period_end, paid_at, payment_method, notes)
       VALUES (?, ?, ?, 0, ?, 'paid', CURDATE(), CURDATE(), NOW(), 'stripe_proration', ?)`,
      [tenantId, subscriptionId, `ADD-${tenantId}-${Date.now().toString(36).toUpperCase()}`, details.currency || 'AED', JSON.stringify({ type: 'accounting_addon', ...details })]);
  } catch (e) {
    console.error('[Billing] add-on audit:', e.message);
  }
}

/**
 * Brings the company's live Stripe subscription to what is due: adds the add-on line (prorated) when an accounting app is set up
 * and agreed to and the company pays for a plan that isn't free of it, removes it otherwise, moves it to the plan's cycle.
 * Never throws.
 */
export async function syncAccountingAddon(tenantId, why = '') {
  const stripe = stripeClient();
  if (!stripe) return { skipped: 'no_stripe' };
  try {
    const [row] = await query(
      `SELECT id, plan, currency, stripe_subscription_id FROM subscriptions
       WHERE tenant_id = ? AND status IN ('active', 'past_due') AND stripe_subscription_id IS NOT NULL ORDER BY id DESC LIMIT 1`, [tenantId]);
    if (!row) return { skipped: 'no_subscription' };
    const sub = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    if (!sub || ['canceled', 'incomplete_expired'].includes(sub.status)) return { skipped: 'not_live' };
    // A plan change waits on its payment: it moves the add-on itself (routes/stripe.js); the next check looks again
    if (sub.pending_update) return { skipped: 'pending_update' };
    const plan = planItemOf(sub);
    if (!plan) return { skipped: 'no_plan_line' };
    const st = await addonStatus(tenantId);
    const due = st.connected && st.status === 'charged';
    const ops = await addonOps(stripe, sub, due, cycleOfItem(plan));
    if (!ops.length) return { ok: true, changed: false, due };
    await stripe.subscriptions.update(sub.id, { items: ops, proration_behavior: 'create_prorations' });
    await logAddon(tenantId, row.id, { due, why, currency: String(sub.currency || 'aed').toUpperCase(), change: ops.map((o) => (o.deleted ? 'removed' : o.id ? 'switched' : 'added')).join(','),
      provider: st.provider, agreed_at: st.agreed?.at || null, agreed_by: st.agreed?.by || null });
    console.log(`[Billing] Tenant ${tenantId}: accounting add-on ${due ? 'on' : 'off'} (${why || 'check'})`);
    return { ok: true, changed: true, due };
  } catch (e) {
    console.error(`[Billing] Accounting add-on for tenant ${tenantId}:`, e.message);
    return { ok: false, error: e.message };
  }
}

/** Hourly: every company that has, or had, an accounting app since the add-on started is brought to what is due */
export async function sweepAccountingAddons() {
  if (!stripeClient()) return 0;
  const rows = await query(
    `SELECT DISTINCT tenant_id FROM store_integrations WHERE provider IN (?, ?) AND created_at >= ?`,
    [...BOOKS, `${accountingAddonFrom()} 00:00:00`]).catch(() => []);
  let changed = 0;
  for (const r of rows.slice(0, 200)) {
    const out = await syncAccountingAddon(r.tenant_id, 'hourly check');
    if (out.changed) changed += 1;
  }
  return changed;
}
