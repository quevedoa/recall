import { api, ApiError, type KeywordHit, type Note, type QuickNote, type Status } from "./api";
import { createEditor, openExternal, type Editor, type LinkSuggestion } from "./editor";
import { renderMarkdown } from "../shared/markdown";
import { fuzzyFilter } from "../shared/fuzzy";
import { findFolderByPath, folderChain, folderPath, linkTextFor, notePath, resolveLink, splitNotePath, type Tree, type TreeFolder } from "../shared/paths";

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "html") el.innerHTML = String(v);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const SVG = "http://www.w3.org/2000/svg";

/** An icon from the sprite in index.html. */
function icon(name: string, cls = ""): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", `ic ${cls}`.trim());
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", `#g-${name}`);
  svg.append(use);
  return svg;
}

const $ = (id: string) => document.getElementById(id)!;

interface OpenNote {
  note: Note;
  editor: Editor;
  dirty: boolean;
  saving: Promise<void> | null;
  timer: number | undefined;
  setStatus(text: string): void;
  refresh(): void;
}

type Editing =
  | { kind: "rename-folder"; id: number }
  | { kind: "rename-note"; id: number }
  | { kind: "new-folder"; parentId: number | null }
  | { kind: "new-note"; parentId: number | null };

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
  status: { ask: false, triage: false, embeddingModel: "" } as Status,
  collapsed: new Set<number>(loadCollapsed()),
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
  drag: null as DragItem | null,
  /** The tree changed during a drag; redraw once it ends. */
  sidebarStale: false,
};

let rerendering = false;
let dropMark: { el: Element; cls: string } | null = null;

let current: OpenNote | null = null;
let askController: AbortController | null = null;
let searchController: AbortController | null = null;

function loadCollapsed(): number[] {
  try {
    return JSON.parse(localStorage.getItem("collapsed") ?? "[]");
  } catch {
    return [];
  }
}

function saveCollapsed() {
  try {
    localStorage.setItem("collapsed", JSON.stringify([...state.collapsed]));
  } catch {}
}

async function act(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    alert(e instanceof Error ? e.message : String(e));
  }
}

function route(): { view: "home" } | { view: "inbox" } | { view: "note"; id: number } {
  const m = location.hash.match(/^#\/note\/(\d+)/);
  if (m) return { view: "note", id: Number(m[1]) };
  if (location.hash.startsWith("#/inbox")) return { view: "inbox" };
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
}

async function loadInbox() {
  state.inbox = (await api.inbox()).items;
  renderSidebar();
  if (route().view === "inbox") renderInboxList();
}

function folderOptionsHint(): string {
  return state.tree.folders.map((f) => folderPath(state.tree, f.id)).sort().join("\n");
}

function askFolder(message: string, initial: string): number | null | undefined {
  const input = prompt(`${message}\n(empty = top level)\n\n${folderOptionsHint()}`, initial);
  if (input === null) return undefined;
  const id = findFolderByPath(state.tree, input);
  if (id === undefined) alert(`No folder "${input}"`);
  return id;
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
  const prevInput = sidebar.querySelector<HTMLInputElement>("input.rename");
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
      h("button", { class: "link", onclick: () => startEditing({ kind: "new-note", parentId: null }) }, icon("plus"), "New note"),
      h("button", { class: "link", onclick: () => startEditing({ kind: "new-folder", parentId: null }) }, icon("folder-plus"), "New folder"),
      h("button", { class: "link quick", onclick: quickNote }, icon("bolt"), "Quick note"),
    ),
  );
  rerendering = false;
  tree.scrollTop = scroll;
  const input = sidebar.querySelector<HTMLInputElement>("input.rename");
  if (input && (hadFocus || state.editFocus)) {
    input.focus();
    if (hadFocus && selection) input.setSelectionRange(selection[0], selection[1]);
    else input.select();
    if (state.editFocus) input.scrollIntoView({ block: "nearest" });
    state.editFocus = false;
  }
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
  state.editing = editing;
  state.draft = draft;
  state.editFocus = true;
  if ((editing.kind === "new-folder" || editing.kind === "new-note") && editing.parentId !== null && state.collapsed.delete(editing.parentId)) saveCollapsed();
  renderSidebar();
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
    await flush(c);
    c.note = await api.saveNote(id, { version: c.note.version, title });
    c.setStatus("Renamed");
    c.refresh();
  } else {
    const n = await api.note(id);
    await api.saveNote(id, { version: n.version, title });
  }
  await afterStructureChange();
}

