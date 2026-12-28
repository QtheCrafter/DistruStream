import bcrypt from 'bcryptjs';
import crypto, { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { AppConfig } from '../config/loadEnv.js';
import type { SessionRepo } from '../db/database.js';
import type { AdminTokenPayload, AdminUserPayload } from '../types/index.js';

export const JWT_ISSUER = 'distrustream';
export const JWT_AUDIENCE = 'distrustream-admin';
export const AUTH_COOKIE_NAMES = ['distrustream_token', '__Host-distrustream_token'] as const;

declare global {
  namespace Express {
    interface Request {
      admin?: AdminUserPayload;
      adminSession?: AdminTokenPayload;
    }
  }
}

function timingSafeEqualString(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Safely extract a cookie value from a raw Cookie header without throwing on malformed encoding.
 */
export function extractCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.slice(0, eqIndex).trim();
    if (key !== name) continue;

    let rawVal = pair.slice(eqIndex + 1).trim();
    if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      rawVal = rawVal.slice(1, -1);
    }
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Return true if the raw Cookie header mentions either auth cookie name,
 * regardless of value encoding or emptiness.
 */
export function hasAuthCookie(cookieHeader: string | undefined): boolean {
  if (!cookieHeader) return false;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.slice(0, eqIndex).trim();
    if ((AUTH_COOKIE_NAMES as readonly string[]).includes(key)) {
      return true;
    }
  }
  return false;
}

export function verifyAdminTokenWithSecret(
  token: string | undefined,
  jwtSecret: string
): AdminTokenPayload | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as jwt.JwtPayload;
    if (
      decoded &&
      decoded.role === 'admin' &&
      typeof decoded.username === 'string' &&
      typeof decoded.jti === 'string' &&
      typeof decoded.exp === 'number' &&
      Number.isFinite(decoded.exp)
    ) {
      return {
        username: decoded.username,
        role: 'admin',
        jti: decoded.jti,
        exp: decoded.exp,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export interface AuthService {
  verifyAdminCredentials(username: string, password: string): Promise<boolean>;
  issueAdminSession(username: string): { token: string; jti: string; exp: number };
  verifyAdminToken(token: string | undefined): AdminTokenPayload | null;
  verifyAdminSession(token: string | undefined): AdminTokenPayload | null;
  isSessionActive(jti: string | undefined, expSeconds: number | undefined): boolean;
  revokeSession(jti: string): boolean;
  setAuthCookie(res: Response, token: string): void;
  clearAuthCookie(res: Response): void;
  requireAdmin(req: Request, res: Response, next: NextFunction): void;
}

export function createAuthService(config: AppConfig, sessions: SessionRepo): AuthService {
  const verifyAdminCredentials = async (username: string, password: string): Promise<boolean> => {
    if (!username || !password) return false;
    const userMatches = timingSafeEqualString(username, config.adminUsername);
    if (!userMatches) {
      if (config.adminPasswordHash) {
        await bcrypt.compare(password, config.adminPasswordHash).catch(() => false);
      }
      return false;
    }

    if (config.adminPasswordHash) {
      try {
        return await bcrypt.compare(password, config.adminPasswordHash);
      } catch {
        return false;
      }
    }

    return timingSafeEqualString(password, config.adminPassword);
  };

  const issueAdminSession = (username: string): { token: string; jti: string; exp: number } => {
    const jti = randomUUID();
    const ttlSeconds = Math.floor(config.jwtExpiresInMs / 1000);
    const payload: AdminUserPayload = { username, role: 'admin' };
    const token = jwt.sign(payload, config.jwtSecret, {
      algorithm: 'HS256',
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      jwtid: jti,
      expiresIn: ttlSeconds,
    });
    const decoded = jwt.decode(token) as jwt.JwtPayload | null;
    const exp =
      typeof decoded?.exp === 'number' && Number.isFinite(decoded.exp)
        ? decoded.exp
        : Math.floor(Date.now() / 1000) + ttlSeconds;

    sessions.create({
      jti,
      username,
      credFingerprint: config.credFingerprint,
      expiresAt: exp * 1000,
    });

    return { token, jti, exp };
  };

  const verifyAdminToken = (token: string | undefined): AdminTokenPayload | null =>
    verifyAdminTokenWithSecret(token, config.jwtSecret);

  const verifyAdminSession = (token: string | undefined): AdminTokenPayload | null => {
    const payload = verifyAdminToken(token);
    if (!payload) return null;
    const nowMs = Date.now();
    if (nowMs >= payload.exp * 1000) return null;
    const active = sessions.findActive(payload.jti, config.credFingerprint, nowMs);
    if (!active) return null;
    return payload;
  };

  const isSessionActive = (jti: string | undefined, expSeconds: number | undefined): boolean => {
    if (!jti || typeof expSeconds !== 'number' || !Number.isFinite(expSeconds)) {
      return false;
    }
    const nowMs = Date.now();
    if (nowMs >= expSeconds * 1000) return false;
    return sessions.findActive(jti, config.credFingerprint, nowMs) !== null;
  };

  const revokeSession = (jti: string): boolean => sessions.revoke(jti, Date.now());

  const setAuthCookie = (res: Response, token: string): void => {
    res.cookie(config.cookieName, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure,
      path: '/',
      maxAge: config.jwtExpiresInMs,
    });
  };

  const clearAuthCookie = (res: Response): void => {
    res.clearCookie(config.cookieName, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure,
      path: '/',
    });
  };

  const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
    const token = req.cookies?.[config.cookieName] as string | undefined;
    const session = verifyAdminSession(token);
    if (!session) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    req.admin = { username: session.username, role: 'admin' };
    req.adminSession = session;
    next();
  };

  return {
    verifyAdminCredentials,
    issueAdminSession,
    verifyAdminToken,
    verifyAdminSession,
    isSessionActive,
    revokeSession,
    setAuthCookie,
    clearAuthCookie,
    requireAdmin,
  };
}
