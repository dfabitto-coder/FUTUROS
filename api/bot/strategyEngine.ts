import {
  Candle,
  MarketRegime,
  Position,
  StrategyConfig,
  SupportedTimeframe,
} from '../types/index.js';
import {
  evaluateStrategyOnClosedCandle,
  StrategySignalOutput,
} from '../strategy/emaRsiStrategy.js';
import { detectMarketRegime } from '../strategy/regimeDetector.js';
import { calculateEMA, calculateRSI } from '../strategy/indicators.js';
import { MTF_MATRIX_CONFIG } from '../config/strategy.config.js';
import { okxRest } from '../services/okxRest.js';
import { upstash } from '../services/upstashClient.js';

function getRefreshIntervalForTf(tf: string): number {
  return (
    MTF_MATRIX_CONFIG.candleRefreshMs[tf as SupportedTimeframe] ??
    (tf === '4H' || tf === '1D' ? 60 * 60_000 : tf === '15m' ? 2 * 60_000 : 30_000)
  );
}

export interface PairIndicatorSnapshot {
  timeframe: string;
  ema20: number;
  ema50: number;
  rsi: number;
  emaFast: number;
  emaSlow: number;
  rsiPeriod: number;
  closedCount: number;
  updatedAt: number;
}

/**
 * StrategyEngine maintains rolling candle series for each watched instrument,
 * computes real-time indicator overlays (EMA20, EMA50, RSI14) for the UI chart,
 * and evaluates signals strictly on closed candles.
 */
export class StrategyEngine {
  private candlesByPair: Map<string, Candle[]> = new Map();
  private execTimeframeByPair: Map<string, string> = new Map();
  private execLastFetchTsByPair: Map<string, number> = new Map();
  private htfCandlesByPair: Map<string, Candle[]> = new Map();
  private htfTimeframeByPair: Map<string, string> = new Map();
  private htfLastFetchTsByPair: Map<string, number> = new Map();
  private lastTradeTsByPair: Map<string, number> = new Map();
  private lastSignalByPair: Map<string, StrategySignalOutput> = new Map();
  private indicatorsByPair: Map<string, PairIndicatorSnapshot> = new Map();

  public getCandlesMap(): Map<string, Candle[]> {
    return this.candlesByPair;
  }

  public getLatestIndicators(instId: string): PairIndicatorSnapshot | null {
    return this.indicatorsByPair.get(instId) || null;
  }

  public recalculateIndicators(
    instId: string,
    config?: Partial<StrategyConfig>,
    timeframeOverride?: string
  ): PairIndicatorSnapshot | null {
    const candles = this.candlesByPair.get(instId) || [];
    if (candles.length === 0) {
      this.indicatorsByPair.delete(instId);
      return null;
    }

    const closed = candles.filter((c) => c.confirm);
    const series = closed.length > 0 ? closed : candles;
    const closes = series.map((c) => c.c);
    const rsiPeriod = config?.rsiPeriod || 14;
    const emaFastPeriod = config?.emaFast || 20;
    const emaSlowPeriod = config?.emaSlow || 50;

    const ema20Arr = calculateEMA(closes, 20);
    const ema50Arr = calculateEMA(closes, 50);
    const emaFastArr = emaFastPeriod === 20 ? ema20Arr : calculateEMA(closes, emaFastPeriod);
    const emaSlowArr = emaSlowPeriod === 50 ? ema50Arr : calculateEMA(closes, emaSlowPeriod);
    const rsiArr = calculateRSI(closes, rsiPeriod);

    const lastClose = closes[closes.length - 1];
    const snapshot: PairIndicatorSnapshot = {
      timeframe:
        timeframeOverride ||
        this.execTimeframeByPair.get(instId) ||
        config?.executionTimeframe ||
        '5m',
      ema20: Number((ema20Arr[ema20Arr.length - 1] ?? lastClose).toFixed(6)),
      ema50: Number((ema50Arr[ema50Arr.length - 1] ?? lastClose).toFixed(6)),
      rsi: Number((rsiArr[rsiArr.length - 1] ?? 50).toFixed(2)),
      emaFast: Number((emaFastArr[emaFastArr.length - 1] ?? lastClose).toFixed(6)),
      emaSlow: Number((emaSlowArr[emaSlowArr.length - 1] ?? lastClose).toFixed(6)),
      rsiPeriod,
      closedCount: closed.length,
      updatedAt: Date.now(),
    };

    this.indicatorsByPair.set(instId, snapshot);

    if (
      closed.length >= 50 &&
      this.lastSignalByPair.get(instId)?.reason?.includes('Historial insuficiente')
    ) {
      this.lastSignalByPair.delete(instId);
    }

    return snapshot;
  }

