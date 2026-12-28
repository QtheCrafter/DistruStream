import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { loadEnv } from '../src/config/loadEnv.js';
import { createDatabase } from '../src/db/database.js';
import {
  buildThumbnailArgs,
  buildTranscodeArgs,
  probeMediaBinaries,
  selectRenditions,
} from '../src/services/ffmpeg.js';
import {
  ALLOWED_FORMAT_WHITELIST,
  buildFfprobeArgs,
  parseProbeOutput,
  probeVideo,
} from '../src/services/ffprobe.js';
import { redactPaths, TranscodeJobQueue } from '../src/services/jobQueue.js';
import {
  assertInsideDir,
  hasAllowedVideoMagicBytes,
  isUuidV4,
  sanitizeOriginalFilename,
} from '../src/utils/validation.js';

describe('validation, ffprobe, ffmpeg, and jobQueue', () => {
  const tempDirs: string[] = [];

  after(async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  async function makeTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('validates UUID v4, directory containment, filename sanitization, and magic bytes', async () => {
    assert.equal(isUuidV4('550e8400-e29b-41d4-a716-446655440000'), true);
    assert.equal(isUuidV4('550e8400-e29b-11d4-a716-446655440000'), false);
    assert.equal(isUuidV4('../etc/passwd'), false);
    assert.equal(isUuidV4(123), false);

    const tmp = await makeTmp('ds-val-');
    const inside = path.join(tmp, 'video.mp4');
    assert.equal(assertInsideDir(tmp, inside), path.resolve(inside));
    assert.throws(() => assertInsideDir(tmp, tmp));
    assert.throws(() => assertInsideDir(tmp, path.join(tmp, '..', 'escape.mp4')));
    assert.throws(() => assertInsideDir(tmp, `${tmp}2/file.mp4`));
    assert.throws(() => assertInsideDir(tmp, `${tmp}/bad\0.mp4`));

    const dirtyName = '../../evil\u202e\x07name.mp4';
    assert.equal(sanitizeOriginalFilename(dirtyName), 'evilname.mp4');
    assert.equal(sanitizeOriginalFilename('a'.repeat(300) + '.mp4').length, 255);

    const mp4File = path.join(tmp, 'valid.mp4');
    await fs.writeFile(mp4File, Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]));
    assert.equal(await hasAllowedVideoMagicBytes(mp4File, '.mp4'), true);
    assert.equal(await hasAllowedVideoMagicBytes(mp4File, '.mov'), true);
    assert.equal(await hasAllowedVideoMagicBytes(mp4File, '.mkv'), false);

    const mkvFile = path.join(tmp, 'valid.mkv');
    await fs.writeFile(mkvFile, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]));
    assert.equal(await hasAllowedVideoMagicBytes(mkvFile, '.mkv'), true);
    assert.equal(await hasAllowedVideoMagicBytes(mkvFile, '.webm'), true);
    assert.equal(await hasAllowedVideoMagicBytes(mkvFile, '.mp4'), false);

    const fakeMp4 = path.join(tmp, 'playlist.mp4');
    await fs.writeFile(fakeMp4, '#EXTM3U\nhttp://169.254.169.254/latest/meta-data/\n');
    assert.equal(await hasAllowedVideoMagicBytes(fakeMp4, '.mp4'), false);
  });

  it('builds hardened ffprobe args and enforces format, stream, dimension, and duration bounds', () => {
    const args = buildFfprobeArgs('/tmp/video.mp4');
    assert.ok(args.includes('-protocol_whitelist'));
    assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file');
    assert.ok(args.includes('-format_whitelist'));
    assert.equal(args[args.indexOf('-format_whitelist') + 1], ALLOWED_FORMAT_WHITELIST);

    // Valid MP4 with portrait rotation and attached_pic ignored
    const rotated = parseProbeOutput(
      JSON.stringify({
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '42.5' },
        streams: [
          { index: 0, codec_type: 'video', width: 500, height: 500, disposition: { attached_pic: 1 } },
          { index: 1, codec_type: 'video', width: 1920, height: 1080, tags: { rotate: '90' } },
          { index: 2, codec_type: 'audio' },
        ],
      }),
      21600
    );
    assert.deepEqual(rotated, { duration: 42.5, width: 1080, height: 1920, hasAudio: true, videoStreamIndex: 1 });

    // Reject disallowed format
    assert.throws(() =>
      parseProbeOutput(
        JSON.stringify({
          format: { format_name: 'hls,applehttp', duration: '10' },
          streams: [{ codec_type: 'video', width: 1280, height: 720 }],
        })
      )
    );

    // Reject too many streams
    assert.throws(() =>
      parseProbeOutput(
        JSON.stringify({
          format: { format_name: 'matroska,webm', duration: '10' },
          streams: Array.from({ length: 33 }, () => ({ codec_type: 'audio' })),
        })
      )
    );

    // Reject extreme / tiny / non-integer dimensions
    assert.throws(() =>
      parseProbeOutput(
        JSON.stringify({
          format: { format_name: 'mp4', duration: '10' },
          streams: [{ codec_type: 'video', width: 8192, height: 4320 }],
        })
      )
    );
    assert.throws(() =>
      parseProbeOutput(
        JSON.stringify({
          format: { format_name: 'mp4', duration: '10' },
          streams: [{ codec_type: 'video', width: 8, height: 8 }],
        })
      )
    );
    assert.throws(() =>
      parseProbeOutput(
        JSON.stringify({
          format: { format_name: 'mp4', duration: '10' },
          streams: [{ codec_type: 'video', width: 640.5, height: 360 }],
        })
      )
    );

    // Reject duration out of bounds
    assert.throws(() =>
      parseProbeOutput(
        JSON.stringify({
          format: { format_name: 'mp4', duration: '0.2' },
          streams: [{ codec_type: 'video', width: 640, height: 360 }],
        })
      )
    );
    assert.throws(() =>
      parseProbeOutput(
        JSON.stringify({
          format: { format_name: 'mp4', duration: '500' },
          streams: [{ codec_type: 'video', width: 640, height: 360 }],
        }),
        300
      )
    );
  });

  it('probeVideo enforces stdout cap and timeout using real child processes', async () => {
    const tmp = await makeTmp('ds-probe-');
    const dummyMedia = path.join(tmp, 'dummy.mp4');
    await fs.writeFile(dummyMedia, 'placeholder');

    const noisyScript = path.join(tmp, 'noisy-probe.mjs');
    await fs.writeFile(
      noisyScript,
      `#!/usr/bin/env node\nprocess.stdout.write('x'.repeat(200000));\n`,
      { mode: 0o755 }
    );
    await assert.rejects(
      () =>
        probeVideo(dummyMedia, {
          ffprobePath: noisyScript,
          allowedBaseDir: tmp,
          maxVideoDurationSeconds: 1000,
          maxStdoutBytes: 1024,
        }),
      /exceeded limit/
    );

    const hungScript = path.join(tmp, 'hung-probe.mjs');
    await fs.writeFile(
      hungScript,
      `#!/usr/bin/env node\nsetTimeout(() => {}, 30000);\n`,
      { mode: 0o755 }
    );
    await assert.rejects(
      () =>
        probeVideo(dummyMedia, {
          ffprobePath: hungScript,
          allowedBaseDir: tmp,
          maxVideoDurationSeconds: 1000,
          timeoutMs: 150,
        }),
      /timed out/
    );
  });

  it('selectRenditions and ffmpeg arg builders harden flags, threads, and shared AAC audio', async () => {
    assert.throws(() => selectRenditions(NaN));
    assert.throws(() => selectRenditions(Infinity));
    assert.throws(() => selectRenditions(0));
    assert.throws(() => selectRenditions(-100));

    assert.deepEqual(selectRenditions(241).map((r) => r.label), ['240p']);
    assert.deepEqual(selectRenditions(720).map((r) => r.label), ['360p', '480p', '720p']);
    assert.deepEqual(selectRenditions(2160).map((r) => r.label), ['360p', '480p', '720p', '1080p']);

    const thumbArgs = buildThumbnailArgs({
      inputPath: '/data/uploads/a.mp4',
      outputPath: '/data/hls/a/thumb.jpg',
      duration: 60,
      ffmpegThreads: 2,
    });
    assert.ok(thumbArgs.includes('-nostdin'));
    assert.equal(thumbArgs[thumbArgs.indexOf('-protocol_whitelist') + 1], 'file');
    assert.equal(thumbArgs[thumbArgs.indexOf('-format_whitelist') + 1], ALLOWED_FORMAT_WHITELIST);
    assert.equal(thumbArgs[thumbArgs.indexOf('-map') + 1], '0:V:0');
    assert.equal(thumbArgs[thumbArgs.indexOf('-frames:v') + 1], '1');
    assert.equal(thumbArgs.filter((a) => a === '-threads').length, 2);

    const shortThumbArgs = buildThumbnailArgs({
      inputPath: '/data/uploads/short.mp4',
      outputPath: '/data/hls/short/thumb.jpg',
      duration: 0.5,
      ffmpegThreads: 1,
      videoStreamIndex: 1,
    });
    assert.equal(shortThumbArgs[shortThumbArgs.indexOf('-map') + 1], '0:1');
    assert.ok(Number.parseFloat(shortThumbArgs[shortThumbArgs.indexOf('-ss') + 1]) < 0.5);

    const multi = buildTranscodeArgs({
      inputPath: '/data/uploads/a.mp4',
      outputDir: '/data/hls/a',
      probe: { duration: 120, width: 1920, height: 1080, hasAudio: true },
      ffmpegThreads: 3,
    });
    assert.ok(multi.args.includes('-nostdin'));
    assert.equal(multi.args[multi.args.indexOf('-protocol_whitelist') + 1], 'file');
    assert.equal(multi.args[multi.args.indexOf('-format_whitelist') + 1], ALLOWED_FORMAT_WHITELIST);
    assert.equal(multi.args[multi.args.indexOf('-filter_complex_threads') + 1], '3');
    const multiFilter = multi.args[multi.args.indexOf('-filter_complex') + 1];
    assert.match(multiFilter, /^\[0:V:0\]split=4/);
    assert.ok(multiFilter.includes('setsar=1'));
    assert.equal(multi.args[multi.args.indexOf('-threads:v:0') + 1], '3');
    assert.equal(multi.args[multi.args.indexOf('-threads:v:3') + 1], '3');
    // Audio encoded exactly ONCE with shared agroup:audio
    assert.equal(multi.args.filter((a) => a === 'aac').length, 1);
    assert.equal(multi.usesSharedAudioGroup, true);
    const varMap = multi.args[multi.args.indexOf('-var_stream_map') + 1];
    assert.ok(varMap.includes('v:0,agroup:audio,name:360p'));
    assert.ok(varMap.includes('a:0,agroup:audio,default:yes,name:audio'));

    const attachedPicSingle = buildTranscodeArgs({
      inputPath: '/data/uploads/cover.mp4',
      outputDir: '/data/hls/cover',
      probe: { duration: 30, width: 640, height: 360, hasAudio: true, videoStreamIndex: 1 },
      ffmpegThreads: 1,
    });
    assert.equal(attachedPicSingle.usesSharedAudioGroup, false);
    assert.match(attachedPicSingle.args[attachedPicSingle.args.indexOf('-filter_complex') + 1], /^\[0:1\]scale=-2:360,setsar=1,format=yuv420p\[v0out\]$/);
    assert.equal(attachedPicSingle.args[attachedPicSingle.args.indexOf('-var_stream_map') + 1], 'v:0,a:0,name:360p');

    const videoOnly = buildTranscodeArgs({
      inputPath: '/data/uploads/silent.mp4',
      outputDir: '/data/hls/silent',
      probe: { duration: 30, width: 1280, height: 720, hasAudio: false },
      ffmpegThreads: 1,
    });
    assert.equal(videoOnly.usesSharedAudioGroup, false);
    assert.equal(videoOnly.args.includes('aac'), false);
    const silentVarMap = videoOnly.args[videoOnly.args.indexOf('-var_stream_map') + 1];
    assert.equal(silentVarMap, 'v:0,name:360p v:1,name:480p v:2,name:720p');

    const missingBins = await probeMediaBinaries('definitely-nonexistent-ffmpeg-bin', 'definitely-nonexistent-ffprobe-bin');
    assert.equal(missingBins.ffmpeg, false);
    assert.equal(missingBins.ffprobe, false);
  });

  it('jobQueue redacts internal paths, stops between stages on cancel/shutdown, and sweeps only old orphans', async () => {
    const tmp = await makeTmp('ds-queue-');
    const uploadsDir = path.join(tmp, 'uploads');
    const hlsDir = path.join(tmp, 'hls');
    const dbDir = path.join(tmp, 'db');
    await fs.mkdir(uploadsDir, { recursive: true });
    await fs.mkdir(hlsDir, { recursive: true });
    await fs.mkdir(dbDir, { recursive: true });

    const redacted = redactPaths(
      `Error opening ${uploadsDir}/secret.mp4 and /app/data/db/x.sqlite ${'z'.repeat(2500)}`,
      [tmp, uploadsDir, hlsDir]
    );
    assert.equal(redacted.includes(uploadsDir), false);
    assert.equal(redacted.includes('/app/data'), false);
    assert.ok(redacted.length <= 2000);

    const db = createDatabase(path.join(dbDir, 'test.sqlite'));
    const config = loadEnv({
      NODE_ENV: 'test',
      ADMIN_PASSWORD: 'test-password-123',
      DATA_DIR: tmp,
      DB_DIR: dbDir,
      UPLOADS_DIR: uploadsDir,
      HLS_DIR: hlsDir,
    });

    const knownId = '550e8400-e29b-41d4-a716-446655440001';
    const knownRaw = path.join(uploadsDir, `${knownId}.mp4`);
    await fs.writeFile(knownRaw, 'valid');
    db.videoRepo.create({
      id: knownId,
      title: 'Known Video',
      originalFilename: 'known.mp4',
      rawFilePath: knownRaw,
      fileSizeBytes: 5,
    });

    // Orphan files: one old, one recent
    const oldOrphanUpload = path.join(uploadsDir, 'old-orphan.mp4');
    const newOrphanUpload = path.join(uploadsDir, 'new-orphan.mp4');
    const oldOrphanHls = path.join(hlsDir, 'old-orphan-dir');
    const recentOrphanHls = path.join(hlsDir, 'recent-orphan-dir');
    await fs.writeFile(oldOrphanUpload, 'old');
    await fs.writeFile(newOrphanUpload, 'new');
    await fs.mkdir(oldOrphanHls, { recursive: true });
    await fs.mkdir(recentOrphanHls, { recursive: true });
    const oldTime = new Date(Date.now() - 2 * 3_600_000);
    await fs.utimes(oldOrphanUpload, oldTime, oldTime);
    await fs.utimes(oldOrphanHls, oldTime, oldTime);

    let thumbCalled = false;
    let transcodeCalled = false;
    let resolveProbe!: () => void;
    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((r) => {
      probeStarted = r;
    });

    const queue = new TranscodeJobQueue(config, db.videoRepo, {
      probeVideo: async () => {
        probeStarted();
        await new Promise<void>((r) => {
          resolveProbe = r;
        });
        return { duration: 10, width: 640, height: 360, hasAudio: false };
      },
      generateThumbnail: async () => {
        thumbCalled = true;
      },
      transcodeToHls: () => {
        transcodeCalled = true;
        return {
          promise: Promise.resolve({ renditions: ['360p'], masterPlaylistRelPath: 'x/master.m3u8' }),
          cancel: async () => {},
        };
      },
    });

    const swept = await queue.sweepOrphanFiles(3_600_000);
    assert.deepEqual(swept, { removedUploads: 1, removedHls: 1 });
    await assert.rejects(() => fs.access(oldOrphanUpload));
    await assert.rejects(() => fs.access(oldOrphanHls));
    await fs.access(newOrphanUpload);
    await fs.access(recentOrphanHls);
    await fs.access(knownRaw);

    queue.enqueue();
    await probeStartedPromise;
    const shutdownPromise = queue.shutdown();
    resolveProbe();
    await shutdownPromise;

    assert.equal(thumbCalled, false);
    assert.equal(transcodeCalled, false);

    db.close();
  });
});
