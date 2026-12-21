import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { openDatabase, SCHEMA_VERSION } from './migrations.ts';
import { addItem, addVersion, addLocation, attachPart, catalogState, mapLegacyMedia, reconcileMove, saveItemWatch } from './catalog.ts';
import { probePart } from './probe.ts';
import { createSessionWorker, ffmpegLauncher, SessionError, defaultLimits, validateSessionLimits, type SessionLimits, type ClientCapabilities } from './sessions.ts';
import { mkdirSync } from 'node:fs';
import { open, realpath, stat, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, relative, isAbsolute, extname, basename, join, sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const formats: Record<string, string | null> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg',
  '.mkv': null, '.avi': null, '.mov': null, '.wmv': null, '.flv': null,
  '.mpeg': null, '.mpg': null, '.ts': null,
};
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
interface Library {
  id: string; name: string; path: string; kind: string; demo: number;
  scan_status: string; scanned_at: string | null; errors: string;
}
interface Media {
  id: string; library_id: string; relative_path: string; title: string;
  extension: string; bytes: number; modified_at: number; supported: number;
}
interface Options {
  dataDir: string;
  demoRoot: string;
  frontendDir: string;
  logger?: Pick<Console, 'error'>;
  probeBinary?: string;
  probeTimeoutMs?: number;
  probeMaxBytes?: number;
  sessionLimits?: SessionLimits;
  ffmpegBinary?: string;
}
function libraryRow(row: Record<string, unknown>): Library {
  return {
    id: String(row.id), name: String(row.name), path: String(row.path), kind: String(row.kind),
    demo: Number(row.demo), scan_status: String(row.scan_status),
    scanned_at: row.scanned_at === null ? null : String(row.scanned_at), errors: String(row.errors),
  };
}

