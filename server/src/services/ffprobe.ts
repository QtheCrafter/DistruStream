import { spawn } from 'node:child_process';
import { killProcessWithEscalation, appendRollingTail } from '../utils/process.js';
import { assertInsideDir } from '../utils/validation.js';

export const ALLOWED_FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm';
export const ALLOWED_FORMAT_NAMES = new Set(ALLOWED_FORMAT_WHITELIST.split(','));
export const MAX_STDOUT_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_STDERR_CHARS = 16 * 1024; // 16 KB
export const MAX_STREAMS = 32;
export const MIN_DIMENSION = 16;
export const MAX_DIMENSION = 4320;
export const MIN_DURATION_SECONDS = 0.5;
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;

export interface ProbeResult {
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  videoStreamIndex?: number;
}

export interface ProbeOptions {
  ffprobePath: string;
  allowedBaseDir: string;
  maxVideoDurationSeconds: number;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  signal?: AbortSignal;
}

interface FFprobeStream {
  index?: number;
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string;
  disposition?: {
    attached_pic?: number;
  };
  tags?: {
    rotate?: string;
  };
  side_data_list?: Array<{
    rotation?: number;
  }>;
}

interface FFprobeOutput {
  streams?: FFprobeStream[];
  format?: {
    format_name?: string;
    duration?: string;
  };
}

export function buildFfprobeArgs(filePath: string): string[] {
  return [
    '-v',
    'error',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    ALLOWED_FORMAT_WHITELIST,
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    '-i',
    filePath,
  ];
}

export function parseProbeOutput(
  stdout: string,
  maxVideoDurationSeconds = 21600
): ProbeResult {
  let data: FFprobeOutput;
  try {
    data = JSON.parse(stdout) as FFprobeOutput;
  } catch (err) {
    throw new Error(
      `Failed to parse ffprobe output: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const formatName = data.format?.format_name;
  if (typeof formatName !== 'string' || !formatName.trim()) {
    throw new Error('Could not determine container format from file metadata.');
  }
  const formatTokens = formatName
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  if (
    formatTokens.length === 0 ||
    !formatTokens.every((token) => ALLOWED_FORMAT_NAMES.has(token))
  ) {
    throw new Error('Unsupported or disallowed container format detected.');
  }

  if (!Array.isArray(data.streams)) {
    throw new Error('No stream metadata found in uploaded file.');
  }
  if (data.streams.length > MAX_STREAMS) {
    throw new Error(`Too many media streams (${data.streams.length} > ${MAX_STREAMS}).`);
  }

  const videoStream = data.streams.find(
    (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1
  );
  if (
    !videoStream ||
    typeof videoStream.width !== 'number' ||
    typeof videoStream.height !== 'number' ||
    !Number.isInteger(videoStream.width) ||
    !Number.isInteger(videoStream.height)
  ) {
    throw new Error('No valid video stream found in uploaded file.');
  }

  const hasAudio = data.streams.some((s) => s.codec_type === 'audio');

  // Account for mobile portrait rotation metadata (90 / 270 deg)
  let width = videoStream.width;
  let height = videoStream.height;
  const rotateTag = videoStream.tags?.rotate
    ? Number.parseInt(videoStream.tags.rotate, 10)
    : 0;
  const sideRotation =
    videoStream.side_data_list?.find((sd) => typeof sd.rotation === 'number')?.rotation ?? 0;
  const effectiveRotation = Math.abs(rotateTag || sideRotation) % 180;
  if (effectiveRotation === 90) {
    [width, height] = [height, width];
  }

  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < MIN_DIMENSION ||
    width > MAX_DIMENSION ||
    height < MIN_DIMENSION ||
    height > MAX_DIMENSION
  ) {
    throw new Error(
      `Video dimensions ${width}x${height} are outside allowed bounds (${MIN_DIMENSION}-${MAX_DIMENSION}).`
    );
  }

  const formatDuration = Number.parseFloat(data.format?.duration ?? '');
  const streamDuration = Number.parseFloat(videoStream.duration ?? '');
  const rawDuration = Number.isFinite(formatDuration)
    ? formatDuration
    : Number.isFinite(streamDuration)
      ? streamDuration
      : NaN;

  if (!Number.isFinite(rawDuration) || rawDuration < MIN_DURATION_SECONDS) {
    throw new Error(
      `Video duration must be at least ${MIN_DURATION_SECONDS} seconds.`
    );
  }
  if (rawDuration > maxVideoDurationSeconds) {
    throw new Error(
      `Video duration exceeds the maximum allowed limit of ${maxVideoDurationSeconds} seconds.`
    );
  }

  const videoStreamIndex =
    typeof videoStream.index === 'number' &&
    Number.isInteger(videoStream.index) &&
    videoStream.index >= 0
      ? videoStream.index
      : undefined;

  return {
    duration: rawDuration,
    width,
    height,
    hasAudio,
    ...(videoStreamIndex !== undefined ? { videoStreamIndex } : {}),
  };
}

export function probeVideo(filePath: string, options: ProbeOptions): Promise<ProbeResult> {
  const safeFilePath = assertInsideDir(options.allowedBaseDir, filePath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? MAX_STDOUT_BYTES;

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Probing cancelled'));
      return;
    }

    const args = buildFfprobeArgs(safeFilePath);
    const proc = spawn(options.ffprobePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrTail = '';
    let settled = false;
    let failReason: string | null = null;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      if (failReason) return;
      failReason = 'Probing cancelled';
      void killProcessWithEscalation(proc, 5000);
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      if (failReason) return;
      failReason = `ffprobe timed out after ${timeoutMs}ms`;
      void killProcessWithEscalation(proc, 5000);
    }, timeoutMs);
    timeoutTimer.unref();

    proc.stdout.on('data', (chunk: Buffer) => {
      if (failReason) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        failReason = `ffprobe stdout exceeded limit of ${maxStdoutBytes} bytes`;
        void killProcessWithEscalation(proc, 5000);
        return;
      }
      stdoutChunks.push(chunk);
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = appendRollingTail(stderrTail, chunk.toString('utf8'), MAX_STDERR_CHARS);
    });

    proc.on('error', (err) => {
      fail(new Error(`Failed to spawn ffprobe: ${err.message}`));
    });

    proc.on('close', (code, signal) => {
      if (settled) return;
      cleanup();
      settled = true;

      if (failReason) {
        reject(new Error(failReason));
        return;
      }

      if (code !== 0) {
        reject(
          new Error(
            `ffprobe exited with code ${code ?? 'null'} (signal ${signal ?? 'none'}): ${stderrTail.trim()}`
          )
        );
        return;
      }

      try {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        resolve(parseProbeOutput(stdout, options.maxVideoDurationSeconds));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}
