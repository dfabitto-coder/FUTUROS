import { Candle, MarketRegime } from '../types/index.ts';
import { calculateADX, calculateBollingerBands, calculateEMA } from './indicators.ts';

export interface RegimeAnalysis {
  regime: MarketRegime;
  adx: number;
  bollingerBandwidth: number;
  emaSlopePercent: number;
  description: string;
}

/**
 * Deterministic Market Regime Detector using ADX(14), EMA(20/50) alignment,
 * and Bollinger Band width.
 */
export function detectMarketRegime(candles: Candle[]): RegimeAnalysis {
  if (candles.length < 30) {
    return {
      regime: 'RANGING',
      adx: 18,
      bollingerBandwidth: 1.5,
      emaSlopePercent: 0,
      description: 'Rango lateral (muestra de velas reducida)',
    };
  }

  const closes = candles.map((c) => c.c);
  const adxArr = calculateADX(candles, 14);
  const bbArr = calculateBollingerBands(closes, 20, 2);
  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);

  const lastIdx = closes.length - 1;
  const currentAdx = Number((adxArr[lastIdx] || 20).toFixed(2));
  const currentBandwidth = Number((bbArr[lastIdx]?.bandwidth || 1.5).toFixed(2));

  // Compute average bandwidth over last 50 candles to detect volatility expansion
  const recentBandwidths = bbArr.slice(-50).map((b) => b.bandwidth);
  const avgBandwidth =
    recentBandwidths.reduce((acc, v) => acc + v, 0) / Math.max(1, recentBandwidths.length);

  const lookbackIdx = Math.max(0, lastIdx - 10);
  const emaSlopePercent =
    ema20[lookbackIdx] > 0
      ? Number((((ema20[lastIdx] - ema20[lookbackIdx]) / ema20[lookbackIdx]) * 100).toFixed(3))
      : 0;

  if (currentBandwidth > avgBandwidth * 1.45 && currentBandwidth > 2.4) {
    return {
      regime: 'HIGH_VOLATILITY',
      adx: currentAdx,
      bollingerBandwidth: currentBandwidth,
      emaSlopePercent,
      description: `Alta Volatilidad detectada (Ancho BB ${currentBandwidth}% > 1.45x media, ADX=${currentAdx})`,
    };
  }

  if (currentAdx >= 23) {
    if (ema20[lastIdx] >= ema50[lastIdx]) {
      return {
        regime: 'TRENDING_UP',
        adx: currentAdx,
        bollingerBandwidth: currentBandwidth,
        emaSlopePercent,
        description: `Tendencia Alcista confirmada (ADX=${currentAdx} >= 23, EMA20 > EMA50, pendiente +${emaSlopePercent}%)`,
      };
    } else {
      return {
        regime: 'TRENDING_DOWN',
        adx: currentAdx,
        bollingerBandwidth: currentBandwidth,
        emaSlopePercent,
        description: `Tendencia Bajista confirmada (ADX=${currentAdx} >= 23, EMA20 < EMA50, pendiente ${emaSlopePercent}%)`,
      };
    }
  }

  return {
    regime: 'RANGING',
    adx: currentAdx,
    bollingerBandwidth: currentBandwidth,
    emaSlopePercent,
    description: `Mercado en Rango / Consolidación (ADX=${currentAdx} < 23, Ancho BB=${currentBandwidth}%)`,
  };
}
