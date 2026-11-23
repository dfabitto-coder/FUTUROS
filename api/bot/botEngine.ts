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
  RiskProfile,
  StrategyConfig,
  TradingMode,
} from '../types/index.js';
import {
  DEFAULT_STRATEGY_CONFIG,
  DEFAULT_WATCHLIST,
  getContractValue,
  getSectorForInstrument,
  RISK_PROFILES,
} from '../config/strategy.config.js';
import { upstash } from '../services/upstashClient.js';
import { okxRest } from '../services/okxRest.js';
import { okxWs } from '../services/okxWebSocket.js';
import { telegramNotifier } from '../services/telegramNotifier.js';
import { positionManager } from './positionManager.js';
import { strategyEngine } from './strategyEngine.js';
import { orderExecutor } from './orderExecutor.js';
import { riskGuard } from './riskGuard.js';
import { riskManager } from './riskManager.js';
import { killSwitchMonitor } from './killSwitch.js';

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
  private lastReconcileTs = 0;
  private lastStrategySwitchTs = 0;
  private isShuttingDown = false;

  public attachSocketServer(io: SocketIOServer): void {
    this.io = io;
    io.on('connection', async (socket) => {
      const snapshot = await this.getFullSnapshot();
      socket.emit('bot:snapshot', snapshot);
    });
  }

  /**
   * Startup Initialization & State Reconciliation with OKX (100% Autonomous Mode):
   * - Loads persisted state from Upstash Redis.
   * - If bot was RUNNING before restart (or AUTO_START_ON_BOOT=true and not KILLED),
   *   resumes directly in RUNNING state without waiting for manual confirmation.
   * - Queries OKX for actual open positions:
   *   - Detects orphan positions (open on OKX but not registered in Upstash) and alerts Telegram.
   *   - Marks registered positions as closed if closed on OKX.
   */
  public async initializeAndReconcile(
    defaultUserId: string,
    defaultEmail: string,
    autoStartEnv = true
  ): Promise<void> {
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

    const autoStartOnBoot =
      autoStartEnv &&
      process.env.AUTO_START_ON_BOOT !== 'false' &&
      this.config.autonomousMode !== false;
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
      orderExecutor.hydrateRiskCounters({
        consecutiveErrors: saved.consecutiveOrderErrors,
        orderTimestamps: saved.orderTimestamps,
      });
      okxWs.hydrateConnectionState({
        failedCandleTicks: saved.failedCandleTicks,
        disconnectedSinceTs: saved.wsDisconnectedSinceTs,
        lastMessageTs: saved.wsLastMessageTs,
      });

      // AUTONOMOUS AUTO-RESUME: If bot was RUNNING before restart or AUTO_START_ON_BOOT=true
      // (unless KILLED, STOPPED, or PAUSED), transition directly to RUNNING.
      if (
        saved.state === 'RUNNING' ||
        (autoStartOnBoot &&
          saved.state !== 'KILLED' &&
          saved.state !== 'STOPPED' &&
          saved.state !== 'PAUSED')
      ) {
        this.state = 'RUNNING';
        this.lastTransitionTs = Date.now();
        this.lastActivationTs = this.lastActivationTs || Date.now();
        await this.log(
          'INFO',
          'Reconciliation',
          'Modo 100% Desatendido (AUTO-RESUME): El bot ha arrancado directamente en estado RUNNING.'
        );
      } else {
        this.state = saved.state;
      }
    } else {
      this.state = autoStartOnBoot ? 'RUNNING' : 'STOPPED';
      if (this.state === 'RUNNING') {
        this.lastActivationTs = Date.now();
      }
    }

    // Start OKX stream state tracker (no background setInterval loops for Serverless compatibility)
    okxWs.removeAllListeners('candle');
    okxWs.on('candle', ({ instId, candle }: { instId: string; timeframe: string; candle: Candle }) => {
      void this.onCandleTick(instId, candle);
    });
    okxWs.start(this.mode, this.watchlist, this.config.executionTimeframe);

    await this.persistState();

    // Run initial OKX position reconciliation, candle pre-warming, and startup Telegram notification
    void (async () => {
      try {
        await this.reconcilePositionsWithOkx();
        await Promise.all(
          this.watchlist.map((pair) =>
            strategyEngine.ensurePairInitialized(
              pair,
              this.config.executionTimeframe,
              this.config.confirmationTimeframe
            )
          )
        );
        this.broadcastSnapshot();
        await telegramNotifier.notify(
          this.activeUserId,
          'lifecycle',
          '📊 BOT 2 - Arranque Autónomo y Reconciliación Completados',
          `Estado activo: ${this.state} | Modo: ${this.mode.toUpperCase()} | AUTO_START_ON_BOOT: ${
            autoStartOnBoot ? 'ON' : 'OFF'
          } | Posiciones activas: ${positionManager.getOpenPositions().length}`
        );
      } catch {
        // Ignore background warmup errors
      }
    })();
  }

  /**
   * Serverless Cron Tick Execution (`GET /api/cron/tick`):
   * Invoked every 1 or 5 minutes by an external Cron service (e.g. cron-job.org).
   * 1. Rehydrates state, config & Kill Switch counters from Upstash.
   * 2. Evaluates current closed candles across watchlist and manages open positions (SL/TP/Trailing).
   * 3. Executes order on OKX if a signal is triggered.
   * 4. Executes Kill Switches (`periodicRiskAndHealthCheck`).
   * 5. Returns `{ status: "ok", action: "hold" | "traded" }` immediately.
   */
  public async executeCronTick(): Promise<{
    status: 'ok';
    action: 'hold' | 'traded';
    details: string;
    state: BotState;
    mode: TradingMode;
    evaluatedPairs: string[];
    timestamp: number;
  }> {
    // 1. Rehydrate state, user preferences, watchlist, and Kill Switch counters from Upstash Redis
    const user = await upstash.getUserById(this.activeUserId);
    if (user?.preferences) {
      this.config = { ...DEFAULT_STRATEGY_CONFIG, ...user.preferences };
    }
    this.watchlist = await upstash.getWatchlist(this.activeUserId);
    if (this.watchlist.length > 0 && !this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }

    const saved = await upstash.getBotState();
    const autoStartOnBoot =
      process.env.AUTO_START_ON_BOOT !== 'false' && this.config.autonomousMode !== false;

    if (saved) {
      this.mode = saved.mode || this.mode || 'demo';
      this.killReason = saved.killReason;
      this.cooldownUntil = saved.cooldownUntil;
      this.consecutiveLosses = saved.consecutiveLosses || 0;
      this.lastTransitionTs = saved.lastTransition || this.lastTransitionTs;
      this.lastActivationTs = saved.lastActivation || this.lastActivationTs;
      this.lastProcessedCandleTs = saved.lastProcessedCandleTs || this.lastProcessedCandleTs;
      this.activeInstId = saved.activeInstId || this.activeInstId;
      positionManager.setInitialPositions(saved.openPositions || []);
      orderExecutor.hydrateRiskCounters({
        consecutiveErrors: saved.consecutiveOrderErrors,
        orderTimestamps: saved.orderTimestamps,
      });
      okxWs.hydrateConnectionState({
        failedCandleTicks: saved.failedCandleTicks,
        disconnectedSinceTs: saved.wsDisconnectedSinceTs,
        lastMessageTs: saved.wsLastMessageTs,
      });

      if (
        saved.state === 'RUNNING' ||
        (autoStartOnBoot &&
          saved.state !== 'KILLED' &&
          saved.state !== 'STOPPED' &&
          saved.state !== 'PAUSED')
      ) {
        this.state = 'RUNNING';
        this.lastActivationTs = this.lastActivationTs || Date.now();
      } else {
        this.state = saved.state;
      }
    } else if (
      autoStartOnBoot &&
      this.state !== 'KILLED' &&
      this.state !== 'STOPPED' &&
      this.state !== 'PAUSED'
    ) {
      this.state = 'RUNNING';
      this.lastActivationTs = this.lastActivationTs || Date.now();
    }

    await this.log(
      'INFO',
      'CronTick',
      `Iniciando tick. Estado: ${this.state}, Watchlist: ${this.watchlist.length} pares`
    );

    // Reconcile open positions with OKX ONLY if there are open positions tracked
    if (positionManager.getOpenPositions().length > 0) {
      try {
        await this.reconcilePositionsWithOkx(true);
      } catch {
        await this.log(
          'WARN',
          'Reconciliation',
          'No se pudo conectar a OKX tras 3 intentos. Omitiendo reconciliación y continuando con evaluación de velas.'
        );
      }
    }

    let traded = false;
    const actionDetails: string[] = [];

    // 2. Fetch latest closed candles and evaluate positions + strategy signals
    if (this.state === 'RUNNING' || this.state === 'PAUSED') {
      const latestCandles = await okxWs.pollLatestCandlesOnce(
        this.watchlist,
        this.config.executionTimeframe
      );

      for (const instId of this.watchlist) {
        await this.log('INFO', 'CronTick', `Evaluando ${instId}...`);

        const candles = await strategyEngine.ensurePairInitialized(
          instId,
          this.config.executionTimeframe,
          this.config.confirmationTimeframe
        );
        const latestCandle =
          latestCandles.get(instId) ||
          (candles.length > 0 ? candles[candles.length - 1] : null);

        if (!latestCandle) {
          await this.log('INFO', 'CronTick', `${instId}: HOLD (razón: Sin velas disponibles)`);
          continue;
        }

        strategyEngine.ingestCandle(instId, latestCandle);
        this.lastProcessedCandleTs = Date.now();

        // Evaluate open positions for SL/TP/Break-Even/Trailing Stop
        const tickRes = await positionManager.evaluatePriceTick({
          userId: this.activeUserId,
          instId,
          markPx: latestCandle.c,
          config: this.config,
        });

        for (const stopLog of tickRes.updatedStopLogs) {
          await this.log('INFO', 'PositionManager', stopLog);
        }

        for (const closed of tickRes.closedEvents) {
          traded = true;
          actionDetails.push(`${closed.position.instId} cerrado (${closed.reason})`);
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
            `Par: ${closed.position.instId}\nLado: ${closed.position.side.toUpperCase()}\nMotivo: ${
              closed.reason
            }\nPrecio Salida: ${closed.exitPx}\nP&L Realizado: ${
              closed.pnlUsdt >= 0 ? '+' : ''
            }${closed.pnlUsdt} USDT (${closed.pnlPercent >= 0 ? '+' : ''}${closed.pnlPercent}%)`
          );
        }

        // 3. Evaluate entry/exit strategy signals on closed candle when RUNNING (defer persistState to end of tick)
        if (this.state === 'RUNNING') {
          const evalRes = await this.evaluateAndExecuteOnClosedCandle(instId, latestCandle.ts, true);
          const decision = evalRes.executed ? 'TRADE' : 'HOLD';
          await this.log('INFO', 'CronTick', `${instId}: ${decision} (razón: ${evalRes.message})`);
          if (evalRes.executed) {
            traded = true;
            actionDetails.push(`${instId}: ${evalRes.message}`);
          }
        }
      }
    }

    // 4. Execute Kill Switches & Cooldown checks (defer persistState to single write below)
    this.lastReconcileTs = Date.now();
    await this.periodicRiskAndHealthCheck(true);

    // 5. Single consolidated write of estado_bot at the end of the cron tick & broadcast
    const action: 'hold' | 'traded' = traded ? 'traded' : 'hold';
    await this.log(
      'INFO',
      'CronTick',
      `Tick completado. Evaluados: ${this.watchlist.length} pares. Acción: ${action}`
    );
    await this.persistState();
    this.broadcastSnapshot();

    return {
      status: 'ok',
      action,
      details:
        actionDetails.length > 0
          ? actionDetails.join(' | ')
          : `Tick evaluado en ${this.watchlist.length} pares (${this.state}). Sin nuevas operaciones.`,
      state: this.state,
      mode: this.mode,
      evaluatedPairs: this.watchlist,
      timestamp: Date.now(),
    };
  }

  private async reconcilePositionsWithOkx(skipPersist = false): Promise<void> {
    // Clean up any legacy simulated OKXDEMO positions that were never on OKX
    const initialLocal = positionManager
      .getOpenPositions()
      .filter((p) => !p.posId.startsWith('OKXDEMO-'));
    if (initialLocal.length !== positionManager.getOpenPositions().length) {
      positionManager.setInitialPositions(initialLocal);
      if (!skipPersist) {
        await this.persistState();
      }
    }

    type ExchangePositionsResult = Awaited<
      ReturnType<typeof okxRest.getOpenPositionsFromExchange>
    >;
    let exchangeData: ExchangePositionsResult | null = null;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await okxRest.getOpenPositionsFromExchange(this.activeUserId, this.mode);
        exchangeData = res;
        if (res.fromExchange) {
          break;
        }
      } catch (err) {
        exchangeData = {
          fromExchange: false,
          error: (err as Error).message,
          positions: [],
        };
      }

      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    if (!exchangeData || !exchangeData.fromExchange) {
      await this.log(
        'WARN',
        'Reconciliation',
        'No se pudo conectar a OKX tras 3 intentos. Omitiendo reconciliación y continuando con evaluación de velas.',
        exchangeData?.error ? { error: exchangeData.error } : undefined
      );
      return;
    }

    const localPositions = positionManager.getOpenPositions();
    const reconciled: Position[] = [];

    // 1. Keep ONLY positions that actually exist on OKX (if OKX doesn't have it, it disappears from the app)
    for (const local of localPositions) {
      const match = exchangeData.positions.find(
        (ex) => ex.instId === local.instId && ex.posSide === local.side
      );
      if (match) {
        reconciled.push({
          ...local,
          sz: match.pos,
          avgPx: match.avgPx > 0 ? match.avgPx : local.avgPx,
          markPx: match.markPx > 0 ? match.markPx : local.markPx,
          upl: match.upl,
          uplRatio: match.uplRatio,
        });
      } else {
        await this.log(
          'WARN',
          'Reconciliation',
          `Posición ${local.instId} (${local.side.toUpperCase()}) eliminada de la app porque NO existe abierta en OKX.`
        );
      }
    }

    // 2. Add positions that exist on OKX but were not yet in the app's table
    for (const ex of exchangeData.positions) {
      const existsLocally = reconciled.some(
        (loc) => loc.instId === ex.instId && loc.side === ex.posSide
      );
      if (!existsLocally) {
        const slOffset = ex.avgPx * (this.config.stopLossPercent / 100);
        const tpOffset = ex.avgPx * (this.config.takeProfitPercent / 100);
        const syncedPos: Position = {
          posId: ex.posId || `OKX-${ex.instId}-${Date.now()}`,
          instId: ex.instId,
          side: ex.posSide,
          sz: ex.pos,
          avgPx: ex.avgPx,
          markPx: ex.markPx,
          upl: ex.upl,
          uplRatio: ex.uplRatio,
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
          openedAt: ex.cTime || Date.now(),
          mode: this.mode,
          sector: getSectorForInstrument(ex.instId),
          strategyId: this.config.activeStrategyId,
          clOrdId: `SYNC-${Date.now()}`,
        };
        reconciled.push(syncedPos);

        const alertMsg = `Posición sincronizada desde OKX: ${ex.instId} (${ex.posSide.toUpperCase()}) sz=${ex.pos} @ ${ex.avgPx}.`;
        await this.log('INFO', 'Reconciliation', alertMsg);
      }
    }

    positionManager.setInitialPositions(reconciled);
    if (!skipPersist) {
      await this.persistState();
    }
  }

  /**
   * Manual & On-Demand Real Synchronization with OKX (`GET /api/v5/account/positions`):
   * Updates the "Posiciones Abiertas" table in the app to match OKX 100%.
   * Any position not open on OKX disappears from the app immediately.
   */
  public async syncPositionsWithOkx(
    userId: string,
    userEmail: string
  ): Promise<{ ok: boolean; message: string; openPositions: Position[] }> {
    this.activeUserId = userId;
    this.activeUserEmail = userEmail;

    const exchangeData = await okxRest.getOpenPositionsFromExchange(userId, this.mode);
    if (!exchangeData.fromExchange) {
      const errMsg =
        exchangeData.error ||
        `No se pudo consultar GET /api/v5/account/positions en OKX (${this.mode.toUpperCase()}).`;
      await this.log('ERROR', 'OKX_Sync', errMsg);
      return {
        ok: false,
        message: errMsg,
        openPositions: positionManager.getOpenPositions(),
      };
    }

    const previousCount = positionManager.getOpenPositions().length;
    await this.reconcilePositionsWithOkx();
    const currentPositions = positionManager.getOpenPositions();

    const msg = `Sincronización con OKX (${this.mode.toUpperCase()}) completada: ${
      currentPositions.length
    } posición(es) abierta(s) en OKX (antes en app: ${previousCount}).`;
    await this.recordAudit(userId, userEmail, 'POSITIONS_SYNC', msg);
    await this.log('INFO', 'OKX_Sync', msg);
    this.broadcastSnapshot();

    return {
      ok: true,
      message: msg,
      openPositions: currentPositions,
    };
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
          `Par: ${closed.position.instId}\nLado: ${closed.position.side.toUpperCase()}\nMotivo: ${
            closed.reason
          }\nPrecio Salida: ${closed.exitPx}\nP&L Realizado: ${
            closed.pnlUsdt >= 0 ? '+' : ''
          }${closed.pnlUsdt} USDT (${closed.pnlPercent >= 0 ? '+' : ''}${closed.pnlPercent}%)`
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

  /**
   * Automatically applies a new strategy recommended by the Meta-Controller,
   * logs it in the Audit Log, and broadcasts the updated state.
   */
  public async applyAutonomousStrategySwitch(params: {
    userId: string;
    strategyId: StrategyConfig['activeStrategyId'];
    strategyName: string;
    regime: string;
    proposalId: string;
  }): Promise<void> {
    this.config = await upstash.updateUserStrategyConfig(params.userId, {
      activeStrategyId: params.strategyId,
    });

    const msg = `🤖 Estrategia cambiada automáticamente a ${params.strategyName} por régimen ${params.regime}`;
    await this.recordAudit(
      params.userId,
      this.activeUserEmail,
      'AUTONOMOUS_STRATEGY_SWITCH',
      `${msg} (${params.proposalId})`
    );
    await this.log('SIGNAL', 'MetaController', msg);
    this.broadcastSnapshot();
  }

  public async evaluateAndExecuteOnClosedCandle(
    instId: string,
    candleTs = Date.now(),
    skipPersist = false
  ): Promise<{ executed: boolean; message: string; order?: OrderRecord }> {
    const balance = await okxRest.getAccountBalance(
      this.activeUserId,
      this.mode,
      positionManager.getOpenPositions()
    );
    const openPosForPair = positionManager.getPositionByInstId(instId) || null;

    // Autonomous Regime-Based Strategy Adaptation when no positions are open.
    // Evaluated ONLY on the active benchmark pair (activeInstId) with a 15-minute cooldown
    // so that 6 watchlist pairs closing their 5m candle at the same second do not fight each other and spam Telegram.
    if (
      instId === this.activeInstId &&
      positionManager.getOpenPositions().length === 0 &&
      Date.now() - this.lastStrategySwitchTs >= 15 * 60 * 1000
    ) {
      const detectedRegime = strategyEngine.getActiveRegime(instId);
      const regimeMap: Record<
        string,
        { id: StrategyConfig['activeStrategyId']; name: string } | undefined
      > = {
        TRENDING_UP: { id: 'ema_rsi', name: 'EMA(20/50) Crossover + RSI(14)' },
        TRENDING_DOWN: { id: 'ema_rsi', name: 'EMA(20/50) Crossover + RSI(14)' },
        RANGING: { id: 'mean_reversion', name: 'Bollinger + RSI Mean Reversion' },
        HIGH_VOLATILITY: { id: 'bollinger_trend', name: 'Bollinger Volatility Breakout' },
      };
      const recommended = regimeMap[detectedRegime];
      if (recommended && recommended.id !== this.config.activeStrategyId) {
        this.lastStrategySwitchTs = Date.now();
        const autoPropId = `AUTO-${Date.now().toString(36).toUpperCase()}`;
        await this.applyAutonomousStrategySwitch({
          userId: this.activeUserId,
          strategyId: recommended.id,
          strategyName: recommended.name,
          regime: detectedRegime,
          proposalId: autoPropId,
        });
        await telegramNotifier.notifyAutonomousStrategySwitch(
          this.activeUserId,
          recommended.name,
          detectedRegime
        );
      }
    }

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
        await telegramNotifier.notify(
          this.activeUserId,
          'tradeClose',
          `Posición Cerrada por Señal Contraria (${closed.position.instId})`,
          `Par: ${closed.position.instId}\nLado: ${closed.position.side.toUpperCase()}\nPrecio Salida: ${
            closed.exitPx
          }\nP&L Realizado: ${closed.pnlUsdt >= 0 ? '+' : ''}${closed.pnlUsdt} USDT (${
            closed.pnlPercent >= 0 ? '+' : ''
          }${closed.pnlPercent}%)`
        );
        if (!skipPersist) {
          await this.persistState();
          this.broadcastSnapshot();
        }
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
        instId,
        entryPx: signal.entryPx,
        stopLossPx: signal.stopLossPx,
        sz: signal.sz,
      });

      if (!guardCheck.allowed) {
        await this.log('RISK', 'RiskGuard', guardCheck.reason || 'Rechazado por RiskGuard');
        return { executed: false, message: guardCheck.reason || 'Rechazado por RiskGuard' };
      }

      // 3. Execute Order via Idempotent OrderExecutor (market order + tdMode + lotSz validation)
      const execRes = await orderExecutor.executeEntryOrder({
        userId: this.activeUserId,
        mode: this.mode,
        instId,
        side: signal.side,
        tdMode: this.config.tdMode || 'cross',
        sz: signal.sz,
        entryPx: signal.entryPx,
        stopLossPx: signal.stopLossPx,
        takeProfitPx: signal.takeProfitPx,
        strategyId: this.config.activeStrategyId,
        reason: signal.reason,
        candleTs,
      });

      // ONLY add position if OKX confirmed state === "filled"
      if (execRes.ok && execRes.order && execRes.order.state === 'filled') {
        strategyEngine.recordTradeExecuted(instId);
        positionManager.addPosition({
          ordId: execRes.order.ordId,
          clOrdId: execRes.order.clOrdId,
          instId,
          side: signal.side,
          sz: execRes.order.sz,
          entryPx: execRes.order.px || signal.entryPx,
          stopLossPx: execRes.order.stopLossPx || signal.stopLossPx,
          takeProfitPx: execRes.order.takeProfitPx || signal.takeProfitPx,
          mode: this.mode,
          strategyId: this.config.activeStrategyId,
        });

        await this.reconcilePositionsWithOkx(skipPersist);

        const msg = `Orden ${signal.side.toUpperCase()} ejecutada (filled) en OKX (${instId}): ordId=${
          execRes.order.ordId
        } | sz=${execRes.order.sz} @ ${execRes.order.px || signal.entryPx} | SL=${
          execRes.order.stopLossPx || signal.stopLossPx
        } | TP=${execRes.order.takeProfitPx || signal.takeProfitPx}`;
        await this.log('SIGNAL', 'OrderExecutor', msg);
        await telegramNotifier.notify(
          this.activeUserId,
          'tradeOpen',
          `Apertura de Posición ${signal.side.toUpperCase()} (${instId})`,
          `Par: ${instId}\nLado: ${signal.side.toUpperCase()}\nPrecio Entrada: ${
            execRes.order.px || signal.entryPx
          }\nTamaño: ${execRes.order.sz} contratos\nSL: ${
            execRes.order.stopLossPx || signal.stopLossPx
          } | TP: ${execRes.order.takeProfitPx || signal.takeProfitPx}\nModo: ${this.mode.toUpperCase()}`
        );
        if (!skipPersist) {
          await this.persistState();
          this.broadcastSnapshot();
        }
        return { executed: true, message: msg, order: execRes.order };
      } else {
        this.lastError = execRes.error || 'Error enviando orden a OKX';
        await this.log('ERROR', 'OKX_API', this.lastError);
        await this.periodicRiskAndHealthCheck(skipPersist);
        if (!skipPersist) {
          this.broadcastSnapshot();
        }
        return { executed: false, message: this.lastError };
      }
    }

    return { executed: false, message: signal.reason };
  }

  /**
   * Manual LONG / SHORT Order Trigger from Dashboard:
   * - Uses ordType = 'market' for immediate execution.
   * - Sends user's configured tdMode ('cross' or 'isolated').
   * - Validates and rounds sz to a multiple of lotSz from GET /api/v5/public/instruments?instType=SWAP.
   * - Checks OKX posMode (Net vs Long/Short) and blocks opposite simultaneous positions in Net mode.
   * - NEVER adds the position to the UI unless OKX confirms state === 'filled'.
   * - Logs the exact OKX error in Logs if the order fails.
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

    this.activeUserId = params.userId;

    // Check if there is an opposite position already open locally when OKX is in Net mode
    const acctConfig = await okxRest.getAccountConfig(params.userId, this.mode);
    const existingLocalForPair = positionManager.getPositionByInstId(params.instId);
    if (
      acctConfig.posMode === 'net_mode' &&
      existingLocalForPair &&
      existingLocalForPair.side !== params.side
    ) {
      const netErr = `Error 51000: OKX está en "Modo de posición Neto" (net_mode) y ya existe una posición ${existingLocalForPair.side.toUpperCase()} en ${params.instId}. En modo Neto no se permite tener Long y Short abiertos al mismo tiempo.`;
      await this.log('ERROR', 'OKX_API', netErr);
      this.broadcastSnapshot();
      return { ok: false, message: netErr };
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

    // Query GET /api/v5/public/instruments?instType=SWAP&instId=... for exact lotSz, minSz, ctVal, tickSz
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

    const effectiveAvail = balance.availEqUsdt > 0 ? balance.availEqUsdt : 1000;
    const riskUsdt = effectiveAvail * (this.config.riskPercent / 100);
    const rawBaseSz = riskUsdt / Math.max(slOffset, 0.0001);
    const rawContracts = instrument.ctVal > 0 ? rawBaseSz / instrument.ctVal : rawBaseSz;
    const sz = okxRest.roundSizeToLotSz(rawContracts, instrument);
    const tdMode = this.config.tdMode || 'cross';

    const execRes = await orderExecutor.executeEntryOrder({
      userId: params.userId,
      mode: this.mode,
      instId: params.instId,
      side: params.side,
      tdMode,
      sz,
      entryPx: currentPrice,
      stopLossPx,
      takeProfitPx,
      strategyId: this.config.activeStrategyId,
      reason: `Orden manual a mercado (${this.mode.toUpperCase()}, tdMode=${tdMode})`,
      candleTs: Date.now(),
    });

    // Strictly require OKX confirmation with state === "filled" before adding position
    if (execRes.ok && execRes.order && execRes.order.state === 'filled') {
      positionManager.addPosition({
        ordId: execRes.order.ordId,
        clOrdId: execRes.order.clOrdId,
        instId: params.instId,
        side: params.side,
        sz: execRes.order.sz,
        entryPx: execRes.order.px || currentPrice,
        stopLossPx: execRes.order.stopLossPx || stopLossPx,
        takeProfitPx: execRes.order.takeProfitPx || takeProfitPx,
        mode: this.mode,
        strategyId: this.config.activeStrategyId,
      });

      // Immediately reconcile with GET /api/v5/account/positions on OKX
      await this.reconcilePositionsWithOkx();

      const msg = `Orden ${params.side.toUpperCase()} ejecutada (filled) en OKX (${
        params.instId
      }): ordId=${execRes.order.ordId} | sz=${execRes.order.sz} (lotSz=${instrument.lotSz}) @ ${
        execRes.order.px || currentPrice
      } | tdMode=${tdMode}`;
      await this.log('SIGNAL', 'OrderExecutor', msg);
      await telegramNotifier.notify(
        params.userId,
        'tradeOpen',
        `Apertura de Posición ${params.side.toUpperCase()} (${params.instId})`,
        `Par: ${params.instId}\nLado: ${params.side.toUpperCase()}\nPrecio Entrada: ${
          execRes.order.px || currentPrice
        }\nTamaño: ${execRes.order.sz} contratos\nMargen: ${tdMode.toUpperCase()}\nSL: ${
          execRes.order.stopLossPx || stopLossPx
        } | TP: ${execRes.order.takeProfitPx || takeProfitPx}\nModo: ${this.mode.toUpperCase()}`
      );
      await this.persistState();
      this.broadcastSnapshot();
      return { ok: true, message: msg, order: execRes.order };
    }

    const exactError = execRes.error || 'Error desconocido al ejecutar orden en OKX';
    await this.log(
      'ERROR',
      'OKX_API',
      `Fallo al abrir ${params.side.toUpperCase()} en ${params.instId} (tdMode=${tdMode}, sz=${sz}): ${exactError}`
    );
    this.broadcastSnapshot();
    return { ok: false, message: exactError };
  }

  private async periodicRiskAndHealthCheck(skipPersist = false): Promise<void> {
    if (this.isShuttingDown) return;

    // Check if cooldown has expired while PAUSED
    if (this.state === 'PAUSED' && this.cooldownUntil && Date.now() >= this.cooldownUntil) {
      this.cooldownUntil = null;
      this.consecutiveLosses = 0;
      if (!this.config.requireManualResumeAfterCooldown) {
        this.state = 'RUNNING';
        this.lastTransitionTs = Date.now();
        await this.log('INFO', 'BotEngine', 'Cooldown finalizado: bot reanudado automáticamente a RUNNING.');
      } else {
        await this.log(
          'WARN',
          'BotEngine',
          'Cooldown de pérdidas consecutivas finalizado. Esperando confirmación manual (START) para volver a RUNNING.'
        );
      }
      if (!skipPersist) {
        await this.persistState();
      }
    }

    if (this.state !== 'RUNNING' && this.state !== 'PAUSED') return;

    // Periodic reconciliation with OKX (every 20s) ONLY if there are open positions
    if (positionManager.getOpenPositions().length > 0 && Date.now() - this.lastReconcileTs >= 20_000) {
      this.lastReconcileTs = Date.now();
      await this.reconcilePositionsWithOkx(skipPersist);
    }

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
      await this.triggerKillSwitch(decision.reason, skipPersist);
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
      if (!skipPersist) {
        await this.persistState();
        this.broadcastSnapshot();
      }
    }
  }

  public async triggerKillSwitch(reason: string, skipPersist = false): Promise<void> {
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
    if (!skipPersist) {
      await this.persistState();
      this.broadcastSnapshot();
    }
  }

  // Bot Lifecycle Actions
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
   * In Autonomous Mode, the extra "CONFIRMAR" text input gate is removed,
   * while enforcing zero open positions and logging the real-money autonomous warning.
   */
  public async switchMode(
    userId: string,
    userEmail: string,
    targetMode: TradingMode,
    _confirmationText?: string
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

    this.mode = targetMode;
    this.lastTransitionTs = Date.now();
    okxWs.updateSubscriptions(this.mode, this.watchlist, this.config.executionTimeframe);

    await this.recordAudit(
      userId,
      userEmail,
      'MODE_SWITCH',
      `Cambio de entorno a modo ${targetMode.toUpperCase()} (Modo Autónomo Desatendido)`
    );
    await this.log(
      'WARN',
      'BotEngine',
      targetMode === 'live'
        ? 'Modo cambiado a REAL (LIVE): El modo autónomo en cuenta real operará con tu dinero sin pedir permiso. Asegúrate de haber probado en Demo.'
        : 'Modo de operación cambiado a DEMO (Header x-simulated-trading: 1 ACTIVO).'
    );
    await this.persistState();
    this.broadcastSnapshot();

    return {
      ok: true,
      message:
        targetMode === 'live'
          ? 'Modo cambiado a REAL. El modo autónomo en cuenta real operará con tu dinero sin pedir permiso. Asegúrate de haber probado en Demo.'
          : 'Modo cambiado a DEMO correctamente.',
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

  /**
   * Applies one of the 3 predefined Risk Profiles (Conservador, Normal, Arriesgado),
   * updates strategy.config parameters in Upstash, logs the event, and notifies Telegram:
   * "⚙️ Perfil de riesgo cambiado a [Perfil]"
   */
  public async applyRiskProfile(
    userId: string,
    userEmail: string,
    profile: RiskProfile
  ): Promise<{ ok: boolean; profile: RiskProfile; config: StrategyConfig; message: string }> {
    const profileDef = RISK_PROFILES[profile];
    if (!profileDef) {
      return {
        ok: false,
        profile: this.config.riskProfile || 'normal',
        config: this.config,
        message: 'Perfil de riesgo no válido.',
      };
    }

    this.activeUserId = userId;
    this.activeUserEmail = userEmail;
    this.config = await upstash.updateUserStrategyConfig(userId, profileDef.config);
    const msg = `⚙️ Perfil de riesgo cambiado a ${profileDef.label}`;

    await this.recordAudit(
      userId,
      userEmail,
      'RISK_PROFILE_CHANGE',
      `${msg} (Riesgo: ${profileDef.config.riskPercent}%, Max Posiciones: ${profileDef.config.maxTotalOpenPositions}, SL: ${profileDef.config.stopLossPercent}%, TP: ${profileDef.config.takeProfitPercent}%)`
    );
    await this.log('INFO', 'RiskProfile', msg);
    const tgRes = await telegramNotifier.notifyRiskProfileChange(userId, profileDef.label);
    this.broadcastSnapshot();

    return {
      ok: true,
      profile,
      config: this.config,
      message: tgRes.sent ? `${msg} · Notificación enviada a Telegram` : msg,
    };
  }

  public async getWatchlist(
    userId?: string
  ): Promise<{ watchlist: string[]; activeInstId: string }> {
    const uid = userId || this.activeUserId;
    this.watchlist = await upstash.getWatchlist(uid);
    if (this.watchlist.length > 0 && !this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }
    return { watchlist: this.watchlist, activeInstId: this.activeInstId };
  }

  public async updateWatchlist(
    userId: string,
    userEmail: string,
    instIds: string[],
    activeInstId?: string
  ): Promise<{ watchlist: string[]; activeInstId: string }> {
    this.watchlist = await upstash.saveWatchlist(userId, instIds);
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

  public async getStatusSnapshot(
    preloadedBalance?: AccountBalance,
    userId?: string
  ): Promise<BotStatusSnapshot> {
    if (userId) {
      this.activeUserId = userId;
    }
    const openPositions = positionManager.getOpenPositions();
    const [balance, telegramConfigured, okxAccountConfig] = await Promise.all([
      preloadedBalance
        ? Promise.resolve(preloadedBalance)
        : okxRest.getAccountBalance(this.activeUserId, this.mode, openPositions),
      telegramNotifier.isConfigured(this.activeUserId),
      okxRest.getAccountConfig(this.activeUserId, this.mode),
    ]);
    const totalOpenRiskUsdt = openPositions.reduce(
      (sum, p) => sum + Math.abs(p.avgPx - p.stopLossPx) * p.sz * getContractValue(p.instId),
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
      telegramConfigured,
      autoStartOnBoot: process.env.AUTO_START_ON_BOOT === 'true',
      okxAccountConfig,
    };
  }

  public async getFullSnapshot(userId?: string, userEmail?: string) {
    if (userId) {
      this.activeUserId = userId;
    }
    if (userEmail) {
      this.activeUserEmail = userEmail;
    }

    // Rehydrate saved bot state, user preferences, and watchlist from Upstash so Vercel Serverless instances stay in sync
    const [savedState, savedUser, savedWatchlist] = await Promise.all([
      upstash.getBotState(),
      upstash.getUserById(this.activeUserId),
      upstash.getWatchlist(this.activeUserId),
    ]);
    
    if (savedWatchlist && savedWatchlist.length > 0) {
      this.watchlist = savedWatchlist;
    }
    
    if (savedState) {
      this.mode = savedState.mode || this.mode || 'demo';
      this.state = savedState.state || this.state;
      this.killReason = savedState.killReason;
      this.cooldownUntil = savedState.cooldownUntil;
      this.consecutiveLosses = savedState.consecutiveLosses || 0;
      this.activeInstId = savedState.activeInstId || this.activeInstId;
      
      // ✅ FIX: Forzar rehidratación de posiciones desde Upstash (fuente de verdad).
      // Eliminamos la condición "length === 0" para que las instancias "calientes" 
      // de Vercel no oculten las posiciones nuevas con datos viejos de su memoria.
      if (savedState.openPositions) {
        positionManager.setInitialPositions(savedState.openPositions);
      }
    }
    
    if (this.watchlist.length > 0 && !this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }
    
    // ✅ FIX: Esto ya hidrata el perfil de riesgo y la config guardada en el backend
    if (savedUser?.preferences) {
      this.config = { ...DEFAULT_STRATEGY_CONFIG, ...savedUser.preferences };
    }

    const openPositions = positionManager.getOpenPositions();
    const balance = await okxRest.getAccountBalance(this.activeUserId, this.mode, openPositions);
    const [status, recentLogs, recentOrders, dailyStats] = await Promise.all([
      this.getStatusSnapshot(balance, this.activeUserId),
      upstash.getRecentLogs(60),
      upstash.getRecentOrders(60),
      upstash.getDailyStats(),
    ]);
    
    return {
      status,
      balance,
      openPositions,
      config: this.config, // <-- Esto ahora llevará el perfil de riesgo correcto al frontend
      dailyStats,
      recentLogs,
      recentOrders,
    };
  }
    if (savedWatchlist && savedWatchlist.length > 0) {
      this.watchlist = savedWatchlist;
    }
    if (savedState) {
      this.mode = savedState.mode || this.mode || 'demo';
      this.state = savedState.state || this.state;
      this.killReason = savedState.killReason;
      this.cooldownUntil = savedState.cooldownUntil;
      this.consecutiveLosses = savedState.consecutiveLosses || 0;
      this.activeInstId = savedState.activeInstId || this.activeInstId;
      if (savedState.openPositions && positionManager.getOpenPositions().length === 0) {
        positionManager.setInitialPositions(savedState.openPositions);
      }
    }
    if (this.watchlist.length > 0 && !this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }
    if (savedUser?.preferences) {
      this.config = { ...DEFAULT_STRATEGY_CONFIG, ...savedUser.preferences };
    }

    const openPositions = positionManager.getOpenPositions();
    const balance = await okxRest.getAccountBalance(this.activeUserId, this.mode, openPositions);
    const [status, recentLogs, recentOrders, dailyStats] = await Promise.all([
      this.getStatusSnapshot(balance, this.activeUserId),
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
    if (level === 'ERROR') {
      void telegramNotifier.notify(
        this.activeUserId,
        'criticalError',
        `Error en ${component}`,
        message
      );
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
    upstash.flushSnapshotSync();
  }

  /**
   * Graceful Shutdown Handler (SIGTERM / SIGINT):
   * - Preserves RUNNING state in Upstash so that on reboot it resumes directly to RUNNING (Auto-Resume)
   * - Saves full state to Upstash (open positions, last processed timestamp)
   * - Closes OKX WebSocket and flushes Upstash store
   * - Records "SHUTDOWN" event in Audit Log and notifies Telegram
   */
  public async gracefulShutdown(signalName: string): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    await this.recordAudit(
      this.activeUserId,
      this.activeUserEmail,
      'SHUTDOWN',
      `Graceful shutdown iniciado por señal ${signalName}. Estado guardado en Upstash (${this.state}) para auto-reanudación.`
    );
    await this.log(
      'WARN',
      'Shutdown',
      `Señal ${signalName} recibida. Guardando estado (${this.state}) en Upstash y cerrando conexiones...`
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
