import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { upstash } from '../services/upstashClient.ts';
import { DEFAULT_STRATEGY_CONFIG } from '../config/strategy.config.ts';

export interface AuthenticatedRequest extends Request {
  user?: {
    userId: string;
    email: string;
    sessionId: string;
  };
}

export const SESSION_COOKIE_NAME = 'bot_okx_sid';

export const DEFAULT_OPERATOR_ID = 'usr_admin_default';
export const DEFAULT_OPERATOR_EMAIL =
  process.env.DEFAULT_ADMIN_EMAIL || 'operator@bot-okx.io';
export const DEFAULT_OPERATOR_PASSWORD =
  process.env.DEFAULT_ADMIN_PASSWORD || 'QuantBot2026!';

/**
 * Ensures the default operator user is initialized in Upstash Redis with a bcrypt password hash.
 */
export async function ensureDefaultUserSeeded(): Promise<void> {
  const existing = await upstash.getUserByEmail(DEFAULT_OPERATOR_EMAIL);
  if (!existing) {
    const passwordHash = await bcrypt.hash(DEFAULT_OPERATOR_PASSWORD, 10);
    await upstash.saveUser(
      DEFAULT_OPERATOR_ID,
      DEFAULT_OPERATOR_EMAIL,
      passwordHash,
      DEFAULT_STRATEGY_CONFIG
    );
  }
}

export async function createSessionForUser(userId: string, email: string): Promise<string> {
  const sessionId = crypto.randomBytes(24).toString('hex');
  await upstash.saveSession(
    sessionId,
    { userId, email, createdAt: Date.now() },
    86400 * 7
  );
  return sessionId;
}

/**
 * Authentication middleware required on all private API routes.
 * Validates session token from HTTP-only cookie or Authorization Bearer header
 * against `sesiones:<sessionId>` in Upstash Redis.
 */
export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
    const authHeader = req.headers.authorization;
    const bearerToken =
      authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

    const sessionId = bearerToken || cookieToken;
    if (!sessionId) {
      res.status(401).json({ error: 'No autenticado. Inicia sesión para continuar.' });
      return;
    }

    const session = await upstash.getSession(sessionId);
    if (!session) {
      res.status(401).json({ error: 'Sesión expirada o inválida en Upstash Redis.' });
      return;
    }

    req.user = {
      userId: session.userId,
      email: session.email,
      sessionId,
    };
    next();
  } catch {
    res.status(401).json({ error: 'Error verificando sesión.' });
  }
}

/**
 * Deterministic sliding-window rate limiter for auth and order execution routes.
 */
export function createRateLimiter(maxRequests: number, windowMs: number) {
  const hits = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip || req.headers['x-forwarded-for']?.toString() || 'global';
    const now = Date.now();
    const list = (hits.get(key) || []).filter((ts) => now - ts < windowMs);

    if (list.length >= maxRequests) {
      res.status(429).json({
        error: `Rate limit superado (${maxRequests} peticiones / ${Math.round(
          windowMs / 1000
        )}s). Intenta de nuevo en unos segundos.`,
      });
      return;
    }

    list.push(now);
    hits.set(key, list);
    next();
  };
}
