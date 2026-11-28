import type { DB } from "./db";
import { fromBlob, toBlob } from "./db";
import type { Embedder } from "./models";
import { notePath, type Tree } from "../shared/paths";

export interface KeywordHit {
  noteId: number;
  kind: "note" | "quick";
  title: string | null;
  path: string;
  heading: string;
  snippetHtml: string;
}

export interface RetrievedChunk {
  chunkId: number;
  noteId: number;
  kind: "note" | "quick";
  title: string | null;
  path: string;
  heading: string;
  text: string;
}

interface ChunkRow {
  chunkId: number;
  noteId: number;
  kind: "note" | "quick";
  title: string | null;
  folderId: number | null;
  heading: string;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function ftsQuery(q: string, mode: "all" | "any" = "all"): string | null {
  const tokens = q.match(/[\p{L}\p{N}_]+/gu);
  if (!tokens?.length) return null;
  const quoted = tokens.map((t) => `"${t}"`);
  if (mode === "any") return quoted.join(" OR ");
  quoted[quoted.length - 1] += "*";
  return quoted.join(" ");
}

export function reciprocalRankFusion(lists: number[][], k = 60): number[] {
  const scores = new Map<number, number>();
  for (const list of lists) list.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1)));
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

function cosineDistance(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return 1 - dot / (Math.sqrt(na * nb) || 1);
}

export class Search {
  constructor(
    private db: DB,
    private embedder: Embedder,
    private vec: boolean,
    private tree: () => Tree,
  ) {}

  private pathOf(tree: Tree, r: { noteId: number; kind: string; title: string | null; folderId: number | null }): string {
    return r.kind === "quick" || !r.title ? "Inbox" : notePath(tree, { id: r.noteId, folderId: r.folderId, title: r.title });
  }

  private ftsChunkIds(match: string, limit: number): number[] {
    return (
      this.db
        .prepare("SELECT rowid AS id FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts, 5.0, 2.0, 1.0) LIMIT ?")
        .all(match, limit) as { id: number }[]
    ).map((r) => r.id);
  }

  keyword(q: string, limit = 20): KeywordHit[] {
    const match = ftsQuery(q);
    if (!match) return [];
    const rows = this.db
      .prepare(
        `SELECT c.note_id AS noteId, n.kind, n.title, n.folder_id AS folderId, c.heading,
                snippet(chunks_fts, 2, char(2), char(3), '…', 16) AS snip
         FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid JOIN notes n ON n.id = c.note_id
         WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts, 5.0, 2.0, 1.0) LIMIT 200`,
      )
      .all(match) as (Omit<ChunkRow, "chunkId"> & { snip: string })[];
    const tree = this.tree();
    const seen = new Set<number>();
    const hits: KeywordHit[] = [];
    for (const r of rows) {
      if (seen.has(r.noteId)) continue;
      seen.add(r.noteId);
      hits.push({
        noteId: r.noteId,
        kind: r.kind,
        title: r.title,
        path: this.pathOf(tree, r),
        heading: r.heading,
        snippetHtml: escapeHtml(r.snip).replaceAll("\u0002", "<mark>").replaceAll("\u0003", "</mark>"),
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  vectorChunkIds(vector: Float32Array, limit: number): number[] {
    if (this.vec) {
      return (
        this.db
          .prepare(
            "SELECT id FROM chunks WHERE embedding IS NOT NULL AND embedding_model = ? ORDER BY vec_distance_cosine(embedding, ?) LIMIT ?",
          )
          .all(this.embedder.model, toBlob(vector), limit) as { id: number }[]
      ).map((r) => r.id);
    }
    const rows = this.db.prepare("SELECT id, embedding FROM chunks WHERE embedding IS NOT NULL AND embedding_model = ?").all(this.embedder.model) as {
      id: number;
      embedding: Buffer;
    }[];
    return rows
      .map((r) => ({ id: r.id, d: cosineDistance(vector, fromBlob(r.embedding)) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, limit)
      .map((r) => r.id);
  }

  loadChunks(ids: number[]): RetrievedChunk[] {
    if (!ids.length) return [];
    const rows = this.db
      .prepare(
        `SELECT c.id AS chunkId, c.note_id AS noteId, n.kind, n.title, n.folder_id AS folderId, c.heading, c.text
         FROM chunks c JOIN notes n ON n.id = c.note_id WHERE c.id IN (${ids.map(() => "?").join(",")})`,
      )
      .all(...ids) as (ChunkRow & { text: string })[];
    const tree = this.tree();
    const byId = new Map(rows.map((r) => [r.chunkId, r]));
    return ids
      .map((id) => byId.get(id))
      .filter((r): r is ChunkRow & { text: string } => !!r)
      .map((r) => ({ chunkId: r.chunkId, noteId: r.noteId, kind: r.kind, title: r.title, path: this.pathOf(tree, r), heading: r.heading, text: r.text }));
  }

  async retrieve(question: string, limit = 8): Promise<RetrievedChunk[]> {
    const lists: number[][] = [];
    const match = ftsQuery(question, "any");
    if (match) lists.push(this.ftsChunkIds(match, 40));
    try {
      const [vector] = await this.embedder.embed([question], "query");
      if (vector) lists.push(this.vectorChunkIds(vector, 40));
    } catch {
      lists.push([]);
    }
    return this.loadChunks(reciprocalRankFusion(lists).slice(0, limit));
  }

  similarNotes(noteId: number, text: string, limit = 8): number[] {
    const own = this.db
      .prepare("SELECT embedding FROM chunks WHERE note_id = ? AND embedding IS NOT NULL AND embedding_model = ? ORDER BY position LIMIT 1")
      .get(noteId, this.embedder.model) as { embedding: Buffer } | undefined;
    const match = ftsQuery(text, "any");
    const chunkIds = own ? this.vectorChunkIds(fromBlob(own.embedding), 80) : match ? this.ftsChunkIds(match, 80) : [];
    const chunks = this.loadChunks(chunkIds);
    const out: number[] = [];
    for (const c of chunks) {
      if (c.kind !== "note" || out.includes(c.noteId)) continue;
      out.push(c.noteId);
      if (out.length >= limit) break;
    }
    return out;
  }
}
