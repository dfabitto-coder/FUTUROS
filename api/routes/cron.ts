import { Router, Request, Response } from 'express';
import { botEngine } from '../bot/botEngine.js';
import { telegramNotifier } from '../services/telegramNotifier.js';

export const cronRouter = Router();

const handleCronTick = async (req: Request, res: Response) => {
  try {
    const tickResult = await botEngine.executeCronTick();

    res.json({
      status: 'ok',
      action: tickResult.action,
      state: tickResult.state,
      mode: tickResult.mode,
      details: tickResult.details,
      evaluatedPairs: tickResult.evaluatedPairs,
      timestamp: tickResult.timestamp,
    });
  } catch (err) {
    const errMsg = (err as Error).message || 'Error ejecutando tick del Cron Job.';
    try {
      await telegramNotifier.notify(
        'usr_admin_default',
        'criticalError',
        'Fallo Crítico en Cron Tick',
        errMsg
      );
    } catch {
      // Never block error response on Telegram failure
    }
    res.status(500).json({
      status: 'error',
      error: errMsg,
    });
  }
};

/**
 * Public Serverless Cron Endpoint (sin token):
 * GET /api/cron/tick (también acepta POST)
 */
cronRouter.get('/tick', handleCronTick);
cronRouter.post('/tick', handleCronTick);