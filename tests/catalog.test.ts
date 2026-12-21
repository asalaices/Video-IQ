// @vitest-environment node
import { mkdtemp, mkdir, writeFile, rm, rename, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../server/migrations';
import { addItem, addVersion, addLocation, attachPart, catalogState, mapLegacyMedia, reconcileMove, saveItemWatch } from '../server/catalog';

let root: string;
let folder: string;
let db: DatabaseSync;
function media(id: string, path: string) {
  db.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?,?)').run(id, 'library', path, path, '.mp4', 10, 1, 1);
  mapLegacyMedia(db, id);
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'video-iq-catalog-')));
  folder = join(root, 'films');
  await mkdir(folder);
  db = openDatabase(join(root, 'data.sqlite')).db;
  db.prepare('INSERT INTO libraries(id,name,path,kind) VALUES(?,?,?,?)').run('library', 'Movies', folder, 'Movies');
  db.prepare('INSERT INTO library_locations VALUES(?,?,?)').run('location:library', 'library', folder);
});
afterEach(async () => { db.close(); await rm(root, { recursive: true, force: true }); });

describe('normalized catalog identity', () => {
  it('supports two movie versions, ordered multipart files and multiple audio/subtitle tracks', () => {
    media('original', 'movie.mp4'); media('alternate', 'alternate.mp4'); media('second-part', 'second.mp4');
    const item = 'item:original';
    const alternate = addVersion(db, item, 'Director cut');
    attachPart(db, 'alternate', alternate, 0);
    attachPart(db, 'second-part', 'version:original', 1);
    const insert = db.prepare('INSERT INTO media_streams(id,part_id,stream_index,type,codec,language,is_default,forced) VALUES(?,?,?,?,?,?,?,?)');
    insert.run('video', 'original', 0, 'video', 'h264', null, 1, 0);
    insert.run('english', 'original', 1, 'audio', 'aac', 'eng', 1, 0);
    insert.run('spanish', 'original', 2, 'audio', 'aac', 'spa', 0, 0);
    insert.run('subtitle', 'original', 3, 'subtitle', 'subrip', 'eng', 0, 1);
    const state = catalogState(db);
    expect(state.versions.filter((row) => row.item_id === item)).toHaveLength(2);
    expect(state.parts.filter((row) => row.version_id === 'version:original').map((row) => row.ordinal)).toEqual([0, 1]);
    expect(state.streams.map((row) => row.stream_index)).toEqual([0, 1, 2, 3]);
    expect(() => insert.run('duplicate', 'original', 3, 'audio', 'aac', null, 0, 0)).toThrow();
    expect(() => insert.run('orphan', 'missing', 0, 'video', 'h264', null, 0, 0)).toThrow();
    expect(() => attachPart(db, 'alternate', 'version:original', 1)).toThrow('Ambiguous part order');
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  it('models show/season/episode hierarchy and deterministic ordering with invalid-parent rejection', () => {
    const show = addItem(db, { libraryId: 'library', type: 'show', title: 'Original show' });
    const season2 = addItem(db, { libraryId: 'library', type: 'season', title: 'Season 2', parentId: show, ordinal: 2 });
    const season1 = addItem(db, { libraryId: 'library', type: 'season', title: 'Season 1', parentId: show, ordinal: 1 });
    addItem(db, { libraryId: 'library', type: 'episode', title: 'Second', parentId: season1, ordinal: 2 });
    const episode1 = addItem(db, { libraryId: 'library', type: 'episode', title: 'First', parentId: season1, ordinal: 1 });
    addItem(db, { libraryId: 'library', type: 'episode', title: 'New season', parentId: season2, ordinal: 1 });
    media('episode-file', 'episode.mp4');
    attachPart(db, 'episode-file', addVersion(db, episode1, 'Original'), 0);
    const items = catalogState(db).items;
    expect(items.filter((row) => row.parent_id === show).map((row) => row.ordinal)).toEqual([1, 2]);
    expect(items.filter((row) => row.parent_id === season1).map((row) => row.title)).toEqual(['First', 'Second']);
    expect(() => addItem(db, { libraryId: 'library', type: 'episode', title: 'Wrong', parentId: show, ordinal: 1 })).toThrow('correctly typed parent');
    expect(() => addItem(db, { libraryId: 'library', type: 'season', title: 'Duplicate', parentId: show, ordinal: 1 })).toThrow();
    expect(() => addVersion(db, show, 'Invalid')).toThrow('requires a movie');
  });
  it('retains item/watch/part identity through explicit path moves and subsequent mapping', async () => {
    media('original', 'old.mp4');
    saveItemWatch(db, 'original', 5, 10, false, '2026-12-21');
    await writeFile(join(folder, 'old.mp4'), '0123456789');
    const second = join(root, 'second');
    await mkdir(second);
    const location = await addLocation(db, 'library', second);
    await rename(join(folder, 'old.mp4'), join(second, 'new.mp4'));
    await reconcileMove(db, 'original', location, 'new.mp4');
    mapLegacyMedia(db, 'original');
    const state = catalogState(db);
    expect(state.parts[0]).toMatchObject({ id: 'original', legacy_media_id: 'original', location_id: location, relative_path: 'new.mp4', version_id: 'version:original' });
    expect(state.watch[0]).toMatchObject({ item_id: 'item:original', seconds: 5 });
    expect(db.prepare('SELECT relative_path FROM media WHERE id=?').get('original')?.relative_path).toBe(`@${location}/new.mp4`);
  });
  it('rejects traversal, symlinks, duplicate locations, ambiguous moves and conflicting watch-state merges', async () => {
    media('first', 'first.mp4'); media('second', 'second.mp4');
    await writeFile(join(folder, 'first.mp4'), '0123456789');
    await writeFile(join(folder, 'second.mp4'), '0123456789');
    await expect(addLocation(db, 'library', folder)).rejects.toThrow('Overlapping');
    await expect(reconcileMove(db, 'first', 'location:library', '../outside.mp4')).rejects.toThrow('escapes');
    await expect(reconcileMove(db, 'first', 'location:library', 'second.mp4')).rejects.toThrow('Ambiguous');
    await symlink(join(folder, 'second.mp4'), join(folder, 'link.mp4'));
    await expect(reconcileMove(db, 'first', 'location:library', 'link.mp4')).rejects.toThrow('Symbolic links');
    saveItemWatch(db, 'first', 2, 10, false, 'now'); saveItemWatch(db, 'second', 3, 10, false, 'now');
    const target = addVersion(db, 'item:second', 'Another');
    expect(() => attachPart(db, 'first', target, 0)).toThrow('Conflicting item watch');
    expect(catalogState(db).watch).toHaveLength(2);
  });
});
