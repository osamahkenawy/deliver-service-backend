import 'dotenv/config';
import http from 'http';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { config } from './config.js';
import { initDatabase, execute } from './lib/database.js';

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

// Middleware
import { tenantMiddleware } from './middleware/tenant.js';

// Routes
import authRoutes from './routes/auth.js';
import tenantsRoutes from './routes/tenants.js';
import superAdminRoutes from './routes/super-admin.js';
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
import reportsRoutes from './routes/reports.js';
import integrationsRoutes from './routes/integrations.js';
import settingsRoutes from './routes/settings.js';
import statsRoutes from './routes/stats.js';
import returnsRoutes from './routes/returns.js';
import codRoutes from './routes/cod.js';
import webhooksRoutes from './routes/webhooks.js';

const app = express();

// Middleware
app.use(cors({
  origin: function(origin, callback) {
    // Allow requests from any localhost port and subdomains
    const allowedPatterns = [
      /^http:\/\/localhost:\d+$/,
      /^http:\/\/127\.0\.0\.1:\d+$/,
      /^https?:\/\/.*\.trasealla\.com$/,
      /^https?:\/\/trasealla\.com$/
    ];
    
    if (!origin || allowedPatterns.some(pattern => pattern.test(origin))) {
      callback(null, true);
    } else {
      callback(null, true); // Allow all in development
    }
  },
  credentials: true,
}));
app.use(express.json());
app.use(cookieParser());

// ── Health ────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({
    success: true,
    message: 'Trasealla Delivery API is running',
    version: '1.0.0',
    environment: config.env,
    timestamp: new Date().toISOString(),
  });
});

// ── Public routes (no tenant needed) ─────────────────────────
app.use('/api/auth', authRoutes);
app.use('/api/tenants', tenantsRoutes);
app.use('/api/tracking', trackingRoutes);
app.use('/api/super-admin', superAdminRoutes);

// ── Tenant-scoped routes ──────────────────────────────────────
app.use(tenantMiddleware);

app.use('/api/drivers', driversRoutes);
app.use('/api/clients', clientsRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/zones', zonesRoutes);
app.use('/api/pricing', pricingRoutes);
app.use('/api/dispatch', dispatchRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/user-notifications', userNotificationsRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/invoices', invoicesRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/integrations', integrationsRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/stats', statsRoutes);
app.use('/api/returns', returnsRoutes);
app.use('/api/cod', codRoutes);
app.use('/api/webhooks', webhooksRoutes);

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
    await addPerformanceIndexes();
    const httpServer = http.createServer(app);
    initSocket(httpServer);
    httpServer.listen(config.port, () => {
      console.log(`
╔══════════════════════════════════════════════════════════════╗
║        TRASEALLA DELIVERY PLATFORM — BACKEND                 ║
╠══════════════════════════════════════════════════════════════╣
║  🚀 Server:  http://localhost:${config.port}                       ║
║  📊 Health:  http://localhost:${config.port}/api/health            ║
║  🗄️  DB:     trasealla_delivery                              ║
╠══════════════════════════════════════════════════════════════╣
║  SUPER ADMIN                                                 ║
║  👤 admin@trasealla.com  /  Trasealla@2026!                  ║
╚══════════════════════════════════════════════════════════════╝
      `);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

start();
