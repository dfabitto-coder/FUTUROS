import { AccountBalance, Position, StrategyConfig, TradingMode } from '../types/index.js';
import { getContractValue } from '../config/strategy.config.js';

/**
 * RiskGuard validates account-level and single-order safety invariants
 * before any order reaches the execution layer.
 */
export class RiskGuard {
  public validateOrderSafety(params: {
    mode: TradingMode;
    config: StrategyConfig;
    balance: AccountBalance;
    openPositions: Position[];
    instId?: string;
    ctVal?: number;
    ctValByInstId?: Record<string, number>;
    entryPx: number;
    stopLossPx: number;
    sz: number;
  }): { allowed: boolean; reason?: string } {
    const {
      mode,
      config,
      balance,
      openPositions,
      instId,
      ctVal,
      ctValByInstId,
      entryPx,
      stopLossPx,
      sz,
    } = params;

    if (sz <= 0 || entryPx <= 0 || stopLossPx <= 0) {
      return { allowed: false, reason: 'Tamaño o precios de orden inválidos (<= 0).' };
    }

    // Check daily loss headroom
    const maxDailyLossPct =
      mode === 'demo' ? config.maxDailyLossPercentDemo : config.maxDailyLossPercentLive;
    if (balance.dailyRealizedPnlPercent <= -Math.abs(maxDailyLossPct) * 0.95) {
      return {
        allowed: false,
        reason: `Riesgo diario al 95% del límite (-${maxDailyLossPct}%). No se abren nuevas posiciones hoy.`,
      };
    }

    const contractVal = ctVal && ctVal > 0 ? ctVal : instId ? getContractValue(instId) : 1;

    // Check available margin (sz is in OKX contracts, multiply by ctVal for base asset quantity)
    const notionalUsdt = sz * contractVal * entryPx;
    const estimatedMargin = notionalUsdt / 5; // 5x isolated reference
    if (estimatedMargin > balance.availEqUsdt * 0.8) {
      return {
        allowed: false,
        reason: `Margen requerido (${estimatedMargin.toFixed(2)} USDT) supera el 80% del balance disponible.`,
      };
    }

    // Check aggregate portfolio risk across all open positions + new order (accounting for ctVal)
    const currentOpenRiskUsdt = openPositions.reduce((sum, p) => {
      const posCtVal = ctValByInstId?.[p.instId] ?? getContractValue(p.instId);
      return sum + Math.abs(p.avgPx - p.stopLossPx) * p.sz * posCtVal;
    }, 0);
    const newOrderRiskUsdt = Math.abs(entryPx - stopLossPx) * sz * contractVal;
    const totalRiskPercent =
      balance.totalEqUsdt > 0
        ? ((currentOpenRiskUsdt + newOrderRiskUsdt) / balance.totalEqUsdt) * 100
        : 0;

    const maxAggregateRiskPercent = config.maxTotalOpenPositions * config.riskPercent * 1.15;
    if (totalRiskPercent > maxAggregateRiskPercent) {
      return {
        allowed: false,
        reason: `Riesgo agregado de cartera (${totalRiskPercent.toFixed(
          2
        )}%) excedería el tope permitido (${maxAggregateRiskPercent.toFixed(2)}%).`,
      };
    }

    return { allowed: true };
  }
}

export const riskGuard = new RiskGuard();
