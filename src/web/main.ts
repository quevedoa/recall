import { dlog, renderDebug } from "./debug";
import { api, ApiError, fileInRandomInfo, type KeywordHit, type Note, type QuickNote, type Status } from "./api";
import { createEditor, isDesktop, openExternal, type Editor, type LinkSuggestion } from "./editor";
import { mergeNoteBody } from "./note-merge";
import { setupIndenting } from "./indent";
import { $, act, errorText, h, icon, notice, type Child } from "./ui";
import { configureTasks, loadTasks, openTaskCount, redrawTasks, renderTasks } from "./tasks";
import { configureReminders, dueCount, loadReminders, localTimeZone, openReminderCount, renderReminders, startReminderPolling } from "./reminders";
import { renderMarkdown } from "../shared/markdown";
import { fuzzyFilter } from "../shared/fuzzy";
import { findFolderByPath, folderChain, folderPath, linkTextFor, notePath, RANDOM_INFO_FOLDER, resolveLink, splitNotePath, type Tree, type TreeFolder } from "../shared/paths";


type NoteText = Pick<Note, "body" | "title">;

interface NoteDraft {
  base: NoteText;
  local: NoteText;
  sent: NoteText | null;
}

interface OpenNote {
  note: Note;
  editor: Editor;
  draftTitle: string | null;
  sent: NoteText | null;
  conflict: Note | null;
  saving: Promise<void> | null;
  refetching: Promise<void> | null;
  timer: number | undefined;
  isComposing(): boolean;
  setStatus(text: string): void;
  showConflict(on: boolean): void;
  syncTitle(): void;
  refresh(): void;
}

type Editing =
  | { kind: "rename-folder"; id: number }
  | { kind: "rename-note"; id: number }
  | { kind: "new-folder"; parentId: number | null };

/** An inline panel open under a tree row: picking a destination, or confirming a delete. */
type TreePanel =
  | { kind: "move-folder"; id: number }
  | { kind: "move-note"; id: number }
  | { kind: "delete-note"; id: number }
  | { kind: "delete-folder"; id: number; contents?: { folders: number; notes: number } };

interface DragItem {
  type: "folder" | "note";
  id: number;
}

/** Where a drop lands: into a folder (null = top level), optionally next to a sibling folder. */
interface DropAction {
  into: number | null;
  place?: { ref: number; where: "before" | "after" };
  highlight: Element;
  cls: string;
}

const state = {
  tree: { folders: [], notes: [] } as Tree,
  inbox: [] as QuickNote[],
  status: { ask: false, triage: false, reminders: false, embeddingModel: "" } as Status,
  /** Folders the user has opened; every other folder starts collapsed. */
  expanded: new Set<number>(loadExpanded()),
  /** The tree row whose name is being typed inline, if any. */
  editing: null as Editing | null,
  draft: "",
  editFocus: false,
  /** The Inbox quick note being filed by typing a destination inline. */
  filing: null as { id: number; mode: "append" | "new" } | null,
  filingDraft: "",
  filingFocus: false,
  /** Phones: the tree row whose action strip is open ("f<id>" or "n<id>"). */
  rowMenu: null as string | null,
  /** The folder row just opened or closed, highlighted briefly on the next render. */
  flashRow: null as number | null,
  panel: null as TreePanel | null,
  panelDraft: "",
  panelError: "",
  /** The Inbox quick note whose delete is waiting for confirmation. */
  confirmDeleteQuick: null as number | null,
  inboxBusy: new Set<number>(),
  drag: null as DragItem | null,
  /** The tree changed during a drag; redraw once it ends. */
  sidebarStale: false,
};

let rerendering = false;
let dropMark: { el: Element; cls: string } | null = null;

let current: OpenNote | null = null;
const noteDrafts = new Map<number, NoteDraft>();
let askController: AbortController | null = null;
let searchController: AbortController | null = null;

function loadExpanded(): number[] {
  try {
    return JSON.parse(localStorage.getItem("expanded") ?? "[]");
  } catch {
    return [];
  }
}

function expand(id: number) {
  if (state.expanded.has(id)) return;
  state.expanded.add(id);
  saveExpanded();
}

function saveExpanded() {
  try {
    localStorage.removeItem("collapsed");
    localStorage.setItem("expanded", JSON.stringify([...state.expanded]));
  } catch {}
}

/*
 * While the search panel is open the URL carries it: `<page>?search=<query>`, e.g. `#/?search=foo`.
 * Opening search pushes that entry, so following a result stacks the note on top of it and going
 * back (including the mobile edge swipe, and even if the browser reloaded the page meanwhile)
 * lands on it and reopens the panel instead of the page underneath. Closing steps back off it.
 */
const SEARCH_MARK = "?search=";

/** The page part of the URL hash and, when the search panel belongs open, its query. */
function splitHash(): { page: string; search: string | null } {
  const hash = location.hash || "#/";
  const i = hash.indexOf(SEARCH_MARK);
  if (i < 0) return { page: hash, search: null };
  const raw = hash.slice(i + SEARCH_MARK.length);
  let search = raw;
  try {
    search = decodeURIComponent(raw);
  } catch {
    // Hand-edited, malformed escapes: use it as typed.
  }
  return { page: hash.slice(0, i), search };
}

const searchUrl = (page: string, q: string) => `${page}${SEARCH_MARK}${encodeURIComponent(q)}`;

function route(): { view: "home" } | { view: "inbox" } | { view: "tasks" } | { view: "reminders"; id: number | null } | { view: "note"; id: number } {
  const { page } = splitHash();
  const m = page.match(/^#\/note\/(\d+)/);
  if (m) return { view: "note", id: Number(m[1]) };
  const rm = page.match(/^#\/reminders(?:\/(\d+))?/);
  if (rm) return { view: "reminders", id: rm[1] ? Number(rm[1]) : null };
  if (page.startsWith("#/inbox")) return { view: "inbox" };
  if (page.startsWith("#/tasks")) return { view: "tasks" };
  return { view: "home" };
}

function timeAgo(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)} d ago`;
  return new Date(ms).toLocaleDateString();
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `today ${time}`;
  return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} ${time}`;
}

async function loadTree() {
  state.tree = await api.tree();
  renderSidebar();
  // Task titles show links to missing notes differently.
  if (route().view === "tasks") redrawTasks();
}

async function loadInbox() {
  const { items } = await api.inbox();
  // Polling should leave the focused control alone while the Inbox is unchanged.
  if (JSON.stringify(items) === JSON.stringify(state.inbox)) return;
  state.inbox = items;
  renderSidebar();
  if (route().view === "inbox") renderInboxList();
}

interface PickerOptions {
  label: string;
  draft: string;
  error: string;
  /** A folder that can't be the destination, nor anything inside it (when moving that folder). */
  exclude?: number;
  onDraft(value: string): void;
  onError(message: string): void;
  pick(folderId: number | null): Promise<unknown>;
  cancel(): void;
}

let pickerSeq = 0;

/** Inline "move into folder" field with the tree's folder paths as suggestions. Empty or "/" means the top level. */
function folderPicker(o: PickerOptions): HTMLElement {
  const listId = `folder-options-${++pickerSeq}`;
  const paths = state.tree.folders
    .filter((f) => o.exclude === undefined || !isWithin(f.id, o.exclude))
    .map((f) => folderPath(state.tree, f.id))
    .sort();
  const err = h("p", { class: "form-err" }, o.error);
  err.hidden = !o.error;
  let busy = false;
  const fail = (message: string) => {
    o.onError(message);
    err.textContent = message;
    err.hidden = false;
  };
  const submit = async () => {
    if (busy) return;
    const value = input.value.trim();
    const id = findFolderByPath(state.tree, value);
    if (id === undefined) return fail(`No folder "${value}"`);
    if (o.exclude !== undefined && id !== null && isWithin(id, o.exclude)) return fail("A folder can't go inside itself");
    busy = true;
    try {
      await o.pick(id);
    } catch (e) {
      fail(errorText(e));
    } finally {
      busy = false;
    }
  };
  const input = h("input", {
    class: "inline-name",
    value: o.draft,
    list: listId,
    placeholder: "Folder path (empty = top level)",
    "aria-label": o.label,
    spellcheck: "false",
    autocomplete: "off",
    oninput: () => o.onDraft(input.value),
    onkeydown: (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        o.cancel();
      }
    },
  });
  return h(
    "div",
    { class: "filing picker", onclick: (e: Event) => e.stopPropagation() },
    h("label", { class: "filing-label" }, o.label),
    h("div", { class: "filing-row" }, input, h("button", { class: "primary", onclick: submit }, "Move"), h("button", { class: "link", onclick: o.cancel }, "Cancel")),
    err,
    h("datalist", { id: listId }, h("option", { value: "/", label: "Top level" }), ...paths.map((p) => h("option", { value: p }))),
  );
}

/** Inline "are you sure?" panel with a destructive button and Cancel. Esc cancels. */
function confirmPanel(message: Child, confirmLabel: string, onConfirm: () => Promise<unknown>, cancel: () => void): HTMLElement {
  const yes: HTMLButtonElement = h(
    "button",
    {
      class: "danger-btn",
      onclick: async () => {
        yes.disabled = true;
        await act(onConfirm);
        yes.disabled = false;
      },
    },
    confirmLabel,
  );
  return h(
    "div",
    {
      class: "inline-confirm",
      role: "group",
      onclick: (e: Event) => e.stopPropagation(),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      },
    },
    h("p", {}, message),
    h("div", { class: "confirm-row" }, yes, h("button", { class: "link", onclick: cancel }, "Cancel")),
  );
}

/* ───────── sidebar ───────── */

