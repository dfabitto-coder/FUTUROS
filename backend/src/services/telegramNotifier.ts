import { TelegramEventPreferences } from '../types/index.ts';
import { upstash } from './upstashClient.ts';

export type TelegramEventType = keyof TelegramEventPreferences;

export class TelegramNotifierService {
  /**
   * Sends a message to Telegram using POST https://api.telegram.org/bot<TOKEN>/sendMessage
   * Only sends if the user has configured credentials and the specific event toggle is ON.
   */
  public async notify(
    userId: string,
    eventType: TelegramEventType,
    title: string,
    details: string
  ): Promise<{ sent: boolean; reason?: string }> {
    try {
      const config = await upstash.getDecryptedTelegramConfig(userId);
      if (!config.botToken || !config.chatId) {
        return { sent: false, reason: 'Telegram credentials not configured' };
      }
      if (!config.events[eventType]) {
        return { sent: false, reason: `Event ${eventType} disabled by user preferences` };
      }

      const text = `<b>[BOT OKX] ${title}</b>\n${details}\n<i>${new Date().toISOString()}</i>`;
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
          text: `<b>[BOT OKX — Verificación]</b>\nConexión de alertas verificada correctamente.\nTimestamp: ${new Date().toISOString()}`,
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
