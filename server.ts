import 'dotenv/config';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import app, { ensureBotInitializedOnce } from './api/index.js';
import { botEngine } from './api/bot/botEngine.js';

let activeServer: http.Server | null = null;

export async function startBotServer(): Promise<http.Server> {
  if (activeServer) {
    return activeServer;
  }

  const server = http.createServer(app);
  activeServer = server;

  const corsOriginHandler = (
    _origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void
  ) => {
    callback(null, true);
  };

  // Attach Socket.io for local development / dedicated Node server
  const io = new SocketIOServer(server, {
    cors: {
      origin: corsOriginHandler,
      credentials: true,
    },
  });
  botEngine.attachSocketServer(io);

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
      server: {
        middlewareMode: true,
        hmr: false,
        watch: null,
      },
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
    void ensureBotInitializedOnce();
  });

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

if (!process.env.VERCEL) {
  void startBotServer();
}
