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
 * Grid Search Parameter Optimizer (16 Combinations: 2 × 2 × 2 × 2)
 * - Evaluates 16 parameter combinations on 30 days of historical candles (with fees & slippage).
 * - Filters combinations with minTradesRequired = 15 and sorts by Profit Factor.
 * - Reports progress (current, total) after every combination.
 * - Persists the winning parameter proposal in Upstash (`propuestas:<userId>`), requiring manual approval.
 */
export async function runGridSearch(params: {
  userId: string;
  instId: string;
  timeframe?: string;
  candlesCount?: number;
  baseConfig: StrategyConfig;
  ranges?: Partial<GridSearchRanges>;
  onProgress?: (current: number, total: number) => Promise<void>;
  shouldAbort?: () => boolean;
}): Promise<{
  bestParams: {
    emaFast: number;
    emaSlow: number;
    stopLossPercent: number;
    takeProfitPercent: number;
  } | null;
  profitFactor: number;
  totalCombinationsTested: number;
  qualifiedCount: number;
  topCandidates: GridCandidateResult[];
  proposal: StrategyProposal | null;
}> {
  const { userId, instId, baseConfig, ranges, onProgress, shouldAbort } = params;
  const targetTimeframe = params.timeframe || baseConfig.executionTimeframe;

  const emaFastValues = ranges?.emaFastValues || [12, 20];
  const emaSlowValues = ranges?.emaSlowValues || [35, 50];
  const stopLossValues = ranges?.stopLossValues || [1.5, 2.0];
  const takeProfitValues = ranges?.takeProfitValues || [3.0, 4.0];
  const minTradesRequired = ranges?.minTradesRequired ?? 15;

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
          if (combinations.length < 24) {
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

  // Load or download 30 days of historical candles from OKX
  const targetCandles =
    params.candlesCount && params.candlesCount > 100
      ? params.candlesCount
      : getCandlesCountFor30Days(targetTimeframe);
  const { candles } = await loadOrDownloadHistoricalCandles(
    instId,
    targetTimeframe,
    targetCandles
  );
  if (shouldAbort?.()) {
    throw new Error('Tiempo máximo de ejecución excedido (5 minutos).');
  }

  const regime = detectMarketRegime(candles).regime;
  const results: GridCandidateResult[] = [];
  const total = combinations.length;

  for (let idx = 0; idx < total; idx++) {
    if (shouldAbort?.()) {
      throw new Error('Tiempo máximo de ejecución excedido (5 minutos).');
    }
    const combo = combinations[idx];
    const testConfig: StrategyConfig = {
      ...baseConfig,
      executionTimeframe: targetTimeframe as StrategyConfig['executionTimeframe'],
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
      timeframe: targetTimeframe,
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

    // Update progress in Upstash after every combination (1..16) and yield event loop
    await onProgress?.(idx + 1, total);
    await new Promise<void>((resolve) => setImmediate(resolve));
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
      timeframe: targetTimeframe,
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
    bestParams: best
      ? {
          emaFast: best.emaFast,
          emaSlow: best.emaSlow,
          stopLossPercent: best.stopLossPercent,
          takeProfitPercent: best.takeProfitPercent,
        }
      : null,
    profitFactor: best ? best.profitFactor : 0,
    totalCombinationsTested: combinations.length,
    qualifiedCount: qualifiedList.length,
    topCandidates: (qualifiedList.length > 0 ? qualifiedList : sortedAll).slice(0, 10),
    proposal,
  };
}

export const runGridSearchOptimization = runGridSearch;