  public invalidateCandleCache(instId?: string): void {
    if (instId) {
      this.candlesByPair.delete(instId);
      this.execTimeframeByPair.delete(instId);
      this.execLastFetchTsByPair.delete(instId);
      this.htfCandlesByPair.delete(instId);
      this.htfTimeframeByPair.delete(instId);
      this.htfLastFetchTsByPair.delete(instId);
      this.lastSignalByPair.delete(instId);
      this.indicatorsByPair.delete(instId);
      okxRest.invalidateCandleCache(instId);
      return;
    }
    this.candlesByPair.clear();
    this.execTimeframeByPair.clear();
    this.execLastFetchTsByPair.clear();
    this.htfCandlesByPair.clear();
    this.htfTimeframeByPair.clear();
    this.htfLastFetchTsByPair.clear();
    this.lastSignalByPair.clear();
    this.indicatorsByPair.clear();
    okxRest.invalidateCandleCache();
  }

  /**
   * Executes at the start of each cron tick BEFORE evaluating pairs.
   * For any pair in the watchlist with < 50 closed candles in the active executionTimeframe
   * (checking RAM and Upstash `velas_cache:{instId}:{timeframe}`), fetches 100 candles from OKX,
   * caches them in Upstash, and recalculates EMA20, EMA50, and RSI.
   * Capped at `maxCalls` (default 3) OKX requests per tick to protect API limits.
   */
  public async backfillWatchlistCandles(params: {
    watchlist: string[];
    executionTimeframe: string;
    config?: StrategyConfig;
    maxCalls?: number;
    onLog?: (message: string) => Promise<void> | void;
  }): Promise<{ backfilledPairs: string[]; deferredPairs: string[]; callsMade: number }> {
    const maxCalls = Math.max(1, params.maxCalls ?? 3);
    const backfilledPairs: string[] = [];
    const deferredPairs: string[] = [];
    let callsMade = 0;

    for (const instId of params.watchlist) {
      const hasMatchingTf = this.execTimeframeByPair.get(instId) === params.executionTimeframe;
      const memCandles = hasMatchingTf ? this.candlesByPair.get(instId) || [] : [];
      let closedCount = memCandles.filter((c) => c.confirm).length;

      if (closedCount >= 50) {
        const existingInd = this.indicatorsByPair.get(instId);
        if (!existingInd || existingInd.timeframe !== params.executionTimeframe) {
          this.recalculateIndicators(instId, params.config, params.executionTimeframe);
        }
        continue;
      }

      // Check Upstash velas_cache:{instId}:{timeframe} before making an OKX call
      const upstashCached = await upstash.getCachedCandles(instId, params.executionTimeframe);
      if (upstashCached && upstashCached.length > 0) {
        const upstashClosedCount = upstashCached.filter((c) => c.confirm).length;
        if (upstashClosedCount >= 50) {
          this.candlesByPair.set(instId, upstashCached);
          this.execTimeframeByPair.set(instId, params.executionTimeframe);
          this.execLastFetchTsByPair.set(instId, Date.now());
          this.recalculateIndicators(instId, params.config, params.executionTimeframe);
          continue;
        }
        if (upstashClosedCount > closedCount) {
          closedCount = upstashClosedCount;
          this.candlesByPair.set(instId, upstashCached);
          this.execTimeframeByPair.set(instId, params.executionTimeframe);
        }
      }

      if (callsMade >= maxCalls) {
        deferredPairs.push(instId);
        continue;
      }

      callsMade += 1;
      await params.onLog?.(
        `📥 Cargando 100 velas históricas para ${instId} en ${params.executionTimeframe} (tenía solo ${closedCount})`
      );

      const fetched = await okxRest.getCandles(
        instId,
        params.executionTimeframe,
        100,
        false,
        true
      );
      if (fetched.length > 0) {
        this.candlesByPair.set(instId, fetched);
        this.execTimeframeByPair.set(instId, params.executionTimeframe);
        this.execLastFetchTsByPair.set(instId, Date.now());
        await upstash.cacheCandles(instId, params.executionTimeframe, fetched);
        this.recalculateIndicators(instId, params.config, params.executionTimeframe);
        backfilledPairs.push(instId);
      }
    }

    return { backfilledPairs, deferredPairs, callsMade };
  }

