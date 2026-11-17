import { Candle } from '../types/index.ts';

/**
 * Exponential Moving Average (EMA)
 */
export function calculateEMA(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const ema: number[] = new Array(values.length).fill(0);

  let sum = 0;
  const initLen = Math.min(period, values.length);
  for (let i = 0; i < initLen; i++) {
    sum += values[i];
    ema[i] = sum / (i + 1);
  }

  for (let i = initLen; i < values.length; i++) {
    ema[i] = values[i] * k + ema[i - 1] * (1 - k);
  }
  return ema;
}

/**
 * Wilder's Relative Strength Index (RSI)
 */
export function calculateRSI(values: number[], period = 14): number[] {
  if (values.length === 0) return [];
  const rsi: number[] = new Array(values.length).fill(50);
  if (values.length <= period) return rsi;

  let avgGain = 0;
  let avgLoss = 0;

  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss += Math.abs(diff);
  }

  avgGain /= period;
  avgLoss /= period;

  rsi[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    if (avgLoss === 0) {
      rsi[i] = 100;
    } else {
      const rs = avgGain / avgLoss;
      rsi[i] = 100 - 100 / (1 + rs);
    }
  }
  return rsi;
}

/**
 * Average True Range (ATR)
 */
export function calculateATR(candles: Candle[], period = 14): number[] {
  if (candles.length === 0) return [];
  const tr: number[] = new Array(candles.length).fill(0);
  const atr: number[] = new Array(candles.length).fill(0);

  tr[0] = candles[0].h - candles[0].l;
  atr[0] = tr[0];

  for (let i = 1; i < candles.length; i++) {
    const highLow = candles[i].h - candles[i].l;
    const highPrevClose = Math.abs(candles[i].h - candles[i - 1].c);
    const lowPrevClose = Math.abs(candles[i].l - candles[i - 1].c);
    tr[i] = Math.max(highLow, highPrevClose, lowPrevClose);
  }

  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    if (i < period) {
      sum += tr[i];
      atr[i] = sum / (i + 1);
    } else {
      atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
    }
  }
  return atr;
}

/**
 * Bollinger Bands & Bandwidth
 */
export function calculateBollingerBands(
  values: number[],
  period = 20,
  stdDevMultiplier = 2
): Array<{ upper: number; middle: number; lower: number; bandwidth: number }> {
  const out: Array<{ upper: number; middle: number; lower: number; bandwidth: number }> = [];

  for (let i = 0; i < values.length; i++) {
    const start = Math.max(0, i - period + 1);
    const slice = values.slice(start, i + 1);
    const mean = slice.reduce((acc, v) => acc + v, 0) / slice.length;
    const variance = slice.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / slice.length;
    const stdDev = Math.sqrt(variance);

    const upper = mean + stdDevMultiplier * stdDev;
    const lower = mean - stdDevMultiplier * stdDev;
    const bandwidth = mean > 0 ? ((upper - lower) / mean) * 100 : 0;

    out.push({ upper, middle: mean, lower, bandwidth });
  }
  return out;
}

/**
 * Average Directional Index (ADX) for Regime Detection
 */
export function calculateADX(candles: Candle[], period = 14): number[] {
  if (candles.length < period + 2) {
    return new Array(candles.length).fill(20);
  }
  const plusDM: number[] = [0];
  const minusDM: number[] = [0];
  const tr: number[] = [candles[0].h - candles[0].l];

  for (let i = 1; i < candles.length; i++) {
    const upMove = candles[i].h - candles[i - 1].h;
    const downMove = candles[i - 1].l - candles[i].l;

    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);

    const hl = candles[i].h - candles[i].l;
    const hpc = Math.abs(candles[i].h - candles[i - 1].c);
    const lpc = Math.abs(candles[i].l - candles[i - 1].c);
    tr.push(Math.max(hl, hpc, lpc));
  }

  const smoothTR = calculateEMA(tr, period);
  const smoothPlusDM = calculateEMA(plusDM, period);
  const smoothMinusDM = calculateEMA(minusDM, period);

  const dx: number[] = [];
  for (let i = 0; i < candles.length; i++) {
    const atrVal = smoothTR[i] || 1;
    const pDI = (smoothPlusDM[i] / atrVal) * 100;
    const mDI = (smoothMinusDM[i] / atrVal) * 100;
    const denom = pDI + mDI;
    dx.push(denom === 0 ? 0 : (Math.abs(pDI - mDI) / denom) * 100);
  }

  return calculateEMA(dx, period);
}

