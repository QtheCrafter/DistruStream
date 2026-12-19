import { Radio, Settings, Users, Wifi, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { VideoPlayer, type SyncSignal } from '../components/VideoPlayer';
import { api } from '../lib/api';
import { createStreamSocket } from '../lib/socket';
import type { StreamSyncPayload } from '../types';

export function ViewerPage() {
  const [syncSignal, setSyncSignal] = useState<SyncSignal | null>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const [connected, setConnected] = useState(false);

  const socketRef = useRef<ReturnType<typeof createStreamSocket> | null>(null);
  const seqRef = useRef(0);

  const applyPayload = useCallback((payload: StreamSyncPayload, hard: boolean) => {
    seqRef.current += 1;
    setSyncSignal({
      payload,
      receivedAtPerf: performance.now(),
      hard,
      seq: seqRef.current,
    });
    setViewerCount(payload.viewerCount);
  }, []);

  useEffect(() => {
    let active = true;

    // Fetch initial state immediately for fast first paint
    api
      .getStreamState()
      .then((state) => {
        if (active) applyPayload(state, true);
      })
      .catch(() => {});

    const socket = createStreamSocket('viewer');
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
    });

    socket.on('disconnect', () => {
      setConnected(false);
    });

    socket.on('stream:state', (payload: StreamSyncPayload) => {
      applyPayload(payload, true);
    });

    socket.on('stream:sync', (payload: StreamSyncPayload) => {
      applyPayload(payload, false);
    });

    socket.on('viewers:count', (data: { count: number }) => {
      if (typeof data?.count === 'number') {
        setViewerCount(data.count);
      }
    });

    return () => {
      active = false;
      socket.disconnect();
      socketRef.current = null;
    };
  }, [applyPayload]);

  const handleRequestResync = useCallback(() => {
    socketRef.current?.emit('stream:request-sync');
  }, []);

  const payload = syncSignal?.payload ?? null;
  const status = payload?.status ?? 'offline';
  const streamTitle = payload?.streamTitle || 'Live Broadcast';
  const streamDescription = payload?.streamDescription || '';

  useEffect(() => {
    document.title =
      status === 'live' ? `LIVE · ${streamTitle} — DistruStream` : `${streamTitle} — DistruStream`;
  }, [status, streamTitle]);

  return (
    <div className="flex min-h-screen flex-col bg-[#0b0d12] text-zinc-100">
      {/* Minimal Owncast-style Header */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0b0d12]/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-600/20 text-violet-400 ring-1 ring-violet-500/30">
              <Radio className="h-4 w-4" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-white">DistruStream</span>
            {status === 'live' && (
              <span className="hidden items-center gap-1.5 rounded-full bg-red-600/15 px-2.5 py-0.5 text-[11px] font-bold tracking-wider text-red-400 ring-1 ring-red-500/30 sm:inline-flex">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
                LIVE
              </span>
            )}
          </div>

          <div className="flex items-center gap-3">
            <div
              title={connected ? 'Connected to live sync server' : 'Reconnecting…'}
              className="hidden items-center gap-1.5 text-xs text-zinc-400 sm:flex"
            >
              {connected ? (
                <Wifi className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 text-amber-400" />
              )}
              <span>{connected ? 'Synced' : 'Reconnecting…'}</span>
            </div>

            <div className="flex items-center gap-1.5 rounded-full border border-white/10 bg-[#12161f] px-3 py-1 text-xs font-medium text-zinc-300">
              <Users className="h-3.5 w-3.5 text-violet-400" />
              <span>{viewerCount}</span>
              <span className="hidden text-zinc-500 sm:inline">watching</span>
            </div>

            <Link
              to="/admin"
              title="Admin Panel"
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-1.5 text-xs font-medium text-zinc-400 transition hover:border-white/20 hover:bg-white/[0.08] hover:text-zinc-100"
            >
              <Settings className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Admin</span>
            </Link>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
        {/* 16:9 Live Video Player */}
        <VideoPlayer
          syncSignal={syncSignal}
          viewerCount={viewerCount}
          mode="viewer"
          onRequestResync={handleRequestResync}
        />

        {/* Stream Title & Description Card */}
        <section className="mt-5 rounded-2xl border border-white/[0.08] bg-[#12161f] p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                {status === 'live' && (
                  <span className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-2 py-0.5 text-[11px] font-bold tracking-wider text-white uppercase">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
                    LIVE
                  </span>
                )}
                {status === 'paused' && (
                  <span className="inline-flex items-center rounded-md bg-amber-500/20 px-2 py-0.5 text-[11px] font-bold tracking-wider text-amber-300 uppercase ring-1 ring-amber-500/40">
                    PAUSED
                  </span>
                )}
                {status === 'offline' && (
                  <span className="inline-flex items-center rounded-md bg-zinc-800 px-2 py-0.5 text-[11px] font-bold tracking-wider text-zinc-400 uppercase">
                    OFFLINE
                  </span>
                )}

                {payload?.video?.renditions && payload.video.renditions.length > 0 && (
                  <span className="rounded-md bg-white/[0.05] px-2 py-0.5 font-mono text-[11px] text-zinc-400">
                    Up to {payload.video.renditions[0]} HLS
                  </span>
                )}
              </div>

              <h1 className="text-xl font-bold tracking-tight text-white sm:text-2xl">
                {streamTitle}
              </h1>
            </div>

            <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-[#0b0d12] px-3.5 py-2 text-xs text-zinc-300">
              <Users className="h-4 w-4 text-violet-400" />
              <span className="font-semibold text-white">{viewerCount}</span>
              <span className="text-zinc-500">{viewerCount === 1 ? 'viewer' : 'viewers'}</span>
            </div>
          </div>

          {streamDescription && (
            <div className="mt-4 border-t border-white/[0.07] pt-4">
              <p className="text-sm leading-relaxed whitespace-pre-wrap text-zinc-300">
                {streamDescription}
              </p>
            </div>
          )}
        </section>
      </main>

      <footer className="border-t border-white/[0.06] py-5 text-center text-xs text-zinc-600">
        Self-hosted live streaming powered by DistruStream
      </footer>
    </div>
  );
}
