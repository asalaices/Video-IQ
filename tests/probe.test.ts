// @vitest-environment node
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../server/migrations';
import { mapLegacyMedia } from '../server/catalog';
import { parseProbe, probePart, ProbeError, runProbe } from '../server/probe';

let root: string;
let db: DatabaseSync;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'video-iq-probe-')));
  const folder = join(root, 'media'); await mkdir(folder);
  await writeFile(join(folder, 'file.mp4'), 'authorized fixture');
  db = openDatabase(join(root, 'db.sqlite')).db;
  db.prepare('INSERT INTO libraries(id,name,path,kind) VALUES(?,?,?,?)').run('library', 'Test', folder, 'Movies');
  db.prepare('INSERT INTO library_locations VALUES(?,?,?)').run('location:library', 'library', folder);
  db.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?,?)').run('part', 'library', 'file.mp4', 'Fixture', '.mp4', 18, 1, 1);
  mapLegacyMedia(db, 'part');
});
afterEach(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
const fixture = {
  format: { duration: '30.5', format_name: 'mov,mp4', bit_rate: '1024000' },
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', width: 640, height: 360, disposition: { default: 1, forced: 0 } },
    { index: 1, codec_type: 'audio', codec_name: 'aac', tags: { language: 'eng' }, disposition: { default: 1, forced: 0 } },
    { index: 2, codec_type: 'audio', codec_name: 'aac', tags: { language: 'spa' }, disposition: { default: 0, forced: 0 } },
    { index: 3, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng' }, disposition: { default: 0, forced: 1 } },
  ],
};
describe('bounded optional media probing', () => {
  it('persists real indexes, codecs, dimensions, languages and subtitle flags via safe descriptor input', async () => {
    const runner = vi.fn(async () => JSON.stringify(fixture));
    const result = await probePart(db, 'part', { run: runner });
    expect(result.duration).toBe(30.5);
    expect(runner).toHaveBeenCalledWith('ffprobe', expect.arrayContaining(['-protocol_whitelist', 'file,pipe', '/dev/fd/3']), expect.any(Number), { timeoutMs: 15000, maxBytes: 1048576 });
    expect(db.prepare('SELECT probe_status,duration,container,bitrate FROM media_parts').get()).toEqual({ probe_status: 'ready', duration: 30.5, container: 'mov,mp4', bitrate: 1024000 });
    const streams = db.prepare('SELECT * FROM media_streams ORDER BY stream_index').all();
    expect(streams).toHaveLength(4);
    expect(streams[3]).toMatchObject({ stream_index: 3, type: 'subtitle', language: 'eng', forced: 1, subtitle_type: 'text' });
    expect(streams[0]).toMatchObject({ width: 640, height: 360 });
  });
  it('retains null for unknown capabilities and classifies text, bitmap and unknown subtitles', async () => {
    await probePart(db, 'part', { run: async () => JSON.stringify({ streams: [{ index: 0, codec_type: 'video' }, { index: 1, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle' }, { index: 2, codec_type: 'subtitle', codec_name: 'invented' }] }) });
    expect(db.prepare('SELECT duration,container,bitrate FROM media_parts').get()).toEqual({ duration: null, container: null, bitrate: null });
    expect(db.prepare('SELECT codec,language,is_default,forced,width FROM media_streams WHERE stream_index=0').get()).toEqual({ codec: null, language: null, is_default: null, forced: null, width: null });
    expect(db.prepare('SELECT subtitle_type FROM media_streams WHERE stream_index=1').get()?.subtitle_type).toBe('bitmap');
    expect(db.prepare('SELECT subtitle_type FROM media_streams WHERE stream_index=2').get()?.subtitle_type).toBe('unknown');
  });
  it.each(['{', '{}', '{"streams":[{"codec_type":"video"}]}', '{"streams":[{"index":0,"codec_type":"audio"},{"index":0,"codec_type":"video"}]}'])('rejects malformed output without replacing prior stream evidence: %s', async (raw) => {
    await probePart(db, 'part', { run: async () => JSON.stringify(fixture) });
    await expect(probePart(db, 'part', { run: async () => raw })).rejects.toThrow();
    expect(db.prepare('SELECT probe_status FROM media_parts').get()?.probe_status).toBe('invalid');
    expect(db.prepare('SELECT count(*) AS n FROM media_streams').get()?.n).toBe(4);
  });
  it('reports missing binary, timeout and over-limit output explicitly', async () => {
    await expect(probePart(db, 'part', { binary: join(root, 'missing') })).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(probePart(db, 'part', { run: async () => { throw new ProbeError('timeout', 'Timed out'); } })).rejects.toMatchObject({ kind: 'timeout' });
    expect(db.prepare('SELECT probe_status FROM media_parts').get()?.probe_status).toBe('timeout');
    await expect(probePart(db, 'part', { limits: { timeoutMs: 10, maxBytes: 5 }, run: async () => '123456' })).rejects.toMatchObject({ kind: 'output-limit' });
    expect(() => parseProbe('{"streams":[]}')).toThrow('No supported');
  });
  it('terminates a bounded owned probe process on timeout or oversized output', async () => {
    await expect(runProbe(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], 0, { timeoutMs: 20, maxBytes: 1000 })).rejects.toMatchObject({ kind: 'timeout' });
    await expect(runProbe(process.execPath, ['-e', 'process.stdout.write("x".repeat(2000))'], 0, { timeoutMs: 3000, maxBytes: 100 })).rejects.toMatchObject({ kind: 'output-limit' });
  });
  it('refuses path escapes and symbolic links before starting the runner', async () => {
    const runner = vi.fn(async () => JSON.stringify(fixture));
    db.prepare('UPDATE media_parts SET relative_path=?').run('../outside.mp4');
    await expect(probePart(db, 'part', { run: runner })).rejects.toMatchObject({ kind: 'denied' });
    await writeFile(join(root, 'outside.mp4'), 'outside');
    await symlink(join(root, 'outside.mp4'), join(root, 'media', 'link.mp4'));
    db.prepare('UPDATE media_parts SET relative_path=?').run('link.mp4');
    await expect(probePart(db, 'part', { run: runner })).rejects.toMatchObject({ kind: 'denied' });
    expect(runner).not.toHaveBeenCalled();
  });
});
