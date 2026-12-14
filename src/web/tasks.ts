/*
 * Tasks: a kanban board with five columns. Done is a state, not a column: a finished task drops into the
 * Done list and, if restored, goes back to the end of the column it came from.
 *
 * Desktop: drag cards between and within columns; hover a card for Edit and Delete.
 * Phones: one column at a time behind a row of tabs, or every column in one list; tap a card for an action
 * strip (move, reorder, edit, delete).
 *
 * Titles are plain text with links: [[Note]] / [[Note|label]] to notes (resolved from the top level),
 * [label](https://…) and bare URLs. Typing [[ in a title field suggests notes.
 */
import { api, type Task, type TaskColumn } from "./api";
import type { LinkSuggestion } from "./editor";
import { act, errorText, h, icon, notice } from "./ui";

export const COLUMNS: { key: TaskColumn; label: string }[] = [
  { key: "current", label: "Current" },
  { key: "high", label: "High" },
  { key: "medium", label: "Medium" },
  { key: "low", label: "Low" },
  { key: "backlog", label: "Backlog" },
];

const label = (col: TaskColumn) => COLUMNS.find((c) => c.key === col)!.label;
const isPhone = () => matchMedia("(max-width: 760px)").matches;
const DONE_SHOWN = 30;

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

const board = {
  tasks: [] as Task[],
  /** The card whose title is being edited, and the text typed so far (kept across redraws). */
  editing: null as number | null,
  editDraft: "",
  /** Phones: the card whose action strip is open. */
  menu: null as number | null,
  /** Desktop: the card being dragged; the board waits to redraw until the drag ends. */
  drag: null as number | null,
  stale: false,
  /** Text typed into each column's add field, kept across redraws. */
  drafts: {} as Partial<Record<TaskColumn, string>>,
  /** Phones: the column shown. */
  tab: (COLUMNS.some((c) => c.key === stored("tasksTab")) ? stored("tasksTab") : "current") as TaskColumn,
  /** Phones: one column at a time behind tabs (the default), or every column in one list. */
  layout: (stored("tasksLayout") === "list" ? "list" : "tabs") as "tabs" | "list",
  /** Phones, list layout: the column whose add field is open (it is hidden otherwise, to keep the list short). */
  listAdding: null as TaskColumn | null,
  showDone: stored("tasksShowDone") === "1",
  showAllDone: false,
  /** Cards just ticked, showing their check while they wait to leave the column. */
  completing: new Set<number>(),
  /** Ticks are ignored until this time: after a card leaves, the one below slides up under the finger. */
  tickLockUntil: 0,
  /** Changes sent but not yet confirmed; a reload that lands meanwhile would undo them on screen. */
  pending: 0,
  root: null as HTMLElement | null,
  onChange: () => {},
};

const links = {
  suggestions: (_query: string): LinkSuggestion[] => [],
  exists: (_target: string): boolean => true,
};

export function configureTasks(opts: {
  /** Called whenever the set of tasks changes, e.g. to update a count elsewhere. */
  onChange: () => void;
  /** Notes to offer while typing inside [[…]]. */
  linkSuggestions: (query: string) => LinkSuggestion[];
  /** Whether a [[target]] names an existing note; missing ones are shown dimmed. */
  linkExists: (target: string) => boolean;
}) {
  board.onChange = opts.onChange;
  links.suggestions = opts.linkSuggestions;
  links.exists = opts.linkExists;
}

/** Redraws the board if it is showing, e.g. after the notes it links to changed. */
export function redrawTasks() {
  draw();
}

export function openTaskCount(): number {
  return board.tasks.filter((t) => !t.done).length;
}

export async function loadTasks() {
  const { tasks } = await api.tasks();
  if (board.pending) return;
  board.tasks = tasks;
  board.onChange();
  draw();
}

function openIn(col: TaskColumn): Task[] {
  return board.tasks.filter((t) => !t.done && t.column === col).sort((a, b) => a.position - b.position || a.id - b.id);
}

function doneTasks(): Task[] {
  return board.tasks.filter((t) => t.done).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
}

const byId = (id: number) => board.tasks.find((t) => t.id === id);

/** Where `t` sits among the open tasks of its column. */
const indexOf = (t: Task) => openIn(t.column).findIndex((x) => x.id === t.id);

