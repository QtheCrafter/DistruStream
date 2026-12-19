import { streamRepo, toPublicVideoInfo, videoRepo } from '../db/database.js';
import type { StreamStateRecord, StreamSyncPayload, VideoRecord } from '../types/index.js';

export interface StreamManagerCallbacks {
  onStateChange: (payload: StreamSyncPayload) => void;
  onHeartbeat: (payload: StreamSyncPayload) => void;
  onViewerCountChange: (count: number) => void;
}

class StreamManager {
  private state: StreamStateRecord;
  private callbacks: StreamManagerCallbacks | null = null;
  private viewerSocketIds = new Set<string>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lifecycleTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.state = streamRepo.get();
  }

  init(callbacks: StreamManagerCallbacks): void {
    this.callbacks = callbacks;
    this.reconcilePersistedStateOnBoot();

    // Broadcast authoritative sync heartbeat every 5 seconds
    this.heartbeatTimer = setInterval(() => {
      if (this.state.status === 'live' || this.state.status === 'paused') {
        this.checkPlaybackBounds();
        if (this.state.status === 'live' || this.state.status === 'paused') {
          this.callbacks?.onHeartbeat(this.getSyncPayload());
        }
      }
    }, 5000);

    // Check end-of-video every 1 second so transitions/loops happen promptly
    this.lifecycleTimer = setInterval(() => {
      if (this.state.status === 'live') {
        this.checkPlaybackBounds();
      }
    }, 1000);
  }

  shutdown(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.lifecycleTimer) {
      clearInterval(this.lifecycleTimer);
      this.lifecycleTimer = null;
    }
  }

  private reconcilePersistedStateOnBoot(): void {
    const activeVideo = this.getActiveVideo();

    if (this.state.status !== 'offline') {
      if (!activeVideo || activeVideo.status !== 'ready') {
        console.warn('[StreamManager] Active video missing or not ready on boot; resetting to offline.');
        this.state = streamRepo.save({
          ...this.state,
          status: 'offline',
          activeVideoId: activeVideo?.status === 'ready' ? activeVideo.id : null,
          playbackPosition: 0,
          lastStateChangeAt: Date.now(),
        });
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
    if (!this.state.activeVideoId) return null;
    return videoRepo.findById(this.state.activeVideoId);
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
      this.endStream();
      return;
    }

    const now = Date.now();
    const currentPos = this.computeCurrentPosition(now);

    if (currentPos >= video.duration) {
      if (this.state.loopVideo) {
        const wrapped = currentPos % video.duration;
        this.state = streamRepo.save({
          ...this.state,
          playbackPosition: wrapped,
          lastStateChangeAt: now,
        });
        if (broadcast) {
          this.callbacks?.onStateChange(this.getSyncPayload());
        }
      } else {
        this.state = streamRepo.save({
          ...this.state,
          status: 'offline',
          playbackPosition: 0,
          lastStateChangeAt: now,
        });
        if (broadcast) {
          this.callbacks?.onStateChange(this.getSyncPayload());
        }
      }
    }
  }

  getSyncPayload(includeOfflineVideo = false): StreamSyncPayload {
    const now = Date.now();
    const video = this.getActiveVideo();
    const rawPos = this.computeCurrentPosition(now);
    const clampedPos =
      video && video.duration > 0 ? Math.min(rawPos, video.duration) : rawPos;

    // For public viewers, only expose video details while live/paused unless requested (admin deck)
    const exposedVideo =
      this.state.status !== 'offline' || includeOfflineVideo
        ? toPublicVideoInfo(video && video.status === 'ready' ? video : null)
        : null;

    return {
      status: this.state.status,
      activeVideoId: this.state.activeVideoId,
      playbackPosition: this.state.playbackPosition,
      lastStateChangeAt: this.state.lastStateChangeAt,
      currentPosition: clampedPos,
      serverTime: now,
      loopVideo: this.state.loopVideo,
      streamTitle: this.state.streamTitle,
      streamDescription: this.state.streamDescription,
      viewerCount: this.viewerSocketIds.size,
      video: exposedVideo,
    };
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
    const video = videoRepo.findById(videoId);
    if (!video) {
      throw new Error('Selected video not found.');
    }
    if (video.status !== 'ready' || !video.hlsPath) {
      throw new Error('Selected video is not ready for streaming.');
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
      // Switching video while live starts the new video live from 0:00
      nextStatus = 'live';
      nextPos = 0;
    } else if (!isSameVideo) {
      nextPos = 0;
    }

    this.state = streamRepo.save({
      ...this.state,
      status: nextStatus,
      activeVideoId: video.id,
      playbackPosition: nextPos,
      lastStateChangeAt: now,
    });

    const payload = this.getSyncPayload();
    this.callbacks?.onStateChange(payload);
    return this.getSyncPayload(true);
  }

  goLive(videoId?: string): StreamSyncPayload {
    const targetId = videoId || this.state.activeVideoId;
    if (!targetId) {
      throw new Error('Please select a ready video before going live.');
    }

    const video = this.assertReadyVideo(targetId);
    const now = Date.now();
    const switchingVideo = this.state.activeVideoId !== video.id;
    const nextPosition =
      switchingVideo || this.state.status === 'offline'
        ? 0
        : Math.min(this.computeCurrentPosition(now), Math.max(0, video.duration - 0.5));

    this.state = streamRepo.save({
      ...this.state,
      status: 'live',
      activeVideoId: video.id,
      playbackPosition: nextPosition,
      lastStateChangeAt: now,
    });

    const payload = this.getSyncPayload();
    this.callbacks?.onStateChange(payload);
    return this.getSyncPayload(true);
  }

  pause(): StreamSyncPayload {
    if (this.state.status !== 'live') {
      return this.getSyncPayload(true);
    }

    const now = Date.now();
    const currentPos = this.computeCurrentPosition(now);
    const video = this.getActiveVideo();
    const clampedPos = video ? Math.min(currentPos, video.duration) : currentPos;

    this.state = streamRepo.save({
      ...this.state,
      status: 'paused',
      playbackPosition: clampedPos,
      lastStateChangeAt: now,
    });

    const payload = this.getSyncPayload();
    this.callbacks?.onStateChange(payload);
    return this.getSyncPayload(true);
  }

  resume(): StreamSyncPayload {
    if (this.state.status === 'live') {
      return this.getSyncPayload(true);
    }
    if (!this.state.activeVideoId) {
      throw new Error('No active video selected.');
    }
    this.assertReadyVideo(this.state.activeVideoId);

    const now = Date.now();
    this.state = streamRepo.save({
      ...this.state,
      status: 'live',
      lastStateChangeAt: now,
    });

    const payload = this.getSyncPayload();
    this.callbacks?.onStateChange(payload);
    return this.getSyncPayload(true);
  }

  seek(positionSeconds: number): StreamSyncPayload {
    if (!this.state.activeVideoId) {
      throw new Error('No active video selected.');
    }
    const video = this.assertReadyVideo(this.state.activeVideoId);
    if (!Number.isFinite(positionSeconds)) {
      throw new Error('Invalid seek position.');
    }

    const clamped = Math.max(0, Math.min(positionSeconds, Math.max(0, video.duration - 0.25)));
    const now = Date.now();

    this.state = streamRepo.save({
      ...this.state,
      playbackPosition: clamped,
      lastStateChangeAt: now,
    });

    const payload = this.getSyncPayload();
    this.callbacks?.onStateChange(payload);
    return this.getSyncPayload(true);
  }

  restart(): StreamSyncPayload {
    if (!this.state.activeVideoId) {
      throw new Error('No active video selected.');
    }
    this.assertReadyVideo(this.state.activeVideoId);

    const now = Date.now();
    this.state = streamRepo.save({
      ...this.state,
      status: 'live',
      playbackPosition: 0,
      lastStateChangeAt: now,
    });

    const payload = this.getSyncPayload();
    this.callbacks?.onStateChange(payload);
    return this.getSyncPayload(true);
  }

  endStream(): StreamSyncPayload {
    const now = Date.now();
    this.state = streamRepo.save({
      ...this.state,
      status: 'offline',
      playbackPosition: 0,
      lastStateChangeAt: now,
    });

    const payload = this.getSyncPayload();
    this.callbacks?.onStateChange(payload);
    return this.getSyncPayload(true);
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

    this.state = streamRepo.save({
      ...this.state,
      streamTitle: nextTitle,
      streamDescription: nextDescription,
      loopVideo: nextLoop,
    });

    const payload = this.getSyncPayload();
    this.callbacks?.onStateChange(payload);
    return this.getSyncPayload(true);
  }

  /**
   * Called if an admin deletes the video that is currently active.
   */
  handleVideoDeleted(videoId: string): void {
    if (this.state.activeVideoId === videoId) {
      this.state = streamRepo.save({
        ...this.state,
        status: 'offline',
        activeVideoId: null,
        playbackPosition: 0,
        lastStateChangeAt: Date.now(),
      });
      this.callbacks?.onStateChange(this.getSyncPayload());
    }
  }
}

export const streamManager = new StreamManager();
