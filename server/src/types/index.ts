export type VideoStatus = 'queued' | 'processing' | 'ready' | 'failed';

export type StreamStatus = 'offline' | 'live' | 'paused';

export interface VideoRendition {
  label: string;
  height: number;
  width: number;
  videoBitrate: string;
  audioBitrate: string;
}

export interface VideoRecord {
  id: string;
  title: string;
  originalFilename: string;
  rawFilePath: string | null;
  fileSizeBytes: number;
  duration: number;
  sourceWidth: number;
  sourceHeight: number;
  hasAudio: boolean;
  hlsPath: string | null;
  thumbnailPath: string | null;
  renditions: string[];
  status: VideoStatus;
  errorLog: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminVideoRecord {
  id: string;
  title: string;
  originalFilename: string;
  hasRawFile: boolean;
  fileSizeBytes: number;
  duration: number;
  sourceWidth: number;
  sourceHeight: number;
  hasAudio: boolean;
  hlsPath: string | null;
  thumbnailPath: string | null;
  hlsUrl: string | null;
  thumbnailUrl: string | null;
  renditions: string[];
  status: VideoStatus;
  errorLog: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  jti: string;
  username: string;
  credFingerprint: string;
  createdAt: string;
  expiresAt: number;
  revokedAt: number | null;
}

export interface StreamStateRecord {
  status: StreamStatus;
  activeVideoId: string | null;
  playbackPosition: number;
  lastStateChangeAt: number;
  loopVideo: boolean;
  streamTitle: string;
  streamDescription: string;
}

export interface PublicVideoInfo {
  id: string;
  title: string;
  duration: number;
  sourceWidth: number;
  sourceHeight: number;
  hlsUrl: string | null;
  thumbnailUrl: string | null;
  renditions: string[];
}

export interface StreamSyncPayload {
  status: StreamStatus;
  activeVideoId: string | null;
  playbackPosition: number;
  lastStateChangeAt: number;
  currentPosition: number;
  serverTime: number;
  loopVideo: boolean;
  streamTitle: string;
  streamDescription: string;
  viewerCount: number;
  video: PublicVideoInfo | null;
}

export interface TranscodeProgressPayload {
  videoId: string;
  stage: 'probing' | 'thumbnail' | 'transcoding' | 'finalizing';
  percent: number;
  speed: string | null;
  etaSeconds: number | null;
  renditions: string[];
}

export interface AdminUserPayload {
  username: string;
  role: 'admin';
}

export interface AdminTokenPayload extends AdminUserPayload {
  jti: string;
  exp: number;
}
