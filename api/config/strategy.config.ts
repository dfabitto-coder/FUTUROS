import { InstrumentInfo, RiskProfile, Sector, StrategyConfig, SupportedTimeframe } from '../types/index.js';

export const SUPPORTED_TIMEFRAMES: SupportedTimeframe[] = ['1m', '5m', '15m', '1H', '4H', '1D'];

export const MTF_MATRIX_CONFIG = {
  executionTimeframe: '15m' as const,
  trendTimeframe: '4H' as const,
  candleRefreshMs: {
    '1m': 30_000,
    '5m': 30_000,
    '15m': 2 * 60_000,    // 2 minutes
    '1H': 15 * 60_000,    // 15 minutes
    '4H': 60 * 60_000,    // 1 hour
    '1D': 60 * 60_000,    // 1 hour
  } as Record<SupportedTimeframe, number>,
};

export const RISK_PROFILES: Record<
  RiskProfile,
  {
    id: RiskProfile;
    label: string;
    config: Partial<StrategyConfig>;
  }
> = {
  muy_conservador: {
    id: 'muy_conservador',
    label: 'Muy Conservador',
    config: {
      riskProfile: 'muy_conservador',
      riskPercent: 0.25,
      maxTotalOpenPositions: 1,
      stopLossPercent: 0.8,
      takeProfitPercent: 1.5,
      trailingStopPercent: 0.4,
      breakEvenTriggerPercent: 0.5,
      maxDailyLossPercentDemo: 1.0,
      maxDailyLossPercentLive: 0.75,
      maxOpenPositionsPerSector: 1,
      maxConsecutiveLosses: 2,
    },
  },
  conservador: {
    id: 'conservador',
    label: 'Conservador',
    config: {
      riskProfile: 'conservador',
      riskPercent: 0.5,
      maxTotalOpenPositions: 2,
      stopLossPercent: 1.0,
      takeProfitPercent: 2.0,
      trailingStopPercent: 0.5,
      breakEvenTriggerPercent: 0.6,
      maxDailyLossPercentDemo: 1.5,
      maxDailyLossPercentLive: 1.0,
      maxOpenPositionsPerSector: 1,
      maxConsecutiveLosses: 2,
    },
  },
  normal: {
    id: 'normal',
    label: 'Normal',
    config: {
      riskProfile: 'normal',
      riskPercent: 1.0,
      maxTotalOpenPositions: 4,
      stopLossPercent: 2.0,
      takeProfitPercent: 4.0,
      trailingStopPercent: 1.0,
      breakEvenTriggerPercent: 1.2,
      maxDailyLossPercentDemo: 3.0,
      maxDailyLossPercentLive: 1.5,
      maxOpenPositionsPerSector: 2,
      maxConsecutiveLosses: 3,
    },
  },
  arriesgado: {
    id: 'arriesgado',
    label: 'Arriesgado',
    config: {
      riskProfile: 'arriesgado',
      riskPercent: 2.0,
      maxTotalOpenPositions: 6,
      stopLossPercent: 3.0,
      takeProfitPercent: 6.0,
      trailingStopPercent: 1.5,
      breakEvenTriggerPercent: 1.8,
      maxDailyLossPercentDemo: 6.0,
      maxDailyLossPercentLive: 3.0,
      maxOpenPositionsPerSector: 3,
      maxConsecutiveLosses: 4,
    },
  },
  muy_arriesgado: {
    id: 'muy_arriesgado',
    label: 'Muy Arriesgado',
    config: {
      riskProfile: 'muy_arriesgado',
      riskPercent: 3.0,
      maxTotalOpenPositions: 8,
      stopLossPercent: 4.0,
      takeProfitPercent: 8.0,
      trailingStopPercent: 2.0,
      breakEvenTriggerPercent: 2.4,
      maxDailyLossPercentDemo: 8.0,
      maxDailyLossPercentLive: 4.0,
      maxOpenPositionsPerSector: 4,
      maxConsecutiveLosses: 5,
    },
  },
};

export const DEFAULT_STRATEGY_CONFIG: StrategyConfig = {
  riskProfile: 'normal',
  tdMode: 'cross',
  activeStrategyId: 'ema_rsi',
  emaFast: 20,
  emaSlow: 50,
  rsiPeriod: 14,
  rsiLongMax: 70,
  rsiShortMin: 30,
  executionTimeframe: '5m',
  confirmationTimeframe: '1H',
  trendTimeframe: MTF_MATRIX_CONFIG.trendTimeframe,
  rsiBuyThreshold: 30,
  rsiSellThreshold: 70,
  minVolumeUsdt: 50_000_000,
  minEmaDistancePercent: 0.5,
  autoAdjustRiskProfile: false,
  strategySwitchMode: 'propose',
  selfAdaptationMode: 'demo_only',
  enableMultiTimeframeFilter: true,
  enableFundingRateFilter: true,
  maxAdverseFundingRate: 0.0005, // 0.05% per 8h funding interval
  enableAtrFilter: true,
  atrPeriod: 14,
  atrLookback: 100,
  atrMinPercentile: 20,
  atrMaxPercentile: 80,
  inverseAtrSizing: true,
  riskPercent: 1.0,
  stopLossPercent: 2.0,
  takeProfitPercent: 4.0,
  trailingStopEnabled: true,
  trailingStopPercent: 1.0,
  breakEvenEnabled: true,
  breakEvenTriggerPercent: 1.2,
  minTimeBetweenTradesMs: 5 * 60 * 1000, // 5 minutes
  // Risk & Kill Switch limits
  maxDailyLossPercentDemo: 3.0,
  maxDailyLossPercentLive: 1.5,
  maxOrdersPerHour: 12,
  maxTotalOpenPositions: 4,
  maxOpenPositionsPerSector: 2,
  correlationRiskLimit: 0.80,
  maxConsecutiveLosses: 3,
  cooldownHours: 4,
  requireManualResumeAfterCooldown: false,
  autonomousMode: true,
};