function inside(root: string, file: string) {
  const path = relative(root, file);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
function text(value: unknown, label: string, max = 120): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new HttpError(400, `${label} must be a nonempty string of at most ${max} characters.`);
  }
  return value.trim();
}
function sessionClient(value: unknown): ClientCapabilities {
  if (!value || typeof value !== 'object' || !('containers' in value) || !('videoCodecs' in value) || !('audioCodecs' in value) ||
    !('hls' in value) || typeof value.hls !== 'boolean') throw new HttpError(400, 'Declare client playback capabilities.');
  function strings(input: unknown): string[] {
    if (!Array.isArray(input) || input.length > 64 || !input.every((entry) => typeof entry === 'string' && entry.length <= 100)) throw new HttpError(400, 'Invalid client capabilities.');
    return input;
  }
  return { containers: strings(value.containers), videoCodecs: strings(value.videoCodecs), audioCodecs: strings(value.audioCodecs), hls: value.hls };
}
async function directory(value: unknown) {
  const path = text(value, 'Folder path', 4096);
  if (!isAbsolute(path)) throw new HttpError(400, 'Use an absolute folder path on this server.');
  try {
    const canonical = await realpath(path);
    if (canonical === resolve(canonical, '..')) throw new HttpError(400, 'The filesystem root cannot be a library.');
    if (!(await stat(canonical)).isDirectory()) throw new HttpError(400, 'Library path must be a directory.');
    await readdir(canonical);
    return canonical;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, `Folder is unavailable or unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}
async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, 'Send application/json.');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 32768) throw new HttpError(413, 'Request body is too large.');
    chunks.push(buffer);
  }
  let data: unknown;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON.'); }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Expected a JSON object.');
  return data as Record<string, unknown>;
}
function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

export function parseRange(header: string, size: number): { start: number; end: number } {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) throw new HttpError(416, 'Requested range is not satisfiable.');
  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) throw new HttpError(416, 'Invalid suffix range.');
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) {
      throw new HttpError(416, 'Requested range is not satisfiable.');
    }
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

export function createApplication(options: Options) {
  validateSessionLimits(options.sessionLimits ?? defaultLimits);
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const { db, backupPath } = openDatabase(join(options.dataDir, 'video-iq.sqlite'));
  const logger = options.logger ?? console;
  const sessions = createSessionWorker(db, { cacheDir: join(options.dataDir, 'stream-cache'),
    limits: options.sessionLimits ?? defaultLimits, onError: (error) => logger.error('Streaming worker failed', error),
    launch: ffmpegLauncher(options.ffmpegBinary ?? 'ffmpeg') });
  db.prepare("UPDATE libraries SET scan_status='interrupted', errors=? WHERE scan_status='scanning'")
    .run(JSON.stringify(['The previous scan was interrupted. Scan again to refresh the catalog.']));
  const scans = new Map<string, Promise<void>>();
  const getLibrary = (id: string) => {
    const row = db.prepare('SELECT * FROM libraries WHERE id=?').get(id);
    if (!row) throw new HttpError(404, 'Library not found.');
    return libraryRow(row);
  };
  function state() {
    return {
      settings: { ...db.prepare('SELECT server_name AS serverName FROM settings WHERE id=1').get(), databasePath: join(options.dataDir, 'video-iq.sqlite'), schemaVersion: SCHEMA_VERSION, migrationBackupPath: backupPath },
      libraries: db.prepare('SELECT * FROM libraries ORDER BY name').all().map(libraryRow)
        .map((library) => ({ ...library, demo: !!library.demo, errors: JSON.parse(library.errors) as string[] })),
      media: db.prepare(`SELECT m.*, l.name AS library_name, l.kind, l.demo,
        p.seconds, p.duration, p.completed FROM media m JOIN libraries l ON l.id=m.library_id
        LEFT JOIN progress p ON p.media_id=m.id ORDER BY m.title COLLATE NOCASE`).all(),
    };
  }
  async function scan(library: Library) {
    const errors: string[] = [];
    const found = new Set<string>();
    let visited = 0;
    const upsert = db.prepare(`INSERT INTO media VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, bytes=excluded.bytes,
      modified_at=excluded.modified_at, supported=excluded.supported`);
    async function walk(folder: string, depth: number, locationId: string, root: string): Promise<void> {
      if (depth > 32) { errors.push(`Depth limit reached: ${relative(root, folder)}`); return; }
      let entries;
      try { entries = await readdir(folder, { withFileTypes: true }); }
      catch (error) { errors.push(`Cannot read ${relative(root, folder) || 'library folder'}: ${error instanceof Error ? error.message : String(error)}`); return; }
      for (const entry of entries) {
        if (++visited > 10000) { errors.push('Scan limit reached (10,000 entries). Split this library into smaller folders.'); return; }
        if (entry.name.startsWith('.')) continue;
        const file = join(folder, entry.name);
        const partPath = relative(root, file);
        const path = locationId === `location:${library.id}` ? partPath : `@${locationId}/${partPath}`;
        if (entry.isSymbolicLink()) { errors.push(`Skipped symbolic link: ${path}`); continue; }
        if (entry.isDirectory()) { await walk(file, depth + 1, locationId, root); continue; }
        const extension = extname(entry.name).toLowerCase();
        if (!entry.isFile() || !(extension in formats)) continue;
        try {
          const canonical = await realpath(file);
          if (!inside(root, canonical) || canonical !== file) throw new Error('Path changed or is outside the library.');
          const metadata = await stat(canonical);
          if (!metadata.isFile()) throw new Error('Path is no longer a regular file.');
          const existing = db.prepare('SELECT legacy_media_id FROM media_parts WHERE location_id=? AND relative_path=?').get(locationId, partPath);
          const id = existing?.legacy_media_id ? String(existing.legacy_media_id) : createHash('sha256').update(`${library.id}/${path}`).digest('hex');
          const previous = db.prepare('SELECT bytes,modified_at FROM media WHERE id=?').get(id);
          upsert.run(id, library.id, path, basename(entry.name, extname(entry.name)).replace(/[_.]/g, ' '),
            extension, metadata.size, metadata.mtimeMs, formats[extension] ? 1 : 0);
          mapLegacyMedia(db, id);
          if (previous && (previous.bytes !== metadata.size || previous.modified_at !== metadata.mtimeMs)) {
            db.prepare("UPDATE media_parts SET probe_status='not-probed',probe_error='Source file changed; probe again.' WHERE legacy_media_id=?").run(id);
          }
          db.prepare('UPDATE media_parts SET location_id=?,relative_path=? WHERE legacy_media_id=?').run(locationId, partPath, id);
          found.add(id);
        } catch (error) { errors.push(`Cannot catalog ${path}: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    try {
      for (const location of db.prepare('SELECT * FROM library_locations WHERE library_id=?').all(library.id)) {
        const root = String(location.path);
        if (await realpath(root) !== root) throw new Error('Configured folder changed. Remove and reconfigure this library.');
        await walk(root, 0, String(location.id), root);
      }
      if (errors.length === 0) {
        for (const row of db.prepare('SELECT id FROM media WHERE library_id=?').all(library.id)) {
          if (!found.has(String(row.id))) db.prepare('DELETE FROM media WHERE id=?').run(row.id!);
        }
      }
    } catch (error) { errors.push(`Scan failed: ${error instanceof Error ? error.message : String(error)}`); }
    db.prepare('UPDATE libraries SET scan_status=?, scanned_at=?, errors=? WHERE id=?')
      .run(errors.length ? 'errors' : 'ready', new Date().toISOString(), JSON.stringify(errors), library.id);
  }
  function startScan(library: Library) {
    if (scans.has(library.id)) throw new HttpError(409, 'A scan is already running for this library.');
    db.prepare("UPDATE libraries SET scan_status='scanning', errors='[]' WHERE id=?").run(library.id);
    const pending = scan(library).catch((error: unknown) => {
      logger.error('Catalog scan failed', error);
      db.prepare("UPDATE libraries SET scan_status='errors', errors=? WHERE id=?")
        .run(JSON.stringify(['Internal scan failure. Check the server log and scan again.']), library.id);
    }).finally(() => scans.delete(library.id));
    scans.set(library.id, pending);
  }
  async function stream(id: string, request: IncomingMessage, response: ServerResponse) {
    const row = db.prepare('SELECT * FROM media WHERE id=?').get(id);
    if (!row) throw new HttpError(404, 'Media not found.');
    const media: Media = {
      id: String(row.id), library_id: String(row.library_id), relative_path: String(row.relative_path),
      title: String(row.title), extension: String(row.extension), bytes: Number(row.bytes),
      modified_at: Number(row.modified_at), supported: Number(row.supported),
    };
    if (!media.supported) throw new HttpError(415, 'This format is cataloged but not supported for direct browser playback. No transcoding is available.');
    const library = getLibrary(media.library_id);
    let handle;
    try {
      const part = db.prepare('SELECT p.relative_path,l.path FROM media_parts p JOIN library_locations l ON l.id=p.location_id WHERE p.legacy_media_id=?').get(id);
      if (!part) throw new HttpError(404, 'Media part is unavailable.');
      const root = String(part.path);
      if (await realpath(root) !== root) throw new HttpError(403, 'Configured library root has changed.');
      const file = resolve(root, String(part.relative_path));
      if (!inside(root, file)) throw new HttpError(403, 'File is outside the configured library.');
      const canonical = await realpath(file);
      if (canonical !== file || !inside(root, canonical)) throw new HttpError(403, 'Symbolic links and outside-library files cannot be streamed.');
      const before = await stat(canonical);
      handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
      const metadata = await handle.stat();
      if (!metadata.isFile() || before.ino !== metadata.ino || before.dev !== metadata.dev) throw new HttpError(403, 'File changed while opening.');
      let range;
      try { range = request.headers.range ? parseRange(request.headers.range, metadata.size) : undefined; }
      catch (error) {
        if (error instanceof HttpError && error.status === 416) response.setHeader('Content-Range', `bytes */${metadata.size}`);
        throw error;
      }
      const headers: Record<string, string | number> = {
        'Content-Type': formats[media.extension]!,
        'Accept-Ranges': 'bytes', 'Content-Length': range ? range.end - range.start + 1 : metadata.size,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      };
      if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${metadata.size}`;
      response.writeHead(range ? 206 : 200, headers);
      if (request.method === 'HEAD') { await handle.close(); response.end(); return; }
      const content = handle.createReadStream(range ? { start: range.start, end: range.end } : {});
      content.on('error', (error) => { logger.error('Media stream failed', error); response.destroy(); });
      response.on('close', () => content.destroy());
      content.pipe(response);
    } catch (error) {
      await handle?.close();
      if (error instanceof HttpError) throw error;
      throw new HttpError(404, `Media file is unavailable. Rescan the library. ${error instanceof Error ? error.message : ''}`);
    }
  }
  const server = createServer(async (request, response) => {
    try {
      const host = request.headers.host ?? '';
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) throw new HttpError(403, 'Only local host requests are allowed.');
      const origin = request.headers.origin;
      if (origin && origin !== `http://${host}` && !['http://127.0.0.1:5173', 'http://localhost:5173'].includes(origin)) {
        throw new HttpError(403, 'Cross-origin requests are not allowed.');
      }
      const url = new URL(request.url ?? '/', `http://${host}`);
      const path = url.pathname;
      const method = request.method;
      response.setHeader('X-Content-Type-Options', 'nosniff');
      await sessions.ready;
      if (method === 'POST' && path === '/api/sessions') {
        const data = await body(request);
        const client = sessionClient(data.client);
        json(response, 201, await sessions.start(text(data.partId, 'Part ID', 200), client, data.offset === undefined ? 0 : Number(data.offset))); return;
      }
      const sessionMatch = /^\/api\/sessions\/([a-f0-9-]{36})(?:\/(heartbeat|replace|stream|index\.m3u8|segment-\d{6}\.ts))?$/.exec(path);
      if (sessionMatch) {
        const [, id, action] = sessionMatch;
        const owner = text(request.headers['x-video-iq-owner'], 'Session owner token', 200);
        if (method === 'GET' && !action) { json(response, 200, sessions.status(id, owner)); return; }
        if (method === 'DELETE' && !action) { await sessions.stop(id, owner); json(response, 200, sessions.status(id, owner)); return; }
        if (method === 'POST' && action === 'heartbeat') {
          const data = await body(request);
          if (typeof data.playing !== 'boolean') throw new HttpError(400, 'playing must be a boolean.');
          sessions.heartbeat(id, owner, data.playing); json(response, 200, sessions.status(id, owner)); return;
        }
        if (method === 'POST' && action === 'replace') {
          const data = await body(request);
          json(response, 201, await sessions.replace(id, owner, Number(data.offset), sessionClient(data.client))); return;
        }
        if (['GET', 'HEAD'].includes(method ?? '') && action === 'stream') {
          await stream(sessions.authorizeDirect(id, owner), request, response); return;
        }
        if (['GET', 'HEAD'].includes(method ?? '') && action && (action === 'index.m3u8' || action.startsWith('segment-'))) {
          const handle = await sessions.asset(id, owner, action);
          const metadata = await handle.stat();
          response.writeHead(200, { 'Content-Type': action === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t', 'Content-Length': metadata.size, 'Cache-Control': 'no-store' });
          if (method === 'HEAD') { await handle.close(); response.end(); return; }
          const content = handle.createReadStream();
          content.on('error', (error) => { logger.error('Session output failed', error); response.destroy(); });
          response.on('close', () => content.destroy()); content.pipe(response); return;
        }
      }
      if (method === 'GET' && path === '/api/state') { json(response, 200, state()); return; }
      if (method === 'GET' && path === '/api/catalog') { json(response, 200, catalogState(db)); return; }
      const probeMatch = /^\/api\/parts\/([^/]+)\/probe$/.exec(path);
      if (method === 'POST' && probeMatch) {
        await body(request);
        try {
          const result = await probePart(db, decodeURIComponent(probeMatch[1]), { binary: options.probeBinary,
            limits: { timeoutMs: options.probeTimeoutMs ?? 15000, maxBytes: options.probeMaxBytes ?? 1048576 } });
          json(response, 200, result); return;
        } catch (error) { throw new HttpError(422, error instanceof Error ? error.message : String(error)); }
      }
      if (method === 'POST' && path === '/api/catalog') {
        const data = await body(request);
        try {
          let id: string | undefined;
          switch (data.action) {
            case 'add-item':
              id = addItem(db, { libraryId: text(data.libraryId, 'Library ID', 200), type: text(data.type, 'Item type'), title: text(data.title, 'Title', 200), parentId: data.parentId === undefined ? undefined : text(data.parentId, 'Parent ID', 200), ordinal: data.ordinal === undefined ? undefined : Number(data.ordinal) }); break;
            case 'add-version': id = addVersion(db, text(data.itemId, 'Item ID', 200), text(data.label, 'Version label', 200)); break;
            case 'add-location': id = await addLocation(db, text(data.libraryId, 'Library ID', 200), text(data.path, 'Folder path', 4096)); break;
            case 'attach-part': attachPart(db, text(data.mediaId, 'Media ID', 200), text(data.versionId, 'Version ID', 200), Number(data.ordinal)); break;
            case 'move-part': await reconcileMove(db, text(data.mediaId, 'Media ID', 200), text(data.locationId, 'Location ID', 200), text(data.path, 'Relative path', 4096)); break;
            default: throw new HttpError(400, 'Unknown catalog operation.');
          }
          json(response, 200, { id, catalog: catalogState(db) }); return;
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      }
      if (method === 'PUT' && path === '/api/settings') {
        const data = await body(request);
        db.prepare('UPDATE settings SET server_name=? WHERE id=1').run(text(data.serverName, 'Server name'));
        json(response, 200, state()); return;
      }
      if (method === 'POST' && path === '/api/libraries') {
        const data = await body(request);
        const name = text(data.name, 'Library name');
        const kind = text(data.kind, 'Library type');
        if (!['Movies', 'Shows', 'Videos'].includes(kind)) throw new HttpError(400, 'Choose Movies, Shows, or Videos.');
        const folder = await directory(data.path);
        if (db.prepare('SELECT id FROM libraries WHERE path=?').get(folder)) throw new HttpError(409, 'This folder is already configured.');
        const id = randomUUID();
        db.prepare('INSERT INTO libraries(id,name,path,kind) VALUES(?,?,?,?)').run(id, name, folder, kind);
        db.prepare('INSERT INTO library_locations VALUES(?,?,?)').run(`location:${id}`, id, folder);
        startScan(getLibrary(id));
        json(response, 201, state()); return;
      }
      if (method === 'POST' && path === '/api/demo') {
        const data = await body(request);
        if (typeof data.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean.');
        const current = db.prepare('SELECT id FROM libraries WHERE demo=1').get();
        if (!data.enabled && current) {
          if (scans.has(String(current.id))) throw new HttpError(409, 'Wait for the demo scan to finish.');
          db.prepare('DELETE FROM libraries WHERE id=?').run(current.id!);
        } else if (data.enabled && !current) {
          const folder = await directory(options.demoRoot);
          if (db.prepare('SELECT id FROM libraries WHERE path=?').get(folder)) throw new HttpError(409, 'Demo folder is already configured as a library.');
          const id = randomUUID();
          db.prepare('INSERT INTO libraries(id,name,path,kind,demo) VALUES(?,?,?,?,1)').run(id, 'Optional demo', folder, 'Videos');
          db.prepare('INSERT INTO library_locations VALUES(?,?,?)').run(`location:${id}`, id, folder);
          startScan(getLibrary(id));
        }
        json(response, 200, state()); return;
      }
      const scanMatch = /^\/api\/libraries\/([a-f0-9-]+)\/scan$/.exec(path);
      if (method === 'POST' && scanMatch) { await body(request); startScan(getLibrary(scanMatch[1])); json(response, 202, state()); return; }
      const libraryMatch = /^\/api\/libraries\/([a-f0-9-]+)$/.exec(path);
      if (method === 'DELETE' && libraryMatch) {
        await body(request);
        getLibrary(libraryMatch[1]);
        if (scans.has(libraryMatch[1])) throw new HttpError(409, 'Wait for this scan to finish.');
        db.prepare('DELETE FROM libraries WHERE id=?').run(libraryMatch[1]);
        json(response, 200, state()); return;
      }
      const progressMatch = /^\/api\/media\/([a-f0-9]{64})\/progress$/.exec(path);
      if (method === 'PUT' && progressMatch) {
        const data = await body(request);
        if (!db.prepare('SELECT id FROM media WHERE id=?').get(progressMatch[1])) throw new HttpError(404, 'Media not found.');
        if (typeof data.seconds !== 'number' || !Number.isFinite(data.seconds) || data.seconds < 0 ||
          typeof data.duration !== 'number' || !Number.isFinite(data.duration) || data.duration <= 0 ||
          data.seconds > data.duration || typeof data.completed !== 'boolean') throw new HttpError(400, 'Invalid watch progress.');
        const updatedAt = new Date().toISOString();
        db.exec('BEGIN IMMEDIATE');
        try {
        db.prepare(`INSERT INTO progress VALUES(?,?,?,?,?) ON CONFLICT(media_id) DO UPDATE SET
          seconds=excluded.seconds, duration=excluded.duration, completed=excluded.completed, updated_at=excluded.updated_at`)
          .run(progressMatch[1], data.seconds, data.duration, data.completed ? 1 : 0, updatedAt);
        saveItemWatch(db, progressMatch[1], data.seconds, data.duration, data.completed, updatedAt);
        db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        json(response, 200, { saved: true }); return;
      }
      const streamMatch = /^\/api\/media\/([a-f0-9]{64})\/stream$/.exec(path);
      if (['GET', 'HEAD'].includes(method ?? '') && streamMatch) { await stream(streamMatch[1], request, response); return; }
      if (path.startsWith('/api/')) throw new HttpError(404, 'API route not found.');
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
      let decoded;
      try { decoded = decodeURIComponent(path); } catch { throw new HttpError(400, 'Invalid URL encoding.'); }
      const file = resolve(options.frontendDir, `.${decoded}`);
      if (!inside(resolve(options.frontendDir), file) && file !== resolve(options.frontendDir)) throw new HttpError(403, 'Invalid asset path.');
      const target = path === '/' ? join(options.frontendDir, 'index.html') : file;
      let asset;
      try {
        const canonical = await realpath(target);
        if (!inside(await realpath(options.frontendDir), canonical)) throw new HttpError(403, 'Invalid asset path.');
        asset = await open(canonical, 'r');
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(404, 'Asset not found. Run npm run build before starting the production UI.');
      }
      const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.txt': 'text/plain', '.mp4': 'video/mp4' };
      response.writeHead(200, { 'Content-Type': types[extname(target)] ?? 'application/octet-stream' });
      if (method === 'HEAD') { await asset.close(); response.end(); return; }
      const content = asset.createReadStream();
      content.on('error', (error) => { logger.error('Asset stream failed', error); response.destroy(); });
      response.on('close', () => content.destroy());
      content.pipe(response);
    } catch (error) {
      if (response.headersSent) { logger.error('Request failed after headers', error); response.destroy(); return; }
      if (error instanceof HttpError || error instanceof SessionError) json(response, error.status, { error: error.message });
      else { logger.error('Request failed', error); json(response, 500, { error: 'Internal server error. Check the server log.' }); }
    }
  });
  return {
    server,
    async close() {
      if (server.listening) await new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done()));
      await Promise.all(scans.values());
      await sessions.close();
      db.close();
    },
  };
}
