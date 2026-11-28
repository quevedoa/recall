export interface Embedder {
  readonly model: string;
  embed(texts: string[], purpose: "document" | "query"): Promise<Float32Array[]>;
}

export interface AskDocument {
  title: string;
  text: string;
}

export type AskEvent =
  | { type: "text"; text: string }
  | { type: "citation"; documentIndex: number; citedText: string };

export interface TriageCandidate {
  noteId: number;
  path: string;
  excerpt: string;
}

export interface TriageFolder {
  folderId: number;
  path: string;
}

export interface TriageInput {
  text: string;
  candidates: TriageCandidate[];
  folders: TriageFolder[];
}

export type TriageAction = "append_to_note" | "new_note" | "none";

export interface TriageSuggestion {
  action: TriageAction;
  noteId: number | null;
  folderId: number | null;
  title: string | null;
  reason: string;
}

export interface LanguageModel {
  readonly available: boolean;
  ask(question: string, documents: AskDocument[], signal: AbortSignal): AsyncIterable<AskEvent>;
  triage(input: TriageInput, signal?: AbortSignal): Promise<TriageSuggestion>;
}

export class ModelUnavailableError extends Error {
  constructor(what: string) {
    super(`${what} is not configured`);
  }
}
