import { fork } from 'node:child_process';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile, readFile, lstat, readdir, rm, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, join, extname } from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import { openPart } from './probe.ts';

export interface ClientCapabilities { containers: string[]; videoCodecs: string[]; audioCodecs: string[]; hls: boolean }
export type DeliveryMode = 'direct-play' | 'direct-stream' | 'transcode';
export interface SessionLimits {
  concurrency: number; startupMs: number; idleMs: number; lifetimeMs: number;
  outputBytes: number; cacheBytes: number; logBytes: number;
}
export const defaultLimits: SessionLimits = { concurrency: 2, startupMs: 15000, idleMs: 60000, lifetimeMs: 7200000,
  outputBytes: 268435456, cacheBytes: 536870912, logBytes: 65536 };
export function validateSessionLimits(limits: SessionLimits) {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid streaming limit: ${name}`);
  }
  if (limits.concurrency > 8 || limits.outputBytes > limits.cacheBytes || limits.startupMs > limits.lifetimeMs) throw new Error('Streaming resource limits are inconsistent.');
}
export interface ProcessJob { exited: Promise<{ code: number | null; error?: string }>; stop: () => Promise<void> }
export type SessionLauncher = (spec: { mode: DeliveryMode; fd: number; output: string; offset: number; logBytes: number }) => ProcessJob;
export class SessionError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
function hash(token: string) { return createHash('sha256').update(token).digest('hex'); }
const terminal = new Set(['stopped', 'failed', 'expired']);
export function chooseDelivery(part: { probe_status: unknown; container: unknown; relative_path: unknown }, streams: Record<string, unknown>[], client: ClientCapabilities): DeliveryMode {
  if (part.probe_status !== 'ready') throw new SessionError(422, 'A successful current media probe is required.');
  if (!Array.isArray(client.containers) || !Array.isArray(client.videoCodecs) || !Array.isArray(client.audioCodecs) ||
    typeof client.hls !== 'boolean' || [...client.containers, ...client.videoCodecs, ...client.audioCodecs].some((value) => typeof value !== 'string' || value.length > 100)) throw new SessionError(400, 'Declare valid client codec/container capabilities.');
  const video = streams.filter((stream) => stream.type === 'video');
  const audio = streams.filter((stream) => stream.type === 'audio');
  if (video.length === 0 || streams.some((stream) => (stream.type === 'video' || stream.type === 'audio') && !stream.codec)) throw new SessionError(422, 'Media codecs are unknown or no video stream is present.');
  const codecs = video.every((stream) => client.videoCodecs.includes(String(stream.codec))) && audio.every((stream) => client.audioCodecs.includes(String(stream.codec)));
  const extension = extname(String(part.relative_path)).toLowerCase();
  const containerNames: Record<string, string> = { '.mp4': 'mp4', '.m4v': 'mp4', '.webm': 'webm', '.ogv': 'ogg' };
  const expected = containerNames[extension];
  const container = !!expected && typeof part.container === 'string' && part.container.split(',').includes(expected) && client.containers.includes(expected);
  if (codecs && container) return 'direct-play';
  if (!client.hls) throw new SessionError(422, 'Client needs HLS for remuxing/transcoding.');
  if (codecs && video.every((stream) => stream.codec === 'h264') && audio.every((stream) => stream.codec === 'aac')) return 'direct-stream';
  return 'transcode';
}

export function ffmpegLauncher(binary = 'ffmpeg'): SessionLauncher {
  return (spec) => {
    if (spec.mode !== 'direct-stream') throw new SessionError(422, 'Transcoding profiles and encoder verification are not available yet.');
    const args = ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
      '-ss', String(spec.offset), '-i', '/dev/fd/3', '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
      '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'event',
      '-hls_segment_filename', join(spec.output, 'segment-%06d.ts'), join(spec.output, 'index.m3u8')];
    const child = fork(new URL('./ffmpeg-job.ts', import.meta.url), [binary, JSON.stringify(args)],
      { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'ignore', 'pipe', spec.fd, 'ipc'] });
    let bytes = 0;
    let log = '';
    let failure: string | undefined;
    function kill(signal: NodeJS.Signals) {
      if (!child.pid || child.exitCode !== null) return;
      try { process.kill(child.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    child.stderr?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > spec.logBytes) { failure = 'Worker log limit exceeded.'; kill('SIGTERM'); }
      else log += chunk.toString();
    });
    const exited = new Promise<{ code: number | null; error?: string }>((done) => {
      child.on('error', (error: NodeJS.ErrnoException) => { failure = error.code === 'ENOENT' ? 'FFmpeg is unavailable.' : 'FFmpeg could not start.'; });
      child.on('close', (code) => done({ code, error: failure ?? (code !== 0 ? `FFmpeg failed: ${log.trim()}` : undefined) }));
    });
    return {
      exited,
      async stop() {
        kill('SIGTERM');
        const timer = setTimeout(() => kill('SIGKILL'), 1000);
        try { await exited; } finally { clearTimeout(timer); }
      },
    };
  };
}

export function createSessionWorker(db: DatabaseSync, options: {
  cacheDir: string; limits?: SessionLimits; launch?: SessionLauncher;
  onError?: (error: unknown) => void; now?: () => number;
}) {
  const limits = options.limits ?? defaultLimits;
  validateSessionLimits(limits);
  let cache = resolve(options.cacheDir);
  const now = options.now ?? Date.now;
  const resources = new Map<string, { process?: ProcessJob; handle?: FileHandle; stopping?: Promise<void> }>();
  let closed = false;
  let checking: Promise<void> | null = null;
  function row(id: string) {
    const result = db.prepare('SELECT * FROM playback_sessions WHERE id=?').get(id);
    if (!result) throw new SessionError(404, 'Playback session not found.');
    return result;
  }
  function authorize(id: string, owner: string) {
    const session = row(id);
    const actual = Buffer.from(hash(owner), 'hex');
    const expected = Buffer.from(String(session.owner_hash), 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new SessionError(403, 'Playback session belongs to another owner.');
    return session;
  }
  function output(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid owned session cache identifier.');
    return join(cache, `session-${id}`);
  }
  async function cleanup(id: string) {
    const folder = output(id);
    try {
      if ((await lstat(folder)).isSymbolicLink()) throw new Error('Refusing symbolic-link session cache cleanup.');
      const marker = await lstat(join(folder, '.owner'));
      if (!marker.isFile() || marker.isSymbolicLink()) throw new Error('Session cache ownership marker is unsafe.');
      if (await readFile(join(folder, '.owner'), 'utf8') !== id) throw new Error('Session cache ownership does not match.');
      await rm(folder, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  async function finish(id: string, status: 'stopped' | 'failed' | 'expired', reason: string) {
    const existing = resources.get(id);
    if (existing?.stopping) return existing.stopping;
    if (!existing && terminal.has(String(row(id).state))) { await cleanup(id); return; }
    const resource = existing ?? {};
    resources.set(id, resource);
    db.prepare('UPDATE playback_sessions SET state=?,error=?,updated_at=? WHERE id=?').run(status, reason, now(), id);
    resource.stopping = (async () => {
      try { await resource.process?.stop(); }
      finally {
        await resource.handle?.close();
        await cleanup(id);
        resources.delete(id);
      }
    })();
    return resource.stopping;
  }
  async function size(id: string) {
    let total = 0;
    const folder = output(id);
    let files: string[];
    try { files = await readdir(folder); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
    for (const file of files) {
      const metadata = await lstat(join(folder, file));
      if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error('Unexpected entry in owned session output.');
      total += metadata.size;
    }
    return total;
  }
  async function poll() {
    if (checking) return checking;
    checking = (async () => {
      const sessions = db.prepare("SELECT * FROM playback_sessions WHERE state IN ('preparing','ready','playing')").all();
      let total = 0;
      for (const session of sessions) {
        const id = String(session.id);
        let bytes: number;
        try { bytes = await size(id); }
        catch (error) { await finish(id, 'failed', error instanceof Error ? error.message : String(error)); continue; }
        total += bytes;
        if (bytes > limits.outputBytes) { await finish(id, 'failed', 'Worker output limit exceeded.'); continue; }
        if (now() - Number(session.created_at) > limits.lifetimeMs) { await finish(id, 'expired', 'Session lifetime expired.'); continue; }
        if (now() - Number(session.heartbeat_at) > limits.idleMs) { await finish(id, 'expired', 'Client disconnected or idle timeout expired.'); continue; }
        if (session.state === 'preparing') {
          let ready = false;
          try {
            const metadata = await lstat(join(output(id), 'index.m3u8'));
            if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 65536) {
              await finish(id, 'failed', 'Unsafe or oversized HLS manifest.'); continue;
            }
            const manifest = await readFile(join(output(id), 'index.m3u8'), 'utf8');
            const segments = manifest.split('\n').filter((line) => line.trim() && !line.startsWith('#'));
            ready = manifest.startsWith('#EXTM3U') && segments.length > 0 && segments.every((segment) => /^segment-\d{6}\.ts$/.test(segment));
            if (ready) for (const segment of segments) {
              const metadata = await lstat(join(output(id), segment));
              if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size === 0) ready = false;
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              await finish(id, 'failed', error instanceof Error ? error.message : String(error)); continue;
            }
          }
          if (ready) db.prepare("UPDATE playback_sessions SET state='ready',updated_at=? WHERE id=?").run(now(), id);
          else if (now() - Number(session.created_at) > limits.startupMs) await finish(id, 'failed', 'Stream startup timed out.');
        }
      }
      if (total > limits.cacheBytes) {
        for (const session of sessions) {
          if (!terminal.has(String(row(String(session.id)).state))) await finish(String(session.id), 'failed', 'Worker cache budget exceeded.');
        }
      }
    })().finally(() => { checking = null; });
    return checking;
  }
  const ready = (async () => {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    cache = await realpath(cache);
    for (const session of db.prepare('SELECT * FROM playback_sessions').all()) {
      const id = String(session.id);
      if (!terminal.has(String(session.state))) db.prepare("UPDATE playback_sessions SET state='failed',error=?,updated_at=? WHERE id=?")
        .run('Previous playback worker was interrupted; create a new session.', now(), id);
      await cleanup(id);
    }
  })();
  const timer = setInterval(() => {
    void ready.then(poll).catch((error: unknown) => options.onError ? options.onError(error) : console.error('Streaming worker check failed', error));
  }, 250);
  timer.unref();
  return {
    ready, poll, limits,
    async start(partId: string, client: ClientCapabilities, offset = 0) {
      await ready;
      if (closed) throw new SessionError(503, 'Playback worker is stopped.');
      if (!Number.isFinite(offset) || offset < 0) throw new SessionError(400, 'Playback offset must be nonnegative.');
      const part = db.prepare('SELECT * FROM media_parts WHERE id=?').get(partId);
      if (!part) throw new SessionError(404, 'Media part not found.');
      if (typeof part.duration === 'number' && offset > part.duration) throw new SessionError(400, 'Playback offset exceeds media duration.');
      const mode = chooseDelivery({ probe_status: part.probe_status, container: part.container, relative_path: part.relative_path }, db.prepare('SELECT * FROM media_streams WHERE part_id=?').all(partId), client);
      if (resources.size >= limits.concurrency) throw new SessionError(429, 'Playback concurrency limit reached.');
      db.prepare("DELETE FROM playback_sessions WHERE state IN ('stopped','failed','expired') AND updated_at<?").run(now() - 86400000);
      if (Number(db.prepare('SELECT count(*) AS n FROM playback_sessions').get()?.n) >= 1000) throw new SessionError(429, 'Playback session history capacity reached; retry after retention expires.');
      const id = randomUUID(); const token = randomUUID();
      db.prepare('INSERT INTO playback_sessions VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, hash(token), partId, mode, 'preparing', now(), now(), now(), offset, null);
      resources.set(id, {});
      try {
        const handle = await openPart(db, partId);
        resources.get(id)!.handle = handle;
        const metadata = await handle.stat();
        if (metadata.size !== part.probe_bytes || metadata.mtimeMs !== part.probe_modified_at) {
          db.prepare("UPDATE media_parts SET probe_status='not-probed',probe_error='Source changed; probe again.' WHERE id=?").run(partId);
          throw new SessionError(422, 'Source changed or probe predates capability fingerprints; probe again.');
        }
        if (mode === 'direct-play') {
          db.prepare("UPDATE playback_sessions SET state='ready' WHERE id=?").run(id);
          await handle.close(); resources.get(id)!.handle = undefined;
        } else {
          await mkdir(output(id), { mode: 0o700 });
          await writeFile(join(output(id), '.owner'), id, { flag: 'wx', mode: 0o600 });
          const job = (options.launch ?? ffmpegLauncher())({ mode, fd: handle.fd, output: output(id), offset, logBytes: limits.logBytes });
          resources.get(id)!.process = job;
          void job.exited.then(async (result) => {
            if (resources.get(id)?.stopping || terminal.has(String(row(id).state))) return;
            if (result.error || result.code !== 0) await finish(id, 'failed', result.error ?? 'Playback process failed.');
            else { await poll(); if (row(id).state === 'preparing') await finish(id, 'failed', 'Worker exited without a playable manifest.'); }
          }).catch((error: unknown) => options.onError ? options.onError(error) : console.error('Playback completion failed', error));
        }
        return { id, ownerToken: token, ...this.status(id, token) };
      } catch (error) {
        await finish(id, 'failed', error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
    status(id: string, owner: string) {
      const session = authorize(id, owner);
      return { state: session.state, mode: session.mode, partId: session.part_id, offset: session.offset, error: session.error };
    },
    heartbeat(id: string, owner: string, playing = false) {
      const session = authorize(id, owner);
      if (terminal.has(String(session.state))) throw new SessionError(410, 'Playback session has ended.');
      db.prepare('UPDATE playback_sessions SET heartbeat_at=?,updated_at=?,state=? WHERE id=?')
        .run(now(), now(), playing && session.state === 'ready' ? 'playing' : session.state!, id);
    },
    async stop(id: string, owner: string) { authorize(id, owner); await finish(id, 'stopped', 'Client cancelled playback.'); },
    async replace(id: string, owner: string, offset: number, client: ClientCapabilities) {
      const session = authorize(id, owner);
      if (!Number.isFinite(offset) || offset < 0) throw new SessionError(400, 'Playback offset must be nonnegative.');
      const part = db.prepare('SELECT * FROM media_parts WHERE id=?').get(session.part_id!);
      if (!part) throw new SessionError(404, 'Media part not found.');
      if (typeof part.duration === 'number' && offset > part.duration) throw new SessionError(400, 'Playback offset exceeds media duration.');
      chooseDelivery({ probe_status: part.probe_status, container: part.container, relative_path: part.relative_path },
        db.prepare('SELECT * FROM media_streams WHERE part_id=?').all(session.part_id!), client);
      await finish(id, 'stopped', 'Replaced for seek/quality change.');
      return this.start(String(session.part_id), client, offset);
    },
    async asset(id: string, owner: string, name: string) {
      const session = authorize(id, owner);
      if (!['ready', 'playing'].includes(String(session.state)) || session.mode === 'direct-play') throw new SessionError(409, 'Session output is not ready.');
      if (name !== 'index.m3u8' && !/^segment-\d{6}\.ts$/.test(name)) throw new SessionError(403, 'Invalid session output name.');
      const file = join(output(id), name);
      if ((await lstat(output(id))).isSymbolicLink() || await readFile(join(output(id), '.owner'), 'utf8') !== id) throw new SessionError(403, 'Invalid session output ownership.');
      let metadata;
      try { metadata = await lstat(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new SessionError(404, 'Session output not found.'); throw error; }
      if (!metadata.isFile() || metadata.isSymbolicLink()) throw new SessionError(403, 'Invalid session output file.');
      if (name === 'index.m3u8' && metadata.size > 65536) throw new SessionError(422, 'HLS manifest exceeds the output bound.');
      if (await realpath(file) !== file) throw new SessionError(403, 'Session output path changed.');
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.ino !== metadata.ino || opened.dev !== metadata.dev) throw new SessionError(403, 'Session output changed while opening.');
      } catch (error) { await handle.close(); throw error; }
      this.heartbeat(id, owner);
      return handle;
    },
    authorizeDirect(id: string, owner: string) {
      const session = authorize(id, owner);
      if (!['ready', 'playing'].includes(String(session.state)) || session.mode !== 'direct-play') throw new SessionError(409, 'Direct playback is not ready.');
      const part = db.prepare('SELECT legacy_media_id FROM media_parts WHERE id=?').get(session.part_id!);
      if (!part?.legacy_media_id) throw new SessionError(404, 'Legacy stream mapping is unavailable.');
      this.heartbeat(id, owner, true); return String(part.legacy_media_id);
    },
    async close() {
      closed = true; clearInterval(timer);
      await ready; await checking;
      for (const id of [...resources.keys()]) await finish(id, 'stopped', 'Server shutdown.');
    },
  };
}
