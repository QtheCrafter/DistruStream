import {
  Pause,
  Play,
  Radio,
  Repeat,
  RotateCcw,
  Save,
  Square,
  Users,
} from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { formatDuration } from '../lib/format';
import type { AdminVideoRecord, StreamSyncPayload } from '../types';
import { VideoPlayer, type SyncSignal } from './VideoPlayer';

interface BroadcastDeckProps {
  syncSignal: SyncSignal | null;
  viewerCount: number;
  readyVideos: AdminVideoRecord[];
  onGoLive: (videoId?: string) => Promise<void>;
  onPause: () => Promise<void>;
  onResume: () => Promise<void>;
  onSeek: (position: number) => Promise<void>;
  onRestart: () => Promise<void>;
  onEndStream: () => Promise<void>;
  onSwitchVideo: (videoId: string) => Promise<void>;
  onUpdateSettings: (settings: {
    streamTitle?: string;
    streamDescription?: string;
    loopVideo?: boolean;
  }) => Promise<void>;
}

interface SeekScrubberProps {
  syncSignal: SyncSignal | null;
  activeTitle: string | null;
  duration: number;
  disabled: boolean;
  onSeekCommit: (position: number) => void;
}

const SeekScrubber = memo(function SeekScrubber({
  syncSignal,
  activeTitle,
  duration,
  disabled,
  onSeekCommit,
}: SeekScrubberProps) {
  const [displayPos, setDisplayPos] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubValue, setScrubValue] = useState(0);

  const status = syncSignal?.payload.status ?? 'offline';
  const activeVideoId = syncSignal?.payload.activeVideoId ?? null;

  const isScrubbingRef = useRef(false);
  const keyboardScrubbingRef = useRef(false);
  const scrubVideoIdRef = useRef<string | null>(activeVideoId);
  const scrubValueRef = useRef(0);
  const disabledRef = useRef(disabled);
  const statusRef = useRef(status);
  const activeVideoIdRef = useRef(activeVideoId);
  const onSeekCommitRef = useRef(onSeekCommit);

  disabledRef.current = disabled;
  statusRef.current = status;
  activeVideoIdRef.current = activeVideoId;
  onSeekCommitRef.current = onSeekCommit;

  const canCommitScrub = () =>
    !disabledRef.current &&
    statusRef.current !== 'offline' &&
    scrubVideoIdRef.current === activeVideoIdRef.current;

  // Run the 250ms ticking timer strictly inside SeekScrubber and only while live and not scrubbing
  useEffect(() => {
    if (!syncSignal) {
      setDisplayPos(0);
      return;
    }

    const computePos = () => {
      const p = syncSignal.payload;
      if (p.status === 'live') {
        const elapsed = Math.max(0, (performance.now() - syncSignal.receivedAtPerf) / 1000);
        const pos = p.currentPosition + elapsed;
        return duration > 0 ? Math.min(pos, duration) : pos;
      }
      return Math.max(0, p.currentPosition);
    };

    if (status !== 'live') {
      setDisplayPos(computePos());
      return;
    }

    if (isScrubbing) {
      return;
    }

    setDisplayPos(computePos());
    const timer = window.setInterval(() => {
      setDisplayPos(computePos());
    }, 250);
    return () => window.clearInterval(timer);
  }, [syncSignal, status, duration, isScrubbing]);

  // Cancel any in-progress scrub if scrubber becomes disabled or stream goes offline
  useEffect(() => {
    if (disabled || status === 'offline') {
      isScrubbingRef.current = false;
      keyboardScrubbingRef.current = false;
      setIsScrubbing(false);
    }
  }, [disabled, status]);

  // Cancel any in-progress scrub if active video changes
  useEffect(() => {
    isScrubbingRef.current = false;
    keyboardScrubbingRef.current = false;
    setIsScrubbing(false);
  }, [activeVideoId]);

  // Listen on window for pointerup/pointercancel while scrubbing so releasing outside never sticks
  useEffect(() => {
    if (!isScrubbing) return;

    const handlePointerUp = () => {
      if (!isScrubbingRef.current) return;
      isScrubbingRef.current = false;
      keyboardScrubbingRef.current = false;
      setIsScrubbing(false);
      if (canCommitScrub()) {
        onSeekCommitRef.current(scrubValueRef.current);
      }
    };

    const handlePointerCancel = () => {
      if (!isScrubbingRef.current) return;
      isScrubbingRef.current = false;
      keyboardScrubbingRef.current = false;
      setIsScrubbing(false);
    };

    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    return () => {
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
    };
  }, [isScrubbing]);

  const effectiveSliderValue = isScrubbing ? scrubValue : displayPos;

  return (
    <>
      <div className="mb-2 flex items-center justify-between gap-3 text-xs text-fg-secondary">
        <span className="truncate font-medium text-fg">
          {activeTitle ?? 'No video selected'}
        </span>
        <span className="shrink-0 font-mono text-fg-secondary tabular-nums">
          {formatDuration(effectiveSliderValue)} / {formatDuration(duration)}
        </span>
      </div>

      <input
        type="range"
        min={0}
        max={Math.max(duration, 1)}
        step={0.5}
        disabled={disabled}
        aria-label="Seek stream position"
        value={Math.min(effectiveSliderValue, Math.max(duration, 1))}
        onPointerDown={() => {
          if (disabled || status === 'offline') return;
          keyboardScrubbingRef.current = false;
          isScrubbingRef.current = true;
          scrubVideoIdRef.current = activeVideoId;
          scrubValueRef.current = displayPos;
          setIsScrubbing(true);
          setScrubValue(displayPos);
        }}
        onKeyDown={(e) => {
          if (disabled || status === 'offline') return;
          if (
            e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight' ||
            e.key === 'ArrowUp' ||
            e.key === 'ArrowDown' ||
            e.key === 'Home' ||
            e.key === 'End' ||
            e.key === 'PageUp' ||
            e.key === 'PageDown'
          ) {
            if (!isScrubbingRef.current) {
              scrubValueRef.current = displayPos;
              setScrubValue(displayPos);
            }
            keyboardScrubbingRef.current = true;
            isScrubbingRef.current = true;
            scrubVideoIdRef.current = activeVideoId;
            setIsScrubbing(true);
          }
        }}
        onChange={(e) => {
          const val = Number.parseFloat(e.target.value);
          if (disabled || status === 'offline' || !Number.isFinite(val)) return;
          scrubValueRef.current = val;
          setScrubValue(val);
          setDisplayPos(val);
          if (!isScrubbingRef.current && !keyboardScrubbingRef.current) {
            // Rare post-pointerup tap onChange or programmatic change: commit directly instead of sticking in isScrubbing
            scrubVideoIdRef.current = activeVideoId;
            onSeekCommitRef.current(val);
          }
        }}
        onKeyUp={() => {
          if (isScrubbingRef.current) {
            isScrubbingRef.current = false;
            keyboardScrubbingRef.current = false;
            setIsScrubbing(false);
            if (canCommitScrub()) {
              onSeekCommitRef.current(scrubValueRef.current);
            }
          }
        }}
        onBlur={() => {
          if (isScrubbingRef.current) {
            const shouldCommit = keyboardScrubbingRef.current && canCommitScrub();
            isScrubbingRef.current = false;
            keyboardScrubbingRef.current = false;
            setIsScrubbing(false);
            if (shouldCommit) {
              onSeekCommitRef.current(scrubValueRef.current);
            }
          }
        }}
        className="ds-slider w-full disabled:cursor-not-allowed disabled:opacity-40"
      />
    </>
  );
});

