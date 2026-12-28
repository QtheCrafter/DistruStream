import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createServerApp, SECURITY_CSP, type ServerAppInstance } from '../src/app.js';
import { loadEnv } from '../src/config/loadEnv.js';
import { createDatabase, type DatabaseInstance } from '../src/db/database.js';
import { LoginRateLimiter } from '../src/routes/auth.js';

function httpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function parseSioPackets(raw: string): string[] {
  // Engine.IO v4 polling payload separator is RS (0x1e)
  return raw.split('\x1e').filter(Boolean);
}

class SocketIoPollingClient {
  private readonly port: number;
  private readonly headers: Record<string, string>;
  sid: string | null = null;

  constructor(port: number, headers: Record<string, string> = {}) {
    this.port = port;
    this.headers = headers;
  }

  async open(): Promise<{ status: number; body: string }> {
    const res = await httpRequest({
      port: this.port,
      path: `/socket.io/?EIO=4&transport=polling&t=${Date.now()}`,
      headers: this.headers,
    });
    if (res.status === 200 && res.body.startsWith('0')) {
      const info = JSON.parse(res.body.slice(1)) as { sid: string };
      this.sid = info.sid;
    }
    return { status: res.status, body: res.body };
  }

  async send(packet: string): Promise<{ status: number; body: string }> {
    assert.ok(this.sid, 'Socket.IO sid required');
    return httpRequest({
      port: this.port,
      method: 'POST',
      path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(this.sid)}`,
      headers: {
        ...this.headers,
        'Content-Type': 'text/plain;charset=UTF-8',
      },
      body: packet,
    });
  }

  async poll(): Promise<{ status: number; packets: string[] }> {
    assert.ok(this.sid, 'Socket.IO sid required');
    const res = await httpRequest({
      port: this.port,
      path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(this.sid)}&t=${Date.now()}`,
      headers: this.headers,
    });
    return { status: res.status, packets: res.body ? parseSioPackets(res.body) : [] };
  }

  async close(): Promise<void> {
    if (!this.sid) return;
    await this.send('41').catch(() => {});
  }
}

function buildMultipartUpload(params: {
  boundary: string;
  filename: string;
  content: Buffer;
  title?: string;
}): Buffer {
  const parts: Buffer[] = [];
  if (params.title) {
    parts.push(
      Buffer.from(
        `--${params.boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n${params.title}\r\n`
      )
    );
  }
  parts.push(
    Buffer.from(
      `--${params.boundary}\r\nContent-Disposition: form-data; name="video"; filename="${params.filename}"\r\nContent-Type: video/mp4\r\n\r\n`
    )
  );
  parts.push(params.content);
  parts.push(Buffer.from(`\r\n--${params.boundary}--\r\n`));
  return Buffer.concat(parts);
}

