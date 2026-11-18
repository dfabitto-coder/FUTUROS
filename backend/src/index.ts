import 'dotenv/config';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { Server as SocketIOServer } from 'socket.io';

import {
  DEFAULT_OPERATOR_EMAIL,
  DEFAULT_OPERATOR_ID,
  ensureDefaultUserSeeded,
} from './auth/authMiddleware.ts';
import { botEngine } from './bot/botEngine.ts';
import { authRouter } from './routes/auth.ts';
import { botRouter } from './routes/bot.ts';
import { balanceRouter } from './routes/balance.ts';
import { ordersRouter } from './routes/orders.ts';
import { logsRouter } from './routes/logs.ts';
import { proposalsRouter } from './routes/proposals.ts';
import { notificationsRouter } from './routes/notifications.ts';
import { auditRouter } from './routes/audit.ts';
import { healthRouter } from './routes/health.ts';
import { credentialsRouter } from './routes/credentials.ts';
import { cronRouter } from './routes/cron.ts';

let activeServer: http.Server | null = null;

export async function startBotServer(): Promise<http.Server> {
  if (activeServer) {
    return activeServer;
  }

  const app = express();
  const server = http.createServer(app);
  activeServer = server;

  // Allow requests from any Render frontend domain, custom APP_URL, or local development origin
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
      allowedHeaders: ['Content-Type', 'Authorization', 'x-cron-secret'],
    })
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // Socket.io Real-time Server attached to the HTTP server
  const io = new SocketIOServer(server, {
    cors: {
      origin: corsOriginHandler,
      credentials: true,
    },
  });
  botEngine.attachSocketServer(io);

  // Public & Authenticated Health Check Routes (/health and /api/health)
  app.use('/health', healthRouter);
  app.use('/api/health', healthRouter);

  // Public Serverless Cron Endpoint (Protected by CRON_SECRET token)
  app.use('/api/cron', cronRouter);

  // Private & Auth API Routes
  app.use('/api/auth', authRouter);
  app.use('/api/credentials', credentialsRouter);
  app.use('/api/bot', botRouter);
  app.use('/api/balance', balanceRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/logs', logsRouter);
  app.use('/api/lab', proposalsRouter);
  app.use('/api/proposals', proposalsRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/audit', auditRouter);

  // Determine whether to serve built static assets (dist/) or Vite dev middleware.
  // On Render (or when NODE_ENV=production), always serve dist/ if built, even if NODE_ENV=development was copied from .env.example.
  const distCandidates = [
    path.resolve(process.cwd(), 'dist'),
    path.resolve(process.cwd(), '..', 'dist'),
  ];
  const distPath =
    distCandidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.html'))) ||
    distCandidates[0];
  const hasBuiltDist = fs.existsSync(path.join(distPath, 'index.html'));
  const isRenderOrProd =
    process.env.NODE_ENV === 'production' ||
    process.env.RENDER === 'true' ||
    Boolean(process.env.RENDER_SERVICE_ID) ||
    Boolean(process.env.RENDER_EXTERNAL_URL);

  if (isRenderOrProd && hasBuiltDist) {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const autoStartOnBoot = process.env.AUTO_START_ON_BOOT !== 'false';
  const PORT = Number(process.env.PORT || 3000);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[BOT] Server running on http://0.0.0.0:${PORT} | Autonomous Auto-Resume: ${
        autoStartOnBoot ? 'ENABLED' : 'DISABLED'
      }`
    );

    // Seed default operator user and run 100% Autonomous Auto-Resume (RUNNING) reconciliation asynchronously
    // so the HTTP port is available immediately without blocking on external OKX/Telegram network timeouts.
    void (async () => {
      try {
        await ensureDefaultUserSeeded();
        await botEngine.initializeAndReconcile(
          DEFAULT_OPERATOR_ID,
          DEFAULT_OPERATOR_EMAIL,
          autoStartOnBoot
        );
      } catch (err) {
        console.error('[BOT] Startup initialization error:', (err as Error).message);
      }
    })();
  });

  // Graceful Shutdown Handler (SIGTERM & SIGINT with 10s timeout)
  const handleShutdown = async (signal: string) => {
    const forceExitTimer = setTimeout(() => {
      process.exit(0);
    }, 10000);
    forceExitTimer.unref();

    try {
      await botEngine.gracefulShutdown(signal);
      io.close();
      server.close(() => {
        clearTimeout(forceExitTimer);
        process.exit(0);
      });
    } catch {
      process.exit(0);
    }
  };

  process.on('SIGTERM', () => void handleShutdown('SIGTERM'));
  process.on('SIGINT', () => void handleShutdown('SIGINT'));

  return server;
}

void startBotServer();