function renderSidebar() {
  if (state.drag) {
    // Replacing the dragged row mid-drag would cancel the drag.
    state.sidebarStale = true;
    return;
  }
  const r = route();
  const sidebar = $("sidebar");
  const scroll = sidebar.querySelector(".tree")?.scrollTop ?? 0;
  const prevInput = sidebar.querySelector<HTMLInputElement>("input.rename, input.inline-name");
  const hadFocus = !!prevInput && document.activeElement === prevInput;
  const selection = prevInput ? ([prevInput.selectionStart, prevInput.selectionEnd] as const) : null;
  const tree = h(
    "div",
    {
      class: "tree",
      ondragover: (e: DragEvent) => {
        const a = dropAction(e);
        markDrop(a);
        if (a) {
          e.preventDefault();
          e.dataTransfer!.dropEffect = "move";
        }
      },
      ondragleave: (e: DragEvent) => {
        if (!(e.currentTarget as Element).contains(e.relatedTarget as Node | null)) markDrop(null);
      },
      ondrop: (e: DragEvent) => {
        const a = dropAction(e);
        const item = state.drag;
        markDrop(null);
        if (!a || !item) return;
        e.preventDefault();
        act(() => performDrop(item, a));
      },
    },
    h(
      "a",
      { href: "#/inbox", class: `row inbox${r.view === "inbox" ? " sel" : ""}` },
      icon("inbox", "t"),
      h("span", { class: "nm" }, "Inbox"),
      state.inbox.length > 0 && h("span", { class: "qc" }, icon("bolt"), String(state.inbox.length)),
    ),
    h(
      "a",
      { href: "#/tasks", class: `row inbox tasks${r.view === "tasks" ? " sel" : ""}` },
      icon("board", "t"),
      h("span", { class: "nm" }, "Tasks"),
      openTaskCount() > 0 && h("span", { class: "ct" }, String(openTaskCount())),
    ),
    h(
      "a",
      { href: "#/reminders", class: `row inbox reminders${r.view === "reminders" ? " sel" : ""}` },
      icon("bell", "t"),
      h("span", { class: "nm" }, "Reminders"),
      dueCount() > 0
        ? h("span", { class: "qc due", title: "Due now" }, icon("bell"), String(dueCount()))
        : openReminderCount() > 0 && h("span", { class: "ct" }, String(openReminderCount())),
    ),
    h("div", { class: "tree-gap" }),
    renderFolder(null),
  );
  rerendering = true;
  sidebar.replaceChildren(
    h("a", { class: "vault", href: "#/" }, "Recall", h("small", {}, String(state.tree.notes.length))),
    h(
      "button",
      { class: "find", onclick: () => openSearch() },
      icon("search"),
      h("span", {}, state.status.ask ? "Search or ask" : "Search"),
      h("kbd", {}, "/"),
    ),
    tree,
    h(
      "div",
      { class: "nav-foot" },
      h("button", { class: "link", onclick: () => newNote(null) }, icon("plus"), "New note"),
      h("button", { class: "link", onclick: () => startEditing({ kind: "new-folder", parentId: null }) }, icon("folder-plus"), "New folder"),
      h("button", { class: "link quick", onclick: quickNote }, icon("bolt"), "Quick note"),
      h("button", { class: "link remind", onclick: newReminder }, icon("bell"), "Reminder"),
    ),
  );
  rerendering = false;
  tree.scrollTop = scroll;
  const input = sidebar.querySelector<HTMLInputElement>("input.rename, input.inline-name");
  if (input && (hadFocus || state.editFocus)) {
    input.focus();
    if (hadFocus && selection) input.setSelectionRange(selection[0], selection[1]);
    else input.select();
    if (state.editFocus) {
      input.scrollIntoView({ block: "nearest" });
      revealAboveKeyboard(input);
    }
    state.editFocus = false;
  }
}

/**
 * Keep a just-focused field in view once the on-screen keyboard is up. The keyboard opens after focus,
 * so a plain scrollIntoView runs too early; this re-checks whenever the visual viewport changes for a
 * moment after focus, and treats the sticky bottom bar as covered space too.
 */
