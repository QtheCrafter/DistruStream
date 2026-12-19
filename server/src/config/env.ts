import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from project root if present
const projectRoot = path.resolve(__dirname, '../../..');
dotenv.config({ path: path.join(projectRoot, '.env') });
dotenv.config();

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === '') return defaultValue;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function parseIntSafe(value: string | undefined, defaultValue: number, min = 0): number {
  if (!value) return defaultValue;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < min) return defaultValue;
  return parsed;
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';

const dataDir = path.resolve(process.env.DATA_DIR || path.join(projectRoot, 'data'));
const dbDir = path.resolve(process.env.DB_DIR || path.join(dataDir, 'db'));
const uploadsDir = path.resolve(process.env.UPLOADS_DIR || path.join(dataDir, 'uploads'));
const hlsDir = path.resolve(process.env.HLS_DIR || path.join(dataDir, 'hls'));
const clientDistDir = path.resolve(
  process.env.CLIENT_DIST_DIR || path.join(projectRoot, 'client', 'dist')
);

// Ensure persistent data directories exist
for (const dir of [dataDir, dbDir, uploadsDir, hlsDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

const jwtSecret =
  process.env.JWT_SECRET || (isProd ? '' : 'dev-insecure-jwt-secret-change-in-production');

if (!jwtSecret) {
  throw new Error('JWT_SECRET must be set in production.');
}

const adminUsername = process.env.ADMIN_USERNAME || 'admin';
const adminPasswordHash = process.env.ADMIN_PASSWORD_HASH || '';
const adminPassword = process.env.ADMIN_PASSWORD || '';

if (!adminPasswordHash && !adminPassword) {
  throw new Error(
    'Either ADMIN_PASSWORD_HASH (bcrypt, recommended) or ADMIN_PASSWORD must be configured in .env.'
  );
}

export const env = {
  nodeEnv,
  isProd,
  port: parseIntSafe(process.env.PORT, 3000, 1),
  host: process.env.HOST || '0.0.0.0',
  corsOrigin: process.env.CORS_ORIGIN || '',
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  cookieName: 'distrustream_token',
  cookieSecure: parseBool(process.env.COOKIE_SECURE, isProd),
  adminUsername,
  adminPasswordHash,
  adminPassword,
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
  ffmpegThreads: parseIntSafe(process.env.FFMPEG_THREADS, 2, 0),
  deleteRawAfterTranscode: parseBool(process.env.DELETE_RAW_AFTER_TRANSCODE, false),
  maxUploadSizeBytes: parseIntSafe(
    process.env.MAX_UPLOAD_SIZE_MB,
    10240, // 10 GB default
    10
  ) * 1024 * 1024,
  dataDir,
  dbPath: path.join(dbDir, 'distrustream.sqlite'),
  uploadsDir,
  hlsDir,
  clientDistDir,
};
