import { Candle, InstrumentInfo, Position, StrategyConfig } from '../types/index.js';
import {
  calculateATR,
  calculateBollingerBands,
  calculateDeterministicPositionSize,
  calculateEMA,
  calculatePercentileRank,
  calculateRSI,
  roundPriceToTick,
} from './indicators.js';

export interface StrategyEvaluationInput {
  instId: string;
  executionCandles: Candle[];
  confirmationCandles?: Candle[];
  fundingRate?: number;
  config: StrategyConfig;
  openPositionForPair?: Position | null;
  lastTradeTimestampMs: number;
  currentTimeMs: number;
  balanceUsdt: number;
  instrument: InstrumentInfo;
  volume24hUsdt?: number;
}

export interface StrategySignalOutput {
  action: 'OPEN_LONG' | 'OPEN_SHORT' | 'CLOSE_OPPOSITE' | 'HOLD';
  reason: string;
  side?: 'long' | 'short';
  entryPx?: number;
  stopLossPx?: number;
  takeProfitPx?: number;
  sz?: number;
  riskUsdt?: number;
  indicators: {
    emaFastCurr: number;
    emaFastPrev: number;
    emaSlowCurr: number;
    emaSlowPrev: number;
    rsiCurr: number;
    atrCurr: number;
    atrPercentile: number;
    htfTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
    fundingRate: number;
  };
  filters: {
    closedCandleOk: boolean;
    cooldownOk: boolean;
    htfFilterOk: boolean;
    fundingFilterOk: boolean;
    atrFilterOk: boolean;
    volumeFilterOk?: boolean;
  };
}

/**
 * Deterministic Strategy Evaluator (EMA20/EMA50 + RSI14 + Multi-Timeframe + Funding Rate + ATR Volatility)
 * Also supports secondary strategies in the pool ('bollinger_trend' and 'mean_reversion') for MetaController.
 * STRICT RULE: Only evaluates on CLOSED CANDLES (confirm === true).
 */
