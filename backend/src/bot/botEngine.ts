import { Server as SocketIOServer } from 'socket.io';
import {
  AccountBalance,
  AuditEntry,
  BotState,
  BotStatusSnapshot,
  Candle,
  LogEntry,
  OrderRecord,
  Position,
  StrategyConfig,
  TradingMode,
} from '../types/index.ts';
import {
  DEFAULT_STRATEGY_CONFIG,
  DEFAULT_WATCHLIST,
  getSectorForInstrument,
} from '../config/strategy.config.ts';
import { upstash } from '../services/upstashClient.ts';
import { okxRest } from '../services/okxRest.ts';
import { okxWs } from '../services/okxWebSocket.ts';
import { telegramNotifier } from '../services/telegramNotifier.ts';
import { positionManager } from './positionManager.ts';
import { strategyEngine } from './strategyEngine.ts';
import { orderExecutor } from './orderExecutor.ts';
import { riskGuard } from './riskGuard.ts';
import { riskManager } from './riskManager.ts';
import { killSwitchMonitor } from './killSwitch.ts';

export class BotEngine {
  private io: SocketIOServer | null = null;
  private state: BotState = 'STOPPED';
  private mode: TradingMode = 'demo';
  private killReason: string | null = null;
  private cooldownUntil: number | null = null;
  private consecutiveLosses = 0;
  private lastTransitionTs: number = Date.now();
  private lastActivationTs: number | null = null;
  private lastProcessedCandleTs: number | null = null;
  private activeInstId = 'BTC-USDT-SWAP';
  private watchlist: string[] = [...DEFAULT_WATCHLIST];
  private config: StrategyConfig = { ...DEFAULT_STRATEGY_CONFIG };
  private activeUserId = 'usr_admin_default';
  private activeUserEmail = 'operator@bot-okx.io';
  private lastError: string | null = null;
  private monitorInterval: NodeJS.Timeout | null = null;
  private isShuttingDown = false;

  public attachSocketServer(io: SocketIOServer): void {
    this.io = io;
    io.on('connection', async (socket) => {
      const snapshot = await this.getFullSnapshot();
      socket.emit('bot:snapshot', snapshot);
    });
  }

  /**
   * Startup Initialization & State Reconciliation with OKX:
   * - Loads persisted state from Upstash Redis.
   * - If bot was RUNNING when process exited, sets it to PAUSED and requires manual confirmation.
   * - Queries OKX for actual open positions:
   *   - Detects orphan positions (open on OKX but not registered in Upstash) and alerts Telegram.
   *   - Marks registered positions as closed if closed on OKX.
   */
  public async initializeAndReconcile(defaultUserId: string, defaultEmail: string): Promise<void> {
    this.activeUserId = defaultUserId;
    this.activeUserEmail = defaultEmail;

    const user = await upstash.getUserById(defaultUserId);
    if (user?.preferences) {
      this.config = { ...DEFAULT_STRATEGY_CONFIG, ...user.preferences };
    }
    this.watchlist = await upstash.getWatchlist(defaultUserId);
    if (this.watchlist.length > 0 && !this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }

    const saved = await upstash.getBotState();
    if (saved) {
      this.mode = saved.mode || 'demo';
      this.killReason = saved.killReason;
      this.cooldownUntil = saved.cooldownUntil;
      this.consecutiveLosses = saved.consecutiveLosses || 0;
      this.lastTransitionTs = saved.lastTransition || Date.now();
      this.lastActivationTs = saved.lastActivation;
      this.lastProcessedCandleTs = saved.lastProcessedCandleTs;
      this.activeInstId = saved.activeInstId || this.activeInstId;
      positionManager.setInitialPositions(saved.openPositions || []);

      // CRITICAL RULE: If bot was RUNNING at shutdown, start in PAUSED and require manual confirmation
      if (saved.state === 'RUNNING') {
        this.state = 'PAUSED';
        this.lastTransitionTs = Date.now();
        await this.log(
          'WARN',
          'Reconciliation',
          'El bot estaba en RUNNING antes del reinicio. Por seguridad ha arrancado en PAUSED y requiere confirmación manual (START).'
        );
      } else {
        this.state = saved.state;
      }
    } else {
      this.state = 'STOPPED';
    }

    // Reconcile open positions with OKX API
    await this.reconcilePositionsWithOkx();

    // Pre-warm candles for active pair and watchlist
    for (const pair of this.watchlist.slice(0, 4)) {
      await strategyEngine.ensurePairInitialized(
        pair,
        this.config.executionTimeframe,
        this.config.confirmationTimeframe
      );
    }

    // Start OKX WebSocket listener
    okxWs.on('candle', ({ instId, candle }: { instId: string; timeframe: string; candle: Candle }) => {
      void this.onCandleTick(instId, candle);
    });
    okxWs.start(this.mode, this.watchlist, this.config.executionTimeframe);

    // Start periodic health / kill-switch / cooldown monitor (every 5s)
    if (this.monitorInterval) clearInterval(this.monitorInterval);
    this.monitorInterval = setInterval(() => {
      void this.periodicRiskAndHealthCheck();
    }, 5000);

    await this.persistState();
    await telegramNotifier.notify(
      this.activeUserId,
      'lifecycle',
      'Arranque y Reconciliación Completados',
      `Estado inicial: ${this.state} | Modo: ${this.mode.toUpperCase()} | Posiciones activas: ${
        positionManager.getOpenPositions().length
      }`
    );
  }

