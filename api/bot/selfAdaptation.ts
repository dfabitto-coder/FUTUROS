import {
  AdaptiveBlockEntry,
  CalibrationRollbackCheckpoint,
  MarketRegime,
  OrderRecord,
  SelfAdaptationMode,
  StrategyConfig,
  TradePerformanceBreakdown,
  TradingMode,
} from '../types/index.js';
import { WalkForwardReport } from '../backtest/walkForward.js';
import { deduplicateClosedOrders } from './performanceAnalytics.js';

export const MIN_TRADES_FOR_HISTORY_RULES = 10;
export const ADAPTIVE_BLOCK_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const MIN_NEW_TRADES_AFTER_BLOCK_TO_RETRIGGER = 5;
export const ROLLBACK_MIN_CLOSED_TRADES = 5;
export const ROLLBACK_CONFIRM_CLOSED_TRADES = 10;

const STRATEGY_NAMES: Record<StrategyConfig['activeStrategyId'], string> = {
  ema_rsi: 'EMA(20/50) Crossover + RSI(14)',
  bollinger_trend: 'Bollinger Volatility Breakout',
  mean_reversion: 'Bollinger + RSI Mean Reversion',
};

export function getStrategyDisplayName(id: StrategyConfig['activeStrategyId']): string {
  return STRATEGY_NAMES[id] || id;
}

export function getEffectiveSelfAdaptationMode(
  config: StrategyConfig
): SelfAdaptationMode {
  return config.selfAdaptationMode || 'demo_only';
}

export function isSelfAdaptationActive(
  config: StrategyConfig,
  mode: TradingMode
): boolean {
  const configured = getEffectiveSelfAdaptationMode(config);
  if (configured === 'off') return false;
  if (configured === 'demo_and_live') return true;
  return mode === 'demo';
}

/**
 * Selects the best-performing strategy in the current MarketRegime based on real closed trades
 * stored in TradePerformanceBreakdown, requiring at least MIN_TRADES_FOR_HISTORY_RULES (10)
 * closed trades before overriding the default regime map.
 */
export function selectBestStrategyFromHistory(params: {
  breakdown: TradePerformanceBreakdown;
  detectedRegime: MarketRegime;
  currentStrategyId: StrategyConfig['activeStrategyId'];
  minTrades?: number;
}): {
  recommendedStrategyId: StrategyConfig['activeStrategyId'];
  recommendedName: string;
  profitFactor: number;
  netPnlUsdt: number;
  tradesCount: number;
  reason: string;
} | null {
  const { breakdown, detectedRegime, currentStrategyId, minTrades = MIN_TRADES_FOR_HISTORY_RULES } = params;
  const suffix = `::${detectedRegime}`;

  const matchingBuckets = breakdown.byStrategyAndRegime.filter((b) => b.key.endsWith(suffix));
  if (matchingBuckets.length === 0) return null;

  const parseStrategyId = (key: string): StrategyConfig['activeStrategyId'] | null => {
    const raw = key.slice(0, key.length - suffix.length);
    if (raw === 'ema_rsi' || raw === 'bollinger_trend' || raw === 'mean_reversion') {
      return raw;
    }
    return null;
  };

  const provenWinners = matchingBuckets
    .map((b) => ({ bucket: b, strategyId: parseStrategyId(b.key) }))
    .filter(
      (item): item is { bucket: (typeof matchingBuckets)[number]; strategyId: StrategyConfig['activeStrategyId'] } =>
        Boolean(item.strategyId) &&
        item.bucket.tradesCount >= minTrades &&
        item.bucket.profitFactor >= 1.05 &&
        item.bucket.netPnlUsdt > 0
    )
    .sort((a, b) => {
      if (b.bucket.profitFactor !== a.bucket.profitFactor) {
        return b.bucket.profitFactor - a.bucket.profitFactor;
      }
      return b.bucket.netPnlUsdt - a.bucket.netPnlUsdt;
    });

  if (provenWinners.length === 0) return null;

  const winner = provenWinners[0];
  if (winner.strategyId === currentStrategyId) {
    return null;
  }

  const currentEntry = matchingBuckets.find((b) => parseStrategyId(b.key) === currentStrategyId);
  const currentHasEnoughData = Boolean(currentEntry && currentEntry.tradesCount >= minTrades);

  const shouldSwitch = currentHasEnoughData
    ? currentEntry!.profitFactor < 0.95 ||
      winner.bucket.profitFactor >= currentEntry!.profitFactor + 0.15
    : winner.bucket.profitFactor >= 1.1;

  if (!shouldSwitch) {
    return null;
  }

  const recommendedName = getStrategyDisplayName(winner.strategyId);
  return {
    recommendedStrategyId: winner.strategyId,
    recommendedName,
    profitFactor: winner.bucket.profitFactor,
    netPnlUsdt: winner.bucket.netPnlUsdt,
    tradesCount: winner.bucket.tradesCount,
    reason: `Historial real en ${detectedRegime}: ${recommendedName} tiene PF=${winner.bucket.profitFactor.toFixed(
      2
    )} y PnL=${winner.bucket.netPnlUsdt >= 0 ? '+' : ''}${winner.bucket.netPnlUsdt.toFixed(
      2
    )} USDT en ${winner.bucket.tradesCount} trades.`,
  };
}

