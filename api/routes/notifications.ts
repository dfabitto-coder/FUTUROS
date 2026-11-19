import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.js';
import { upstash } from '../services/upstashClient.js';
import { telegramNotifier } from '../services/telegramNotifier.js';
import { botEngine } from '../bot/botEngine.js';
import { isValidTelegramTokenFormat, maskCredential } from '../utils/encryption.js';
import { TelegramEventPreferences } from '../types/index.js';

export const notificationsRouter = Router();

notificationsRouter.use(requireAuth);

notificationsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const cfg = await upstash.getDecryptedTelegramConfig(req.user!.userId);
  const tokenFormatValid = cfg.botToken ? isValidTelegramTokenFormat(cfg.botToken) : false;
  res.json({
    configured: Boolean(cfg.botToken && cfg.chatId && tokenFormatValid),
    tokenFormatValid,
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
  const tokenFormatValid = cfg.botToken ? isValidTelegramTokenFormat(cfg.botToken) : false;
  const vaultToken = upstash.exportEncryptedServerVault(req.user!.userId) || undefined;
  if (vaultToken) {
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    res.cookie('bot_okx_vault', vaultToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      maxAge: 30 * 24 * 3600 * 1000,
      path: '/',
    });
  }
  botEngine.broadcastSnapshot();

  res.json({
    ok: true,
    vaultToken,
    message: tokenFormatValid
      ? 'Configuración de Telegram cifrada (AES-256-GCM) y guardada en Upstash.'
      : 'Guardado en Upstash, pero verifica el formato del Bot Token (debe ser NUMEROS:SECRETO de @BotFather).',
    config: {
      configured: Boolean(cfg.botToken && cfg.chatId && tokenFormatValid),
      tokenFormatValid,
      maskedToken: cfg.botToken ? maskCredential(cfg.botToken) : '',
      chatId: cfg.chatId ? maskCredential(cfg.chatId) : '',
      events: cfg.events,
    },
  });
});

notificationsRouter.post('/test', async (req: AuthenticatedRequest, res: Response) => {
  const { botToken, chatId } = (req.body || {}) as {
    botToken?: string;
    chatId?: string;
  };
  const result = await telegramNotifier.sendTestMessage(
    req.user!.userId,
    botToken,
    chatId
  );
  botEngine.broadcastSnapshot();
  res.status(result.ok ? 200 : 400).json(result);
});
