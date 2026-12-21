// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, copyFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateDatabase, openDatabase, SCHEMA_VERSION } from '../server/migrations';

// Exact four-table schema used by Video-IQ at 6b96fe85 before migrations.
const legacySchema = `
CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), server_name TEXT NOT NULL);
CREATE TABLE libraries (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  demo INTEGER NOT NULL DEFAULT 0, scan_status TEXT NOT NULL DEFAULT 'not scanned',
  scanned_at TEXT, errors TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE media (
  id TEXT PRIMARY KEY, library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL, title TEXT NOT NULL, extension TEXT NOT NULL,
  bytes INTEGER NOT NULL, modified_at REAL NOT NULL, supported INTEGER NOT NULL,
  UNIQUE(library_id, relative_path)
);
CREATE TABLE progress (
  media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
  seconds REAL NOT NULL, duration REAL NOT NULL, completed INTEGER NOT NULL, updated_at TEXT NOT NULL
);`;
let root: string;
let filename: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'video-iq-migrations-')); filename = join(root, 'video-iq.sqlite'); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
function seed() {
  const db = new DatabaseSync(filename);
  db.exec(legacySchema);
  db.prepare('INSERT INTO settings VALUES(?,?)').run(1, 'Custom living room');
  db.prepare('INSERT INTO libraries VALUES(?,?,?,?,?,?,?,?)').run('library-original', 'Films', '/media/original', 'Movies', 0, 'ready', '2026-12-20', '[]');
  for (const [id, seconds, completed] of [['original-a', 12.75, 0], ['original-b', 50, 1]] as const) {
    db.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?,?)').run(id, 'library-original', `${id}.mp4`, id, '.mp4', 1234, 12345678, 1);
    db.prepare('INSERT INTO progress VALUES(?,?,?,?,?)').run(id, seconds, 50, completed, '2026-12-20T00:00:00Z');
  }
  return db;
}
function snapshot(db: DatabaseSync) {
  return Object.fromEntries(['settings', 'libraries', 'media', 'progress'].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
}
function version(db: DatabaseSync) { return db.prepare('PRAGMA user_version').get()?.user_version; }

describe('versioned SQLite migration and recovery', () => {
  it('initializes an empty database transactionally and reopens without reseeding', () => {
    const first = openDatabase(filename);
    expect(version(first.db)).toBe(SCHEMA_VERSION);
    expect(first.backupPath).toBeNull();
    first.db.prepare('UPDATE settings SET server_name=?').run('Keep this name');
    first.db.close();
    const second = openDatabase(filename);
    expect(second.db.prepare('SELECT server_name FROM settings').get()?.server_name).toBe('Keep this name');
    expect(second.backupPath).toBeNull();
    second.db.close();
  });
  it('preserves every actual legacy row, records ordered versions, and is idempotent', () => {
    const old = seed(); const expected = snapshot(old); old.close();
    const first = openDatabase(filename);
    expect(first.backupPath).not.toBeNull();
    expect(snapshot(first.db)).toEqual(expected);
    expect(first.db.prepare('SELECT legacy_media_id FROM media_parts ORDER BY legacy_media_id').all().map((row) => row.legacy_media_id)).toEqual(['original-a', 'original-b']);
    expect(first.db.prepare('SELECT item_id,seconds,completed FROM item_watch ORDER BY item_id').all()).toEqual([
      { item_id: 'item:original-a', seconds: 12.75, completed: 0 },
      { item_id: 'item:original-b', seconds: 50, completed: 1 },
    ]);
    expect(version(first.db)).toBe(SCHEMA_VERSION);
    expect(first.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    first.db.close();
    const second = openDatabase(filename);
    expect(snapshot(second.db)).toEqual(expected);
    expect(second.backupPath).toBeNull();
    second.db.close();
  });
  it('rolls all upgrade steps back on injected failure and keeps legacy data usable', () => {
    const db = seed(); const expected = snapshot(db); const seen: number[] = [];
    expect(() => migrateDatabase(db, (step) => { seen.push(step); if (step === 2) throw new Error('injected failure'); })).toThrow(/prior schema and data were retained: injected failure/);
    expect(seen).toEqual([1, 2]);
    expect(version(db)).toBe(0);
    expect(snapshot(db)).toEqual(expected);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='media_library_title'").all()).toEqual([]);
    db.prepare('UPDATE settings SET server_name=?').run('Legacy remains writable');
    migrateDatabase(db);
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT server_name FROM settings').get()?.server_name).toBe('Legacy remains writable');
    db.close();
  });
  it('rolls empty initialization back too, then permits a clean retry', () => {
    const db = new DatabaseSync(filename);
    expect(() => migrateDatabase(db, () => { throw new Error('stop'); })).toThrow('stop');
    expect(version(db)).toBe(0);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
    migrateDatabase(db);
    expect(version(db)).toBe(SCHEMA_VERSION); db.close();
  });
  it('upgrades a previously versioned baseline without reinitializing it', () => {
    const old = seed(); const expected = snapshot(old); old.exec('PRAGMA user_version=1'); old.close();
    const current = openDatabase(filename);
    expect(snapshot(current.db)).toEqual(expected); expect(version(current.db)).toBe(SCHEMA_VERSION); current.db.close();
  });
  it('rejects future versions without creating backups or mutating any rows', async () => {
    const db = seed(); const expected = snapshot(db); db.exec('PRAGMA user_version=99'); db.close();
    expect(() => openDatabase(filename)).toThrow(`Database schema 99 is newer than supported schema ${SCHEMA_VERSION}`);
    const check = new DatabaseSync(filename);
    expect(snapshot(check)).toEqual(expected); expect(version(check)).toBe(99); check.close();
    expect((await readdir(root)).filter((name) => name.includes('.pre-v'))).toEqual([]);
  });
  it('produces a consistent recoverable snapshot of WAL-backed legacy data', async () => {
    const old = seed(); old.exec('PRAGMA journal_mode=WAL'); old.prepare('UPDATE progress SET seconds=13.5 WHERE media_id=?').run('original-a');
    const expected = snapshot(old);
    const upgraded = openDatabase(filename);
    expect(snapshot(upgraded.db)).toEqual(expected); upgraded.db.close(); old.close();
    const recovery = join(root, 'restored.sqlite');
    await copyFile(upgraded.backupPath!, recovery);
    const restored = new DatabaseSync(recovery);
    expect(version(restored)).toBe(0); expect(snapshot(restored)).toEqual(expected); restored.close();
    const retry = openDatabase(recovery);
    expect(snapshot(retry.db)).toEqual(expected); expect(version(retry.db)).toBe(SCHEMA_VERSION); retry.db.close();
  });
  it('retains a recovery snapshot and reports its path when startup migration fails', async () => {
    const old = seed(); const expected = snapshot(old); old.close();
    expect(() => openDatabase(filename, () => { throw new Error('fault'); })).toThrow(/Recovery snapshot:/);
    const check = new DatabaseSync(filename);
    expect(version(check)).toBe(0); expect(snapshot(check)).toEqual(expected); check.close();
    const files = (await readdir(root)).filter((name) => name.includes(`.pre-v${SCHEMA_VERSION}.`));
    expect(files).toHaveLength(1);
    const backup = new DatabaseSync(join(root, files[0]));
    expect(snapshot(backup)).toEqual(expected); backup.close();
  });
  it('refuses unknown legacy schemas instead of silently creating replacement tables', () => {
    const old = new DatabaseSync(filename); old.exec("CREATE TABLE settings (different TEXT); INSERT INTO settings VALUES ('keep')"); old.close();
    expect(() => openDatabase(filename)).toThrow('Unrecognized legacy schema for settings');
    const check = new DatabaseSync(filename);
    expect(check.prepare('SELECT * FROM settings').all()).toEqual([{ different: 'keep' }]);
    expect(version(check)).toBe(0); check.close();
  });
});
