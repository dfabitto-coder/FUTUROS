export type BotState = 'STOPPED' | 'RUNNING' | 'PAUSED' | 'KILLED';

export type TradingMode = 'demo' | 'live';

export type MarginMode = 'cross' | 'isolated';

export type RiskProfile =
  | 'muy_conservador'
  | 'conservador'
  | 'normal'
  | 'arriesgado'
  | 'muy_arriesgado';

export type SupportedTimeframe = '1m' | '5m' | '15m' | '1H' | '4H' | '1D';

export type MarketRegime = 'TRENDING_UP' | 'TRENDING_DOWN' | 'RANGING' | 'HIGH_VOLATILITY';

export type StrategySwitchMode = 'auto' | 'propose' | 'off';

export type SelfAdaptationMode = 'off' | 'demo_only' | 'demo_and_live';

export type Sector = 'L1' | 'DeFi' | 'Memes' | 'Infra' | 'L2';

export interface OkxAccountConfig {
  connected: boolean;
  acctLv: string; // '1' = Simple, '2' = Single-currency margin, '3' = Multi-currency margin, '4' = Portfolio margin
  acctLvLabel: string;
  isSimpleMode: boolean;
  posMode: 'long_short_mode' | 'net_mode' | string;
  posModeLabel: string;
  uid?: string;
  error?: string;
  updatedAt: number;
}

export interface Candle {
  ts: number;       // Opening time in ms
  o: number;        // Open price
  h: number;        // High price
  l: number;        // Low price
  c: number;        // Close price
  vol: number;      // Volume in contracts/base
  confirm: boolean; // True ONLY when candle is closed (confirm === '1' in OKX)
}

export interface InstrumentInfo {
  instId: string;
  instType: 'SWAP' | 'SPOT';
  lotSz: number;
  minSz: number;
  tickSz: number;
  ctVal: number;
  sector: Sector;
}

export interface StrategyConfig {
  riskProfile?: RiskProfile;
  activeStrategyId: 'ema_rsi' | 'bollinger_trend' | 'mean_reversion';
  emaFast: number;
  emaSlow: number;
  rsiPeriod: number;
  rsiLongMax: number;
  rsiShortMin: number;
  executionTimeframe?: SupportedTimeframe;
  confirmationTimeframe?: '15m' | '1H' | '4H' | '1D';
  trendTimeframe?: '15m' | '1H' | '4H' | '1D';
  rsiBuyThreshold?: number;
  rsiSellThreshold?: number;
  minVolumeUsdt?: number;
  minEmaDistancePercent?: number;
  autoAdjustRiskProfile?: boolean;
  strategySwitchMode?: StrategySwitchMode;
  selfAdaptationMode?: SelfAdaptationMode;
  enableMultiTimeframeFilter: boolean;
  enableFundingRateFilter: boolean;
  maxAdverseFundingRate: number; // e.g. 0.0005 (0.05% per 8h)
  enableAtrFilter: boolean;
  atrPeriod: number;
  atrLookback: number;
  atrMinPercentile: number;
  atrMaxPercentile: number;
  inverseAtrSizing: boolean;
  riskPercent: number;           // e.g. 1.0% of balance per trade
  stopLossPercent: number;       // e.g. 2.0%
  takeProfitPercent: number;     // e.g. 4.0%
  trailingStopEnabled: boolean;
  trailingStopPercent: number;   // e.g. 0.8%
  breakEvenEnabled: boolean;
  breakEvenTriggerPercent: number; // e.g. 1.0%
  minTimeBetweenTradesMs: number;  // e.g. 300_000 (5 mins)
  // Risk & Multi-Pair Limits
  maxDailyLossPercentDemo: number; // Default 3.0%
  maxDailyLossPercentLive: number; // Default 1.5%
  maxOrdersPerHour: number;        // Default 12
  maxTotalOpenPositions: number;   // Default 4
  maxOpenPositionsPerSector: number; // Default 2
  correlationRiskLimit: number;    // Default 0.80
  maxConsecutiveLosses: number;    // Default 3
  cooldownHours: number;           // Default 4
  requireManualResumeAfterCooldown: boolean; // Default false
  autonomousMode?: boolean;        // Default true (Modo 100% Desatendido / Auto-Resume)
  tdMode?: MarginMode;             // 'cross' (Cruzado) or 'isolated' (Aislado)
}