function revealAboveKeyboard(el: HTMLElement) {
  const vv = window.visualViewport;
  if (!vv || !matchMedia("(pointer: coarse)").matches) return;
  const fit = () => {
    if (!el.isConnected || document.activeElement !== el) return stop();
    const top = vv.offsetTop;
    let bottom = vv.offsetTop + vv.height;
    const foot = document.querySelector(".nav-foot")?.getBoundingClientRect();
    if (foot && foot.height && foot.top < bottom && foot.bottom > top) bottom = Math.min(bottom, foot.top);
    const r = el.getBoundingClientRect();
    const margin = 24;
    if (r.top >= top + margin && r.bottom <= bottom - margin) return;
    // Put the field about a third of the way down the space that is actually visible.
    const delta = r.top - (top + Math.max(margin, (bottom - top - r.height) / 3));
    const tree = el.closest<HTMLElement>(".tree");
    if (tree && tree.scrollHeight > tree.clientHeight && getComputedStyle(tree).overflowY !== "visible") tree.scrollTop += delta;
    else window.scrollBy(0, delta);
  };
  const stop = () => {
    clearTimeout(timer);
    vv.removeEventListener("resize", fit);
    vv.removeEventListener("scroll", onScroll);
  };
  // iOS scrolls the focused field itself while the keyboard slides up; correct after it settles.
  let settle = 0;
  const onScroll = () => {
    clearTimeout(settle);
    settle = window.setTimeout(fit, 120);
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", onScroll);
  const timer = window.setTimeout(stop, 1500);
  requestAnimationFrame(fit);
  window.setTimeout(fit, 400);
}

function iconButton(name: string, title: string, fn: () => Promise<unknown> | void) {
  return h(
    "button",
    { class: "icon", title, "aria-label": title, draggable: "false", onclick: (e: Event) => (e.preventDefault(), e.stopPropagation(), act(async () => fn())) },
    icon(name),
  );
}

/** Phones have no hover, so each row gets a ⋯ button (hidden on desktop) that opens a strip of labelled actions. */
function moreButton(key: string) {
  return h(
    "button",
    {
      class: `icon more-btn${state.rowMenu === key ? " on" : ""}`,
      title: "Actions",
      "aria-label": "Actions",
      "aria-expanded": String(state.rowMenu === key),
      draggable: "false",
      onclick: (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        state.rowMenu = state.rowMenu === key ? null : key;
        renderSidebar();
      },
    },
    icon("dots"),
  );
}

function rowStrip(...items: [name: string, label: string, fn: () => Promise<unknown> | void, cls?: string][]) {
  return h(
    "div",
    { class: "row-strip" },
    ...items.map(([name, label, fn, cls]) =>
      h(
        "button",
        {
          class: `strip-btn${cls ? ` ${cls}` : ""}`,
          onclick: (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            state.rowMenu = null;
            renderSidebar();
            act(async () => fn());
          },
        },
        icon(name),
        label,
      ),
    ),
  );
}

function folderById(id: number): TreeFolder | undefined {
  return state.tree.folders.find((f) => f.id === id);
}

/** True when folder `id` is `ancestor` or sits somewhere inside it. */
function isWithin(id: number, ancestor: number): boolean {
  return folderChain(state.tree, id).some((f) => f.id === ancestor);
}

function startEditing(editing: Editing, draft = "") {
  state.panel = null;
  state.editing = editing;
  state.draft = draft;
  state.editFocus = true;
  if (editing.kind === "new-folder" && editing.parentId !== null) expand(editing.parentId);
  renderSidebar();
}

function openPanel(panel: TreePanel, draft = "") {
  state.editing = null;
  state.panel = panel;
  state.panelDraft = draft;
  state.panelError = "";
  state.editFocus = panel.kind !== "delete-folder" && panel.kind !== "delete-note";
  renderSidebar();
}

function closePanel() {
  state.panel = null;
  renderSidebar();
}

function panelFor(kind: TreePanel["kind"], id: number): boolean {
  return state.panel?.kind === kind && state.panel.id === id;
}

/** The move field shown under a tree row. */
function treePicker(label: string, exclude: number | undefined, move: (folderId: number | null) => Promise<unknown>): HTMLElement {
  return folderPicker({
    label,
    draft: state.panelDraft,
    error: state.panelError,
    exclude,
    onDraft: (v) => (state.panelDraft = v),
    onError: (m) => {
      state.panelError = m;
      state.editFocus = true;
      renderSidebar();
    },
    pick: async (folderId) => {
      await move(folderId);
      state.panel = null;
      renderSidebar();
    },
    cancel: closePanel,
  });
}

function editingMatches(kind: Editing["kind"], key: number | null): boolean {
  const e = state.editing;
  if (!e || e.kind !== kind) return false;
  return "id" in e ? e.id === key : e.parentId === key;
}

/**
 * The inline name field used for every rename and every new folder/note in the tree.
 * Enter or clicking away saves, Esc cancels; on an error the field stays open with what was typed.
 */
function nameInput(label: string, original: string, commit: (name: string) => Promise<unknown>): HTMLInputElement {
  let finished = false;
  const editing = state.editing;
  const input = h("input", {
    class: "rename",
    value: state.draft,
    placeholder: original ? undefined : label,
    "aria-label": label,
    spellcheck: "false",
    autocomplete: "off",
    draggable: "false",
    oninput: () => (state.draft = input.value),
    onclick: (e: Event) => (e.preventDefault(), e.stopPropagation()),
    onmousedown: (e: Event) => e.stopPropagation(),
    ondragstart: (e: Event) => (e.preventDefault(), e.stopPropagation()),
    onkeydown: (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    },
    onblur: () => finish(true),
  });
  const finish = (save: boolean) => {
    if (finished || rerendering) return;
    finished = true;
    const name = input.value.trim();
    state.editing = null;
    if (!save || !name || name === original) {
      renderSidebar();
      return;
    }
    act(async () => {
      try {
        await commit(name);
      } catch (e) {
        state.editing = editing;
        state.draft = name;
        state.editFocus = true;
        renderSidebar();
        throw e;
      }
    });
  };
  return input;
}

async function renameNote(id: number, title: string) {
  const c = current;
  if (c && c.note.id === id) {
    await saveNoteDetails(c, { title });
    c.setStatus("Renamed");
  } else {
    const n = await api.note(id);
    await api.saveNote(id, { version: n.version, title });
  }
  await afterStructureChange();
}

/** A not-yet-created folder, shown as a row with a name field. */
function draftRow(kind: "folder", parentId: number | null): HTMLElement {
  return h("div", { class: `row ${kind} renaming draft` }, icon("chev", "tw none"), nameInput("Folder name", "", (name) => newFolder(parentId, name)));
}

function dragSource(el: HTMLElement, item: DragItem) {
  el.draggable = true;
  el.addEventListener("dragstart", (e) => {
    state.drag = item;
    e.dataTransfer!.effectAllowed = "move";
    e.dataTransfer!.setData("text/plain", "");
    el.classList.add("dragging");
    document.body.classList.add("drag-active");
  });
  el.addEventListener("dragend", () => {
    state.drag = null;
    markDrop(null);
    el.classList.remove("dragging");
    document.body.classList.remove("drag-active");
    if (state.sidebarStale) {
      state.sidebarStale = false;
      renderSidebar();
    }
  });
}

function markDrop(a: DropAction | null) {
  if (dropMark && (dropMark.el !== a?.highlight || dropMark.cls !== a?.cls)) dropMark.el.classList.remove(dropMark.cls);
  dropMark = a ? { el: a.highlight, cls: a.cls } : null;
  if (a) a.highlight.classList.add(a.cls);
}

function dropAction(e: DragEvent): DropAction | null {
  const d = state.drag;
  if (!d) return null;
  const tree = e.currentTarget as Element;
  const target = e.target as Element;
  if (target.closest?.(".row.inbox")) return null;
  const row = target.closest?.<HTMLElement>(".row[data-kind]") ?? null;
  const folderRow = (id: number | null): Element => (id === null ? tree : (tree.querySelector(`.row[data-kind="folder"][data-id="${id}"]`) ?? tree));
  let action: DropAction;
  if (row?.dataset.kind === "folder") {
    const f = folderById(Number(row.dataset.id));
    if (!f) return null;
    const rect = row.getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    const expanded = row.parentElement?.classList.contains("open") && !!row.parentElement.querySelector(".kids");
    if (d.type === "folder" && y < 0.3) action = { into: f.parentId, place: { ref: f.id, where: "before" }, highlight: row, cls: "drop-before" };
    else if (d.type === "folder" && y > 0.7 && !expanded) action = { into: f.parentId, place: { ref: f.id, where: "after" }, highlight: row, cls: "drop-after" };
    else action = { into: f.id, highlight: row, cls: "drop-into" };
  } else if (row?.dataset.kind === "note") {
    const n = state.tree.notes.find((x) => x.id === Number(row.dataset.id));
    if (!n) return null;
    const into = n.folderId;
    action = { into, highlight: folderRow(into), cls: into === null ? "drop-root" : "drop-into" };
  } else {
    action = { into: null, highlight: tree, cls: "drop-root" };
  }
  if (d.type === "folder") {
    if (action.place?.ref === d.id) return null;
    if (action.into !== null && isWithin(action.into, d.id)) return null;
    // Dropping a folder back into its own parent without a position changes nothing.
    if (!action.place && action.into === folderById(d.id)?.parentId) return null;
  } else {
    if (action.into === state.tree.notes.find((x) => x.id === d.id)?.folderId) return null;
  }
  return action;
}

async function performDrop(item: DragItem, a: DropAction) {
  if (a.into !== null) expand(a.into);
  if (item.type === "note") await moveNoteTo(item.id, a.into);
  else await placeFolder(item.id, a.into, a.place);
}

async function moveNoteTo(id: number, folderId: number | null) {
  const c = current;
  try {
    if (c && c.note.id === id) {
      await saveNoteDetails(c, { folderId });
    } else {
      const n = await api.note(id);
      await api.saveNote(id, { version: n.version, folderId });
    }
  } finally {
    await afterStructureChange();
  }
}

/** Puts folder `id` inside `parentId`, before/after a sibling or at the end, and renumbers the siblings. */
async function placeFolder(id: number, parentId: number | null, place?: DropAction["place"]) {
  const dragged = folderById(id);
  if (!dragged) return;
  const siblings = state.tree.folders.filter((f) => f.parentId === parentId && f.id !== id);
  let index = siblings.length;
  if (place) {
    const i = siblings.findIndex((f) => f.id === place.ref);
    if (i >= 0) index = place.where === "before" ? i : i + 1;
  }
  const order = [...siblings.slice(0, index), dragged, ...siblings.slice(index)];
  try {
    if (dragged.parentId !== parentId) await api.updateFolder(id, { parentId, position: index });
    for (const [i, f] of order.entries()) {
      if (f.id === id && dragged.parentId !== parentId) continue;
      if (f.position !== i) await api.updateFolder(f.id, { position: i });
    }
  } finally {
    await afterStructureChange();
  }
}

function renderFolder(parentId: number | null): HTMLElement {
  const r = route();
  const box = h("div", { class: parentId === null ? "root" : "kids" });
  for (const f of state.tree.folders.filter((x) => x.parentId === parentId)) {
    const open = state.expanded.has(f.id);
    const count = state.tree.folders.filter((x) => x.parentId === f.id).length + state.tree.notes.filter((x) => x.folderId === f.id).length;
    const hasDraft = editingMatches("new-folder", f.id);
    const renaming = editingMatches("rename-folder", f.id);
    const toggle = () => {
      if (open) state.expanded.delete(f.id);
      else state.expanded.add(f.id);
      saveExpanded();
      state.flashRow = f.id;
      renderSidebar();
      state.flashRow = null;
    };
    const row = h(
      "div",
      {
        class: `row folder${renaming ? " renaming" : ""}${state.flashRow === f.id ? " flash" : ""}`,
        role: "button",
        tabindex: "0",
        "aria-expanded": String(open),
        "data-kind": "folder",
        "data-id": String(f.id),
        title: renaming ? undefined : "Drag to reorder or move · F2 to rename",
        onclick: toggle,
        onkeydown: (e: KeyboardEvent) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggle();
          } else if (e.key === "F2") {
            e.preventDefault();
            startEditing({ kind: "rename-folder", id: f.id }, f.name);
          }
        },
      },
      icon("chev", `tw${count || hasDraft ? "" : " none"}`),
      renaming
        ? nameInput(`Rename folder ${f.name}`, f.name, async (name) => {
            await api.updateFolder(f.id, { name });
            await afterStructureChange();
          })
        : h("span", { class: "nm" }, f.name),
      !renaming && count > 0 && h("span", { class: "ct" }, String(count)),
      !renaming &&
        h(
          "span",
          { class: "actions" },
          iconButton("plus", "New note here", () => newNote(f.id)),
          iconButton("folder-plus", "New subfolder", () => startEditing({ kind: "new-folder", parentId: f.id })),
          iconButton("pen", "Rename folder", () => startEditing({ kind: "rename-folder", id: f.id }, f.name)),
          iconButton("move", "Move folder", () => openPanel({ kind: "move-folder", id: f.id }, folderPath(state.tree, f.parentId))),
          iconButton("trash", "Delete folder", () => openPanel({ kind: "delete-folder", id: f.id })),
        ),
      !renaming && moreButton(`f${f.id}`),
    );
    if (!renaming) dragSource(row, { type: "folder", id: f.id });
    const strip =
      state.rowMenu === `f${f.id}` &&
      !renaming &&
      rowStrip(
        ["plus", "Note", () => newNote(f.id)],
        ["folder-plus", "Subfolder", () => startEditing({ kind: "new-folder", parentId: f.id })],
        ["pen", "Rename", () => startEditing({ kind: "rename-folder", id: f.id }, f.name)],
        ["move", "Move", () => openPanel({ kind: "move-folder", id: f.id }, folderPath(state.tree, f.parentId))],
        ["trash", "Delete", () => openPanel({ kind: "delete-folder", id: f.id }), "danger"],
      );
    const panel = !renaming && folderPanel(f);
    box.append(h("div", { class: `node${open ? " open" : ""}` }, row, strip, panel, open && (count > 0 || hasDraft) && renderFolder(f.id)));
  }
  if (editingMatches("new-folder", parentId)) box.append(draftRow("folder", parentId));
  for (const n of state.tree.notes.filter((x) => x.folderId === parentId)) {
    const active = r.view === "note" && r.id === n.id;
    if (editingMatches("rename-note", n.id)) {
      box.append(
        h(
          "div",
          { class: `row note renaming${active ? " sel" : ""}` },
          icon("note", "t"),
          nameInput(`Rename note ${n.title}`, n.title, (title) => renameNote(n.id, title)),
        ),
      );
      continue;
    }
    const row = h(
      "a",
      {
        class: `row note${active ? " sel" : ""}`,
        href: `#/note/${n.id}`,
        "data-kind": "note",
        "data-id": String(n.id),
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "F2" && e.target === e.currentTarget) {
            e.preventDefault();
            startEditing({ kind: "rename-note", id: n.id }, n.title);
          }
        },
      },
      icon("note", "t"),
      h("span", { class: "nm" }, n.title),
      h(
        "span",
        { class: "actions" },
        iconButton("pen", "Rename note", () => startEditing({ kind: "rename-note", id: n.id }, n.title)),
        iconButton("move", "Move note", () => openPanel({ kind: "move-note", id: n.id }, folderPath(state.tree, n.folderId))),
        iconButton("trash", "Delete note", () => openPanel({ kind: "delete-note", id: n.id })),
      ),
      moreButton(`n${n.id}`),
    );
    dragSource(row, { type: "note", id: n.id });
    box.append(row);
    if (state.rowMenu === `n${n.id}`) {
      box.append(
        rowStrip(
          ["pen", "Rename", () => startEditing({ kind: "rename-note", id: n.id }, n.title)],
          ["move", "Move", () => openPanel({ kind: "move-note", id: n.id }, folderPath(state.tree, n.folderId))],
          ["trash", "Delete", () => openPanel({ kind: "delete-note", id: n.id }), "danger"],
        ),
      );
    }
    if (panelFor("move-note", n.id)) {
      box.append(
        treePicker(`Move "${n.title}" into`, undefined, async (folderId) => {
          if (folderId !== n.folderId) await moveNoteTo(n.id, folderId);
        }),
      );
    }
    if (panelFor("delete-note", n.id)) {
      box.append(confirmPanel(`Delete "${n.title}"? This can't be undone.`, "Delete note", () => deleteNote(n.id), closePanel));
    }
  }
  return box;
}

/**
 * Open the Inbox with the cursor in the capture box. Phones only raise the keyboard for a focus that
 * happens inside the tap itself, and the Inbox renders after it; so focus a hidden stand-in now and let
 * renderInbox move focus to the real box, which keeps the keyboard up.
 */
function quickNote(e?: Event) {
  e?.preventDefault();
  if (route().view === "inbox") return ($("capture") as HTMLTextAreaElement).focus();
  const proxy = h("input", { id: "focus-proxy", class: "focus-proxy", "aria-hidden": "true", tabindex: "-1" });
  document.body.append(proxy);
  proxy.focus({ preventScroll: true });
  setTimeout(() => proxy.remove(), 3000);
  location.hash = "#/inbox";
}

