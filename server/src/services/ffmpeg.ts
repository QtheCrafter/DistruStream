import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TranscodeProgressPayload } from '../types/index.js';
import { AppError } from '../utils/errors.js';
import { appendRollingTail, killProcessWithEscalation } from '../utils/process.js';
import { assertInsideDir } from '../utils/validation.js';
import { ALLOWED_FORMAT_WHITELIST, type ProbeResult } from './ffprobe.js';

export const THUMBNAIL_TIMEOUT_MS = 60_000;
export const THUMBNAIL_STDERR_CHARS = 16 * 1024;
export const TRANSCODE_STDERR_CHARS = 8 * 1024;
const MAX_PROGRESS_LINE_CHARS = 64 * 1024;

export interface RenditionPreset {
  label: string;
  height: number;
  videoBitrate: string;
  maxrate: string;
  bufsize: string;
  audioBitrate: string;
}

const QUALITY_LADDER: RenditionPreset[] = [
  {
    label: '360p',
    height: 360,
    videoBitrate: '800k',
    maxrate: '856k',
    bufsize: '1200k',
    audioBitrate: '96k',
  },
  {
    label: '480p',
    height: 480,
    videoBitrate: '1400k',
    maxrate: '1498k',
    bufsize: '2100k',
    audioBitrate: '128k',
  },
  {
    label: '720p',
    height: 720,
    videoBitrate: '2800k',
    maxrate: '2996k',
    bufsize: '4200k',
    audioBitrate: '128k',
  },
  {
    label: '1080p',
    height: 1080,
    videoBitrate: '5000k',
    maxrate: '5350k',
    bufsize: '7500k',
    audioBitrate: '192k',
  },
];

/**
 * Select target renditions strictly <= source height (never upscale).
 * Throws for non-finite or non-positive heights.
 * If source is smaller than 360p, emits one rendition matching source height (rounded down to even).
 */
export function selectRenditions(sourceHeight: number): RenditionPreset[] {
  if (!Number.isFinite(sourceHeight) || sourceHeight <= 0) {
    throw new AppError('Invalid source video height.', 400);
  }

  const intHeight = Math.floor(sourceHeight);
  if (intHeight <= 0) {
    throw new AppError('Invalid source video height.', 400);
  }

  const matched = QUALITY_LADDER.filter((preset) => preset.height <= intHeight);
  if (matched.length > 0) {
    return matched;
  }

  const safeHeight = Math.max(2, intHeight - (intHeight % 2));
  return [
    {
      label: `${safeHeight}p`,
      height: safeHeight,
      videoBitrate: '600k',
      maxrate: '650k',
      bufsize: '900k',
      audioBitrate: '96k',
    },
  ];
}

function parseOutTimeToSeconds(raw: string): number | null {
  const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(raw.trim());
  if (!match) return null;
  const hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2], 10);
  const seconds = Number.parseFloat(match[3]);
  return hours * 3600 + minutes * 60 + seconds;
}

function parseSpeedMultiplier(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/x$/i, '');
  const value = Number.parseFloat(cleaned);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function getVideoInputSpecifier(videoStreamIndex?: number): string {
  if (typeof videoStreamIndex === 'number' && Number.isInteger(videoStreamIndex) && videoStreamIndex >= 0) {
    return `0:${videoStreamIndex}`;
  }
  // Uppercase V excludes attached_pic streams in FFmpeg 5.1+
  return '0:V:0';
}

export function buildThumbnailArgs(options: {
  inputPath: string;
  outputPath: string;
  duration: number;
  ffmpegThreads: number;
  videoStreamIndex?: number;
}): string[] {
  const maxSafeSeek = Math.max(0, options.duration - 0.1);
  const seekSec = Math.min(5, maxSafeSeek, Math.max(0, options.duration * 0.15));
  const videoInput = getVideoInputSpecifier(options.videoStreamIndex);
  const args: string[] = [
    '-y',
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    ALLOWED_FORMAT_WHITELIST,
  ];

  if (options.ffmpegThreads > 0) {
    args.push('-threads', String(options.ffmpegThreads));
  }

  args.push(
    '-ss',
    seekSec.toFixed(2),
    '-i',
    options.inputPath,
    '-map',
    videoInput,
    '-frames:v',
    '1',
    '-vf',
    'scale=640:-2',
    '-q:v',
    '4'
  );

  if (options.ffmpegThreads > 0) {
    args.push('-threads', String(options.ffmpegThreads));
  }

  args.push(options.outputPath);
  return args;
}

