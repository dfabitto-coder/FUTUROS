import crypto from 'crypto';
import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.js';
import { LabJobRecord, upstash } from '../services/upstashClient.js';
import { botEngine } from '../bot/botEngine.js';
import { positionManager } from '../bot/positionManager.js';
import {
  getCandlesCountFor30Days,
  loadOrDownloadHistoricalCandles,
  runBacktestSimulation,
} from '../backtest/backtester.js';
import { runGridSearch, runGridSearchOptimization } from '../backtest/optimizer.js';
import { runWalkForwardValidation } from '../backtest/walkForward.js';
import { metaController } from '../strategy/metaController.js';
import { RISK_PROFILES } from '../config/strategy.config.js';
import { RiskProfile, StrategyConfig } from '../types/index.js';

export const proposalsRouter = Router();

// Maximum execution time per background job: 5 minutes (300,000 ms)
const MAX_LAB_JOB_DURATION_MS = 5 * 60 * 1000;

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

/**
 * Helper to enqueue and execute a long-running Lab job (Grid Search or Walk-Forward)
 * asynchronously in the background while persisting state & progress in Upstash Redis.
 * Enforces a strict 5-minute timeout so no job can hang indefinitely.
 */
async function enqueueBackgroundLabJob(params: {
  userId: string;
  type: 'grid-search' | 'walk-forward';
  instId: string;
  runner: (
    onProgress: (progress: number, stage: string) => Promise<void>,
    shouldAbort: () => boolean
  ) => Promise<unknown>;
}): Promise<string> {
  const jobId = crypto.randomUUID();
  const now = Date.now();
  const initialRecord: LabJobRecord = {
    jobId,
    userId: params.userId,
    type: params.type,
    instId: params.instId,
    status: 'pending',
    progress: 0,
    stage: 'Iniciando trabajo en segundo plano...',
    createdAt: now,
    updatedAt: now,
  };

  await upstash.saveLabJob(initialRecord);

  setImmediate(() => {
    void (async () => {
      let abortedByTimeout = false;
      let finished = false;

      const currentJob: LabJobRecord = {
        ...initialRecord,
        status: 'running',
        progress: 5,
        stage: 'Preparando datos históricos de 30 días...',
        updatedAt: Date.now(),
      };
      await upstash.saveLabJob(currentJob, 300);

      const timeoutTimer = setTimeout(() => {
        if (finished) return;
        abortedByTimeout = true;
        finished = true;
        void upstash.saveLabJob(
          {
            ...currentJob,
            status: 'failed',
            stage: 'Tiempo máximo de ejecución agotado (5 minutos).',
            error: 'El trabajo excedió el tiempo máximo de ejecución permitido (5 minutos).',
            updatedAt: Date.now(),
          },
          300
        );
      }, MAX_LAB_JOB_DURATION_MS);

      const onProgress = async (progress: number, stage: string) => {
        if (abortedByTimeout || finished) return;
        currentJob.status = 'running';
        currentJob.progress = Math.max(1, Math.min(99, progress));
        currentJob.stage = stage;
        currentJob.updatedAt = Date.now();
        await upstash.saveLabJob(currentJob, 300);
      };

      const shouldAbort = () => abortedByTimeout;

      try {
        const result = await params.runner(onProgress, shouldAbort);
        if (abortedByTimeout || finished) return;
        finished = true;
        clearTimeout(timeoutTimer);

        await upstash.saveLabJob(
          {
            ...currentJob,
            status: 'completed',
            progress: 100,
            stage: 'Cálculo completado con éxito.',
            result,
            updatedAt: Date.now(),
          },
          300
        );
      } catch (err) {
        if (abortedByTimeout || finished) return;
        finished = true;
        clearTimeout(timeoutTimer);

        await upstash.saveLabJob(
          {
            ...currentJob,
            status: 'failed',
            stage: 'Error durante la ejecución.',
            error: (err as Error).message || 'Error desconocido en el trabajo en segundo plano.',
            updatedAt: Date.now(),
          },
          300
        );
      }
    })();
  });

  return jobId;
}

