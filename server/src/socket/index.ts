import type { Server, Socket } from 'socket.io';
import type http from 'node:http';
import type { AppConfig } from '../config/loadEnv.js';
import { extractCookieValue, type AuthService } from '../middleware/auth.js';
import type { TranscodeJobQueue } from '../services/jobQueue.js';
import { logSecurityEvent } from '../services/securityLog.js';
import type { StreamManager } from '../services/streamManager.js';
import { AppError, isAppError } from '../utils/errors.js';
import { isPlainObject, isUuidV4, normalizeClientIp } from '../utils/validation.js';

export const ADMIN_ROOM = 'admins';
export const VIEWER_ROOM = 'viewers';
export const SESSION_ROOM_PREFIX = 'session:';
export const MAX_SOCKETS_PER_IP = 30;
export const SYNC_REQUEST_THROTTLE_MS = 2000;
export const VIEWER_COUNT_COALESCE_MS = 1000;

type AckFn = (response: { ok: boolean; error?: string; state?: unknown }) => void;

function getSocketClientIp(req: http.IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    // Respect single trusted reverse proxy hop (rightmost entry)
    const parts = forwarded.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) {
      return normalizeClientIp(parts[parts.length - 1]);
    }
  }
  return normalizeClientIp(req.socket.remoteAddress);
}

export interface ViewerCountCoalescer {
  schedule(count: number): void;
  dispose(): void;
}

export function createViewerCountCoalescer(
  io: Server,
  intervalMs = VIEWER_COUNT_COALESCE_MS
): ViewerCountCoalescer {
  let lastEmitAt = 0;
  let pendingCount: number | null = null;
  let timer: NodeJS.Timeout | null = null;

  const emitNow = (count: number) => {
    lastEmitAt = Date.now();
    pendingCount = null;
    io.to(VIEWER_ROOM).to(ADMIN_ROOM).emit('viewers:count', { count });
  };

  return {
    schedule(count: number) {
      const elapsed = Date.now() - lastEmitAt;
      if (elapsed >= intervalMs && !timer) {
        emitNow(count);
        return;
      }
      pendingCount = count;
      if (!timer) {
        const waitMs = Math.max(0, intervalMs - elapsed);
        timer = setTimeout(() => {
          timer = null;
          if (pendingCount !== null) {
            emitNow(pendingCount);
          }
        }, waitMs);
        timer.unref();
      }
    },
    dispose() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingCount = null;
    },
  };
}

export function emitToVerifiedAdmins(
  io: Server,
  auth: AuthService,
  event: string,
  payload?: unknown
): void {
  const room = io.sockets.adapter.rooms.get(ADMIN_ROOM);
  if (!room || room.size === 0) return;

  for (const socketId of Array.from(room)) {
    const socket = io.sockets.sockets.get(socketId);
    if (!socket) continue;

    const jti = typeof socket.data.jti === 'string' ? socket.data.jti : undefined;
    const exp = typeof socket.data.adminExp === 'number' ? socket.data.adminExp : undefined;
    if (!socket.data.isAdmin || !auth.isSessionActive(jti, exp)) {
      socket.data.isAdmin = false;
      socket.emit('admin:unauthorized');
      socket.disconnect(true);
      continue;
    }

    if (payload === undefined) {
      socket.emit(event);
    } else {
      socket.emit(event, payload);
    }
  }
}

export interface SetupSocketDeps {
  config: AppConfig;
  auth: AuthService;
  streamManager: StreamManager;
  jobQueue: TranscodeJobQueue;
  maxConnectionsPerIp?: number;
}