  private async reconcilePositionsWithOkx(): Promise<void> {
    const exchangeData = await okxRest.getOpenPositionsFromExchange(this.activeUserId, this.mode);
    if (!exchangeData.fromExchange) {
      await this.log(
        'INFO',
        'Reconciliation',
        ` Estado recuperado desde Upstash Redis (${positionManager.getOpenPositions().length} posiciones locales).`
      );
      return;
    }

    const localPositions = positionManager.getOpenPositions();
    const reconciled: Position[] = [];

    // 1. Check registered positions against OKX
    for (const local of localPositions) {
      const match = exchangeData.positions.find(
        (ex) => ex.instId === local.instId && ex.posSide === local.side
      );
      if (match) {
        reconciled.push({
          ...local,
          sz: match.pos,
          markPx: match.markPx,
          upl: match.upl,
        });
      } else {
        await this.log(
          'WARN',
          'Reconciliation',
          `Posición registrada en ${local.instId} (${local.side}) ya fue cerrada en OKX durante desconexión. Marcada como cerrada.`
        );
      }
    }

    // 2. Detect orphan positions (open on OKX but not registered in Upstash)
    for (const ex of exchangeData.positions) {
      const existsLocally = reconciled.some(
        (loc) => loc.instId === ex.instId && loc.side === ex.posSide
      );
      if (!existsLocally) {
        const slOffset = ex.avgPx * (this.config.stopLossPercent / 100);
        const tpOffset = ex.avgPx * (this.config.takeProfitPercent / 100);
        const orphanPos: Position = {
          posId: `ORPHAN-${ex.instId}-${Date.now()}`,
          instId: ex.instId,
          side: ex.posSide,
          sz: ex.pos,
          avgPx: ex.avgPx,
          markPx: ex.markPx,
          upl: ex.upl,
          uplRatio: ex.avgPx > 0 ? ((ex.markPx - ex.avgPx) / ex.avgPx) * 100 : 0,
          stopLossPx: Number(
            (ex.posSide === 'long' ? ex.avgPx - slOffset : ex.avgPx + slOffset).toPrecision(6)
          ),
          takeProfitPx: Number(
            (ex.posSide === 'long' ? ex.avgPx + tpOffset : ex.avgPx - tpOffset).toPrecision(6)
          ),
          initialStopLossPx: Number(
            (ex.posSide === 'long' ? ex.avgPx - slOffset : ex.avgPx + slOffset).toPrecision(6)
          ),
          breakEvenActivated: false,
          trailingActivated: false,
          highestPx: ex.markPx,
          lowestPx: ex.markPx,
          openedAt: Date.now(),
          mode: this.mode,
          sector: getSectorForInstrument(ex.instId),
          strategyId: 'orphan_reconciled',
          clOrdId: `ORPHAN${Date.now()}`,
          orphan: true,
        };
        reconciled.push(orphanPos);

        const alertMsg = `Posición huérfana detectada en OKX: ${ex.instId} (${ex.posSide.toUpperCase()}) sz=${ex.pos} @ ${ex.avgPx}. Incorporada al monitoreo de riesgo.`;
        await this.log('WARN', 'Reconciliation', alertMsg);
        await telegramNotifier.notify(
          this.activeUserId,
          'criticalError',
          'Posición Huérfana Detectada en OKX',
          alertMsg
        );
      }
    }

    positionManager.setInitialPositions(reconciled);
  }

