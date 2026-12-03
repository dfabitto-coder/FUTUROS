import { Router, Response } from 'express';
import { AuthenticatedRequest, createRateLimiter, requireAuth } from '../auth/authMiddleware.js';
import { botEngine } from '../bot/botEngine.js';
import { SECTOR_MAP } from '../config/strategy.config.js';
import { upstash, VAULT_COOKIE_NAME } from '../services/upstashClient.js';

export const watchlistRouter = Router();
const watchlistLimiter = createRateLimiter(60, 60_000);

watchlistRouter.use(requireAuth);

const VALID_PAIRS_SET = new Set(Object.keys(SECTOR_MAP));

function setVaultCookie(res: Response, vaultToken?: string) {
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

export function validateWatchlistPairs(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return Array.from(
    new Set(
      input
        .map((item) => String(item || '').trim().toUpperCase())
        .filter((pair) => VALID_PAIRS_SET.has(pair) || /^[A-Z0-9]+-USDT-SWAP$/.test(pair))
    )
  );
}

watchlistRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const result = await botEngine.getWatchlist(req.user!.userId, true);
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

const handleSaveWatchlist = async (req: AuthenticatedRequest, res: Response) => {
  const { instIds, watchlist, activeInstId } = req.body as {
    instIds?: string[];
    watchlist?: string[];
    activeInstId?: string;
  };

  const candidateList = Array.isArray(instIds)
    ? instIds
    : Array.isArray(watchlist)
    ? watchlist
    : [];
  const validPairs = validateWatchlistPairs(candidateList);

  if (validPairs.length === 0) {
    res.status(400).json({
      error: 'Debes seleccionar al menos un par perpetuo válido (ej. BTC-USDT-SWAP).',
    });
    return;
  }

  const result = await botEngine.updateWatchlist(
    req.user!.userId,
    req.user!.email,
    validPairs,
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
};

watchlistRouter.put('/', watchlistLimiter, handleSaveWatchlist);
watchlistRouter.post('/', watchlistLimiter, handleSaveWatchlist);
