import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import multer from 'multer';
import path from 'node:path';
import type { AppConfig } from '../config/loadEnv.js';
import { serializeVideoForAdmin, type VideoRepo } from '../db/database.js';
import type { AuthService } from '../middleware/auth.js';
import type { TranscodeJobQueue } from '../services/jobQueue.js';
import { logSecurityEvent } from '../services/securityLog.js';
import type { StreamManager } from '../services/streamManager.js';
import { AppError } from '../utils/errors.js';
import {
  ALLOWED_VIDEO_EXTENSIONS,
  assertInsideDir,
  hasAllowedVideoMagicBytes,
  isPlainObject,
  isUuidV4,
  sanitizeOriginalFilename,
} from '../utils/validation.js';

const MAX_CONCURRENT_UPLOADS = 2;
const DEFAULT_MIN_FREE_DISK_BYTES = 512 * 1024 * 1024; // 512 MiB headroom

export interface VideosRouterDeps {
  config: AppConfig;
  auth: AuthService;
  videoRepo: VideoRepo;
  jobQueue: TranscodeJobQueue;
  streamManager: StreamManager;
  onVideoListChanged: () => void;
  maxConcurrentUploads?: number;
  minFreeDiskBytes?: number;
}

export function createVideosRouter(deps: VideosRouterDeps): Router {
  const {
    config,
    auth,
    videoRepo,
    jobQueue,
    streamManager,
    onVideoListChanged,
    maxConcurrentUploads = MAX_CONCURRENT_UPLOADS,
    minFreeDiskBytes = DEFAULT_MIN_FREE_DISK_BYTES,
  } = deps;

  const router = Router();
  const uploadPaths = new WeakMap<Request, string>();
  let activeUploads = 0;

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, config.uploadsDir);
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
        cb(
          new AppError('Unsupported video format. Allowed formats: MP4, MKV, MOV, WebM.', 400),
          ''
        );
        return;
      }
      const filename = `${randomUUID()}${ext}`;
      const fullPath = assertInsideDir(config.uploadsDir, path.join(config.uploadsDir, filename));
      uploadPaths.set(req, fullPath);
      cb(null, filename);
    },
  });

  const upload = multer({
    storage,
    defParamCharset: 'utf8',
    limits: {
      fileSize: config.maxUploadSizeBytes,
      files: 1,
      fields: 5,
      parts: 10,
      fieldSize: 8192,
    },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
        cb(new AppError('Unsupported video format. Allowed formats: MP4, MKV, MOV, WebM.', 400));
        return;
      }
      cb(null, true);
    },
  });

  router.use(auth.requireAdmin);

  router.get('/', (_req, res) => {
    const videos = videoRepo.findAll().map(serializeVideoForAdmin);
    res.json({
      videos,
      maxUploadSizeBytes: config.maxUploadSizeBytes,
      activeProgress: jobQueue.getActiveProgress(),
      deleteRawAfterTranscode: config.deleteRawAfterTranscode,
    });
  });

  router.post('/upload', async (req: Request, res: Response) => {
    if (activeUploads >= maxConcurrentUploads) {
      res.status(429).json({ error: 'Too many uploads in progress. Please try again shortly.' });
      return;
    }

    activeUploads += 1;
    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      activeUploads = Math.max(0, activeUploads - 1);
    };

    const contentLengthHeader = req.get('content-length');
    let declaredBytes = 0n;
    if (contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())) {
      declaredBytes = BigInt(contentLengthHeader.trim());
      if (declaredBytes > BigInt(config.maxUploadSizeBytes) + 10n * 1024n * 1024n) {
        releaseSlot();
        res.status(413).json({ error: 'Uploaded file exceeds maximum allowed size.' });
        return;
      }
    }

    // Check available disk space before accepting potentially multi-GB uploads
    try {
      const stats = await fs.statfs(config.uploadsDir);
      const freeBytes = BigInt(stats.bavail) * BigInt(stats.bsize);
      const requiredBytes = BigInt(minFreeDiskBytes) + declaredBytes;
      if (freeBytes < requiredBytes) {
        releaseSlot();
        res.status(507).json({ error: 'Insufficient disk space to accept upload.' });
        return;
      }
    } catch {
      releaseSlot();
      res.status(507).json({ error: 'Unable to verify available disk space.' });
      return;
    }

    let aborted = false;
    const removeTrackedFile = async (explicitPath?: string) => {
      const candidate = explicitPath ?? uploadPaths.get(req);
      if (!candidate) return;
      uploadPaths.delete(req);
      try {
        const safePath = assertInsideDir(config.uploadsDir, candidate);
        await fs.rm(safePath, { force: true });
      } catch {
        // Ignore cleanup errors on already-removed/invalid paths
      }
    };

    const onClose = () => {
      if (!req.complete) {
        aborted = true;
        releaseSlot();
        void removeTrackedFile();
      }
    };
    req.once('close', onClose);

    upload.single('video')(req, res, async (err: unknown) => {
      try {
        req.removeListener('close', onClose);

        if (err) {
          await removeTrackedFile(req.file?.path);
          if (err instanceof multer.MulterError) {
            if (err.code === 'LIMIT_FILE_SIZE') {
              res.status(413).json({ error: 'Uploaded file exceeds maximum allowed size.' });
              return;
            }
            res.status(400).json({ error: 'Invalid upload request.' });
            return;
          }
          if (err instanceof AppError) {
            res.status(err.statusCode).json({ error: err.message });
            return;
          }
          res.status(400).json({ error: 'File upload failed.' });
          return;
        }

        if (!req.file) {
          await removeTrackedFile();
          res.status(400).json({ error: 'No video file provided.' });
          return;
        }

        const safeFilePath = assertInsideDir(config.uploadsDir, req.file.path);

        if (aborted || !req.complete) {
          await removeTrackedFile(safeFilePath);
          return;
        }

        const safeOriginalName = sanitizeOriginalFilename(req.file.originalname);
        const ext = path.extname(safeOriginalName).toLowerCase();
        const validMagic = await hasAllowedVideoMagicBytes(safeFilePath, ext);
        if (!validMagic) {
          await removeTrackedFile(safeFilePath);
          logSecurityEvent('video.upload.rejected', {
            username: req.admin?.username,
            reason: 'invalid_magic_bytes',
            ext,
          });
          res.status(400).json({
            error: 'File contents do not match a supported video format (MP4, MKV, MOV, WebM).',
          });
          return;
        }

        const rawTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
        const fallbackTitle = path.basename(safeOriginalName, path.extname(safeOriginalName));
        const title = (rawTitle || fallbackTitle || 'Untitled Video').slice(0, 160);
        const videoId = randomUUID();

        const record = videoRepo.create({
          id: videoId,
          title,
          originalFilename: safeOriginalName,
          rawFilePath: safeFilePath,
          fileSizeBytes: req.file.size,
        });

        uploadPaths.delete(req);
        logSecurityEvent('video.upload', {
          username: req.admin?.username,
          videoId: record.id,
          sizeBytes: record.fileSizeBytes,
        });

        streamManager.invalidateVideoCache(record.id);
        onVideoListChanged();
        jobQueue.enqueue();

        res.status(201).json({ video: serializeVideoForAdmin(record) });
      } catch (innerErr) {
        await removeTrackedFile(req.file?.path);
        console.error('[Videos] Upload error:', innerErr);
        if (!res.headersSent) {
          res.status(500).json({ error: 'File upload failed.' });
        }
      } finally {
        releaseSlot();
      }
    });
  });

  router.patch('/:id', (req, res) => {
    const { id } = req.params;
    if (!isUuidV4(id)) {
      res.status(400).json({ error: 'Invalid video ID.' });
      return;
    }
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Title must be a non-empty string.' });
      return;
    }
    const { title } = req.body;
    if (typeof title !== 'string' || !title.trim()) {
      res.status(400).json({ error: 'Title must be a non-empty string.' });
      return;
    }

    const updated = videoRepo.updateTitle(id, title.trim().slice(0, 160));
    if (!updated) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }

    streamManager.invalidateVideoCache(id);
    logSecurityEvent('video.rename', { username: req.admin?.username, videoId: id });
    onVideoListChanged();
    res.json({ video: serializeVideoForAdmin(updated) });
  });

  router.post('/:id/retry', async (req, res) => {
    const { id } = req.params;
    if (!isUuidV4(id)) {
      res.status(400).json({ error: 'Invalid video ID.' });
      return;
    }

    const video = videoRepo.findById(id);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }
    if (video.status !== 'failed') {
      res.status(409).json({ error: 'Only failed videos can be retried.' });
      return;
    }
    if (!video.rawFilePath) {
      res.status(400).json({ error: 'Original source file is no longer on disk.' });
      return;
    }

    let safeRawPath: string;
    try {
      safeRawPath = assertInsideDir(config.uploadsDir, video.rawFilePath);
      await fs.access(safeRawPath);
    } catch {
      res.status(400).json({ error: 'Original source file could not be found on disk.' });
      return;
    }

    // Atomic conditional transition avoids TOCTOU races between concurrent retries/deletes
    const transitioned = videoRepo.retryFailed(id);
    if (!transitioned) {
      const exists = videoRepo.findById(id);
      if (!exists) {
        res.status(404).json({ error: 'Video not found.' });
        return;
      }
      res.status(409).json({ error: 'Video status changed; retry aborted.' });
      return;
    }

    const updated = videoRepo.findById(id);
    streamManager.invalidateVideoCache(id);
    logSecurityEvent('video.retry', { username: req.admin?.username, videoId: id });
    onVideoListChanged();
    jobQueue.enqueue();

    res.json({ video: updated ? serializeVideoForAdmin(updated) : null });
  });

  router.delete('/:id', async (req, res) => {
    const { id } = req.params;
    if (!isUuidV4(id)) {
      res.status(400).json({ error: 'Invalid video ID.' });
      return;
    }

    const video = videoRepo.findById(id);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }

    // Wait for any active transcode/probe/thumbnail for this video to exit before deleting files
    await jobQueue.cancelIfActive(id);

    streamManager.handleVideoDeleted(id);
    videoRepo.delete(id);
    streamManager.invalidateVideoCache(id);

    try {
      const hlsOutputDir = assertInsideDir(config.hlsDir, path.join(config.hlsDir, id));
      await fs.rm(hlsOutputDir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[Videos] Failed to remove HLS dir for ${id}:`, err);
    }

    if (video.rawFilePath) {
      try {
        const safeRawPath = assertInsideDir(config.uploadsDir, video.rawFilePath);
        await fs.rm(safeRawPath, { force: true });
      } catch (err) {
        console.warn(`[Videos] Failed to remove raw file for ${id}:`, err);
      }
    }

    logSecurityEvent('video.delete', { username: req.admin?.username, videoId: id });
    onVideoListChanged();
    res.json({ deleted: true, id });
  });

  return router;
}
