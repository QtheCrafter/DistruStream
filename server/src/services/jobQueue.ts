import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../config/loadEnv.js';
import type { VideoRepo } from '../db/database.js';
import type { TranscodeProgressPayload, VideoRecord } from '../types/index.js';
import { assertInsideDir } from '../utils/validation.js';
import {
  generateThumbnail as defaultGenerateThumbnail,
  selectRenditions,
  transcodeToHls as defaultTranscodeToHls,
  type TranscodeHandle,
} from './ffmpeg.js';
import { probeVideo as defaultProbeVideo, type ProbeResult } from './ffprobe.js';

export const MAX_ERROR_LOG_CHARS = 2000;
export const DEFAULT_ORPHAN_MIN_AGE_MS = 3_600_000;

export function redactPaths(text: string, dirs: string[]): string {
  const candidates = Array.from(
    new Set(
      [...dirs, '/app/data', process.cwd()]
        .filter((d) => typeof d === 'string' && d.trim().length > 1)
        .flatMap((d) => {
          const resolved = path.resolve(d);
          const forward = resolved.replace(/\\/g, '/');
          return [d, resolved, forward];
        })
    )
  ).sort((a, b) => b.length - a.length);

  let redacted = text;
  for (const dir of candidates) {
    redacted = redacted.split(dir).join('[redacted]');
  }

  return redacted.length > MAX_ERROR_LOG_CHARS
    ? redacted.slice(-MAX_ERROR_LOG_CHARS)
    : redacted;
}

export interface JobQueueEvents {
  onVideoUpdated: (video: VideoRecord) => void;
  onProgress: (payload: TranscodeProgressPayload) => void;
}

export interface JobQueueMediaOps {
  probeVideo: (
    filePath: string,
    options: {
      ffprobePath: string;
      allowedBaseDir: string;
      maxVideoDurationSeconds: number;
      signal?: AbortSignal;
    }
  ) => Promise<ProbeResult>;
  generateThumbnail: (
    inputPath: string,
    outputPath: string,
    duration: number,
    options: {
      ffmpegPath: string;
      ffmpegThreads: number;
      uploadsDir: string;
      hlsDir: string;
      videoStreamIndex?: number;
      signal?: AbortSignal;
    }
  ) => Promise<void>;
  transcodeToHls: typeof defaultTranscodeToHls;
}

const DEFAULT_MEDIA_OPS: JobQueueMediaOps = {
  probeVideo: defaultProbeVideo,
  generateThumbnail: defaultGenerateThumbnail,
  transcodeToHls: defaultTranscodeToHls,
};

export class TranscodeJobQueue {
  private readonly config: AppConfig;
  private readonly videoRepo: VideoRepo;
  private readonly mediaOps: JobQueueMediaOps;
  private isWorking = false;
  private activeVideoId: string | null = null;
  private activeHandle: TranscodeHandle | null = null;
  private activeAbortController: AbortController | null = null;
  private activeWorkerPromise: Promise<void> | null = null;
  private activeProgress: TranscodeProgressPayload | null = null;
  private cancelledIds = new Set<string>();
  private listeners: JobQueueEvents | null = null;
  private shuttingDown = false;

  constructor(
    config: AppConfig,
    videoRepo: VideoRepo,
    mediaOps: JobQueueMediaOps = DEFAULT_MEDIA_OPS
  ) {
    this.config = config;
    this.videoRepo = videoRepo;
    this.mediaOps = mediaOps;
  }

  init(listeners: JobQueueEvents): void {
    this.listeners = listeners;
    void this.recoverAndSweep();
  }

  private async recoverAndSweep(): Promise<void> {
    await this.recoverInterruptedJobs();
    if (!this.shuttingDown) {
      await this.sweepOrphanFiles(DEFAULT_ORPHAN_MIN_AGE_MS).catch((err) => {
        console.warn('[JobQueue] Orphan sweep failed:', err);
      });
    }
  }

  getActiveProgress(): TranscodeProgressPayload | null {
    return this.activeProgress;
  }

