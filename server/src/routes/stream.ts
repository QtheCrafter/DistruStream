import { Router, type Response } from 'express';
import type { AppConfig } from '../config/loadEnv.js';
import type { AuthService } from '../middleware/auth.js';
import { logSecurityEvent } from '../services/securityLog.js';
import type { StreamManager } from '../services/streamManager.js';
import { isAppError } from '../utils/errors.js';
import { isPlainObject, isUuidV4 } from '../utils/validation.js';

export interface StreamRouterDeps {
  config: AppConfig;
  auth: AuthService;
  streamManager: StreamManager;
}

function sendActionError(res: Response, err: unknown, fallback: string): void {
  if (isAppError(err)) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  console.error('[Stream] Unexpected error:', err);
  res.status(500).json({ error: fallback });
}

export function createStreamRouter(deps: StreamRouterDeps): Router {
  const { config, auth, streamManager } = deps;
  const router = Router();

  // Public stream state endpoint (authenticated admin also receives offline staged video preview)
  router.get('/', (req, res) => {
    const token = req.cookies?.[config.cookieName] as string | undefined;
    const isAdmin = auth.verifyAdminSession(token) !== null;
    res.json(streamManager.getSyncPayload(isAdmin));
  });

  router.post('/load', auth.requireAdmin, (req, res) => {
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Invalid request body.' });
      return;
    }
    const { videoId, startLive } = req.body;
    if (!isUuidV4(videoId)) {
      res.status(400).json({ error: 'A valid videoId (UUID v4) is required.' });
      return;
    }
    if (startLive !== undefined && typeof startLive !== 'boolean') {
      res.status(400).json({ error: 'startLive must be a boolean.' });
      return;
    }
    try {
      const state = streamManager.loadVideo(videoId, startLive ?? false);
      logSecurityEvent('stream.load', {
        username: req.admin?.username,
        videoId,
        startLive: startLive ?? false,
      });
      res.json(state);
    } catch (err) {
      sendActionError(res, err, 'Failed to load video.');
    }
  });

  router.post('/go-live', auth.requireAdmin, (req, res) => {
    if (req.body !== undefined && !isPlainObject(req.body)) {
      res.status(400).json({ error: 'Invalid request body.' });
      return;
    }
    const body = isPlainObject(req.body) ? req.body : {};
    const { videoId } = body;
    if (videoId !== undefined && !isUuidV4(videoId)) {
      res.status(400).json({ error: 'Invalid videoId (UUID v4).' });
      return;
    }
    try {
      const state = streamManager.goLive(videoId);
      logSecurityEvent('stream.go_live', {
        username: req.admin?.username,
        videoId: state.activeVideoId,
      });
      res.json(state);
    } catch (err) {
      sendActionError(res, err, 'Failed to go live.');
    }
  });

  router.post('/pause', auth.requireAdmin, (req, res) => {
    try {
      const state = streamManager.pause();
      logSecurityEvent('stream.pause', { username: req.admin?.username });
      res.json(state);
    } catch (err) {
      sendActionError(res, err, 'Failed to pause stream.');
    }
  });

  router.post('/resume', auth.requireAdmin, (req, res) => {
    try {
      const state = streamManager.resume();
      logSecurityEvent('stream.resume', { username: req.admin?.username });
      res.json(state);
    } catch (err) {
      sendActionError(res, err, 'Failed to resume stream.');
    }
  });

  router.post('/seek', auth.requireAdmin, (req, res) => {
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Invalid request body.' });
      return;
    }
    const { position } = req.body;
    if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
      res.status(400).json({ error: 'Non-negative numeric position (in seconds) is required.' });
      return;
    }
    try {
      const state = streamManager.seek(position);
      logSecurityEvent('stream.seek', {
        username: req.admin?.username,
        position: state.playbackPosition,
      });
      res.json(state);
    } catch (err) {
      sendActionError(res, err, 'Failed to seek.');
    }
  });

  router.post('/restart', auth.requireAdmin, (req, res) => {
    try {
      const state = streamManager.restart();
      logSecurityEvent('stream.restart', { username: req.admin?.username });
      res.json(state);
    } catch (err) {
      sendActionError(res, err, 'Failed to restart stream.');
    }
  });

  router.post('/end', auth.requireAdmin, (req, res) => {
    const state = streamManager.endStream();
    logSecurityEvent('stream.end', { username: req.admin?.username });
    res.json(state);
  });

  router.patch('/settings', auth.requireAdmin, (req, res) => {
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Invalid request body.' });
      return;
    }
    const { streamTitle, streamDescription, loopVideo } = req.body;
    if (streamTitle !== undefined) {
      if (typeof streamTitle !== 'string') {
        res.status(400).json({ error: 'streamTitle must be a string.' });
        return;
      }
      if (streamTitle.length > 160) {
        res.status(400).json({ error: 'streamTitle must be at most 160 characters.' });
        return;
      }
    }
    if (streamDescription !== undefined) {
      if (typeof streamDescription !== 'string') {
        res.status(400).json({ error: 'streamDescription must be a string.' });
        return;
      }
      if (streamDescription.length > 2000) {
        res.status(400).json({ error: 'streamDescription must be at most 2000 characters.' });
        return;
      }
    }
    if (loopVideo !== undefined && typeof loopVideo !== 'boolean') {
      res.status(400).json({ error: 'loopVideo must be a boolean.' });
      return;
    }

    const state = streamManager.updateSettings({
      streamTitle,
      streamDescription,
      loopVideo,
    });
    logSecurityEvent('stream.settings', {
      username: req.admin?.username,
      loopVideo: state.loopVideo,
    });
    res.json(state);
  });

  return router;
}
