import { Clock, Cpu, Film, UploadCloud, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { uploadVideoFile, type UploadProgressInfo } from '../lib/api';
import { formatBytes, formatEta } from '../lib/format';
import type { AdminVideoRecord, TranscodeProgressPayload } from '../types';

interface UploadPanelProps {
  videos: AdminVideoRecord[];
  activeProgress: TranscodeProgressPayload | null;
  deleteRawAfterTranscode: boolean;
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
  onUploadComplete,
}: UploadPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortUploadRef = useRef<(() => void) | null>(null);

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
    setUploading(true);
    setUploadError(null);
    setUploadProgress({ loaded: 0, total: selectedFile.size, percent: 0 });

    const { promise, abort } = uploadVideoFile(selectedFile, customTitle, (info) => {
      setUploadProgress(info);
    });
    abortUploadRef.current = abort;

    try {
      await promise;
      setSelectedFile(null);
      setCustomTitle('');
      setUploadProgress(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      onUploadComplete();
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      abortUploadRef.current = null;
      setUploading(false);
    }
  };

  const handleCancelUpload = () => {
    abortUploadRef.current?.();
  };

  return (
    <section className="rounded-2xl border border-white/10 bg-[#12161f] p-5 shadow-xl">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold text-white">Upload &amp; Transcoding Pipeline</h2>
          <p className="text-xs text-zinc-400">
            Videos are queued and transcoded one at a time into adaptive HLS (360p–1080p, no upscaling).
            {deleteRawAfterTranscode
              ? ' Raw files are automatically removed after conversion.'
              : ''}
          </p>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Dropzone & Upload Controls */}
        <div className="lg:col-span-6">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!uploading) setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            onClick={() => {
              if (!uploading) fileInputRef.current?.click();
            }}
            className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-8 text-center transition ${
              dragActive
                ? 'border-violet-500 bg-violet-500/10'
                : 'border-white/15 bg-[#0b0d12] hover:border-violet-400/50 hover:bg-white/[0.02]'
            } ${uploading ? 'pointer-events-none opacity-60' : ''}`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".mp4,.mkv,.mov,.webm,video/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) pickFile(file);
              }}
            />
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-violet-500/15 text-violet-400">
              <UploadCloud className="h-6 w-6" />
            </div>
            <p className="text-sm font-medium text-zinc-100">
              Drop a video file here or click to browse
            </p>
            <p className="mt-1 text-xs text-zinc-500">
              Supports MP4, MKV, MOV, WebM · Streamed directly to disk
            </p>
          </div>

          {selectedFile && (
            <div className="mt-4 rounded-xl border border-white/10 bg-[#0b0d12] p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Film className="h-4 w-4 shrink-0 text-violet-400" />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-zinc-100">
                      {selectedFile.name}
                    </p>
                    <p className="text-xs text-zinc-500">{formatBytes(selectedFile.size)}</p>
                  </div>
                </div>
                {!uploading && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFile(null);
                      setCustomTitle('');
                      if (fileInputRef.current) fileInputRef.current.value = '';
                    }}
                    className="cursor-pointer rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="mt-3">
                <label htmlFor="upload-title" className="mb-1 block text-xs text-zinc-400">
                  Video Title
                </label>
                <input
                  id="upload-title"
                  type="text"
                  disabled={uploading}
                  maxLength={160}
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                  className="w-full rounded-lg border border-white/10 bg-[#12161f] px-3 py-2 text-sm text-zinc-100 outline-none focus:border-violet-500 disabled:opacity-50"
                />
              </div>

              {uploading && uploadProgress && (
                <div className="mt-4">
                  <div className="mb-1.5 flex items-center justify-between text-xs">
                    <span className="font-medium text-violet-300">Uploading to server…</span>
                    <span className="font-mono text-zinc-300">
                      {uploadProgress.percent.toFixed(1)}% ({formatBytes(uploadProgress.loaded)} /{' '}
                      {formatBytes(uploadProgress.total)})
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                    <div
                      className="h-full rounded-full bg-violet-500 transition-all duration-150"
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
                    className="cursor-pointer rounded-lg border border-red-500/40 bg-red-500/10 px-3.5 py-2 text-xs font-semibold text-red-300 transition hover:bg-red-500/20"
                  >
                    Cancel Upload
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleStartUpload()}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-violet-500"
                  >
                    <UploadCloud className="h-4 w-4" />
                    Upload &amp; Queue Transcode
                  </button>
                )}
              </div>
            </div>
          )}

          {uploadError && (
            <div className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-300">
              {uploadError}
            </div>
          )}
        </div>

        {/* Live FFmpeg Pipeline Cards */}
        <div className="lg:col-span-6">
          <div className="h-full rounded-xl border border-white/10 bg-[#0b0d12] p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-xs font-semibold tracking-wider text-zinc-400 uppercase">
                Active Transcode Queue ({pipelineVideos.length})
              </h3>
            </div>

            {pipelineVideos.length === 0 ? (
              <div className="flex h-36 flex-col items-center justify-center text-center text-zinc-500">
                <Cpu className="mb-2 h-6 w-6 text-zinc-600" />
                <p className="text-xs font-medium text-zinc-400">Pipeline idle</p>
                <p className="mt-0.5 text-[11px] text-zinc-500">
                  Uploaded videos will appear here with real-time FFmpeg progress.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {pipelineVideos.map((v) => {
                  const isActive =
                    v.status === 'processing' && activeProgress?.videoId === v.id;
                  const pct = isActive ? activeProgress.percent : 0;

                  return (
                    <div
                      key={v.id}
                      className="rounded-xl border border-white/10 bg-[#12161f] p-3.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-zinc-100">{v.title}</p>
                          <p className="mt-0.5 text-xs text-zinc-400">
                            {isActive
                              ? STAGE_LABELS[activeProgress.stage]
                              : v.status === 'processing'
                                ? 'Starting FFmpeg worker…'
                                : 'Queued — waiting for worker slot'}
                          </p>
                        </div>
                        <span
                          className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold uppercase ${
                            v.status === 'processing'
                              ? 'bg-violet-500/20 text-violet-300 ring-1 ring-violet-500/40'
                              : 'bg-zinc-800 text-zinc-400 ring-1 ring-white/10'
                          }`}
                        >
                          {v.status === 'processing' ? `${pct.toFixed(1)}%` : 'Queued'}
                        </span>
                      </div>

                      {v.status === 'processing' && (
                        <>
                          <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-white/10">
                            <div
                              className="h-full rounded-full bg-gradient-to-r from-violet-500 to-indigo-400 transition-all duration-300"
                              style={{ width: `${Math.max(2, Math.min(100, pct))}%` }}
                            />
                          </div>

                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
                            <div className="flex items-center gap-3">
                              {isActive && activeProgress.speed && (
                                <span className="inline-flex items-center gap-1 font-mono text-zinc-300">
                                  <Cpu className="h-3 w-3 text-violet-400" />
                                  {activeProgress.speed}
                                </span>
                              )}
                              {isActive && (
                                <span className="inline-flex items-center gap-1 font-mono text-zinc-300">
                                  <Clock className="h-3 w-3 text-violet-400" />
                                  {formatEta(activeProgress.etaSeconds)}
                                </span>
                              )}
                            </div>

                            {isActive && activeProgress.renditions.length > 0 && (
                              <div className="flex flex-wrap gap-1">
                                {activeProgress.renditions.map((r) => (
                                  <span
                                    key={r}
                                    className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300"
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
      </div>
    </section>
  );
}