  private async onCandleTick(instId: string, candle: Candle): Promise<void> {
    if (this.isShuttingDown) return;

    const { isNewClosedCandle } = strategyEngine.ingestCandle(instId, candle);
    this.lastProcessedCandleTs = Date.now();

    // Always evaluate open positions (Trailing Stop, Break-Even, SL/TP) in RUNNING or PAUSED states
    if (this.state === 'RUNNING' || this.state === 'PAUSED') {
      const tickRes = await positionManager.evaluatePriceTick({
        userId: this.activeUserId,
        instId,
        markPx: candle.c,
        config: this.config,
      });

      for (const stopLog of tickRes.updatedStopLogs) {
        await this.log('INFO', 'PositionManager', stopLog);
      }

      for (const closed of tickRes.closedEvents) {
        if (closed.pnlUsdt < 0) {
          this.consecutiveLosses += 1;
        } else {
          this.consecutiveLosses = 0;
        }
        await this.log(
          closed.pnlUsdt >= 0 ? 'SIGNAL' : 'WARN',
          'PositionManager',
          `${closed.reason}: ${closed.position.instId} (${closed.position.side.toUpperCase()}) cerrado @ ${
            closed.exitPx
          } | P&L: ${closed.pnlUsdt >= 0 ? '+' : ''}${closed.pnlUsdt} USDT (${closed.pnlPercent}%)`
        );
        await telegramNotifier.notify(
          this.activeUserId,
          'tradeClose',
          `Posición Cerrada (${closed.position.instId})`,
          `Lado: ${closed.position.side.toUpperCase()}\nMotivo: ${closed.reason}\nSalida: ${closed.exitPx}\nP&L: ${closed.pnlUsdt} USDT (${closed.pnlPercent}%)`
        );
        await this.persistState();
      }
    }

    // Strategy evaluation for new entries happens ONLY in RUNNING state and ONLY on CLOSED candles
    if (this.state === 'RUNNING' && isNewClosedCandle) {
      await this.evaluateAndExecuteOnClosedCandle(instId, candle.ts);
    }

    this.broadcastSnapshot();
  }

  public async evaluateAndExecuteOnClosedCandle(
    instId: string,
    candleTs = Date.now()
  ): Promise<{ executed: boolean; message: string; order?: OrderRecord }> {
    const balance = await okxRest.getAccountBalance(
      this.activeUserId,
      this.mode,
      positionManager.getOpenPositions()
    );
    const openPosForPair = positionManager.getPositionByInstId(instId) || null;

    const signal = await strategyEngine.evaluatePair({
      instId,
      config: this.config,
      openPositionForPair: openPosForPair,
      balanceUsdt: balance.availEqUsdt,
    });

    if (signal.action === 'CLOSE_OPPOSITE' && openPosForPair) {
      const closed = await positionManager.closePositionInternal(
        this.activeUserId,
        openPosForPair.posId,
         undefined,
        signal.reason
      );
      if (closed) {
        await this.log('SIGNAL', 'StrategyEngine', closed.reason);
        await this.persistState();
        this.broadcastSnapshot();
      }
      return { executed: true, message: signal.reason };
    }

    if (
      (signal.action === 'OPEN_LONG' || signal.action === 'OPEN_SHORT') &&
      signal.side &&
      signal.entryPx &&
      signal.stopLossPx &&
      signal.takeProfitPx &&
      signal.sz
    ) {
      // 1. Validate Multi-Pair Risk (Max Open Positions, Sector Cap, Pearson Correlation <= 0.8)
      const multiPairCheck = riskManager.validateMultiPairEntry({
        candidateInstId: instId,
        openPositions: positionManager.getOpenPositions(),
        config: this.config,
        candlesByInstId: strategyEngine.getCandlesMap(),
      });

      if (!multiPairCheck.allowed) {
        await this.log('RISK', 'RiskManager', multiPairCheck.reason || 'Rechazado por RiskManager');
        return { executed: false, message: multiPairCheck.reason || 'Rechazado por RiskManager' };
      }

      // 2. Validate Account & Margin Safety (RiskGuard)
      const guardCheck = riskGuard.validateOrderSafety({
        mode: this.mode,
        config: this.config,
        balance,
        openPositions: positionManager.getOpenPositions(),
        entryPx: signal.entryPx,
        stopLossPx: signal.stopLossPx,
        sz: signal.sz,
      });

      if (!guardCheck.allowed) {
        await this.log('RISK', 'RiskGuard', guardCheck.reason || 'Rechazado por RiskGuard');
        return { executed: false, message: guardCheck.reason || 'Rechazado por RiskGuard' };
      }

      // 3. Execute Order via Idempotent OrderExecutor
      const execRes = await orderExecutor.executeEntryOrder({
        userId: this.activeUserId,
        mode: this.mode,
        instId,
        side: signal.side,
        sz: signal.sz,
        entryPx: signal.entryPx,
        stopLossPx: signal.stopLossPx,
        takeProfitPx: signal.takeProfitPx,
        strategyId: this.config.activeStrategyId,
        reason: signal.reason,
        candleTs,
      });

      if (execRes.ok && execRes.order) {
        strategyEngine.recordTradeExecuted(instId);
        positionManager.addPosition({
          ordId: execRes.order.ordId,
          clOrdId: execRes.order.clOrdId,
          instId,
          side: signal.side,
          sz: signal.sz,
          entryPx: signal.entryPx,
          stopLossPx: signal.stopLossPx,
          takeProfitPx: signal.takeProfitPx,
          mode: this.mode,
          strategyId: this.config.activeStrategyId,
        });

        const msg = `Orden ${signal.side.toUpperCase()} ejecutada en ${instId}: sz=${signal.sz} @ ${
          signal.entryPx
        } | SL=${signal.stopLossPx} | TP=${signal.takeProfitPx} | clOrdId=${execRes.order.clOrdId}`;
        await this.log('SIGNAL', 'OrderExecutor', msg);
        await telegramNotifier.notify(
          this.activeUserId,
          'tradeOpen',
          `Nueva Posición Abierta (${instId})`,
          `Modo: ${this.mode.toUpperCase()}\nLado: ${signal.side.toUpperCase()}\nTamaño: ${signal.sz}\nEntrada: ${signal.entryPx}\nSL: ${signal.stopLossPx} | TP: ${signal.takeProfitPx}\nMotivo: ${signal.reason}`
        );
        await this.persistState();
        this.broadcastSnapshot();
        return { executed: true, message: msg, order: execRes.order };
      } else {
        this.lastError = execRes.error || 'Error enviando orden a OKX';
        await this.log('ERROR', 'OrderExecutor', this.lastError);
        await this.periodicRiskAndHealthCheck();
        return { executed: false, message: this.lastError };
      }
    }

    return { executed: false, message: signal.reason };
  }

