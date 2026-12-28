import { toPublicVideoInfo, type StreamRepo, type VideoRepo } from '../db/database.js';
import type {
  StreamStateRecord,
  StreamStatus,
  StreamSyncPayload,
  VideoRecord,
} from '../types/index.js';
import { AppError } from '../utils/errors.js';

export interface StreamManagerCallbacks {
  onStateChange: (publicPayload: StreamSyncPayload, adminPayload: StreamSyncPayload) => void;
  onHeartbeat: (publicPayload: StreamSyncPayload, adminPayload: StreamSyncPayload) => void;
  onViewerCountChange: (count: number) => void;
}

export class StreamManager {
  private readonly streamRepo: StreamRepo;
  private readonly videoRepo: VideoRepo;
  private state: StreamStateRecord;
  private cachedActiveVideo: VideoRecord | null | undefined = undefined;
  private callbacks: StreamManagerCallbacks | null = null;
  private viewerSocketIds = new Set<string>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lifecycleTimer: NodeJS.Timeout | null = null;

  constructor(streamRepo: StreamRepo, videoRepo: VideoRepo) {
    this.streamRepo = streamRepo;
    this.videoRepo = videoRepo;
    this.state = streamRepo.get();
  }

  init(callbacks: StreamManagerCallbacks): void {
    this.callbacks = callbacks;
    this.reconcilePersistedStateOnBoot();

    // Broadcast authoritative sync heartbeat every 5 seconds
    this.heartbeatTimer = setInterval(() => {
      if (this.state.status === 'live' || this.state.status === 'paused') {
        this.checkPlaybackBounds(true);
        if (this.state.status === 'live' || this.state.status === 'paused') {
          const { publicPayload, adminPayload } = this.buildPayloadPair();
          this.callbacks?.onHeartbeat(publicPayload, adminPayload);
        }
      }
    }, 5000);
    this.heartbeatTimer.unref();

    // Check end-of-video every 1 second so transitions/loops happen promptly
    this.lifecycleTimer = setInterval(() => {
      if (this.state.status === 'live') {
        this.checkPlaybackBounds(true);
      }
    }, 1000);
    this.lifecycleTimer.unref();
  }

  shutdown(): void {
    this.dispose();
  }

