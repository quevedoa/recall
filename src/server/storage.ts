import type { DB } from "./db";
import { extractLinks, rewriteLinks } from "../shared/markdown";
import {
  folderPath,
  isValidName,
  isWithin,
  linkTextFor,
  norm,
  notePath,
  RANDOM_INFO_FOLDER,
  randomInfoTitle,
  resolveLink,
  type Tree,
  type TreeFolder,
  type TreeNote,
} from "../shared/paths";
import type { TriageAction, TriageSuggestion } from "./models";

export class AppError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 503,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface NoteRecord {
  id: number;
  kind: "note" | "quick";
  folder_id: number | null;
  title: string | null;
  body_md: string;
  version: number;
  created_at: number;
  updated_at: number;
  indexed_at: number | null;
  quick_status: "inbox" | "filed" | "dismissed" | null;
  suggested_action: TriageAction | null;
  suggested_note_id: number | null;
  suggested_folder_id: number | null;
  suggested_title: string | null;
  suggestion_reason: string | null;
  filed_into_note_id: number | null;
}

export interface Backlink {
  id: number;
  kind: "note" | "quick";
  title: string | null;
  path: string | null;
}

export interface Note {
  id: number;
  kind: "note" | "quick";
  folderId: number | null;
  title: string | null;
  path: string | null;
  body: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  backlinks: Backlink[];
}

export interface NoteSummary {
  id: number;
  kind: "note" | "quick";
  title: string | null;
  /** "Folder/Sub" as in [[links]]; "" at the top level; null for a quick note. */
  folderPath: string | null;
  body: string;
  updatedAt: number;
}

export interface QuickNote {
  id: number;
  body: string;
  status: "inbox" | "filed" | "dismissed";
  version: number;
  createdAt: number;
  updatedAt: number;
  suggestion: null | {
    action: TriageAction;
    noteId: number | null;
    notePath: string | null;
    folderId: number | null;
    folderPath: string | null;
    title: string | null;
    reason: string | null;
  };
}

type FileTarget = { action: "append_to_note"; noteId: number } | { action: "new_note"; folderId: number | null; title: string };

export interface SaveInput {
  version: number;
  title?: string;
  folderId?: number | null;
  body?: string;
}

function cleanName(name: string, what: string): string {
  if (!isValidName(name)) throw new AppError(400, "invalid_name", `Invalid ${what}: it must be non-empty and cannot contain / [ ] |`);
  return name.trim();
}

/** What goes between a note's body and text appended to it: nothing for an empty body, else a blank line. */
export function appendSeparator(body: string): string {
  return body === "" ? "" : body.endsWith("\n") ? "\n" : "\n\n";
}

