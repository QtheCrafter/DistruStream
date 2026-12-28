import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import multer from 'multer';
import path from 'node:path';
import { Server as SocketIOServer } from 'socket.io';
import type { AppConfig } from './config/loadEnv.js';
import { serializeVideoForAdmin, type DatabaseInstance } from './db/database.js';
import { createAuthService, hasAuthCookie } from './middleware/auth.js';
import {
  createCsrfMiddleware,
  getEffectiveOriginFromIncoming,
  isOriginAllowed,
} from './middleware/csrf.js';
import { createAuthRouter, LoginRateLimiter } from './routes/auth.js';
import { createStreamRouter } from './routes/stream.js';
import { createVideosRouter } from './routes/videos.js';
import { TranscodeJobQueue, type JobQueueMediaOps } from './services/jobQueue.js';
import { logSecurityEvent } from './services/securityLog.js';
import { StreamManager } from './services/streamManager.js';
import {
  createViewerCountCoalescer,
  emitToVerifiedAdmins,
  SESSION_ROOM_PREFIX,
  setupSocketIO,
  VIEWER_ROOM,
} from './socket/index.js';
import { isAppError } from './utils/errors.js';
import { parseOriginHeader } from './utils/validation.js';

export const SECURITY_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'";

export const ALLOWED_HLS_EXTENSIONS = new Set(['.m3u8', '.ts', '.jpg', '.jpeg']);

export interface CreateServerAppOptions {
  config: AppConfig;
  dbInstance: DatabaseInstance;
  mediaOps?: JobQueueMediaOps;
  rateLimiter?: LoginRateLimiter;
  maxConcurrentUploads?: number;
  minFreeDiskBytes?: number;
  maxConnectionsPerIp?: number;
  viewerCountCoalesceMs?: number;
}

export interface ServerAppInstance {
  app: express.Express;
  server: http.Server;
  io: SocketIOServer;
  streamManager: StreamManager;
  jobQueue: TranscodeJobQueue;
  rateLimiter: LoginRateLimiter;
  startBackgroundServices: () => void;
  gracefulShutdown: (signal?: string) => Promise<void>;
}

