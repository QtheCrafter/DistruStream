import type { StreamSyncPayload } from '../types';

export async function getStreamState(): Promise<StreamSyncPayload> {
  const res = await fetch('/api/stream', { credentials: 'include' });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Request failed (${res.status})`);
  }
  try {
    return (await res.json()) as StreamSyncPayload;
  } catch {
    throw new Error(`Invalid JSON response from server (${res.status})`);
  }
}