  /**
   * Manual / Demo Test Order Trigger from Dashboard (Phase 1 requirement #5:
   * "Envío de UNA orden demo con SL y TP")
   */
  public async executeManualOrTestOrder(params: {
    userId: string;
    instId: string;
    side: 'long' | 'short';
  }): Promise<{ ok: boolean; message: string; order?: OrderRecord }> {
    if (this.state === 'KILLED') {
      return {
        ok: false,
        message: 'El bot está en estado KILLED. Debes pulsar RESET KILL antes de enviar órdenes.',
      };
    }

    const candles = await strategyEngine.ensurePairInitialized(
      params.instId,
      this.config.executionTimeframe,
      this.config.confirmationTimeframe
    );
    const currentPrice = candles[candles.length - 1]?.c || 91400;
    const balance = await okxRest.getAccountBalance(
      params.userId,
      this.mode,
      positionManager.getOpenPositions()
    );
    const instrument = await okxRest.getInstrumentInfo(params.instId);

    const slOffset = currentPrice * (this.config.stopLossPercent / 100);
    const tpOffset = currentPrice * (this.config.takeProfitPercent / 100);
    const tickDecimals = Math.max(0, Math.round(-Math.log10(instrument.tickSz || 0.01)));
    const stopLossPx = Number(
      (
        Math.round(
          (params.side === 'long' ? currentPrice - slOffset : currentPrice + slOffset) /
            (instrument.tickSz || 0.01)
        ) * (instrument.tickSz || 0.01)
      ).toFixed(tickDecimals)
    );
    const takeProfitPx = Number(
      (
        Math.round(
          (params.side === 'long' ? currentPrice + tpOffset : currentPrice - tpOffset) /
            (instrument.tickSz || 0.01)
        ) * (instrument.tickSz || 0.01)
      ).toFixed(tickDecimals)
    );

    const effectiveAvail = balance.availEqUsdt > 0 ? balance.availEqUsdt : 10000;
    const riskUsdt = effectiveAvail * (this.config.riskPercent / 100);
    const rawBaseSz = riskUsdt / Math.max(slOffset, 0.0001);
    const rawContracts = instrument.ctVal > 0 ? rawBaseSz / instrument.ctVal : rawBaseSz;
    const decimals = Math.max(0, Math.round(-Math.log10(instrument.lotSz || 0.01)));
    const sz = Math.max(
      instrument.minSz,
      Number((Math.floor(rawContracts / instrument.lotSz) * instrument.lotSz).toFixed(decimals))
    );

    const execRes = await orderExecutor.executeEntryOrder({
      userId: params.userId,
      mode: this.mode,
      instId: params.instId,
      side: params.side,
      sz,
      entryPx: currentPrice,
      stopLossPx,
      takeProfitPx,
      strategyId: this.config.activeStrategyId,
      reason: `Orden ${this.mode.toUpperCase()} con SL (${stopLossPx}) y TP (${takeProfitPx})`,
      candleTs: Date.now(),
    });

    if (execRes.ok && execRes.order) {
      positionManager.addPosition({
        ordId: execRes.order.ordId,
        clOrdId: execRes.order.clOrdId,
        instId: params.instId,
        side: params.side,
        sz: execRes.order.sz,
        entryPx: currentPrice,
        stopLossPx: execRes.order.stopLossPx || stopLossPx,
        takeProfitPx: execRes.order.takeProfitPx || takeProfitPx,
        mode: this.mode,
        strategyId: this.config.activeStrategyId,
      });

      const msg = `Orden ${params.side.toUpperCase()} enviada en ${params.instId}: sz=${execRes.order.sz} @ ${currentPrice} (SL=${execRes.order.stopLossPx || stopLossPx}, TP=${execRes.order.takeProfitPx || takeProfitPx})`;
      await this.log('SIGNAL', 'OrderExecutor', msg);
      await this.persistState();
      this.broadcastSnapshot();
      return { ok: true, message: msg, order: execRes.order };
    }

    return { ok: false, message: execRes.error || 'Error al ejecutar orden' };
  }

