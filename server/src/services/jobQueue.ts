import fs from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env.js';
import { videoRepo } from '../db/database.js';
import type { TranscodeProgressPayload, VideoRecord } from '../types/index.js';
import { generateThumbnail, selectRenditions, transcodeToHls, type TranscodeHandle } from './ffmpeg.js';
import { probeVideo } from './ffprobe.js';

export interface JobQueueEvents {
  onVideoUpdated: (video: VideoRecord) => void;
  onProgress: (payload: TranscodeProgressPayload) => void;
}

class TranscodeJobQueue {
  private isWorking = false;
  private activeVideoId: string | null = null;
  private activeHandle: TranscodeHandle | null = null;
  private activeProgress: TranscodeProgressPayload | null = null;
  private listeners: JobQueueEvents | null = null;
  private shuttingDown = false;

  init(listeners: JobQueueEvents): void {
    this.listeners = listeners;
    void this.recoverInterruptedJobs();
  }

  getActiveProgress(): TranscodeProgressPayload | null {
    return this.activeProgress;
  }

  getActiveVideoId(): string | null {
    return this.activeVideoId;
  }

  enqueue(): void {
    if (this.shuttingDown) return;
    void this.processNext();
  }

  /**
   * Cancel active transcode if the admin deletes the video currently being transcoded.
   */
  cancelIfActive(videoId: string): void {
    if (this.activeVideoId === videoId && this.activeHandle) {
      this.activeHandle.cancel();
    }
  }

  shutdown(): void {
    this.shuttingDown = true;
    if (this.activeHandle) {
      this.activeHandle.cancel();
    }
  }

  /**
   * On server restart/redeploy, re-queue any job that was interrupted mid-processing
   * if its raw uploaded file still exists; otherwise mark it failed cleanly.
   */
  private async recoverInterruptedJobs(): Promise<void> {
    const stuck = videoRepo.findProcessing();
    for (const video of stuck) {
      let rawExists = false;
      if (video.rawFilePath) {
        try {
          await fs.access(video.rawFilePath);
          rawExists = true;
        } catch {
          rawExists = false;
        }
      }

      if (rawExists) {
        console.log(`[JobQueue] Re-queueing interrupted video ${video.id} (${video.title})`);
        const updated = videoRepo.updateStatus(video.id, 'queued', null);
        if (updated) this.listeners?.onVideoUpdated(updated);
      } else {
        console.warn(`[JobQueue] Marking interrupted video ${video.id} as failed (raw file missing)`);
        const updated = videoRepo.updateStatus(
          video.id,
          'failed',
          'Transcoding was interrupted by server restart and the source file is no longer available.'
        );
        if (updated) this.listeners?.onVideoUpdated(updated);
      }
    }

    this.enqueue();
  }

  private async processNext(): Promise<void> {
    if (this.isWorking || this.shuttingDown) return;

    const next = videoRepo.findNextQueued();
    if (!next) return;

    this.isWorking = true;
    this.activeVideoId = next.id;
    const outputDir = path.join(env.hlsDir, next.id);

    try {
      if (!next.rawFilePath) {
        throw new Error('Source video file path is missing.');
      }

      await fs.access(next.rawFilePath);

      const processingRecord = videoRepo.updateStatus(next.id, 'processing', null);
      if (processingRecord) this.listeners?.onVideoUpdated(processingRecord);

      // Clean any leftover partial HLS output from a prior failed/interrupted attempt
      await fs.rm(outputDir, { recursive: true, force: true });
      await fs.mkdir(outputDir, { recursive: true });

      // Stage 1: Probe metadata
      this.emitProgress({
        videoId: next.id,
        stage: 'probing',
        percent: 0,
        speed: null,
        etaSeconds: null,
        renditions: [],
      });

      const probe = await probeVideo(next.rawFilePath);
      const probedRecord = videoRepo.updateProbeMetadata(next.id, {
        duration: probe.duration,
        sourceWidth: probe.width,
        sourceHeight: probe.height,
        hasAudio: probe.hasAudio,
      });
      if (probedRecord) this.listeners?.onVideoUpdated(probedRecord);

      const plannedRenditions = selectRenditions(probe.height).map((r) => r.label);

      // Stage 2: Generate thumbnail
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
        const thumbAbsPath = path.join(outputDir, 'thumb.jpg');
        await generateThumbnail(next.rawFilePath, thumbAbsPath, probe.duration);
        thumbnailRelPath = `${next.id}/thumb.jpg`;
      } catch (thumbErr) {
        console.warn(`[JobQueue] Thumbnail generation failed for ${next.id}:`, thumbErr);
      }

      // Stage 3: Multi-bitrate HLS transcoding
      this.emitProgress({
        videoId: next.id,
        stage: 'transcoding',
        percent: 3,
        speed: null,
        etaSeconds: null,
        renditions: plannedRenditions,
      });

      const handle = transcodeToHls({
        videoId: next.id,
        inputPath: next.rawFilePath,
        outputDir,
        probe,
        onProgress: (payload) => this.emitProgress(payload),
      });
      this.activeHandle = handle;

      const result = await handle.promise;

      // Verify the video wasn't deleted while transcoding
      if (!videoRepo.findById(next.id)) {
        await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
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

      let remainingRawPath: string | null = next.rawFilePath;
      if (env.deleteRawAfterTranscode && next.rawFilePath) {
        await fs.rm(next.rawFilePath, { force: true }).catch((err) => {
          console.warn(`[JobQueue] Failed to delete raw file ${next.rawFilePath}:`, err);
        });
        remainingRawPath = null;
      }

      const readyRecord = videoRepo.markReady(next.id, {
        hlsPath: result.masterPlaylistRelPath,
        thumbnailPath: thumbnailRelPath,
        renditions: result.renditions,
        rawFilePath: remainingRawPath,
      });

      if (readyRecord) {
        this.listeners?.onVideoUpdated(readyRecord);
      }
      console.log(
        `[JobQueue] Completed transcode for ${next.id} (${next.title}) -> [${result.renditions.join(', ')}]`
      );
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);

      // Only update DB if video still exists (wasn't deleted mid-job) and we aren't shutting down
      if (!this.shuttingDown && videoRepo.findById(next.id)) {
        console.error(`[JobQueue] Failed transcoding ${next.id}:`, errorMessage);
        const failedRecord = videoRepo.updateStatus(next.id, 'failed', errorMessage);
        if (failedRecord) this.listeners?.onVideoUpdated(failedRecord);
        // Clean up partial HLS output on failure
        await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
      }
    } finally {
      this.activeHandle = null;
      this.activeVideoId = null;
      this.activeProgress = null;
      this.isWorking = false;

      if (!this.shuttingDown) {
        setImmediate(() => {
          void this.processNext();
        });
      }
    }
  }

  private emitProgress(payload: TranscodeProgressPayload): void {
    this.activeProgress = payload;
    this.listeners?.onProgress(payload);
  }
}

export const jobQueue = new TranscodeJobQueue();