export const DEFAULT_WATCHLIST: string[] = [
  'BTC-USDT-SWAP',
  'ETH-USDT-SWAP',
  'SOL-USDT-SWAP',
  'AVAX-USDT-SWAP',
  'LINK-USDT-SWAP',
  'UNI-USDT-SWAP',
];

export const SECTOR_MAP: Record<string, Sector> = {
  'BTC-USDT-SWAP': 'L1',
  'ETH-USDT-SWAP': 'L1',
  'SOL-USDT-SWAP': 'L1',
  'AVAX-USDT-SWAP': 'L1',
  'SUI-USDT-SWAP': 'L1',
  'XRP-USDT-SWAP': 'L1',
  'ADA-USDT-SWAP': 'L1',
  'NEAR-USDT-SWAP': 'L1',
  'APT-USDT-SWAP': 'L1',
  'TON-USDT-SWAP': 'L1',
  'LTC-USDT-SWAP': 'L1',
  'BCH-USDT-SWAP': 'L1',
  'BNB-USDT-SWAP': 'L1',
  'ARB-USDT-SWAP': 'L2',
  'OP-USDT-SWAP': 'L2',
  'POL-USDT-SWAP': 'L2',
  'MATIC-USDT-SWAP': 'L2',
  'IMX-USDT-SWAP': 'L2',
  'STX-USDT-SWAP': 'L2',
  'UNI-USDT-SWAP': 'DeFi',
  'AAVE-USDT-SWAP': 'DeFi',
  'INJ-USDT-SWAP': 'DeFi',
  'MKR-USDT-SWAP': 'DeFi',
  'CRV-USDT-SWAP': 'DeFi',
  'LDO-USDT-SWAP': 'DeFi',
  'LINK-USDT-SWAP': 'Infra',
  'DOT-USDT-SWAP': 'Infra',
  'TIA-USDT-SWAP': 'Infra',
  'FET-USDT-SWAP': 'Infra',
  'RENDER-USDT-SWAP': 'Infra',
  'TAO-USDT-SWAP': 'Infra',
  'DOGE-USDT-SWAP': 'Memes',
  'PEPE-USDT-SWAP': 'Memes',
  'WIF-USDT-SWAP': 'Memes',
  'BONK-USDT-SWAP': 'Memes',
  'SHIB-USDT-SWAP': 'Memes',
  'ORDI-USDT-SWAP': 'Memes',
};

/**
 * Accurate OKX v5 SWAP specifications (lotSz & minSz in contracts, ctVal in base asset)
 */
export const DEFAULT_INSTRUMENTS: Record<string, InstrumentInfo> = {
  'BTC-USDT-SWAP': {
    instId: 'BTC-USDT-SWAP',
    instType: 'SWAP',
    lotSz: 0.01,
    minSz: 0.01,
    tickSz: 0.1,
    ctVal: 0.01,
    sector: 'L1',
  },
  'ETH-USDT-SWAP': {
    instId: 'ETH-USDT-SWAP',
    instType: 'SWAP',
    lotSz: 0.01,
    minSz: 0.01,
    tickSz: 0.01,
    ctVal: 0.1,
    sector: 'L1',
  },
  'SOL-USDT-SWAP': {
    instId: 'SOL-USDT-SWAP',
    instType: 'SWAP',
    lotSz: 0.01,
    minSz: 0.01,
    tickSz: 0.01,
    ctVal: 1,
    sector: 'L1',
  },
  'AVAX-USDT-SWAP': {
    instId: 'AVAX-USDT-SWAP',
    instType: 'SWAP',
    lotSz: 0.1,
    minSz: 0.1,
    tickSz: 0.01,
    ctVal: 1,
    sector: 'L1',
  },
  'LINK-USDT-SWAP': {
    instId: 'LINK-USDT-SWAP',
    instType: 'SWAP',
    lotSz: 0.1,
    minSz: 0.1,
    tickSz: 0.001,
    ctVal: 1,
    sector: 'Infra',
  },
  'UNI-USDT-SWAP': {
    instId: 'UNI-USDT-SWAP',
    instType: 'SWAP',
    lotSz: 0.1,
    minSz: 0.1,
    tickSz: 0.001,
    ctVal: 1,
    sector: 'DeFi',
  },
  'DOGE-USDT-SWAP': {
    instId: 'DOGE-USDT-SWAP',
    instType: 'SWAP',
    lotSz: 0.1,
    minSz: 0.1,
    tickSz: 0.00001,
    ctVal: 1000,
    sector: 'Memes',
  },
};

const DYNAMIC_CONTRACT_VALUES = new Map<string, number>();

export function registerDynamicContractValue(instId: string, ctVal: number): void {
  if (instId && Number.isFinite(ctVal) && ctVal > 0) {
    DYNAMIC_CONTRACT_VALUES.set(instId, ctVal);
  }
}

export function getSectorForInstrument(instId: string): Sector {
  return SECTOR_MAP[instId] || 'L1';
}

export function getContractValue(instId: string): number {
  const dynamicVal = DYNAMIC_CONTRACT_VALUES.get(instId);
  if (dynamicVal && dynamicVal > 0) {
    return dynamicVal;
  }
  const ctVal = DEFAULT_INSTRUMENTS[instId]?.ctVal;
  return ctVal && ctVal > 0 ? ctVal : 1;
}
