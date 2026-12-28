import type { ChildProcess } from 'node:child_process';

/**
 * Terminate a child process with SIGTERM, escalating to SIGKILL after graceMs,
 * and resolve once the process closes (or exits after SIGKILL fallback).
 */
export function killProcessWithEscalation(
  proc: ChildProcess | null,
  graceMs = 5000
): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    let escalateTimer: NodeJS.Timeout | null = null;
    let postKillTimer: NodeJS.Timeout | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (escalateTimer) clearTimeout(escalateTimer);
      if (postKillTimer) clearTimeout(postKillTimer);
      proc.removeListener('close', finish);
      proc.removeListener('error', finish);
      resolve();
    };

    proc.once('close', finish);
    proc.once('error', finish);

    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
      return;
    }

    escalateTimer = setTimeout(() => {
      if (settled) return;
      try {
        proc.kill('SIGKILL');
      } catch {
        finish();
        return;
      }
      postKillTimer = setTimeout(finish, 2000);
      postKillTimer.unref();
    }, graceMs);
    escalateTimer.unref();
  });
}

export function appendRollingTail(current: string, chunk: string, maxChars: number): string {
  const combined = current + chunk;
  if (combined.length <= maxChars) return combined;
  return combined.slice(-maxChars);
}
