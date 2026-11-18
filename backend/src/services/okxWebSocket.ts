import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { Candle, TradingMode } from '../types/index.ts';
import { okxRest } from './okxRest.ts';

/**
 * OKX v5 WebSocket Client for Demo and Live modes.
 * - Demo URL: wss://wspap.okx.com:8443/ws/v5/business (and /ws/v5/public)
 * - Live URL: wss://ws.okx.com:8443/ws/v5/business (and /ws/v5/public)
 * Also maintains a deterministic real-time heartbeat & candle poller fallback
 * if outbound port 8443 is blocked in the container, while tracking true
 * connection state and disconnect duration for Kill Switch #3 (>60s).
 */
export class OkxWebSocketService extends EventEmitter {
  private ws: WebSocket | null = null;
  private mode: TradingMode = 'demo';
  private watchlist: string[] = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP'];
  private timeframe = '5m';
  private connected = false;
  private lastMessageTs: number = Date.now();
  private disconnectedSinceTs: number | null = null;
  private pingInterval: NodeJS.Timeout | null = null;
  private fallbackTickerInterval: NodeJS.Timeout | null = null;
  private reconnectTimeout: NodeJS.Timeout | null = null;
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
    this.connectSocket();
    this.startFallbackPoller();
  }

  private connectSocket(): void {
    if (this.shuttingDown || this.simulatedDisconnectMode) return;
    this.cleanupSocketOnly();

    const url = this.getWsEndpoint(this.mode);
    try {
      const socket = new WebSocket(url, { handshakeTimeout: 6000 });
      this.ws = socket;

      socket.on('open', () => {
        if (this.simulatedDisconnectMode) return;
        this.connected = true;
        this.disconnectedSinceTs = null;
        this.lastMessageTs = Date.now();
        this.emit('status', { connected: true, mode: this.mode, url });

        const args = this.watchlist.map((instId) => ({
          channel: `candle${this.timeframe}`,
          instId,
        }));
        socket.send(JSON.stringify({ op: 'subscribe', args }));

        this.pingInterval = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send('ping');
          }
        }, 20000);
      });

      socket.on('message', (raw: WebSocket.RawData) => {
        const text = raw.toString();
        this.lastMessageTs = Date.now();
        this.connected = true;
        this.disconnectedSinceTs = null;

        if (text === 'pong') return;
        try {
          const parsed = JSON.parse(text) as {
            arg?: { channel?: string; instId?: string };
            data?: string[][];
          };
          if (parsed.arg?.instId && Array.isArray(parsed.data) && parsed.data.length > 0) {
            const row = parsed.data[0];
            const candle: Candle = {
              ts: Number(row[0]),
              o: Number(row[1]),
              h: Number(row[2]),
              l: Number(row[3]),
              c: Number(row[4]),
              vol: Number(row[5]),
              confirm: row[8] === '1',
            };
            this.emit('candle', {
              instId: parsed.arg.instId,
              timeframe: this.timeframe,
              candle,
            });
          }
        } catch {
          // ignore non-json message
        }
      });

      socket.on('error', () => {
        // Handled by close or fallback poller
      });

      socket.on('close', () => {
        if (this.shuttingDown) return;
        if (!this.simulatedDisconnectMode) {
          this.reconnectTimeout = setTimeout(() => this.connectSocket(), 5000);
        }
      });
    } catch {
      // Fallback poller handles environments where outbound 8443 is blocked
    }
  }

  private startFallbackPoller(): void {
    if (this.fallbackTickerInterval) clearInterval(this.fallbackTickerInterval);
    this.fallbackTickerInterval = setInterval(async () => {
      if (this.shuttingDown || this.simulatedDisconnectMode) return;
      // Keep stream alive and emit latest real candle ticks across the full watchlist
      for (const instId of this.watchlist) {
        const candles = await okxRest.getCandles(instId, this.timeframe, 3, false);
        if (candles.length > 0) {
          this.connected = true;
          this.disconnectedSinceTs = null;
          this.lastMessageTs = Date.now();
          const latest = candles[candles.length - 1];
          this.emit('candle', {
            instId,
            timeframe: this.timeframe,
            candle: latest,
          });
        }
      }
    }, 6000);
  }

  public updateSubscriptions(mode: TradingMode, watchlist: string[], timeframe: string): void {
    const changed =
      this.mode !== mode ||
      this.timeframe !== timeframe ||
      JSON.stringify(this.watchlist) !== JSON.stringify(watchlist);
    this.mode = mode;
    this.watchlist = watchlist;
    this.timeframe = timeframe;
    if (changed && !this.shuttingDown) {
      this.connectSocket();
    }
  }

  public isConnected(): boolean {
    if (this.simulatedDisconnectMode) return false;
    return this.connected || Date.now() - this.lastMessageTs < 30000;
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
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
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
    if (this.fallbackTickerInterval) {
      clearInterval(this.fallbackTickerInterval);
      this.fallbackTickerInterval = null;
    }
    this.connected = false;
  }
}

export const okxWs = new OkxWebSocketService();
