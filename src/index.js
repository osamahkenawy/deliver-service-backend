import 'dotenv/config';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { config } from './config.js';
import { initDatabase, execute, query } from './lib/database.js';
import { startScheduledReports } from './lib/scheduled-reports.js';
import { startTrialEnforcer } from './lib/trial-enforcer.js';
import { startDataRetention } from './lib/data-retention.js';
import { startDeliveryDelayChecker } from './lib/delivery-delay-checker.js';
import { startNotificationCleanup } from './lib/notification-cleanup.js';
import { startAcceptanceTimeout } from './lib/acceptance-timeout.js';
import { startStaleDriverChecker } from './lib/stale-driver-checker.js';
import { startDocExpiryCron } from './lib/doc-expiry-cron.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsDir = path.join(__dirname, '..', 'uploads');

// Add DB performance indexes at startup (safe — uses IF NOT EXISTS logic)
async function addPerformanceIndexes() {
  const idxs = [
    { table: 'orders',           name: 'idx_tenant_status',  cols: '(tenant_id, status)' },
    { table: 'orders',           name: 'idx_tenant_driver',  cols: '(tenant_id, driver_id)' },
    { table: 'orders',           name: 'idx_tenant_created', cols: '(tenant_id, created_at)' },
    { table: 'orders',           name: 'idx_tracking_token', cols: '(tracking_token)' },
    { table: 'driver_locations', name: 'idx_driver_time',    cols: '(driver_id, created_at)' },
  ];
  for (const { table, name, cols } of idxs) {
    try {
      await execute(`ALTER TABLE ${table} ADD INDEX ${name} ${cols}`);
    } catch (_) { /* index already exists — ignore */ }
  }
}
import { initSocket } from './lib/socket.js';
import { ensurePushTable } from './lib/push.js';
import { ensureDeviceTokensTable } from './lib/firebase.js';

// Middleware
import { tenantMiddleware, requireTenant } from './middleware/tenant.js';
import { verifyToken, requireRole } from './middleware/auth.js';
import { sanitizeBody } from './lib/sanitize.js';
import { loadSubscription, checkTenantActive, checkLimit, requireFeature, getPlanUsageHandler } from './middleware/plan-gate.js';

// Routes
import authRoutes from './routes/auth.js';
import tenantsRoutes from './routes/tenants.js';
import superAdminRoutes from './routes/super-admin.js';
import superAdminEnhancedRoutes from './routes/super-admin-enhanced.js';
import driversRoutes from './routes/drivers.js';
import clientsRoutes from './routes/clients.js';
import ordersRoutes from './routes/orders.js';
import zonesRoutes from './routes/zones.js';
import pricingRoutes from './routes/pricing.js';
import trackingRoutes from './routes/tracking.js';
import dispatchRoutes from './routes/dispatch.js';
import notificationsRoutes from './routes/notifications.js';
import userNotificationsRoutes from './routes/user-notifications.js';
import walletRoutes from './routes/wallet.js';
import invoicesRoutes from './routes/invoices.js';
import { invoicePublicRouter } from './routes/invoices.js';
import reportsRoutes from './routes/reports.js';
import integrationsRoutes from './routes/integrations.js';
import settingsRoutes from './routes/settings.js';
import statsRoutes from './routes/stats.js';
import returnsRoutes from './routes/returns.js';
import codRoutes from './routes/cod.js';
import webhooksRoutes from './routes/webhooks.js';
import uploadsRoutes from './routes/uploads.js';
import auditRoutes from './routes/audit.js';
import driverEarningsRoutes from './routes/driver-earnings.js';
import driverDocumentsRoutes from './routes/driver-documents.js';
import disputesRoutes from './routes/disputes.js';
import financialAdvancedRoutes from './routes/financial-advanced.js';
import clientAuthRoutes from './routes/client-auth.js';
import clientPortalRoutes from './routes/client-portal.js';
import pickupRoutes from './routes/pickup.js';
import multiStopRoutes from './routes/multi-stop.js';
import packagesRoutes from './routes/packages.js';
import { apiKeyAuth } from './middleware/api-key-auth.js';
import apiV1Routes from './routes/api-v1.js';
import publicApiRoutes from './routes/public-api.js';
import countriesRoutes from './routes/countries.js';
import { publicCareersRouter, adminCareersRouter } from './routes/careers.js';
import { legalAdminRouter, legalPublicRouter } from './routes/legal-pages.js';
import driverAppRoutes from './routes/driver-app.js';
import routingRoutes from './routes/routing.js';
import stripeRoutes, { stripe as stripeInstance, handleStripeEvent } from './routes/stripe.js';

