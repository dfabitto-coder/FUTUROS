import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.ts';
import { okxRest } from '../services/okxRest.ts';
import { botEngine } from '../bot/botEngine.ts';
import { positionManager } from '../bot/positionManager.ts';

export const balanceRouter = Router();

balanceRouter.use(requireAuth);

balanceRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const balance = await okxRest.getAccountBalance(
    req.user!.userId,
    botEngine.getMode(),
    positionManager.getOpenPositions()
  );
  res.json(balance);
});
