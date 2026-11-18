import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware';
import { okxRest } from '../services/okxRest';
import { botEngine } from '../bot/botEngine';
import { positionManager } from '../bot/positionManager';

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