/** A not-yet-created folder or note, shown as a row with a name field. */
function draftRow(kind: "folder" | "note", parentId: number | null): HTMLElement {
  return h(
    "div",
    { class: `row ${kind} renaming draft` },
    kind === "folder" ? icon("chev", "tw none") : icon("note", "t"),
    nameInput(kind === "folder" ? "Folder name" : "Note title", "", (name) => (kind === "folder" ? newFolder(parentId, name) : newNote(parentId, name))),
  );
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
  if (a.into !== null && state.collapsed.delete(a.into)) saveCollapsed();
  if (item.type === "note") await moveNoteTo(item.id, a.into);
  else await placeFolder(item.id, a.into, a.place);
}

async function moveNoteTo(id: number, folderId: number | null) {
  const c = current;
  try {
    if (c && c.note.id === id) {
      await flush(c);
      c.note = await api.saveNote(id, { version: c.note.version, folderId });
      c.refresh();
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
    const open = !state.collapsed.has(f.id);
    const count = state.tree.folders.filter((x) => x.parentId === f.id).length + state.tree.notes.filter((x) => x.folderId === f.id).length;
    const hasDraft = editingMatches("new-folder", f.id) || editingMatches("new-note", f.id);
    const renaming = editingMatches("rename-folder", f.id);
    const toggle = () => {
      if (open) state.collapsed.add(f.id);
      else state.collapsed.delete(f.id);
      saveCollapsed();
      renderSidebar();
    };
    const row = h(
      "div",
      {
        class: `row folder${renaming ? " renaming" : ""}`,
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
          iconButton("plus", "New note here", () => startEditing({ kind: "new-note", parentId: f.id })),
          iconButton("folder-plus", "New subfolder", () => startEditing({ kind: "new-folder", parentId: f.id })),
          iconButton("pen", "Rename folder", () => startEditing({ kind: "rename-folder", id: f.id }, f.name)),
          iconButton("move", "Move folder", () => moveFolder(f)),
          iconButton("trash", "Delete folder", () => deleteFolder(f)),
        ),
      !renaming && moreButton(`f${f.id}`),
    );
    if (!renaming) dragSource(row, { type: "folder", id: f.id });
    const strip =
      state.rowMenu === `f${f.id}` &&
      !renaming &&
      rowStrip(
        ["plus", "Note", () => startEditing({ kind: "new-note", parentId: f.id })],
        ["folder-plus", "Subfolder", () => startEditing({ kind: "new-folder", parentId: f.id })],
        ["pen", "Rename", () => startEditing({ kind: "rename-folder", id: f.id }, f.name)],
        ["move", "Move", () => moveFolder(f)],
        ["trash", "Delete", () => deleteFolder(f), "danger"],
      );
    box.append(h("div", { class: `node${open ? " open" : ""}` }, row, strip, open && (count > 0 || hasDraft) && renderFolder(f.id)));
  }
  if (editingMatches("new-folder", parentId)) box.append(draftRow("folder", parentId));
  if (editingMatches("new-note", parentId)) box.append(draftRow("note", parentId));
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
      h("span", { class: "actions" }, iconButton("pen", "Rename note", () => startEditing({ kind: "rename-note", id: n.id }, n.title))),
      moreButton(`n${n.id}`),
    );
    dragSource(row, { type: "note", id: n.id });
    box.append(row);
    if (state.rowMenu === `n${n.id}`) {
      box.append(
        rowStrip(
          ["pen", "Rename", () => startEditing({ kind: "rename-note", id: n.id }, n.title)],
          ["move", "Move", () => moveNoteByPath(n.id, n.folderId)],
        ),
      );
    }
  }
  return box;
}

