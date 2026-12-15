/*
 * Reminders: the person says what they want to be reminded of ("order Sam's gift so it arrives by 11/20"),
 * a cheap model plans a short run of alerts leading up to it, and the plan goes live straight away.
 *
 * The background loop plans reminders still in `parsing`, and flips alerts whose time has come from
 * `scheduled` to `due`. The app shows due alerts until they are handled; the iOS shell books the upcoming
 * ones as local notifications. Like triage, the work is derived from row state, so a restart loses nothing.
 */
import type { DB } from "./db";
import type { LanguageModel, ReminderPlanDraft, ReminderPlanInput, Urgency } from "./models";
import { AppError, type Storage } from "./storage";
import { calendar, describeNow, isValidTimeZone, localParts, parseDate, parseTime, zonedToUtc } from "./time";

export type ReminderStatus = "parsing" | "needs_input" | "active" | "done";
export type AlertStatus = "scheduled" | "due" | "seen" | "dismissed";

export interface ReminderAlert {
  id: number;
  reminderId: number;
  fireAt: number;
  message: string;
  urgency: Urgency;
  status: AlertStatus;
}

export interface Reminder {
  id: number;
  text: string;
  answers: string;
  tz: string;
  title: string | null;
  eventAt: number | null;
  eventAllDay: boolean;
  eventNote: string | null;
  status: ReminderStatus;
  question: string | null;
  reason: string | null;
  sourceNoteId: number | null;
  createdAt: number;
  updatedAt: number;
  doneAt: number | null;
  alerts: ReminderAlert[];
}

/** An upcoming alert, with its reminder's title: what the phone books as a notification. */
export interface UpcomingAlert extends ReminderAlert {
  title: string;
}

/** A validated plan, in UTC milliseconds. */
export interface Plan {
  title: string;
  eventAt: number | null;
  eventAllDay: boolean;
  eventNote: string | null;
  alerts: { fireAt: number; message: string; urgency: Urgency }[];
  question: string | null;
  reason: string;
}

interface ReminderRow {
  id: number;
  source_text: string;
  answers: string;
  tz: string;
  title: string | null;
  event_at: number | null;
  event_all_day: number;
  event_note: string | null;
  status: ReminderStatus;
  question: string | null;
  plan_reason: string | null;
  source_note_id: number | null;
  created_at: number;
  updated_at: number;
  done_at: number | null;
}

interface AlertRow {
  id: number;
  reminder_id: number;
  fire_at: number;
  message: string;
  urgency: Urgency;
  status: AlertStatus;
}

const MAX_TEXT = 2000;
const MAX_ANSWER = 500;
const MAX_MESSAGE = 300;
const MAX_ALERTS = 8;
const CALENDAR_DAYS = 60;
const DAY = 86_400_000;
/** Plans further out than this are treated as a misread date. */
const HORIZON = 400 * DAY;
/** Alerts closer together than this are merged into one. */
const MERGE_WITHIN = 45 * 60_000;
/** An alert with no time of day is sent at this local hour. */
const DEFAULT_HOUR = 9;
const DONE_SHOWN = 20;
const URGENCY_RANK: Record<Urgency, number> = { gentle: 0, normal: 1, urgent: 2 };

const toAlert = (r: AlertRow): ReminderAlert => ({
  id: r.id,
  reminderId: r.reminder_id,
  fireAt: r.fire_at,
  message: r.message,
  urgency: r.urgency,
  status: r.status,
});

const clip = (s: string | null | undefined, n: number) => (s ?? "").trim().replace(/\s+/g, " ").slice(0, n);

function cleanText(text: string): string {
  const t = text.trim();
  if (!t) throw new AppError(400, "empty", "Say what you want to be reminded of");
  if (t.length > MAX_TEXT) throw new AppError(400, "too_long", `A reminder can be at most ${MAX_TEXT} characters`);
  return t;
}

function cleanMessage(message: string): string {
  const m = clip(message, MAX_MESSAGE);
  if (!m) throw new AppError(400, "empty", "An alert needs a message");
  return m;
}

function cleanTime(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) throw new AppError(400, "invalid_time", "Invalid alert time");
  return Math.round(ms);
}

