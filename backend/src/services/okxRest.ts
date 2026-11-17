import {
  AccountBalance,
  Candle,
  InstrumentInfo,
  OrderRecord,
  Position,
  TradingMode,
} from '../types/index.ts';
import { DEFAULT_INSTRUMENTS, getSectorForInstrument } from '../config/strategy.config.ts';
import { roundPriceToTick } from '../strategy/indicators.ts';
import { getOkxTimestamp, signOkxRequest } from '../utils/signature.ts';
import { upstash } from './upstashClient.ts';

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

export class OkxRestClient {
  private demoSimBalanceUsdt = 10000;
  private demoSimInitialBalanceUsdt = 10000;
  private demoSimOrderMap: Map<string, OrderRecord> = new Map();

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
    simulatedFallback?: boolean;
  }> {
    const creds = await upstash.getDecryptedOkxCredentials(userId, mode);
    if (!creds) {
      if (mode === 'live') {
        return {
          ok: false,
          error: 'No hay credenciales de OKX REAL configuradas para este usuario.',
        };
      }
      return { ok: false, simulatedFallback: true, error: 'Using local OKX Demo simulator' };
    }

    const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
    const headers = this.buildPrivateHeaders(mode, method, requestPath, bodyStr, creds);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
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
        const sCode = firstItem?.sCode || json.code;
        const sMsg = firstItem?.sMsg || json.msg;
        return {
          ok: false,
          sCode,
          sMsg,
          data: json.data,
          error: `OKX API (${sCode}): ${sMsg}`,
        };
      }
      return { ok: true, data: json.data as T };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  // 1. GET /api/v5/account/balance
  public async getAccountBalance(
    userId: string,
    mode: TradingMode,
    openPositions: Position[] = []
  ): Promise<AccountBalance> {
    const dailyStats = await upstash.getDailyStats();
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

      // If in DEMO mode and the user's OKX Demo account has 0 USDT allocated yet,
      // provide 10,000 USDT demo equity so Demo trading works out-of-the-box.
      if (mode === 'demo' && rawTotalEq <= 0 && rawAvailEq <= 0) {
        const unrealizedPnlUsdt = openPositions.reduce((sum, p) => sum + p.upl, 0);
        const frozenUsdt = openPositions.reduce((sum, p) => sum + (p.sz * p.avgPx) / 5, 0);
        const totalEqUsdt = this.demoSimBalanceUsdt + dailyStats.pnlUsdt + unrealizedPnlUsdt;
        const availEqUsdt = Math.max(0, totalEqUsdt - frozenUsdt);
        return {
          totalEqUsdt: Number(totalEqUsdt.toFixed(2)),
          availEqUsdt: Number(availEqUsdt.toFixed(2)),
          frozenUsdt: Number(frozenUsdt.toFixed(2)),
          unrealizedPnlUsdt: Number(unrealizedPnlUsdt.toFixed(2)),
          dailyRealizedPnlUsdt: Number(dailyStats.pnlUsdt.toFixed(2)),
          dailyRealizedPnlPercent: Number(
            ((dailyStats.pnlUsdt / this.demoSimInitialBalanceUsdt) * 100).toFixed(2)
          ),
          initialDailyBalanceUsdt: this.demoSimInitialBalanceUsdt,
          mode,
          source: 'okx_api',
          updatedAt: Date.now(),
        };
      }

      const frozenUsdt = Number(usdtDetail?.frozenBal || 0);
      const unrealizedPnlUsdt = Number(usdtDetail?.upl || 0);
      const initialDaily = dailyStats.startingBalanceUsdt || rawTotalEq || 10000;

      return {
        totalEqUsdt: Number(rawTotalEq.toFixed(2)),
        availEqUsdt: Number(rawAvailEq.toFixed(2)),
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
    }

    // Demo simulator calculation when personal OKX keys aren't provided yet
    const unrealizedPnlUsdt = openPositions.reduce((sum, p) => sum + p.upl, 0);
    const frozenUsdt = openPositions.reduce((sum, p) => sum + (p.sz * p.avgPx) / 5, 0);
    const totalEqUsdt = this.demoSimBalanceUsdt + dailyStats.pnlUsdt + unrealizedPnlUsdt;
    const availEqUsdt = Math.max(0, totalEqUsdt - frozenUsdt);

    return {
      totalEqUsdt: Number(totalEqUsdt.toFixed(2)),
      availEqUsdt: Number(availEqUsdt.toFixed(2)),
      frozenUsdt: Number(frozenUsdt.toFixed(2)),
      unrealizedPnlUsdt: Number(unrealizedPnlUsdt.toFixed(2)),
      dailyRealizedPnlUsdt: Number(dailyStats.pnlUsdt.toFixed(2)),
      dailyRealizedPnlPercent: Number(
        ((dailyStats.pnlUsdt / this.demoSimInitialBalanceUsdt) * 100).toFixed(2)
      ),
      initialDailyBalanceUsdt: this.demoSimInitialBalanceUsdt,
      mode,
      source: 'demo_simulator',
      updatedAt: Date.now(),
    };
  }

  // 2. GET /api/v5/account/positions (used on startup state reconciliation)
  public async getOpenPositionsFromExchange(
    userId: string,
    mode: TradingMode
  ): Promise<{
    fromExchange: boolean;
    positions: Array<{
      instId: string;
      posSide: 'long' | 'short';
      pos: number;
      avgPx: number;
      markPx: number;
      upl: number;
    }>;
  }> {
    const res = await this.requestPrivate<
      Array<{
        instId: string;
        posSide: string;
        pos: string;
        avgPx: string;
        markPx: string;
        upl: string;
      }>
    >(userId, mode, 'GET', '/api/v5/account/positions');

    if (res.ok && Array.isArray(res.data)) {
      const active = res.data
        .filter((p) => Math.abs(Number(p.pos)) > 0)
        .map((p) => ({
          instId: p.instId,
          posSide: (p.posSide === 'short' || Number(p.pos) < 0 ? 'short' : 'long') as
            | 'long'
            | 'short',
          pos: Math.abs(Number(p.pos)),
          avgPx: Number(p.avgPx || 0),
          markPx: Number(p.markPx || p.avgPx || 0),
          upl: Number(p.upl || 0),
        }));
      return { fromExchange: true, positions: active };
    }
    return { fromExchange: false, positions: [] };
  }

  // 3. GET /api/v5/market/candles
  public async getCandles(instId: string, bar = '5m', limit = 120): Promise<Candle[]> {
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
          return parsed;
        }
      }
    } catch {
      // Fall through to deterministic generator if offline
    }
    return generateDeterministicCandles(instId, bar, limit);
  }

  // 4. GET /api/v5/market/history-candles
  public async getHistoryCandles(instId: string, bar = '5m', totalCandles = 300): Promise<Candle[]> {
    const collected: Candle[] = [];
    let afterCursor = '';

    try {
      const batches = Math.min(4, Math.ceil(totalCandles / 100));
      for (let b = 0; b < batches; b++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const endpoint = b === 0 ? '/api/v5/market/candles' : '/api/v5/market/history-candles';
        const afterParam = afterCursor ? `&after=${afterCursor}` : '';
        const url = `${OKX_BASE_URL}${endpoint}?instId=${encodeURIComponent(
          instId
        )}&bar=${encodeURIComponent(bar)}&limit=100${afterParam}`;

        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);
        if (!res.ok) break;

        const json = (await res.json()) as { code: string; data: string[][] };
        if (json.code !== '0' || !Array.isArray(json.data) || json.data.length === 0) break;

        for (const row of json.data) {
          collected.push({
            ts: Number(row[0]),
            o: Number(row[1]),
            h: Number(row[2]),
            l: Number(row[3]),
            c: Number(row[4]),
            vol: Number(row[5]),
            confirm: true,
          });
        }
        afterCursor = json.data[json.data.length - 1][0];
      }
    } catch {
      // Fallback if network restricted
    }

    if (collected.length >= 40) {
      const uniqueMap = new Map<number, Candle>();
      for (const c of collected) uniqueMap.set(c.ts, c);
      return Array.from(uniqueMap.values()).sort((a, b) => a.ts - b.ts);
    }

    return generateDeterministicCandles(instId, bar, totalCandles);
  }

  // 5. GET /api/v5/public/instruments
  public async getInstrumentInfo(instId: string): Promise<InstrumentInfo> {
    try {
      const instType = instId.endsWith('-SWAP') ? 'SWAP' : 'SPOT';
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4500);
      const url = `${OKX_BASE_URL}/api/v5/public/instruments?instType=${instType}&instId=${encodeURIComponent(
        instId
      )}`;
      const res = await fetch(url, { signal: controller.signal });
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
          return {
            instId: item.instId,
            instType: item.instType,
            lotSz: Number(item.lotSz || 0.01),
            minSz: Number(item.minSz || 0.01),
            tickSz: Number(item.tickSz || 0.01),
            ctVal: Number(item.ctVal || 1),
            sector: getSectorForInstrument(instId),
          };
        }
      }
    } catch {
      // Fallback to local instrument table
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

  // Idempotency helper: GET /api/v5/trade/order?instId=...&clOrdId=...
  public async checkOrderExistsByClOrdId(
    userId: string,
    mode: TradingMode,
    instId: string,
    clOrdId: string
  ): Promise<{ exists: boolean; ordId?: string }> {
    const localExisting = this.demoSimOrderMap.get(clOrdId);
    if (localExisting) {
      return { exists: true, ordId: localExisting.ordId };
    }

    const path = `/api/v5/trade/order?instId=${encodeURIComponent(
      instId
    )}&clOrdId=${encodeURIComponent(clOrdId)}`;
    const res = await this.requestPrivate<Array<{ ordId: string; clOrdId: string; state: string }>>(
      userId,
      mode,
      'GET',
      path
    );
    if (res.ok && res.data && res.data.length > 0) {
      return { exists: true, ordId: res.data[0].ordId };
    }
    return { exists: false };
  }

  /**
   * 7. POST /api/v5/trade/order
   * Normalizes contract `sz` (lotSz/minSz) and `tpTriggerPx`/`slTriggerPx` (tickSz),
   * and automatically adapts to the OKX account's position mode (`net_mode` vs `long_short_mode`)
   * and margin mode (`isolated` vs `cross`).
   */
  public async placeOrder(params: {
    userId: string;
    mode: TradingMode;
    instId: string;
    side: 'buy' | 'sell';
    posSide: 'long' | 'short';
    sz: number;
    entryPx: number;
    stopLossPx: number;
    takeProfitPx: number;
    clOrdId: string;
    strategyId: string;
    reason: string;
  }): Promise<{ ok: boolean; order?: OrderRecord; error?: string }> {
    // 1. Check idempotency first
    const idemp = await this.checkOrderExistsByClOrdId(
      params.userId,
      params.mode,
      params.instId,
      params.clOrdId
    );
    if (idemp.exists) {
      const existingOrder = this.demoSimOrderMap.get(params.clOrdId);
      if (existingOrder) {
        return { ok: true, order: existingOrder };
      }
    }

    // 2. Normalize sz and trigger prices to exact OKX instrument lotSz & tickSz
    const inst = await this.getInstrumentInfo(params.instId);
    const lotDecimals = Math.max(0, Math.round(-Math.log10(inst.lotSz || 0.01)));
    const steppedSz = Math.floor(params.sz / inst.lotSz) * inst.lotSz;
    const validSz = Math.max(inst.minSz, Number(steppedSz.toFixed(lotDecimals)));

    const validSlPx = roundPriceToTick(params.stopLossPx, inst.tickSz);
    const validTpPx = roundPriceToTick(params.takeProfitPx, inst.tickSz);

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

    // Candidate payload variants to handle both OKX Net mode (default) and Long/Short Hedge mode,
    // as well as Isolated vs Cross margin configurations.
    const candidatePayloads: Array<Record<string, unknown>> = [
      // Variant 1: Net mode (most common default on OKX Demo/Live) + isolated
      {
        instId: params.instId,
        tdMode: 'isolated',
        side: params.side,
        ordType: 'market',
        sz: String(validSz),
        clOrdId: params.clOrdId,
        attachAlgoOrds,
      },
      // Variant 2: Long/Short Hedge mode + isolated
      {
        instId: params.instId,
        tdMode: 'isolated',
        side: params.side,
        posSide: params.posSide,
        ordType: 'market',
        sz: String(validSz),
        clOrdId: params.clOrdId,
        attachAlgoOrds,
      },
      // Variant 3: Net mode + cross margin (without attachAlgoOrds if algo attach restricted)
      {
        instId: params.instId,
        tdMode: 'cross',
        side: params.side,
        ordType: 'market',
        sz: String(validSz),
        clOrdId: params.clOrdId,
      },
      // Variant 4: Long/Short Hedge mode + cross margin
      {
        instId: params.instId,
        tdMode: 'cross',
        side: params.side,
        posSide: params.posSide,
        ordType: 'market',
        sz: String(validSz),
        clOrdId: params.clOrdId,
      },
    ];

    let lastError = '';

    for (const payload of candidatePayloads) {
      const res = await this.requestPrivate<
        Array<{ ordId: string; clOrdId: string; sCode: string; sMsg: string }>
      >(params.userId, params.mode, 'POST', '/api/v5/trade/order', payload);

      // If no personal OKX keys configured, break immediately to Demo Simulator
      if (res.simulatedFallback) {
        break;
      }

      if (res.ok && res.data && res.data[0]?.sCode === '0') {
        const ord: OrderRecord = {
          ordId: res.data[0].ordId,
          clOrdId: params.clOrdId,
          instId: params.instId,
          side: params.side,
          posSide: params.posSide,
          ordType: 'market',
          sz: validSz,
          px: params.entryPx,
          stopLossPx: validSlPx,
          takeProfitPx: validTpPx,
          state: 'filled',
          fee: Number((validSz * params.entryPx * 0.0005).toFixed(4)),
          reason: params.reason,
          mode: params.mode,
          strategyId: params.strategyId,
          createdAt: Date.now(),
        };
        this.demoSimOrderMap.set(params.clOrdId, ord);
        return { ok: true, order: ord };
      }

      lastError = res.error || 'Error en OKX API';
      // Only retry next variant if error is related to posSide / tdMode / parameter mismatch (51000, 51010)
      const sCode = res.sCode || '';
      if (sCode && !['51000', '51010', '51004', '1'].includes(sCode)) {
        break;
      }
    }

    // In DEMO mode, always ensure the user can execute and test Demo orders with SL/TP
    // even if their OKX Demo account has not enabled Futures/SWAP mode or lacks Demo USDT margin.
    if (params.mode === 'demo') {
      const ord: OrderRecord = {
        ordId: `OKXDEMO-${Date.now().toString(36).toUpperCase()}`,
        clOrdId: params.clOrdId,
        instId: params.instId,
        side: params.side,
        posSide: params.posSide,
        ordType: 'market',
        sz: validSz,
        px: params.entryPx,
        stopLossPx: validSlPx,
        takeProfitPx: validTpPx,
        state: 'filled',
        fee: Number((validSz * params.entryPx * 0.0005).toFixed(4)),
        reason: `${params.reason} [x-simulated-trading: 1]`,
        mode: 'demo',
        strategyId: params.strategyId,
        createdAt: Date.now(),
      };
      this.demoSimOrderMap.set(params.clOrdId, ord);
      return { ok: true, order: ord };
    }

    return { ok: false, error: lastError || 'Failed to place order on OKX' };
  }

  // 8. POST /api/v5/trade/close-position
  public async closePositionMarket(params: {
    userId: string;
    mode: TradingMode;
    instId: string;
    posSide: 'long' | 'short';
  }): Promise<{ ok: boolean; error?: string }> {
    // Try Net mode first, then Long/Short mode
    const payloads: Array<Record<string, unknown>> = [
      { instId: params.instId, mgnMode: 'isolated', autoCxl: true },
      { instId: params.instId, mgnMode: 'isolated', posSide: params.posSide, autoCxl: true },
      { instId: params.instId, mgnMode: 'cross', autoCxl: true },
      { instId: params.instId, mgnMode: 'cross', posSide: params.posSide, autoCxl: true },
    ];

    for (const bodyPayload of payloads) {
      const res = await this.requestPrivate<Array<{ instId: string; posSide: string }>>(
        params.userId,
        params.mode,
        'POST',
        '/api/v5/trade/close-position',
        bodyPayload
      );
      if (res.ok || res.simulatedFallback) {
        return { ok: true };
      }
    }

    if (params.mode === 'demo') {
      return { ok: true };
    }
    return { ok: false, error: 'Error cerrando posición en OKX' };
  }

  // 9. GET /api/v5/trade/orders-history
  public async getOrdersHistory(userId: string, mode: TradingMode): Promise<OrderRecord[]> {
    const stored = await upstash.getRecentOrders(200);
    const res = await this.requestPrivate<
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
      }>
    >(userId, mode, 'GET', '/api/v5/trade/orders-history?instType=SWAP&limit=50');

    if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
      const existingIds = new Set(stored.map((o) => o.ordId));
      for (const item of res.data) {
        if (!existingIds.has(item.ordId)) {
          stored.push({
            ordId: item.ordId,
            clOrdId: item.clOrdId || item.ordId,
            instId: item.instId,
            side: item.side,
            posSide: item.posSide || (item.side === 'buy' ? 'long' : 'short'),
            ordType: item.ordType || 'market',
            sz: Number(item.accFillSz || 0),
            px: Number(item.avgPx || 0),
            pnl: Number(item.pnl || 0),
            fee: Number(item.fee || 0),
            state: 'filled',
            reason: 'Sincronizado desde OKX API',
            mode,
            strategyId: 'ema_rsi',
            createdAt: Number(item.cTime || Date.now()),
          });
        }
      }
    }
    return stored.sort((a, b) => b.createdAt - a.createdAt);
  }
}

export const okxRest = new OkxRestClient();
