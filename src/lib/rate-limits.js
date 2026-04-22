/**
 * Centralized rate-limit middlewares.
 * Used by driver auth + OTP endpoints (B2 / S1) to mitigate brute-force and OTP-flood attacks.
 */
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

const isProd = process.env.NODE_ENV === 'production';

/** Build an IPv6-safe composite key (uses the library helper for the IP part). */
const makeKey = (req, suffix) => `${ipKeyGenerator(req.ip)}|${suffix}`;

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
