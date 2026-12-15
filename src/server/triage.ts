import { folderPath, isValidName, norm, notePath, type Tree } from "../shared/paths";
import type { LanguageModel, TriageInput, TriageSuggestion } from "./models";
import type { Search } from "./search";
import type { NoteRecord, Storage } from "./storage";

const NONE = (reason: string): TriageSuggestion => ({ action: "none", noteId: null, folderId: null, title: null, reason });

export function buildTriageInput(tree: Tree, rec: NoteRecord, candidateIds: number[], bodies: Map<number, string>): TriageInput {
  return {
    text: rec.body_md,
    candidates: candidateIds
      .map((id) => tree.notes.find((n) => n.id === id))
      .filter((n) => !!n)
      .map((n) => ({ noteId: n.id, path: notePath(tree, n), excerpt: (bodies.get(n.id) ?? "").slice(0, 600) })),
    folders: tree.folders.map((f) => ({ folderId: f.id, path: folderPath(tree, f.id) })),
  };
}

export function validateSuggestion(s: TriageSuggestion, input: TriageInput, tree: Tree): TriageSuggestion {
  const reason = (s.reason ?? "").slice(0, 500);
  if (s.action === "append_to_note") {
    if (s.noteId === null || !input.candidates.some((c) => c.noteId === s.noteId)) return NONE("Suggested note was not among the candidates");
    return { action: "append_to_note", noteId: s.noteId, folderId: null, title: null, reason };
  }
  if (s.action === "new_note") {
    const folderId = s.folderId ?? null;
    if (folderId !== null && !input.folders.some((f) => f.folderId === folderId)) return NONE("Suggested folder does not exist");
    const title = (s.title ?? "").trim();
    if (!isValidName(title)) return NONE("Suggested title was invalid");
    if (tree.notes.some((n) => n.folderId === folderId && norm(n.title) === norm(title))) return NONE("Suggested title is already taken");
    return { action: "new_note", noteId: null, folderId, title, reason };
  }
  if (s.action === "make_reminder") return { action: "make_reminder", noteId: null, folderId: null, title: null, reason };
  return NONE(reason || "No confident placement");
}

export class Triager {
  private failures = new Map<number, number>();

  constructor(
    private storage: Storage,
    private search: Search,
    private llm: LanguageModel,
    private retryAfterMs = 60_000,
  ) {}

  async triageOne(rec: NoteRecord, signal?: AbortSignal): Promise<TriageSuggestion> {
    const tree = this.storage.getTree();
    const candidateIds = this.search.similarNotes(rec.id, rec.body_md);
    const bodies = new Map(candidateIds.map((id) => [id, this.storage.getRecord(id)?.body_md ?? ""]));
    const input = buildTriageInput(tree, rec, candidateIds, bodies);
    const suggestion = validateSuggestion(await this.llm.triage(input, signal), input, tree);
    this.storage.setSuggestion(rec.id, suggestion);
    return suggestion;
  }

  async triagePending(now = Date.now()): Promise<number> {
    if (!this.llm.available) return 0;
    let done = 0;
    for (const rec of this.storage.pendingTriage()) {
      const failedAt = this.failures.get(rec.id);
      if (failedAt !== undefined && now - failedAt < this.retryAfterMs) continue;
      try {
        await this.triageOne(rec);
        this.failures.delete(rec.id);
        done++;
      } catch (e) {
        this.failures.set(rec.id, now);
        console.error(`triage failed for quick note ${rec.id}:`, (e as Error).message);
      }
    }
    return done;
  }
}