const app = express();

// Respect reverse-proxy client IPs (Nginx/Load Balancer) for rate limiting
app.set('trust proxy', 1);

// Middleware
app.use(cors({
  origin: function(origin, callback) {
    // Allow requests from any localhost port and subdomains
    const allowedPatterns = [
      /^http:\/\/localhost:\d+$/,
      /^http:\/\/127\.0\.0\.1:\d+$/,
      /^https?:\/\/.*\.traseallo\.com$/,
      /^https?:\/\/traseallo\.com$/
    ];
    
    if (!origin || allowedPatterns.some(pattern => pattern.test(origin))) {
      callback(null, true);
    } else {
      // Reject unknown origins in production; allow all in development
      if (config.env === 'production') {
        callback(new Error('CORS blocked: origin not allowed'));
      } else {
        callback(null, true);
      }
    }
  },
  credentials: true,
}));

// ── Stripe webhook — MUST be before express.json() to preserve raw body ──
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripeInstance) {
    return res.status(503).json({ error: 'Stripe is not configured' });
  }
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  try {
    if (webhookSecret && sig) {
      event = stripeInstance.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else if (!webhookSecret) {
      console.error('[Stripe Webhook] STRIPE_WEBHOOK_SECRET not set — rejecting unsigned webhook for security');
      return res.status(400).json({ error: 'Webhook secret not configured' });
    } else {
      return res.status(400).json({ error: 'Missing stripe-signature header' });
    }
  } catch (err) {
    console.error('[Stripe Webhook] Signature verification failed:', err.message);
    return res.status(400).json({ error: 'Webhook signature verification failed' });
  }

  try {
    await handleStripeEvent(event);
  } catch (err) {
    console.error('[Stripe Webhook] Processing error:', err.message);
  }
  res.json({ received: true });
});

app.use(express.json());
app.use(cookieParser());
app.use(sanitizeBody); // strip HTML/XSS from all incoming text fields

// Clamp pagination query params to prevent page=0/-1 or limit=999999
app.use((req, _res, next) => {
  if (req.query.page !== undefined) {
    req.query.page = String(Math.max(1, parseInt(req.query.page) || 1));
  }
  if (req.query.limit !== undefined) {
    req.query.limit = String(Math.min(Math.max(1, parseInt(req.query.limit) || 20), 100));
  }
  next();
});

// Pre-parse JWT so tenantMiddleware can resolve tenant from token before per-route authMiddleware runs
app.use((req, _res, next) => {
  const token = req.cookies?.auth_token || req.headers.authorization?.split(' ')[1];
  if (token) {
    const decoded = verifyToken(token);
    if (decoded) req.user = decoded; // lightweight pre-populate; replaced by full DB load in authMiddleware
  }
  next();
});

// ── Health ────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({
    success: true,
    message: 'Trasealla Solutions API is running',
    version: '1.0.0',
    environment: config.env,
    timestamp: new Date().toISOString(),
  });
});

// ── Root + robots.txt (prevent Googlebot 401) ────────────────
app.get('/', (_req, res) => {
  res.json({ success: true, message: 'Trasealla Solutions API', version: '1.0.0' });
});
app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send('User-agent: *\nDisallow: /\n');
});

// ── Public routes (no tenant needed) ─────────────────────
// Public invoice PDF download — QR code scanning (no auth/tenant required)
app.use('/api/invoices/public', invoicePublicRouter);

// ── Landing Page public API (pricing, contact, trial signup) ──
const publicApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again later.' },
});
app.use('/api/public', publicApiLimiter, publicApiRoutes);
app.use('/api/public', publicApiLimiter, publicCareersRouter);
app.use('/api/public', publicApiLimiter, legalPublicRouter);
app.use('/api/countries', countriesRoutes);