function isUnique(e: unknown): boolean {
  return (e as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE";
}

export class Storage {
  constructor(readonly db: DB) {}

  tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  getTree(): Tree {
    const folders = this.db
      .prepare("SELECT id, parent_id AS parentId, name, position FROM folders ORDER BY position, name COLLATE NOCASE")
      .all() as TreeFolder[];
    const notes = this.db
      .prepare("SELECT id, folder_id AS folderId, title FROM notes WHERE kind = 'note' ORDER BY title COLLATE NOCASE")
      .all() as TreeNote[];
    return { folders, notes };
  }

  /** The tree with each note's version and last change, so a client can tell which of its copies are stale. */
  getVersionedTree(): Tree {
    const { folders } = this.getTree();
    const notes = this.db
      .prepare(
        "SELECT id, folder_id AS folderId, title, version, updated_at AS updatedAt FROM notes WHERE kind = 'note' ORDER BY title COLLATE NOCASE",
      )
      .all() as TreeNote[];
    return { folders, notes };
  }

  getRecord(id: number): NoteRecord | undefined {
    return this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as NoteRecord | undefined;
  }

  private requireRecord(id: number): NoteRecord {
    const rec = this.getRecord(id);
    if (!rec || (rec.kind === "quick" && rec.quick_status === "filed")) throw new AppError(404, "note_not_found", `Note ${id} not found`);
    return rec;
  }

  private requireFolder(id: number): TreeFolder {
    const f = this.db.prepare("SELECT id, parent_id AS parentId, name, position FROM folders WHERE id = ?").get(id) as TreeFolder | undefined;
    if (!f) throw new AppError(404, "folder_not_found", `Folder ${id} not found`);
    return f;
  }

  private subtreeFolderIds(id: number): number[] {
    return (
      this.db
        .prepare("WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id) SELECT id FROM sub")
        .all(id) as { id: number }[]
    ).map((r) => r.id);
  }

  private notesInFolders(ids: number[]): number[] {
    if (!ids.length) return [];
    return (
      this.db.prepare(`SELECT id FROM notes WHERE folder_id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { id: number }[]
    ).map((r) => r.id);
  }

  createFolder(input: { name: string; parentId: number | null; position?: number }): TreeFolder {
    const name = cleanName(input.name, "folder name");
    return this.tx(() => {
      if (input.parentId !== null) this.requireFolder(input.parentId);
      const position =
        input.position ??
        (this.db.prepare("SELECT ifnull(max(position), -1) + 1 AS p FROM folders WHERE parent_id IS ?").get(input.parentId) as { p: number }).p;
      try {
        const info = this.db.prepare("INSERT INTO folders (parent_id, name, position) VALUES (?, ?, ?)").run(input.parentId, name, position);
        return this.requireFolder(Number(info.lastInsertRowid));
      } catch (e) {
        if (isUnique(e)) throw new AppError(409, "folder_exists", `A folder named "${name}" already exists here`);
        throw e;
      }
    });
  }

  updateFolder(id: number, input: { name?: string; parentId?: number | null; position?: number }): TreeFolder {
    return this.tx(() => {
      const folder = this.requireFolder(id);
      const before = this.getTree();
      const name = input.name === undefined ? folder.name : cleanName(input.name, "folder name");
      const parentId = input.parentId === undefined ? folder.parentId : input.parentId;
      if (parentId !== null) {
        this.requireFolder(parentId);
        if (isWithin(this.getTree(), parentId, id)) throw new AppError(400, "invalid_move", "A folder cannot be moved into itself or its descendants");
      }
      try {
        this.db
          .prepare("UPDATE folders SET name = ?, parent_id = ?, position = ? WHERE id = ?")
          .run(name, parentId, input.position ?? folder.position, id);
      } catch (e) {
        if (isUnique(e)) throw new AppError(409, "folder_exists", `A folder named "${name}" already exists there`);
        throw e;
      }
      if (name !== folder.name || parentId !== folder.parentId) {
        const noteIds = this.notesInFolders(this.subtreeFolderIds(id));
        for (const noteId of noteIds) {
          this.db.prepare("UPDATE notes SET indexed_at = NULL WHERE id = ?").run(noteId);
          this.rewriteIncoming(noteId);
        }
        this.resolveDangling();
        this.rewriteTaskLinks(before);
      }
      return this.requireFolder(id);
    });
  }

  deleteFolder(id: number, confirm: boolean): void {
    this.tx(() => {
      this.requireFolder(id);
      const folderIds = this.subtreeFolderIds(id);
      const folders = folderIds.length - 1;
      const notes = this.notesInFolders(folderIds).length;
      if ((folders || notes) && !confirm) {
        throw new AppError(409, "folder_not_empty", "Folder is not empty; confirm to delete it and everything inside", { folders, notes });
      }
      this.db.prepare("DELETE FROM folders WHERE id = ?").run(id);
    });
  }

  createNote(input: { title: string; folderId: number | null; body?: string }): Note {
    const title = cleanName(input.title, "title");
    return this.tx(() => {
      if (input.folderId !== null) this.requireFolder(input.folderId);
      const now = Date.now();
      let id: number;
      try {
        id = Number(
          this.db
            .prepare("INSERT INTO notes (kind, folder_id, title, body_md, created_at, updated_at) VALUES ('note', ?, ?, ?, ?, ?)")
            .run(input.folderId, title, input.body ?? "", now, now).lastInsertRowid,
        );
      } catch (e) {
        if (isUnique(e)) throw new AppError(409, "title_taken", `A note titled "${title}" already exists in that folder`);
        throw e;
      }
      this.refreshLinks(id);
      this.resolveDangling();
      return this.getNote(id);
    });
  }

  getNote(id: number): Note {
    const rec = this.requireRecord(id);
    const tree = this.getTree();
    const backlinks = (
      this.db
        .prepare(
          "SELECT DISTINCT n.id, n.kind, n.title, n.folder_id AS folderId FROM links l JOIN notes n ON n.id = l.source_note_id WHERE l.target_note_id = ? AND n.id != ? AND NOT (n.kind = 'quick' AND n.quick_status = 'filed') ORDER BY n.title",
        )
        .all(id, id) as { id: number; kind: "note" | "quick"; title: string | null; folderId: number | null }[]
    ).map((b) => ({ id: b.id, kind: b.kind, title: b.title, path: b.title ? notePath(tree, { id: b.id, folderId: b.folderId, title: b.title }) : null }));
    return {
      id: rec.id,
      kind: rec.kind,
      folderId: rec.folder_id,
      title: rec.title,
      path: rec.title ? notePath(tree, { id: rec.id, folderId: rec.folder_id, title: rec.title }) : null,
      body: rec.body_md,
      version: rec.version,
      createdAt: rec.created_at,
      updatedAt: rec.updated_at,
      backlinks,
    };
  }

  saveNote(id: number, input: SaveInput): Note {
    return this.tx(() => {
      const rec = this.requireRecord(id);
      if (rec.version !== input.version) {
        throw new AppError(409, "version_conflict", "The note changed since it was loaded", { note: this.getNote(id) });
      }
      if (rec.kind === "quick" && (input.title !== undefined || input.folderId !== undefined)) {
        throw new AppError(400, "quick_note", "File a quick note to give it a title or folder");
      }
      const title = input.title === undefined ? rec.title : cleanName(input.title, "title");
      const folderId = input.folderId === undefined ? rec.folder_id : input.folderId;
      if (folderId !== null) this.requireFolder(folderId);
      const before = this.getTree();
      try {
        this.db
          .prepare("UPDATE notes SET title = ?, folder_id = ?, body_md = ?, version = version + 1, updated_at = max(?, updated_at + 1) WHERE id = ?")
          .run(title, folderId, input.body ?? rec.body_md, Date.now(), id);
      } catch (e) {
        if (isUnique(e)) throw new AppError(409, "title_taken", `A note titled "${title}" already exists in that folder`);
        throw e;
      }
      this.refreshLinks(id);
      if (title !== rec.title || folderId !== rec.folder_id) {
        this.rewriteIncoming(id);
        this.resolveDangling();
        this.rewriteTaskLinks(before);
      }
      return this.getNote(id);
    });
  }

  /** Several notes in the order asked for; ids that don't exist (or were filed away) are skipped. */
  getNotes(ids: number[]): NoteSummary[] {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    const rows = this.db
      .prepare(`SELECT * FROM notes WHERE id IN (${unique.map(() => "?").join(",")}) AND NOT (kind = 'quick' AND quick_status = 'filed')`)
      .all(...unique) as NoteRecord[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const tree = this.getTree();
    return unique.flatMap((id) => {
      const r = byId.get(id);
      if (!r) return [];
      const path = r.kind === "quick" ? null : folderPath(tree, r.folder_id);
      return [{ id: r.id, kind: r.kind, title: r.title, folderPath: path, body: r.body_md, updatedAt: r.updated_at }];
    });
  }

  /** Appends text to a normal note without a version check; bumps the version like a save. */
  appendToNote(id: number, text: string, separator: "auto" | "none" = "auto"): Note {
    return this.tx(() => {
      const rec = this.getRecord(id);
      if (!rec || rec.kind !== "note") throw new AppError(404, "note_not_found", `Note ${id} not found`);
      this.writeAppend(rec, (separator === "auto" ? appendSeparator(rec.body_md) : "") + text, Date.now());
      return this.getNote(id);
    });
  }

  /** Call inside a transaction. The updated_at bump makes the background loop reindex the note. */
  private writeAppend(dest: NoteRecord, suffix: string, now: number): void {
    this.db
      .prepare("UPDATE notes SET body_md = ?, version = version + 1, updated_at = max(?, updated_at + 1) WHERE id = ?")
      .run(dest.body_md + suffix, now, dest.id);
    this.refreshLinks(dest.id);
  }

  deleteNote(id: number): void {
    this.requireRecord(id);
    this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
  }

  refreshLinks(noteId: number): void {
    const rec = this.getRecord(noteId);
    if (!rec) return;
    const tree = this.getTree();
    this.db.prepare("DELETE FROM links WHERE source_note_id = ?").run(noteId);
    const insert = this.db.prepare("INSERT INTO links (source_note_id, target_note_id, target_text) VALUES (?, ?, ?)");
    const seen = new Set<string>();
    for (const link of extractLinks(rec.body_md)) {
      const key = norm(link.target);
      if (seen.has(key)) continue;
      seen.add(key);
      insert.run(noteId, resolveLink(tree, link.target, rec.folder_id)?.id ?? null, link.target);
    }
  }

  private resolveDangling(): void {
    const tree = this.getTree();
    const rows = this.db
      .prepare(
        "SELECT l.rowid AS rowid, l.target_text AS text, n.folder_id AS folderId FROM links l JOIN notes n ON n.id = l.source_note_id WHERE l.target_note_id IS NULL",
      )
      .all() as { rowid: number; text: string; folderId: number | null }[];
    const update = this.db.prepare("UPDATE links SET target_note_id = ? WHERE rowid = ?");
    for (const r of rows) {
      const target = resolveLink(tree, r.text, r.folderId);
      if (target) update.run(target.id, r.rowid);
    }
  }

  /**
   * Task titles can hold [[links]] too (resolved from the top level). After a rename or move, point each
   * one that resolved to a note before at that same note again.
   */
  private rewriteTaskLinks(before: Tree): void {
    const after = this.getTree();
    const rows = this.db.prepare("SELECT id, title FROM tasks WHERE instr(title, '[[') > 0").all() as { id: number; title: string }[];
    const update = this.db.prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?");
    for (const r of rows) {
      const title = rewriteLinks(r.title, (text) => {
        const was = resolveLink(before, text, null);
        if (!was || resolveLink(after, text, null)?.id === was.id) return null;
        const now = after.notes.find((n) => n.id === was.id);
        return now ? linkTextFor(after, now, null) : null;
      });
      if (title !== r.title) update.run(title, Date.now(), r.id);
    }
  }

  private rewriteIncoming(targetId: number): void {
    const tree = this.getTree();
    const target = tree.notes.find((n) => n.id === targetId);
    if (!target) return;
    const rows = this.db.prepare("SELECT source_note_id AS source, target_text AS text FROM links WHERE target_note_id = ?").all(targetId) as {
      source: number;
      text: string;
    }[];
    const bySource = new Map<number, Set<string>>();
    for (const r of rows) {
      if (!bySource.has(r.source)) bySource.set(r.source, new Set());
      bySource.get(r.source)!.add(norm(r.text));
    }
    for (const [sourceId, texts] of bySource) {
      const src = this.getRecord(sourceId);
      if (!src) continue;
      const replacement = linkTextFor(tree, target, src.folder_id);
      const body = rewriteLinks(src.body_md, (t) => (texts.has(norm(t)) ? replacement : null));
      if (body === src.body_md) continue;
      this.db
        .prepare("UPDATE notes SET body_md = ?, version = version + 1, updated_at = max(?, updated_at + 1) WHERE id = ?")
        .run(body, Date.now(), sourceId);
      this.refreshLinks(sourceId);
    }
  }

  createQuickNote(body: string): QuickNote {
    if (!body.trim()) throw new AppError(400, "empty", "A quick note needs some text");
    return this.tx(() => {
      const now = Date.now();
      const id = Number(
        this.db
          .prepare("INSERT INTO notes (kind, body_md, created_at, updated_at, quick_status) VALUES ('quick', ?, ?, ?, 'inbox')")
          .run(body, now, now).lastInsertRowid,
      );
      this.refreshLinks(id);
      return this.getQuickNote(id);
    });
  }

  getQuickNote(id: number, tree = this.getTree()): QuickNote {
    const rec = this.getRecord(id);
    if (!rec || rec.kind !== "quick") throw new AppError(404, "quick_note_not_found", `Quick note ${id} not found`);
    return this.toQuick(rec, tree);
  }

  private toQuick(rec: NoteRecord, tree: Tree): QuickNote {
    const target = rec.suggested_note_id === null ? undefined : tree.notes.find((n) => n.id === rec.suggested_note_id);
    return {
      id: rec.id,
      body: rec.body_md,
      status: rec.quick_status ?? "inbox",
      version: rec.version,
      createdAt: rec.created_at,
      updatedAt: rec.updated_at,
      suggestion: rec.suggested_action
        ? {
            action: rec.suggested_action,
            noteId: rec.suggested_note_id,
            notePath: target ? notePath(tree, target) : null,
            folderId: rec.suggested_folder_id,
            folderPath: rec.suggested_action === "new_note" ? folderPath(tree, rec.suggested_folder_id) : null,
            title: rec.suggested_title,
            reason: rec.suggestion_reason,
          }
        : null,
    };
  }

  listInbox(): QuickNote[] {
    const tree = this.getTree();
    return (
      this.db
        .prepare("SELECT * FROM notes WHERE kind = 'quick' AND quick_status IN ('inbox', 'dismissed') ORDER BY created_at DESC, id DESC")
        .all() as NoteRecord[]
    ).map((r) => this.toQuick(r, tree));
  }

  pendingTriage(limit = 10): NoteRecord[] {
    return this.db
      .prepare("SELECT * FROM notes WHERE kind = 'quick' AND quick_status = 'inbox' AND suggested_action IS NULL ORDER BY created_at LIMIT ?")
      .all(limit) as NoteRecord[];
  }

  setSuggestion(id: number, s: TriageSuggestion): void {
    this.db
      .prepare(
        "UPDATE notes SET suggested_action = ?, suggested_note_id = ?, suggested_folder_id = ?, suggested_title = ?, suggestion_reason = ? WHERE id = ? AND kind = 'quick' AND quick_status = 'inbox'",
      )
      .run(s.action, s.noteId, s.folderId, s.title, s.reason, id);
  }

  /** Marks a quick note as dealt with somewhere other than a note (e.g. turned into a reminder) and drops it from the index. */
  markQuickNoteFiled(id: number): void {
    this.db
      .prepare("UPDATE notes SET quick_status = 'filed', filed_into_note_id = NULL, indexed_at = updated_at WHERE id = ? AND kind = 'quick'")
      .run(id);
    this.db.prepare("DELETE FROM chunks WHERE note_id = ?").run(id);
    this.db.prepare("DELETE FROM links WHERE source_note_id = ?").run(id);
  }

  dismissQuickNote(id: number): QuickNote {
    const q = this.getQuickNote(id);
    if (q.status === "filed") throw new AppError(404, "quick_note_not_found", `Quick note ${id} not found`);
    this.db.prepare("UPDATE notes SET quick_status = 'dismissed' WHERE id = ?").run(id);
    return this.getQuickNote(id);
  }

  private randomInfoTarget(rec: NoteRecord): FileTarget {
    const existing = this.db
      .prepare("SELECT id FROM folders WHERE parent_id IS NULL AND name = ? COLLATE NOCASE")
      .get(RANDOM_INFO_FOLDER) as { id: number } | undefined;
    const folderId = existing?.id ?? this.createFolder({ name: RANDOM_INFO_FOLDER, parentId: null }).id;
    const base = randomInfoTitle(rec.body_md);
    const taken = this.db.prepare("SELECT 1 FROM notes WHERE folder_id = ? AND title = ? COLLATE NOCASE AND kind = 'note'");
    let title = base;
    for (let n = 2; taken.get(folderId, title); n++) title = `${base} (${n})`;
    return { action: "new_note", folderId, title };
  }

  acceptQuickNote(id: number, override?: FileTarget | { action: "random_info" }): { action: FileTarget["action"]; note: Note } {
    return this.tx(() => {
      const rec = this.getRecord(id);
      if (!rec || rec.kind !== "quick" || rec.quick_status === "filed") throw new AppError(404, "quick_note_not_found", `Quick note ${id} not found`);
      const suggested: FileTarget | null =
        rec.suggested_action === "append_to_note" && rec.suggested_note_id !== null
          ? { action: "append_to_note", noteId: rec.suggested_note_id }
          : rec.suggested_action === "new_note" && rec.suggested_title
            ? { action: "new_note", folderId: rec.suggested_folder_id, title: rec.suggested_title }
            : null;
      const target = override?.action === "random_info" ? this.randomInfoTarget(rec) : (override ?? suggested);
      if (!target) throw new AppError(400, "no_suggestion", "There is no suggestion to accept");
      const now = Date.now();
      if (target.action === "append_to_note") {
        const dest = this.getRecord(target.noteId);
        if (!dest || dest.kind !== "note") throw new AppError(409, "target_gone", "The suggested note no longer exists");
        this.writeAppend(dest, appendSeparator(dest.body_md) + rec.body_md, now);
        this.db.prepare("UPDATE notes SET quick_status = 'filed', filed_into_note_id = ?, indexed_at = updated_at WHERE id = ?").run(dest.id, id);
        this.db.prepare("DELETE FROM chunks WHERE note_id = ?").run(id);
        this.db.prepare("DELETE FROM links WHERE source_note_id = ?").run(id);
        return { action: target.action, note: this.getNote(dest.id) };
      }
      const title = cleanName(target.title, "title");
      if (target.folderId !== null) {
        const exists = this.db.prepare("SELECT 1 FROM folders WHERE id = ?").get(target.folderId);
        if (!exists) throw new AppError(409, "target_gone", "The suggested folder no longer exists");
      }
      try {
        this.db
          .prepare(
            "UPDATE notes SET kind = 'note', folder_id = ?, title = ?, quick_status = NULL, suggested_action = NULL, suggested_note_id = NULL, suggested_folder_id = NULL, suggested_title = NULL, suggestion_reason = NULL, version = version + 1, updated_at = max(?, updated_at + 1) WHERE id = ?",
          )
          .run(target.folderId, title, now, id);
      } catch (e) {
        if (isUnique(e)) throw new AppError(409, "title_taken", `A note titled "${title}" already exists in that folder`);
        throw e;
      }
      this.refreshLinks(id);
      this.resolveDangling();
      return { action: target.action, note: this.getNote(id) };
    });
  }
}