export function evaluateStrategyOnClosedCandle(
  input: StrategyEvaluationInput
): StrategySignalOutput {
  const {
    executionCandles,
    confirmationCandles = [],
    fundingRate = 0,
    config,
    openPositionForPair,
    lastTradeTimestampMs,
    currentTimeMs,
    balanceUsdt,
    instrument,
    volume24hUsdt,
  } = input;

  const rsiBuyThreshold = config.rsiBuyThreshold ?? config.rsiShortMin ?? 30;
  const rsiSellThreshold = config.rsiSellThreshold ?? config.rsiLongMax ?? 70;
  const minEmaDistPercent = config.minEmaDistancePercent ?? 0.5;
  const minVolumeUsdt = config.minVolumeUsdt ?? 50_000_000;
  const confirmationTf = config.confirmationTimeframe || '1H';

  // Filter strictly for closed candles
  const closedCandles = executionCandles.filter((c) => c.confirm);
  if (closedCandles.length < Math.max(config.emaSlow + 5, config.rsiPeriod + 5, 30)) {
    return {
      action: 'HOLD',
      reason: `Historial insuficiente de velas cerradas (${closedCandles.length})`,
      indicators: {
        emaFastCurr: 0,
        emaFastPrev: 0,
        emaSlowCurr: 0,
        emaSlowPrev: 0,
        rsiCurr: 50,
        atrCurr: 0,
        atrPercentile: 50,
        htfTrend: 'NEUTRAL',
        fundingRate,
      },
      filters: {
        closedCandleOk: false,
        cooldownOk: true,
        htfFilterOk: true,
        fundingFilterOk: true,
        atrFilterOk: true,
      },
    };
  }

  const closes = closedCandles.map((c) => c.c);
  const emaFastArr = calculateEMA(closes, config.emaFast);
  const emaSlowArr = calculateEMA(closes, config.emaSlow);
  const rsiArr = calculateRSI(closes, config.rsiPeriod);
  const atrArr = calculateATR(closedCandles, config.atrPeriod);

  const idx = closedCandles.length - 1;
  const prevIdx = idx - 1;
  const currClose = closes[idx];

  const emaFastCurr = Number(emaFastArr[idx].toFixed(4));
  const emaFastPrev = Number(emaFastArr[prevIdx].toFixed(4));
  const emaSlowCurr = Number(emaSlowArr[idx].toFixed(4));
  const emaSlowPrev = Number(emaSlowArr[prevIdx].toFixed(4));
  const rsiCurr = Number(rsiArr[idx].toFixed(2));
  const atrCurr = Number(atrArr[idx].toFixed(4));

  // ATR Volatility Percentile over last N candles
  const atrWindow = atrArr.slice(-Math.max(20, config.atrLookback));
  const atrPercentile = Number(calculatePercentileRank(atrWindow, atrCurr).toFixed(1));

  // Higher Timeframe (Confirmation Timeframe e.g. 1H) Trend
  let htfTrend: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  const closedHtf = confirmationCandles.filter((c) => c.confirm);
  if (closedHtf.length >= config.emaSlow) {
    const htfCloses = closedHtf.map((c) => c.c);
    const htfFast = calculateEMA(htfCloses, config.emaFast);
    const htfSlow = calculateEMA(htfCloses, config.emaSlow);
    const lastHtfIdx = htfCloses.length - 1;
    const htfFastVal = htfFast[lastHtfIdx];
    const htfSlowVal = htfSlow[lastHtfIdx];
    const htfSpreadPct =
      htfSlowVal > 0 ? (Math.abs(htfFastVal - htfSlowVal) / htfSlowVal) * 100 : 0;
    if (htfSpreadPct >= minEmaDistPercent) {
      if (htfFastVal > htfSlowVal) htfTrend = 'BULLISH';
      else if (htfFastVal < htfSlowVal) htfTrend = 'BEARISH';
    }
  }

  // Raw Signal Detection based on activeStrategyId using dynamic RSI thresholds from StrategyConfig
  let rawSignal: 'LONG' | 'SHORT' | 'NONE' = 'NONE';
  let signalName = '';

  if (config.activeStrategyId === 'ema_rsi') {
    const crossedAbove = emaFastPrev <= emaSlowPrev && emaFastCurr > emaSlowCurr;
    const crossedBelow = emaFastPrev >= emaSlowPrev && emaFastCurr < emaSlowCurr;

    if (crossedAbove && rsiCurr < rsiSellThreshold) {
      rawSignal = 'LONG';
      signalName = `Cruce alcista EMA(${config.emaFast}) > EMA(${config.emaSlow}) con RSI(${config.rsiPeriod})=${rsiCurr} < ${rsiSellThreshold}`;
    } else if (crossedBelow && rsiCurr > rsiBuyThreshold) {
      rawSignal = 'SHORT';
      signalName = `Cruce bajista EMA(${config.emaFast}) < EMA(${config.emaSlow}) con RSI(${config.rsiPeriod})=${rsiCurr} > ${rsiBuyThreshold}`;
    }
  } else if (config.activeStrategyId === 'bollinger_trend') {
    const bb = calculateBollingerBands(closes, 20, 2);
    const currBb = bb[idx];
    const prevBb = bb[prevIdx];
    const bbLongMaxRsi = Math.min(90, rsiSellThreshold + 5);
    const bbShortMinRsi = Math.max(10, rsiBuyThreshold - 5);
    if (closes[prevIdx] <= prevBb.upper && currClose > currBb.upper && rsiCurr < bbLongMaxRsi) {
      rawSignal = 'LONG';
      signalName = `Ruptura Banda Bollinger Superior (${currClose} > ${currBb.upper.toFixed(2)}, RSI=${rsiCurr} < ${bbLongMaxRsi})`;
    } else if (closes[prevIdx] >= prevBb.lower && currClose < currBb.lower && rsiCurr > bbShortMinRsi) {
      rawSignal = 'SHORT';
      signalName = `Ruptura Banda Bollinger Inferior (${currClose} < ${currBb.lower.toFixed(2)}, RSI=${rsiCurr} > ${bbShortMinRsi})`;
    }
  } else if (config.activeStrategyId === 'mean_reversion') {
    const bb = calculateBollingerBands(closes, 20, 2);
    const currBb = bb[idx];
    if (currClose < currBb.lower && rsiCurr < rsiBuyThreshold) {
      rawSignal = 'LONG';
      signalName = `Reversión a la media alcista: RSI=${rsiCurr} < ${rsiBuyThreshold} sobrevendido bajo BB inferior`;
    } else if (currClose > currBb.upper && rsiCurr > rsiSellThreshold) {
      rawSignal = 'SHORT';
      signalName = `Reversión a la media bajista: RSI=${rsiCurr} > ${rsiSellThreshold} sobrecomprado sobre BB superior`;
    }
  }

  // Check if opposite signal forces exit of existing open position
  if (openPositionForPair) {
    if (
      (openPositionForPair.side === 'long' && rawSignal === 'SHORT') ||
      (openPositionForPair.side === 'short' && rawSignal === 'LONG')
    ) {
      return {
        action: 'CLOSE_OPPOSITE',
        reason: `Cierre forzado por señal contraria (${signalName})`,
        indicators: {
          emaFastCurr,
          emaFastPrev,
          emaSlowCurr,
          emaSlowPrev,
          rsiCurr,
          atrCurr,
          atrPercentile,
          htfTrend,
          fundingRate,
        },
        filters: {
          closedCandleOk: true,
          cooldownOk: true,
          htfFilterOk: true,
          fundingFilterOk: true,
          atrFilterOk: true,
        },
      };
    }
  }

  if (rawSignal === 'NONE') {
    return {
      action: 'HOLD',
      reason: `Vela cerrada evaluada: sin cruce válido (EMA${config.emaFast}=${emaFastCurr}, EMA${config.emaSlow}=${emaSlowCurr}, RSI=${rsiCurr})`,
      indicators: {
        emaFastCurr,
        emaFastPrev,
        emaSlowCurr,
        emaSlowPrev,
        rsiCurr,
        atrCurr,
        atrPercentile,
        htfTrend,
        fundingRate,
      },
      filters: {
        closedCandleOk: true,
        cooldownOk: true,
        htfFilterOk: true,
        fundingFilterOk: true,
        atrFilterOk: true,
      },
    };
  }

  // Check if already holding same-side position
  if (
    (rawSignal === 'LONG' && openPositionForPair?.side === 'long') ||
    (rawSignal === 'SHORT' && openPositionForPair?.side === 'short')
  ) {
    return {
      action: 'HOLD',
      reason: `Señal ${rawSignal} ignorada: ya existe posición ${openPositionForPair.side.toUpperCase()} abierta en ${input.instId}`,
      indicators: {
        emaFastCurr,
        emaFastPrev,
        emaSlowCurr,
        emaSlowPrev,
        rsiCurr,
        atrCurr,
        atrPercentile,
        htfTrend,
        fundingRate,
      },
      filters: {
        closedCandleOk: true,
        cooldownOk: true,
        htfFilterOk: true,
        fundingFilterOk: true,
        atrFilterOk: true,
      },
    };
  }

  // Mandatory Filter 1: minTimeBetweenTradesMs
  const cooldownOk = currentTimeMs - lastTradeTimestampMs >= config.minTimeBetweenTradesMs;
  if (!cooldownOk) {
    const remainingSec = Math.ceil(
      (config.minTimeBetweenTradesMs - (currentTimeMs - lastTradeTimestampMs)) / 1000
    );
    return {
      action: 'HOLD',
      reason: `Señal ${rawSignal} filtrada por minTimeBetweenTradesMs (restan ${remainingSec}s)`,
      indicators: {
        emaFastCurr,
        emaFastPrev,
        emaSlowCurr,
        emaSlowPrev,
        rsiCurr,
        atrCurr,
        atrPercentile,
        htfTrend,
        fundingRate,
      },
      filters: {
        closedCandleOk: true,
        cooldownOk: false,
        htfFilterOk: true,
        fundingFilterOk: true,
        atrFilterOk: true,
      },
    };
  }

  // Mandatory Filter 2: Multi-Timeframe Confirmation
  const htfFilterOk =
    !config.enableMultiTimeframeFilter ||
    htfTrend === 'NEUTRAL' ||
    (rawSignal === 'LONG' && htfTrend === 'BULLISH') ||
    (rawSignal === 'SHORT' && htfTrend === 'BEARISH');

  if (!htfFilterOk) {
    return {
      action: 'HOLD',
      reason: `Señal ${rawSignal} rechazada por filtro Multi-Timeframe (${confirmationTf} está en tendencia ${htfTrend})`,
      indicators: {
        emaFastCurr,
        emaFastPrev,
        emaSlowCurr,
        emaSlowPrev,
        rsiCurr,
        atrCurr,
        atrPercentile,
        htfTrend,
        fundingRate,
      },
      filters: {
        closedCandleOk: true,
        cooldownOk: true,
        htfFilterOk: false,
        fundingFilterOk: true,
        atrFilterOk: true,
      },
    };
  }

  // Mandatory Filter 3: Perpetuals Funding Rate Filter
  let fundingFilterOk = true;
  if (config.enableFundingRateFilter && input.instId.endsWith('-SWAP')) {
    if (rawSignal === 'LONG' && fundingRate > config.maxAdverseFundingRate) {
      fundingFilterOk = false;
    } else if (rawSignal === 'SHORT' && fundingRate < -config.maxAdverseFundingRate) {
      fundingFilterOk = false;
    }
  }
  if (!fundingFilterOk) {
    return {
      action: 'HOLD',
      reason: `Señal ${rawSignal} rechazada por Funding Rate adverso (${(fundingRate * 100).toFixed(4)}% supera umbral ${(config.maxAdverseFundingRate * 100).toFixed(4)}%)`,
      indicators: {
        emaFastCurr,
        emaFastPrev,
        emaSlowCurr,
        emaSlowPrev,
        rsiCurr,
        atrCurr,
        atrPercentile,
        htfTrend,
        fundingRate,
      },
      filters: {
        closedCandleOk: true,
        cooldownOk: true,
        htfFilterOk: true,
        fundingFilterOk: false,
        atrFilterOk: true,
      },
    };
  }

  // Mandatory Filter 4: ATR(14) Volatility Filter (Percentile 20 to 80)
  const atrFilterOk =
    !config.enableAtrFilter ||
    (atrPercentile >= config.atrMinPercentile && atrPercentile <= config.atrMaxPercentile);

  if (!atrFilterOk) {
    return {
      action: 'HOLD',
      reason: `Señal ${rawSignal} rechazada por filtro de volatilidad ATR(14): percentil ${atrPercentile}% fuera de rango [${config.atrMinPercentile}%, ${config.atrMaxPercentile}%]`,
      indicators: {
        emaFastCurr,
        emaFastPrev,
        emaSlowCurr,
        emaSlowPrev,
        rsiCurr,
        atrCurr,
        atrPercentile,
        htfTrend,
        fundingRate,
      },
      filters: {
        closedCandleOk: true,
        cooldownOk: true,
        htfFilterOk: true,
        fundingFilterOk: true,
        atrFilterOk: false,
        volumeFilterOk: true,
      },
    };
  }

  // Mandatory Filter 5: 24h Minimum Volume (USDT)
  const volumeFilterOk =
    volume24hUsdt === undefined ||
    volume24hUsdt <= 0 ||
    minVolumeUsdt <= 0 ||
    volume24hUsdt >= minVolumeUsdt;

  if (!volumeFilterOk) {
    return {
      action: 'HOLD',
      reason: `Señal ${rawSignal} rechazada por Volumen 24h insuficiente ($${((volume24hUsdt || 0) / 1_000_000).toFixed(1)}M < mínimo $${(minVolumeUsdt / 1_000_000).toFixed(1)}M USDT)`,
      indicators: {
        emaFastCurr,
        emaFastPrev,
        emaSlowCurr,
        emaSlowPrev,
        rsiCurr,
        atrCurr,
        atrPercentile,
        htfTrend,
        fundingRate,
      },
      filters: {
        closedCandleOk: true,
        cooldownOk: true,
        htfFilterOk: true,
        fundingFilterOk: true,
        atrFilterOk: true,
        volumeFilterOk: false,
      },
    };
  }

  // Inverse ATR Position Sizing Adjustment (optional configurable setting)
  let atrMultiplier = 1.0;
  if (config.inverseAtrSizing && atrPercentile > 50) {
    // Smoothly scales down position size from 1.0x at P50 to 0.70x at P80
    atrMultiplier = Math.max(0.65, 1 - ((atrPercentile - 50) / 100));
  }

  const side: 'long' | 'short' = rawSignal === 'LONG' ? 'long' : 'short';
  const entryPx = currClose;
  const slOffset = entryPx * (config.stopLossPercent / 100);
  const tpOffset = entryPx * (config.takeProfitPercent / 100);

  const stopLossPx = roundPriceToTick(
    side === 'long' ? entryPx - slOffset : entryPx + slOffset,
    instrument.tickSz
  );
  const takeProfitPx = roundPriceToTick(
    side === 'long' ? entryPx + tpOffset : entryPx - tpOffset,
    instrument.tickSz
  );

  const { sz, riskUsdt } = calculateDeterministicPositionSize({
    balanceUsdt,
    riskPercent: config.riskPercent,
    entryPrice: entryPx,
    stopLossPercent: config.stopLossPercent,
    lotSz: instrument.lotSz,
    minSz: instrument.minSz,
    ctVal: instrument.ctVal,
    atrMultiplier,
  });

  return {
    action: side === 'long' ? 'OPEN_LONG' : 'OPEN_SHORT',
    reason: signalName,
    side,
    entryPx,
    stopLossPx,
    takeProfitPx,
    sz,
    riskUsdt,
    indicators: {
      emaFastCurr,
      emaFastPrev,
      emaSlowCurr,
      emaSlowPrev,
      rsiCurr,
      atrCurr,
      atrPercentile,
      htfTrend,
      fundingRate,
    },
    filters: {
      closedCandleOk: true,
      cooldownOk: true,
      htfFilterOk: true,
      fundingFilterOk: true,
      atrFilterOk: true,
      volumeFilterOk: true,
    },
  };
}
