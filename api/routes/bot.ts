import { Router, Response } from 'express';
import { AuthenticatedRequest, createRateLimiter, requireAuth } from '../auth/authMiddleware.js';
import { botEngine } from '../bot/botEngine.js';
import { strategyEngine } from '../bot/strategyEngine.js';
import { okxRest } from '../services/okxRest.js';
import { upstash, VAULT_COOKIE_NAME } from '../services/upstashClient.js';
import { RiskProfile, StrategyConfig, TradingMode } from '../types/index.js';

export const botRouter = Router();
const controlLimiter = createRateLimiter(30, 60_000);

function setVaultCookie(res: Response, vaultToken?: string): void {
  if (!vaultToken) return;
  console.log(`[Vault] Token size: ${vaultToken.length} bytes (max 4096)`);
  if (vaultToken.length > 4000) {
    console.warn(`[Vault] Skipping Set-Cookie because token exceeds browser limit (${vaultToken.length} bytes)`);
    return;
  }
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  res.cookie(VAULT_COOKIE_NAME, vaultToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    maxAge: 30 * 24 * 3600 * 1000,
    path: '/',
  });
}

botRouter.use(requireAuth);

botRouter.get('/snapshot', async (req: AuthenticatedRequest, res: Response) => {
  const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
  const snapshot = await botEngine.getFullSnapshot(req.user?.userId, req.user?.email, fresh);
  const vaultToken = req.user?.userId ? upstash.exportEncryptedServerVault(req.user.userId) : undefined;
  setVaultCookie(res, vaultToken);
  res.json({
    ...snapshot,
    vaultToken,
  });
});

botRouter.get('/chart', async (req: AuthenticatedRequest, res: Response) => {
  const instId = (req.query.instId as string) || 'BTC-USDT-SWAP';
  const payload = await strategyEngine.getChartPayload(instId, botEngine.getConfig());
  res.json(payload);
});

botRouter.post('/sync-positions', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const result = await botEngine.syncPositionsWithOkx(req.user!.userId, req.user!.email);
  res.status(result.ok ? 200 : 400).json(result);
});

botRouter.get('/account-config', async (req: AuthenticatedRequest, res: Response) => {
  const mode = (req.query.mode as TradingMode) || botEngine.getMode();
  const config = await okxRest.getAccountConfig(req.user!.userId, mode, true);
  res.json(config);
});

botRouter.post('/start', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const result = await botEngine.startBot(req.user!.userId, req.user!.email);
  res.status(result.ok ? 200 : 400).json(result);
});

botRouter.post('/pause', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const result = await botEngine.pauseBot(req.user!.userId, req.user!.email);
  res.status(result.ok ? 200 : 400).json(result);
});

botRouter.post('/stop', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const result = await botEngine.stopBot(req.user!.userId, req.user!.email);
  res.status(result.ok ? 200 : 400).json(result);
});

botRouter.post('/reset-kill', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const result = await botEngine.resetKillSwitch(req.user!.userId, req.user!.email);
  res.json(result);
});

botRouter.post('/panic', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const result = await botEngine.executePanicButton(req.user!.userId, req.user!.email);
  res.json(result);
});

botRouter.post('/mode', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { mode, confirmationText } = req.body as {
    mode: TradingMode;
    confirmationText?: string;
  };
  const result = await botEngine.switchMode(
    req.user!.userId,
    req.user!.email,
    mode,
    confirmationText
  );
  const vaultToken = upstash.exportEncryptedServerVault(req.user!.userId);
  setVaultCookie(res, vaultToken);
  res.status(result.ok ? 200 : 400).json({ ...result, vaultToken });
});

botRouter.get('/recommended-profile', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const instId = typeof req.query.instId === 'string' ? req.query.instId.trim() : '';
    const recommendation = await botEngine.getRecommendedProfile(instId);
    res.json({ ok: true, ...recommendation });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

botRouter.post('/risk-profile', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { profile } = req.body as { profile: RiskProfile };
  const result = await botEngine.applyRiskProfile(
    req.user!.userId,
    req.user!.email,
    profile
  );
  const vaultToken = upstash.exportEncryptedServerVault(req.user!.userId);
  setVaultCookie(res, vaultToken);
  res.status(result.ok ? 200 : 400).json({ ...result, vaultToken });
});

botRouter.put('/config', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const partial = req.body as Partial<StrategyConfig>;
  const result = await botEngine.updateStrategyConfig(
    req.user!.userId,
    req.user!.email,
    partial
  );
  const vaultToken = upstash.exportEncryptedServerVault(req.user!.userId);
  setVaultCookie(res, vaultToken);
  res.status(result.ok ? 200 : 400).json({ ...result, vaultToken });
});

botRouter.get('/watchlist', async (req: AuthenticatedRequest, res: Response) => {
  const result = await botEngine.getWatchlist(req.user!.userId);
  const vaultToken = upstash.exportEncryptedServerVault(req.user!.userId);
  res.json({
    ok: true,
    instIds: result.watchlist,
    watchlist: result.watchlist,
    activeInstId: result.activeInstId,
    vaultToken,
  });
});

