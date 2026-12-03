import { Router, Response } from 'express';
import {
  AuthenticatedRequest,
  createRateLimiter,
  DEFAULT_OPERATOR_ID,
  requireAuth,
} from '../auth/authMiddleware.js';
import { botEngine } from '../bot/botEngine.js';
import { okxRest } from '../services/okxRest.js';
import { upstash, VAULT_COOKIE_NAME } from '../services/upstashClient.js';
import { TelegramEventPreferences, TradingMode } from '../types/index.js';
import {
  isValidTelegramTokenFormat,
  sanitizeTelegramChatId,
  sanitizeTelegramToken,
} from '../utils/encryption.js';

export const credentialsRouter = Router();
const credLimiter = createRateLimiter(30, 60_000);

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

/**
 * GET /api/credentials/status
 * Queries Upstash Redis (and Server Vault fallback) for the current encrypted credentials status
 * without ever returning plaintext secrets.
 */
credentialsRouter.get('/status', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || DEFAULT_OPERATOR_ID;
    const status = await upstash.getOkxCredentialsStatus(userId);
    setVaultCookie(res, status.vaultToken);
    res.json({
      ok: true,
      ...status,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: (err as Error).message || 'Error consultando estado de credenciales en Upstash.',
    });
  }
});

/**
 * POST /api/credentials/purge-cache
 * Deletes volatile keys (logs_recientes, ordenes_recientes, velas_cache:*) from remote Upstash
 * to free up storage and command quota so credentials have space.
 */
credentialsRouter.post(
  '/purge-cache',
  requireAuth,
  credLimiter,
  async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await upstash.purgeVolatileKeysFromRemote();
      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: (err as Error).message || 'Error liberando espacio en Upstash.',
      });
    }
  }
);

const handleSaveCredentials = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || DEFAULT_OPERATOR_ID;
    const userEmail = req.user?.email || 'operator@bot-okx.io';

    const {
      mode,
      apiKey,
      secretKey,
      passphrase,
      botToken,
      chatId,
      events,
      cronSecret,
    } = (req.body || {}) as {
      mode?: TradingMode;
      apiKey?: string;
      secretKey?: string;
      passphrase?: string;
      botToken?: string;
      chatId?: string;
      events?: Partial<TelegramEventPreferences>;
      cronSecret?: string;
    };

    const messages: string[] = [];

    // 1. Save OKX API Keys (Demo or Real) encrypted with AES-256-GCM in Upstash (`credenciales:<userId>:<mode>`)
    if (mode && (apiKey || secretKey || passphrase)) {
      if (!apiKey?.trim() || !secretKey?.trim() || !passphrase?.trim()) {
        res.status(400).json({
          error: 'API Key, Secret Key y Passphrase de OKX son obligatorios.',
        });
        return;
      }

      await upstash.saveOkxCredentials(
        userId,
        mode,
        apiKey.trim(),
        secretKey.trim(),
        passphrase.trim()
      );
      await okxRest.getAccountConfig(userId, mode, true);
      await botEngine.recordAudit(
        userId,
        userEmail,
        'CREDENTIALS_UPDATE',
        `Credenciales de OKX (${mode.toUpperCase()}) cifradas con AES-256-GCM y guardadas en Upstash Redis`
      );
      messages.push(
        `Credenciales OKX (${mode.toUpperCase()}) cifradas con AES-256-GCM y guardadas con respaldo de Bóveda Serverless.`
      );
    }

    // 2. Save Telegram Token & Chat ID encrypted with AES-256-GCM in Upstash (`telegram:<userId>`)
    if (botToken !== undefined || chatId !== undefined || events !== undefined) {
      const existingTg = await upstash.getDecryptedTelegramConfig(userId);
      const cleanToken = sanitizeTelegramToken(botToken || '');
      const cleanChatId = sanitizeTelegramChatId(chatId || '');

      if (cleanToken && !isValidTelegramTokenFormat(cleanToken)) {
        res.status(400).json({
          error:
            'El Bot Token de Telegram no tiene un formato válido (ejemplo: 123456789:ABCdefGHIjklMNOpqrsTUVwxyz).',
        });
        return;
      }

      const finalToken = cleanToken || existingTg.botToken;
      const finalChatId = cleanChatId || existingTg.chatId;
      const mergedEvents: TelegramEventPreferences = {
        ...existingTg.events,
        ...(events || {}),
      };

      await upstash.saveTelegramConfig(userId, finalToken, finalChatId, mergedEvents);
      await botEngine.recordAudit(
        userId,
        userEmail,
        'TELEGRAM_CONFIG_UPDATE',
        `Credenciales de Telegram cifradas con AES-256-GCM y guardadas en Upstash Redis`
      );
      messages.push('Configuración de Telegram cifrada con AES-256-GCM y guardada.');
    }

    // 3. Save CRON_SECRET encrypted with AES-256-GCM in Upstash (`config:cron_secret`)
    if (cronSecret !== undefined && cronSecret.trim().length > 0) {
      await upstash.saveCronSecret(cronSecret.trim());
      await botEngine.recordAudit(
        userId,
        userEmail,
        'CREDENTIALS_UPDATE',
        'Token CRON_SECRET cifrado con AES-256-GCM y guardado en Upstash Redis'
      );
      messages.push('CRON_SECRET guardado y cifrado.');
    }

    if (messages.length === 0) {
      res.status(400).json({
        error: 'No se recibieron credenciales válidas para guardar.',
      });
      return;
    }

    botEngine.broadcastSnapshot();
    const status = await upstash.getOkxCredentialsStatus(userId);
    setVaultCookie(res, status.vaultToken);

    res.json({
      ok: true,
      message: messages.join(' '),
      status,
      vaultToken: status.vaultToken,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: (err as Error).message || 'Error guardando credenciales.',
    });
  }
};

/**
 * POST /api/credentials & PUT /api/credentials
 * Encrypts credentials with AES-256-GCM and stores them immediately in Upstash Redis + Server Vault.
 */
credentialsRouter.post('/', requireAuth, credLimiter, handleSaveCredentials);
credentialsRouter.put('/', requireAuth, credLimiter, handleSaveCredentials);