// 1. POST /api/proposals/grid-search (non-blocking background Grid Search job)
const handleGridSearchRequest = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { instId, timeframe, riskProfile, candlesCount, minTradesRequired } = (req.body || {}) as {
      instId?: string;
      timeframe?: string;
      riskProfile?: RiskProfile;
      candlesCount?: number;
      minTradesRequired?: number;
    };
    const targetInstId = instId || 'BTC-USDT-SWAP';
    const targetMinTrades = minTradesRequired ?? 15;
    const userId = req.user!.userId;
    const baseConfig = botEngine.getConfig();
    const profileConfig =
      riskProfile && RISK_PROFILES[riskProfile] ? RISK_PROFILES[riskProfile].config : {};
    const mergedConfig: StrategyConfig = {
      ...baseConfig,
      ...profileConfig,
    };

    const jobId = `grid-${Date.now()}`;
    const totalCombinations = 16;

    // Save initial state in Upstash (`grid_job:<jobId>`) with 300s TTL
    await upstash.saveGridJob(
      jobId,
      {
        status: 'running',
        progress: 0,
        total: totalCombinations,
        result: null,
      },
      300
    );

    // Launch Grid Search asynchronously in the background without blocking HTTP response
    setImmediate(() => {
      void (async () => {
        let lastProgress = 0;
        let lastTotal = totalCombinations;
        try {
          const report = await runGridSearch({
            userId,
            instId: targetInstId,
            timeframe: timeframe || mergedConfig.executionTimeframe,
            candlesCount,
            baseConfig: mergedConfig,
            ranges: { minTradesRequired: targetMinTrades },
            onProgress: async (current, total) => {
              lastProgress = current;
              lastTotal = total;
              await upstash.saveGridJob(
                jobId,
                {
                  status: 'running',
                  progress: current,
                  total,
                  result: null,
                },
                300
              );
            },
          });

          await upstash.saveGridJob(
            jobId,
            {
              status: 'completed',
              progress: report.totalCombinationsTested,
              total: report.totalCombinationsTested,
              result: report,
            },
            300
          );

          await botEngine.log(
            'INFO',
            'Optimizer',
            `Grid Search completado en ${targetInstId}: ${report.totalCombinationsTested} combinaciones probadas (${report.qualifiedCount} calificadas >= ${targetMinTrades} trades). Propuesta pendiente generada en Upstash.`
          );
        } catch (err) {
          await upstash.saveGridJob(
            jobId,
            {
              status: 'failed',
              progress: lastProgress,
              total: lastTotal,
              result: null,
              error: (err as Error).message || 'Error ejecutando Grid Search en segundo plano.',
            },
            300
          );
        }
      })();
    });

    res.json({ ok: true, jobId, status: 'started' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
};

// 2. GET /api/proposals/grid-search/:jobId (poll progress & result from Upstash `grid_job:<jobId>`)
const handleGetGridSearchJob = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { jobId } = req.params;
    const job = await upstash.getGridJob(jobId);
    if (!job) {
      res.status(404).json({
        status: 'failed',
        progress: 0,
        total: 16,
        result: null,
        error: 'Trabajo no encontrado en Upstash o expirado.',
      });
      return;
    }

    if (job.status === 'completed') {
      const proposals = await upstash.getProposals(req.user!.userId);
      res.json({
        status: job.status,
        progress: job.progress,
        total: job.total,
        result: job.result,
        error: job.error,
        proposals,
      });
      return;
    }

    res.json({
      status: job.status,
      progress: job.progress,
      total: job.total,
      result: job.result,
      error: job.error,
    });
  } catch (err) {
    res.status(500).json({
      status: 'failed',
      progress: 0,
      total: 16,
      result: null,
      error: (err as Error).message,
    });
  }
};

// Support both /api/proposals/grid-search and /api/lab/grid-search
proposalsRouter.post('/grid-search', handleGridSearchRequest);
proposalsRouter.post('/optimize', handleGridSearchRequest);
proposalsRouter.get('/grid-search/:jobId', handleGetGridSearchJob);

proposalsRouter.post('/walk-forward', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { instId, inSampleRatio } = (req.body || {}) as {
      instId?: string;
      inSampleRatio?: number;
    };
    const targetInstId = instId || 'BTC-USDT-SWAP';
    const targetRatio = inSampleRatio || 0.7;
    const userId = req.user!.userId;
    const baseConfig = botEngine.getConfig();

    const jobId = await enqueueBackgroundLabJob({
      userId,
      type: 'walk-forward',
      instId: targetInstId,
      runner: async (onProgress, shouldAbort) => {
        const report = await runWalkForwardValidation({
          userId,
          instId: targetInstId,
          baseConfig,
          inSampleRatio: targetRatio,
          onProgress,
          shouldAbort,
        });

        await botEngine.log(
          'INFO',
          'WalkForward',
          `Walk-Forward en ${report.instId}: Eficiencia OOS/IS=${report.efficiencyRatioPercent}% -> Veredicto: ${report.verdict}`
        );
        return report;
      },
    });

    res.json({ ok: true, status: 'processing', jobId });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Status Polling Endpoint: GET /api/lab/jobs/:jobId (and /api/proposals/jobs/:jobId)
proposalsRouter.get('/jobs/:jobId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { jobId } = req.params;
    const job = await upstash.getLabJob(jobId);
    if (!job) {
      res.status(404).json({
        error: 'Trabajo no encontrado en Upstash o expirado.',
      });
      return;
    }

    if (job.status === 'completed') {
      const proposals = await upstash.getProposals(req.user!.userId);
      res.json({
        ok: true,
        ...job,
        report: job.result,
        proposals,
      });
      return;
    }

    res.json({
      ok: true,
      ...job,
    });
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