/** Open Reminders with the cursor in its capture box (same keyboard trick as quickNote). */
function newReminder(e?: Event) {
  e?.preventDefault();
  const r = route();
  if (r.view === "reminders" && r.id === null) return document.getElementById("rem-capture")?.focus();
  const proxy = h("input", { id: "focus-proxy", class: "focus-proxy", "aria-hidden": "true", tabindex: "-1" });
  document.body.append(proxy);
  proxy.focus({ preventScroll: true });
  setTimeout(() => proxy.remove(), 3000);
  location.hash = "#/reminders";
}

/** Title given to a new note whose title is left empty. */
const UNTITLED = "Unknown";
/** The note just made by "New note": it opens with an empty title field until the user names it. */
let freshNoteId: number | null = null;

/**
 * Create a note straight away and open it with the cursor in an empty title. It is saved as "Unknown"
 * (or "Unknown 2", … if that's taken in the folder) and keeps that name unless a title is typed.
 */
function newNote(folderId: number | null) {
  // Phones only raise the keyboard for a focus inside the tap; hold it on a stand-in until the title field exists.
  const proxy = h("input", { id: "focus-proxy", class: "focus-proxy", "aria-hidden": "true", tabindex: "-1" });
  document.body.append(proxy);
  proxy.focus({ preventScroll: true });
  setTimeout(() => proxy.remove(), 3000);
  state.rowMenu = null;
  return act(async () => {
    const taken = new Set(state.tree.notes.filter((n) => n.folderId === folderId).map((n) => n.title.toLowerCase()));
    let i = 1;
    const name = () => (i === 1 ? UNTITLED : `${UNTITLED} ${i}`);
    while (taken.has(name().toLowerCase())) i++;
    let note: Note | undefined;
    for (; !note; i++) {
      try {
        note = await api.createNote(name(), folderId);
      } catch (e) {
        if (!(e instanceof ApiError && e.code === "title_taken") || i > 50) throw e;
      }
    }
    freshNoteId = note.id;
    if (folderId !== null) expand(folderId);
    await loadTree();
    location.hash = `#/note/${note.id}`;
  });
}

/** Create a note with a known title (from a [[link]] to a missing note) and open it. */
async function createNamedNote(folderId: number | null, title: string) {
  const note = await api.createNote(title, folderId);
  await loadTree();
  location.hash = `#/note/${note.id}`;
}

async function deleteNote(id: number) {
  await api.deleteNote(id);
  storeDraft(id, null);
  state.panel = null;
  if (current?.note.id === id) {
    closeNote(current);
    await loadTree();
    location.hash = "#/";
  } else {
    await afterStructureChange();
  }
}

