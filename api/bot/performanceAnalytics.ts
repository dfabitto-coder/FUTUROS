import {
  OrderRecord,
  TradePerformanceBreakdown,
  TradePerformanceBucket,
  TradingMode,
} from '../types/index.js';

const STRATEGY_LABELS: Record<string, string> = {
  ema_rsi: 'EMA(20/50) + RSI',
  bollinger_trend: 'Bollinger Breakout',
  mean_reversion: 'Mean Reversion',
};

const REGIME_LABELS: Record<string, string> = {
  TRENDING_UP: 'Tendencia Alcista',
  TRENDING_DOWN: 'Tendencia Bajista',
  RANGING: 'Mercado Lateral',
  HIGH_VOLATILITY: 'Alta Volatilidad',
  SIN_CONTEXTO: 'Sin Contexto (Previo)',
};

interface MutableAccumulator {
  key: string;
  label: string;
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  netPnlUsdt: number;
  totalFeesUsdt: number;
  grossProfitUsdt: number;
  grossLossUsdt: number;
  durationSumMs: number;
  durationCount: number;
}

function addOrderToBucket(
  map: Map<string, MutableAccumulator>,
  key: string,
  label: string,
  ord: OrderRecord
): void {
  const existing = map.get(key) || {
    key,
    label,
    tradesCount: 0,
    winsCount: 0,
    lossesCount: 0,
    netPnlUsdt: 0,
    totalFeesUsdt: 0,
    grossProfitUsdt: 0,
    grossLossUsdt: 0,
    durationSumMs: 0,
    durationCount: 0,
  };

  const pnl = Number(ord.netPnlAfterFees ?? ord.pnl ?? 0);
  const fee = Math.abs(Number(ord.fee || 0));

  existing.tradesCount += 1;
  if (pnl >= 0) {
    existing.winsCount += 1;
    existing.grossProfitUsdt += pnl;
  } else {
    existing.lossesCount += 1;
    existing.grossLossUsdt += Math.abs(pnl);
  }
  existing.netPnlUsdt += pnl;
  existing.totalFeesUsdt += fee;

  if (typeof ord.durationMs === 'number' && Number.isFinite(ord.durationMs) && ord.durationMs >= 0) {
    existing.durationSumMs += ord.durationMs;
    existing.durationCount += 1;
  }

  map.set(key, existing);
}

function finalizeBuckets(map: Map<string, MutableAccumulator>): TradePerformanceBucket[] {
  return Array.from(map.values())
    .map((acc) => {
      const winRatePercent =
        acc.tradesCount > 0 ? Number(((acc.winsCount / acc.tradesCount) * 100).toFixed(1)) : 0;
      const profitFactor =
        acc.grossLossUsdt > 0
          ? Number((acc.grossProfitUsdt / acc.grossLossUsdt).toFixed(2))
          : acc.grossProfitUsdt > 0
          ? 99
          : 0;
      const avgDurationMinutes =
        acc.durationCount > 0
          ? Number((acc.durationSumMs / acc.durationCount / 60_000).toFixed(1))
          : null;

      return {
        key: acc.key,
        label: acc.label,
        tradesCount: acc.tradesCount,
        winsCount: acc.winsCount,
        lossesCount: acc.lossesCount,
        winRatePercent,
        netPnlUsdt: Number(acc.netPnlUsdt.toFixed(2)),
        totalFeesUsdt: Number(acc.totalFeesUsdt.toFixed(2)),
        profitFactor,
        avgDurationMinutes,
      };
    })
    .sort((a, b) => b.netPnlUsdt - a.netPnlUsdt || b.tradesCount - a.tradesCount);
}

export function deduplicateClosedOrders(
  orders: OrderRecord[],
  mode: TradingMode
): OrderRecord[] {
  const closedOrders = orders.filter(
    (o) => o.mode === mode && typeof o.pnl === 'number' && Number.isFinite(o.pnl)
  );

  // Deduplicate synthetic CLOSE- records vs OKX close orders at the same pair/side/timestamp window
  const deduped: OrderRecord[] = [];
  const sortedAsc = [...closedOrders].sort((a, b) => a.createdAt - b.createdAt);
  for (const ord of sortedAsc) {
    const isDup = deduped.some((prev) => {
      if (ord.ordId && prev.ordId && ord.ordId === prev.ordId) return true;
      const oneIsSynthetic =
        ord.ordId.startsWith('CLOSE-') || prev.ordId.startsWith('CLOSE-');
      return (
        oneIsSynthetic &&
        ord.instId === prev.instId &&
        ord.side === prev.side &&
        Math.abs(ord.createdAt - prev.createdAt) < 25_000
      );
    });
    if (!isDup) {
      deduped.push(ord);
    }
  }
  return deduped;
}

export function computeTradePerformanceBreakdown(
  orders: OrderRecord[],
  mode: TradingMode
): TradePerformanceBreakdown {
  const deduped = deduplicateClosedOrders(orders, mode);

  const byStrategyMap = new Map<string, MutableAccumulator>();
  const byRegimeMap = new Map<string, MutableAccumulator>();
  const byComboMap = new Map<string, MutableAccumulator>();
  const byPairMap = new Map<string, MutableAccumulator>();
  let withFullContextCount = 0;

  for (const ord of deduped) {
    const strategyKey = ord.strategyId || 'ema_rsi';
    const strategyLabel = STRATEGY_LABELS[strategyKey] || strategyKey;
    const regimeKey = ord.marketRegime || ord.entryContext?.regime || 'SIN_CONTEXTO';
    const regimeLabel = REGIME_LABELS[regimeKey] || regimeKey;

    if (ord.marketRegime || ord.entryContext?.regime) {
      withFullContextCount += 1;
    }

    addOrderToBucket(byStrategyMap, strategyKey, strategyLabel, ord);
    addOrderToBucket(byRegimeMap, regimeKey, regimeLabel, ord);
    addOrderToBucket(
      byComboMap,
      `${strategyKey}::${regimeKey}`,
      `${strategyLabel} · ${regimeLabel}`,
      ord
    );
    addOrderToBucket(byPairMap, ord.instId, ord.instId, ord);
  }

  return {
    mode,
    totalClosedTrades: deduped.length,
    withFullContextCount,
    byStrategy: finalizeBuckets(byStrategyMap),
    byRegime: finalizeBuckets(byRegimeMap),
    byStrategyAndRegime: finalizeBuckets(byComboMap),
    byPair: finalizeBuckets(byPairMap),
  };
}
