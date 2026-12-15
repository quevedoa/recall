/*
 * Reminders: type what you want to be reminded of; the server's model plans a few alerts leading up to it,
 * and the plan goes live at once. Here you see what's due now, every live reminder with its plan (move,
 * reword or delete any alert, or add your own), and the ones you finished.
 *
 * Due alerts stay until handled: Done finishes the reminder (its later alerts stop), Snooze moves the
 * alert, Got it clears it. A due alert that turns up while the app is open shows a notice.
 *
 * In the iOS shell, the page tells the app whenever the upcoming alerts change, so it can book them as
 * local notifications. In a browser that message goes nowhere.
 */
import { api, type Reminder, type ReminderAlert, type Status } from "./api";
import { act, h, icon, notice, type Child } from "./ui";

interface DueAlert {
  alert: ReminderAlert;
  reminder: Reminder;
}

const rem = {
  list: [] as Reminder[],
  loaded: false,
  /** Whether the server can plan reminders (a model is configured). */
  planning: () => false,
  /** Due alerts already known, so only new ones get a notice. */
  knownDue: new Set<number>(),
  /** The upcoming alerts last reported to the iOS shell. */
  upcomingSignature: "",
  lastLoad: 0,
  /** Text typed but not yet sent, kept across redraws. */
  draft: "",
  answers: new Map<number, string>(),
  /** The reminder whose request is being rewritten. */
  editingText: null as number | null,
  editDraft: "",
  /** The alert being moved or reworded, or a new alert being added to a reminder. */
  alertEdit: null as null | { alertId: number | null; reminderId: number; when: string; message: string },
  confirmDelete: null as number | null,
  showDone: false,
  /** The reminder to scroll to and highlight (from #/reminders/<id>, e.g. a tapped notification). */
  highlight: null as number | null,
  list_el: null as HTMLElement | null,
  onChange: () => {},
  isOpen: () => false,
};

export function configureReminders(opts: { onChange: () => void; status: () => Pick<Status, "reminders">; isOpen: () => boolean }) {
  rem.onChange = opts.onChange;
  rem.planning = () => opts.status().reminders;
  rem.isOpen = opts.isOpen;
}

export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
}

/** Alerts whose time has come and that haven't been handled, most recent first. */
function dueAlerts(): DueAlert[] {
  const due: DueAlert[] = [];
  for (const reminder of rem.list) {
    if (reminder.status === "done") continue;
    for (const alert of reminder.alerts) if (alert.status === "due") due.push({ alert, reminder });
  }
  return due.sort((a, b) => b.alert.fireAt - a.alert.fireAt);
}

export function dueCount(): number {
  return dueAlerts().length;
}

export function openReminderCount(): number {
  return rem.list.filter((r) => r.status !== "done").length;
}

/** Tells the iOS shell (if this page runs inside it) to re-book its notifications. */
function tellNativeApp() {
  try {
    (window as unknown as { webkit?: { messageHandlers?: { recall?: { postMessage(m: string): void } } } }).webkit?.messageHandlers?.recall?.postMessage(
      "remindersChanged",
    );
  } catch {}
}

export async function loadReminders() {
  const { reminders } = await api.reminders();
  rem.list = reminders;
  rem.lastLoad = Date.now();

  const due = dueAlerts();
  const fresh = rem.loaded ? due.filter((d) => !rem.knownDue.has(d.alert.id)) : [];
  rem.knownDue = new Set(due.map((d) => d.alert.id));
  rem.loaded = true;
  if (fresh.length && !rem.isOpen()) {
    const first = fresh[0]!;
    notice(fresh.length === 1 ? first.alert.message : `${first.alert.message} (+${fresh.length - 1} more)`, {
      actions: [["Open", () => (location.hash = `#/reminders/${first.reminder.id}`), "primary"]],
    });
  }

  const signature = rem.list
    .filter((r) => r.status === "active")
    .flatMap((r) => r.alerts.filter((a) => a.status === "scheduled").map((a) => `${a.id}@${a.fireAt}:${a.message}`))
    .sort()
    .join("|");
  if (signature !== rem.upcomingSignature) {
    rem.upcomingSignature = signature;
    tellNativeApp();
  }

  rem.onChange();
  redraw();
}