describe('HTTP & Socket.IO server integration tests', () => {
  let tmpDir: string;
  let dbInstance: DatabaseInstance;
  let appInstance: ServerAppInstance;
  let port: number;
  let origin: string;
  const adminPassword = 'StrongTestPassword!42';
  const adminHash = bcrypt.hashSync(adminPassword, 10);

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-int-'));
    const dbDir = path.join(tmpDir, 'db');
    const uploadsDir = path.join(tmpDir, 'uploads');
    const hlsDir = path.join(tmpDir, 'hls');
    const clientDistDir = path.join(tmpDir, 'client-dist');
    await fs.mkdir(path.join(hlsDir, 'sample'), { recursive: true });
    await fs.mkdir(path.join(clientDistDir, 'assets'), { recursive: true });
    await fs.mkdir(dbDir, { recursive: true });
    await fs.mkdir(uploadsDir, { recursive: true });

    await fs.writeFile(path.join(hlsDir, 'sample', 'master.m3u8'), '#EXTM3U\n');
    await fs.writeFile(path.join(hlsDir, 'sample', 'seg_0000.ts'), Buffer.alloc(16, 0x47));
    await fs.writeFile(path.join(hlsDir, 'sample', 'thumb.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    await fs.writeFile(path.join(hlsDir, 'sample', 'notes.txt'), 'secret-text');
    await fs.writeFile(path.join(hlsDir, 'sample', '.hidden.m3u8'), '#EXTM3U\n');

    await fs.writeFile(path.join(clientDistDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    await fs.writeFile(path.join(clientDistDir, 'favicon.svg'), '<svg></svg>');
    await fs.writeFile(path.join(clientDistDir, 'assets', 'app-abc123.js'), 'console.log(1);');

    const config = loadEnv({
      NODE_ENV: 'test',
      JWT_SECRET: 'k'.repeat(48),
      JWT_EXPIRES_IN: '2h',
      COOKIE_SECURE: 'false',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD_HASH: adminHash,
      DATA_DIR: tmpDir,
      DB_DIR: dbDir,
      UPLOADS_DIR: uploadsDir,
      HLS_DIR: hlsDir,
      CLIENT_DIST_DIR: clientDistDir,
      MAX_UPLOAD_SIZE_MB: '20',
    });

    dbInstance = createDatabase(config.dbPath);
    appInstance = createServerApp({
      config,
      dbInstance,
      rateLimiter: new LoginRateLimiter({
        windowMs: 60_000,
        maxFailures: 10,
        maxRequests: 60,
        sweepIntervalMs: 0,
      }),
      minFreeDiskBytes: 1024, // Low floor for deterministic CI disk headroom
    });
    appInstance.startBackgroundServices();

    await new Promise<void>((resolve) => {
      appInstance.server.listen(0, '127.0.0.1', () => resolve());
    });
    port = (appInstance.server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await appInstance.gracefulShutdown('test-teardown');
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function login(): Promise<string> {
    const res = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
      },
      body: JSON.stringify({ username: 'admin', password: adminPassword }),
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers['set-cookie']?.[0] ?? '';
    assert.match(setCookie, /distrustream_token=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(setCookie, /Path=\//i);
    assert.match(setCookie, /Max-Age=7200/i);
    return setCookie.split(';')[0];
  }

  function assertSecurityHeaders(headers: http.IncomingHttpHeaders) {
    assert.equal(headers['x-powered-by'], undefined);
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['x-frame-options'], 'DENY');
    assert.equal(headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.equal(headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(headers['content-security-policy'], SECURITY_CSP);
  }

  it('emits security headers, enforces /hls/ allowlist, and scopes immutable caching to /assets/', async () => {
    const health = await httpRequest({ port, path: '/api/health' });
    assert.equal(health.status, 200);
    assertSecurityHeaders(health.headers);
    const healthBody = JSON.parse(health.body) as { ok: boolean; streamStatus: string; viewerCount: number; uptimeSeconds: number };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.streamStatus, 'offline');
    assert.equal(typeof healthBody.uptimeSeconds, 'number');

    const m3u8 = await httpRequest({ port, path: '/hls/sample/master.m3u8' });
    assert.equal(m3u8.status, 200);
    assertSecurityHeaders(m3u8.headers);
    assert.equal(m3u8.headers['content-type'], 'application/vnd.apple.mpegurl');

    const ts = await httpRequest({ port, path: '/hls/sample/seg_0000.ts' });
    assert.equal(ts.status, 200);
    assert.equal(ts.headers['content-type'], 'video/mp2t');

    const jpg = await httpRequest({ port, path: '/hls/sample/thumb.jpg' });
    assert.equal(jpg.status, 200);

    // Disallowed extensions, dotfiles, and traversal blocked
    assert.equal((await httpRequest({ port, path: '/hls/sample/notes.txt' })).status, 404);
    assert.equal((await httpRequest({ port, path: '/hls/sample/.hidden.m3u8' })).status, 404);
    assert.equal((await httpRequest({ port, path: '/hls/%2e%2e/db/distrustream.sqlite' })).status, 404);

    // SPA static caching rules
    const asset = await httpRequest({ port, path: '/assets/app-abc123.js' });
    assert.equal(asset.status, 200);
    assert.match(String(asset.headers['cache-control']), /immutable/);
    assert.match(String(asset.headers['cache-control']), /31536000/);

    const favicon = await httpRequest({ port, path: '/favicon.svg' });
    assert.equal(favicon.status, 200);
    assert.equal(String(favicon.headers['cache-control'] ?? '').includes('immutable'), false);

    const spa = await httpRequest({ port, path: '/admin' });
    assert.equal(spa.status, 200);
    assertSecurityHeaders(spa.headers);
    assert.equal(spa.headers['cache-control'], 'no-cache');
  });

  it('handles malformed JSON (400), oversized JSON (413), and CSRF enforcement (403)', async () => {
    const badJson = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
      },
      body: '{invalid json',
    });
    assert.equal(badJson.status, 400);
    assert.deepEqual(JSON.parse(badJson.body), { error: 'Invalid JSON payload' });

    const tooLarge = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
      },
      body: JSON.stringify({ data: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);

    // Missing X-Requested-With
    const noXrw = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Origin: origin },
    });
    assert.equal(noXrw.status, 403);

    // Mismatched Origin (sibling / cross-site) and Origin: null and Referer
    for (const badOrigin of ['https://evil.example.com', 'null', 'http://127.0.0.1:9999']) {
      const res = await httpRequest({
        port,
        method: 'POST',
        path: '/api/auth/logout',
        headers: { 'X-Requested-With': 'XMLHttpRequest', Origin: badOrigin },
      });
      assert.equal(res.status, 403);
    }

    const badRef = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: { 'X-Requested-With': 'XMLHttpRequest', Referer: 'https://evil.example.com/page' },
    });
    assert.equal(badRef.status, 403);
  });

  it('validates login credential lengths, uploads, magic bytes, hasRawFile, atomic retry, and offline hiding', async () => {
    const oversized = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
      },
      body: JSON.stringify({ username: 'a'.repeat(129), password: 'x' }),
    });
    assert.equal(oversized.status, 400);

    const cookie = await login();

    // Reject disguised playlist uploaded with .mp4 extension
    const fakeBoundary = '----TestBoundaryFake';
    const fakeBody = buildMultipartUpload({
      boundary: fakeBoundary,
      filename: 'fake.mp4',
      content: Buffer.from('#EXTM3U\nhttp://169.254.169.254/\n'),
    });
    const fakeRes = await httpRequest({
      port,
      method: 'POST',
      path: '/api/videos/upload',
      headers: {
        Cookie: cookie,
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
        'Content-Type': `multipart/form-data; boundary=${fakeBoundary}`,
      },
      body: fakeBody,
    });
    assert.equal(fakeRes.status, 400);
    assert.deepEqual(await fs.readdir(path.join(tmpDir, 'uploads')), []);

    // Upload valid minimal MP4 ftyp header
    const validBoundary = '----TestBoundaryValid';
    const validMp4 = Buffer.from([
      0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 1,
    ]);
    const validRes = await httpRequest({
      port,
      method: 'POST',
      path: '/api/videos/upload',
      headers: {
        Cookie: cookie,
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
        'Content-Type': `multipart/form-data; boundary=${validBoundary}`,
      },
      body: buildMultipartUpload({
        boundary: validBoundary,
        filename: 'demo\u202e.mp4',
        title: 'Demo Upload',
        content: validMp4,
      }),
    });
    assert.equal(validRes.status, 201);
    const created = (JSON.parse(validRes.body) as { video: Record<string, unknown> }).video;
    assert.equal(created.hasRawFile, true);
    assert.equal('rawFilePath' in created, false);
    assert.equal(created.originalFilename, 'demo.mp4');
    const videoId = String(created.id);

    // Wait briefly for jobQueue to fail (no ffprobe binary installed in sandbox) or mark failed directly
    await new Promise((r) => setTimeout(r, 150));
    const listRes = await httpRequest({
      port,
      path: '/api/videos',
      headers: { Cookie: cookie },
    });
    assert.equal(listRes.status, 200);
    const listBody = JSON.parse(listRes.body) as {
      videos: Array<Record<string, unknown>>;
      maxUploadSizeBytes: number;
    };
    assert.equal(listBody.maxUploadSizeBytes, 20 * 1024 * 1024);
    assert.equal(listBody.videos.length, 1);
    assert.equal('rawFilePath' in listBody.videos[0], false);
    assert.equal(listBody.videos[0].hasRawFile, true);

    // Invalid UUID rejected
    const badUuid = await httpRequest({
      port,
      method: 'DELETE',
      path: '/api/videos/not-a-uuid',
      headers: { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', Origin: origin },
    });
    assert.equal(badUuid.status, 400);

    // Mark failed and verify atomic retry (first succeeds 200, second returns 409)
    dbInstance.videoRepo.updateStatus(videoId, 'failed', 'simulated error');
    const [retry1, retry2] = await Promise.all([
      httpRequest({
        port,
        method: 'POST',
        path: `/api/videos/${videoId}/retry`,
        headers: { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', Origin: origin },
      }),
      httpRequest({
        port,
        method: 'POST',
        path: `/api/videos/${videoId}/retry`,
        headers: { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', Origin: origin },
      }),
    ]);
    const retryStatuses = [retry1.status, retry2.status].sort((a, b) => a - b);
    assert.deepEqual(retryStatuses, [200, 409]);

    // Wait for the retried job to finish failing on missing ffprobe before staging as ready
    for (let i = 0; i < 40; i += 1) {
      const current = dbInstance.videoRepo.findById(videoId);
      if (current?.status === 'failed' && appInstance.jobQueue.getActiveVideoId() === null) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    // Stage ready video while offline: unauthenticated GET /api/stream hides activeVideoId & video
    dbInstance.videoRepo.updateProbeMetadata(videoId, {
      duration: 60,
      sourceWidth: 1280,
      sourceHeight: 720,
      hasAudio: true,
    });
    dbInstance.videoRepo.markReady(videoId, {
      hlsPath: `${videoId}/master.m3u8`,
      thumbnailPath: null,
      renditions: ['720p'],
      rawFilePath: dbInstance.videoRepo.findById(videoId)?.rawFilePath ?? null,
    });
    appInstance.streamManager.invalidateVideoCache(videoId);
    appInstance.streamManager.loadVideo(videoId, false);

    const publicStream = JSON.parse(
      (await httpRequest({ port, path: '/api/stream' })).body
    ) as { status: string; activeVideoId: string | null; video: unknown };
    assert.equal(publicStream.status, 'offline');
    assert.equal(publicStream.activeVideoId, null);
    assert.equal(publicStream.video, null);

    const adminStream = JSON.parse(
      (await httpRequest({ port, path: '/api/stream', headers: { Cookie: cookie } })).body
    ) as { status: string; activeVideoId: string | null; video: { id: string } | null };
    assert.equal(adminStream.activeVideoId, videoId);
    assert.equal(adminStream.video?.id, videoId);

    // Cleanup uploaded video
    const delRes = await httpRequest({
      port,
      method: 'DELETE',
      path: `/api/videos/${videoId}`,
      headers: { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', Origin: origin },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await fs.readdir(path.join(tmpDir, 'uploads')), []);
  });

  it('enforces Socket.IO Origin, malformed cookie safety, safeAck, admin disconnect, dedupe, and logout revocation', async () => {
    const cookie = await login();

    // SEC-004: mismatched Origin rejected
    const badOriginClient = new SocketIoPollingClient(port, { Origin: 'https://evil.example.com' });
    assert.equal((await badOriginClient.open()).status, 403);

    // SEC-004: missing Origin WITH auth cookie rejected
    const noOriginWithCookie = new SocketIoPollingClient(port, { Cookie: cookie });
    assert.equal((await noOriginWithCookie.open()).status, 403);

    // SEC-001: malformed percent-encoded cookie does not crash server
    const malformedCookieClient = new SocketIoPollingClient(port, {
      Origin: origin,
      Cookie: 'distrustream_token=%E0%A4%A',
    });
    assert.equal((await malformedCookieClient.open()).status, 200);
    await malformedCookieClient.send('40{"role":"admin"}');
    const badAdminPoll = await malformedCookieClient.poll();
    assert.ok(badAdminPoll.packets.some((p) => p.includes('admin:unauthorized')));
    await malformedCookieClient.close();

    // P17 + SEC-002: viewer receives stream:state (no duplicate viewers:count) and non-fn ack doesn't crash
    const viewer = new SocketIoPollingClient(port, { Origin: origin });
    assert.equal((await viewer.open()).status, 200);
    await viewer.send('40');
    const viewerPoll = await viewer.poll();
    assert.ok(viewerPoll.packets.some((p) => p.includes('"stream:state"')));
    assert.equal(viewerPoll.packets.filter((p) => p.includes('"viewers:count"')).length, 0);

    // Trailing non-function argument passed as ack param
    await viewer.send('42["admin:pause","not-a-function"]');
    await viewer.send('42["admin:seek",{"position":10},12345]');
    await viewer.close();

    // Health check confirms server still alive after malformed cookie & bad acks
    assert.equal((await httpRequest({ port, path: '/api/health' })).status, 200);

    // SEC-005 + SEC-027: valid admin socket validates payloads and gets disconnected on logout
    const adminWs = new SocketIoPollingClient(port, { Origin: origin, Cookie: cookie });
    assert.equal((await adminWs.open()).status, 200);
    await adminWs.send('40{"role":"admin"}');
    const adminInit = await adminWs.poll();
    assert.ok(adminInit.packets.some((p) => p.includes('"stream:state"')));

    // Invalid payload type rejected via ack
    await adminWs.send('421["admin:load-video",{"videoId":"not-a-uuid"}]');
    const badAckPoll = await adminWs.poll();
    assert.ok(badAckPoll.packets.some((p) => p.startsWith('431[') && p.includes('"ok":false')));

    // Valid admin action succeeds via ack
    await adminWs.send('422["admin:update-settings",{"loopVideo":true,"streamTitle":"Live Test"}]');
    const okAckPoll = await adminWs.poll();
    assert.ok(okAckPoll.packets.some((p) => p.startsWith('432[') && p.includes('"ok":true')));

    // Logout revokes session in DB and disconnects existing Socket.IO admin session
    const logoutRes = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', Origin: origin },
    });
    assert.equal(logoutRes.status, 200);

    // Replaying old cookie on HTTP returns 401
    const replayMe = await httpRequest({
      port,
      path: '/api/auth/me',
      headers: { Cookie: cookie },
    });
    assert.equal(replayMe.status, 401);

    // Existing admin socket disconnected (returns 400 unknown sid or disconnect packet 41)
    const afterLogout = await adminWs.poll();
    assert.ok(
      afterLogout.status === 400 || afterLogout.packets.some((p) => p === '41' || p.startsWith('41'))
    );
  });

  it('returns 503 on /api/health when SQLite is closed and uses __Host- cookie when cookieSecure=true', async () => {
    const tmp2 = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-int2-'));
    const cfg2 = loadEnv({
      NODE_ENV: 'production',
      JWT_SECRET: 'z'.repeat(48),
      JWT_EXPIRES_IN: '1h',
      COOKIE_SECURE: 'true',
      ADMIN_PASSWORD_HASH: adminHash,
      DATA_DIR: tmp2,
    });
    await fs.mkdir(path.dirname(cfg2.dbPath), { recursive: true });
    await fs.mkdir(cfg2.uploadsDir, { recursive: true });
    await fs.mkdir(cfg2.hlsDir, { recursive: true });

    const db2 = createDatabase(cfg2.dbPath);
    const app2 = createServerApp({ config: cfg2, dbInstance: db2 });
    await new Promise<void>((resolve) => {
      app2.server.listen(0, '127.0.0.1', () => resolve());
    });
    const port2 = (app2.server.address() as AddressInfo).port;
    const origin2 = `http://127.0.0.1:${port2}`;

    const loginRes = await httpRequest({
      port: port2,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin2,
      },
      body: JSON.stringify({ username: 'admin', password: adminPassword }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers['set-cookie']?.[0] ?? '';
    assert.match(setCookie, /^__Host-distrustream_token=/);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.equal(/Domain=/i.test(setCookie), false);

    db2.close();
    const deadHealth = await httpRequest({ port: port2, path: '/api/health' });
    assert.equal(deadHealth.status, 503);
    assert.deepEqual(JSON.parse(deadHealth.body), { ok: false });

    await app2.gracefulShutdown('test-teardown');
    await fs.rm(tmp2, { recursive: true, force: true });
  });
});
