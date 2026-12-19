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
import { useEffect, useState } from 'react';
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

export function BroadcastDeck({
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

  const [displayPos, setDisplayPos] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubValue, setScrubValue] = useState(0);
  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [titleInput, setTitleInput] = useState('');
  const [descInput, setDescInput] = useState('');
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savedToast, setSavedToast] = useState(false);

  // Sync metadata form with server state unless admin is actively editing
  useEffect(() => {
    if (!payload || settingsDirty) return;
    setTitleInput(payload.streamTitle);
    setDescInput(payload.streamDescription);
  }, [payload, settingsDirty]);

  // Live ticking playback timer for the admin seek scrubber
  useEffect(() => {
    if (!syncSignal) {
      setDisplayPos(0);
      return;
    }

    const update = () => {
      const p = syncSignal.payload;
      if (p.status === 'live') {
        const elapsed = Math.max(0, (performance.now() - syncSignal.receivedAtPerf) / 1000);
        const pos = p.currentPosition + elapsed;
        setDisplayPos(duration > 0 ? Math.min(pos, duration) : pos);
      } else {
        setDisplayPos(p.currentPosition);
      }
    };

    update();
    const timer = window.setInterval(update, 250);
    return () => window.clearInterval(timer);
  }, [syncSignal, duration]);

  const runAction = async (fn: () => Promise<void>) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyAction(false);
    }
  };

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
      window.setTimeout(() => setSavedToast(false), 2000);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to save stream settings');
    } finally {
      setSavingSettings(false);
    }
  };

  const effectiveSliderValue = isScrubbing ? scrubValue : displayPos;

  return (
    <section className="rounded-2xl border border-white/10 bg-[#12161f] p-5 shadow-xl">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-semibold text-white">Broadcast Deck</h2>
          {status === 'live' && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-red-600/20 px-2.5 py-0.5 text-xs font-semibold text-red-400 ring-1 ring-red-500/40">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
              ON AIR
            </span>
          )}
          {status === 'paused' && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-300 ring-1 ring-amber-500/35">
              PAUSED
            </span>
          )}
          {status === 'offline' && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-800 px-2.5 py-0.5 text-xs font-semibold text-zinc-400 ring-1 ring-white/10">
              OFFLINE
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#0b0d12] px-3 py-1.5 text-xs font-medium text-zinc-300">
          <Users className="h-3.5 w-3.5 text-violet-400" />
          <span>{viewerCount}</span>
          <span className="text-zinc-500">live {viewerCount === 1 ? 'viewer' : 'viewers'}</span>
        </div>
      </div>

      {actionError && (
        <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-300">
          {actionError}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left: Preview Player + Transport & Seek Controls */}
        <div className="space-y-4 lg:col-span-7">
          <VideoPlayer
            syncSignal={syncSignal}
            viewerCount={viewerCount}
            mode="admin-preview"
          />

          {/* Seek Timeline */}
          <div className="rounded-xl border border-white/10 bg-[#0b0d12] p-4">
            <div className="mb-2 flex items-center justify-between text-xs text-zinc-400">
              <span className="truncate font-medium text-zinc-200">
                {activeVideo ? activeVideo.title : 'No video selected'}
              </span>
              <span className="shrink-0 font-mono text-zinc-300">
                {formatDuration(effectiveSliderValue)} / {formatDuration(duration)}
              </span>
            </div>

            <input
              type="range"
              min={0}
              max={Math.max(duration, 1)}
              step={0.5}
              disabled={!activeVideo || duration <= 0 || busyAction}
              value={Math.min(effectiveSliderValue, Math.max(duration, 1))}
              onMouseDown={() => {
                setIsScrubbing(true);
                setScrubValue(displayPos);
              }}
              onTouchStart={() => {
                setIsScrubbing(true);
                setScrubValue(displayPos);
              }}
              onChange={(e) => {
                const val = Number.parseFloat(e.target.value);
                setScrubValue(val);
                if (!isScrubbing) {
                  setIsScrubbing(true);
                }
              }}
              onMouseUp={() => {
                if (isScrubbing) {
                  setIsScrubbing(false);
                  void runAction(() => onSeek(scrubValue));
                }
              }}
              onTouchEnd={() => {
                if (isScrubbing) {
                  setIsScrubbing(false);
                  void runAction(() => onSeek(scrubValue));
                }
              }}
              onKeyUp={() => {
                if (isScrubbing) {
                  setIsScrubbing(false);
                  void runAction(() => onSeek(scrubValue));
                }
              }}
              className="ds-slider w-full disabled:cursor-not-allowed disabled:opacity-40"
            />

            {/* Primary Transport Buttons */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {status === 'offline' ? (
                  <button
                    type="button"
                    disabled={busyAction || !activeVideo}
                    onClick={() => void runAction(() => onGoLive(activeVideo?.id))}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Radio className="h-4 w-4" />
                    Go Live
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void runAction(onEndStream)}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-red-600/20 px-4 py-2 text-xs font-semibold text-red-300 ring-1 ring-red-500/40 transition hover:bg-red-600 hover:text-white disabled:opacity-40"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    End Stream
                  </button>
                )}

                {status === 'live' && (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void runAction(onPause)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-white/10 px-3.5 py-2 text-xs font-medium text-zinc-100 transition hover:bg-white/15 disabled:opacity-40"
                  >
                    <Pause className="h-3.5 w-3.5" />
                    Pause
                  </button>
                )}

                {status === 'paused' && (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void runAction(onResume)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-40"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Resume
                  </button>
                )}

                <button
                  type="button"
                  disabled={busyAction || !activeVideo}
                  onClick={() => void runAction(onRestart)}
                  title="Restart video from 0:00 and go live"
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-white/10 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Restart
                </button>
              </div>

              {/* Loop Toggle */}
              <button
                type="button"
                disabled={busyAction}
                onClick={() =>
                  void runAction(() =>
                    onUpdateSettings({ loopVideo: !(payload?.loopVideo ?? false) })
                  )
                }
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition ${
                  payload?.loopVideo
                    ? 'bg-violet-600/25 text-violet-200 ring-1 ring-violet-500/50'
                    : 'bg-white/5 text-zinc-400 ring-1 ring-white/10 hover:text-zinc-200'
                }`}
              >
                <Repeat className="h-3.5 w-3.5" />
                Loop: {payload?.loopVideo ? 'On' : 'Off'}
              </button>
            </div>
          </div>
        </div>

        {/* Right: Quick Video Switcher + Stream Metadata Editor */}
        <div className="flex flex-col gap-4 lg:col-span-5">
          {/* Quick Switch Video Dropdown */}
          <div className="rounded-xl border border-white/10 bg-[#0b0d12] p-4">
            <label
              htmlFor="active-video-select"
              className="mb-2 block text-xs font-semibold tracking-wider text-zinc-400 uppercase"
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
              className="w-full rounded-lg border border-white/10 bg-[#12161f] px-3 py-2.5 text-sm text-zinc-100 outline-none focus:border-violet-500 disabled:opacity-50"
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
            <p className="mt-2 text-[11px] text-zinc-500">
              {status === 'live'
                ? 'Switching videos while live immediately transitions all viewers to the new video.'
                : 'Select a ready video here or click "Load to Stream" in the library below.'}
            </p>
          </div>

          {/* Stream Title & Description Editor */}
          <form
            onSubmit={(e) => void handleSaveSettings(e)}
            className="flex flex-1 flex-col rounded-xl border border-white/10 bg-[#0b0d12] p-4"
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-xs font-semibold tracking-wider text-zinc-400 uppercase">
                Public Stream Details
              </h3>
              {savedToast && (
                <span className="text-xs font-medium text-emerald-400">Saved!</span>
              )}
            </div>

            <div className="space-y-3">
              <div>
                <label htmlFor="stream-title" className="mb-1 block text-xs text-zinc-400">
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
                  className="w-full rounded-lg border border-white/10 bg-[#12161f] px-3 py-2 text-sm text-zinc-100 outline-none focus:border-violet-500"
                />
              </div>

              <div>
                <label htmlFor="stream-desc" className="mb-1 block text-xs text-zinc-400">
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
                  className="w-full resize-none rounded-lg border border-white/10 bg-[#12161f] px-3 py-2 text-sm text-zinc-100 outline-none focus:border-violet-500"
                />
              </div>
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="submit"
                disabled={savingSettings || !settingsDirty}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Save className="h-3.5 w-3.5" />
                {savingSettings ? 'Saving…' : 'Update Stream Info'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </section>
  );
}
