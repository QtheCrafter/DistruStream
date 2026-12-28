export type VideoStatus = 'queued' | 'processing' | 'ready' | 'failed';
export type StreamStatus = 'offline' | 'live' | 'paused';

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
  hlsUrl: string | null;
  thumbnailPath: string | null;
  thumbnailUrl: string | null;
  renditions: string[];
  status: VideoStatus;
  errorLog: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListVideosResponse {
  videos: AdminVideoRecord[];
  activeProgress: TranscodeProgressPayload | null;
  deleteRawAfterTranscode: boolean;
  maxUploadSizeBytes?: number;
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

export interface AdminUser {
  username: string;
  role: 'admin';
}
