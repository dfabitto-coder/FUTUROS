import { TelegramEventPreferences } from '../types/index.ts';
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
    return Boolean(config.botToken && config.chatId);
  }

  /**
   * Sends a message to Telegram using POST https://api.telegram.org/bot<TOKEN>/sendMessage
   * In 100% Unattended Mode, all important events (Apertura, Cierre, Kill Switch, Errores,
   * Cambio de Estrategia, Arranque/Parada) are sent without exceptions whenever Telegram is configured.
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
      if (!config.botToken || !config.chatId) {
        return { sent: false, reason: 'Telegram credentials not configured' };
      }
      if (!MANDATORY_AUTONOMOUS_EVENTS.has(eventType) && !config.events[eventType]) {
        return { sent: false, reason: `Event ${eventType} disabled by user preferences` };
      }

      const text =
        rawOverrideText ||
        `<b>[BOT] ${title}</b>\n${details}\n<i>${new Date().toISOString()}</i>`;
      const url = `https://api.telegram.org/bot${config.botToken}/sendMessage`;

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: config.chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      });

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
   * Exact required text: "🤖 Estrategia cambiada automáticamente a [Nombre] por régimen [Régimen]"
   */
  public async notifyAutonomousStrategySwitch(
    userId: string,
    strategyName: string,
    regime: string
  ): Promise<{ sent: boolean; reason?: string }> {
    const message = `🤖 Estrategia cambiada automáticamente a ${strategyName} por régimen ${regime}`;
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

  public async sendTestMessage(userId: string): Promise<{ ok: boolean; message: string }> {
    const config = await upstash.getDecryptedTelegramConfig(userId);
    if (!config.botToken || !config.chatId) {
      return {
        ok: false,
        message: 'Debes configurar primero el Bot Token y Chat ID de Telegram.',
      };
    }
    try {
      const url = `https://api.telegram.org/bot${config.botToken}/sendMessage`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: config.chatId,
          text: `<b>[BOT — Modo Autónomo Desatendido]</b>\nConexión de alertas verificada correctamente.\nRecibirás avisos automáticos de aperturas, cierres con P&L, cambios de estrategia y Kill Switches.\nTimestamp: ${new Date().toISOString()}`,
          parse_mode: 'HTML',
        }),
      });
      if (!res.ok) {
        const errBody = await res.text();
        return { ok: false, message: `Error de Telegram API (${res.status}): ${errBody.slice(0, 120)}` };
      }
      return { ok: true, message: 'Mensaje de prueba enviado a tu chat de Telegram correctamente.' };
    } catch (err) {
      return { ok: false, message: `Error de red enviando a Telegram: ${(err as Error).message}` };
    }
  }
}

export const telegramNotifier = new TelegramNotifierService();
