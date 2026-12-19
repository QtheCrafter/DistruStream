import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Server as SocketIOServer } from 'socket.io';
import { env } from './config/env.js';
import { closeDatabase } from './db/database.js';
import authRouter from './routes/auth.js';
import streamRouter from './routes/stream.js';
import { createVideosRouter } from './routes/videos.js';
import { jobQueue } from './services/jobQueue.js';
import { streamManager } from './services/streamManager.js';
import { ADMIN_ROOM, setupSocketIO, VIEWER_ROOM } from './socket/index.js';

const app = express();
const server = http.createServer(app);

// Trust single Nginx reverse proxy hop
app.set('trust proxy', 1);

const corsOrigins = env.corsOrigin
  ? env.corsOrigin.split(',').map((o) => o.trim()).filter(Boolean)
  : undefined;

if (corsOrigins && corsOrigins.length > 0) {
  app.use(
    cors({
      origin: corsOrigins,
      credentials: true,
    })
  );
}

app.use(cookieParser());
app.use(express.json({ limit: '2mb' }));

const io = new SocketIOServer(server, {
  cors: corsOrigins
    ? {
        origin: corsOrigins,
        credentials: true,
      }
    : undefined,
  pingInterval: 20000,
  pingTimeout: 20000,
});

// Wire Socket.IO handlers
setupSocketIO(io);

// Wire StreamManager broadcasts
streamManager.init({
  onStateChange: () => {
    io.to(VIEWER_ROOM).emit('stream:state', streamManager.getSyncPayload(false));
    io.to(ADMIN_ROOM).emit('stream:state', streamManager.getSyncPayload(true));
  },
  onHeartbeat: () => {
    io.to(VIEWER_ROOM).emit('stream:sync', streamManager.getSyncPayload(false));
    io.to(ADMIN_ROOM).emit('stream:sync', streamManager.getSyncPayload(true));
  },
  onViewerCountChange: (count) => {
    io.emit('viewers:count', { count });
  },
});

// Wire JobQueue broadcasts to admin dashboard
jobQueue.init({
  onVideoUpdated: (video) => {
    io.to(ADMIN_ROOM).emit('video:updated', {
      ...video,
      hlsUrl: video.hlsPath ? `/hls/${video.hlsPath}` : null,
      thumbnailUrl: video.thumbnailPath ? `/hls/${video.thumbnailPath}` : null,
    });
  },
  onProgress: (payload) => {
    io.to(ADMIN_ROOM).emit('transcode:progress', payload);
  },
});

// Healthcheck endpoint for Docker & monitoring
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptimeSeconds: Math.floor(process.uptime()),
    streamStatus: streamManager.getSyncPayload().status,
    viewerCount: streamManager.getViewerCount(),
  });
});

// REST API routes
app.use('/api/auth', authRouter);
app.use('/api/stream', streamRouter);
app.use(
  '/api/videos',
  createVideosRouter(() => {
    io.to(ADMIN_ROOM).emit('videos:refresh');
  })
);

// Serve HLS playlists, segments, and thumbnails (fallback for local dev; served directly by Nginx in production)
app.use(
  '/hls',
  express.static(env.hlsDir, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.m3u8')) {
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (filePath.endsWith('.ts')) {
        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (filePath.endsWith('.jpg') || filePath.endsWith('.jpeg')) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      }
    },
  })
);

// Serve built React SPA in production / Docker container
if (fs.existsSync(env.clientDistDir)) {
  app.use(
    express.static(env.clientDistDir, {
      index: false,
      maxAge: '1y',
      immutable: true,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );

  // SPA client-side route fallback
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/hls/') || req.path.startsWith('/socket.io/')) {
      next();
      return;
    }
    res.sendFile(path.join(env.clientDistDir, 'index.html'));
  });
}

// Express error handler
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[Server] Unhandled error:', err);
  res.status(500).json({
    error: env.isProd
      ? 'Internal server error'
      : err instanceof Error
        ? err.message
        : 'Internal server error',
  });
});

server.listen(env.port, env.host, () => {
  console.log(`[DistruStream] Listening on http://${env.host}:${env.port} (${env.nodeEnv})`);
  console.log(`[DistruStream] Data dirs -> db: ${env.dbPath}, uploads: ${env.uploadsDir}, hls: ${env.hlsDir}`);
});

function gracefulShutdown(signal: string): void {
  console.log(`[DistruStream] Received ${signal}; shutting down cleanly...`);
  jobQueue.shutdown();
  streamManager.shutdown();
  io.close();
  server.close(() => {
    closeDatabase();
    process.exit(0);
  });

  setTimeout(() => {
    closeDatabase();
    process.exit(1);
  }, 8000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
