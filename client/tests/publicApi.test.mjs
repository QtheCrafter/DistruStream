import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const distDir = process.env.TEST_DIST_DIR;
if (!distDir) {
  throw new Error('TEST_DIST_DIR is required. Run tests via "npm --prefix client test".');
}

const { getStreamState } = await import(pathToFileURL(path.join(distDir, 'publicApi.js')).href);

describe('publicApi getStreamState', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('fetches /api/stream with credentials include and returns JSON payload', async () => {
    let capturedUrl = '';
    let capturedInit = null;
    const payload = {
      status: 'offline',
      activeVideoId: null,
      video: null,
      currentPosition: 0,
      streamTitle: 'Live Broadcast',
      streamDescription: '',
      loopVideo: false,
      viewerCount: 0,
      serverTime: 1000,
    };

    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await getStreamState();
    assert.equal(capturedUrl, '/api/stream');
    assert.equal(capturedInit.credentials, 'include');
    assert.deepEqual(result, payload);
  });

  it('throws server error message on non-OK JSON and fallback message on non-OK HTML', async () => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: 'Stream unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    await assert.rejects(() => getStreamState(), { message: 'Stream unavailable' });

    globalThis.fetch = async () =>
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      });
    await assert.rejects(() => getStreamState(), { message: 'Request failed (502)' });
  });

  it('throws on non-JSON 200 OK HTML responses', async () => {
    globalThis.fetch = async () =>
      new Response('<html><body>Index</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    await assert.rejects(() => getStreamState(), /Invalid JSON response from server \(200\)/);
  });
});