/** Refetches while a plan is on its way, and every half minute otherwise so due alerts show up. */
export function startReminderPolling() {
  window.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    const planning = rem.planning() && rem.list.some((r) => r.status === "parsing");
    if (planning || Date.now() - rem.lastLoad > 30_000) loadReminders().catch(() => {});
  }, 3000);
}

async function change(fn: () => Promise<unknown>) {
  await act(async () => {
    await fn();
    await loadReminders();
  });
}

/* ───────── times ───────── */

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

function dayLabel(d: Date, long = false): string {
  const today = new Date();
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (sameDay(d, today)) return "Today";
  if (sameDay(d, tomorrow)) return "Tomorrow";
  if (sameDay(d, yesterday)) return "Yesterday";
  const days = (d.getTime() - today.getTime()) / 86_400_000;
  if (!long && days > 0 && days < 6) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: d.getFullYear() === today.getFullYear() ? undefined : "numeric",
  });
}

function when(ms: number): string {
  const d = new Date(ms);
  return `${dayLabel(d)}, ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

function eventText(r: Reminder): string | null {
  if (r.eventAt === null) return null;
  const d = new Date(r.eventAt);
  const date = r.eventAllDay ? dayLabel(d, true) : when(r.eventAt);
  return r.eventNote ? `${r.eventNote}: ${date}` : date;
}

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return when(ms);
}

/** A datetime-local input's value for `ms`, in this device's time zone. */
function toInput(ms: number): string {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function fromInput(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function tomorrowAt(hour: number): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, hour).getTime();
}

/** "This evening" (18:00) while that's still over an hour away, else tomorrow morning. */
function laterToday(): { label: string; at: number } {
  const d = new Date();
  const evening = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 18).getTime();
  return evening - Date.now() > 3_600_000 ? { label: "This evening", at: evening } : { label: "Tomorrow 9:00", at: tomorrowAt(9) };
}

/* ───────── view ───────── */

/** Draws the Reminders page into `page`. `focusId` highlights one reminder (e.g. from a notification). */
export async function renderReminders(page: HTMLElement, focusId: number | null) {
  rem.highlight = focusId;
  rem.alertEdit = null;
  rem.editingText = null;
  rem.confirmDelete = null;
  const text = h("textarea", {
    id: "rem-capture",
    "data-key": "capture",
    rows: 2,
    placeholder: "What should I remind you of? e.g. Order Ana's gift so it arrives by 1/20",
    value: rem.draft,
  });
  const button = h("button", { class: "primary", onclick: () => submit(), disabled: !rem.draft.trim() }, "Remind me");
  const sync = () => {
    rem.draft = text.value;
    if (!CSS.supports("field-sizing", "content")) {
      text.style.height = "auto";
      text.style.height = `${text.scrollHeight}px`;
    }
    button.disabled = !text.value.trim();
  };
  const submit = () =>
    change(async () => {
      const value = text.value.trim();
      if (!value) return;
      await api.createReminder(value, localTimeZone());
      rem.draft = "";
      text.value = "";
      sync();
    });
  text.addEventListener("input", sync);
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit();
  });

  rem.list_el = h("div", { id: "rem-list" });
  page.replaceChildren(
    h("h1", {}, "Reminders"),
    h("div", { class: "meta", id: "rem-count" }),
    h(
      "div",
      { class: "jot rem-jot", onclick: (e: Event) => e.target !== text && !(e.target as Element).closest("button") && text.focus() },
      icon("bell"),
      text,
      h(
        "div",
        { class: "jot-foot" },
        h("span", {}, rem.planning() ? "Planned for you; change any alert after" : "Planning is off (no model configured)"),
        button,
      ),
    ),
    rem.list_el,
  );
  redraw();
  if (focusId === null) text.focus();
  document.getElementById("focus-proxy")?.remove();
  await loadReminders().catch(() => {});
  if (focusId !== null) {
    document.getElementById(`rem-${focusId}`)?.scrollIntoView({ block: "center" });
  }
}

/** Redraws the lists, keeping the focus and caret of whatever field was being typed in. */
function redraw() {
  const host = rem.list_el;
  if (!host?.isConnected) return;
  const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  const key = active && host.contains(active) ? active.dataset.key : undefined;
  const caret = key ? ([active!.selectionStart, active!.selectionEnd] as const) : null;

  const count = document.getElementById("rem-count");
  if (count) {
    const open = openReminderCount();
    const due = dueCount();
    count.textContent = `${open} reminder${open === 1 ? "" : "s"}${due ? ` · ${due} due now` : ""}`;
  }

  const due = dueAlerts();
  const open = rem.list.filter((r) => r.status !== "done").sort(byNext);
  const done = rem.list.filter((r) => r.status === "done");
  host.replaceChildren(
    ...(due.length ? [h("h2", { class: "rem-h" }, "Due now"), h("ul", { class: "rem-due-list" }, ...due.map(dueItem))] : []),
    h("h2", { class: "rem-h" }, "Coming up"),
    open.length ? h("ul", { class: "rem-list" }, ...open.map(card)) : h("p", { class: "rem-empty" }, rem.loaded ? "Nothing to remind you of." : "Loading…"),
    ...(done.length
      ? [
          h(
            "button",
            {
              class: "link rem-done-toggle",
              onclick: () => {
                rem.showDone = !rem.showDone;
                redraw();
              },
            },
            icon(rem.showDone ? "down" : "chev"),
            `Done (${done.length})`,
          ),
          ...(rem.showDone ? [h("ul", { class: "rem-list done" }, ...done.map(card))] : []),
        ]
      : []),
  );

  if (key) {
    const el = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-key="${key}"]`);
    if (el) {
      el.focus();
      if (caret && el.type !== "datetime-local") el.setSelectionRange(caret[0], caret[1]);
    }
  } else {
    const autofocus = host.querySelector<HTMLElement>("[data-autofocus]");
    if (autofocus) {
      autofocus.removeAttribute("data-autofocus");
      autofocus.focus();
    }
  }
}