async function newFolder(parentId: number | null, name: string) {
  await api.createFolder(name, parentId);
  if (parentId !== null) expand(parentId);
  await loadTree();
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** The move field or delete confirmation open under a folder row, if any. */
function folderPanel(f: TreeFolder): HTMLElement | null {
  if (panelFor("move-folder", f.id)) {
    return treePicker(`Move "${f.name}" into`, f.id, async (parentId) => {
      if (parentId === f.parentId) return;
      await api.updateFolder(f.id, { parentId });
      await afterStructureChange();
    });
  }
  const p = state.panel;
  if (p?.kind === "delete-folder" && p.id === f.id) {
    const c = p.contents;
    return c
      ? confirmPanel(
          `"${f.name}" contains ${plural(c.folders, "folder")} and ${plural(c.notes, "note")}. Delete everything inside it?`,
          "Delete everything",
          () => deleteFolder(f, true),
          closePanel,
        )
      : confirmPanel(`Delete folder "${f.name}"?`, "Delete", () => deleteFolder(f, false), closePanel);
  }
  return null;
}

async function deleteFolder(f: TreeFolder, force: boolean) {
  try {
    await api.deleteFolder(f.id, force);
  } catch (e) {
    if (force || !(e instanceof ApiError && e.code === "folder_not_empty")) throw e;
    // Not empty: ask again, in place, with what would be lost.
    state.panel = { kind: "delete-folder", id: f.id, contents: e.details as { folders: number; notes: number } };
    renderSidebar();
    return;
  }
  state.panel = null;
  await afterStructureChange();
}

async function afterStructureChange() {
  await loadTree();
  await reloadCurrent();
}

function noteText(note: Note): NoteText {
  return { body: note.body.replace(/\r\n?/g, "\n"), title: note.title };
}

function editorText(c: OpenNote): NoteText {
  return { body: c.editor.get(), title: c.draftTitle?.trim() || c.note.title };
}

function sameText(a: NoteText, b: NoteText): boolean {
  return a.body === b.body && a.title === b.title;
}

function draftKey(id: number): string {
  return `recall.noteDraft.${id}`;
}

function readDraft(id: number): NoteDraft | null {
  try {
    return noteDrafts.get(id) ?? JSON.parse(sessionStorage.getItem(draftKey(id)) ?? "null");
  } catch {
    return null;
  }
}

function storeDraft(id: number, draft: NoteDraft | null) {
  if (draft) noteDrafts.set(id, draft);
  else noteDrafts.delete(id);
  try {
    if (draft) sessionStorage.setItem(draftKey(id), JSON.stringify(draft));
    else sessionStorage.removeItem(draftKey(id));
  } catch {
    // Keep the draft in memory if session storage is unavailable or full.
  }
}

function rememberDraft(c: OpenNote) {
  const base = noteText(c.note);
  const local = editorText(c);
  storeDraft(c.note.id, c.sent || !sameText(base, local) ? { base, local, sent: c.sent } : null);
}

function useNote(c: OpenNote, note: Note, local: NoteText = noteText(note)) {
  c.note = note;
  c.conflict = null;
  if (local.title === note.title) c.draftTitle = null;
  else if (local.title !== c.draftTitle?.trim()) c.draftTitle = local.title;
  c.editor.set(local.body);
  c.syncTitle();
  c.showConflict(false);
  c.refresh();
  rememberDraft(c);
}

function showConflict(c: OpenNote, fresh: Note) {
  window.clearTimeout(c.timer);
  c.conflict = fresh;
  c.showConflict(true);
  c.setStatus("Unsaved");
  rememberDraft(c);
}

function reconcileNote(c: OpenNote, fresh: Note, base = noteText(c.note)) {
  const local = editorText(c);
  const server = noteText(fresh);
  const body = mergeNoteBody(base.body, local.body, server.body);
  const title = local.title === base.title ? server.title : local.title;
  const titleConflict = title !== server.title && server.title !== base.title;
  if (body === null || titleConflict) {
    showConflict(c, fresh);
    return;
  }
  const merged = { body, title };
  useNote(c, fresh, merged);
  c.setStatus(sameText(merged, server) ? "" : "Unsaved");
}

function reloadCurrent(): Promise<void> | undefined {
  const c = current;
  if (!c) return;
  if (c.refetching) return c.refetching;
  c.refetching = (async () => {
    try {
      const fresh = await api.note(c.note.id);
      while (c.saving) await c.saving;
      if (current !== c || fresh.version < c.note.version || c.isComposing()) return;
      if (c.conflict) {
        if (fresh.version > c.conflict.version) showConflict(c, fresh);
        return;
      }
      if (fresh.version !== c.note.version || fresh.path !== c.note.path || !sameText(noteText(fresh), noteText(c.note))) {
        reconcileNote(c, fresh);
      } else {
        c.note = fresh;
        c.refresh();
      }
      if (!c.conflict && !sameText(editorText(c), noteText(c.note))) scheduleSave(c);
    } catch (e) {
      if (current !== c || !(e instanceof ApiError) || e.status !== 404) return;
      if (c.saving || c.conflict || c.isComposing() || !sameText(editorText(c), noteText(c.note))) {
        c.setStatus("Save failed: the note was deleted elsewhere");
      } else {
        location.hash = "#/";
      }
    }
  })().finally(() => { c.refetching = null; });
  return c.refetching;
}

function scheduleSave(c: OpenNote) {
  window.clearTimeout(c.timer);
  if (!c.conflict) c.timer = window.setTimeout(() => flush(c), 1000);
}

function conflictNote(e: unknown): Note | undefined {
  if (e instanceof ApiError && e.code === "version_conflict") return e.details?.note;
}

async function saveDraft(c: OpenNote, overwrite: Note | null, keepalive: boolean) {
  // Always take the newest editor text after a response, including input typed during the request.
  while (current === c && !c.isComposing() && (!c.conflict || overwrite)) {
    const from = overwrite ?? c.note;
    const base = noteText(from);
    const before = editorText(c);
    const local = { ...before };
    if (overwrite && before.title === c.note.title) local.title = from.title;
    if (sameText(base, local)) {
      if (overwrite) {
        useNote(c, from, local);
        c.setStatus("");
      }
      return;
    }
    c.sent = local;
    rememberDraft(c);
    c.setStatus("Saving…");
    try {
      const saved = await api.saveNote(c.note.id, {
        version: from.version,
        body: local.body === base.body ? undefined : local.body,
        title: local.title && local.title !== base.title ? local.title : undefined,
      }, keepalive);
      if (current !== c) return;
      c.sent = null;
      // Saving a rename can also rewrite links that point back to this note.
      c.note = { ...saved, ...before };
      if (c.isComposing() && !sameText(local, noteText(saved))) {
        rememberDraft(c);
        return;
      }
      c.conflict = null;
      reconcileNote(c, saved, before);
      if (!c.conflict && sameText(editorText(c), noteText(saved))) c.setStatus("Saved");
      if (saved.title !== from.title) void loadTree().catch(() => {});
      overwrite = null;
    } catch (e) {
      if (current !== c) return;
      c.sent = null;
      rememberDraft(c);
      const fresh = conflictNote(e);
      if (!fresh) {
        c.setStatus(`Save failed: ${errorText(e)}`);
        return;
      }
      // An overwrite is authorized only for the revision shown when the button was clicked.
      if (overwrite) {
        showConflict(c, fresh);
        return;
      }
      if (c.isComposing()) return; // The composition-end handler refetches before saving again.
      reconcileNote(c, fresh);
    }
  }
}

async function flush(c: OpenNote | null = current, overwrite = false, keepalive = false): Promise<void> {
  if (!c) return;
  window.clearTimeout(c.timer);
  if (c.saving) {
    await c.saving;
    return;
  }
  if (current !== c || (c.conflict && !overwrite)) return;
  c.saving = saveDraft(c, overwrite ? c.conflict : null, keepalive);
  try {
    await c.saving;
  } finally {
    c.saving = null;
  }
}

async function saveNoteDetails(c: OpenNote, changes: { title?: string; folderId?: number | null }) {
  await flush(c);
  while (c.saving) await c.saving;
  if (current !== c || c.conflict) throw new Error("Resolve the unsaved edits first");
  const job = (async () => {
    try {
      const n = await api.saveNote(c.note.id, { version: c.note.version, ...changes });
      if (current !== c) return;
      if (!c.isComposing()) reconcileNote(c, n);
    } catch (e) {
      const fresh = conflictNote(e);
      if (current === c && fresh && !c.isComposing()) reconcileNote(c, fresh);
      throw e;
    }
  })();
  c.saving = job.catch(() => {});
  try {
    await job;
  } finally {
    c.saving = null;
    if (current === c && !sameText(editorText(c), noteText(c.note))) scheduleSave(c);
  }
}

function closeNote(c: OpenNote) {
  window.clearTimeout(c.timer);
  c.editor.destroy();
  current = null;
}

async function leaveNote() {
  const c = current;
  if (!c) return;
  await flush(c);
  if (current !== c) return;
  rememberDraft(c);
  closeNote(c);
}

/* ───────── views ───────── */

/** Phones only (hidden on desktop): back to the tree, labelled with where you came from. */
function backLink(label = "Notes"): HTMLElement {
  return h("a", { class: "back", href: "#/" }, icon("back"), h("span", { class: "back-label" }, label));
}

function setView(main: Child[], aside: Child[] = []) {
  $("main").replaceChildren(...main.filter((c): c is Node | string => !!c));
  const a = $("aside");
  a.replaceChildren(...aside.filter((c): c is Node | string => !!c));
  a.hidden = aside.length === 0;
  $("app").classList.toggle("with-aside", aside.length > 0);
}

/** Edit or view mode for notes. One setting for all notes, remembered across visits. */
const noteMode = {
  get editing(): boolean {
    return localStorage.getItem("noteMode") !== "view";
  },
  set editing(on: boolean) {
    localStorage.setItem("noteMode", on ? "edit" : "view");
  },
};

async function renderNote(id: number) {
  await leaveNote();
  let note: Note;
  try {
    note = await api.note(id);
  } catch (e) {
    const r = route();
    if (r.view !== "note" || r.id !== id) return;
    setView([h("div", { class: "bar" }, backLink()), h("div", { class: "doc" }, h("div", { class: "page" }, h("p", { class: "muted" }, e instanceof Error ? e.message : "Could not load note")))]);
    return;
  }
  const r = route();
  if (r.view !== "note" || r.id !== id || current?.note.id === id) return;
  if (note.kind === "quick") {
    location.hash = "#/inbox";
    return;
  }
  const crumbs = h("span", { class: "crumbs" });
  // A note just made by "New note" shows an empty title (it's saved as "Unknown" until named).
  let fresh = freshNoteId === note.id;
  freshNoteId = null;
  const draft = readDraft(id);
  const server = noteText(note);
  const base = draft?.sent && sameText(draft.sent, server) ? draft.sent : draft?.base ?? server;
  const shownTitle = () => (fresh ? "" : (c.note.title ?? ""));
  const title = h("input", { class: "title", value: fresh ? "" : (note.title ?? ""), placeholder: UNTITLED, "aria-label": "Title", spellcheck: "false" });
  const saveStatus = h("span", { class: "save-status" });
  const edited = h("span", {});
  const linkCount = h("span", {});
  const editorHost = h("div", { class: "editor-host" });
  const backlinks = h("section", { class: "backlinks" });
  const back = backLink();
  let titleComposing = false;
  const reload = () => {
    if (!c.conflict || c.saving || c.isComposing()) return;
    useNote(c, c.conflict);
    c.setStatus("");
    void reloadCurrent();
  };
  const reloadBtn = h("button", { type: "button", class: "link", onclick: reload }, "Reload");
  const overwriteBtn = h("button", { type: "button", class: "primary", onclick: () => flush(c, true) }, "Keep mine (overwrite)");
  const conflict = h("div", { class: "bar-panel", hidden: true }, h(
    "div", { class: "filing" },
    h("div", { role: "status" }, "This note changed elsewhere. Your edits are still here."),
    h("div", { class: "confirm-row" }, reloadBtn, overwriteBtn),
  ));

  const c: OpenNote = {
    note: { ...note, ...base },
    editor: createEditor(
      editorHost,
      draft?.local.body ?? server.body,
      () => {
        c.setStatus("Unsaved");
        rememberDraft(c);
        scheduleSave(c);
      },
      { onWikiLink: openWikiLink, wikiHref, linkSuggestions, placeholder: "Start writing… link other notes with [[Title]]", editable: noteMode.editing },
    ),
    draftTitle: draft?.local.title ?? null,
    sent: null,
    conflict: null,
    saving: null,
    refetching: null,
    timer: undefined,
    isComposing: () => titleComposing || c.editor.composing,
    setStatus: (t) => {
      reloadBtn.disabled = overwriteBtn.disabled = t === "Saving…";
      saveStatus.textContent = t;
      saveStatus.dataset.state = t === "Saved" || t === "Renamed" || t === "Moved" ? "ok" : t.startsWith("Save failed") ? "err" : t === "Unsaved" || t === "Saving…" ? "busy" : "info";
    },
    showConflict: (on) => { conflict.hidden = !on; },
    syncTitle() {
      if (c.note.title !== note.title) fresh = false;
      const value = c.draftTitle ?? shownTitle();
      if (!titleComposing && title.value !== value) title.value = value;
    },
    refresh() {
      const folder = folderPath(state.tree, c.note.folderId);
      crumbs.replaceChildren(folder ? `${folder.split("/").join(" / ")} / ` : "Top level / ", h("b", {}, c.note.title ?? ""));
      back.querySelector(".back-label")!.textContent = folder ? folder.split("/").pop()! : "Notes";
      edited.textContent = `edited ${timeAgo(c.note.updatedAt)}`;
      const n = c.note.backlinks.length;
      linkCount.textContent = `${n} backlink${n === 1 ? "" : "s"}`;
      backlinks.replaceChildren(
        h("div", { class: "ah" }, icon("link"), "Backlinks", h("span", {}, String(n))),
        n
          ? h(
              "div",
              {},
              ...c.note.backlinks.map((b) => {
                if (b.kind === "quick") return h("a", { class: "b quick", href: "#/inbox" }, h("b", {}, icon("bolt"), "Quick note"), h("span", {}, "In the Inbox"));
                const parts = (b.path ?? "").split("/");
                const name = parts.pop() ?? "";
                return h("a", { class: "b", href: `#/note/${b.id}` }, h("b", {}, b.title ?? name), h("span", {}, parts.length ? parts.join(" / ") : "Top level"));
              }),
            )
          : h("p", { class: "empty" }, "No notes link here yet. Link to this one with ", h("code", {}, `[[${c.note.title ?? ""}]]`), "."),
      );
    },
  };
  current = c;

  title.addEventListener("input", () => {
    c.draftTitle = title.value;
    c.setStatus("Unsaved");
    rememberDraft(c);
  });
  title.addEventListener("change", () => {
    if (!c.saving && !c.conflict && editorText(c).title === c.note.title) {
      c.draftTitle = null;
      c.syncTitle();
    }
    void flush(c);
  });
  title.addEventListener("keydown", (e) => e.key === "Enter" && !e.isComposing && title.blur());
  title.addEventListener("compositionstart", () => { titleComposing = true; });
  const afterComposition = () => window.setTimeout(() => {
    if (current === c) void reloadCurrent();
  }, 100);
  title.addEventListener("compositionend", () => {
    titleComposing = false;
    afterComposition();
  });
  editorHost.addEventListener("compositionend", afterComposition);

  // Note actions can open an inline panel under the bar. Clicking the same button again closes it.
  const panel = h("div", { class: "bar-panel" });
  let panelKind: "move" | "delete" | "paste" | null = null;
  const closeBarPanel = () => {
    panelKind = null;
    panel.replaceChildren();
    moveBtn.classList.remove("on");
    deleteBtn.classList.remove("on");
    pasteBtn.classList.remove("on");
  };
  const openBarPanel = (kind: NonNullable<typeof panelKind>, content: HTMLElement) => {
    closeBarPanel();
    panelKind = kind;
    panel.replaceChildren(content);
    ({ move: moveBtn, delete: deleteBtn, paste: pasteBtn })[kind].classList.add("on");
  };

  const move = () => {
    if (panelKind === "move") return closeBarPanel();
    let draft = folderPath(state.tree, c.note.folderId);
    openBarPanel(
      "move",
      folderPicker({
        label: "Move note into",
        draft,
        error: "",
        onDraft: (v) => (draft = v),
        onError: () => {},
        pick: async (folderId) => {
          if (folderId !== c.note.folderId) {
            await saveNoteDetails(c, { folderId });
            await loadTree();
            c.refresh();
            c.setStatus("Moved");
          }
          closeBarPanel();
        },
        cancel: closeBarPanel,
      }),
    );
    const input = panel.querySelector("input")!;
    input.focus();
    input.select();
  };

  const remove = () => {
    if (panelKind === "delete") return closeBarPanel();
    openBarPanel(
      "delete",
      confirmPanel(
        `Delete "${c.note.title}"? This can't be undone.`,
        "Delete note",
        () => deleteNote(c.note.id),
        closeBarPanel,
      ),
    );
    panel.querySelector<HTMLButtonElement>(".confirm-row .link")!.focus();
  };

  const showPastePanel = () => {
    const text = h("textarea", { rows: 3, placeholder: "Touch and hold here, then tap Paste", "aria-label": "Text to paste" });
    const insert = h("button", { class: "primary", disabled: true }, "Insert text");
    text.addEventListener("input", () => (insert.disabled = !text.value));
    openBarPanel(
      "paste",
      h(
        "form",
        {
          class: "filing note-paste-form",
          onsubmit: (e: Event) => {
            e.preventDefault();
            if (!text.value) return;
            closeBarPanel();
            c.editor.paste(text.value);
          },
        },
        text,
        h("div", { class: "confirm-row" }, insert, h("button", { type: "button", class: "link", onclick: closeBarPanel }, "Cancel")),
      ),
    );
    text.focus();
  };
  const pasteBtn = h(
    "button",
    {
      class: "link note-paste",
      type: "button",
      title: "Paste into note",
      "aria-label": "Paste into note",
      onmousedown: (e: MouseEvent) => e.preventDefault(),
      onclick: () => act(async () => {
        if (panelKind === "paste") return closeBarPanel();
        pasteBtn.disabled = true;
        try {
          const text = navigator.clipboard?.readText ? await navigator.clipboard.readText().catch(() => undefined) : undefined;
          if (current !== c || !noteMode.editing) return;
          if (text === undefined) return showPastePanel();
          if (!text) return notice("The clipboard has no text to paste.");
          closeBarPanel();
          c.editor.paste(text);
        } finally {
          pasteBtn.disabled = false;
        }
      }),
    },
    icon("clipboard"), h("span", {}, "Paste"),
  );
  // View mode: scroll and tap tasks or links without the cursor or keyboard appearing. The button names the mode it switches to.
  const modeBtn = h("button", { class: "link mode-btn" });
  const applyMode = () => {
    const editing = noteMode.editing;
    c.editor.setEditable(editing);
    title.readOnly = !editing;
    pasteBtn.hidden = !editing;
    if (!editing && panelKind === "paste") closeBarPanel();
    modeBtn.classList.toggle("on", !editing);
    modeBtn.title = editing ? "Switch to view mode (no accidental edits)" : "Switch to edit mode";
    modeBtn.setAttribute("aria-label", modeBtn.title);
    modeBtn.replaceChildren(icon(editing ? "eye" : "pen"), h("span", {}, editing ? "View" : "Edit"));
  };
  modeBtn.addEventListener("click", () => {
    noteMode.editing = !noteMode.editing;
    if (!noteMode.editing && document.activeElement === title) title.blur();
    applyMode();
  });
  applyMode();
  const moveBtn = h("button", { class: "link", onclick: move }, icon("move"), h("span", {}, "Move"));
  const deleteBtn = h("button", { class: "link danger", onclick: remove }, icon("trash"), h("span", {}, "Delete"));

  setView(
    [
      h(
        "div",
        { class: "bar" },
        back,
        crumbs,
        h("span", { class: "sp" }),
        saveStatus,
        pasteBtn,
        modeBtn,
        moveBtn,
        deleteBtn,
      ),
      conflict,
      panel,
      h(
        "div",
        { class: "doc" },
        h(
          "div",
          { class: "page" },
          title,
          h("div", { class: "meta" }, h("span", { class: "ty" }, icon("note"), h("b", {}, "Note")), h("i", {}, "·"), edited, h("i", {}, "·"), linkCount),
          editorHost,
        ),
      ),
    ],
    [backlinks],
  );
  c.refresh();
  if (draft) {
    c.syncTitle();
    reconcileNote(c, note, base);
    if (!c.conflict && !sameText(editorText(c), server)) scheduleSave(c);
  }
  if (fresh && noteMode.editing) {
    title.focus();
    revealAboveKeyboard(title);
  }
  // Focusing shows the cursor line as raw markdown, so only do it when there is nothing to render yet.
  else if (!c.editor.get().trim() && noteMode.editing) c.editor.focus();
  document.getElementById("focus-proxy")?.remove();
}

function suggestionText(s: NonNullable<QuickNote["suggestion"]>): string {
  if (s.action === "append_to_note") return s.notePath ? `Append to ${s.notePath}` : "Append to an existing note";
  if (s.action === "new_note") return `Create ${s.title} in ${s.folderPath || "the top level"}`;
  return "Turn into a reminder";
}

function startFiling(q: QuickNote, mode: "append" | "new") {
  if (state.filing?.id === q.id && state.filing.mode === mode) {
    state.filing = null;
    renderInboxList();
    return;
  }
  state.confirmDeleteQuick = null;
  state.filing = { id: q.id, mode };
  const s = q.suggestion;
  state.filingDraft =
    mode === "append"
      ? s?.action === "append_to_note"
        ? (s.notePath ?? "")
        : ""
      : s?.action === "new_note" && s.title
        ? s.folderPath
          ? `${s.folderPath}/${s.title}`
          : s.title
        : "";
  state.filingFocus = true;
  renderInboxList();
}

/** Inline "Append to…" / "New note…" field for one quick note, with the tree's paths as suggestions. */
function filingForm(q: QuickNote, mode: "append" | "new", done: (fn: () => Promise<unknown>) => Promise<void>): HTMLElement {
  const listId = `filing-options-${q.id}`;
  const inputId = `filing-input-${q.id}`;
  const busy = state.inboxBusy.has(q.id);
  const options =
    mode === "append"
      ? state.tree.notes.map((n) => notePath(state.tree, n)).sort()
      : state.tree.folders.map((f) => `${folderPath(state.tree, f.id)}/`).sort();
  const cancel = () => {
    state.filing = null;
    renderInboxList();
  };
  const submit = () =>
    act(async () => {
      const value = input.value.trim();
      if (!value) return;
      if (mode === "append") {
        const n = resolveLink(state.tree, value, null);
        if (!n) throw new Error(`No note "${value}"`);
        await done(() => api.accept(q.id, { action: "append_to_note", noteId: n.id }));
      } else {
        const { folderPath: fp, title } = splitNotePath(value);
        const folderId = findFolderByPath(state.tree, fp);
        if (folderId === undefined) throw new Error(`No folder "${fp}"`);
        if (!title) throw new Error("Type a title after the folder, e.g. Folder/Title");
        await done(() => api.accept(q.id, { action: "new_note", folderId, title }));
      }
    });
  const input = h("input", {
    class: "inline-name",
    id: inputId,
    disabled: busy,
    value: state.filingDraft,
    list: listId,
    placeholder: mode === "append" ? "Note title or Folder/Title" : "Folder/Title (or just a title for the top level)",
    spellcheck: "false",
    autocomplete: "off",
    oninput: () => (state.filingDraft = input.value),
    onkeydown: (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    },
  });
  return h(
    "div",
    { class: "filing" },
    h("label", { class: "filing-label", for: inputId }, mode === "append" ? "Append to note" : "New note path"),
    h("div", { class: "filing-row" }, input, h("button", { class: "primary", disabled: busy, onclick: submit }, "File"), h("button", { class: "link", disabled: busy, onclick: cancel }, "Cancel")),
    h("datalist", { id: listId }, ...options.map((o) => h("option", { value: o }))),
  );
}

function renderInboxList() {
  const list = document.getElementById("inbox-list");
  if (!list) return;
  const count = document.getElementById("inbox-count");
  if (count) count.textContent = `${state.inbox.length} quick note${state.inbox.length === 1 ? "" : "s"} waiting to be filed`;
  if (state.filing && !state.inbox.some((q) => q.id === state.filing!.id)) state.filing = null;
  if (state.confirmDeleteQuick !== null && !state.inbox.some((q) => q.id === state.confirmDeleteQuick)) state.confirmDeleteQuick = null;
  if (!state.inbox.length) {
    list.replaceChildren(h("li", { class: "empty" }, "Inbox is empty."));
    return;
  }
  // The list is redrawn while suggestions load; keep an open filing field's focus and caret.
  const prev = list.querySelector<HTMLInputElement>("input.inline-name");
  const hadFocus = !!prev && document.activeElement === prev;
  const caret = prev ? ([prev.selectionStart, prev.selectionEnd] as const) : null;
  list.replaceChildren(
    ...state.inbox.map((q) => {
      const suggestion = q.status === "inbox" && q.suggestion?.action !== "none" ? q.suggestion : null;
      const pending = !q.suggestion && q.status === "inbox" && state.status.triage;
      const status = suggestion ? "Suggestion ready" : pending ? "In process" : q.status === "dismissed" ? "Suggestion dismissed" : "Unclassified";
      const filing = state.filing?.id === q.id ? state.filing.mode : null;
      const confirmingDelete = state.confirmDeleteQuick === q.id;
      const busy = state.inboxBusy.has(q.id);
      const done = async (fn: () => Promise<unknown>) => {
        if (state.inboxBusy.has(q.id)) return;
        state.inboxBusy.add(q.id);
        renderInboxList();
        try {
          await fn();
          await Promise.all([loadInbox(), loadTree(), loadReminders()]);
        } finally {
          state.inboxBusy.delete(q.id);
          renderInboxList();
        }
      };
      const action = (label: string, glyph: string, onclick: () => unknown, attrs: Record<string, unknown> = {}) =>
        h("button", { class: "q-action", type: "button", disabled: busy, onclick, ...attrs }, icon(glyph), label);
      const reminder = () => api.accept(q.id, { action: "make_reminder", tz: localTimeZone() });
      const dismiss = () => act(() => done(() => api.dismiss(q.id)));
      const saveRandomInfo = () => act(() => done(async () => {
        const note = await fileInRandomInfo(q);
        if (note) {
          notice(`Saved to ${RANDOM_INFO_FOLDER}`, {
            actions: [["Open note", () => (location.hash = `#/note/${note.id}`)]],
            timeout: 6000,
          });
        }
      }));
      return h(
        "li",
        { class: "q", "aria-busy": busy ? "true" : undefined },
        h(
          "header",
          { class: "q-head" },
          h("span", { class: `q-status${pending ? " pending" : suggestion ? " ready" : ""}` }, icon(suggestion ? "spark" : pending ? "bolt" : "inbox"), status),
          h("time", { datetime: new Date(q.createdAt).toISOString() }, stamp(q.createdAt)),
        ),
        h("article", { class: "markdown", html: renderMarkdown(q.body) }),
        suggestion && h(
          "div",
          { class: "q-suggestion" },
          h("div", {}, h("strong", {}, suggestionText(suggestion)), suggestion.reason && h("p", {}, suggestion.reason)),
          h(
            "div",
            { class: "q-actions" },
            action("Accept", "check", () => act(() => done(suggestion.action === "make_reminder" ? reminder : () => api.accept(q.id))), { class: "q-action primary" }),
            action("Dismiss suggestion", "x", dismiss),
          ),
        ),
        h(
          "div",
          { class: "q-actions q-foot" },
          action(`Save to ${RANDOM_INFO_FOLDER}`, "folder", saveRandomInfo, { class: "q-action q-save" }),
          action("Append to…", "link", () => startFiling(q, "append"), { "aria-expanded": String(filing === "append") }),
          action("New note…", "note", () => startFiling(q, "new"), { "aria-expanded": String(filing === "new") }),
          suggestion?.action !== "make_reminder" && action("Reminder", "bell", () => act(() => done(reminder))),
          pending && action("Skip suggestion", "x", dismiss),
          action("Delete", "trash", () => {
            state.filing = null;
            state.confirmDeleteQuick = confirmingDelete ? null : q.id;
            renderInboxList();
          }, { class: "q-action q-delete", "aria-expanded": String(confirmingDelete) }),
        ),
        filing && filingForm(q, filing, done),
        confirmingDelete && !busy &&
          confirmPanel(
            "Delete this quick note?",
            "Delete",
            () => done(() => api.deleteNote(q.id)),
            () => {
              state.confirmDeleteQuick = null;
              renderInboxList();
            },
          ),
      );
    }),
  );
  const input = list.querySelector<HTMLInputElement>("input.inline-name");
  if (input && (hadFocus || state.filingFocus)) {
    input.focus();
    if (hadFocus && caret) input.setSelectionRange(caret[0], caret[1]);
    else input.setSelectionRange(input.value.length, input.value.length);
    state.filingFocus = false;
  }
}

async function renderInbox() {
  await leaveNote();
  const text = h("textarea", { id: "capture", placeholder: "Jot something…", rows: 3 });
  const button = h("button", { class: "primary", onclick: () => capture(), disabled: true }, "Capture");
  // Grow with the text (CSS field-sizing where supported) and only offer Capture once there is something to capture.
  const sync = () => {
    if (!CSS.supports("field-sizing", "content")) {
      text.style.height = "auto";
      text.style.height = `${text.scrollHeight}px`;
    }
    button.disabled = !text.value.trim();
  };
  const capture = () =>
    act(async () => {
      if (!text.value.trim()) return;
      await api.capture(text.value);
      text.value = "";
      sync();
      await loadInbox();
    });
  text.addEventListener("input", sync);
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) capture();
  });
  setView([
    h("div", { class: "bar" }, backLink(), h("span", { class: "crumbs" }, h("b", {}, "Inbox"))),
    h(
      "div",
      { class: "doc" },
      h(
        "div",
        { class: "page" },
        h("h1", {}, "Inbox"),
        h("div", { class: "meta", id: "inbox-count" }),
        h(
          "div",
          // Clicking anywhere on the card (padding, icon) puts the cursor in the field.
          { class: "jot", onclick: (e: Event) => e.target !== text && !(e.target as Element).closest("button") && text.focus() },
          icon("bolt"),
          text,
          h("div", { class: "jot-foot" }, h("span", {}, h("kbd", {}, "Ctrl"), h("kbd", {}, "⏎"), " to capture"), button),
        ),
        h("ul", { id: "inbox-list", class: "inbox" }),
      ),
    ),
  ]);
  renderInboxList();
  text.focus();
  document.getElementById("focus-proxy")?.remove();
  await loadInbox();
}

