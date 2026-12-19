import { Router, type Request, type Response } from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { env } from '../config/env.js';
import { videoRepo } from '../db/database.js';
import { requireAdmin } from '../middleware/auth.js';
import { jobQueue } from '../services/jobQueue.js';
import { streamManager } from '../services/streamManager.js';
import type { VideoRecord } from '../types/index.js';

const ALLOWED_EXTENSIONS = new Set(['.mp4', '.mkv', '.mov', '.webm']);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, env.uploadsDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.mp4';
    cb(null, `${uuidv4()}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: env.maxUploadSizeBytes,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      cb(new Error('Unsupported video format. Allowed formats: MP4, MKV, MOV, WebM.'));
      return;
    }
    cb(null, true);
  },
});

function serializeVideoForAdmin(video: VideoRecord) {
  return {
    ...video,
    hlsUrl: video.hlsPath ? `/hls/${video.hlsPath}` : null,
    thumbnailUrl: video.thumbnailPath ? `/hls/${video.thumbnailPath}` : null,
  };
}

export function createVideosRouter(onVideoListChanged: () => void): Router {
  const router = Router();

  router.use(requireAdmin);

  router.get('/', (_req, res) => {
    const videos = videoRepo.findAll().map(serializeVideoForAdmin);
    res.json({
      videos,
      activeProgress: jobQueue.getActiveProgress(),
      deleteRawAfterTranscode: env.deleteRawAfterTranscode,
    });
  });

  router.post('/upload', (req: Request, res: Response) => {
    let savedFilePath: string | null = null;
    let aborted = false;

    req.on('aborted', () => {
      aborted = true;
      if (savedFilePath) {
        void fs.rm(savedFilePath, { force: true }).catch(() => {});
      }
    });

    upload.single('video')(req, res, async (err: unknown) => {
      if (err) {
        if (req.file?.path) {
          await fs.rm(req.file.path, { force: true }).catch(() => {});
        }
        const message = err instanceof Error ? err.message : 'File upload failed.';
        res.status(400).json({ error: message });
        return;
      }

      if (!req.file) {
        res.status(400).json({ error: 'No video file provided.' });
        return;
      }

      savedFilePath = req.file.path;

      if (aborted) {
        await fs.rm(savedFilePath, { force: true }).catch(() => {});
        return;
      }

      const rawTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const fallbackTitle = path.basename(
        req.file.originalname,
        path.extname(req.file.originalname)
      );
      const title = (rawTitle || fallbackTitle || 'Untitled Video').slice(0, 160);
      const videoId = uuidv4();

      const record = videoRepo.create({
        id: videoId,
        title,
        originalFilename: req.file.originalname,
        rawFilePath: req.file.path,
        fileSizeBytes: req.file.size,
      });

      onVideoListChanged();
      jobQueue.enqueue();

      res.status(201).json({ video: serializeVideoForAdmin(record) });
    });
  });

  router.patch('/:id', (req, res) => {
    const { id } = req.params;
    const { title } = req.body as { title?: unknown };
    if (typeof title !== 'string' || !title.trim()) {
      res.status(400).json({ error: 'Title must be a non-empty string.' });
      return;
    }

    const updated = videoRepo.updateTitle(id, title.trim().slice(0, 160));
    if (!updated) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }

    onVideoListChanged();
    res.json({ video: serializeVideoForAdmin(updated) });
  });

  router.post('/:id/retry', async (req, res) => {
    const { id } = req.params;
    const video = videoRepo.findById(id);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }
    if (video.status !== 'failed') {
      res.status(400).json({ error: 'Only failed videos can be retried.' });
      return;
    }
    if (!video.rawFilePath) {
      res.status(400).json({ error: 'Original source file is no longer on disk.' });
      return;
    }

    try {
      await fs.access(video.rawFilePath);
    } catch {
      res.status(400).json({ error: 'Original source file could not be found on disk.' });
      return;
    }

    const updated = videoRepo.updateStatus(id, 'queued', null);
    onVideoListChanged();
    jobQueue.enqueue();

    res.json({ video: updated ? serializeVideoForAdmin(updated) : null });
  });

  router.delete('/:id', async (req, res) => {
    const { id } = req.params;
    const video = videoRepo.findById(id);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }

    // Cancel active transcode if currently processing this video
    jobQueue.cancelIfActive(id);

    // End stream cleanly if deleting the currently loaded/live video
    streamManager.handleVideoDeleted(id);

    // Delete DB record first
    videoRepo.delete(id);

    // Clean up HLS output directory and raw upload file
    const hlsOutputDir = path.join(env.hlsDir, id);
    await fs.rm(hlsOutputDir, { recursive: true, force: true }).catch((err) => {
      console.warn(`[Videos] Failed to remove HLS dir ${hlsOutputDir}:`, err);
    });

    if (video.rawFilePath) {
      await fs.rm(video.rawFilePath, { force: true }).catch((err) => {
        console.warn(`[Videos] Failed to remove raw file ${video.rawFilePath}:`, err);
      });
    }

    onVideoListChanged();
    res.json({ deleted: true, id });
  });

  return router;
}
