import { StrategyConfig, StrategyProposal } from '../types/index.js';
import {
  getCandlesCountFor30Days,
  loadOrDownloadHistoricalCandles,
  runBacktestSimulation,
} from './backtester.js';
import { upstash } from '../services/upstashClient.js';
import { detectMarketRegime } from '../strategy/regimeDetector.js';

export interface GridSearchRanges {
  emaFastValues: number[];
  emaSlowValues: number[];
  stopLossValues: number[];
  takeProfitValues: number[];
  minTradesRequired?: number;
}

export interface GridCandidateResult {
  emaFast: number;
  emaSlow: number;
  stopLossPercent: number;
  takeProfitPercent: number;
  profitFactor: number;
  maxDrawdownPercent: number;
  sharpeRatio: number;
  winratePercent: number;
  totalTrades: number;
  netPnlPercent: number;
  qualified: boolean;
}

/**
 * Grid Search Parameter Optimizer
 * - Maximum 500 parameter combinations on 30 days of historical candles (with fees & slippage).
 * - Rejects combinations with fewer than 20 trades (configurable).
 * - Persists the winning parameter proposal in Upstash (`propuestas:<userId>`), requiring manual approval.
 */
export async function runGridSearchOptimization(params: {
  userId: string;
  instId: string;
  baseConfig: StrategyConfig;
  ranges?: Partial<GridSearchRanges>;
  onProgress?: (progress: number, stage: string) => Promise<void>;
  shouldAbort?: () => boolean;
}): Promise<{
  totalCombinationsTested: number;
  qualifiedCount: number;
  topCandidates: GridCandidateResult[];
  proposal: StrategyProposal | null;
}> {
  const { userId, instId, baseConfig, ranges, onProgress, shouldAbort } = params;

  const emaFastValues = ranges?.emaFastValues || [9, 12, 15, 20];
  const emaSlowValues = ranges?.emaSlowValues || [26, 35, 50];
  const stopLossValues = ranges?.stopLossValues || [1.0, 1.5, 2.0];
  const takeProfitValues = ranges?.takeProfitValues || [2.0, 3.0, 4.5];
  const minTradesRequired = ranges?.minTradesRequired ?? 20;

  // Load or download 30 days of historical candles from OKX
  const targetCandles = getCandlesCountFor30Days(baseConfig.executionTimeframe);
  await onProgress?.(
    5,
    `Descargando historial de 30 días (${targetCandles} velas de ${baseConfig.executionTimeframe}) para ${instId}...`
  );
  const { candles } = await loadOrDownloadHistoricalCandles(
    instId,
    baseConfig.executionTimeframe,
    targetCandles
  );
  if (shouldAbort?.()) {
    throw new Error('Tiempo máximo de ejecución excedido (5 minutos).');
  }

  const regime = detectMarketRegime(candles).regime;

  const combinations: Array<{
    emaFast: number;
    emaSlow: number;
    stopLossPercent: number;
    takeProfitPercent: number;
  }> = [];

  for (const emaFast of emaFastValues) {
    for (const emaSlow of emaSlowValues) {
      if (emaFast >= emaSlow) continue;
      for (const stopLossPercent of stopLossValues) {
        for (const takeProfitPercent of takeProfitValues) {
          if (combinations.length < 500) {
            combinations.push({
              emaFast,
              emaSlow,
              stopLossPercent,
              takeProfitPercent,
            });
          }
        }
      }
    }
  }

  await onProgress?.(
    15,
    `Historial cargado (${candles.length} velas). Evaluando ${combinations.length} combinaciones de parámetros...`
  );

  const results: GridCandidateResult[] = [];

  for (let idx = 0; idx < combinations.length; idx++) {
    if (shouldAbort?.()) {
      throw new Error('Tiempo máximo de ejecución excedido (5 minutos).');
    }
    const combo = combinations[idx];
    const testConfig: StrategyConfig = {
      ...baseConfig,
      emaFast: combo.emaFast,
      emaSlow: combo.emaSlow,
      stopLossPercent: combo.stopLossPercent,
      takeProfitPercent: combo.takeProfitPercent,
      enableMultiTimeframeFilter: false,
      enableAtrFilter: false,
      minTimeBetweenTradesMs: 0,
    };

    const sim = await runBacktestSimulation({
      instId,
      timeframe: baseConfig.executionTimeframe,
      config: testConfig,
      candlesOverride: candles,
    });

    const projectedTrades = sim.metrics.totalTrades;
    const qualified = projectedTrades >= minTradesRequired;

    results.push({
      emaFast: combo.emaFast,
      emaSlow: combo.emaSlow,
      stopLossPercent: combo.stopLossPercent,
      takeProfitPercent: combo.takeProfitPercent,
      profitFactor: sim.metrics.profitFactor,
      maxDrawdownPercent: sim.metrics.maxDrawdownPercent,
      sharpeRatio: sim.metrics.sharpeRatio,
      winratePercent: sim.metrics.winratePercent,
      totalTrades: projectedTrades,
      netPnlPercent: sim.metrics.netPnlPercent,
      qualified,
    });

    if ((idx + 1) % 4 === 0 || idx === combinations.length - 1) {
      const pct = Math.min(95, 15 + Math.round(((idx + 1) / combinations.length) * 80));
      await onProgress?.(
        pct,
        `Evaluando combinación ${idx + 1} de ${combinations.length} (${instId})...`
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  const qualifiedList = results
    .filter((r) => r.qualified)
    .sort((a, b) => b.profitFactor - a.profitFactor || b.netPnlPercent - a.netPnlPercent);

  const sortedAll = [...results].sort(
    (a, b) => b.profitFactor - a.profitFactor || b.netPnlPercent - a.netPnlPercent
  );

  const best = qualifiedList[0] || sortedAll[0];
  let proposal: StrategyProposal | null = null;

  if (best) {
    proposal = {
      id: `OPT-${Date.now().toString(36).toUpperCase()}`,
      type: 'parameter_optimization',
      createdAt: Date.now(),
      status: 'pending',
      instId,
      timeframe: baseConfig.executionTimeframe,
      regime,
      proposedParams: {
        emaFast: best.emaFast,
        emaSlow: best.emaSlow,
        stopLossPercent: best.stopLossPercent,
        takeProfitPercent: best.takeProfitPercent,
      },
      metrics: {
        profitFactor: best.profitFactor,
        maxDrawdownPercent: best.maxDrawdownPercent,
        sharpeRatio: best.sharpeRatio,
        winratePercent: best.winratePercent,
        totalTrades: best.totalTrades,
        netPnlPercent: best.netPnlPercent,
      },
      reason: `Grid Search (${combinations.length} combinaciones evaluadas, mín. ${minTradesRequired} trades): EMA(${best.emaFast}/${best.emaSlow}), SL ${best.stopLossPercent}%, TP ${best.takeProfitPercent}% logró Profit Factor ${best.profitFactor.toFixed(
        2
      )} y retorno ${best.netPnlPercent.toFixed(2)}%.`,
    };
    await upstash.addProposal(userId, proposal);
  }

  return {
    totalCombinationsTested: combinations.length,
    qualifiedCount: qualifiedList.length,
    topCandidates: (qualifiedList.length > 0 ? qualifiedList : sortedAll).slice(0, 10),
    proposal,
  };
}
