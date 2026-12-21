import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from './app.ts';
import { defaultLimits } from './sessions.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.env.VIDEO_IQ_PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('VIDEO_IQ_PORT must be an integer from 1 to 65535.');
const app = createApplication({
  dataDir: resolve(process.env.VIDEO_IQ_DATA_DIR ?? join(homedir(), '.local', 'share', 'video-iq')),
  demoRoot: join(root, 'public', 'media'),
  frontendDir: join(root, 'dist'),
  probeBinary: process.env.VIDEO_IQ_FFPROBE ?? 'ffprobe',
  probeTimeoutMs: Number(process.env.VIDEO_IQ_PROBE_TIMEOUT_MS ?? 15000),
  probeMaxBytes: Number(process.env.VIDEO_IQ_PROBE_MAX_BYTES ?? 1048576),
  ffmpegBinary: process.env.VIDEO_IQ_FFMPEG ?? 'ffmpeg',
  sessionLimits: {
    concurrency: Number(process.env.VIDEO_IQ_STREAM_CONCURRENCY ?? defaultLimits.concurrency),
    startupMs: Number(process.env.VIDEO_IQ_STREAM_STARTUP_MS ?? defaultLimits.startupMs),
    idleMs: Number(process.env.VIDEO_IQ_STREAM_IDLE_MS ?? defaultLimits.idleMs),
    lifetimeMs: Number(process.env.VIDEO_IQ_STREAM_LIFETIME_MS ?? defaultLimits.lifetimeMs),
    outputBytes: Number(process.env.VIDEO_IQ_STREAM_OUTPUT_BYTES ?? defaultLimits.outputBytes),
    cacheBytes: Number(process.env.VIDEO_IQ_STREAM_CACHE_BYTES ?? defaultLimits.cacheBytes),
    logBytes: Number(process.env.VIDEO_IQ_STREAM_LOG_BYTES ?? defaultLimits.logBytes),
  },
});
app.server.listen(port, '127.0.0.1', () => console.log(`Video-IQ local server: http://127.0.0.1:${port}`));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    app.close().then(() => process.exit(0)).catch((error: unknown) => { console.error('Shutdown failed', error); process.exit(1); });
  });
}
app.server.on('error', (error) => { console.error('Server failed to start', error); app.close().finally(() => process.exit(1)); });
