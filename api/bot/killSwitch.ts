import {
  AccountBalance,
  Position,
  StrategyConfig,
  TradingMode,
} from '../types/index.js';

export interface KillSwitchEvaluationInput {
  mode: TradingMode;
  config: StrategyConfig;
  balance: AccountBalance;
  openPositions: Position[];
  ordersLastHour: number;
  wsDisconnectedSeconds: number;
  consecutiveOrderErrors: number;
  consecutiveLosses: number;
  correlationMatrix: Record<string, Record<string, number>>;
}

export interface KillSwitchDecision {
  action: 'NONE' | 'KILL' | 'PAUSE_COOLDOWN';
  reason: string | null;
  ruleNumber?: number;
  cooldownDurationMs?: number;
}

/**
 * Evaluates all 8 deterministic Kill Switch and Cooldown conditions.
 */
export class KillSwitchMonitor {
  public evaluate(input: KillSwitchEvaluationInput): KillSwitchDecision {
    const {
      mode,
      config,
      balance,
      openPositions,
      ordersLastHour,
      wsDisconnectedSeconds,
      consecutiveOrderErrors,
      consecutiveLosses,
      correlationMatrix,
    } = input;

    // 1. Daily accumulated loss exceeds maxDailyLossPercent (3% demo / 1.5% live default)
    const maxDailyLossPct =
      mode === 'demo' ? config.maxDailyLossPercentDemo : config.maxDailyLossPercentLive;
    if (balance.dailyRealizedPnlPercent <= -Math.abs(maxDailyLossPct)) {
      return {
        action: 'KILL',
        ruleNumber: 1,
        reason: `Kill Switch #1: Pérdida acumulada del día (${balance.dailyRealizedPnlPercent.toFixed(
          2
        )}%) superó el límite máximo de -${maxDailyLossPct}% (${mode.toUpperCase()}).`,
      };
    }

    // 2. Number of orders in the last hour exceeds maxOrdersPerHour
    if (ordersLastHour > config.maxOrdersPerHour) {
      return {
        action: 'KILL',
        ruleNumber: 2,
        reason: `Kill Switch #2: Órdenes en la última hora (${ordersLastHour}) superaron el límite de ${config.maxOrdersPerHour}.`,
      };
    }

    // 3. OKX WebSocket disconnected > 60 seconds
    if (wsDisconnectedSeconds > 60) {
      return {
        action: 'KILL',
        ruleNumber: 3,
        reason: `Kill Switch #3: WebSocket de OKX desconectado durante ${wsDisconnectedSeconds}s (> 60s máximo).`,
      };
    }

    // 4. Three consecutive errors sending orders to OKX
    if (consecutiveOrderErrors >= 3) {
      return {
        action: 'KILL',
        ruleNumber: 4,
        reason: `Kill Switch #4: Se detectaron ${consecutiveOrderErrors} errores consecutivos al enviar órdenes a OKX.`,
      };
    }

    // 5. Open positions exceed maxTotalOpenPositions
    if (openPositions.length > config.maxTotalOpenPositions) {
      return {
        action: 'KILL',
        ruleNumber: 5,
        reason: `Kill Switch #5: Posiciones abiertas (${openPositions.length}) superan maxTotalOpenPositions (${config.maxTotalOpenPositions}).`,
      };
    }

    // 6. Available balance falls below 20% of initial daily balance (ONLY on real OKX balance, never on API errors)
    if (
      balance.source !== 'okx_api_error' &&
      balance.initialDailyBalanceUsdt > 0 &&
      balance.availEqUsdt < balance.initialDailyBalanceUsdt * 0.2
    ) {
      return {
        action: 'KILL',
        ruleNumber: 6,
        reason: `Kill Switch #6: Balance disponible (${balance.availEqUsdt.toFixed(
          2
        )} USDT) cayó por debajo del 20% del balance inicial del día (${balance.initialDailyBalanceUsdt.toFixed(
          2
        )} USDT).`,
      };
    }

    // 7. Correlation between more than 2 open positions exceeds 0.8
    if (openPositions.length > 2) {
      let highCorrPairsCount = 0;
      for (let i = 0; i < openPositions.length; i++) {
        for (let j = i + 1; j < openPositions.length; j++) {
          const a = openPositions[i].instId;
          const b = openPositions[j].instId;
          const corr = correlationMatrix[a]?.[b] ?? 0;
          if (Math.abs(corr) > 0.8) {
            highCorrPairsCount++;
          }
        }
      }
      if (highCorrPairsCount >= 2) {
        return {
          action: 'KILL',
          ruleNumber: 7,
          reason: `Kill Switch #7: Correlación de Pearson superior a 0.80 detectada entre más de 2 posiciones abiertas.`,
        };
      }
    }

    // 8. Consecutive losses >= maxConsecutiveLosses -> PAUSED for cooldownHours
    if (consecutiveLosses >= config.maxConsecutiveLosses) {
      return {
        action: 'PAUSE_COOLDOWN',
        ruleNumber: 8,
        cooldownDurationMs: config.cooldownHours * 3600 * 1000,
        reason: `Regla #8 (Cooldown): ${consecutiveLosses} pérdidas consecutivas alcanzadas (máx ${config.maxConsecutiveLosses}). Bot en PAUSED durante ${config.cooldownHours}h.`,
      };
    }

    return { action: 'NONE', reason: null };
  }
}

export const killSwitchMonitor = new KillSwitchMonitor();
