import crypto from 'crypto';
import {
  MarginMode,
  MarketRegime,
  OrderRecord,
  RiskProfile,
  TradeEntryContext,
  TradingMode,
} from '../types/index.js';
import { okxRest } from '../services/okxRest.js';
import { upstash } from '../services/upstashClient.js';

/**
 * OrderExecutor handles deterministic clOrdId generation, idempotent retries,
 * and consecutive error tracking for Kill Switch #4.
 */
export class OrderExecutor {
  private consecutiveErrors = 0;
  private orderTimestamps: number[] = [];

  /**
   * Generates a deterministic alphanumeric clOrdId per closed candle (<= 32 chars required by OKX v5)
   */
  public generateClOrdId(instId: string, side: 'long' | 'short', candleTs: number): string {
    const cleanPair = instId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
    const sideChar = side === 'long' ? 'L' : 'S';
    const hash = crypto
      .createHash('md5')
      .update(`${instId}-${side}-${candleTs}`)
      .digest('hex')
      .slice(0, 10)
      .toUpperCase();
    return `BOT${cleanPair}${sideChar}${hash}`.slice(0, 32);
  }

  public hydrateRiskCounters(params: {
    consecutiveErrors?: number;
    orderTimestamps?: number[];
  }): void {
    if (typeof params.consecutiveErrors === 'number' && !Number.isNaN(params.consecutiveErrors)) {
      this.consecutiveErrors = Math.max(0, params.consecutiveErrors);
    }
    if (Array.isArray(params.orderTimestamps)) {
      const oneHourAgo = Date.now() - 3600 * 1000;
      this.orderTimestamps = params.orderTimestamps
        .map(Number)
        .filter((ts) => !Number.isNaN(ts) && ts >= oneHourAgo);
    }
  }

  public getOrderTimestamps(): number[] {
    const oneHourAgo = Date.now() - 3600 * 1000;
    this.orderTimestamps = this.orderTimestamps.filter((ts) => ts >= oneHourAgo);
    return [...this.orderTimestamps];
  }

  public async executeEntryOrder(params: {
    userId: string;
    mode: TradingMode;
    instId: string;
    side: 'long' | 'short';
    tdMode?: MarginMode;
    sz: number;
    entryPx: number;
    stopLossPx: number;
    takeProfitPx: number;
    strategyId: string;
    reason: string;
    candleTs: number;
    marketRegime?: MarketRegime;
    riskProfile?: RiskProfile;
    timeframe?: string;
    entryContext?: TradeEntryContext;
  }): Promise<{
    ok: boolean;
    order?: OrderRecord;
    error?: string;
    alreadyProcessedOnCandle?: boolean;
    skippedInstrumentUnavailable?: boolean;
  }> {
    const clOrdId = this.generateClOrdId(params.instId, params.side, params.candleTs);
    const orderSide: 'buy' | 'sell' = params.side === 'long' ? 'buy' : 'sell';

    // Attempt 1
    let res = await okxRest.placeOrder({
      userId: params.userId,
      mode: params.mode,
      instId: params.instId,
      side: orderSide,
      posSide: params.side,
      tdMode: params.tdMode,
      sz: params.sz,
      entryPx: params.entryPx,
      stopLossPx: params.stopLossPx,
      takeProfitPx: params.takeProfitPx,
      clOrdId,
      strategyId: params.strategyId,
      reason: params.reason,
    });

    // Only retry if it was a transient network failure (not duplicate-on-candle, unavailable instrument, or deterministic OKX rejection)
    const isDeterministicRejection =
      res.alreadyProcessedOnCandle ||
      res.skippedInstrumentUnavailable ||
      (res.error &&
        (res.error.startsWith('Error 5') ||
          res.error.includes('credenciales') ||
          res.error.includes('Simple')));

    if (!res.ok && !isDeterministicRejection) {
      const existsCheck = await okxRest.checkOrderExistsByClOrdId(
        params.userId,
        params.mode,
        params.instId,
        clOrdId
      );
      if (existsCheck.exists && existsCheck.order) {
        res = {
          ok: true,
          order: {
            ...existsCheck.order,
            side: orderSide,
            posSide: params.side,
            sz: existsCheck.order.sz > 0 ? existsCheck.order.sz : params.sz,
            px: existsCheck.order.px > 0 ? existsCheck.order.px : params.entryPx,
            stopLossPx: existsCheck.order.stopLossPx,
            takeProfitPx: existsCheck.order.takeProfitPx,
            strategyId: params.strategyId,
            reason: params.reason,
          },
        };
      } else if (!existsCheck.exists) {
        res = await okxRest.placeOrder({
          userId: params.userId,
          mode: params.mode,
          instId: params.instId,
          side: orderSide,
          posSide: params.side,
          tdMode: params.tdMode,
          sz: params.sz,
          entryPx: params.entryPx,
          stopLossPx: params.stopLossPx,
          takeProfitPx: params.takeProfitPx,
          clOrdId,
          strategyId: params.strategyId,
          reason: params.reason,
        });
      }
    }

    if (res.ok && res.order && res.order.state === 'filled') {
      this.consecutiveErrors = 0;
      this.recordOrderTimestamp();
      const enrichedOrder: OrderRecord = {
        ...res.order,
        marketRegime: params.marketRegime ?? res.order.marketRegime,
        riskProfile: params.riskProfile ?? res.order.riskProfile,
        timeframe: params.timeframe ?? res.order.timeframe,
        entryContext: params.entryContext ?? res.order.entryContext,
      };
      await upstash.pushOrder(enrichedOrder);
      return { ok: true, order: enrichedOrder };
    }

    if (res.alreadyProcessedOnCandle) {
      return {
        ok: false,
        alreadyProcessedOnCandle: true,
        error: res.error || 'Señal ya ejecutada previamente en esta vela.',
      };
    }

    if (res.skippedInstrumentUnavailable) {
      return {
        ok: false,
        skippedInstrumentUnavailable: true,
        error: res.error || `Instrumento ${params.instId} no disponible en OKX ${params.mode.toUpperCase()}.`,
      };
    }

    this.consecutiveErrors += 1;
    return { ok: false, error: res.error || 'Fallo al ejecutar orden en OKX' };
  }

  private recordOrderTimestamp(): void {
    const now = Date.now();
    this.orderTimestamps.push(now);
    const oneHourAgo = now - 3600 * 1000;
    this.orderTimestamps = this.orderTimestamps.filter((ts) => ts >= oneHourAgo);
  }

  public getOrdersLastHourCount(): number {
    const oneHourAgo = Date.now() - 3600 * 1000;
    this.orderTimestamps = this.orderTimestamps.filter((ts) => ts >= oneHourAgo);
    return this.orderTimestamps.length;
  }

  public getConsecutiveErrors(): number {
    return this.consecutiveErrors;
  }

  public resetConsecutiveErrors(): void {
    this.consecutiveErrors = 0;
  }
}

export const orderExecutor = new OrderExecutor();