/** The model's input for one reminder: the request, plus today's date and a calendar to read dates from. */
export function buildPlanInput(text: string, answers: string, tz: string, now: number): ReminderPlanInput {
  return { text, answers, now: describeNow(now, tz), timeZone: tz, calendar: calendar(now, tz, CALENDAR_DAYS) };
}

/**
 * Turns the model's draft into a plan that is safe to schedule: real dates only, nothing in the past or
 * absurdly far ahead, untimed alerts at 09:00, near-duplicates merged, a cap on the count. A plan that
 * ends up with no alerts and no question gets a single alert now, so a request is never silently dropped.
 */
export function validatePlan(draft: ReminderPlanDraft, text: string, tz: string, now: number): Plan {
  const today = localParts(now, tz);
  const title = clip(draft.title, 120) || clip(text.split("\n")[0], 80) || "Reminder";
  const reason = clip(draft.reason, 500);

  let eventAt: number | null = null;
  let eventAllDay = false;
  const eventDate = parseDate(draft.eventDate);
  if (eventDate) {
    const time = parseTime(draft.eventTime);
    eventAllDay = !time;
    eventAt = zonedToUtc({ ...eventDate, hour: time?.hour ?? 0, minute: time?.minute ?? 0 }, tz);
    if (eventAt > now + HORIZON) eventAt = null;
  }
  const eventNote = eventAt === null ? null : clip(draft.eventDescription, 120) || null;

  let alerts: Plan["alerts"] = [];
  for (const a of draft.alerts ?? []) {
    const date = parseDate(a.date);
    if (!date) continue;
    const time = parseTime(a.time);
    let fireAt = zonedToUtc({ ...date, hour: time?.hour ?? DEFAULT_HOUR, minute: time?.minute ?? 0 }, tz);
    // "Today", with no time, asked for after 09:00: send it now rather than lose it.
    const isToday = date.year === today.year && date.month === today.month && date.day === today.day;
    if (!time && isToday && fireAt < now) fireAt = now;
    if (fireAt < now - 60_000 || fireAt > now + HORIZON) continue;
    const urgency: Urgency = a.urgency in URGENCY_RANK ? a.urgency : "normal";
    alerts.push({ fireAt: Math.max(fireAt, now), message: clip(a.message, MAX_MESSAGE) || title, urgency });
  }
  alerts.sort((a, b) => a.fireAt - b.fireAt);

  // Merge near-duplicates, keeping the more urgent one (or the later one, which is usually more specific).
  const merged: Plan["alerts"] = [];
  for (const a of alerts) {
    const last = merged[merged.length - 1];
    if (last && a.fireAt - last.fireAt < MERGE_WITHIN) {
      if (URGENCY_RANK[a.urgency] >= URGENCY_RANK[last.urgency]) merged[merged.length - 1] = a;
      continue;
    }
    merged.push(a);
  }
  alerts = merged.length > MAX_ALERTS ? [merged[0]!, ...merged.slice(-(MAX_ALERTS - 1))] : merged;

  // Alerts win over a question: the person asked for reminders to go live right away.
  if (alerts.length) return { title, eventAt, eventAllDay, eventNote, alerts, question: null, reason };

  const question = clip(draft.question, 300);
  if (question) return { title, eventAt, eventAllDay, eventNote, alerts: [], question, reason };
  if (eventAt !== null && eventAt < now - DAY / 2) {
    const when = new Date(eventAt).toLocaleDateString("en-US", { timeZone: tz, month: "short", day: "numeric", year: "numeric" });
    return { title, eventAt, eventAllDay, eventNote, alerts: [], question: `${when} has already passed. When should I remind you?`, reason };
  }
  return { title, eventAt, eventAllDay, eventNote, alerts: [{ fireAt: now, message: title, urgency: "normal" }], question: null, reason };
}

export class Reminders {
  private failures = new Map<number, number>();

  constructor(
    readonly db: DB,
    private llm: LanguageModel,
    readonly defaultTz: string,
    private retryAfterMs = 60_000,
  ) {}

  private tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  private zone(tz: string | undefined): string {
    if (tz === undefined || tz === "") return this.defaultTz;
    if (!isValidTimeZone(tz)) throw new AppError(400, "invalid_tz", `Unknown time zone "${tz}"`);
    return tz;
  }

  private row(id: number): ReminderRow {
    const r = this.db.prepare("SELECT * FROM reminders WHERE id = ?").get(id) as ReminderRow | undefined;
    if (!r) throw new AppError(404, "reminder_not_found", `Reminder ${id} not found`);
    return r;
  }

