// @vitest-environment node
import { mkdtemp, mkdir, writeFile, rm, symlink, rename, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApplication, parseRange } from '../server/app';

let fixture: string;
let folder: string;
let app: ReturnType<typeof createApplication>;
let url: string;
async function boot() {
  app = createApplication({ dataDir: join(fixture, 'data'), demoRoot: folder, frontendDir: join(fixture, 'dist') });
  await new Promise<void>((done) => app.server.listen(0, '127.0.0.1', done));
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected HTTP port');
  url = `http://127.0.0.1:${address.port}`;
}
async function request(path: string, method = 'GET', data?: unknown) {
  return fetch(url + path, { method, headers: data === undefined ? {} : { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
}
async function state() { return (await request('/api/state')).json(); }
async function scanFinished() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = await state();
    if (!current.libraries.some((library: { scan_status: string }) => library.scan_status === 'scanning')) return current;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error('Scan did not finish');
}
async function configure() {
  expect((await request('/api/libraries', 'POST', { name: 'My films', kind: 'Movies', path: folder })).status).toBe(201);
  return scanFinished();
}
beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'video-iq-test-'));
  folder = join(fixture, 'films');
  await mkdir(folder);
  await mkdir(join(fixture, 'dist'));
  await writeFile(join(fixture, 'dist', 'index.html'), '<h1>Local UI</h1>');
  await writeFile(join(folder, 'First.Film.mp4'), '0123456789');
  await boot();
});
afterEach(async () => { await app.close(); await rm(fixture, { recursive: true, force: true }); });

