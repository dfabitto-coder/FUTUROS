import {
  Candle,
  MarketRegime,
  Position,
  StrategyConfig,
} from '../types/index.js';
import {
  evaluateStrategyOnClosedCandle,
  StrategySignalOutput,
} from '../strategy/emaRsiStrategy.js';
import { detectMarketRegime } from '../strategy/regimeDetector.js';
import { calculateEMA, calculateRSI } from '../strategy/indicators.js';
import { okxRest } from '../services/okxRest.js';
import { upstash } from '../services/upstashClient.js';

/**
 * StrategyEngine maintains rolling candle series for each watched instrument,
 * computes real-time indicator overlays (EMA20, EMA50, RSI14) for the UI chart,
 * and evaluates signals strictly on closed candles.
 */
export class StrategyEngine {
  private candlesByPair: Map<string, Candle[]> = new Map();
  private htfCandlesByPair: Map<string, Candle[]> = new Map();
  private htfLastFetchTsByPair: Map<string, number> = new Map();
  private lastTradeTsByPair: Map<string, number> = new Map();
  private lastSignalByPair: Map<string, StrategySignalOutput> = new Map();

  public getCandlesMap(): Map<string, Candle[]> {
    return this.candlesByPair;
  }

  public async ensurePairInitialized(
    instId: string,
    executionTf: string,
    confirmationTf: string
  ): Promise<Candle[]> {
    let execCandles = this.candlesByPair.get(instId);
    if (!execCandles || execCandles.length < 60) {
      const fetchedExec = await okxRest.getCandles(instId, executionTf, 140, false);
      if (fetchedExec.length > 0) {
        execCandles = fetchedExec;
        this.candlesByPair.set(instId, execCandles);
        await upstash.cacheCandles(instId, executionTf, execCandles);
      } else {
        execCandles = execCandles || [];
      }
    }

    let htfCandles = this.htfCandlesByPair.get(instId);
    const lastHtfFetch = this.htfLastFetchTsByPair.get(instId) || 0;
    const htfStale = Date.now() - lastHtfFetch >= 5 * 60 * 1000; // Refresh 1H candles every 5 minutes

    if (!htfCandles || htfCandles.length < 55 || htfStale) {
      const fetchedHtf = await okxRest.getCandles(instId, confirmationTf, 80, false);
      if (fetchedHtf.length > 0) {
        htfCandles = fetchedHtf;
        this.htfCandlesByPair.set(instId, htfCandles);
        this.htfLastFetchTsByPair.set(instId, Date.now());
        await upstash.cacheCandles(instId, confirmationTf, htfCandles);
      }
    }

    return execCandles;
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

    const executionCandles = await this.ensurePairInitialized(
      instId,
      config.executionTimeframe,
      config.confirmationTimeframe
    );
    const confirmationCandles = this.htfCandlesByPair.get(instId) || [];
    const fundingInfo = await okxRest.getFundingRate(instId);
    const instrument = await okxRest.getInstrumentInfo(instId);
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
    const candles = await this.ensurePairInitialized(
      instId,
      config.executionTimeframe,
      config.confirmationTimeframe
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
      timeframe: config.executionTimeframe,
      regime,
      candles: enriched,
      lastSignal: this.lastSignalByPair.get(instId) || null,
    };
  }
}

export const strategyEngine = new StrategyEngine();