  private alertRow(id: number): AlertRow {
    const r = this.db.prepare("SELECT * FROM reminder_alerts WHERE id = ?").get(id) as AlertRow | undefined;
    if (!r) throw new AppError(404, "alert_not_found", `Alert ${id} not found`);
    return r;
  }

  private toReminder(r: ReminderRow, alerts: ReminderAlert[]): Reminder {
    return {
      id: r.id,
      text: r.source_text,
      answers: r.answers,
      tz: r.tz,
      title: r.title,
      eventAt: r.event_at,
      eventAllDay: !!r.event_all_day,
      eventNote: r.event_note,
      status: r.status,
      question: r.question,
      reason: r.plan_reason,
      sourceNoteId: r.source_note_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      doneAt: r.done_at,
      alerts,
    };
  }

  private touch(id: number, now = Date.now()) {
    this.db.prepare("UPDATE reminders SET updated_at = max(?, updated_at + 1) WHERE id = ?").run(now, id);
  }

  get(id: number): Reminder {
    const r = this.row(id);
    const alerts = (this.db.prepare("SELECT * FROM reminder_alerts WHERE reminder_id = ? ORDER BY fire_at, id").all(id) as AlertRow[]).map(toAlert);
    return this.toReminder(r, alerts);
  }

  /** Open reminders, newest first, then the most recently finished ones. */
  list(): Reminder[] {
    const rows = [
      ...(this.db.prepare("SELECT * FROM reminders WHERE status != 'done' ORDER BY created_at DESC, id DESC").all() as ReminderRow[]),
      ...(this.db.prepare("SELECT * FROM reminders WHERE status = 'done' ORDER BY done_at DESC, id DESC LIMIT ?").all(DONE_SHOWN) as ReminderRow[]),
    ];
    if (!rows.length) return [];
    const byReminder = new Map<number, ReminderAlert[]>();
    const alerts = this.db
      .prepare(`SELECT * FROM reminder_alerts WHERE reminder_id IN (${rows.map(() => "?").join(",")}) ORDER BY fire_at, id`)
      .all(...rows.map((r) => r.id)) as AlertRow[];
    for (const a of alerts) {
      if (!byReminder.has(a.reminder_id)) byReminder.set(a.reminder_id, []);
      byReminder.get(a.reminder_id)!.push(toAlert(a));
    }
    return rows.map((r) => this.toReminder(r, byReminder.get(r.id) ?? []));
  }

  create(input: { text: string; tz?: string; sourceNoteId?: number | null }): Reminder {
    const text = cleanText(input.text);
    const tz = this.zone(input.tz);
    const now = Date.now();
    const id = Number(
      this.db
        .prepare("INSERT INTO reminders (source_text, tz, status, source_note_id, created_at, updated_at) VALUES (?, ?, 'parsing', ?, ?, ?)")
        .run(text, tz, input.sourceNoteId ?? null, now, now).lastInsertRowid,
    );
    return this.get(id);
  }

  /** Turns an Inbox quick note into a reminder, and files the quick note away. */
  fromQuickNote(storage: Storage, noteId: number, tz?: string): Reminder {
    return this.tx(() => {
      const rec = storage.getRecord(noteId);
      if (!rec || rec.kind !== "quick" || rec.quick_status === "filed") throw new AppError(404, "quick_note_not_found", `Quick note ${noteId} not found`);
      const reminder = this.create({ text: rec.body_md, tz, sourceNoteId: noteId });
      storage.markQuickNoteFiled(noteId);
      return reminder;
    });
  }

