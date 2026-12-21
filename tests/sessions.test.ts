// @vitest-environment node
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../server/migrations';
import { mapLegacyMedia } from '../server/catalog';
import { probePart } from '../server/probe';
import { createSessionWorker, defaultLimits, ffmpegLauncher, type SessionLauncher, type SessionLimits } from '../server/sessions';

let root: string;
let db: DatabaseSync;
let worker: ReturnType<typeof createSessionWorker> | undefined;
const client = { containers: ['mp4'], videoCodecs: ['h264'], audioCodecs: ['aac'], hls: true };
const remuxClient = { ...client, containers: [] };
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'video-iq-sessions-')));
  await mkdir(join(root, 'media'));
  await writeFile(join(root, 'media', 'file.mp4'), 'owned test media');
  db = openDatabase(join(root, 'db.sqlite')).db;
  db.prepare('INSERT INTO libraries(id,name,path,kind) VALUES(?,?,?,?)').run('library', 'Test', join(root, 'media'), 'Movies');
  db.prepare('INSERT INTO library_locations VALUES(?,?,?)').run('location:library', 'library', join(root, 'media'));
  db.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?,?)').run('part', 'library', 'file.mp4', 'Fixture', '.mp4', 16, 1, 1);
  mapLegacyMedia(db, 'part');
  await probePart(db, 'part', { run: async () => JSON.stringify({ format: { duration: '30', format_name: 'mov,mp4' },
    streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }, { index: 1, codec_type: 'audio', codec_name: 'aac' }] }) });
});
afterEach(async () => { await worker?.close(); worker = undefined; db.close(); await rm(root, { recursive: true, force: true }); });
function boot(options: { launch?: SessionLauncher; limits?: SessionLimits; now?: () => number } = {}) {
  worker = createSessionWorker(db, { cacheDir: join(root, 'cache'), ...options }); return worker;
}
function mockJob() {
  let complete!: (result: { code: number | null; error?: string }) => void;
  const exited = new Promise<{ code: number | null; error?: string }>((done) => { complete = done; });
  const stop = vi.fn(async () => { complete({ code: 0 }); await exited; });
  return { exited, stop, complete };
}
async function manifest(id: string, bytes = 4) {
  await writeFile(join(root, 'cache', `session-${id}`, 'index.m3u8'), '#EXTM3U\nsegment-000000.ts\n');
  await writeFile(join(root, 'cache', `session-${id}`, 'segment-000000.ts'), Buffer.alloc(bytes));
}
describe('owned bounded delivery sessions', () => {
  it('admits direct play, checks ownership, persists playing/stopped and refuses excess concurrency', async () => {
    const current = boot({ limits: { ...defaultLimits, concurrency: 1 } });
    const session = await current.start('part', client);
    expect(session).toMatchObject({ state: 'ready', mode: 'direct-play' });
    expect(() => current.status(session.id, 'foreign')).toThrow('another owner');
    expect(() => current.authorizeDirect(session.id, 'foreign')).toThrow('another owner');
    await expect(current.start('part', client)).rejects.toMatchObject({ status: 429 });
    expect(current.authorizeDirect(session.id, session.ownerToken)).toBe('part');
    expect(current.status(session.id, session.ownerToken).state).toBe('playing');
    await current.stop(session.id, session.ownerToken);
    expect(current.status(session.id, session.ownerToken).state).toBe('stopped');
    expect(() => current.heartbeat(session.id, session.ownerToken)).toThrow('ended');
    expect(db.prepare('SELECT owner_hash FROM playback_sessions').get()?.owner_hash).not.toBe(session.ownerToken);
  });
  it('requires known codecs, current probe evidence and truthful supported delivery prerequisites', async () => {
    const current = boot();
    await expect(current.start('part', { ...client, videoCodecs: [], hls: false })).rejects.toThrow('HLS');
    await expect(current.start('part', { ...client, videoCodecs: [] })).rejects.toThrow('Transcoding profiles');
    expect(db.prepare('SELECT state,error FROM playback_sessions').get()).toMatchObject({ state: 'failed' });
    db.prepare("UPDATE media_streams SET codec=NULL WHERE type='video'").run();
    await expect(current.start('part', client)).rejects.toThrow('unknown');
    db.prepare("UPDATE media_parts SET probe_status='failed'").run();
    await expect(current.start('part', client)).rejects.toThrow('probe');
  });
  it('prepares remux output, protects assets, replaces seek sessions and reaps only owned jobs', async () => {
    const jobs: ReturnType<typeof mockJob>[] = [];
    const launch: SessionLauncher = vi.fn(() => { const job = mockJob(); jobs.push(job); return job; });
    const current = boot({ launch });
    const first = await current.start('part', remuxClient);
    expect(first).toMatchObject({ state: 'preparing', mode: 'direct-stream' });
    await expect(current.asset(first.id, first.ownerToken, 'index.m3u8')).rejects.toThrow('not ready');
    await manifest(first.id); await current.poll();
    expect(current.status(first.id, first.ownerToken).state).toBe('ready');
    await expect(current.replace(first.id, first.ownerToken, -1, remuxClient)).rejects.toThrow('nonnegative');
    expect(jobs[0].stop).not.toHaveBeenCalled();
    await expect(current.asset(first.id, first.ownerToken, '../outside')).rejects.toThrow('Invalid');
    await expect(current.asset(first.id, 'foreign', 'index.m3u8')).rejects.toThrow('another owner');
    const output = await current.asset(first.id, first.ownerToken, 'index.m3u8');
    try { expect(await output.readFile('utf8')).toContain('#EXTM3U'); } finally { await output.close(); }
    const replacement = await current.replace(first.id, first.ownerToken, 8, remuxClient);
    expect(jobs[0].stop).toHaveBeenCalledTimes(1);
    expect(jobs[1].stop).not.toHaveBeenCalled();
    expect(replacement).toMatchObject({ offset: 8, state: 'preparing' });
    await expect(stat(join(root, 'cache', `session-${first.id}`))).rejects.toMatchObject({ code: 'ENOENT' });
    await current.stop(replacement.id, replacement.ownerToken);
    expect(jobs[1].stop).toHaveBeenCalledTimes(1);
  });
  it.each(['startup', 'idle', 'lifetime'])('expires or fails an owned job at the finite %s threshold', async (kind) => {
    let clock = 100;
    const job = mockJob();
    const limits = { ...defaultLimits, startupMs: 10, idleMs: 100, lifetimeMs: 200 };
    const current = boot({ launch: () => job, limits, now: () => clock });
    const session = await current.start('part', remuxClient);
    if (kind !== 'startup') { await manifest(session.id); await current.poll(); }
    clock += kind === 'startup' ? 11 : kind === 'idle' ? 101 : 201;
    await current.poll();
    expect(current.status(session.id, session.ownerToken).state).toBe(kind === 'startup' ? 'failed' : 'expired');
    expect(job.stop).toHaveBeenCalledTimes(1);
  });
  it('reports process failures, output caps and aggregate cache limits, retaining foreign files', async () => {
    const jobs: ReturnType<typeof mockJob>[] = [];
    const current = boot({ limits: { ...defaultLimits, outputBytes: 250, cacheBytes: 300 }, launch: () => { const job = mockJob(); jobs.push(job); return job; } });
    await current.ready;
    await writeFile(join(root, 'cache', 'foreign.txt'), 'retain');
    const first = await current.start('part', remuxClient);
    jobs[0].complete({ code: 1, error: 'Synthetic process failure' });
    await vi.waitFor(() => expect(current.status(first.id, first.ownerToken)).toMatchObject({ state: 'failed', error: 'Synthetic process failure' }));
    const second = await current.start('part', remuxClient);
    await manifest(second.id, 300); await current.poll();
    expect(current.status(second.id, second.ownerToken).error).toContain('output limit');
    const third = await current.start('part', remuxClient);
    const fourth = await current.start('part', remuxClient);
    await manifest(third.id, 110); await manifest(fourth.id, 110); await current.poll();
    expect(current.status(third.id, third.ownerToken).error).toContain('cache budget');
    expect(current.status(fourth.id, fourth.ownerToken).state).toBe('failed');
    expect(await readFile(join(root, 'cache', 'foreign.txt'), 'utf8')).toBe('retain');
  });
  it('reconciles restart without resurrecting jobs and only removes matching owned orphan caches', async () => {
    const id = '12345678-1234-1234-1234-123456789abc';
    db.prepare('INSERT INTO playback_sessions VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, 'hash', 'part', 'direct-stream', 'playing', 1, 1, 1, 0, null);
    await mkdir(join(root, 'cache', `session-${id}`), { recursive: true });
    await writeFile(join(root, 'cache', `session-${id}`, '.owner'), id);
    await writeFile(join(root, 'cache', `session-${id}`, 'segment-000000.ts'), 'orphan');
    await mkdir(join(root, 'cache', 'foreign-directory'));
    const launch = vi.fn(() => mockJob());
    const current = boot({ launch }); await current.ready;
    expect(db.prepare('SELECT state,error FROM playback_sessions').get()).toMatchObject({ state: 'failed', error: expect.stringContaining('interrupted') });
    expect(launch).not.toHaveBeenCalled();
    await expect(stat(join(root, 'cache', `session-${id}`))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(join(root, 'cache', 'foreign-directory'))).isDirectory()).toBe(true);
  });
  it('refuses source traversal before launch and output symlinks before serving', async () => {
    const launch = vi.fn(() => mockJob());
    const current = boot({ launch });
    db.prepare("UPDATE media_parts SET relative_path='../outside.mp4'").run();
    await expect(current.start('part', remuxClient)).rejects.toThrow('escapes');
    expect(launch).not.toHaveBeenCalled();
    db.prepare("UPDATE media_parts SET relative_path='file.mp4'").run();
    const session = await current.start('part', remuxClient);
    await manifest(session.id); await current.poll();
    await rm(join(root, 'cache', `session-${session.id}`, 'segment-000000.ts'));
    await symlink(join(root, 'media', 'file.mp4'), join(root, 'cache', `session-${session.id}`, 'segment-000000.ts'));
    await expect(current.asset(session.id, session.ownerToken, 'segment-000000.ts')).rejects.toThrow('Invalid');
  });
  it('rejects invalid limits and stops every owned job on shutdown', async () => {
    expect(() => boot({ limits: { ...defaultLimits, concurrency: NaN } })).toThrow('Invalid');
    expect(() => boot({ limits: { ...defaultLimits, cacheBytes: 1 } })).toThrow('inconsistent');
    const jobs = [mockJob(), mockJob()]; let index = 0;
    const current = boot({ launch: () => jobs[index++] });
    await current.start('part', remuxClient); await current.start('part', remuxClient);
    await current.close();
    expect(jobs.every((job) => job.stop.mock.calls.length === 1)).toBe(true);
    await expect(current.start('part', client)).rejects.toThrow('stopped');
  });
  it('rejects a file changed since probing and bounds retained session history', async () => {
    const current = boot();
    await writeFile(join(root, 'media', 'file.mp4'), 'different longer media');
    await expect(current.start('part', client)).rejects.toThrow('Source changed');
    expect(db.prepare('SELECT probe_status FROM media_parts').get()?.probe_status).toBe('not-probed');
    await probePart(db, 'part', { run: async () => JSON.stringify({ format: { duration: '30', format_name: 'mp4' }, streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }] }) });
    const insert = db.prepare('INSERT INTO playback_sessions VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (let index = 0; index < 999; index++) insert.run(`history-${index}`, 'hash', 'part', 'direct-play', 'stopped', Date.now(), Date.now(), Date.now(), 0, null);
    await expect(current.start('part', client)).rejects.toMatchObject({ status: 429 });
  });
});
describe('owned process guardian', () => {
  it('reports unavailable executable and bounded log failure without installing tools', async () => {
    const missing = ffmpegLauncher(join(root, 'missing'))({ mode: 'direct-stream', fd: 0, output: root, offset: 0, logBytes: 1000 });
    expect(await missing.exited).toMatchObject({ code: 1, error: expect.stringContaining('unavailable') });
    await missing.stop();
    const noisy = ffmpegLauncher(process.execPath)({ mode: 'direct-stream', fd: 0, output: root, offset: 0, logBytes: 1 });
    expect(await noisy.exited).toMatchObject({ error: 'Worker log limit exceeded.' });
    await noisy.stop();
  });
  it('reaps the owned mock process when its parent IPC disconnects', async () => {
    const guardian = fork(new URL('../server/ffmpeg-job.ts', import.meta.url), [process.execPath, JSON.stringify(['-e', 'setInterval(()=>{},10000)'])],
      { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'ignore', 'pipe', 0, 'ipc'] });
    const exited = new Promise<number | null>((done) => guardian.once('exit', done));
    let pid: number | undefined;
    try {
      pid = await new Promise<number>((done, reject) => {
        guardian.once('error', reject);
        guardian.once('message', (message: unknown) => {
          if (!message || typeof message !== 'object' || !('pid' in message) || typeof message.pid !== 'number') { reject(new Error('Expected owned child PID')); return; }
          done(message.pid);
        });
      });
      guardian.disconnect();
      expect(await exited).toBe(0);
      expect(() => process.kill(pid!, 0)).toThrow();
    } finally { guardian.kill('SIGTERM'); await exited; }
  });
});
