import { Router } from 'express';
import {
  clearAuthCookie,
  requireAdmin,
  setAuthCookie,
  signAdminToken,
  verifyAdminCredentials,
} from '../middleware/auth.js';

const router = Router();

// Lightweight in-memory login rate limiter (10 attempts per 15 minutes per IP)
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  if (entry.count >= MAX_ATTEMPTS) {
    return false;
  }
  entry.count += 1;
  return true;
}

router.post('/login', async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  if (!checkRateLimit(clientIp)) {
    res.status(429).json({ error: 'Too many login attempts. Please try again later.' });
    return;
  }

  const { username, password } = req.body as { username?: unknown; password?: unknown };
  if (typeof username !== 'string' || typeof password !== 'string') {
    res.status(400).json({ error: 'Username and password are required.' });
    return;
  }

  const valid = await verifyAdminCredentials(username.trim(), password);
  if (!valid) {
    res.status(401).json({ error: 'Invalid username or password.' });
    return;
  }

  // Clear rate limit bucket on successful login
  loginAttempts.delete(clientIp);

  const token = signAdminToken(username.trim());
  setAuthCookie(res, token);

  res.json({
    authenticated: true,
    user: { username: username.trim(), role: 'admin' },
  });
});

router.post('/logout', (_req, res) => {
  clearAuthCookie(res);
  res.json({ authenticated: false });
});

router.get('/me', requireAdmin, (req, res) => {
  res.json({
    authenticated: true,
    user: req.admin,
  });
});

export default router;
