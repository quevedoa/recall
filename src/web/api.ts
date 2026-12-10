import type { Tree, TreeFolder } from "../shared/paths";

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
  updatedAt: number;
  backlinks: Backlink[];
}

export interface QuickNote {
  id: number;
  body: string;
  status: "inbox" | "dismissed";
  version: number;
  createdAt: number;
  suggestion: null | {
    action: "append_to_note" | "new_note" | "none";
    noteId: number | null;
    notePath: string | null;
    folderId: number | null;
    folderPath: string | null;
    title: string | null;
    reason: string | null;
  };
}

export interface KeywordHit {
  noteId: number;
  kind: "note" | "quick";
  title: string | null;
  path: string;
  heading: string;
  snippetHtml: string;
}

export interface Status {
  ask: boolean;
  triage: boolean;
  embeddingModel: string;
}

export type TaskColumn = "current" | "high" | "medium" | "low" | "backlog";

export interface Task {
  id: number;
  title: string;
  column: TaskColumn;
  position: number;
  done: boolean;
  createdAt: number;
  updatedAt: number;
  doneAt: number | null;
}

export type FileTarget = { action: "append_to_note"; noteId: number } | { action: "new_note"; folderId: number | null; title: string };

export type AskEvent =
  | { type: "sources"; sources: { index: number; noteId: number; kind: string; title: string | null; path: string; heading: string }[] }
  | { type: "text"; text: string }
  | { type: "citation"; index: number; noteId: number | null; citedText: string }
  | { type: "error"; message: string }
  | { type: "done" };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: any,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json.error ?? "error", json.message ?? res.statusText, json.details);
  return json as T;
}

export const api = {
  status: () => request<Status>("GET", "/api/status"),
  tree: () => request<Tree>("GET", "/api/tree"),
  note: (id: number) => request<Note>("GET", `/api/notes/${id}`),
  createNote: (title: string, folderId: number | null, body = "") => request<Note>("POST", "/api/notes", { title, folderId, body }),
  saveNote: (id: number, input: { version: number; title?: string; folderId?: number | null; body?: string }) =>
    request<Note>("PUT", `/api/notes/${id}`, input),
  deleteNote: (id: number) => request<void>("DELETE", `/api/notes/${id}`),
  createFolder: (name: string, parentId: number | null) => request<TreeFolder>("POST", "/api/folders", { name, parentId }),
  updateFolder: (id: number, input: { name?: string; parentId?: number | null; position?: number }) => request<TreeFolder>("PATCH", `/api/folders/${id}`, input),
  deleteFolder: (id: number, confirm = false) => request<void>("DELETE", `/api/folders/${id}${confirm ? "?confirm=true" : ""}`),
  search: (q: string, signal?: AbortSignal) => request<{ hits: KeywordHit[] }>("GET", `/api/search?q=${encodeURIComponent(q)}`, undefined, signal),
  inbox: () => request<{ items: QuickNote[] }>("GET", "/api/quick-notes"),
  capture: (body: string) => request<QuickNote>("POST", "/api/quick-notes", { body }),
  accept: (id: number, target?: FileTarget) => request<{ action: string; note: Note }>("POST", `/api/quick-notes/${id}/accept`, target),
  dismiss: (id: number) => request<QuickNote>("POST", `/api/quick-notes/${id}/dismiss`),
  tasks: () => request<{ tasks: Task[] }>("GET", "/api/tasks"),
  createTask: (title: string, column: TaskColumn, index?: number) => request<Task>("POST", "/api/tasks", { title, column, index }),
  updateTask: (id: number, input: { title?: string; column?: TaskColumn; index?: number; done?: boolean }) => request<Task>("PATCH", `/api/tasks/${id}`, input),
  deleteTask: (id: number) => request<void>("DELETE", `/api/tasks/${id}`),
  async *ask(question: string, signal: AbortSignal): AsyncGenerator<AskEvent> {
    const res = await fetch("/api/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question }),
      signal,
    });
    if (!res.ok || !res.body) {
      const json = await res.json().catch(() => ({}));
      throw new ApiError(res.status, json.error ?? "error", json.message ?? res.statusText);
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) yield JSON.parse(line) as AskEvent;
      }
    }
  },
};