async function renderRemindersView(id: number | null) {
  await leaveNote();
  const page = h("div", { class: "page rem-page" });
  setView([h("div", { class: "bar" }, backLink(), h("span", { class: "crumbs" }, h("b", {}, "Reminders"))), h("div", { class: "doc" }, page)]);
  await renderReminders(page, id);
}

async function renderTasksView() {
  await leaveNote();
  const page = h("div", { class: "page board-page" });
  setView([h("div", { class: "bar" }, backLink(), h("span", { class: "crumbs" }, h("b", {}, "Tasks"))), h("div", { class: "doc board-doc" }, page)]);
  await renderTasks(page);
}

async function renderHome() {
  await leaveNote();
  setView([
    h(
      "div",
      { class: "doc home" },
      h(
        "div",
        { class: "page" },
        h("h1", {}, "Recall"),
        h("p", { class: "lede" }, "Pick a note on the left, create one, or capture a quick note in the ", h("a", { href: "#/inbox" }, "Inbox"), "."),
        h(
          "div",
          { class: "home-actions" },
          h("button", { class: "card", onclick: () => openSearch() }, icon("search"), h("b", {}, state.status.ask ? "Search or ask" : "Search"), h("span", {}, "Press / anywhere")),
          h("button", { class: "card", onclick: () => newNote(null) }, icon("plus"), h("b", {}, "New note"), h("span", {}, "At the top level")),
          h(
            "a",
            { class: "card rem-card", href: "#/reminders", onclick: newReminder },
            icon("bell"),
            h("b", {}, "Reminder"),
            h("span", {}, dueCount() ? `${dueCount()} due now` : openReminderCount() ? `${openReminderCount()} coming up` : "Nothing coming up"),
          ),
          h("a", { class: "card", href: "#/inbox", onclick: quickNote }, icon("bolt"), h("b", {}, "Quick note"), h("span", {}, state.inbox.length ? `${state.inbox.length} in the Inbox` : "Inbox is empty")),
        ),
      ),
    ),
  ]);
}

