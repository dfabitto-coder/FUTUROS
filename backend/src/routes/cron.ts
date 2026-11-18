import { Router, Request, Response } from 'express';
import { botEngine } from '../bot/botEngine.ts';
import { upstash } from '../services/upstashClient.ts';

export const cronRouter = Router();

/**
 * Extract CRON_SECRET token from query string (?token=...), Authorization Bearer header, or x-cron-secret header.
 */
function extractCronToken(req: Request): string {
  const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (queryToken) return queryToken;

  const headerSecret =
    typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'].trim() : '';
  if (headerSecret) return headerSecret;

  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }

  return '';
}

const handleCronTick = async (req: Request, res: Response) => {
  try {
    const providedToken = extractCronToken(req);
    const storedSecret = await upstash.getCronSecret();
    const envSecret = (process.env.CRON_SECRET || '').trim();

    if (!providedToken) {
      res.status(401).json({
        status: 'error',
        error: 'Falta el parámetro ?token=TU_CRON_SECRET o cabecera Authorization.',
      });
      return;
    }

    const validSecrets = [storedSecret, envSecret].filter(Boolean);
    if (validSecrets.length === 0) {
      res.status(401).json({
        status: 'error',
        error:
          'CRON_SECRET no está configurado. Configúralo en la pestaña Ajustes o en las variables de entorno de Vercel/Render.',
      });
      return;
    }

    if (!validSecrets.includes(providedToken)) {
      res.status(401).json({
        status: 'error',
        error: 'Token CRON_SECRET inválido.',
      });
      return;
    }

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
    res.status(500).json({
      status: 'error',
      error: (err as Error).message || 'Error ejecutando tick del Cron Job.',
    });
  }
};

/**
 * Public Serverless Cron Endpoint:
 * GET /api/cron/tick?token=TU_CRON_SECRET (also accepts POST)
 */
cronRouter.get('/tick', handleCronTick);
cronRouter.post('/tick', handleCronTick);