function quickNote() {
  if (route().view === "inbox") ($("capture") as HTMLTextAreaElement).focus();
  else location.hash = "#/inbox";
}

async function newNote(folderId: number | null, title: string) {
  const note = await api.createNote(title, folderId);
  await loadTree();
  location.hash = `#/note/${note.id}`;
}

async function newFolder(parentId: number | null, name: string) {
  await api.createFolder(name, parentId);
  if (parentId !== null) state.collapsed.delete(parentId);
  await loadTree();
}

async function moveNoteByPath(id: number, folderId: number | null) {
  const target = askFolder("Move note into folder", folderPath(state.tree, folderId));
  if (target === undefined || target === folderId) return;
  await moveNoteTo(id, target);
}

async function moveFolder(f: TreeFolder) {
  const parentId = askFolder(`Move "${f.name}" into folder`, folderPath(state.tree, f.parentId));
  if (parentId === undefined) return;
  await api.updateFolder(f.id, { parentId });
  await afterStructureChange();
}

async function deleteFolder(f: TreeFolder) {
  if (!confirm(`Delete folder "${f.name}"?`)) return;
  try {
    await api.deleteFolder(f.id);
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "folder_not_empty")) throw e;
    const { folders, notes } = e.details as { folders: number; notes: number };
    if (!confirm(`"${f.name}" contains ${folders} folder(s) and ${notes} note(s). Delete everything inside it?`)) return;
    await api.deleteFolder(f.id, true);
  }
  await afterStructureChange();
}

async function afterStructureChange() {
  await loadTree();
  if (current && !current.dirty) await reloadCurrent();
}

async function reloadCurrent() {
  const c = current;
  if (!c || c.dirty || c.saving) return;
  try {
    const fresh = await api.note(c.note.id);
    if (current !== c || c.dirty) return;
    if (fresh.version !== c.note.version || fresh.path !== c.note.path) {
      c.note = fresh;
      if (c.editor.get() !== fresh.body) c.editor.set(fresh.body);
      c.refresh();
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) location.hash = "#/";
  }
}

async function flush(c: OpenNote | null = current): Promise<void> {
  if (!c) return;
  window.clearTimeout(c.timer);
  if (c.saving) await c.saving;
  if (!c.dirty) return;
  c.dirty = false;
  const body = c.editor.get();
  c.setStatus("Saving…");
  c.saving = api
    .saveNote(c.note.id, { version: c.note.version, body })
    .then((n) => {
      c.note = n;
      c.setStatus(c.dirty ? "Unsaved" : "Saved");
      c.refresh();
    })
    .catch((e) => {
      if (e instanceof ApiError && e.code === "version_conflict") {
        c.note = e.details.note;
        c.dirty = false;
        c.editor.set(c.note.body);
        c.setStatus("This note changed elsewhere; reloaded the newer version");
        c.refresh();
      } else {
        c.dirty = true;
        c.setStatus(`Save failed: ${e.message}`);
      }
    })
    .finally(() => {
      c.saving = null;
    });
  await c.saving;
  if (c.dirty) await flush(c);
}

