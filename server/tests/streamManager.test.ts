import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createDatabase, type VideoRepo } from '../src/db/database.js';
import { StreamManager } from '../src/services/streamManager.js';
import type { StreamSyncPayload } from '../src/types/index.js';

describe('StreamManager cache, offline privacy, and boot reconciliation', () => {
  const tempDirs: string[] = [];

  after(async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  async function setupDb() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-sm-'));
    tempDirs.push(dir);
    return createDatabase(path.join(dir, 'test.sqlite'));
  }

  it('caches active video, hides activeVideoId offline for public viewers, and invalidates cleanly', async () => {
    const db = await setupDb();
    let findByIdCalls = 0;
    const countingVideoRepo: VideoRepo = {
      ...db.videoRepo,
      findById(id) {
        findByIdCalls += 1;
        return db.videoRepo.findById(id);
      },
    };

    const videoId = '550e8400-e29b-41d4-a716-446655440010';
    db.videoRepo.create({
      id: videoId,
      title: 'Staged Video',
      originalFilename: 'staged.mp4',
      rawFilePath: '/tmp/staged.mp4',
      fileSizeBytes: 1024,
    });
    db.videoRepo.updateProbeMetadata(videoId, {
      duration: 60,
      sourceWidth: 1280,
      sourceHeight: 720,
      hasAudio: true,
    });
    db.videoRepo.markReady(videoId, {
      hlsPath: `${videoId}/master.m3u8`,
      thumbnailPath: `${videoId}/thumb.jpg`,
      renditions: ['720p', '480p', '360p'],
      rawFilePath: '/tmp/staged.mp4',
    });

    const events: Array<{ pub: StreamSyncPayload; adm: StreamSyncPayload }> = [];
    const sm = new StreamManager(db.streamRepo, countingVideoRepo);
    sm.init({
      onStateChange: (pub, adm) => events.push({ pub, adm }),
      onHeartbeat: () => {},
      onViewerCountChange: () => {},
    });

    sm.loadVideo(videoId, false);
    const afterLoadCalls = findByIdCalls;

    // Repeated sync payloads and getStatus() must hit zero additional DB queries
    const publicOffline = sm.getSyncPayload(false);
    const adminOffline = sm.getSyncPayload(true);
    assert.equal(sm.getStatus(), 'offline');
    assert.equal(findByIdCalls, afterLoadCalls);

    // Offline privacy contract (SEC-008)
    assert.equal(publicOffline.activeVideoId, null);
    assert.equal(publicOffline.video, null);
    assert.equal(adminOffline.activeVideoId, videoId);
    assert.equal(adminOffline.video?.title, 'Staged Video');

    // Broadcast payload matches single serverTime for viewer and admin
    assert.equal(events.length, 1);
    assert.equal(events[0].pub.serverTime, events[0].adm.serverTime);
    assert.equal(events[0].pub.activeVideoId, null);
    assert.equal(events[0].adm.activeVideoId, videoId);

    // Cache invalidation picks up renamed title
    db.videoRepo.updateTitle(videoId, 'Renamed Video');
    assert.equal(sm.getSyncPayload(true).video?.title, 'Staged Video');
    sm.invalidateVideoCache(videoId);
    assert.equal(sm.getSyncPayload(true).video?.title, 'Renamed Video');

    // Going live exposes video to public viewers
    sm.goLive();
    const publicLive = sm.getSyncPayload(false);
    assert.equal(publicLive.status, 'live');
    assert.equal(publicLive.activeVideoId, videoId);
    assert.equal(publicLive.video?.title, 'Renamed Video');

    assert.throws(() => sm.seek(-1));
    assert.throws(() => sm.seek(Number.NaN));

    sm.dispose();
    db.close();
  });

  it('resets invalid persisted live stream on boot without broadcasting (P18)', async () => {
    const db = await setupDb();
    const videoId = '550e8400-e29b-41d4-a716-446655440011';
    db.videoRepo.create({
      id: videoId,
      title: 'Zero Duration',
      originalFilename: 'zero.mp4',
      rawFilePath: '/tmp/zero.mp4',
      fileSizeBytes: 100,
    });
    db.videoRepo.markReady(videoId, {
      hlsPath: `${videoId}/master.m3u8`,
      thumbnailPath: null,
      renditions: ['360p'],
      rawFilePath: '/tmp/zero.mp4',
    });
    // Persist live state with duration=0 video
    db.streamRepo.save({
      status: 'live',
      activeVideoId: videoId,
      playbackPosition: 10,
      lastStateChangeAt: Date.now() - 5000,
      loopVideo: false,
      streamTitle: 'Test',
      streamDescription: 'Desc',
    });

    let stateChangeBroadcasts = 0;
    const sm = new StreamManager(db.streamRepo, db.videoRepo);
    sm.init({
      onStateChange: () => {
        stateChangeBroadcasts += 1;
      },
      onHeartbeat: () => {},
      onViewerCountChange: () => {},
    });

    assert.equal(sm.getStatus(), 'offline');
    assert.equal(stateChangeBroadcasts, 0);

    sm.dispose();
    db.close();
  });
});
