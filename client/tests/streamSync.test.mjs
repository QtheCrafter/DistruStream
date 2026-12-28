import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const distDir = process.env.TEST_DIST_DIR;
if (!distDir) {
  throw new Error('TEST_DIST_DIR is required. Run tests via "npm --prefix client test".');
}

const { isFresherServerTime } = await import(
  pathToFileURL(path.join(distDir, 'streamSync.js')).href
);

describe('isFresherServerTime', () => {
  it('accepts valid initial timestamp when current is null', () => {
    assert.equal(isFresherServerTime(1000, null), true);
    assert.equal(isFresherServerTime(0, null), true);
  });

  it('accepts newer and equal timestamps and rejects strictly older ones', () => {
    assert.equal(isFresherServerTime(2000, 1000), true);
    assert.equal(isFresherServerTime(1000, 1000), true);
    assert.equal(isFresherServerTime(999, 1000), false);
  });

  it('rejects NaN, Infinity, -Infinity, and negative incoming timestamps', () => {
    assert.equal(isFresherServerTime(Number.NaN, null), false);
    assert.equal(isFresherServerTime(Number.NaN, 1000), false);
    assert.equal(isFresherServerTime(Number.POSITIVE_INFINITY, 1000), false);
    assert.equal(isFresherServerTime(Number.NEGATIVE_INFINITY, 1000), false);
    assert.equal(isFresherServerTime(-1, null), false);
    assert.equal(isFresherServerTime(-50, 1000), false);
  });

  it('recovers when stored current timestamp is non-finite', () => {
    assert.equal(isFresherServerTime(500, Number.NaN), true);
    assert.equal(isFresherServerTime(500, Number.POSITIVE_INFINITY), true);
    assert.equal(isFresherServerTime(500, Number.NEGATIVE_INFINITY), true);
  });
});
