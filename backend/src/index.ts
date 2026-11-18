import 'dotenv/config';
import http from 'http';
import path from 'path';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { Server as SocketIOServer } from 'socket.io';
import { createServer as createViteServer } from 'vite';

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

export async function startBotServer(): Promise<http.Server> {
  const app = express();
  const server = http.createServer(app);

  const allowedOrigin = process.env.FRONTEND_ORIGIN || process.env.APP_URL || true;

  app.use(
    cors({
      origin: allowedOrigin,
      credentials: true,
    })
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // Socket.io Real-time Server attached to the HTTP server on port 3000
  const io = new SocketIOServer(server, {
    cors: {
      origin: allowedOrigin,
      credentials: true,
    },
  });
  botEngine.attachSocketServer(io);

  // Public & Authenticated Health Check Routes (/health and /api/health)
  app.use('/health', healthRouter);
  app.use('/api/health', healthRouter);

  // Private & Auth API Routes
  app.use('/api/auth', authRouter);
  app.use('/api/bot', botRouter);
  app.use('/api/balance', balanceRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/logs', logsRouter);
  app.use('/api/proposals', proposalsRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/audit', auditRouter);

  // Mount Vite middleware in development or static dist in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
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
    // so port 3000 is available immediately without blocking on external OKX/Telegram network timeouts.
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
