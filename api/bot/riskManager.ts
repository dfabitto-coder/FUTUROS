import { Candle, Position, StrategyConfig } from '../types/index.js';
import { getSectorForInstrument } from '../config/strategy.config.js';
import { calculatePearsonCorrelation } from '../strategy/indicators.js';

/**
 * Multi-Pair RiskManager:
 * Validates:
 * 1. Global maxTotalOpenPositions
 * 2. Sector concentration limit (maxOpenPositionsPerSector across L1, DeFi, Memes, Infra, L2)
 * 3. Pearson correlation (last 100 candles) against all currently open positions (correlationRiskLimit)
 */
export class RiskManager {
  public computeCorrelationMatrix(
    candlesByInstId: Map<string, Candle[]>,
    instIds: string[]
  ): Record<string, Record<string, number>> {
    const matrix: Record<string, Record<string, number>> = {};
    for (const a of instIds) {
      matrix[a] = {};
      const closesA = (candlesByInstId.get(a) || []).map((c) => c.c);
      for (const b of instIds) {
        if (a === b) {
          matrix[a][b] = 1.0;
        } else {
          const closesB = (candlesByInstId.get(b) || []).map((c) => c.c);
          matrix[a][b] = calculatePearsonCorrelation(closesA, closesB, 100);
        }
      }
    }
    return matrix;
  }

  public validateMultiPairEntry(params: {
    candidateInstId: string;
    openPositions: Position[];
    config: StrategyConfig;
    candlesByInstId: Map<string, Candle[]>;
  }): { allowed: boolean; reason?: string; maxCorrelationFound?: number; correlatedWith?: string } {
    const { candidateInstId, openPositions, config, candlesByInstId } = params;

    // 1. Check maxTotalOpenPositions
    if (openPositions.length >= config.maxTotalOpenPositions) {
      return {
        allowed: false,
        reason: `Límite global de posiciones simultáneas alcanzado (${openPositions.length}/${config.maxTotalOpenPositions}).`,
      };
    }

    // 2. Check maxOpenPositionsPerSector
    const candidateSector = getSectorForInstrument(candidateInstId);
    const sameSectorPositions = openPositions.filter(
      (p) => (p.sector || getSectorForInstrument(p.instId)) === candidateSector
    );
    if (sameSectorPositions.length >= config.maxOpenPositionsPerSector) {
      return {
        allowed: false,
        reason: `Límite sectorial alcanzado para sector ${candidateSector} (${sameSectorPositions.length}/${config.maxOpenPositionsPerSector} posiciones).`,
      };
    }

    // 3. Check Pearson Correlation (last 100 candles) with each existing open position
    const candidateCloses = (candlesByInstId.get(candidateInstId) || []).map((c) => c.c);
    let maxCorr = 0;
    let maxCorrPair = '';

    for (const pos of openPositions) {
      if (pos.instId === candidateInstId) continue;
      const existingCloses = (candlesByInstId.get(pos.instId) || []).map((c) => c.c);
      const corr = calculatePearsonCorrelation(candidateCloses, existingCloses, 100);
      if (Math.abs(corr) > Math.abs(maxCorr)) {
        maxCorr = corr;
        maxCorrPair = pos.instId;
      }
      if (corr > config.correlationRiskLimit) {
        return {
          allowed: false,
          maxCorrelationFound: corr,
          correlatedWith: pos.instId,
          reason: `Operación en ${candidateInstId} rechazada: correlación de Pearson (${corr.toFixed(
            2
          )}) con posición abierta en ${pos.instId} supera correlationRiskLimit (${config.correlationRiskLimit.toFixed(
            2
          )}).`,
        };
      }
    }

    return {
      allowed: true,
      maxCorrelationFound: maxCorr,
      correlatedWith: maxCorrPair,
    };
  }
}

export const riskManager = new RiskManager();