async function leaveNote() {
  const c = current;
  if (!c) return;
  await flush(c);
  c.editor.destroy();
  current = null;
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

async function renderNote(id: number) {
  await leaveNote();
  let note: Note;
  try {
    note = await api.note(id);
  } catch (e) {
    setView([h("div", { class: "bar" }, backLink()), h("div", { class: "doc" }, h("div", { class: "page" }, h("p", { class: "muted" }, e instanceof Error ? e.message : "Could not load note")))]);
    return;
  }
  if (note.kind === "quick") {
    location.hash = "#/inbox";
    return;
  }
  const crumbs = h("span", { class: "crumbs" });
  const title = h("input", { class: "title", value: note.title ?? "", "aria-label": "Title", spellcheck: "false" });
  const saveStatus = h("span", { class: "save-status" });
  const edited = h("span", {});
  const linkCount = h("span", {});
  const editorHost = h("div", { class: "editor-host" });
  const backlinks = h("section", { class: "backlinks" });
  const back = backLink();

  const c: OpenNote = {
    note,
    editor: createEditor(
      editorHost,
      note.body,
      () => {
        c.dirty = true;
        c.setStatus("Unsaved");
        window.clearTimeout(c.timer);
        c.timer = window.setTimeout(() => flush(c), 1000);
      },
      { onWikiLink: openWikiLink, linkSuggestions, placeholder: "Start writing… link other notes with [[Title]]" },
    ),
    dirty: false,
    saving: null,
    timer: undefined,
    setStatus: (t) => {
      saveStatus.textContent = t;
      saveStatus.dataset.state = t === "Saved" || t === "Renamed" ? "ok" : t.startsWith("Save failed") ? "err" : t === "Unsaved" || t === "Saving…" ? "busy" : "info";
    },
    refresh() {
      const folder = folderPath(state.tree, c.note.folderId);
      crumbs.replaceChildren(folder ? `${folder.split("/").join(" / ")} / ` : "Top level / ", h("b", {}, c.note.title ?? ""));
      back.querySelector(".back-label")!.textContent = folder ? folder.split("/").pop()! : "Notes";
      if (document.activeElement !== title) title.value = c.note.title ?? "";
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

  const commitTitle = () =>
    act(async () => {
      const t = title.value.trim();
      if (!t || t === c.note.title) {
        title.value = c.note.title ?? "";
        return;
      }
      await flush(c);
      c.note = await api.saveNote(c.note.id, { version: c.note.version, title: t });
      c.setStatus("Renamed");
      await loadTree();
      c.refresh();
    });
  title.addEventListener("change", commitTitle);
  title.addEventListener("keydown", (e) => e.key === "Enter" && title.blur());

  const move = () =>
    act(async () => {
      const folderId = askFolder("Move note into folder", folderPath(state.tree, c.note.folderId));
      if (folderId === undefined || folderId === c.note.folderId) return;
      await flush(c);
      c.note = await api.saveNote(c.note.id, { version: c.note.version, folderId });
      await loadTree();
      c.refresh();
    });

  const remove = () =>
    act(async () => {
      if (!confirm(`Delete "${c.note.title}"?`)) return;
      window.clearTimeout(c.timer);
      c.dirty = false;
      await api.deleteNote(c.note.id);
      await leaveNote();
      await loadTree();
      location.hash = "#/";
    });

  setView(
    [
      h(
        "div",
        { class: "bar" },
        back,
        crumbs,
        h("span", { class: "sp" }),
        saveStatus,
        h("button", { class: "link", onclick: move }, icon("move"), h("span", {}, "Move")),
        h("button", { class: "link danger", onclick: remove }, icon("trash"), h("span", {}, "Delete")),
      ),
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
  // Focusing shows the cursor line as raw markdown, so only do it when there is nothing to render yet.
  if (!note.body.trim()) c.editor.focus();
}

function suggestionText(q: QuickNote): string {
  if (q.status === "dismissed") return "Dismissed. File it manually.";
  const s = q.suggestion;
  if (!s) return state.status.triage ? "Finding a place for this…" : "Suggestions are off (no model configured). File it manually.";
  const reason = s.reason ? ` (${s.reason})` : "";
  if (s.action === "append_to_note") return `Suggestion: append to "${s.notePath ?? "?"}"${reason}`;
  if (s.action === "new_note") return `Suggestion: new note "${s.title}" in ${s.folderPath || "top level"}${reason}`;
  return `No suggestion${reason}`;
}

function startFiling(q: QuickNote, mode: "append" | "new") {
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
        state.filing = null;
        await done(() => api.accept(q.id, { action: "append_to_note", noteId: n.id }));
      } else {
        const { folderPath: fp, title } = splitNotePath(value);
        const folderId = findFolderByPath(state.tree, fp);
        if (folderId === undefined) throw new Error(`No folder "${fp}"`);
        if (!title) throw new Error("Type a title after the folder, e.g. Folder/Title");
        state.filing = null;
        await done(() => api.accept(q.id, { action: "new_note", folderId, title }));
      }
    });
  const input = h("input", {
    class: "inline-name",
    value: state.filingDraft,
    list: listId,
    placeholder: mode === "append" ? "Note title or Folder/Title" : "Folder/Title (or just a title for the top level)",
    "aria-label": mode === "append" ? "Append to which note" : "New note path",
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
    h("label", { class: "filing-label" }, mode === "append" ? "Append to" : "New note"),
    h("div", { class: "filing-row" }, input, h("button", { class: "primary", onclick: submit }, "File"), h("button", { class: "link", onclick: cancel }, "Cancel")),
    h("datalist", { id: listId }, ...options.map((o) => h("option", { value: o }))),
  );
}

function renderInboxList() {
  const list = document.getElementById("inbox-list");
  if (!list) return;
  const count = document.getElementById("inbox-count");
  if (count) count.textContent = `${state.inbox.length} quick note${state.inbox.length === 1 ? "" : "s"} waiting to be filed`;
  if (state.filing && !state.inbox.some((q) => q.id === state.filing!.id)) state.filing = null;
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
      const actionable = q.suggestion && q.suggestion.action !== "none" && q.status === "inbox";
      const pending = !q.suggestion && q.status === "inbox" && state.status.triage;
      const filing = state.filing?.id === q.id ? state.filing.mode : null;
      const done = async (fn: () => Promise<unknown>) => {
        await fn();
        await Promise.all([loadInbox(), loadTree()]);
      };
      return h(
        "li",
        { class: `q${q.status === "dismissed" ? " dismissed" : ""}` },
        h("article", { class: "markdown", html: renderMarkdown(q.body) }),
        h("p", { class: `suggestion${actionable ? " has" : ""}${pending ? " pending" : ""}` }, icon(actionable ? "spark" : "bolt"), h("span", {}, suggestionText(q))),
        filing && filingForm(q, filing, done),
        h(
          "div",
          { class: "q-foot" },
          h("time", {}, stamp(q.createdAt)),
          actionable && h("button", { class: "link accept", onclick: () => act(() => done(() => api.accept(q.id))) }, "Accept"),
          q.status === "inbox" && h("button", { class: "link", onclick: () => act(() => done(() => api.dismiss(q.id))) }, "Dismiss"),
          h("button", { class: `link${filing === "append" ? " on" : ""}`, onclick: () => startFiling(q, "append") }, "Append to…"),
          h("button", { class: `link${filing === "new" ? " on" : ""}`, onclick: () => startFiling(q, "new") }, "New note…"),
          h(
            "button",
            {
              class: "link danger",
              onclick: () =>
                act(async () => {
                  if (confirm("Delete this quick note?")) await done(() => api.deleteNote(q.id));
                }),
            },
            "Delete",
          ),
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
  const capture = () =>
    act(async () => {
      if (!text.value.trim()) return;
      await api.capture(text.value);
      text.value = "";
      await loadInbox();
    });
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
          { class: "jot" },
          icon("bolt"),
          text,
          h("div", { class: "jot-foot" }, h("span", {}, h("kbd", {}, "Ctrl"), h("kbd", {}, "⏎"), " to capture"), h("button", { class: "primary", onclick: capture }, "Capture")),
        ),
        h("ul", { id: "inbox-list", class: "inbox" }),
      ),
    ),
  ]);
  renderInboxList();
  text.focus();
  await loadInbox();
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
          h("button", { class: "card", onclick: () => startEditing({ kind: "new-note", parentId: null }) }, icon("plus"), h("b", {}, "New note"), h("span", {}, "At the top level")),
          h("a", { class: "card", href: "#/inbox" }, icon("bolt"), h("b", {}, "Quick note"), h("span", {}, state.inbox.length ? `${state.inbox.length} in the Inbox` : "Inbox is empty")),
        ),
      ),
    ),
  ]);
}

