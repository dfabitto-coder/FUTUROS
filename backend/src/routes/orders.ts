import { Router, Response } from 'express';
import { AuthenticatedRequest, createRateLimiter, requireAuth } from '../auth/authMiddleware.ts';
import { okxRest } from '../services/okxRest.ts';
import { botEngine } from '../bot/botEngine.ts';
import { positionManager } from '../bot/positionManager.ts';
import { upstash } from '../services/upstashClient.ts';

export const ordersRouter = Router();
const orderLimiter = createRateLimiter(15, 60_000);

ordersRouter.use(requireAuth);

ordersRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const [orders, dailyStats, openPositions] = await Promise.all([
    okxRest.getOrdersHistory(req.user!.userId, botEngine.getMode()),
    upstash.getDailyStats(),
    Promise.resolve(positionManager.getOpenPositions()),
  ]);
  res.json({
    orders,
    dailyStats,
    openPositions,
  });
});

ordersRouter.post('/demo-order', orderLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { instId, side } = req.body as {
    instId?: string;
    side?: 'long' | 'short';
  };
  const result = await botEngine.executeManualOrTestOrder({
    userId: req.user!.userId,
    instId: instId || 'BTC-USDT-SWAP',
    side: side || 'long',
  });
  res.status(result.ok ? 200 : 400).json(result);
});

ordersRouter.post('/close-position', orderLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { posId } = req.body as { posId: string };
  if (!posId) {
    res.status(400).json({ error: 'posId requerido.' });
    return;
  }
  const result = await botEngine.closeSinglePositionManually(
    req.user!.userId,
    req.user!.email,
    posId
  );
  res.status(result.ok ? 200 : 400).json(result);
});
