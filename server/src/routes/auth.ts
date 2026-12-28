import { Router } from 'express';
import type { AppConfig } from '../config/loadEnv.js';
import type { AuthService } from '../middleware/auth.js';
import { logSecurityEvent } from '../services/securityLog.js';
import { isPlainObject, normalizeClientIp } from '../utils/validation.js';

export const MAX_USERNAME_LENGTH = 128;
export const MAX_PASSWORD_LENGTH = 256;

interface RateLimitEntry {
  failures: number;
  requests: number;
  resetAt: number;
}

export interface LoginRateLimiterOptions {
  windowMs?: number;
  maxFailures?: number;
  maxRequests?: number;
  maxEntries?: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

export class LoginRateLimiter {
  private readonly entries = new Map<string, RateLimitEntry>();
  private readonly windowMs: number;
  private readonly maxFailures: number;
  private readonly maxRequests: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly sweepTimer: NodeJS.Timeout | null;

  constructor(options: LoginRateLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.maxFailures = options.maxFailures ?? 10;
    this.maxRequests = options.maxRequests ?? 60;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.now = options.now ?? Date.now;

    const sweepIntervalMs = options.sweepIntervalMs ?? 10 * 60 * 1000;
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => this.sweep(), sweepIntervalMs);
      this.sweepTimer.unref();
    } else {
      this.sweepTimer = null;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  sweep(): number {
    const current = this.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (current >= entry.resetAt) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private getOrCreate(key: string, current: number): RateLimitEntry {
    const existing = this.entries.get(key);
    if (existing && current < existing.resetAt) {
      return existing;
    }
    if (existing) {
      this.entries.delete(key);
    }

    if (this.entries.size >= this.maxEntries) {
      this.sweep();
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }

    const fresh: RateLimitEntry = {
      failures: 0,
      requests: 0,
      resetAt: current + this.windowMs,
    };
    this.entries.set(key, fresh);
    return fresh;
  }

  checkRequest(rawIp: string): { allowed: boolean; retryAfterSeconds: number; key: string } {
    const current = this.now();
    const key = normalizeClientIp(rawIp);
    const entry = this.getOrCreate(key, current);
    entry.requests += 1;

    if (entry.failures >= this.maxFailures || entry.requests > this.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - current) / 1000));
      return { allowed: false, retryAfterSeconds, key };
    }

    return { allowed: true, retryAfterSeconds: 0, key };
  }

  recordFailure(rawIp: string): void {
    const current = this.now();
    const key = normalizeClientIp(rawIp);
    const entry = this.getOrCreate(key, current);
    entry.failures += 1;
  }

  reset(rawIp: string): void {
    this.entries.delete(normalizeClientIp(rawIp));
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
  }
}

export interface AuthRouterDeps {
  config: AppConfig;
  auth: AuthService;
  rateLimiter: LoginRateLimiter;
  onSessionRevoked: (jti: string) => void;
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const { config, auth, rateLimiter, onSessionRevoked } = deps;
  const router = Router();

  router.post('/login', async (req, res) => {
    const rawIp = req.ip || req.socket.remoteAddress || 'unknown';
    const limit = rateLimiter.checkRequest(rawIp);
    if (!limit.allowed) {
      logSecurityEvent('auth.rate_limited', {
        ip: limit.key,
        retryAfterSeconds: limit.retryAfterSeconds,
      });
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      res.status(429).json({ error: 'Too many login attempts. Please try again later.' });
      return;
    }

    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Username and password are required.' });
      return;
    }

    const { username, password } = req.body;
    if (typeof username !== 'string' || typeof password !== 'string') {
      res.status(400).json({ error: 'Username and password are required.' });
      return;
    }

    if (username.length > MAX_USERNAME_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      res.status(400).json({ error: 'Username or password exceeds maximum length.' });
      return;
    }

    const trimmedUser = username.trim();
    const valid = await auth.verifyAdminCredentials(trimmedUser, password);
    if (!valid) {
      rateLimiter.recordFailure(rawIp);
      logSecurityEvent('auth.login.failure', {
        ip: limit.key,
        username: trimmedUser,
      });
      res.status(401).json({ error: 'Invalid username or password.' });
      return;
    }

    rateLimiter.reset(rawIp);

    const { token } = auth.issueAdminSession(trimmedUser);
    auth.setAuthCookie(res, token);

    logSecurityEvent('auth.login.success', {
      ip: limit.key,
      username: trimmedUser,
    });

    res.json({
      authenticated: true,
      user: { username: trimmedUser, role: 'admin' },
    });
  });

  router.post('/logout', (req, res) => {
    const rawIp = req.ip || req.socket.remoteAddress || 'unknown';
    const cookieToken = req.cookies?.[config.cookieName] as string | undefined;
    const payload = auth.verifyAdminToken(cookieToken);

    if (payload) {
      const revoked = auth.revokeSession(payload.jti);
      onSessionRevoked(payload.jti);
      logSecurityEvent('auth.logout', {
        ip: normalizeClientIp(rawIp),
        username: payload.username,
        revoked,
      });
    } else {
      logSecurityEvent('auth.logout', {
        ip: normalizeClientIp(rawIp),
        revoked: false,
      });
    }

    auth.clearAuthCookie(res);
    res.json({ authenticated: false });
  });

  router.get('/me', auth.requireAdmin, (req, res) => {
    res.json({
      authenticated: true,
      user: req.admin,
    });
  });

  return router;
}
