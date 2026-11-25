/**
 * integrations/shopify.js: a Shopify store through the Admin GraphQL API, with the access token of a custom app the store
 * made in its own admin (I-D2). Reads orders, fulfils with the tracking link, marks delivered.
 *
 * Scopes the guide asks for: read_orders, read_merchant_managed_fulfillment_orders, write_merchant_managed_fulfillment_orders.
 * Shopify answers an old version with the oldest one it still supports, so the version below can age safely.
 */
import { storeFetch, StoreError, money } from './http.js';

const API_VERSION = '2026-07';

/** 'Layla.myshopify.com', 'https://layla.myshopify.com/admin', 'layla' → 'layla.myshopify.com'; null when not a Shopify address */
export function normalizeShop(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (/^[a-z0-9][a-z0-9-]*$/.test(s)) s = `${s}.myshopify.com`;
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(s) ? s : null;
}

async function gql(shop, token, queryText, variables = {}) {
  const { data } = await storeFetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST', headers: { 'X-Shopify-Access-Token': token }, body: { query: queryText, variables },
  });
  if (Array.isArray(data?.errors) && data.errors.length) {
    const first = data.errors[0];
    const code = first?.extensions?.code;
    if (code === 'THROTTLED') throw new StoreError('RATE', 'Shopify asked us to slow down');
    if (code === 'ACCESS_DENIED') throw new StoreError('FORBIDDEN', `Shopify: ${first.message}`.slice(0, 300));
    throw new StoreError('STORE', `Shopify: ${first?.message || 'error'}`.slice(0, 300));
  }
  if (!data?.data) throw new StoreError('BAD_ANSWER', 'Shopify did not answer with data');
  return data.data;
}

/** Checks the token: { name, currency } */
export async function verify({ shop, token }) {
  const d = await gql(shop, token, '{ shop { name currencyCode myshopifyDomain } }');
  if (!d.shop) throw new StoreError('BAD_ANSWER', 'Shopify did not send the store');
  // The token must also read orders (the first thing the guide's scopes give)
  await gql(shop, token, '{ orders(first: 1) { nodes { id } } }');
  return { name: d.shop.name || shop, currency: d.shop.currencyCode || null };
}

const ORDER_FIELDS = `
  id legacyResourceId name createdAt updatedAt cancelledAt closed
  displayFinancialStatus displayFulfillmentStatus paymentGatewayNames
  email phone note totalWeight
  totalOutstandingSet { shopMoney { amount currencyCode } }
  totalPriceSet { shopMoney { amount currencyCode } }
  customer { firstName lastName phone }
  shippingAddress { name firstName lastName company address1 address2 city province country zip phone latitude longitude }
  lineItems(first: 50) { nodes { name quantity sku } }`;

/**
 * Orders changed since `since` (ISO), oldest change first, at most `max`. Only open, unfulfilled ones are new orders;
 * cancelled ones are passed too (the engine cancels ours if not picked up yet).
 */
export async function fetchChanged({ shop, token }, since, max = 100) {
  const out = [];
  let after = null;
  const q = `updated_at:>='${since}'`;
  while (out.length < max) {
    const d = await gql(shop, token, `query($q: String!, $after: String) {
      orders(first: 50, after: $after, query: $q, sortKey: UPDATED_AT) {
        nodes { ${ORDER_FIELDS} }
        pageInfo { hasNextPage endCursor }
      } }`, { q, after });
    const page = d.orders?.nodes || [];
    out.push(...page);
    if (!d.orders?.pageInfo?.hasNextPage || !page.length) break;
    after = d.orders.pageInfo.endCursor;
  }
  return out.slice(0, max);
}

const isCod = (o) => (o.paymentGatewayNames || []).some((g) => /cash on delivery|\bcod\b|cash/i.test(String(g)));