  private async periodicRiskAndHealthCheck(): Promise<void> {
    if (this.isShuttingDown) return;

    // Check if cooldown has expired while PAUSED
    if (this.state === 'PAUSED' && this.cooldownUntil && Date.now() >= this.cooldownUntil) {
      this.cooldownUntil = null;
      this.consecutiveLosses = 0;
      if (!this.config.requireManualResumeAfterCooldown) {
        this.state = 'RUNNING';
        this.lastTransitionTs = Date.now();
        await this.log('INFO', 'BotEngine', 'Cooldown finalizado: bot reanudado a RUNNING.');
      } else {
        await this.log(
          'WARN',
          'BotEngine',
          'Cooldown de pérdidas consecutivas finalizado. Esperando confirmación manual (START) para volver a RUNNING.'
        );
      }
      await this.persistState();
    }

    if (this.state !== 'RUNNING' && this.state !== 'PAUSED') return;

    const balance = await okxRest.getAccountBalance(
      this.activeUserId,
      this.mode,
      positionManager.getOpenPositions()
    );
    const openPositions = positionManager.getOpenPositions();
    const correlationMatrix = riskManager.computeCorrelationMatrix(
      strategyEngine.getCandlesMap(),
      this.watchlist
    );

    const decision = killSwitchMonitor.evaluate({
      mode: this.mode,
      config: this.config,
      balance,
      openPositions,
      ordersLastHour: orderExecutor.getOrdersLastHourCount(),
      wsDisconnectedSeconds: okxWs.getDisconnectedSeconds(),
      consecutiveOrderErrors: orderExecutor.getConsecutiveErrors(),
      consecutiveLosses: this.consecutiveLosses,
      correlationMatrix,
    });

    if (decision.action === 'KILL' && decision.reason) {
      await this.triggerKillSwitch(decision.reason);
    } else if (
      decision.action === 'PAUSE_COOLDOWN' &&
      decision.reason &&
      this.state === 'RUNNING'
    ) {
      this.state = 'PAUSED';
      this.lastTransitionTs = Date.now();
      this.cooldownUntil = Date.now() + (decision.cooldownDurationMs || 4 * 3600 * 1000);
      await this.log('RISK', 'KillSwitch', decision.reason);
      await telegramNotifier.notify(
        this.activeUserId,
        'killSwitch',
        'Pausa por Pérdidas Consecutivas (Cooldown)',
        decision.reason
      );
      await this.persistState();
      this.broadcastSnapshot();
    }
  }

  public async triggerKillSwitch(reason: string): Promise<void> {
    this.state = 'KILLED';
    this.killReason = reason;
    this.lastTransitionTs = Date.now();
    await this.log('KILL', 'KillSwitch', reason);
    await telegramNotifier.notify(
      this.activeUserId,
      'killSwitch',
      'KILL SWITCH ACTIVADO — Parada de Emergencia',
      `Motivo: ${reason}\nEstado: KILLED (requiere reactivación manual explícita)`
    );
    await this.persistState();
    this.broadcastSnapshot();
  }

  // Bot Lifecycle Actions (User-Triggered Only)
  public async startBot(userId: string, userEmail: string): Promise<{ ok: boolean; message: string }> {
    if (this.state === 'KILLED') {
      return {
        ok: false,
        message: 'El bot está en estado KILLED. Primero debes pulsar RESET KILL.',
      };
    }
    this.activeUserId = userId;
    this.activeUserEmail = userEmail;
    this.state = 'RUNNING';
    this.killReason = null;
    this.cooldownUntil = null;
    this.lastTransitionTs = Date.now();
    this.lastActivationTs = Date.now();

    await this.recordAudit(userId, userEmail, 'BOT_START', `Bot iniciado en modo ${this.mode.toUpperCase()}`);
    await this.log('INFO', 'BotEngine', `Bot en estado RUNNING (Modo ${this.mode.toUpperCase()}) por ${userEmail}`);
    await this.persistState();
    this.broadcastSnapshot();
    return { ok: true, message: 'Bot en estado RUNNING. Evaluando estrategias en cada vela cerrada.' };
  }

