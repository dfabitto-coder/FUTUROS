import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.js';
import { upstash } from '../services/upstashClient.js';

export const logsRouter = Router();

logsRouter.use(requireAuth);

logsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const limit = Math.min(500, Number(req.query.limit || 200));
  const level = req.query.level as string | undefined;
  const logs = await upstash.getRecentLogs(limit, true);

  const filtered =
    level && level !== 'ALL' ? logs.filter((l) => l.level === level) : logs;

  res.json({ logs: filtered });
});