/**
 * Blocks new entries on pairs or strategy+regime combos that have proven consistently losing
 * over >= 10 real closed trades (PF < 0.75 and net PnL < 0), applying a 7-day temporary block
 * with re-evaluation cooldown so no pair is permanently trapped.
 */
export function evaluateAdaptiveEntryGuard(params: {
  breakdown: TradePerformanceBreakdown;
  instId: string;
  strategyId: StrategyConfig['activeStrategyId'];
  regime: MarketRegime;
  blocks: AdaptiveBlockEntry[];
  nowMs?: number;
  minTrades?: number;
}): {
  allowed: boolean;
  reason?: string;
  updatedBlocks: AdaptiveBlockEntry[];
  newlyTriggered: AdaptiveBlockEntry[];
} {
  const {
    breakdown,
    instId,
    strategyId,
    regime,
    blocks,
    nowMs = Date.now(),
    minTrades = MIN_TRADES_FOR_HISTORY_RULES,
  } = params;

  const blockMap = new Map<string, AdaptiveBlockEntry>();
  for (const b of blocks) {
    blockMap.set(b.key, b);
  }

  const pairKey = `pair:${instId}`;
  const comboRawKey = `${strategyId}::${regime}`;
  const comboKey = `combo:${comboRawKey}`;
  const newlyTriggered: AdaptiveBlockEntry[] = [];

  const checkCandidate = (paramsCandidate: {
    key: string;
    scope: 'pair' | 'strategy_regime';
    label: string;
    bucket?: TradePerformanceBreakdown['byPair'][number];
    instId?: string;
    strategyId?: string;
    regime?: MarketRegime;
  }): AdaptiveBlockEntry | null => {
    const existing = blockMap.get(paramsCandidate.key);
    if (existing && existing.blockedUntil > nowMs) {
      return existing;
    }

    const bucket = paramsCandidate.bucket;
    if (!bucket || bucket.tradesCount < minTrades) {
      return null;
    }

    // After an expired 7-day block, require at least 5 new trades before blocking again
    if (
      existing &&
      bucket.tradesCount < existing.tradesEvaluatedAtBlock + MIN_NEW_TRADES_AFTER_BLOCK_TO_RETRIGGER
    ) {
      return null;
    }

    if (bucket.profitFactor < 0.75 && bucket.netPnlUsdt < 0) {
      const created: AdaptiveBlockEntry = {
        key: paramsCandidate.key,
        scope: paramsCandidate.scope,
        label: paramsCandidate.label,
        instId: paramsCandidate.instId,
        strategyId: paramsCandidate.strategyId,
        regime: paramsCandidate.regime,
        triggeredAt: nowMs,
        blockedUntil: nowMs + ADAPTIVE_BLOCK_DURATION_MS,
        tradesEvaluatedAtBlock: bucket.tradesCount,
        profitFactorAtBlock: bucket.profitFactor,
        netPnlAtBlock: bucket.netPnlUsdt,
        reason: `Pausa automática 7d (${paramsCandidate.label}): PF=${bucket.profitFactor.toFixed(
          2
        )} y PnL=${bucket.netPnlUsdt.toFixed(2)} USDT en ${bucket.tradesCount} trades reales.`,
      };
      blockMap.set(paramsCandidate.key, created);
      newlyTriggered.push(created);
      return created;
    }

    return null;
  };

  const comboBucket = breakdown.byStrategyAndRegime.find((b) => b.key === comboRawKey);
  const comboBlock = checkCandidate({
    key: comboKey,
    scope: 'strategy_regime',
    label: `${getStrategyDisplayName(strategyId)} · ${regime}`,
    bucket: comboBucket,
    strategyId,
    regime,
  });

  const pairBucket = breakdown.byPair.find((b) => b.key === instId);
  const pairBlock = checkCandidate({
    key: pairKey,
    scope: 'pair',
    label: instId,
    bucket: pairBucket,
    instId,
  });

  const activeBlockingEntry = comboBlock || pairBlock;
  const updatedBlocks = Array.from(blockMap.values()).filter(
    // Keep active blocks plus expired records for 30d so retrigger cooldown is remembered
    (b) => nowMs - b.blockedUntil < 30 * 24 * 60 * 60 * 1000
  );

  if (activeBlockingEntry) {
    return {
      allowed: false,
      reason: activeBlockingEntry.reason,
      updatedBlocks,
      newlyTriggered,
    };
  }

  return {
    allowed: true,
    updatedBlocks,
    newlyTriggered,
  };
}