export function createServerApp(options: CreateServerAppOptions): ServerAppInstance {
  const { config, dbInstance } = options;
  const app = express();
  const server = http.createServer(app);

  // Align HTTP timeouts with reverse proxy and long-running uploads
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000; // Must be > keepAliveTimeout in Node.js
  server.requestTimeout = 3_600_000; // Allow up to 1h for multi-GB uploads on slow links

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Global security headers on all responses (API, /hls/, SPA, errors)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', SECURITY_CSP);
    next();
  });

  if (config.corsOrigins.length > 0) {
    app.use(
      cors({
        origin: config.corsOrigins,
        credentials: true,
        allowedHeaders: ['Content-Type', 'X-Requested-With'],
      })
    );
  }

  app.use(cookieParser());
  app.use(express.json({ limit: '64kb' }));

  const auth = createAuthService(config, dbInstance.sessionRepo);
  const rateLimiter = options.rateLimiter ?? new LoginRateLimiter();
  const streamManager = new StreamManager(dbInstance.streamRepo, dbInstance.videoRepo);
  const jobQueue = new TranscodeJobQueue(config, dbInstance.videoRepo, options.mediaOps);

  const io = new SocketIOServer(server, {
    maxHttpBufferSize: 16 * 1024,
    cors:
      config.corsOrigins.length > 0
        ? {
            origin: config.corsOrigins,
            credentials: true,
            allowedHeaders: ['Content-Type', 'X-Requested-With'],
          }
        : undefined,
    allowRequest: (req, callback) => {
      const effectiveOrigin = getEffectiveOriginFromIncoming(req);
      const rawOrigin = req.headers.origin;
      if (rawOrigin !== undefined) {
        const parsedOrigin = parseOriginHeader(
          Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin
        );
        if (!parsedOrigin || !isOriginAllowed(parsedOrigin, effectiveOrigin, config.corsOrigins)) {
          logSecurityEvent('ws.origin_rejected', {
            reason: 'invalid_origin',
            origin: Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin,
          });
          callback('Origin not allowed', false);
          return;
        }
        callback(null, true);
        return;
      }

      if (hasAuthCookie(req.headers.cookie)) {
        logSecurityEvent('ws.origin_rejected', {
          reason: 'missing_origin_with_auth_cookie',
        });
        callback('Origin required for authenticated sessions', false);
        return;
      }

      callback(null, true);
    },
    pingInterval: 20_000,
    pingTimeout: 20_000,
  });

  const viewerCountCoalescer = createViewerCountCoalescer(io, options.viewerCountCoalesceMs);

  setupSocketIO(io, {
    config,
    auth,
    streamManager,
    jobQueue,
    maxConnectionsPerIp: options.maxConnectionsPerIp,
  });

  const emitAdminVerified = (event: string, payload?: unknown) => {
    emitToVerifiedAdmins(io, auth, event, payload);
  };

  // Healthcheck endpoint with SQLite liveness check and zero video table queries
  app.get('/api/health', (_req, res) => {
    if (!dbInstance.ping()) {
      res.status(503).json({ ok: false });
      return;
    }
    res.json({
      ok: true,
      streamStatus: streamManager.getStatus(),
      viewerCount: streamManager.getViewerCount(),
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  // CSRF protection on all state-changing /api/* routes
  app.use('/api', createCsrfMiddleware(config.corsOrigins));

  app.use(
    '/api/auth',
    createAuthRouter({
      config,
      auth,
      rateLimiter,
      onSessionRevoked: (jti) => {
        io.in(`${SESSION_ROOM_PREFIX}${jti}`).disconnectSockets(true);
      },
    })
  );

  app.use(
    '/api/stream',
    createStreamRouter({
      config,
      auth,
      streamManager,
    })
  );

  app.use(
    '/api/videos',
    createVideosRouter({
      config,
      auth,
      videoRepo: dbInstance.videoRepo,
      jobQueue,
      streamManager,
      onVideoListChanged: () => {
        emitAdminVerified('videos:refresh');
      },
      maxConcurrentUploads: options.maxConcurrentUploads,
      minFreeDiskBytes: options.minFreeDiskBytes,
    })
  );

  // Serve HLS playlists, segments, and thumbnails with strict extension allowlist & dotfile/traversal denial
  app.use('/hls', (req, res, next) => {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(req.path);
    } catch {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const segments = decodedPath.split('/').filter(Boolean);
    if (segments.some((seg) => seg.startsWith('.') || seg === '..')) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const ext = path.extname(decodedPath).toLowerCase();
    if (!ALLOWED_HLS_EXTENSIONS.has(ext)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  app.use(
    '/hls',
    express.static(config.hlsDir, {
      dotfiles: 'ignore',
      index: false,
      setHeaders: (res, filePath) => {
        const lower = filePath.toLowerCase();
        if (lower.endsWith('.m3u8')) {
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else if (lower.endsWith('.ts')) {
          res.setHeader('Content-Type', 'video/mp2t');
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
          res.setHeader('Cache-Control', 'public, max-age=86400');
        }
      },
    })
  );

  // Serve built React SPA if present
  if (fs.existsSync(config.clientDistDir)) {
    const assetsDir = path.join(config.clientDistDir, 'assets');
    if (fs.existsSync(assetsDir)) {
      app.use(
        '/assets',
        express.static(assetsDir, {
          immutable: true,
          maxAge: '1y',
          fallthrough: true,
        })
      );
      app.use('/assets', (_req, res) => {
        res.status(404).end();
      });
    }

    app.use(
      express.static(config.clientDistDir, {
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );

    app.get('*', (req, res, next) => {
      const lowerPath = req.path.toLowerCase();
      if (
        lowerPath === '/api' ||
        lowerPath.startsWith('/api/') ||
        lowerPath === '/hls' ||
        lowerPath.startsWith('/hls/') ||
        lowerPath === '/socket.io' ||
        lowerPath.startsWith('/socket.io/') ||
        lowerPath === '/assets' ||
        lowerPath.startsWith('/assets/')
      ) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(config.clientDistDir, 'index.html'));
    });
  }

  // Express error handler (never leaks stacks or internal details)
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (err instanceof multer.MulterError) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        res.status(status).json({
          error:
            err.code === 'LIMIT_FILE_SIZE'
              ? 'Uploaded file exceeds maximum allowed size.'
              : 'Invalid upload request.',
        });
        return;
      }

      const bodyErr = err as { type?: string; status?: number; statusCode?: number } | null;
      if (
        err instanceof SyntaxError &&
        (bodyErr?.type === 'entity.parse.failed' || bodyErr?.status === 400)
      ) {
        res.status(400).json({ error: 'Invalid JSON payload' });
        return;
      }

      if (bodyErr?.type === 'entity.too.large' || bodyErr?.status === 413) {
        res.status(413).json({ error: 'Request payload too large' });
        return;
      }

      if (isAppError(err)) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }

      console.error('[Server] Unhandled error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  );

  const startBackgroundServices = () => {
    streamManager.init({
      onStateChange: (publicPayload, adminPayload) => {
        io.to(VIEWER_ROOM).emit('stream:state', publicPayload);
        emitAdminVerified('stream:state', adminPayload);
      },
      onHeartbeat: (publicPayload, adminPayload) => {
        io.to(VIEWER_ROOM).emit('stream:sync', publicPayload);
        emitAdminVerified('stream:sync', adminPayload);
      },
      onViewerCountChange: (count) => {
        viewerCountCoalescer.schedule(count);
      },
    });

    jobQueue.init({
      onVideoUpdated: (video) => {
        streamManager.invalidateVideoCache(video.id);
        emitAdminVerified('video:updated', serializeVideoForAdmin(video));
      },
      onProgress: (payload) => {
        emitAdminVerified('transcode:progress', payload);
      },
    });
  };

  let shutdownPromise: Promise<void> | null = null;
  const gracefulShutdown = (signal?: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (signal) {
        console.log(`[DistruStream] Received ${signal}; shutting down cleanly...`);
      }

      viewerCountCoalescer.dispose();
      rateLimiter.dispose();
      streamManager.shutdown();

      await jobQueue.shutdown();

      await new Promise<void>((resolve) => {
        const ioTimer = setTimeout(resolve, 3000);
        ioTimer.unref();
        io.close(() => {
          clearTimeout(ioTimer);
          resolve();
        });
      });

      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 5000);
        forceTimer.unref();

        server.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        server.closeIdleConnections?.();
      });

      dbInstance.close();
    })();
    return shutdownPromise;
  };

  return {
    app,
    server,
    io,
    streamManager,
    jobQueue,
    rateLimiter,
    startBackgroundServices,
    gracefulShutdown,
  };
}