  /**
   * `done` finishes the reminder (its remaining alerts are dismissed) or reopens it. New `text` replaces the
   * request and plans it again from scratch; `answer` replies to the planner's question and plans again.
   */
  update(id: number, input: { text?: string; answer?: string; done?: boolean; tz?: string }): Reminder {
    return this.tx(() => {
      const r = this.row(id);
      const now = Date.now();
      if (input.text !== undefined) {
        const text = cleanText(input.text);
        const tz = input.tz === undefined ? r.tz : this.zone(input.tz);
        if (text !== r.source_text || tz !== r.tz) {
          this.db
            .prepare("UPDATE reminders SET source_text = ?, tz = ?, answers = '', question = NULL, status = 'parsing', done_at = NULL WHERE id = ?")
            .run(text, tz, id);
          this.failures.delete(id);
        }
      }
      if (input.answer !== undefined) {
        const cur = this.row(id);
        if (cur.status !== "needs_input") throw new AppError(409, "no_question", "This reminder isn't waiting for an answer");
        const answer = clip(input.answer, MAX_ANSWER);
        if (!answer) throw new AppError(400, "empty", "Type an answer");
        const answers = `${cur.answers}Q: ${cur.question ?? ""}\nA: ${answer}\n`;
        this.db.prepare("UPDATE reminders SET answers = ?, question = NULL, status = 'parsing' WHERE id = ?").run(answers, id);
        this.failures.delete(id);
      }
      if (input.done !== undefined) {
        const cur = this.row(id);
        if (input.done && cur.status !== "done") {
          this.db.prepare("UPDATE reminders SET status = 'done', done_at = ? WHERE id = ?").run(now, id);
          this.db
            .prepare("UPDATE reminder_alerts SET status = 'dismissed', updated_at = ? WHERE reminder_id = ? AND status IN ('scheduled', 'due')")
            .run(now, id);
        } else if (!input.done && cur.status === "done") {
          const planned = cur.title !== null || cur.question !== null;
          const status: ReminderStatus = !planned ? "parsing" : cur.question !== null ? "needs_input" : "active";
          this.db.prepare("UPDATE reminders SET status = ?, done_at = NULL WHERE id = ?").run(status, id);
        }
      }
      this.touch(id, now);
      return this.get(id);
    });
  }

  delete(id: number): void {
    this.row(id);
    this.db.prepare("DELETE FROM reminders WHERE id = ?").run(id);
    this.failures.delete(id);
  }

