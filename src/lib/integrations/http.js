/**
 * integrations/http.js: one HTTPS call to a store, with a time limit and plain error codes the dashboard can word.
 *
 * Error codes: AUTH (the key was refused), NOT_FOUND (wrong store address), FORBIDDEN (a permission is missing),
 * RATE (the store asked us to slow down), NETWORK (no answer), BAD_ANSWER (not what the store should send), STORE (other).
 *
 * Tests: INTEGRATIONS_TEST_BASE (never set on the server) sends every store call to a local mock instead of the store.
 */
export class StoreError extends Error {
  constructor(code, message, status = null) {
    super(message);
    this.code = code;
    this.httpStatus = status;
  }
}

import dns from 'node:dns/promises';
import net from 'node:net';

const TIMEOUT_MS = 20000;
const MAX_BYTES = 15 * 1024 * 1024;

/* A store address is typed by the company: never let it point the server at itself or a private network */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  const v = ip.toLowerCase();
  if (v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return false;
}

async function assertPublicHost(url) {
  if (process.env.INTEGRATIONS_TEST_BASE) return;
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new StoreError('BAD_ADDRESS', 'The store address must start with https://');
  if (u.port && u.port !== '443') throw new StoreError('BAD_ADDRESS', 'The store address must use the normal https port');
  let addrs;
  try { addrs = await dns.lookup(u.hostname, { all: true }); } catch {
    throw new StoreError('NETWORK', 'The store address does not exist');
  }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new StoreError('BAD_ADDRESS', 'This address is not a public store');
}

export function storeUrl(url) {
  const base = process.env.INTEGRATIONS_TEST_BASE;
  if (!base) return url;
  const u = new URL(url);
  // https://layla.myshopify.com/admin/... → <base>/layla.myshopify.com/admin/...
  return `${base.replace(/\/+$/, '')}/${u.host}${u.pathname}${u.search}`;
}

export async function storeFetch(url, { method = 'GET', headers = {}, body = null, timeout = TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  let at = url;
  try {
    // Redirects are followed by hand (3 at most) so every address on the way is checked to be public (www, a new domain)
    for (let hop = 0; ; hop++) {
      await assertPublicHost(at);
      try {
        res = await fetch(storeUrl(at), {
          method,
          headers: { Accept: 'application/json', 'User-Agent': 'Traseallo-Integrations/1.0', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
          body: body ? JSON.stringify(body) : undefined,
          signal: ctrl.signal,
          redirect: 'manual',
        });
      } catch (e) {
        throw new StoreError('NETWORK', e.name === 'AbortError' ? 'The store did not answer in time' : `The store could not be reached (${e.cause?.code || e.message})`);
      }
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!next) break;
      if (hop >= 3) throw new StoreError('BAD_ANSWER', 'The store sent us to other addresses too many times', res.status);
      at = new URL(next, at).toString();
      // A POST or PUT answered with a redirect is not followed: the store must take it at its own address
      if (method !== 'GET') throw new StoreError('BAD_ANSWER', 'The store moved to another address. Use the address the store has now', res.status);
    }
  } finally {
    clearTimeout(timer);
  }
  if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new StoreError('BAD_ANSWER', 'The store answer is too large');
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new StoreError('BAD_ANSWER', 'The store answer is too large');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (res.status === 401) throw new StoreError('AUTH', 'The store refused the key', 401);
  if (res.status === 403) throw new StoreError('FORBIDDEN', 'The key is missing a permission', 403);
  if (res.status === 404) throw new StoreError('NOT_FOUND', 'Nothing found at this store address', 404);
  if (res.status === 429) throw new StoreError('RATE', 'The store asked us to slow down', 429);
  if (res.status >= 500) throw new StoreError('STORE', `The store had a problem (${res.status})`, res.status);
  if (res.status >= 400) {
    const fields = data?.error?.fields && typeof data.error.fields === 'object'
      ? Object.entries(data.error.fields).map(([k, v]) => `${k}: ${[].concat(v).join(' ')}`).join('; ') : '';
    const msg = data?.message || data?.errors?.[0]?.message || (typeof data?.errors === 'string' ? data.errors : '')
      || [data?.error?.message, fields].filter(Boolean).join(' ') || `The store answered ${res.status}`;
    throw new StoreError('STORE', String(msg).slice(0, 300), res.status);
  }
  if (data == null) throw new StoreError('BAD_ANSWER', 'The store did not answer with data (is this the right address?)', res.status);
  return { data, headers: res.headers, status: res.status };
}

export const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};