describe('SQLite configuration and catalog', () => {
  it('creates an owned session, streams ranges, rejects foreign access and reconciles restart', async () => {
    const current = await configure();
    const id = current.media[0].id;
    const db = new DatabaseSync(join(fixture, 'data', 'video-iq.sqlite'));
    const metadata = await stat(join(folder, 'First.Film.mp4'));
    db.prepare("UPDATE media_parts SET probe_status='ready',container='mp4',duration=10,probe_bytes=?,probe_modified_at=? WHERE id=?").run(metadata.size, metadata.mtimeMs, id);
    db.prepare('INSERT INTO media_streams(id,part_id,stream_index,type,codec) VALUES(?,?,0,?,?)').run('video', id, 'video', 'h264');
    db.close();
    const response = await request('/api/sessions', 'POST', { partId: id, client: { containers: ['mp4'], videoCodecs: ['h264'], audioCodecs: [], hls: false } });
    expect(response.status).toBe(201);
    const session = await response.json();
    expect(session).toMatchObject({ state: 'ready', mode: 'direct-play' });
    const path = `/api/sessions/${session.id}`;
    expect((await fetch(url + path, { headers: { 'X-Video-IQ-Owner': 'foreign' } })).status).toBe(403);
    const stream = await fetch(url + path + '/stream', { headers: { 'X-Video-IQ-Owner': session.ownerToken, Range: 'bytes=2-5' } });
    expect(stream.status).toBe(206); expect(await stream.text()).toBe('2345');
    await app.close(); await boot();
    const restarted = await fetch(url + path, { headers: { 'X-Video-IQ-Owner': session.ownerToken } });
    expect(await restarted.json()).toMatchObject({ state: 'stopped', error: 'Server shutdown.' });
    expect((await request('/api/sessions', 'POST', { partId: id, client: {} })).status).toBe(400);
  });
  it('scans additional locations and preserves normalized item/watch identity after explicit move and rescan', async () => {
    const current = await configure();
    const first = current.media[0];
    await request(`/api/media/${first.id}/progress`, 'PUT', { seconds: 4, duration: 10, completed: false });
    const second = join(fixture, 'second-location');
    await mkdir(second);
    const locationResponse = await request('/api/catalog', 'POST', { action: 'add-location', libraryId: current.libraries[0].id, path: second });
    expect(locationResponse.status).toBe(200);
    const location = (await locationResponse.json()).id;
    await rename(join(folder, 'First.Film.mp4'), join(second, 'Moved.mp4'));
    expect((await request('/api/catalog', 'POST', { action: 'move-part', mediaId: first.id, locationId: location, path: 'Moved.mp4' })).status).toBe(200);
    await writeFile(join(second, 'Another.webm'), 'another');
    await request(`/api/libraries/${current.libraries[0].id}/scan`, 'POST', {});
    const rescanned = await scanFinished();
    expect(rescanned.libraries[0].scan_status).toBe('ready');
    expect(rescanned.media).toHaveLength(2);
    expect(rescanned.media.find((item: { id: string }) => item.id === first.id).seconds).toBe(4);
    const catalog = await (await request('/api/catalog')).json();
    expect(catalog.parts.find((part: { id: string }) => part.id === first.id)).toMatchObject({ relative_path: 'Moved.mp4', location_id: location });
    expect(catalog.watch.find((watch: { item_id: string }) => watch.item_id === `item:${first.id}`).seconds).toBe(4);
    expect(await (await request(`/api/media/${first.id}/stream`)).text()).toBe('0123456789');
  });
  it('persists settings, libraries, catalog and progress across server restart', async () => {
    expect((await state()).libraries).toEqual([]);
    await request('/api/settings', 'PUT', { serverName: 'Living room' });
    const current = await configure();
    const media = current.media[0];
    expect(media.title).toBe('First Film');
    expect((await request(`/api/media/${media.id}/progress`, 'PUT', { seconds: 4, duration: 10, completed: false })).status).toBe(200);
    await app.close();
    await boot();
    const restored = await state();
    expect(restored.settings.serverName).toBe('Living room');
    expect(restored.libraries[0].name).toBe('My films');
    expect(restored.media[0]).toMatchObject({ id: media.id, seconds: 4, duration: 10, completed: 0 });
    expect((await readFile(join(fixture, 'data', 'video-iq.sqlite'))).subarray(0, 15).toString()).toBe('SQLite format 3');
  });
  it('rejects invalid configuration and progress without mutating settings', async () => {
    expect((await fetch(url + '/api/libraries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' })).status).toBe(400);
    expect((await fetch(url + '/api/libraries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'a'.repeat(40000) }) })).status).toBe(413);
    for (const path of ['relative/path', '/', join(fixture, 'missing'), join(folder, 'First.Film.mp4')]) {
      expect((await request('/api/libraries', 'POST', { name: 'Bad', kind: 'Movies', path })).status).toBe(400);
    }
    expect((await request('/api/settings', 'PUT', { serverName: ' ' })).status).toBe(400);
    expect((await request('/api/libraries', 'POST', { name: 'Bad', kind: 'Invented', path: folder })).status).toBe(400);
    const current = await configure();
    expect((await request('/api/libraries', 'POST', { name: 'Duplicate', kind: 'Movies', path: folder })).status).toBe(409);
    for (const progress of [{ seconds: -1, duration: 10, completed: false }, { seconds: 20, duration: 10, completed: false }, { seconds: 0, duration: 0, completed: false }, { seconds: 2, duration: 10, completed: 'yes' }]) {
      expect((await request(`/api/media/${current.media[0].id}/progress`, 'PUT', progress)).status).toBe(400);
    }
    expect((await state()).settings.serverName).toBe('My Video-IQ');
  });
  it('scans recursively, catalogs unsupported files, reports symlinks and preserves progress on rescan', async () => {
    await mkdir(join(folder, 'Season 1'));
    await writeFile(join(folder, 'Season 1', 'Episode.webm'), 'webm');
    await writeFile(join(folder, 'Archive.mkv'), 'unsupported');
    await writeFile(join(folder, 'notes.txt'), 'not media');
    await writeFile(join(fixture, 'private.mp4'), 'private');
    await symlink(join(fixture, 'private.mp4'), join(folder, 'link.mp4'));
    const current = await configure();
    expect(current.media).toHaveLength(3);
    expect(current.libraries[0].scan_status).toBe('errors');
    expect(current.libraries[0].errors.join(' ')).toContain('Skipped symbolic link');
    expect(current.media.find((item: { extension: string }) => item.extension === '.mkv').supported).toBe(0);
    const first = current.media.find((item: { extension: string }) => item.extension === '.mp4');
    await request(`/api/media/${first.id}/progress`, 'PUT', { seconds: 4, duration: 10, completed: false });
    await rm(join(folder, 'link.mp4'));
    await rm(join(folder, 'Season 1', 'Episode.webm'));
    await request(`/api/libraries/${current.libraries[0].id}/scan`, 'POST', {});
    const updated = await scanFinished();
    expect(updated.media).toHaveLength(2);
    expect(updated.media.find((item: { id: string }) => item.id === first.id).seconds).toBe(4);
    await rename(folder, folder + '-moved');
    await request(`/api/libraries/${current.libraries[0].id}/scan`, 'POST', {});
    const failed = await scanFinished();
    expect(failed.libraries[0].scan_status).toBe('errors');
    expect(failed.media).toHaveLength(2);
  });
  it('makes demo opt-in and removes only catalog entries, never source files', async () => {
    expect((await state()).media).toHaveLength(0);
    await request('/api/demo', 'POST', { enabled: true });
    const demo = await scanFinished();
    expect(demo.libraries[0].demo).toBe(true);
    await request('/api/demo', 'POST', { enabled: false });
    expect((await state()).media).toHaveLength(0);
    const current = await configure();
    await request(`/api/libraries/${current.libraries[0].id}`, 'DELETE', {});
    expect((await state()).libraries).toHaveLength(0);
    expect(await readFile(join(folder, 'First.Film.mp4'), 'utf8')).toBe('0123456789');
  });
});

describe('safe local streaming', () => {
  it('streams bytes, open ranges, suffixes and HEAD with correct lengths', async () => {
    const current = await configure();
    const path = `/api/media/${current.media[0].id}/stream`;
    const all = await request(path);
    expect(all.status).toBe(200);
    expect(all.headers.get('accept-ranges')).toBe('bytes');
    expect(await all.text()).toBe('0123456789');
    for (const [range, expected, contentRange] of [['bytes=2-5', '2345', 'bytes 2-5/10'], ['bytes=7-', '789', 'bytes 7-9/10'], ['bytes=-3', '789', 'bytes 7-9/10'], ['bytes=8-50', '89', 'bytes 8-9/10']]) {
      const response = await fetch(url + path, { headers: { Range: range } });
      expect(response.status).toBe(206);
      expect(response.headers.get('content-range')).toBe(contentRange);
      expect(response.headers.get('content-length')).toBe(String(expected.length));
      expect(await response.text()).toBe(expected);
    }
    const head = await fetch(url + path, { method: 'HEAD', headers: { Range: 'bytes=1-3' } });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-length')).toBe('3');
    expect(await head.text()).toBe('');
    for (const range of ['bytes=20-', 'bytes=4-2', 'bytes=-0', 'bytes=0-1,3-4', 'nonsense']) {
      const response = await fetch(url + path, { headers: { Range: range } });
      expect(response.status).toBe(416);
      expect(response.headers.get('content-range')).toBe('bytes */10');
    }
  });
  it('rejects traversal, replaced symlinks, unsupported formats, remote origins and hostile Host headers', async () => {
    await writeFile(join(folder, 'Archive.mkv'), 'unsupported');
    const current = await configure();
    const first = current.media.find((item: { extension: string }) => item.extension === '.mp4');
    const unsupported = current.media.find((item: { extension: string }) => item.extension === '.mkv');
    expect((await request(`/api/media/${unsupported.id}/stream`)).status).toBe(415);
    expect((await request('/api/media/..%2fprivate.mp4/stream')).status).toBe(404);
    expect((await fetch(url + '/api/state', { headers: { Origin: 'https://attacker.example' } })).status).toBe(403);
    const hostileHost = await new Promise<number | undefined>((done, reject) => {
      const req = httpRequest(url + '/api/state', { headers: { Host: 'attacker.example' } }, (response) => {
        response.resume(); done(response.statusCode);
      });
      req.on('error', reject); req.end();
    });
    expect(hostileHost).toBe(403);
    expect((await fetch(url + '/api/settings', { method: 'PUT', body: '{}', headers: { 'Content-Type': 'text/plain' } })).status).toBe(415);
    await writeFile(join(fixture, 'private.mp4'), 'private');
    await rm(join(folder, 'First.Film.mp4'));
    await symlink(join(fixture, 'private.mp4'), join(folder, 'First.Film.mp4'));
    expect((await request(`/api/media/${first.id}/stream`)).status).toBe(403);
    const db = new DatabaseSync(join(fixture, 'data', 'video-iq.sqlite'));
    db.prepare('UPDATE media SET relative_path=? WHERE id=?').run('../private.mp4', first.id);
    db.prepare('UPDATE media_parts SET relative_path=? WHERE legacy_media_id=?').run('../private.mp4', first.id);
    db.close();
    expect((await request(`/api/media/${first.id}/stream`)).status).toBe(403);
  });
  it('serves the production UI and reports missing assets and deleted files', async () => {
    expect(await (await request('/')).text()).toContain('Local UI');
    expect((await request('/missing.css')).status).toBe(404);
    const current = await configure();
    await rm(join(folder, 'First.Film.mp4'));
    const missing = await request(`/api/media/${current.media[0].id}/stream`);
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toContain('Rescan');
  });
  it('rejects unsafe numeric and empty-file ranges', () => {
    expect(() => parseRange('bytes=9007199254740993-', 10)).toThrow();
    expect(() => parseRange('bytes=0-', 0)).toThrow();
    expect(parseRange('bytes=-50', 10)).toEqual({ start: 0, end: 9 });
  });
});

describe('server entry point', () => {
  it('starts with an isolated SQLite directory and shuts down gracefully', async () => {
    const reservation = createServer();
    await new Promise<void>((done) => reservation.listen(0, '127.0.0.1', done));
    const address = reservation.address();
    if (!address || typeof address === 'string') throw new Error('Expected HTTP port');
    const port = address.port;
    await new Promise<void>((done) => reservation.close(() => done()));
    const child = spawn(process.execPath, ['--experimental-strip-types', 'server/index.ts'], {
      cwd: process.cwd(), env: { ...process.env, VIDEO_IQ_PORT: String(port), VIDEO_IQ_DATA_DIR: join(fixture, 'cli-data') },
    });
    const exit = new Promise<number | null>((done) => child.on('exit', done));
    try {
      await new Promise<void>((done, reject) => {
        const timer = setTimeout(() => reject(new Error('Server startup timed out')), 4000);
        child.stdout.on('data', (chunk) => {
          if (String(chunk).includes('Video-IQ local server:')) { clearTimeout(timer); done(); }
        });
        child.on('error', (error) => { clearTimeout(timer); reject(error); });
        child.on('exit', () => { clearTimeout(timer); reject(new Error('Server exited before readiness')); });
      });
      const response = await fetch(`http://127.0.0.1:${port}/api/state`);
      expect(response.status).toBe(200);
      expect((await response.json()).libraries).toEqual([]);
      child.kill('SIGTERM');
      expect(await exit).toBe(0);
      expect((await readFile(join(fixture, 'cli-data', 'video-iq.sqlite'))).subarray(0, 15).toString()).toBe('SQLite format 3');
    } finally { if (child.exitCode === null) child.kill('SIGTERM'); }
  });
  it('fails explicitly for an invalid port before creating any runtime', async () => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'server/index.ts'], {
      cwd: process.cwd(), env: { ...process.env, VIDEO_IQ_PORT: 'not-a-port', VIDEO_IQ_DATA_DIR: join(fixture, 'cli-data') },
    });
    let error = '';
    child.stderr.on('data', (chunk) => { error += String(chunk); });
    const code = await new Promise<number | null>((done) => child.on('exit', done));
    expect(code).not.toBe(0);
    expect(error).toContain('VIDEO_IQ_PORT must be an integer');
  });
  it.each([
    { VIDEO_IQ_STREAM_CONCURRENCY: '0' },
    { VIDEO_IQ_STREAM_CACHE_BYTES: '1' },
  ])('rejects invalid streaming configuration before initializing SQLite: %j', async (settings) => {
    const dataDir = join(fixture, 'invalid-stream-data');
    const child = spawn(process.execPath, ['--experimental-strip-types', 'server/index.ts'], {
      cwd: process.cwd(), env: { ...process.env, VIDEO_IQ_DATA_DIR: dataDir, ...settings },
    });
    let error = '';
    child.stderr.on('data', (chunk) => { error += String(chunk); });
    expect(await new Promise<number | null>((done) => child.on('exit', done))).not.toBe(0);
    expect(error).toMatch(/streaming limit|Streaming resource limits/);
    await expect(stat(join(dataDir, 'video-iq.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
