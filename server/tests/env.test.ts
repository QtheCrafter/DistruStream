import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { describe, it } from 'node:test';
import {
  isValidBcryptHash,
  loadEnv,
  parseBool,
  parseCorsOrigins,
  parseDurationToMs,
  parseIntSafe,
} from '../src/config/loadEnv.js';
import { parseOriginHeader, parseRefererOrigin } from '../src/utils/validation.js';

const STRONG_SECRET = 'a'.repeat(48);
const VALID_HASH = bcrypt.hashSync('SuperStrongPassphrase!99', 10);

describe('config / loadEnv', () => {
  it('parseIntSafe accepts strict non-negative digits only and checks bounds', () => {
    assert.equal(parseIntSafe(undefined, 3000, 1, 65535), 3000);
    assert.equal(parseIntSafe('', 3000, 1, 65535), 3000);
    assert.equal(parseIntSafe('8080', 3000, 1, 65535), 8080);
    assert.equal(parseIntSafe('0', 2, 0, 64), 0);

    assert.throws(() => parseIntSafe('12abc', 3000, 1));
    assert.throws(() => parseIntSafe('-5', 3000, 0));
    assert.throws(() => parseIntSafe('3.14', 3000, 0));
    assert.throws(() => parseIntSafe(' 80 ', 3000, 1));
    assert.throws(() => parseIntSafe('0', 3000, 1));
    assert.throws(() => parseIntSafe('70000', 3000, 1, 65535));
  });

  it('parseDurationToMs parses supported units and rejects malformed values', () => {
    assert.equal(parseDurationToMs('15m'), 15 * 60 * 1000);
    assert.equal(parseDurationToMs('24h'), 24 * 60 * 60 * 1000);
    assert.equal(parseDurationToMs('7d'), 7 * 24 * 60 * 60 * 1000);
    assert.equal(parseDurationToMs('3600s'), 3600 * 1000);
    assert.equal(parseDurationToMs('120'), 120 * 1000);
    assert.equal(parseDurationToMs('1w'), 7 * 24 * 60 * 60 * 1000);
    assert.equal(parseDurationToMs('5000ms'), 5000);

    assert.throws(() => parseDurationToMs('0s'));
    assert.throws(() => parseDurationToMs('500ms'));
    assert.throws(() => parseDurationToMs('invalid'));
    assert.throws(() => parseDurationToMs('-2h'));
    assert.throws(() => parseDurationToMs('1.5h'));
    assert.throws(() => parseDurationToMs('500d'));
  });

  it('isValidBcryptHash enforces format and cost >= 10', () => {
    assert.equal(isValidBcryptHash(VALID_HASH), true);
    assert.equal(isValidBcryptHash('$2a$10$' + 'a'.repeat(53)), true);
    assert.equal(isValidBcryptHash('$2y$12$' + './AB09'.repeat(8) + 'abcde'), true);

    assert.equal(isValidBcryptHash('$2b$09$' + 'a'.repeat(53)), false);
    assert.equal(isValidBcryptHash('$2c$12$' + 'a'.repeat(53)), false);
    assert.equal(isValidBcryptHash('$2b$12$tooshort'), false);
    assert.equal(isValidBcryptHash('plaintext'), false);
  });

  it('rejects weak or placeholder JWT_SECRET in production', () => {
    const base = { NODE_ENV: 'production', ADMIN_PASSWORD_HASH: VALID_HASH };
    assert.throws(() => loadEnv({ ...base }), /JWT_SECRET must be set/);
    assert.throws(() => loadEnv({ ...base, JWT_SECRET: 'short' }), /at least 32/);
    assert.throws(
      () => loadEnv({ ...base, JWT_SECRET: 'change-me-to-a-long-random-hex-string' }),
      /placeholder/
    );
    assert.throws(
      () => loadEnv({ ...base, JWT_SECRET: 'your-secret-value-12345678901234567890' }),
      /placeholder/
    );
  });

  it('validates ADMIN_PASSWORD_HASH format and prod plaintext ADMIN_PASSWORD rules', () => {
    assert.throws(
      () =>
        loadEnv({
          NODE_ENV: 'development',
          ADMIN_PASSWORD_HASH: 'not-a-bcrypt-hash',
        }),
      /valid bcrypt hash/
    );
    assert.throws(() => loadEnv({ NODE_ENV: 'development' }), /ADMIN_PASSWORD_HASH/);
    assert.throws(
      () =>
        loadEnv({
          NODE_ENV: 'production',
          JWT_SECRET: STRONG_SECRET,
          ADMIN_PASSWORD: 'change-this-password',
        }),
      /placeholder/
    );
    assert.throws(
      () =>
        loadEnv({
          NODE_ENV: 'production',
          JWT_SECRET: STRONG_SECRET,
          ADMIN_PASSWORD: 'short',
        }),
      /at least 12/
    );

    const warnings: string[] = [];
    const prodPlain = loadEnv(
      {
        NODE_ENV: 'production',
        JWT_SECRET: STRONG_SECRET,
        ADMIN_PASSWORD: 'a-very-long-passphrase-value',
      },
      { warn: (m) => warnings.push(m) }
    );
    assert.equal(prodPlain.isProd, true);
    assert.ok(warnings.some((w) => w.includes('ADMIN_PASSWORD_HASH')));
  });

  it('generates distinct ephemeral JWT secrets in non-production when unset', () => {
    const warnings: string[] = [];
    const cfg1 = loadEnv(
      { NODE_ENV: 'development', ADMIN_PASSWORD: 'dev-password' },
      { warn: (m) => warnings.push(m) }
    );
    const cfg2 = loadEnv(
      { NODE_ENV: 'development', ADMIN_PASSWORD: 'dev-password' },
      { warn: () => {} }
    );

    assert.equal(cfg1.jwtSecret.length, 64);
    assert.notEqual(cfg1.jwtSecret, cfg2.jwtSecret);
    assert.equal(cfg1.host, '127.0.0.1');
    assert.equal(cfg1.maxVideoDurationSeconds, 21600);
    assert.equal(cfg1.cookieName, 'distrustream_token');
    assert.ok(warnings.some((w) => w.includes('ephemeral')));
  });

  it('uses __Host- cookie prefix when cookieSecure is true and changes credFingerprint on rotation', () => {
    const cfg1 = loadEnv({
      NODE_ENV: 'production',
      JWT_SECRET: STRONG_SECRET,
      JWT_EXPIRES_IN: '2h',
      ADMIN_PASSWORD_HASH: VALID_HASH,
      MAX_VIDEO_DURATION_SECONDS: '3600',
    });
    assert.equal(cfg1.cookieSecure, true);
    assert.equal(cfg1.cookieName, '__Host-distrustream_token');
    assert.equal(cfg1.jwtExpiresInMs, 2 * 60 * 60 * 1000);
    assert.equal(cfg1.maxVideoDurationSeconds, 3600);

    const cfg2 = loadEnv({
      NODE_ENV: 'production',
      JWT_SECRET: STRONG_SECRET,
      ADMIN_USERNAME: 'admin2',
      ADMIN_PASSWORD_HASH: VALID_HASH,
    });
    assert.notEqual(cfg1.credFingerprint, cfg2.credFingerprint);
  });

  it('parseCorsOrigins normalizes valid origins and rejects invalid values', () => {
    assert.deepEqual(
      parseCorsOrigins('https://example.com/, http://localhost:5173, https://example.com'),
      ['https://example.com', 'http://localhost:5173']
    );
    assert.throws(() => parseCorsOrigins('ftp://example.com'));
    assert.throws(() => parseCorsOrigins('null'));
  });

  it('parseBool accepts standard truthy/falsy values and rejects typos', () => {
    assert.equal(parseBool(undefined, true), true);
    assert.equal(parseBool('', false), false);
    for (const v of ['1', 'true', 'TRUE', 'yes', 'on']) {
      assert.equal(parseBool(v, false), true);
    }
    for (const v of ['0', 'false', 'FALSE', 'no', 'off']) {
      assert.equal(parseBool(v, true), false);
    }
    assert.throws(() => parseBool('ture', true), /Invalid boolean/);
    assert.throws(() => parseBool('yes1', false), /Invalid boolean/);
  });

  it('parseOriginHeader enforces exact origin syntax while parseRefererOrigin extracts full URL origin', () => {
    assert.equal(parseOriginHeader('https://example.com'), 'https://example.com');
    assert.equal(parseOriginHeader('https://example.com/'), 'https://example.com');
    assert.equal(parseOriginHeader('http://127.0.0.1:3000/evil'), null);
    assert.equal(parseOriginHeader('https://example.com?a=1'), null);
    assert.equal(parseOriginHeader('https://user:pass@example.com'), null);
    assert.equal(parseOriginHeader('null'), null);

    assert.equal(parseRefererOrigin('https://example.com/admin?tab=1#top'), 'https://example.com');
    assert.equal(parseRefererOrigin('ftp://example.com/file'), null);
  });
});
