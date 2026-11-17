import { Router, Request, Response } from 'express';
import { AuthenticatedRequest, requireAuth } from '../auth/authMiddleware.ts';
import { healthCheckService } from '../services/healthCheck.ts';

export const healthRouter = Router();

// Public GET /health (200 OK or 503 Service Unavailable)
healthRouter.get('/', async (_req: Request, res: Response) => {
  const result = await healthCheckService.getPublicHealth();
  res.status(result.httpCode).json(result.payload);
});

// Authenticated GET /health/detailed
healthRouter.get('/detailed', requireAuth, async (_req: AuthenticatedRequest, res: Response) => {
  const detailed = await healthCheckService.getDetailedHealth();
  res.json(detailed);
});
