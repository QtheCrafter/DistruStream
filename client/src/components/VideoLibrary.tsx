import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Film,
  Loader2,
  Play,
  Radio,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { formatBytes, formatDuration } from '../lib/format';
import type { AdminVideoRecord, StreamStatus } from '../types';

interface VideoLibraryProps {
  videos: AdminVideoRecord[];
  activeVideoId: string | null;
  streamStatus: StreamStatus;
  onLoadVideo: (videoId: string) => Promise<void>;
  onRetryVideo: (videoId: string) => Promise<void>;
  onDeleteVideo: (videoId: string) => Promise<void>;
}

export function VideoLibrary({
  videos,
  activeVideoId,
  streamStatus,
  onLoadVideo,
  onRetryVideo,
  onDeleteVideo,
}: VideoLibraryProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedErrorId, setExpandedErrorId] = useState<string | null>(null);

  const handleDelete = async (video: AdminVideoRecord) => {
    const isCurrentlyLive = activeVideoId === video.id && streamStatus !== 'offline';
    const msg = isCurrentlyLive
      ? `"${video.title}" is currently loaded in an active broadcast. Deleting it will end the stream immediately and remove all HLS files. Continue?`
      : `Permanently delete "${video.title}" and all its transcoded HLS files from disk?`;

    if (!window.confirm(msg)) return;

    setBusyId(video.id);
    try {
      await onDeleteVideo(video.id);
    } finally {
      setBusyId(null);
    }
  };

  const handleLoad = async (videoId: string) => {
    setBusyId(videoId);
    try {
      await onLoadVideo(videoId);
    } finally {
      setBusyId(null);
    }
  };

  const handleRetry = async (videoId: string) => {
    setBusyId(videoId);
    try {
      await onRetryVideo(videoId);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="rounded-2xl border border-white/10 bg-[#12161f] p-5 shadow-xl">
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-white">Video Library</h2>
          <p className="text-xs text-zinc-400">
            {videos.length} {videos.length === 1 ? 'video' : 'videos'} stored on server
          </p>
        </div>
      </div>

      {videos.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/10 bg-[#0b0d12] py-12 text-center">
          <Film className="mb-3 h-8 w-8 text-zinc-600" />
          <p className="text-sm font-medium text-zinc-300">No videos uploaded yet</p>
          <p className="mt-1 text-xs text-zinc-500">
            Upload an MP4, MKV, MOV, or WebM file above to build your broadcast library.
          </p>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {videos.map((video) => {
            const isLoaded = activeVideoId === video.id;
            const isBusy = busyId === video.id;

            return (
              <div
                key={video.id}
                className={`flex flex-col overflow-hidden rounded-xl border bg-[#0b0d12] transition ${
                  isLoaded
                    ? 'border-violet-500/60 ring-1 ring-violet-500/30'
                    : 'border-white/10 hover:border-white/20'
                }`}
              >
                {/* Thumbnail */}
                <div className="relative aspect-video w-full bg-zinc-950">
                  {video.thumbnailUrl ? (
                    <img
                      src={video.thumbnailUrl}
                      alt={video.title}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-zinc-700">
                      <Film className="h-10 w-10" />
                    </div>
                  )}

                  {/* Status Badge */}
                  <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5">
                    {video.status === 'ready' && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/20 px-2 py-0.5 text-[11px] font-semibold text-emerald-300 backdrop-blur-md ring-1 ring-emerald-500/40">
                        <CheckCircle2 className="h-3 w-3" />
                        Ready
                      </span>
                    )}
                    {video.status === 'processing' && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-violet-600/80 px-2 py-0.5 text-[11px] font-semibold text-white backdrop-blur-md">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Processing
                      </span>
                    )}
                    {video.status === 'queued' && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-zinc-800/90 px-2 py-0.5 text-[11px] font-semibold text-zinc-300 backdrop-blur-md">
                        <Clock className="h-3 w-3" />
                        Queued
                      </span>
                    )}
                    {video.status === 'failed' && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-red-600/80 px-2 py-0.5 text-[11px] font-semibold text-white backdrop-blur-md">
                        <AlertTriangle className="h-3 w-3" />
                        Failed
                      </span>
                    )}

                    {isLoaded && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-violet-600 px-2 py-0.5 text-[11px] font-semibold text-white shadow">
                        <Radio className="h-3 w-3" />
                        {streamStatus === 'live' ? 'LIVE' : 'Loaded'}
                      </span>
                    )}
                  </div>

                  {/* Duration Pill */}
                  {video.duration > 0 && (
                    <span className="absolute right-2.5 bottom-2.5 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] text-zinc-100">
                      {formatDuration(video.duration)}
                    </span>
                  )}
                </div>

                {/* Details */}
                <div className="flex flex-1 flex-col p-3.5">
                  <h3 className="truncate text-sm font-semibold text-zinc-100" title={video.title}>
                    {video.title}
                  </h3>
                  <p className="mt-0.5 truncate text-[11px] text-zinc-500" title={video.originalFilename}>
                    {video.originalFilename} · {formatBytes(video.fileSizeBytes)}
                    {video.sourceWidth > 0 && ` · ${video.sourceWidth}×${video.sourceHeight}`}
                  </p>

                  {/* Quality Badges */}
                  {video.renditions.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-1">
                      {video.renditions.map((r) => (
                        <span
                          key={r}
                          className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] font-medium text-zinc-300"
                        >
                          {r}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Failed Error Details */}
                  {video.status === 'failed' && video.errorLog && (
                    <div className="mt-2.5">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedErrorId((cur) => (cur === video.id ? null : video.id))
                        }
                        className="cursor-pointer text-[11px] font-medium text-red-400 underline-offset-2 hover:underline"
                      >
                        {expandedErrorId === video.id ? 'Hide error log' : 'View error log'}
                      </button>
                      {expandedErrorId === video.id && (
                        <pre className="mt-1.5 max-h-28 overflow-auto rounded-lg border border-red-500/20 bg-red-950/30 p-2 font-mono text-[10px] whitespace-pre-wrap text-red-200">
                          {video.errorLog}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* Card Actions */}
                  <div className="mt-auto flex items-center justify-between gap-2 pt-4">
                    {video.status === 'ready' ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleLoad(video.id)}
                        className={`inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition disabled:opacity-40 ${
                          isLoaded
                            ? 'bg-violet-600/20 text-violet-200 ring-1 ring-violet-500/40 hover:bg-violet-600/30'
                            : 'bg-violet-600 text-white hover:bg-violet-500'
                        }`}
                      >
                        <Play className="h-3.5 w-3.5 fill-current" />
                        {isLoaded
                          ? streamStatus === 'live'
                            ? 'Currently Live'
                            : 'Loaded in Deck'
                          : streamStatus === 'live'
                            ? 'Switch Live'
                            : 'Load to Stream'}
                      </button>
                    ) : video.status === 'failed' && video.rawFilePath ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRetry(video.id)}
                        className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-2 text-xs font-semibold text-amber-200 ring-1 ring-amber-500/40 transition hover:bg-amber-500/30 disabled:opacity-40"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        Retry Transcode
                      </button>
                    ) : (
                      <div className="flex-1 text-xs text-zinc-500">
                        {video.status === 'processing'
                          ? 'Transcoding…'
                          : video.status === 'queued'
                            ? 'Waiting in queue…'
                            : 'Unavailable'}
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDelete(video)}
                      title="Delete video and HLS files"
                      className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-white/10 bg-white/[0.03] text-zinc-400 transition hover:border-red-500/40 hover:bg-red-500/15 hover:text-red-300 disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
