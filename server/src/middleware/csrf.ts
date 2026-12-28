import type { NextFunction, Request, Response } from 'express';
import type http from 'node:http';
import type { TLSSocket } from 'node:tls';
import { logSecurityEvent } from '../services/securityLog.js';
import { parseOriginHeader, parseRefererOrigin } from '../utils/validation.js';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function getEffectiveOriginFromIncoming(req: http.IncomingMessage): string | null {
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) {
    return null;
  }

  let proto: string;
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string' && forwardedProto.trim()) {
    // Respect single trusted reverse proxy hop (rightmost entry)
    const parts = forwardedProto.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
    const hopProto = parts[parts.length - 1];
    proto = hopProto === 'https' || hopProto === 'http' ? hopProto : 'http';
  } else {
    proto = (req.socket as TLSSocket | undefined)?.encrypted ? 'https' : 'http';
  }

  return parseOriginHeader(`${proto}://${hostHeader.trim()}`);
}

export function getEffectiveOriginFromExpress(req: Request): string | null {
  const host = req.get('host');
  if (!host || !host.trim()) return null;
  const proto = req.protocol === 'https' || req.protocol === 'http' ? req.protocol : 'http';
  return parseOriginHeader(`${proto}://${host.trim()}`);
}

export function isOriginAllowed(
  origin: string,
  effectiveOrigin: string | null,
  corsOrigins: string[]
): boolean {
  if (effectiveOrigin && origin === effectiveOrigin) {
    return true;
  }
  return corsOrigins.includes(origin);
}

export function createCsrfMiddleware(corsOrigins: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    const xRequestedWith = req.get('x-requested-with')?.trim();
    if (!xRequestedWith) {
      logSecurityEvent('csrf.rejected', {
        reason: 'missing_x_requested_with',
        method: req.method,
        path: req.originalUrl,
        ip: req.ip || req.socket.remoteAddress,
      });
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const effectiveOrigin = getEffectiveOriginFromExpress(req);
    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      const originHeader = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
      const parsedOrigin = parseOriginHeader(originHeader);
      if (!parsedOrigin || !isOriginAllowed(parsedOrigin, effectiveOrigin, corsOrigins)) {
        logSecurityEvent('csrf.rejected', {
          reason: 'invalid_origin',
          method: req.method,
          path: req.originalUrl,
          origin: originHeader,
          ip: req.ip || req.socket.remoteAddress,
        });
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      next();
      return;
    }

    const rawReferer = req.headers.referer;
    if (rawReferer !== undefined) {
      const refererHeader = Array.isArray(rawReferer) ? rawReferer[0] : rawReferer;
      const parsedRefererOrigin = parseRefererOrigin(refererHeader);
      if (
        !parsedRefererOrigin ||
        !isOriginAllowed(parsedRefererOrigin, effectiveOrigin, corsOrigins)
      ) {
        logSecurityEvent('csrf.rejected', {
          reason: 'invalid_referer',
          method: req.method,
          path: req.originalUrl,
          ip: req.ip || req.socket.remoteAddress,
        });
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
    }

    next();
  };
}