/** Questions first, then plans on their way, then by the next alert to come. */
function byNext(a: Reminder, b: Reminder): number {
  const rank = (r: Reminder) => (r.status === "needs_input" ? 0 : r.status === "parsing" ? 1 : 2);
  const next = (r: Reminder) => Math.min(...r.alerts.filter((x) => x.status === "scheduled" || x.status === "due").map((x) => x.fireAt), Infinity);
  return rank(a) - rank(b) || next(a) - next(b) || b.createdAt - a.createdAt;
}

function dueItem({ alert, reminder }: DueAlert): HTMLElement {
  const later = laterToday();
  return h(
    "li",
    { class: `rem-due u-${alert.urgency}` },
    icon("bell"),
    h(
      "div",
      { class: "rem-due-body" },
      h("b", {}, alert.message),
      h("span", { class: "rem-sub" }, h("a", { href: `#/reminders/${reminder.id}` }, reminder.title ?? reminder.text), ` · ${ago(alert.fireAt)}`),
      h(
        "div",
        { class: "rem-actions" },
        h("button", { class: "link accept", onclick: () => change(() => api.updateReminder(reminder.id, { done: true })) }, icon("check"), "Done"),
        h("button", { class: "link", onclick: () => change(() => api.updateAlert(alert.id, { fireAt: Date.now() + 3_600_000 })) }, "In 1 hour"),
        h("button", { class: "link", onclick: () => change(() => api.updateAlert(alert.id, { fireAt: later.at })) }, later.label),
        h("button", { class: "link", onclick: () => change(() => api.updateAlert(alert.id, { status: "seen" })) }, "Got it"),
      ),
    ),
  );
}