async function render() {
  const r = route();
  document.body.dataset.view = r.view;
  state.rowMenu = null;
  renderSidebar();
  if (r.view === "note") await renderNote(r.id);
  else if (r.view === "inbox") await renderInbox();
  else await renderHome();
}

/* ───────── search & ask ───────── */

let resultsEl: HTMLElement | null = null;

function searchInput(): HTMLInputElement {
  return $("search") as HTMLInputElement;
}

function openSearch() {
  $("search-panel").hidden = false;
  $("search-scrim").hidden = false;
  document.body.classList.add("searching");
  const input = searchInput();
  input.focus();
  input.select();
  if (!input.value.trim()) renderSearchEmpty();
}

function closeSearch() {
  askController?.abort();
  askController = null;
  searchController?.abort();
  $("search-panel").hidden = true;
  $("search-scrim").hidden = true;
  document.body.classList.remove("searching");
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
    { class: `hit${quick ? " qk" : ""}`, href, onclick: closeSearch },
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
              { class: "hit", href: `#/note/${n.id}`, onclick: closeSearch },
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
          { class: "src", href: s.kind === "quick" ? "#/inbox" : `#/note/${s.noteId}`, onclick: closeSearch },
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
      e.preventDefault();
      openExternal(href);
    }
  });
}

