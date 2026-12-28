import {
  AccountBalance,
  Candle,
  InstrumentInfo,
  MarginMode,
  OkxAccountConfig,
  OrderRecord,
  Position,
  TradingMode,
} from '../types/index.js';
import {
  DEFAULT_INSTRUMENTS,
  getSectorForInstrument,
  registerDynamicContractValue,
} from '../config/strategy.config.js';
import { roundPriceToTick } from '../strategy/indicators.js';
import { getOkxTimestamp, signOkxRequest } from '../utils/signature.js';
import { upstash } from './upstashClient.js';

const OKX_BASE_URL = 'https://www.okx.com';

interface OkxApiCredentials {
  apiKey: string;
  secretKey: string;
  passphrase: string;
}

/**
 * Deterministic fallback candle generator when outbound network to www.okx.com
 * is blocked or rate-limited in isolated container environments.
 */
function generateDeterministicCandles(instId: string, bar: string, limit: number): Candle[] {
  const baseMap: Record<string, number> = {
    'BTC-USDT-SWAP': 91450,
    'ETH-USDT-SWAP': 3120,
    'SOL-USDT-SWAP': 194.5,
    'AVAX-USDT-SWAP': 34.8,
    'LINK-USDT-SWAP': 18.4,
    'UNI-USDT-SWAP': 11.2,
    'DOGE-USDT-SWAP': 0.285,
  };
  const basePrice = baseMap[instId] || 100;
  const barMsMap: Record<string, number> = {
    '1m': 60_000,
    '5m': 300_000,
    '15m': 900_000,
    '1H': 3_600_000,
    '4H': 14_400_000,
  };
  const stepMs = barMsMap[bar] || 300_000;
  const nowAligned = Math.floor(Date.now() / stepMs) * stepMs;
  const candles: Candle[] = [];

  let price = basePrice * 0.985;
  const seedOffset = instId.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);

  for (let i = limit - 1; i >= 0; i--) {
    const ts = nowAligned - i * stepMs;
    const stepIndex = Math.floor(ts / stepMs) + seedOffset;
    const wave1 = Math.sin(stepIndex / 9) * 0.0032;
    const wave2 = Math.cos(stepIndex / 23) * 0.0045;
    const micro = ((stepIndex * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.495;
    const deltaPct = wave1 + wave2 + micro * 0.0022;

    const o = Number(price.toPrecision(6));
    const c = Number((o * (1 + deltaPct)).toPrecision(6));
    const spread = Math.abs(c - o) + o * 0.0018;
    const h = Number((Math.max(o, c) + spread * 0.65).toPrecision(6));
    const l = Number((Math.min(o, c) - spread * 0.55).toPrecision(6));
    const vol = Math.round(120 + Math.abs(deltaPct) * 85000);

    candles.push({
      ts,
      o,
      h,
      l,
      c,
      vol,
      confirm: i > 0,
    });
    price = c;
  }
  return candles;
}

const ACCT_LV_LABELS: Record<string, string> = {
  '1': 'Modo Simple (Spot — No permite futuros/SWAP)',
  '2': 'Margen de una sola moneda (Single-Currency Margin)',
  '3': 'Margen multi-moneda (Multi-Currency Margin)',
  '4': 'Margen de cartera (Portfolio Margin)',
};

const POS_MODE_LABELS: Record<string, string> = {
  long_short_mode: 'Modo Long/Short (Cobertura)',
  net_mode: 'Modo de posición Neto (Unidireccional)',
};

export class OkxRestClient {
  private confirmedOrderCache: Map<string, OrderRecord> = new Map();
  private accountConfigCache: Map<string, { config: OkxAccountConfig; ts: number }> = new Map();
  private accountBalanceCache: Map<string, { balance: AccountBalance; ts: number }> = new Map();
  private lastKnownGoodBalance: Map<string, AccountBalance> = new Map();
  private balanceRetryAfter: Map<string, { retryAt: number; error: string }> = new Map();
  private ordersHistoryCache: Map<string, { orders: OrderRecord[]; ts: number }> = new Map();
  private candlesMemoryCache: Map<string, { candles: Candle[]; ts: number }> = new Map();
  private instrumentInfoCache: Map<string, { info: InstrumentInfo; ts: number }> = new Map();
  private instrumentTradabilityCache: Map<
    string,
    { tradable: boolean; reason?: string; ts: number }
  > = new Map();
  private swapTickersCache: {
    ts: number;
    tickers: Array<{
      instId: string;
      lastPx: number;
      volUsdt24h: number;
      change24hPercent: number;
    }>;
  } | null = null;

  public invalidateBalanceCache(): void {
    this.accountBalanceCache.clear();
    this.balanceRetryAfter.clear();
    this.ordersHistoryCache.clear();
  }

  public invalidateCandleCache(instId?: string): void {
    if (instId) {
      const prefix = `${instId}:`;
      for (const key of this.candlesMemoryCache.keys()) {
        if (key.startsWith(prefix)) {
          this.candlesMemoryCache.delete(key);
        }
      }
      return;
    }
    this.candlesMemoryCache.clear();
  }

  /**
   * Builds HTTP headers for OKX v5 private endpoints.
   * CRITICAL RULE:
   * - If mode === 'demo': ALWAYS inject `'x-simulated-trading': '1'`
   * - If mode === 'live': NEVER inject `'x-simulated-trading'`
   */
  public buildPrivateHeaders(
    mode: TradingMode,
    method: 'GET' | 'POST',
    requestPath: string,
    bodyStr: string,
    creds: OkxApiCredentials
  ): Record<string, string> {
    const timestamp = getOkxTimestamp();
    const sign = signOkxRequest(timestamp, method, requestPath, bodyStr, creds.secretKey);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'OK-ACCESS-KEY': creds.apiKey,
      'OK-ACCESS-SIGN': sign,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': creds.passphrase,
    };

    if (mode === 'demo') {
      headers['x-simulated-trading'] = '1';
    }

    return headers;
  }

  private async requestPrivate<T>(
    userId: string,
    mode: TradingMode,
    method: 'GET' | 'POST',
    requestPath: string,
    bodyObj?: Record<string, unknown>
  ): Promise<{
    ok: boolean;
    data?: T;
    error?: string;
    sCode?: string;
    sMsg?: string;
    noCredentials?: boolean;
  }> {
    const creds = await upstash.getDecryptedOkxCredentials(userId, mode);
    if (!creds) {
      return {
        ok: false,
        noCredentials: true,
        error: `No hay credenciales API de OKX (${mode.toUpperCase()}) configuradas. Añádelas en la pestaña Ajustes.`,
      };
    }

    const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
    const headers = this.buildPrivateHeaders(mode, method, requestPath, bodyStr, creds);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 9000);
      const res = await fetch(`${OKX_BASE_URL}${requestPath}`, {
        method,
        headers,
        body: method === 'POST' ? bodyStr : undefined,
        signal: controller.signal,
      });
      clearTimeout(timeout);

      const json = (await res.json()) as {
        code: string;
        msg: string;
        data?: Array<{ sCode?: string; sMsg?: string }> & T;
      };
      if (json.code !== '0') {
        const firstItem = Array.isArray(json.data) ? json.data[0] : undefined;
        const sCode = firstItem?.sCode && firstItem.sCode !== '0' ? firstItem.sCode : json.code;
        const sMsg = firstItem?.sMsg || json.msg || 'Error rechazado por OKX';
        return {
          ok: false,
          sCode,
          sMsg,
          data: json.data,
          error: `Error ${sCode}: ${sMsg}`,
        };
      }
      // Also check if json.code === '0' but data[0].sCode !== '0'
      if (Array.isArray(json.data) && json.data.length > 0) {
        const firstItem = json.data[0] as { sCode?: string; sMsg?: string };
        if (firstItem && typeof firstItem.sCode === 'string' && firstItem.sCode !== '0') {
          const sCode = firstItem.sCode;
          const sMsg = firstItem.sMsg || json.msg || 'Orden rechazada por OKX';
          return {
            ok: false,
            sCode,
            sMsg,
            data: json.data,
            error: `Error ${sCode}: ${sMsg}`,
          };
        }
      }
      return { ok: true, data: json.data as T };
    } catch (err) {
      return { ok: false, error: `Error de red conectando con OKX: ${(err as Error).message}` };
    }
  }

  /**
   * 0. GET /api/v5/account/config
   * Queries current OKX account mode (acctLv: 1=Simple, 2=Single-Currency Margin, 3=Multi-Currency, 4=Portfolio)
   * and position mode (long_short_mode vs net_mode).
   */
  public async getAccountConfig(
    userId: string,
    mode: TradingMode,
    forceRefresh = false
  ): Promise<OkxAccountConfig> {
    const cacheKey = `${userId}:${mode}`;
    const globalCacheKey = `global:${mode}`;
    const cached = this.accountConfigCache.get(cacheKey) || this.accountConfigCache.get(globalCacheKey);
    if (!forceRefresh && cached && cached.config.connected && Date.now() - cached.ts < 15_000) {
      return cached.config;
    }

    let effectiveMode: TradingMode = mode;
    let res = await this.requestPrivate<
      Array<{
        acctLv: string;
        posMode: string;
        autoLoan?: boolean;
        uid?: string;
      }>
    >(userId, effectiveMode, 'GET', '/api/v5/account/config');

    // If the active mode has no credentials yet, check if the other mode (demo vs live) has credentials configured
    if (res.noCredentials) {
      const altMode: TradingMode = mode === 'demo' ? 'live' : 'demo';
      const altCreds = await upstash.getDecryptedOkxCredentials(userId, altMode);
      if (altCreds) {
        effectiveMode = altMode;
        res = await this.requestPrivate<
          Array<{
            acctLv: string;
            posMode: string;
            autoLoan?: boolean;
            uid?: string;
          }>
        >(userId, effectiveMode, 'GET', '/api/v5/account/config');
      }
    }

    // If user saved a Live API key under Demo (or Demo API key under Live), OKX returns 50101.
    // Query with the matching environment header so we still read acctLv and posMode accurately.
    if (!res.ok && res.sCode === '50101') {
      const creds = await upstash.getDecryptedOkxCredentials(userId, effectiveMode);
      if (creds) {
        const headerMode: TradingMode = effectiveMode === 'demo' ? 'live' : 'demo';
        const headers = this.buildPrivateHeaders(
          headerMode,
          'GET',
          '/api/v5/account/config',
          '',
          creds
        );
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 8000);
          const rawRes = await fetch(`${OKX_BASE_URL}/api/v5/account/config`, {
            method: 'GET',
            headers,
            signal: controller.signal,
          });
          clearTimeout(timeout);
          const json = (await rawRes.json()) as {
            code: string;
            msg: string;
            data?: Array<{ acctLv: string; posMode: string; autoLoan?: boolean; uid?: string }>;
          };
          if (json.code === '0' && Array.isArray(json.data) && json.data.length > 0) {
            res = { ok: true, data: json.data };
          }
        } catch {
          // keep original res
        }
      }
    }

    if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
      const item = res.data[0];
      const acctLv = (item.acctLv || '2') as OkxAccountConfig['acctLv'];
      const posMode = (item.posMode === 'long_short_mode' ? 'long_short_mode' : 'net_mode') as
        | 'long_short_mode'
        | 'net_mode';
      const config: OkxAccountConfig = {
        acctLv,
        acctLvLabel: ACCT_LV_LABELS[acctLv] || `Nivel de cuenta ${acctLv}`,
        posMode,
        posModeLabel: POS_MODE_LABELS[posMode] || posMode,
        isSimpleMode: acctLv === '1',
        connected: true,
        updatedAt: Date.now(),
      };
      this.accountConfigCache.set(cacheKey, { config, ts: Date.now() });
      this.accountConfigCache.set(globalCacheKey, { config, ts: Date.now() });
      return config;
    }

    // If we had a previously connected cached config and hit a transient timeout, preserve it
    if (!res.noCredentials && cached && cached.config.connected) {
      return cached.config;
    }

    // If credentials DO exist in Upstash (!res.noCredentials) but the request to OKX failed,
    // return connected: false and posMode: 'unknown' so placeOrder aborts safely instead of trading blindly.
    if (!res.noCredentials) {
      const credsErrorFallback: OkxAccountConfig = {
        acctLv: 'unknown',
        acctLvLabel: res.error
          ? `Credenciales guardadas en Upstash (${res.error})`
          : `Error consultando OKX (${effectiveMode.toUpperCase()})`,
        posMode: 'unknown',
        posModeLabel: 'Desconocido',
        isSimpleMode: false,
        connected: false,
        error: res.error,
        updatedAt: Date.now(),
      };
      return credsErrorFallback;
    }

    const fallback: OkxAccountConfig = {
      acctLv: 'unknown',
      acctLvLabel: 'Sin credenciales OKX configuradas',
      posMode: 'unknown',
      posModeLabel: 'Desconocido',
      isSimpleMode: false,
      connected: false,
      error: res.error,
      updatedAt: Date.now(),
    };
    return fallback;
  }

  // 1. GET /api/v5/account/balance (cached in memory for 60s; falls back to last known good balance in memory/Redis on error)
  public async getAccountBalance(
    userId: string,
    mode: TradingMode,
    openPositions: Position[] = [],
    forceRefresh = false
  ): Promise<AccountBalance> {
    const cacheKey = `${userId}:${mode}`;
    const cached = this.accountBalanceCache.get(cacheKey);
    const dailyStats = await upstash.getDailyStats(undefined, forceRefresh, mode);

    const buildFallbackBalance = async (errMsg: string): Promise<AccountBalance> => {
      const knownGood =
        this.lastKnownGoodBalance.get(cacheKey) ||
        (await upstash.getLastKnownBalance(mode));
      if (knownGood) {
        this.lastKnownGoodBalance.set(cacheKey, knownGood);
        const initialDaily =
          dailyStats.startingBalanceUsdt ||
          knownGood.initialDailyBalanceUsdt ||
          knownGood.totalEqUsdt ||
          10000;
        return {
          ...knownGood,
          dailyRealizedPnlUsdt: Number(dailyStats.pnlUsdt.toFixed(2)),
          dailyRealizedPnlPercent: Number(
            (initialDaily > 0 ? (dailyStats.pnlUsdt / initialDaily) * 100 : 0).toFixed(2)
          ),
          initialDailyBalanceUsdt: initialDaily,
          mode,
          source: 'okx_api_error',
          error: errMsg,
        };
      }

      return {
        totalEqUsdt: 0,
        availEqUsdt: 0,
        frozenUsdt: 0,
        unrealizedPnlUsdt: 0,
        dailyRealizedPnlUsdt: Number(dailyStats.pnlUsdt.toFixed(2)),
        dailyRealizedPnlPercent: 0,
        initialDailyBalanceUsdt: 0,
        mode,
        source: 'okx_api_error',
        error: errMsg,
        updatedAt: Date.now(),
      };
    };

    if (!forceRefresh && cached && cached.balance.source === 'okx_api' && Date.now() - cached.ts < 60_000) {
      const initialDaily =
        dailyStats.startingBalanceUsdt || cached.balance.totalEqUsdt || 10000;
      return {
        ...cached.balance,
        dailyRealizedPnlUsdt: Number(dailyStats.pnlUsdt.toFixed(2)),
        dailyRealizedPnlPercent: Number(
          (initialDaily > 0 ? (dailyStats.pnlUsdt / initialDaily) * 100 : 0).toFixed(2)
        ),
        initialDailyBalanceUsdt: initialDaily,
      };
    }

    const retryState = this.balanceRetryAfter.get(cacheKey);
    if (!forceRefresh && retryState && Date.now() < retryState.retryAt) {
      return buildFallbackBalance(retryState.error);
    }

    const res = await this.requestPrivate<
      Array<{
        totalEq: string;
        adjEq?: string;
        details: Array<{
          ccy: string;
          availEq?: string;
          availBal?: string;
          cashBal?: string;
          eq?: string;
          frozenBal?: string;
          upl?: string;
        }>;
      }>
    >(userId, mode, 'GET', '/api/v5/account/balance');

    if (res.ok && res.data && res.data.length > 0) {
      const acct = res.data[0];
      const usdtDetail = acct.details?.find((d) => d.ccy === 'USDT') || acct.details?.[0];
      const rawTotalEq = Number(
        acct.totalEq || acct.adjEq || usdtDetail?.eq || usdtDetail?.cashBal || 0
      );
      const rawAvailEq = Number(
        usdtDetail?.availEq || usdtDetail?.availBal || usdtDetail?.cashBal || rawTotalEq || 0
      );

      const usdtEqUsdt = Number(usdtDetail?.eq || usdtDetail?.cashBal || rawAvailEq || 0);
      const frozenUsdt = Number(usdtDetail?.frozenBal || 0);
      const unrealizedPnlUsdt = Number(usdtDetail?.upl || 0);
      const initialDaily = dailyStats.startingBalanceUsdt || rawTotalEq || 10000;

      const balance: AccountBalance = {
        totalEqUsdt: Number(rawTotalEq.toFixed(2)),
        availEqUsdt: Number(rawAvailEq.toFixed(2)),
        usdtEqUsdt: Number(usdtEqUsdt.toFixed(2)),
        frozenUsdt: Number(frozenUsdt.toFixed(2)),
        unrealizedPnlUsdt: Number(unrealizedPnlUsdt.toFixed(2)),
        dailyRealizedPnlUsdt: Number(dailyStats.pnlUsdt.toFixed(2)),
        dailyRealizedPnlPercent: Number(
          (initialDaily > 0 ? (dailyStats.pnlUsdt / initialDaily) * 100 : 0).toFixed(2)
        ),
        initialDailyBalanceUsdt: initialDaily,
        mode,
        source: 'okx_api',
        updatedAt: Date.now(),
      };
      this.balanceRetryAfter.delete(cacheKey);
      this.accountBalanceCache.set(cacheKey, { balance, ts: Date.now() });
      this.lastKnownGoodBalance.set(cacheKey, balance);
      void upstash.saveLastKnownBalance(mode, balance);
      return balance;
    }

    // On OKX API error/timeout: never overwrite lastKnownGoodBalance with 0 and retry after 5 minutes
    const errMsg = res.error || 'Error desconocido al conectar con OKX';
    this.balanceRetryAfter.set(cacheKey, {
      retryAt: Date.now() + 5 * 60_000,
      error: errMsg,
    });
    return buildFallbackBalance(errMsg);
  }

  // 2. GET /api/v5/account/positions (real synchronization & reconciliation with OKX)
  public async getOpenPositionsFromExchange(
    userId: string,
    mode: TradingMode
  ): Promise<{
    fromExchange: boolean;
    error?: string;
    positions: Array<{
      posId: string;
      instId: string;
      posSide: 'long' | 'short';
      mgnMode: MarginMode;
      pos: number;
      avgPx: number;
      markPx: number;
      upl: number;
      uplRatio: number;
      cTime: number;
    }>;
  }> {
    const res = await this.requestPrivate<
      Array<{
        posId: string;
        instId: string;
        posSide: string;
        mgnMode?: string;
        pos: string;
        avgPx: string;
        markPx: string;
        upl: string;
        uplRatio?: string;
        cTime?: string;
      }>
    >(userId, mode, 'GET', '/api/v5/account/positions');

    if (res.ok && Array.isArray(res.data)) {
      const active = res.data
        .filter((p) => Math.abs(Number(p.pos)) > 0)
        .map((p) => {
          const rawPos = Number(p.pos);
          const avgPx = Number(p.avgPx || 0);
          const markPx = Number(p.markPx || p.avgPx || 0);
          const posSide: 'long' | 'short' =
            p.posSide === 'short' || (p.posSide === 'net' && rawPos < 0) || rawPos < 0
              ? 'short'
              : 'long';
          const upl = Number(p.upl || 0);
          const uplRatio = p.uplRatio
            ? Number((Number(p.uplRatio) * 100).toFixed(2))
            : avgPx > 0
            ? Number(
                (
                  ((posSide === 'long' ? markPx - avgPx : avgPx - markPx) / avgPx) *
                  100
                ).toFixed(2)
              )
            : 0;
          return {
            posId: p.posId || `OKX-${p.instId}-${posSide}`,
            instId: p.instId,
            posSide,
            mgnMode: (p.mgnMode === 'isolated' ? 'isolated' : 'cross') as MarginMode,
            pos: Math.abs(rawPos),
            avgPx,
            markPx,
            upl,
            uplRatio,
            cTime: Number(p.cTime || Date.now()),
          };
        });
      return { fromExchange: true, positions: active };
    }
    return { fromExchange: false, error: res.error, positions: [] };
  }

  private getCandleCacheTtlMs(bar: string): number {
    if (bar === '4H' || bar === '1D') return 60 * 60 * 1000; // 1 hour
    if (bar === '1H') return 15 * 60 * 1000; // 15 minutes
    if (bar === '15m') return 2 * 60 * 1000; // 2 minutes
    return 30_000; // 30 seconds for 1m / 5m
  }

  // 3. GET /api/v5/market/candles (Timeframe-aware in-memory cache: 1h for 4H/1D, 2m for 15m, 30s for 1m/5m)
  public async getCandles(
    instId: string,
    bar = '15m',
    limit = 120,
    allowSyntheticFallback = false,
    forceRefresh = false
  ): Promise<Candle[]> {
    const memKey = `${instId}:${bar}`;
    const memCached = this.candlesMemoryCache.get(memKey);
    const cacheTtlMs = this.getCandleCacheTtlMs(bar);
    if (
      !forceRefresh &&
      memCached &&
      memCached.candles.length >= limit &&
      Date.now() - memCached.ts < cacheTtlMs
    ) {
      return memCached.candles.slice(-limit);
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const url = `${OKX_BASE_URL}/api/v5/market/candles?instId=${encodeURIComponent(
        instId
      )}&bar=${encodeURIComponent(bar)}&limit=${limit}`;

      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);

      if (res.ok) {
        const json = (await res.json()) as { code: string; data: string[][] };
        if (json.code === '0' && Array.isArray(json.data) && json.data.length > 0) {
          const parsed: Candle[] = json.data
            .map((row) => ({
              ts: Number(row[0]),
              o: Number(row[1]),
              h: Number(row[2]),
              l: Number(row[3]),
              c: Number(row[4]),
              vol: Number(row[5]),
              confirm: row[8] === '1',
            }))
            .sort((a, b) => a.ts - b.ts);

          const mergedMap = new Map<number, Candle>();
          for (const existing of memCached?.candles || []) {
            mergedMap.set(existing.ts, existing);
          }
          for (const fresh of parsed) {
            mergedMap.set(fresh.ts, fresh);
          }
          const merged = Array.from(mergedMap.values())
            .sort((a, b) => a.ts - b.ts)
            .slice(-250);
          this.candlesMemoryCache.set(memKey, { candles: merged, ts: Date.now() });
          return parsed;
        }
      }
    } catch {
      // Transient network timeout: check cached real candles in Upstash before anything else
    }

    if (memCached && memCached.candles.length > 0) {
      return memCached.candles.slice(-limit);
    }

    const cachedReal = await upstash.getCachedCandles(instId, bar);
    if (cachedReal && cachedReal.length > 0) {
      return cachedReal.slice(-limit);
    }

    if (!allowSyntheticFallback) {
      return [];
    }
    return generateDeterministicCandles(instId, bar, limit);
  }

  // 4. GET /api/v5/market/history-candles (Paginates 30+ days of history respecting OKX 20 req / 2s rate limit)
  public async getHistoryCandles(
    instId: string,
    bar = '5m',
    totalCandles = 8640
  ): Promise<Candle[]> {
    const uniqueMap = new Map<number, Candle>();
    let afterCursor = '';

    try {
      // Batch 0 uses /api/v5/market/candles (up to 300 newest candles in 1 request).
      // Subsequent batches paginate backwards via /api/v5/market/history-candles (limit=100, after=<oldestTs>).
      const remainingAfterFirst = Math.max(0, totalCandles - 300);
      const historyPages = Math.ceil(remainingAfterFirst / 100);
      const maxBatches = Math.min(125, 1 + historyPages + 2);

      for (let b = 0; b < maxBatches; b++) {
        if (uniqueMap.size >= totalCandles) break;

        // Respect OKX rate limit for /api/v5/market/history-candles (20 requests / 2 seconds => >= 105ms between requests)
        if (b > 0) {
          await new Promise((resolve) => setTimeout(resolve, 110));
        }

        const isFirstBatch = b === 0 && !afterCursor;
        const endpoint = isFirstBatch
          ? '/api/v5/market/candles'
          : '/api/v5/market/history-candles';
        const pageLimit = isFirstBatch ? Math.min(300, totalCandles) : 100;
        const afterParam = afterCursor ? `&after=${encodeURIComponent(afterCursor)}` : '';
        const url = `${OKX_BASE_URL}${endpoint}?instId=${encodeURIComponent(
          instId
        )}&bar=${encodeURIComponent(bar)}&limit=${pageLimit}${afterParam}`;

        let rows: string[][] | null = null;
        let rateLimited = false;

        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 6000);
            const res = await fetch(url, { signal: controller.signal });
            clearTimeout(timeout);

            if (res.status === 429) {
              rateLimited = true;
              await new Promise((resolve) => setTimeout(resolve, 550 * (attempt + 1)));
              continue;
            }
            if (!res.ok) break;

            const json = (await res.json()) as { code: string; msg?: string; data: string[][] };
            if (json.code === '50011') {
              // OKX code 50011 = Rate limit reached
              rateLimited = true;
              await new Promise((resolve) => setTimeout(resolve, 550 * (attempt + 1)));
              continue;
            }
            if (json.code === '0' && Array.isArray(json.data)) {
              rows = json.data;
            }
            break;
          } catch {
            if (attempt < 2) {
              await new Promise((resolve) => setTimeout(resolve, 300));
            }
          }
        }

        if (!rows || rows.length === 0) {
          if (rateLimited) continue;
          break;
        }

        for (const row of rows) {
          const ts = Number(row[0]);
          const isConfirmed = row[8] !== undefined ? row[8] === '1' : true;
          if (!isConfirmed) continue;
          uniqueMap.set(ts, {
            ts,
            o: Number(row[1]),
            h: Number(row[2]),
            l: Number(row[3]),
            c: Number(row[4]),
            vol: Number(row[5]),
            confirm: true,
          });
        }

        const nextCursor = rows[rows.length - 1][0];
        if (!nextCursor || nextCursor === afterCursor) {
          break;
        }
        afterCursor = nextCursor;
      }
    } catch {
      // Fallback if network restricted
    }

    if (uniqueMap.size >= 40) {
      const sorted = Array.from(uniqueMap.values()).sort((a, b) => a.ts - b.ts);
      return sorted.slice(-totalCandles);
    }

    return generateDeterministicCandles(instId, bar, totalCandles);
  }

  // 5. GET /api/v5/public/instruments?instType=SWAP&instId=... (cached 1h in memory per mode)
  public async getInstrumentInfo(
    instId: string,
    mode: TradingMode = 'live'
  ): Promise<InstrumentInfo> {
    const cacheKey = `${mode}:${instId}`;
    const cached = this.instrumentInfoCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < 60 * 60_000) {
      return cached.info;
    }

    try {
      const instType = instId.endsWith('-SWAP') ? 'SWAP' : 'SPOT';
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4500);
      const url = `${OKX_BASE_URL}/api/v5/public/instruments?instType=${instType}&instId=${encodeURIComponent(
        instId
      )}`;
      const headers: Record<string, string> | undefined =
        mode === 'demo' ? { 'x-simulated-trading': '1' } : undefined;
      const res = await fetch(url, { signal: controller.signal, headers });
      clearTimeout(timeout);

      if (res.ok) {
        const json = (await res.json()) as {
          code: string;
          data: Array<{
            instId: string;
            instType: 'SWAP' | 'SPOT';
            lotSz: string;
            minSz: string;
            tickSz: string;
            ctVal: string;
          }>;
        };
        if (json.code === '0' && json.data?.[0]) {
          const item = json.data[0];
          const info: InstrumentInfo = {
            instId: item.instId,
            instType: item.instType,
            lotSz: Number(item.lotSz || 0.01),
            minSz: Number(item.minSz || 0.01),
            tickSz: Number(item.tickSz || 0.01),
            ctVal: Number(item.ctVal || 1),
            sector: getSectorForInstrument(instId),
          };
          registerDynamicContractValue(item.instId, info.ctVal);
          this.instrumentInfoCache.set(cacheKey, { info, ts: Date.now() });
          return info;
        }
      }
    } catch {
      // Fallback to local instrument table
    }
    if (cached) {
      return cached.info;
    }
    return (
      DEFAULT_INSTRUMENTS[instId] || {
        instId,
        instType: 'SWAP',
        lotSz: 0.01,
        minSz: 0.01,
        tickSz: 0.01,
        ctVal: 1,
        sector: getSectorForInstrument(instId),
      }
    );
  }

  /**
   * Verifies if an instrument is actively listed and tradable in the target OKX environment
   * (`demo` with x-simulated-trading: 1, or `live` without it). Fails open on network errors.
   */
  public async checkInstrumentTradable(
    instId: string,
    mode: TradingMode
  ): Promise<{ tradable: boolean; reason?: string }> {
    const cacheKey = `${mode}:${instId}`;
    const cached = this.instrumentTradabilityCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < 15 * 60_000) {
      return { tradable: cached.tradable, reason: cached.reason };
    }

    try {
      const instType = instId.endsWith('-SWAP') ? 'SWAP' : 'SPOT';
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      const url = `${OKX_BASE_URL}/api/v5/public/instruments?instType=${instType}&instId=${encodeURIComponent(
        instId
      )}`;
      const headers: Record<string, string> | undefined =
        mode === 'demo' ? { 'x-simulated-trading': '1' } : undefined;
      const res = await fetch(url, { signal: controller.signal, headers });
      clearTimeout(timeout);

      if (res.ok) {
        const json = (await res.json()) as {
          code: string;
          msg?: string;
          data?: Array<{ instId: string; state?: string }>;
        };
        if (json.code === '51001' || json.code === '51087') {
          const reason = `Par ${instId} no listado o cancelado en OKX ${mode.toUpperCase()} (código ${json.code}). Omitido automáticamente.`;
          this.instrumentTradabilityCache.set(cacheKey, {
            tradable: false,
            reason,
            ts: Date.now(),
          });
          return { tradable: false, reason };
        }
        if (json.code === '0') {
          const item = json.data?.[0];
          if (!item || (item.state && item.state !== 'live')) {
            const stateLabel = item?.state || 'no listado';
            const reason = `Par ${instId} no disponible para operar en OKX ${mode.toUpperCase()} (estado: ${stateLabel}). Omitido automáticamente.`;
            this.instrumentTradabilityCache.set(cacheKey, {
              tradable: false,
              reason,
              ts: Date.now(),
            });
            return { tradable: false, reason };
          }
          this.instrumentTradabilityCache.set(cacheKey, { tradable: true, ts: Date.now() });
          return { tradable: true };
        }
      }
    } catch {
      // Fail open on transient network errors so valid live trades are never blocked
    }
    return { tradable: true };
  }

  /**
   * Rounds a contract quantity `sz` to an exact valid multiple of `lotSz` (>= `minSz`).
   */
  public roundSizeToLotSz(rawSz: number, inst: InstrumentInfo): number {
    const lotSz = inst.lotSz > 0 ? inst.lotSz : 0.01;
    const minSz = inst.minSz > 0 ? inst.minSz : lotSz;
    const lotDecimals = Math.max(0, Math.round(-Math.log10(lotSz)));
    const steps = Math.max(1, Math.floor((rawSz + 1e-9) / lotSz));
    const rounded = Number((steps * lotSz).toFixed(lotDecimals));
    return Math.max(minSz, rounded);
  }

  /**
   * Queries GET /api/v5/market/tickers?instType=SWAP (cached 5 minutes in memory).
   * Returns -USDT-SWAP pairs sorted descending by 24h USDT volume.
   */
  public async getSwapTickers24h(forceRefresh = false): Promise<
    Array<{
      instId: string;
      lastPx: number;
      volUsdt24h: number;
      change24hPercent: number;
    }>
  > {
    if (
      !forceRefresh &&
      this.swapTickersCache &&
      Date.now() - this.swapTickersCache.ts < 5 * 60_000
    ) {
      return this.swapTickersCache.tickers;
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const url = `${OKX_BASE_URL}/api/v5/market/tickers?instType=SWAP`;
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);

      if (res.ok) {
        const json = (await res.json()) as {
          code: string;
          data: Array<{
            instId: string;
            last: string;
            open24h: string;
            volCcy24h: string;
          }>;
        };
        if (json.code === '0' && Array.isArray(json.data)) {
          const parsed = json.data
            .filter((t) => typeof t.instId === 'string' && t.instId.endsWith('-USDT-SWAP'))
            .map((t) => {
              const lastPx = Number(t.last || 0);
              const open24h = Number(t.open24h || lastPx);
              const volCcy = Number(t.volCcy24h || 0);
              const volUsdt24h = Number((volCcy * lastPx).toFixed(2));
              const change24hPercent =
                open24h > 0 ? Number((((lastPx - open24h) / open24h) * 100).toFixed(2)) : 0;
              return {
                instId: t.instId,
                lastPx,
                volUsdt24h,
                change24hPercent,
              };
            })
            .filter((t) => t.lastPx > 0 && t.volUsdt24h > 0)
            .sort((a, b) => b.volUsdt24h - a.volUsdt24h);

          if (parsed.length > 0) {
            this.swapTickersCache = { ts: Date.now(), tickers: parsed };
            return parsed;
          }
        }
      }
    } catch {
      // Fall back to cached or synthetic liquid OKX SWAP list
    }

    if (this.swapTickersCache) {
      return this.swapTickersCache.tickers;
    }

    const fallbackTickers = [
      { instId: 'BTC-USDT-SWAP', lastPx: 91450, volUsdt24h: 2_850_000_000, change24hPercent: 1.4 },
      { instId: 'ETH-USDT-SWAP', lastPx: 3120, volUsdt24h: 1_920_000_000, change24hPercent: 1.9 },
      { instId: 'SOL-USDT-SWAP', lastPx: 194.5, volUsdt24h: 980_000_000, change24hPercent: 2.8 },
      { instId: 'DOGE-USDT-SWAP', lastPx: 0.285, volUsdt24h: 640_000_000, change24hPercent: 3.1 },
      { instId: 'XRP-USDT-SWAP', lastPx: 1.42, volUsdt24h: 590_000_000, change24hPercent: 0.9 },
      { instId: 'PEPE-USDT-SWAP', lastPx: 0.000018, volUsdt24h: 410_000_000, change24hPercent: 4.2 },
      { instId: 'SUI-USDT-SWAP', lastPx: 3.15, volUsdt24h: 360_000_000, change24hPercent: 2.1 },
      { instId: 'LINK-USDT-SWAP', lastPx: 18.4, volUsdt24h: 245_000_000, change24hPercent: 1.5 },
      { instId: 'AVAX-USDT-SWAP', lastPx: 34.8, volUsdt24h: 210_000_000, change24hPercent: 0.8 },
      { instId: 'ARB-USDT-SWAP', lastPx: 0.92, volUsdt24h: 165_000_000, change24hPercent: 1.7 },
      { instId: 'AAVE-USDT-SWAP', lastPx: 245, volUsdt24h: 148_000_000, change24hPercent: 2.4 },
      { instId: 'OP-USDT-SWAP', lastPx: 1.85, volUsdt24h: 132_000_000, change24hPercent: 1.2 },
      { instId: 'TIA-USDT-SWAP', lastPx: 6.4, volUsdt24h: 118_000_000, change24hPercent: 3.0 },
      { instId: 'INJ-USDT-SWAP', lastPx: 24.5, volUsdt24h: 105_000_000, change24hPercent: 1.8 },
      { instId: 'UNI-USDT-SWAP', lastPx: 11.2, volUsdt24h: 96_000_000, change24hPercent: 0.6 },
      { instId: 'WIF-USDT-SWAP', lastPx: 2.35, volUsdt24h: 89_000_000, change24hPercent: 2.9 },
      { instId: 'RENDER-USDT-SWAP', lastPx: 7.8, volUsdt24h: 82_000_000, change24hPercent: 2.2 },
      { instId: 'DOT-USDT-SWAP', lastPx: 7.4, volUsdt24h: 74_000_000, change24hPercent: 0.4 },
    ];
    this.swapTickersCache = { ts: Date.now(), tickers: fallbackTickers };
    return fallbackTickers;
  }

  /**
   * Fetches real-time ticker prices (un-cached) from GET /api/v5/market/ticker?instId=...
   * Sends `x-simulated-trading: 1` when mode === 'demo' so SL/TP match the exact OKX book
   * where the market order will execute (DEMO in demo, REAL in live).
   */
  public async getLiveTickerPrice(
    instId: string,
    mode: TradingMode = 'live'
  ): Promise<{ last: number; askPx: number; bidPx: number } | null> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const url = `${OKX_BASE_URL}/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`;
      const headers: Record<string, string> | undefined =
        mode === 'demo' ? { 'x-simulated-trading': '1' } : undefined;
      const res = await fetch(url, { signal: controller.signal, headers });
      clearTimeout(timeout);

      if (res.ok) {
        const json = (await res.json()) as {
          code: string;
          data?: Array<{ last?: string; askPx?: string; bidPx?: string }>;
        };
        const item = json.code === '0' ? json.data?.[0] : undefined;
        const last = Number(item?.last || 0);
        const askPx = Number(item?.askPx || 0);
        const bidPx = Number(item?.bidPx || 0);
        if (Number.isFinite(last) && last > 0) {
          return {
            last,
            askPx: Number.isFinite(askPx) && askPx > 0 ? askPx : last,
            bidPx: Number.isFinite(bidPx) && bidPx > 0 ? bidPx : last,
          };
        }
      }
    } catch {
      // Fallback to strategy-provided entryPx when network ticker is unavailable
    }
    return null;
  }

  // 6. GET /api/v5/public/funding-rate
  public async getFundingRate(
    instId: string
  ): Promise<{ instId: string; fundingRate: number; nextFundingRate: number; ts: number }> {
    if (!instId.endsWith('-SWAP')) {
      return { instId, fundingRate: 0, nextFundingRate: 0, ts: Date.now() };
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      const url = `${OKX_BASE_URL}/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`;
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);

      if (res.ok) {
        const json = (await res.json()) as {
          code: string;
          data: Array<{
            instId: string;
            fundingRate: string;
            nextFundingRate: string;
            fundingTime: string;
          }>;
        };
        if (json.code === '0' && json.data?.[0]) {
          return {
            instId,
            fundingRate: Number(json.data[0].fundingRate || 0.0001),
            nextFundingRate: Number(json.data[0].nextFundingRate || 0.0001),
            ts: Number(json.data[0].fundingTime || Date.now()),
          };
        }
      }
    } catch {
      // Fallback neutral funding rate (0.01%)
    }
    return { instId, fundingRate: 0.0001, nextFundingRate: 0.0001, ts: Date.now() };
  }

  // Idempotency & Order State Verification helper: GET /api/v5/trade/order?instId=...&ordId=... or clOrdId=...
  public async getOrderDetailsFromExchange(params: {
    userId: string;
    mode: TradingMode;
    instId: string;
    ordId?: string;
    clOrdId?: string;
  }): Promise<{
    found: boolean;
    ordId?: string;
    state?: string;
    avgPx?: number;
    accFillSz?: number;
    fee?: number;
    pnl?: number;
    confirmedSlPx?: number;
    confirmedTpPx?: number;
    error?: string;
  }> {
    const query = params.ordId
      ? `instId=${encodeURIComponent(params.instId)}&ordId=${encodeURIComponent(params.ordId)}`
      : `instId=${encodeURIComponent(params.instId)}&clOrdId=${encodeURIComponent(
          params.clOrdId || ''
        )}`;
    const path = `/api/v5/trade/order?${query}`;
    const res = await this.requestPrivate<
      Array<{
        ordId: string;
        clOrdId: string;
        state: string;
        avgPx: string;
        accFillSz: string;
        fee: string;
        pnl: string;
        attachAlgoOrds?: Array<{
          attachAlgoId?: string;
          tpTriggerPx?: string;
          slTriggerPx?: string;
        }>;
      }>
    >(params.userId, params.mode, 'GET', path);

    if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
      const d = res.data[0];
      let confirmedSlPx: number | undefined;
      let confirmedTpPx: number | undefined;
      if (Array.isArray(d.attachAlgoOrds)) {
        for (const algo of d.attachAlgoOrds) {
          const sl = Number(algo?.slTriggerPx || 0);
          const tp = Number(algo?.tpTriggerPx || 0);
          if (Number.isFinite(sl) && sl > 0) confirmedSlPx = sl;
          if (Number.isFinite(tp) && tp > 0) confirmedTpPx = tp;
        }
      }
      return {
        found: true,
        ordId: d.ordId,
        state: d.state,
        avgPx: Number(d.avgPx || 0),
        accFillSz: Number(d.accFillSz || 0),
        fee: Number(d.fee || 0),
        pnl: Number(d.pnl || 0),
        confirmedSlPx,
        confirmedTpPx,
      };
    }
    return { found: false, error: res.error };
  }

  private async getPendingAlgoSlTpOnExchange(params: {
    userId: string;
    mode: TradingMode;
    instId: string;
    posSide: 'long' | 'short';
  }): Promise<{ confirmedSlPx?: number; confirmedTpPx?: number }> {
    let confirmedSlPx: number | undefined;
    let confirmedTpPx: number | undefined;
    try {
      for (const ordType of ['oco', 'conditional']) {
        const pendingRes = await this.requestPrivate<
          Array<{
            algoId?: string;
            instId?: string;
            posSide?: string;
            slTriggerPx?: string;
            tpTriggerPx?: string;
          }>
        >(
          params.userId,
          params.mode,
          'GET',
          `/api/v5/trade/orders-algo-pending?instType=SWAP&instId=${encodeURIComponent(
            params.instId
          )}&ordType=${ordType}`
        );
        if (pendingRes.ok && Array.isArray(pendingRes.data)) {
          for (const algo of pendingRes.data) {
            if (!algo.posSide || algo.posSide === 'net' || algo.posSide === params.posSide) {
              const sl = Number(algo.slTriggerPx || 0);
              const tp = Number(algo.tpTriggerPx || 0);
              if (!confirmedSlPx && Number.isFinite(sl) && sl > 0) confirmedSlPx = sl;
              if (!confirmedTpPx && Number.isFinite(tp) && tp > 0) confirmedTpPx = tp;
            }
          }
        }
        if (confirmedSlPx && confirmedTpPx) break;
      }
    } catch {
      // If lookup fails, leave values undefined rather than faking confirmation
    }
    return { confirmedSlPx, confirmedTpPx };
  }

  public async checkOrderExistsByClOrdId(
    userId: string,
    mode: TradingMode,
    instId: string,
    clOrdId: string
  ): Promise<{ exists: boolean; ordId?: string; state?: string; order?: OrderRecord }> {
    const localExisting = this.confirmedOrderCache.get(clOrdId);
    if (localExisting && localExisting.state === 'filled') {
      return {
        exists: true,
        ordId: localExisting.ordId,
        state: localExisting.state,
        order: localExisting,
      };
    }

    const details = await this.getOrderDetailsFromExchange({
      userId,
      mode,
      instId,
      clOrdId,
    });
    if (
      details.found &&
      (details.state === 'filled' || details.state === 'live' || details.state === 'partially_filled')
    ) {
      let reconstructed: OrderRecord | undefined;
      if (details.state === 'filled' && details.ordId) {
        reconstructed = {
          ordId: details.ordId,
          clOrdId,
          instId,
          side: 'buy',
          posSide: 'long',
          ordType: 'market',
          sz: details.accFillSz || 0,
          px: details.avgPx || 0,
          stopLossPx: details.confirmedSlPx,
          takeProfitPx: details.confirmedTpPx,
          state: 'filled',
          fee: Math.abs(details.fee || 0),
          pnl: details.pnl,
          reason: 'Idempotencia OKX',
          mode,
          strategyId: 'ema_rsi',
          createdAt: Date.now(),
        };
      }
      return { exists: true, ordId: details.ordId, state: details.state, order: reconstructed };
    }
    return { exists: false };
  }

  /**
   * 7. POST /api/v5/trade/order
   * - Validates account mode via GET /api/v5/account/config (blocks Simple mode with exact Error 51010 message).
   * - Queries GET /api/v5/public/instruments?instType=SWAP and rounds `sz` to a valid multiple of `lotSz`.
   * - Always uses `ordType: 'market'` for immediate execution.
   * - Sends user's configured `tdMode` ('cross' or 'isolated').
   * - Sends `posSide` ('long' or 'short') properly based on OKX account position mode (`long_short_mode` vs `net_mode`).
   * - Confirms with OKX that the order state is `"filled"` before returning `ok: true`.
   * - NEVER creates fake/simulated local orders if OKX returns an error!
   */
  public async placeOrder(params: {
    userId: string;
    mode: TradingMode;
    instId: string;
    side: 'buy' | 'sell';
    posSide: 'long' | 'short';
    tdMode?: MarginMode;
    sz: number;
    entryPx: number;
    stopLossPx: number;
    takeProfitPx: number;
    clOrdId: string;
    strategyId: string;
    reason: string;
  }): Promise<{
    ok: boolean;
    order?: OrderRecord;
    error?: string;
    alreadyProcessedOnCandle?: boolean;
    skippedInstrumentUnavailable?: boolean;
  }> {
    // 1. Check idempotency first (survives Serverless cold starts even when confirmedOrderCache is empty)
    const idemp = await this.checkOrderExistsByClOrdId(
      params.userId,
      params.mode,
      params.instId,
      params.clOrdId
    );
    if (idemp.exists) {
      const existingOrder = this.confirmedOrderCache.get(params.clOrdId);
      if (existingOrder) {
        return {
          ok: false,
          alreadyProcessedOnCandle: true,
          order: existingOrder,
          error: `Señal ya ejecutada previamente en esta vela (clOrdId=${params.clOrdId}).`,
        };
      }
      const hydratedOrder: OrderRecord | undefined = idemp.order
        ? {
            ...idemp.order,
            side: params.side,
            posSide: params.posSide,
            sz: idemp.order.sz > 0 ? idemp.order.sz : params.sz,
            px: idemp.order.px > 0 ? idemp.order.px : params.entryPx,
            stopLossPx: idemp.order.stopLossPx,
            takeProfitPx: idemp.order.takeProfitPx,
            strategyId: params.strategyId,
            reason: params.reason,
          }
        : undefined;
      if (hydratedOrder) {
        this.confirmedOrderCache.set(params.clOrdId, hydratedOrder);
      }
      return {
        ok: false,
        alreadyProcessedOnCandle: true,
        order: hydratedOrder,
        error: `Señal ya ejecutada previamente en OKX para esta vela (clOrdId=${params.clOrdId}, estado=${idemp.state || 'filled'}).`,
      };
    }

    // 2. Verify OKX Account Config (GET /api/v5/account/config)
    const acctConfig = await this.getAccountConfig(params.userId, params.mode);
    if (!acctConfig.connected) {
      return {
        ok: false,
        error:
          acctConfig.error ||
          `Error: No se pudo conectar con tu cuenta de OKX (${params.mode.toUpperCase()}). Verifica tus credenciales API en Ajustes.`,
      };
    }

    if (acctConfig.isSimpleMode) {
      return {
        ok: false,
        error:
          'Error 51010: Account mode mismatch — Tu cuenta de OKX está en modo "Simple" (acctLv=1). Cámbiala en OKX a "Margen de una sola moneda" (Single-currency margin) o "Margen de cartera" (Portfolio margin) para operar futuros SWAP.',
      };
    }

    // 3. If OKX is in Net Mode (`net_mode`), verify there isn't an opposite position open on the same pair
    if (acctConfig.posMode === 'net_mode') {
      const exPositions = await this.getOpenPositionsFromExchange(params.userId, params.mode);
      if (exPositions.fromExchange) {
        const oppositeOpen = exPositions.positions.find(
          (p) => p.instId === params.instId && p.posSide !== params.posSide
        );
        if (oppositeOpen) {
          return {
            ok: false,
            error: `Error 51000: Tu cuenta OKX está en "Modo de posición Neto" (net_mode) y ya tienes una posición ${oppositeOpen.posSide.toUpperCase()} abierta en ${params.instId}. En modo Neto no se permite abrir LONG y SHORT al mismo tiempo en el mismo par. Cierra la posición actual o cambia OKX a "Modo Long/Short".`,
          };
        }
      }
    }

    // 4. Verify instrument is actively listed in target mode (DEMO or LIVE), fetch exact specs,
    // and fetch un-cached live ticker from that same OKX book so SL/TP never violate 51050/51053.
    const [tradability, inst, liveTicker] = await Promise.all([
      this.checkInstrumentTradable(params.instId, params.mode),
      this.getInstrumentInfo(params.instId, params.mode),
      this.getLiveTickerPrice(params.instId, params.mode),
    ]);

    if (!tradability.tradable) {
      return {
        ok: false,
        skippedInstrumentUnavailable: true,
        error:
          tradability.reason ||
          `Par ${params.instId} no disponible en OKX ${params.mode.toUpperCase()}.`,
      };
    }

    if (!liveTicker || !(liveTicker.last > 0)) {
      return {
        ok: false,
        error: `No se pudo obtener cotización en vivo de OKX (${params.mode.toUpperCase()}) para ${params.instId}. Entrada abortada para evitar SL/TP con precios obsoletos.`,
      };
    }

    const validSz = this.roundSizeToLotSz(params.sz, inst);

    const safeTick = inst.tickSz > 0 ? inst.tickSz : 0.01;
    const baseEntryPx = params.entryPx > 0 ? params.entryPx : liveTicker?.last || 0;
    const slDistRatio =
      baseEntryPx > 0 && params.stopLossPx > 0
        ? Math.abs(baseEntryPx - params.stopLossPx) / baseEntryPx
        : 0.02;
    const tpDistRatio =
      baseEntryPx > 0 && params.takeProfitPx > 0
        ? Math.abs(params.takeProfitPx - baseEntryPx) / baseEntryPx
        : 0.04;

    const anchorPx = liveTicker ? liveTicker.last : baseEntryPx;
    let validSlPx = roundPriceToTick(params.stopLossPx, safeTick);
    let validTpPx = roundPriceToTick(params.takeProfitPx, safeTick);

    if (liveTicker && anchorPx > 0) {
      const upperRef = Math.max(liveTicker.last, liveTicker.askPx);
      const lowerRef = Math.min(liveTicker.last, liveTicker.bidPx);

      if (params.posSide === 'long') {
        validSlPx = roundPriceToTick(lowerRef * (1 - slDistRatio), safeTick);
        validTpPx = roundPriceToTick(upperRef * (1 + tpDistRatio), safeTick);
        if (validTpPx <= upperRef) {
          validTpPx = roundPriceToTick(upperRef + safeTick * 2, safeTick);
        }
        if (validSlPx >= lowerRef) {
          validSlPx = roundPriceToTick(Math.max(safeTick, lowerRef - safeTick * 2), safeTick);
        }
      } else {
        validSlPx = roundPriceToTick(upperRef * (1 + slDistRatio), safeTick);
        validTpPx = roundPriceToTick(lowerRef * (1 - tpDistRatio), safeTick);
        if (validTpPx >= lowerRef) {
          validTpPx = roundPriceToTick(Math.max(safeTick, lowerRef - safeTick * 2), safeTick);
        }
        if (validSlPx <= upperRef) {
          validSlPx = roundPriceToTick(upperRef + safeTick * 2, safeTick);
        }
      }
    }

    const tdMode: MarginMode = params.tdMode === 'isolated' ? 'isolated' : 'cross';

    const attachAlgoOrds = [
      {
        tpTriggerPx: String(validTpPx),
        tpOrdPx: '-1',
        tpTriggerPxType: 'last',
        slTriggerPx: String(validSlPx),
        slOrdPx: '-1',
        slTriggerPxType: 'last',
      },
    ];

    // Build payloads respecting user's tdMode ('cross' or 'isolated') and OKX's posMode ('long_short_mode' vs 'net_mode')
    const primaryIsLongShort = acctConfig.posMode === 'long_short_mode';

    const buildOrderPayload = (
      usePosSide: boolean,
      marginMode: MarginMode,
      withAlgo: boolean
    ): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        instId: params.instId,
        tdMode: marginMode,
        side: params.side,
        ordType: 'market',
        sz: String(validSz),
        clOrdId: params.clOrdId,
      };
      if (usePosSide) {
        body.posSide = params.posSide;
      }
      if (withAlgo) {
        body.attachAlgoOrds = attachAlgoOrds;
      }
      return body;
    };

    const candidatePayloads: Array<Record<string, unknown>> = [
      // 1. Primary: matches detected posMode + user's configured tdMode + SL/TP attached (NEVER open naked positions)
      buildOrderPayload(primaryIsLongShort, tdMode, true),
      // 2. Fallback if posMode changed on OKX since cache (still strictly WITH SL/TP attached)
      buildOrderPayload(!primaryIsLongShort, tdMode, true),
    ];

    let lastError = '';

    for (const payload of candidatePayloads) {
      const res = await this.requestPrivate<
        Array<{ ordId: string; clOrdId: string; sCode: string; sMsg: string }>
      >(params.userId, params.mode, 'POST', '/api/v5/trade/order', payload);

      if (res.ok && res.data && res.data[0]?.sCode === '0' && res.data[0]?.ordId) {
        const ordId = res.data[0].ordId;

        // 5. Verify with OKX that the order reached "filled" state (market order confirmation)
        const refEntryPx = anchorPx > 0 ? anchorPx : params.entryPx;
        let confirmedState: OrderRecord['state'] = 'pending';
        let fillPx = refEntryPx;
        let fillSz = validSz;
        let fillFee = Number((validSz * inst.ctVal * refEntryPx * 0.0005).toFixed(4));
        let confirmedSlPx: number | undefined;
        let confirmedTpPx: number | undefined;

        for (let attempt = 0; attempt < 3; attempt++) {
          const details = await this.getOrderDetailsFromExchange({
            userId: params.userId,
            mode: params.mode,
            instId: params.instId,
            ordId,
          });
          if (details.found) {
            if (details.confirmedSlPx) confirmedSlPx = details.confirmedSlPx;
            if (details.confirmedTpPx) confirmedTpPx = details.confirmedTpPx;
            if (details.state === 'filled') {
              confirmedState = 'filled';
              if (details.avgPx && details.avgPx > 0) fillPx = details.avgPx;
              if (details.accFillSz && details.accFillSz > 0) fillSz = details.accFillSz;
              if (details.fee !== undefined) fillFee = Math.abs(details.fee);
              break;
            } else if (details.state === 'canceled' || details.state === 'mmp_canceled') {
              return {
                ok: false,
                error: `Error OKX: La orden ${ordId} fue cancelada por OKX (estado: ${details.state}).`,
              };
            }
          }
          await new Promise((r) => setTimeout(r, 250));
        }

        // If GET /api/v5/trade/order didn't return yet on the first tick, check open positions on OKX
        if (confirmedState !== 'filled') {
          const exPos = await this.getOpenPositionsFromExchange(params.userId, params.mode);
          const matchedPos = exPos.positions.find(
            (p) => p.instId === params.instId && p.posSide === params.posSide
          );
          if (matchedPos) {
            confirmedState = 'filled';
            if (matchedPos.avgPx > 0) fillPx = matchedPos.avgPx;
          }
        }

        if (confirmedState !== 'filled') {
          return {
            ok: false,
            error: `Error OKX: La orden ${ordId} no fue confirmada como "filled" por OKX.`,
          };
        }

        // Confirm active SL/TP algo orders directly from OKX before recording them
        if (!confirmedSlPx || !confirmedTpPx) {
          const pendingAlgo = await this.getPendingAlgoSlTpOnExchange({
            userId: params.userId,
            mode: params.mode,
            instId: params.instId,
            posSide: params.posSide,
          });
          if (!confirmedSlPx && pendingAlgo.confirmedSlPx) {
            confirmedSlPx = pendingAlgo.confirmedSlPx;
          }
          if (!confirmedTpPx && pendingAlgo.confirmedTpPx) {
            confirmedTpPx = pendingAlgo.confirmedTpPx;
          }
        }

        const algoTag =
          confirmedSlPx && confirmedTpPx
            ? 'SL/TP confirmado OKX'
            : 'ALERTA: SL/TP no confirmado en OKX';

        const ord: OrderRecord = {
          ordId,
          clOrdId: params.clOrdId,
          instId: params.instId,
          side: params.side,
          posSide: params.posSide,
          ordType: 'market',
          sz: fillSz,
          px: fillPx,
          stopLossPx: confirmedSlPx,
          takeProfitPx: confirmedTpPx,
          state: 'filled',
          fee: fillFee,
          reason: `${params.reason} [tdMode=${tdMode}, lotSz=${inst.lotSz}, ${algoTag}]`,
          mode: params.mode,
          strategyId: params.strategyId,
          createdAt: Date.now(),
        };
        this.confirmedOrderCache.set(params.clOrdId, ord);
        this.invalidateBalanceCache();
        return { ok: true, order: ord };
      }

      lastError = res.error || 'Error desconocido en OKX API';
      const sCode = res.sCode || '';
      if (sCode === '51087' || sCode === '51001') {
        this.instrumentTradabilityCache.set(`${params.mode}:${params.instId}`, {
          tradable: false,
          reason: `Par ${params.instId} no listado o cancelado en OKX ${params.mode.toUpperCase()} (${lastError}). Omitido automáticamente.`,
          ts: Date.now(),
        });
        return {
          ok: false,
          skippedInstrumentUnavailable: true,
          error: lastError,
        };
      }
      // Only try fallback payload if error is posSide/algo parameter related (51000)
      if (sCode && sCode !== '51000') {
        break;
      }
    }

    return { ok: false, error: lastError || 'Error enviando orden a OKX' };
  }

  // 8. POST /api/v5/trade/close-position
  public async closePositionMarket(params: {
    userId: string;
    mode: TradingMode;
    instId: string;
    posSide: 'long' | 'short';
    tdMode?: MarginMode;
  }): Promise<{ ok: boolean; error?: string }> {
    const preferredMgn: MarginMode = params.tdMode === 'isolated' ? 'isolated' : 'cross';
    const altMgn: MarginMode = preferredMgn === 'cross' ? 'isolated' : 'cross';

    const payloads: Array<Record<string, unknown>> = [
      { instId: params.instId, mgnMode: preferredMgn, posSide: params.posSide, autoCxl: true },
      { instId: params.instId, mgnMode: preferredMgn, autoCxl: true },
      { instId: params.instId, mgnMode: altMgn, posSide: params.posSide, autoCxl: true },
      { instId: params.instId, mgnMode: altMgn, autoCxl: true },
    ];

    let lastError = '';
    for (const bodyPayload of payloads) {
      const res = await this.requestPrivate<Array<{ instId: string; posSide: string }>>(
        params.userId,
        params.mode,
        'POST',
        '/api/v5/trade/close-position',
        bodyPayload
      );
      if (res.ok) {
        this.invalidateBalanceCache();
        return { ok: true };
      }
      lastError = res.error || lastError;
    }

    return { ok: false, error: lastError || 'Error cerrando posición en OKX' };
  }

  /**
   * Updates the active Stop-Loss trigger price on OKX when Break-Even or Trailing Stop moves `stopLossPx`.
   * Queries pending algo orders (`GET /api/v5/trade/orders-algo-pending`) and calls `POST /api/v5/trade/amend-algos`.
   */
  public async amendPositionStopLossOnExchange(params: {
    userId: string;
    mode: TradingMode;
    instId: string;
    posSide: 'long' | 'short';
    newStopLossPx: number;
  }): Promise<{ ok: boolean; amendedAlgoId?: string }> {
    try {
      const inst = await this.getInstrumentInfo(params.instId);
      const validSlPx = roundPriceToTick(params.newStopLossPx, inst.tickSz);

      for (const ordType of ['oco', 'conditional']) {
        const pendingRes = await this.requestPrivate<
          Array<{
            algoId: string;
            instId: string;
            posSide?: string;
            slTriggerPx?: string;
          }>
        >(
          params.userId,
          params.mode,
          'GET',
          `/api/v5/trade/orders-algo-pending?instType=SWAP&instId=${encodeURIComponent(
            params.instId
          )}&ordType=${ordType}`
        );

        if (pendingRes.ok && Array.isArray(pendingRes.data) && pendingRes.data.length > 0) {
          const matchingAlgo =
            pendingRes.data.find(
              (a) => !a.posSide || a.posSide === 'net' || a.posSide === params.posSide
            ) || pendingRes.data[0];

          if (matchingAlgo?.algoId) {
            const amendRes = await this.requestPrivate(
              params.userId,
              params.mode,
              'POST',
              '/api/v5/trade/amend-algos',
              {
                instId: params.instId,
                algoId: matchingAlgo.algoId,
                newSlTriggerPx: String(validSlPx),
                newSlOrdPx: '-1',
                newSlTriggerPxType: 'last',
              }
            );
            if (amendRes.ok) {
              return { ok: true, amendedAlgoId: matchingAlgo.algoId };
            }
          }
        }
      }
    } catch {
      // Local tick monitor continues to enforce the updated stopLossPx
    }
    return { ok: false };
  }

  /**
   * Fetches the latest closed position P&L and fill price from OKX when a position
   * disappears from `/api/v5/account/positions` (e.g., closed natively by OKX TP/SL).
   */
  public async getLatestClosedPositionPnl(
    userId: string,
    mode: TradingMode,
    instId: string,
    posSide: 'long' | 'short',
    openedAtMs: number
  ): Promise<{
    found: boolean;
    ordId?: string;
    exitPx?: number;
    pnlUsdt?: number;
    fee?: number;
    closedAt?: number;
  }> {
    try {
      const posHist = await this.requestPrivate<
        Array<{
          posId?: string;
          instId: string;
          direction?: string;
          closeAvgPx?: string;
          realizedPnl?: string;
          pnl?: string;
          fee?: string;
          uTime?: string;
          cTime?: string;
        }>
      >(
        userId,
        mode,
        'GET',
        `/api/v5/account/positions-history?instType=SWAP&instId=${encodeURIComponent(
          instId
        )}&limit=5`
      );

      if (posHist.ok && Array.isArray(posHist.data) && posHist.data.length > 0) {
        const match = posHist.data.find((p) => {
          const dirMatch =
            !p.direction || p.direction === 'net' || p.direction === posSide;
          const uTime = Number(p.uTime || p.cTime || 0);
          return dirMatch && uTime >= openedAtMs - 120_000;
        });

        if (match) {
          const pnlRaw = match.realizedPnl ?? match.pnl;
          const pnlUsdt =
            pnlRaw !== undefined && pnlRaw !== '' && Number.isFinite(Number(pnlRaw))
              ? Number(Number(pnlRaw).toFixed(4))
              : undefined;
          const exitPx =
            match.closeAvgPx && Number(match.closeAvgPx) > 0
              ? Number(match.closeAvgPx)
              : undefined;
          const fee =
            match.fee !== undefined && Number.isFinite(Number(match.fee))
              ? Math.abs(Number(match.fee))
              : undefined;
          return {
            found: true,
            exitPx,
            pnlUsdt,
            fee,
            closedAt: Number(match.uTime || match.cTime || Date.now()),
          };
        }
      }

      const closeSide = posSide === 'long' ? 'sell' : 'buy';
      const ordHist = await this.requestPrivate<
        Array<{
          ordId: string;
          instId: string;
          side: 'buy' | 'sell';
          posSide?: string;
          avgPx: string;
          accFillSz: string;
          pnl: string;
          fee: string;
          state: string;
          cTime: string;
          uTime?: string;
        }>
      >(
        userId,
        mode,
        'GET',
        `/api/v5/trade/orders-history?instType=SWAP&instId=${encodeURIComponent(instId)}&limit=10`
      );

      if (ordHist.ok && Array.isArray(ordHist.data) && ordHist.data.length > 0) {
        const ordMatch = ordHist.data.find((o) => {
          const filled = o.state === 'filled' || Number(o.accFillSz || 0) > 0;
          const cTime = Number(o.uTime || o.cTime || 0);
          return filled && o.side === closeSide && cTime >= openedAtMs - 60_000;
        });

        if (ordMatch) {
          const grossPnl = Number(ordMatch.pnl);
          const closeFee = Math.abs(Number(ordMatch.fee || 0));
          const netPnl = Number.isFinite(grossPnl)
            ? Number((grossPnl - closeFee * 2).toFixed(4))
            : undefined;
          return {
            found: true,
            ordId: ordMatch.ordId,
            exitPx: Number(ordMatch.avgPx || 0) || undefined,
            pnlUsdt: netPnl,
            fee: Number((closeFee * 2).toFixed(4)),
            closedAt: Number(ordMatch.uTime || ordMatch.cTime || Date.now()),
          };
        }
      }
    } catch {
      // Fallback calculation handled by caller
    }
    return { found: false };
  }

  // 9. GET /api/v5/trade/orders-history
  public async getOrdersHistory(
    userId: string,
    mode: TradingMode,
    bypassCache = false
  ): Promise<OrderRecord[]> {
    const cacheKey = `${userId}:${mode}`;
    const cached = this.ordersHistoryCache.get(cacheKey);
    if (!bypassCache && cached && Date.now() - cached.ts < 10_000) {
      return cached.orders;
    }

    const [stored, res, posHistRes] = await Promise.all([
      upstash.getRecentOrders(200, bypassCache),
      this.requestPrivate<
        Array<{
          ordId: string;
          clOrdId: string;
          instId: string;
          side: 'buy' | 'sell';
          posSide: 'long' | 'short';
          ordType: 'market' | 'limit';
          accFillSz: string;
          avgPx: string;
          pnl: string;
          fee: string;
          state: string;
          cTime: string;
          uTime?: string;
        }>
      >(userId, mode, 'GET', '/api/v5/trade/orders-history?instType=SWAP&limit=50'),
      this.requestPrivate<
        Array<{
          instId: string;
          direction?: string;
          closeAvgPx?: string;
          realizedPnl?: string;
          pnl?: string;
          fee?: string;
          uTime?: string;
          cTime?: string;
        }>
      >(userId, mode, 'GET', '/api/v5/account/positions-history?instType=SWAP&limit=50'),
    ]);

    const merged: OrderRecord[] = [...stored];
    const closedPositions =
      posHistRes.ok && Array.isArray(posHistRes.data) ? posHistRes.data : [];

    if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
      const existingOrdIds = new Set(merged.map((o) => o.ordId));
      const existingClOrdIds = new Set(merged.map((o) => o.clOrdId).filter(Boolean));

      for (const item of res.data) {
        const isFilled = item.state === 'filled' || Number(item.accFillSz || 0) > 0;
        if (!isFilled) continue;
        if (existingOrdIds.has(item.ordId)) continue;
        if (item.clOrdId && existingClOrdIds.has(item.clOrdId)) continue;

        const cTime = Number(item.uTime || item.cTime || Date.now());
        const grossPnlNum = Number(item.pnl || 0);
        const closeFeeAbs = Math.abs(Number(item.fee || 0));
        const hasDuplicateLocalClose =
          grossPnlNum !== 0 &&
          merged.some(
            (o) =>
              o.instId === item.instId &&
              o.side === item.side &&
              o.ordId.startsWith('CLOSE-') &&
              Math.abs(o.createdAt - cTime) < 20_000
          );
        if (hasDuplicateLocalClose) continue;

        const ordPx = Number(item.avgPx || 0);
        let netPnl: number | undefined;
        let totalFee = closeFeeAbs;

        if (Number.isFinite(grossPnlNum) && grossPnlNum !== 0) {
          const matchedPos = closedPositions.find((p) => {
            if (p.instId !== item.instId) return false;
            const posTime = Number(p.uTime || p.cTime || 0);
            if (Math.abs(posTime - cTime) > 15_000) return false;
            const posClosePx = Number(p.closeAvgPx || 0);
            if (posClosePx > 0 && ordPx > 0) {
              return Math.abs(posClosePx - ordPx) / ordPx < 0.01;
            }
            return true;
          });

          if (matchedPos && matchedPos.realizedPnl !== undefined && matchedPos.realizedPnl !== '') {
            const rp = Number(matchedPos.realizedPnl);
            netPnl = Number.isFinite(rp) ? Number(rp.toFixed(4)) : Number((grossPnlNum - closeFeeAbs * 2).toFixed(4));
            if (matchedPos.fee !== undefined && Number.isFinite(Number(matchedPos.fee))) {
              totalFee = Math.abs(Number(matchedPos.fee));
            }
          } else {
            netPnl = Number((grossPnlNum - closeFeeAbs * 2).toFixed(4));
            totalFee = Number((closeFeeAbs * 2).toFixed(4));
          }
        }

        merged.push({
          ordId: item.ordId,
          clOrdId: item.clOrdId || item.ordId,
          instId: item.instId,
          side: item.side,
          posSide:
            item.posSide === 'short' || item.posSide === 'long'
              ? item.posSide
              : item.side === 'buy'
              ? 'long'
              : 'short',
          ordType: item.ordType || 'market',
          sz: Number(item.accFillSz || 0),
          px: ordPx,
          pnl: netPnl,
          fee: totalFee,
          state: 'filled',
          reason:
            netPnl !== undefined
              ? 'Cierre ejecutado en OKX'
              : 'Orden ejecutada en OKX',
          mode,
          strategyId: 'ema_rsi',
          createdAt: cTime,
        });
      }
    }

    const sorted = merged.sort((a, b) => b.createdAt - a.createdAt);
    this.ordersHistoryCache.set(cacheKey, { orders: sorted, ts: Date.now() });
    return sorted;
  }
}

export const okxRest = new OkxRestClient();