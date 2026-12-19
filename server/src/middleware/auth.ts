import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import type { AdminUserPayload } from '../types/index.js';

declare global {
  namespace Express {
    interface Request {
      admin?: AdminUserPayload;
    }
  }
}

function timingSafeEqualString(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export async function verifyAdminCredentials(username: string, password: string): Promise<boolean> {
  if (!username || !password) return false;
  const userMatches = timingSafeEqualString(username, env.adminUsername);
  if (!userMatches) {
    // Still perform a dummy comparison to keep response timing consistent
    if (env.adminPasswordHash) {
      await bcrypt.compare(password, env.adminPasswordHash).catch(() => false);
    }
    return false;
  }

  if (env.adminPasswordHash) {
    try {
      return await bcrypt.compare(password, env.adminPasswordHash);
    } catch {
      return false;
    }
  }

  return timingSafeEqualString(password, env.adminPassword);
}

export function signAdminToken(username: string): string {
  const payload: AdminUserPayload = { username, role: 'admin' };
  return jwt.sign(payload, env.jwtSecret, {
    expiresIn: env.jwtExpiresIn as jwt.SignOptions['expiresIn'],
  });
}

export function verifyAdminToken(token: string | undefined): AdminUserPayload | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, env.jwtSecret) as jwt.JwtPayload;
    if (decoded && decoded.role === 'admin' && typeof decoded.username === 'string') {
      return { username: decoded.username, role: 'admin' };
    }
    return null;
  } catch {
    return null;
  }
}

export function extractCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.slice(0, eqIndex).trim();
    if (key === name) {
      return decodeURIComponent(pair.slice(eqIndex + 1).trim());
    }
  }
  return undefined;
}

export function setAuthCookie(res: Response, token: string): void {
  res.cookie(env.cookieName, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  });
}

export function clearAuthCookie(res: Response): void {
  res.clearCookie(env.cookieName, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    path: '/',
  });
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const token = req.cookies?.[env.cookieName] as string | undefined;
  const admin = verifyAdminToken(token);
  if (!admin) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  req.admin = admin;
  next();
}
