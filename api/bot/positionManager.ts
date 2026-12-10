import {
  OrderRecord,
  Position,
  StrategyConfig,
  TradeEntryContext,
  TradingMode,
} from '../types/index.js';
import { getContractValue, getSectorForInstrument } from '../config/strategy.config.js';
import { okxRest } from '../services/okxRest.js';
import { upstash } from '../services/upstashClient.js';

export interface PositionCloseEvent {
  position: Position;
  exitPx: number;
  pnlUsdt: number;
  pnlPercent: number;
  reason: string;
  orderRecord: OrderRecord;
}

/**
 * PositionManager maintains active positions, computes live unrealized P&L (multiplying by ctVal),
 * updates Break-Even (moves SL to entry price) and Trailing Stop both locally and on OKX,
 * and handles individual manual close as well as the Panic Close All action.
 */
export class PositionManager {
  private positions: Map<string, Position> = new Map();

  public setInitialPositions(list: Position[]): void {
    this.positions.clear();
    for (const p of list) {
      this.positions.set(p.posId, p);
    }
  }

  public getOpenPositions(): Position[] {
    return Array.from(this.positions.values());
  }

  public getPositionByInstId(instId: string): Position | undefined {
    return Array.from(this.positions.values()).find((p) => p.instId === instId);
  }

  public addPosition(params: {
    ordId: string;
    clOrdId: string;
    instId: string;
    side: 'long' | 'short';
    sz: number;
    entryPx: number;
    stopLossPx: number;
    takeProfitPx: number;
    mode: TradingMode;
    strategyId: string;
    orphan?: boolean;
    entryContext?: TradeEntryContext;
  }): Position {
    const pos: Position = {
      posId: `POS-${params.ordId}`,
      instId: params.instId,
      side: params.side,
      sz: params.sz,
      avgPx: params.entryPx,
      markPx: params.entryPx,
      upl: 0,
      uplRatio: 0,
      stopLossPx: params.stopLossPx,
      takeProfitPx: params.takeProfitPx,
      initialStopLossPx: params.stopLossPx,
      breakEvenActivated: false,
      trailingActivated: false,
      highestPx: params.entryPx,
      lowestPx: params.entryPx,
      openedAt: Date.now(),
      mode: params.mode,
      sector: getSectorForInstrument(params.instId),
      strategyId: params.strategyId,
      clOrdId: params.clOrdId,
      orphan: params.orphan,
      entryContext: params.entryContext,
    };
    this.positions.set(pos.posId, pos);
    return pos;
  }

