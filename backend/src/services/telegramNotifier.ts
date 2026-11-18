import { TelegramEventPreferences } from '../types/index.ts';
import {
  isValidTelegramTokenFormat,
  maskCredential,
  sanitizeTelegramChatId,
  sanitizeTelegramToken,
} from '../utils/encryption.ts';
import { upstash } from './upstashClient.ts';

export type TelegramEventType = keyof TelegramEventPreferences;

const MANDATORY_AUTONOMOUS_EVENTS: Set<TelegramEventType> = new Set([
  'tradeOpen',
  'tradeClose',
  'strategyRecommendation',
  'killSwitch',
  'criticalError',
  'healthCheckFail',
  'lifecycle',
]);

export class TelegramNotifierService {
  public async isConfigured(userId = 'usr_admin_default'): Promise<boolean> {
    const config = await upstash.getDecryptedTelegramConfig(userId);
    return Boolean(
      isValidTelegramTokenFormat(config.botToken) && sanitizeTelegramChatId(config.chatId)
    );
  }

  /**
   * Sends a message to Telegram using POST https://api.telegram.org/bot<TOKEN>/sendMessage
   * In 100% Unattended Mode, all important events are sent whenever Telegram is configured.
   */
  public async notify(
    userId: string,
    eventType: TelegramEventType,
    title: string,
    details: string,
    rawOverrideText?: string
  ): Promise<{ sent: boolean; reason?: string }> {
    try {
      const config = await upstash.getDecryptedTelegramConfig(userId);
      const token = sanitizeTelegramToken(config.botToken);
      const chatId = sanitizeTelegramChatId(config.chatId);

      if (!token || !chatId) {
        return { sent: false, reason: 'Telegram credentials not configured' };
      }
      if (!MANDATORY_AUTONOMOUS_EVENTS.has(eventType) && !config.events[eventType]) {
        return { sent: false, reason: `Event ${eventType} disabled by user preferences` };
      }

      const text =
        rawOverrideText ||
        `<b>[BOT] ${title}</b>\n${details}\n<i>${new Date().toISOString()}</i>`;

      const sendWithToken = async (tk: string, cid: string) => {
        const url = `https://api.telegram.org/bot${tk}/sendMessage`;
        return fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: cid,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          }),
        });
      };

      let res = await sendWithToken(token, chatId);

      // If stored token returned 404/401 and environment variable has a different valid token, try env fallback
      const envToken = sanitizeTelegramToken(process.env.TELEGRAM_BOT_TOKEN || '');
      const envChat = sanitizeTelegramChatId(process.env.TELEGRAM_CHAT_ID || '') || chatId;
      if (!res.ok && (res.status === 404 || res.status === 401) && envToken && envToken !== token) {
        res = await sendWithToken(envToken, envChat);
      }

      if (!res.ok) {
        return { sent: false, reason: `Telegram HTTP ${res.status}` };
      }
      return { sent: true };
    } catch (err) {
      return { sent: false, reason: (err as Error).message };
    }
  }

  /**
   * Mandatory Notification: Automatic Strategy Switch by Meta-Controller
   * Exact required text: "📊 BOT 2 - Estrategia cambiada automáticamente a [Nombre] por régimen [Régimen]"
   */
  public async notifyAutonomousStrategySwitch(
    userId: string,
    strategyName: string,
    regime: string
  ): Promise<{ sent: boolean; reason?: string }> {
    const message = `📊 BOT 2 - Estrategia cambiada automáticamente a ${strategyName} por régimen ${regime}`;
    return this.notify(
      userId,
      'strategyRecommendation',
      'Cambio Automático de Estrategia',
      message,
      message
    );
  }

  /**
   * Mandatory Notification: Risk Profile Change
   * Exact required text: "⚙️ Perfil de riesgo cambiado a [Perfil]"
   */
  public async notifyRiskProfileChange(
    userId: string,
    profileLabel: string
  ): Promise<{ sent: boolean; reason?: string }> {
    const message = `⚙️ Perfil de riesgo cambiado a ${profileLabel}`;
    return this.notify(
      userId,
      'lifecycle',
      'Cambio de Perfil de Riesgo',
      message,
      message
    );
  }

  public async sendTestMessage(
    userId: string,
    overrideToken?: string,
    overrideChatId?: string
  ): Promise<{ ok: boolean; message: string }> {
    const config = await upstash.getDecryptedTelegramConfig(userId);
    let token = sanitizeTelegramToken(overrideToken || config.botToken);
    let chatId = sanitizeTelegramChatId(overrideChatId || config.chatId);

    if (!token || !chatId) {
      return {
        ok: false,
        message: 'Debes configurar primero el Bot Token y Chat ID de Telegram.',
      };
    }

    // If user passed new token or chatId while clicking "Probar Telegram", persist them right away
    if (overrideToken?.trim() || overrideChatId?.trim()) {
      await upstash.saveTelegramConfig(userId, token, chatId, config.events);
    }

    if (!token.includes(':')) {
      return {
        ok: false,
        message: `El Token guardado (${maskCredential(
          token
        )}) está incompleto: le falta el signo ':' (debe tener el formato NUMEROS:SECRETO de @BotFather, ej. 7123456789:AAH...). Pega el token completo y vuelve a probar.`,
      };
    }

    try {
      // Step 1: Verify Bot Token validity via /getMe
      let getMeRes = await fetch(`https://api.telegram.org/bot${token}/getMe`);
      const envToken = sanitizeTelegramToken(process.env.TELEGRAM_BOT_TOKEN || '');
      const envChat = sanitizeTelegramChatId(process.env.TELEGRAM_CHAT_ID || '');

      if (
        !getMeRes.ok &&
        (getMeRes.status === 404 || getMeRes.status === 401) &&
        !overrideToken &&
        envToken &&
        envToken !== token
      ) {
        token = envToken;
        if (envChat) chatId = envChat;
        getMeRes = await fetch(`https://api.telegram.org/bot${token}/getMe`);
      }

      if (!getMeRes.ok) {
        const errBody = await getMeRes.text();
        return {
          ok: false,
          message: `Telegram rechazó el Bot Token (${maskCredential(token)}) con código ${
            getMeRes.status
          }: el token no existe o fue revocado en @BotFather. Pega un Bot Token nuevo completo en el campo de abajo y pulsa Probar Telegram. (${errBody.slice(
            0,
            90
          )})`,
        };
      }

      const meData = (await getMeRes.json()) as {
        ok: boolean;
        result?: { username?: string; first_name?: string };
      };
      const botUsername = meData.result?.username ? `@${meData.result.username}` : 'tu bot';

      // Step 2: Send test message to Chat ID
      const url = `https://api.telegram.org/bot${token}/sendMessage`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: `<b>[BOT — Modo Autónomo Desatendido]</b>\n✅ Conexión de alertas verificada correctamente (${botUsername}).\nRecibirás avisos automáticos de aperturas, cierres con P&L, cambios de perfil/estrategia y Kill Switches.\nTimestamp: ${new Date().toISOString()}`,
          parse_mode: 'HTML',
        }),
      });

      if (!res.ok) {
        const errBody = await res.text();
        return {
          ok: false,
          message: `El Bot Token (${botUsername}) es válido, pero falló el envío al Chat ID (${chatId}): asegúrate de haber abierto ${botUsername} en Telegram y pulsado /start. Detalle (${
            res.status
          }): ${errBody.slice(0, 120)}`,
        };
      }

      return {
        ok: true,
        message: `✅ Mensaje de prueba enviado correctamente a través de ${botUsername} al Chat ID ${maskCredential(
          chatId
        )}.`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `Error de red enviando a Telegram: ${(err as Error).message}`,
      };
    }
  }
}

export const telegramNotifier = new TelegramNotifierService();
