import Database from 'better-sqlite3';
import type {
  AdminVideoRecord,
  PublicVideoInfo,
  SessionRecord,
  StreamStateRecord,
  StreamStatus,
  VideoRecord,
  VideoStatus,
} from '../types/index.js';

interface VideoRow {
  id: string;
  title: string;
  original_filename: string;
  raw_file_path: string | null;
  file_size_bytes: number;
  duration: number;
  source_width: number;
  source_height: number;
  has_audio: number;
  hls_path: string | null;
  thumbnail_path: string | null;
  renditions_json: string;
  status: VideoStatus;
  error_log: string | null;
  created_at: string;
  updated_at: string;
}

interface StreamStateRow {
  id: number;
  status: StreamStatus;
  active_video_id: string | null;
  playback_position: number;
  last_state_change_at: number;
  loop_video: number;
  stream_title: string;
  stream_description: string;
}

interface SessionRow {
  jti: string;
  username: string;
  cred_fingerprint: string;
  created_at: string;
  expires_at: number;
  revoked_at: number | null;
}

function mapVideoRow(row: VideoRow): VideoRecord {
  let renditions: string[] = [];
  try {
    const parsed = JSON.parse(row.renditions_json);
    if (Array.isArray(parsed)) {
      renditions = parsed.filter((r): r is string => typeof r === 'string');
    }
  } catch {
    renditions = [];
  }

  return {
    id: row.id,
    title: row.title,
    originalFilename: row.original_filename,
    rawFilePath: row.raw_file_path,
    fileSizeBytes: row.file_size_bytes,
    duration: row.duration,
    sourceWidth: row.source_width,
    sourceHeight: row.source_height,
    hasAudio: row.has_audio === 1,
    hlsPath: row.hls_path,
    thumbnailPath: row.thumbnail_path,
    renditions,
    status: row.status,
    errorLog: row.error_log,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    jti: row.jti,
    username: row.username,
    credFingerprint: row.cred_fingerprint,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

export function toPublicVideoInfo(video: VideoRecord | null): PublicVideoInfo | null {
  if (!video) return null;
  return {
    id: video.id,
    title: video.title,
    duration: video.duration,
    sourceWidth: video.sourceWidth,
    sourceHeight: video.sourceHeight,
    hlsUrl: video.hlsPath ? `/hls/${video.hlsPath}` : null,
    thumbnailUrl: video.thumbnailPath ? `/hls/${video.thumbnailPath}` : null,
    renditions: video.renditions,
  };
}

export function serializeVideoForAdmin(video: VideoRecord): AdminVideoRecord {
  const { rawFilePath, ...rest } = video;
  return {
    ...rest,
    hasRawFile: Boolean(rawFilePath),
    hlsUrl: video.hlsPath ? `/hls/${video.hlsPath}` : null,
    thumbnailUrl: video.thumbnailPath ? `/hls/${video.thumbnailPath}` : null,
  };
}

export interface VideoRepo {
  create(input: {
    id: string;
    title: string;
    originalFilename: string;
    rawFilePath: string;
    fileSizeBytes: number;
  }): VideoRecord;
  findById(id: string): VideoRecord | null;
  findAll(): VideoRecord[];
  findNextQueued(): VideoRecord | null;
  findProcessing(): VideoRecord[];
  updateStatus(id: string, status: VideoStatus, errorLog?: string | null): VideoRecord | null;
  retryFailed(id: string): boolean;
  updateProbeMetadata(
    id: string,
    meta: { duration: number; sourceWidth: number; sourceHeight: number; hasAudio: boolean }
  ): VideoRecord | null;
  markReady(
    id: string,
    data: {
      hlsPath: string;
      thumbnailPath: string | null;
      renditions: string[];
      rawFilePath: string | null;
    }
  ): VideoRecord | null;
  updateTitle(id: string, title: string): VideoRecord | null;
  delete(id: string): boolean;
}

export interface StreamRepo {
  get(): StreamStateRecord;
  save(state: StreamStateRecord): StreamStateRecord;
}

export interface SessionRepo {
  create(input: {
    jti: string;
    username: string;
    credFingerprint: string;
    expiresAt: number;
  }): void;
  findActive(jti: string, credFingerprint: string, nowMs?: number): SessionRecord | null;
  revoke(jti: string, nowMs?: number): boolean;
  pruneExpired(nowMs?: number): number;
}

export interface DatabaseInstance {
  db: Database.Database;
  videoRepo: VideoRepo;
  streamRepo: StreamRepo;
  sessionRepo: SessionRepo;
  ping(): boolean;
  close(): void;
}

const SESSION_PRUNE_INTERVAL_MS = 15 * 60 * 1000;

export function createDatabase(dbPath: string): DatabaseInstance {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS videos (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      raw_file_path TEXT,
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      duration REAL NOT NULL DEFAULT 0,
      source_width INTEGER NOT NULL DEFAULT 0,
      source_height INTEGER NOT NULL DEFAULT 0,
      has_audio INTEGER NOT NULL DEFAULT 1,
      hls_path TEXT,
      thumbnail_path TEXT,
      renditions_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'ready', 'failed')),
      error_log TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_videos_status_created ON videos (status, created_at);
    CREATE INDEX IF NOT EXISTS idx_videos_created ON videos (created_at DESC);

    CREATE TABLE IF NOT EXISTS stream_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('offline', 'live', 'paused')),
      active_video_id TEXT,
      playback_position REAL NOT NULL DEFAULT 0,
      last_state_change_at INTEGER NOT NULL DEFAULT 0,
      loop_video INTEGER NOT NULL DEFAULT 0,
      stream_title TEXT NOT NULL DEFAULT 'Live Broadcast',
      stream_description TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (active_video_id) REFERENCES videos(id) ON DELETE SET NULL
    );

    INSERT OR IGNORE INTO stream_state (id, status, active_video_id, playback_position, last_state_change_at, loop_video, stream_title, stream_description)
    VALUES (1, 'offline', NULL, 0, 0, 0, 'Live Broadcast', '');

    CREATE TABLE IF NOT EXISTS sessions (
      jti TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      cred_fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
  `);

  // Pre-compile all prepared statements once at DB initialization
  const stmts = {
    ping: db.prepare('SELECT 1 AS ok'),
    insertVideo: db.prepare(`
      INSERT INTO videos (id, title, original_filename, raw_file_path, file_size_bytes, status, created_at, updated_at)
      VALUES (@id, @title, @originalFilename, @rawFilePath, @fileSizeBytes, 'queued', @now, @now)
    `),
    findVideoById: db.prepare('SELECT * FROM videos WHERE id = ?'),
    findAllVideos: db.prepare('SELECT * FROM videos ORDER BY created_at DESC'),
    findNextQueued: db.prepare(
      "SELECT * FROM videos WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1"
    ),
    findProcessing: db.prepare(
      "SELECT * FROM videos WHERE status = 'processing' ORDER BY created_at ASC"
    ),
    updateVideoStatus: db.prepare(`
      UPDATE videos
      SET status = ?, error_log = ?, updated_at = ?
      WHERE id = ?
    `),
    retryFailedVideo: db.prepare(`
      UPDATE videos
      SET status = 'queued', error_log = NULL, updated_at = ?
      WHERE id = ? AND status = 'failed'
    `),
    updateProbeMetadata: db.prepare(`
      UPDATE videos
      SET duration = ?, source_width = ?, source_height = ?, has_audio = ?, updated_at = ?
      WHERE id = ?
    `),
    markVideoReady: db.prepare(`
      UPDATE videos
      SET status = 'ready',
          hls_path = ?,
          thumbnail_path = ?,
          renditions_json = ?,
          raw_file_path = ?,
          error_log = NULL,
          updated_at = ?
      WHERE id = ?
    `),
    updateVideoTitle: db.prepare('UPDATE videos SET title = ?, updated_at = ? WHERE id = ?'),
    deleteVideo: db.prepare('DELETE FROM videos WHERE id = ?'),
    getStreamState: db.prepare('SELECT * FROM stream_state WHERE id = 1'),
    saveStreamState: db.prepare(`
      UPDATE stream_state
      SET status = @status,
          active_video_id = @activeVideoId,
          playback_position = @playbackPosition,
          last_state_change_at = @lastStateChangeAt,
          loop_video = @loopVideo,
          stream_title = @streamTitle,
          stream_description = @streamDescription
      WHERE id = 1
    `),
    insertSession: db.prepare(`
      INSERT INTO sessions (jti, username, cred_fingerprint, created_at, expires_at, revoked_at)
      VALUES (@jti, @username, @credFingerprint, @createdAt, @expiresAt, NULL)
    `),
    findActiveSession: db.prepare(`
      SELECT * FROM sessions
      WHERE jti = ? AND cred_fingerprint = ? AND revoked_at IS NULL AND expires_at > ?
    `),
    revokeSession: db.prepare(`
      UPDATE sessions SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL
    `),
    pruneExpiredSessions: db.prepare(`
      DELETE FROM sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL
    `),
  };

  const videoRepo: VideoRepo = {
    create(input) {
      const now = new Date().toISOString();
      stmts.insertVideo.run({ ...input, now });
      return this.findById(input.id)!;
    },

    findById(id) {
      const row = stmts.findVideoById.get(id) as VideoRow | undefined;
      return row ? mapVideoRow(row) : null;
    },

    findAll() {
      const rows = stmts.findAllVideos.all() as VideoRow[];
      return rows.map(mapVideoRow);
    },

    findNextQueued() {
      const row = stmts.findNextQueued.get() as VideoRow | undefined;
      return row ? mapVideoRow(row) : null;
    },

    findProcessing() {
      const rows = stmts.findProcessing.all() as VideoRow[];
      return rows.map(mapVideoRow);
    },

    updateStatus(id, status, errorLog = null) {
      const now = new Date().toISOString();
      stmts.updateVideoStatus.run(status, errorLog, now, id);
      return this.findById(id);
    },

    retryFailed(id) {
      const now = new Date().toISOString();
      const result = stmts.retryFailedVideo.run(now, id);
      return result.changes === 1;
    },

    updateProbeMetadata(id, meta) {
      const now = new Date().toISOString();
      stmts.updateProbeMetadata.run(
        meta.duration,
        meta.sourceWidth,
        meta.sourceHeight,
        meta.hasAudio ? 1 : 0,
        now,
        id
      );
      return this.findById(id);
    },

    markReady(id, data) {
      const now = new Date().toISOString();
      stmts.markVideoReady.run(
        data.hlsPath,
        data.thumbnailPath,
        JSON.stringify(data.renditions),
        data.rawFilePath,
        now,
        id
      );
      return this.findById(id);
    },

    updateTitle(id, title) {
      const now = new Date().toISOString();
      stmts.updateVideoTitle.run(title, now, id);
      return this.findById(id);
    },

    delete(id) {
      const result = stmts.deleteVideo.run(id);
      return result.changes > 0;
    },
  };

  const streamRepo: StreamRepo = {
    get() {
      const row = stmts.getStreamState.get() as StreamStateRow;
      return {
        status: row.status,
        activeVideoId: row.active_video_id,
        playbackPosition: row.playback_position,
        lastStateChangeAt: row.last_state_change_at,
        loopVideo: row.loop_video === 1,
        streamTitle: row.stream_title,
        streamDescription: row.stream_description,
      };
    },

    save(state) {
      stmts.saveStreamState.run({
        status: state.status,
        activeVideoId: state.activeVideoId,
        playbackPosition: state.playbackPosition,
        lastStateChangeAt: state.lastStateChangeAt,
        loopVideo: state.loopVideo ? 1 : 0,
        streamTitle: state.streamTitle,
        streamDescription: state.streamDescription,
      });
      return this.get();
    },
  };

  const sessionRepo: SessionRepo = {
    create(input) {
      stmts.insertSession.run({
        jti: input.jti,
        username: input.username,
        credFingerprint: input.credFingerprint,
        createdAt: new Date().toISOString(),
        expiresAt: input.expiresAt,
      });
    },

    findActive(jti, credFingerprint, nowMs = Date.now()) {
      const row = stmts.findActiveSession.get(jti, credFingerprint, nowMs) as SessionRow | undefined;
      return row ? mapSessionRow(row) : null;
    },

    revoke(jti, nowMs = Date.now()) {
      const result = stmts.revokeSession.run(nowMs, jti);
      return result.changes > 0;
    },

    pruneExpired(nowMs = Date.now()) {
      const result = stmts.pruneExpiredSessions.run(nowMs);
      return result.changes;
    },
  };

  // Prune expired/revoked sessions on startup and periodically without holding event loop open
  sessionRepo.pruneExpired(Date.now());
  const pruneTimer = setInterval(() => {
    try {
      sessionRepo.pruneExpired(Date.now());
    } catch {
      // Ignore if DB closed during shutdown race
    }
  }, SESSION_PRUNE_INTERVAL_MS);
  pruneTimer.unref();

  let closed = false;

  return {
    db,
    videoRepo,
    streamRepo,
    sessionRepo,
    ping() {
      if (closed) return false;
      try {
        const row = stmts.ping.get() as { ok?: number } | undefined;
        return row?.ok === 1;
      } catch {
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(pruneTimer);
      db.close();
    },
  };
}
