import { Router, Response } from 'express';
import { AuthenticatedRequest, createRateLimiter, requireAuth } from '../auth/authMiddleware.js';
import { okxRest } from '../services/okxRest.js';
import { botEngine } from '../bot/botEngine.js';
import { positionManager } from '../bot/positionManager.js';
import { computeTradePerformanceBreakdown } from '../bot/performanceAnalytics.js';
import { upstash } from '../services/upstashClient.js';

export const ordersRouter = Router();
const orderLimiter = createRateLimiter(15, 60_000);

ordersRouter.use(requireAuth);

ordersRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const mode = botEngine.getMode();
  const [orders, dailyStats, openPositions] = await Promise.all([
    okxRest.getOrdersHistory(req.user!.userId, mode),
    upstash.getDailyStats(undefined, false, mode),
    Promise.resolve(positionManager.getOpenPositions()),
  ]);
  const performanceBreakdown = computeTradePerformanceBreakdown(orders, mode);
  res.json({
    orders,
    dailyStats,
    openPositions,
    performanceBreakdown,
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
