import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { config } from './config';
import logger from './utils/logger';
import apiRoutes from './routes/api';
import accountsRoutes from './routes/accounts';
import webhookRoutes from './routes/webhooks';
import delhiveryWebhookRoutes from './routes/delhivery-webhooks';
import velocityWebhookRoutes from './routes/velocity-webhooks';
import portalRoutes from './routes/portal';
import graphqlRoutes from './routes/graphql';
import extensionsRoutes from './routes/api-extensions';
import { redactLoggedUrl } from './modules/returns/portal-link';
import scheduler from './jobs/scheduler';
import prisma from './database/prisma';
import { normalizeLegacyShipmentCouriers } from './utils/courier';
import { requireAuth } from './middleware/auth.middleware';

import { safeErrors } from './routes/request-guards';
import path from 'path';
import fs from 'fs';

const app = express();

// Trust reverse proxy (Traefik / Cloudflare multi-hop proxy)
app.set('trust proxy', true);

// One string per query key: a repeated or nested key (?q=a&q=b, ?q[x]=1) would reach handlers as
// an array or object and fail with a 500.
app.set('query parser', (query: string) => Object.fromEntries(new URLSearchParams(query)));

// Unconditionally redirect HTTP to HTTPS behind reverse proxies
app.use((req, res, next) => {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const cfVisitor = req.headers['cf-visitor'];
  const isHttps =
    req.secure ||
    forwardedProto === 'https' ||
    (typeof forwardedProto === 'string' && forwardedProto.split(',')[0].trim() === 'https') ||
    (typeof cfVisitor === 'string' && cfVisitor.includes('"https"'));
  const isLocalhost =
    req.hostname === 'localhost' ||
    req.hostname === '127.0.0.1' ||
    req.ip === '127.0.0.1' ||
    req.ip === '::1';

  if (!isHttps && !isLocalhost) {
    const host = req.headers.host || 'shopify.youthnic.shop';
    return res.redirect(301, `https://${host}${req.url}`);
  }
  next();
});

// Security (allow loading images and assets for SPA, enforce HSTS)
app.use(helmet({
  crossOriginResourcePolicy: false,
  contentSecurityPolicy: false,
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  },
}));

