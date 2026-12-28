import { createServerApp } from './app.js';
import { env } from './config/env.js';
import { createDatabase } from './db/database.js';
import { probeMediaBinaries } from './services/ffmpeg.js';

const dbInstance = createDatabase(env.dbPath);
const appInstance = createServerApp({
  config: env,
  dbInstance,
});

appInstance.startBackgroundServices();

appInstance.server.listen(env.port, env.host, () => {
  console.log(`[DistruStream] Listening on http://${env.host}:${env.port} (${env.nodeEnv})`);
  console.log(
    `[DistruStream] Data dirs -> db: ${env.dbPath}, uploads: ${env.uploadsDir}, hls: ${env.hlsDir}`
  );
});

// Non-fatal startup probe warning if ffmpeg/ffprobe are unavailable
void probeMediaBinaries(env.ffmpegPath, env.ffprobePath).then((status) => {
  if (!status.ffmpeg || !status.ffprobe) {
    console.warn(
      `[DistruStream] WARNING: Media binaries missing (ffmpeg=${status.ffmpeg ? 'ok' : 'MISSING'}, ffprobe=${status.ffprobe ? 'ok' : 'MISSING'}). Video uploads will fail during transcoding until installed.`
    );
  } else {
    console.log(
      `[DistruStream] Media binaries ready -> ${status.ffmpegVersion} | ${status.ffprobeVersion}`
    );
  }
});

let exiting = false;
function handleSignal(signal: string): void {
  if (exiting) return;
  exiting = true;

  const hardExitTimer = setTimeout(() => {
    console.error('[DistruStream] Graceful shutdown timed out; forcing exit.');
    process.exit(1);
  }, 8000);
  hardExitTimer.unref();

  appInstance.gracefulShutdown(signal).then(
    () => {
      clearTimeout(hardExitTimer);
      process.exit(0);
    },
    (err) => {
      clearTimeout(hardExitTimer);
      console.error('[DistruStream] Shutdown error:', err);
      process.exit(1);
    }
  );
}

process.on('SIGTERM', () => handleSignal('SIGTERM'));
process.on('SIGINT', () => handleSignal('SIGINT'));