/* ───────── changes: shown at once, then sent, then reconciled with the server ───────── */

async function change(local: () => void, remote: () => Promise<unknown>) {
  local();
  board.onChange();
  draw();
  board.pending++;
  try {
    await remote();
  } catch (e) {
    notice(errorText(e), { tone: "err" });
  } finally {
    board.pending--;
  }
  if (!board.pending) await loadTasks().catch(() => {});
}

/** Puts open task `id` into `col` at `index` among the others there, renumbering both columns. */
function placeLocal(id: number, col: TaskColumn, index?: number) {
  const t = byId(id);
  if (!t) return;
  const from = t.column;
  const others = openIn(col).filter((x) => x.id !== id);
  const at = index === undefined ? others.length : Math.max(0, Math.min(index, others.length));
  others.splice(at, 0, t);
  t.column = col;
  t.done = false;
  t.doneAt = null;
  others.forEach((x, i) => (x.position = i));
  if (from !== col) openIn(from).forEach((x, i) => (x.position = i));
}

function move(id: number, col: TaskColumn, index?: number) {
  const t = byId(id);
  if (!t) return;
  const at = index ?? openIn(col).filter((x) => x.id !== id).length;
  if (t.column === col && indexOf(t) === at) return;
  return change(
    () => placeLocal(id, col, at),
    () => api.updateTask(id, { column: col, index: at }),
  );
}

function complete(t: Task) {
  const { column, title } = t;
  const index = indexOf(t);
  board.menu = null;
  change(
    () => {
      t.done = true;
      t.doneAt = Date.now();
      openIn(column).forEach((x, i) => (x.position = i));
    },
    () => api.updateTask(t.id, { done: true }),
  );
  notice(`Done: ${title}`, { timeout: 6000, actions: [["Undo", () => restore(t, index), "primary"]] });
}

/** How long a ticked card shows its check, how long it takes to fold away, and how long ticks stay locked after. */
const TICK_MS = 420;
const LEAVE_MS = 200;
const SETTLE_MS = 500;

/**
 * Tick a card done: fill its check, strike the title, fold the card away, then send it to Done. Each card can
 * only be ticked once, and every check ignores taps for a moment after a card leaves, so a fast second tap
 * can't land on the card that slid into its place.
 */
function tick(t: Task) {
  const id = t.id;
  if (board.completing.has(id) || Date.now() < board.tickLockUntil) return;
  board.completing.add(id);
  board.menu = null;
  draw();
  const finish = () => {
    board.completing.delete(id);
    const cur = byId(id);
    if (!cur || cur.done) return draw();
    board.tickLockUntil = Date.now() + SETTLE_MS;
    complete(cur);
  };
  setTimeout(() => {
    const el = board.root?.querySelector<HTMLElement>(`.task[data-id="${id}"]`);
    if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) return finish();
    const gap = getComputedStyle(el.parentElement!).rowGap;
    el.animate(
      [
        { height: `${el.offsetHeight}px`, opacity: 1 },
        { height: "0px", paddingTop: "0px", paddingBottom: "0px", marginBottom: gap === "normal" ? "0px" : `-${gap}`, opacity: 0 },
      ],
      { duration: LEAVE_MS, easing: "ease-in", fill: "forwards" },
    );
    setTimeout(finish, LEAVE_MS);
  }, TICK_MS);
}

function restore(t: Task, index?: number) {
  change(
    () => placeLocal(t.id, t.column, index),
    () => api.updateTask(t.id, { done: false, column: t.column, index }),
  );
}

function remove(t: Task) {
  const { column, title, done } = t;
  const index = done ? undefined : indexOf(t);
  board.menu = null;
  if (board.editing === t.id) board.editing = null;
  change(
    () => {
      board.tasks = board.tasks.filter((x) => x.id !== t.id);
      openIn(column).forEach((x, i) => (x.position = i));
    },
    () => api.deleteTask(t.id),
  );
  notice(`Deleted: ${title}`, {
    timeout: 6000,
    actions: [
      [
        "Undo",
        () =>
          act(async () => {
            const back = await api.createTask(title, column, index);
            if (done) await api.updateTask(back.id, { done: true });
            await loadTasks();
          }),
        "primary",
      ],
    ],
  });
}

