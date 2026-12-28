import { Server as SocketIOServer } from 'socket.io';
import {
  AccountBalance,
  AdaptiveBlockEntry,
  AuditEntry,
  BotState,
  BotStatusSnapshot,
  CalibrationRollbackCheckpoint,
  Candle,
  LogEntry,
  MarketRegime,
  OrderRecord,
  Position,
  RiskProfile,
  Sector,
  SelfAdaptationEvent,
  SelfAdaptationStatus,
  StrategyConfig,
  StrategyProposal,
  TradeEntryContext,
  TradingMode,
  WatchlistPairReview,
  WatchlistPairStatus,
  WatchlistReplacementSuggestion,
  WatchlistReviewReport,
  WeeklyHealthCheckProfileMetrics,
  WeeklyHealthCheckResult,
  WeeklyWalkForwardResult,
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
import {
  calculateATR,
  calculateEMA,
  calculatePercentileRank,
  calculateRSI,
} from '../strategy/indicators.js';
import { detectMarketRegime } from '../strategy/regimeDetector.js';
import { runWalkForwardValidation } from '../backtest/walkForward.js';
import { computeTradePerformanceBreakdown } from './performanceAnalytics.js';
import {
  evaluateAdaptiveEntryGuard,
  evaluateBoundedWalkForwardAutoApply,
  evaluateCalibrationRollback,
  getEffectiveSelfAdaptationMode,
  isSelfAdaptationActive,
  MIN_TRADES_FOR_HISTORY_RULES,
  selectBestStrategyFromHistory,
} from './selfAdaptation.js';
import { positionManager } from './positionManager.js';
import { strategyEngine } from './strategyEngine.js';
import { orderExecutor } from './orderExecutor.js';
import { riskGuard } from './riskGuard.js';
import { riskManager } from './riskManager.js';
import { killSwitchMonitor } from './killSwitch.js';

const TIMEFRAME_MINUTES: Record<string, number> = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '1H': 60,
  '4H': 240,
  '1D': 1440,
};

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
  private lastAutoAdjustTs = 0;
  private lastAutoAdjustRegime: MarketRegime | null = null;
  private lastHealthCheckTs: number | null = null;
  private healthCheckCandleCache: Map<string, { ts: number; candles: Candle[] }> = new Map();
  private lastWatchlistReviewTs: number | null = null;
  private watchlistReviewCandleCache: Map<string, { ts: number; candles: Candle[] }> = new Map();
  private lastWeeklyWalkForwardTs: number | null = null;
  private balanceRetryTimer: NodeJS.Timeout | null = null;
  private lastBalanceFallbackLogTs = 0;
  private isShuttingDown = false;

  public attachSocketServer(io: SocketIOServer): void {
    this.io = io;
    io.on('connection', async (socket) => {
      const snapshot = await this.getFullSnapshot(undefined, undefined, true);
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

    const user = await upstash.getUserById(defaultUserId, true);
    if (user?.preferences) {
      this.config = { ...DEFAULT_STRATEGY_CONFIG, ...user.preferences };
    }
    this.watchlist = await upstash.getWatchlist(defaultUserId, true);
    if (this.watchlist.length > 0 && !this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }

    const autoStartOnBoot =
      autoStartEnv &&
      process.env.AUTO_START_ON_BOOT !== 'false' &&
      this.config.autonomousMode !== false;
    const saved = await upstash.getBotState(true);
    if (saved) {
      this.mode = saved.mode || 'demo';
      this.killReason = saved.killReason;
      this.cooldownUntil = saved.cooldownUntil;
      this.consecutiveLosses = saved.consecutiveLosses || 0;
      this.lastTransitionTs = saved.lastTransition || Date.now();
      this.lastActivationTs = saved.lastActivation;
      this.lastProcessedCandleTs = saved.lastProcessedCandleTs;
      this.activeInstId = saved.activeInstId || this.activeInstId;
      this.lastAutoAdjustTs = saved.lastAutoAdjustTs || this.lastAutoAdjustTs;
      this.lastAutoAdjustRegime = saved.lastAutoAdjustRegime || this.lastAutoAdjustRegime;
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
    okxWs.start(this.mode, this.watchlist, this.config.executionTimeframe || '5m');

    await this.persistState();

    // Run initial OKX position reconciliation and candle pre-warming (without Telegram boot spam on serverless cold starts)
    void (async () => {
      try {
        await this.reconcilePositionsWithOkx();
        await Promise.all(
          this.watchlist.map((pair) =>
            strategyEngine.ensurePairInitialized(
              pair,
              this.config.executionTimeframe || '5m',
              this.config.confirmationTimeframe || '1H'
            )
          )
        );
        this.broadcastSnapshot();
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
    const prevExecTf = this.config.executionTimeframe || '5m';
    const prevConfTf = this.config.confirmationTimeframe || '1H';
    const [user, freshWatchlist, saved] = await Promise.all([
      upstash.getUserById(this.activeUserId, true),
      upstash.getWatchlist(this.activeUserId, true),
      upstash.getBotState(true),
    ]);
    if (user?.preferences) {
      this.config = { ...DEFAULT_STRATEGY_CONFIG, ...user.preferences };
      const nextExecTf = this.config.executionTimeframe || '5m';
      const nextConfTf = this.config.confirmationTimeframe || '1H';
      if (prevExecTf !== nextExecTf || prevConfTf !== nextConfTf) {
        strategyEngine.invalidateCandleCache();
      }
    }
    this.watchlist = freshWatchlist;
    if (this.watchlist.length > 0 && !this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }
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
      this.lastAutoAdjustTs = saved.lastAutoAdjustTs || this.lastAutoAdjustTs;
      this.lastAutoAdjustRegime = saved.lastAutoAdjustRegime || this.lastAutoAdjustRegime;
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

    // Always reconcile open positions with OKX before evaluating signals so cold starts or native TP/SL closes stay 100% synced
    if (this.state === 'RUNNING' || this.state === 'PAUSED') {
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

    // 1.5 Autonomous 4H Risk Profile Adjustment (runs once every 24h or upon drastic regime shift when enabled)
    if (this.config.autoAdjustRiskProfile && (this.state === 'RUNNING' || this.state === 'PAUSED')) {
      try {
        await this.autoAdjustRiskProfile();
      } catch (err) {
        await this.log('WARN', 'AutoRiskAdjust', `Error en auto-ajuste de perfil: ${(err as Error).message}`);
      }
    }

    // 1.6 Silent Weekly Health Check (Mondays 8:00 AM Colombia or every 7 days; never mutates params)
    try {
      await this.weeklyHealthCheck(false);
    } catch (err) {
      await this.log('WARN', 'WeeklyHealthCheck', `Error en health check semanal: ${(err as Error).message}`);
    }

    // 1.7 Weekly Watchlist Review (Sundays 8:00 PM Colombia or every 7 days; never mutates watchlist)
    try {
      await this.weeklyWatchlistReview(false);
    } catch (err) {
      await this.log('WARN', 'WatchlistReview', `Error en revisión semanal de watchlist: ${(err as Error).message}`);
    }

    // 1.8 Weekly Walk-Forward Calibration (Sundays 9:00 PM Colombia or every 7 days)
    try {
      await this.weeklyWalkForwardCalibration(false);
    } catch (err) {
      await this.log(
        'WARN',
        'WeeklyWalkForward',
        `Error en calibración Walk-Forward semanal: ${(err as Error).message}`
      );
    }

    // 1.9 Monitor post-calibration performance & execute automatic rollback if needed
    if (isSelfAdaptationActive(this.config, this.mode)) {
      try {
        await this.checkAndRunCalibrationRollback();
      } catch (err) {
        await this.log(
          'WARN',
          'SelfAdaptation',
          `Error verificando rollback automático: ${(err as Error).message}`
        );
      }
    }

    let traded = false;
    const actionDetails: string[] = [];

    // 2. Backfill historical candles for pairs with <50 closed candles (max 3 OKX calls/tick), then poll & evaluate
    if (this.state === 'RUNNING' || this.state === 'PAUSED') {
      const execTf = this.config.executionTimeframe || '5m';
      const confTf = this.config.confirmationTimeframe || '1H';

      const backfillRes = await strategyEngine.backfillWatchlistCandles({
        watchlist: this.watchlist,
        executionTimeframe: execTf,
        config: this.config,
        maxCalls: 3,
        onLog: async (msg) => {
          await this.log('INFO', 'StrategyEngine', msg);
        },
      });
      const deferredSet = new Set(backfillRes.deferredPairs);
      const pollablePairs = this.watchlist.filter((id) => !deferredSet.has(id));
      const latestCandles =
        pollablePairs.length > 0
          ? await okxWs.pollLatestCandlesOnce(pollablePairs, execTf)
          : new Map<string, Candle>();

      const livePxByPair = new Map<string, number>();
      if (positionManager.getOpenPositions().length > 0) {
        try {
          const liveTickers = await okxRest.getSwapTickers24h(true);
          for (const t of liveTickers) {
            livePxByPair.set(t.instId, t.lastPx);
          }
        } catch {
          // Fallback to candle close if live ticker fetch fails
        }
      }

      for (const instId of this.watchlist) {
        await this.log('INFO', 'CronTick', `Evaluando ${instId}...`);

        const isDeferred = deferredSet.has(instId);
        const candles = await strategyEngine.ensurePairInitialized(instId, execTf, confTf, {
          skipExecOkxFetchIfInsufficient: isDeferred,
          config: this.config,
        });
        const latestCandle =
          latestCandles.get(instId) ||
          (candles.length > 0 ? candles[candles.length - 1] : null);

        if (!latestCandle) {
          const livePxOnly = livePxByPair.get(instId);
          if (livePxOnly && positionManager.getPositionByInstId(instId)) {
            const liveTickRes = await positionManager.evaluatePriceTick({
              userId: this.activeUserId,
              instId,
              markPx: livePxOnly,
              config: this.config,
            });
            for (const stopLog of liveTickRes.updatedStopLogs) {
              await this.log('INFO', 'PositionManager', stopLog);
            }
          }
          await this.log(
            'INFO',
            'CronTick',
            `${instId}: HOLD (razón: ${
              isDeferred
                ? 'Esperando siguiente tick para completar relleno de velas históricas (límite 3 llamadas/tick)'
                : 'Sin velas disponibles'
            })`
          );
          continue;
        }

        strategyEngine.ingestCandle(instId, latestCandle);
        this.lastProcessedCandleTs = Date.now();

        // Evaluate open positions for SL/TP/Break-Even/Trailing Stop using live mark/last price
        const tickRes = await positionManager.evaluatePriceTick({
          userId: this.activeUserId,
          instId,
          markPx: livePxByPair.get(instId) ?? latestCandle.c,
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
          const evalRes = await this.evaluateAndExecuteOnClosedCandle(
            instId,
            latestCandle.ts,
            true,
            isDeferred
          );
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
    let positionsChanged = false;
    let recentOrdersForDedup: OrderRecord[] | null = null;

    // 1. Keep ONLY positions that actually exist on OKX; if closed natively on OKX (TP/SL/manual), record P&L, order & alert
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
        positionsChanged = true;
        if (!recentOrdersForDedup) {
          recentOrdersForDedup = await upstash.getRecentOrders(40, true);
        }

        const expectedCloseClOrdId = `CL-${local.clOrdId}`.slice(0, 32);
        const closeSide: 'buy' | 'sell' = local.side === 'long' ? 'sell' : 'buy';
        const alreadyRecorded = recentOrdersForDedup.some(
          (o) =>
            o.clOrdId === expectedCloseClOrdId ||
            (o.instId === local.instId &&
              o.posSide === local.side &&
              o.side === closeSide &&
              o.createdAt >= local.openedAt - 5_000 &&
              (o.ordId.startsWith('CLOSE-') || (o.pnl !== undefined && o.pnl !== 0)))
        );

        if (!alreadyRecorded) {
          const okxClose = await okxRest.getLatestClosedPositionPnl(
            this.activeUserId,
            this.mode,
            local.instId,
            local.side,
            local.openedAt
          );
          const instInfo = await okxRest.getInstrumentInfo(local.instId);
          const ctVal = instInfo.ctVal || getContractValue(local.instId);
          const exitPx = okxClose.exitPx || local.markPx || local.avgPx;
          const baseSz = local.sz * ctVal;
          const estimatedPnl =
            local.side === 'long'
              ? (exitPx - local.avgPx) * baseSz
              : (local.avgPx - exitPx) * baseSz;
          const roundTripFee =
            okxClose.fee !== undefined
              ? Math.abs(okxClose.fee)
              : Number(((baseSz * local.avgPx + baseSz * exitPx) * 0.0005).toFixed(4));
          const pnlUsdt = Number(
            (okxClose.pnlUsdt !== undefined
              ? okxClose.pnlUsdt
              : estimatedPnl - roundTripFee
            ).toFixed(4)
          );
          const pnlPercent = Number(
            (
              local.avgPx > 0
                ? local.side === 'long'
                  ? ((exitPx - local.avgPx) / local.avgPx) * 100
                  : ((local.avgPx - exitPx) / local.avgPx) * 100
                : 0
            ).toFixed(2)
          );

          const reachedTp =
            local.takeProfitPx > 0 &&
            (local.side === 'long'
              ? exitPx >= local.takeProfitPx * 0.9985
              : exitPx <= local.takeProfitPx * 1.0015);
          const reachedSl =
            local.stopLossPx > 0 &&
            (local.side === 'long'
              ? exitPx <= local.stopLossPx * 1.0015
              : exitPx >= local.stopLossPx * 0.9985);
          const closeReason = reachedTp
            ? 'Take-Profit ejecutado en OKX'
            : reachedSl
            ? local.trailingActivated
              ? 'Trailing Stop ejecutado en OKX'
              : local.breakEvenActivated
              ? 'Break-Even ejecutado en OKX'
              : 'Stop-Loss ejecutado en OKX'
            : 'Cierre manual o externo en OKX';

          const closedAt = okxClose.closedAt || Date.now();
          const closeOrder: OrderRecord = {
            ordId: okxClose.ordId || `CLOSE-${Date.now().toString(36).toUpperCase()}`,
            clOrdId: expectedCloseClOrdId,
            instId: local.instId,
            side: closeSide,
            posSide: local.side,
            ordType: 'market',
            sz: local.sz,
            px: exitPx,
            entryPx: local.avgPx,
            state: 'filled',
            pnl: pnlUsdt,
            pnlPercent,
            fee: roundTripFee,
            netPnlAfterFees: pnlUsdt,
            durationMs: Math.max(0, closedAt - local.openedAt),
            marketRegime: local.entryContext?.regime,
            riskProfile: local.entryContext?.riskProfile,
            timeframe: local.entryContext?.timeframe,
            entryContext: local.entryContext,
            reason: closeReason,
            mode: local.mode,
            strategyId: local.strategyId,
            createdAt: closedAt,
          };

          await upstash.pushOrder(closeOrder);
          recentOrdersForDedup.unshift(closeOrder);

          const bal = await okxRest.getAccountBalance(
            this.activeUserId,
            this.mode,
            reconciled,
            false
          );
          await upstash.updateDailyStats(
            pnlUsdt,
            pnlUsdt >= 0,
            pnlPercent < 0 ? Math.abs(pnlPercent) : 0,
            bal.totalEqUsdt || 0,
            local.mode
          );
          await upstash.updateCumulativeStats(local.mode, pnlUsdt, pnlUsdt >= 0, {
            ordId: closeOrder.ordId,
            instId: closeOrder.instId,
            side: closeOrder.side,
            createdAt: closeOrder.createdAt,
          });
          okxRest.invalidateBalanceCache();

          if (pnlUsdt < 0) {
            this.consecutiveLosses += 1;
          } else {
            this.consecutiveLosses = 0;
          }

          await this.log(
            pnlUsdt >= 0 ? 'SIGNAL' : 'WARN',
            'Reconciliation',
            `${closeReason}: ${local.instId} (${local.side.toUpperCase()}) cerrado en OKX @ ${exitPx} | P&L: ${
              pnlUsdt >= 0 ? '+' : ''
            }${pnlUsdt} USDT (${pnlPercent}%)`
          );
          await telegramNotifier.notify(
            this.activeUserId,
            'tradeClose',
            `Posición Cerrada en OKX (${local.instId})`,
            `Par: ${local.instId}\nLado: ${local.side.toUpperCase()}\nMotivo: ${closeReason}\nPrecio Salida: ${exitPx}\nP&L Realizado: ${
              pnlUsdt >= 0 ? '+' : ''
            }${pnlUsdt} USDT (${pnlPercent >= 0 ? '+' : ''}${pnlPercent}%)`
          );
        } else {
          await this.log(
            'WARN',
            'Reconciliation',
            `Posición ${local.instId} (${local.side.toUpperCase()}) eliminada de la app porque NO existe abierta en OKX.`
          );
        }
      }
    }

    // 2. Add positions that exist on OKX but were not yet in the app's table
    for (const ex of exchangeData.positions) {
      const existsLocally = reconciled.some(
        (loc) => loc.instId === ex.instId && loc.side === ex.posSide
      );
      if (!existsLocally) {
        positionsChanged = true;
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
    this.lastReconcileTs = Date.now();
    if (!skipPersist || positionsChanged) {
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
    skipPersist = false,
    skipOkxBackfill = false
  ): Promise<{ executed: boolean; message: string; order?: OrderRecord }> {
    const balance = await okxRest.getAccountBalance(
      this.activeUserId,
      this.mode,
      positionManager.getOpenPositions()
    );
    if (balance.source === 'okx_api_error' && balance.totalEqUsdt <= 0) {
      return {
        executed: false,
        message: 'Sin balance conocido de OKX (error de conexión); omitiendo nuevas entradas hasta reconexión.',
      };
    }
    const openPosForPair = positionManager.getPositionByInstId(instId) || null;
    const selfAdaptActive = isSelfAdaptationActive(this.config, this.mode);
    const rawSwitchMode = this.config.strategySwitchMode || 'propose';
    const effectiveSwitchMode =
      rawSwitchMode === 'off'
        ? 'off'
        : rawSwitchMode === 'auto' || selfAdaptActive
        ? 'auto'
        : 'propose';

    const needsBreakdown =
      selfAdaptActive ||
      (effectiveSwitchMode !== 'off' &&
        instId === this.activeInstId &&
        positionManager.getOpenPositions().length === 0);
    const performanceBreakdown = needsBreakdown
      ? computeTradePerformanceBreakdown(await upstash.getRecentOrders(500), this.mode)
      : null;

    // Regime + Real-History Strategy Adaptation when no positions are open.
    if (
      effectiveSwitchMode !== 'off' &&
      instId === this.activeInstId &&
      positionManager.getOpenPositions().length === 0 &&
      Date.now() - this.lastStrategySwitchTs >= 15 * 60 * 1000
    ) {
      const detectedRegime = strategyEngine.getActiveRegime(instId);
      const histChoice =
        selfAdaptActive && performanceBreakdown
          ? selectBestStrategyFromHistory({
              breakdown: performanceBreakdown,
              detectedRegime,
              currentStrategyId: this.config.activeStrategyId,
            })
          : null;

      const regimeMap: Record<
        string,
        { id: StrategyConfig['activeStrategyId']; name: string } | undefined
      > = {
        TRENDING_UP: { id: 'ema_rsi', name: 'EMA(20/50) Crossover + RSI(14)' },
        TRENDING_DOWN: { id: 'ema_rsi', name: 'EMA(20/50) Crossover + RSI(14)' },
        RANGING: { id: 'mean_reversion', name: 'Bollinger + RSI Mean Reversion' },
        HIGH_VOLATILITY: { id: 'bollinger_trend', name: 'Bollinger Volatility Breakout' },
      };
      const fallbackRec = regimeMap[detectedRegime];
      const recommended = histChoice
        ? {
            id: histChoice.recommendedStrategyId,
            name: histChoice.recommendedName,
            source: 'real_history' as const,
            reason: histChoice.reason,
          }
        : fallbackRec
        ? {
            id: fallbackRec.id,
            name: fallbackRec.name,
            source: 'regime_map' as const,
            reason: `Régimen ${detectedRegime} en ${instId}`,
          }
        : undefined;

      if (recommended && recommended.id !== this.config.activeStrategyId) {
        this.lastStrategySwitchTs = Date.now();
        if (effectiveSwitchMode === 'auto') {
          const autoPropId = `AUTO-${Date.now().toString(36).toUpperCase()}`;
          await this.applyAutonomousStrategySwitch({
            userId: this.activeUserId,
            strategyId: recommended.id,
            strategyName: recommended.name,
            regime: detectedRegime,
            proposalId: autoPropId,
          });
          if (recommended.source === 'real_history') {
            await upstash.pushSelfAdaptationEvent(this.mode, {
              id: `SAE-${Date.now().toString(36).toUpperCase()}`,
              ts: Date.now(),
              mode: this.mode,
              type: 'strategy_switch',
              summary: recommended.reason,
            });
          }
          await telegramNotifier.notifyAutonomousStrategySwitch(
            this.activeUserId,
            recommended.name,
            detectedRegime
          );
        } else {
          // Propose-only mode: avoid duplicate spam if a pending proposal already matches strategy+regime
          const existingProposals = await upstash.getProposals(this.activeUserId);
          const alreadyPendingOrRecent = existingProposals.some(
            (p) =>
              p.type === 'strategy_switch' &&
              p.recommendedStrategyId === recommended.id &&
              p.regime === detectedRegime &&
              (p.status === 'pending' || Date.now() - p.createdAt < 6 * 3600_000)
          );
          if (!alreadyPendingOrRecent) {
            const propId = `STRAT-${Date.now().toString(36).toUpperCase()}`;
            const pendingProposal: StrategyProposal = {
              id: propId,
              type: 'strategy_switch',
              createdAt: Date.now(),
              status: 'pending',
              instId,
              timeframe: this.config.executionTimeframe || '5m',
              regime: detectedRegime,
              recommendedStrategyId: recommended.id,
              proposedParams: {
                activeStrategyId: recommended.id,
              },
              metrics: {
                profitFactor: 0,
                maxDrawdownPercent: 0,
                sharpeRatio: 0,
                winratePercent: 0,
                totalTrades: 0,
                netPnlPercent: 0,
              },
              reason: `💡 Régimen ${detectedRegime} detectado en ${instId}: se sugiere cambiar a ${recommended.name}. Requiere aprobación manual.`,
            };
            await upstash.addProposal(this.activeUserId, pendingProposal);
            await this.recordAudit(
              this.activeUserId,
              this.activeUserEmail,
              'STRATEGY_SWITCH_PROPOSED',
              `Propuesta ${propId}: ${recommended.name} por régimen ${detectedRegime} en ${instId}`
            );
            await this.log('SIGNAL', 'MetaController', pendingProposal.reason);
            await telegramNotifier.notifyStrategySwitchProposal(
              this.activeUserId,
              instId,
              recommended.name,
              detectedRegime,
              propId
            );
          }
        }
      }
    }

    const signal = await strategyEngine.evaluatePair({
      instId,
      config: this.config,
      openPositionForPair: openPosForPair,
      balanceUsdt: balance.availEqUsdt,
      skipOkxBackfill,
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
      // 0. Adaptive Self-Filter on proven losing pairs or strategy+regime combos (>=10 real trades)
      if (selfAdaptActive && performanceBreakdown) {
        const entryRegimeCheck = strategyEngine.getActiveRegime(instId);
        const existingBlocks = await upstash.getAdaptiveBlocks(this.mode);
        const adaptGuard = evaluateAdaptiveEntryGuard({
          breakdown: performanceBreakdown,
          instId,
          strategyId: this.config.activeStrategyId,
          regime: entryRegimeCheck,
          blocks: existingBlocks,
        });

        if (
          adaptGuard.newlyTriggered.length > 0 ||
          adaptGuard.updatedBlocks.length !== existingBlocks.length
        ) {
          await upstash.saveAdaptiveBlocks(this.mode, adaptGuard.updatedBlocks);
        }

        for (const blk of adaptGuard.newlyTriggered) {
          await this.log('RISK', 'SelfAdaptation', blk.reason);
          await this.recordAudit(
            this.activeUserId,
            this.activeUserEmail,
            'ADAPTIVE_BLOCK_TRIGGERED',
            blk.reason
          );
          await upstash.pushSelfAdaptationEvent(this.mode, {
            id: `SAE-${Date.now().toString(36).toUpperCase()}`,
            ts: Date.now(),
            mode: this.mode,
            type: 'block',
            summary: blk.reason,
          });
          await telegramNotifier.notifyAdaptiveBlockTriggered({
            userId: this.activeUserId,
            mode: this.mode,
            reason: blk.reason,
          });
        }

        if (!adaptGuard.allowed) {
          return {
            executed: false,
            message: adaptGuard.reason || 'Entrada pausada por filtro adaptativo.',
          };
        }
      }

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

      const openPosList = positionManager.getOpenPositions();
      const [candidateInst, ...openInstInfos] = await Promise.all([
        okxRest.getInstrumentInfo(instId),
        ...openPosList.map((p) => okxRest.getInstrumentInfo(p.instId)),
      ]);
      const ctValByInstId: Record<string, number> = {};
      for (const info of openInstInfos) {
        ctValByInstId[info.instId] = info.ctVal;
      }

      // 2. Validate Account & Margin Safety (RiskGuard)
      const guardCheck = riskGuard.validateOrderSafety({
        mode: this.mode,
        config: this.config,
        balance,
        openPositions: openPosList,
        instId,
        ctVal: candidateInst.ctVal,
        ctValByInstId,
        entryPx: signal.entryPx,
        stopLossPx: signal.stopLossPx,
        sz: signal.sz,
      });

      if (!guardCheck.allowed) {
        await this.log('RISK', 'RiskGuard', guardCheck.reason || 'Rechazado por RiskGuard');
        return { executed: false, message: guardCheck.reason || 'Rechazado por RiskGuard' };
      }

      const entryRegime = strategyEngine.getActiveRegime(instId);
      const emaSlowVal = signal.indicators?.emaSlowCurr || 0;
      const emaFastVal = signal.indicators?.emaFastCurr || 0;
      const emaDistancePercent =
        emaSlowVal > 0 ? Number((Math.abs((emaFastVal - emaSlowVal) / emaSlowVal) * 100).toFixed(3)) : undefined;
      const entryContext: TradeEntryContext = {
        regime: entryRegime,
        riskProfile: this.config.riskProfile || 'normal',
        timeframe: this.config.executionTimeframe || '5m',
        rsi: signal.indicators?.rsiCurr,
        emaFast: emaFastVal || undefined,
        emaSlow: emaSlowVal || undefined,
        emaDistancePercent,
        atrPercentile: signal.indicators?.atrPercentile,
        fundingRate: signal.indicators?.fundingRate,
        stopLossPercent: this.config.stopLossPercent,
        takeProfitPercent: this.config.takeProfitPercent,
      };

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
        marketRegime: entryRegime,
        riskProfile: entryContext.riskProfile,
        timeframe: entryContext.timeframe,
        entryContext,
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
          entryContext,
        });

        await this.reconcilePositionsWithOkx(skipPersist);

        const slLabel =
          execRes.order.stopLossPx && execRes.order.stopLossPx > 0
            ? String(execRes.order.stopLossPx)
            : 'NO CONFIRMADO EN OKX';
        const tpLabel =
          execRes.order.takeProfitPx && execRes.order.takeProfitPx > 0
            ? String(execRes.order.takeProfitPx)
            : 'NO CONFIRMADO EN OKX';

        const msg = `Orden ${signal.side.toUpperCase()} ejecutada (filled) en OKX (${instId}): ordId=${
          execRes.order.ordId
        } | sz=${execRes.order.sz} @ ${execRes.order.px || signal.entryPx} | SL=${slLabel} | TP=${tpLabel}`;
        await this.log(
          slLabel === 'NO CONFIRMADO EN OKX' || tpLabel === 'NO CONFIRMADO EN OKX'
            ? 'WARN'
            : 'SIGNAL',
          'OrderExecutor',
          msg
        );
        await telegramNotifier.notify(
          this.activeUserId,
          'tradeOpen',
          `Apertura de Posición ${signal.side.toUpperCase()} (${instId})`,
          `Par: ${instId}\nLado: ${signal.side.toUpperCase()}\nPrecio Entrada: ${
            execRes.order.px || signal.entryPx
          }\nTamaño: ${execRes.order.sz} contratos\nSL: ${slLabel} | TP: ${tpLabel}\nModo: ${this.mode.toUpperCase()}`
        );
        if (!skipPersist) {
          await this.persistState();
          this.broadcastSnapshot();
        }
        return { executed: true, message: msg, order: execRes.order };
      } else if (execRes.alreadyProcessedOnCandle) {
        const dupMsg = execRes.error || 'Señal ya ejecutada previamente en esta vela.';
        await this.log('INFO', 'OrderExecutor', dupMsg);
        return { executed: false, message: dupMsg };
      } else if (execRes.skippedInstrumentUnavailable) {
        const skipMsg =
          execRes.error ||
          `Par ${instId} no disponible en OKX ${this.mode.toUpperCase()}; omitiendo entrada.`;
        await this.log('WARN', 'OrderExecutor', skipMsg);
        return { executed: false, message: skipMsg };
      } else {
        const rawErr = execRes.error || 'Error enviando orden a OKX';
        this.lastError = rawErr.includes(instId)
          ? rawErr
          : `[${instId} ${signal.side.toUpperCase()}] ${rawErr}`;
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
      this.config.executionTimeframe || '5m',
      this.config.confirmationTimeframe || '1H'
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

      const manualSlLabel =
        execRes.order.stopLossPx && execRes.order.stopLossPx > 0
          ? String(execRes.order.stopLossPx)
          : 'NO CONFIRMADO EN OKX';
      const manualTpLabel =
        execRes.order.takeProfitPx && execRes.order.takeProfitPx > 0
          ? String(execRes.order.takeProfitPx)
          : 'NO CONFIRMADO EN OKX';

      const msg = `Orden ${params.side.toUpperCase()} ejecutada (filled) en OKX (${
        params.instId
      }): ordId=${execRes.order.ordId} | sz=${execRes.order.sz} (lotSz=${instrument.lotSz}) @ ${
        execRes.order.px || currentPrice
      } | tdMode=${tdMode} | SL=${manualSlLabel} | TP=${manualTpLabel}`;
      await this.log(
        manualSlLabel === 'NO CONFIRMADO EN OKX' || manualTpLabel === 'NO CONFIRMADO EN OKX'
          ? 'WARN'
          : 'SIGNAL',
        'OrderExecutor',
        msg
      );
      await telegramNotifier.notify(
        params.userId,
        'tradeOpen',
        `Apertura de Posición ${params.side.toUpperCase()} (${params.instId})`,
        `Par: ${params.instId}\nLado: ${params.side.toUpperCase()}\nPrecio Entrada: ${
          execRes.order.px || currentPrice
        }\nTamaño: ${execRes.order.sz} contratos\nMargen: ${tdMode.toUpperCase()}\nSL: ${manualSlLabel} | TP: ${manualTpLabel}\nModo: ${this.mode.toUpperCase()}`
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
        await this.notifyTelegramSafely(
          this.activeUserId,
          'lifecycle',
          'Cooldown Finalizado — Bot Reanudado (RUNNING)',
          `Modo: ${this.mode.toUpperCase()} | El periodo de enfriamiento terminó y el bot volvió a RUNNING automáticamente.`
        );
      } else {
        await this.log(
          'WARN',
          'BotEngine',
          'Cooldown de pérdidas consecutivas finalizado. Esperando confirmación manual (START) para volver a RUNNING.'
        );
        await this.notifyTelegramSafely(
          this.activeUserId,
          'lifecycle',
          'Cooldown Finalizado — Esperando START Manual',
          `Modo: ${this.mode.toUpperCase()} | El cooldown terminó, pero el bot permanece en PAUSED hasta que pulses START manualmente.`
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
    if (balance.source === 'okx_api_error') {
      const knownBal = balance.availEqUsdt > 0 ? balance.availEqUsdt : balance.totalEqUsdt;
      const warnMsg = `[KillSwitch] No se pudo leer balance de OKX, usando último conocido: ${knownBal.toFixed(
        2
      )} USDT`;
      console.warn(warnMsg);
      const now = Date.now();
      if (now - this.lastBalanceFallbackLogTs >= 5 * 60_000) {
        this.lastBalanceFallbackLogTs = now;
        await this.log(
          'WARN',
          'KillSwitch',
          `${warnMsg}${balance.error ? ` (${balance.error})` : ''}. Reintentando conexión en 5 min.`
        );
      }
      this.scheduleBalanceReconnectRetry();
    } else {
      this.clearBalanceReconnectRetry();
    }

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
      const detailedReason =
        decision.ruleNumber === 4 && this.lastError
          ? `${decision.reason} Último error: ${this.lastError.slice(0, 300)}`
          : decision.reason;
      await this.triggerKillSwitch(detailedReason, skipPersist);
    } else if (
      decision.action === 'PAUSE_COOLDOWN' &&
      decision.reason &&
      this.state === 'RUNNING'
    ) {
      this.state = 'PAUSED';
      this.lastTransitionTs = Date.now();
      this.cooldownUntil = Date.now() + (decision.cooldownDurationMs || 4 * 3600 * 1000);
      await this.log('RISK', 'KillSwitch', decision.reason);
      await this.notifyTelegramSafely(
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

  private clearBalanceReconnectRetry(): void {
    if (this.balanceRetryTimer) {
      clearTimeout(this.balanceRetryTimer);
      this.balanceRetryTimer = null;
    }
  }

  private scheduleBalanceReconnectRetry(): void {
    if (this.isShuttingDown || process.env.VERCEL || this.balanceRetryTimer) return;
    this.balanceRetryTimer = setTimeout(() => {
      this.balanceRetryTimer = null;
      if (this.isShuttingDown || (this.state !== 'RUNNING' && this.state !== 'PAUSED')) return;
      void (async () => {
        try {
          const retryBal = await okxRest.getAccountBalance(
            this.activeUserId,
            this.mode,
            positionManager.getOpenPositions(),
            true
          );
          if (retryBal.source === 'okx_api') {
            await this.log(
              'INFO',
              'KillSwitch',
              `[KillSwitch] Conexión con OKX restablecida. Balance actual: ${retryBal.availEqUsdt.toFixed(
                2
              )} USDT.`
            );
            this.broadcastSnapshot();
          }
          await this.periodicRiskAndHealthCheck();
        } catch {
          this.scheduleBalanceReconnectRetry();
        }
      })();
    }, 5 * 60_000);
  }

  private async notifyTelegramSafely(
    userId: string,
    eventType: Parameters<typeof telegramNotifier.notify>[1],
    title: string,
    details: string
  ): Promise<void> {
    const res = await telegramNotifier.notify(userId, eventType, title, details);
    if (!res.sent && res.reason) {
      await this.log(
        'WARN',
        'Telegram',
        `No se envió alerta (${eventType} - ${title}): ${res.reason}`
      );
    }
  }

  public async triggerKillSwitch(reason: string, skipPersist = false): Promise<void> {
    this.state = 'KILLED';
    this.killReason = reason;
    this.lastTransitionTs = Date.now();
    await this.log('KILL', 'KillSwitch', reason);
    await this.notifyTelegramSafely(
      this.activeUserId,
      'killSwitch',
      'KILL SWITCH ACTIVADO — Parada de Emergencia',
      `Motivo: ${reason}\nModo: ${this.mode.toUpperCase()}\nEstado: KILLED (requiere reactivación manual explícita)`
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
    await this.notifyTelegramSafely(
      userId,
      'lifecycle',
      'Bot Iniciado (RUNNING)',
      `Estado: RUNNING | Modo: ${this.mode.toUpperCase()}\nOperador: ${userEmail}\nPares vigilados: ${this.watchlist.length} | Posiciones abiertas: ${positionManager.getOpenPositions().length}`
    );
    await this.persistState();
    this.broadcastSnapshot();
    return { ok: true, message: 'Bot en estado RUNNING. Evaluando estrategias en cada vela cerrada.' };
  }

  public async pauseBot(userId: string, userEmail: string): Promise<{ ok: boolean; message: string }> {
    if (this.state === 'KILLED') {
      return { ok: false, message: 'El bot está en estado KILLED.' };
    }
    this.activeUserId = userId;
    this.activeUserEmail = userEmail;
    this.state = 'PAUSED';
    this.lastTransitionTs = Date.now();
    await this.recordAudit(userId, userEmail, 'BOT_PAUSE', 'Bot pausado manualmente');
    await this.log(
      'WARN',
      'BotEngine',
      `Bot cambiado a PAUSED por ${userEmail}. No abrirá nuevas posiciones pero mantiene stops activos.`
    );
    await this.notifyTelegramSafely(
      userId,
      'lifecycle',
      'Bot Pausado (PAUSED)',
      `Estado: PAUSED | Modo: ${this.mode.toUpperCase()}\nOperador: ${userEmail}\nNo abrirá nuevas entradas, pero mantiene SL/TP activos en ${positionManager.getOpenPositions().length} posición(es).`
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
    this.activeUserId = userId;
    this.activeUserEmail = userEmail;
    this.state = 'STOPPED';
    this.lastTransitionTs = Date.now();
    await this.recordAudit(userId, userEmail, 'BOT_STOP', 'Bot detenido manualmente');
    await this.log('INFO', 'BotEngine', `Bot detenido (STOPPED) por ${userEmail}.`);
    await this.notifyTelegramSafely(
      userId,
      'lifecycle',
      'Bot Detenido (STOPPED)',
      `Estado: STOPPED | Modo: ${this.mode.toUpperCase()}\nOperador: ${userEmail}\nPosiciones abiertas en OKX: ${positionManager.getOpenPositions().length}`
    );
    await this.persistState();
    this.broadcastSnapshot();
    return { ok: true, message: 'Bot detenido (STOPPED).' };
  }

  public async resetKillSwitch(userId: string, userEmail: string): Promise<{ ok: boolean; message: string }> {
    const prevReason = this.killReason || 'Kill switch manual';
    this.activeUserId = userId;
    this.activeUserEmail = userEmail;
    this.state = 'STOPPED';
    this.killReason = null;
    this.lastError = null;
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
    await this.notifyTelegramSafely(
      userId,
      'lifecycle',
      'Kill Switch Reseteado (STOPPED)',
      `Estado actual: STOPPED | Modo: ${this.mode.toUpperCase()}\nOperador: ${userEmail}\nMotivo previo: ${prevReason}`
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

    this.activeUserId = userId;
    this.activeUserEmail = userEmail;
    this.state = 'KILLED';
    this.killReason = reason;
    this.lastTransitionTs = Date.now();

    await this.recordAudit(userId, userEmail, 'PANIC_BUTTON', reason);
    await this.log('KILL', 'PanicButton', reason);
    await this.notifyTelegramSafely(
      userId,
      'killSwitch',
      'BOTÓN DE PÁNICO EJECUTADO',
      `${reason}\nModo: ${this.mode.toUpperCase()}\nEstado: KILLED`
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
    okxWs.updateSubscriptions(
      this.mode,
      this.watchlist,
      this.config.executionTimeframe || '5m'
    );

    await this.recordAudit(
      userId,
      userEmail,
      'MODE_SWITCH',
      `Cambio de entorno a modo ${targetMode.toUpperCase()} (Modo Autónomo Desatendido)`
    );
    this.activeUserId = userId;
    this.activeUserEmail = userEmail;
    await this.log(
      'WARN',
      'BotEngine',
      targetMode === 'live'
        ? 'Modo cambiado a REAL (LIVE): El modo autónomo en cuenta real operará con tu dinero sin pedir permiso. Asegúrate de haber probado en Demo.'
        : 'Modo de operación cambiado a DEMO (Header x-simulated-trading: 1 ACTIVO).'
    );
    await this.notifyTelegramSafely(
      userId,
      'lifecycle',
      `Cambio de Entorno a ${targetMode.toUpperCase()}`,
      `Entorno activo: ${targetMode === 'live' ? 'REAL (LIVE - Dinero Real)' : 'DEMO (Simulado)'}\nOperador: ${userEmail}\nEstado del bot: ${this.state}`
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
    if (
      partial.activeStrategyId &&
      partial.activeStrategyId !== this.config.activeStrategyId &&
      positionManager.getOpenPositions().length > 0
    ) {
      return {
        ok: false,
        config: this.config,
        message: 'No se permite cambiar la estrategia activa mientras existan posiciones abiertas.',
      };
    }

    const prevExecTf = this.config.executionTimeframe || '5m';
    const prevConfTf = this.config.confirmationTimeframe || '1H';
    const nextExecTf = partial.executionTimeframe ?? prevExecTf;
    const nextConfTf = partial.confirmationTimeframe ?? prevConfTf;

    const execMinutes = TIMEFRAME_MINUTES[nextExecTf];
    const confMinutes = TIMEFRAME_MINUTES[nextConfTf];
    if (!execMinutes || !confMinutes || confMinutes < execMinutes) {
      return {
        ok: false,
        config: this.config,
        message: `El timeframe de confirmación (${nextConfTf}) debe ser mayor o igual al de ejecución (${nextExecTf}).`,
      };
    }

    const nextRsiBuy = Number(
      partial.rsiBuyThreshold ??
        partial.rsiShortMin ??
        this.config.rsiBuyThreshold ??
        this.config.rsiShortMin ??
        30
    );
    const nextRsiSell = Number(
      partial.rsiSellThreshold ??
        partial.rsiLongMax ??
        this.config.rsiSellThreshold ??
        this.config.rsiLongMax ??
        70
    );
    if (
      !Number.isFinite(nextRsiBuy) ||
      !Number.isFinite(nextRsiSell) ||
      nextRsiBuy < 1 ||
      nextRsiSell > 99 ||
      nextRsiBuy >= nextRsiSell
    ) {
      return {
        ok: false,
        config: this.config,
        message:
          'El RSI de compra (sobreventa) debe ser estrictamente menor que el RSI de venta (sobrecompra) entre 1 y 99.',
      };
    }

    const nextMinVolume =
      partial.minVolumeUsdt !== undefined ? Number(partial.minVolumeUsdt) : undefined;
    if (nextMinVolume !== undefined && (!Number.isFinite(nextMinVolume) || nextMinVolume < 0)) {
      return {
        ok: false,
        config: this.config,
        message: 'El volumen mínimo 24h (USDT) debe ser un número mayor o igual a 0.',
      };
    }

    const nextMinEmaDist =
      partial.minEmaDistancePercent !== undefined
        ? Number(partial.minEmaDistancePercent)
        : undefined;
    if (nextMinEmaDist !== undefined && (!Number.isFinite(nextMinEmaDist) || nextMinEmaDist < 0)) {
      return {
        ok: false,
        config: this.config,
        message: 'La distancia mínima EMA (%) debe ser un número mayor o igual a 0.',
      };
    }

    const sanitizedPartial: Partial<StrategyConfig> = { ...partial };
    if (partial.rsiBuyThreshold !== undefined) {
      sanitizedPartial.rsiBuyThreshold = nextRsiBuy;
      if (partial.rsiShortMin === undefined) sanitizedPartial.rsiShortMin = nextRsiBuy;
    }
    if (partial.rsiSellThreshold !== undefined) {
      sanitizedPartial.rsiSellThreshold = nextRsiSell;
      if (partial.rsiLongMax === undefined) sanitizedPartial.rsiLongMax = nextRsiSell;
    }
    if (nextMinVolume !== undefined) {
      sanitizedPartial.minVolumeUsdt = nextMinVolume;
    }
    if (nextMinEmaDist !== undefined) {
      sanitizedPartial.minEmaDistancePercent = nextMinEmaDist;
    }
    if (partial.strategySwitchMode !== undefined) {
      if (
        partial.strategySwitchMode !== 'auto' &&
        partial.strategySwitchMode !== 'propose' &&
        partial.strategySwitchMode !== 'off'
      ) {
        return {
          ok: false,
          config: this.config,
          message: 'strategySwitchMode debe ser auto, propose u off.',
        };
      }
      sanitizedPartial.strategySwitchMode = partial.strategySwitchMode;
    }
    if (partial.selfAdaptationMode !== undefined) {
      if (
        partial.selfAdaptationMode !== 'off' &&
        partial.selfAdaptationMode !== 'demo_only' &&
        partial.selfAdaptationMode !== 'demo_and_live'
      ) {
        return {
          ok: false,
          config: this.config,
          message: 'selfAdaptationMode debe ser off, demo_only o demo_and_live.',
        };
      }
      sanitizedPartial.selfAdaptationMode = partial.selfAdaptationMode;
    }

    // Guardamos en Upstash y actualizamos la memoria local
    this.config = await upstash.updateUserStrategyConfig(userId, sanitizedPartial);
    const timeframeChanged = nextExecTf !== prevExecTf || nextConfTf !== prevConfTf;
    if (timeframeChanged) {
      strategyEngine.invalidateCandleCache();
      await this.log(
        'INFO',
        'StrategyEngine',
        `Caché de velas invalidada por cambio de timeframe (${prevExecTf}/${prevConfTf} -> ${nextExecTf}/${nextConfTf}).`
      );
    }
    okxWs.updateSubscriptions(
      this.mode,
      this.watchlist,
      this.config.executionTimeframe || '5m'
    );

    await this.recordAudit(
      userId,
      userEmail,
      'STRATEGY_CONFIG_UPDATE',
      `${sourceLabel}: ${JSON.stringify(sanitizedPartial)}`
    );
    await this.log('INFO', 'StrategyConfig', `${sourceLabel} aplicada por ${userEmail}.`);

    if (sanitizedPartial.autoAdjustRiskProfile === true) {
      await this.autoAdjustRiskProfile(true);
    }

    this.broadcastSnapshot(true);

    return {
      ok: true,
      config: this.config, // ✅ Esto es lo que el frontend necesita recibir
      message: 'Configuración de estrategia y riesgo actualizada en Upstash Redis.',
    };
  }

  /**
   * Applies one of the 5 predefined Risk Profiles (Muy Conservador, Conservador, Normal, Arriesgado, Muy Arriesgado),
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
    this.broadcastSnapshot(true);

    return {
      ok: true,
      profile,
      config: this.config,
      message: tgRes.sent ? `${msg} · Notificación enviada a Telegram` : msg,
    };
  }

  /**
   * Autonomous Multi-Timeframe (4H) Risk Profile Auto-Adjustment:
   * - Executes at most once every 24 hours OR immediately if a drastic regime shift occurs.
   * - Analyzes the last 50 4H candles (using in-memory 1-hour cache) via ADX and EMA50/EMA200 distance.
   * - Maps Strong Trend -> Arriesgado / Muy Arriesgado, Weak/Lateral -> Conservador / Muy Conservador,
   *   Extreme Volatility -> Conservador.
   * - Updates Upstash automatically and sends Telegram notification if profile changes.
   */
  public async autoAdjustRiskProfile(force = false): Promise<{
    adjusted: boolean;
    skipped?: string;
    profile: RiskProfile;
    regime: MarketRegime;
    adx: number;
    emaSpreadPercent: number;
    reason?: string;
  }> {
    const currentProfile: RiskProfile = this.config.riskProfile || 'normal';
    if (!force && !this.config.autoAdjustRiskProfile) {
      return {
        adjusted: false,
        skipped: 'auto_adjust_disabled',
        profile: currentProfile,
        regime: this.lastAutoAdjustRegime || 'RANGING',
        adx: 0,
        emaSpreadPercent: 0,
      };
    }

    const trendTf = this.config.trendTimeframe || '4H';
    const candles4h = await strategyEngine.getTrendCandles(this.activeInstId, trendTf, 200);
    if (candles4h.length < 30) {
      return {
        adjusted: false,
        skipped: 'insufficient_4h_candles',
        profile: currentProfile,
        regime: this.lastAutoAdjustRegime || 'RANGING',
        adx: 0,
        emaSpreadPercent: 0,
      };
    }

    const recent50 = candles4h.slice(-50);
    const closesAll = candles4h.map((c) => c.c);
    const ema50Arr = calculateEMA(closesAll, 50);
    const ema200Arr = calculateEMA(closesAll, Math.min(200, closesAll.length));
    const lastIdx = closesAll.length - 1;
    const ema50Curr = ema50Arr[lastIdx] || closesAll[lastIdx];
    const ema200Curr = ema200Arr[lastIdx] || ema50Curr;
    const emaSpreadPercent =
      ema200Curr > 0
        ? Number((Math.abs((ema50Curr - ema200Curr) / ema200Curr) * 100).toFixed(2))
        : 0;

    const regimeAnalysis = detectMarketRegime(recent50);
    const atrArr = calculateATR(recent50, 14);
    const atrCurr = atrArr[atrArr.length - 1] || 0;
    const atrPercentile = calculatePercentileRank(atrArr, atrCurr);

    const isExtremeVolatility =
      regimeAnalysis.regime === 'HIGH_VOLATILITY' ||
      regimeAnalysis.bollingerBandwidth >= 6.0 ||
      (atrPercentile >= 95 && regimeAnalysis.bollingerBandwidth >= 3.5);

    const adx = regimeAnalysis.adx;
    const currentRegime: MarketRegime = isExtremeVolatility
      ? 'HIGH_VOLATILITY'
      : adx >= 23
      ? ema50Curr >= ema200Curr
        ? 'TRENDING_UP'
        : 'TRENDING_DOWN'
      : 'RANGING';

    const HOURS_24_MS = 24 * 60 * 60 * 1000;
    const timeElapsed = Date.now() - this.lastAutoAdjustTs >= HOURS_24_MS;
    const drasticRegimeShift =
      this.lastAutoAdjustRegime !== null && currentRegime !== this.lastAutoAdjustRegime;

    if (!force && this.lastAutoAdjustTs > 0 && !timeElapsed && !drasticRegimeShift) {
      return {
        adjusted: false,
        skipped: 'cooldown_24h_active',
        profile: currentProfile,
        regime: currentRegime,
        adx,
        emaSpreadPercent,
      };
    }

    let targetProfile: RiskProfile;
    let marketStateLabel: string;

    if (isExtremeVolatility) {
      targetProfile = 'conservador';
      marketStateLabel = 'con Volatilidad Extrema';
    } else if (adx >= 33 && emaSpreadPercent >= 3.5) {
      targetProfile = 'muy_arriesgado';
      marketStateLabel = ema50Curr >= ema200Curr ? 'Alcista' : 'Bajista';
    } else if (adx >= 25 || (adx >= 22 && emaSpreadPercent >= 2.0)) {
      targetProfile = 'arriesgado';
      marketStateLabel = ema50Curr >= ema200Curr ? 'Alcista' : 'Bajista';
    } else if (adx >= 20 && emaSpreadPercent >= 0.8) {
      targetProfile = 'normal';
      marketStateLabel = ema50Curr >= ema200Curr ? 'Alcista' : 'Bajista';
    } else if (adx < 15 && emaSpreadPercent < 0.6) {
      targetProfile = 'muy_conservador';
      marketStateLabel = 'Lateral';
    } else {
      targetProfile = 'conservador';
      marketStateLabel = 'Lateral';
    }

    this.lastAutoAdjustTs = Date.now();
    this.lastAutoAdjustRegime = currentRegime;

    const targetDef = RISK_PROFILES[targetProfile];
    const reason = `Análisis ${trendTf} en ${this.activeInstId}: ADX=${adx}, |EMA50-EMA200|=${emaSpreadPercent}%, Régimen=${currentRegime} (${marketStateLabel})`;

    if (targetProfile === currentProfile) {
      await this.log(
        'INFO',
        'AutoRiskAdjust',
        `Auto-ajuste evaluado (${reason}): el perfil ${targetDef.label} ya es óptimo.`
      );
      return {
        adjusted: false,
        skipped: 'already_optimal',
        profile: targetProfile,
        regime: currentRegime,
        adx,
        emaSpreadPercent,
        reason,
      };
    }

    this.config = await upstash.updateUserStrategyConfig(this.activeUserId, targetDef.config);
    const logMsg = `🤖 Ajuste Automático: El mercado de ${this.activeInstId} en ${trendTf} está ${marketStateLabel}. Cambié el perfil a ${targetDef.label} para optimizar el riesgo.`;

    await this.recordAudit(
      this.activeUserId,
      this.activeUserEmail,
      'RISK_PROFILE_CHANGE',
      `${logMsg} (${reason})`
    );
    await this.log('SIGNAL', 'AutoRiskAdjust', logMsg);
    await telegramNotifier.notifyAutoRiskProfileAdjustment(
      this.activeUserId,
      this.activeInstId,
      trendTf,
      marketStateLabel,
      targetDef.label
    );
    this.broadcastSnapshot();

    return {
      adjusted: true,
      profile: targetProfile,
      regime: currentRegime,
      adx,
      emaSpreadPercent,
      reason,
    };
  }

  /**
   * Analyzes the last 100 15m candles of the target pair, detects the current market regime
   * using EMAs & RSI, runs a fast in-memory backtest across all 5 risk profiles,
   * and returns the recommended profile ID along with metrics and reasoning.
   */
  public async getRecommendedProfile(instId: string): Promise<{
    recommendedProfile: RiskProfile;
    profileId: RiskProfile;
    label: string;
    instId: string;
    timeframe: string;
    candlesAnalyzed: number;
    regime: MarketRegime;
    regimeLabel: string;
    reason: string;
    indicators: {
      emaFast: number;
      emaSlow: number;
      rsi: number;
    };
    metrics: {
      profitFactor: number;
      winRate: number;
      maxDrawdown: number;
      netPnlPercent: number;
      totalTrades: number;
    };
    comparisons: Array<{
      profile: RiskProfile;
      label: string;
      profitFactor: number;
      winRate: number;
      maxDrawdown: number;
      netPnlPercent: number;
      totalTrades: number;
      score: number;
    }>;
  }> {
    const targetInstId = instId || this.activeInstId || 'BTC-USDT-SWAP';
    let rawCandles = await okxRest.getCandles(targetInstId, '15m', 100, false);
    if (rawCandles.length < 40) {
      rawCandles = await okxRest.getCandles(targetInstId, '15m', 100, true);
    }

    const candles = [...rawCandles]
      .sort((a, b) => a.ts - b.ts)
      .slice(-100);

    const closes = candles.map((c) => c.c);
    const emaFastPeriod = this.config.emaFast || 20;
    const emaSlowPeriod = this.config.emaSlow || 50;
    const rsiPeriod = this.config.rsiPeriod || 14;

    const emaFastArr = calculateEMA(closes, emaFastPeriod);
    const emaSlowArr = calculateEMA(closes, emaSlowPeriod);
    const rsiArr = calculateRSI(closes, rsiPeriod);
    const regimeAnalysis = detectMarketRegime(candles);

    const lastIdx = Math.max(0, closes.length - 1);
    const emaFastCurr = Number((emaFastArr[lastIdx] || closes[lastIdx] || 0).toFixed(4));
    const emaSlowCurr = Number((emaSlowArr[lastIdx] || closes[lastIdx] || 0).toFixed(4));
    const rsiCurr = Number((rsiArr[lastIdx] ?? 50).toFixed(1));

    let regime: MarketRegime = regimeAnalysis.regime;
    if (regime !== 'HIGH_VOLATILITY') {
      const emaSpreadPct =
        emaSlowCurr > 0 ? ((emaFastCurr - emaSlowCurr) / emaSlowCurr) * 100 : 0;
      if (regime === 'TRENDING_UP' || (emaSpreadPct > 0.15 && rsiCurr >= 52)) {
        regime = 'TRENDING_UP';
      } else if (regime === 'TRENDING_DOWN' || (emaSpreadPct < -0.15 && rsiCurr <= 48)) {
        regime = 'TRENDING_DOWN';
      } else {
        regime = 'RANGING';
      }
    }

    const regimeLabelMap: Record<MarketRegime, string> = {
      TRENDING_UP: 'Tendencia Alcista',
      TRENDING_DOWN: 'Tendencia Bajista',
      RANGING: 'Mercado Lateral',
      HIGH_VOLATILITY: 'Alta Volatilidad',
    };
    const regimeLabel = regimeLabelMap[regime];
    const isTrending = regime === 'TRENDING_UP' || regime === 'TRENDING_DOWN';

    const comparisons = this.simulateProfilesOnCandles(candles, regime, emaFastArr, emaSlowArr, rsiArr);
    const sorted = [...comparisons].sort((a, b) => b.score - a.score);
    const best = sorted[0];

    const netSign = best.netPnlPercent >= 0 ? '+' : '';
    let reason: string;
    if (regime === 'RANGING') {
      reason = `se detectó un mercado lateral (EMA${emaFastPeriod}/EMA${emaSlowPeriod} sin tendencia clara, RSI=${rsiCurr}) y en el backtest rápido de 100 velas (15m) logró controlar mejor el riesgo con Drawdown Máx. de ${best.maxDrawdown}% (Profit Factor ${best.profitFactor}, Win Rate ${best.winRate}%), evitando falsas señales.`;
    } else if (regime === 'HIGH_VOLATILITY') {
      reason = `se detectó alta volatilidad (RSI=${rsiCurr}, ADX=${regimeAnalysis.adx}) y protege mejor el capital limitando el Drawdown Máx. a ${best.maxDrawdown}% (Profit Factor ${best.profitFactor}, Win Rate ${best.winRate}%).`;
    } else {
      reason = `se detectó ${regimeLabel.toLowerCase()} (EMA${emaFastPeriod} ${
        regime === 'TRENDING_UP' ? '>' : '<'
      } EMA${emaSlowPeriod}, RSI=${rsiCurr}) y obtuvo el mejor balance rentabilidad/riesgo en 100 velas de 15m (Retorno ${netSign}${best.netPnlPercent}%, Profit Factor ${best.profitFactor}, Win Rate ${best.winRate}%, DD Máx. ${best.maxDrawdown}%).`;
    }

    return {
      recommendedProfile: best.profile,
      profileId: best.profile,
      label: best.label,
      instId: targetInstId,
      timeframe: '15m',
      candlesAnalyzed: candles.length,
      regime,
      regimeLabel,
      reason,
      indicators: {
        emaFast: emaFastCurr,
        emaSlow: emaSlowCurr,
        rsi: rsiCurr,
      },
      metrics: {
        profitFactor: best.profitFactor,
        winRate: best.winRate,
        maxDrawdown: best.maxDrawdown,
        netPnlPercent: best.netPnlPercent,
        totalTrades: best.totalTrades,
      },
      comparisons: sorted,
    };
  }

  /**
   * Shared ultra-lightweight (<10ms) in-memory backtester for all 5 Risk Profiles.
   * Reused by both getRecommendedProfile() and weeklyHealthCheck().
   */
  private simulateProfilesOnCandles(
    candles: Candle[],
    regime: MarketRegime,
    precomputedEmaFast?: number[],
    precomputedEmaSlow?: number[],
    precomputedRsi?: number[]
  ): Array<{
    profile: RiskProfile;
    label: string;
    profitFactor: number;
    winRate: number;
    maxDrawdown: number;
    netPnlPercent: number;
    totalTrades: number;
    score: number;
  }> {
    const closes = candles.map((c) => c.c);
    const emaFastArr = precomputedEmaFast || calculateEMA(closes, this.config.emaFast || 20);
    const emaSlowArr = precomputedEmaSlow || calculateEMA(closes, this.config.emaSlow || 50);
    const rsiArr = precomputedRsi || calculateRSI(closes, this.config.rsiPeriod || 14);
    const isTrending = regime === 'TRENDING_UP' || regime === 'TRENDING_DOWN';

    const warmup = Math.min(20, Math.max(5, candles.length - 10));
    const signals: Array<'LONG' | 'SHORT' | 'NONE'> = new Array(candles.length).fill('NONE');
    for (let i = warmup; i < candles.length; i++) {
      const fCurr = emaFastArr[i];
      const fPrev = emaFastArr[i - 1];
      const sCurr = emaSlowArr[i];
      const sPrev = emaSlowArr[i - 1];
      const rCurr = rsiArr[i];
      const rPrev = rsiArr[i - 1];

      const crossedAbove = fPrev <= sPrev && fCurr > sCurr;
      const crossedBelow = fPrev >= sPrev && fCurr < sCurr;
      const bullPullback = fCurr > sCurr && rPrev <= 48 && rCurr > 48 && rCurr < 70;
      const bearBounce = fCurr < sCurr && rPrev >= 52 && rCurr < 52 && rCurr > 30;
      const spreadPct = sCurr > 0 ? Math.abs((fCurr - sCurr) / sCurr) * 100 : 0;
      const rangeOversold = spreadPct < 0.35 && rPrev <= 34 && rCurr > 34;
      const rangeOverbought = spreadPct < 0.35 && rPrev >= 66 && rCurr < 66;

      if ((crossedAbove && rCurr < 72) || bullPullback || rangeOversold) {
        signals[i] = 'LONG';
      } else if ((crossedBelow && rCurr > 28) || bearBounce || rangeOverbought) {
        signals[i] = 'SHORT';
      }
    }

    const feeRate = 0.0005;
    const slippageRate = 0.0003;
    const profileIds: RiskProfile[] = [
      'muy_conservador',
      'conservador',
      'normal',
      'arriesgado',
      'muy_arriesgado',
    ];

    return profileIds.map((profileId) => {
      const def = RISK_PROFILES[profileId];
      const riskPct = def.config.riskPercent ?? 1.0;
      const slPct = def.config.stopLossPercent ?? 2.0;
      const tpPct = def.config.takeProfitPercent ?? 4.0;
      const trailPct = def.config.trailingStopPercent ?? 1.0;
      const bePct = def.config.breakEvenTriggerPercent ?? 1.2;

      const startBalance = 10_000;
      let balance = startBalance;
      let peakEquity = startBalance;
      let maxDrawdown = 0;
      let grossProfit = 0;
      let grossLoss = 0;
      let wins = 0;
      let totalTrades = 0;

      let openPos: {
        side: 'long' | 'short';
        entryPx: number;
        notional: number;
        slPx: number;
        tpPx: number;
        highestPx: number;
        lowestPx: number;
        beActive: boolean;
      } | null = null;

      const closeTrade = (rawExitPx: number) => {
        if (!openPos) return;
        const effExit =
          openPos.side === 'long'
            ? rawExitPx * (1 - slippageRate)
            : rawExitPx * (1 + slippageRate);
        const pctMove =
          openPos.side === 'long'
            ? (effExit - openPos.entryPx) / openPos.entryPx
            : (openPos.entryPx - effExit) / openPos.entryPx;
        const fees = openPos.notional * feeRate * 2;
        const pnl = openPos.notional * pctMove - fees;
        balance += pnl;
        totalTrades++;
        if (pnl > 0) {
          wins++;
          grossProfit += pnl;
        } else {
          grossLoss += Math.abs(pnl);
        }
        openPos = null;
      };

      for (let i = warmup; i < candles.length; i++) {
        const c = candles[i];

        if (openPos) {
          if (openPos.side === 'long') {
            openPos.highestPx = Math.max(openPos.highestPx, c.h);
            const gainPct = ((openPos.highestPx - openPos.entryPx) / openPos.entryPx) * 100;
            if (!openPos.beActive && gainPct >= bePct) {
              openPos.slPx = openPos.entryPx;
              openPos.beActive = true;
            }
            if (gainPct >= trailPct) {
              const candSl = openPos.highestPx * (1 - trailPct / 100);
              if (candSl > openPos.slPx) openPos.slPx = candSl;
            }
            if (c.l <= openPos.slPx) {
              closeTrade(openPos.slPx);
            } else if (c.h >= openPos.tpPx) {
              closeTrade(openPos.tpPx);
            }
          } else {
            openPos.lowestPx = Math.min(openPos.lowestPx, c.l);
            const gainPct = ((openPos.entryPx - openPos.lowestPx) / openPos.entryPx) * 100;
            if (!openPos.beActive && gainPct >= bePct) {
              openPos.slPx = openPos.entryPx;
              openPos.beActive = true;
            }
            if (gainPct >= trailPct) {
              const candSl = openPos.lowestPx * (1 + trailPct / 100);
              if (candSl < openPos.slPx) openPos.slPx = candSl;
            }
            if (c.h >= openPos.slPx) {
              closeTrade(openPos.slPx);
            } else if (c.l <= openPos.tpPx) {
              closeTrade(openPos.tpPx);
            }
          }
        }

        const sig = signals[i];
        if (openPos) {
          if (
            (openPos.side === 'long' && sig === 'SHORT') ||
            (openPos.side === 'short' && sig === 'LONG')
          ) {
            closeTrade(c.c);
          }
        }

        if (!openPos && (sig === 'LONG' || sig === 'SHORT') && balance > 0) {
          const side: 'long' | 'short' = sig === 'LONG' ? 'long' : 'short';
          const effEntry = side === 'long' ? c.c * (1 + slippageRate) : c.c * (1 - slippageRate);
          const riskUsdt = balance * (riskPct / 100);
          const notional = Math.min(balance * 5, riskUsdt / (slPct / 100));
          openPos = {
            side,
            entryPx: effEntry,
            notional,
            slPx: side === 'long' ? effEntry * (1 - slPct / 100) : effEntry * (1 + slPct / 100),
            tpPx: side === 'long' ? effEntry * (1 + tpPct / 100) : effEntry * (1 - tpPct / 100),
            highestPx: effEntry,
            lowestPx: effEntry,
            beActive: false,
          };
        }

        const unrealized = openPos
          ? openPos.notional *
            (openPos.side === 'long'
              ? (c.c - openPos.entryPx) / openPos.entryPx
              : (openPos.entryPx - c.c) / openPos.entryPx)
          : 0;
        const equity = balance + unrealized;
        peakEquity = Math.max(peakEquity, equity);
        const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
        maxDrawdown = Math.max(maxDrawdown, dd);
      }

      if (openPos && candles.length > 0) {
        closeTrade(candles[candles.length - 1].c);
      }

      const profitFactor =
        grossLoss > 0
          ? Number((grossProfit / grossLoss).toFixed(2))
          : grossProfit > 0
          ? 3.0
          : 1.0;
      const winRate =
        totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0;
      const netPnlPercent = Number((((balance - startBalance) / startBalance) * 100).toFixed(2));
      const maxDdRounded = Number(maxDrawdown.toFixed(2));

      const score = isTrending
        ? Number(
            (
              netPnlPercent * 3.5 +
              profitFactor * 20 +
              winRate * 0.2 -
              maxDdRounded * 1.5
            ).toFixed(2)
          )
        : Number(
            (
              profitFactor * 16 +
              winRate * 0.25 +
              netPnlPercent * 1.5 -
              maxDdRounded * 5.0 -
              riskPct * 3.5
            ).toFixed(2)
          );

      return {
        profile: profileId,
        label: def.label,
        profitFactor,
        winRate,
        maxDrawdown: maxDdRounded,
        netPnlPercent,
        totalTrades,
        score,
      };
    });
  }

  /**
   * Silent Weekly Health Check:
   * - Runs inside executeCronTick() ONLY on Mondays at 8:00 AM (Colombia time UTC-5) OR after 7 days since last check.
   * - Evaluates last 336 1H candles (2 weeks) for activeInstId reusing existing caches.
   * - Compares all 5 risk profiles in memory (<5s) without Grid Search / Walk-Forward.
   * - Notifies Telegram ONLY when discrepancy is significant (>=5% PnL diff AND loss-vs-win / >1.5x PF / >2x DD).
   * - NEVER mutates strategy or profile configuration automatically.
   */
  public async weeklyHealthCheck(force = false): Promise<{
    skipped: boolean;
    reason?: string;
    result?: WeeklyHealthCheckResult;
    history?: WeeklyHealthCheckResult[];
  }> {
    const nowMs = Date.now();
    if (this.lastHealthCheckTs === null) {
      const lastRun = await upstash.getHealthCheckLastRun();
      this.lastHealthCheckTs = lastRun.ts;
    }

    if (!force) {
      // Colombia Time is UTC-5 year-round (no DST)
      const colombiaNow = new Date(nowMs - 5 * 60 * 60 * 1000);
      const isMonday8Am = colombiaNow.getUTCDay() === 1 && colombiaNow.getUTCHours() === 8;
      const HOURS_20_MS = 20 * 60 * 60 * 1000;
      const DAYS_7_MS = 7 * 24 * 60 * 60 * 1000;

      const dueMondaySchedule =
        isMonday8Am && (this.lastHealthCheckTs === 0 || nowMs - this.lastHealthCheckTs >= HOURS_20_MS);
      const dueSevenDays =
        this.lastHealthCheckTs > 0 && nowMs - this.lastHealthCheckTs >= DAYS_7_MS;

      if (!dueMondaySchedule && !dueSevenDays) {
        return { skipped: true, reason: 'schedule_not_due' };
      }
    }

    const targetInstId = this.activeInstId || 'BTC-USDT-SWAP';
    let candles: Candle[] = [];
    let usedCache = false;

    // 1. Reuse in-memory 1H cache (1 hour TTL)
    const memCached = this.healthCheckCandleCache.get(targetInstId);
    if (memCached && memCached.candles.length >= 300 && nowMs - memCached.ts < 60 * 60_000) {
      candles = memCached.candles.slice(-336);
      usedCache = true;
    }

    // 2. Reuse Upstash candle cache if populated
    if (candles.length < 300) {
      const upstashCached = await upstash.getCachedCandles(targetInstId, '1H');
      if (upstashCached && upstashCached.length >= 300) {
        candles = [...upstashCached].sort((a, b) => a.ts - b.ts).slice(-336);
        this.healthCheckCandleCache.set(targetInstId, { ts: nowMs, candles });
        usedCache = true;
      }
    }

    // 3. Only call OKX if 336 1H candles were not already cached
    if (candles.length < 300) {
      const fetched = await okxRest.getHistoryCandles(targetInstId, '1H', 336);
      candles = [...fetched].sort((a, b) => a.ts - b.ts).slice(-336);
      if (candles.length > 0) {
        this.healthCheckCandleCache.set(targetInstId, { ts: nowMs, candles });
        await upstash.cacheCandles(targetInstId, '1H', candles, 3600);
      }
    }

    if (candles.length < 30) {
      return { skipped: true, reason: 'insufficient_1h_candles' };
    }

    const regimeAnalysis = detectMarketRegime(candles);
    const simulated = this.simulateProfilesOnCandles(candles, regimeAnalysis.regime);

    const allProfiles: WeeklyHealthCheckProfileMetrics[] = simulated.map((s) => ({
      profile: s.profile,
      label: s.label,
      pnlPercent: s.netPnlPercent,
      winRate: s.winRate,
      maxDrawdown: s.maxDrawdown,
      profitFactor: s.profitFactor,
      totalTrades: s.totalTrades,
    }));

    const currentProfile: RiskProfile = this.config.riskProfile || 'normal';
    const currentMetrics =
      allProfiles.find((p) => p.profile === currentProfile) || allProfiles[0];

    // Rank best profile over the 2-week window by total PnL%, then Profit Factor, then lower Max Drawdown
    const sortedByPnl = [...allProfiles].sort((a, b) => {
      if (b.pnlPercent !== a.pnlPercent) return b.pnlPercent - a.pnlPercent;
      if (b.profitFactor !== a.profitFactor) return b.profitFactor - a.profitFactor;
      return a.maxDrawdown - b.maxDrawdown;
    });
    const bestMetrics = sortedByPnl[0];

    const pnlDiffPercent = Number((bestMetrics.pnlPercent - currentMetrics.pnlPercent).toFixed(2));
    const currentLostAndOtherWon = currentMetrics.pnlPercent < 0 && bestMetrics.pnlPercent > 0;
    const betterProfitFactor =
      currentMetrics.profitFactor > 0
        ? bestMetrics.profitFactor > currentMetrics.profitFactor * 1.5
        : bestMetrics.profitFactor > 1.5;
    const doubleDrawdown =
      bestMetrics.maxDrawdown > 0
        ? currentMetrics.maxDrawdown > bestMetrics.maxDrawdown * 2
        : currentMetrics.maxDrawdown >= 5;

    let shouldNotify = false;
    let notifyReason = '';

    if (bestMetrics.profile === currentProfile) {
      notifyReason = 'El perfil actual fue el de mejor rendimiento en las últimas 2 semanas.';
    } else if (pnlDiffPercent < 5) {
      notifyReason = `Diferencia < 5% (${pnlDiffPercent.toFixed(2)}%, ruido de mercado). Sin alerta.`;
    } else {
      const triggers: string[] = [];
      if (currentLostAndOtherWon) {
        triggers.push(
          `Perfil actual perdió (${currentMetrics.pnlPercent.toFixed(2)}%) mientras ${bestMetrics.label} ganó (+${bestMetrics.pnlPercent.toFixed(2)}%)`
        );
      }
      if (betterProfitFactor) {
        triggers.push(
          `Profit Factor alternativo (${bestMetrics.profitFactor.toFixed(2)}) > 1.5x del actual (${currentMetrics.profitFactor.toFixed(2)})`
        );
      }
      if (doubleDrawdown) {
        triggers.push(
          `Drawdown actual (-${currentMetrics.maxDrawdown.toFixed(2)}%) > 2x del mejor (-${bestMetrics.maxDrawdown.toFixed(2)}%)`
        );
      }

      if (triggers.length > 0) {
        shouldNotify = true;
        notifyReason = triggers.join(' · ');
      } else {
        notifyReason = `Diferencia PnL +${pnlDiffPercent.toFixed(2)}% sin disparo de pérdida/PF/Drawdown crítico.`;
      }
    }

    const entry: WeeklyHealthCheckResult = {
      id: `HC-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
      executedAt: nowMs,
      executedAtIso: new Date(nowMs).toISOString(),
      trigger: force ? 'manual' : 'scheduled',
      instId: targetInstId,
      timeframe: '1H',
      candlesCount: candles.length,
      usedCache,
      currentProfile,
      currentProfileLabel: currentMetrics.label,
      bestProfile: bestMetrics.profile,
      bestProfileLabel: bestMetrics.label,
      currentMetrics,
      bestMetrics,
      pnlDiffPercent,
      notified: false,
      notifyReason,
      allProfiles,
    };

    if (shouldNotify) {
      const tgRes = await telegramNotifier.notifyWeeklyHealthCheck(this.activeUserId, entry);
      entry.notified = tgRes.sent;
      if (!tgRes.sent && tgRes.reason) {
        entry.notifyReason = `${notifyReason} (Telegram no enviado: ${tgRes.reason})`;
      }
    }

    // Persist execution date and last 8 results in Upstash WITHOUT changing any strategy/profile config
    this.lastHealthCheckTs = nowMs;
    const history = await upstash.saveHealthCheckResult(entry);

    await this.log(
      'INFO',
      'WeeklyHealthCheck',
      `Health Check (${entry.trigger}) en ${targetInstId}: Actual=${entry.currentProfileLabel} (${entry.currentMetrics.pnlPercent}%) vs Mejor=${entry.bestProfileLabel} (${entry.bestMetrics.pnlPercent}%) | Telegram=${entry.notified ? 'ENVIADO' : 'SILENCIOSO'} (${entry.notifyReason})`
    );

    return {
      skipped: false,
      result: entry,
      history,
    };
  }

  /**
   * Weekly Walk-Forward Auto-Calibration (Proposal-Only):
   * - Runs inside executeCronTick() on Sundays at 9:00 PM (Colombia UTC-5) OR after 7 days since last run.
   * - Skips cleanly on Upstash quota-exceeded mode.
   * - Uses at most 1,500 historical candles so it completes within serverless timeouts.
   * - NEVER mutates live/demo config automatically. Only creates a pending proposal & notifies Telegram
   *   when Out-Of-Sample verdict is 'PASA' with Profit Factor >= 1.1 and >= 8 OOS trades.
   */
  public async weeklyWalkForwardCalibration(force = false): Promise<{
    skipped: boolean;
    reason?: string;
    result?: WeeklyWalkForwardResult;
    history?: WeeklyWalkForwardResult[];
  }> {
    if (upstash.isQuotaExceeded()) {
      return { skipped: true, reason: 'upstash_quota_exceeded' };
    }

    const nowMs = Date.now();
    if (this.lastWeeklyWalkForwardTs === null) {
      const lastRun = await upstash.getWeeklyWalkForwardLastRun();
      this.lastWeeklyWalkForwardTs = lastRun.ts;
    }

    if (!force) {
      // Colombia Time is UTC-5 year-round
      const colombiaNow = new Date(nowMs - 5 * 60 * 60 * 1000);
      const isSunday9Pm = colombiaNow.getUTCDay() === 0 && colombiaNow.getUTCHours() === 21;
      const HOURS_20_MS = 20 * 60 * 60 * 1000;
      const DAYS_7_MS = 7 * 24 * 60 * 60 * 1000;

      const dueSundaySchedule =
        isSunday9Pm &&
        (this.lastWeeklyWalkForwardTs === 0 || nowMs - this.lastWeeklyWalkForwardTs >= HOURS_20_MS);
      const dueSevenDays =
        this.lastWeeklyWalkForwardTs > 0 && nowMs - this.lastWeeklyWalkForwardTs >= DAYS_7_MS;

      if (!dueSundaySchedule && !dueSevenDays) {
        return { skipped: true, reason: 'schedule_not_due' };
      }
    }

    const targetInstId = this.activeInstId || 'BTC-USDT-SWAP';
    const report = await runWalkForwardValidation({
      userId: this.activeUserId,
      instId: targetInstId,
      baseConfig: this.config,
      inSampleRatio: 0.7,
      candlesCount: 1500,
      skipProposalCreation: true,
    });

    const openCount = positionManager.getOpenPositions().length;
    const autoEval = evaluateBoundedWalkForwardAutoApply({
      config: this.config,
      mode: this.mode,
      openPositionsCount: openCount,
      report,
    });

    const passesProposalGate =
      report.verdict === 'PASA' &&
      report.outOfSampleMetrics.profitFactor >= 1.1 &&
      report.outOfSampleMetrics.totalTrades >= 8;

    let proposalCreated = false;
    let proposalId: string | undefined;
    let autoApplied = false;
    let notified = false;
    let note = '';

    if (autoEval.shouldAutoApply && autoEval.boundedParams) {
      const prevParams = {
        emaFast: this.config.emaFast,
        emaSlow: this.config.emaSlow,
        stopLossPercent: this.config.stopLossPercent,
        takeProfitPercent: this.config.takeProfitPercent,
      };
      const bounded = autoEval.boundedParams;
      proposalId = `WFW-${nowMs.toString(36).toUpperCase()}`;

      const checkpoint: CalibrationRollbackCheckpoint = {
        checkpointId: `CHK-${nowMs.toString(36).toUpperCase()}`,
        mode: this.mode,
        appliedAt: nowMs,
        sourceProposalId: proposalId,
        previousParams: prevParams,
        appliedParams: bounded,
        status: 'monitoring',
        evaluatedTrades: 0,
      };
      await upstash.saveCalibrationCheckpoint(this.mode, checkpoint);

      const appliedProposal: StrategyProposal = {
        ...report.proposal,
        id: proposalId,
        status: 'approved',
        proposedParams: bounded,
        reason: `🤖 Auto-Calibración Walk-Forward (${report.instId} ${report.timeframe}, ${this.mode.toUpperCase()}): OOS/IS=${report.efficiencyRatioPercent}%, PF OOS=${report.outOfSampleMetrics.profitFactor.toFixed(
          2
        )}, Retorno OOS=+${report.outOfSampleMetrics.netPnlPercent.toFixed(
          2
        )}%. Aplicada con límites acotados y monitoreo de rollback.`,
      };
      await upstash.addProposal(this.activeUserId, appliedProposal);
      proposalCreated = true;

      await this.updateStrategyConfig(
        this.activeUserId,
        this.activeUserEmail,
        bounded,
        `Auto-Calibración Walk-Forward (${proposalId})`
      );
      autoApplied = true;

      const summary = `Auto-calibrado ${proposalId} (${this.mode.toUpperCase()}): EMA ${prevParams.emaFast}/${prevParams.emaSlow}→${bounded.emaFast}/${bounded.emaSlow}, SL ${prevParams.stopLossPercent}%→${bounded.stopLossPercent}%, TP ${prevParams.takeProfitPercent}%→${bounded.takeProfitPercent}% (PF OOS=${report.outOfSampleMetrics.profitFactor.toFixed(2)}).`;
      await this.recordAudit(
        this.activeUserId,
        this.activeUserEmail,
        'AUTO_CALIBRATION_APPLIED',
        summary
      );
      await upstash.pushSelfAdaptationEvent(this.mode, {
        id: `SAE-${nowMs.toString(36).toUpperCase()}`,
        ts: nowMs,
        mode: this.mode,
        type: 'auto_calibration',
        summary,
      });

      const tg = await telegramNotifier.notifyAutoCalibrationApplied({
        userId: this.activeUserId,
        mode: this.mode,
        instId: report.instId,
        timeframe: report.timeframe,
        efficiencyRatioPercent: report.efficiencyRatioPercent,
        oosProfitFactor: report.outOfSampleMetrics.profitFactor,
        oosNetPnlPercent: report.outOfSampleMetrics.netPnlPercent,
        prevParams,
        nextParams: bounded,
        proposalId,
      });
      notified = tg.sent;
      note = summary;
    } else if (passesProposalGate) {
      // Clamp proposed SL/TP to safe bounds (never exceed 4% SL or 8% TP)
      const safeBestParams = {
        emaFast: report.bestParams.emaFast,
        emaSlow: report.bestParams.emaSlow,
        stopLossPercent: Math.min(4, Math.max(0.5, report.bestParams.stopLossPercent)),
        takeProfitPercent: Math.min(8, Math.max(1, report.bestParams.takeProfitPercent)),
      };
      proposalId = `WFW-${nowMs.toString(36).toUpperCase()}`;
      const skipSuffix = autoEval.skipReason ? ` (${autoEval.skipReason})` : '';
      const pendingProposal: StrategyProposal = {
        ...report.proposal,
        id: proposalId,
        status: 'pending',
        proposedParams: safeBestParams,
        reason: `🧪 Walk-Forward Semanal (${report.instId} ${report.timeframe}): OOS/IS=${report.efficiencyRatioPercent}%, PF OOS=${report.outOfSampleMetrics.profitFactor.toFixed(
          2
        )}, Retorno OOS=${report.outOfSampleMetrics.netPnlPercent >= 0 ? '+' : ''}${report.outOfSampleMetrics.netPnlPercent.toFixed(
          2
        )}%. Pendiente de aprobación${skipSuffix}.`,
      };
      await upstash.addProposal(this.activeUserId, pendingProposal);
      proposalCreated = true;

      const tg = await telegramNotifier.notifyWeeklyWalkForwardProposal({
        userId: this.activeUserId,
        instId: report.instId,
        timeframe: report.timeframe,
        efficiencyRatioPercent: report.efficiencyRatioPercent,
        oosProfitFactor: report.outOfSampleMetrics.profitFactor,
        oosNetPnlPercent: report.outOfSampleMetrics.netPnlPercent,
        oosMaxDrawdownPercent: report.outOfSampleMetrics.maxDrawdownPercent,
        bestParams: safeBestParams,
        proposalId,
      });
      notified = tg.sent;
      note = `Propuesta ${proposalId} creada (OOS PF=${report.outOfSampleMetrics.profitFactor.toFixed(2)}, ${report.outOfSampleMetrics.totalTrades} trades)${skipSuffix}.`;
    } else {
      note = `Sin propuesta: Veredicto=${report.verdict}, PF OOS=${report.outOfSampleMetrics.profitFactor.toFixed(
        2
      )}, Trades OOS=${report.outOfSampleMetrics.totalTrades} (mínimo: PASA, PF>=1.10, >=8 trades).`;
    }

    const entry: WeeklyWalkForwardResult = {
      id: `WFC-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
      executedAt: nowMs,
      executedAtIso: new Date(nowMs).toISOString(),
      trigger: force ? 'manual' : 'scheduled',
      instId: report.instId,
      timeframe: report.timeframe,
      verdict: report.verdict,
      efficiencyRatioPercent: report.efficiencyRatioPercent,
      inSampleNetPnlPercent: report.inSampleMetrics.netPnlPercent,
      outOfSampleNetPnlPercent: report.outOfSampleMetrics.netPnlPercent,
      outOfSampleProfitFactor: report.outOfSampleMetrics.profitFactor,
      outOfSampleWinratePercent: report.outOfSampleMetrics.winratePercent,
      outOfSampleMaxDrawdownPercent: report.outOfSampleMetrics.maxDrawdownPercent,
      outOfSampleTrades: report.outOfSampleMetrics.totalTrades,
      bestParams: report.bestParams,
      proposalCreated,
      proposalId,
      autoApplied,
      notified,
      note,
    };

    this.lastWeeklyWalkForwardTs = nowMs;
    const history = await upstash.saveWeeklyWalkForwardResult(entry);
    await this.recordAudit(
      this.activeUserId,
      this.activeUserEmail,
      'WEEKLY_WALK_FORWARD',
      `${entry.trigger.toUpperCase()} ${entry.instId} (${entry.timeframe}): ${entry.verdict} | ${note}`
    );
    await this.log('INFO', 'WeeklyWalkForward', `${entry.instId}: ${note}`);

    return {
      skipped: false,
      result: entry,
      history,
    };
  }

  public async checkAndRunCalibrationRollback(): Promise<void> {
    if (positionManager.getOpenPositions().length > 0) return;
    const checkpoint = await upstash.getCalibrationCheckpoint(this.mode);
    if (!checkpoint || checkpoint.status !== 'monitoring') return;

    const orders = await upstash.getRecentOrders(300, true);
    const evalRes = evaluateCalibrationRollback({
      checkpoint,
      orders,
      mode: this.mode,
    });

    if (evalRes.action === 'rollback') {
      await upstash.saveCalibrationCheckpoint(this.mode, evalRes.updatedCheckpoint);
      await this.updateStrategyConfig(
        this.activeUserId,
        this.activeUserEmail,
        checkpoint.previousParams,
        `Reversión automática (${checkpoint.sourceProposalId})`
      );
      const reason = evalRes.reason || 'Reversión automática ejecutada por deterioro de rendimiento.';
      await this.recordAudit(
        this.activeUserId,
        this.activeUserEmail,
        'AUTO_CALIBRATION_ROLLBACK',
        reason
      );
      await this.log('WARN', 'SelfAdaptation', reason);
      await upstash.pushSelfAdaptationEvent(this.mode, {
        id: `SAE-${Date.now().toString(36).toUpperCase()}`,
        ts: Date.now(),
        mode: this.mode,
        type: 'rollback',
        summary: reason,
      });
      await telegramNotifier.notifyAutoCalibrationRollback({
        userId: this.activeUserId,
        mode: this.mode,
        reason,
      });
    } else if (evalRes.action === 'confirm') {
      await upstash.saveCalibrationCheckpoint(this.mode, evalRes.updatedCheckpoint);
      const msg = evalRes.reason || `Calibración ${checkpoint.sourceProposalId} confirmada.`;
      await this.log('INFO', 'SelfAdaptation', msg);
      await upstash.pushSelfAdaptationEvent(this.mode, {
        id: `SAE-${Date.now().toString(36).toUpperCase()}`,
        ts: Date.now(),
        mode: this.mode,
        type: 'auto_calibration',
        summary: msg,
      });
    } else if (evalRes.updatedCheckpoint.evaluatedTrades !== checkpoint.evaluatedTrades) {
      await upstash.saveCalibrationCheckpoint(this.mode, evalRes.updatedCheckpoint);
    }
  }

  public async getSelfAdaptationStatus(): Promise<SelfAdaptationStatus> {
    const [blocks, checkpoint, recentEvents] = await Promise.all([
      upstash.getAdaptiveBlocks(this.mode),
      upstash.getCalibrationCheckpoint(this.mode),
      upstash.getSelfAdaptationEvents(this.mode),
    ]);
    const now = Date.now();
    return {
      mode: this.mode,
      configuredMode: getEffectiveSelfAdaptationMode(this.config),
      activeInCurrentMode: isSelfAdaptationActive(this.config, this.mode),
      minTradesForHistoryRules: MIN_TRADES_FOR_HISTORY_RULES,
      activeBlocks: blocks.filter((b) => b.blockedUntil > now),
      checkpoint,
      recentEvents,
    };
  }

  public async clearAdaptiveBlock(
    userId: string,
    userEmail: string,
    blockKey: string
  ): Promise<SelfAdaptationStatus> {
    const blocks = await upstash.getAdaptiveBlocks(this.mode);
    const nextBlocks =
      blockKey === 'ALL' ? [] : blocks.filter((b) => b.key !== blockKey);
    await upstash.saveAdaptiveBlocks(this.mode, nextBlocks);
    const summary =
      blockKey === 'ALL'
        ? `Desbloqueo manual completo de filtros adaptativos (${this.mode.toUpperCase()}) por ${userEmail}.`
        : `Desbloqueo manual de ${blockKey} (${this.mode.toUpperCase()}) por ${userEmail}.`;
    await this.log('INFO', 'SelfAdaptation', summary);
    await upstash.pushSelfAdaptationEvent(this.mode, {
      id: `SAE-${Date.now().toString(36).toUpperCase()}`,
      ts: Date.now(),
      mode: this.mode,
      type: 'unblock',
      summary,
    });
    this.broadcastSnapshot();
    return this.getSelfAdaptationStatus();
  }

  /**
   * Weekly Watchlist Review (Informational & Advisory Only):
   * - Runs inside executeCronTick() ONLY on Sundays at 8:00 PM (Colombia UTC-5) OR after 7 days since last review.
   * - Skips cleanly without error if Upstash is in quota-exceeded mode.
   * - Analyzes each pair in watchlist over the last 168 1H candles (1 week) + order history.
   * - Suggests up to 2 replacement pairs from OKX top-20 SWAP tickers (>50M USDT 24h vol, not in watchlist, diverse sector).
   * - NEVER modifies the watchlist automatically.
   */
  public async weeklyWatchlistReview(force = false): Promise<{
    skipped: boolean;
    reason?: string;
    report?: WatchlistReviewReport;
    history?: WatchlistReviewReport[];
  }> {
    if (upstash.isQuotaExceeded()) {
      return { skipped: true, reason: 'upstash_quota_exceeded' };
    }

    const nowMs = Date.now();
    if (this.lastWatchlistReviewTs === null) {
      const lastRun = await upstash.getWatchlistReviewLastRun();
      this.lastWatchlistReviewTs = lastRun.ts;
    }

    if (!force) {
      // Colombia Time is UTC-5 year-round (no DST)
      const colombiaNow = new Date(nowMs - 5 * 60 * 60 * 1000);
      const isSunday8Pm = colombiaNow.getUTCDay() === 0 && colombiaNow.getUTCHours() === 20;
      const HOURS_20_MS = 20 * 60 * 60 * 1000;
      const DAYS_7_MS = 7 * 24 * 60 * 60 * 1000;

      const dueSundaySchedule =
        isSunday8Pm &&
        (this.lastWatchlistReviewTs === 0 || nowMs - this.lastWatchlistReviewTs >= HOURS_20_MS);
      const dueSevenDays =
        this.lastWatchlistReviewTs > 0 && nowMs - this.lastWatchlistReviewTs >= DAYS_7_MS;

      if (!dueSundaySchedule && !dueSevenDays) {
        return { skipped: true, reason: 'schedule_not_due' };
      }
    }

    const [watchlist, recentOrders, topTickers] = await Promise.all([
      upstash.getWatchlist(this.activeUserId),
      upstash.getRecentOrders(500),
      okxRest.getSwapTickers24h(),
    ]);

    const tickerMap = new Map(topTickers.map((t) => [t.instId, t]));
    const weekStartMs = nowMs - 7 * 24 * 60 * 60 * 1000;

    const getPair1HCandles = async (instId: string): Promise<Candle[]> => {
      const mem = this.watchlistReviewCandleCache.get(instId);
      if (mem && mem.candles.length >= 150 && nowMs - mem.ts < 60 * 60_000) {
        return mem.candles.slice(-168);
      }

      const hcMem = this.healthCheckCandleCache.get(instId);
      if (hcMem && hcMem.candles.length >= 168 && nowMs - hcMem.ts < 60 * 60_000) {
        const sliced = hcMem.candles.slice(-168);
        this.watchlistReviewCandleCache.set(instId, { ts: nowMs, candles: sliced });
        return sliced;
      }

      const cached = await upstash.getCachedCandles(instId, '1H');
      if (cached && cached.length >= 150) {
        const sliced = [...cached].sort((a, b) => a.ts - b.ts).slice(-168);
        this.watchlistReviewCandleCache.set(instId, { ts: nowMs, candles: sliced });
        return sliced;
      }

      const fetched = await okxRest.getHistoryCandles(instId, '1H', 168);
      const sorted = [...fetched].sort((a, b) => a.ts - b.ts).slice(-168);
      if (sorted.length > 0) {
        this.watchlistReviewCandleCache.set(instId, { ts: nowMs, candles: sorted });
        await upstash.cacheCandles(instId, '1H', sorted, 3600);
      }
      return sorted;
    };

    const pairs: WatchlistPairReview[] = await Promise.all(
      watchlist.map(async (instId) => {
        const candles = await getPair1HCandles(instId);
        const sector = getSectorForInstrument(instId);
        const ctVal = getContractValue(instId);

        const pairOrders = recentOrders
          .filter((o) => o.instId === instId && o.state === 'filled')
          .sort((a, b) => b.createdAt - a.createdAt);

        const latestOrder = pairOrders[0];
        const daysSinceLastTrade = latestOrder
          ? Number(((nowMs - latestOrder.createdAt) / 86_400_000).toFixed(1))
          : null;

        const weekOrders = pairOrders.filter((o) => o.createdAt >= weekStartMs);
        const closedWeekOrders = weekOrders.filter((o) => typeof o.pnl === 'number');
        const tradesCount =
          closedWeekOrders.length > 0 ? closedWeekOrders.length : weekOrders.length;
        const pnlUsdt = Number(
          closedWeekOrders.reduce((sum, o) => sum + (o.pnl || 0), 0).toFixed(2)
        );
        const wins = closedWeekOrders.filter((o) => (o.pnl || 0) > 0).length;
        const winRate =
          closedWeekOrders.length > 0
            ? Number(((wins / closedWeekOrders.length) * 100).toFixed(1))
            : 0;

        // Calculate 24h volume & week-over-day volume trend using OKX ticker + 168 1H candles
        const last24 = candles.slice(-24);
        const prevCandles = candles.slice(0, Math.max(0, candles.length - 24));
        const candleVol24h = last24.reduce((s, c) => s + c.vol * c.c * ctVal, 0);
        const prevDays = Math.max(1, prevCandles.length / 24);
        const prevAvgDailyVol =
          prevCandles.length > 0
            ? prevCandles.reduce((s, c) => s + c.vol * c.c * ctVal, 0) / prevDays
            : 0;

        const volumeChangePercent =
          prevAvgDailyVol > 0
            ? Number((((candleVol24h - prevAvgDailyVol) / prevAvgDailyVol) * 100).toFixed(1))
            : 0;

        const ticker = tickerMap.get(instId);
        const avgVolume24h = Number((ticker?.volUsdt24h || candleVol24h).toFixed(2));

        let status: WatchlistPairStatus = 'healthy';
        const reasons: string[] = [];

        const lostConsistently =
          (closedWeekOrders.length >= 2 && pnlUsdt < 0 && winRate < 40) || pnlUsdt <= -50;
        const veryLowVolume = avgVolume24h > 0 && avgVolume24h < 10_000_000;
        const volumeDropped30 = volumeChangePercent <= -30;

        if (lostConsistently || veryLowVolume) {
          status = 'critical';
          if (lostConsistently) {
            reasons.push(`Pérdidas consistentes (${pnlUsdt} USDT, WR ${winRate}%)`);
          }
          if (veryLowVolume) {
            reasons.push(`Volumen 24h muy bajo ($${(avgVolume24h / 1_000_000).toFixed(1)}M)`);
          }
        } else if (tradesCount === 0 || volumeDropped30 || pnlUsdt < 0) {
          status = 'warning';
          if (tradesCount === 0) {
            reasons.push('Sin operaciones en los últimos 7 días');
          }
          if (volumeDropped30) {
            reasons.push(`Volumen cayó ${volumeChangePercent}% vs promedio semanal`);
          }
          if (pnlUsdt < 0) {
            reasons.push(`PnL semanal negativo (${pnlUsdt} USDT)`);
          }
        } else {
          reasons.push(
            `Rentable (+${pnlUsdt} USDT, WR ${winRate}%) y volumen saludable`
          );
        }

        return {
          instId,
          sector,
          tradesCount,
          pnlUsdt,
          winRate,
          avgVolume24h,
          volumeChangePercent,
          daysSinceLastTrade,
          status,
          reason: reasons.join(' · '),
        };
      })
    );

    const healthyCount = pairs.filter((p) => p.status === 'healthy').length;
    const warningCount = pairs.filter((p) => p.status === 'warning').length;
    const criticalCount = pairs.filter((p) => p.status === 'critical').length;

    // Generate up to 2 replacement suggestions against top 20 OKX SWAP pairs by volume
    const suggestions: WatchlistReplacementSuggestion[] = [];
    const weakPairs = pairs
      .filter((p) => p.status === 'critical' || p.status === 'warning')
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'critical' ? -1 : 1;
        return a.pnlUsdt - b.pnlUsdt;
      });

    if (weakPairs.length > 0) {
      const watchlistSet = new Set(watchlist);
      const sectorCounts: Record<string, number> = {};
      for (const id of watchlist) {
        const sec = getSectorForInstrument(id);
        sectorCounts[sec] = (sectorCounts[sec] || 0) + 1;
      }

      const top20 = topTickers.slice(0, 20);
      for (const candidate of top20) {
        if (suggestions.length >= 2) break;
        if (candidate.volUsdt24h <= 50_000_000) continue;
        if (watchlistSet.has(candidate.instId)) continue;

        const candidateSector: Sector = getSectorForInstrument(candidate.instId);
        // Never repeat L1 if there are already 3 L1 pairs; keep sectors balanced
        if (candidateSector === 'L1' && (sectorCounts['L1'] || 0) >= 3) {
          continue;
        }
        if ((sectorCounts[candidateSector] || 0) >= 3) {
          continue;
        }

        const targetWeak = weakPairs[suggestions.length];
        suggestions.push({
          replaceInstId: targetWeak?.instId,
          suggestedInstId: candidate.instId,
          sector: candidateSector,
          volume24hUsdt: candidate.volUsdt24h,
          lastPx: candidate.lastPx,
          change24hPercent: candidate.change24hPercent,
          reason: `Top 20 liquidez OKX ($${(candidate.volUsdt24h / 1_000_000).toFixed(
            1
          )}M/24h) · Diversifica sector ${candidateSector}`,
        });
        sectorCounts[candidateSector] = (sectorCounts[candidateSector] || 0) + 1;
      }
    }

    const report: WatchlistReviewReport = {
      id: `WR-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
      executedAt: nowMs,
      executedAtIso: new Date(nowMs).toISOString(),
      trigger: force ? 'manual' : 'scheduled',
      watchlistCount: watchlist.length,
      healthyCount,
      warningCount,
      criticalCount,
      pairs,
      suggestions,
      notified: false,
    };

    const tgRes = await telegramNotifier.notifyWatchlistReview(this.activeUserId, report);
    report.notified = tgRes.sent;
    if (!tgRes.sent && tgRes.reason) {
      report.notifyNote = tgRes.reason;
    }

    this.lastWatchlistReviewTs = nowMs;
    const history = await upstash.saveWatchlistReviewReport(report);

    await this.log(
      'INFO',
      'WatchlistReview',
      `Revisión Semanal de Watchlist (${report.trigger}): ${healthyCount} saludables, ${warningCount} en alerta, ${criticalCount} críticos, ${suggestions.length} sugerencias. Telegram=${report.notified ? 'ENVIADO' : 'NO ENVIADO'}`
    );

    return {
      skipped: false,
      report,
      history,
    };
  }

  public async getWatchlist(
    userId?: string,
    fresh = false
  ): Promise<{ watchlist: string[]; activeInstId: string }> {
    const uid = userId || this.activeUserId;
    this.watchlist = await upstash.getWatchlist(uid, fresh);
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

    okxWs.updateSubscriptions(
      this.mode,
      this.watchlist,
      this.config.executionTimeframe || '5m'
    );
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
    const [balance, telegramConfigured, okxAccountConfig, openInstInfos] = await Promise.all([
      preloadedBalance
        ? Promise.resolve(preloadedBalance)
        : okxRest.getAccountBalance(this.activeUserId, this.mode, openPositions),
      telegramNotifier.isConfigured(this.activeUserId),
      okxRest.getAccountConfig(this.activeUserId, this.mode),
      Promise.all(openPositions.map((p) => okxRest.getInstrumentInfo(p.instId))),
    ]);
    const totalOpenRiskUsdt = openPositions.reduce((sum, p, idx) => {
      const ctVal = openInstInfos[idx]?.ctVal || getContractValue(p.instId);
      return sum + Math.abs(p.avgPx - p.stopLossPx) * p.sz * ctVal;
    }, 0);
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

  public async getFullSnapshot(userId?: string, userEmail?: string, fresh = false) {
    if (userId) {
      this.activeUserId = userId;
    }
    if (userEmail) {
      this.activeUserEmail = userEmail;
    }

    const [savedState, savedUser, savedWatchlist] = await Promise.all([
      upstash.getBotState(fresh),
      upstash.getUserById(this.activeUserId, fresh),
      upstash.getWatchlist(this.activeUserId, fresh),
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
      
      if (savedState.openPositions) {
        positionManager.setInitialPositions(savedState.openPositions);
      }
      orderExecutor.hydrateRiskCounters({
        consecutiveErrors: savedState.consecutiveOrderErrors,
        orderTimestamps: savedState.orderTimestamps,
      });
    }
    
    if (this.watchlist.length > 0 && !this.watchlist.includes(this.activeInstId)) {
      this.activeInstId = this.watchlist[0];
    }
    
    if (savedUser?.preferences) {
      this.config = { ...DEFAULT_STRATEGY_CONFIG, ...savedUser.preferences };
    }

    // Reconcile open positions with OKX on explicit refresh, empty local cache, or every 20s during polling
    if (
      (fresh ||
        positionManager.getOpenPositions().length === 0 ||
        Date.now() - this.lastReconcileTs > 20_000) &&
      (this.state === 'RUNNING' || this.state === 'PAUSED')
    ) {
      try {
        await this.reconcilePositionsWithOkx(true);
      } catch (err) {
        console.warn('No se pudo rescatar posiciones de OKX en el snapshot:', err);
      }
    }

    const openPositions = positionManager.getOpenPositions();
    const balance = await okxRest.getAccountBalance(this.activeUserId, this.mode, openPositions, fresh);
    const [status, recentLogs, mergedOrders, dailyStats, selfAdaptationStatus] = await Promise.all([
      this.getStatusSnapshot(balance, this.activeUserId),
      upstash.getRecentLogs(60, fresh),
      okxRest.getOrdersHistory(this.activeUserId, this.mode, fresh),
      upstash.getDailyStats(undefined, fresh, this.mode),
      this.getSelfAdaptationStatus(),
    ]);
    const cumulativeStats = await upstash.syncCumulativeStats(this.mode, mergedOrders, fresh);
    const performanceBreakdown = computeTradePerformanceBreakdown(mergedOrders, this.mode);
    const recentOrders = mergedOrders.slice(0, 100);
    
    return {
      status,
      balance,
      openPositions,
      config: this.config,
      dailyStats,
      cumulativeStats,
      performanceBreakdown,
      selfAdaptationStatus,
      recentLogs,
      recentOrders,
    };
  }
  
  public broadcastSnapshot(fresh = false): void {
    if (!this.io) return;
    void this.getFullSnapshot(undefined, undefined, fresh).then((snapshot) => {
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
    if (level === 'ERROR' && component !== 'Telegram') {
      await telegramNotifier.notify(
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
      consecutiveOrderErrors: orderExecutor.getConsecutiveErrors(),
      orderTimestamps: orderExecutor.getOrderTimestamps(),
      lastProcessedCandleTs: this.lastProcessedCandleTs,
      openPositions: positionManager.getOpenPositions(),
      activeInstId: this.activeInstId,
      lastAutoAdjustTs: this.lastAutoAdjustTs,
      lastAutoAdjustRegime: this.lastAutoAdjustRegime,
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

    this.clearBalanceReconnectRetry();
    okxWs.stop();
    upstash.flushSnapshotSync();
  }
}

export const botEngine = new BotEngine();