// ── MODULE E — External API v1 (API-key auth, before tenant middleware) ──
const apiV1Limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'API rate limit exceeded. Max 500 requests per 15 minutes.' },
});
// Docs endpoint — no auth needed (self-describing API)
app.get('/api/v1/docs', (req, res, next) => {
  // Forward to the router's /docs handler
  req.url = '/docs';
  apiV1Routes(req, res, next);
});
app.use('/api/v1', apiV1Limiter, apiKeyAuth, apiV1Routes);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300,                 // broader auth traffic budget
  standardHeaders: true,
  legacyHeaders: false,
  // Don't count lightweight GETs that are loaded frequently on login screen
  skip: (req) => req.method === 'GET' && (req.path === '/branding' || req.path === '/session'),
  // Scope to IP + credential identifier to avoid one noisy user blocking others on same network
  keyGenerator: (req) => {
    const identifier = String(req.body?.username || req.body?.email || '').trim().toLowerCase();
    return `${ipKeyGenerator(req.ip)}:${identifier || 'anon'}`;
  },
  handler: (req, res) => {
    const resetMs = req.rateLimit?.resetTime
      ? Math.max(0, new Date(req.rateLimit.resetTime).getTime() - Date.now())
      : 0;
    const waitMinutes = Math.max(1, Math.ceil(resetMs / 60000));
    return res.status(429).json({
      success: false,
      message: `Too many requests, please try again in ${waitMinutes} minute(s).`,
    });
  },
});

app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/client-portal/auth', authLimiter, clientAuthRoutes);
app.use('/api/driver-app', authLimiter, driverAppRoutes);
app.use('/api/tenants', tenantsRoutes);
app.use('/api/tracking', trackingRoutes);

const superAdminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please wait a few minutes and try again.' }
});
app.use('/api/super-admin', superAdminLimiter, superAdminRoutes);
app.use('/api/super-admin', superAdminLimiter, superAdminEnhancedRoutes);
app.use('/api/super-admin', superAdminLimiter, adminCareersRouter);
app.use('/api/super-admin', superAdminLimiter, legalAdminRouter);

// Serve uploaded files (public — before tenant middleware)
app.use('/uploads', express.static(uploadsDir));
// Serve via /api/file?path=logos/xxx.png (query param avoids Nginx static asset regex match)
app.get('/api/file', (req, res) => {
  const reqPath = req.query.path;
  if (!reqPath) return res.status(400).json({ success: false, message: 'path required' });
  const filePath = path.join(uploadsDir, reqPath);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(uploadsDir))) return res.status(403).end();
  res.sendFile(resolved, err => { if (err) res.status(404).end(); });
});

// ── S3 file proxy — redirect to pre-signed URL for private S3 objects ──
import { getSignedReadUrl } from './lib/s3.js';
app.get('/api/s3-file/*', async (req, res) => {
  try {
    const key = req.params[0];
    if (!key) return res.status(400).json({ success: false, message: 'S3 key required' });
    const signedUrl = await getSignedReadUrl(key, 3600); // 1 hour expiry
    return res.redirect(signedUrl);
  } catch (err) {
    console.error('S3 file proxy error:', err.message);
    return res.status(404).json({ success: false, message: 'File not found' });
  }
});

// ── Optional auth (parse JWT if present, so tenantMiddleware can resolve tenant from user) ──
app.use(async (req, _res, next) => {
  try {
    const token = req.cookies?.auth_token || req.headers.authorization?.split(' ')[1];
    if (token) {
      const decoded = verifyToken(token);
      if (decoded) {
        const [user] = await query(
          'SELECT id, tenant_id, username, email, full_name, role, role_id, is_active, is_owner FROM users WHERE id = ?',
          [decoded.id]
        );
        if (user && user.is_active) {
          req.user = user;
          req.tenantId = user.tenant_id;
        }
      }
    }
  } catch {}
  next();
});

// ── Tenant-scoped routes ──────────────────────────────────────
app.use(tenantMiddleware);
app.use(requireTenant); // Reject requests without resolved tenant context
app.use(loadSubscription); // D.1 — Load subscription/plan for every tenant request
app.use(checkTenantActive()); // D.4 — Block suspended/cancelled tenants + trial grace period

// D.2/D.5 — Plan usage endpoint (for frontend badges & indicators)
app.get('/api/plan-usage', requireRole('admin', 'dispatcher', 'client'), getPlanUsageHandler);