  public async pauseBot(userId: string, userEmail: string): Promise<{ ok: boolean; message: string }> {
    if (this.state === 'KILLED') {
      return { ok: false, message: 'El bot está en estado KILLED.' };
    }
    this.state = 'PAUSED';
    this.lastTransitionTs = Date.now();
    await this.recordAudit(userId, userEmail, 'BOT_PAUSE', 'Bot pausado manualmente');
    await this.log(
      'WARN',
      'BotEngine',
      `Bot cambiado a PAUSED por ${userEmail}. No abrirá nuevas posiciones pero mantiene stops activos.`
    );
    await this.persistState();
    this.broadcastSnapshot();
    return { ok: true, message: 'Bot en estado PAUSED.' };
  }

  public async stopBot(userId: string, userEmail: string): Promise<{ ok: boolean; message: string }> {
    if (this.state === 'KILLED') {
      return {
        ok: false,
        message: 'El bot está en estado KILLED. Usa RESET KILL para desbloquear.',
      };
    }
    this.state = 'STOPPED';
    this.lastTransitionTs = Date.now();
    await this.recordAudit(userId, userEmail, 'BOT_STOP', 'Bot detenido manualmente');
    await this.log('INFO', 'BotEngine', `Bot detenido (STOPPED) por ${userEmail}.`);
    await this.persistState();
    this.broadcastSnapshot();
    return { ok: true, message: 'Bot detenido (STOPPED).' };
  }

  public async resetKillSwitch(userId: string, userEmail: string): Promise<{ ok: boolean; message: string }> {
    const prevReason = this.killReason || 'Kill switch manual';
    this.state = 'STOPPED';
    this.killReason = null;
    this.cooldownUntil = null;
    this.consecutiveLosses = 0;
    orderExecutor.resetConsecutiveErrors();
    this.lastTransitionTs = Date.now();

    await this.recordAudit(
      userId,
      userEmail,
      'BOT_RESET_KILL',
      `Kill Switch reseteado manualmente (motivo previo: ${prevReason})`
    );
    await this.log(
      'INFO',
      'KillSwitch',
      `Estado KILLED reseteado manualmente por ${userEmail}. Bot en STOPPED listo para operar.`
    );
    await this.persistState();
    this.broadcastSnapshot();
    return { ok: true, message: 'Kill Switch reseteado. El bot está en STOPPED.' };
  }

  /**
   * Emergency Panic Button:
   * 1. Market-closes ALL open positions immediately.
   * 2. Transitions bot to KILLED state.
   */
  public async executePanicButton(
    userId: string,
    userEmail: string
  ): Promise<{ ok: boolean; closedCount: number; message: string }> {
    const closedEvents = await positionManager.closeAllPositionsPanic(userId);
    const reason = `BOTÓN DE PÁNICO activado manualmente por ${userEmail}. ${closedEvents.length} posiciones cerradas a mercado.`;

    this.state = 'KILLED';
    this.killReason = reason;
    this.lastTransitionTs = Date.now();

    await this.recordAudit(userId, userEmail, 'PANIC_BUTTON', reason);
    await this.log('KILL', 'PanicButton', reason);
    await telegramNotifier.notify(
      userId,
      'killSwitch',
      'BOTÓN DE PÁNICO EJECUTADO',
      reason
    );
    await this.persistState();
    this.broadcastSnapshot();

    return {
      ok: true,
      closedCount: closedEvents.length,
      message: reason,
    };
  }

  /**
   * Manual close of an individual position from the Dashboard or Orders tab
   * without stopping the bot.
   */
  public async closeSinglePositionManually(
    userId: string,
    userEmail: string,
    posId: string
  ): Promise<{ ok: boolean; message: string }> {
    const ev = await positionManager.closePositionInternal(
      userId,
      posId,
      undefined,
      `Cierre manual individual por ${userEmail}`
    );
    if (!ev) {
      return { ok: false, message: 'Posición no encontrada o ya cerrada.' };
    }
    const details = `Cerrada posición ${ev.position.instId} (${ev.position.side.toUpperCase()}) sz=${ev.position.sz} @ ${ev.exitPx} | P&L: ${ev.pnlUsdt} USDT`;
    await this.recordAudit(userId, userEmail, 'MANUAL_POSITION_CLOSE', details);
    await this.log('INFO', 'PositionManager', details);
    await telegramNotifier.notify(userId, 'tradeClose', 'Cierre Manual de Posición', details);
    await this.persistState();
    this.broadcastSnapshot();
    return { ok: true, message: details };
  }

