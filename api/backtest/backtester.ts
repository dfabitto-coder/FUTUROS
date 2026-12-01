import {
  BacktestResult,
  BacktestTrade,
  Candle,
  Position,
  StrategyConfig,
} from '../types/index.js';
import { DEFAULT_INSTRUMENTS, getSectorForInstrument } from '../config/strategy.config.js';
import { evaluateStrategyOnClosedCandle } from '../strategy/emaRsiStrategy.js';
import { detectMarketRegime } from '../strategy/regimeDetector.js';
import { okxRest } from '../services/okxRest.js';
import { upstash } from '../services/upstashClient.js';
import { objectStorage } from '../services/objectStorage.js';

/**
 * Default OKX SWAP Taker commission (0.05% per order: entry and exit)
 * and market order slippage (0.03% per order: entry and exit).
 */
export const DEFAULT_BACKTEST_FEE_RATE = 0.0005; // 0.05% per side
export const DEFAULT_BACKTEST_SLIPPAGE_RATE = 0.0003; // 0.03% per side

/**
 * Returns the number of candles corresponding to 30 days for the given timeframe
 * (e.g., 8,640 candles for 5m = 30 days * 24h * 12 candles/h).
 */
export function getCandlesCountFor30Days(timeframe: string): number {
  const map: Record<string, number> = {
    '1m': 8640,
    '5m': 8640,  // 30 days * 288 candles/day
    '15m': 2880, // 30 days * 96 candles/day
    '1H': 720,   // 30 days * 24 candles/day
    '4H': 180,   // 30 days * 6 candles/day
    '1D': 30,    // 30 days * 1 candle/day
  };
  return map[timeframe] || 8640;
}

export async function loadOrDownloadHistoricalCandles(
  instId: string,
  timeframe: string,
  requestedCount?: number
): Promise<{
  candles: Candle[];
  storageSource: 'upstash_cache' | 'object_storage_parquet_gz' | 'okx_rest';
}> {
  const default30d = getCandlesCountFor30Days(timeframe);
  const targetCount =
    requestedCount && requestedCount > 300 ? requestedCount : default30d;
  const minAcceptableCached = Math.floor(targetCount * 0.9);

  // 1. Check Upstash short-term cache first
  const cached = await upstash.getCachedCandles(instId, timeframe);
  if (cached && cached.length >= minAcceptableCached) {
    return {
      candles: cached.slice(-targetCount),
      storageSource: 'upstash_cache',
    };
  }

  // 2. Check Object Storage (Parquet/GZIP) archive
  const fromBucket = await objectStorage.loadHistoricalCandles(instId, timeframe);
  if (fromBucket && fromBucket.length >= minAcceptableCached) {
    return {
      candles: fromBucket.slice(-targetCount),
      storageSource: 'object_storage_parquet_gz',
    };
  }

  // 3. Download 30+ days from OKX History API (/api/v5/market/history-candles) with pagination & rate-limit control
  const downloaded = await okxRest.getHistoryCandles(instId, timeframe, targetCount);
  await upstash.cacheCandles(instId, timeframe, downloaded);
  await objectStorage.saveHistoricalCandles(instId, timeframe, downloaded);

  return {
    candles: downloaded,
    storageSource: 'okx_rest',
  };
}

export interface RunBacktestParams {
  instId: string;
  timeframe: string;
  config: StrategyConfig;
  initialBalanceUsdt?: number;
  candlesCount?: number;
  candlesOverride?: Candle[];
  feeRate?: number;
  slippageRate?: number;
}

/**
 * Offline Backtester: simulates the strategy candle by candle on 30 days of
 * historical OKX candles using the exact same deterministic modules as the live bot,
 * accounting for OKX Taker commissions (entry + exit) and market slippage (entry + exit).
 */
