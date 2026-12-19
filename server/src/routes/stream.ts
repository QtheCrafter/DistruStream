import { Router } from 'express';
import { requireAdmin, verifyAdminToken } from '../middleware/auth.js';
import { env } from '../config/env.js';
import { streamManager } from '../services/streamManager.js';

const router = Router();

// Public stream state endpoint (if called by authenticated admin, also includes offline selected video preview info)
router.get('/', (req, res) => {
  const token = req.cookies?.[env.cookieName] as string | undefined;
  const isAdmin = verifyAdminToken(token) !== null;
  res.json(streamManager.getSyncPayload(isAdmin));
});

// Admin broadcast control endpoints
router.post('/load', requireAdmin, (req, res) => {
  const { videoId, startLive } = req.body as { videoId?: unknown; startLive?: unknown };
  if (typeof videoId !== 'string' || !videoId) {
    res.status(400).json({ error: 'videoId is required.' });
    return;
  }
  try {
    const state = streamManager.loadVideo(videoId, Boolean(startLive));
    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to load video.' });
  }
});

router.post('/go-live', requireAdmin, (req, res) => {
  const { videoId } = req.body as { videoId?: unknown };
  try {
    const state = streamManager.goLive(typeof videoId === 'string' ? videoId : undefined);
    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to go live.' });
  }
});

router.post('/pause', requireAdmin, (_req, res) => {
  try {
    const state = streamManager.pause();
    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to pause stream.' });
  }
});

router.post('/resume', requireAdmin, (_req, res) => {
  try {
    const state = streamManager.resume();
    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to resume stream.' });
  }
});

router.post('/seek', requireAdmin, (req, res) => {
  const { position } = req.body as { position?: unknown };
  if (typeof position !== 'number' || !Number.isFinite(position)) {
    res.status(400).json({ error: 'Numeric position (in seconds) is required.' });
    return;
  }
  try {
    const state = streamManager.seek(position);
    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to seek.' });
  }
});

router.post('/restart', requireAdmin, (_req, res) => {
  try {
    const state = streamManager.restart();
    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to restart stream.' });
  }
});

router.post('/end', requireAdmin, (_req, res) => {
  const state = streamManager.endStream();
  res.json(state);
});

router.patch('/settings', requireAdmin, (req, res) => {
  const { streamTitle, streamDescription, loopVideo } = req.body as {
    streamTitle?: unknown;
    streamDescription?: unknown;
    loopVideo?: unknown;
  };

  const state = streamManager.updateSettings({
    streamTitle: typeof streamTitle === 'string' ? streamTitle : undefined,
    streamDescription: typeof streamDescription === 'string' ? streamDescription : undefined,
    loopVideo: typeof loopVideo === 'boolean' ? loopVideo : undefined,
  });

  res.json(state);
});

export default router;
