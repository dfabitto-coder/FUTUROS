import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.js';
import { upstash } from '../services/upstashClient.js';

export const auditRouter = Router();

auditRouter.use(requireAuth);

auditRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const actionFilter = req.query.action as string | undefined;
  const dateFilter = req.query.date as string | undefined; // YYYY-MM-DD
  const entries = await upstash.getAuditLogs(req.user!.userId, 300);

  const filtered = entries.filter((entry) => {
    if (actionFilter && actionFilter !== 'ALL' && entry.action !== actionFilter) {
      return false;
    }
    if (dateFilter) {
      const entryDate = new Date(entry.ts).toISOString().slice(0, 10);
      if (entryDate !== dateFilter) return false;
    }
    return true;
  });

  res.json({ entries: filtered });
});
