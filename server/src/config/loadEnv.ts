import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseOriginHeader } from '../utils/validation.js';

export interface AppConfig {
  nodeEnv: string;
  isProd: boolean;
  port: number;
  host: string;
  corsOrigin: string;
  corsOrigins: string[];
  jwtSecret: string;
  jwtExpiresIn: string;
  jwtExpiresInMs: number;
  cookieName: string;
  cookieSecure: boolean;
  adminUsername: string;
  adminPasswordHash: string;
  adminPassword: string;
  credFingerprint: string;
  ffmpegPath: string;
  ffprobePath: string;
  ffmpegThreads: number;
  deleteRawAfterTranscode: boolean;
  maxUploadSizeBytes: number;
  maxVideoDurationSeconds: number;
  maxTranscodeTimeoutMs: number;
  dataDir: string;
  dbPath: string;
  uploadsDir: string;
  hlsDir: string;
  clientDistDir: string;
}

const BCRYPT_HASH_REGEX = /^\$2[aby]\$(1[0-9]|2[0-9]|3[01])\$[./A-Za-z0-9]{53}$/;
const STRICT_UINT_REGEX = /^\d+$/;
const DURATION_REGEX = /^(\d+)(ms|s|m|h|d|w)?$/i;

const EXACT_JWT_PLACEHOLDERS = new Set([
  'secret',
  'jwt-secret',
  'jwt_secret',
  'default',
  'default-secret',
  'example',
  'password',
]);

const SUBSTRING_JWT_PLACEHOLDERS = [
  'change-me',
  'changeme',
  'change-this',
  'your-secret',
  'your_secret',
  'dev-insecure',
  'placeholder',
  'replace-me',
  'replace-with',
  'generate-with',
];

const EXACT_PASSWORD_PLACEHOLDERS = new Set([
  'password',
  'password123',
  'password1234',
  'admin',
  'admin123',
  'admin1234567',
  'changeme',
  'letmein',
  'qwerty123456',
  '123456789012',
]);

const PREFIX_PASSWORD_PLACEHOLDERS = [
  'change-this',
  'change-me',
  'your-password',
  'placeholder',
];

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

export function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === '') return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(
    `Invalid boolean configuration value: "${value}". Expected true/false, yes/no, on/off, or 1/0.`
  );
}

export function parseIntSafe(
  value: string | undefined,
  defaultValue: number,
  min = 0,
  max?: number
): number {
  if (value === undefined || value === '') return defaultValue;
  if (!STRICT_UINT_REGEX.test(value)) {
    throw new Error(`Invalid integer configuration value: "${value}". Expected digits only.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    const bounds = max !== undefined ? `[${min}, ${max}]` : `>= ${min}`;
    throw new Error(`Integer configuration value ${parsed} out of bounds (${bounds}).`);
  }
  return parsed;
}

export function parseDurationToMs(raw: string): number {
  const trimmed = raw.trim();
  const match = DURATION_REGEX.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid JWT_EXPIRES_IN duration "${raw}". Use formats like "15m", "24h", "7d", "3600s", or integer seconds.`
    );
  }
  const amount = Number(match[1]);
  // Bare integer string is interpreted as seconds to stay intuitive and avoid ms confusion
  const unit = (match[2] ?? 's').toLowerCase();
  const ms = amount * UNIT_MS[unit];
  const minMs = 1000;
  const maxMs = 365 * 24 * 60 * 60 * 1000;
  if (!Number.isSafeInteger(ms) || ms < minMs || ms > maxMs) {
    throw new Error(
      `JWT_EXPIRES_IN duration "${raw}" must be between 1s and 365d.`
    );
  }
  return ms;
}

export function isValidBcryptHash(hash: string): boolean {
  return BCRYPT_HASH_REGEX.test(hash);
}

function isPlaceholderJwtSecret(secret: string): boolean {
  const lower = secret.toLowerCase();
  if (EXACT_JWT_PLACEHOLDERS.has(lower)) return true;
  return SUBSTRING_JWT_PLACEHOLDERS.some((pattern) => lower.includes(pattern));
}

function isPlaceholderPassword(password: string): boolean {
  const lower = password.toLowerCase();
  if (EXACT_PASSWORD_PLACEHOLDERS.has(lower)) return true;
  return PREFIX_PASSWORD_PLACEHOLDERS.some((prefix) => lower.startsWith(prefix));
}

export function parseCorsOrigins(raw: string): string[] {
  if (!raw.trim()) return [];
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const origins: string[] = [];
  for (const entry of entries) {
    const parsed = parseOriginHeader(entry);
    if (!parsed) {
      throw new Error(`Invalid CORS_ORIGIN entry: "${entry}". Expected http(s) origin URL.`);
    }
    if (!origins.includes(parsed)) {
      origins.push(parsed);
    }
  }
  return origins;
}

