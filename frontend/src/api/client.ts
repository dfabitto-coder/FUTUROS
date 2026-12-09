import {
  AuditEntry,
  ChartCandlePoint,
  FullBotSnapshot,
  LogEntry,
  MarketRegime,
  OkxAccountConfig,
  OrderRecord,
  Position,
  RiskProfile,
  SelfAdaptationStatus,
  StrategyConfig,
  StrategyProposal,
  TradePerformanceBreakdown,
  TradingMode,
  WatchlistReviewReport,
  WeeklyHealthCheckResult,
  WeeklyWalkForwardResult,
} from '../types/index';

const TOKEN_STORAGE_KEY = 'bot_okx_session_token';
const USER_STORAGE_KEY = 'bot_okx_user_profile';

export function getStoredSessionToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setStoredSessionToken(token: string | null): void {
  if (token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    localStorage.removeItem(USER_STORAGE_KEY);
  }
}

export function getStoredUser(): { userId: string; email: string } | null {
  const raw = localStorage.getItem(USER_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { userId: string; email: string };
    if (parsed && parsed.userId && parsed.email) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export function setStoredUser(user: { userId: string; email: string } | null): void {
  if (user) {
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
  } else {
    localStorage.removeItem(USER_STORAGE_KEY);
  }
}

export const NETWORK_CONNECTION_ERROR_MSG =
  'Error de conexión. Revisa tu internet o intenta de nuevo. Si el servidor estaba dormido, puede tardar unos segundos en despertar';

const BASE_API_PREFIX = '/api';

function resolveRelativeApiUrl(path: string): string {
  if (path.startsWith('/api/') || path === '/api' || path.startsWith('/health')) {
    return path;
  }
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${BASE_API_PREFIX}${cleanPath}`;
}

const VAULT_STORAGE_KEY = 'bot_okx_vault_token';

async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getStoredSessionToken();
  const vaultToken = localStorage.getItem(VAULT_STORAGE_KEY);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  if (vaultToken && vaultToken.startsWith('v1.')) {
    headers['x-bot-vault'] = vaultToken;
  }

  const relativeUrl = resolveRelativeApiUrl(path);

  let res: Response;
  try {
    res = await fetch(relativeUrl, {
      ...options,
      headers,
      credentials: 'include',
      cache: 'no-store',
    });
  } catch {
    throw new Error(NETWORK_CONNECTION_ERROR_MSG);
  }

  const data = await res.json().catch(() => ({}));
  if (typeof data?.vaultToken === 'string' && data.vaultToken.startsWith('v1.')) {
    localStorage.setItem(VAULT_STORAGE_KEY, data.vaultToken);
  }
  if (!res.ok) {
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      throw new Error(NETWORK_CONNECTION_ERROR_MSG);
    }
    throw new Error(data.error || data.message || `HTTP Error ${res.status}`);
  }
  return data as T;
}

export const botApi = {
  // Auth
  login: (email: string, password: string) =>
    apiRequest<{ ok: boolean; sessionId: string; user: { userId: string; email: string } }>(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ email, password }) }
    ),
  register: (email: string, password: string) =>
    apiRequest<{ ok: boolean; sessionId: string; user: { userId: string; email: string } }>(
      '/api/auth/register',
      { method: 'POST', body: JSON.stringify({ email, password }) }
    ),
  logout: () => apiRequest<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  me: () =>
    apiRequest<{
      ok: boolean;
      user: { userId: string; email: string };
      defaultOperatorEmail: string;
    }>('/api/auth/me'),

  // Bot Control & Snapshot
  getSnapshot: (fresh = false) =>
    apiRequest<FullBotSnapshot>(`/api/bot/snapshot${fresh ? '?fresh=1' : ''}`),
  syncPositions: () =>
    apiRequest<{ ok: boolean; message: string; openPositions: Position[] }>(
      '/api/bot/sync-positions',
      { method: 'POST' }
    ),
  getAccountConfig: (mode?: TradingMode) =>
    apiRequest<OkxAccountConfig>(
      `/api/bot/account-config${mode ? `?mode=${encodeURIComponent(mode)}` : ''}`
    ),
  getChart: (instId: string) =>
    apiRequest<{
      instId: string;
      timeframe: string;
      regime: MarketRegime;
      candles: ChartCandlePoint[];
      lastSignal: {
        action: string;
        reason: string;
        indicators: {
          emaFastCurr: number;
          emaSlowCurr: number;
          rsiCurr: number;
          atrCurr: number;
          atrPercentile: number;
          htfTrend: string;
          fundingRate: number;
        };
      } | null;
    }>(`/api/bot/chart?instId=${encodeURIComponent(instId)}`),

  startBot: () => apiRequest<{ ok: boolean; message: string }>('/api/bot/start', { method: 'POST' }),
  pauseBot: () => apiRequest<{ ok: boolean; message: string }>('/api/bot/pause', { method: 'POST' }),
  stopBot: () => apiRequest<{ ok: boolean; message: string }>('/api/bot/stop', { method: 'POST' }),
  resetKill: () =>
    apiRequest<{ ok: boolean; message: string }>('/api/bot/reset-kill', { method: 'POST' }),
  panicButton: () =>
    apiRequest<{ ok: boolean; closedCount: number; message: string }>('/api/bot/panic', {
      method: 'POST',
    }),
  switchMode: (mode: TradingMode, confirmationText?: string) =>
    apiRequest<{ ok: boolean; message: string }>('/api/bot/mode', {
      method: 'POST',
      body: JSON.stringify({ mode, confirmationText }),
    }),
  setRiskProfile: (profile: RiskProfile) =>
    apiRequest<{ ok: boolean; profile: RiskProfile; config: StrategyConfig; message: string }>(
      '/api/bot/risk-profile',
      {
        method: 'POST',
        body: JSON.stringify({ profile }),
      }
    ),
  getRecommendedProfile: (instId?: string) =>
    apiRequest<{
      ok: boolean;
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
    }>(`/api/bot/recommended-profile${instId ? `?instId=${encodeURIComponent(instId)}` : ''}`),
  updateConfig: (partial: Partial<StrategyConfig>) =>
    apiRequest<{ ok: boolean; config: StrategyConfig; message: string }>('/api/bot/config', {
      method: 'PUT',
      body: JSON.stringify(partial),
    }),
  getWatchlist: () =>
    apiRequest<{
      ok: boolean;
      instIds: string[];
      watchlist: string[];
      activeInstId: string;
      vaultToken?: string;
    }>('/api/watchlist'),
  saveWatchlist: (instIds: string[], activeInstId?: string) =>
    apiRequest<{
      ok: boolean;
      instIds: string[];
      watchlist: string[];
      activeInstId: string;
      vaultToken?: string;
    }>('/api/watchlist', {
      method: 'PUT',
      body: JSON.stringify({ instIds, watchlist: instIds, activeInstId }),
    }),
  updateWatchlist: (instIds: string[], activeInstId?: string) =>
    apiRequest<{
      ok: boolean;
      instIds: string[];
      watchlist: string[];
      activeInstId: string;
      vaultToken?: string;
    }>('/api/watchlist', {
      method: 'PUT',
      body: JSON.stringify({ instIds, watchlist: instIds, activeInstId }),
    }),
  setActivePair: (instId: string) =>
    apiRequest<{ ok: boolean; activeInstId: string }>('/api/bot/active-pair', {
      method: 'POST',
      body: JSON.stringify({ instId }),
    }),
  evaluateNow: (instId: string) =>
    apiRequest<{ executed: boolean; message: string }>('/api/bot/evaluate-now', {
      method: 'POST',
      body: JSON.stringify({ instId }),
    }),
  forceHealthCheck: () =>
    apiRequest<{
      ok: boolean;
      result: WeeklyHealthCheckResult;
      history: WeeklyHealthCheckResult[];
    }>('/api/bot/force-health-check', {
      method: 'POST',
    }),
  getHealthCheckHistory: () =>
    apiRequest<{
      ok: boolean;
      lastRunIso: string | null;
      lastRunTs: number;
      history: WeeklyHealthCheckResult[];
    }>('/api/bot/health-check-history'),
  forceWatchlistReview: () =>
    apiRequest<{
      ok: boolean;
      report: WatchlistReviewReport;
      history: WatchlistReviewReport[];
    }>('/api/bot/force-watchlist-review', {
      method: 'POST',
    }),
  getWatchlistReviewHistory: () =>
    apiRequest<{
      ok: boolean;
      lastRunIso: string | null;
      lastRunTs: number;
      history: WatchlistReviewReport[];
    }>('/api/bot/watchlist-review-history'),
  forceWeeklyWalkForward: () =>
    apiRequest<{
      ok: boolean;
      result: WeeklyWalkForwardResult;
      history: WeeklyWalkForwardResult[];
    }>('/api/bot/force-walk-forward-weekly', {
      method: 'POST',
    }),
  getWeeklyWalkForwardHistory: () =>
    apiRequest<{
      ok: boolean;
      lastRunIso: string | null;
      lastRunTs: number;
      history: WeeklyWalkForwardResult[];
    }>('/api/bot/walk-forward-weekly-history'),

  // Credentials (Encrypted AES-256-GCM in Upstash Redis + Server Vault)
  getCredentialsStatus: () =>
    apiRequest<{
      ok?: boolean;
      demoConfigured: boolean;
      demoMaskedKey: string;
      liveConfigured: boolean;
      liveMaskedKey: string;
      telegramConfigured?: boolean;
      telegramMaskedToken?: string;
      telegramChatId?: string;
      cronSecretConfigured?: boolean;
      cronSecretMasked?: string;
      upstashQuotaExceeded?: boolean;
      upstashQuotaError?: string | null;
      vaultToken?: string;
    }>('/api/credentials/status'),
  saveCredentials: (payload: {
    mode?: TradingMode;
    apiKey?: string;
    secretKey?: string;
    passphrase?: string;
    botToken?: string;
    chatId?: string;
    cronSecret?: string;
  }) =>
    apiRequest<{
      ok: boolean;
      message: string;
      vaultToken?: string;
      status?: {
        demoConfigured: boolean;
        demoMaskedKey: string;
        liveConfigured: boolean;
        liveMaskedKey: string;
        telegramConfigured?: boolean;
        cronSecretConfigured?: boolean;
        cronSecretMasked?: string;
        upstashQuotaExceeded?: boolean;
        upstashQuotaError?: string | null;
        vaultToken?: string;
      };
    }>('/api/credentials', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  purgeUpstashCache: () =>
    apiRequest<{
      ok: boolean;
      deletedCount: number;
      message: string;
    }>('/api/credentials/purge-cache', {
      method: 'POST',
    }),
  triggerCronTick: (token: string) =>
    apiRequest<{
      status: 'ok' | 'error';
      action: 'hold' | 'traded';
      state?: string;
      mode?: string;
      details?: string;
      error?: string;
    }>(`/api/cron/tick?token=${encodeURIComponent(token)}`),

  // Orders & Positions
  getOrders: () =>
    apiRequest<{
      orders: OrderRecord[];
      dailyStats: {
        date: string;
        pnlUsdt: number;
        tradesCount: number;
        winsCount: number;
        lossesCount: number;
        maxDrawdownPercent: number;
      };
      openPositions: Position[];
      performanceBreakdown?: TradePerformanceBreakdown;
    }>('/api/orders'),
  sendDemoOrder: (instId: string, side: 'long' | 'short') =>
    apiRequest<{ ok: boolean; message: string; order?: OrderRecord }>('/api/orders/demo-order', {
      method: 'POST',
      body: JSON.stringify({ instId, side }),
    }),
  closePosition: (posId: string) =>
    apiRequest<{ ok: boolean; message: string }>('/api/orders/close-position', {
      method: 'POST',
      body: JSON.stringify({ posId }),
    }),

  // Logs
  getLogs: (level = 'ALL') =>
    apiRequest<{ logs: LogEntry[] }>(`/api/logs?level=${encodeURIComponent(level)}&limit=250`),

  // Lab: Backtesting, Optimizer, Walk-Forward, MetaController & Proposals
  getProposals: () => apiRequest<{ proposals: StrategyProposal[] }>('/api/proposals'),
  runBacktest: (params: {
    instId: string;
    timeframe: string;
    candlesCount: number;
    riskProfile?: RiskProfile;
    customParams?: Partial<StrategyConfig>;
  }) =>
    apiRequest<{
      ok: boolean;
      riskProfile?: RiskProfile;
      result: {
        id: string;
        instId: string;
        timeframe: string;
        storageSource: string;
        candlesCount: number;
        metrics: {
          profitFactor: number;
          maxDrawdownPercent: number;
          sharpeRatio: number;
          winratePercent: number;
          totalTrades: number;
          winningTrades: number;
          losingTrades: number;
          netPnlUsdt: number;
          netPnlPercent: number;
          totalFeesUsdt?: number;
          totalSlippageUsdt?: number;
          feeRatePercent?: number;
          slippageRatePercent?: number;
          regimeDetected: MarketRegime;
        };
        equityCurve: Array<{ ts: number; equity: number; drawdownPercent: number }>;
        trades: Array<{
          entryTs: number;
          exitTs: number;
          side: 'long' | 'short';
          entryPx: number;
          exitPx: number;
          sz: number;
          pnlUsdt: number;
          pnlPercent: number;
          feeUsdt?: number;
          slippageUsdt?: number;
          exitReason: string;
        }>;
      };
    }>('/api/proposals/backtest', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  compareRiskProfiles: (params: {
    instId: string;
    timeframe: string;
    candlesCount: number;
  }) =>
    apiRequest<{
      ok: boolean;
      instId: string;
      timeframe: string;
      candlesCount: number;
      bestProfile: RiskProfile;
      comparisons: Array<{
        profile: RiskProfile;
        label: string;
        params: {
          riskPercent: number;
          maxTotalOpenPositions: number;
          stopLossPercent: number;
          takeProfitPercent: number;
        };
        metrics: {
          profitFactor: number;
          maxDrawdownPercent: number;
          sharpeRatio: number;
          winratePercent: number;
          totalTrades: number;
          winningTrades: number;
          losingTrades: number;
          netPnlUsdt: number;
          netPnlPercent: number;
          regimeDetected: MarketRegime;
        };
      }>;
    }>('/api/proposals/compare-profiles', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  startGridSearchJob: (params: {
    instId: string;
    timeframe?: string;
    riskProfile?: RiskProfile;
    candlesCount?: number;
    minTradesRequired?: number;
  }) =>
    apiRequest<{
      ok: boolean;
      result: unknown;
      proposals?: StrategyProposal[];
    }>('/api/proposals/grid-search', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  startWalkForwardJob: (instId: string, inSampleRatio = 0.7) =>
    apiRequest<{
      ok: boolean;
      status: 'processing';
      jobId: string;
    }>('/api/lab/walk-forward', {
      method: 'POST',
      body: JSON.stringify({ instId, inSampleRatio }),
    }),
  getLabJobStatus: (jobId: string) =>
    apiRequest<{
      ok: boolean;
      jobId: string;
      type: 'grid-search' | 'walk-forward';
      instId: string;
      status: 'pending' | 'running' | 'completed' | 'failed';
      progress: number;
      stage: string;
      createdAt: number;
      updatedAt: number;
      error?: string;
      proposals?: StrategyProposal[];
      report?: unknown;
      result?: unknown;
    }>(`/api/lab/jobs/${encodeURIComponent(jobId)}`),
  runMetaController: (instId: string) =>
    apiRequest<{
      ok: boolean;
      report: {
        regime: MarketRegime;
        rankings: Array<{
          strategyId: string;
          name: string;
          profitFactor: number;
          maxDrawdownPercent: number;
          sharpeRatio: number;
          winratePercent: number;
          totalTrades: number;
          netPnlPercent: number;
        }>;
        proposal: StrategyProposal;
      };
    }>('/api/proposals/meta-evaluate', {
      method: 'POST',
      body: JSON.stringify({ instId }),
    }),
  approveProposal: (id: string) =>
    apiRequest<{ ok: boolean; message: string; proposal: StrategyProposal }>(
      `/api/proposals/${id}/approve`,
      { method: 'POST' }
    ),
  rejectProposal: (id: string) =>
    apiRequest<{ ok: boolean; message: string; proposal: StrategyProposal }>(
      `/api/proposals/${id}/reject`,
      { method: 'POST' }
    ),

  // Telegram Notifications
  getTelegramConfig: () =>
    apiRequest<{
      configured: boolean;
      tokenFormatValid?: boolean;
      maskedToken: string;
      chatId: string;
      vaultToken?: string;
      events: {
        tradeOpen: boolean;
        tradeClose: boolean;
        killSwitch: boolean;
        criticalError: boolean;
        healthCheckFail: boolean;
        dailySummary: boolean;
        strategyRecommendation: boolean;
        watchlistReview: boolean;
        lifecycle: boolean;
      };
    }>('/api/notifications'),
  saveTelegramConfig: (payload: {
    botToken?: string;
    chatId?: string;
    events: {
      tradeOpen: boolean;
      tradeClose: boolean;
      killSwitch: boolean;
      criticalError: boolean;
      healthCheckFail: boolean;
      dailySummary: boolean;
      strategyRecommendation: boolean;
      watchlistReview: boolean;
      lifecycle: boolean;
    };
  }) =>
    apiRequest<{
      ok: boolean;
      message: string;
      vaultToken?: string;
      events?: {
        tradeOpen: boolean;
        tradeClose: boolean;
        killSwitch: boolean;
        criticalError: boolean;
        healthCheckFail: boolean;
        dailySummary: boolean;
        strategyRecommendation: boolean;
        watchlistReview: boolean;
        lifecycle: boolean;
      };
      config?: {
        configured: boolean;
        tokenFormatValid?: boolean;
        maskedToken: string;
        chatId: string;
        events: {
          tradeOpen: boolean;
          tradeClose: boolean;
          killSwitch: boolean;
          criticalError: boolean;
          healthCheckFail: boolean;
          dailySummary: boolean;
          strategyRecommendation: boolean;
          watchlistReview: boolean;
          lifecycle: boolean;
        };
      };
    }>('/api/notifications', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testTelegram: (payload?: { botToken?: string; chatId?: string }) =>
    apiRequest<{ ok: boolean; message: string }>('/api/notifications/test', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  // Audit Log
  getAuditLogs: (action = 'ALL', date = '') =>
    apiRequest<{ entries: AuditEntry[] }>(
      `/api/audit?action=${encodeURIComponent(action)}&date=${encodeURIComponent(date)}`
    ),

  // Health
  getHealthDetailed: () =>
    apiRequest<{
      status: string;
      uptimeSeconds: number;
      memoryMb: { rss: number; heapUsed: number; heapTotal: number };
      openPositionsCount: number;
      lastProcessedCandleTs: number | null;
      lastError: string | null;
      upstash: { connected: boolean; driver: string; latencyMs: number };
      okxWebSocket: { connected: boolean; endpoint: string; disconnectedSeconds: number };
    }>('/api/health/detailed'),

  getSelfAdaptationStatus: () =>
    apiRequest<{ ok: boolean; status: SelfAdaptationStatus }>('/api/bot/self-adaptation/status'),
  clearAdaptiveBlock: (blockKey: string) =>
    apiRequest<{ ok: boolean; status: SelfAdaptationStatus }>(
      '/api/bot/self-adaptation/clear-block',
      {
        method: 'POST',
        body: JSON.stringify({ blockKey }),
      }
    ),
};