/**
 * Evaluates whether a Weekly Walk-Forward report passes the stricter bounded auto-apply gate
 * and clamps all parameter deltas so weekly updates are always gradual and safe.
 */
export function evaluateBoundedWalkForwardAutoApply(params: {
  config: StrategyConfig;
  mode: TradingMode;
  openPositionsCount: number;
  report: WalkForwardReport;
}): {
  shouldAutoApply: boolean;
  boundedParams?: {
    emaFast: number;
    emaSlow: number;
    stopLossPercent: number;
    takeProfitPercent: number;
  };
  skipReason?: string;
} {
  const { config, mode, openPositionsCount, report } = params;

  if (!isSelfAdaptationActive(config, mode)) {
    return {
      shouldAutoApply: false,
      skipReason: `Auto-adaptación desactivada en modo ${mode.toUpperCase()}.`,
    };
  }
  if (openPositionsCount > 0) {
    return {
      shouldAutoApply: false,
      skipReason: `Hay ${openPositionsCount} posiciones abiertas; no se mutan parámetros.`,
    };
  }
  if (report.verdict !== 'PASA') {
    return {
      shouldAutoApply: false,
      skipReason: `Veredicto Walk-Forward es ${report.verdict}.`,
    };
  }
  if (report.outOfSampleMetrics.profitFactor < 1.2) {
    return {
      shouldAutoApply: false,
      skipReason: `PF OOS=${report.outOfSampleMetrics.profitFactor.toFixed(2)} < mínimo 1.20 para auto-aplicar.`,
    };
  }
  if (report.outOfSampleMetrics.totalTrades < 10) {
    return {
      shouldAutoApply: false,
      skipReason: `Trades OOS=${report.outOfSampleMetrics.totalTrades} < mínimo 10 para auto-aplicar.`,
    };
  }
  if (report.outOfSampleMetrics.netPnlPercent <= 0) {
    return {
      shouldAutoApply: false,
      skipReason: `Retorno OOS=${report.outOfSampleMetrics.netPnlPercent.toFixed(2)}% <= 0%.`,
    };
  }
  if (report.outOfSampleMetrics.maxDrawdownPercent > 15) {
    return {
      shouldAutoApply: false,
      skipReason: `Max Drawdown OOS=${report.outOfSampleMetrics.maxDrawdownPercent.toFixed(2)}% > 15%.`,
    };
  }

  const clampNum = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
  const boundedEmaFast = Math.round(clampNum(report.bestParams.emaFast, 5, 30));
  const boundedEmaSlow = Math.round(
    clampNum(report.bestParams.emaSlow, Math.max(boundedEmaFast + 8, 15), 80)
  );

  // Cap weekly SL/TP jumps to +/-1.0% SL and +/-2.0% TP relative to current config
  const rawSl = clampNum(report.bestParams.stopLossPercent, 0.5, 4.0);
  const rawTp = clampNum(report.bestParams.takeProfitPercent, 1.0, 8.0);
  const boundedSl = Number(
    clampNum(
      rawSl,
      Math.max(0.5, config.stopLossPercent - 1.0),
      Math.min(4.0, config.stopLossPercent + 1.0)
    ).toFixed(2)
  );
  const boundedTp = Number(
    clampNum(
      rawTp,
      Math.max(1.0, config.takeProfitPercent - 2.0),
      Math.min(8.0, config.takeProfitPercent + 2.0)
    ).toFixed(2)
  );

  const unchanged =
    boundedEmaFast === config.emaFast &&
    boundedEmaSlow === config.emaSlow &&
    boundedSl === Number(config.stopLossPercent.toFixed(2)) &&
    boundedTp === Number(config.takeProfitPercent.toFixed(2));

  if (unchanged) {
    return {
      shouldAutoApply: false,
      skipReason: 'Los parámetros ganadores coinciden con los ya activos.',
    };
  }

  return {
    shouldAutoApply: true,
    boundedParams: {
      emaFast: boundedEmaFast,
      emaSlow: boundedEmaSlow,
      stopLossPercent: boundedSl,
      takeProfitPercent: boundedTp,
    },
  };
}

