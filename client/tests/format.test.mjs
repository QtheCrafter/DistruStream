import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const distDir = process.env.TEST_DIST_DIR;
if (!distDir) {
  throw new Error('TEST_DIST_DIR is required. Run tests via "npm --prefix client test".');
}

const { formatDuration, formatBytes, formatEta } = await import(
  pathToFileURL(path.join(distDir, 'format.js')).href
);

describe('formatDuration', () => {
  it('returns 0:00 for zero, negative, NaN, and Infinity', () => {
    assert.equal(formatDuration(0), '0:00');
    assert.equal(formatDuration(-5), '0:00');
    assert.equal(formatDuration(Number.NaN), '0:00');
    assert.equal(formatDuration(Number.POSITIVE_INFINITY), '0:00');
    assert.equal(formatDuration(Number.NEGATIVE_INFINITY), '0:00');
  });

  it('formats seconds and minutes with zero-padding and floors fractional seconds', () => {
    assert.equal(formatDuration(9.9), '0:09');
    assert.equal(formatDuration(59), '0:59');
    assert.equal(formatDuration(60), '1:00');
    assert.equal(formatDuration(125.7), '2:05');
  });

  it('formats hours with padded minutes and seconds', () => {
    assert.equal(formatDuration(3600), '1:00:00');
    assert.equal(formatDuration(3661), '1:01:01');
    assert.equal(formatDuration(37230), '10:20:30');
  });
});

describe('formatBytes', () => {
  it('returns 0 B for zero, negative, NaN, and Infinity', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(-1024), '0 B');
    assert.equal(formatBytes(Number.NaN), '0 B');
    assert.equal(formatBytes(Number.POSITIVE_INFINITY), '0 B');
    assert.equal(formatBytes(Number.NEGATIVE_INFINITY), '0 B');
  });

  it('formats bytes, KB, MB, GB, and TB accurately', () => {
    assert.equal(formatBytes(0.4), '0 B');
    assert.equal(formatBytes(0.9), '1 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1024), '1.0 KB');
    assert.equal(formatBytes(1024 * 99.94), '99.9 KB');
    assert.equal(formatBytes(1024 * 99.96), '100 KB');
    assert.equal(formatBytes(1024 * 100), '100 KB');
    assert.equal(formatBytes(150 * 1024), '150 KB');
    assert.equal(formatBytes(1024 * 1024), '1.0 MB');
    assert.equal(formatBytes(12.34 * 1024 * 1024), '12.3 MB');
    assert.equal(formatBytes(1024 ** 3), '1.0 GB');
    assert.equal(formatBytes(250 * 1024 ** 3), '250 GB');
    assert.equal(formatBytes(2 * 1024 ** 4), '2.0 TB');
  });
});

describe('formatEta', () => {
  it('returns Calculating… for null, negative, NaN, and Infinity', () => {
    assert.equal(formatEta(null), 'Calculating…');
    assert.equal(formatEta(-1), 'Calculating…');
    assert.equal(formatEta(Number.NaN), 'Calculating…');
    assert.equal(formatEta(Number.POSITIVE_INFINITY), 'Calculating…');
    assert.equal(formatEta(Number.NEGATIVE_INFINITY), 'Calculating…');
  });

  it('formats seconds, minutes, and hours', () => {
    assert.equal(formatEta(0), '0s left');
    assert.equal(formatEta(4.2), '5s left');
    assert.equal(formatEta(58.9), '59s left');
    assert.equal(formatEta(59), '59s left');
    assert.equal(formatEta(59.1), '1m 0s left');
    assert.equal(formatEta(59.9), '1m 0s left');
    assert.equal(formatEta(60), '1m 0s left');
    assert.equal(formatEta(125.9), '2m 5s left');
    assert.equal(formatEta(3599.9), '59m 59s left');
    assert.equal(formatEta(3600), '1h 0m left');
    assert.equal(formatEta(3665), '1h 1m left');
  });
});
