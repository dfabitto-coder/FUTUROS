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
    this.connected = true;
    this.disconnectedSinceTs = null;
    this.lastMessageTs = Date.now();
  }

  public markHeartbeat(): void {
    this.connected = true;
    this.disconnectedSinceTs = null;
    this.lastMessageTs = Date.now();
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
          this.markHeartbeat();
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
    return latestMap;
  }

  public updateSubscriptions(mode: TradingMode, watchlist: string[], timeframe: string): void {
    this.mode = mode;
    this.watchlist = watchlist;
    this.timeframe = timeframe;
    this.markHeartbeat();
  }

  public isConnected(): boolean {
    if (this.simulatedDisconnectMode) return false;
    // In Serverless / Cron mode (1 to 5 minute intervals), consider stream healthy if updated within 10 minutes
    return this.connected || Date.now() - this.lastMessageTs < 10 * 60 * 1000;
  }

  public getLastMessageTs(): number {
    return this.lastMessageTs;
  }

  public getDisconnectedSeconds(): number {
    if (this.isConnected()) return 0;
    const since = this.disconnectedSinceTs || this.lastMessageTs;
    return Math.floor((Date.now() - since) / 1000);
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
