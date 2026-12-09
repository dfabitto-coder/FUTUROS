import { StrategyConfig, StrategyProposal } from '../types/index.js';
import {
  getCandlesCountFor30Days,
  loadOrDownloadHistoricalCandles,
  runBacktestSimulation,
} from './backtester.js';
import { upstash } from '../services/upstashClient.js';
import { detectMarketRegime } from '../strategy/regimeDetector.js';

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
 * 1. Splits 30-day historical data into In-Sample (70%) and Out-Of-Sample (30%).
 * 2. Optimizes parameters on In-Sample data (with commissions & slippage).
 * 3. Validates the winning parameters on Out-Of-Sample data (with commissions & slippage).
 * 4. Verdict is "PASA" if Out-Of-Sample performance (Profit Factor / Return efficiency)
 *    is at least 60% of In-Sample performance.
 */
export async function runWalkForwardValidation(params: {
  userId: string;
  instId: string;
  baseConfig: StrategyConfig;
  inSampleRatio?: number;
  candlesCount?: number;
  skipProposalCreation?: boolean;
  onProgress?: (progress: number, stage: string) => Promise<void>;
  shouldAbort?: () => boolean;
}): Promise<WalkForwardReport> {
  const {
    userId,
    instId,
    baseConfig,
    inSampleRatio = 0.7,
    candlesCount,
    skipProposalCreation = false,
    onProgress,
    shouldAbort,
  } = params;

  const execTf = baseConfig.executionTimeframe || '5m';
  const default30d = getCandlesCountFor30Days(execTf);
  const targetCandles = candlesCount && candlesCount >= 300 ? Math.min(candlesCount, default30d) : default30d;
  await onProgress?.(
    10,
    `Descargando historial (${targetCandles} velas de ${execTf}) para ${instId}...`
  );
  const { candles: allCandles } = await loadOrDownloadHistoricalCandles(
    instId,
    execTf,
    targetCandles
  );
  if (shouldAbort?.()) {
    throw new Error('Tiempo máximo de ejecución excedido (5 minutos).');
  }

  const splitIndex = Math.max(60, Math.floor(allCandles.length * inSampleRatio));
  const inSampleCandles = allCandles.slice(0, splitIndex);
  const outOfSampleCandles = allCandles.slice(Math.max(0, splitIndex - 50)); // Include 50 warmup candles

  const candidatePairs = [
    { emaFast: 12, emaSlow: 26, stopLossPercent: 1.2, takeProfitPercent: 2.8 },
    { emaFast: 15, emaSlow: 35, stopLossPercent: 1.5, takeProfitPercent: 3.0 },
    { emaFast: 20, emaSlow: 50, stopLossPercent: 1.5, takeProfitPercent: 3.0 },
    { emaFast: 9, emaSlow: 21, stopLossPercent: 1.0, takeProfitPercent: 2.4 },
  ];

  await onProgress?.(
    25,
    `Optimizando parámetros en tramo In-Sample (${inSampleCandles.length} velas, ${Math.round(
      inSampleRatio * 100
    )}%)...`
  );

  let bestCombo = candidatePairs[0];
  let bestIsSim = await runBacktestSimulation({
    instId,
    timeframe: execTf,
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
    if (shouldAbort?.()) {
      throw new Error('Tiempo máximo de ejecución excedido (5 minutos).');
    }
    const combo = candidatePairs[i];
    const pct = 25 + Math.round(((i + 1) / candidatePairs.length) * 45);
    await onProgress?.(
      pct,
      `Evaluando candidato In-Sample ${i + 1} de ${candidatePairs.length} (${instId})...`
    );
    const sim = await runBacktestSimulation({
      instId,
      timeframe: execTf,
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
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  await onProgress?.(
    80,
    `Validando parámetros ganadores en tramo Out-Of-Sample (${outOfSampleCandles.length} velas, ${Math.round(
      (1 - inSampleRatio) * 100
    )}%)...`
  );

  // Validate on Out-of-Sample
  const oosSim = await runBacktestSimulation({
    instId,
    timeframe: execTf,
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
    timeframe: execTf,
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

  if (!skipProposalCreation) {
    await upstash.addProposal(userId, proposal);
  }

  return {
    instId,
    timeframe: execTf,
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