  /**
   * Evaluates price tick against open positions for:
   * 1. Break-Even activation (moves SL to entry price when gain >= breakEvenTriggerPercent and amends SL on OKX)
   * 2. Trailing Stop adjustment (moves SL in favor of price by trailingStopPercent and amends SL on OKX)
   * 3. Stop-Loss / Take-Profit execution
   */
  public async evaluatePriceTick(params: {
    userId: string;
    instId: string;
    markPx: number;
    config: StrategyConfig;
  }): Promise<{
    closedEvents: PositionCloseEvent[];
    updatedStopLogs: string[];
  }> {
    const { userId, instId, markPx, config } = params;
    const closedEvents: PositionCloseEvent[] = [];
    const updatedStopLogs: string[] = [];

    for (const pos of Array.from(this.positions.values())) {
      if (pos.instId !== instId) continue;

      const instInfo = await okxRest.getInstrumentInfo(pos.instId);
      const ctVal = instInfo.ctVal > 0 ? instInfo.ctVal : getContractValue(pos.instId);
      const baseSz = pos.sz * ctVal;
      pos.markPx = markPx;
      let slChangedOnThisTick = false;

      if (pos.side === 'long') {
        pos.upl = Number(((markPx - pos.avgPx) * baseSz).toFixed(2));
        pos.uplRatio = Number((((markPx - pos.avgPx) / pos.avgPx) * 100).toFixed(2));
        pos.highestPx = Math.max(pos.highestPx, markPx);

        const maxGainPct = ((pos.highestPx - pos.avgPx) / pos.avgPx) * 100;

        // Break-Even
        if (
          config.breakEvenEnabled &&
          !pos.breakEvenActivated &&
          maxGainPct >= config.breakEvenTriggerPercent
        ) {
          pos.stopLossPx = pos.avgPx;
          pos.breakEvenActivated = true;
          slChangedOnThisTick = true;
          updatedStopLogs.push(
            `Break-Even activado en ${pos.instId} (LONG): Stop-Loss movido a precio de entrada (${pos.avgPx}).`
          );
        }

        // Trailing Stop
        if (config.trailingStopEnabled && maxGainPct >= config.trailingStopPercent) {
          const candidateSl = Number(
            (pos.highestPx * (1 - config.trailingStopPercent / 100)).toPrecision(6)
          );
          if (candidateSl > pos.stopLossPx) {
            pos.stopLossPx = candidateSl;
            pos.trailingActivated = true;
            slChangedOnThisTick = true;
            updatedStopLogs.push(
              `Trailing Stop actualizado en ${pos.instId} (LONG): nuevo SL=${pos.stopLossPx} (máx=${pos.highestPx}).`
            );
          }
        }

        if (slChangedOnThisTick) {
          void okxRest.amendPositionStopLossOnExchange({
            userId,
            mode: pos.mode,
            instId: pos.instId,
            posSide: pos.side,
            newStopLossPx: pos.stopLossPx,
          });
        }

        // Check SL / TP triggers
        if (markPx <= pos.stopLossPx) {
          const reason = pos.trailingActivated
            ? 'Trailing Stop ejecutado'
            : pos.breakEvenActivated
            ? 'Break-Even Stop ejecutado'
            : 'Stop-Loss alcanzado';
          const ev = await this.closePositionInternal(userId, pos.posId, pos.stopLossPx, reason);
          if (ev) closedEvents.push(ev);
        } else if (markPx >= pos.takeProfitPx) {
          const ev = await this.closePositionInternal(
            userId,
            pos.posId,
            pos.takeProfitPx,
            'Take-Profit alcanzado'
          );
          if (ev) closedEvents.push(ev);
        }
      } else {
        // SHORT
        pos.upl = Number(((pos.avgPx - markPx) * baseSz).toFixed(2));
        pos.uplRatio = Number((((pos.avgPx - markPx) / pos.avgPx) * 100).toFixed(2));
        pos.lowestPx = Math.min(pos.lowestPx, markPx);

        const maxGainPct = ((pos.avgPx - pos.lowestPx) / pos.avgPx) * 100;

        if (
          config.breakEvenEnabled &&
          !pos.breakEvenActivated &&
          maxGainPct >= config.breakEvenTriggerPercent
        ) {
          pos.stopLossPx = pos.avgPx;
          pos.breakEvenActivated = true;
          slChangedOnThisTick = true;
          updatedStopLogs.push(
            `Break-Even activado en ${pos.instId} (SHORT): Stop-Loss movido a precio de entrada (${pos.avgPx}).`
          );
        }

        if (config.trailingStopEnabled && maxGainPct >= config.trailingStopPercent) {
          const candidateSl = Number(
            (pos.lowestPx * (1 + config.trailingStopPercent / 100)).toPrecision(6)
          );
          if (candidateSl < pos.stopLossPx) {
            pos.stopLossPx = candidateSl;
            pos.trailingActivated = true;
            slChangedOnThisTick = true;
            updatedStopLogs.push(
              `Trailing Stop actualizado en ${pos.instId} (SHORT): nuevo SL=${pos.stopLossPx} (mín=${pos.lowestPx}).`
            );
          }
        }

        if (slChangedOnThisTick) {
          void okxRest.amendPositionStopLossOnExchange({
            userId,
            mode: pos.mode,
            instId: pos.instId,
            posSide: pos.side,
            newStopLossPx: pos.stopLossPx,
          });
        }

        if (markPx >= pos.stopLossPx) {
          const reason = pos.trailingActivated
            ? 'Trailing Stop ejecutado'
            : pos.breakEvenActivated
            ? 'Break-Even Stop ejecutado'
            : 'Stop-Loss alcanzado';
          const ev = await this.closePositionInternal(userId, pos.posId, pos.stopLossPx, reason);
          if (ev) closedEvents.push(ev);
        } else if (markPx <= pos.takeProfitPx) {
          const ev = await this.closePositionInternal(
            userId,
            pos.posId,
            pos.takeProfitPx,
            'Take-Profit alcanzado'
          );
          if (ev) closedEvents.push(ev);
        }
      }
    }

    return { closedEvents, updatedStopLogs };
  }