export interface TradeEntryContext {
  regime?: MarketRegime;
  riskProfile?: RiskProfile;
  timeframe?: string;
  rsi?: number;
  emaFast?: number;
  emaSlow?: number;
  emaDistancePercent?: number;
  atrPercentile?: number;
  fundingRate?: number;
  stopLossPercent?: number;
  takeProfitPercent?: number;
}

export interface Position {
  posId: string;
  instId: string;
  side: 'long' | 'short';
  sz: number;
  avgPx: number;
  markPx: number;
  upl: number;
  uplRatio: number; // percentage e.g. 1.45 means +1.45%
  stopLossPx: number;
  takeProfitPx: number;
  initialStopLossPx: number;
  breakEvenActivated: boolean;
  trailingActivated: boolean;
  highestPx: number;
  lowestPx: number;
  openedAt: number;
  mode: TradingMode;
  sector: Sector;
  strategyId: string;
  clOrdId: string;
  orphan?: boolean;
  entryContext?: TradeEntryContext;
}

export interface OrderRecord {
  ordId: string;
  clOrdId: string;
  instId: string;
  side: 'buy' | 'sell';
  posSide: 'long' | 'short';
  ordType: 'market' | 'limit';
  sz: number;
  px: number;
  entryPx?: number;
  stopLossPx?: number;
  takeProfitPx?: number;
  state: 'filled' | 'canceled' | 'rejected' | 'pending';
  pnl?: number;
  pnlPercent?: number;
  fee?: number;
  netPnlAfterFees?: number;
  durationMs?: number;
  marketRegime?: MarketRegime;
  riskProfile?: RiskProfile;
  timeframe?: string;
  entryContext?: TradeEntryContext;
  reason: string;
  mode: TradingMode;
  strategyId: string;
  createdAt: number;
}

export interface LogEntry {
  id: string;
  ts: number;
  level: 'INFO' | 'SIGNAL' | 'WARN' | 'ERROR' | 'RISK' | 'KILL';
  component: string;
  message: string;
  meta?: Record<string, unknown>;
}

export interface AuditEntry {
  id: string;
  userId: string;
  userEmail: string;
  ts: number;
  action:
    | 'LOGIN'
    | 'LOGOUT'
    | 'BOT_START'
    | 'BOT_STOP'
    | 'BOT_PAUSE'
    | 'BOT_RESET_KILL'
    | 'PANIC_BUTTON'
    | 'MODE_SWITCH'
    | 'CREDENTIALS_UPDATE'
    | 'PROPOSAL_APPROVE'
    | 'PROPOSAL_REJECT'
    | 'WATCHLIST_UPDATE'
    | 'STRATEGY_CONFIG_UPDATE'
    | 'RISK_PROFILE_CHANGE'
    | 'TELEGRAM_CONFIG_UPDATE'
    | 'MANUAL_POSITION_CLOSE'
    | 'POSITIONS_SYNC'
    | 'AUTONOMOUS_STRATEGY_SWITCH'
    | 'STRATEGY_SWITCH_PROPOSED'
    | 'WEEKLY_WALK_FORWARD'
    | 'AUTO_CALIBRATION_APPLIED'
    | 'AUTO_CALIBRATION_ROLLBACK'
    | 'ADAPTIVE_BLOCK_TRIGGERED'
    | 'SHUTDOWN'
    | 'STARTUP_RECONCILIATION';
  details: string;
  mode: TradingMode;
}

export interface TelegramEventPreferences {
  tradeOpen: boolean;
  tradeClose: boolean;
  killSwitch: boolean;
  criticalError: boolean;
  healthCheckFail: boolean;
  dailySummary: boolean;
  strategyRecommendation: boolean;
  watchlistReview: boolean;
  lifecycle: boolean; // startup / shutdown
}

export interface TelegramConfigView {
  configured: boolean;
  maskedToken: string;
  chatId: string;
  events: TelegramEventPreferences;
}

export interface OkxCredentialsInput {
  mode: TradingMode;
  apiKey: string;
  secretKey: string;
  passphrase: string;
}

export interface OkxCredentialsStatus {
  demoConfigured: boolean;
  demoMaskedKey: string;
  liveConfigured: boolean;
  liveMaskedKey: string;
}

