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

  public getCandlesMap(): Map<string, Candle[]> {
    return this.candlesByPair;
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
      return;
    }
    this.candlesByPair.clear();
    this.execTimeframeByPair.clear();
    this.execLastFetchTsByPair.clear();
    this.htfCandlesByPair.clear();
    this.htfTimeframeByPair.clear();
    this.htfLastFetchTsByPair.clear();
    this.lastSignalByPair.clear();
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
    confirmationTf: string
  ): Promise<Candle[]> {
    const prevExecTf = this.execTimeframeByPair.get(instId);
    if (prevExecTf && prevExecTf !== executionTf) {
      this.candlesByPair.delete(instId);
      this.execLastFetchTsByPair.delete(instId);
    }
    let execCandles = this.candlesByPair.get(instId);
    const lastExecFetch = this.execLastFetchTsByPair.get(instId) || 0;
    const execRefreshMs = getRefreshIntervalForTf(executionTf); // 2 min for 15m, 1h for 4H/1D
    const execStale =
      !execCandles ||
      execCandles.length < 60 ||
      prevExecTf !== executionTf ||
      Date.now() - lastExecFetch >= execRefreshMs;

    if (execStale) {
      const fetchedExec = await okxRest.getCandles(instId, executionTf, 140, false);
      if (fetchedExec.length > 0) {
        execCandles = fetchedExec;
        this.candlesByPair.set(instId, execCandles);
        this.execTimeframeByPair.set(instId, executionTf);
        this.execLastFetchTsByPair.set(instId, Date.now());
        await upstash.cacheCandles(instId, executionTf, execCandles);
      } else {
        execCandles = execCandles || [];
      }
    }

    let htfCandles = this.htfCandlesByPair.get(instId);
    const prevHtfTf = this.htfTimeframeByPair.get(instId);
    const lastHtfFetch = this.htfLastFetchTsByPair.get(instId) || 0;
    const htfRefreshMs = getRefreshIntervalForTf(confirmationTf); // 1 hour for 4H/1D
    const htfStale =
      !htfCandles ||
      htfCandles.length < 55 ||
      prevHtfTf !== confirmationTf ||
      Date.now() - lastHtfFetch >= htfRefreshMs;

    if (htfStale) {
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
    return { isNewClosedCandle, latestCandles: trimmed };
  }

  public async evaluatePair(params: {
    instId: string;
    config: StrategyConfig;
    openPositionForPair?: Position | null;
    balanceUsdt: number;
  }): Promise<StrategySignalOutput> {
    const { instId, config, openPositionForPair, balanceUsdt } = params;
    const executionTf = config.executionTimeframe || '5m';
    const confirmationTf = config.confirmationTimeframe || '1H';

    const executionCandles = await this.ensurePairInitialized(
      instId,
      executionTf,
      confirmationTf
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
      confirmationTf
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
