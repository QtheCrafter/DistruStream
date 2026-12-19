import Hls from 'hls.js';
import {
  Check,
  Maximize,
  Minimize,
  Pause,
  Radio,
  RefreshCw,
  Settings,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StreamSyncPayload } from '../types';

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
  viewerCount: number;
  mode?: 'viewer' | 'admin-preview';
  onRequestResync?: () => void;
}

export function VideoPlayer({
  syncSignal,
  viewerCount,
  mode = 'viewer',
  onRequestResync,
}: VideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const loadedUrlRef = useRef<string | null>(null);
  const syncSignalRef = useRef<SyncSignal | null>(null);
  const userInteractedRef = useRef(false);

  const [muted, setMuted] = useState(true);
  const [volume, setVolume] = useState(0.85);
  const [needsInteraction, setNeedsInteraction] = useState(false);
  const [showUnmutePrompt, setShowUnmutePrompt] = useState(mode === 'viewer');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [selectedLevel, setSelectedLevel] = useState<number>(-1);
  const [activeAutoHeight, setActiveAutoHeight] = useState<number | null>(null);
  const [nativeHlsMode, setNativeHlsMode] = useState(false);
  const [justResynced, setJustResynced] = useState(false);

  const hideControlsTimerRef = useRef<number | null>(null);

  syncSignalRef.current = syncSignal;
  const payload = syncSignal?.payload ?? null;
  const status = payload?.status ?? 'offline';
  const activeVideo = payload?.video ?? null;
  const hlsUrl = activeVideo?.hlsUrl ?? null;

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
    setJustResynced(true);
    window.setTimeout(() => setJustResynced(false), 1600);
  }, []);

  const tryStartPlayback = useCallback(async (preferUnmuted = false) => {
    const video = videoRef.current;
    if (!video) return;

    if (preferUnmuted) {
      video.muted = false;
      setMuted(false);
    }

    try {
      await video.play();
      setNeedsInteraction(false);
      if (!video.muted) {
        setShowUnmutePrompt(false);
      }
    } catch {
      // Browser blocked unmuted autoplay -> fall back to muted autoplay
      video.muted = true;
      setMuted(true);
      try {
        await video.play();
        setNeedsInteraction(false);
        if (mode === 'viewer') {
          setShowUnmutePrompt(true);
        }
      } catch {
        // Strict browser blocked even muted autoplay -> require explicit user click
        setNeedsInteraction(true);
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

      if (video.paused) {
        void tryStartPlayback(userInteractedRef.current && !muted);
      }
    },
    [computeExpectedPosition, flashResynced, muted, tryStartPlayback]
  );

  // Initialize / switch HLS media source when active HLS URL changes
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    // Tear down if offline (for viewer) or no HLS URL
    if (!hlsUrl || (mode === 'viewer' && status === 'offline')) {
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
      return;
    }

    if (loadedUrlRef.current === hlsUrl) {
      return;
    }

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    loadedUrlRef.current = hlsUrl;
    setSelectedLevel(-1);
    setActiveAutoHeight(null);
    setIsBuffering(true);

    const onLoadedMetadata = () => {
      setIsBuffering(false);
      const latest = syncSignalRef.current;
      if (latest) {
        const target = computeExpectedPosition(latest);
        if (Number.isFinite(target) && target > 0) {
          video.currentTime = target;
        }
        if (latest.payload.status === 'live') {
          void tryStartPlayback(userInteractedRef.current && !muted);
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

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        const mapped: QualityOption[] = data.levels
          .map((lvl, idx) => ({
            index: idx,
            height: lvl.height || 0,
            label: lvl.height ? `${lvl.height}p` : `Level ${idx + 1}`,
          }))
          .sort((a, b) => b.height - a.height);
        setQualities(mapped);
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        const lvl = hls.levels[data.level];
        if (lvl?.height) {
          setActiveAutoHeight(lvl.height);
        }
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          hls.startLoad();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
        }
      });

      hls.loadSource(hlsUrl);
      hls.attachMedia(video);
      video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });

      return () => {
        video.removeEventListener('loadedmetadata', onLoadedMetadata);
        hls.destroy();
        if (hlsRef.current === hls) {
          hlsRef.current = null;
        }
        if (loadedUrlRef.current === hlsUrl) {
          loadedUrlRef.current = null;
        }
      };
    }

    // Native HLS fallback (Safari / iOS)
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      setNativeHlsMode(true);
      setQualities([]);
      video.src = hlsUrl;
      video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });

      return () => {
        video.removeEventListener('loadedmetadata', onLoadedMetadata);
      };
    }
  }, [hlsUrl, mode, status, computeExpectedPosition, muted, tryStartPlayback]);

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

  // Track video buffering events & prevent unauthorized viewer pause
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onWaiting = () => setIsBuffering(true);
    const onPlaying = () => setIsBuffering(false);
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

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    if (hideControlsTimerRef.current) {
      window.clearTimeout(hideControlsTimerRef.current);
    }
    hideControlsTimerRef.current = window.setTimeout(() => {
      if (!qualityMenuOpen) {
        setControlsVisible(false);
      }
    }, 3200);
  }, [qualityMenuOpen]);

  const handleJoinOrUnmute = useCallback(() => {
    userInteractedRef.current = true;
    const video = videoRef.current;
    if (video) {
      video.muted = false;
      video.volume = volume > 0 ? volume : 0.85;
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
    const nextMuted = !muted;
    setMuted(nextMuted);
    if (!nextMuted) {
      setShowUnmutePrompt(false);
      if (volume === 0) setVolume(0.75);
    }
  }, [muted, volume]);

  const handleVolumeChange = useCallback((next: number) => {
    userInteractedRef.current = true;
    setVolume(next);
    if (next === 0) {
      setMuted(true);
    } else if (muted) {
      setMuted(false);
      setShowUnmutePrompt(false);
    }
  }, [muted]);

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

  return (
    <div
      ref={containerRef}
      onMouseMove={revealControls}
      onMouseLeave={() => {
        if (!qualityMenuOpen) setControlsVisible(false);
      }}
      className="group relative aspect-video w-full overflow-hidden rounded-xl border border-white/10 bg-[#07090d] shadow-2xl select-none"
    >
      {/* Video Element */}
      <video
        ref={videoRef}
        playsInline
        muted={muted}
        poster={activeVideo?.thumbnailUrl ?? undefined}
        controls={false}
        disablePictureInPicture={mode === 'viewer'}
        onContextMenu={(e) => {
          if (mode === 'viewer') e.preventDefault();
        }}
        className={`h-full w-full bg-black object-contain transition-opacity duration-300 ${
          isOffline && mode === 'viewer' ? 'opacity-0' : 'opacity-100'
        }`}
      />

      {/* Offline State (Public Viewer) */}
      {isOffline && mode === 'viewer' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-b from-[#101420] to-[#080a0f] px-6 text-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.04] shadow-inner">
            <Radio className="h-8 w-8 text-zinc-500" />
          </div>
          <span className="mb-2 inline-flex items-center gap-2 rounded-full border border-zinc-700/80 bg-zinc-900/80 px-3 py-1 text-xs font-semibold tracking-wider text-zinc-400 uppercase">
            <span className="h-2 w-2 rounded-full bg-zinc-500" />
            Offline
          </span>
          <h2 className="mt-1 text-xl font-semibold text-zinc-100 sm:text-2xl">
            Stream is currently offline
          </h2>
          <p className="mt-2 max-w-md text-sm text-zinc-400">
            Waiting for the broadcast to begin. Playback will start automatically as soon as the
            stream goes live.
          </p>
        </div>
      )}

      {/* Offline Preview State (Admin Broadcast Deck) */}
      {isOffline && mode === 'admin-preview' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/70 px-6 text-center backdrop-blur-[2px]">
          {activeVideo ? (
            <>
              <span className="mb-2 inline-flex items-center gap-2 rounded-full border border-violet-500/40 bg-violet-500/15 px-3 py-1 text-xs font-medium text-violet-200">
                Loaded &amp; Ready (Offline)
              </span>
              <p className="text-base font-medium text-white">{activeVideo.title}</p>
              <p className="mt-1 text-xs text-zinc-400">
                Click &ldquo;Go Live&rdquo; below to start broadcasting to viewers.
              </p>
            </>
          ) : (
            <>
              <Radio className="mb-3 h-8 w-8 text-zinc-500" />
              <p className="text-sm font-medium text-zinc-300">No video loaded in Broadcast Deck</p>
              <p className="mt-1 text-xs text-zinc-500">
                Select any ready video from your library below.
              </p>
            </>
          )}
        </div>
      )}

      {/* Paused Overlay */}
      {status === 'paused' && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/50 backdrop-blur-[1px]">
          <div className="flex items-center gap-3 rounded-xl border border-amber-500/30 bg-[#12161f]/90 px-5 py-3 shadow-xl">
            <Pause className="h-5 w-5 text-amber-400" />
            <div className="text-left">
              <p className="text-sm font-semibold text-zinc-100">Stream Paused</p>
              <p className="text-xs text-zinc-400">Standing by — playback will resume shortly</p>
            </div>
          </div>
        </div>
      )}

      {/* Buffering Spinner */}
      {status === 'live' && isBuffering && !needsInteraction && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-white/20 border-t-violet-400" />
        </div>
      )}

      {/* Autoplay Blocked Overlay (requires click to start) */}
      {status === 'live' && needsInteraction && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/65 backdrop-blur-xs">
          <button
            type="button"
            onClick={handleJoinOrUnmute}
            className="flex cursor-pointer items-center gap-3 rounded-full bg-violet-600 px-6 py-3.5 text-sm font-semibold text-white shadow-xl shadow-violet-950/60 transition hover:scale-105 hover:bg-violet-500 active:scale-95"
          >
            <Radio className="h-5 w-5 animate-pulse" />
            Click to Join Live Broadcast
          </button>
        </div>
      )}

      {/* Muted Autoplay Banner (Viewer Mode) */}
      {status === 'live' && mode === 'viewer' && !needsInteraction && muted && showUnmutePrompt && (
        <div className="absolute top-4 right-4 z-20">
          <button
            type="button"
            onClick={handleJoinOrUnmute}
            className="flex cursor-pointer items-center gap-2 rounded-full border border-violet-400/40 bg-[#12161f]/90 px-4 py-2 text-xs font-semibold text-white shadow-lg backdrop-blur-md transition hover:bg-violet-600"
          >
            <VolumeX className="h-4 w-4 text-violet-300" />
            Click to Unmute / Join Live
          </button>
        </div>
      )}

      {/* Top-Left Live / Paused Status Pill (visible when controls hidden on viewer) */}
      {!isOffline && (
        <div
          className={`pointer-events-none absolute top-4 left-4 z-10 flex items-center gap-2 transition-opacity duration-200 ${
            controlsVisible ? 'opacity-0' : 'opacity-95'
          }`}
        >
          {status === 'live' ? (
            <span className="inline-flex items-center gap-1.5 rounded-md bg-red-600/90 px-2.5 py-1 text-[11px] font-bold tracking-wider text-white uppercase shadow">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
              LIVE
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-md bg-amber-500/90 px-2.5 py-1 text-[11px] font-bold tracking-wider text-zinc-950 uppercase shadow">
              PAUSED
            </span>
          )}
        </div>
      )}

      {/* Custom Owncast-style Bottom Control Bar */}
      {!isOffline && (
        <div
          className={`absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-3 pt-10 pb-3 transition-opacity duration-200 sm:px-4 ${
            controlsVisible || qualityMenuOpen ? 'opacity-100' : 'opacity-0'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            {/* Left controls: Status badge, viewer count, volume */}
            <div className="flex items-center gap-2.5 sm:gap-3">
              {status === 'live' ? (
                <span className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-2.5 py-1 text-[11px] font-bold tracking-wider text-white uppercase">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
                  LIVE
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-2.5 py-1 text-[11px] font-bold tracking-wider text-zinc-950 uppercase">
                  PAUSED
                </span>
              )}

              <span
                title="Live viewers"
                className="inline-flex items-center gap-1.5 rounded-md bg-white/10 px-2.5 py-1 text-xs font-medium text-zinc-200 backdrop-blur-xs"
              >
                <Users className="h-3.5 w-3.5 text-zinc-300" />
                {viewerCount}
              </span>

              {/* Volume Controls */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? 'Unmute' : 'Mute'}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-zinc-200 transition hover:bg-white/10 hover:text-white"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="h-4 w-4" />
                  ) : (
                    <Volume2 className="h-4 w-4" />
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

            {/* Right controls: Resync, Quality selector, Fullscreen */}
            <div className="flex items-center gap-1.5 sm:gap-2">
              {status === 'live' && (
                <button
                  type="button"
                  onClick={handleResync}
                  title="Resync to live broadcast timestamp"
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs font-medium text-zinc-100 transition hover:bg-white/20"
                >
                  {justResynced ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      <span className="hidden text-emerald-300 sm:inline">Synced</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">Resync</span>
                    </>
                  )}
                </button>
              )}

              {/* Quality Selector */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setQualityMenuOpen((open) => !open)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs font-medium text-zinc-100 transition hover:bg-white/20"
                >
                  <Settings className="h-3.5 w-3.5" />
                  <span>{currentQualityLabel}</span>
                </button>

                {qualityMenuOpen && (
                  <div className="absolute right-0 bottom-11 z-30 w-44 overflow-hidden rounded-xl border border-white/15 bg-[#12161f]/95 py-1.5 shadow-2xl backdrop-blur-md">
                    <div className="px-3 py-1 text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">
                      Quality
                    </div>
                    {nativeHlsMode ? (
                      <div className="px-3 py-2 text-xs text-zinc-300">
                        Auto (Adaptive Safari HLS)
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => handleSelectQuality(-1)}
                          className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 transition hover:bg-white/10"
                        >
                          <span>
                            Auto{activeAutoHeight && selectedLevel === -1 ? ` (${activeAutoHeight}p)` : ''}
                          </span>
                          {selectedLevel === -1 && <Check className="h-3.5 w-3.5 text-violet-400" />}
                        </button>
                        {qualities.map((q) => (
                          <button
                            key={q.index}
                            type="button"
                            onClick={() => handleSelectQuality(q.index)}
                            className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 transition hover:bg-white/10"
                          >
                            <span>{q.label}</span>
                            {selectedLevel === q.index && (
                              <Check className="h-3.5 w-3.5 text-violet-400" />
                            )}
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* Fullscreen Toggle */}
              <button
                type="button"
                onClick={() => void toggleFullscreen()}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-zinc-200 transition hover:bg-white/10 hover:text-white"
              >
                {isFullscreen ? (
                  <Minimize className="h-4 w-4" />
                ) : (
                  <Maximize className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