export interface AccountBalance {
  totalEqUsdt: number;
  availEqUsdt: number;
  usdtEqUsdt?: number;
  frozenUsdt: number;
  unrealizedPnlUsdt: number;
  dailyRealizedPnlUsdt: number;
  dailyRealizedPnlPercent: number;
  initialDailyBalanceUsdt: number;
  mode: TradingMode;
  source: 'okx_api' | 'demo_simulator' | 'okx_api_error';
  error?: string;
  updatedAt: number;
}

export interface CumulativeStats {
  mode: TradingMode;
  pnlUsdt: number;
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  updatedAt: number;
}

export interface BacktestMetrics {
  profitFactor: number;
  maxDrawdownPercent: number;
  sharpeRatio: number;
  winratePercent: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  netPnlUsdt: number;
  netPnlPercent: number;
  startBalance: number;
  endBalance: number;
  regimeDetected: MarketRegime;
  totalFeesUsdt?: number;
  totalSlippageUsdt?: number;
  feeRatePercent?: number;
  slippageRatePercent?: number;
}

export interface BacktestTrade {
  entryTs: number;
  exitTs: number;
  instId: string;
  side: 'long' | 'short';
  entryPx: number;
  exitPx: number;
  sz: number;
  pnlUsdt: number;
  pnlPercent: number;
  feeUsdt?: number;
  slippageUsdt?: number;
  exitReason: 'TP' | 'SL' | 'TRAILING_SL' | 'BREAK_EVEN' | 'OPPOSITE_SIGNAL' | 'END_OF_DATA';
}

export interface BacktestResult {
  id: string;
  instId: string;
  timeframe: string;
  strategyId: string;
  candlesCount: number;
  storageSource: 'upstash_cache' | 'object_storage_parquet_gz' | 'okx_rest';
  metrics: BacktestMetrics;
  equityCurve: Array<{ ts: number; equity: number; drawdownPercent: number }>;
  trades: BacktestTrade[];
  paramsUsed: Partial<StrategyConfig>;
  executedAt: number;
}

export interface StrategyProposal {
  id: string;
  type: 'strategy_switch' | 'parameter_optimization' | 'walk_forward';
  createdAt: number;
  status: 'pending' | 'approved' | 'rejected';
  instId: string;
  timeframe: string;
  regime: MarketRegime;
  recommendedStrategyId?: 'ema_rsi' | 'bollinger_trend' | 'mean_reversion';
  proposedParams?: Partial<StrategyConfig>;
  metrics: {
    profitFactor: number;
    maxDrawdownPercent: number;
    sharpeRatio: number;
    winratePercent: number;
    totalTrades: number;
    netPnlPercent: number;
    inSampleReturnPercent?: number;
    outOfSampleReturnPercent?: number;
    oosEfficiencyRatio?: number;
    verdict?: 'PASA' | 'RECHAZADO';
  };
  reason: string;
}

export interface BotStatusSnapshot {
  state: BotState;
  mode: TradingMode;
  killReason: string | null;
  cooldownUntil: number | null;
  consecutiveLosses: number;
  consecutiveOrderErrors: number;
  ordersLastHour: number;
  lastTransitionTs: number;
  lastActivationTs: number | null;
  lastProcessedCandleTs: number | null;
  wsConnected: boolean;
  wsLastMessageTs: number | null;
  wsDisconnectedSeconds: number;
  activeInstId: string;
  watchlist: string[];
  activeRegime: MarketRegime;
  portfolioRiskPercent: number;
  correlationMatrix: Record<string, Record<string, number>>;
  telegramConfigured?: boolean;
  autoStartOnBoot?: boolean;
  okxAccountConfig?: OkxAccountConfig;
}

export interface WeeklyHealthCheckProfileMetrics {
  profile: RiskProfile;
  label: string;
  pnlPercent: number;
  winRate: number;
  maxDrawdown: number;
  profitFactor: number;
  totalTrades: number;
}

export interface WeeklyHealthCheckResult {
  id: string;
  executedAt: number;
  executedAtIso: string;
  trigger: 'scheduled' | 'manual';
  instId: string;
  timeframe: '1H';
  candlesCount: number;
  usedCache: boolean;
  currentProfile: RiskProfile;
  currentProfileLabel: string;
  bestProfile: RiskProfile;
  bestProfileLabel: string;
  currentMetrics: WeeklyHealthCheckProfileMetrics;
  bestMetrics: WeeklyHealthCheckProfileMetrics;
  pnlDiffPercent: number;
  notified: boolean;
  notifyReason: string;
  allProfiles: WeeklyHealthCheckProfileMetrics[];
}

