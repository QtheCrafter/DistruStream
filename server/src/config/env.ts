import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './loadEnv.js';

export type { AppConfig } from './loadEnv.js';
export {
  isValidBcryptHash,
  loadEnv,
  parseBool,
  parseCorsOrigins,
  parseDurationToMs,
  parseIntSafe,
} from './loadEnv.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../../..');

// Single deterministic .env load from project root
dotenv.config({ path: path.resolve(projectRoot, '.env') });

export const env = loadEnv(process.env, {
  projectRoot,
  ensureDirs: true,
});
