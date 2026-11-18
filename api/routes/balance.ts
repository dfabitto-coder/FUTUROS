import { Router, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.js';
import { okxRest } from '../services/okxRest.js';
import { botEngine } from '../bot/botEngine.js';
import { positionManager } from '../bot/positionManager.js';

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