export function loadEnv(
  rawEnv: NodeJS.ProcessEnv,
  options: {
    projectRoot?: string;
    ensureDirs?: boolean;
    warn?: (message: string) => void;
  } = {}
): AppConfig {
  const projectRoot = options.projectRoot ?? process.cwd();
  const ensureDirs = options.ensureDirs ?? false;
  const warn = options.warn ?? ((msg: string) => console.warn(msg));

  const nodeEnv = rawEnv.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  const dataDir = path.resolve(rawEnv.DATA_DIR || path.join(projectRoot, 'data'));
  const dbDir = path.resolve(rawEnv.DB_DIR || path.join(dataDir, 'db'));
  const uploadsDir = path.resolve(rawEnv.UPLOADS_DIR || path.join(dataDir, 'uploads'));
  const hlsDir = path.resolve(rawEnv.HLS_DIR || path.join(dataDir, 'hls'));
  const clientDistDir = path.resolve(
    rawEnv.CLIENT_DIST_DIR || path.join(projectRoot, 'client', 'dist')
  );

  if (ensureDirs) {
    for (const dir of [dataDir, dbDir, uploadsDir, hlsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  let jwtSecret = rawEnv.JWT_SECRET?.trim() ?? '';
  if (isProd) {
    if (!jwtSecret) {
      throw new Error('JWT_SECRET must be set in production.');
    }
    if (jwtSecret.length < 32) {
      throw new Error('JWT_SECRET must be at least 32 characters long in production.');
    }
    if (isPlaceholderJwtSecret(jwtSecret)) {
      throw new Error('JWT_SECRET must not use a placeholder or example value in production.');
    }
  } else if (!jwtSecret) {
    jwtSecret = crypto.randomBytes(32).toString('hex');
    warn(
      '[Config] JWT_SECRET is not set; generated an ephemeral secret for this process. Admin sessions will reset on restart.'
    );
  }

  const jwtExpiresIn = (rawEnv.JWT_EXPIRES_IN || '7d').trim();
  const jwtExpiresInMs = parseDurationToMs(jwtExpiresIn);

  const adminUsername = (rawEnv.ADMIN_USERNAME || 'admin').trim();
  if (!adminUsername || adminUsername.length > 128) {
    throw new Error('ADMIN_USERNAME must be between 1 and 128 characters.');
  }

  const adminPasswordHash = rawEnv.ADMIN_PASSWORD_HASH || '';
  const adminPassword = rawEnv.ADMIN_PASSWORD || '';

  if (adminPasswordHash) {
    if (!isValidBcryptHash(adminPasswordHash)) {
      throw new Error(
        'ADMIN_PASSWORD_HASH must be a valid bcrypt hash ($2a$/$2b$/$2y$) with cost factor >= 10.'
      );
    }
  } else if (!adminPassword) {
    throw new Error(
      'Either ADMIN_PASSWORD_HASH (bcrypt, recommended) or ADMIN_PASSWORD must be configured.'
    );
  } else if (isProd) {
    if (isPlaceholderPassword(adminPassword)) {
      throw new Error('ADMIN_PASSWORD must not use a placeholder or common default in production.');
    }
    if (adminPassword.length < 12) {
      throw new Error('ADMIN_PASSWORD must be at least 12 characters long in production.');
    }
    warn(
      '[Config] WARNING: Plaintext ADMIN_PASSWORD is used in production. Prefer ADMIN_PASSWORD_HASH (bcrypt cost >= 12) instead.'
    );
  }

  const credFingerprint = crypto
    .createHash('sha256')
    .update(`${adminUsername}:${adminPasswordHash || adminPassword}`)
    .digest('hex');

  const cookieSecure = parseBool(rawEnv.COOKIE_SECURE, isProd);
  const cookieName = cookieSecure ? '__Host-distrustream_token' : 'distrustream_token';
  const corsOrigin = (rawEnv.CORS_ORIGIN || '').trim();
  const corsOrigins = parseCorsOrigins(corsOrigin);

  return {
    nodeEnv,
    isProd,
    port: parseIntSafe(rawEnv.PORT, 3000, 1, 65535),
    host: rawEnv.HOST?.trim() || '127.0.0.1',
    corsOrigin,
    corsOrigins,
    jwtSecret,
    jwtExpiresIn,
    jwtExpiresInMs,
    cookieName,
    cookieSecure,
    adminUsername,
    adminPasswordHash,
    adminPassword,
    credFingerprint,
    ffmpegPath: rawEnv.FFMPEG_PATH || 'ffmpeg',
    ffprobePath: rawEnv.FFPROBE_PATH || 'ffprobe',
    ffmpegThreads: parseIntSafe(rawEnv.FFMPEG_THREADS, 2, 0, 64),
    deleteRawAfterTranscode: parseBool(rawEnv.DELETE_RAW_AFTER_TRANSCODE, false),
    maxUploadSizeBytes: parseIntSafe(rawEnv.MAX_UPLOAD_SIZE_MB, 10240, 10, 102400) * 1024 * 1024,
    maxVideoDurationSeconds: parseIntSafe(rawEnv.MAX_VIDEO_DURATION_SECONDS, 21600, 10, 172800),
    maxTranscodeTimeoutMs:
      parseIntSafe(rawEnv.MAX_TRANSCODE_TIMEOUT_SECONDS, 7200, 60, 86400) * 1000,
    dataDir,
    dbPath: path.join(dbDir, 'distrustream.sqlite'),
    uploadsDir,
    hlsDir,
    clientDistDir,
  };
}
