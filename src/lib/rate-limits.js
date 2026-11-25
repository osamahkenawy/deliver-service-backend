/**
 * Centralized rate-limit middlewares.
 * Used by driver auth + OTP endpoints (B2 / S1) to mitigate brute-force and OTP-flood attacks.
 */
import net from 'node:net';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

const isProd = process.env.NODE_ENV === 'production';

/** Build an IPv6-safe composite key (uses the library helper for the IP part). */
const makeKey = (req, suffix) => `${ipKeyGenerator(req.ip)}|${suffix}`;

// Cloudflare's published ranges (cloudflare.com/ips, checked 2026-11-07). A range missing here is
// harmless: those visitors are just counted by their edge address, as before.
const CLOUDFLARE = new net.BlockList();
for (const range of `173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18
  190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13
  131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32`.split(/\s+/)) {
  const [address, prefix] = range.split('/');
  CLOUDFLARE.addSubnet(address, Number(prefix), address.includes(':') ? 'ipv6' : 'ipv4');
}
const isCloudflare = (ip) => net.isIP(ip) !== 0 && CLOUDFLARE.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');

/**
 * A key for the public limits, on the visitor. Behind Cloudflare req.ip is an edge address shared
 * by everyone routed through it, so a limit on it would let one person's junk block other people.
 * CF-Connecting-IP names the visitor, and it is only believed from Cloudflare itself: anyone
 * reaching the origin directly could otherwise pick a new key on every request.
 */
export function visitorKey(req, suffix) {
  const visitor = req.headers['cf-connecting-ip'];
  const ip = net.isIP(visitor || '') && isCloudflare(req.ip) ? visitor : req.ip;
  return `${ipKeyGenerator(ip)}|${suffix}`;
}

/** 5 failed login attempts / 15 min, keyed by IP+username. */
export const driverLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProd ? 5 : 50,
  standardHeaders: true,
  legacyHeaders: false,
  // Only count failed attempts (skipSuccessfulRequests)
  skipSuccessfulRequests: true,
  keyGenerator: (req) => makeKey(req, (req.body?.username || '').toString().toLowerCase().slice(0, 64)),
  message: { success: false, message: 'Too many login attempts. Please try again in 15 minutes.' },
});

/** Web / merchant login: 10 failed attempts / 15 min, keyed by IP+username (successes don't count).
 *  The driver mobile app signs in through /api/auth/login, so this also covers drivers. */
export const loginFailureLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProd ? 10 : 100,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => makeKey(req, String(req.body?.username || req.body?.email || '').toLowerCase().slice(0, 64)),
  message: { success: false, message: 'Too many failed login attempts. Please try again in 15 minutes.' },
});

/** IP-wide ceiling on failed login / reset attempts, whatever username, email or identifier is
 *  sent. The per-identifier limiters can be sidestepped by rotating that value (password
 *  spraying, guessing reset codes across accounts); this one can't. Only failures count. */
export const authFailureIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProd ? 100 : 1000,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => makeKey(req, 'auth-failures'),
  message: { success: false, message: 'Too many failed attempts from your network. Please try again in 15 minutes.' },
});

/** 6 OTP requests / 10 min, keyed by IP+identifier. */
export const driverOtpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: isProd ? 6 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => makeKey(req,
    (req.body?.identifier || req.body?.phone || req.body?.email || '').toString().toLowerCase().slice(0, 64)),
  message: { success: false, message: 'Too many reset code requests. Please try again later.' },
});

/** Signup code requests (resend / change email): 5 / 15 min, keyed by IP+email. */
export const signupCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProd ? 5 : 50,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => visitorKey(req, `signup-code|${(req.body?.email || '').toString().toLowerCase().slice(0, 64)}`),
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many code requests. Please wait a few minutes and try again.' },
});

/** New signup codes from one visitor, across all addresses: 20 / hour. These go to any address typed
 *  in, and signupCodeLimiter is per address, so without this one machine could mail strangers freely. */
export const signupStartIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: isProd ? 20 : 500,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => visitorKey(req, 'signup-start'),
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many code requests. Please wait a while and try again.' },
});

/** Signup code checks: 10 wrong codes / 15 min, keyed by IP+email (each code also locks after 5). */
export const signupCodeVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProd ? 10 : 100,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => visitorKey(req, `signup-verify|${(req.body?.email || '').toString().toLowerCase().slice(0, 64)}`),
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many attempts. Please wait a few minutes and try again.' },
});

/** Merchant sign ups through a company link (release 1.8e, D154): 20 / hour from one visitor, whatever the email.
 *  The link is public and each sign up mails the address typed in; authLimiter keys on IP + email, so a new email
 *  was a new bucket. */
export const merchantSignupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: isProd ? 20 : 500,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => visitorKey(req, 'merchant-signup'),
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many sign ups from your network. Please wait a while and try again.' },
});

/** The confirm and reset emails one merchant inbox gets in 15 minutes (D154). merchantResendLimiter counts the address
 *  as typed; client-auth.js also counts on the merchant's row, which MySQL finds for accented or invisible variants of
 *  the address too. */
export const MERCHANT_MAILS_PER_15_MIN = isProd ? 5 : 50;

/** "Send the email again" for a merchant sign up: 5 / 15 min per address (lower cased), from anywhere, so one
 *  inbox can't be flooded by changing networks. */
export const merchantResendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: MERCHANT_MAILS_PER_15_MIN,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `merchant-resend|${String(req.body?.email || '').trim().toLowerCase().slice(0, 254)}`,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many emails asked for this address. Please wait a few minutes and try again.' },
});

/** 10 password-reset attempts / 15 min. */
export const driverPasswordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProd ? 10 : 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => makeKey(req, (req.body?.identifier || '').toString().toLowerCase().slice(0, 64)),
  message: { success: false, message: 'Too many password reset attempts. Please try again later.' },
});

/** 60 location pings / minute per IP — generous but blocks spammers. */
export const driverLocationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Location updates throttled' },
});
