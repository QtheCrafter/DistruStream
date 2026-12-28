import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { AppError } from './errors.js';

export const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.mov', '.webm']);

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_REGEX.test(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertInsideDir(baseDir: string, targetPath: string): string {
  if (!baseDir || !targetPath || baseDir.includes('\0') || targetPath.includes('\0')) {
    throw new AppError('Invalid file path.', 400);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  if (!resolvedTarget.startsWith(baseWithSep)) {
    throw new AppError('Invalid file path.', 400);
  }
  return resolvedTarget;
}

export function sanitizeOriginalFilename(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, '/'));
  // Strip ASCII control chars and Unicode bidirectional override/isolate controls
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  const safe = cleaned || 'video';
  return safe.slice(0, 255);
}

export async function hasAllowedVideoMagicBytes(filePath: string, ext: string): Promise<boolean> {
  const normalizedExt = ext.toLowerCase();
  if (!ALLOWED_VIDEO_EXTENSIONS.has(normalizedExt)) {
    return false;
  }

  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead < 12) return false;

    if (normalizedExt === '.mp4' || normalizedExt === '.mov') {
      // ISO BMFF / QuickTime container: 'ftyp' box type at bytes 4..7
      return buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70;
    }

    if (normalizedExt === '.mkv' || normalizedExt === '.webm') {
      // EBML header ID: 1A 45 DF A3 at bytes 0..3
      return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
    }

    return false;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function expandIpv6(raw: string): string[] | null {
  const lower = raw.toLowerCase();
  const parts = lower.split('::');
  if (parts.length > 2) return null;

  const parseSide = (side: string): string[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const groups: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || net.isIPv4(token) === false) return null;
        const octets = token.split('.').map((o) => Number.parseInt(o, 10));
        groups.push(((octets[0] << 8) | octets[1]).toString(16).padStart(4, '0'));
        groups.push(((octets[2] << 8) | octets[3]).toString(16).padStart(4, '0'));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(token.padStart(4, '0'));
      }
    }
    return groups;
  };

  if (parts.length === 1) {
    const groups = parseSide(parts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(parts[0]);
  const right = parseSide(parts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<string>(missing).fill('0000'), ...right];
}

/**
 * Normalize client IPs for rate limiting and connection tracking:
 * - IPv4-mapped IPv6 (::ffff:a.b.c.d or hex form) -> dotted IPv4
 * - IPv6 -> canonical /64 prefix
 */
export function normalizeClientIp(rawIp: string | undefined): string {
  if (!rawIp) return 'unknown';
  let trimmed = rawIp.trim();
  if (!trimmed) return 'unknown';

  // Strip optional zone ID (e.g. %eth0)
  const zoneIdx = trimmed.indexOf('%');
  if (zoneIdx !== -1) {
    trimmed = trimmed.slice(0, zoneIdx);
  }

  // Strip brackets if present
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1);
  }

  if (net.isIPv4(trimmed)) {
    return trimmed;
  }

  if (net.isIPv6(trimmed)) {
    const groups = expandIpv6(trimmed);
    if (!groups) return trimmed.toLowerCase();

    const isIpv4Mapped =
      groups[0] === '0000' &&
      groups[1] === '0000' &&
      groups[2] === '0000' &&
      groups[3] === '0000' &&
      groups[4] === '0000' &&
      groups[5] === 'ffff';

    if (isIpv4Mapped) {
      const high = Number.parseInt(groups[6], 16);
      const low = Number.parseInt(groups[7], 16);
      return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
    }

    return `${groups[0]}:${groups[1]}:${groups[2]}:${groups[3]}::/64`;
  }

  return trimmed.toLowerCase();
}

export function parseOriginHeader(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname !== '' && parsed.pathname !== '/')
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function parseRefererOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}
