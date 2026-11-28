import { createHash } from "node:crypto";
import type { DB } from "./db";
import { toBlob } from "./db";
import { splitSections } from "../shared/markdown";
import { notePath, type Tree } from "../shared/paths";
import type { Embedder } from "./models";
import type { NoteRecord, Storage } from "./storage";

export interface ChunkDraft {
  heading: string;
  text: string;
  hash: string;
}

export function buildChunks(path: string, body: string): ChunkDraft[] {
  return splitSections(body).map((s) => {
    const prefix = s.heading ? `${path} > ${s.heading}` : path;
    const text = s.text ? `${prefix}\n\n${s.text}` : prefix;
    return { heading: s.heading, text, hash: createHash("sha256").update(text).digest("hex") };
  });
}

export function displayPath(tree: Tree, rec: Pick<NoteRecord, "id" | "kind" | "folder_id" | "title">): string {
  if (rec.kind === "quick" || !rec.title) return "Inbox";
  return notePath(tree, { id: rec.id, folderId: rec.folder_id, title: rec.title });
}

export class Indexer {
  private db: DB;

  constructor(
    private storage: Storage,
    private embedder: Embedder,
  ) {
    this.db = storage.db;
  }

  reindexPending(limit = 50): number {
    const rows = this.db
      .prepare(
        "SELECT * FROM notes WHERE (indexed_at IS NULL OR updated_at > indexed_at) AND NOT (kind = 'quick' AND quick_status = 'filed') ORDER BY updated_at LIMIT ?",
      )
      .all(limit) as NoteRecord[];
    if (!rows.length) return 0;
    const tree = this.storage.getTree();
    for (const rec of rows) this.reindexNote(rec, tree);
    return rows.length;
  }

  private reindexNote(rec: NoteRecord, tree: Tree): void {
    const drafts = buildChunks(displayPath(tree, rec), rec.body_md);
    this.storage.tx(() => {
      const existing = new Map(
        (
          this.db.prepare("SELECT hash, embedding, embedding_model FROM chunks WHERE note_id = ? AND embedding IS NOT NULL").all(rec.id) as {
            hash: string;
            embedding: Buffer;
            embedding_model: string;
          }[]
        ).map((c) => [c.hash, c]),
      );
      this.db.prepare("DELETE FROM chunks WHERE note_id = ?").run(rec.id);
      const insert = this.db.prepare(
        "INSERT INTO chunks (note_id, position, heading, text, hash, embedding, embedding_model) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      drafts.forEach((d, i) => {
        const prev = existing.get(d.hash);
        insert.run(rec.id, i, d.heading, d.text, d.hash, prev?.embedding ?? null, prev?.embedding_model ?? null);
      });
      this.db.prepare("UPDATE notes SET indexed_at = updated_at WHERE id = ? AND updated_at = ?").run(rec.id, rec.updated_at);
    });
  }

  async embedPending(batch = 32): Promise<number> {
    const rows = this.db
      .prepare("SELECT id, text FROM chunks WHERE embedding IS NULL OR embedding_model IS NOT ? ORDER BY id LIMIT ?")
      .all(this.embedder.model, batch) as { id: number; text: string }[];
    if (!rows.length) return 0;
    const vectors = await this.embedder.embed(
      rows.map((r) => r.text),
      "document",
    );
    const update = this.db.prepare("UPDATE chunks SET embedding = ?, embedding_model = ? WHERE id = ?");
    this.storage.tx(() => rows.forEach((r, i) => update.run(toBlob(vectors[i]!), this.embedder.model, r.id)));
    return rows.length;
  }

  async runUntilIdle(): Promise<void> {
    while (this.reindexPending() > 0);
    while ((await this.embedPending()) > 0);
  }
}