/** The page `render` last drew; opening or closing search changes the hash but not the page. */
let renderedPage: string | null = null;

async function render() {
  dlog("render", true);
  renderedPage = splitHash().page;
  const r = route();
  // The home page's cards sit in #main, hidden on phones behind the tree. Clear them when leaving home,
  // or they show for a moment while the next page (say, a note) is still loading.
  if (document.body.dataset.view === "home" && r.view !== "home") {
    $("main").replaceChildren();
    $("aside").replaceChildren();
  }
  document.body.dataset.view = r.view;
  state.rowMenu = null;
  state.panel = null;
  state.confirmDeleteQuick = null;
  renderSidebar();
  if (r.view === "note") await renderNote(r.id);
  else if (r.view === "inbox") await renderInbox();
  else if (r.view === "tasks") await renderTasksView();
  else if (r.view === "reminders") await renderRemindersView(r.id);
  else await renderHome();
}

/* ───────── search & ask ───────── */

let resultsEl: HTMLElement | null = null;

function searchInput(): HTMLInputElement {
  return $("search") as HTMLInputElement;
}

function showSearchPanel() {
  dlog("showSearchPanel", true);
  $("search-panel").hidden = false;
  $("search-scrim").hidden = false;
  document.body.classList.add("searching");
}

function hideSearchPanel() {
  dlog("hideSearchPanel", true);
  $("search-panel").hidden = true;
  $("search-scrim").hidden = true;
  document.body.classList.remove("searching");
}

function openSearch() {
  const { page, search } = splitHash();
  if (search === null) {
    history.pushState(null, "", searchUrl(page, searchInput().value));
    stepBackToClose = true;
  }
  showSearchPanel();
  const input = searchInput();
  input.focus();
  input.select();
  if (!input.value.trim()) renderSearchEmpty();
}

function abortSearch() {
  askController?.abort();
  askController = null;
  searchController?.abort();
}

/*
 * Whether the entry under the current search entry is known to be the page it was opened over.
 * True when this page pushed it or Back/Forward reached it within this page; false when the page
 * loaded straight onto it, where Back might leave the app, so closing just rewrites the URL instead.
 */
let stepBackToClose = true;

function closeSearch() {
  if ($("search-panel").hidden) return;
  abortSearch();
  hideSearchPanel();
  const { page, search } = splitHash();
  if (search === null) return;
  if (stepBackToClose) history.back();
  else history.replaceState(history.state, "", page);
}

/** Keep the search entry's URL on the current query, so coming back (or a reload) finds it. */
function rememberQuery(q: string) {
  const { page, search } = splitHash();
  if (search !== null && search !== q) history.replaceState(history.state, "", searchUrl(page, q));
}

/** After the hash changed (Back, Forward, a followed link, a reload): show or hide the panel to match. */
function syncSearch() {
  const { search } = splitHash();
  if (search === null) {
    if (!$("search-panel").hidden) {
      abortSearch();
      hideSearchPanel();
    }
    return;
  }
  showSearchPanel();
  // Normally the panel still holds this query's results; after a reload it starts empty, so search again.
  const input = searchInput();
  if (input.value !== search) {
    input.value = search;
    runSearch(search);
  }
}

/** A result was followed: hide the panel but keep its history entry and results so Back returns to them. */
function leaveSearch(e: MouseEvent) {
  const href = (e.currentTarget as HTMLAnchorElement).getAttribute("href");
  if (href === splitHash().page) {
    // Already on that page: no navigation will happen, so this is just a close.
    e.preventDefault();
    closeSearch();
    return;
  }
  rememberQuery(searchInput().value); // typing is debounced; don't come back to a stale query
  hideSearchPanel();
}

function renderSearchEmpty() {
  resultsEl = null;
  $("search-body").replaceChildren(
    h("div", { class: "spot-empty" }, icon("search"), h("p", {}, state.status.ask ? "Type to search titles and text. Press Enter to ask your notes." : "Type to search titles and text.")),
  );
}

function group(label: string, cls = ""): HTMLElement {
  return h("div", { class: `gh ${cls}`.trim() }, label);
}

function hitLink(hit: KeywordHit): HTMLElement {
  const quick = hit.kind === "quick";
  const href = quick ? "#/inbox" : `#/note/${hit.noteId}`;
  return h(
    "a",
    { class: `hit${quick ? " qk" : ""}`, href, onclick: leaveSearch },
    icon(quick ? "bolt" : "note"),
    h(
      "div",
      {},
      h("div", { class: "ti" }, quick ? "Quick note" : hit.path, hit.heading && h("span", { class: "hd" }, ` › ${hit.heading}`)),
      h("div", { class: "su snippet", html: hit.snippetHtml }),
    ),
  );
}

