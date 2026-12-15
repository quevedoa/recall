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

export type TriageAction = "append_to_note" | "new_note" | "make_reminder" | "none";

export interface TriageSuggestion {
  action: TriageAction;
  noteId: number | null;
  folderId: number | null;
  title: string | null;
  reason: string;
}

export type Urgency = "gentle" | "normal" | "urgent";

/** What the reminder planner is told: the request, plus enough calendar context to resolve dates. */
export interface ReminderPlanInput {
  /** What the person asked to be reminded of. */
  text: string;
  /** Earlier follow-up questions and the person's answers, if any. */
  answers: string;
  /** The current local date and time, e.g. "Mon 2026-12-14 21:30". */
  now: string;
  timeZone: string;
  /** The coming days with their weekdays, e.g. "Fri 2026-12-18". */
  calendar: string[];
}

/** The planner's raw answer, in local wall time; the server validates it before using it. */
export interface ReminderPlanDraft {
  title: string;
  eventDate: string | null;
  eventTime: string | null;
  eventDescription: string | null;
  alerts: { date: string; time: string | null; message: string; urgency: Urgency }[];
  question: string | null;
  reason: string;
}

export interface LanguageModel {
  readonly available: boolean;
  ask(question: string, documents: AskDocument[], signal: AbortSignal): AsyncIterable<AskEvent>;
  triage(input: TriageInput, signal?: AbortSignal): Promise<TriageSuggestion>;
  /** Null when the model declined to answer. */
  planReminder(input: ReminderPlanInput, signal?: AbortSignal): Promise<ReminderPlanDraft | null>;
}

export class ModelUnavailableError extends Error {
  constructor(what: string) {
    super(`${what} is not configured`);
  }
}
