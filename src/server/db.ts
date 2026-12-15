import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = Database.Database;

/** The notes table, by name so a migration can build a replacement beside the old one. */
const notesTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('note', 'quick')),
  folder_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
  title TEXT,
  body_md TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  indexed_at INTEGER,
  quick_status TEXT CHECK (quick_status IN ('inbox', 'filed', 'dismissed')),
  suggested_action TEXT CHECK (suggested_action IN ('append_to_note', 'new_note', 'make_reminder', 'none')),
  suggested_note_id INTEGER,
  suggested_folder_id INTEGER,
  suggested_title TEXT,
  suggestion_reason TEXT,
  filed_into_note_id INTEGER
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS folders_sibling_name ON folders(ifnull(parent_id, 0), name COLLATE NOCASE);

${notesTable("notes")}
CREATE UNIQUE INDEX IF NOT EXISTS notes_folder_title ON notes(ifnull(folder_id, 0), title COLLATE NOCASE) WHERE kind = 'note';
CREATE INDEX IF NOT EXISTS notes_reindex ON notes(updated_at, indexed_at);

CREATE TABLE IF NOT EXISTS links (
  source_note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  target_note_id INTEGER REFERENCES notes(id) ON DELETE SET NULL,
  target_text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS links_source ON links(source_note_id);
CREATE INDEX IF NOT EXISTS links_target ON links(target_note_id);

CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  heading TEXT NOT NULL,
  text TEXT NOT NULL,
  hash TEXT NOT NULL,
  embedding BLOB,
  embedding_model TEXT
);
CREATE INDEX IF NOT EXISTS chunks_note ON chunks(note_id);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  column_key TEXT NOT NULL CHECK (column_key IN ('current', 'high', 'medium', 'low', 'backlog')),
  position INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_column ON tasks(column_key, position);

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY,
  source_text TEXT NOT NULL,
  answers TEXT NOT NULL DEFAULT '',
  tz TEXT NOT NULL,
  title TEXT,
  event_at INTEGER,
  event_all_day INTEGER NOT NULL DEFAULT 0,
  event_note TEXT,
  status TEXT NOT NULL CHECK (status IN ('parsing', 'needs_input', 'active', 'done')),
  question TEXT,
  plan_reason TEXT,
  source_note_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS reminders_status ON reminders(status);

CREATE TABLE IF NOT EXISTS reminder_alerts (
  id INTEGER PRIMARY KEY,
  reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  fire_at INTEGER NOT NULL,
  message TEXT NOT NULL,
  urgency TEXT NOT NULL CHECK (urgency IN ('gentle', 'normal', 'urgent')),
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'due', 'seen', 'dismissed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reminder_alerts_reminder ON reminder_alerts(reminder_id);
CREATE INDEX IF NOT EXISTS reminder_alerts_fire ON reminder_alerts(status, fire_at);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(title, heading, text, tokenize = 'porter unicode61');

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts (rowid, title, heading, text)
  VALUES (new.id, (SELECT ifnull(title, '') FROM notes WHERE id = new.note_id), new.heading, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  DELETE FROM chunks_fts WHERE rowid = old.id;
END;
`;

export interface OpenedDb {
  db: DB;
  vec: boolean;
}

export function openDb(path: string): OpenedDb {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  let vec = false;
  try {
    sqliteVec.load(db);
    vec = true;
  } catch {
    vec = false;
  }
  migrate(db);
  db.exec(SCHEMA);
  return { db, vec };
}

/**
 * Brings an existing database up to the current schema. Runs before SCHEMA, which then recreates any
 * indexes a migration dropped. Each step checks the schema itself, so it is safe to run on every start.
 */
export function migrate(db: DB): void {
  const notesSql = (db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'notes'").get() as { sql: string } | undefined)?.sql;
  // Triage can suggest turning a quick note into a reminder. SQLite can't change a CHECK constraint in
  // place, so rebuild the table: copy into a new one, swap names. Foreign keys are off for the swap so
  // dropping the old table doesn't cascade into links and chunks, and legacy renaming leaves the
  // references to "notes" in other tables and triggers alone (they point at the new table afterwards).
  if (notesSql && !notesSql.includes("make_reminder")) {
    db.pragma("foreign_keys = OFF");
    db.pragma("legacy_alter_table = ON");
    try {
      db.transaction(() => {
        db.exec("DROP TABLE IF EXISTS notes_new");
        db.exec(notesTable("notes_new"));
        db.exec("INSERT INTO notes_new SELECT * FROM notes");
        db.exec("DROP TABLE notes");
        db.exec("ALTER TABLE notes_new RENAME TO notes");
        const broken = db.pragma("foreign_key_check") as unknown[];
        if (broken.length) throw new Error(`notes migration left ${broken.length} broken foreign keys`);
      })();
    } finally {
      db.pragma("legacy_alter_table = OFF");
      db.pragma("foreign_keys = ON");
    }
  }
}

export function toBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export function fromBlob(b: Buffer): Float32Array {
  const copy = new Uint8Array(b);
  return new Float32Array(copy.buffer, 0, copy.byteLength / 4);
}