  /** Adds an alert by hand. It also answers a pending question: the reminder goes live. */
  addAlert(reminderId: number, input: { fireAt: number; message?: string; urgency?: Urgency }): Reminder {
    return this.tx(() => {
      const r = this.row(reminderId);
      if (r.status === "parsing") throw new AppError(409, "planning", "Wait for the plan before adding alerts");
      const now = Date.now();
      const fireAt = cleanTime(input.fireAt);
      const message = input.message === undefined || !input.message.trim() ? (r.title ?? clip(r.source_text, MAX_MESSAGE)) : cleanMessage(input.message);
      this.db
        .prepare("INSERT INTO reminder_alerts (reminder_id, fire_at, message, urgency, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(reminderId, fireAt, message, input.urgency ?? "normal", fireAt > now ? "scheduled" : "due", now, now);
      if (r.status === "needs_input") {
        this.db.prepare("UPDATE reminders SET status = 'active', question = NULL, title = ifnull(title, ?) WHERE id = ?").run(clip(r.source_text, 80), reminderId);
      }
      this.touch(reminderId, now);
      return this.get(reminderId);
    });
  }

  /** Moves (or snoozes) an alert, rewords it, or marks it seen or dismissed. */
  updateAlert(id: number, input: { fireAt?: number; message?: string; urgency?: Urgency; status?: "seen" | "dismissed" }): Reminder {
    return this.tx(() => {
      const a = this.alertRow(id);
      const now = Date.now();
      if (input.message !== undefined) this.db.prepare("UPDATE reminder_alerts SET message = ? WHERE id = ?").run(cleanMessage(input.message), id);
      if (input.urgency !== undefined) this.db.prepare("UPDATE reminder_alerts SET urgency = ? WHERE id = ?").run(input.urgency, id);
      if (input.fireAt !== undefined) {
        const fireAt = cleanTime(input.fireAt);
        this.db.prepare("UPDATE reminder_alerts SET fire_at = ?, status = ? WHERE id = ?").run(fireAt, fireAt > now ? "scheduled" : "due", id);
        // Snoozing an alert of a finished reminder brings the reminder back.
        const r = this.row(a.reminder_id);
        if (r.status === "done") this.db.prepare("UPDATE reminders SET status = 'active', done_at = NULL WHERE id = ?").run(r.id);
      }
      if (input.status !== undefined) this.db.prepare("UPDATE reminder_alerts SET status = ? WHERE id = ?").run(input.status, id);
      this.db.prepare("UPDATE reminder_alerts SET updated_at = ? WHERE id = ?").run(now, id);
      this.touch(a.reminder_id, now);
      return this.get(a.reminder_id);
    });
  }

  deleteAlert(id: number): Reminder {
    const a = this.alertRow(id);
    this.db.prepare("DELETE FROM reminder_alerts WHERE id = ?").run(id);
    this.touch(a.reminder_id);
    return this.get(a.reminder_id);
  }

  /** Alerts still to come for live reminders, soonest first: what the phone books as notifications. */
  upcoming(now = Date.now(), limit = 60): UpcomingAlert[] {
    const rows = this.db
      .prepare(
        `SELECT a.*, ifnull(r.title, r.source_text) AS title FROM reminder_alerts a JOIN reminders r ON r.id = a.reminder_id
         WHERE a.status = 'scheduled' AND a.fire_at > ? AND r.status = 'active' ORDER BY a.fire_at, a.id LIMIT ?`,
      )
      .all(now, limit) as (AlertRow & { title: string })[];
    return rows.map((r) => ({ ...toAlert(r), title: clip(r.title, 120) }));
  }

  /** Flips alerts whose time has come to `due`. */
  markDue(now = Date.now()): number {
    return this.db
      .prepare(
        "UPDATE reminder_alerts SET status = 'due', updated_at = ? WHERE status = 'scheduled' AND fire_at <= ? AND reminder_id IN (SELECT id FROM reminders WHERE status = 'active')",
      )
      .run(now, now).changes;
  }

  /**
   * Stores a plan, unless the reminder changed while the model was thinking (edited, answered, deleted):
   * then the plan is stale and dropped, and the loop plans the new version.
   */
  applyPlan(id: number, plan: Plan, planned: { text: string; answers: string }, now = Date.now()): boolean {
    return this.tx(() => {
      const r = this.db.prepare("SELECT * FROM reminders WHERE id = ?").get(id) as ReminderRow | undefined;
      if (!r || r.status !== "parsing" || r.source_text !== planned.text || r.answers !== planned.answers) return false;
      this.db.prepare("DELETE FROM reminder_alerts WHERE reminder_id = ?").run(id);
      const insert = this.db.prepare(
        "INSERT INTO reminder_alerts (reminder_id, fire_at, message, urgency, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const a of plan.alerts) insert.run(id, a.fireAt, a.message, a.urgency, a.fireAt > now ? "scheduled" : "due", now, now);
      this.db
        .prepare(
          "UPDATE reminders SET title = ?, event_at = ?, event_all_day = ?, event_note = ?, question = ?, plan_reason = ?, status = ?, updated_at = max(?, updated_at + 1) WHERE id = ?",
        )
        .run(plan.title, plan.eventAt, plan.eventAllDay ? 1 : 0, plan.eventNote, plan.question, plan.reason, plan.question ? "needs_input" : "active", now, id);
      return true;
    });
  }

  async planOne(id: number, now = Date.now(), signal?: AbortSignal): Promise<boolean> {
    const r = this.row(id);
    const input = buildPlanInput(r.source_text, r.answers, r.tz, now);
    const draft = await this.llm.planReminder(input, signal);
    const plan: Plan = draft
      ? validatePlan(draft, r.source_text, r.tz, now)
      : { title: clip(r.source_text, 80), eventAt: null, eventAllDay: false, eventNote: null, alerts: [], question: "I couldn't work out when to remind you. When should it be?", reason: "" };
    return this.applyPlan(id, plan, { text: r.source_text, answers: r.answers }, now);
  }

  /** Plans reminders waiting in `parsing`. A failure is retried after a pause. */
  async planPending(now = Date.now()): Promise<number> {
    if (!this.llm.available) return 0;
    const ids = (this.db.prepare("SELECT id FROM reminders WHERE status = 'parsing' ORDER BY created_at LIMIT 10").all() as { id: number }[]).map((r) => r.id);
    let done = 0;
    for (const id of ids) {
      const failedAt = this.failures.get(id);
      if (failedAt !== undefined && now - failedAt < this.retryAfterMs) continue;
      try {
        if (await this.planOne(id)) done++;
        this.failures.delete(id);
      } catch (e) {
        this.failures.set(id, now);
        console.error(`planning failed for reminder ${id}:`, (e as Error).message);
      }
    }
    return done;
  }
}
