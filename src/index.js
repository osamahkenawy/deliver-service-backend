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
import { startDeliveryDelayChecker } from './lib/delivery-delay-checker.js';
import { startNotificationCleanup } from './lib/notification-cleanup.js';
import { startAcceptanceTimeout } from './lib/acceptance-timeout.js';
import { startStaleDriverChecker } from './lib/stale-driver-checker.js';
import { startAutoAssign } from './lib/auto-assign.js';
import { startZoneReturns } from './lib/driver-zones.js';
import { runFinanceStartupTasks } from './lib/order-lifecycle.js';
import { ensureMerchantPayoutSchema } from './lib/merchant-payouts.js';
import { markOldNoMerchantInvoicesPaid } from './lib/senders.js';
import { startDocExpiryCron } from './lib/doc-expiry-cron.js';
import { ensureWhatsAppSchema } from './lib/whatsapp-messages.js';
import { startWhatsAppSync } from './lib/whatsapp-editor.js';
import { ensureInboxSchema } from './lib/whatsapp-inbox.js';
import { mountWhatsAppWebhook } from './routes/whatsapp-webhook.js';
import { mountSallaWebhook } from './routes/salla-webhook.js';
import { mountZohoBooksCallback } from './routes/zoho-books-callback.js';
import { mountQuickBooksCallback } from './routes/quickbooks-callback.js';
import whatsappInboxRoutes from './routes/whatsapp-inbox.js';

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
import { verifyToken, requireRole, authMiddleware } from './middleware/auth.js';
import { driverBlockedSql, driverDeactivatedBody, isBlocked } from './lib/driver-access.js';
import { sanitizeBody } from './lib/sanitize.js';
import { loadSubscription, checkTenantActive, checkLimit, requireFeature, getPlanUsageHandler } from './middleware/plan-gate.js';

// Routes
import authRoutes from './routes/auth.js';
import tenantsRoutes from './routes/tenants.js';
import superAdminRoutes from './routes/super-admin.js';
import superAdminEnhancedRoutes from './routes/super-admin-enhanced.js';
import superAdminConsoleRoutes from './routes/super-admin-console.js';
import superAdminTeamRoutes from './routes/super-admin-team.js';
import { superAdminScopeGate } from './lib/super-admin-scope.js';
import driversRoutes from './routes/drivers.js';
import clientsRoutes from './routes/clients.js';
import ordersRoutes from './routes/orders.js';
import searchRoutes from './routes/search.js';
import zonesRoutes from './routes/zones.js';
import pricingRoutes from './routes/pricing.js';
import trackingRoutes from './routes/tracking.js';
import dispatchRoutes from './routes/dispatch.js';
import notificationsRoutes from './routes/notifications.js';
import userNotificationsRoutes from './routes/user-notifications.js';
import walletRoutes from './routes/wallet.js';
import invoicesRoutes from './routes/invoices.js';
import { invoicePublicRouter } from './routes/invoices.js';
import statementsPublicRouter from './routes/statements-public.js';
import reportsV2Routes from './routes/reports-v2.js';
import integrationsRoutes from './routes/integrations.js';
import storeIntegrationsRoutes from './routes/store-integrations.js';
import { startIntegrationChecks } from './lib/integrations/engine.js';
import settingsRoutes, { listCategories } from './routes/settings.js';
import whatsappRoutes from './routes/whatsapp.js';
import whatsappBulkRoutes from './routes/whatsapp-bulk.js';
import statsRoutes, { setupStatusHandler } from './routes/stats.js';
import returnsRoutes from './routes/returns.js';
import codRoutes from './routes/cod.js';
import webhooksRoutes from './routes/webhooks.js';
import uploadsRoutes from './routes/uploads.js';
import auditRoutes from './routes/audit.js';
import driverEarningsRoutes from './routes/driver-earnings.js';
import driverSettlementRoutes from './routes/driver-settlements.js';
import importRoutes from './routes/imports.js';
import { ensureOrderSourceColumns } from './lib/order-source.js';
import { ensureAdAttributionTable, rememberAdClick } from './lib/ad-attribution.js';
import { ensureOutForDeliveryStatus } from './lib/order-status.js';
import { ensureCodCollectedAmountColumn } from './lib/cod-cash.js';
import { ensureCloseSchema } from './lib/order-close.js';
import { ensurePaidByColumn, ensurePaidProofColumn } from './lib/driver-cash.js';
import { ensureWarehouseSchema } from './lib/warehouses.js';
import warehouseRoutes from './routes/warehouses.js';
import runSheetRoutes from './routes/run-sheets.js';
import statusLabelsRoutes from './routes/status-labels.js';
import supportTicketRoutes, { superAdminSupportRouter } from './routes/support-tickets.js';
import { ensureSupportTicketSchema } from './lib/support-tickets.js';
import merchantCaseRoutes from './routes/merchant-cases.js';
// Traseallo AI, powered by Claude (docs/claude-integration-2026-11). Loaded on its own, without a top level
// await: a server where routes/ai.js or @anthropic-ai/sdk isn't there yet (a partial deploy) still starts, and
// these two routers stay empty (requests fall through to the next router or the 404).
const aiRoutes = express.Router();
const superAdminAiRouter = express.Router();
import('./routes/ai.js')
  .then((m) => { aiRoutes.use(m.default); superAdminAiRouter.use(m.superAdminAiRouter); })
  .catch((e) => console.error('[ai] Traseallo AI routes not loaded:', e.message));
