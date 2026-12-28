import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const distDir = process.env.TEST_DIST_DIR;
if (!distDir) {
  throw new Error('TEST_DIST_DIR is required. Run tests via "npm --prefix client test".');
}

const { api, apiRequest, setUnauthorizedHandler, uploadVideoFile } = await import(
  pathToFileURL(path.join(distDir, 'api.js')).href
);

describe('api client', () => {
  const originalFetch = globalThis.fetch;
  const originalXHR = globalThis.XMLHttpRequest;

  beforeEach(() => {
    setUnauthorizedHandler(null);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.XMLHttpRequest = originalXHR;
    setUnauthorizedHandler(null);
  });

  it('omits Content-Type and X-Requested-With on GET requests', async () => {
    let capturedUrl = '';
    let capturedInit = null;

    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          videos: [],
          activeProgress: null,
          deleteRawAfterTranscode: false,
          maxUploadSizeBytes: 1024,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await api.listVideos();
    assert.equal(capturedUrl, '/api/videos');
    assert.equal(capturedInit.credentials, 'include');
    const headers = new Headers(capturedInit.headers);
    assert.equal(headers.has('Content-Type'), false);
    assert.equal(headers.has('X-Requested-With'), false);
    assert.equal(res.maxUploadSizeBytes, 1024);
  });

  it('parses listVideos contract including hasRawFile and maxUploadSizeBytes', async () => {
    const sampleVideo = {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Sample',
      originalFilename: 'sample.mp4',
      hasRawFile: true,
      fileSizeBytes: 4096,
      duration: 120,
      sourceWidth: 1920,
      sourceHeight: 1080,
      hasAudio: true,
      hlsPath: '11111111-1111-4111-8111-111111111111/master.m3u8',
      hlsUrl: '/hls/11111111-1111-4111-8111-111111111111/master.m3u8',
      thumbnailPath: null,
      thumbnailUrl: null,
      renditions: ['1080p', '720p'],
      status: 'ready',
      errorLog: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          videos: [sampleVideo],
          activeProgress: null,
          deleteRawAfterTranscode: true,
          maxUploadSizeBytes: 5 * 1024 * 1024 * 1024,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const data = await api.listVideos();
    assert.equal(data.videos.length, 1);
    assert.equal(data.videos[0].hasRawFile, true);
    assert.equal('rawFilePath' in data.videos[0], false);
    assert.equal(data.maxUploadSizeBytes, 5 * 1024 * 1024 * 1024);
    assert.equal(data.deleteRawAfterTranscode, true);
  });

  it('sends X-Requested-With on POST, PATCH, and DELETE and Content-Type only when body is present', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), method: init.method, headers: new Headers(init.headers) });
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await api.pauseStream();
    await api.updateStreamSettings({ streamTitle: 'Hello' });
    await api.deleteVideo('abc');
    await api.loadVideo('abc', true);

    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(calls[0].headers.has('Content-Type'), false);

    assert.equal(calls[1].method, 'PATCH');
    assert.equal(calls[1].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(calls[1].headers.get('Content-Type'), 'application/json');

    assert.equal(calls[2].method, 'DELETE');
    assert.equal(calls[2].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(calls[2].headers.has('Content-Type'), false);

    assert.equal(calls[3].method, 'POST');
    assert.equal(calls[3].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(calls[3].headers.get('Content-Type'), 'application/json');
  });

  it('handles lowercase state-changing methods, merges headers (object, Headers, tuples), respects custom Content-Type, and skips Content-Type for FormData', async () => {
    // Confirm dead renameVideo helper is removed
    assert.equal('renameVideo' in api, false);

    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), method: init.method, headers: new Headers(init.headers) });
      return new Response(JSON.stringify({}), { status: 200 });
    };

    // Plain object headers + lowercase post + JSON body
    await apiRequest('/api/test-obj', {
      method: 'post',
      headers: { 'X-Custom': 'one' },
      body: JSON.stringify({ a: 1 }),
    });
    assert.equal(seen[0].headers.get('X-Custom'), 'one');
    assert.equal(seen[0].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(seen[0].headers.get('Content-Type'), 'application/json');

    // Headers instance + lowercase put + custom Content-Type preserved
    const h = new Headers({ 'Content-Type': 'text/plain', 'X-Trace': 'abc' });
    await apiRequest('/api/test-headers', {
      method: 'put',
      headers: h,
      body: 'hello',
    });
    assert.equal(seen[1].headers.get('X-Trace'), 'abc');
    assert.equal(seen[1].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(seen[1].headers.get('Content-Type'), 'text/plain');

    // Tuple headers + lowercase patch + FormData body (must NOT set Content-Type)
    const fd = new FormData();
    fd.append('k', 'v');
    await apiRequest('/api/test-tuple', {
      method: 'patch',
      headers: [['X-Tuple', 'yes']],
      body: fd,
    });
    assert.equal(seen[2].headers.get('X-Tuple'), 'yes');
    assert.equal(seen[2].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(seen[2].headers.has('Content-Type'), false);

    // Lowercase delete without body + empty X-Requested-With gets populated
    await apiRequest('/api/test-delete', {
      method: 'delete',
      headers: { 'X-Requested-With': '' },
    });
    assert.equal(seen[3].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(seen[3].headers.has('Content-Type'), false);

    // Whitespace-only X-Requested-With gets replaced
    await apiRequest('/api/test-ws', {
      method: 'POST',
      headers: { 'X-Requested-With': '   ' },
      body: JSON.stringify({ ok: true }),
    });
    assert.equal(seen[4].headers.get('X-Requested-With'), 'XMLHttpRequest');
    assert.equal(seen[4].headers.get('Content-Type'), 'application/json');

    // Empty string and non-string bodies must NOT auto-set Content-Type
    await apiRequest('/api/test-empty-str', { method: 'POST', body: '' });
    assert.equal(seen[5].headers.has('Content-Type'), false);

    await apiRequest('/api/test-urlsearchparams', {
      method: 'POST',
      body: new URLSearchParams({ a: '1' }),
    });
    assert.equal(seen[6].headers.has('Content-Type'), false);

    await apiRequest('/api/test-blob', {
      method: 'POST',
      body: new Blob(['a,b'], { type: 'text/csv' }),
    });
    assert.equal(seen[7].headers.has('Content-Type'), false);

    await apiRequest('/api/test-uint8', {
      method: 'POST',
      body: new Uint8Array([1, 2]),
    });
    assert.equal(seen[8].headers.has('Content-Type'), false);
  });

  it('triggers unauthorized handler on 401 for admin routes, not for login or me', async () => {
    let unauthorizedCount = 0;
    setUnauthorizedHandler(() => {
      unauthorizedCount += 1;
    });

    globalThis.fetch = async (url) => {
      return new Response(JSON.stringify({ error: `Unauthorized ${String(url)}` }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await assert.rejects(() => api.login('admin', 'bad'), /Unauthorized \/api\/auth\/login/);
    assert.equal(unauthorizedCount, 0);

    await assert.rejects(() => api.getMe(), /Unauthorized \/api\/auth\/me/);
    assert.equal(unauthorizedCount, 0);

    await assert.rejects(() => api.listVideos(), /Unauthorized \/api\/videos/);
    assert.equal(unauthorizedCount, 1);

    await assert.rejects(() => api.pauseStream(), /Unauthorized \/api\/stream\/pause/);
    assert.equal(unauthorizedCount, 2);

    // Trailing slash, query string, and uppercase variants are skipped
    for (const skippedUrl of [
      '/api/auth/login/',
      '/api/auth/login?next=/admin',
      '/api/auth/LOGIN',
      '/api/auth/me/',
      '/api/auth/me?check=1',
      '/api/auth/ME',
      'http://evil.com/api/auth/login',
      '//evil.com/api/auth/me',
      'http://evil.com/api/videos',
    ]) {
      await assert.rejects(() => apiRequest(skippedUrl), /Unauthorized/);
    }
    assert.equal(unauthorizedCount, 2);

    // Normalized non-auth path triggers handler
    await assert.rejects(() => apiRequest('/api/auth/login/../videos'), /Unauthorized/);
    assert.equal(unauthorizedCount, 3);

    // Non-JSON 401 HTML still triggers handler
    globalThis.fetch = async () =>
      new Response('<html>Unauthorized</html>', {
        status: 401,
        headers: { 'Content-Type': 'text/html' },
      });
    await assert.rejects(() => api.listVideos(), { message: 'Request failed (401)' });
    assert.equal(unauthorizedCount, 4);

    // 403 and 500 do NOT trigger unauthorized handler
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    await assert.rejects(() => api.listVideos(), { message: 'Forbidden' });
    assert.equal(unauthorizedCount, 4);

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: 'Server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    await assert.rejects(() => api.listVideos(), { message: 'Server error' });
    assert.equal(unauthorizedCount, 4);
  });

  it('handles non-JSON error responses (e.g. proxy 502 HTML) without crashing JSON.parse', async () => {
    globalThis.fetch = async () =>
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      });

    await assert.rejects(() => api.getStreamState(), {
      message: 'Request failed (502)',
    });
  });

  it('rejects non-JSON 200 OK HTML and resolves 204/205 empty bodies to undefined', async () => {
    globalThis.fetch = async () =>
      new Response('<html><body>SPA fallback</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });

    await assert.rejects(
      () => api.getStreamState(),
      /Invalid JSON response from server \(200\)/
    );

    globalThis.fetch = async () => new Response(null, { status: 204 });
    assert.equal(await apiRequest('/api/no-content', { method: 'DELETE' }), undefined);

    globalThis.fetch = async () => new Response(null, { status: 205 });
    assert.equal(await apiRequest('/api/reset-content', { method: 'POST' }), undefined);
  });

  it('uploadVideoFile sets X-Requested-With, credentials, sends FormData, reports progress, aborts, and triggers 401 handler', async () => {
    const instances = [];

    class MockXMLHttpRequest {
      constructor() {
        this.method = '';
        this.url = '';
        this.async = false;
        this.withCredentials = false;
        this.headers = new Map();
        this.status = 0;
        this.responseText = '';
        this.sentBody = null;
        this.aborted = false;
        this.upload = { onprogress: null };
        this.onload = null;
        this.onerror = null;
        this.onabort = null;
        instances.push(this);
      }

      open(method, url, async) {
        this.method = method;
        this.url = url;
        this.async = async;
      }

      setRequestHeader(name, value) {
        this.headers.set(name.toLowerCase(), value);
      }

      send(body) {
        this.sentBody = body;
      }

      abort() {
        this.aborted = true;
        this.onabort?.();
      }
    }

    globalThis.XMLHttpRequest = MockXMLHttpRequest;

    // 1. Success + progress + headers + FormData
    const progressEvents = [];
    const file = new File(['hello'], 'clip.mp4', { type: 'video/mp4' });
    const upload = uploadVideoFile(file, '  My Clip  ', (info) => progressEvents.push(info));

    const xhr1 = instances[0];
    assert.equal(xhr1.method, 'POST');
    assert.equal(xhr1.url, '/api/videos/upload');
    assert.equal(xhr1.async, true);
    assert.equal(xhr1.withCredentials, true);
    assert.equal(xhr1.headers.get('x-requested-with'), 'XMLHttpRequest');
    assert.ok(xhr1.sentBody instanceof FormData);
    assert.equal(xhr1.sentBody.get('title'), 'My Clip');
    assert.equal(xhr1.sentBody.get('video').name, 'clip.mp4');

    xhr1.upload.onprogress({ lengthComputable: false, loaded: 100, total: 1000 });
    xhr1.upload.onprogress({ lengthComputable: true, loaded: 0, total: 0 });
    xhr1.upload.onprogress({ lengthComputable: true, loaded: 250, total: 1000 });
    assert.deepEqual(progressEvents, [{ loaded: 250, total: 1000, percent: 25 }]);

    xhr1.status = 201;
    xhr1.responseText = JSON.stringify({ video: { id: 'vid-1', title: 'My Clip', hasRawFile: true } });
    xhr1.onload();
    const created = await upload.promise;
    assert.equal(created.id, 'vid-1');

    // 2. Abort
    const abortedUpload = uploadVideoFile(file, '', () => {});
    abortedUpload.abort();
    assert.equal(instances[1].aborted, true);
    await assert.rejects(() => abortedUpload.promise, /Upload cancelled\./);

    // 3. 401 triggers unauthorized handler (even on non-JSON body)
    let unauthorizedCalls = 0;
    setUnauthorizedHandler(() => {
      unauthorizedCalls += 1;
    });

    const unauthUpload = uploadVideoFile(file, '', () => {});
    const xhr3 = instances[2];
    xhr3.status = 401;
    xhr3.responseText = '<html>Unauthorized</html>';
    xhr3.onload();
    await assert.rejects(() => unauthUpload.promise, /Upload failed \(HTTP 401\)/);
    assert.equal(unauthorizedCalls, 1);

    // 4. 401 JSON fires unauthorized handler and preserves server error
    const unauthJsonUpload = uploadVideoFile(file, '', () => {});
    const xhr4 = instances[3];
    xhr4.status = 401;
    xhr4.responseText = JSON.stringify({ error: 'Session expired' });
    xhr4.onload();
    await assert.rejects(() => unauthJsonUpload.promise, { message: 'Session expired' });
    assert.equal(unauthorizedCalls, 2);

    // 5. Network error rejects without firing unauthorized handler
    const netErrUpload = uploadVideoFile(file, '', () => {});
    const xhr5 = instances[4];
    xhr5.onerror();
    await assert.rejects(
      () => netErrUpload.promise,
      /Network error during upload\./
    );
    assert.equal(unauthorizedCalls, 2);

    // 6. Blank title omits title field from FormData, and 400 error message is preserved
    const badFileUpload = uploadVideoFile(file, '   ', () => {});
    const xhr6 = instances[5];
    assert.equal(xhr6.sentBody.has('title'), false);
    xhr6.status = 400;
    xhr6.responseText = JSON.stringify({ error: 'Bad file' });
    xhr6.onload();
    await assert.rejects(() => badFileUpload.promise, { message: 'Bad file' });

    // 7. 200 response missing video rejects cleanly
    const missingVideoUpload = uploadVideoFile(file, '', () => {});
    const xhr7 = instances[6];
    xhr7.status = 200;
    xhr7.responseText = JSON.stringify({});
    xhr7.onload();
    await assert.rejects(() => missingVideoUpload.promise, /Upload failed \(HTTP 200\)/);
  });
});
