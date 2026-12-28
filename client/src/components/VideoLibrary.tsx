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
import { memo, useState } from 'react';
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

export const VideoLibrary = memo(function VideoLibrary({
  videos,
  activeVideoId,
  streamStatus,
  onLoadVideo,
  onRetryVideo,
  onDeleteVideo,
}: VideoLibraryProps) {
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [expandedErrorId, setExpandedErrorId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const markBusy = (id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleConfirmDelete = async (video: AdminVideoRecord) => {
    setConfirmDeleteId(null);
    markBusy(video.id, true);
    setActionError(null);
    try {
      await onDeleteVideo(video.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete video.');
    } finally {
      markBusy(video.id, false);
    }
  };

  const handleLoad = async (videoId: string) => {
    markBusy(videoId, true);
    setActionError(null);
    try {
      await onLoadVideo(videoId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to load video.');
    } finally {
      markBusy(videoId, false);
    }
  };

  const handleRetry = async (videoId: string) => {
    markBusy(videoId, true);
    setActionError(null);
    try {
      await onRetryVideo(videoId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to retry transcode.');
    } finally {
      markBusy(videoId, false);
    }
  };

  return (
    <section className="rounded-lg border border-line bg-surface p-5">
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold text-fg">Video Library</h2>
          <p className="text-xs text-fg-secondary tabular-nums">
            {videos.length} {videos.length === 1 ? 'video' : 'videos'} stored on server
          </p>
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between gap-3 rounded-md border border-danger-border bg-danger-bg px-4 py-2.5 text-xs text-danger-fg"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="shrink-0 cursor-pointer rounded border border-danger-border px-2.5 py-0.5 text-xs text-danger-fg transition-colors hover:bg-live hover:text-fg"
          >
            Dismiss
          </button>
        </div>
      )}

      {videos.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-md border border-dashed border-line bg-canvas py-12 text-center">
          <Film className="mb-3 h-6 w-6 text-fg-muted" aria-hidden="true" />
          <p className="text-sm font-medium text-fg">No videos uploaded yet</p>
          <p className="mt-1 text-xs text-fg-muted">
            Upload an MP4, MKV, MOV, or WebM file above to build your library.
          </p>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {videos.map((video) => {
            const isLoaded = activeVideoId === video.id;
            const isBusy = busyIds.has(video.id);
            const isConfirming = confirmDeleteId === video.id;
            const isCurrentlyLive = isLoaded && streamStatus !== 'offline';

            return (
              <div
                key={video.id}
                className={`flex flex-col overflow-hidden rounded-md border bg-canvas transition-colors ${
                  isLoaded ? 'border-line-strong' : 'border-line hover:border-line-ui'
                }`}
              >
                {/* Thumbnail */}
                <div className="relative aspect-video w-full bg-surface">
                  {video.thumbnailUrl ? (
                    <img
                      src={video.thumbnailUrl}
                      alt={video.title}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-fg-muted">
                      <Film className="h-8 w-8" aria-hidden="true" />
                    </div>
                  )}

                  {/* Solid Opaque Status Badges */}
                  <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5">
                    {video.status === 'ready' && (
                      <span className="inline-flex items-center gap-1 rounded bg-ok-bg px-2 py-0.5 text-[11px] font-semibold text-ok-fg">
                        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                        Ready
                      </span>
                    )}
                    {video.status === 'processing' && (
                      <span className="inline-flex items-center gap-1 rounded bg-surface-raised px-2 py-0.5 text-[11px] font-semibold text-fg">
                        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        Processing
                      </span>
                    )}
                    {video.status === 'queued' && (
                      <span className="inline-flex items-center gap-1 rounded bg-surface px-2 py-0.5 text-[11px] font-semibold text-fg-secondary">
                        <Clock className="h-3 w-3" aria-hidden="true" />
                        Queued
                      </span>
                    )}
                    {video.status === 'failed' && (
                      <span className="inline-flex items-center gap-1 rounded bg-danger-bg px-2 py-0.5 text-[11px] font-semibold text-danger-fg">
                        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                        Failed
                      </span>
                    )}

                    {isLoaded && (
                      <span
                        className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold ${
                          streamStatus === 'live'
                            ? 'bg-live text-fg'
                            : 'bg-accent text-accent-fg'
                        }`}
                      >
                        <Radio className="h-3 w-3" aria-hidden="true" />
                        {streamStatus === 'live' ? 'LIVE' : 'Loaded'}
                      </span>
                    )}
                  </div>

                  {/* Solid Duration Tag */}
                  {video.duration > 0 && (
                    <span className="absolute right-2.5 bottom-2.5 rounded bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-fg tabular-nums">
                      {formatDuration(video.duration)}
                    </span>
                  )}
                </div>

                {/* Details */}
                <div className="flex flex-1 flex-col p-3.5">
                  <h3 className="truncate text-sm font-semibold text-fg" title={video.title}>
                    {video.title}
                  </h3>
                  <p
                    className="mt-0.5 truncate text-xs text-fg-muted tabular-nums"
                    title={video.originalFilename}
                  >
                    {video.originalFilename} · {formatBytes(video.fileSizeBytes)}
                    {video.sourceWidth > 0 && ` · ${video.sourceWidth}×${video.sourceHeight}`}
                  </p>

                  {/* Quality Tags */}
                  {video.renditions.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-1">
                      {video.renditions.map((r) => (
                        <span
                          key={r}
                          className="rounded bg-surface-raised px-1.5 py-0.5 font-mono text-[11px] font-medium text-fg-secondary tabular-nums"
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
                        aria-expanded={expandedErrorId === video.id}
                        onClick={() =>
                          setExpandedErrorId((cur) => (cur === video.id ? null : video.id))
                        }
                        className="cursor-pointer text-xs font-medium text-danger-text underline-offset-2 hover:underline"
                      >
                        {expandedErrorId === video.id ? 'Hide error log' : 'View error log'}
                      </button>
                      {expandedErrorId === video.id && (
                        <pre className="mt-1.5 max-h-28 overflow-auto rounded border border-danger-border bg-danger-bg p-2 font-mono text-xs whitespace-pre-wrap text-danger-fg">
                          {video.errorLog}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* Card Actions */}
                  <div className="mt-auto pt-4">
                    {isConfirming ? (
                      <div className="flex items-center justify-between gap-2 rounded-md border border-danger-border bg-danger-bg px-2.5 py-1.5">
                        <span className="truncate text-xs text-danger-fg">
                          {isCurrentlyLive ? 'End live & delete?' : 'Delete video?'}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleConfirmDelete(video)}
                            className="cursor-pointer rounded bg-live px-2.5 py-1 text-xs font-semibold text-fg transition-colors hover:bg-live-hover disabled:opacity-45"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="cursor-pointer rounded border border-danger-border px-2 py-1 text-xs text-danger-fg transition-colors hover:text-fg"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-2">
                        {video.status === 'ready' ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleLoad(video.id)}
                            className={`inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 py-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                              isLoaded
                                ? 'border border-line-strong bg-surface-raised text-fg hover:bg-line'
                                : 'bg-accent text-accent-fg hover:bg-accent-hover'
                            }`}
                          >
                            <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                            {isLoaded
                              ? streamStatus === 'live'
                                ? 'Currently Live'
                                : 'Loaded in Deck'
                              : streamStatus === 'live'
                                ? 'Switch Live'
                                : 'Load to Stream'}
                          </button>
                        ) : video.status === 'failed' && video.hasRawFile ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRetry(video.id)}
                            className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-warn-border bg-warn-bg px-3 py-2 text-xs font-semibold text-warn-fg transition-colors hover:bg-warn hover:text-[#0a0a0a] disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                            Retry Transcode
                          </button>
                        ) : (
                          <div className="flex-1 text-xs text-fg-muted">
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
                          onClick={() => setConfirmDeleteId(video.id)}
                          aria-label={`Delete ${video.title}`}
                          title="Delete video and HLS files"
                          className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-line bg-surface text-fg-secondary transition-colors hover:border-danger-text hover:bg-danger-bg hover:text-danger-fg disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
