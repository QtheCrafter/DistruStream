const REDACTED_KEYS = new Set([
  'password',
  'pass',
  'cookie',
  'cookies',
  'set-cookie',
  'token',
  'jwt',
  'authorization',
  'secret',
  'hash',
  'adminpassword',
  'adminpasswordhash',
  'jwtsecret',
  'credfingerprint',
  'cred_fingerprint',
]);

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[max-depth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const singleLine = value.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ');
    return singleLine.length > 256 ? `${singleLine.slice(0, 256)}...` : singleLine;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        continue;
      }
      out[k] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function formatSecurityEvent(
  event: string,
  details?: Record<string, unknown>
): string {
  const sanitized = details ? (sanitizeValue(details) as Record<string, unknown>) : {};
  return JSON.stringify({
    ...sanitized,
    ts: new Date().toISOString(),
    level: 'audit',
    event,
  });
}

export function logSecurityEvent(
  event: string,
  details?: Record<string, unknown>
): void {
  console.log(formatSecurityEvent(event, details));
}
