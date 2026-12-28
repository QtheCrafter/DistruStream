import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const distDir = process.env.TEST_DIST_DIR;
if (!distDir) {
  throw new Error('TEST_DIST_DIR is required. Run tests via "npm --prefix client test".');
}

const { ACCEPT_VIDEO_EXTENSIONS, ALLOWED_VIDEO_EXTENSIONS, validateUploadFile } = await import(
  pathToFileURL(path.join(distDir, 'upload.js')).href
);

describe('upload validation', () => {
  it('exposes expected extensions and accept attribute', () => {
    assert.deepEqual(ALLOWED_VIDEO_EXTENSIONS, ['.mp4', '.mkv', '.mov', '.webm']);
    assert.equal(ACCEPT_VIDEO_EXTENSIONS, '.mp4,.mkv,.mov,.webm,.MP4,.MKV,.MOV,.WEBM');
  });

  it('accepts valid lowercase and uppercase extensions including paths and leading-dot names', () => {
    for (const name of [
      'video.mp4',
      'VIDEO.MP4',
      'clip.mkv',
      'CLIP.MKV',
      'movie.mov',
      'MOVIE.MOV',
      'stream.webm',
      'STREAM.WEBM',
      'my.cool.video.mp4',
      'C:\\fakepath\\video.mp4',
      '/tmp/clip.mkv',
      '.hidden.mp4',
      'foo..mp4',
    ]) {
      assert.deepEqual(validateUploadFile({ name, size: 1024 }), { valid: true }, name);
    }
  });

  it('rejects unsupported, missing, dot-only, control-char, trailing-space, and double extensions ending in invalid ext', () => {
    for (const name of [
      'clip.avi',
      'payload.exe',
      'movie.mp4.txt',
      'noext',
      '.mp4',
      '..mp4',
      '...mp4',
      'dir/.mp4',
      'trailing.',
      'archive.tar.gz',
      'clip.txt\u0000.mp4',
      'clip\u007F.mp4',
      'foo.mp4\n',
      'dir\u0007/clip.mp4',
      'video.mp4 ',
    ]) {
      const result = validateUploadFile({ name, size: 1024 });
      assert.equal(result.valid, false, name);
      assert.match(result.error, /Unsupported file format/);
    }
  });

  it('rejects empty and non-finite file sizes with distinct messages', () => {
    for (const size of [0, -1]) {
      const result = validateUploadFile({ name: 'video.mp4', size });
      assert.equal(result.valid, false);
      assert.match(result.error, /empty/i);
    }
    for (const size of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = validateUploadFile({ name: 'video.mp4', size });
      assert.equal(result.valid, false);
      assert.match(result.error, /invalid size/i);
    }
  });

  it('enforces maxUploadSizeBytes boundaries accurately', () => {
    const limit = 10 * 1024 * 1024;
    assert.deepEqual(validateUploadFile({ name: 'ok.mp4', size: limit }, limit), { valid: true });

    const tooLarge = validateUploadFile({ name: 'big.mp4', size: limit + 1 }, limit);
    assert.equal(tooLarge.valid, false);
    assert.match(tooLarge.error, /10\.0 MB/);

    assert.deepEqual(validateUploadFile({ name: 'unlimited.mp4', size: limit + 1 }, undefined), {
      valid: true,
    });
    assert.deepEqual(validateUploadFile({ name: 'zero-limit.mp4', size: limit + 1 }, 0), {
      valid: true,
    });
    assert.deepEqual(validateUploadFile({ name: 'neg-limit.mp4', size: limit + 1 }, -1), {
      valid: true,
    });
    assert.deepEqual(validateUploadFile({ name: 'nan-limit.mp4', size: limit + 1 }, Number.NaN), {
      valid: true,
    });
    assert.deepEqual(
      validateUploadFile({ name: 'inf-limit.mp4', size: limit + 1 }, Number.POSITIVE_INFINITY),
      { valid: true }
    );
  });
});