  dispose(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.lifecycleTimer) {
      clearInterval(this.lifecycleTimer);
      this.lifecycleTimer = null;
    }
  }

  getStatus(): StreamStatus {
    return this.state.status;
  }

  invalidateVideoCache(videoId?: string): void {
    if (!videoId || this.state.activeVideoId === videoId) {
      this.cachedActiveVideo = undefined;
    }
  }

  private setActiveVideoCache(videoId: string | null, video: VideoRecord | null): void {
    if (videoId === null) {
      this.cachedActiveVideo = null;
    } else if (video && video.id === videoId) {
      this.cachedActiveVideo = video;
    } else {
      this.cachedActiveVideo = undefined;
    }
  }

  private reconcilePersistedStateOnBoot(): void {
    const activeVideo = this.getActiveVideo();

    if (this.state.status !== 'offline') {
      if (!activeVideo || activeVideo.status !== 'ready') {
        console.warn(
          '[StreamManager] Active video missing or not ready on boot; resetting to offline.'
        );
        const nextActiveId = activeVideo?.status === 'ready' ? activeVideo.id : null;
        this.state = this.streamRepo.save({
          ...this.state,
          status: 'offline',
          activeVideoId: nextActiveId,
          playbackPosition: 0,
          lastStateChangeAt: Date.now(),
        });
        this.setActiveVideoCache(nextActiveId, nextActiveId ? activeVideo : null);
        return;
      }

      if (this.state.status === 'live') {
        this.checkPlaybackBounds(false);
        console.log(
          `[StreamManager] Restored persisted stream state: ${this.state.status} (video=${this.state.activeVideoId}, pos=${this.computeCurrentPosition().toFixed(1)}s)`
        );
      } else {
        console.log(
          `[StreamManager] Restored persisted paused stream (video=${this.state.activeVideoId}, pos=${this.state.playbackPosition.toFixed(1)}s)`
        );
      }
    }
  }

  private getActiveVideo(): VideoRecord | null {
    if (!this.state.activeVideoId) {
      this.cachedActiveVideo = null;
      return null;
    }
    if (
      this.cachedActiveVideo !== undefined &&
      (this.cachedActiveVideo === null || this.cachedActiveVideo.id === this.state.activeVideoId)
    ) {
      return this.cachedActiveVideo;
    }
    const video = this.videoRepo.findById(this.state.activeVideoId);
    this.cachedActiveVideo = video;
    return video;
  }

  computeCurrentPosition(now = Date.now()): number {
    if (this.state.status === 'offline') return 0;
    if (this.state.status === 'paused') return Math.max(0, this.state.playbackPosition);

    const elapsedSec = Math.max(0, (now - this.state.lastStateChangeAt) / 1000);
    return Math.max(0, this.state.playbackPosition + elapsedSec);
  }

  private checkPlaybackBounds(broadcast = true): void {
    if (this.state.status !== 'live') return;
    const video = this.getActiveVideo();
    if (!video || video.status !== 'ready' || video.duration <= 0) {
      // Reset inline without broadcasting when broadcast === false (e.g. boot reconciliation)
      this.state = this.streamRepo.save({
        ...this.state,
        status: 'offline',
        playbackPosition: 0,
        lastStateChangeAt: Date.now(),
      });
      if (broadcast) {
        const { publicPayload, adminPayload } = this.buildPayloadPair();
        this.callbacks?.onStateChange(publicPayload, adminPayload);
      }
      return;
    }

    const now = Date.now();
    const currentPos = this.computeCurrentPosition(now);

    if (currentPos >= video.duration) {
      if (this.state.loopVideo) {
        const wrapped = currentPos % video.duration;
        this.state = this.streamRepo.save({
          ...this.state,
          playbackPosition: wrapped,
          lastStateChangeAt: now,
        });
        if (broadcast) {
          const { publicPayload, adminPayload } = this.buildPayloadPair(now);
          this.callbacks?.onStateChange(publicPayload, adminPayload);
        }
      } else {
        this.state = this.streamRepo.save({
          ...this.state,
          status: 'offline',
          playbackPosition: 0,
          lastStateChangeAt: now,
        });
        if (broadcast) {
          const { publicPayload, adminPayload } = this.buildPayloadPair(now);
          this.callbacks?.onStateChange(publicPayload, adminPayload);
        }
      }
    }
  }

  private buildSyncPayload(
    video: VideoRecord | null,
    now: number,
    includeOfflineVideo: boolean
  ): StreamSyncPayload {
    const rawPos = this.computeCurrentPosition(now);
    const clampedPos =
      video && video.duration > 0 ? Math.min(rawPos, video.duration) : rawPos;

    // For public viewers, hide activeVideoId and video details while offline
    const hideOffline = this.state.status === 'offline' && !includeOfflineVideo;

    return {
      status: this.state.status,
      activeVideoId: hideOffline ? null : this.state.activeVideoId,
      playbackPosition: this.state.playbackPosition,
      lastStateChangeAt: this.state.lastStateChangeAt,
      currentPosition: clampedPos,
      serverTime: now,
      loopVideo: this.state.loopVideo,
      streamTitle: this.state.streamTitle,
      streamDescription: this.state.streamDescription,
      viewerCount: this.viewerSocketIds.size,
      video: hideOffline
        ? null
        : toPublicVideoInfo(video && video.status === 'ready' ? video : null),
    };
  }

  private buildPayloadPair(now = Date.now()): {
    publicPayload: StreamSyncPayload;
    adminPayload: StreamSyncPayload;
  } {
    const video = this.getActiveVideo();
    return {
      publicPayload: this.buildSyncPayload(video, now, false),
      adminPayload: this.buildSyncPayload(video, now, true),
    };
  }

  getSyncPayload(includeOfflineVideo = false): StreamSyncPayload {
    return this.buildSyncPayload(this.getActiveVideo(), Date.now(), includeOfflineVideo);
  }

  private emitStateChange(now = Date.now()): StreamSyncPayload {
    const { publicPayload, adminPayload } = this.buildPayloadPair(now);
    this.callbacks?.onStateChange(publicPayload, adminPayload);
    return adminPayload;
  }

  // --- Viewer Tracking ---

  addViewer(socketId: string): void {
    if (!this.viewerSocketIds.has(socketId)) {
      this.viewerSocketIds.add(socketId);
      this.callbacks?.onViewerCountChange(this.viewerSocketIds.size);
    }
  }

  removeViewer(socketId: string): void {
    if (this.viewerSocketIds.delete(socketId)) {
      this.callbacks?.onViewerCountChange(this.viewerSocketIds.size);
    }
  }

  getViewerCount(): number {
    return this.viewerSocketIds.size;
  }

  // --- Admin Controls ---

  private assertReadyVideo(videoId: string): VideoRecord {
    const video = this.videoRepo.findById(videoId);
    if (!video) {
      throw new AppError('Selected video not found.', 404);
    }
    if (video.status !== 'ready' || !video.hlsPath) {
      throw new AppError('Selected video is not ready for streaming.', 400);
    }
    return video;
  }

  loadVideo(videoId: string, startLive = false): StreamSyncPayload {
    const video = this.assertReadyVideo(videoId);
    const now = Date.now();
    const isSameVideo = this.state.activeVideoId === video.id;

    let nextStatus = this.state.status;
    let nextPos = isSameVideo ? this.computeCurrentPosition(now) : 0;

    if (startLive) {
      nextStatus = 'live';
      if (!isSameVideo || this.state.status === 'offline') {
        nextPos = 0;
      }
    } else if (this.state.status === 'live' && !isSameVideo) {
      nextStatus = 'live';
      nextPos = 0;
    } else if (!isSameVideo) {
      nextPos = 0;
    }

    this.state = this.streamRepo.save({
      ...this.state,
      status: nextStatus,
      activeVideoId: video.id,
      playbackPosition: nextPos,
      lastStateChangeAt: now,
    });
    this.setActiveVideoCache(video.id, video);

    return this.emitStateChange(now);
  }

  goLive(videoId?: string): StreamSyncPayload {
    const targetId = videoId || this.state.activeVideoId;
    if (!targetId) {
      throw new AppError('Please select a ready video before going live.', 400);
    }

    const video = this.assertReadyVideo(targetId);
    const now = Date.now();
    const switchingVideo = this.state.activeVideoId !== video.id;
    const nextPosition =
      switchingVideo || this.state.status === 'offline'
        ? 0
        : Math.min(this.computeCurrentPosition(now), Math.max(0, video.duration - 0.5));

    this.state = this.streamRepo.save({
      ...this.state,
      status: 'live',
      activeVideoId: video.id,
      playbackPosition: nextPosition,
      lastStateChangeAt: now,
    });
    this.setActiveVideoCache(video.id, video);

    return this.emitStateChange(now);
  }

  pause(): StreamSyncPayload {
    if (this.state.status !== 'live') {
      return this.getSyncPayload(true);
    }

    const now = Date.now();
    const currentPos = this.computeCurrentPosition(now);
    const video = this.getActiveVideo();
    const clampedPos = video ? Math.min(currentPos, video.duration) : currentPos;

    this.state = this.streamRepo.save({
      ...this.state,
      status: 'paused',
      playbackPosition: clampedPos,
      lastStateChangeAt: now,
    });

    return this.emitStateChange(now);
  }

  resume(): StreamSyncPayload {
    if (this.state.status === 'live') {
      return this.getSyncPayload(true);
    }
    if (!this.state.activeVideoId) {
      throw new AppError('No active video selected.', 400);
    }
    const video = this.assertReadyVideo(this.state.activeVideoId);
    this.setActiveVideoCache(video.id, video);

    const now = Date.now();
    this.state = this.streamRepo.save({
      ...this.state,
      status: 'live',
      lastStateChangeAt: now,
    });

    return this.emitStateChange(now);
  }

  seek(positionSeconds: number): StreamSyncPayload {
    if (!this.state.activeVideoId) {
      throw new AppError('No active video selected.', 400);
    }
    const video = this.assertReadyVideo(this.state.activeVideoId);
    this.setActiveVideoCache(video.id, video);
    if (!Number.isFinite(positionSeconds) || positionSeconds < 0) {
      throw new AppError('Invalid seek position.', 400);
    }

    const clamped = Math.max(0, Math.min(positionSeconds, Math.max(0, video.duration - 0.25)));
    const now = Date.now();

    this.state = this.streamRepo.save({
      ...this.state,
      playbackPosition: clamped,
      lastStateChangeAt: now,
    });

    return this.emitStateChange(now);
  }

  restart(): StreamSyncPayload {
    if (!this.state.activeVideoId) {
      throw new AppError('No active video selected.', 400);
    }
    const video = this.assertReadyVideo(this.state.activeVideoId);
    this.setActiveVideoCache(video.id, video);

    const now = Date.now();
    this.state = this.streamRepo.save({
      ...this.state,
      status: 'live',
      playbackPosition: 0,
      lastStateChangeAt: now,
    });

    return this.emitStateChange(now);
  }

  endStream(): StreamSyncPayload {
    const now = Date.now();
    this.state = this.streamRepo.save({
      ...this.state,
      status: 'offline',
      playbackPosition: 0,
      lastStateChangeAt: now,
    });

    return this.emitStateChange(now);
  }

  updateSettings(input: {
    streamTitle?: string;
    streamDescription?: string;
    loopVideo?: boolean;
  }): StreamSyncPayload {
    const nextTitle =
      typeof input.streamTitle === 'string'
        ? input.streamTitle.trim().slice(0, 160) || 'Live Broadcast'
        : this.state.streamTitle;

    const nextDescription =
      typeof input.streamDescription === 'string'
        ? input.streamDescription.trim().slice(0, 2000)
        : this.state.streamDescription;

    const nextLoop =
      typeof input.loopVideo === 'boolean' ? input.loopVideo : this.state.loopVideo;

    const now = Date.now();
    this.state = this.streamRepo.save({
      ...this.state,
      streamTitle: nextTitle,
      streamDescription: nextDescription,
      loopVideo: nextLoop,
    });

    return this.emitStateChange(now);
  }

  /**
   * Called if an admin deletes the video that is currently active.
   */
  handleVideoDeleted(videoId: string): void {
    if (this.state.activeVideoId === videoId) {
      const now = Date.now();
      this.state = this.streamRepo.save({
        ...this.state,
        status: 'offline',
        activeVideoId: null,
        playbackPosition: 0,
        lastStateChangeAt: now,
      });
      this.setActiveVideoCache(null, null);
      this.emitStateChange(now);
    }
  }
}
