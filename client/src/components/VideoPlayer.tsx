import Hls from 'hls.js';
import {
  Check,
  Maximize,
  Minimize,
  Pause,
  Radio,
  RefreshCw,
  Settings,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StreamSyncPayload } from '../types';

const MAX_HLS_RETRIES = 3;

function isNotAllowedError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'NotAllowedError'
  );
}

export interface SyncSignal {
  payload: StreamSyncPayload;
  receivedAtPerf: number;
  hard: boolean;
  seq: number;
}

interface QualityOption {
  index: number; // -1 for Auto
  label: string;
  height: number;
}

interface VideoPlayerProps {
  syncSignal: SyncSignal | null;
  mode?: 'viewer' | 'admin-preview';
  onRequestResync?: () => void;
}

export const VideoPlayer = memo(function VideoPlayer({
  syncSignal,
  mode = 'viewer',
  onRequestResync,
}: VideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const loadedUrlRef = useRef<string | null>(null);
  const syncSignalRef = useRef<SyncSignal | null>(null);
  const userInteractedRef = useRef(false);
  const qualityMenuRef = useRef<HTMLDivElement | null>(null);
  const qualityButtonRef = useRef<HTMLButtonElement | null>(null);

  const [muted, setMuted] = useState(true);
  const [volume, setVolume] = useState(0.85);
  const [needsInteraction, setNeedsInteraction] = useState(false);
  const [showUnmutePrompt, setShowUnmutePrompt] = useState(mode === 'viewer');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [selectedLevel, setSelectedLevel] = useState<number>(-1);
  const [activeAutoHeight, setActiveAutoHeight] = useState<number | null>(null);
  const [nativeHlsMode, setNativeHlsMode] = useState(false);
  const [justResynced, setJustResynced] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const mutedRef = useRef(muted);
  const playbackErrorRef = useRef(playbackError);
  const resyncTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const retryCountRef = useRef(0);

  syncSignalRef.current = syncSignal;
  playbackErrorRef.current = playbackError;

  const payload = syncSignal?.payload ?? null;
  const status = payload?.status ?? 'offline';
  const activeVideo = payload?.video ?? null;
  const hlsUrl = activeVideo?.hlsUrl ?? null;
  const activeMediaUrl = hlsUrl && !(mode === 'viewer' && status === 'offline') ? hlsUrl : null;

  const clearResyncTimer = useCallback(() => {
    if (resyncTimerRef.current !== null) {
      window.clearTimeout(resyncTimerRef.current);
      resyncTimerRef.current = null;
    }
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  useEffect(() => {
    return () => {
      clearResyncTimer();
      clearRetryTimer();
    };
  }, [clearResyncTimer, clearRetryTimer]);

  const computeExpectedPosition = useCallback((sig: SyncSignal | null): number => {
    if (!sig) return 0;
    const { payload: p, receivedAtPerf } = sig;
    if (p.status === 'live') {
      const elapsedSec = Math.max(0, (performance.now() - receivedAtPerf) / 1000);
      const raw = p.currentPosition + elapsedSec;
      return p.video && p.video.duration > 0 ? Math.min(raw, Math.max(0, p.video.duration - 0.2)) : raw;
    }
    return Math.max(0, p.currentPosition);
  }, []);

  const flashResynced = useCallback(() => {
    clearResyncTimer();
    setJustResynced(true);
    resyncTimerRef.current = window.setTimeout(() => {
      resyncTimerRef.current = null;
      setJustResynced(false);
    }, 1600);
  }, [clearResyncTimer]);

  const tryStartPlayback = useCallback(async (preferUnmuted = false) => {
    const video = videoRef.current;
    if (!video) return;

    if (preferUnmuted) {
      video.muted = false;
      mutedRef.current = false;
      setMuted(false);
    }

    try {
      await video.play();
      setNeedsInteraction(false);
      if (!video.muted) {
        setShowUnmutePrompt(false);
      }
    } catch (err) {
      if (!isNotAllowedError(err)) return;
      if (video.muted) {
        setNeedsInteraction(true);
        return;
      }
      // Browser blocked unmuted autoplay -> fall back to muted autoplay once
      video.muted = true;
      mutedRef.current = true;
      setMuted(true);
      try {
        await video.play();
        setNeedsInteraction(false);
        if (mode === 'viewer') {
          setShowUnmutePrompt(true);
        }
      } catch (mutedErr) {
        if (isNotAllowedError(mutedErr)) {
          setNeedsInteraction(true);
        }
      }
    }
  }, [mode]);

  const applySync = useCallback(
    (sig: SyncSignal, forceHard = false) => {
      const video = videoRef.current;
      if (!video) return;

      const { payload: p } = sig;
      const expected = computeExpectedPosition(sig);

      if (p.status === 'offline') {
        video.pause();
        return;
      }

      if (p.status === 'paused') {
        video.pause();
        if (video.readyState >= 1 && Math.abs(video.currentTime - expected) > 0.4) {
          video.currentTime = expected;
        }
        return;
      }

      // Live playback sync & drift correction
      if (video.readyState >= 1) {
        const drift = Math.abs(video.currentTime - expected);
        if (forceHard || sig.hard) {
          if (drift > 0.35) {
            video.currentTime = expected;
          }
        } else if (drift > 2.5) {
          // Drift exceeds 2.5s threshold -> resync automatically (jitter < 1.5s ignored)
          video.currentTime = expected;
          flashResynced();
        }
      }

      if (video.paused && !playbackErrorRef.current) {
        void tryStartPlayback(userInteractedRef.current && !mutedRef.current);
      }
    },
    [computeExpectedPosition, flashResynced, tryStartPlayback]
  );

  // Initialize / switch HLS media source only when effective media URL changes (or manual retry).
  // Pausing/resuming or toggling mute never tears down hls.js or destroys MSE buffers.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    if (!activeMediaUrl) {
      clearRetryTimer();
      retryCountRef.current = 0;
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      loadedUrlRef.current = null;
      video.removeAttribute('src');
      video.load();
      setQualities([]);
      setSelectedLevel(-1);
      setActiveAutoHeight(null);
      setIsBuffering(false);
      setPlaybackError(null);
      return;
    }

    if (loadedUrlRef.current === activeMediaUrl) {
      return;
    }

    clearRetryTimer();
    retryCountRef.current = 0;
    setPlaybackError(null);

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    loadedUrlRef.current = activeMediaUrl;
    setSelectedLevel(-1);
    setActiveAutoHeight(null);
    setIsBuffering(true);

    const onLoadedMetadata = () => {
      setIsBuffering(false);
      const latest = syncSignalRef.current;
      if (latest) {
        const target = computeExpectedPosition(latest);
        if (Number.isFinite(target) && target > 0 && Math.abs(video.currentTime - target) > 0.5) {
          video.currentTime = target;
        }
        if (latest.payload.status === 'live') {
          void tryStartPlayback(userInteractedRef.current && !mutedRef.current);
        } else {
          video.pause();
        }
      }
    };

    if (Hls.isSupported()) {
      setNativeHlsMode(false);
      const hls = new Hls({
        enableWorker: true,
        backBufferLength: 30,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        startPosition: computeExpectedPosition(syncSignalRef.current),
      });

      hlsRef.current = hls;

      const failStream = (message: string) => {
        if (hlsRef.current !== hls) return;
        clearRetryTimer();
        hls.destroy();
        if (hlsRef.current === hls) {
          hlsRef.current = null;
        }
        if (loadedUrlRef.current === activeMediaUrl) {
          loadedUrlRef.current = null;
        }
        setIsBuffering(false);
        setPlaybackError(message);
      };

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (hlsRef.current !== hls) return;
        retryCountRef.current = 0;
        setPlaybackError(null);
        const mapped: QualityOption[] = data.levels
          .map((lvl, idx) => ({
            index: idx,
            height: lvl.height || 0,
            label: lvl.height ? `${lvl.height}p` : `Level ${idx + 1}`,
          }))
          .sort((a, b) => b.height - a.height);
        setQualities(mapped);
      });

      hls.on(Hls.Events.FRAG_BUFFERED, (_event, data) => {
        if (hlsRef.current !== hls) return;
        if (data.frag?.gap) return;
        const es = data.part
          ? data.part.elementaryStreams
          : data.frag?.hasStreams
            ? data.frag.elementaryStreams
            : null;
        if (!es || (!es.audiovideo && !es.video && !es.audio)) return;
        retryCountRef.current = 0;
        if (playbackErrorRef.current) {
          setPlaybackError(null);
        }
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        if (hlsRef.current !== hls) return;
        const lvl = hls.levels[data.level];
        if (lvl?.height) {
          setActiveAutoHeight(lvl.height);
        }
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (hlsRef.current !== hls) return;
        if (!data.fatal) return;
        const isRecoverable =
          data.type === Hls.ErrorTypes.NETWORK_ERROR || data.type === Hls.ErrorTypes.MEDIA_ERROR;

        if (!isRecoverable) {
          failStream('Playback encountered an unrecoverable error.');
          return;
        }

        if (retryTimerRef.current !== null) {
          return;
        }

        if (retryCountRef.current >= MAX_HLS_RETRIES) {
          failStream(
            data.type === Hls.ErrorTypes.NETWORK_ERROR
              ? 'Stream failed to load after multiple attempts.'
              : 'Playback encountered a fatal media error.'
          );
          return;
        }

        retryCountRef.current += 1;
        const delayMs = 1000 * 2 ** (retryCountRef.current - 1);
        const errorType = data.type;
        const needsManifestReload =
          data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
          data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT ||
          data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR ||
          hls.levels.length === 0;

        retryTimerRef.current = window.setTimeout(() => {
          retryTimerRef.current = null;
          if (hlsRef.current !== hls) return;
          if (errorType === Hls.ErrorTypes.NETWORK_ERROR) {
            if (needsManifestReload) {
              hls.loadSource(activeMediaUrl);
            } else {
              hls.startLoad();
            }
          } else {
            hls.recoverMediaError();
          }
        }, delayMs);
      });

      hls.loadSource(activeMediaUrl);
      hls.attachMedia(video);
      video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });

      return () => {
        clearRetryTimer();
        video.removeEventListener('loadedmetadata', onLoadedMetadata);
        hls.destroy();
        if (hlsRef.current === hls) {
          hlsRef.current = null;
        }
        if (loadedUrlRef.current === activeMediaUrl) {
          loadedUrlRef.current = null;
        }
      };
    }

    // Native HLS fallback (Safari / iOS)
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      setNativeHlsMode(true);
      setQualities([]);

      const onNativeError = () => {
        setIsBuffering(false);
        setPlaybackError('Stream failed to load.');
      };

      video.src = activeMediaUrl;
      video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
      video.addEventListener('error', onNativeError);

      return () => {
        clearRetryTimer();
        video.removeEventListener('loadedmetadata', onLoadedMetadata);
        video.removeEventListener('error', onNativeError);
        video.removeAttribute('src');
        video.load();
        if (loadedUrlRef.current === activeMediaUrl) {
          loadedUrlRef.current = null;
        }
      };
    }

    loadedUrlRef.current = null;
    setIsBuffering(false);
    setPlaybackError('HLS playback is not supported in this browser.');
  }, [activeMediaUrl, mode, retryNonce, clearRetryTimer, computeExpectedPosition, tryStartPlayback]);

  // Apply sync whenever server state or heartbeat updates
  useEffect(() => {
    if (!syncSignal) return;
    if (mode === 'admin-preview' && syncSignal.payload.status === 'offline') {
      videoRef.current?.pause();
      return;
    }
    applySync(syncSignal);
  }, [syncSignal, mode, applySync]);

  // Keep volume & mute synchronized with DOM video element
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = volume;
    video.muted = muted;
  }, [volume, muted]);

  // Track buffering events and resync playback when a hidden tab regains visibility
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onWaiting = () => setIsBuffering(true);
    const onPlaying = () => {
      setIsBuffering(false);
      retryCountRef.current = 0;
    };
    const onCanPlay = () => setIsBuffering(false);

    // If viewer tab regains visibility while live, immediately resync to live edge
    const onVisibilityChange = () => {
      if (!document.hidden && syncSignalRef.current?.payload.status === 'live') {
        applySync(syncSignalRef.current, true);
      }
    };

    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('canplay', onCanPlay);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('canplay', onCanPlay);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [applySync]);

  // Track fullscreen changes
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Close quality menu on outside click or Escape key
  useEffect(() => {
    if (!qualityMenuOpen) return;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && !qualityMenuRef.current?.contains(target)) {
        setQualityMenuOpen(false);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setQualityMenuOpen(false);
        qualityButtonRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [qualityMenuOpen]);

  const handleRetryPlayback = useCallback(() => {
    clearRetryTimer();
    retryCountRef.current = 0;
    loadedUrlRef.current = null;
    setNeedsInteraction(false);
    setPlaybackError(null);
    setRetryNonce((n) => n + 1);
  }, [clearRetryTimer]);

  const handleJoinOrUnmute = useCallback(() => {
    userInteractedRef.current = true;
    const video = videoRef.current;
    if (video) {
      video.muted = false;
      video.volume = volume > 0 ? volume : 0.85;
      mutedRef.current = false;
      setMuted(false);
      if (volume === 0) setVolume(0.85);
      setShowUnmutePrompt(false);
      setNeedsInteraction(false);
      if (syncSignalRef.current) {
        applySync(syncSignalRef.current, true);
      }
      void video.play().catch(() => {});
    }
  }, [applySync, volume]);

  const toggleMute = useCallback(() => {
    userInteractedRef.current = true;
    const nextMuted = !mutedRef.current;
    mutedRef.current = nextMuted;
    setMuted(nextMuted);
    if (!nextMuted) {
      setShowUnmutePrompt(false);
      if (volume === 0) setVolume(0.75);
    }
  }, [volume]);

  const handleVolumeChange = useCallback((next: number) => {
    userInteractedRef.current = true;
    setVolume(next);
    if (next === 0) {
      mutedRef.current = true;
      setMuted(true);
    } else if (mutedRef.current) {
      mutedRef.current = false;
      setMuted(false);
      setShowUnmutePrompt(false);
    }
  }, []);

  const handleSelectQuality = useCallback((levelIndex: number) => {
    setSelectedLevel(levelIndex);
    setQualityMenuOpen(false);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelIndex;
    }
  }, []);

  const handleResync = useCallback(() => {
    userInteractedRef.current = true;
    onRequestResync?.();
    if (syncSignalRef.current) {
      applySync(syncSignalRef.current, true);
      flashResynced();
    }
  }, [applySync, flashResynced, onRequestResync]);

  const toggleFullscreen = useCallback(async () => {
    const container = containerRef.current;
    if (!container) return;
    try {
      if (!document.fullscreenElement) {
        await container.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // iOS Safari fallback
      const video = videoRef.current as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
      video?.webkitEnterFullscreen?.();
    }
  }, []);

  const currentQualityLabel = useMemo(() => {
    if (nativeHlsMode) return 'Auto';
    if (selectedLevel === -1) {
      return activeAutoHeight ? `Auto (${activeAutoHeight}p)` : 'Auto';
    }
    return qualities.find((q) => q.index === selectedLevel)?.label ?? 'Auto';
  }, [nativeHlsMode, selectedLevel, activeAutoHeight, qualities]);

  const isOffline = status === 'offline';
  const posterUrl =
    mode === 'admin-preview' || status === 'paused' ? (activeVideo?.thumbnailUrl ?? undefined) : undefined;

  return (
    <div
      ref={containerRef}
      className={`flex w-full flex-col overflow-hidden bg-surface-video select-none ${
        isFullscreen ? 'h-screen rounded-none border-0' : 'rounded-lg border border-line'
      }`}
    >
      {/* 16:9 Video Frame */}
      <div
        className={`relative w-full bg-surface-video ${
          isFullscreen ? 'min-h-0 flex-1' : 'aspect-video'
        }`}
      >
        <video
          ref={videoRef}
          playsInline
          muted={muted}
          poster={posterUrl}
          controls={false}
          disablePictureInPicture={mode === 'viewer'}
          onContextMenu={(e) => {
            if (mode === 'viewer') e.preventDefault();
          }}
          className={`h-full w-full bg-surface-video object-contain transition-opacity duration-200 ${
            isOffline && mode === 'viewer' ? 'opacity-0' : 'opacity-100'
          }`}
        />

        {/* Offline State (Public Viewer) */}
        {isOffline && mode === 'viewer' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-surface px-6 text-center">
            <Radio className="mb-3 h-6 w-6 text-fg-muted" aria-hidden="true" />
            <span className="mb-2 inline-flex items-center rounded bg-surface-raised px-2 py-0.5 text-[11px] font-semibold tracking-wider text-fg-secondary uppercase">
              Offline
            </span>
            <h2 className="mt-1 text-lg font-semibold text-fg sm:text-xl">
              Stream is currently offline
            </h2>
            <p className="mt-1.5 max-w-md text-sm text-fg-secondary">
              Waiting for the broadcast to begin. Playback starts automatically when live.
            </p>
          </div>
        )}

        {/* Offline Preview State (Admin Broadcast Deck) */}
        {isOffline && mode === 'admin-preview' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 px-6 text-center">
            {activeVideo ? (
              <>
                <span className="mb-2 inline-flex items-center rounded border border-line bg-surface-raised px-2.5 py-0.5 text-[11px] font-semibold tracking-wider text-fg uppercase">
                  Ready (Offline)
                </span>
                <p className="text-base font-medium text-fg">{activeVideo.title}</p>
                <p className="mt-1 text-xs text-fg-secondary">
                  Click Go Live below to start broadcasting.
                </p>
              </>
            ) : (
              <>
                <Radio className="mb-3 h-6 w-6 text-fg-muted" aria-hidden="true" />
                <p className="text-sm font-medium text-fg">No video loaded</p>
                <p className="mt-1 text-xs text-fg-muted">
                  Select a ready video from the library below.
                </p>
              </>
            )}
          </div>
        )}

        {/* Paused Overlay */}
        {status === 'paused' && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/75">
            <div className="flex items-center gap-3 rounded-md border border-line bg-surface px-4 py-3">
              <Pause className="h-4 w-4 text-warn-fg" aria-hidden="true" />
              <div className="text-left">
                <p className="text-sm font-semibold text-fg">Stream paused</p>
                <p className="text-xs text-fg-secondary">Playback will resume shortly</p>
              </div>
            </div>
          </div>
        )}

        {/* Playback Error Overlay */}
        {playbackError && !(isOffline && mode === 'viewer') && (
          <div
            role="alert"
            className="absolute inset-0 z-20 flex items-center justify-center bg-black/85 px-6 text-center"
          >
            <div className="max-w-sm rounded-md border border-line bg-surface px-5 py-4">
              <p className="text-sm font-semibold text-fg">Playback error</p>
              <p className="mt-1 text-xs text-fg-secondary">{playbackError}</p>
              <button
                type="button"
                onClick={handleRetryPlayback}
                className="mt-3 inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg transition-colors hover:bg-accent-hover"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Retry
              </button>
            </div>
          </div>
        )}

        {/* Buffering Spinner */}
        {status === 'live' && isBuffering && !needsInteraction && !playbackError && (
          <div
            role="status"
            aria-label="Buffering"
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-line border-t-fg" />
          </div>
        )}

        {/* Autoplay Blocked Overlay */}
        {status === 'live' && needsInteraction && !playbackError && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/80">
            <button
              type="button"
              onClick={handleJoinOrUnmute}
              className="flex cursor-pointer items-center gap-2 rounded-md bg-accent px-5 py-2.5 text-sm font-semibold text-accent-fg transition-colors hover:bg-accent-hover"
            >
              <Radio className="h-4 w-4" aria-hidden="true" />
              Join broadcast
            </button>
          </div>
        )}

        {/* Muted Autoplay Prompt (Viewer Mode) */}
        {status === 'live' && mode === 'viewer' && !needsInteraction && muted && showUnmutePrompt && !playbackError && (
          <div className="absolute top-3 right-3 z-20">
            <button
              type="button"
              onClick={handleJoinOrUnmute}
              className="flex cursor-pointer items-center gap-2 rounded-md border border-line bg-surface px-3.5 py-2 text-xs font-semibold text-fg transition-colors hover:bg-surface-raised"
            >
              <VolumeX className="h-3.5 w-3.5 text-fg-secondary" aria-hidden="true" />
              Unmute
            </button>
          </div>
        )}
      </div>

      {/* Solid Docked Control Bar (Zero Gradient, Zero Blur) */}
      {!isOffline && (
        <div className="flex items-center justify-between gap-2 border-t border-line bg-surface px-3 py-2 sm:px-4">
          <div className="flex items-center gap-2.5 sm:gap-3">
            {status === 'live' ? (
              <span className="inline-flex items-center rounded bg-live px-2 py-0.5 text-[11px] font-semibold tracking-wider text-fg uppercase">
                LIVE
              </span>
            ) : (
              <span className="inline-flex items-center rounded bg-warn px-2 py-0.5 text-[11px] font-semibold tracking-wider text-[#0a0a0a] uppercase">
                PAUSED
              </span>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={muted ? 'Unmute' : 'Mute'}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-fg-secondary transition-colors hover:bg-surface-raised hover:text-fg"
              >
                {muted || volume === 0 ? (
                  <VolumeX className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={muted ? 0 : volume}
                onChange={(e) => handleVolumeChange(Number.parseFloat(e.target.value))}
                aria-label="Volume"
                className="ds-slider hidden w-20 sm:block"
              />
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
            {status === 'live' && (
              <button
                type="button"
                onClick={handleResync}
                aria-label="Resync to live"
                title="Resync to live broadcast timestamp"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-canvas px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:border-line-ui hover:bg-surface-raised"
              >
                {justResynced ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-ok-fg" aria-hidden="true" />
                    <span className="hidden text-ok-fg tabular-nums sm:inline">Synced</span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">Resync</span>
                  </>
                )}
              </button>
            )}

            <div ref={qualityMenuRef} className="relative">
              <button
                ref={qualityButtonRef}
                type="button"
                aria-label="Playback quality"
                aria-expanded={qualityMenuOpen}
                aria-haspopup="menu"
                onClick={() => setQualityMenuOpen((open) => !open)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-canvas px-2.5 py-1.5 text-xs font-medium text-fg tabular-nums transition-colors hover:border-line-ui hover:bg-surface-raised"
              >
                <Settings className="h-3.5 w-3.5 text-fg-secondary" aria-hidden="true" />
                <span>{currentQualityLabel}</span>
              </button>

              {qualityMenuOpen && (
                <div
                  role="menu"
                  aria-label="Playback quality options"
                  className="absolute right-0 bottom-10 z-30 w-44 rounded-md border border-line bg-surface py-1"
                >
                  <div className="px-3 py-1 text-[11px] font-semibold tracking-wider text-fg-muted uppercase">
                    Quality
                  </div>
                  {nativeHlsMode ? (
                    <div className="px-3 py-2 text-xs text-fg-secondary">
                      Auto (Native HLS)
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={selectedLevel === -1}
                        onClick={() => handleSelectQuality(-1)}
                        className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-xs text-fg transition-colors hover:bg-surface-raised"
                      >
                        <span>
                          Auto{activeAutoHeight && selectedLevel === -1 ? ` (${activeAutoHeight}p)` : ''}
                        </span>
                        {selectedLevel === -1 && <Check className="h-3.5 w-3.5 text-fg" aria-hidden="true" />}
                      </button>
                      {qualities.map((q) => (
                        <button
                          key={q.index}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selectedLevel === q.index}
                          onClick={() => handleSelectQuality(q.index)}
                          className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-xs text-fg tabular-nums transition-colors hover:bg-surface-raised"
                        >
                          <span>{q.label}</span>
                          {selectedLevel === q.index && (
                            <Check className="h-3.5 w-3.5 text-fg" aria-hidden="true" />
                          )}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-fg-secondary transition-colors hover:bg-surface-raised hover:text-fg"
            >
              {isFullscreen ? (
                <Minimize className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Maximize className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