/**
 * Monitors closed trades executed AFTER an automatic Walk-Forward calibration and rolls back
 * to `previousParams` if live/demo execution degrades (PF < 0.85 and net PnL < 0 after >= 5 trades).
 */
export function evaluateCalibrationRollback(params: {
  checkpoint: CalibrationRollbackCheckpoint;
  orders: OrderRecord[];
  mode: TradingMode;
  nowMs?: number;
}): {
  action: 'none' | 'rollback' | 'confirm';
  updatedCheckpoint: CalibrationRollbackCheckpoint;
  reason?: string;
} {
  const { checkpoint, orders, mode, nowMs = Date.now() } = params;
  if (checkpoint.status !== 'monitoring' || checkpoint.mode !== mode) {
    return { action: 'none', updatedCheckpoint: checkpoint };
  }

  const deduped = deduplicateClosedOrders(orders, mode);
  const postOrders = deduped.filter((o) => o.createdAt >= checkpoint.appliedAt);

  let grossProfit = 0;
  let grossLoss = 0;
  let netPnl = 0;
  for (const ord of postOrders) {
    const pnl = Number(ord.netPnlAfterFees ?? ord.pnl ?? 0);
    netPnl += pnl;
    if (pnl >= 0) grossProfit += pnl;
    else grossLoss += Math.abs(pnl);
  }

  const postProfitFactor =
    grossLoss > 0
      ? Number((grossProfit / grossLoss).toFixed(2))
      : grossProfit > 0
      ? 99
      : 0;
  const roundedNetPnl = Number(netPnl.toFixed(2));

  if (
    postOrders.length >= ROLLBACK_MIN_CLOSED_TRADES &&
    postProfitFactor < 0.85 &&
    roundedNetPnl < 0
  ) {
    const reason = `Reversión automática (${checkpoint.sourceProposalId}): tras ${postOrders.length} trades reales, PF=${postProfitFactor.toFixed(
      2
    )} (< 0.85) y PnL=${roundedNetPnl.toFixed(2)} USDT. Restaurando EMA ${
      checkpoint.previousParams.emaFast
    }/${checkpoint.previousParams.emaSlow}, SL ${checkpoint.previousParams.stopLossPercent}%, TP ${
      checkpoint.previousParams.takeProfitPercent
    }%.`;

    return {
      action: 'rollback',
      reason,
      updatedCheckpoint: {
        ...checkpoint,
        status: 'rolled_back',
        evaluatedTrades: postOrders.length,
        postProfitFactor,
        postNetPnlUsdt: roundedNetPnl,
        resolvedAt: nowMs,
        note: reason,
      },
    };
  }

  if (
    postOrders.length >= ROLLBACK_CONFIRM_CLOSED_TRADES &&
    postProfitFactor >= 1.0 &&
    roundedNetPnl >= 0
  ) {
    const reason = `Calibración ${checkpoint.sourceProposalId} confirmada tras ${postOrders.length} trades (PF=${postProfitFactor.toFixed(
      2
    )}, PnL=+${roundedNetPnl.toFixed(2)} USDT).`;
    return {
      action: 'confirm',
      reason,
      updatedCheckpoint: {
        ...checkpoint,
        status: 'confirmed',
        evaluatedTrades: postOrders.length,
        postProfitFactor,
        postNetPnlUsdt: roundedNetPnl,
        resolvedAt: nowMs,
        note: reason,
      },
    };
  }

  return {
    action: 'none',
    updatedCheckpoint: {
      ...checkpoint,
      evaluatedTrades: postOrders.length,
      postProfitFactor,
      postNetPnlUsdt: roundedNetPnl,
    },
  };
}
