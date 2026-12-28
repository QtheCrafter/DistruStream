import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/config/loadEnv.js';
import { createDatabase } from '../src/db/database.js';
import {
  createAuthService,
  extractCookieValue,
  hasAuthCookie,
  JWT_AUDIENCE,
  JWT_ISSUER,
} from '../src/middleware/auth.js';
import { LoginRateLimiter } from '../src/routes/auth.js';
import { formatSecurityEvent } from '../src/services/securityLog.js';
import { normalizeClientIp } from '../src/utils/validation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '..');

function runHashScript(
  args: string[],
  stdinData?: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', 'src/scripts/hashPassword.ts', ...args],
      { cwd: serverRoot },
      (err, stdout, stderr) => {
        const code = err && 'code' in err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        resolve({ code, stdout, stderr });
      }
    );
    if (stdinData !== undefined) {
      child.stdin?.end(stdinData);
    } else {
      child.stdin?.end();
    }
  });
}

describe('auth, cookies, rate limiter, sessions, security log, and CLI', () => {
  const tempDirs: string[] = [];

  after(async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it('extractCookieValue safely decodes valid/quoted cookies and never throws on malformed encoding', () => {
    assert.equal(extractCookieValue('foo=bar; distrustream_token=abc%2Edef', 'distrustream_token'), 'abc.def');
    assert.equal(extractCookieValue('__Host-distrustream_token="quoted%20val"', '__Host-distrustream_token'), 'quoted val');
    assert.equal(extractCookieValue('distrustream_token=%E0%A4%A', 'distrustream_token'), undefined);
    assert.equal(extractCookieValue('distrustream_token=%ZZ', 'distrustream_token'), undefined);
    assert.equal(extractCookieValue('badpair; ; empty=', 'distrustream_token'), undefined);
    assert.equal(extractCookieValue(undefined, 'distrustream_token'), undefined);

    assert.equal(hasAuthCookie('distrustream_token=%E0%A4%A'), true);
    assert.equal(hasAuthCookie('foo=1; __Host-distrustream_token='), true);
    assert.equal(hasAuthCookie('other=value'), false);
    assert.equal(hasAuthCookie(undefined), false);
  });

  it('normalizeClientIp handles IPv4, IPv4-mapped IPv6, and IPv6 /64 prefixes', () => {
    assert.equal(normalizeClientIp('192.0.2.10'), '192.0.2.10');
    assert.equal(normalizeClientIp('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(normalizeClientIp('::FFFF:10.0.0.5'), '10.0.0.5');
    assert.equal(normalizeClientIp('::ffff:7f00:1'), '127.0.0.1');
    assert.equal(
      normalizeClientIp('2001:db8:1:2::1'),
      normalizeClientIp('2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd')
    );
    assert.equal(normalizeClientIp('fe80::1%eth0'), 'fe80:0000:0000:0000::/64');
    assert.equal(normalizeClientIp('::1'), '0000:0000:0000:0000::/64');
    assert.equal(normalizeClientIp(undefined), 'unknown');
  });

  it('LoginRateLimiter enforces failure cap, flood cap, IPv6 /64, sweep, and maxEntries cap', () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({
      windowMs: 60_000,
      maxFailures: 3,
      maxRequests: 5,
      maxEntries: 3,
      sweepIntervalMs: 0,
      now: () => now,
    });

    // Failures across different addresses in same IPv6 /64 share one bucket
    assert.equal(limiter.checkRequest('2001:db8:0:1::1').allowed, true);
    limiter.recordFailure('2001:db8:0:1::1');
    assert.equal(limiter.checkRequest('2001:db8:0:1::2').allowed, true);
    limiter.recordFailure('2001:db8:0:1::2');
    assert.equal(limiter.checkRequest('2001:db8:0:1::3').allowed, true);
    limiter.recordFailure('2001:db8:0:1::3');

    const blocked = limiter.checkRequest('2001:db8:0:1::9999');
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 60);

    // Reset clears bucket
    limiter.reset('2001:db8:0:1::1');
    assert.equal(limiter.checkRequest('2001:db8:0:1::1').allowed, true);

    // Max entries bound
    limiter.checkRequest('10.0.0.1');
    limiter.checkRequest('10.0.0.2');
    limiter.checkRequest('10.0.0.3');
    limiter.checkRequest('10.0.0.4');
    assert.ok(limiter.size <= 3);

    // Flood cap without failures
    for (let i = 0; i < 4; i += 1) {
      assert.equal(limiter.checkRequest('10.0.0.4').allowed, true);
    }
    assert.equal(limiter.checkRequest('10.0.0.4').allowed, false);

    // Sweep removes expired entries
    now += 61_000;
    assert.equal(limiter.sweep(), 3);
    assert.equal(limiter.size, 0);
    limiter.dispose();
  });

  it('issues pinned HS256 JWTs backed by SQLite sessions and invalidates on revoke or cred rotation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-auth-'));
    tempDirs.push(tmpDir);
    const db = createDatabase(path.join(tmpDir, 'test.sqlite'));
    const secret = 's'.repeat(40);
    const config1 = loadEnv({
      NODE_ENV: 'test',
      JWT_SECRET: secret,
      JWT_EXPIRES_IN: '1h',
      ADMIN_PASSWORD: 'initial-password-123',
      DATA_DIR: tmpDir,
    });
    const auth1 = createAuthService(config1, db.sessionRepo);

    const { token, jti, exp } = auth1.issueAdminSession('admin');
    const decoded = jwt.verify(token, secret) as jwt.JwtPayload;
    assert.equal(decoded.iss, JWT_ISSUER);
    assert.equal(decoded.aud, JWT_AUDIENCE);
    assert.equal(decoded.jti, jti);
    assert.equal(auth1.verifyAdminSession(token)?.jti, jti);
    assert.equal(auth1.isSessionActive(jti, exp), true);

    // Wrong issuer/audience rejected
    const badIss = jwt.sign({ username: 'admin', role: 'admin' }, secret, {
      algorithm: 'HS256',
      issuer: 'other',
      audience: JWT_AUDIENCE,
      jwtid: '1234',
      expiresIn: 3600,
    });
    assert.equal(auth1.verifyAdminToken(badIss), null);

    // Credential rotation invalidates active sessions via cred_fingerprint
    const config2 = loadEnv({
      NODE_ENV: 'test',
      JWT_SECRET: secret,
      JWT_EXPIRES_IN: '1h',
      ADMIN_PASSWORD: 'rotated-password-456',
      DATA_DIR: tmpDir,
    });
    const auth2 = createAuthService(config2, db.sessionRepo);
    assert.equal(auth2.verifyAdminSession(token), null);

    // Revocation invalidates session and prune removes it
    assert.equal(auth1.revokeSession(jti), true);
    assert.equal(auth1.verifyAdminSession(token), null);
    assert.equal(db.sessionRepo.pruneExpired(Date.now()), 1);

    db.close();
  });

  it('formatSecurityEvent emits single-line JSON with sensitive fields redacted', () => {
    const line = formatSecurityEvent('auth.login.failure', {
      ip: '127.0.0.1',
      username: 'admin\nINJECTED',
      password: 'do-not-log-password',
      cookie: 'distrustream_token=secret',
      token: 'jwt-secret',
      nested: {
        authorization: 'Bearer xyz',
        reason: 'bad_creds',
      },
    });
    assert.equal(line.includes('\n'), false);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(parsed.level, 'audit');
    assert.equal(parsed.event, 'auth.login.failure');
    assert.equal(parsed.password, undefined);
    assert.equal(parsed.cookie, undefined);
    assert.equal(parsed.token, undefined);
    assert.deepEqual(parsed.nested, { reason: 'bad_creds' });
  });

  it('hashPassword CLI rejects argv passwords and hashes piped stdin to stdout only', async () => {
    const argvRun = await runHashScript(['my-leaked-password']);
    assert.notEqual(argvRun.code, 0);
    assert.equal(argvRun.stdout.trim(), '');
    assert.match(argvRun.stderr, /command-line arguments/i);

    const shortRun = await runHashScript([], 'shortpw\n');
    assert.equal(shortRun.code, 0);
    const shortHash = shortRun.stdout.trim();
    assert.match(shortHash, /^\$2[aby]\$12\$/);
    assert.equal(await bcrypt.compare('shortpw', shortHash), true);
    assert.match(shortRun.stderr, /shorter than 12/i);

    const longPw = 'a'.repeat(80);
    const longRun = await runHashScript([], `${longPw}\n`);
    assert.equal(longRun.code, 0);
    assert.match(longRun.stdout.trim(), /^\$2[aby]\$12\$/);
    assert.match(longRun.stderr, /72 UTF-8 bytes/i);
  });
});