export async function runBacktestSimulation(params: RunBacktestParams): Promise<BacktestResult> {
  const {
    instId,
    timeframe,
    config,
    initialBalanceUsdt = 10000,
    candlesCount,
    candlesOverride,
    feeRate = DEFAULT_BACKTEST_FEE_RATE,
    slippageRate = DEFAULT_BACKTEST_SLIPPAGE_RATE,
  } = params;

  let candles: Candle[] = [];
  let storageSource: 'upstash_cache' | 'object_storage_parquet_gz' | 'okx_rest' = 'okx_rest';

  if (candlesOverride && candlesOverride.length > 0) {
    candles = candlesOverride;
    storageSource = 'upstash_cache';
  } else {
    const loaded = await loadOrDownloadHistoricalCandles(instId, timeframe, candlesCount);
    candles = loaded.candles;
    storageSource = loaded.storageSource;
  }

  const closedCandles = candles
    .map((c) => ({ ...c, confirm: true }))
    .sort((a, b) => a.ts - b.ts);

  const instrument =
    DEFAULT_INSTRUMENTS[instId] || (await okxRest.getInstrumentInfo(instId));
  const contractVal = instrument.ctVal > 0 ? instrument.ctVal : 1;

  let balance = initialBalanceUsdt;
  let peakEquity = initialBalanceUsdt;
  let maxDrawdownPercent = 0;
  let totalFeesUsdt = 0;
  let totalSlippageUsdt = 0;

  let openPos: (Position & { rawSignalEntryPx?: number }) | null = null;
  let lastTradeTs = 0;
  const trades: BacktestTrade[] = [];
  const equityCurve: Array<{ ts: number; equity: number; drawdownPercent: number }> = [];
  const returnsPerTrade: number[] = [];

  const warmup = Math.max(config.emaSlow + 2, config.rsiPeriod + 2, 25);
  const indicatorLookback = Math.max(
    config.emaSlow * 4,
    config.atrLookback + config.atrPeriod * 2,
    220
  );
  const equitySampleStep = Math.max(1, Math.floor(closedCandles.length / 400));

  const finalizeClosedTrade = (
    pos: Position & { rawSignalEntryPx?: number },
    rawExitPx: number,
    exitTs: number,
    exitReason: BacktestTrade['exitReason']
  ) => {
    const baseQty = pos.sz * contractVal;
    const rawEntryPx =
      pos.rawSignalEntryPx ||
      (pos.side === 'long'
        ? pos.avgPx / (1 + slippageRate)
        : pos.avgPx / (1 - slippageRate));

    // Apply adverse exit slippage
    const effectiveExitPx =
      pos.side === 'long'
        ? rawExitPx * (1 - slippageRate)
        : rawExitPx * (1 + slippageRate);

    // Gross P&L after entry & exit slippage
    const grossPnlWithSlippage =
      pos.side === 'long'
        ? (effectiveExitPx - pos.avgPx) * baseQty
        : (pos.avgPx - effectiveExitPx) * baseQty;

    // Commissions on entry notional + exit notional
    const entryNotional = pos.avgPx * baseQty;
    const exitNotional = effectiveExitPx * baseQty;
    const tradeFeeUsdt = (entryNotional + exitNotional) * feeRate;

    // Total slippage cost in USDT (entry slippage + exit slippage)
    const tradeSlippageUsdt =
      (Math.abs(pos.avgPx - rawEntryPx) + Math.abs(rawExitPx - effectiveExitPx)) * baseQty;

    // Net P&L after commissions and slippage
    const pnlUsdt = grossPnlWithSlippage - tradeFeeUsdt;
    const pnlPercent = entryNotional > 0 ? (pnlUsdt / entryNotional) * 100 : 0;

    balance += pnlUsdt;
    totalFeesUsdt += tradeFeeUsdt;
    totalSlippageUsdt += tradeSlippageUsdt;
    returnsPerTrade.push(pnlPercent);

    trades.push({
      entryTs: pos.openedAt,
      exitTs,
      instId,
      side: pos.side,
      entryPx: Number(pos.avgPx.toPrecision(6)),
      exitPx: Number(effectiveExitPx.toPrecision(6)),
      sz: pos.sz,
      pnlUsdt: Number(pnlUsdt.toFixed(2)),
      pnlPercent: Number(pnlPercent.toFixed(2)),
      feeUsdt: Number(tradeFeeUsdt.toFixed(4)),
      slippageUsdt: Number(tradeSlippageUsdt.toFixed(4)),
      exitReason,
    });
  };

  for (let i = warmup; i < closedCandles.length; i++) {
    if ((i - warmup) % 1500 === 0 && i > warmup) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const candle = closedCandles[i];
    const windowStart = Math.max(0, i + 1 - indicatorLookback);
    const windowCandles = closedCandles.slice(windowStart, i + 1);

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
          const reason: BacktestTrade['exitReason'] = openPos.trailingActivated
            ? 'TRAILING_SL'
            : openPos.breakEvenActivated
            ? 'BREAK_EVEN'
            : 'SL';
          finalizeClosedTrade(openPos, openPos.stopLossPx, candle.ts, reason);
          openPos = null;
        } else if (candle.h >= openPos.takeProfitPx) {
          finalizeClosedTrade(openPos, openPos.takeProfitPx, candle.ts, 'TP');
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
          const reason: BacktestTrade['exitReason'] = openPos.trailingActivated
            ? 'TRAILING_SL'
            : openPos.breakEvenActivated
            ? 'BREAK_EVEN'
            : 'SL';
          finalizeClosedTrade(openPos, openPos.stopLossPx, candle.ts, reason);
          openPos = null;
        } else if (candle.l <= openPos.takeProfitPx) {
          finalizeClosedTrade(openPos, openPos.takeProfitPx, candle.ts, 'TP');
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
      finalizeClosedTrade(openPos, candle.c, candle.ts, 'OPPOSITE_SIGNAL');
      openPos = null;
    } else if (
      (signal.action === 'OPEN_LONG' || signal.action === 'OPEN_SHORT') &&
      !openPos &&
      signal.entryPx &&
      signal.stopLossPx &&
      signal.takeProfitPx &&
      signal.sz
    ) {
      const side = signal.side!;
      // Apply adverse entry slippage
      const effectiveEntryPx =
        side === 'long'
          ? signal.entryPx * (1 + slippageRate)
          : signal.entryPx * (1 - slippageRate);

      openPos = {
        posId: `BT-${i}`,
        instId,
        side,
        sz: signal.sz,
        avgPx: effectiveEntryPx,
        rawSignalEntryPx: signal.entryPx,
        markPx: effectiveEntryPx,
        upl: 0,
        uplRatio: 0,
        stopLossPx: signal.stopLossPx,
        takeProfitPx: signal.takeProfitPx,
        initialStopLossPx: signal.stopLossPx,
        breakEvenActivated: false,
        trailingActivated: false,
        highestPx: effectiveEntryPx,
        lowestPx: effectiveEntryPx,
        openedAt: candle.ts,
        mode: 'demo',
        sector: getSectorForInstrument(instId),
        strategyId: config.activeStrategyId,
        clOrdId: `BTCL-${i}`,
      };
      lastTradeTs = candle.ts;
    }

    // Track equity curve & drawdown on every candle
    const unrealized = openPos
      ? (openPos.side === 'long'
          ? candle.c - openPos.avgPx
          : openPos.avgPx - candle.c) *
        openPos.sz *
        contractVal
      : 0;
    const currentEquity = balance + unrealized;
    peakEquity = Math.max(peakEquity, currentEquity);
    const ddPct = peakEquity > 0 ? ((peakEquity - currentEquity) / peakEquity) * 100 : 0;
    maxDrawdownPercent = Math.max(maxDrawdownPercent, ddPct);

    if ((i - warmup) % equitySampleStep === 0 || i === closedCandles.length - 1) {
      equityCurve.push({
        ts: candle.ts,
        equity: Number(currentEquity.toFixed(2)),
        drawdownPercent: Number(ddPct.toFixed(2)),
      });
    }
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
      totalFeesUsdt: Number(totalFeesUsdt.toFixed(2)),
      totalSlippageUsdt: Number(totalSlippageUsdt.toFixed(2)),
      feeRatePercent: Number((feeRate * 100).toFixed(3)),
      slippageRatePercent: Number((slippageRate * 100).toFixed(3)),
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
