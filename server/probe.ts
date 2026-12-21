import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contained } from './catalog.ts';

export interface ProbeLimits { timeoutMs: number; maxBytes: number }
export type ProbeRunner = (binary: string, args: string[], fd: number, limits: ProbeLimits) => Promise<string>;
export class ProbeError extends Error {
  kind: string;
  constructor(kind: string, message: string) { super(message); this.kind = kind; }
}
export const runProbe: ProbeRunner = (binary, args, fd, limits) => new Promise((done, reject) => {
  const child = spawn(binary, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe', fd] });
  if (!child.stdout || !child.stderr) {
    child.on('error', () => reject(new ProbeError('failed', 'Media probe could not start.')));
    child.kill('SIGKILL');
    reject(new ProbeError('failed', 'Media probe output pipes are unavailable.'));
    return;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  let stderr = '';
  let failure: ProbeError | null = null;
  const timer = setTimeout(() => { failure = new ProbeError('timeout', 'Media probe timed out.'); child.kill('SIGKILL'); }, limits.timeoutMs);
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > limits.maxBytes) { failure = new ProbeError('output-limit', 'Media probe exceeded its output limit.'); child.kill('SIGKILL'); }
    else chunks.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.toString().slice(0, 4096 - stderr.length);
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    clearTimeout(timer);
    reject(new ProbeError(error.code === 'ENOENT' ? 'unavailable' : 'failed', error.code === 'ENOENT' ? 'ffprobe is unavailable; install/configure it separately to enable probing.' : 'Media probe could not start.'));
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    if (failure) reject(failure);
    else if (code !== 0) reject(new ProbeError('failed', `Media probe rejected the file (${code}). ${stderr.trim()}`));
    else done(Buffer.concat(chunks).toString('utf8'));
  });
});
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ProbeError('invalid', 'Malformed media-probe output.');
  return value as Record<string, unknown>;
}
function number(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (value === '' || value === 'N/A') return null;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}
function string(value: unknown) { return typeof value === 'string' && value !== '' ? value : null; }
export interface ProbedStream {
  index: number; type: string; codec: string | null; language: string | null;
  isDefault: number | null; forced: number | null; width: number | null; height: number | null;
  bitrate: number | null; subtitleType: string | null;
}
export function parseProbe(raw: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new ProbeError('invalid', 'Malformed media-probe JSON.'); }
  const data = object(parsed);
  const format = data.format === undefined ? {} : object(data.format);
  if (!Array.isArray(data.streams)) throw new ProbeError('invalid', 'Media-probe output has no stream list.');
  const indexes = new Set<number>();
  const streams: ProbedStream[] = [];
  for (const value of data.streams) {
    const stream = object(value);
    if (!['video', 'audio', 'subtitle'].includes(String(stream.codec_type))) continue;
    const index = number(stream.index);
    if (index === null || !Number.isSafeInteger(index) || indexes.has(index)) throw new ProbeError('invalid', 'Media probe returned invalid or duplicate stream indexes.');
    indexes.add(index);
    const tags = stream.tags === undefined ? {} : object(stream.tags);
    const disposition = stream.disposition === undefined ? {} : object(stream.disposition);
    const codec = string(stream.codec_name);
    const subtitleType = stream.codec_type !== 'subtitle' ? null : codec === null ? null
      : ['subrip', 'webvtt', 'ass', 'ssa', 'mov_text', 'text'].includes(codec) ? 'text'
        : ['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle'].includes(codec) ? 'bitmap' : 'unknown';
    streams.push({ index, type: String(stream.codec_type), codec, language: string(tags.language),
      isDefault: disposition.default === 1 ? 1 : disposition.default === 0 ? 0 : null,
      forced: disposition.forced === 1 ? 1 : disposition.forced === 0 ? 0 : null,
      width: number(stream.width), height: number(stream.height), bitrate: number(stream.bit_rate), subtitleType });
  }
  if (streams.length === 0) throw new ProbeError('unsupported', 'No supported audio/video/subtitle streams were found.');
  return { duration: number(format.duration), container: string(format.format_name), bitrate: number(format.bit_rate), streams };
}
export async function openPart(db: DatabaseSync, partId: string) {
  const part = db.prepare('SELECT p.relative_path,l.path FROM media_parts p JOIN library_locations l ON l.id=p.location_id WHERE p.id=?').get(partId);
  if (!part) throw new ProbeError('unavailable', 'Media part not found.');
  const root = String(part.path);
  const path = resolve(root, String(part.relative_path));
  if (!contained(root, path)) throw new ProbeError('denied', 'Media part escapes its configured location.');
  if (await realpath(root) !== root || await realpath(path) !== path) throw new ProbeError('denied', 'Symbolic links or changed roots cannot be probed.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new ProbeError('denied', 'Media part must be a regular file.');
    return handle;
  } catch (error) { await handle.close(); throw error; }
}
export async function probePart(db: DatabaseSync, partId: string, options: { binary?: string; limits?: ProbeLimits; run?: ProbeRunner } = {}) {
  const limits = options.limits ?? { timeoutMs: 15000, maxBytes: 1048576 };
  if (!Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1 || limits.timeoutMs > 60000 ||
    !Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1 || limits.maxBytes > 8388608) throw new ProbeError('invalid', 'Invalid bounded media-probe configuration.');
  let handle;
  try {
    handle = await openPart(db, partId);
    const before = await handle.stat();
    const output = await (options.run ?? runProbe)(options.binary ?? 'ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_format', '-show_streams', '-of', 'json', '/dev/fd/3',
    ], handle.fd, limits);
    if (Buffer.byteLength(output) > limits.maxBytes) throw new ProbeError('output-limit', 'Media probe exceeded its output limit.');
    const result = parseProbe(output);
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new ProbeError('failed', 'Source changed during media probing; probe again.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM media_streams WHERE part_id=?').run(partId);
      const insert = db.prepare('INSERT INTO media_streams VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
      for (const stream of result.streams) insert.run(`${partId}:${stream.index}`, partId, stream.index, stream.type,
        stream.codec, stream.language, stream.isDefault, stream.forced, stream.width, stream.height, stream.bitrate, stream.subtitleType);
      db.prepare("UPDATE media_parts SET probe_status='ready',probe_error=NULL,duration=?,container=?,bitrate=?,probe_bytes=?,probe_modified_at=? WHERE id=?")
        .run(result.duration, result.container, result.bitrate, before.size, before.mtimeMs, partId);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return result;
  } catch (error) {
    const failure = error instanceof ProbeError ? error : new ProbeError('failed', 'Media part is unavailable or probe persistence failed.');
    db.prepare('UPDATE media_parts SET probe_status=?,probe_error=? WHERE id=?').run(failure.kind, failure.message, partId);
    throw failure;
  } finally { await handle?.close(); }
}