/** Notes to suggest inside [[…]] in the open note: fuzzy-matched on folder path + title, nearby notes first when empty. */
function linkSuggestions(query: string): LinkSuggestion[] {
  const fromFolder = current?.note.folderId ?? null;
  const candidates = state.tree.notes.filter((n) => n.id !== current?.note.id);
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

function openWikiLink(target: string) {
  const fromFolder = current?.note.folderId ?? null;
  const found = resolveLink(state.tree, target, fromFolder);
  if (found) {
    location.hash = `#/note/${found.id}`;
    return;
  }
  if (!confirm(`"${target}" does not exist yet. Create it?`)) return;
  const { folderPath: fp, title } = splitNotePath(target);
  const folderId = target.trim().startsWith("/") ? null : fp ? findFolderByPath(state.tree, fp) : fromFolder;
  if (folderId === undefined) {
    alert(`No folder "${fp}"`);
    return;
  }
  act(() => newNote(folderId, title));
}

async function refreshAll() {
  await Promise.all([loadTree(), loadInbox()]).catch(() => {});
  await reloadCurrent();
}

function setupRefetch() {
  window.addEventListener("focus", refreshAll);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refreshAll());
  window.setInterval(() => {
    if (state.status.triage && state.inbox.some((q) => q.status === "inbox" && !q.suggestion)) loadInbox().catch(() => {});
  }, 3000);
  window.addEventListener("pagehide", () => {
    const c = current;
    if (!c?.dirty) return;
    fetch(`/api/notes/${c.note.id}`, {
      method: "PUT",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: c.note.version, body: c.editor.get() }),
    });
  });
}

async function main() {
  setupSearch();
  setupWikiLinks();
  setupRefetch();
  $("zap").addEventListener("click", quickNote);
  window.addEventListener("hashchange", () => render());
  state.status = await api.status().catch(() => state.status);
  const askButton = $("ask-button") as HTMLButtonElement;
  askButton.disabled = !state.status.ask;
  askButton.title = state.status.ask ? "Ask your notes" : "Ask is off (no model configured)";
  $("search-hint").replaceChildren(
    ...(state.status.ask ? [h("kbd", {}, "⏎"), "Ask your notes"] : ["Ask is off (no model configured)"]),
  );
  await Promise.all([loadTree(), loadInbox()]);
  await render();
}

main();
