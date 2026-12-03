import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.js';
import { upstash, VAULT_COOKIE_NAME } from '../services/upstashClient.js';
import { telegramNotifier } from '../services/telegramNotifier.js';
import { botEngine } from '../bot/botEngine.js';
import { isValidTelegramTokenFormat, maskCredential } from '../utils/encryption.js';
import { TelegramEventPreferences } from '../types/index.js';

export const notificationsRouter = Router();

function setVaultCookie(res: Response, vaultToken?: string): void {
  if (!vaultToken) return;
  console.log(`[Vault] Token size: ${vaultToken.length} bytes (max 4096)`);
  if (vaultToken.length > 4000) {
    console.warn(`[Vault] Skipping Set-Cookie because token exceeds browser limit (${vaultToken.length} bytes)`);
    return;
  }
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  res.cookie(VAULT_COOKIE_NAME, vaultToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    maxAge: 30 * 24 * 3600 * 1000,
    path: '/',
  });
}

notificationsRouter.use(requireAuth);

notificationsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.userId;
  const cfg = await upstash.getDecryptedTelegramConfig(userId, true);
  const tokenFormatValid = cfg.botToken ? isValidTelegramTokenFormat(cfg.botToken) : false;
  const vaultToken = upstash.exportEncryptedServerVault(userId) || undefined;
  setVaultCookie(res, vaultToken);
  res.json({
    configured: Boolean(cfg.botToken && cfg.chatId && tokenFormatValid),
    tokenFormatValid,
    maskedToken: cfg.botToken ? maskCredential(cfg.botToken) : '',
    chatId: cfg.chatId ? maskCredential(cfg.chatId) : '',
    events: cfg.events,
    vaultToken,
  });
});

const handleSaveNotifications = async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.userId;
  const { botToken, chatId, events } = (req.body || {}) as {
    botToken?: string;
    chatId?: string;
    events?: Partial<TelegramEventPreferences>;
  };

  const existingCfg = await upstash.getDecryptedTelegramConfig(userId);
  const mergedEvents: TelegramEventPreferences = {
    tradeOpen: Boolean(events?.tradeOpen ?? existingCfg.events.tradeOpen),
    tradeClose: Boolean(events?.tradeClose ?? existingCfg.events.tradeClose),
    killSwitch: Boolean(events?.killSwitch ?? existingCfg.events.killSwitch),
    criticalError: Boolean(events?.criticalError ?? existingCfg.events.criticalError),
    healthCheckFail: Boolean(events?.healthCheckFail ?? existingCfg.events.healthCheckFail),
    dailySummary: Boolean(events?.dailySummary ?? existingCfg.events.dailySummary),
    strategyRecommendation: Boolean(
      events?.strategyRecommendation ?? existingCfg.events.strategyRecommendation
    ),
    watchlistReview: Boolean(
      events?.watchlistReview ?? existingCfg.events.watchlistReview
    ),
    lifecycle: Boolean(events?.lifecycle ?? existingCfg.events.lifecycle),
  };

  await upstash.saveTelegramConfig(
    userId,
    botToken || '',
    chatId || '',
    mergedEvents
  );

  await botEngine.recordAudit(
    userId,
    req.user!.email,
    'TELEGRAM_CONFIG_UPDATE',
    'Configuración de Telegram cifrada con AES-256-GCM y preferencias de eventos actualizadas en Upstash'
  );

  const cfg = await upstash.getDecryptedTelegramConfig(userId);
  const tokenFormatValid = cfg.botToken ? isValidTelegramTokenFormat(cfg.botToken) : false;
  const vaultToken = upstash.exportEncryptedServerVault(userId) || undefined;
  setVaultCookie(res, vaultToken);
  botEngine.broadcastSnapshot();

  res.json({
    ok: true,
    vaultToken,
    events: cfg.events,
    message: tokenFormatValid
      ? 'Configuración de Telegram y preferencias de eventos guardadas en Upstash.'
      : 'Preferencias de eventos guardadas en Upstash.',
    config: {
      configured: Boolean(cfg.botToken && cfg.chatId && tokenFormatValid),
      tokenFormatValid,
      maskedToken: cfg.botToken ? maskCredential(cfg.botToken) : '',
      chatId: cfg.chatId ? maskCredential(cfg.chatId) : '',
      events: cfg.events,
    },
  });
};

notificationsRouter.put('/', handleSaveNotifications);
notificationsRouter.post('/', handleSaveNotifications);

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