/**
 * Percentile rank (0 to 100) of `target` within `values`
 */
export function calculatePercentileRank(values: number[], target: number): number {
  if (values.length === 0) return 50;
  const countBelowOrEqual = values.filter((v) => v <= target).length;
  return (countBelowOrEqual / values.length) * 100;
}

/**
 * Pearson correlation coefficient (-1.0 to +1.0) on log returns of two price series
 * over the last N candles (default 100).
 */
export function calculatePearsonCorrelation(pricesA: number[], pricesB: number[], lookback = 100): number {
  const len = Math.min(pricesA.length, pricesB.length, lookback + 1);
  if (len < 10) return 0;

  const sliceA = pricesA.slice(-len);
  const sliceB = pricesB.slice(-len);

  const retA: number[] = [];
  const retB: number[] = [];
  for (let i = 1; i < len; i++) {
    retA.push(sliceA[i - 1] !== 0 ? (sliceA[i] - sliceA[i - 1]) / sliceA[i - 1] : 0);
    retB.push(sliceB[i - 1] !== 0 ? (sliceB[i] - sliceB[i - 1]) / sliceB[i - 1] : 0);
  }

  const n = retA.length;
  const meanA = retA.reduce((s, v) => s + v, 0) / n;
  const meanB = retB.reduce((s, v) => s + v, 0) / n;

  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = retA[i] - meanA;
    const db = retB[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }

  const denom = Math.sqrt(denA * denB);
  if (denom === 0) return 0;
  return Number(Math.max(-1, Math.min(1, num / denom)).toFixed(4));
}

/**
 * Rounds a price strictly to the instrument's tickSz (e.g. 0.1 for BTC-USDT-SWAP)
 * so OKX never rejects attachAlgoOrds tpTriggerPx / slTriggerPx.
 */
export function roundPriceToTick(price: number, tickSz: number): number {
  const safeTick = tickSz > 0 ? tickSz : 0.01;
  const decimals = Math.max(0, Math.round(-Math.log10(safeTick)));
  const rounded = Math.round(price / safeTick) * safeTick;
  return Number(rounded.toFixed(decimals));
}

/**
 * Deterministic position sizing formula required by specification:
 * Riesgo USDT = balance * (riskPercent / 100)
 * Tamaño (base) = riesgoUSDT / (precioEntrada * stopLossPercent / 100)
 * Rounded to instrument lotSz and respecting minSz.
 */
export function calculateDeterministicPositionSize(params: {
  balanceUsdt: number;
  riskPercent: number;
  entryPrice: number;
  stopLossPercent: number;
  lotSz: number;
  minSz: number;
  ctVal?: number;
  atrMultiplier?: number;
}): { sz: number; riskUsdt: number } {
  const {
    balanceUsdt,
    riskPercent,
    entryPrice,
    stopLossPercent,
    lotSz,
    minSz,
    ctVal = 1,
    atrMultiplier = 1,
  } = params;

  const safeMin = minSz > 0 ? minSz : 0.01;
  const safeLot = lotSz > 0 ? lotSz : 0.01;

  if (balanceUsdt <= 0 || entryPrice <= 0 || stopLossPercent <= 0) {
    return { sz: safeMin, riskUsdt: 0 };
  }

  const riskUsdt = balanceUsdt * (riskPercent / 100) * atrMultiplier;
  const stopDistancePerUnit = entryPrice * (stopLossPercent / 100);
  const rawBaseSize = riskUsdt / stopDistancePerUnit;
  // Convert base units to OKX contract units if ctVal > 0
  const rawContracts = ctVal > 0 ? rawBaseSize / ctVal : rawBaseSize;

  const decimals = Math.max(0, Math.round(-Math.log10(safeLot)));
  const stepped = Math.floor(rawContracts / safeLot) * safeLot;
  const finalSz = Math.max(safeMin, Number(stepped.toFixed(decimals)));

  return {
    sz: finalSz,
    riskUsdt: Number(riskUsdt.toFixed(2)),
  };
}