// Traseallo MCP: Claude and other AI apps (docs/mcp-2026-11-27). Loaded on its own like Traseallo AI. The public part
// answers only on MCP_PUBLIC_URL's host (mcp.traseallo.com) and only with MCP_ENABLED=1, so other hosts see no change.
const mcpPublicRoutes = express.Router();
const mcpConnectRoutes = express.Router();
import('./mcp/index.js')
  .then((m) => { mcpPublicRoutes.use(m.publicRouter); mcpConnectRoutes.use(m.connectRouter); })
  .catch((e) => console.error('[mcp] Traseallo MCP routes not loaded:', e.message));
import { ensureMerchantCaseSchema } from './lib/merchant-case-schema.js';
import { ensureDriverSettlementSchema } from './lib/driver-settlements.js';
import { ensureInvoiceLedgerSchema } from './lib/invoice-payments.js';
import { ensurePeriodInvoiceSchema, startPeriodInvoices } from './lib/period-invoices.js';
import { startPriceNotices } from './lib/merchant-price-notices.js';
import { startMerchantPause } from './lib/merchant-pause.js';
import { ensureSignupColumns } from './lib/merchant-signup.js';
import { ensurePromiseColumn } from './lib/merchant-performance.js';
import { startDeliveryTries } from './lib/delivery-tries.js';
import { notifyKeptTooLong } from './lib/notify.js';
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
import { visitorKey } from './lib/rate-limits.js';
import { roleAreaGate } from './lib/role-areas.js';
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
  // A download's own name reaches the page from here (owner, Nov 21 2026: the shipper's name and the day on the file).
  // Without this the dashboard on another port reads no Content-Disposition and every file falls back to a plain name.
  exposedHeaders: ['Content-Disposition', 'X-Export-Total', 'X-Export-Capped', 'X-Label-Format', 'X-Label-Count', 'X-Label-Pages'],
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
    console.error(`[Stripe Webhook] Processing error (${event.type} ${event.id}):`, err.message);
    // A non-2xx makes Stripe retry the event with backoff for up to 3 days.
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
  res.json({ received: true });
});

// Meta's WhatsApp webhook (release A): signed on the raw body, so before express.json()
mountWhatsAppWebhook(app);
// Salla's webhook and install step (store integrations I5): signed on the raw body, so before express.json() too
mountSallaWebhook(app);
// Zoho's redirect after a company approves Zoho Books (release ZB1): public, the signed state says who asked
mountZohoBooksCallback(app);
// Intuit's redirect after a company approves QuickBooks (release QB1): public, the signed state says who asked
mountQuickBooksCallback(app);

