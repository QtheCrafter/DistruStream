import { spawn } from 'node:child_process';
import { env } from '../config/env.js';

export interface ProbeResult {
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

interface FFprobeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string;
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
    duration?: string;
  };
}

export function probeVideo(filePath: string): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const args = [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ];

    const proc = spawn(env.ffprobePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn ffprobe: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`));
        return;
      }

      try {
        const data = JSON.parse(stdout) as FFprobeOutput;
        const streams = data.streams ?? [];
        const videoStream = streams.find((s) => s.codec_type === 'video');
        if (!videoStream || !videoStream.width || !videoStream.height) {
          reject(new Error('No valid video stream found in uploaded file.'));
          return;
        }

        const hasAudio = streams.some((s) => s.codec_type === 'audio');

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

        const rawDuration =
          Number.parseFloat(data.format?.duration ?? '') ||
          Number.parseFloat(videoStream.duration ?? '') ||
          0;

        if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
          reject(new Error('Could not determine video duration from file metadata.'));
          return;
        }

        resolve({
          duration: rawDuration,
          width,
          height,
          hasAudio,
        });
      } catch (err) {
        reject(
          new Error(
            `Failed to parse ffprobe output: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });
  });
}
