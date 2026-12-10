import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS folders_sibling_name ON folders(ifnull(parent_id, 0), name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS notes (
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
  suggested_action TEXT CHECK (suggested_action IN ('append_to_note', 'new_note', 'none')),
  suggested_note_id INTEGER,
  suggested_folder_id INTEGER,
  suggested_title TEXT,
  suggestion_reason TEXT,
  filed_into_note_id INTEGER
);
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
  db.exec(SCHEMA);
  return { db, vec };
}

export function toBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export function fromBlob(b: Buffer): Float32Array {
  const copy = new Uint8Array(b);
  return new Float32Array(copy.buffer, 0, copy.byteLength / 4);
}