export function setupSocketIO(io: Server, deps: SetupSocketDeps): void {
  const {
    config,
    auth,
    streamManager,
    jobQueue,
    maxConnectionsPerIp = MAX_SOCKETS_PER_IP,
  } = deps;

  const connectionsByIp = new Map<string, number>();

  io.use((socket, next) => {
    const clientIp = getSocketClientIp(socket.request);
    const current = connectionsByIp.get(clientIp) ?? 0;
    if (current >= maxConnectionsPerIp) {
      logSecurityEvent('ws.rate_limited', {
        ip: clientIp,
        limit: maxConnectionsPerIp,
      });
      next(new Error('Too many connections'));
      return;
    }

    connectionsByIp.set(clientIp, current + 1);
    socket.data.clientIp = clientIp;

    let released = false;
    socket.once('disconnect', () => {
      if (released) return;
      released = true;
      const count = connectionsByIp.get(clientIp) ?? 1;
      if (count <= 1) {
        connectionsByIp.delete(clientIp);
      } else {
        connectionsByIp.set(clientIp, count - 1);
      }
    });

    next();
  });

  io.on('connection', (socket: Socket) => {
    try {
      const handshakeAuth = isPlainObject(socket.handshake.auth) ? socket.handshake.auth : undefined;
      const requestedRole = typeof handshakeAuth?.role === 'string' ? handshakeAuth.role : undefined;
      const cookieToken = extractCookieValue(socket.request.headers.cookie, config.cookieName);
      const adminSession = auth.verifyAdminSession(cookieToken);

      const isAdminConnection = requestedRole === 'admin' && adminSession !== null;
      socket.data.isAdmin = isAdminConnection;
      socket.data.adminUser = isAdminConnection
        ? { username: adminSession.username, role: 'admin' }
        : null;
      socket.data.jti = isAdminConnection ? adminSession.jti : null;
      socket.data.adminExp = isAdminConnection ? adminSession.exp : null;

      if (isAdminConnection && adminSession) {
        void socket.join(ADMIN_ROOM);
        void socket.join(`${SESSION_ROOM_PREFIX}${adminSession.jti}`);
        socket.emit('stream:state', streamManager.getSyncPayload(true));
        socket.emit('viewers:count', { count: streamManager.getViewerCount() });

        const activeProgress = jobQueue.getActiveProgress();
        if (activeProgress) {
          socket.emit('transcode:progress', activeProgress);
        }
      } else if (requestedRole === 'admin') {
        logSecurityEvent('ws.admin_unauthorized', {
          ip: socket.data.clientIp,
          reason: 'invalid_session',
        });
        socket.emit('admin:unauthorized');
        setTimeout(() => socket.disconnect(true), 100).unref();
        return;
      } else {
        // Notify existing viewers/admins before joining so the new socket only receives stream:state
        streamManager.addViewer(socket.id);
        void socket.join(VIEWER_ROOM);
        socket.emit('stream:state', streamManager.getSyncPayload(false));
      }

      const verifyActiveAdmin = (): boolean => {
        if (!socket.data.isAdmin) return false;
        const jti = typeof socket.data.jti === 'string' ? socket.data.jti : undefined;
        const exp = typeof socket.data.adminExp === 'number' ? socket.data.adminExp : undefined;
        if (!auth.isSessionActive(jti, exp)) {
          socket.data.isAdmin = false;
          socket.emit('admin:unauthorized');
          setTimeout(() => socket.disconnect(true), 50).unref();
          return false;
        }
        return true;
      };

      // Per-socket throttled viewer resync request (max 1 per 2s)
      let lastSyncRequestAt = 0;
      socket.on('stream:request-sync', () => {
        const now = Date.now();
        if (now - lastSyncRequestAt < SYNC_REQUEST_THROTTLE_MS) {
          return;
        }
        lastSyncRequestAt = now;
        const includeOffline = socket.data.isAdmin ? verifyActiveAdmin() : false;
        socket.emit('stream:sync', streamManager.getSyncPayload(includeOffline));
      });

      const handleAdminAction = (eventName: string, action: () => unknown, ack?: unknown) => {
        const safeAck = typeof ack === 'function' ? (ack as AckFn) : undefined;
        if (!verifyActiveAdmin()) {
          logSecurityEvent('ws.admin_unauthorized', {
            ip: socket.data.clientIp,
            action: eventName,
          });
          safeAck?.({ ok: false, error: 'Unauthorized' });
          return;
        }

        try {
          const state = action();
          logSecurityEvent(`ws.${eventName}`, {
            username: socket.data.adminUser?.username,
          });
          safeAck?.({ ok: true, state });
        } catch (err) {
          if (isAppError(err)) {
            safeAck?.({ ok: false, error: err.message });
          } else {
            console.error(`[Socket] Unexpected error in ${eventName}:`, err);
            safeAck?.({ ok: false, error: 'Action failed' });
          }
        }
      };

      socket.on('admin:load-video', (payload: unknown, ack?: unknown) => {
        handleAdminAction(
          'admin:load-video',
          () => {
            if (!isPlainObject(payload) || !isUuidV4(payload.videoId)) {
              throw new AppError('A valid videoId (UUID v4) is required.', 400);
            }
            if (payload.startLive !== undefined && typeof payload.startLive !== 'boolean') {
              throw new AppError('startLive must be a boolean.', 400);
            }
            return streamManager.loadVideo(payload.videoId, payload.startLive ?? false);
          },
          ack
        );
      });

      socket.on('admin:go-live', (payload: unknown, ack?: unknown) => {
        handleAdminAction(
          'admin:go-live',
          () => {
            if (payload !== undefined && payload !== null && !isPlainObject(payload)) {
              throw new AppError('Invalid payload.', 400);
            }
            const videoId = isPlainObject(payload) ? payload.videoId : undefined;
            if (videoId !== undefined && !isUuidV4(videoId)) {
              throw new AppError('Invalid videoId (UUID v4).', 400);
            }
            return streamManager.goLive(videoId);
          },
          ack
        );
      });

      socket.on('admin:pause', (_payload: unknown, ack?: unknown) => {
        handleAdminAction('admin:pause', () => streamManager.pause(), ack);
      });

      socket.on('admin:resume', (_payload: unknown, ack?: unknown) => {
        handleAdminAction('admin:resume', () => streamManager.resume(), ack);
      });

      socket.on('admin:seek', (payload: unknown, ack?: unknown) => {
        handleAdminAction(
          'admin:seek',
          () => {
            if (
              !isPlainObject(payload) ||
              typeof payload.position !== 'number' ||
              !Number.isFinite(payload.position) ||
              payload.position < 0
            ) {
              throw new AppError('Non-negative numeric position is required.', 400);
            }
            return streamManager.seek(payload.position);
          },
          ack
        );
      });

      socket.on('admin:restart', (_payload: unknown, ack?: unknown) => {
        handleAdminAction('admin:restart', () => streamManager.restart(), ack);
      });

      socket.on('admin:end-stream', (_payload: unknown, ack?: unknown) => {
        handleAdminAction('admin:end-stream', () => streamManager.endStream(), ack);
      });

      socket.on('admin:update-settings', (payload: unknown, ack?: unknown) => {
        handleAdminAction(
          'admin:update-settings',
          () => {
            if (!isPlainObject(payload)) {
              throw new AppError('Invalid settings payload.', 400);
            }
            const { streamTitle, streamDescription, loopVideo } = payload;
            if (
              streamTitle !== undefined &&
              (typeof streamTitle !== 'string' || streamTitle.length > 160)
            ) {
              throw new AppError('streamTitle must be a string up to 160 characters.', 400);
            }
            if (
              streamDescription !== undefined &&
              (typeof streamDescription !== 'string' || streamDescription.length > 2000)
            ) {
              throw new AppError('streamDescription must be a string up to 2000 characters.', 400);
            }
            if (loopVideo !== undefined && typeof loopVideo !== 'boolean') {
              throw new AppError('loopVideo must be a boolean.', 400);
            }
            return streamManager.updateSettings({
              streamTitle,
              streamDescription,
              loopVideo,
            });
          },
          ack
        );
      });

      socket.on('disconnect', () => {
        if (!socket.data.isAdmin) {
          streamManager.removeViewer(socket.id);
        }
      });
    } catch (err) {
      console.error('[Socket] Unexpected error in connection handler:', err);
      socket.disconnect(true);
    }
  });
}
