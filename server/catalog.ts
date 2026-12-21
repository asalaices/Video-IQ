import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { realpath, stat } from 'node:fs/promises';

export interface ItemInput { libraryId: string; type: string; title: string; parentId?: string; ordinal?: number }
function identifier(value: string) { if (!value || value.length > 200) throw new Error('Invalid catalog identifier.'); return value; }
function title(value: string) { if (!value.trim() || value.length > 200) throw new Error('A catalog name must contain 1–200 characters.'); return value.trim(); }
function ordinal(value: number) { if (!Number.isSafeInteger(value) || value < 0) throw new Error('Order must be a nonnegative integer.'); return value; }
export function catalogState(db: DatabaseSync) {
  return {
    locations: db.prepare('SELECT * FROM library_locations ORDER BY library_id,id').all(),
    items: db.prepare('SELECT * FROM metadata_items ORDER BY library_id,parent_id,ordinal,title,id').all(),
    versions: db.prepare('SELECT * FROM media_versions ORDER BY item_id,label,id').all(),
    parts: db.prepare('SELECT * FROM media_parts ORDER BY version_id,ordinal,id').all(),
    streams: db.prepare('SELECT * FROM media_streams ORDER BY part_id,stream_index').all(),
    watch: db.prepare('SELECT * FROM item_watch ORDER BY item_id').all(),
  };
}
export function addItem(db: DatabaseSync, input: ItemInput) {
  identifier(input.libraryId); title(input.title);
  if (!['movie', 'show', 'season', 'episode', 'video'].includes(input.type)) throw new Error('Invalid metadata type.');
  if (!db.prepare('SELECT id FROM libraries WHERE id=?').get(input.libraryId)) throw new Error('Library not found.');
  const parent = input.parentId ? db.prepare('SELECT * FROM metadata_items WHERE id=?').get(input.parentId) : undefined;
  if (input.type === 'season' || input.type === 'episode') {
    if (!parent || parent.library_id !== input.libraryId || parent.type !== (input.type === 'season' ? 'show' : 'season')) throw new Error('Season/episode requires a correctly typed parent in the same library.');
    ordinal(input.ordinal ?? -1);
  } else if (input.parentId) throw new Error('Only seasons and episodes can have a parent.');
  const id = randomUUID();
  db.prepare('INSERT INTO metadata_items(id,library_id,type,title,parent_id,ordinal) VALUES(?,?,?,?,?,?)')
    .run(id, input.libraryId, input.type, title(input.title), input.parentId ?? null, ordinal(input.ordinal ?? 0));
  return id;
}
export function addVersion(db: DatabaseSync, itemId: string, label: string) {
  const item = db.prepare('SELECT type FROM metadata_items WHERE id=?').get(identifier(itemId));
  if (!item || ['show', 'season'].includes(String(item.type))) throw new Error('A version requires a movie, video or episode.');
  const id = randomUUID();
  db.prepare('INSERT INTO media_versions(id,item_id,label) VALUES(?,?,?)').run(id, itemId, title(label));
  return id;
}
export async function addLocation(db: DatabaseSync, libraryId: string, folder: string) {
  if (!db.prepare('SELECT id FROM libraries WHERE id=?').get(identifier(libraryId))) throw new Error('Library not found.');
  if (!isAbsolute(folder)) throw new Error('Location must be an absolute directory.');
  const path = await realpath(folder);
  if (!(await stat(path)).isDirectory() || path === resolve(path, '..')) throw new Error('Invalid library directory.');
  const roots = db.prepare('SELECT path FROM library_locations').all();
  for (const root of roots) {
    const existing = await realpath(String(root.path));
    if (path === existing || contained(existing, path) || contained(path, existing)) throw new Error('Overlapping library locations are ambiguous and must be configured separately.');
  }
  const id = randomUUID();
  db.prepare('INSERT INTO library_locations(id,library_id,path) VALUES(?,?,?)').run(id, libraryId, path);
  return id;
}
export function contained(root: string, file: string) {
  const path = relative(root, file);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
export function attachPart(db: DatabaseSync, mediaId: string, versionId: string, order: number) {
  const media = db.prepare('SELECT library_id FROM media WHERE id=?').get(identifier(mediaId));
  const target = db.prepare('SELECT i.id,i.library_id FROM media_versions v JOIN metadata_items i ON i.id=v.item_id WHERE v.id=?').get(identifier(versionId));
  if (!media || !target || media.library_id !== target.library_id) throw new Error('Part and version must belong to the same library.');
  const part = db.prepare('SELECT * FROM media_parts WHERE legacy_media_id=?').get(mediaId);
  if (!part) throw new Error('Part not found.');
  const occupied = db.prepare('SELECT id FROM media_parts WHERE version_id=? AND ordinal=? AND id<>?').get(versionId, ordinal(order), part.id!);
  if (occupied) throw new Error('Ambiguous part order; choose an unused position.');
  const watch = db.prepare('SELECT w.* FROM item_watch w JOIN media_versions v ON v.item_id=w.item_id WHERE v.id=?').get(part.version_id!);
  const targetWatch = db.prepare('SELECT * FROM item_watch WHERE item_id=?').get(target.id!);
  if (watch && targetWatch && (watch.seconds !== targetWatch.seconds || watch.duration !== targetWatch.duration || watch.completed !== targetWatch.completed)) throw new Error('Conflicting item watch states; refusing an ambiguous merge.');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE media_parts SET version_id=?,ordinal=? WHERE id=?').run(versionId, order, part.id!);
    if (watch && !targetWatch) db.prepare('INSERT INTO item_watch VALUES(?,?,?,?,?)').run(target.id!, watch.seconds!, watch.duration!, watch.completed!, watch.updated_at!);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
export function mapLegacyMedia(db: DatabaseSync, mediaId: string) {
  if (db.prepare('SELECT id FROM media_parts WHERE legacy_media_id=?').get(mediaId)) return;
  const media = db.prepare('SELECT m.*,l.kind FROM media m JOIN libraries l ON l.id=m.library_id WHERE m.id=?').get(mediaId);
  if (!media) throw new Error('Media not found.');
  const id = `item:${mediaId}`;
  const location = db.prepare('SELECT id FROM library_locations WHERE id=?').get(`location:${media.library_id}`);
  if (!location) throw new Error('Legacy location not found.');
  db.prepare('INSERT OR IGNORE INTO metadata_items(id,library_id,type,title,parent_id,ordinal) VALUES(?,?,?,?,NULL,0)')
    .run(id, media.library_id!, media.kind === 'Movies' ? 'movie' : 'video', media.title!);
  db.prepare('INSERT OR IGNORE INTO media_versions VALUES(?,?,?)').run(`version:${mediaId}`, id, 'Original');
  db.prepare('INSERT INTO media_parts(id,version_id,location_id,relative_path,ordinal,legacy_media_id) VALUES(?,?,?,?,0,?)')
    .run(mediaId, `version:${mediaId}`, location.id!, media.relative_path!, mediaId);
}
export function saveItemWatch(db: DatabaseSync, mediaId: string, seconds: number, duration: number, completed: boolean, updatedAt: string) {
  const item = db.prepare('SELECT v.item_id FROM media_parts p JOIN media_versions v ON v.id=p.version_id WHERE p.legacy_media_id=?').get(mediaId);
  if (!item) throw new Error('Media has no item mapping.');
  db.prepare(`INSERT INTO item_watch VALUES(?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET
    seconds=excluded.seconds,duration=excluded.duration,completed=excluded.completed,updated_at=excluded.updated_at`)
    .run(item.item_id!, seconds, duration, completed ? 1 : 0, updatedAt);
}
export async function reconcileMove(db: DatabaseSync, mediaId: string, locationId: string, path: string) {
  const part = db.prepare('SELECT p.*,m.library_id FROM media_parts p JOIN media m ON m.id=p.legacy_media_id WHERE p.legacy_media_id=?').get(mediaId);
  const location = db.prepare('SELECT * FROM library_locations WHERE id=?').get(locationId);
  if (!part || !location || part.library_id !== location.library_id) throw new Error('Move target must be a location in the same library.');
  if (!path || isAbsolute(path)) throw new Error('Move path must be relative to its location.');
  const file = resolve(String(location.path), path);
  if (!contained(String(location.path), file)) throw new Error('Move path escapes its location.');
  if (await realpath(String(location.path)) !== location.path || await realpath(file) !== file) throw new Error('Symbolic links or changed roots cannot be reconciled.');
  const metadata = await stat(file);
  if (!metadata.isFile()) throw new Error('Move target must be a regular file.');
  const collision = db.prepare('SELECT id FROM media_parts WHERE location_id=? AND relative_path=? AND id<>?').get(locationId, path, part.id!);
  if (collision) throw new Error('Ambiguous move: target is already cataloged. Resolve explicitly before moving.');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE media_parts SET location_id=?,relative_path=? WHERE id=?').run(locationId, path, part.id!);
    // The legacy API retains its file identity; nonprimary paths are namespaced.
    const legacyPath = locationId === `location:${part.library_id}` ? path : `@${locationId}/${path}`;
    db.prepare('UPDATE media SET relative_path=?,bytes=?,modified_at=? WHERE id=?').run(legacyPath, metadata.size, metadata.mtimeMs, mediaId);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