/** One Shopify order in the words of the engine */
export function toStoreOrder(o) {
  const a = o.shippingAddress || {};
  const c = o.customer || {};
  const name = (a.name || [a.firstName, a.lastName].filter(Boolean).join(' ') || [c.firstName, c.lastName].filter(Boolean).join(' ') || '').trim();
  const outstanding = money(o.totalOutstandingSet?.shopMoney?.amount);
  const unpaid = ['PENDING', 'PARTIALLY_PAID', 'AUTHORIZED'].includes(String(o.displayFinancialStatus || '').toUpperCase());
  const cod = isCod(o) && unpaid && outstanding > 0;
  const items = (o.lineItems?.nodes || []).map((li) => ({ name: String(li.name || '').slice(0, 190), quantity: Number(li.quantity) || 1, sku: li.sku || null }));
  const lat = Number(a.latitude), lng = Number(a.longitude);
  return {
    externalId: String(o.legacyResourceId || o.id),
    gid: o.id,
    number: o.name || `#${o.legacyResourceId}`,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    cancelled: !!o.cancelledAt,
    open: !o.closed && !o.cancelledAt,
    unfulfilled: ['UNFULFILLED', 'PARTIALLY_FULFILLED', 'SCHEDULED', 'ON_HOLD'].includes(String(o.displayFulfillmentStatus || '').toUpperCase()),
    recipient: {
      name: name || 'Customer',
      phone: a.phone || c.phone || o.phone || '',
      address: [a.company, a.address1, a.address2].filter(Boolean).join(', '),
      area: a.city || '',
      region: a.province || '',
      country: a.country || '',
      zip: a.zip || '',
      lat: Number.isFinite(lat) && lat !== 0 ? lat : null,
      lng: Number.isFinite(lng) && lng !== 0 ? lng : null,
    },
    email: o.email || null,
    note: o.note || '',
    cod,
    codAmount: cod ? outstanding : 0,
    currency: o.totalPriceSet?.shopMoney?.currencyCode || null,
    weightKg: Number(o.totalWeight) > 0 ? Math.round(Number(o.totalWeight)) / 1000 : null,
    items,
  };
}

/** Fulfils the order's open fulfillment orders with our tracking link. Returns the fulfillment id. */
export async function fulfil({ shop, token }, gid, { company, number, url, notifyCustomer = false }) {
  const d = await gql(shop, token, `query($id: ID!) { order(id: $id) {
      displayFulfillmentStatus
      fulfillmentOrders(first: 10) { nodes { id status } }
      fulfillments(first: 5) { id } } }`, { id: gid });
  if (!d.order) throw new StoreError('NOT_FOUND', 'Shopify no longer has this order');
  const open = (d.order.fulfillmentOrders?.nodes || []).filter((f) => ['OPEN', 'IN_PROGRESS', 'SCHEDULED'].includes(f.status));
  if (!open.length) {
    const existing = d.order.fulfillments?.[0]?.id;
    if (existing) return { fulfillmentId: existing, already: true };
    throw new StoreError('STORE', 'Shopify has nothing left to fulfil on this order');
  }
  const r = await gql(shop, token, `mutation($f: FulfillmentInput!) {
      fulfillmentCreate(fulfillment: $f) { fulfillment { id status } userErrors { field message } } }`, {
    f: {
      lineItemsByFulfillmentOrder: open.map((f) => ({ fulfillmentOrderId: f.id })),
      trackingInfo: { company: String(company || 'Traseallo').slice(0, 100), number: String(number), url },
      notifyCustomer: !!notifyCustomer,
    },
  });
  const errs = r.fulfillmentCreate?.userErrors || [];
  if (errs.length) throw new StoreError('STORE', `Shopify: ${errs.map((e) => e.message).join('; ')}`.slice(0, 300));
  return { fulfillmentId: r.fulfillmentCreate?.fulfillment?.id || null, already: false };
}

/** Adds a delivered event to the fulfillment (shown in the store and to the customer in Shopify) */
export async function markDelivered({ shop, token }, fulfillmentId) {
  const r = await gql(shop, token, `mutation($e: FulfillmentEventInput!) {
      fulfillmentEventCreate(fulfillmentEvent: $e) { fulfillmentEvent { id status } userErrors { field message } } }`, {
    e: { fulfillmentId, status: 'DELIVERED' },
  });
  const errs = r.fulfillmentEventCreate?.userErrors || [];
  if (errs.length) throw new StoreError('STORE', `Shopify: ${errs.map((e) => e.message).join('; ')}`.slice(0, 300));
  return true;
}

export const shopify = { normalizeShop, verify, fetchChanged, toStoreOrder, fulfil, markDelivered };
