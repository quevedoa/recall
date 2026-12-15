import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/server/db";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("migrate", () => {
  it("rebuilds an old notes table so triage can suggest reminders, keeping data, links and chunks", () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-migrate-"));
    dirs.push(dir);
    const path = join(dir, "old.db");
    // A database from before reminders: open it fresh, then put the old CHECK constraint back.
    openDb(path).db.close();
    const old = new Database(path);
    old.pragma("foreign_keys = OFF");
    old.pragma("legacy_alter_table = ON");
    const sql = (old.prepare("SELECT sql FROM sqlite_schema WHERE name = 'notes'").get() as { sql: string }).sql;
    old.exec("ALTER TABLE notes RENAME TO notes_tmp");
    old.exec(sql.replace("'make_reminder', ", ""));
    old.exec("DROP TABLE notes_tmp");
    old.exec("INSERT INTO notes (id, kind, title, body_md, created_at, updated_at) VALUES (1, 'note', 'A', 'see [[B]]', 1, 1), (2, 'note', 'B', 'b', 1, 1)");
    old.exec("INSERT INTO links (source_note_id, target_note_id, target_text) VALUES (1, 2, 'B')");
    old.exec("INSERT INTO chunks (note_id, position, heading, text, hash) VALUES (1, 0, '', 'see B', 'h')");
    expect(() => old.exec("INSERT INTO notes (kind, body_md, created_at, updated_at, suggested_action) VALUES ('quick', 'x', 1, 1, 'make_reminder')")).toThrow(/CHECK/);
    old.close();

    const { db } = openDb(path);
    expect(db.prepare("SELECT id, title FROM notes ORDER BY id").all()).toEqual([
      { id: 1, title: "A" },
      { id: 2, title: "B" },
    ]);
    db.exec("INSERT INTO notes (kind, body_md, created_at, updated_at, quick_status, suggested_action) VALUES ('quick', 'x', 1, 1, 'inbox', 'make_reminder')");
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name = 'notes' AND type = 'index' ORDER BY name").all()).toEqual([
      { name: "notes_folder_title" },
      { name: "notes_reindex" },
    ]);
    // Foreign keys still point at the rebuilt table: deleting a note cascades, and the FTS trigger still reads titles.
    db.exec("INSERT INTO chunks (note_id, position, heading, text, hash) VALUES (2, 0, '', 'bee', 'h2')");
    expect(db.prepare("SELECT title FROM chunks_fts WHERE text MATCH 'bee'").get()).toEqual({ title: "B" });
    db.exec("DELETE FROM notes WHERE id = 1");
    expect(db.prepare("SELECT count(*) AS n FROM chunks WHERE note_id = 1").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM links").get()).toEqual({ n: 0 });
    expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    db.close();
    openDb(path).db.close();
  });
});