export interface ThumbnailOptions {
  ffmpegPath: string;
  ffmpegThreads: number;
  uploadsDir: string;
  hlsDir: string;
  videoStreamIndex?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function generateThumbnail(
  inputPath: string,
  outputPath: string,
  duration: number,
  options: ThumbnailOptions
): Promise<void> {
  const safeInput = assertInsideDir(options.uploadsDir, inputPath);
  const safeOutput = assertInsideDir(options.hlsDir, outputPath);
  const timeoutMs = options.timeoutMs ?? THUMBNAIL_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Thumbnail generation cancelled'));
      return;
    }

    const args = buildThumbnailArgs({
      inputPath: safeInput,
      outputPath: safeOutput,
      duration,
      ffmpegThreads: options.ffmpegThreads,
      videoStreamIndex: options.videoStreamIndex,
    });

    const proc = spawn(options.ffmpegPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderrTail = '';
    let settled = false;
    let failReason: string | null = null;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (failReason) return;
      failReason = 'Thumbnail generation cancelled';
      void killProcessWithEscalation(proc, 5000);
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      if (failReason) return;
      failReason = `Thumbnail generation timed out after ${timeoutMs}ms`;
      void killProcessWithEscalation(proc, 5000);
    }, timeoutMs);
    timeoutTimer.unref();

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = appendRollingTail(stderrTail, chunk.toString('utf8'), THUMBNAIL_STDERR_CHARS);
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Failed to spawn ffmpeg for thumbnail: ${err.message}`));
    });

    proc.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (failReason) {
        reject(new Error(failReason));
        return;
      }

      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `Thumbnail generation failed (code ${code ?? 'null'}, signal ${signal ?? 'none'}): ${stderrTail.slice(-1000).trim()}`
          )
        );
      }
    });
  });
}

export function buildTranscodeArgs(options: {
  inputPath: string;
  outputDir: string;
  probe: ProbeResult;
  ffmpegThreads: number;
}): {
  args: string[];
  renditions: RenditionPreset[];
  renditionLabels: string[];
  usesSharedAudioGroup: boolean;
} {
  const { inputPath, outputDir, probe, ffmpegThreads } = options;
  const renditions = selectRenditions(probe.height);
  const renditionLabels = renditions.map((r) => r.label);
  const usesSharedAudioGroup = probe.hasAudio && renditions.length > 1;

  // Use explicit selected video stream index (or 0:V:0) so attached_pic streams are excluded
  const videoInput = getVideoInputSpecifier(probe.videoStreamIndex);
  let filterComplex: string;
  if (renditions.length === 1) {
    filterComplex = `[${videoInput}]scale=-2:${renditions[0].height},setsar=1,format=yuv420p[v0out]`;
  } else {
    const splitOutputs = renditions.map((_, i) => `[v${i}]`).join('');
    const scaleChains = renditions
      .map((r, i) => `[v${i}]scale=-2:${r.height},setsar=1,format=yuv420p[v${i}out]`)
      .join(';');
    filterComplex = `[${videoInput}]split=${renditions.length}${splitOutputs};${scaleChains}`;
  }

  const args: string[] = [
    '-y',
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'warning',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    ALLOWED_FORMAT_WHITELIST,
  ];

  // Decoder threads
  if (ffmpegThreads > 0) {
    args.push('-threads', String(ffmpegThreads));
  }

  args.push('-i', inputPath);

  if (ffmpegThreads > 0) {
    args.push('-filter_complex_threads', String(ffmpegThreads));
  }

  args.push('-filter_complex', filterComplex);

  const varStreamMapParts: string[] = [];

  renditions.forEach((r, idx) => {
    args.push('-map', `[v${idx}out]`);
    args.push(
      `-c:v:${idx}`,
      'libx264',
      `-preset:v:${idx}`,
      'veryfast',
      `-profile:v:${idx}`,
      'main',
      `-b:v:${idx}`,
      r.videoBitrate,
      `-maxrate:v:${idx}`,
      r.maxrate,
      `-bufsize:v:${idx}`,
      r.bufsize,
      `-sc_threshold:v:${idx}`,
      '0',
      `-force_key_frames:v:${idx}`,
      'expr:gte(t,n_forced*4)'
    );

    if (ffmpegThreads > 0) {
      args.push(`-threads:v:${idx}`, String(ffmpegThreads));
    }

    if (usesSharedAudioGroup) {
      varStreamMapParts.push(`v:${idx},agroup:audio,name:${r.label}`);
    } else if (probe.hasAudio) {
      varStreamMapParts.push(`v:${idx},a:0,name:${r.label}`);
    } else {
      varStreamMapParts.push(`v:${idx},name:${r.label}`);
    }
  });

  // Encode AAC audio ONCE instead of duplicating identical encodes across renditions
  if (probe.hasAudio) {
    const audioBitrate = renditions[renditions.length - 1].audioBitrate;
    args.push(
      '-map',
      '0:a:0',
      '-c:a:0',
      'aac',
      '-b:a:0',
      audioBitrate,
      '-ac:a:0',
      '2',
      '-ar:a:0',
      '48000'
    );
    if (usesSharedAudioGroup) {
      varStreamMapParts.push('a:0,agroup:audio,default:yes,name:audio');
    }
  }

  // Normalize path separators for FFmpeg on Windows/Linux
  const segmentPattern = path.join(outputDir, '%v', 'seg_%04d.ts').replace(/\\/g, '/');
  const variantPlaylistPattern = path.join(outputDir, '%v', 'index.m3u8').replace(/\\/g, '/');

  args.push(
    '-f',
    'hls',
    '-hls_time',
    '4',
    '-hls_playlist_type',
    'vod',
    '-hls_flags',
    'independent_segments',
    '-hls_segment_filename',
    segmentPattern,
    '-master_pl_name',
    'master.m3u8',
    '-var_stream_map',
    varStreamMapParts.join(' '),
    '-progress',
    'pipe:1',
    '-nostats',
    variantPlaylistPattern
  );

  return { args, renditions, renditionLabels, usesSharedAudioGroup };
}

export interface TranscodeHandle {
  promise: Promise<{ renditions: string[]; masterPlaylistRelPath: string }>;
  cancel: () => Promise<void>;
}

export function transcodeToHls(options: {
  videoId: string;
  inputPath: string;
  outputDir: string;
  probe: ProbeResult;
  ffmpegPath: string;
  ffmpegThreads: number;
  uploadsDir: string;
  hlsDir: string;
  timeoutMs?: number;
  onProgress: (payload: TranscodeProgressPayload) => void;
}): TranscodeHandle {
  const {
    videoId,
    probe,
    ffmpegPath,
    ffmpegThreads,
    uploadsDir,
    hlsDir,
    onProgress,
  } = options;
  const timeoutMs = options.timeoutMs ?? 2 * 60 * 60 * 1000;

  let child: ChildProcess | null = null;
  let cancelled = false;
  let timedOut = false;
  let cancelPromise: Promise<void> | null = null;

  const cancel = (): Promise<void> => {
    cancelled = true;
    if (!cancelPromise) {
      cancelPromise = killProcessWithEscalation(child, 5000);
    }
    return cancelPromise;
  };

  const promise = (async () => {
    const safeInputPath = assertInsideDir(uploadsDir, options.inputPath);
    const safeOutputDir = assertInsideDir(hlsDir, options.outputDir);

    const { args, renditions, renditionLabels, usesSharedAudioGroup } = buildTranscodeArgs({
      inputPath: safeInputPath,
      outputDir: safeOutputDir,
      probe,
      ffmpegThreads,
    });

    if (cancelled) {
      throw new Error('Transcoding cancelled');
    }

    await fs.mkdir(safeOutputDir, { recursive: true });
    for (const r of renditions) {
      await fs.mkdir(path.join(safeOutputDir, r.label), { recursive: true });
    }
    if (usesSharedAudioGroup) {
      await fs.mkdir(path.join(safeOutputDir, 'audio'), { recursive: true });
    }

    if (cancelled) {
      throw new Error('Transcoding cancelled');
    }

    await new Promise<void>((resolve, reject) => {
      if (cancelled) {
        reject(new Error('Transcoding cancelled'));
        return;
      }

      const proc = spawn(ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = proc;

      let stderrTail = '';
      let stdoutBuffer = '';
      let block: Record<string, string> = {};
      let lastEmitAt = 0;
      let settled = false;

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (!cancelPromise) {
          cancelPromise = killProcessWithEscalation(proc, 5000);
        }
      }, timeoutMs);
      timeoutTimer.unref();

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        child = null;
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      proc.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = appendRollingTail(stderrTail, chunk.toString('utf8'), TRANSCODE_STDERR_CHARS);
      });

      proc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuffer += chunk.toString('utf8');
        if (stdoutBuffer.length > MAX_PROGRESS_LINE_CHARS) {
          stdoutBuffer = stdoutBuffer.slice(-MAX_PROGRESS_LINE_CHARS);
        }
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? '';

        for (const line of lines) {
          const eq = line.indexOf('=');
          if (eq === -1) continue;
          const key = line.slice(0, eq).trim();
          const val = line.slice(eq + 1).trim();
          block[key] = val;

          if (key === 'progress') {
            const now = Date.now();
            const isEnd = val === 'end';
            if (isEnd || now - lastEmitAt >= 450) {
              lastEmitAt = now;

              let currentSec = 0;
              const parsedOutTime = block.out_time ? parseOutTimeToSeconds(block.out_time) : null;
              if (parsedOutTime !== null) {
                currentSec = parsedOutTime;
              } else if (block.out_time_us) {
                const us = Number.parseInt(block.out_time_us, 10);
                if (Number.isFinite(us) && us >= 0) currentSec = us / 1_000_000;
              }

              const rawPct = probe.duration > 0 ? (currentSec / probe.duration) * 100 : 0;
              const percent = isEnd ? 99 : Math.min(99, Math.max(0, Math.round(rawPct * 10) / 10));
              const speedStr = block.speed && block.speed !== 'N/A' ? block.speed : null;
              const speedNum = parseSpeedMultiplier(speedStr ?? undefined);
              const remainingSec = Math.max(0, probe.duration - currentSec);
              const etaSeconds =
                !isEnd && speedNum ? Math.ceil(remainingSec / speedNum) : isEnd ? 0 : null;

              onProgress({
                videoId,
                stage: 'transcoding',
                percent,
                speed: speedStr,
                etaSeconds,
                renditions: renditionLabels,
              });
            }
            block = {};
          }
        }
      });

      proc.on('error', (err) => {
        finish(new Error(`Failed to spawn ffmpeg: ${err.message}`));
      });

      proc.on('close', (code, signal) => {
        if (cancelled) {
          finish(new Error('Transcoding cancelled'));
          return;
        }
        if (timedOut) {
          finish(new Error(`Transcoding timed out after ${timeoutMs}ms`));
          return;
        }
        if (code === 0) {
          finish();
        } else {
          finish(
            new Error(
              `FFmpeg exited with code ${code ?? 'null'} (signal ${signal ?? 'none'}): ${stderrTail.trim()}`
            )
          );
        }
      });
    });

    return {
      renditions: [...renditionLabels].reverse(), // Highest quality first for display badges
      masterPlaylistRelPath: `${videoId}/master.m3u8`,
    };
  })();

  return { promise, cancel };
}

function probeSingleBinary(binPath: string, timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let output = '';

    const proc = spawn(binPath, ['-version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void killProcessWithEscalation(proc, 1000);
      resolve(null);
    }, timeoutMs);
    timer.unref();

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (output.length < 512) {
        output += chunk.toString('utf8');
      }
    });

    proc.on('error', () => finish(null));
    proc.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const firstLine = output.split(/\r?\n/)[0]?.trim() || 'available';
      finish(firstLine.slice(0, 120));
    });
  });
}

export async function probeMediaBinaries(
  ffmpegPath: string,
  ffprobePath: string
): Promise<{
  ffmpeg: boolean;
  ffprobe: boolean;
  ffmpegVersion: string | null;
  ffprobeVersion: string | null;
}> {
  const [ffmpegVersion, ffprobeVersion] = await Promise.all([
    probeSingleBinary(ffmpegPath),
    probeSingleBinary(ffprobePath),
  ]);
  return {
    ffmpeg: ffmpegVersion !== null,
    ffprobe: ffprobeVersion !== null,
    ffmpegVersion,
    ffprobeVersion,
  };
}