  public async getTrendCandles(
    instId: string,
    trendTf = '4H',
    limit = 200
  ): Promise<Candle[]> {
    const cached = this.htfCandlesByPair.get(instId);
    const cachedTf = this.htfTimeframeByPair.get(instId);
    const lastFetch = this.htfLastFetchTsByPair.get(instId) || 0;
    const refreshMs = getRefreshIntervalForTf(trendTf); // 1 hour for 4H/1D

    if (
      cached &&
      cachedTf === trendTf &&
      cached.length >= Math.min(limit, 50) &&
      Date.now() - lastFetch < refreshMs
    ) {
      return cached.slice(-limit);
    }

    let fetched = await okxRest.getCandles(instId, trendTf, limit, false);
    if (fetched.length === 0) {
      fetched = await okxRest.getCandles(instId, trendTf, limit, true);
    }
    if (fetched.length > 0) {
      this.htfCandlesByPair.set(instId, fetched);
      this.htfTimeframeByPair.set(instId, trendTf);
      this.htfLastFetchTsByPair.set(instId, Date.now());
      return fetched.slice(-limit);
    }

    return cached ? cached.slice(-limit) : [];
  }

  public async ensurePairInitialized(
    instId: string,
    executionTf: string,
    confirmationTf: string,
    options?: {
      skipExecOkxFetchIfInsufficient?: boolean;
      config?: StrategyConfig;
    }
  ): Promise<Candle[]> {
    const prevExecTf = this.execTimeframeByPair.get(instId);
    if (prevExecTf && prevExecTf !== executionTf) {
      this.candlesByPair.delete(instId);
      this.execLastFetchTsByPair.delete(instId);
      this.indicatorsByPair.delete(instId);
    }
    let execCandles = this.candlesByPair.get(instId);
    let closedExecCount = execCandles ? execCandles.filter((c) => c.confirm).length : 0;

    // Hydrate from Upstash velas_cache:{instId}:{executionTf} when RAM has < 50 closed candles
    if (!execCandles || closedExecCount < 50 || prevExecTf !== executionTf) {
      const cachedExec = await upstash.getCachedCandles(instId, executionTf);
      if (cachedExec && cachedExec.length > 0) {
        const cachedClosedCount = cachedExec.filter((c) => c.confirm).length;
        if (cachedClosedCount > closedExecCount) {
          execCandles = cachedExec;
          closedExecCount = cachedClosedCount;
          this.candlesByPair.set(instId, execCandles);
          this.execTimeframeByPair.set(instId, executionTf);
          this.execLastFetchTsByPair.set(instId, Date.now());
          this.recalculateIndicators(instId, options?.config, executionTf);
        }
      }
    }

    const lastExecFetch = this.execLastFetchTsByPair.get(instId) || 0;
    const execRefreshMs = getRefreshIntervalForTf(executionTf); // 2 min for 15m, 1h for 4H/1D
    const needsHistory = closedExecCount < 50;
    const execStale =
      !execCandles ||
      needsHistory ||
      prevExecTf !== executionTf ||
      Date.now() - lastExecFetch >= execRefreshMs;

    if (execStale) {
      if (needsHistory && options?.skipExecOkxFetchIfInsufficient) {
        execCandles = execCandles || [];
      } else {
        const fetchedExec = await okxRest.getCandles(instId, executionTf, 100, false, needsHistory);
        if (fetchedExec.length > 0) {
          execCandles = fetchedExec;
          this.candlesByPair.set(instId, execCandles);
          this.execTimeframeByPair.set(instId, executionTf);
          this.execLastFetchTsByPair.set(instId, Date.now());
          await upstash.cacheCandles(instId, executionTf, execCandles);
          this.recalculateIndicators(instId, options?.config, executionTf);
        } else {
          execCandles = execCandles || [];
        }
      }
    }

    let htfCandles = this.htfCandlesByPair.get(instId);
    const prevHtfTf = this.htfTimeframeByPair.get(instId);
    if (!htfCandles || htfCandles.length < 55 || prevHtfTf !== confirmationTf) {
      const cachedHtf = await upstash.getCachedCandles(instId, confirmationTf);
      if (cachedHtf && cachedHtf.length >= 55) {
        htfCandles = cachedHtf;
        this.htfCandlesByPair.set(instId, htfCandles);
        this.htfTimeframeByPair.set(instId, confirmationTf);
        this.htfLastFetchTsByPair.set(instId, Date.now());
      }
    }

    const lastHtfFetch = this.htfLastFetchTsByPair.get(instId) || 0;
    const htfRefreshMs = getRefreshIntervalForTf(confirmationTf); // 1 hour for 4H/1D
    const htfStale =
      !htfCandles ||
      htfCandles.length < 55 ||
      prevHtfTf !== confirmationTf ||
      Date.now() - lastHtfFetch >= htfRefreshMs;

    if (htfStale && !options?.skipExecOkxFetchIfInsufficient) {
      const fetchedHtf = await okxRest.getCandles(instId, confirmationTf, 200, false);
      if (fetchedHtf.length > 0) {
        htfCandles = fetchedHtf;
        this.htfCandlesByPair.set(instId, htfCandles);
        this.htfTimeframeByPair.set(instId, confirmationTf);
        this.htfLastFetchTsByPair.set(instId, Date.now());
        await upstash.cacheCandles(instId, confirmationTf, htfCandles);
      }
    }

    return execCandles || [];
  }

