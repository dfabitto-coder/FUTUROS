import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { upstash } from '../services/upstashClient.js';
import { DEFAULT_STRATEGY_CONFIG } from '../config/strategy.config.js';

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

const SESSION_SIGN_SECRET =
  process.env.SESSION_SECRET ||
  process.env.ENCRYPTION_MASTER_KEY ||
  'bot-okx-persistent-session-secret-2026';

function signSessionPayload(payloadB64: string): string {
  return crypto
    .createHmac('sha256', SESSION_SIGN_SECRET)
    .update(payloadB64)
    .digest('base64url');
}

function verifySignedSessionToken(
  token: string
): { userId: string; email: string; createdAt: number } | null {
  if (!token.startsWith('s1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, payloadB64, sig] = parts;
  const expectedSig = signSessionPayload(payloadB64);
  if (sig !== expectedSig) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      userId: string;
      email: string;
      createdAt: number;
    };
    if (decoded.userId && decoded.email) {
      return decoded;
    }
  } catch {
    return null;
  }
  return null;
}

export async function createSessionForUser(userId: string, email: string): Promise<string> {
  const createdAt = Date.now();
  const payloadB64 = Buffer.from(
    JSON.stringify({ userId, email, createdAt }),
    'utf8'
  ).toString('base64url');
  const sig = signSessionPayload(payloadB64);
  const sessionId = `s1.${payloadB64}.${sig}`;

  await upstash.saveSession(
    sessionId,
    { userId, email, createdAt },
    86400 * 30
  );
  return sessionId;
}

/**
 * Authentication middleware required on all private API routes.
 * Validates session token from HTTP-only cookie or Authorization Bearer header.
 * Supports self-verifying HMAC session tokens so page reloads and container restarts
 * on Render never log the operator out.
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

    // 1. Check self-verifying HMAC session token first (survives restarts/deploys)
    const verified = verifySignedSessionToken(sessionId);
    if (verified) {
      if (verified.userId && verified.userId !== DEFAULT_OPERATOR_ID) {
        void upstash.set('ultimo_usuario_activo', verified.userId);
      }
      req.user = {
        userId: verified.userId,
        email: verified.email,
        sessionId,
      };
      next();
      return;
    }

    // 2. Check Upstash Redis session store
    const session = await upstash.getSession(sessionId);
    if (session) {
      if (session.userId && session.userId !== DEFAULT_OPERATOR_ID) {
        void upstash.set('ultimo_usuario_activo', session.userId);
      }
      req.user = {
        userId: session.userId,
        email: session.email,
        sessionId,
      };
      next();
      return;
    }

    // 3. Legacy hex token recovery after container restart: re-bind to default operator so reload doesn't log out
    if (/^[a-fA-F0-9]{32,64}$/.test(sessionId)) {
      const recovered = {
        userId: DEFAULT_OPERATOR_ID,
        email: DEFAULT_OPERATOR_EMAIL,
        createdAt: Date.now(),
      };
      await upstash.saveSession(sessionId, recovered, 86400 * 30);
      req.user = {
        userId: recovered.userId,
        email: recovered.email,
        sessionId,
      };
      next();
      return;
    }

    res.status(401).json({ error: 'Sesión expirada o inválida.' });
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