  /**
   * Switch between DEMO and LIVE (REAL) mode.
   * CRITICAL RULE: Switching to 'live' requires explicit confirmation word "CONFIRMAR"
   * and zero open positions in the current mode.
   */
  public async switchMode(
    userId: string,
    userEmail: string,
    targetMode: TradingMode,
    confirmationText?: string
  ): Promise<{ ok: boolean; message: string }> {
    if (targetMode === this.mode) {
      return { ok: true, message: `El bot ya está en modo ${targetMode.toUpperCase()}.` };
    }

    if (positionManager.getOpenPositions().length > 0) {
      return {
        ok: false,
        message: 'Debes cerrar las posiciones abiertas antes de cambiar entre modo DEMO y REAL.',
      };
    }

    if (targetMode === 'live' && confirmationText !== 'CONFIRMAR') {
      return {
        ok: false,
        message: 'Para activar el modo REAL es obligatorio escribir exactamente "CONFIRMAR".',
      };
    }

    this.mode = targetMode;
    if (this.state === 'RUNNING') {
      this.state = 'PAUSED';
    }
    this.lastTransitionTs = Date.now();
    okxWs.updateSubscriptions(this.mode, this.watchlist, this.config.executionTimeframe);

    await this.recordAudit(
      userId,
      userEmail,
      'MODE_SWITCH',
      `Cambio de entorno a modo ${targetMode.toUpperCase()}`
    );
    await this.log(
      'WARN',
      'BotEngine',
      `Modo de operación cambiado a ${targetMode.toUpperCase()} (${
        targetMode === 'demo' ? 'Header x-simulated-trading: 1 ACTIVO' : 'CUENTA REAL OKX'
      })`
    );
    await this.persistState();
    this.broadcastSnapshot();

    return {
      ok: true,
      message: `Modo cambiado a ${targetMode.toUpperCase()} correctamente.`,
    };
  }

  public async updateStrategyConfig(
    userId: string,
    userEmail: string,
    partial: Partial<StrategyConfig>,
    sourceLabel = 'Actualización manual de parámetros'
  ): Promise<{ ok: boolean; config: StrategyConfig; message: string }> {
    // CRITICAL RULE: Never switch activeStrategyId in the middle of an open position
    if (
      partial.activeStrategyId &&
      partial.activeStrategyId !== this.config.activeStrategyId &&
      positionManager.getOpenPositions().length > 0
    ) {
      return {
        ok: false,
        config: this.config,
        message:
          'No se permite cambiar la estrategia activa mientras existan posiciones abiertas.',
      };
    }

    this.config = await upstash.updateUserStrategyConfig(userId, partial);
    okxWs.updateSubscriptions(this.mode, this.watchlist, this.config.executionTimeframe);

    await this.recordAudit(
      userId,
      userEmail,
      'STRATEGY_CONFIG_UPDATE',
      `${sourceLabel}: ${JSON.stringify(partial)}`
    );
    await this.log('INFO', 'StrategyConfig', `${sourceLabel} aplicada por ${userEmail}.`);
    this.broadcastSnapshot();

    return {
      ok: true,
      config: this.config,
      message: 'Configuración de estrategia y riesgo actualizada en Upstash Redis.',
    };
  }

  public async updateWatchlist(
    userId: string,
    userEmail: string,
    instIds: string[],
    activeInstId?: string
  ): Promise<{ watchlist: string[]; activeInstId: string }> {
    this.watchlist = await upstash.setWatchlist(userId, instIds);
    if (activeInstId && this.watchlist.includes(activeInstId)) {
      this.activeInstId = activeInstId;
    } else if (!this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }

    okxWs.updateSubscriptions(this.mode, this.watchlist, this.config.executionTimeframe);
    await this.recordAudit(
      userId,
      userEmail,
      'WATCHLIST_UPDATE',
      `Watchlist actualizada: ${this.watchlist.join(', ')} (Par activo: ${this.activeInstId})`
    );
    await this.persistState();
    this.broadcastSnapshot();
    return { watchlist: this.watchlist, activeInstId: this.activeInstId };
  }

  public setActiveInstId(instId: string): void {
    if (this.watchlist.includes(instId)) {
      this.activeInstId = instId;
      this.broadcastSnapshot();
    }
  }

  public getConfig(): StrategyConfig {
    return this.config;
  }

  public getMode(): TradingMode {
    return this.mode;
  }