// Additional HSTS & Upgrade-Insecure-Requests enforcement middleware
app.use((_req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  res.setHeader(
    'Content-Security-Policy',
    "upgrade-insecure-requests; default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval' https://*.firebaseapp.com https://*.googleapis.com https://*.firebaseio.com https://*.gstatic.com https://fonts.googleapis.com https://fonts.gstatic.com;"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// CORS
app.use(cors({ origin(origin, cb) { const allowed = new Set([config.appBaseUrl, 'http://localhost:5173', 'http://localhost:3000', 'http://127.0.0.1:5173'].map((o) => o.replace(/\/$/, ''))); return cb(null, !origin || allowed.has(origin.replace(/\/$/, ''))); } })); // first-party only: SPA is same-origin (Vite proxies in dev); no-Origin callers (webhooks/curl) pass

// Logging. Same as morgan's "combined" format, but a webhook secret passed as
// ?secret= and customer return-portal link tokens (/r/<token>,
// /api/portal/returns/<token>) are masked so they never land in the log files.
morgan.token('safe-url', (req: any) => redactLoggedUrl(req.originalUrl || req.url));
morgan.token('safe-referrer', (req: any) => redactLoggedUrl(req.headers?.referer || req.headers?.referrer));
app.use(
  morgan(
    ':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":safe-referrer" ":user-agent"',
    { stream: { write: (msg) => logger.info(msg.trim()) } }
  )
);

// Serve static logos (Easebuzz, GoKwik, Delhivery)
app.use('/logos', express.static(path.join(__dirname, '../frontend/public/logos')));

// Raw body capture for Shopify and Cashfree webhooks (needed for HMAC verification)
// This must be registered BEFORE the JSON parser for the webhook route
app.use(
  ['/webhooks/shopify', '/webhooks/cashfree'],
  express.json({
    limit: '10mb',
    verify: (req: any, _res, buf) => {
      // Store raw body for HMAC verification
      req.rawBody = buf.toString('utf8');
    },
  })
);

// JSON and urlencoded parser for all other routes
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// Delhivery sometimes posts scan-push bodies as text/plain JSON.
app.use(
  ['/webhooks/delhivery', '/delhivery'],
  express.text({ type: ['text/plain', 'text/json', 'application/octet-stream'], limit: '10mb' })
);

// Routes
app.use('/webhooks', webhookRoutes);
app.use('/webhooks', delhiveryWebhookRoutes);
app.use('/', delhiveryWebhookRoutes);
app.use('/webhooks', velocityWebhookRoutes);
app.use('/api/webhooks', velocityWebhookRoutes);
app.use('/', velocityWebhookRoutes);
// Customer return portal: public, signed links (return-portal.ts). Must stay above the /api auth mount.
app.use('/api', safeErrors);
app.use('/api/portal', portalRoutes);
app.use('/api/extensions', requireAuth, extensionsRoutes);
app.use('/api/accounts', requireAuth, accountsRoutes);
app.use('/api', requireAuth, apiRoutes);
app.use('/graphql', requireAuth, graphqlRoutes);

// Static frontend build for production
const clientDist = process.env.CLIENT_DIST_PATH || path.join(__dirname, '../frontend/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/graphql') ||
      req.path.startsWith('/webhooks') ||
      req.path.startsWith('/delhivery') ||
      req.path.startsWith('/velocity') ||
      req.path.startsWith('/logos')
    ) {
      return next();
    }
    res.sendFile(path.join(clientDist, 'index.html'));
  });
} else {
  // Root API endpoint when frontend is not built locally
  app.get('/', (_req, res) => {
    res.json({
      name: 'Shopify OMS',
      description: 'Automated order management, dispatch, tracking, returns & refunds',
      status: 'running',
      endpoints: {
        health: '/api/health',
        orders: '/api/orders',
        returns: '/api/returns',
        tracking: '/api/tracking/:waybill',
        payments: '/api/payments/summary',
        serviceability: '/api/delhivery/serviceability/:pincode',
        ndr: '/api/delhivery/ndr',
        webhooksShopify: '/webhooks/shopify',
        webhooksDelhivery: '/webhooks/delhivery',
        webhooksVelocity: '/webhooks/velocity',
      },
    });
  });
}

// 404 handler for unmatched API routes
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Error handler
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = Number(err.status || err.statusCode) || 500;
  if (status >= 500) logger.error('Unhandled error', { error: err.message, stack: err.stack });
  else logger.warn('Request error', { error: err.message, status });
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message || 'Bad request' });
});

// Start server
const server = app.listen(config.port, () => {
  logger.info(`Server started on port ${config.port}`, {
    nodeEnv: config.nodeEnv,
    appBaseUrl: config.appBaseUrl,
  });

  normalizeLegacyShipmentCouriers(prisma).catch(() => undefined);

  const unconfigured: string[] = [];
  if (!config.shopify.accessToken && !(config.shopify.clientId && config.shopify.clientSecret)) {
    unconfigured.push('SHOPIFY_CLIENT_ID/SHOPIFY_CLIENT_SECRET: Shopify calls will fail');
  }
  if (!config.delhivery.apiToken) {
    unconfigured.push('DELHIVERY_API_TOKEN: shipping calls will fail');
  }
  if (!config.kwikenage.apiKey) {
    unconfigured.push('KWIKENAGE_API_KEY: WhatsApp notifications will fail');
  }
  if (!config.delhivery.webhookSecret && config.nodeEnv === 'production') {
    unconfigured.push(
      'DELHIVERY_WEBHOOK_SECRET: Delhivery webhooks accept unauthenticated posts (terminal statuses are still verified against the tracking API)'
    );
  }
  if (unconfigured.length > 0) {
    logger.warn('Some integrations are not configured', { unconfigured });
  }

  if (config.cronEnabled) {
    scheduler.start();
  } else {
    logger.warn('Scheduler disabled (CRON_ENABLED=false) — no background syncs will run');
  }
});

// Graceful shutdown
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received - shutting down gracefully`);
  scheduler.stop();
  // shortcut: hanging keep-alive sockets can stall server.close() forever; force-exit so deploys/restarts don't hang
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close(() => {
    prisma.$disconnect().finally(() => process.exit(0));
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default app;
