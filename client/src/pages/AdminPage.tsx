import { ExternalLink, LogOut, Radio, Wifi, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { BroadcastDeck } from '../components/BroadcastDeck';
import { UploadPanel } from '../components/UploadPanel';
import type { SyncSignal } from '../components/VideoPlayer';
import { VideoLibrary } from '../components/VideoLibrary';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { createStreamSocket } from '../lib/socket';
import { isFresherServerTime } from '../lib/streamSync';
import type {
  AdminVideoRecord,
  StreamSyncPayload,
  TranscodeProgressPayload,
} from '../types';

interface SocketAck {
  ok: boolean;
  error?: string;
  state?: StreamSyncPayload;
}

export function AdminPage() {
  const { user, loading, logout, clearAuth } = useAuth();
  const navigate = useNavigate();

  const [syncSignal, setSyncSignal] = useState<SyncSignal | null>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const [connected, setConnected] = useState(false);
  const [videos, setVideos] = useState<AdminVideoRecord[]>([]);
  const [activeProgress, setActiveProgress] = useState<TranscodeProgressPayload | null>(null);
  const [deleteRawAfterTranscode, setDeleteRawAfterTranscode] = useState(false);
  const [maxUploadSizeBytes, setMaxUploadSizeBytes] = useState<number | undefined>(undefined);
  const [videosError, setVideosError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const socketRef = useRef<ReturnType<typeof createStreamSocket> | null>(null);
  const socketConnectedRef = useRef(false);
  const hasConnectedOnceRef = useRef(false);
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const lastServerTimeRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    document.title = 'Admin Dashboard — DistruStream';
  }, []);

  const applyStreamPayload = useCallback((payload: StreamSyncPayload, hard: boolean) => {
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
    setStreamError(null);
  }, []);

  const fetchVideos = useCallback(async () => {
    try {
      const data = await api.listVideos();
      if (!mountedRef.current) return;
      setVideos(data.videos);
      setActiveProgress(data.activeProgress);
      setDeleteRawAfterTranscode(data.deleteRawAfterTranscode);
      setMaxUploadSizeBytes(
        typeof data.maxUploadSizeBytes === 'number' ? data.maxUploadSizeBytes : undefined
      );
      setVideosError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setVideosError(err instanceof Error ? err.message : 'Failed to load video library.');
    }
  }, []);

  const fetchStreamState = useCallback(async () => {
    try {
      const state = await api.getStreamState();
      if (!mountedRef.current) return;
      applyStreamPayload(state, true);
    } catch (err) {
      if (!mountedRef.current) return;
      setStreamError(err instanceof Error ? err.message : 'Failed to load stream state.');
    }
  }, [applyStreamPayload]);

  useEffect(() => {
    if (!user) return;
    let active = true;

    void fetchVideos();
    api
      .getStreamState()
      .then((state) => {
        if (active) applyStreamPayload(state, true);
      })
      .catch((err: unknown) => {
        if (active) {
          setStreamError(err instanceof Error ? err.message : 'Failed to load stream state.');
        }
      });

    const socket = createStreamSocket('admin');
    socketRef.current = socket;

    socket.on('connect', () => {
      socketConnectedRef.current = true;
      setConnected(true);
      if (hasConnectedOnceRef.current) {
        void fetchVideos();
      } else {
        hasConnectedOnceRef.current = true;
      }
    });

    socket.on('disconnect', () => {
      socketConnectedRef.current = false;
      setConnected(false);
    });

    socket.on('connect_error', () => {
      socketConnectedRef.current = false;
      setConnected(false);
    });

    socket.on('admin:unauthorized', () => {
      socketConnectedRef.current = false;
      clearAuth();
      navigate('/admin/login', { replace: true });
    });

    socket.on('stream:state', (payload: StreamSyncPayload) => {
      applyStreamPayload(payload, true);
    });

    socket.on('stream:sync', (payload: StreamSyncPayload) => {
      applyStreamPayload(payload, false);
    });

    socket.on('viewers:count', (data: { count: number }) => {
      if (typeof data?.count === 'number') {
        setViewerCount(data.count);
      }
    });

    socket.on('transcode:progress', (progress: TranscodeProgressPayload) => {
      setActiveProgress(progress);
    });

    socket.on('video:updated', (updated: AdminVideoRecord) => {
      setVideos((prev) => {
        const idx = prev.findIndex((v) => v.id === updated.id);
        if (idx === -1) return [updated, ...prev];
        const copy = [...prev];
        copy[idx] = updated;
        return copy;
      });
      if (updated.status === 'ready' || updated.status === 'failed') {
        setActiveProgress((cur) => (cur?.videoId === updated.id ? null : cur));
      }
    });

    socket.on('videos:refresh', () => {
      void fetchVideos();
    });

    return () => {
      active = false;
      socketConnectedRef.current = false;
      hasConnectedOnceRef.current = false;
      lastServerTimeRef.current = null;
      socket.disconnect();
      socketRef.current = null;
    };
  }, [user, applyStreamPayload, fetchVideos, clearAuth, navigate]);

  const emitAdminControl = useCallback(
    async (
      event: string,
      payload: Record<string, unknown> | undefined,
      restFallback: () => Promise<StreamSyncPayload>
    ) => {
      const socket = socketRef.current;
      if (socket && socket.connected) {
        await new Promise<void>((resolve, reject) => {
          socket.timeout(6000).emit(event, payload ?? {}, (err: unknown, ack?: SocketAck) => {
            if (err) {
              reject(new Error('Control request timed out'));
              return;
            }
            if (!ack?.ok) {
              reject(new Error(ack?.error || 'Control command rejected'));
              return;
            }
            if (ack.state) {
              applyStreamPayload(ack.state, true);
            }
            resolve();
          });
        });
        return;
      }

      const state = await restFallback();
      applyStreamPayload(state, true);
    },
    [applyStreamPayload]
  );

  const handleGoLive = useCallback(
    (videoId?: string) => emitAdminControl('admin:go-live', { videoId }, () => api.goLive(videoId)),
    [emitAdminControl]
  );

  const handlePause = useCallback(
    () => emitAdminControl('admin:pause', undefined, () => api.pauseStream()),
    [emitAdminControl]
  );

  const handleResume = useCallback(
    () => emitAdminControl('admin:resume', undefined, () => api.resumeStream()),
    [emitAdminControl]
  );

  const handleSeek = useCallback(
    (position: number) => emitAdminControl('admin:seek', { position }, () => api.seekStream(position)),
    [emitAdminControl]
  );

  const handleRestart = useCallback(
    () => emitAdminControl('admin:restart', undefined, () => api.restartStream()),
    [emitAdminControl]
  );

  const handleEndStream = useCallback(
    () => emitAdminControl('admin:end-stream', undefined, () => api.endStream()),
    [emitAdminControl]
  );

  const handleSwitchVideo = useCallback(
    (videoId: string) =>
      emitAdminControl('admin:load-video', { videoId }, () => api.loadVideo(videoId)),
    [emitAdminControl]
  );

  const handleUpdateSettings = useCallback(
    (settings: { streamTitle?: string; streamDescription?: string; loopVideo?: boolean }) =>
      emitAdminControl('admin:update-settings', settings, () => api.updateStreamSettings(settings)),
    [emitAdminControl]
  );

  const handleUploadComplete = useCallback(() => {
    if (!socketConnectedRef.current) {
      void fetchVideos();
    }
  }, [fetchVideos]);

  const handleRetryVideo = useCallback(
    async (videoId: string) => {
      await api.retryVideo(videoId);
      if (!socketConnectedRef.current) {
        await fetchVideos();
      }
    },
    [fetchVideos]
  );

  const handleDeleteVideo = useCallback(
    async (videoId: string) => {
      await api.deleteVideo(videoId);
      if (!socketConnectedRef.current) {
        await fetchVideos();
      }
    },
    [fetchVideos]
  );

  const handleLogout = useCallback(async () => {
    setLogoutError(null);
    try {
      await logout();
      navigate('/admin/login', { replace: true });
    } catch (err) {
      if (mountedRef.current) {
        setLogoutError(err instanceof Error ? err.message : 'Sign out failed.');
      }
    }
  }, [logout, navigate]);

  const readyVideos = useMemo(
    () => videos.filter((v) => v.status === 'ready'),
    [videos]
  );

  const combinedError = [videosError, streamError].filter(Boolean).join(' · ');

  if (loading) {
    return (
      <div
        role="status"
        className="flex min-h-screen items-center justify-center bg-canvas"
      >
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-fg" />
        <span className="sr-only">Loading</span>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/admin/login" replace />;
  }

  return (
    <div className="min-h-screen bg-canvas text-fg">
      <header className="sticky top-0 z-30 border-b border-line bg-surface">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <Radio className="h-4 w-4 shrink-0 text-fg" aria-hidden="true" />
            <span className="truncate text-sm font-semibold tracking-tight text-fg">
              DistruStream <span className="font-normal text-fg-muted">/ Admin</span>
            </span>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            <div className="hidden items-center gap-1.5 text-xs text-fg-secondary md:flex">
              {connected ? (
                <Wifi className="h-3.5 w-3.5 text-ok-fg" aria-hidden="true" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 text-warn-fg" aria-hidden="true" />
              )}
              <span>{connected ? 'Connected' : 'Reconnecting…'}</span>
            </div>

            <a
              href="/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-line bg-transparent px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:border-line-ui hover:bg-surface-raised sm:px-3"
            >
              <span className="sm:hidden">Stream</span>
              <span className="hidden sm:inline">View Stream</span>
              <ExternalLink className="h-3.5 w-3.5 text-fg-muted" aria-hidden="true" />
            </a>

            <button
              type="button"
              onClick={() => void handleLogout()}
              aria-label="Sign out"
              title="Sign out"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-transparent px-2.5 py-1.5 text-xs font-medium text-fg-secondary transition-colors hover:border-danger-text hover:bg-danger-bg hover:text-danger-fg sm:px-3"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Sign Out ({user.username})</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {logoutError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-bg px-4 py-2.5 text-xs text-danger-fg"
          >
            <span>{logoutError}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="cursor-pointer rounded border border-danger-border px-2.5 py-1 text-xs font-medium text-fg transition-colors hover:bg-live"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => setLogoutError(null)}
                className="cursor-pointer rounded border border-danger-border px-2.5 py-1 text-xs text-danger-fg transition-colors hover:bg-live hover:text-fg"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {combinedError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-bg px-4 py-2.5 text-xs text-danger-fg"
          >
            <span>{combinedError}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (videosError) void fetchVideos();
                  if (streamError) void fetchStreamState();
                }}
                className="cursor-pointer rounded border border-danger-border px-2.5 py-1 text-xs font-medium text-fg transition-colors hover:bg-live"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => {
                  setVideosError(null);
                  setStreamError(null);
                }}
                className="cursor-pointer rounded border border-danger-border px-2.5 py-1 text-xs text-danger-fg transition-colors hover:bg-live hover:text-fg"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        <BroadcastDeck
          syncSignal={syncSignal}
          viewerCount={viewerCount}
          readyVideos={readyVideos}
          onGoLive={handleGoLive}
          onPause={handlePause}
          onResume={handleResume}
          onSeek={handleSeek}
          onRestart={handleRestart}
          onEndStream={handleEndStream}
          onSwitchVideo={handleSwitchVideo}
          onUpdateSettings={handleUpdateSettings}
        />

        <UploadPanel
          videos={videos}
          activeProgress={activeProgress}
          deleteRawAfterTranscode={deleteRawAfterTranscode}
          maxUploadSizeBytes={maxUploadSizeBytes}
          onUploadComplete={handleUploadComplete}
        />

        <VideoLibrary
          videos={videos}
          activeVideoId={syncSignal?.payload.activeVideoId ?? null}
          streamStatus={syncSignal?.payload.status ?? 'offline'}
          onLoadVideo={handleSwitchVideo}
          onRetryVideo={handleRetryVideo}
          onDeleteVideo={handleDeleteVideo}
        />
      </main>
    </div>
  );
}
