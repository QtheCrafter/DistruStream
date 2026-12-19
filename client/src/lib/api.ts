import type {
  AdminUser,
  AdminVideoRecord,
  StreamSyncPayload,
  TranscodeProgressPayload,
} from '../types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  // Auth
  getMe: () => request<{ authenticated: boolean; user: AdminUser }>('/api/auth/me'),
  login: (username: string, password: string) =>
    request<{ authenticated: boolean; user: AdminUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<{ authenticated: boolean }>('/api/auth/logout', { method: 'POST' }),

  // Stream
  getStreamState: () => request<StreamSyncPayload>('/api/stream'),
  loadVideo: (videoId: string, startLive = false) =>
    request<StreamSyncPayload>('/api/stream/load', {
      method: 'POST',
      body: JSON.stringify({ videoId, startLive }),
    }),
  goLive: (videoId?: string) =>
    request<StreamSyncPayload>('/api/stream/go-live', {
      method: 'POST',
      body: JSON.stringify({ videoId }),
    }),
  pauseStream: () => request<StreamSyncPayload>('/api/stream/pause', { method: 'POST' }),
  resumeStream: () => request<StreamSyncPayload>('/api/stream/resume', { method: 'POST' }),
  seekStream: (position: number) =>
    request<StreamSyncPayload>('/api/stream/seek', {
      method: 'POST',
      body: JSON.stringify({ position }),
    }),
  restartStream: () => request<StreamSyncPayload>('/api/stream/restart', { method: 'POST' }),
  endStream: () => request<StreamSyncPayload>('/api/stream/end', { method: 'POST' }),
  updateStreamSettings: (settings: {
    streamTitle?: string;
    streamDescription?: string;
    loopVideo?: boolean;
  }) =>
    request<StreamSyncPayload>('/api/stream/settings', {
      method: 'PATCH',
      body: JSON.stringify(settings),
    }),

  // Videos
  listVideos: () =>
    request<{
      videos: AdminVideoRecord[];
      activeProgress: TranscodeProgressPayload | null;
      deleteRawAfterTranscode: boolean;
    }>('/api/videos'),

  retryVideo: (id: string) =>
    request<{ video: AdminVideoRecord }>(`/api/videos/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    }),

  renameVideo: (id: string, title: string) =>
    request<{ video: AdminVideoRecord }>(`/api/videos/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),

  deleteVideo: (id: string) =>
    request<{ deleted: boolean; id: string }>(`/api/videos/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
};

export interface UploadProgressInfo {
  loaded: number;
  total: number;
  percent: number;
}

export function uploadVideoFile(
  file: File,
  title: string,
  onProgress: (info: UploadProgressInfo) => void
): { promise: Promise<AdminVideoRecord>; abort: () => void } {
  const xhr = new XMLHttpRequest();

  const promise = new Promise<AdminVideoRecord>((resolve, reject) => {
    const formData = new FormData();
    formData.append('video', file);
    if (title.trim()) {
      formData.append('title', title.trim());
    }

    xhr.open('POST', '/api/videos/upload', true);
    xhr.withCredentials = true;

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress({
          loaded: event.loaded,
          total: event.total,
          percent: Math.round((event.loaded / event.total) * 1000) / 10,
        });
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}') as {
          video?: AdminVideoRecord;
          error?: string;
        };
        if (xhr.status >= 200 && xhr.status < 300 && parsed.video) {
          resolve(parsed.video);
        } else {
          reject(new Error(parsed.error || `Upload failed (HTTP ${xhr.status})`));
        }
      } catch {
        reject(new Error(`Upload failed (HTTP ${xhr.status})`));
      }
    };

    xhr.onerror = () => {
      reject(new Error('Network error during upload. Check your connection and try again.'));
    };

    xhr.onabort = () => {
      reject(new Error('Upload cancelled.'));
    };

    xhr.send(formData);
  });

  return {
    promise,
    abort: () => xhr.abort(),
  };
}
