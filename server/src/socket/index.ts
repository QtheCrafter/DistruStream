import type { Server, Socket } from 'socket.io';
import { env } from '../config/env.js';
import { extractCookieValue, verifyAdminToken } from '../middleware/auth.js';
import { jobQueue } from '../services/jobQueue.js';
import { streamManager } from '../services/streamManager.js';

export const ADMIN_ROOM = 'admins';
export const VIEWER_ROOM = 'viewers';

type AckFn = (response: { ok: boolean; error?: string; state?: unknown }) => void;

export function setupSocketIO(io: Server): void {
  io.on('connection', (socket: Socket) => {
    const requestedRole = (socket.handshake.auth as { role?: string } | undefined)?.role;
    const cookieToken = extractCookieValue(socket.request.headers.cookie, env.cookieName);
    const adminUser = verifyAdminToken(cookieToken);

    const isAdminConnection = requestedRole === 'admin' && adminUser !== null;
    socket.data.isAdmin = isAdminConnection;
    socket.data.adminUser = isAdminConnection ? adminUser : null;

    if (isAdminConnection) {
      void socket.join(ADMIN_ROOM);
      socket.emit('stream:state', streamManager.getSyncPayload(true));
      socket.emit('viewers:count', { count: streamManager.getViewerCount() });

      const activeProgress = jobQueue.getActiveProgress();
      if (activeProgress) {
        socket.emit('transcode:progress', activeProgress);
      }
    } else {
      // If client asked for admin role without valid auth, notify cleanly and do not grant admin controls
      if (requestedRole === 'admin') {
        socket.emit('admin:unauthorized');
      } else {
        void socket.join(VIEWER_ROOM);
        streamManager.addViewer(socket.id);
        socket.emit('stream:state', streamManager.getSyncPayload(false));
        socket.emit('viewers:count', { count: streamManager.getViewerCount() });
      }
    }

    // Viewer resync request
    socket.on('stream:request-sync', () => {
      socket.emit('stream:sync', streamManager.getSyncPayload(Boolean(socket.data.isAdmin)));
    });

    // Helper guard for all authenticated admin Socket.IO control events
    const handleAdminAction = (action: () => unknown, ack?: AckFn) => {
      if (!socket.data.isAdmin) {
        ack?.({ ok: false, error: 'Unauthorized' });
        return;
      }
      try {
        const state = action();
        ack?.({ ok: true, state });
      } catch (err) {
        ack?.({
          ok: false,
          error: err instanceof Error ? err.message : 'Action failed',
        });
      }
    };

    socket.on('admin:load-video', (payload: { videoId?: string; startLive?: boolean }, ack?: AckFn) => {
      handleAdminAction(() => {
        if (!payload?.videoId) throw new Error('videoId is required');
        return streamManager.loadVideo(payload.videoId, Boolean(payload.startLive));
      }, ack);
    });

    socket.on('admin:go-live', (payload: { videoId?: string } | undefined, ack?: AckFn) => {
      handleAdminAction(() => streamManager.goLive(payload?.videoId), ack);
    });

    socket.on('admin:pause', (_payload: unknown, ack?: AckFn) => {
      handleAdminAction(() => streamManager.pause(), ack);
    });

    socket.on('admin:resume', (_payload: unknown, ack?: AckFn) => {
      handleAdminAction(() => streamManager.resume(), ack);
    });

    socket.on('admin:seek', (payload: { position?: number }, ack?: AckFn) => {
      handleAdminAction(() => {
        if (typeof payload?.position !== 'number') throw new Error('position is required');
        return streamManager.seek(payload.position);
      }, ack);
    });

    socket.on('admin:restart', (_payload: unknown, ack?: AckFn) => {
      handleAdminAction(() => streamManager.restart(), ack);
    });

    socket.on('admin:end-stream', (_payload: unknown, ack?: AckFn) => {
      handleAdminAction(() => streamManager.endStream(), ack);
    });

    socket.on(
      'admin:update-settings',
      (
        payload: { streamTitle?: string; streamDescription?: string; loopVideo?: boolean },
        ack?: AckFn
      ) => {
        handleAdminAction(() => streamManager.updateSettings(payload || {}), ack);
      }
    );

    socket.on('disconnect', () => {
      if (!socket.data.isAdmin) {
        streamManager.removeViewer(socket.id);
      }
    });
  });
}