async function add(col: TaskColumn, title: string) {
  if (!title.trim()) return;
  board.drafts[col] = "";
  board.pending++;
  try {
    const t = await api.createTask(title, col);
    board.tasks.push(t);
  } finally {
    board.pending--;
  }
  board.onChange();
  draw();
}

function startEdit(t: Task) {
  board.editing = t.id;
  board.editDraft = t.title;
  board.menu = null;
  draw();
  const input = board.root?.querySelector<HTMLTextAreaElement>(`[data-focus="edit:${t.id}"]`);
  if (input) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

function commitEdit(t: Task) {
  if (board.editing !== t.id) return;
  const title = board.editDraft.trim();
  board.editing = null;
  if (!title || title === t.title) return draw();
  change(
    () => (t.title = title),
    () => api.updateTask(t.id, { title }),
  );
}

function cancelEdit() {
  board.editing = null;
  draw();
}

function setLayout(layout: "tabs" | "list") {
  board.layout = layout;
  board.menu = null;
  store("tasksLayout", layout);
  draw();
}

function setTab(col: TaskColumn) {
  board.tab = col;
  board.menu = null;
  store("tasksTab", col);
  draw();
  board.root?.querySelector(".col-tab[aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/* ───────── drawing ───────── */

/** Renders the board into `host` (the page body) and fetches the latest tasks. */
export async function renderTasks(host: HTMLElement) {
  closeSuggest();
  board.root = host;
  board.editing = null;
  board.menu = null;
  board.listAdding = null;
  draw();
  await loadTasks();
}

let redrawing = false;

function draw() {
  const root = board.root;
  if (!root?.isConnected) return;
  if (board.drag !== null) {
    board.stale = true;
    return;
  }
  // Redraws happen while typing (a refetch on focus, a change landing); keep the field, caret and scroll.
  const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  const focusKey = active && root.contains(active) ? active.dataset.focus : undefined;
  const caret = focusKey ? ([active!.selectionStart, active!.selectionEnd] as const) : null;
  const scrollX = root.querySelector(".board")?.scrollLeft ?? 0;
  const scrollTabs = root.querySelector(".col-tabs")?.scrollLeft ?? 0;

  const open = board.tasks.filter((t) => !t.done).length;
  const done = doneTasks();
  root.dataset.layout = board.layout;
  redrawing = true;
  root.replaceChildren(
    h("h1", {}, "Tasks"),
    h("div", { class: "meta" }, `${open} open`, h("i", {}, "·"), `${done.length} done`, h("span", { class: "sp" }), layoutToggle()),
    tabs(),
    h("div", { class: "board" }, ...COLUMNS.map((c) => column(c.key))),
    doneSection(done),
  );
  redrawing = false;

  root.querySelector(".board")!.scrollLeft = scrollX;
  const tabsEl = root.querySelector<HTMLElement>(".col-tabs")!;
  tabsEl.scrollLeft = scrollTabs;
  const el = focusKey ? root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-focus="${focusKey}"]`) : null;
  if (el) {
    el.focus({ preventScroll: true });
    if (caret && caret[0] !== null) el.setSelectionRange(caret[0], caret[1]);
  }
  // The field the suggestions belonged to was replaced; follow the new one, or close.
  if (suggest) el ? updateSuggest(el) : closeSuggest();
  fitTextareas(root);
}

/** Phones: switch between one column at a time and everything in one list. */
function layoutToggle(): HTMLElement {
  const opt = (layout: "tabs" | "list", text: string) =>
    h("button", { class: "seg", "aria-pressed": String(board.layout === layout), onclick: () => setLayout(layout) }, text);
  return h("span", { class: "layout-toggle", role: "group", "aria-label": "Layout" }, opt("tabs", "Tabs"), opt("list", "List"));
}

/** Phones: one tab per column, with its count. A card dragged onto a tab moves to the end of that column. */
function tabs(): HTMLElement {
  return h(
    "div",
    { class: "col-tabs", role: "tablist" },
    ...COLUMNS.map((c) => {
      const tab = h(
        "button",
        {
          class: `col-tab c-${c.key}`,
          role: "tab",
          "aria-selected": String(board.tab === c.key),
          onclick: () => setTab(c.key),
          ondragover: (e: DragEvent) => {
            if (board.drag === null) return;
            e.preventDefault();
            tab.classList.add("drop");
          },
          ondragleave: () => tab.classList.remove("drop"),
          ondrop: (e: DragEvent) => {
            e.preventDefault();
            const id = board.drag;
            endDrag();
            if (id !== null) act(async () => move(id, c.key));
          },
        },
        h("span", { class: "dot" }),
        c.label,
        h("span", { class: "n" }, String(openIn(c.key).length)),
      );
      return tab;
    }),
  );
}

function column(col: TaskColumn): HTMLElement {
  const tasks = openIn(col);
  const draft = board.drafts[col] ?? "";
  const input = h("input", {
    class: "add-input",
    type: "text",
    placeholder: "Add a task…",
    "aria-label": `Add a task to ${label(col)}`,
    enterkeyhint: "done",
    autocomplete: "off",
    "data-focus": `add:${col}`,
    value: draft,
    oninput: () => {
      board.drafts[col] = input.value;
      addBtn.hidden = !input.value.trim();
      updateSuggest(input);
    },
    onclick: () => updateSuggest(input),
    onkeyup: (e: KeyboardEvent) => caretKey(e) && updateSuggest(input),
    onblur: () => {
      if (redrawing) return;
      closeSuggest();
      if (board.listAdding === col && !input.value.trim()) {
        board.listAdding = null;
        section.classList.remove("adding");
      }
    },
    onkeydown: (e: KeyboardEvent) => {
      if (e.isComposing || suggestKey(e)) return;
      if (e.key === "Enter") {
        e.preventDefault();
        act(() => add(col, input.value));
      } else if (e.key === "Escape") {
        board.drafts[col] = "";
        input.value = "";
        input.blur();
      }
    },
  });
  const addBtn = h(
    "button",
    {
      class: "primary add-btn",
      hidden: !draft.trim(),
      onclick: () =>
        act(async () => {
          await add(col, input.value);
          board.root?.querySelector<HTMLInputElement>(`[data-focus="add:${col}"]`)?.focus();
        }),
    },
    "Add",
  );
  const list = h("ul", { class: "task-list" }, ...tasks.map(card));
  const section = h(
    "section",
    {
      class: `col c-${col}${board.listAdding === col || draft.trim() ? " adding" : ""}`,
      "data-col": col,
      "data-active": board.tab === col,
      ondragover: (e: DragEvent) => {
        if (board.drag === null) return;
        e.preventDefault();
        e.dataTransfer!.dropEffect = "move";
        markDrop(section, list, dropIndex(list, e.clientY));
      },
      ondragleave: (e: DragEvent) => {
        if (!section.contains(e.relatedTarget as Node | null)) clearDrop();
      },
      ondrop: (e: DragEvent) => {
        e.preventDefault();
        const id = board.drag;
        const index = dropIndex(list, e.clientY);
        endDrag();
        if (id !== null) act(async () => move(id, col, index));
      },
    },
    h(
      "header",
      { class: "col-h" },
      h("span", { class: "dot" }),
      h("h2", {}, label(col)),
      h("span", { class: "n" }, String(tasks.length)),
      h("span", { class: "sp" }),
      h(
        "button",
        {
          class: "icon col-add",
          title: `Add to ${label(col)}`,
          "aria-label": `Add to ${label(col)}`,
          // Show the field and focus it within the tap itself, so a phone raises the keyboard.
          onclick: () => {
            board.listAdding = col;
            section.classList.add("adding");
            input.focus();
          },
        },
        icon("plus"),
      ),
    ),
    list,
    !tasks.length && h("p", { class: "col-empty" }, "No tasks"),
    h("div", { class: "add" }, icon("plus"), input, addBtn),
  );
  return section;
}

function card(t: Task): HTMLElement {
  const editing = board.editing === t.id;
  const menu = board.menu === t.id;
  const ticked = board.completing.has(t.id);
  let body: HTMLElement;
  if (editing) {
    const ta = h("textarea", {
      class: "task-edit",
      rows: 1,
      "aria-label": "Task title",
      "data-focus": `edit:${t.id}`,
      value: board.editDraft,
      oninput: () => {
        board.editDraft = ta.value.replace(/\n/g, " ");
        fitTextareas(ta.parentElement!);
        updateSuggest(ta);
      },
      onclick: () => updateSuggest(ta),
      onkeyup: (e: KeyboardEvent) => caretKey(e) && updateSuggest(ta),
      onkeydown: (e: KeyboardEvent) => {
        if (e.isComposing || suggestKey(e)) return;
        if (e.key === "Enter") {
          e.preventDefault();
          commitEdit(t);
        } else if (e.key === "Escape") cancelEdit();
      },
      // A redraw replaces the field; that is not the user leaving it.
      onblur: () => {
        if (redrawing) return;
        closeSuggest();
        commitEdit(t);
      },
    });
    body = ta;
  } else {
    body = h(
      "span",
      {
        class: "task-title",
        onclick: (e: Event) => {
          // Links open (handled app-wide); anywhere else on the title edits or opens the actions.
          if (board.drag !== null || (e.target as Element).closest("a")) return;
          if (isPhone()) {
            board.menu = menu ? null : t.id;
            draw();
          } else startEdit(t);
        },
      },
      ...titleNodes(t.title),
    );
  }
  const el = h(
    "li",
    { class: `task${menu ? " menu-open" : ""}${editing ? " editing" : ""}${ticked ? " completing" : ""}`, "data-id": t.id, draggable: editing || ticked || isPhone() ? "false" : "true" },
    h("button", { class: "check", title: "Send to Done", "aria-label": `Send "${t.title}" to Done`, onclick: () => tick(t) }, icon("check")),
    body,
    !editing &&
      h(
        "span",
        { class: "task-actions" },
        iconBtn("pen", "Edit", () => startEdit(t)),
        iconBtn("trash", "Delete", () => remove(t), "danger"),
        iconBtn("dots", "Actions", () => {
          board.menu = menu ? null : t.id;
          draw();
        }, `more-btn${menu ? " on" : ""}`),
      ),
    menu && strip(t),
  );
  el.addEventListener("dragstart", (e) => {
    board.drag = t.id;
    e.dataTransfer!.effectAllowed = "move";
    e.dataTransfer!.setData("text/plain", t.title);
    // Let the browser take its drag image before the card fades.
    requestAnimationFrame(() => el.classList.add("dragging"));
    document.body.classList.add("task-drag");
  });
  el.addEventListener("dragend", () => endDrag());
  return el;
}

/** Phones: move to another column, reorder, edit or delete. */
function strip(t: Task): HTMLElement {
  const i = indexOf(t);
  const last = openIn(t.column).length - 1;
  const btn = (content: (Node | string)[], title: string, fn: () => unknown, cls = "", disabled = false) =>
    h("button", { class: `strip-btn ${cls}`.trim(), title, disabled, onclick: () => act(async () => fn()) }, ...content);
  return h(
    "div",
    { class: "task-strip" },
    h(
      "div",
      { class: "strip-row" },
      h("span", { class: "strip-label" }, "Move to"),
      ...COLUMNS.filter((c) => c.key !== t.column).map((c) => btn([h("span", { class: "dot" }), c.label], `Move to ${c.label}`, () => {
        board.menu = null;
        return move(t.id, c.key, 0);
      }, `c-${c.key}`)),
    ),
    h(
      "div",
      { class: "strip-row" },
      btn([icon("up")], "Move up", () => move(t.id, t.column, i - 1), "", i <= 0),
      btn([icon("down")], "Move down", () => move(t.id, t.column, i + 1), "", i >= last),
      btn([icon("pen"), "Edit"], "Edit", () => startEdit(t)),
      btn([icon("check"), "Done"], "Send to Done", () => tick(t)),
      btn([icon("trash"), "Delete"], "Delete", () => remove(t), "danger"),
    ),
  );
}

function iconBtn(name: string, title: string, fn: () => unknown, cls = "") {
  return h(
    "button",
    { class: `icon ${cls}`.trim(), title, "aria-label": title, draggable: "false", onclick: (e: Event) => (e.stopPropagation(), act(async () => fn())) },
    icon(name),
  );
}

function doneSection(done: Task[]): HTMLElement {
  const shown = board.showAllDone ? done : done.slice(0, DONE_SHOWN);
  return h(
    "section",
    { class: `done-list${board.showDone ? " open" : ""}` },
    h(
      "button",
      {
        class: "done-toggle",
        "aria-expanded": String(board.showDone),
        onclick: () => {
          board.showDone = !board.showDone;
          store("tasksShowDone", board.showDone ? "1" : "0");
          draw();
        },
      },
      icon("chev", "tw"),
      h("span", {}, "Done"),
      h("span", { class: "n" }, String(done.length)),
    ),
    board.showDone &&
      (done.length
        ? h(
            "ul",
            {},
            ...shown.map((t) =>
              h(
                "li",
                { class: "done-item" },
                h("button", { class: "check on", title: `Restore to ${label(t.column)}`, "aria-label": `Restore "${t.title}" to ${label(t.column)}`, onclick: () => restore(t) }, icon("check")),
                h("span", { class: "done-title" }, ...titleNodes(t.title)),
                h("span", { class: `col-tag c-${t.column}` }, h("span", { class: "dot" }), label(t.column)),
                t.doneAt !== null && h("time", {}, new Date(t.doneAt).toLocaleDateString([], { month: "short", day: "numeric" })),
                iconBtn("trash", "Delete", () => remove(t), "danger"),
              ),
            ),
            done.length > shown.length &&
              h(
                "li",
                { class: "done-more" },
                h(
                  "button",
                  {
                    class: "link",
                    onclick: () => {
                      board.showAllDone = true;
                      draw();
                    },
                  },
                  `Show ${done.length - shown.length} more`,
                ),
              ),
          )
        : h("p", { class: "col-empty" }, "Nothing done yet.")),
  );
}

/* ───────── drag and drop (desktop) ───────── */

let dropMark: Element | null = null;

/** Where a card dropped at height `y` lands, counted among the column's other cards. */
function dropIndex(list: HTMLElement, y: number): number {
  const cards = [...list.querySelectorAll<HTMLElement>(".task:not(.dragging)")];
  const i = cards.findIndex((c) => {
    const r = c.getBoundingClientRect();
    return y < r.top + r.height / 2;
  });
  return i < 0 ? cards.length : i;
}

function markDrop(section: HTMLElement, list: HTMLElement, index: number) {
  const cards = list.querySelectorAll<HTMLElement>(".task:not(.dragging)");
  const target = cards[index] ?? section;
  const cls = cards[index] ? "drop-before" : "drop-end";
  if (dropMark === target && target.classList.contains(cls)) return;
  clearDrop();
  target.classList.add(cls);
  dropMark = target;
}

function clearDrop() {
  dropMark?.classList.remove("drop-before", "drop-end");
  dropMark = null;
  board.root?.querySelectorAll(".col-tab.drop").forEach((t) => t.classList.remove("drop"));
}

function endDrag() {
  clearDrop();
  board.drag = null;
  document.body.classList.remove("task-drag");
  board.root?.querySelector(".task.dragging")?.classList.remove("dragging");
  if (board.stale) {
    board.stale = false;
    draw();
  }
}

/** Grow edit fields with their text where CSS field-sizing isn't supported. */
function fitTextareas(root: Element) {
  if (CSS.supports("field-sizing", "content")) return;
  root.querySelectorAll<HTMLTextAreaElement>("textarea.task-edit").forEach((ta) => {
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  });
}

/* ───────── links in titles ───────── */

// [[target]] or [[target|label]] · [label](url) · a bare URL
const TOKEN = /\[\[([^\[\]|\n]+?)(?:\|([^\[\]\n]*?))?\]\]|\[([^\[\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)|\b((?:https?:\/\/|www\.)[^\s<>]+)/gi;

/** A task title as text and links. Built as DOM nodes, so nothing in a title is ever parsed as HTML. */
export function titleNodes(text: string): (Node | string)[] {
  const out: (Node | string)[] = [];
  let last = 0;
  const link = (href: string, label: string, cls: string, title?: string) =>
    h("a", { href, class: cls, title, draggable: "false", rel: "noopener noreferrer" }, label);
  for (const m of text.matchAll(TOKEN)) {
    const i = m.index!;
    let length = m[0].length;
    let node: Node;
    if (m[1] !== undefined) {
      const target = m[1].trim();
      if (!target) continue;
      node = link(`#wiki/${encodeURIComponent(target)}`, m[2]?.trim() || target, `wiki${links.exists(target) ? "" : " missing"}`, target);
    } else if (m[3] !== undefined) {
      node = link(m[4]!, m[3], "ext", m[4]);
    } else {
      // Trailing punctuation belongs to the sentence, and a closing paren only if the URL opened one.
      let url = m[5]!;
      for (;;) {
        if (/[.,;:!?'"]$/.test(url)) url = url.slice(0, -1);
        else if (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1);
        else break;
      }
      length = url.length;
      node = link(/^www\./i.test(url) ? `https://${url}` : url, url, "ext");
    }
    if (i > last) out.push(text.slice(last, i));
    out.push(node);
    last = i + length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/* ───────── [[ suggestions in title fields ───────── */

type Field = HTMLInputElement | HTMLTextAreaElement;

let suggest: { field: Field; start: number; items: LinkSuggestion[]; index: number; el: HTMLElement } | null = null;

const caretKey = (e: KeyboardEvent) => ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key);

/** Opens, updates or closes the suggestions for `field`, depending on whether the caret sits inside an unclosed [[. */
function updateSuggest(field: Field) {
  const pos = field.selectionStart ?? field.value.length;
  const m = field.value.slice(0, pos).match(/\[\[([^\[\]|\n]*)$/);
  const items = m ? links.suggestions(m[1]!).slice(0, 8) : [];
  if (!m || !items.length) return closeSuggest();
  const start = pos - m[1]!.length;
  const same = suggest && suggest.field === field && suggest.start === start;
  const el = suggest?.el ?? h("div", { class: "link-suggest", role: "listbox" });
  suggest = { field, start, items, index: same ? Math.min(suggest!.index, items.length - 1) : 0, el };
  drawSuggest();
}

function drawSuggest() {
  const s = suggest;
  if (!s) return;
  s.el.replaceChildren(
    ...s.items.map((it, i) =>
      h(
        "div",
        {
          class: `ls-item${i === s.index ? " on" : ""}`,
          role: "option",
          "aria-selected": String(i === s.index),
          // Keep focus (and the phone keyboard) in the field.
          onmousedown: (e: Event) => e.preventDefault(),
          onpointerdown: (e: Event) => e.preventDefault(),
          onclick: () => pickSuggest(i),
        },
        icon("note"),
        h("b", {}, it.title),
        h("span", {}, it.detail),
      ),
    ),
  );
  if (!s.el.isConnected) document.body.append(s.el);
  placeSuggest();
}

/** Below the field, or above it when the keyboard or the screen edge leaves too little room. */
function placeSuggest() {
  const s = suggest;
  if (!s) return;
  if (!s.field.isConnected) return closeSuggest();
  const r = s.field.getBoundingClientRect();
  const vv = window.visualViewport;
  const top = vv?.offsetTop ?? 0;
  const bottom = top + (vv?.height ?? window.innerHeight);
  const width = Math.min(Math.max(r.width, 280), window.innerWidth - 16);
  s.el.style.width = `${width}px`;
  s.el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - width - 8))}px`;
  const height = s.el.offsetHeight;
  const above = bottom - r.bottom < height + 8 && r.top - top > bottom - r.bottom;
  s.el.style.top = `${above ? r.top - height - 4 : r.bottom + 4}px`;
}

function pickSuggest(i: number) {
  const s = suggest;
  const it = s?.items[i];
  if (!s || !it) return;
  const f = s.field;
  const after = f.value.slice(f.selectionEnd ?? f.value.length);
  f.value = f.value.slice(0, s.start) + it.insert + (after.startsWith("]]") ? "" : "]]") + after;
  const caret = s.start + it.insert.length + 2;
  f.setSelectionRange(caret, caret);
  closeSuggest();
  // Let the field's own handler record the new text (drafts, Add button).
  f.dispatchEvent(new Event("input"));
}

/** Arrow keys, Enter/Tab and Escape while suggestions are open. Returns true when it handled the key. */
function suggestKey(e: KeyboardEvent): boolean {
  const s = suggest;
  if (!s || s.field !== e.target) return false;
  const n = s.items.length;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    s.index = (s.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
    drawSuggest();
  } else if (e.key === "Enter" || e.key === "Tab") pickSuggest(s.index);
  else if (e.key === "Escape") closeSuggest();
  else return false;
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function closeSuggest() {
  suggest?.el.remove();
  suggest = null;
}

window.addEventListener("scroll", placeSuggest, true);
window.addEventListener("resize", placeSuggest);
window.visualViewport?.addEventListener("resize", placeSuggest);
window.visualViewport?.addEventListener("scroll", placeSuggest);