  public ingestCandle(instId: string, candle: Candle): { isNewClosedCandle: boolean; latestCandles: Candle[] } {
    const list = this.candlesByPair.get(instId) || [];
    const existingIdx = list.findIndex((c) => c.ts === candle.ts);
    let isNewClosedCandle = false;

    if (existingIdx >= 0) {
      const prevWasConfirmed = list[existingIdx].confirm;
      list[existingIdx] = candle;
      if (!prevWasConfirmed && candle.confirm) {
        isNewClosedCandle = true;
      }
    } else {
      // When a new candle timestamp arrives, mark the previous candle as confirmed closed
      if (list.length > 0 && !list[list.length - 1].confirm) {
        list[list.length - 1].confirm = true;
        isNewClosedCandle = true;
      }
      list.push(candle);
      if (candle.confirm) {
        isNewClosedCandle = true;
      }
    }

    const trimmed = list.sort((a, b) => a.ts - b.ts).slice(-250);
    this.candlesByPair.set(instId, trimmed);
    if (isNewClosedCandle) {
      this.recalculateIndicators(instId);
    }
    return { isNewClosedCandle, latestCandles: trimmed };
  }

  public async evaluatePair(params: {
    instId: string;
    config: StrategyConfig;
    openPositionForPair?: Position | null;
    balanceUsdt: number;
    skipOkxBackfill?: boolean;
  }): Promise<StrategySignalOutput> {
    const { instId, config, openPositionForPair, balanceUsdt, skipOkxBackfill } = params;
    const executionTf = config.executionTimeframe || '5m';
    const confirmationTf = config.confirmationTimeframe || '1H';

    const executionCandles = await this.ensurePairInitialized(
      instId,
      executionTf,
      confirmationTf,
      {
        skipExecOkxFetchIfInsufficient: skipOkxBackfill,
        config,
      }
    );
    const confirmationCandles = this.htfCandlesByPair.get(instId) || [];
    const [fundingInfo, instrument, swapTickers] = await Promise.all([
      okxRest.getFundingRate(instId),
      okxRest.getInstrumentInfo(instId),
      okxRest.getSwapTickers24h(),
    ]);
    const ticker24h = swapTickers.find((t) => t.instId === instId);
    const lastTradeTimestampMs = this.lastTradeTsByPair.get(instId) || 0;

    const output = evaluateStrategyOnClosedCandle({
      instId,
      executionCandles,
      confirmationCandles,
      fundingRate: fundingInfo.fundingRate,
      config,
      openPositionForPair,
      lastTradeTimestampMs,
      currentTimeMs: Date.now(),
      balanceUsdt,
      instrument,
      volume24hUsdt: ticker24h?.volUsdt24h,
    });

    this.lastSignalByPair.set(instId, output);
    return output;
  }

  public recordTradeExecuted(instId: string): void {
    this.lastTradeTsByPair.set(instId, Date.now());
  }

  public getActiveRegime(instId: string): MarketRegime {
    const candles = this.candlesByPair.get(instId) || [];
    return detectMarketRegime(candles).regime;
  }

  public async getChartPayload(instId: string, config: StrategyConfig): Promise<{
    instId: string;
    timeframe: string;
    regime: MarketRegime;
    candles: Array<{
      ts: number;
      o: number;
      h: number;
      l: number;
      c: number;
      vol: number;
      emaFast: number;
      emaSlow: number;
      rsi: number;
    }>;
    lastSignal: StrategySignalOutput | null;
  }> {
    const executionTf = config.executionTimeframe || '5m';
    const confirmationTf = config.confirmationTimeframe || '1H';
    const candles = await this.ensurePairInitialized(
      instId,
      executionTf,
      confirmationTf,
      { config }
    );
    const closes = candles.map((c) => c.c);
    const emaFast = calculateEMA(closes, config.emaFast);
    const emaSlow = calculateEMA(closes, config.emaSlow);
    const rsi = calculateRSI(closes, config.rsiPeriod);
    const regime = detectMarketRegime(candles).regime;

    const enriched = candles.map((c, idx) => ({
      ts: c.ts,
      o: c.o,
      h: c.h,
      l: c.l,
      c: c.c,
      vol: c.vol,
      emaFast: Number((emaFast[idx] || c.c).toFixed(4)),
      emaSlow: Number((emaSlow[idx] || c.c).toFixed(4)),
      rsi: Number((rsi[idx] || 50).toFixed(2)),
    }));

    return {
      instId,
      timeframe: executionTf,
      regime,
      candles: enriched,
      lastSignal: this.lastSignalByPair.get(instId) || null,
    };
  }
}

export const strategyEngine = new StrategyEngine();
