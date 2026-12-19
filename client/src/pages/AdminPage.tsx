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
  const { user, loading, logout } = useAuth();
  const navigate = useNavigate();

  const [syncSignal, setSyncSignal] = useState<SyncSignal | null>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const [connected, setConnected] = useState(false);
  const [videos, setVideos] = useState<AdminVideoRecord[]>([]);
  const [activeProgress, setActiveProgress] = useState<TranscodeProgressPayload | null>(null);
  const [deleteRawAfterTranscode, setDeleteRawAfterTranscode] = useState(false);

  const socketRef = useRef<ReturnType<typeof createStreamSocket> | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    document.title = 'Admin Dashboard — DistruStream';
  }, []);

  const applyStreamPayload = useCallback((payload: StreamSyncPayload, hard: boolean) => {
    seqRef.current += 1;
    setSyncSignal({
      payload,
      receivedAtPerf: performance.now(),
      hard,
      seq: seqRef.current,
    });
    setViewerCount(payload.viewerCount);
  }, []);

  const fetchVideos = useCallback(async () => {
    try {
      const data = await api.listVideos();
      setVideos(data.videos);
      setActiveProgress(data.activeProgress);
      setDeleteRawAfterTranscode(data.deleteRawAfterTranscode);
    } catch {
      // Auth redirect handled if session expired
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    let active = true;

    void fetchVideos();
    api
      .getStreamState()
      .then((state) => {
        if (active) applyStreamPayload(state, true);
      })
      .catch(() => {});

    const socket = createStreamSocket('admin');
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
    });

    socket.on('disconnect', () => {
      setConnected(false);
    });

    socket.on('admin:unauthorized', () => {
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
      socket.disconnect();
      socketRef.current = null;
    };
  }, [user, applyStreamPayload, fetchVideos, navigate]);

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

  const readyVideos = useMemo(
    () => videos.filter((v) => v.status === 'ready'),
    [videos]
  );

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0b0d12]">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-white/15 border-t-violet-500" />
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/admin/login" replace />;
  }

  return (
    <div className="min-h-screen bg-[#0b0d12] text-zinc-100">
      {/* Top Navigation */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0b0d12]/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-600/20 text-violet-400 ring-1 ring-violet-500/30">
              <Radio className="h-4 w-4" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-white">
              DistruStream <span className="text-zinc-500">/ Admin</span>
            </span>
          </div>

          <div className="flex items-center gap-2.5 sm:gap-3">
            <div className="hidden items-center gap-1.5 text-xs text-zinc-400 md:flex">
              {connected ? (
                <Wifi className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 text-amber-400" />
              )}
              <span>{connected ? 'Socket Connected' : 'Reconnecting…'}</span>
            </div>

            <a
              href="/"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08]"
            >
              <span>View Public Stream</span>
              <ExternalLink className="h-3.5 w-3.5 text-zinc-400" />
            </a>

            <button
              type="button"
              onClick={async () => {
                await logout();
                navigate('/admin/login', { replace: true });
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-zinc-400 transition hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-300"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Sign Out ({user.username})</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Dashboard Sections */}
      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        <BroadcastDeck
          syncSignal={syncSignal}
          viewerCount={viewerCount}
          readyVideos={readyVideos}
          onGoLive={(videoId) =>
            emitAdminControl('admin:go-live', { videoId }, () => api.goLive(videoId))
          }
          onPause={() => emitAdminControl('admin:pause', undefined, () => api.pauseStream())}
          onResume={() => emitAdminControl('admin:resume', undefined, () => api.resumeStream())}
          onSeek={(position) =>
            emitAdminControl('admin:seek', { position }, () => api.seekStream(position))
          }
          onRestart={() => emitAdminControl('admin:restart', undefined, () => api.restartStream())}
          onEndStream={() =>
            emitAdminControl('admin:end-stream', undefined, () => api.endStream())
          }
          onSwitchVideo={(videoId) =>
            emitAdminControl('admin:load-video', { videoId }, () => api.loadVideo(videoId))
          }
          onUpdateSettings={(settings) =>
            emitAdminControl('admin:update-settings', settings, () =>
              api.updateStreamSettings(settings)
            )
          }
        />

        <UploadPanel
          videos={videos}
          activeProgress={activeProgress}
          deleteRawAfterTranscode={deleteRawAfterTranscode}
          onUploadComplete={() => {
            void fetchVideos();
          }}
        />

        <VideoLibrary
          videos={videos}
          activeVideoId={syncSignal?.payload.activeVideoId ?? null}
          streamStatus={syncSignal?.payload.status ?? 'offline'}
          onLoadVideo={(videoId) =>
            emitAdminControl('admin:load-video', { videoId }, () => api.loadVideo(videoId))
          }
          onRetryVideo={async (videoId) => {
            await api.retryVideo(videoId);
            await fetchVideos();
          }}
          onDeleteVideo={async (videoId) => {
            await api.deleteVideo(videoId);
            await fetchVideos();
          }}
        />
      </main>
    </div>
  );
}
