import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env.js';
import type { TranscodeProgressPayload } from '../types/index.js';
import type { ProbeResult } from './ffprobe.js';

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
 * If source is smaller than 360p, emits one rendition matching source height (rounded down to even).
 */
export function selectRenditions(sourceHeight: number): RenditionPreset[] {
  const matched = QUALITY_LADDER.filter((preset) => preset.height <= sourceHeight);
  if (matched.length > 0) {
    return matched;
  }

  const safeHeight = Math.max(2, sourceHeight - (sourceHeight % 2));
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
  // Format: HH:MM:SS.ffffff (may be N/A at start)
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

export function generateThumbnail(
  inputPath: string,
  outputPath: string,
  duration: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    const seekSec = Math.min(5, Math.max(0.5, duration * 0.15));
    const args = [
      '-y',
      '-ss',
      seekSec.toFixed(2),
      '-i',
      inputPath,
      '-vframes',
      '1',
      '-vf',
      'scale=640:-2',
      '-q:v',
      '4',
      outputPath,
    ];

    const proc = spawn(env.ffmpegPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn ffmpeg for thumbnail: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Thumbnail generation failed (code ${code}): ${stderr.slice(-1000)}`));
      }
    });
  });
}

export interface TranscodeHandle {
  promise: Promise<{ renditions: string[]; masterPlaylistRelPath: string }>;
  cancel: () => void;
}

export function transcodeToHls(options: {
  videoId: string;
  inputPath: string;
  outputDir: string;
  probe: ProbeResult;
  onProgress: (payload: TranscodeProgressPayload) => void;
}): TranscodeHandle {
  const { videoId, inputPath, outputDir, probe, onProgress } = options;
  const renditions = selectRenditions(probe.height);
  const renditionLabels = renditions.map((r) => r.label);

  let child: ChildProcess | null = null;
  let cancelled = false;

  const promise = (async () => {
    // Ensure clean output directory and per-rendition subdirectories exist
    await fs.mkdir(outputDir, { recursive: true });
    for (const r of renditions) {
      await fs.mkdir(path.join(outputDir, r.label), { recursive: true });
    }

    // Build filter_complex to decode once and scale to every rendition cleanly
    let filterComplex: string;
    if (renditions.length === 1) {
      filterComplex = `[0:v]scale=-2:${renditions[0].height},format=yuv420p[v0out]`;
    } else {
      const splitOutputs = renditions.map((_, i) => `[v${i}]`).join('');
      const scaleChains = renditions
        .map((r, i) => `[v${i}]scale=-2:${r.height},format=yuv420p[v${i}out]`)
        .join(';');
      filterComplex = `[0:v]split=${renditions.length}${splitOutputs};${scaleChains}`;
    }

    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'warning'];

    if (env.ffmpegThreads > 0) {
      args.push('-threads', String(env.ffmpegThreads));
    }

    args.push('-i', inputPath, '-filter_complex', filterComplex);

    const varStreamMapParts: string[] = [];

    renditions.forEach((r, idx) => {
      args.push('-map', `[v${idx}out]`);
      if (probe.hasAudio) {
        args.push('-map', '0:a:0');
      }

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

      if (probe.hasAudio) {
        args.push(
          `-c:a:${idx}`,
          'aac',
          `-b:a:${idx}`,
          r.audioBitrate,
          `-ac:a:${idx}`,
          '2',
          `-ar:a:${idx}`,
          '48000'
        );
        varStreamMapParts.push(`v:${idx},a:${idx},name:${r.label}`);
      } else {
        varStreamMapParts.push(`v:${idx},name:${r.label}`);
      }
    });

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

    await new Promise<void>((resolve, reject) => {
      if (cancelled) {
        reject(new Error('Transcoding cancelled'));
        return;
      }

      child = spawn(env.ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stderrTail = '';
      let stdoutBuffer = '';
      let block: Record<string, string> = {};
      let lastEmitAt = 0;

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail += chunk.toString('utf8');
        if (stderrTail.length > 8000) {
          stderrTail = stderrTail.slice(-8000);
        }
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuffer += chunk.toString('utf8');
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
              if (block.out_time) {
                const parsed = parseOutTimeToSeconds(block.out_time);
                if (parsed !== null) currentSec = parsed;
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

      child.on('error', (err) => {
        reject(new Error(`Failed to spawn ffmpeg: ${err.message}`));
      });

      child.on('close', (code, signal) => {
        child = null;
        if (cancelled) {
          reject(new Error('Transcoding cancelled'));
          return;
        }
        if (code === 0) {
          resolve();
        } else {
          reject(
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

  return {
    promise,
    cancel: () => {
      cancelled = true;
      if (child && !child.killed) {
        child.kill('SIGTERM');
      }
    },
  };
}
