import {
  BacktestResult,
  BacktestTrade,
  Candle,
  Position,
  StrategyConfig,
} from '../types/index.ts';
import { DEFAULT_INSTRUMENTS, getSectorForInstrument } from '../config/strategy.config.ts';
import { evaluateStrategyOnClosedCandle } from '../strategy/emaRsiStrategy.ts';
import { detectMarketRegime } from '../strategy/regimeDetector.ts';
import { okxRest } from '../services/okxRest.ts';
import { upstash } from '../services/upstashClient.ts';
import { objectStorage } from '../services/objectStorage.ts';

export interface RunBacktestParams {
  instId: string;
  timeframe: string;
  config: StrategyConfig;
  initialBalanceUsdt?: number;
  candlesCount?: number;
  candlesOverride?: Candle[];
}

/**
 * Offline Backtester: simulates the strategy candle by candle using the exact
 * same deterministic modules as the live bot.
 * Caches short-term candles in Upstash Redis and long-term compressed Parquet/GZIP
 * datasets in Object Storage (R2/S3/B2).
 */
export async function runBacktestSimulation(params: RunBacktestParams): Promise<BacktestResult> {
  const {
    instId,
    timeframe,
    config,
    initialBalanceUsdt = 10000,
    candlesCount = 300,
    candlesOverride,
  } = params;

  let candles: Candle[] = [];
  let storageSource: 'upstash_cache' | 'object_storage_parquet_gz' | 'okx_rest' = 'okx_rest';

  if (candlesOverride && candlesOverride.length > 0) {
    candles = candlesOverride;
    storageSource = 'upstash_cache';
  } else {
    // 1. Check Upstash short-term cache first
    const cached = await upstash.getCachedCandles(instId, timeframe);
    if (cached && cached.length >= Math.min(candlesCount, 120)) {
      candles = cached;
      storageSource = 'upstash_cache';
    } else {
      // 2. Check Object Storage (Parquet/GZIP) archive
      const fromBucket = await objectStorage.loadHistoricalCandles(instId, timeframe);
      if (fromBucket && fromBucket.length >= Math.min(candlesCount, 150)) {
        candles = fromBucket;
        storageSource = 'object_storage_parquet_gz';
      } else {
        // 3. Download from OKX History API and persist in both Upstash and Object Storage
        candles = await okxRest.getHistoryCandles(instId, timeframe, candlesCount);
        storageSource = 'okx_rest';
        await upstash.cacheCandles(instId, timeframe, candles);
        await objectStorage.saveHistoricalCandles(instId, timeframe, candles);
      }
    }
  }

  const closedCandles = candles
    .map((c) => ({ ...c, confirm: true }))
    .sort((a, b) => a.ts - b.ts);

  const instrument =
    DEFAULT_INSTRUMENTS[instId] || (await okxRest.getInstrumentInfo(instId));

  let balance = initialBalanceUsdt;
  let peakEquity = initialBalanceUsdt;
  let maxDrawdownPercent = 0;

  let openPos: Position | null = null;
  let lastTradeTs = 0;
  const trades: BacktestTrade[] = [];
  const equityCurve: Array<{ ts: number; equity: number; drawdownPercent: number }> = [];
  const returnsPerTrade: number[] = [];

  const warmup = Math.max(config.emaSlow + 2, config.rsiPeriod + 2, 25);

  for (let i = warmup; i < closedCandles.length; i++) {
    const candle = closedCandles[i];
    const windowCandles = closedCandles.slice(0, i + 1);

    // 1. If position is open, check intra-candle SL, TP, Break-Even, and Trailing Stop
    if (openPos) {
      if (openPos.side === 'long') {
        openPos.highestPx = Math.max(openPos.highestPx, candle.h);
        const maxGainPct = ((openPos.highestPx - openPos.avgPx) / openPos.avgPx) * 100;

        // Break-even check
        if (
          config.breakEvenEnabled &&
          !openPos.breakEvenActivated &&
          maxGainPct >= config.breakEvenTriggerPercent
        ) {
          openPos.stopLossPx = openPos.avgPx;
          openPos.breakEvenActivated = true;
        }
        // Trailing stop check
        if (config.trailingStopEnabled && maxGainPct >= config.trailingStopPercent) {
          const candidateSl = openPos.highestPx * (1 - config.trailingStopPercent / 100);
          if (candidateSl > openPos.stopLossPx) {
            openPos.stopLossPx = Number(candidateSl.toPrecision(6));
            openPos.trailingActivated = true;
          }
        }

        // Check SL hit or TP hit
        if (candle.l <= openPos.stopLossPx) {
          const exitPx = openPos.stopLossPx;
          const pnlUsdt = (exitPx - openPos.avgPx) * openPos.sz;
          const pnlPercent = ((exitPx - openPos.avgPx) / openPos.avgPx) * 100;
          balance += pnlUsdt;
          returnsPerTrade.push(pnlPercent);
          trades.push({
            entryTs: openPos.openedAt,
            exitTs: candle.ts,
            instId,
            side: 'long',
            entryPx: openPos.avgPx,
            exitPx,
            sz: openPos.sz,
            pnlUsdt: Number(pnlUsdt.toFixed(2)),
            pnlPercent: Number(pnlPercent.toFixed(2)),
            exitReason: openPos.trailingActivated
              ? 'TRAILING_SL'
              : openPos.breakEvenActivated
              ? 'BREAK_EVEN'
              : 'SL',
          });
          openPos = null;
        } else if (candle.h >= openPos.takeProfitPx) {
          const exitPx = openPos.takeProfitPx;
          const pnlUsdt = (exitPx - openPos.avgPx) * openPos.sz;
          const pnlPercent = ((exitPx - openPos.avgPx) / openPos.avgPx) * 100;
          balance += pnlUsdt;
          returnsPerTrade.push(pnlPercent);
          trades.push({
            entryTs: openPos.openedAt,
            exitTs: candle.ts,
            instId,
            side: 'long',
            entryPx: openPos.avgPx,
            exitPx,
            sz: openPos.sz,
            pnlUsdt: Number(pnlUsdt.toFixed(2)),
            pnlPercent: Number(pnlPercent.toFixed(2)),
            exitReason: 'TP',
          });
          openPos = null;
        }
      } else {
        // SHORT position
        openPos.lowestPx = Math.min(openPos.lowestPx, candle.l);
        const maxGainPct = ((openPos.avgPx - openPos.lowestPx) / openPos.avgPx) * 100;

        if (
          config.breakEvenEnabled &&
          !openPos.breakEvenActivated &&
          maxGainPct >= config.breakEvenTriggerPercent
        ) {
          openPos.stopLossPx = openPos.avgPx;
          openPos.breakEvenActivated = true;
        }
        if (config.trailingStopEnabled && maxGainPct >= config.trailingStopPercent) {
          const candidateSl = openPos.lowestPx * (1 + config.trailingStopPercent / 100);
          if (candidateSl < openPos.stopLossPx) {
            openPos.stopLossPx = Number(candidateSl.toPrecision(6));
            openPos.trailingActivated = true;
          }
        }

        if (candle.h >= openPos.stopLossPx) {
          const exitPx = openPos.stopLossPx;
          const pnlUsdt = (openPos.avgPx - exitPx) * openPos.sz;
          const pnlPercent = ((openPos.avgPx - exitPx) / openPos.avgPx) * 100;
          balance += pnlUsdt;
          returnsPerTrade.push(pnlPercent);
          trades.push({
            entryTs: openPos.openedAt,
            exitTs: candle.ts,
            instId,
            side: 'short',
            entryPx: openPos.avgPx,
            exitPx,
            sz: openPos.sz,
            pnlUsdt: Number(pnlUsdt.toFixed(2)),
            pnlPercent: Number(pnlPercent.toFixed(2)),
            exitReason: openPos.trailingActivated
              ? 'TRAILING_SL'
              : openPos.breakEvenActivated
              ? 'BREAK_EVEN'
              : 'SL',
          });
          openPos = null;
        } else if (candle.l <= openPos.takeProfitPx) {
          const exitPx = openPos.takeProfitPx;
          const pnlUsdt = (openPos.avgPx - exitPx) * openPos.sz;
          const pnlPercent = ((openPos.avgPx - exitPx) / openPos.avgPx) * 100;
          balance += pnlUsdt;
          returnsPerTrade.push(pnlPercent);
          trades.push({
            entryTs: openPos.openedAt,
            exitTs: candle.ts,
            instId,
            side: 'short',
            entryPx: openPos.avgPx,
            exitPx,
            sz: openPos.sz,
            pnlUsdt: Number(pnlUsdt.toFixed(2)),
            pnlPercent: Number(pnlPercent.toFixed(2)),
            exitReason: 'TP',
          });
          openPos = null;
        }
      }
    }

    // 2. Evaluate strategy on closed candle
    const signal = evaluateStrategyOnClosedCandle({
      instId,
      executionCandles: windowCandles,
      confirmationCandles: windowCandles,
      fundingRate: 0.0001,
      config,
      openPositionForPair: openPos,
      lastTradeTimestampMs: lastTradeTs,
      currentTimeMs: candle.ts,
      balanceUsdt: balance,
      instrument,
    });

    if (signal.action === 'CLOSE_OPPOSITE' && openPos) {
      const exitPx = candle.c;
      const pnlUsdt =
        openPos.side === 'long'
          ? (exitPx - openPos.avgPx) * openPos.sz
          : (openPos.avgPx - exitPx) * openPos.sz;
      const pnlPercent =
        openPos.side === 'long'
          ? ((exitPx - openPos.avgPx) / openPos.avgPx) * 100
          : ((openPos.avgPx - exitPx) / openPos.avgPx) * 100;
      balance += pnlUsdt;
      returnsPerTrade.push(pnlPercent);
      trades.push({
        entryTs: openPos.openedAt,
        exitTs: candle.ts,
        instId,
        side: openPos.side,
        entryPx: openPos.avgPx,
        exitPx,
        sz: openPos.sz,
        pnlUsdt: Number(pnlUsdt.toFixed(2)),
        pnlPercent: Number(pnlPercent.toFixed(2)),
        exitReason: 'OPPOSITE_SIGNAL',
      });
      openPos = null;
    } else if (
      (signal.action === 'OPEN_LONG' || signal.action === 'OPEN_SHORT') &&
      !openPos &&
      signal.entryPx &&
      signal.stopLossPx &&
      signal.takeProfitPx &&
      signal.sz
    ) {
      openPos = {
        posId: `BT-${i}`,
        instId,
        side: signal.side!,
        sz: signal.sz,
        avgPx: signal.entryPx,
        markPx: signal.entryPx,
        upl: 0,
        uplRatio: 0,
        stopLossPx: signal.stopLossPx,
        takeProfitPx: signal.takeProfitPx,
        initialStopLossPx: signal.stopLossPx,
        breakEvenActivated: false,
        trailingActivated: false,
        highestPx: signal.entryPx,
        lowestPx: signal.entryPx,
        openedAt: candle.ts,
        mode: 'demo',
        sector: getSectorForInstrument(instId),
        strategyId: config.activeStrategyId,
        clOrdId: `BTCL-${i}`,
      };
      lastTradeTs = candle.ts;
    }

    // Track equity curve & drawdown
    const unrealized = openPos
      ? openPos.side === 'long'
        ? (candle.c - openPos.avgPx) * openPos.sz
        : (openPos.avgPx - candle.c) * openPos.sz
      : 0;
    const currentEquity = balance + unrealized;
    peakEquity = Math.max(peakEquity, currentEquity);
    const ddPct = peakEquity > 0 ? ((peakEquity - currentEquity) / peakEquity) * 100 : 0;
    maxDrawdownPercent = Math.max(maxDrawdownPercent, ddPct);

    equityCurve.push({
      ts: candle.ts,
      equity: Number(currentEquity.toFixed(2)),
      drawdownPercent: Number(ddPct.toFixed(2)),
    });
  }

  // Compute summary metrics
  const winningTrades = trades.filter((t) => t.pnlUsdt > 0);
  const losingTrades = trades.filter((t) => t.pnlUsdt <= 0);
  const grossProfit = winningTrades.reduce((s, t) => s + t.pnlUsdt, 0);
  const grossLoss = Math.abs(losingTrades.reduce((s, t) => s + t.pnlUsdt, 0));

  const profitFactor =
    grossLoss > 0
      ? Number((grossProfit / grossLoss).toFixed(2))
      : grossProfit > 0
      ? 3.5
      : 1.0;

  const winratePercent =
    trades.length > 0 ? Number(((winningTrades.length / trades.length) * 100).toFixed(1)) : 0;

  const netPnlUsdt = Number((balance - initialBalanceUsdt).toFixed(2));
  const netPnlPercent = Number(((netPnlUsdt / initialBalanceUsdt) * 100).toFixed(2));

  // Sharpe ratio across trades
  let sharpeRatio = 0;
  if (returnsPerTrade.length > 1) {
    const meanRet =
      returnsPerTrade.reduce((s, v) => s + v, 0) / returnsPerTrade.length;
    const variance =
      returnsPerTrade.reduce((s, v) => s + Math.pow(v - meanRet, 2), 0) /
      returnsPerTrade.length;
    const stdDev = Math.sqrt(variance);
    if (stdDev > 0) {
      sharpeRatio = Number(((meanRet / stdDev) * Math.sqrt(returnsPerTrade.length)).toFixed(2));
    }
  }

  const regimeAnalysis = detectMarketRegime(closedCandles);

  return {
    id: `BT-${Date.now().toString(36).toUpperCase()}`,
    instId,
    timeframe,
    strategyId: config.activeStrategyId,
    candlesCount: closedCandles.length,
    storageSource,
    metrics: {
      profitFactor,
      maxDrawdownPercent: Number(maxDrawdownPercent.toFixed(2)),
      sharpeRatio,
      winratePercent,
      totalTrades: trades.length,
      winningTrades: winningTrades.length,
      losingTrades: losingTrades.length,
      netPnlUsdt,
      netPnlPercent,
      startBalance: initialBalanceUsdt,
      endBalance: Number(balance.toFixed(2)),
      regimeDetected: regimeAnalysis.regime,
    },
    equityCurve,
    trades,
    paramsUsed: {
      riskProfile: config.riskProfile || 'normal',
      riskPercent: config.riskPercent,
      maxTotalOpenPositions: config.maxTotalOpenPositions,
      emaFast: config.emaFast,
      emaSlow: config.emaSlow,
      rsiPeriod: config.rsiPeriod,
      stopLossPercent: config.stopLossPercent,
      takeProfitPercent: config.takeProfitPercent,
    },
    executedAt: Date.now(),
  };
}
