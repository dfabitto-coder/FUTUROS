import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.ts';
import { upstash } from '../services/upstashClient.ts';
import { telegramNotifier } from '../services/telegramNotifier.ts';
import { botEngine } from '../bot/botEngine.ts';
import { maskCredential } from '../utils/encryption.ts';
import { TelegramEventPreferences } from '../types/index.ts';

export const notificationsRouter = Router();

notificationsRouter.use(requireAuth);

notificationsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const cfg = await upstash.getDecryptedTelegramConfig(req.user!.userId);
  res.json({
    configured: Boolean(cfg.botToken && cfg.chatId),
    maskedToken: cfg.botToken ? maskCredential(cfg.botToken) : '',
    chatId: cfg.chatId ? maskCredential(cfg.chatId) : '',
    events: cfg.events,
  });
});

notificationsRouter.put('/', async (req: AuthenticatedRequest, res: Response) => {
  const { botToken, chatId, events } = req.body as {
    botToken?: string;
    chatId?: string;
    events: TelegramEventPreferences;
  };

  await upstash.saveTelegramConfig(
    req.user!.userId,
    botToken || '',
    chatId || '',
    events
  );

  await botEngine.recordAudit(
    req.user!.userId,
    req.user!.email,
    'TELEGRAM_CONFIG_UPDATE',
    'Configuración de Telegram cifrada con AES-256-GCM y preferencias de eventos actualizadas en Upstash'
  );

  const cfg = await upstash.getDecryptedTelegramConfig(req.user!.userId);
  res.json({
    ok: true,
    message: 'Configuración de Telegram cifrada (AES-256-GCM) y guardada en Upstash.',
    config: {
      configured: Boolean(cfg.botToken && cfg.chatId),
      maskedToken: cfg.botToken ? maskCredential(cfg.botToken) : '',
      chatId: cfg.chatId ? maskCredential(cfg.chatId) : '',
      events: cfg.events,
    },
  });
});

notificationsRouter.post('/test', async (req: AuthenticatedRequest, res: Response) => {
  const result = await telegramNotifier.sendTestMessage(req.user!.userId);
  res.status(result.ok ? 200 : 400).json(result);
});
