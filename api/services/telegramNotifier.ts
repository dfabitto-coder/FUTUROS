import {
  TelegramEventPreferences,
  WatchlistReviewReport,
  WeeklyHealthCheckResult,
} from '../types/index.js';
import {
  isValidTelegramTokenFormat,
  maskCredential,
  sanitizeTelegramChatId,
  sanitizeTelegramToken,
} from '../utils/encryption.js';
import { upstash } from './upstashClient.js';

export type TelegramEventType = keyof TelegramEventPreferences;

export const TELEGRAM_MESSAGE_PREFIX = '📊 FUTUROS';

export function escapeTelegramHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripSimpleHtmlTags(text: string): string {
  return text
    .replace(/<\/?(b|i|code|pre|strong|em)>/gi, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export class TelegramNotifierService {
  public async isConfigured(userId = 'usr_admin_default'): Promise<boolean> {
    const config = await upstash.getDecryptedTelegramConfig(userId);
    return Boolean(
      isValidTelegramTokenFormat(config.botToken) && sanitizeTelegramChatId(config.chatId)
    );
  }

  /**
   * Sends a message to Telegram using POST https://api.telegram.org/bot<TOKEN>/sendMessage
   * Respects user-configured event toggles in Ajustes (config.events[eventType]).
   */
  public async notify(
    userId: string,
    eventType: TelegramEventType,
    title: string,
    details: string,
    rawOverrideText?: string
  ): Promise<{ sent: boolean; reason?: string }> {
    try {
      const config = await upstash.getDecryptedTelegramConfig(userId, true);
      const token = sanitizeTelegramToken(config.botToken);
      const chatId = sanitizeTelegramChatId(config.chatId);

      if (!token || !chatId) {
        return { sent: false, reason: 'Telegram credentials not configured' };
      }
      if (config.events && config.events[eventType] === false) {
        return { sent: false, reason: `Event ${eventType} disabled by user preferences` };
      }

      const cleanTitle = title.replace(/^📊\s*(BOT\s*2|FUTUROS)\s*[-—:]?\s*/i, '').trim();
      const formattedOverride =
        rawOverrideText && !rawOverrideText.startsWith(TELEGRAM_MESSAGE_PREFIX)
          ? `${TELEGRAM_MESSAGE_PREFIX} - ${rawOverrideText}`
          : rawOverrideText;

      const htmlText =
        formattedOverride ||
        `${TELEGRAM_MESSAGE_PREFIX} - <b>${escapeTelegramHtml(cleanTitle)}</b>\n${escapeTelegramHtml(
          details
        )}\n<i>${new Date().toISOString()}</i>`;

      const sendWithToken = async (
        tk: string,
        cid: string,
        messageText: string,
        useHtml: boolean
      ) => {
        const url = `https://api.telegram.org/bot${tk}/sendMessage`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 7000);
        try {
          return await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: cid,
              text: messageText,
              ...(useHtml ? { parse_mode: 'HTML' } : {}),
              disable_web_page_preview: true,
            }),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timeoutId);
        }
      };

      const deliver = async (tk: string, cid: string): Promise<Response> => {
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            let response = await sendWithToken(tk, cid, htmlText, true);
            if (!response.ok && response.status === 400) {
              const plainText = stripSimpleHtmlTags(htmlText);
              response = await sendWithToken(tk, cid, plainText, false);
            }
            if (response.ok || (response.status !== 429 && response.status < 500)) {
              return response;
            }
            if (attempt === 0) {
              await new Promise((resolve) => setTimeout(resolve, 350));
              continue;
            }
            return response;
          } catch (err) {
            lastErr = err;
            if (attempt === 0) {
              await new Promise((resolve) => setTimeout(resolve, 350));
              continue;
            }
          }
        }
        throw lastErr instanceof Error ? lastErr : new Error('Telegram network error');
      };

      let res = await deliver(token, chatId);

      // If stored token returned 404/401 and environment variable has a different valid token, try env fallback
      const envToken = sanitizeTelegramToken(process.env.TELEGRAM_BOT_TOKEN || '');
      const envChat = sanitizeTelegramChatId(process.env.TELEGRAM_CHAT_ID || '') || chatId;
      if (!res.ok && (res.status === 404 || res.status === 401) && envToken && envToken !== token) {
        res = await deliver(envToken, envChat);
      }

      if (!res.ok) {
        const bodySnippet = (await res.text().catch(() => '')).slice(0, 140);
        const reason = bodySnippet ? `Telegram HTTP ${res.status}: ${bodySnippet}` : `Telegram HTTP ${res.status}`;
        console.warn(`[Telegram] ${eventType} delivery failed: ${reason}`);
        return { sent: false, reason };
      }
      return { sent: true };
    } catch (err) {
      const reason = (err as Error).message || 'Unknown Telegram error';
      console.warn(`[Telegram] ${eventType} delivery exception: ${reason}`);
      return { sent: false, reason };
    }
  }

  /**
   * Mandatory Notification: Automatic Strategy Switch by Meta-Controller
   * Exact required text: "📊 FUTUROS - Estrategia cambiada automáticamente a [Nombre] por régimen [Régimen]"
   */
  public async notifyAutonomousStrategySwitch(
    userId: string,
    strategyName: string,
    regime: string
  ): Promise<{ sent: boolean; reason?: string }> {
    const message = `${TELEGRAM_MESSAGE_PREFIX} - Estrategia cambiada automáticamente a ${escapeTelegramHtml(
      strategyName
    )} por régimen ${escapeTelegramHtml(regime)}`;
    return this.notify(
      userId,
      'strategyRecommendation',
      'Cambio Automático de Estrategia',
      message,
      message
    );
  }

  public async notifyStrategySwitchProposal(
    userId: string,
    instId: string,
    strategyName: string,
    regime: string,
    proposalId: string
  ): Promise<{ sent: boolean; reason?: string }> {
    const message =
      `💡 <b>Propuesta de Cambio de Estrategia (Requiere Aprobación)</b>\n` +
      `Par guía: <b>${escapeTelegramHtml(instId)}</b> · Régimen: <b>${escapeTelegramHtml(
        regime
      )}</b>\n` +
      `Estrategia sugerida: <b>${escapeTelegramHtml(strategyName)}</b>\n` +
      `ID: <code>${escapeTelegramHtml(proposalId)}</code>\n` +
      `<i>No se aplicó automáticamente. Apruébala o recházala en Avanzado → Laboratorio.</i>`;
    return this.notify(
      userId,
      'strategyRecommendation',
      'Propuesta de Estrategia',
      message,
      message
    );
  }

  public async notifyWeeklyWalkForwardProposal(params: {
    userId: string;
    instId: string;
    timeframe: string;
    efficiencyRatioPercent: number;
    oosProfitFactor: number;
    oosNetPnlPercent: number;
    oosMaxDrawdownPercent: number;
    bestParams: {
      emaFast: number;
      emaSlow: number;
      stopLossPercent: number;
      takeProfitPercent: number;
    };
    proposalId: string;
  }): Promise<{ sent: boolean; reason?: string }> {
    const sign = params.oosNetPnlPercent >= 0 ? '+' : '';
    const message =
      `🧪 <b>Walk-Forward Semanal APROBADO (Pendiente de tu firma)</b>\n` +
      `Par: <b>${escapeTelegramHtml(params.instId)}</b> (${escapeTelegramHtml(
        params.timeframe
      )}) · ID: <code>${escapeTelegramHtml(params.proposalId)}</code>\n` +
      `Eficiencia OOS/IS: <b>${params.efficiencyRatioPercent}%</b>\n` +
      `Métricas OOS: PF <b>${params.oosProfitFactor.toFixed(2)}</b> | Retorno <b>${sign}${params.oosNetPnlPercent.toFixed(2)}%</b> | DD -${params.oosMaxDrawdownPercent.toFixed(2)}%\n` +
      `Parámetros propuestos: EMA ${params.bestParams.emaFast}/${params.bestParams.emaSlow} · SL ${params.bestParams.stopLossPercent}% · TP ${params.bestParams.takeProfitPercent}%\n` +
      `<i>No se aplicó automáticamente. Apruébalo en Avanzado → Laboratorio.</i>`;
    return this.notify(
      params.userId,
      'strategyRecommendation',
      'Walk-Forward Semanal',
      message,
      message
    );
  }

  public async notifyAutoCalibrationApplied(params: {
    userId: string;
    mode: string;
    instId: string;
    timeframe: string;
    efficiencyRatioPercent: number;
    oosProfitFactor: number;
    oosNetPnlPercent: number;
    prevParams: {
      emaFast: number;
      emaSlow: number;
      stopLossPercent: number;
      takeProfitPercent: number;
    };
    nextParams: {
      emaFast: number;
      emaSlow: number;
      stopLossPercent: number;
      takeProfitPercent: number;
    };
    proposalId: string;
  }): Promise<{ sent: boolean; reason?: string }> {
    const sign = params.oosNetPnlPercent >= 0 ? '+' : '';
    const message =
      `🤖 <b>Auto-Calibración Walk-Forward Aplicada (${escapeTelegramHtml(
        params.mode.toUpperCase()
      )})</b>\n` +
      `Par: <b>${escapeTelegramHtml(params.instId)}</b> (${escapeTelegramHtml(
        params.timeframe
      )}) · ID: <code>${escapeTelegramHtml(params.proposalId)}</code>\n` +
      `OOS: PF <b>${params.oosProfitFactor.toFixed(2)}</b> | Retorno <b>${sign}${params.oosNetPnlPercent.toFixed(2)}%</b> | Eficiencia <b>${params.efficiencyRatioPercent}%</b>\n` +
      `Antes: EMA ${params.prevParams.emaFast}/${params.prevParams.emaSlow} · SL ${params.prevParams.stopLossPercent}% · TP ${params.prevParams.takeProfitPercent}%\n` +
      `Ahora: EMA ${params.nextParams.emaFast}/${params.nextParams.emaSlow} · SL ${params.nextParams.stopLossPercent}% · TP ${params.nextParams.takeProfitPercent}%\n` +
      `<i>Monitoreando próximos 5–10 trades para reversión automática si empeora.</i>`;
    return this.notify(
      params.userId,
      'strategyRecommendation',
      'Auto-Calibración Aplicada',
      message,
      message
    );
  }

  public async notifyAutoCalibrationRollback(params: {
    userId: string;
    mode: string;
    reason: string;
  }): Promise<{ sent: boolean; reason?: string }> {
    const message =
      `↩️ <b>Reversión Automática de Parámetros (${escapeTelegramHtml(
        params.mode.toUpperCase()
      )})</b>\n` +
      `${escapeTelegramHtml(params.reason)}`;
    return this.notify(
      params.userId,
      'strategyRecommendation',
      'Reversión Automática',
      message,
      message
    );
  }

  public async notifyAdaptiveBlockTriggered(params: {
    userId: string;
    mode: string;
    reason: string;
  }): Promise<{ sent: boolean; reason?: string }> {
    const message =
      `🛑 <b>Filtro Adaptativo 7d Activado (${escapeTelegramHtml(
        params.mode.toUpperCase()
      )})</b>\n` +
      `${escapeTelegramHtml(params.reason)}`;
    return this.notify(
      params.userId,
      'strategyRecommendation',
      'Bloqueo Adaptativo',
      message,
      message
    );
  }

  /**
   * Mandatory Notification: Risk Profile Change
   * Exact required text: "📊 FUTUROS - ⚙️ Perfil de riesgo cambiado a [Perfil]"
   */
  public async notifyRiskProfileChange(
    userId: string,
    profileLabel: string
  ): Promise<{ sent: boolean; reason?: string }> {
    const message = `${TELEGRAM_MESSAGE_PREFIX} - ⚙️ Perfil de riesgo cambiado a ${escapeTelegramHtml(
      profileLabel
    )}`;
    return this.notify(
      userId,
      'lifecycle',
      'Cambio de Perfil de Riesgo',
      message,
      message
    );
  }

  public async notifyAutoRiskProfileAdjustment(
    userId: string,
    instId: string,
    timeframe: string,
    marketStateLabel: string,
    profileLabel: string
  ): Promise<{ sent: boolean; reason?: string }> {
    const message = `🤖 Ajuste Automático: El mercado de ${escapeTelegramHtml(
      instId
    )} en ${escapeTelegramHtml(timeframe)} está ${escapeTelegramHtml(
      marketStateLabel
    )}. Cambié el perfil a ${escapeTelegramHtml(profileLabel)} para optimizar el riesgo.`;
    return this.notify(
      userId,
      'strategyRecommendation',
      'Ajuste Automático de Perfil',
      message,
      message
    );
  }

  public async notifyWeeklyHealthCheck(
    userId: string,
    result: WeeklyHealthCheckResult
  ): Promise<{ sent: boolean; reason?: string }> {
    const curSign = result.currentMetrics.pnlPercent >= 0 ? '+' : '';
    const bestSign = result.bestMetrics.pnlPercent >= 0 ? '+' : '';
    const message =
      `🩺 <b>Health Check Semanal (${escapeTelegramHtml(result.instId)} · 2 semanas / 1H)</b>\n` +
      `Discrepancia significativa detectada (solo informativo, sin cambios automáticos):\n` +
      `• <b>Perfil Actual (${escapeTelegramHtml(result.currentProfileLabel)}):</b> PnL ${curSign}${result.currentMetrics.pnlPercent.toFixed(2)}% | PF ${result.currentMetrics.profitFactor.toFixed(2)} | DD -${result.currentMetrics.maxDrawdown.toFixed(2)}% | WR ${result.currentMetrics.winRate.toFixed(1)}%\n` +
      `• <b>Mejor Alternativa (${escapeTelegramHtml(result.bestProfileLabel)}):</b> PnL ${bestSign}${result.bestMetrics.pnlPercent.toFixed(2)}% | PF ${result.bestMetrics.profitFactor.toFixed(2)} | DD -${result.bestMetrics.maxDrawdown.toFixed(2)}% | WR ${result.bestMetrics.winRate.toFixed(1)}%\n` +
      `• <b>Diferencia PnL:</b> +${result.pnlDiffPercent.toFixed(2)}%\n` +
      `• <b>Motivo:</b> ${escapeTelegramHtml(result.notifyReason)}`;

    return this.notify(
      userId,
      'strategyRecommendation',
      'Health Check Semanal',
      message,
      message
    );
  }

  public async notifyWatchlistReview(
    userId: string,
    report: WatchlistReviewReport
  ): Promise<{ sent: boolean; reason?: string }> {
    const statusIcon = (s: string) => (s === 'healthy' ? '🟢' : s === 'warning' ? '🟡' : '🔴');
    const formatVol = (v: number) =>
      v >= 1_000_000_000
        ? `$${(v / 1_000_000_000).toFixed(2)}B`
        : `$${(v / 1_000_000).toFixed(1)}M`;

    const pairLines = report.pairs
      .map((p) => {
        const pnlSign = p.pnlUsdt >= 0 ? '+' : '';
        return `${statusIcon(p.status)} <b>${escapeTelegramHtml(p.instId)}</b> (${escapeTelegramHtml(
          p.sector
        )}): ${p.tradesCount}t | ${pnlSign}${p.pnlUsdt.toFixed(2)} USDT | WR ${p.winRate.toFixed(0)}% | Vol ${formatVol(p.avgVolume24h)}`;
      })
      .join('\n');

    const suggestionLines =
      report.suggestions.length > 0
        ? '\n\n💡 <b>Sugerencias de Reemplazo (tú decides):</b>\n' +
          report.suggestions
            .map(
              (s) =>
                `• Cambiar <b>${escapeTelegramHtml(
                  s.replaceInstId || 'par débil'
                )}</b> → <b>${escapeTelegramHtml(s.suggestedInstId)}</b> (${escapeTelegramHtml(
                  s.sector
                )}, Vol 24h ${formatVol(s.volume24hUsdt)}): ${escapeTelegramHtml(s.reason)}`
            )
            .join('\n')
        : '\n\n✅ Watchlist bien balanceada. Sin reemplazos necesarios.';

    const message =
      `📋 <b>Revisión Semanal de Watchlist</b>\n` +
      `Saludables: ${report.healthyCount} | Alerta: ${report.warningCount} | Críticos: ${report.criticalCount}\n\n` +
      `${pairLines}${suggestionLines}\n\n` +
      `<i>Solo informativo: no se modificó la watchlist automáticamente.</i>`;

    return this.notify(
      userId,
      'watchlistReview',
      'Revisión Semanal de Watchlist',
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
          text: `${TELEGRAM_MESSAGE_PREFIX} - <b>Modo Autónomo Desatendido</b>\n✅ Conexión de alertas verificada correctamente (${botUsername}).\nRecibirás avisos automáticos de aperturas, cierres con P&L, cambios de perfil/estrategia y Kill Switches.\nTimestamp: ${new Date().toISOString()}`,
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
