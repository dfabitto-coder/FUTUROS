import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.ts';
import { upstash } from '../services/upstashClient.ts';
import { botEngine } from '../bot/botEngine.ts';
import { positionManager } from '../bot/positionManager.ts';
import { runBacktestSimulation } from '../backtest/backtester.ts';
import { runGridSearchOptimization } from '../backtest/optimizer.ts';
import { runWalkForwardValidation } from '../backtest/walkForward.ts';
import { metaController } from '../strategy/metaController.ts';
import { StrategyConfig } from '../types/index.ts';

export const proposalsRouter = Router();

proposalsRouter.use(requireAuth);

proposalsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const proposals = await upstash.getProposals(req.user!.userId);
  res.json({ proposals });
});

proposalsRouter.post('/backtest', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { instId, timeframe, candlesCount, customParams } = req.body as {
      instId?: string;
      timeframe?: string;
      candlesCount?: number;
      customParams?: Partial<StrategyConfig>;
    };
    const baseConfig = botEngine.getConfig();
    const mergedConfig: StrategyConfig = {
      ...baseConfig,
      ...(customParams || {}),
    };

    const result = await runBacktestSimulation({
      instId: instId || 'BTC-USDT-SWAP',
      timeframe: timeframe || mergedConfig.executionTimeframe,
      config: mergedConfig,
      candlesCount: candlesCount || 300,
    });

    await botEngine.log(
      'INFO',
      'Backtester',
      `Backtest completado en ${result.instId} (${result.timeframe}): PF=${result.metrics.profitFactor}, Retorno=${result.metrics.netPnlPercent}%, Winrate=${result.metrics.winratePercent}% (${result.metrics.totalTrades} trades)`
    );

    res.json({ ok: true, result });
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