// D.2 — Limit-enforced routes
app.use('/api/drivers', requireRole('admin', 'dispatcher', 'driver'), driversRoutes);
app.use('/api/clients', requireRole('admin', 'dispatcher'), clientsRoutes);
app.use('/api/orders', requireRole('admin', 'dispatcher', 'driver'), ordersRoutes);
app.use('/api/zones', requireRole('admin'), zonesRoutes);
app.use('/api/pricing', requireRole('admin'), pricingRoutes);
app.use('/api/dispatch', requireRole('admin', 'dispatcher'), dispatchRoutes);
app.use('/api/routing', requireRole('admin', 'dispatcher', 'driver'), routingRoutes);
app.use('/api/pickup', requireRole('admin', 'dispatcher', 'driver'), pickupRoutes);
app.use('/api/notifications', requireRole('admin', 'dispatcher', 'driver'), notificationsRoutes);
app.use('/api/user-notifications', requireRole('admin', 'dispatcher', 'driver'), userNotificationsRoutes);
app.use('/api/wallet', requireRole('admin', 'dispatcher', 'driver'), walletRoutes);
app.use('/api/invoices', requireRole('admin', 'dispatcher'), invoicesRoutes);
app.use('/api/reports', requireRole('admin', 'dispatcher'), reportsRoutes);
// D.3 — Feature-gated routes (Premium+)
app.use('/api/integrations', requireRole('admin'), requireFeature('api_access'), integrationsRoutes);
app.use('/api/settings', requireRole('admin'), settingsRoutes);
app.use('/api/stats', requireRole('admin', 'dispatcher'), statsRoutes);
app.use('/api/returns', requireRole('admin', 'dispatcher'), returnsRoutes);
app.use('/api/cod', requireRole('admin', 'dispatcher', 'driver'), codRoutes);
app.use('/api/webhooks', requireRole('admin'), requireFeature('api_access'), webhooksRoutes);
app.use('/api/uploads', requireRole('admin', 'dispatcher', 'driver'), uploadsRoutes);
app.use('/api/audit', requireRole('admin'), auditRoutes);
app.use('/api/driver-earnings', requireRole('admin', 'dispatcher', 'driver'), driverEarningsRoutes);
app.use('/api/driver-documents', requireRole('admin', 'dispatcher', 'manager'), driverDocumentsRoutes);
app.use('/api/disputes', requireRole('admin', 'dispatcher'), disputesRoutes);
app.use('/api/financial', requireRole('admin'), requireFeature('advanced_reporting'), financialAdvancedRoutes);
app.use('/api/client-portal', requireRole('client'), clientPortalRoutes);
app.use('/api/multi-stop', requireRole('admin', 'dispatcher', 'driver'), multiStopRoutes);
app.use('/api/packages', requireRole('admin', 'dispatcher', 'driver'), packagesRoutes);
app.use('/api/stripe', requireRole('admin'), stripeRoutes);

// ── 404 / Error ───────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ success: false, message: 'Endpoint not found' });
});

app.use((err, _req, res, _next) => {
  console.error('Server error:', err);
  res.status(500).json({ success: false, message: 'Internal server error' });
});

// ── Start ─────────────────────────────────────────────────────
async function start() {
  try {
    await initDatabase();
    await ensurePushTable();
    await ensureDeviceTokensTable();
    await addPerformanceIndexes();
    const httpServer = http.createServer(app);
    initSocket(httpServer);
    httpServer.listen(config.port, () => {
      console.log(`
╔══════════════════════════════════════════════════════════════╗
║        Trasealla Solutions PLATFORM — BACKEND                 ║
╠══════════════════════════════════════════════════════════════╣
║  🚀 Server:  http://localhost:${config.port}                       ║
║  📊 Health:  http://localhost:${config.port}/api/health            ║
║  🗄️  DB:     traseallo_delivery                              ║
╚══════════════════════════════════════════════════════════════╝
      `);
      // Start scheduled email reports (non-blocking)
      startScheduledReports().catch(err => console.error('Scheduler init warning:', err.message));
      // D.4 — Start daily trial expiry enforcement cron
      startTrialEnforcer();
      // D.5 — Start daily data retention enforcement cron
      startDataRetention();
      // D.6 — Start delivery delay checker (every 30 min)
      startDeliveryDelayChecker();
      // D.6b — Start notification table cleanup (daily 03:15)
      startNotificationCleanup();
      // D.7 — Start acceptance timeout checker (every 5 min)
      startAcceptanceTimeout();
      // D.8 — Start stale driver checker (every 10 min)
      startStaleDriverChecker();
      // M15 — Driver document expiry reminders (daily 08:00)
      startDocExpiryCron();
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

start();