  getActiveVideoId(): string | null {
    return this.activeVideoId;
  }

  enqueue(): void {
    if (this.shuttingDown || this.isWorking) return;
    this.activeWorkerPromise = this.processNext().finally(() => {
      this.activeWorkerPromise = null;
    });
  }

  /**
   * Cancel active transcode/probe/thumbnail if the admin deletes the video currently being processed,
   * and wait for the subprocess and worker loop to exit cleanly.
   */
  async cancelIfActive(videoId: string): Promise<void> {
    if (this.activeVideoId !== videoId) return;
    this.cancelledIds.add(videoId);
    this.activeAbortController?.abort();
    const handle = this.activeHandle;
    const worker = this.activeWorkerPromise;
    await Promise.allSettled([
      handle ? handle.cancel() : Promise.resolve(),
      worker ? worker : Promise.resolve(),
    ]);
    this.cancelledIds.delete(videoId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.activeAbortController?.abort();
    const handle = this.activeHandle;
    const worker = this.activeWorkerPromise;
    await Promise.allSettled([
      handle ? handle.cancel() : Promise.resolve(),
      worker ? worker : Promise.resolve(),
    ]);
  }

  /**
   * Remove orphaned files/dirs inside uploadsDir and hlsDir that are not referenced by any DB row
   * and are older than minAgeMs.
   */
  async sweepOrphanFiles(
    minAgeMs = DEFAULT_ORPHAN_MIN_AGE_MS,
    nowMs = Date.now()
  ): Promise<{ removedUploads: number; removedHls: number }> {
    const videos = this.videoRepo.findAll();
    const knownRawPaths = new Set<string>();
    const knownVideoIds = new Set<string>();

    for (const v of videos) {
      knownVideoIds.add(v.id);
      if (v.rawFilePath) {
        knownRawPaths.add(path.resolve(v.rawFilePath));
      }
    }

    let removedUploads = 0;
    let removedHls = 0;

    const uploadEntries = await fs.readdir(this.config.uploadsDir).catch(() => [] as string[]);
    for (const entry of uploadEntries) {
      if (entry.startsWith('.')) continue;
      let fullPath: string;
      try {
        fullPath = assertInsideDir(this.config.uploadsDir, path.join(this.config.uploadsDir, entry));
      } catch {
        continue;
      }
      if (knownRawPaths.has(fullPath)) continue;

      const stat = await fs.lstat(fullPath).catch(() => null);
      if (!stat || stat.isSymbolicLink()) continue;
      if (nowMs - stat.mtimeMs >= minAgeMs) {
        await fs.rm(fullPath, { recursive: true, force: true }).catch(() => {});
        removedUploads += 1;
      }
    }

    const hlsEntries = await fs.readdir(this.config.hlsDir).catch(() => [] as string[]);
    for (const entry of hlsEntries) {
      if (entry.startsWith('.') || knownVideoIds.has(entry)) continue;
      let fullPath: string;
      try {
        fullPath = assertInsideDir(this.config.hlsDir, path.join(this.config.hlsDir, entry));
      } catch {
        continue;
      }

      const stat = await fs.lstat(fullPath).catch(() => null);
      if (!stat || stat.isSymbolicLink()) continue;
      if (nowMs - stat.mtimeMs >= minAgeMs) {
        await fs.rm(fullPath, { recursive: true, force: true }).catch(() => {});
        removedHls += 1;
      }
    }

    if (removedUploads > 0 || removedHls > 0) {
      console.log(
        `[JobQueue] Orphan sweep removed ${removedUploads} upload(s) and ${removedHls} HLS dir(s).`
      );
    }

    return { removedUploads, removedHls };
  }

  /**
   * On server restart/redeploy, re-queue any job that was interrupted mid-processing
   * if its raw uploaded file still exists; otherwise mark it failed cleanly.
   */
  async recoverInterruptedJobs(): Promise<void> {
    const stuck = this.videoRepo.findProcessing();
    for (const video of stuck) {
      if (this.shuttingDown) return;
      let rawExists = false;
      if (video.rawFilePath) {
        try {
          const safeRaw = assertInsideDir(this.config.uploadsDir, video.rawFilePath);
          await fs.access(safeRaw);
          rawExists = true;
        } catch {
          rawExists = false;
        }
      }

      if (rawExists) {
        console.log(`[JobQueue] Re-queueing interrupted video ${video.id}`);
        const updated = this.videoRepo.updateStatus(video.id, 'queued', null);
        if (updated) this.listeners?.onVideoUpdated(updated);
      } else {
        console.warn(`[JobQueue] Marking interrupted video ${video.id} as failed (raw file missing)`);
        const updated = this.videoRepo.updateStatus(
          video.id,
          'failed',
          'Transcoding was interrupted by server restart and the source file is no longer available.'
        );
        if (updated) this.listeners?.onVideoUpdated(updated);
      }
    }

    this.enqueue();
  }

  private isCancelledOrStopping(videoId: string): boolean {
    return this.shuttingDown || this.cancelledIds.has(videoId);
  }

  private async processNext(): Promise<void> {
    if (this.isWorking || this.shuttingDown) return;

    const next = this.videoRepo.findNextQueued();
    if (!next) return;

    this.isWorking = true;
    this.activeVideoId = next.id;
    const abortController = new AbortController();
    this.activeAbortController = abortController;
    let outputDir: string | null = null;

    try {
      outputDir = assertInsideDir(this.config.hlsDir, path.join(this.config.hlsDir, next.id));
      if (this.isCancelledOrStopping(next.id)) return;
      if (!next.rawFilePath) {
        throw new Error('Source video file path is missing.');
      }

      const safeRawPath = assertInsideDir(this.config.uploadsDir, next.rawFilePath);
      await fs.access(safeRawPath);

      if (this.isCancelledOrStopping(next.id)) return;

      const processingRecord = this.videoRepo.updateStatus(next.id, 'processing', null);
      if (processingRecord) this.listeners?.onVideoUpdated(processingRecord);

      // Clean any leftover partial HLS output from a prior failed/interrupted attempt
      await fs.rm(outputDir, { recursive: true, force: true });
      await fs.mkdir(outputDir, { recursive: true });

      // Stage 1: Probe metadata
      if (this.isCancelledOrStopping(next.id)) return;
      this.emitProgress({
        videoId: next.id,
        stage: 'probing',
        percent: 0,
        speed: null,
        etaSeconds: null,
        renditions: [],
      });

      const probe = await this.mediaOps.probeVideo(safeRawPath, {
        ffprobePath: this.config.ffprobePath,
        allowedBaseDir: this.config.uploadsDir,
        maxVideoDurationSeconds: this.config.maxVideoDurationSeconds,
        signal: abortController.signal,
      });

      if (this.isCancelledOrStopping(next.id) || !this.videoRepo.findById(next.id)) return;

      const probedRecord = this.videoRepo.updateProbeMetadata(next.id, {
        duration: probe.duration,
        sourceWidth: probe.width,
        sourceHeight: probe.height,
        hasAudio: probe.hasAudio,
      });
      if (probedRecord) this.listeners?.onVideoUpdated(probedRecord);

      const plannedRenditions = selectRenditions(probe.height).map((r) => r.label);

      // Stage 2: Generate thumbnail
      if (this.isCancelledOrStopping(next.id)) return;
      this.emitProgress({
        videoId: next.id,
        stage: 'thumbnail',
        percent: 2,
        speed: null,
        etaSeconds: null,
        renditions: plannedRenditions,
      });

      let thumbnailRelPath: string | null = null;
      try {
        const thumbAbsPath = assertInsideDir(this.config.hlsDir, path.join(outputDir, 'thumb.jpg'));
        await this.mediaOps.generateThumbnail(safeRawPath, thumbAbsPath, probe.duration, {
          ffmpegPath: this.config.ffmpegPath,
          ffmpegThreads: this.config.ffmpegThreads,
          uploadsDir: this.config.uploadsDir,
          hlsDir: this.config.hlsDir,
          videoStreamIndex: probe.videoStreamIndex,
          signal: abortController.signal,
        });
        thumbnailRelPath = `${next.id}/thumb.jpg`;
      } catch (thumbErr) {
        if (this.isCancelledOrStopping(next.id)) return;
        console.warn(`[JobQueue] Thumbnail generation failed for ${next.id}:`, thumbErr);
      }

      // Stage 3: Multi-bitrate HLS transcoding
      if (this.isCancelledOrStopping(next.id) || !this.videoRepo.findById(next.id)) return;
      this.emitProgress({
        videoId: next.id,
        stage: 'transcoding',
        percent: 3,
        speed: null,
        etaSeconds: null,
        renditions: plannedRenditions,
      });

      const handle = this.mediaOps.transcodeToHls({
        videoId: next.id,
        inputPath: safeRawPath,
        outputDir,
        probe,
        ffmpegPath: this.config.ffmpegPath,
        ffmpegThreads: this.config.ffmpegThreads,
        uploadsDir: this.config.uploadsDir,
        hlsDir: this.config.hlsDir,
        timeoutMs: this.config.maxTranscodeTimeoutMs,
        onProgress: (payload) => this.emitProgress(payload),
      });
      this.activeHandle = handle;

      const result = await handle.promise;

      // Verify the video wasn't deleted or cancelled while transcoding
      if (this.isCancelledOrStopping(next.id) || !this.videoRepo.findById(next.id)) {
        if (!this.shuttingDown) {
          await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
        }
        return;
      }

      // Stage 4: Finalizing & optional raw file cleanup
      this.emitProgress({
        videoId: next.id,
        stage: 'finalizing',
        percent: 100,
        speed: null,
        etaSeconds: 0,
        renditions: result.renditions,
      });

      let remainingRawPath: string | null = safeRawPath;
      if (this.config.deleteRawAfterTranscode) {
        await fs.rm(safeRawPath, { force: true }).catch((err) => {
          console.warn(`[JobQueue] Failed to delete raw file for ${next.id}:`, err);
        });
        remainingRawPath = null;
      }

      const readyRecord = this.videoRepo.markReady(next.id, {
        hlsPath: result.masterPlaylistRelPath,
        thumbnailPath: thumbnailRelPath,
        renditions: result.renditions,
        rawFilePath: remainingRawPath,
      });

      if (readyRecord) {
        this.listeners?.onVideoUpdated(readyRecord);
      }
      console.log(
        `[JobQueue] Completed transcode for ${next.id} -> [${result.renditions.join(', ')}]`
      );
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeErrorMessage = redactPaths(rawMessage, [
        this.config.dataDir,
        this.config.uploadsDir,
        this.config.hlsDir,
        path.dirname(this.config.dbPath),
      ]);

      // Only update DB if video still exists (wasn't deleted mid-job) and we aren't shutting down/cancelled
      if (!this.isCancelledOrStopping(next.id) && this.videoRepo.findById(next.id)) {
        console.error(`[JobQueue] Failed transcoding ${next.id}:`, safeErrorMessage);
        const failedRecord = this.videoRepo.updateStatus(next.id, 'failed', safeErrorMessage);
        if (failedRecord) this.listeners?.onVideoUpdated(failedRecord);
        if (outputDir) {
          await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    } finally {
      this.activeHandle = null;
      this.activeAbortController = null;
      this.activeVideoId = null;
      this.activeProgress = null;
      this.isWorking = false;

      if (!this.shuttingDown) {
        setImmediate(() => {
          if (!this.shuttingDown && !this.isWorking) {
            this.enqueue();
          }
        });
      }
    }
  }

  private emitProgress(payload: TranscodeProgressPayload): void {
    this.activeProgress = payload;
    this.listeners?.onProgress(payload);
  }
}
