import { Clock, Cpu, Film, UploadCloud, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { uploadVideoFile, type UploadProgressInfo } from '../lib/api';
import { formatBytes, formatEta } from '../lib/format';
import { ACCEPT_VIDEO_EXTENSIONS, validateUploadFile } from '../lib/upload';
import type { AdminVideoRecord, TranscodeProgressPayload } from '../types';

interface UploadPanelProps {
  videos: AdminVideoRecord[];
  activeProgress: TranscodeProgressPayload | null;
  deleteRawAfterTranscode: boolean;
  maxUploadSizeBytes?: number;
  onUploadComplete: () => void;
}

const STAGE_LABELS: Record<TranscodeProgressPayload['stage'], string> = {
  probing: 'Analyzing source with FFprobe…',
  thumbnail: 'Generating thumbnail…',
  transcoding: 'Transcoding multi-bitrate HLS…',
  finalizing: 'Finalizing playlists & cleanup…',
};

export function UploadPanel({
  videos,
  activeProgress,
  deleteRawAfterTranscode,
  maxUploadSizeBytes,
  onUploadComplete,
}: UploadPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortUploadRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortUploadRef.current?.();
      abortUploadRef.current = null;
    };
  }, []);

  const [dragActive, setDragActive] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [customTitle, setCustomTitle] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgressInfo | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const pipelineVideos = videos.filter(
    (v) => v.status === 'processing' || v.status === 'queued'
  );

  const pickFile = (file: File) => {
    const check = validateUploadFile(file, maxUploadSizeBytes);
    if (!check.valid) {
      setSelectedFile(null);
      setCustomTitle('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      setUploadError(check.error);
      return;
    }

    setUploadError(null);
    setSelectedFile(file);
    const defaultTitle = file.name.replace(/\.[^.]+$/, '');
    setCustomTitle(defaultTitle);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragActive(false);
    if (uploading) return;
    const file = e.dataTransfer.files?.[0];
    if (file) pickFile(file);
  };

  const handleStartUpload = async () => {
    if (!selectedFile || uploading) return;
    const check = validateUploadFile(selectedFile, maxUploadSizeBytes);
    if (!check.valid) {
      setUploadError(check.error);
      return;
    }
    setUploading(true);
    setUploadError(null);
    setUploadProgress({ loaded: 0, total: selectedFile.size, percent: 0 });

    const { promise, abort } = uploadVideoFile(selectedFile, customTitle, (info) => {
      if (mountedRef.current) {
        setUploadProgress(info);
      }
    });
    abortUploadRef.current = abort;

    try {
      await promise;
      if (!mountedRef.current) return;
      setSelectedFile(null);
      setCustomTitle('');
      setUploadProgress(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      onUploadComplete();
    } catch (err) {
      if (!mountedRef.current) return;
      setUploadError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      abortUploadRef.current = null;
      if (mountedRef.current) {
        setUploading(false);
      }
    }
  };

  const handleCancelUpload = () => {
    abortUploadRef.current?.();
  };

  return (
    <section className="rounded-lg border border-line bg-surface p-5">
      <div className="mb-5">
        <h2 className="text-base font-semibold text-fg">Upload &amp; Transcoding Pipeline</h2>
        <p className="mt-0.5 text-xs text-fg-secondary">
          Videos are queued and transcoded one at a time into adaptive HLS (360p–1080p, no upscaling).
          {deleteRawAfterTranscode ? ' Raw files are removed after conversion.' : ''}
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Dropzone & Upload Controls */}
        <div className="lg:col-span-6">
          <input
            ref={fileInputRef}
            type="file"
            accept={ACCEPT_VIDEO_EXTENSIONS}
            className="sr-only"
            tabIndex={-1}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) pickFile(file);
            }}
          />
          <button
            type="button"
            disabled={uploading}
            onDragOver={(e) => {
              e.preventDefault();
              if (!uploading) setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            onClick={() => {
              if (!uploading) fileInputRef.current?.click();
            }}
            className={`flex w-full cursor-pointer flex-col items-center justify-center rounded-md border border-dashed px-6 py-8 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
              dragActive
                ? 'border-line-strong bg-surface-raised'
                : 'border-line-ui bg-canvas hover:border-line-strong hover:bg-surface-raised'
            }`}
          >
            <UploadCloud className="mb-2 h-5 w-5 text-fg-secondary" aria-hidden="true" />
            <span className="text-sm font-medium text-fg">
              Drop a video file here or click to browse
            </span>
            <span className="mt-1 text-xs text-fg-muted">
              MP4, MKV, MOV, WebM · Streamed directly to disk
            </span>
          </button>

          {selectedFile && (
            <div className="mt-4 rounded-md border border-line bg-canvas p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Film className="h-4 w-4 shrink-0 text-fg-secondary" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-fg">{selectedFile.name}</p>
                    <p className="text-xs text-fg-muted tabular-nums">
                      {formatBytes(selectedFile.size)}
                    </p>
                  </div>
                </div>
                {!uploading && (
                  <button
                    type="button"
                    aria-label="Clear selected file"
                    onClick={() => {
                      setSelectedFile(null);
                      setCustomTitle('');
                      setUploadError(null);
                      if (fileInputRef.current) fileInputRef.current.value = '';
                    }}
                    className="cursor-pointer rounded p-1 text-fg-secondary transition-colors hover:bg-surface-raised hover:text-fg"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="mt-3">
                <label htmlFor="upload-title" className="mb-1 block text-xs text-fg-secondary">
                  Video Title
                </label>
                <input
                  id="upload-title"
                  type="text"
                  disabled={uploading}
                  maxLength={160}
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                  className="w-full rounded-md border border-line bg-surface px-3 py-2 text-sm text-fg focus:border-line-strong disabled:opacity-45"
                />
              </div>

              {uploading && uploadProgress && (
                <div className="mt-4">
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-fg">Uploading to server…</span>
                    <span className="font-mono text-fg-secondary tabular-nums">
                      {uploadProgress.percent.toFixed(1)}% ({formatBytes(uploadProgress.loaded)} /{' '}
                      {formatBytes(uploadProgress.total)})
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="Upload progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(Math.min(100, Math.max(0, uploadProgress.percent)))}
                    className="h-1.5 w-full overflow-hidden rounded-[2px] bg-surface-raised"
                  >
                    <div
                      className="h-full bg-fg transition-all duration-150"
                      style={{ width: `${Math.min(100, uploadProgress.percent)}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="mt-4 flex items-center justify-end gap-2">
                {uploading ? (
                  <button
                    type="button"
                    onClick={handleCancelUpload}
                    className="cursor-pointer rounded-md border border-danger-border bg-danger-bg px-3.5 py-2 text-xs font-semibold text-danger-fg transition-colors hover:bg-live hover:text-fg"
                  >
                    Cancel Upload
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleStartUpload()}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-accent px-4 py-2 text-xs font-semibold text-accent-fg transition-colors hover:bg-accent-hover"
                  >
                    <UploadCloud className="h-4 w-4" aria-hidden="true" />
                    Upload &amp; Queue Transcode
                  </button>
                )}
              </div>
            </div>
          )}

          {uploadError && (
            <div
              role="alert"
              className="mt-3 rounded-md border border-danger-border bg-danger-bg px-4 py-2.5 text-xs text-danger-fg"
            >
              {uploadError}
            </div>
          )}
        </div>

        {/* Transcode Queue (Flattened Divider List) */}
        <div className="border-t border-line pt-5 lg:col-span-6 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
          <h3 className="mb-3 text-xs font-semibold tracking-wider text-fg-secondary uppercase tabular-nums">
            Active Transcode Queue ({pipelineVideos.length})
          </h3>

          {pipelineVideos.length === 0 ? (
            <div className="flex h-32 flex-col items-center justify-center text-center">
              <Cpu className="mb-2 h-5 w-5 text-fg-muted" aria-hidden="true" />
              <p className="text-xs font-medium text-fg-secondary">Pipeline idle</p>
              <p className="mt-0.5 text-xs text-fg-muted">
                Uploaded videos appear here with live FFmpeg progress.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-line">
              {pipelineVideos.map((v) => {
                const isActive =
                  v.status === 'processing' && activeProgress?.videoId === v.id;
                const pct = isActive ? activeProgress.percent : 0;

                return (
                  <div key={v.id} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-fg">{v.title}</p>
                        <p className="mt-0.5 text-xs text-fg-secondary">
                          {isActive
                            ? STAGE_LABELS[activeProgress.stage]
                            : v.status === 'processing'
                              ? 'Starting FFmpeg worker…'
                              : 'Queued — waiting for worker slot'}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold uppercase tabular-nums ${
                          v.status === 'processing'
                            ? 'bg-surface-raised text-fg'
                            : 'bg-canvas text-fg-secondary'
                        }`}
                      >
                        {v.status === 'processing' ? `${pct.toFixed(1)}%` : 'Queued'}
                      </span>
                    </div>

                    {v.status === 'processing' && (
                      <>
                        <div
                          role="progressbar"
                          aria-label={`Transcode progress for ${v.title}`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(Math.min(100, Math.max(0, pct)))}
                          className="mt-2.5 h-1.5 w-full overflow-hidden rounded-[2px] bg-surface-raised"
                        >
                          <div
                            className="h-full bg-fg transition-all duration-300"
                            style={{ width: `${Math.max(2, Math.min(100, pct))}%` }}
                          />
                        </div>

                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-fg-secondary">
                          <div className="flex items-center gap-3 tabular-nums">
                            {isActive && activeProgress.speed && (
                              <span className="inline-flex items-center gap-1 font-mono text-fg-secondary">
                                <Cpu className="h-3 w-3 text-fg-muted" aria-hidden="true" />
                                {activeProgress.speed}
                              </span>
                            )}
                            {isActive && (
                              <span className="inline-flex items-center gap-1 font-mono text-fg-secondary">
                                <Clock className="h-3 w-3 text-fg-muted" aria-hidden="true" />
                                {formatEta(activeProgress.etaSeconds)}
                              </span>
                            )}
                          </div>

                          {isActive && activeProgress.renditions.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {activeProgress.renditions.map((r) => (
                                <span
                                  key={r}
                                  className="rounded bg-surface-raised px-1.5 py-0.5 font-mono text-[11px] text-fg-secondary tabular-nums"
                                >
                                  {r}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