function card(r: Reminder): HTMLElement {
  const event = eventText(r);
  const title = r.title ?? r.text;
  const editing = rem.editingText === r.id;
  const live = r.alerts.filter((a) => a.status === "scheduled" || a.status === "due");
  return h(
    "li",
    { id: `rem-${r.id}`, class: `rem s-${r.status}${rem.highlight === r.id ? " hl" : ""}` },
    h("div", { class: "rem-title" }, h("b", {}, title), event && h("span", { class: "rem-event" }, icon("cal"), event)),
    r.title && r.title !== r.text && !editing && h("p", { class: "rem-source" }, `“${r.text}”`),
    editing ? textEditor(r) : null,
    r.status === "parsing" &&
      h(
        "p",
        { class: `suggestion${rem.planning() ? " pending" : ""}` },
        icon("spark"),
        h("span", {}, rem.planning() ? "Planning reminders…" : "Planning is off (no model configured). Add alerts once it's on."),
      ),
    r.status === "needs_input" && questionForm(r),
    r.status !== "parsing" && alertList(r),
    r.status === "active" && !live.length && h("p", { class: "rem-note" }, "No more alerts. Mark it done, or add another alert."),
    r.reason && r.status !== "done" && h("p", { class: "suggestion rem-reason" }, icon("spark"), h("span", {}, r.reason)),
    rem.confirmDelete === r.id && confirmDelete(r),
    h(
      "div",
      { class: "q-foot rem-foot" },
      h("time", {}, r.status === "done" && r.doneAt ? `done ${ago(r.doneAt)}` : `added ${ago(r.createdAt)}`),
      r.status !== "done" && r.status !== "parsing" && h("button", { class: "link", onclick: () => startAlertEdit(r, null) }, "Add alert"),
      r.status !== "done" &&
        h(
          "button",
          {
            class: `link${editing ? " on" : ""}`,
            onclick: () => {
              rem.editingText = editing ? null : r.id;
              rem.editDraft = r.text;
              redraw();
            },
          },
          "Edit",
        ),
      r.status === "done"
        ? h("button", { class: "link", onclick: () => change(() => api.updateReminder(r.id, { done: false })) }, "Reopen")
        : h("button", { class: "link accept", onclick: () => change(() => api.updateReminder(r.id, { done: true })) }, "Done"),
      h(
        "button",
        {
          class: `link danger${rem.confirmDelete === r.id ? " on" : ""}`,
          onclick: () => {
            rem.confirmDelete = rem.confirmDelete === r.id ? null : r.id;
            redraw();
          },
        },
        "Delete",
      ),
    ),
  );
}

function alertList(r: Reminder): HTMLElement | null {
  const editingNew = rem.alertEdit && rem.alertEdit.alertId === null && rem.alertEdit.reminderId === r.id;
  if (!r.alerts.length && !editingNew) return null;
  return h(
    "ul",
    { class: "rem-alerts" },
    ...r.alerts.map((a) => (rem.alertEdit?.alertId === a.id ? h("li", { class: "rem-alert editing" }, alertForm(r)) : alertRow(r, a))),
    editingNew && h("li", { class: "rem-alert editing" }, alertForm(r)),
  );
}

function alertRow(r: Reminder, a: ReminderAlert): HTMLElement {
  const past = a.status === "seen" || a.status === "dismissed";
  const editable = r.status !== "done" && !past;
  const label = { gentle: "Heads-up", normal: "Reminder", urgent: "Last call" }[a.urgency];
  return h(
    "li",
    { class: `rem-alert u-${a.urgency} a-${a.status}` },
    h("span", { class: "rem-dot", title: label, "aria-label": label }),
    h("time", {}, when(a.fireAt)),
    h("span", { class: "rem-msg" }, a.message),
    editable &&
      h(
        "span",
        { class: "rem-alert-actions" },
        h("button", { class: "icon", title: "Change", "aria-label": "Change alert", onclick: () => startAlertEdit(r, a) }, icon("pen")),
        h("button", { class: "icon", title: "Remove", "aria-label": "Remove alert", onclick: () => change(() => api.deleteAlert(a.id)) }, icon("x")),
      ),
  );
}

function startAlertEdit(r: Reminder, a: ReminderAlert | null) {
  const defaultWhen = r.eventAt && r.eventAt > Date.now() + 3_600_000 && !r.eventAllDay ? r.eventAt - 3_600_000 : tomorrowAt(9);
  rem.alertEdit = { alertId: a?.id ?? null, reminderId: r.id, when: toInput(a?.fireAt ?? defaultWhen), message: a?.message ?? "" };
  redraw();
  document.querySelector<HTMLInputElement>(`[data-key="alert-when"]`)?.focus();
}