async function runSearch(q: string) {
  askController?.abort();
  searchController?.abort();
  rememberQuery(q);
  if (!q.trim()) {
    renderSearchEmpty();
    return;
  }
  const controller = (searchController = new AbortController());
  const titles = fuzzyFilter(q, state.tree.notes, (n) => notePath(state.tree, n), 8);
  const textList = h("div", {}, h("div", { class: "hit-note" }, "Searching…"));
  const list = (resultsEl = h(
    "div",
    { class: "sl" },
    group("Titles"),
    titles.length
      ? h(
          "div",
          {},
          ...titles.map((n) => {
            const folder = folderPath(state.tree, n.folderId);
            return h(
              "a",
              { class: "hit", href: `#/note/${n.id}`, onclick: leaveSearch },
              icon("note"),
              h("div", {}, h("div", { class: "ti" }, n.title), h("div", { class: "su" }, folder ? folder.split("/").join(" › ") : "Top level")),
            );
          }),
        )
      : h("div", { class: "hit-note" }, "No matching titles."),
    textList,
  ));
  $("search-body").replaceChildren(list);
  try {
    const { hits } = await api.search(q, controller.signal);
    const notes = hits.filter((x) => x.kind !== "quick");
    const quick = hits.filter((x) => x.kind === "quick");
    textList.replaceChildren(
      group("In notes"),
      ...(notes.length ? notes.map(hitLink) : [h("div", { class: "hit-note" }, "No matches.")]),
      ...(quick.length ? [group("Quick notes", "qh"), ...quick.map(hitLink)] : []),
    );
  } catch (e) {
    if (!controller.signal.aborted) textList.replaceChildren(group("In notes"), h("div", { class: "hit-note error" }, (e as Error).message));
  }
}

async function ask(question: string) {
  if (!question.trim()) return;
  searchController?.abort();
  askController?.abort();
  rememberQuery(question);
  const controller = (askController = new AbortController());
  const answer = h("article", { class: "markdown answer" }, h("p", { class: "muted thinking" }, "Thinking…"));
  const sourcesEl = h("div", { class: "srcl" });
  const sourcesHead = h("div", { class: "lbl sub" }, "Sources");
  sourcesHead.hidden = true;
  sourcesEl.hidden = true;
  const pane = h(
    "div",
    { class: "sr" },
    h("div", { class: "lbl" }, icon("spark"), "Answer · from your notes"),
    h("h3", {}, question),
    answer,
    sourcesHead,
    sourcesEl,
  );
  $("search-body").replaceChildren(...[resultsEl, pane].filter((x): x is HTMLElement => !!x));
  let text = "";
  let sources: { index: number; noteId: number; kind: string; path: string; heading: string }[] = [];
  const cited = new Map<number, string[]>();
  const renderSources = () => {
    const shown = sources.filter((s) => cited.has(s.index));
    const list = shown.length ? shown : sources;
    sourcesEl.hidden = sourcesHead.hidden = list.length === 0;
    sourcesEl.replaceChildren(
      ...list.map((s) =>
        h(
          "a",
          { class: "src", href: s.kind === "quick" ? "#/inbox" : `#/note/${s.noteId}`, onclick: leaveSearch },
          h("div", { class: "src-head" }, h("em", {}, String(s.index)), h("span", { class: "src-name" }, s.path), s.heading && h("i", {}, s.heading)),
          ...(cited.get(s.index) ?? []).slice(0, 3).map((t) => h("blockquote", {}, t)),
        ),
      ),
    );
  };
  try {
    for await (const ev of api.ask(question, controller.signal)) {
      if (ev.type === "sources") {
        sources = ev.sources;
        renderSources();
      } else if (ev.type === "text") {
        text += ev.text;
        answer.innerHTML = renderMarkdown(text);
      } else if (ev.type === "citation") {
        const list = cited.get(ev.index) ?? [];
        if (!list.includes(ev.citedText)) list.push(ev.citedText);
        cited.set(ev.index, list);
        renderSources();
      } else if (ev.type === "error") {
        answer.append(h("p", { class: "error" }, ev.message));
      }
    }
  } catch (e) {
    if (!controller.signal.aborted) answer.replaceChildren(h("p", { class: "error" }, (e as Error).message));
  }
}

function setupSearch() {
  const input = searchInput();
  let timer: number | undefined;
  input.addEventListener("input", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => runSearch(input.value), 150);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      window.clearTimeout(timer);
      if (state.status.ask) ask(input.value);
      else runSearch(input.value);
    } else if (e.key === "Escape") {
      closeSearch();
      input.blur();
    }
  });
  $("ask-button").addEventListener("click", () => ask(input.value));
  $("search-scrim").addEventListener("click", closeSearch);
  $("search-close").addEventListener("click", closeSearch);
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) && !(e.target as HTMLElement).closest?.(".cm-editor")) {
      e.preventDefault();
      openSearch();
    } else if (e.key === "Escape" && !$("search-panel").hidden) {
      closeSearch();
    }
  });
}

function setupWikiLinks() {
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    // Cmd/Ctrl-click on a real external link: leave it to the browser, which opens it in a background tab.
    const modified = (e.metaKey || e.ctrlKey) && isDesktop();
    const wiki = (e.target as Element).closest?.('a[href^="#wiki/"]');
    if (wiki) {
      e.preventDefault();
      openWikiLink(decodeURIComponent(wiki.getAttribute("href")!.slice("#wiki/".length)));
      return;
    }
    // External links in rendered markdown (inbox, Ask answers) open outside the app instead of replacing it.
    const ext = (e.target as Element).closest?.("a[href]");
    const href = ext?.getAttribute("href") ?? "";
    if (/^(https?:|mailto:)/i.test(href)) {
      if (modified || (ext as Element).classList.contains("cm-md-linkpad")) return;
      e.preventDefault();
      openExternal(href);
    }
  });
}

/** Notes to suggest inside [[…]] in the open note: fuzzy-matched on folder path + title, nearby notes first when empty. */
function linkSuggestions(query: string): LinkSuggestion[] {
  return noteSuggestions(query, current?.note.folderId ?? null, current?.note.id);
}

/** Notes matching `query`, with the link text that reaches each from `fromFolder`. */
function noteSuggestions(query: string, fromFolder: number | null, excludeId?: number): LinkSuggestion[] {
  const candidates = state.tree.notes.filter((n) => n.id !== excludeId);
  const q = query.trim();
  const picked = q
    ? fuzzyFilter(q, candidates, (n) => notePath(state.tree, n), 30)
    : [...candidates].sort((a, b) => Number(b.folderId === fromFolder) - Number(a.folderId === fromFolder) || a.title.localeCompare(b.title)).slice(0, 30);
  return picked.map((n) => ({
    title: n.title,
    detail: folderPath(state.tree, n.folderId).split("/").join(" › ") || "Top level",
    insert: linkTextFor(state.tree, n, fromFolder),
  }));
}

function wikiHref(target: string): string | null {
  const found = resolveLink(state.tree, target, current?.note.folderId ?? null);
  return found ? new URL(`#/note/${found.id}`, location.href).href : null;
}

function openWikiLink(target: string) {
  const fromFolder = current?.note.folderId ?? null;
  const found = resolveLink(state.tree, target, fromFolder);
  if (found) {
    location.hash = `#/note/${found.id}`;
    return;
  }
  const { folderPath: fp, title } = splitNotePath(target);
  const folderId = target.trim().startsWith("/") ? null : fp ? findFolderByPath(state.tree, fp) : fromFolder;
  if (folderId === undefined) {
    notice(`"${target}" does not exist, and there is no folder "${fp}" to create it in.`, { tone: "err" });
    return;
  }
  notice(`"${target}" does not exist yet.`, { actions: [["Create it", () => act(() => createNamedNote(folderId, title)), "primary"]] });
}

async function refreshAll() {
  await Promise.allSettled([loadTree().then(() => current?.refresh()), reloadCurrent(), loadInbox(), loadTasks(), loadReminders()]);
}

function setupRefetch() {
  window.addEventListener("focus", refreshAll);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refreshAll());
  window.addEventListener("recall:foreground", refreshAll);
  window.setInterval(() => {
    if (state.status.triage && state.inbox.some((q) => q.status === "inbox" && !q.suggestion)) loadInbox().catch(() => {});
  }, 3000);
  window.addEventListener("pagehide", () => void flush(current, false, true));
}

/**
 * Desktop: Option+[ / Option+] step back and forward through the notes you've visited (the browser's own history,
 * same as its Back/Forward buttons). Matched on the physical key, since Option+[ types “ on a Mac.
 * Captured before the editor sees it, so it never inserts a character.
 */
function setupHistoryKeys() {
  document.addEventListener(
    "keydown",
    (e) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.isComposing || !isDesktop()) return;
      if (e.code !== "BracketLeft" && e.code !== "BracketRight") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.code === "BracketLeft") history.back();
      else history.forward();
    },
    true,
  );
}

async function main() {
  if (renderDebug()) return;
  setupSearch();
  setupWikiLinks();
  setupIndenting();
  setupHistoryKeys();
  setupRefetch();
  startReminderPolling();
  $("zap").addEventListener("click", quickNote);
  // iOS Safari only applies :active (the pressed-row highlight) when a touch listener is registered.
  document.addEventListener("touchstart", () => {}, { passive: true });
  window.addEventListener("hashchange", () => {
    stepBackToClose = true;
    syncSearch();
    if (splitHash().page !== renderedPage) render();
  });
  // Loaded straight onto a search entry (a reload, or a browser restoring the page on Back/Forward, as
  // Chrome on iPhone sometimes does): show it but leave history alone. Rewriting entries while the
  // browser is still finishing a history navigation is unreliable, and what lies underneath is unknown.
  if (splitHash().search !== null) stepBackToClose = false;
  state.status = await api.status().catch(() => state.status);
  const askButton = $("ask-button") as HTMLButtonElement;
  askButton.disabled = !state.status.ask;
  askButton.title = state.status.ask ? "Ask your notes" : "Ask is off (no model configured)";
  $("search-hint").replaceChildren(
    ...(state.status.ask ? [h("kbd", {}, "⏎"), "Ask your notes"] : ["Ask is off (no model configured)"]),
  );
  configureTasks({
    onChange: renderSidebar,
    // Task links resolve from the top level, like a note with no folder.
    linkSuggestions: (q) => noteSuggestions(q, null),
    linkExists: (target) => !!resolveLink(state.tree, target, null),
  });
  configureReminders({ onChange: renderSidebar, status: () => state.status, isOpen: () => route().view === "reminders" });
  await Promise.all([loadTree(), loadInbox(), loadTasks().catch(() => {}), loadReminders().catch(() => {})]);
  await render();
  syncSearch();
}

main();