botRouter.put('/watchlist', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { instIds, watchlist, activeInstId } = req.body as {
    instIds?: string[];
    watchlist?: string[];
    activeInstId?: string;
  };
  const candidate = Array.isArray(instIds)
    ? instIds
    : Array.isArray(watchlist)
    ? watchlist
    : [];
  const result = await botEngine.updateWatchlist(
    req.user!.userId,
    req.user!.email,
    candidate,
    activeInstId
  );
  const vaultToken = upstash.exportEncryptedServerVault(req.user!.userId);
  setVaultCookie(res, vaultToken);
  res.json({
    ok: true,
    instIds: result.watchlist,
    watchlist: result.watchlist,
    activeInstId: result.activeInstId,
    vaultToken,
  });
});

botRouter.post('/active-pair', async (req: AuthenticatedRequest, res: Response) => {
  const { instId } = req.body as { instId: string };
  if (instId) {
    botEngine.setActiveInstId(instId);
  }
  res.json({ ok: true, activeInstId: instId });
});

botRouter.get('/credentials-status', async (req: AuthenticatedRequest, res: Response) => {
  const status = await upstash.getOkxCredentialsStatus(req.user!.userId);
  res.json(status);
});

const handleSaveBotCredentials = async (req: AuthenticatedRequest, res: Response) => {
  const { mode, apiKey, secretKey, passphrase } = req.body as {
    mode: TradingMode;
    apiKey: string;
    secretKey: string;
    passphrase: string;
  };
  if (!mode || !apiKey || !secretKey || !passphrase) {
    res.status(400).json({ error: 'API Key, Secret Key y Passphrase son obligatorios.' });
    return;
  }

  await upstash.saveOkxCredentials(req.user!.userId, mode, apiKey, secretKey, passphrase);
  await okxRest.getAccountConfig(req.user!.userId, mode, true);
  await botEngine.recordAudit(
    req.user!.userId,
    req.user!.email,
    'CREDENTIALS_UPDATE',
    `Credenciales de OKX (${mode.toUpperCase()}) cifradas con AES-256-GCM y guardadas en Upstash`
  );
  const status = await upstash.getOkxCredentialsStatus(req.user!.userId);
  setVaultCookie(res, status.vaultToken);
  res.json({
    ok: true,
    message: `Credenciales OKX (${mode.toUpperCase()}) cifradas con AES-256-GCM y guardadas en Upstash.`,
    status,
    vaultToken: status.vaultToken,
  });
};

botRouter.put('/credentials', controlLimiter, handleSaveBotCredentials);
botRouter.post('/credentials', controlLimiter, handleSaveBotCredentials);

botRouter.post('/evaluate-now', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { instId } = req.body as { instId?: string };
  const target = instId || 'BTC-USDT-SWAP';
  const result = await botEngine.evaluateAndExecuteOnClosedCandle(target, Date.now());
  res.json(result);
});

botRouter.post('/force-health-check', controlLimiter, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const check = await botEngine.weeklyHealthCheck(true);
    if (check.skipped || !check.result) {
      res.status(400).json({
        ok: false,
        error: `No se pudo ejecutar el Health Check (${check.reason || 'sin velas suficientes'}).`,
      });
      return;
    }
    res.json({
      ok: true,
      result: check.result,
      history: check.history || [],
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

botRouter.get('/health-check-history', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const [lastRun, history] = await Promise.all([
      upstash.getHealthCheckLastRun(),
      upstash.getHealthCheckHistory(),
    ]);
    res.json({
      ok: true,
      lastRunIso: lastRun.iso,
      lastRunTs: lastRun.ts,
      history,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

botRouter.post('/force-watchlist-review', controlLimiter, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const review = await botEngine.weeklyWatchlistReview(true);
    if (review.skipped || !review.report) {
      res.status(400).json({
        ok: false,
        error: `No se pudo ejecutar la revisión de watchlist (${review.reason || 'omitida'}).`,
      });
      return;
    }
    res.json({
      ok: true,
      report: review.report,
      history: review.history || [],
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

botRouter.get('/watchlist-review-history', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const [lastRun, history] = await Promise.all([
      upstash.getWatchlistReviewLastRun(),
      upstash.getWatchlistReviewHistory(),
    ]);
    res.json({
      ok: true,
      lastRunIso: lastRun.iso,
      lastRunTs: lastRun.ts,
      history,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

botRouter.post('/force-walk-forward-weekly', controlLimiter, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const wf = await botEngine.weeklyWalkForwardCalibration(true);
    if (wf.skipped || !wf.result) {
      res.status(400).json({
        ok: false,
        error: `No se pudo ejecutar el Walk-Forward semanal (${wf.reason || 'omitido'}).`,
      });
      return;
    }
    res.json({
      ok: true,
      result: wf.result,
      history: wf.history || [],
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

botRouter.get('/walk-forward-weekly-history', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const [lastRun, history] = await Promise.all([
      upstash.getWeeklyWalkForwardLastRun(),
      upstash.getWeeklyWalkForwardHistory(),
    ]);
    res.json({
      ok: true,
      lastRunIso: lastRun.iso,
      lastRunTs: lastRun.ts,
      history,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

botRouter.get('/self-adaptation/status', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const status = await botEngine.getSelfAdaptationStatus();
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

botRouter.post('/self-adaptation/clear-block', controlLimiter, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { blockKey } = req.body as { blockKey?: string };
    const cleanKey = typeof blockKey === 'string' ? blockKey.trim() : '';
    if (!cleanKey) {
      res.status(400).json({ ok: false, error: 'blockKey es obligatorio.' });
      return;
    }
    const status = await botEngine.clearAdaptiveBlock(
      req.user!.userId,
      req.user!.email,
      cleanKey
    );
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

