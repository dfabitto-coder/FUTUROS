export type BotState = 'STOPPED' | 'RUNNING' | 'PAUSED' | 'KILLED';
export type TradingMode = 'demo' | 'live';
export type RiskProfile =
  | 'muy_conservador'
  | 'conservador'
  | 'normal'
  | 'arriesgado'
  | 'muy_arriesgado';
export type MarginMode = 'cross' | 'isolated';
export type SupportedTimeframe = '1m' | '5m' | '15m' | '1H' | '4H' | '1D';
export type MarketRegime = 'TRENDING_UP' | 'TRENDING_DOWN' | 'RANGING' | 'HIGH_VOLATILITY';
export type StrategySwitchMode = 'auto' | 'propose' | 'off';
export type SelfAdaptationMode = 'off' | 'demo_only' | 'demo_and_live';
export type Sector = 'L1' | 'DeFi' | 'Memes' | 'Infra' | 'L2';

export interface OkxAccountConfig {
  acctLv: '1' | '2' | '3' | '4' | 'unknown';
  acctLvLabel: string;
  posMode: 'long_short_mode' | 'net_mode' | 'unknown';
  posModeLabel: string;
  isSimpleMode: boolean;
  connected: boolean;
  error?: string;
  updatedAt: number;
}

export type ActiveTab =
  | 'dashboard'
  | 'history'
  | 'settings'
  | 'lab'
  | 'strategy'
  | 'audit';

export interface StrategyConfig {
  riskProfile?: RiskProfile;
  tdMode?: MarginMode;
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
  maxAdverseFundingRate: number;
  enableAtrFilter: boolean;
  atrPeriod: number;
  atrLookback: number;
  atrMinPercentile: number;
  atrMaxPercentile: number;
  inverseAtrSizing: boolean;
  riskPercent: number;
  stopLossPercent: number;
  takeProfitPercent: number;
  trailingStopEnabled: boolean;
  trailingStopPercent: number;
  breakEvenEnabled: boolean;
  breakEvenTriggerPercent: number;
  minTimeBetweenTradesMs: number;
  maxDailyLossPercentDemo: number;
  maxDailyLossPercentLive: number;
  maxOrdersPerHour: number;
  maxTotalOpenPositions: number;
  maxOpenPositionsPerSector: number;
  correlationRiskLimit: number;
  maxConsecutiveLosses: number;
  cooldownHours: number;
  requireManualResumeAfterCooldown: boolean;
  autonomousMode?: boolean;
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
  uplRatio: number;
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
}

export interface AuditEntry {
  id: string;
  userId: string;
  userEmail: string;
  ts: number;
  action: string;
  details: string;
  mode: TradingMode;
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

export interface DailyStats {
  date: string;
  pnlUsdt: number;
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  maxDrawdownPercent: number;
  startingBalanceUsdt: number;
}

export interface CumulativeStats {
  mode: TradingMode;
  pnlUsdt: number;
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  updatedAt: number;
}

export interface FullBotSnapshot {
  status: BotStatusSnapshot;
  balance: AccountBalance;
  openPositions: Position[];
  config: StrategyConfig;
  dailyStats: DailyStats;
  cumulativeStats?: CumulativeStats;
  performanceBreakdown?: TradePerformanceBreakdown;
  selfAdaptationStatus?: SelfAdaptationStatus;
  recentLogs: LogEntry[];
  recentOrders: OrderRecord[];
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

export interface ChartCandlePoint {
  ts: number;
  o: number;
  h: number;
  l: number;
  c: number;
  vol: number;
  emaFast: number;
  emaSlow: number;
  rsi: number;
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
  key: string;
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