function alertForm(r: Reminder): HTMLElement {
  const edit = rem.alertEdit!;
  const cancel = () => {
    rem.alertEdit = null;
    redraw();
  };
  const save = () =>
    change(async () => {
      const fireAt = fromInput(edit.when);
      if (fireAt === null) throw new Error("Pick a date and time");
      const message = edit.message.trim();
      if (edit.alertId === null) await api.addAlert(r.id, { fireAt, message: message || undefined });
      else await api.updateAlert(edit.alertId, { fireAt, ...(message ? { message } : {}) });
      rem.alertEdit = null;
    });
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  };
  return h(
    "div",
    { class: "filing rem-form" },
    h("label", { class: "filing-label" }, edit.alertId === null ? "New alert" : "Change alert"),
    h(
      "div",
      { class: "filing-row" },
      h("input", {
        type: "datetime-local",
        "data-key": "alert-when",
        value: edit.when,
        "aria-label": "When",
        oninput: (e: Event) => (edit.when = (e.target as HTMLInputElement).value),
        onkeydown: keys,
      }),
      h("input", {
        class: "inline-name",
        "data-key": "alert-msg",
        value: edit.message,
        placeholder: edit.alertId === null ? (r.title ?? "Message") : "Message",
        "aria-label": "Message",
        oninput: (e: Event) => (edit.message = (e.target as HTMLInputElement).value),
        onkeydown: keys,
      }),
    ),
    h("div", { class: "confirm-row" }, h("button", { class: "primary", onclick: save }, "Save"), h("button", { class: "link", onclick: cancel }, "Cancel")),
  );
}

function questionForm(r: Reminder): HTMLElement {
  const send = () =>
    change(async () => {
      const answer = (rem.answers.get(r.id) ?? "").trim();
      if (!answer) return;
      await api.updateReminder(r.id, { answer });
      rem.answers.delete(r.id);
    });
  return h(
    "div",
    { class: "filing rem-question" },
    h("label", { class: "filing-label" }, r.question ?? "When should I remind you?"),
    h(
      "div",
      { class: "filing-row" },
      h("input", {
        class: "inline-name",
        "data-key": `answer-${r.id}`,
        value: rem.answers.get(r.id) ?? "",
        placeholder: "Your answer",
        "aria-label": r.question ?? "Answer",
        oninput: (e: Event) => rem.answers.set(r.id, (e.target as HTMLInputElement).value),
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "Enter") {
            e.preventDefault();
            send();
          }
        },
      }),
      h("button", { class: "primary", onclick: send }, "Send"),
    ),
  );
}

function textEditor(r: Reminder): HTMLElement {
  const cancel = () => {
    rem.editingText = null;
    redraw();
  };
  const save = () =>
    change(async () => {
      const text = rem.editDraft.trim();
      if (!text) throw new Error("Say what you want to be reminded of");
      await api.updateReminder(r.id, { text, tz: localTimeZone() });
      rem.editingText = null;
    });
  return h(
    "div",
    { class: "filing rem-form" },
    h("label", { class: "filing-label" }, "Change the request (it is planned again)"),
    h("textarea", {
      class: "rem-edit",
      "data-key": `edit-${r.id}`,
      "data-autofocus": "",
      rows: 2,
      value: rem.editDraft,
      oninput: (e: Event) => (rem.editDraft = (e.target as HTMLTextAreaElement).value),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) save();
        else if (e.key === "Escape") cancel();
      },
    }),
    h("div", { class: "confirm-row" }, h("button", { class: "primary", onclick: save }, "Save"), h("button", { class: "link", onclick: cancel }, "Cancel")),
  );
}

function confirmDelete(r: Reminder): Child {
  return h(
    "div",
    { class: "inline-confirm" },
    h("p", {}, "Delete this reminder and its alerts?"),
    h(
      "div",
      { class: "confirm-row" },
      h(
        "button",
        {
          class: "danger-btn",
          onclick: () =>
            change(async () => {
              rem.confirmDelete = null;
              await api.deleteReminder(r.id);
            }),
        },
        "Delete",
      ),
      h(
        "button",
        {
          class: "link",
          onclick: () => {
            rem.confirmDelete = null;
            redraw();
          },
        },
        "Cancel",
      ),
    ),
  );
}