export const BroadcastDeck = memo(function BroadcastDeck({
  syncSignal,
  viewerCount,
  readyVideos,
  onGoLive,
  onPause,
  onResume,
  onSeek,
  onRestart,
  onEndStream,
  onSwitchVideo,
  onUpdateSettings,
}: BroadcastDeckProps) {
  const payload: StreamSyncPayload | null = syncSignal?.payload ?? null;
  const status = payload?.status ?? 'offline';
  const activeVideo = payload?.video ?? null;
  const duration = activeVideo?.duration ?? 0;

  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [titleInput, setTitleInput] = useState('');
  const [descInput, setDescInput] = useState('');
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savedToast, setSavedToast] = useState(false);

  const savedToastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedToastTimerRef.current !== null) {
        window.clearTimeout(savedToastTimerRef.current);
        savedToastTimerRef.current = null;
      }
    };
  }, []);

  // Sync metadata form with server state unless admin is actively editing
  const serverTitle = payload?.streamTitle;
  const serverDescription = payload?.streamDescription;
  useEffect(() => {
    if (serverTitle === undefined || serverDescription === undefined || settingsDirty) return;
    setTitleInput(serverTitle);
    setDescInput(serverDescription);
  }, [serverTitle, serverDescription, settingsDirty]);

  const runAction = useCallback(async (fn: () => Promise<void>) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyAction(false);
    }
  }, []);

  const handleSeekCommit = useCallback(
    (position: number) => {
      void runAction(() => onSeek(position));
    },
    [onSeek, runAction]
  );

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setActionError(null);
    try {
      await onUpdateSettings({
        streamTitle: titleInput,
        streamDescription: descInput,
      });
      setSettingsDirty(false);
      setSavedToast(true);
      if (savedToastTimerRef.current !== null) {
        window.clearTimeout(savedToastTimerRef.current);
      }
      savedToastTimerRef.current = window.setTimeout(() => {
        savedToastTimerRef.current = null;
        setSavedToast(false);
      }, 2000);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to save stream settings');
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <section className="rounded-lg border border-line bg-surface p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h2 className="text-base font-semibold text-fg">Broadcast Deck</h2>
          {status === 'live' && (
            <span className="inline-flex items-center rounded bg-live px-2 py-0.5 text-[11px] font-semibold tracking-wider text-fg uppercase">
              ON AIR
            </span>
          )}
          {status === 'paused' && (
            <span className="inline-flex items-center rounded bg-warn-bg px-2 py-0.5 text-[11px] font-semibold tracking-wider text-warn-fg uppercase">
              PAUSED
            </span>
          )}
          {status === 'offline' && (
            <span className="inline-flex items-center rounded bg-surface-raised px-2 py-0.5 text-[11px] font-semibold tracking-wider text-fg-secondary uppercase">
              OFFLINE
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 text-xs font-medium text-fg-secondary tabular-nums">
          <Users className="h-3.5 w-3.5 text-fg-muted" aria-hidden="true" />
          <span className="text-fg">{viewerCount}</span>
          <span className="text-fg-muted">
            live {viewerCount === 1 ? 'viewer' : 'viewers'}
          </span>
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="mb-4 rounded-md border border-danger-border bg-danger-bg px-4 py-2.5 text-xs text-danger-fg"
        >
          {actionError}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left: Preview Player + Transport & Seek Controls */}
        <div className="space-y-4 lg:col-span-7">
          <VideoPlayer syncSignal={syncSignal} mode="admin-preview" />

          {/* Seek Timeline & Transport */}
          <div className="border-t border-line pt-4">
            <SeekScrubber
              syncSignal={syncSignal}
              activeTitle={activeVideo?.title ?? null}
              duration={duration}
              disabled={!activeVideo || duration <= 0 || busyAction}
              onSeekCommit={handleSeekCommit}
            />

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {status === 'offline' ? (
                  <button
                    type="button"
                    disabled={busyAction || !activeVideo}
                    onClick={() => void runAction(() => onGoLive(activeVideo?.id))}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-live px-4 py-2 text-xs font-semibold text-fg transition-colors hover:bg-live-hover disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                    Go Live
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void runAction(onEndStream)}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-danger-border bg-danger-bg px-4 py-2 text-xs font-semibold text-danger-fg transition-colors hover:bg-live hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    End Stream
                  </button>
                )}

                {status === 'live' && (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void runAction(onPause)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-canvas px-3.5 py-2 text-xs font-medium text-fg transition-colors hover:border-line-ui hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                    Pause
                  </button>
                )}

                {status === 'paused' && (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void runAction(onResume)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-ok px-3.5 py-2 text-xs font-semibold text-fg transition-colors hover:bg-ok-hover disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    Resume
                  </button>
                )}

                <button
                  type="button"
                  disabled={busyAction || !activeVideo}
                  onClick={() => void runAction(onRestart)}
                  title="Restart video from 0:00 and go live"
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-canvas px-3 py-2 text-xs font-medium text-fg-secondary transition-colors hover:border-line-ui hover:bg-surface-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  Restart
                </button>
              </div>

              <button
                type="button"
                disabled={busyAction}
                aria-pressed={Boolean(payload?.loopVideo)}
                onClick={() =>
                  void runAction(() =>
                    onUpdateSettings({ loopVideo: !(payload?.loopVideo ?? false) })
                  )
                }
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-2 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  payload?.loopVideo
                    ? 'bg-accent text-accent-fg hover:bg-accent-hover'
                    : 'border border-line bg-canvas text-fg-secondary hover:border-line-ui hover:text-fg'
                }`}
              >
                <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
                Loop: {payload?.loopVideo ? 'On' : 'Off'}
              </button>
            </div>
          </div>
        </div>

        {/* Right: Source Switcher & Metadata Editor */}
        <div className="flex flex-col gap-5 border-t border-line pt-5 lg:col-span-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
          <div>
            <label
              htmlFor="active-video-select"
              className="mb-2 block text-xs font-semibold tracking-wider text-fg-secondary uppercase"
            >
              Active Video Source
            </label>
            <select
              id="active-video-select"
              value={payload?.activeVideoId ?? ''}
              disabled={busyAction || readyVideos.length === 0}
              onChange={(e) => {
                const nextId = e.target.value;
                if (nextId) {
                  void runAction(() => onSwitchVideo(nextId));
                }
              }}
              className="w-full rounded-md border border-line bg-canvas px-3 py-2 text-sm text-fg focus:border-line-strong disabled:opacity-45"
            >
              <option value="" disabled>
                {readyVideos.length === 0
                  ? 'Upload & transcode a video first…'
                  : 'Select a ready video…'}
              </option>
              {readyVideos.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.title} ({formatDuration(v.duration)} · {v.renditions.join('/')})
                </option>
              ))}
            </select>
            <p className="mt-2 text-xs text-fg-muted">
              {status === 'live'
                ? 'Switching while live immediately transitions viewers to the selected video.'
                : 'Select a ready video here or load one from the library below.'}
            </p>
          </div>

          <form
            onSubmit={(e) => void handleSaveSettings(e)}
            className="flex flex-1 flex-col border-t border-line pt-5"
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-xs font-semibold tracking-wider text-fg-secondary uppercase">
                Public Stream Details
              </h3>
              {savedToast && (
                <span role="status" className="text-xs font-medium text-ok-fg">
                  Saved
                </span>
              )}
            </div>

            <div className="space-y-3">
              <div>
                <label htmlFor="stream-title" className="mb-1 block text-xs text-fg-secondary">
                  Stream Title
                </label>
                <input
                  id="stream-title"
                  type="text"
                  maxLength={160}
                  value={titleInput}
                  onChange={(e) => {
                    setTitleInput(e.target.value);
                    setSettingsDirty(true);
                  }}
                  placeholder="Live Broadcast"
                  className="w-full rounded-md border border-line bg-canvas px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-line-strong"
                />
              </div>

              <div>
                <label htmlFor="stream-desc" className="mb-1 block text-xs text-fg-secondary">
                  Stream Description
                </label>
                <textarea
                  id="stream-desc"
                  rows={4}
                  maxLength={2000}
                  value={descInput}
                  onChange={(e) => {
                    setDescInput(e.target.value);
                    setSettingsDirty(true);
                  }}
                  placeholder="Describe what is playing on your stream…"
                  className="w-full resize-none rounded-md border border-line bg-canvas px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-line-strong"
                />
              </div>
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="submit"
                disabled={savingSettings || !settingsDirty}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-accent px-4 py-2 text-xs font-semibold text-accent-fg transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                {savingSettings ? 'Saving…' : 'Update Stream Info'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </section>
  );
});
