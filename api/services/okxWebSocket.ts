import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { Candle, TradingMode } from '../types/index.js';
import { okxRest } from './okxRest.js';

/**
 * OKX v5 Market Data Stream & Serverless On-Demand Candle Poller.
 * Eliminates continuous background setInterval loops so the backend is 100% compatible
 * with Vercel Serverless Functions and Render Free + external Cron Jobs (/api/cron/tick).
 */
export class OkxWebSocketService extends EventEmitter {
  private ws: WebSocket | null = null;
  private mode: TradingMode = 'demo';
  private watchlist: string[] = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP'];
  private timeframe = '5m';
  private connected = true;
  private lastMessageTs: number = Date.now();
  private disconnectedSinceTs: number | null = null;
  private failedCandleTicks = 0;
  private shuttingDown = false;
  private simulatedDisconnectMode = false;

  public getWsEndpoint(mode: TradingMode): string {
    return mode === 'demo'
      ? 'wss://wspap.okx.com:8443/ws/v5/business'
      : 'wss://ws.okx.com:8443/ws/v5/business';
  }

  public start(mode: TradingMode, watchlist: string[], timeframe = '5m'): void {
    this.shuttingDown = false;
    this.mode = mode;
    this.watchlist = watchlist.length > 0 ? watchlist : ['BTC-USDT-SWAP'];
    this.timeframe = timeframe;
  }

  public markHeartbeat(): void {
    this.connected = true;
    this.disconnectedSinceTs = null;
    this.failedCandleTicks = 0;
    this.lastMessageTs = Date.now();
  }

  public markPollFailure(): void {
    this.connected = false;
    this.failedCandleTicks += 1;
    if (!this.disconnectedSinceTs) {
      this.disconnectedSinceTs = this.lastMessageTs || Date.now();
    }
  }

  public hydrateConnectionState(params: {
    failedCandleTicks?: number;
    disconnectedSinceTs?: number | null;
    lastMessageTs?: number | null;
  }): void {
    if (typeof params.failedCandleTicks === 'number' && !Number.isNaN(params.failedCandleTicks)) {
      this.failedCandleTicks = Math.max(0, params.failedCandleTicks);
    }
    if (params.disconnectedSinceTs !== undefined) {
      this.disconnectedSinceTs = params.disconnectedSinceTs;
    }
    if (params.lastMessageTs && !Number.isNaN(params.lastMessageTs)) {
      this.lastMessageTs = params.lastMessageTs;
    }
    this.connected = this.failedCandleTicks === 0 && !this.disconnectedSinceTs;
  }

  public getConnectionState(): {
    failedCandleTicks: number;
    disconnectedSinceTs: number | null;
    lastMessageTs: number;
  } {
    return {
      failedCandleTicks: this.failedCandleTicks,
      disconnectedSinceTs: this.disconnectedSinceTs,
      lastMessageTs: this.lastMessageTs,
    };
  }

  /**
   * Fetches the latest candles on-demand via REST when invoked by /api/cron/tick
   * or user snapshot/evaluation requests, emitting 'candle' events without any setInterval loop.
   */
  public async pollLatestCandlesOnce(
    watchlistOverride?: string[],
    timeframeOverride?: string
  ): Promise<Map<string, Candle>> {
    const pairs = watchlistOverride && watchlistOverride.length > 0 ? watchlistOverride : this.watchlist;
    const tf = timeframeOverride || this.timeframe;
    const latestMap = new Map<string, Candle>();

    for (const instId of pairs) {
      try {
        const candles = await okxRest.getCandles(instId, tf, 5, false);
        if (candles.length > 0) {
          // Prefer the most recent closed candle (or latest candle if none marked closed)
          const closedCandles = candles.filter((c) => c.confirm);
          const targetCandle =
            closedCandles.length > 0
              ? closedCandles[closedCandles.length - 1]
              : candles[candles.length - 1];
          latestMap.set(instId, targetCandle);
        }
      } catch {
        // Ignore single pair transient fetch error
      }
    }

    if (latestMap.size > 0) {
      this.markHeartbeat();
    } else if (pairs.length > 0) {
      this.markPollFailure();
    }

    return latestMap;
  }

  public updateSubscriptions(mode: TradingMode, watchlist: string[], timeframe: string): void {
    this.mode = mode;
    this.watchlist = watchlist;
    this.timeframe = timeframe;
  }

  public isConnected(): boolean {
    if (this.simulatedDisconnectMode) return false;
    if (this.failedCandleTicks > 0 || this.disconnectedSinceTs !== null) return false;
    return this.connected;
  }

  public getLastMessageTs(): number {
    return this.lastMessageTs;
  }

  public getDisconnectedSeconds(): number {
    if (this.isConnected()) return 0;
    const since = this.disconnectedSinceTs || this.lastMessageTs;
    const elapsedSec = Math.max(0, Math.floor((Date.now() - since) / 1000));
    // Each consecutive failed candle poll tick represents at least 35s of stream outage
    return Math.max(elapsedSec, this.failedCandleTicks * 35);
  }

  private cleanupSocketOnly(): void {
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  public stop(): void {
    this.shuttingDown = true;
    this.cleanupSocketOnly();
    this.connected = false;
  }
}

export const okxWs = new OkxWebSocketService();
