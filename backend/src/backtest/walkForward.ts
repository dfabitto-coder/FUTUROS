import { StrategyConfig, StrategyProposal } from '../types/index.ts';
import { runBacktestSimulation } from './backtester.ts';
import { okxRest } from '../services/okxRest.ts';
import { upstash } from '../services/upstashClient.ts';
import { detectMarketRegime } from '../strategy/regimeDetector.ts';

export interface WalkForwardReport {
  instId: string;
  timeframe: string;
  inSampleCandles: number;
  outOfSampleCandles: number;
  bestParams: {
    emaFast: number;
    emaSlow: number;
    stopLossPercent: number;
    takeProfitPercent: number;
  };
  inSampleMetrics: {
    profitFactor: number;
    netPnlPercent: number;
    winratePercent: number;
    maxDrawdownPercent: number;
  };
  outOfSampleMetrics: {
    profitFactor: number;
    netPnlPercent: number;
    winratePercent: number;
    maxDrawdownPercent: number;
    totalTrades: number;
    sharpeRatio: number;
  };
  efficiencyRatioPercent: number;
  verdict: 'PASA' | 'RECHAZADO';
  proposal: StrategyProposal;
}

/**
 * Walk-Forward Validator:
 * 1. Splits historical data into In-Sample (70%) and Out-Of-Sample (30%).
 * 2. Optimizes parameters on In-Sample data.
 * 3. Validates the winning parameters on Out-Of-Sample data.
 * 4. Verdict is "PASA" if Out-Of-Sample performance (Profit Factor / Return efficiency)
 *    is at least 60% of In-Sample performance.
 */
export async function runWalkForwardValidation(params: {
  userId: string;
  instId: string;
  baseConfig: StrategyConfig;
  inSampleRatio?: number;
}): Promise<WalkForwardReport> {
  const { userId, instId, baseConfig, inSampleRatio = 0.7 } = params;

  const allCandles = await okxRest.getHistoryCandles(instId, baseConfig.executionTimeframe, 400);
  const splitIndex = Math.max(60, Math.floor(allCandles.length * inSampleRatio));
  const inSampleCandles = allCandles.slice(0, splitIndex);
  const outOfSampleCandles = allCandles.slice(Math.max(0, splitIndex - 50)); // Include 50 warmup candles

  const candidatePairs = [
    { emaFast: 12, emaSlow: 26, stopLossPercent: 1.2, takeProfitPercent: 2.8 },
    { emaFast: 15, emaSlow: 35, stopLossPercent: 1.5, takeProfitPercent: 3.0 },
    { emaFast: 20, emaSlow: 50, stopLossPercent: 1.5, takeProfitPercent: 3.0 },
    { emaFast: 9, emaSlow: 21, stopLossPercent: 1.0, takeProfitPercent: 2.4 },
  ];

  let bestCombo = candidatePairs[0];
  let bestIsSim = await runBacktestSimulation({
    instId,
    timeframe: baseConfig.executionTimeframe,
    config: {
      ...baseConfig,
      ...bestCombo,
      enableMultiTimeframeFilter: false,
      enableAtrFilter: false,
      minTimeBetweenTradesMs: 0,
    },
    candlesOverride: inSampleCandles,
  });

  for (let i = 1; i < candidatePairs.length; i++) {
    const combo = candidatePairs[i];
    const sim = await runBacktestSimulation({
      instId,
      timeframe: baseConfig.executionTimeframe,
      config: {
        ...baseConfig,
        ...combo,
        enableMultiTimeframeFilter: false,
        enableAtrFilter: false,
        minTimeBetweenTradesMs: 0,
      },
      candlesOverride: inSampleCandles,
    });
    if (sim.metrics.profitFactor > bestIsSim.metrics.profitFactor) {
      bestCombo = combo;
      bestIsSim = sim;
    }
  }

  // Validate on Out-of-Sample
  const oosSim = await runBacktestSimulation({
    instId,
    timeframe: baseConfig.executionTimeframe,
    config: {
      ...baseConfig,
      ...bestCombo,
      enableMultiTimeframeFilter: false,
      enableAtrFilter: false,
      minTimeBetweenTradesMs: 0,
    },
    candlesOverride: outOfSampleCandles,
  });

  const isPf = Math.max(0.5, bestIsSim.metrics.profitFactor);
  const oosPf = Math.max(0.1, oosSim.metrics.profitFactor);
  const efficiencyRatio = oosPf / isPf;
  const efficiencyRatioPercent = Number((efficiencyRatio * 100).toFixed(1));
  const verdict: 'PASA' | 'RECHAZADO' = efficiencyRatio >= 0.6 ? 'PASA' : 'RECHAZADO';

  const regime = detectMarketRegime(allCandles).regime;

  const proposal: StrategyProposal = {
    id: `WF-${Date.now().toString(36).toUpperCase()}`,
    type: 'walk_forward',
    createdAt: Date.now(),
    status: 'pending',
    instId,
    timeframe: baseConfig.executionTimeframe,
    regime,
    proposedParams: bestCombo,
    metrics: {
      profitFactor: oosSim.metrics.profitFactor,
      maxDrawdownPercent: oosSim.metrics.maxDrawdownPercent,
      sharpeRatio: oosSim.metrics.sharpeRatio,
      winratePercent: oosSim.metrics.winratePercent,
      totalTrades: oosSim.metrics.totalTrades,
      netPnlPercent: oosSim.metrics.netPnlPercent,
      inSampleReturnPercent: bestIsSim.metrics.netPnlPercent,
      outOfSampleReturnPercent: oosSim.metrics.netPnlPercent,
      oosEfficiencyRatio: efficiencyRatioPercent,
      verdict,
    },
    reason: `Walk-Forward (${Math.round(inSampleRatio * 100)}% In-Sample / ${Math.round(
      (1 - inSampleRatio) * 100
    )}% Out-Of-Sample): Eficiencia OOS/IS = ${efficiencyRatioPercent}% (mínimo exigido 60%). Veredicto: ${verdict}.`,
  };

  await upstash.addProposal(userId, proposal);

  return {
    instId,
    timeframe: baseConfig.executionTimeframe,
    inSampleCandles: inSampleCandles.length,
    outOfSampleCandles: outOfSampleCandles.length,
    bestParams: bestCombo,
    inSampleMetrics: {
      profitFactor: bestIsSim.metrics.profitFactor,
      netPnlPercent: bestIsSim.metrics.netPnlPercent,
      winratePercent: bestIsSim.metrics.winratePercent,
      maxDrawdownPercent: bestIsSim.metrics.maxDrawdownPercent,
    },
    outOfSampleMetrics: {
      profitFactor: oosSim.metrics.profitFactor,
      netPnlPercent: oosSim.metrics.netPnlPercent,
      winratePercent: oosSim.metrics.winratePercent,
      maxDrawdownPercent: oosSim.metrics.maxDrawdownPercent,
      totalTrades: oosSim.metrics.totalTrades,
      sharpeRatio: oosSim.metrics.sharpeRatio,
    },
    efficiencyRatioPercent,
    verdict,
    proposal,
  };
}