export type WatchlistPairStatus = 'healthy' | 'warning' | 'critical';

export interface WatchlistPairReview {
  instId: string;
  sector: Sector;
  tradesCount: number;
  pnlUsdt: number;
  winRate: number;
  avgVolume24h: number;
  volumeChangePercent: number;
  daysSinceLastTrade: number | null;
  status: WatchlistPairStatus;
  reason: string;
}

export interface WatchlistReplacementSuggestion {
  replaceInstId?: string;
  suggestedInstId: string;
  sector: Sector;
  volume24hUsdt: number;
  lastPx: number;
  change24hPercent: number;
  reason: string;
}

export interface WatchlistReviewReport {
  id: string;
  executedAt: number;
  executedAtIso: string;
  trigger: 'scheduled' | 'manual';
  watchlistCount: number;
  healthyCount: number;
  warningCount: number;
  criticalCount: number;
  pairs: WatchlistPairReview[];
  suggestions: WatchlistReplacementSuggestion[];
  notified: boolean;
  notifyNote?: string;
}

export interface TradePerformanceBucket {
  key: string;
  label: string;
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  winRatePercent: number;
  netPnlUsdt: number;
  totalFeesUsdt: number;
  profitFactor: number;
  avgDurationMinutes: number | null;
}

export interface TradePerformanceBreakdown {
  mode: TradingMode;
  totalClosedTrades: number;
  withFullContextCount: number;
  byStrategy: TradePerformanceBucket[];
  byRegime: TradePerformanceBucket[];
  byStrategyAndRegime: TradePerformanceBucket[];
  byPair: TradePerformanceBucket[];
}

export interface WeeklyWalkForwardResult {
  id: string;
  executedAt: number;
  executedAtIso: string;
  trigger: 'scheduled' | 'manual';
  instId: string;
  timeframe: string;
  verdict: 'PASA' | 'RECHAZADO';
  efficiencyRatioPercent: number;
  inSampleNetPnlPercent: number;
  outOfSampleNetPnlPercent: number;
  outOfSampleProfitFactor: number;
  outOfSampleWinratePercent: number;
  outOfSampleMaxDrawdownPercent: number;
  outOfSampleTrades: number;
  bestParams: {
    emaFast: number;
    emaSlow: number;
    stopLossPercent: number;
    takeProfitPercent: number;
  };
  proposalCreated: boolean;
  proposalId?: string;
  autoApplied?: boolean;
  notified: boolean;
  note: string;
}

export interface AdaptiveBlockEntry {
  key: string; // e.g. 'pair:DOGE-USDT-SWAP' or 'combo:ema_rsi::RANGING'
  scope: 'pair' | 'strategy_regime';
  label: string;
  instId?: string;
  strategyId?: string;
  regime?: MarketRegime;
  triggeredAt: number;
  blockedUntil: number;
  tradesEvaluatedAtBlock: number;
  profitFactorAtBlock: number;
  netPnlAtBlock: number;
  reason: string;
}

export interface CalibrationRollbackCheckpoint {
  checkpointId: string;
  mode: TradingMode;
  appliedAt: number;
  sourceProposalId: string;
  previousParams: {
    emaFast: number;
    emaSlow: number;
    stopLossPercent: number;
    takeProfitPercent: number;
  };
  appliedParams: {
    emaFast: number;
    emaSlow: number;
    stopLossPercent: number;
    takeProfitPercent: number;
  };
  status: 'monitoring' | 'confirmed' | 'rolled_back';
  evaluatedTrades: number;
  postProfitFactor?: number;
  postNetPnlUsdt?: number;
  resolvedAt?: number;
  note?: string;
}

export interface SelfAdaptationEvent {
  id: string;
  ts: number;
  mode: TradingMode;
  type: 'strategy_switch' | 'auto_calibration' | 'rollback' | 'block' | 'unblock';
  summary: string;
}

export interface SelfAdaptationStatus {
  mode: TradingMode;
  configuredMode: SelfAdaptationMode;
  activeInCurrentMode: boolean;
  minTradesForHistoryRules: number;
  activeBlocks: AdaptiveBlockEntry[];
  checkpoint: CalibrationRollbackCheckpoint | null;
  recentEvents: SelfAdaptationEvent[];
}

