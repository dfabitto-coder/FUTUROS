import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.ts';
import { upstash } from '../services/upstashClient.ts';
import { botEngine } from '../bot/botEngine.ts';
import { positionManager } from '../bot/positionManager.ts';
import {
  getCandlesCountFor30Days,
  loadOrDownloadHistoricalCandles,
  runBacktestSimulation,
} from '../backtest/backtester.ts';
import { runGridSearchOptimization } from '../backtest/optimizer.ts';
import { runWalkForwardValidation } from '../backtest/walkForward.ts';
import { metaController } from '../strategy/metaController.ts';
import { RISK_PROFILES } from '../config/strategy.config.ts';
import { RiskProfile, StrategyConfig } from '../types/index.ts';

export const proposalsRouter = Router();

proposalsRouter.use(requireAuth);

proposalsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const proposals = await upstash.getProposals(req.user!.userId);
  res.json({ proposals });
});

proposalsRouter.post('/backtest', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { instId, timeframe, candlesCount, riskProfile, customParams } = req.body as {
      instId?: string;
      timeframe?: string;
      candlesCount?: number;
      riskProfile?: RiskProfile;
      customParams?: Partial<StrategyConfig>;
    };
    const baseConfig = botEngine.getConfig();
    const profileConfig = riskProfile && RISK_PROFILES[riskProfile] ? RISK_PROFILES[riskProfile].config : {};
    const mergedConfig: StrategyConfig = {
      ...baseConfig,
      ...profileConfig,
      ...(customParams || {}),
    };
    const targetTf = timeframe || mergedConfig.executionTimeframe;
    const targetCount =
      candlesCount && candlesCount > 300 ? candlesCount : getCandlesCountFor30Days(targetTf);

    const result = await runBacktestSimulation({
      instId: instId || 'BTC-USDT-SWAP',
      timeframe: targetTf,
      config: mergedConfig,
      candlesCount: targetCount,
    });

    const profileLabel =
      riskProfile && RISK_PROFILES[riskProfile]
        ? RISK_PROFILES[riskProfile].label
        : RISK_PROFILES[mergedConfig.riskProfile || 'normal']?.label || 'Normal';

    await botEngine.log(
      'INFO',
      'Backtester',
      `Backtest [${profileLabel}] completado en ${result.instId} (${result.timeframe}, ${result.candlesCount} velas): PF=${result.metrics.profitFactor}, Retorno=${result.metrics.netPnlPercent}%, Winrate=${result.metrics.winratePercent}% (${result.metrics.totalTrades} trades, Comisiones=${result.metrics.totalFeesUsdt ?? 0} USDT, Slippage=${result.metrics.totalSlippageUsdt ?? 0} USDT)`
    );

    res.json({ ok: true, result, riskProfile: mergedConfig.riskProfile || 'normal' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

proposalsRouter.post('/compare-profiles', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { instId, timeframe, candlesCount } = req.body as {
      instId?: string;
      timeframe?: string;
      candlesCount?: number;
    };
    const baseConfig = botEngine.getConfig();
    const targetInstId = instId || 'BTC-USDT-SWAP';
    const targetTf = timeframe || baseConfig.executionTimeframe;
    const count =
      candlesCount && candlesCount > 300 ? candlesCount : getCandlesCountFor30Days(targetTf);

    const { candles } = await loadOrDownloadHistoricalCandles(targetInstId, targetTf, count);

    const profiles: RiskProfile[] = ['conservador', 'normal', 'arriesgado'];
    const comparisons = [];

    for (const prof of profiles) {
      const profileDef = RISK_PROFILES[prof];
      const mergedConfig: StrategyConfig = {
        ...baseConfig,
        ...profileDef.config,
      };
      const bt = await runBacktestSimulation({
        instId: targetInstId,
        timeframe: targetTf,
        config: mergedConfig,
        candlesCount: candles.length,
        candlesOverride: candles,
      });
      comparisons.push({
        profile: prof,
        label: profileDef.label,
        params: {
          riskPercent: profileDef.config.riskPercent!,
          maxTotalOpenPositions: profileDef.config.maxTotalOpenPositions!,
          stopLossPercent: profileDef.config.stopLossPercent!,
          takeProfitPercent: profileDef.config.takeProfitPercent!,
        },
        metrics: bt.metrics,
      });
    }

    const best = [...comparisons].sort(
      (a, b) => b.metrics.netPnlPercent - a.metrics.netPnlPercent
    )[0];

    await botEngine.log(
      'INFO',
      'Backtester',
      `Comparativa de Perfiles completada en ${targetInstId} (${targetTf}, ${candles.length} velas): Mejor perfil histórico = ${best.label} (${best.metrics.netPnlPercent >= 0 ? '+' : ''}${best.metrics.netPnlPercent}%)`
    );

    res.json({
      ok: true,
      instId: targetInstId,
      timeframe: targetTf,
      candlesCount: candles.length,
      bestProfile: best.profile,
      comparisons,
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

proposalsRouter.post('/optimize', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { instId, minTradesRequired } = req.body as {
      instId?: string;
      minTradesRequired?: number;
    };
    const report = await runGridSearchOptimization({
      userId: req.user!.userId,
      instId: instId || 'BTC-USDT-SWAP',
      baseConfig: botEngine.getConfig(),
      ranges: { minTradesRequired: minTradesRequired ?? 20 },
    });

    await botEngine.log(
      'INFO',
      'Optimizer',
      `Grid Search completado en ${instId || 'BTC-USDT-SWAP'}: ${
        report.totalCombinationsTested
      } combinaciones probadas (${report.qualifiedCount} calificadas >= ${
        minTradesRequired ?? 20
      } trades). Propuesta pendiente generada en Upstash.`
    );

    res.json({ ok: true, report });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

proposalsRouter.post('/walk-forward', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { instId, inSampleRatio } = req.body as {
      instId?: string;
      inSampleRatio?: number;
    };
    const report = await runWalkForwardValidation({
      userId: req.user!.userId,
      instId: instId || 'BTC-USDT-SWAP',
      baseConfig: botEngine.getConfig(),
      inSampleRatio: inSampleRatio || 0.7,
    });

    await botEngine.log(
      'INFO',
      'WalkForward',
      `Walk-Forward en ${report.instId}: Eficiencia OOS/IS=${report.efficiencyRatioPercent}% -> Veredicto: ${report.verdict}`
    );

    res.json({ ok: true, report });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

proposalsRouter.post('/meta-evaluate', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { instId } = req.body as { instId?: string };
    const report = await metaController.evaluateAndGenerateRecommendation(
      req.user!.userId,
      instId || 'BTC-USDT-SWAP',
      botEngine.getConfig()
    );

    await botEngine.log(
      'INFO',
      'MetaController',
      `Meta-Controlador evaluó régimen ${report.regime} en ${
        instId || 'BTC-USDT-SWAP'
      }. Propuesta de estrategia guardada en Upstash.`
    );

    res.json({ ok: true, report });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

proposalsRouter.post('/:id/approve', async (req: AuthenticatedRequest, res: Response) => {
  const proposalId = req.params.id;
  // CRITICAL RULE: Never switch strategy or parameters automatically in the middle of an open position
  if (positionManager.getOpenPositions().length > 0) {
    res.status(400).json({
      error:
        'No se puede aplicar una propuesta de estrategia o parámetros mientras existan posiciones abiertas.',
    });
    return;
  }

  const updated = await upstash.updateProposalStatus(req.user!.userId, proposalId, 'approved');
  if (!updated) {
    res.status(404).json({ error: 'Propuesta no encontrada.' });
    return;
  }

  if (updated.proposedParams) {
    await botEngine.updateStrategyConfig(
      req.user!.userId,
      req.user!.email,
      updated.proposedParams,
      `Propuesta aprobada (${updated.id})`
    );
  }

  await botEngine.recordAudit(
    req.user!.userId,
    req.user!.email,
    'PROPOSAL_APPROVE',
    `Aprobada propuesta ${updated.id} (${updated.type}) para ${updated.instId}`
  );

  res.json({
    ok: true,
    proposal: updated,
    config: botEngine.getConfig(),
    message: `Propuesta ${updated.id} aprobada y parámetros aplicados.`,
  });
});

proposalsRouter.post('/:id/reject', async (req: AuthenticatedRequest, res: Response) => {
  const proposalId = req.params.id;
  const updated = await upstash.updateProposalStatus(req.user!.userId, proposalId, 'rejected');
  if (!updated) {
    res.status(404).json({ error: 'Propuesta no encontrada.' });
    return;
  }

  await botEngine.recordAudit(
    req.user!.userId,
    req.user!.email,
    'PROPOSAL_REJECT',
    `Rechazada propuesta ${updated.id} (${updated.type}) para ${updated.instId}`
  );

  res.json({
    ok: true,
    proposal: updated,
    message: `Propuesta ${updated.id} rechazada.`,
  });
});