  public async closePositionInternal(
    userId: string,
    posId: string,
    exitPxOverride?: number,
    reason = 'Cierre de posición'
  ): Promise<PositionCloseEvent | null> {
    const pos = this.positions.get(posId);
    if (!pos) return null;

    // ✅ FIX: Blindar el cierre contra errores de "posición ya cerrada" en OKX
    try {
      await okxRest.closePositionMarket({
        userId,
        mode: pos.mode,
        instId: pos.instId,
        posSide: pos.side,
      });
    } catch (err) {
      // Si OKX ya la cerró (ej. por SL nativo), no colapsamos. 
      // Continuamos para registrar el cierre y enviar el Telegram.
      console.warn(`[PositionManager] Cierre en OKX falló o ya estaba cerrada: ${err}`);
    }

    const instInfo = await okxRest.getInstrumentInfo(pos.instId);
    const ctVal = instInfo.ctVal > 0 ? instInfo.ctVal : getContractValue(pos.instId);
    const baseSz = pos.sz * ctVal;

    const okxClose = await okxRest.getLatestClosedPositionPnl(
      userId,
      pos.mode,
      pos.instId,
      pos.side,
      pos.openedAt
    );

    const exitPx = okxClose.exitPx || exitPxOverride || pos.markPx || pos.avgPx;
    const grossPnlUsdt =
      pos.side === 'long'
        ? (exitPx - pos.avgPx) * baseSz
        : (pos.avgPx - exitPx) * baseSz;
    const roundTripFee =
      okxClose.fee !== undefined
        ? Math.abs(okxClose.fee)
        : Number(((baseSz * pos.avgPx + baseSz * exitPx) * 0.0005).toFixed(4));
    const pnlUsdt = Number(
      (okxClose.found && okxClose.pnlUsdt !== undefined
        ? okxClose.pnlUsdt
        : grossPnlUsdt - roundTripFee
      ).toFixed(4)
    );
    const pnlPercent = Number(
      (pos.side === 'long'
        ? ((exitPx - pos.avgPx) / pos.avgPx) * 100
        : ((pos.avgPx - exitPx) / pos.avgPx) * 100
      ).toFixed(2)
    );

    const closedAt = okxClose.closedAt || Date.now();
    const closeOrder: OrderRecord = {
      ordId: okxClose.ordId || `CLOSE-${Date.now().toString(36).toUpperCase()}`,
      clOrdId: `CL-${pos.clOrdId}`.slice(0, 32),
      instId: pos.instId,
      side: pos.side === 'long' ? 'sell' : 'buy',
      posSide: pos.side,
      ordType: 'market',
      sz: pos.sz,
      px: exitPx,
      entryPx: pos.avgPx,
      state: 'filled',
      pnl: pnlUsdt,
      pnlPercent,
      fee: roundTripFee,
      netPnlAfterFees: pnlUsdt,
      durationMs: Math.max(0, closedAt - pos.openedAt),
      marketRegime: pos.entryContext?.regime,
      riskProfile: pos.entryContext?.riskProfile,
      timeframe: pos.entryContext?.timeframe,
      entryContext: pos.entryContext,
      reason,
      mode: pos.mode,
      strategyId: pos.strategyId,
      createdAt: closedAt,
    };

    this.positions.delete(posId);
    
    // ✅ FIX: Usar await en lugar de void. 
    // En Vercel Serverless, debemos esperar a que Upstash confirme el guardado 
    // antes de que la función termine, o los datos se pierden.
    try {
      await upstash.pushOrder(closeOrder);
      await upstash.updateDailyStats(
        pnlUsdt,
        pnlUsdt >= 0,
        pnlPercent < 0 ? Math.abs(pnlPercent) : 0,
        0,
        pos.mode
      );
      await upstash.updateCumulativeStats(pos.mode, pnlUsdt, pnlUsdt >= 0, {
        ordId: closeOrder.ordId,
        instId: closeOrder.instId,
        side: closeOrder.side,
        createdAt: closeOrder.createdAt,
      });
      okxRest.invalidateBalanceCache();
    } catch (err) {
      console.error(`[PositionManager] Error guardando orden en Upstash: ${err}`);
      // Aunque falle el guardado, no impedimos que el bot siga funcionando
    }

    return {
      position: pos,
      exitPx,
      pnlUsdt,
      pnlPercent,
      reason,
      orderRecord: closeOrder,
    };
  }

  /**
   * Emergency Panic Close All: closes ALL open positions at market price immediately.
   */
  public async closeAllPositionsPanic(
    userId: string
  ): Promise<PositionCloseEvent[]> {
    const events: PositionCloseEvent[] = [];
    for (const pos of Array.from(this.positions.values())) {
      const ev = await this.closePositionInternal(
        userId,
        pos.posId,
        pos.markPx,
        'BOTÓN DE PÁNICO — Cierre de emergencia a mercado'
      );
      if (ev) events.push(ev);
    }
    return events;
  }
}

export const positionManager = new PositionManager();
