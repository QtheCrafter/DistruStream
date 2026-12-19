import Database from 'better-sqlite3';
import { env } from '../config/env.js';
import type {
  PublicVideoInfo,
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

const db = new Database(env.dbPath);
db.pragma('journal_mode = WAL');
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

  CREATE TABLE IF NOT EXISTS stream_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('offline', 'live', 'paused')),
    active_video_id TEXT,
    playback_position REAL NOT NULL DEFAULT 0,
    last_state_change_at INTEGER NOT NULL DEFAULT 0,
    loop_video INTEGER NOT NULL DEFAULT 0,
    stream_title TEXT NOT NULL DEFAULT 'Live Broadcast',
    stream_description TEXT NOT NULL DEFAULT 'Welcome to the live stream.',
    FOREIGN KEY (active_video_id) REFERENCES videos(id) ON DELETE SET NULL
  );

  INSERT OR IGNORE INTO stream_state (id, status, active_video_id, playback_position, last_state_change_at, loop_video, stream_title, stream_description)
  VALUES (1, 'offline', NULL, 0, 0, 0, 'Live Broadcast', 'Welcome to the live stream.');
`);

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

export const videoRepo = {
  create(input: {
    id: string;
    title: string;
    originalFilename: string;
    rawFilePath: string;
    fileSizeBytes: number;
  }): VideoRecord {
    const now = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO videos (id, title, original_filename, raw_file_path, file_size_bytes, status, created_at, updated_at)
      VALUES (@id, @title, @originalFilename, @rawFilePath, @fileSizeBytes, 'queued', @now, @now)
    `);
    stmt.run({ ...input, now });
    return this.findById(input.id)!;
  },

  findById(id: string): VideoRecord | null {
    const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id) as VideoRow | undefined;
    return row ? mapVideoRow(row) : null;
  },

  findAll(): VideoRecord[] {
    const rows = db
      .prepare('SELECT * FROM videos ORDER BY created_at DESC')
      .all() as VideoRow[];
    return rows.map(mapVideoRow);
  },

  findNextQueued(): VideoRecord | null {
    const row = db
      .prepare("SELECT * FROM videos WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
      .get() as VideoRow | undefined;
    return row ? mapVideoRow(row) : null;
  },

  findProcessing(): VideoRecord[] {
    const rows = db
      .prepare("SELECT * FROM videos WHERE status = 'processing' ORDER BY created_at ASC")
      .all() as VideoRow[];
    return rows.map(mapVideoRow);
  },

  updateStatus(id: string, status: VideoStatus, errorLog: string | null = null): VideoRecord | null {
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE videos
      SET status = ?, error_log = ?, updated_at = ?
      WHERE id = ?
    `).run(status, errorLog, now, id);
    return this.findById(id);
  },

  updateProbeMetadata(
    id: string,
    meta: { duration: number; sourceWidth: number; sourceHeight: number; hasAudio: boolean }
  ): VideoRecord | null {
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE videos
      SET duration = ?, source_width = ?, source_height = ?, has_audio = ?, updated_at = ?
      WHERE id = ?
    `).run(
      meta.duration,
      meta.sourceWidth,
      meta.sourceHeight,
      meta.hasAudio ? 1 : 0,
      now,
      id
    );
    return this.findById(id);
  },

  markReady(
    id: string,
    data: {
      hlsPath: string;
      thumbnailPath: string | null;
      renditions: string[];
      rawFilePath: string | null;
    }
  ): VideoRecord | null {
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE videos
      SET status = 'ready',
          hls_path = ?,
          thumbnail_path = ?,
          renditions_json = ?,
          raw_file_path = ?,
          error_log = NULL,
          updated_at = ?
      WHERE id = ?
    `).run(
      data.hlsPath,
      data.thumbnailPath,
      JSON.stringify(data.renditions),
      data.rawFilePath,
      now,
      id
    );
    return this.findById(id);
  },

  updateTitle(id: string, title: string): VideoRecord | null {
    const now = new Date().toISOString();
    db.prepare('UPDATE videos SET title = ?, updated_at = ? WHERE id = ?').run(title, now, id);
    return this.findById(id);
  },

  delete(id: string): boolean {
    const result = db.prepare('DELETE FROM videos WHERE id = ?').run(id);
    return result.changes > 0;
  },
};

export const streamRepo = {
  get(): StreamStateRecord {
    const row = db.prepare('SELECT * FROM stream_state WHERE id = 1').get() as StreamStateRow;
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

  save(state: StreamStateRecord): StreamStateRecord {
    db.prepare(`
      UPDATE stream_state
      SET status = @status,
          active_video_id = @activeVideoId,
          playback_position = @playbackPosition,
          last_state_change_at = @lastStateChangeAt,
          loop_video = @loopVideo,
          stream_title = @streamTitle,
          stream_description = @streamDescription
      WHERE id = 1
    `).run({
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

export function closeDatabase(): void {
  db.close();
}
