import { StrategyConfig, StrategyProposal } from '../types/index.js';
import {
  getCandlesCountFor30Days,
  loadOrDownloadHistoricalCandles,
  runBacktestSimulation,
} from '../backtest/backtester.js';
import { detectMarketRegime } from './regimeDetector.js';
import { telegramNotifier } from '../services/telegramNotifier.js';
import { botEngine } from '../bot/botEngine.js';

const STRATEGY_POOL: Array<{
  id: 'ema_rsi' | 'bollinger_trend' | 'mean_reversion';
  name: string;
}> = [
  { id: 'ema_rsi', name: 'EMA(20/50) Crossover + RSI(14)' },
  { id: 'bollinger_trend', name: 'Bollinger Volatility Breakout' },
  { id: 'mean_reversion', name: 'Bollinger + RSI Mean Reversion' },
];

export class StrategyMetaController {
  /**
   * 100% Autonomous Meta-Controller (Modo Desatendido):
   * - Evaluates all strategies in the pool on 30 days of historical candles of the active pair (including ctVal, fees & slippage).
   * - Detects the current Market Regime with ADX & Bollinger Bandwidth.
   * - Selects the strategy with the best Profit Factor in that regime.
   * - Does NOT create PENDING proposals. Instead, applies the winning strategy
   *   automatically in the active configuration, logs to Audit Log, and sends to Telegram:
   *   "🤖 Estrategia cambiada automáticamente a [Nombre] por régimen [Régimen]"
   */
  public async evaluateAndGenerateRecommendation(
    userId: string,
    instId: string,
    baseConfig: StrategyConfig
  ): Promise<{
    regime: string;
    rankings: Array<{
      strategyId: 'ema_rsi' | 'bollinger_trend' | 'mean_reversion';
      name: string;
      profitFactor: number;
      maxDrawdownPercent: number;
      sharpeRatio: number;
      winratePercent: number;
      totalTrades: number;
      netPnlPercent: number;
    }>;
    proposal: StrategyProposal;
  }> {
    const execTf = baseConfig.executionTimeframe || '5m';
    const targetCandles = Math.min(
      getCandlesCountFor30Days(execTf),
      1500
    );
    const { candles } = await loadOrDownloadHistoricalCandles(
      instId,
      execTf,
      targetCandles
    );
    const regimeAnalysis = detectMarketRegime(candles);

    const rankings: Array<{
      strategyId: 'ema_rsi' | 'bollinger_trend' | 'mean_reversion';
      name: string;
      profitFactor: number;
      maxDrawdownPercent: number;
      sharpeRatio: number;
      winratePercent: number;
      totalTrades: number;
      netPnlPercent: number;
    }> = [];

    for (const strat of STRATEGY_POOL) {
      const testConfig: StrategyConfig = {
        ...baseConfig,
        activeStrategyId: strat.id,
        enableMultiTimeframeFilter: false,
        enableAtrFilter: false,
        minTimeBetweenTradesMs: 60_000,
      };
      const result = await runBacktestSimulation({
        instId,
        timeframe: execTf,
        config: testConfig,
        candlesOverride: candles,
      });

      rankings.push({
        strategyId: strat.id,
        name: strat.name,
        profitFactor: result.metrics.profitFactor,
        maxDrawdownPercent: result.metrics.maxDrawdownPercent,
        sharpeRatio: result.metrics.sharpeRatio,
        winratePercent: result.metrics.winratePercent,
        totalTrades: result.metrics.totalTrades,
        netPnlPercent: result.metrics.netPnlPercent,
      });
    }

    // Sort by Profit Factor descending
    rankings.sort((a, b) => b.profitFactor - a.profitFactor);
    const winner = rankings[0];
    const { isSelfAdaptationActive } = await import('../bot/selfAdaptation.js');
    const rawSwitchMode = baseConfig.strategySwitchMode || 'propose';
    const selfAdaptActive = isSelfAdaptationActive(baseConfig, botEngine.getMode());
    const effectiveSwitchMode =
      rawSwitchMode === 'off'
        ? 'off'
        : rawSwitchMode === 'auto' || selfAdaptActive
        ? 'auto'
        : 'propose';

    if (effectiveSwitchMode === 'auto') {
      const switchId = `AUTO-${Date.now().toString(36).toUpperCase()}`;

      await botEngine.applyAutonomousStrategySwitch({
        userId,
        strategyId: winner.strategyId,
        strategyName: winner.name,
        regime: regimeAnalysis.regime,
        proposalId: switchId,
      });

      await telegramNotifier.notifyAutonomousStrategySwitch(
        userId,
        winner.name,
        regimeAnalysis.regime
      );

      const appliedRecord: StrategyProposal = {
        id: switchId,
        type: 'strategy_switch',
        createdAt: Date.now(),
        status: 'approved',
        instId,
        timeframe: execTf,
        regime: regimeAnalysis.regime,
        recommendedStrategyId: winner.strategyId,
        proposedParams: {
          activeStrategyId: winner.strategyId,
        },
        metrics: {
          profitFactor: winner.profitFactor,
          maxDrawdownPercent: winner.maxDrawdownPercent,
          sharpeRatio: winner.sharpeRatio,
          winratePercent: winner.winratePercent,
          totalTrades: winner.totalTrades,
          netPnlPercent: winner.netPnlPercent,
        },
        reason: `🤖 Estrategia cambiada automáticamente a ${winner.name} por régimen ${regimeAnalysis.regime}`,
      };

      return {
        regime: regimeAnalysis.regime,
        rankings,
        proposal: appliedRecord,
      };
    }

    const proposalId = `STRAT-${Date.now().toString(36).toUpperCase()}`;
    const pendingProposal: StrategyProposal = {
      id: proposalId,
      type: 'strategy_switch',
      createdAt: Date.now(),
      status: 'pending',
      instId,
      timeframe: execTf,
      regime: regimeAnalysis.regime,
      recommendedStrategyId: winner.strategyId,
      proposedParams: {
        activeStrategyId: winner.strategyId,
      },
      metrics: {
        profitFactor: winner.profitFactor,
        maxDrawdownPercent: winner.maxDrawdownPercent,
        sharpeRatio: winner.sharpeRatio,
        winratePercent: winner.winratePercent,
        totalTrades: winner.totalTrades,
        netPnlPercent: winner.netPnlPercent,
      },
      reason: `💡 Propuesta Meta-Controlador (${regimeAnalysis.regime}): cambiar a ${winner.name} (PF=${winner.profitFactor.toFixed(
        2
      )}, Retorno=${winner.netPnlPercent >= 0 ? '+' : ''}${winner.netPnlPercent.toFixed(
        2
      )}%). Pendiente de aprobación manual.`,
    };

    const { upstash } = await import('../services/upstashClient.js');
    await upstash.addProposal(userId, pendingProposal);
    await telegramNotifier.notifyStrategySwitchProposal(
      userId,
      instId,
      winner.name,
      regimeAnalysis.regime,
      proposalId
    );

    return {
      regime: regimeAnalysis.regime,
      rankings,
      proposal: pendingProposal,
    };
  }
}

export const metaController = new StrategyMetaController();
