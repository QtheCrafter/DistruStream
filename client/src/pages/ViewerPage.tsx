import { Radio, Settings, Users, Wifi, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { VideoPlayer, type SyncSignal } from '../components/VideoPlayer';
import { getStreamState } from '../lib/publicApi';
import { createStreamSocket } from '../lib/socket';
import { isFresherServerTime } from '../lib/streamSync';
import type { StreamSyncPayload } from '../types';

export function ViewerPage() {
  const [syncSignal, setSyncSignal] = useState<SyncSignal | null>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const [connected, setConnected] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const socketRef = useRef<ReturnType<typeof createStreamSocket> | null>(null);
  const seqRef = useRef(0);
  const lastServerTimeRef = useRef<number | null>(null);
  const activeRef = useRef(true);

  const applyPayload = useCallback((payload: StreamSyncPayload, hard: boolean) => {
    if (!isFresherServerTime(payload.serverTime, lastServerTimeRef.current)) {
      return;
    }
    lastServerTimeRef.current = payload.serverTime;
    seqRef.current += 1;
    setSyncSignal({
      payload,
      receivedAtPerf: performance.now(),
      hard,
      seq: seqRef.current,
    });
    setViewerCount(payload.viewerCount);
    setInitialLoading(false);
    setLoadError(null);
  }, []);

  const fetchStreamState = useCallback(async () => {
    try {
      const state = await getStreamState();
      if (activeRef.current) {
        applyPayload(state, true);
      }
    } catch (err) {
      if (activeRef.current && lastServerTimeRef.current === null) {
        setLoadError(err instanceof Error ? err.message : 'Unable to load stream status.');
        setInitialLoading(false);
      }
    }
  }, [applyPayload]);

  useEffect(() => {
    activeRef.current = true;

    // Fetch initial state immediately for fast first paint
    void fetchStreamState();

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
      activeRef.current = false;
      socket.disconnect();
      socketRef.current = null;
      lastServerTimeRef.current = null;
    };
  }, [applyPayload, fetchStreamState]);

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
    <div className="flex min-h-screen flex-col bg-canvas text-fg">
      <header className="sticky top-0 z-30 border-b border-line bg-surface">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <Radio className="h-4 w-4 shrink-0 text-fg" aria-hidden="true" />
            <span className="truncate text-sm font-semibold tracking-tight text-fg">
              DistruStream
            </span>
          </div>

          <div className="flex items-center gap-3 sm:gap-4">
            <div
              title={connected ? 'Connected to live sync server' : 'Reconnecting…'}
              className="hidden items-center gap-1.5 text-xs text-fg-secondary sm:flex"
            >
              {connected ? (
                <Wifi className="h-3.5 w-3.5 text-ok-fg" aria-hidden="true" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 text-warn-fg" aria-hidden="true" />
              )}
              <span>{connected ? 'Synced' : 'Reconnecting…'}</span>
            </div>

            <div className="flex items-center gap-1.5 text-xs font-medium text-fg-secondary tabular-nums">
              <Users className="h-3.5 w-3.5 text-fg-muted" aria-hidden="true" />
              <span className="text-fg">{viewerCount}</span>
              <span className="hidden text-fg-muted sm:inline">watching</span>
            </div>

            <Link
              to="/admin"
              aria-label="Admin panel"
              title="Admin panel"
              className="inline-flex items-center gap-1.5 rounded-md border border-line bg-transparent px-2.5 py-1.5 text-xs font-medium text-fg-secondary transition-colors hover:border-line-ui hover:bg-surface-raised hover:text-fg"
            >
              <Settings className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Admin</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
        {loadError && (
          <div
            role="alert"
            className="mb-4 flex items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-bg px-4 py-2.5 text-xs text-danger-fg"
          >
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => {
                setLoadError(null);
                setInitialLoading(true);
                void fetchStreamState();
              }}
              className="shrink-0 cursor-pointer rounded border border-danger-border px-2.5 py-1 text-xs font-medium text-fg transition-colors hover:bg-live"
            >
              Retry
            </button>
          </div>
        )}

        {initialLoading ? (
          <div
            role="status"
            className="flex aspect-video w-full items-center justify-center rounded-lg border border-line bg-surface-video text-sm text-fg-secondary"
          >
            Loading stream…
          </div>
        ) : (
          <VideoPlayer
            syncSignal={syncSignal}
            mode="viewer"
            onRequestResync={handleRequestResync}
          />
        )}

        <section className="mt-5 border-t border-line pt-5">
          <div className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {status === 'live' && (
                <span className="inline-flex items-center rounded bg-live px-2 py-0.5 text-[11px] font-semibold tracking-wider text-fg uppercase">
                  LIVE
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

              {payload?.video?.renditions && payload.video.renditions.length > 0 && (
                <span className="rounded bg-surface-raised px-2 py-0.5 font-mono text-[11px] text-fg-secondary tabular-nums">
                  Up to {payload.video.renditions[0]} HLS
                </span>
              )}
            </div>

            <h1 className="text-xl font-semibold tracking-tight text-fg sm:text-2xl">
              {streamTitle}
            </h1>
          </div>

          {streamDescription && (
            <p className="mt-3 max-w-3xl text-sm leading-relaxed whitespace-pre-wrap text-fg-secondary">
              {streamDescription}
            </p>
          )}
        </section>
      </main>

      <footer className="border-t border-line py-4 text-center text-xs text-fg-muted">
        DistruStream
      </footer>
    </div>
  );
}
