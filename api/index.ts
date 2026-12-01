import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';

import {
  DEFAULT_OPERATOR_EMAIL,
  DEFAULT_OPERATOR_ID,
  ensureDefaultUserSeeded,
} from './auth/authMiddleware.js';
import { botEngine } from './bot/botEngine.js';
import { upstash, VAULT_COOKIE_NAME } from './services/upstashClient.js';
import { authRouter } from './routes/auth.js';
import { botRouter } from './routes/bot.js';
import { balanceRouter } from './routes/balance.js';
import { ordersRouter } from './routes/orders.js';
import { logsRouter } from './routes/logs.js';
import { proposalsRouter } from './routes/proposals.js';
import { notificationsRouter } from './routes/notifications.js';
import { auditRouter } from './routes/audit.js';
import { healthRouter } from './routes/health.js';
import { credentialsRouter } from './routes/credentials.js';
import { cronRouter } from './routes/cron.js';
import { watchlistRouter } from './routes/watchlist.js';

let serverlessInitPromise: Promise<void> | null = null;

export function ensureBotInitializedOnce(): Promise<void> {
  if (!serverlessInitPromise) {
    const autoStartOnBoot = process.env.AUTO_START_ON_BOOT !== 'false';
    serverlessInitPromise = (async () => {
      try {
        await ensureDefaultUserSeeded();
        await botEngine.initializeAndReconcile(
          DEFAULT_OPERATOR_ID,
          DEFAULT_OPERATOR_EMAIL,
          autoStartOnBoot
        );
      } catch (err) {
        console.error('[BOT] Initialization warning:', (err as Error).message);
      }
    })();
  }
  return serverlessInitPromise;
}

export function createApiApp(): express.Express {
  const app = express();
  app.set('etag', false);

  const corsOriginHandler = (
    _origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void
  ) => {
    callback(null, true);
  };

  app.use(
    cors({
      origin: corsOriginHandler,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'x-cron-secret', 'x-bot-vault'],
    })
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // Normalize URL prefix and hydrate AES-256-GCM Server Vault so credentials survive Vercel cold starts & Upstash quota limits
  app.use(async (req, res, next) => {
    const headerVault = req.headers['x-bot-vault'];
    const cookieVault = req.cookies?.[VAULT_COOKIE_NAME];
    const vaultToken =
      (typeof headerVault === 'string' && headerVault) ||
      (typeof cookieVault === 'string' && cookieVault) ||
      undefined;
    if (vaultToken) {
      upstash.hydrateFromEncryptedServerVault(vaultToken);
    }

    if (
      !req.url.startsWith('/api/') &&
      !req.url.startsWith('/health') &&
      (req.url.startsWith('/auth') ||
        req.url.startsWith('/credentials') ||
        req.url.startsWith('/bot') ||
        req.url.startsWith('/watchlist') ||
        req.url.startsWith('/balance') ||
        req.url.startsWith('/orders') ||
        req.url.startsWith('/logs') ||
        req.url.startsWith('/lab') ||
        req.url.startsWith('/proposals') ||
        req.url.startsWith('/notifications') ||
        req.url.startsWith('/audit') ||
        req.url.startsWith('/cron'))
    ) {
      req.url = `/api${req.url}`;
    }

    if (req.url.startsWith('/api/') || req.url.startsWith('/health')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }

    await ensureBotInitializedOnce();
    next();
  });

  // Public & Authenticated Health Check Routes (/health and /api/health)
  app.use('/health', healthRouter);
  app.use('/api/health', healthRouter);

  // Public Serverless Cron Endpoint (Protected by CRON_SECRET token)
  app.use('/api/cron', cronRouter);

  // Private & Auth API Routes
  app.use('/api/auth', authRouter);
  app.use('/api/credentials', credentialsRouter);
  app.use('/api/bot', botRouter);
  app.use('/api/watchlist', watchlistRouter);
  app.use('/api/balance', balanceRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/logs', logsRouter);
  app.use('/api/lab', proposalsRouter);
  app.use('/api/proposals', proposalsRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/audit', auditRouter);

  return app;
}

export const app = createApiApp();

export default app;