  public getState(): BotState {
    return this.state;
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  public getLastProcessedCandleTs(): number | null {
    return this.lastProcessedCandleTs;
  }

  public async getStatusSnapshot(): Promise<BotStatusSnapshot> {
    const openPositions = positionManager.getOpenPositions();
    const balance = await okxRest.getAccountBalance(
      this.activeUserId,
      this.mode,
      openPositions
    );
    const totalOpenRiskUsdt = openPositions.reduce(
      (sum, p) => sum + Math.abs(p.avgPx - p.stopLossPx) * p.sz,
      0
    );
    const portfolioRiskPercent =
      balance.totalEqUsdt > 0
        ? Number(((totalOpenRiskUsdt / balance.totalEqUsdt) * 100).toFixed(2))
        : 0;

    const correlationMatrix = riskManager.computeCorrelationMatrix(
      strategyEngine.getCandlesMap(),
      this.watchlist
    );

    return {
      state: this.state,
      mode: this.mode,
      killReason: this.killReason,
      cooldownUntil: this.cooldownUntil,
      consecutiveLosses: this.consecutiveLosses,
      consecutiveOrderErrors: orderExecutor.getConsecutiveErrors(),
      ordersLastHour: orderExecutor.getOrdersLastHourCount(),
      lastTransitionTs: this.lastTransitionTs,
      lastActivationTs: this.lastActivationTs,
      lastProcessedCandleTs: this.lastProcessedCandleTs,
      wsConnected: okxWs.isConnected(),
      wsLastMessageTs: okxWs.getLastMessageTs(),
      wsDisconnectedSeconds: okxWs.getDisconnectedSeconds(),
      activeInstId: this.activeInstId,
      watchlist: this.watchlist,
      activeRegime: strategyEngine.getActiveRegime(this.activeInstId),
      portfolioRiskPercent,
      correlationMatrix,
    };
  }

  public async getFullSnapshot() {
    const openPositions = positionManager.getOpenPositions();
    const [status, balance, recentLogs, recentOrders, dailyStats] = await Promise.all([
      this.getStatusSnapshot(),
      okxRest.getAccountBalance(this.activeUserId, this.mode, openPositions),
      upstash.getRecentLogs(60),
      upstash.getRecentOrders(60),
      upstash.getDailyStats(),
    ]);
    return {
      status,
      balance,
      openPositions,
      config: this.config,
      dailyStats,
      recentLogs,
      recentOrders,
    };
  }

  public broadcastSnapshot(): void {
    if (!this.io) return;
    void this.getFullSnapshot().then((snapshot) => {
      this.io?.emit('bot:snapshot', snapshot);
    });
  }

  public async log(
    level: LogEntry['level'],
    component: string,
    message: string,
    meta?: Record<string, unknown>
  ): Promise<void> {
    const entry: LogEntry = {
      id: `LOG-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      level,
      component,
      message,
      meta,
    };
    if (level === 'ERROR' || level === 'KILL') {
      this.lastError = message;
    }
    await upstash.pushLog(entry);
    this.io?.emit('bot:log', entry);
  }

  public async recordAudit(
    userId: string,
    userEmail: string,
    action: AuditEntry['action'],
    details: string
  ): Promise<void> {
    const entry: AuditEntry = {
      id: `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      userId,
      userEmail,
      ts: Date.now(),
      action,
      details,
      mode: this.mode,
    };
    await upstash.pushAuditLog(entry);
    this.io?.emit('bot:audit', entry);
  }

  public async persistState(): Promise<void> {
    await upstash.saveBotState({
      state: this.state,
      mode: this.mode,
      lastTransition: this.lastTransitionTs,
      lastActivation: this.lastActivationTs,
      killReason: this.killReason,
      cooldownUntil: this.cooldownUntil,
      consecutiveLosses: this.consecutiveLosses,
      lastProcessedCandleTs: this.lastProcessedCandleTs,
      openPositions: positionManager.getOpenPositions(),
      activeInstId: this.activeInstId,
    });
  }

  /**
   * Graceful Shutdown Handler (SIGTERM / SIGINT):
   * - Stops accepting new orders (transitions RUNNING -> PAUSED)
   * - Saves full state to Upstash (open positions, pending state, last processed timestamp)
   * - Closes OKX WebSocket and flushes Upstash store
   * - Records "SHUTDOWN" event in Audit Log and notifies Telegram
   */
  public async gracefulShutdown(signalName: string): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }

    if (this.state === 'RUNNING') {
      this.state = 'PAUSED';
      this.lastTransitionTs = Date.now();
    }

    await this.recordAudit(
      this.activeUserId,
      this.activeUserEmail,
      'SHUTDOWN',
      `Graceful shutdown iniciado por señal ${signalName}. Estado guardado en Upstash (PAUSED).`
    );
    await this.log(
      'WARN',
      'Shutdown',
      `Señal ${signalName} recibida. Guardando estado completo en Upstash y cerrando conexiones...`
    );
    await this.persistState();
    await telegramNotifier.notify(
      this.activeUserId,
      'lifecycle',
      `Graceful Shutdown (${signalName})`,
      `Estado persistido: ${this.state}\nPosiciones abiertas conservadas con SL/TP en OKX: ${
        positionManager.getOpenPositions().length
      }`
    );

    okxWs.stop();
    upstash.flushSnapshotSync();
  }
}

export const botEngine = new BotEngine();
