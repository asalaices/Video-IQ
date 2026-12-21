import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 5;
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
    {
      version: 3,
      name: 'normalized-library-catalog',
      apply(db: DatabaseSync) {
        db.exec(`
          CREATE TABLE library_locations (
            id TEXT PRIMARY KEY, library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
            path TEXT NOT NULL UNIQUE
          );
          CREATE TABLE metadata_items (
            id TEXT PRIMARY KEY, library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
            type TEXT NOT NULL CHECK(type IN ('movie','show','season','episode','video')),
            title TEXT NOT NULL, parent_id TEXT REFERENCES metadata_items(id) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL CHECK(ordinal >= 0)
          );
          CREATE UNIQUE INDEX metadata_sibling_order ON metadata_items(parent_id,ordinal) WHERE parent_id IS NOT NULL;
          CREATE TABLE media_versions (
            id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES metadata_items(id) ON DELETE CASCADE,
            label TEXT NOT NULL, UNIQUE(item_id,label)
          );
          CREATE TABLE media_parts (
            id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES media_versions(id) ON DELETE CASCADE,
            location_id TEXT NOT NULL REFERENCES library_locations(id) ON DELETE CASCADE,
            relative_path TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
            legacy_media_id TEXT UNIQUE REFERENCES media(id) ON DELETE CASCADE,
            UNIQUE(version_id,ordinal), UNIQUE(location_id,relative_path)
          );
          CREATE TABLE media_streams (
            id TEXT PRIMARY KEY, part_id TEXT NOT NULL REFERENCES media_parts(id) ON DELETE CASCADE,
            stream_index INTEGER NOT NULL CHECK(stream_index >= 0),
            type TEXT NOT NULL CHECK(type IN ('video','audio','subtitle')),
            codec TEXT, language TEXT, is_default INTEGER NOT NULL DEFAULT 0,
            forced INTEGER NOT NULL DEFAULT 0, UNIQUE(part_id,stream_index)
          );
          CREATE TABLE item_watch (
            item_id TEXT PRIMARY KEY REFERENCES metadata_items(id) ON DELETE CASCADE,
            seconds REAL NOT NULL, duration REAL NOT NULL, completed INTEGER NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TRIGGER metadata_parent_insert BEFORE INSERT ON metadata_items BEGIN
            SELECT CASE WHEN
              (NEW.type IN ('season','episode') AND NOT EXISTS (
                SELECT 1 FROM metadata_items WHERE id=NEW.parent_id AND library_id=NEW.library_id
                  AND type=CASE NEW.type WHEN 'season' THEN 'show' ELSE 'season' END))
              OR (NEW.type NOT IN ('season','episode') AND NEW.parent_id IS NOT NULL)
              THEN RAISE(ABORT, 'Invalid metadata parent') END;
          END;
          CREATE TRIGGER part_library_insert BEFORE INSERT ON media_parts BEGIN
            SELECT CASE WHEN NOT EXISTS (
              SELECT 1 FROM media_versions v JOIN metadata_items i ON i.id=v.item_id
                JOIN library_locations l ON l.library_id=i.library_id WHERE v.id=NEW.version_id AND l.id=NEW.location_id)
              THEN RAISE(ABORT, 'Part library mismatch') END;
          END;
          CREATE TRIGGER part_library_update BEFORE UPDATE ON media_parts BEGIN
            SELECT CASE WHEN NOT EXISTS (
              SELECT 1 FROM media_versions v JOIN metadata_items i ON i.id=v.item_id
                JOIN library_locations l ON l.library_id=i.library_id WHERE v.id=NEW.version_id AND l.id=NEW.location_id)
              THEN RAISE(ABORT, 'Part library mismatch') END;
          END;
          INSERT INTO library_locations SELECT 'location:'||id,id,path FROM libraries;
          INSERT INTO metadata_items SELECT 'item:'||m.id,m.library_id,
            CASE WHEN l.kind='Movies' THEN 'movie' ELSE 'video' END,m.title,NULL,0
            FROM media m JOIN libraries l ON l.id=m.library_id;
          INSERT INTO media_versions SELECT 'version:'||id,'item:'||id,'Original' FROM media;
          INSERT INTO media_parts SELECT id,'version:'||id,'location:'||library_id,relative_path,0,id FROM media;
          INSERT INTO item_watch SELECT 'item:'||media_id,seconds,duration,completed,updated_at FROM progress;
        `);
      },
    },
  {
    version: 4,
    name: 'media-probe-capabilities',
    apply(db: DatabaseSync) {
      db.exec(`
        ALTER TABLE media_parts ADD COLUMN probe_status TEXT NOT NULL DEFAULT 'unprobed';
        ALTER TABLE media_parts ADD COLUMN probe_error TEXT;
        ALTER TABLE media_parts ADD COLUMN duration REAL;
        ALTER TABLE media_parts ADD COLUMN container TEXT;
        ALTER TABLE media_parts ADD COLUMN bitrate REAL;
        ALTER TABLE media_streams RENAME TO media_streams_v3;
        CREATE TABLE media_streams (
          id TEXT PRIMARY KEY, part_id TEXT NOT NULL REFERENCES media_parts(id) ON DELETE CASCADE,
          stream_index INTEGER NOT NULL CHECK(stream_index >= 0),
          type TEXT NOT NULL CHECK(type IN ('video','audio','subtitle')),
          codec TEXT, language TEXT, is_default INTEGER, forced INTEGER,
          width INTEGER, height INTEGER, bitrate REAL, subtitle_type TEXT,
          UNIQUE(part_id,stream_index)
        );
        INSERT INTO media_streams(id,part_id,stream_index,type,codec,language,is_default,forced)
          SELECT id,part_id,stream_index,type,codec,language,is_default,forced FROM media_streams_v3;
        DROP TABLE media_streams_v3;
      `);
    },
  },
  {
    version: 5,
    name: 'playback-session-lifecycle',
    apply(db: DatabaseSync) {
      db.exec(`ALTER TABLE media_parts ADD COLUMN probe_bytes INTEGER;
        ALTER TABLE media_parts ADD COLUMN probe_modified_at REAL;
        CREATE TABLE playback_sessions (
        id TEXT PRIMARY KEY, owner_hash TEXT NOT NULL, part_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('direct-play','direct-stream','transcode')),
        state TEXT NOT NULL CHECK(state IN ('preparing','ready','playing','stopped','failed','expired')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL,
        offset REAL NOT NULL, error TEXT
      );`);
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