// The driver app sends signatures as base64 data URLs in JSON bodies, which the 100kb default rejected.
// Only signed-in drivers (Bearer JWT, role driver) get the larger limit on driver-app and package calls:
// sanitizeBody's cost grows with body size, so everyone else keeps 100kb. A body parsed here is skipped below.
const signatureJson = express.json({ limit: '5mb' });
const signedInSignatureJson = (req, res, next) => {
  const auth = req.headers.authorization;
  const decoded = auth?.startsWith('Bearer ') ? verifyToken(auth.slice(7)) : null;
  if (decoded?.role === 'driver') return signatureJson(req, res, next);
  return next();
};
app.use('/api/driver-app', signedInSignatureJson);
app.use('/api/packages', signedInSignatureJson);
// Imports send up to 500 rows a call (a check, the whole file up to 5,000): signed-in admins and dispatchers get the larger limit there
const importJson = express.json({ limit: '10mb' });
app.use('/api/imports', (req, res, next) => {
  const auth = req.headers.authorization;
  const decoded = auth?.startsWith('Bearer ') ? verifyToken(auth.slice(7)) : null;
  return ['admin', 'dispatcher'].includes(decoded?.role) ? importJson(req, res, next) : next();
});
app.use(express.json());
app.use(cookieParser());
app.use(sanitizeBody); // strip HTML/XSS from all incoming text fields

// Clamp pagination query params to prevent page=0/-1 or limit=999999. Pages go up to 1,000 rows and
// exports (export=1) up to 50,000; each route keeps its own cap on top. This was 100 for everything,
// which silently cut exports, driver pickers and the invoices list (release 1.0, Q16).
app.use((req, _res, next) => {
  if (req.query.page !== undefined) {
    req.query.page = String(Math.max(1, parseInt(req.query.page) || 1));
  }
  if (req.query.limit !== undefined) {
    const maxLimit = req.query.export === '1' ? 50000 : 1000;
    req.query.limit = String(Math.min(Math.max(1, parseInt(req.query.limit) || 20), maxLimit));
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
  keyGenerator: (req) => visitorKey(req, 'public'),
  message: { success: false, message: 'Too many requests. Please try again later.' },
});
app.use('/api/public', publicApiLimiter, publicApiRoutes);
app.use('/api/public', publicApiLimiter, publicCareersRouter);
app.use('/api/public', publicApiLimiter, legalPublicRouter);
// A shipper's statement PDF from the link sent on WhatsApp (Velora, Nov 19 2026): the token is the key
app.use('/api/statements/public', publicApiLimiter, statementsPublicRouter);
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
// Traseallo MCP sign in and /mcp (mcp.traseallo.com only): before the company routes, like API v1
app.use(mcpPublicRoutes);

const tooManyRequestsHandler = (req, res) => {
  const resetMs = req.rateLimit?.resetTime
    ? Math.max(0, new Date(req.rateLimit.resetTime).getTime() - Date.now())
    : 0;
  const waitMinutes = Math.max(1, Math.ceil(resetMs / 60000));
  return res.status(429).json({
    success: false,
    message: `Too many requests, please try again in ${waitMinutes} minute(s).`,
  });
};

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
  handler: tooManyRequestsHandler,
});

// Signed-in driver-app calls get one bucket per user. Behind Cloudflare req.ip is the edge IP, so on
// authLimiter every driver's location pings, polls and uploads shared a single `${ip}:anon` bucket.
const driverAppUserLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,                 // per driver; normal use is ~50-100 calls / 15 min
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `driver-app-user:${req.user.id}`,
  handler: tooManyRequestsHandler,
});
// Routes that run before sign-in stay on authLimiter even when a token is sent
// (login and reset-password also have their own failure limiters in the router)
const DRIVER_APP_PUBLIC_PATHS = new Set(['/login', '/forgot-password', '/reset-password', '/apply']);
const driverAppLimiter = (req, res, next) => {
  const routePath = req.path.toLowerCase().replace(/\/+$/, '');
  const perUser = req.user?.id && !DRIVER_APP_PUBLIC_PATHS.has(routePath);
  return (perUser ? driverAppUserLimiter : authLimiter)(req, res, next);
};

app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/client-portal/auth', authLimiter, clientAuthRoutes);
app.use('/api/driver-app', driverAppLimiter, driverAppRoutes);
app.use('/api/tenants', tenantsRoutes);
app.use('/api/tracking', trackingRoutes);

const superAdminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please wait a few minutes and try again.' }
});
// Limited super admins (lib/super-admin-scope.js, Nov 23 2026): before every super admin router, a limited login
// reaches only its own companies' paths; full super admins pass unchanged
app.use('/api/super-admin', superAdminScopeGate);
// Support tickets (/api/super-admin/support/...) first: the routers below have no /support paths
app.use('/api/super-admin', superAdminLimiter, superAdminSupportRouter);
app.use('/api/super-admin', superAdminLimiter, superAdminRoutes);
// Super admin console (docs/super-admin-2026-11): /console/* and the sign in code at /login/verify, before the routers that guard every path
app.use('/api/super-admin', superAdminLimiter, superAdminConsoleRoutes);
app.use('/api/super-admin', superAdminLimiter, superAdminTeamRoutes); // /console/team: add limited super admins, choose their companies
app.use('/api/super-admin', superAdminLimiter, superAdminAiRouter); // /console/ai-usage, its own super admin check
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
// Every route below is signed in, so a deactivated driver's token is refused here (lib/driver-access.js).
app.use(async (req, res, next) => {
  try {
    const token = req.cookies?.auth_token || req.headers.authorization?.split(' ')[1];
    if (token) {
      const decoded = verifyToken(token);
      if (decoded) {
        const [user] = await query(
          `SELECT u.id, u.tenant_id, u.username, u.email, u.full_name, u.role, u.role_id, u.is_active, u.is_owner,
                  ${driverBlockedSql('u')} AS driver_blocked
             FROM users u WHERE u.id = ?`,
          [decoded.id]
        );
        if (user && isBlocked(user.driver_blocked)) return res.status(401).json(driverDeactivatedBody());
        if (user) delete user.driver_blocked;
        if (user && user.is_active) {
          req.user = user;
          req.tenantId = user.tenant_id;
          req.impersonatedBy = decoded.impersonated_by;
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
app.use(rememberAdClick); // Which ad a company came from, for conversions reported later (lib/ad-attribution.js)
app.use(roleAreaGate); // A role's pages hold on the server too: a dispatcher level role is refused the API of pages it leaves out (lib/role-areas.js, Team T4)

// D.2/D.5 — Plan usage endpoint (for frontend badges & indicators)
// Staff only (release 1.8e, R7): no portal page reads it, and any merchant login (a sign up too) could read the
// company's plan, orders this month and seats
app.get('/api/plan-usage', requireRole('admin', 'dispatcher'), getPlanUsageHandler);
// New-account onboarding checklist counts (zones, pricing rules, drivers, merchants, orders)
app.get('/api/dashboard/setup-status', requireRole('admin', 'dispatcher'), setupStatusHandler);

// D.2 — Limit-enforced routes
app.use('/api/drivers', requireRole('admin', 'dispatcher', 'driver'), driversRoutes);
app.use('/api/clients', requireRole('admin', 'dispatcher'), clientsRoutes);
app.use('/api/orders', requireRole('admin', 'dispatcher', 'driver'), ordersRoutes);
app.use('/api/zones', requireRole('admin', 'dispatcher'), zonesRoutes);
app.use('/api/pricing', requireRole('admin'), pricingRoutes);
app.use('/api/dispatch', requireRole('admin', 'dispatcher'), dispatchRoutes);
app.use('/api/search', requireRole('admin', 'dispatcher'), searchRoutes); // one search: top bar and Cmd+K (release 1.4a)
app.use('/api/routing', requireRole('admin', 'dispatcher', 'driver'), routingRoutes);
app.use('/api/pickup', requireRole('admin', 'dispatcher', 'driver'), pickupRoutes);
app.use('/api/notifications', requireRole('admin', 'dispatcher', 'driver'), notificationsRoutes);
app.use('/api/user-notifications', requireRole('admin', 'dispatcher', 'driver'), userNotificationsRoutes);
// Company money: staff only. Drivers were let in and could top up the wallet or settle their own
// COD; the driver app has its own /api/driver-app/cod routes.
app.use('/api/wallet', requireRole('admin', 'dispatcher'), walletRoutes);
app.use('/api/invoices', requireRole('admin', 'dispatcher'), invoicesRoutes);
app.use('/api/reports/v2', requireRole('admin', 'dispatcher'), reportsV2Routes);
// D.3 — Feature-gated routes (Premium+)
app.use('/api/integrations', requireRole('admin'), requireFeature('api_access'), integrationsRoutes);
// Store integrations: Shopify, WooCommerce (docs/integrations-2026-11, release I1); the plan's store limit is checked inside
app.use('/api/store-integrations', requireRole('admin'), storeIntegrationsRoutes);
// Order categories are read by the order form, which dispatchers use too (the rest of /settings is admin-only)
app.get('/api/settings/categories', authMiddleware, requireRole('admin', 'dispatcher'), listCategories);
app.use('/api/settings', requireRole('admin'), settingsRoutes);
// (before /api/whatsapp, which is admin only: dispatchers send bulk messages too)
app.use('/api/whatsapp/bulk', requireRole('admin', 'dispatcher'), whatsappBulkRoutes);
// Dispatch › Chats and the order panel's Chat tab (release A): dispatchers answer customers too
app.use('/api/whatsapp/inbox', requireRole('admin', 'dispatcher'), whatsappInboxRoutes);
app.use('/api/whatsapp', requireRole('admin'), whatsappRoutes);
app.use('/api/stats', requireRole('admin', 'dispatcher'), statsRoutes);
app.use('/api/returns', requireRole('admin', 'dispatcher'), returnsRoutes);
app.use('/api/cod', requireRole('admin', 'dispatcher'), codRoutes);
app.use('/api/webhooks', requireRole('admin'), requireFeature('api_access'), webhooksRoutes);
app.use('/api/uploads', requireRole('admin', 'dispatcher', 'driver'), uploadsRoutes);
app.use('/api/audit', requireRole('admin'), auditRoutes);
app.use('/api/driver-earnings', requireRole('admin', 'dispatcher', 'driver'), driverEarningsRoutes);
app.use('/api/driver-settlements', requireRole('admin', 'dispatcher'), driverSettlementRoutes);
app.use('/api/imports', requireRole('admin', 'dispatcher'), importRoutes);
app.use('/api/warehouses', requireRole('admin', 'dispatcher'), warehouseRoutes);
app.use('/api/run-sheets', requireRole('admin', 'dispatcher'), runSheetRoutes);
// The company's names for the order statuses: read by every signed in user (staff, drivers,
// merchants), changed by admins (the route checks)
// Support tickets to Traseallo: every staff user of the company (drivers and merchants have their own channels)
app.use('/api/support', requireRole('admin', 'dispatcher'), supportTicketRoutes);
app.use('/api/ai', requireRole('admin', 'dispatcher'), aiRoutes);
app.use('/api/mcp-connect', mcpConnectRoutes); // the Allow screen and Connected AI apps (its own sign in and role checks)
// Merchant Cases, the team's side (release 1.8f-f): Merchants or Cashflow roles (roleAreaGate, then the router's own check)
app.use('/api/merchant-cases', requireRole('admin', 'dispatcher'), merchantCaseRoutes);
app.use('/api/status-labels', (req, res, next) => (req.user ? next() : res.status(401).json({ success: false, message: 'Authentication required' })), statusLabelsRoutes);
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
  // A body that is not valid JSON, or too big: the sender's mistake, so 400 / 413 with the reason, not 500 (Nov 24 2026,
  // docs/api-order-500-2026-11-24: an API integrator's broken JSON looked like our failure)
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, code: 'INVALID_JSON', message: 'The request body is not valid JSON' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ success: false, code: 'BODY_TOO_LARGE', message: 'The request body is too large' });
  }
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
    await ensureOrderSourceColumns(); // orders.reference_id / created_via (never throws; retried on first use)
    await ensureOutForDeliveryStatus(); // order step out_for_delivery in the status ENUMs (never throws)
    await ensureWarehouseSchema(); // warehouses + orders.warehouse_id (never throws)
    await ensureSupportTicketSchema(); // support ticket columns, files and history tables (never throws)
    await ensureAdAttributionTable(); // tenant_ad_attribution (never throws; retried on first use)
    await ensureCodCollectedAmountColumn(); // orders.cod_collected_amount, the cash a driver took (never throws)
    // Closed after Delivered (Velora, Nov 19 2026): orders.closed_at / closed_by. Never throws here: retried on first use
    await ensureCloseSchema().catch(err => console.error('[OrderClose] columns:', err.message));
    // How the customer paid at the door (Velora, Nov 19 2026): Zoho's door journal reads it before anyone opens Collect cash
    await ensurePaidByColumn().catch(err => console.error('[DriverCash] cod_paid_by:', err.message));
    // The photo of a bank transfer or card receipt the driver took at the door (driver app 2.0.3). Retried on first use
    await ensurePaidProofColumn().catch(err => console.error('[DriverCash] cod_paid_proof_url:', err.message));
    // Sign ups wait for the company's OK (release 1.8e): clients.approval and the M6 columns before any sign up comes in.
    // Never throws here: on a failure sign ups and the Merchants list retry it and fail closed until it works
    await ensureSignupColumns().catch(err => console.error('[MerchantSignup] columns:', err.message));
    // A merchant's own delivery promise (release 1.8f-d, R2): clients.promise. Never throws here: the Performance tab and the
    // promise card try again on first use and answer 503 NOT_READY until it works
    await ensurePromiseColumn().catch(err => console.error('[MerchantPerformance] column:', err.message));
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
      // D.5 — Data retention cron removed: tenant data is never deleted automatically
      // (see lib/data-retention.js). Plan data_retention_days only limits report ranges.
      // D.6 — Start delivery delay checker (every 30 min)
      startDeliveryDelayChecker();
      // D.6b — Start notification table cleanup (daily 03:15)
      startNotificationCleanup();
      // D.7 — Start acceptance timeout checker (every 5 min)
      startAcceptanceTimeout();
      // D.8 — Start stale driver checker (every 10 min)
      startStaleDriverChecker();
      // Settings › Automation › "Assign new orders automatically" (every minute, companies that switched it on)
      startAutoAssign();
      // Store integrations: new and changed store orders every 2 minutes, status back on every change
      startIntegrationChecks();
      // Drivers covering another zone go back when their time is up
      startZoneReturns();
      // M15 — Driver document expiry reminders (daily 08:00)
      startDocExpiryCron();
      // Merchant price change notices (release 1.8c-b): the hourly job sets the new fees on their start day
      startPriceNotices();
      // Pause new orders (release 1.8d-b1): the hourly job opens them again on the day set
      startMerchantPause();
      // Tries and days at the hub (release 1.8d-c): the hourly job tells merchants about orders kept too long
      startDeliveryTries(notifyKeptTooLong);
      // Wallet COD ledger repair + one-off money-settings changes (lib/order-lifecycle.js), and the
      // merchant payout table + cutover (lib/merchant-payouts.js); after the startup migrations so
      // their ALTERs on orders don't deadlock each other
      runFinanceStartupTasks().catch(err => console.error('Finance startup tasks:', err.message));
      // Driver closings: their tables, and the day closings start (earnings written before stay out)
      ensureDriverSettlementSchema().catch(err => console.error('Driver closings schema:', err.message));
      // Merchant payouts, then dated invoice payments (filled once from history) for merchant statements
      ensureMerchantPayoutSchema()
        .catch(err => console.error('[MerchantPayouts] schema:', err.message))
        .then(() => ensureInvoiceLedgerSchema())
        .catch(err => console.error('[InvoicePayments] schema:', err.message))
        // Senders who aren't merchants (release 2.1s-a): their columns and book, then old open fee invoices paid once (D90)
        .then(() => markOldNoMerchantInvoicesPaid())
        .catch(err => console.error('[Senders] schema:', err.message))
        // Period invoices (release 2.1e-a): their tables, then the hourly job that issues the weekly and monthly ones
        .then(() => ensurePeriodInvoiceSchema())
        .then(() => startPeriodInvoices())
        .catch(err => console.error('[PeriodInvoices] start:', err.message))
        // WhatsApp messages in every language (release T): wa_message_versions and orders.recipient_language, after the
        // ALTERs above; never throws (routes try again on first use). Then the job that reads Meta for waiting versions
        .then(() => ensureWhatsAppSchema())
        .then(() => ensureInboxSchema()) // customer replies (release A): wa_contacts, wa_messages
        .then(() => startWhatsAppSync())
        .catch(err => console.error('[WhatsApp] start:', err.message));
      // Merchant Cases (release 1.8f-f, R2): their tables and the case links on the payout and driver adjustments, after the
      // tables they alter. Never throws; until it works every case route answers 503 and tries again
      ensureMerchantCaseSchema().then(ok => { if (!ok) console.error('[MerchantCases] schema not ready: case routes answer 503 until it works'); });
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

start();
