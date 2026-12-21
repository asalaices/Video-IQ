import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 2;
const legacyColumns: Record<string, string[]> = {
  settings: ['id', 'server_name'],
  libraries: ['id', 'name', 'path', 'kind', 'demo', 'scan_status', 'scanned_at', 'errors'],
  media: ['id', 'library_id', 'relative_path', 'title', 'extension', 'bytes', 'modified_at', 'supported'],
  progress: ['media_id', 'seconds', 'duration', 'completed', 'updated_at'],
};
const migrations = [
  {
    version: 1,
    name: 'legacy-catalog-baseline',
    apply(db: DatabaseSync) {
      const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      if (existing.length > 0) {
        for (const [table, columns] of Object.entries(legacyColumns)) {
          const actual = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name));
          if (actual.length !== columns.length || actual.some((column, index) => column !== columns[index])) {
            throw new Error(`Unrecognized legacy schema for ${table}; refusing to reseed or replace data.`);
          }
        }
        return;
      }
      db.exec(`
        CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), server_name TEXT NOT NULL);
        INSERT INTO settings VALUES (1, 'My Video-IQ');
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
        );
      `);
    },
  },
  {
    version: 2,
    name: 'catalog-query-indexes',
    apply(db: DatabaseSync) {
      db.exec(`
        CREATE INDEX media_library_title ON media(library_id, title COLLATE NOCASE);
        CREATE INDEX progress_updated_at ON progress(updated_at);
      `);
    },
  },
];

function version(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

/** The hook injects a failure between upgrade steps in isolated behavioral tests. */
export function migrateDatabase(db: DatabaseSync, afterStep?: (version: number) => void) {
  const current = version(db);
  if (current > SCHEMA_VERSION) throw new Error(`Database schema ${current} is newer than supported schema ${SCHEMA_VERSION}. Use a compatible application version.`);
  if (current === SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const migration of migrations) {
      if (migration.version <= current) continue;
      migration.apply(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      afterStep?.(migration.version);
    }
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) throw new Error('Migration detected invalid foreign-key relationships; refusing upgrade.');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw new Error(`SQLite migration failed; prior schema and data were retained: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function openDatabase(filename: string, afterStep?: (version: number) => void) {
  const db = new DatabaseSync(filename);
  let backupPath: string | null = null;
  try {
    const current = version(db);
    if (current > SCHEMA_VERSION) throw new Error(`Database schema ${current} is newer than supported schema ${SCHEMA_VERSION}. Use a compatible application version.`);
    const populated = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().length > 0;
    if (current < SCHEMA_VERSION && populated) {
      backupPath = `${filename}.pre-v${SCHEMA_VERSION}.${randomUUID()}.sqlite`;
      db.prepare('VACUUM INTO ?').run(backupPath);
    }
    db.exec('PRAGMA foreign_keys = ON');
    migrateDatabase(db, afterStep);
    db.exec('PRAGMA journal_mode = WAL');
    return { db, backupPath };
  } catch (error) {
    db.close();
    throw new Error(`${error instanceof Error ? error.message : String(error)}${backupPath ? ` Recovery snapshot: ${backupPath}` : ''}`, { cause: error });
  }
}
