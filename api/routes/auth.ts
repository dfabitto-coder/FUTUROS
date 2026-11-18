import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import {
  AuthenticatedRequest,
  createRateLimiter,
  createSessionForUser,
  DEFAULT_OPERATOR_EMAIL,
  ensureDefaultUserSeeded,
  requireAuth,
  SESSION_COOKIE_NAME,
} from '../auth/authMiddleware.js';
import { upstash } from '../services/upstashClient.js';
import { botEngine } from '../bot/botEngine.js';
import { DEFAULT_STRATEGY_CONFIG } from '../config/strategy.config.js';

export const authRouter = Router();

const authRateLimiter = createRateLimiter(20, 60_000);

authRouter.post('/login', authRateLimiter, async (req, res: Response) => {
  try {
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email || !password) {
      res.status(400).json({ error: 'Email y contraseña requeridos.' });
      return;
    }

    await ensureDefaultUserSeeded();

    const normalizedEmail = email.toLowerCase().trim();
    let user = await upstash.getUserByEmail(normalizedEmail);

    // If this email doesn't exist yet in Upstash (e.g. first login from Vercel with operator email),
    // automatically register it in Upstash so the operator can sign in directly.
    if (!user) {
      const userId = `usr_${Date.now().toString(36)}`;
      const passwordHash = await bcrypt.hash(password, 10);
      await upstash.saveUser(userId, normalizedEmail, passwordHash, DEFAULT_STRATEGY_CONFIG);
      user = await upstash.getUserByEmail(normalizedEmail);
    } else {
      const valid = await bcrypt.compare(password, user.passwordHash);
      if (!valid) {
        res.status(401).json({ error: 'Credenciales inválidas.' });
        return;
      }
    }

    if (!user) {
      res.status(500).json({ error: 'No se pudo inicializar el perfil de usuario en Upstash.' });
      return;
    }

    const sessionId = await createSessionForUser(user.userId, user.email);
    res.cookie(SESSION_COOKIE_NAME, sessionId, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
      maxAge: 30 * 24 * 3600 * 1000,
    });

    await botEngine.recordAudit(
      user.userId,
      user.email,
      'LOGIN',
      'Inicio de sesión exitoso con sesión persistida en Upstash Redis'
    );

    res.json({
      ok: true,
      sessionId,
      user: {
        userId: user.userId,
        email: user.email,
      },
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

authRouter.post('/register', authRateLimiter, async (req, res: Response) => {
  try {
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email || !password || password.length < 6) {
      res.status(400).json({ error: 'Email válido y contraseña de al menos 6 caracteres requeridos.' });
      return;
    }

    const existing = await upstash.getUserByEmail(email);
    if (existing) {
      res.status(409).json({ error: 'Ya existe un usuario con ese email.' });
      return;
    }

    const userId = `usr_${Date.now().toString(36)}`;
    const passwordHash = await bcrypt.hash(password, 10);
    await upstash.saveUser(userId, email, passwordHash, DEFAULT_STRATEGY_CONFIG);

    const sessionId = await createSessionForUser(userId, email.toLowerCase().trim());
    res.cookie(SESSION_COOKIE_NAME, sessionId, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 7 * 24 * 3600 * 1000,
    });

    await botEngine.recordAudit(userId, email, 'LOGIN', 'Registro de cuenta y login inicial');

    res.json({
      ok: true,
      sessionId,
      user: {
        userId,
        email: email.toLowerCase().trim(),
      },
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

authRouter.post('/logout', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  if (req.user) {
    await upstash.deleteSession(req.user.sessionId);
    await botEngine.recordAudit(
      req.user.userId,
      req.user.email,
      'LOGOUT',
      'Cierre de sesión manual'
    );
  }
  res.clearCookie(SESSION_COOKIE_NAME);
  res.json({ ok: true });
});

authRouter.get('/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  res.json({
    ok: true,
    user: req.user,
    defaultOperatorEmail: DEFAULT_OPERATOR_EMAIL,
  });
});
