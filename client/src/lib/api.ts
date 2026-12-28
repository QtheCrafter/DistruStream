import type {
  AdminUser,
  AdminVideoRecord,
  ListVideosResponse,
  StreamSyncPayload,
} from '../types';

export type UnauthorizedHandler = () => void;

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

function shouldNotifyUnauthorized(url: string, status: number): boolean {
  if (status !== 401 || !unauthorizedHandler) return false;
  let pathname = url;
  try {
    const parsed = new URL(url, 'http://localhost');
    if (parsed.origin !== 'http://localhost') {
      return false;
    }
    pathname = parsed.pathname;
  } catch {
    pathname = url.split('?')[0] ?? url;
  }
  const normalized = pathname.replace(/\/+$/, '').toLowerCase();
  return normalized !== '/api/auth/login' && normalized !== '/api/auth/me';
}

export async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);

  if (typeof init?.body === 'string' && init.body.length > 0 && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  if (STATE_CHANGING_METHODS.has(method) && !headers.get('X-Requested-With')?.trim()) {
    headers.set('X-Requested-With', 'XMLHttpRequest');
  }

  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers,
  });

  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (shouldNotifyUnauthorized(url, res.status)) {
      unauthorizedHandler?.();
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }

  if (res.status === 204 || res.status === 205) {
    return undefined as T;
  }

  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`Invalid JSON response from server (${res.status})`);
  }
}

export const api = {
  // Auth
  getMe: () => apiRequest<{ authenticated: boolean; user: AdminUser }>('/api/auth/me'),
  login: (username: string, password: string) =>
    apiRequest<{ authenticated: boolean; user: AdminUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => apiRequest<{ authenticated: boolean }>('/api/auth/logout', { method: 'POST' }),

  // Stream
  getStreamState: () => apiRequest<StreamSyncPayload>('/api/stream'),
  loadVideo: (videoId: string, startLive = false) =>
    apiRequest<StreamSyncPayload>('/api/stream/load', {
      method: 'POST',
      body: JSON.stringify({ videoId, startLive }),
    }),
  goLive: (videoId?: string) =>
    apiRequest<StreamSyncPayload>('/api/stream/go-live', {
      method: 'POST',
      body: JSON.stringify({ videoId }),
    }),
  pauseStream: () => apiRequest<StreamSyncPayload>('/api/stream/pause', { method: 'POST' }),
  resumeStream: () => apiRequest<StreamSyncPayload>('/api/stream/resume', { method: 'POST' }),
  seekStream: (position: number) =>
    apiRequest<StreamSyncPayload>('/api/stream/seek', {
      method: 'POST',
      body: JSON.stringify({ position }),
    }),
  restartStream: () => apiRequest<StreamSyncPayload>('/api/stream/restart', { method: 'POST' }),
  endStream: () => apiRequest<StreamSyncPayload>('/api/stream/end', { method: 'POST' }),
  updateStreamSettings: (settings: {
    streamTitle?: string;
    streamDescription?: string;
    loopVideo?: boolean;
  }) =>
    apiRequest<StreamSyncPayload>('/api/stream/settings', {
      method: 'PATCH',
      body: JSON.stringify(settings),
    }),

  // Videos
  listVideos: () => apiRequest<ListVideosResponse>('/api/videos'),

  retryVideo: (id: string) =>
    apiRequest<{ video: AdminVideoRecord }>(`/api/videos/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    }),

  deleteVideo: (id: string) =>
    apiRequest<{ deleted: boolean; id: string }>(`/api/videos/${encodeURIComponent(id)}`, {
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
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress({
          loaded: event.loaded,
          total: event.total,
          percent: Math.round((event.loaded / event.total) * 1000) / 10,
        });
      }
    };

    xhr.onload = () => {
      if (shouldNotifyUnauthorized('/api/videos/upload', xhr.status)) {
        unauthorizedHandler?.();
      }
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
