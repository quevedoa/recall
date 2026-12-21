import { findFolderByPath, norm, RANDOM_INFO_FOLDER, randomInfoTitle, type Tree, type TreeFolder } from "../shared/paths";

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
    action: "append_to_note" | "new_note" | "make_reminder" | "none";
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
  reminders: boolean;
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

export type FileTarget =
  | { action: "append_to_note"; noteId: number }
  | { action: "new_note"; folderId: number | null; title: string }
  | { action: "random_info" }
  | { action: "make_reminder"; tz?: string };

export type Urgency = "gentle" | "normal" | "urgent";

export interface ReminderAlert {
  id: number;
  reminderId: number;
  fireAt: number;
  message: string;
  urgency: Urgency;
  status: "scheduled" | "due" | "seen" | "dismissed";
}

export interface Reminder {
  id: number;
  text: string;
  tz: string;
  title: string | null;
  eventAt: number | null;
  eventAllDay: boolean;
  eventNote: string | null;
  status: "parsing" | "needs_input" | "active" | "done";
  question: string | null;
  reason: string | null;
  sourceNoteId: number | null;
  createdAt: number;
  updatedAt: number;
  doneAt: number | null;
  alerts: ReminderAlert[];
}

export interface AlertUpdate {
  fireAt?: number;
  message?: string;
  urgency?: Urgency;
  status?: "seen" | "dismissed";
}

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

async function request<T>(method: string, url: string, body?: unknown, signal?: AbortSignal, keepalive = false): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    keepalive,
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
  saveNote: (id: number, input: { version: number; title?: string; folderId?: number | null; body?: string }, keepalive = false) =>
    request<Note>("PUT", `/api/notes/${id}`, input, undefined, keepalive),
  deleteNote: (id: number) => request<void>("DELETE", `/api/notes/${id}`),
  createFolder: (name: string, parentId: number | null) => request<TreeFolder>("POST", "/api/folders", { name, parentId }),
  updateFolder: (id: number, input: { name?: string; parentId?: number | null; position?: number }) => request<TreeFolder>("PATCH", `/api/folders/${id}`, input),
  deleteFolder: (id: number, confirm = false) => request<void>("DELETE", `/api/folders/${id}${confirm ? "?confirm=true" : ""}`),
  search: (q: string, signal?: AbortSignal) => request<{ hits: KeywordHit[] }>("GET", `/api/search?q=${encodeURIComponent(q)}`, undefined, signal),
  inbox: () => request<{ items: QuickNote[] }>("GET", "/api/quick-notes"),
  capture: (body: string) => request<QuickNote>("POST", "/api/quick-notes", { body }),
  accept: (id: number, target?: FileTarget) => request<{ action: string; note?: Note; reminder?: Reminder }>("POST", `/api/quick-notes/${id}/accept`, target),
  dismiss: (id: number) => request<QuickNote>("POST", `/api/quick-notes/${id}/dismiss`),
  tasks: () => request<{ tasks: Task[] }>("GET", "/api/tasks"),
  createTask: (title: string, column: TaskColumn, index?: number) => request<Task>("POST", "/api/tasks", { title, column, index }),
  updateTask: (id: number, input: { title?: string; column?: TaskColumn; index?: number; done?: boolean }) => request<Task>("PATCH", `/api/tasks/${id}`, input),
  deleteTask: (id: number) => request<void>("DELETE", `/api/tasks/${id}`),
  reminders: () => request<{ reminders: Reminder[]; now: number }>("GET", "/api/reminders"),
  createReminder: (text: string, tz: string) => request<Reminder>("POST", "/api/reminders", { text, tz }),
  updateReminder: (id: number, input: { text?: string; tz?: string; answer?: string; done?: boolean }) => request<Reminder>("PATCH", `/api/reminders/${id}`, input),
  deleteReminder: (id: number) => request<void>("DELETE", `/api/reminders/${id}`),
  addAlert: (reminderId: number, input: { fireAt: number; message?: string; urgency?: Urgency }) => request<Reminder>("POST", `/api/reminders/${reminderId}/alerts`, input),
  updateAlert: (id: number, input: AlertUpdate) => request<Reminder>("PATCH", `/api/reminder-alerts/${id}`, input),
  deleteAlert: (id: number) => request<Reminder>("DELETE", `/api/reminder-alerts/${id}`),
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

export async function fileInRandomInfo({ id, body }: Pick<QuickNote, "id" | "body">): Promise<Note | undefined> {
  try {
    return (await api.accept(id, { action: "random_info" })).note;
  } catch (error) {
    // A server started before this action was added rejects it before making any changes.
    if (!(error instanceof ApiError && error.status === 400 && error.code === "invalid_request")) throw error;
  }

  let tree = await api.tree();
  let folderId = findFolderByPath(tree, RANDOM_INFO_FOLDER);
  if (folderId == null) {
    try {
      folderId = (await api.createFolder(RANDOM_INFO_FOLDER, null)).id;
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "folder_exists")) throw error;
      tree = await api.tree();
      folderId = findFolderByPath(tree, RANDOM_INFO_FOLDER);
      if (folderId == null) throw error;
    }
  }

  const titles = new Set(tree.notes.filter((note) => note.folderId === folderId).map((note) => norm(note.title)));
  const base = randomInfoTitle(body);
  let title = base;
  let suffix = 2;
  for (;;) {
    while (titles.has(norm(title))) title = `${base} (${suffix++})`;
    try {
      return (await api.accept(id, { action: "new_note", folderId, title })).note;
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "title_taken")) throw error;
      titles.add(norm(title));
    }
  }
}
