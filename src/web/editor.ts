import { EditorView, basicSetup } from "codemirror";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { Decoration, ViewPlugin, WidgetType, keymap, placeholder, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { Compartment, EditorState, Prec, StateEffect, StateField, Transaction, type Range } from "@codemirror/state";
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { SyntaxNode } from "@lezer/common";
import { tags as t } from "@lezer/highlight";
import { indentLines, outdentLines } from "./lists";
import { renderMarkdown } from "../shared/markdown";

export interface Editor {
  get(): string;
  set(text: string): void;
  readonly composing: boolean;
  focus(): void;
  paste(text: string): void;
  /** View mode (false) renders the note read-only: no cursor, no keyboard, but tasks and links still respond to taps. */
  setEditable(on: boolean): void;
  destroy(): void;
}

export interface EditorOptions {
  /** Called when a rendered [[wiki link]] is clicked. */
  onWikiLink(target: string): void;
  /** The app URL of the note a [[wiki link]] points to, for opening it in a background tab; null if it does not exist. */
  wikiHref?(target: string): string | null;
  /** Notes to offer while typing inside [[…]], best match first. */
  linkSuggestions(query: string): LinkSuggestion[];
  placeholder?: string;
  /** Start in edit mode (default) or view mode. */
  editable?: boolean;
}

export interface LinkSuggestion {
  title: string;
  /** Shown next to the title, e.g. the folder path. */
  detail: string;
  /** Text inserted between the brackets. */
  insert: string;
}

/* ───────── [[ link completion ───────── */

export function linkCompletion(opts: Pick<EditorOptions, "linkSuggestions">) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/\[\[[^\[\]|\n]*/);
    if (!m || inCode(ctx.state, m.from)) return null;
    const query = m.text.slice(2);
    const options: Completion[] = opts.linkSuggestions(query).map((s) => ({
      label: s.title,
      detail: s.detail,
      type: "text",
      apply: (view, _c, from, to) => {
        const closed = view.state.sliceDoc(to, to + 2) === "]]";
        view.dispatch({
          changes: { from, to, insert: closed ? s.insert : `${s.insert}]]` },
          selection: { anchor: from + s.insert.length + 2 },
        });
      },
    }));
    if (!options.length) return null;
    return { from: m.from + 2, options, filter: false };
  };
}

/* ───────── live preview: render markdown everywhere except the lines holding the cursor ───────── */

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-md-bullet";
    s.textContent = "•";
    return s;
  }
}

class TaskWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(o: TaskWidget) {
    return o.checked === this.checked;
  }
  toDOM() {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.checked;
    box.className = "cm-md-task";
    box.setAttribute("aria-label", this.checked ? "Done" : "To do");
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-md-hr";
    return s;
  }
}

const hidden = Decoration.replace({});
const bullet = Decoration.replace({ widget: new BulletWidget() });
const rule = Decoration.replace({ widget: new RuleWidget() });
const taskOn = Decoration.replace({ widget: new TaskWidget(true) });
const taskOff = Decoration.replace({ widget: new TaskWidget(false) });
const inlineCode = Decoration.mark({ class: "cm-md-code" });
const listIndent = Decoration.mark({ class: "cm-md-indent" });

const WIKI = /\[\[([^\[\]|\n]+?)(?:\|([^\[\]\n]*?))?\]\]/g;
const CODE_NODES = new Set(["InlineCode", "FencedCode", "CodeBlock", "CodeText"]);
const SAFE_HREF = /^(https?:|mailto:)/i;

/** Turn the text of a URL node into an openable href, or null if it is not safe to open. */
export function toHref(raw: string): string | null {
  const url = raw.trim();
  if (/^www\./i.test(url)) return `https://${url}`;
  if (SAFE_HREF.test(url)) return url;
  if (/^[^\s@:/]+@[^\s@]+\.[^\s@]+$/.test(url)) return `mailto:${url}`;
  return null;
}

function linkMark(href: string | null) {
  return Decoration.mark({ class: "cm-md-link", attributes: href ? { "data-href": href, title: href } : {} });
}

/** The href of the link (markdown link, <autolink> or bare URL) at a document position, if any. */
function hrefAt(state: EditorState, pos: number): string | null {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (n.name === "URL" || n.name === "Link" || n.name === "Autolink") {
      const url = n.name === "URL" ? n : n.getChild("URL");
      return url ? toHref(state.sliceDoc(url.from, url.to)) : null;
    }
  }
  return null;
}

function inCode(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null =syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) if (CODE_NODES.has(n.name)) return true;
  return false;
}

function buildDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const active = new Set<number>();
  if (view.hasFocus) {
    for (const r of state.selection.ranges) {
      for (let l = doc.lineAt(r.from).number; l <= doc.lineAt(r.to).number; l++) active.add(l);
    }
  }
  const isActive = (pos: number) => active.has(doc.lineAt(pos).number);
  const out: Range<Decoration>[] = [];
  const seen = new Set<string>();
  const add = (key: string, r: Range<Decoration>) => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };
  const sameLine = (from: number, to: number) => doc.lineAt(from).number === doc.lineAt(to).number;
  const replace = (from: number, to: number, deco: Decoration = hidden) => {
    if (to <= from || !sameLine(from, to) || isActive(from)) return;
    add(`r${from}:${to}`, deco.range(from, to));
  };
  const lineClass = (pos: number, cls: string) => {
    const line = doc.lineAt(pos);
    add(`l${line.from}:${cls}`, Decoration.line({ class: cls }).range(line.from));
  };
  const eachLine = (from: number, to: number, fn: (lineStart: number, first: boolean, last: boolean) => void) => {
    const a = doc.lineAt(from).number;
    const b = doc.lineAt(to).number;
    for (let l = a; l <= b; l++) fn(doc.line(l).from, l === a, l === b);
  };
  const withSpace = (to: number) => (doc.sliceString(to, to + 1) === " " ? to + 1 : to);

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        const parent = node.node.parent?.name ?? "";
        const heading = /^ATXHeading(\d)$/.exec(name);
        if (heading) {
          lineClass(node.from, `cm-md-h cm-md-h${heading[1]}`);
          return;
        }
        switch (name) {
          case "HeaderMark":
            if (parent.startsWith("ATXHeading")) replace(node.from, withSpace(node.to));
            break;
          case "EmphasisMark":
          case "StrikethroughMark":
            replace(node.from, node.to);
            break;
          case "InlineCode":
            add(`c${node.from}:${node.to}`, inlineCode.range(node.from, node.to));
            break;
          case "CodeMark":
            if (parent === "InlineCode") replace(node.from, node.to);
            break;
          case "Link": {
            const marks = node.node.getChildren("LinkMark");
            if (marks.length < 2 || isActive(node.from) || !sameLine(node.from, node.to)) break;
            const url = node.node.getChild("URL");
            const href = url ? toHref(doc.sliceString(url.from, url.to)) : null;
            replace(marks[0]!.from, marks[0]!.to);
            replace(marks[1]!.from, node.to);
            if (marks[0]!.to < marks[1]!.from) add(`a${node.from}`, linkMark(href).range(marks[0]!.to, marks[1]!.from));
            break;
          }
          case "Autolink": {
            // <https://example.com>: hide the angle brackets and link the address.
            const url = node.node.getChild("URL");
            if (!url) break;
            const marks = node.node.getChildren("LinkMark");
            if (marks.length === 2) {
              replace(marks[0]!.from, marks[0]!.to);
              replace(marks[1]!.from, marks[1]!.to);
            }
            add(`a${url.from}`, linkMark(toHref(doc.sliceString(url.from, url.to))).range(url.from, url.to));
            return false;
          }
          case "URL": {
            // A bare URL (GFM autolink). URLs inside [text](url) are handled by the Link case.
            if (parent === "Link" || parent === "Image") break;
            add(`a${node.from}`, linkMark(toHref(doc.sliceString(node.from, node.to))).range(node.from, node.to));
            break;
          }
          case "Blockquote":
            eachLine(node.from, node.to, (l) => lineClass(l, "cm-md-quote"));
            break;
          case "QuoteMark":
            replace(node.from, withSpace(node.to));
            break;
          case "FencedCode":
          case "CodeBlock":
            eachLine(node.from, node.to, (l, first, last) =>
              lineClass(l, `cm-md-codeblock${first ? " cm-md-codeblock-first" : ""}${last ? " cm-md-codeblock-last" : ""}`),
            );
            break;
          case "Table":
            eachLine(node.from, node.to, (l) => lineClass(l, "cm-md-table"));
            break;
          case "ListItem": {
            // Nested items are indented with plain spaces, which are barely visible in a proportional font. Widen them.
            const line = doc.lineAt(node.from);
            if (node.from > line.from && /^[ \t]+$/.test(doc.sliceString(line.from, node.from))) {
              add(`i${line.from}`, listIndent.range(line.from, node.from));
            }
            break;
          }
          case "ListMark": {
            const item = node.node.parent;
            if (item?.parent?.name !== "BulletList") break;
            if (item.getChild("Task")) replace(node.from, withSpace(node.to));
            else replace(node.from, node.to, bullet);
            break;
          }
          case "TaskMarker":
            replace(node.from, node.to, /x/i.test(doc.sliceString(node.from, node.to)) ? taskOn : taskOff);
            break;
          case "HorizontalRule":
            replace(node.from, node.to, rule);
            break;
        }
      },
    });

    // [[wiki links]] are not part of the markdown grammar, so find them line by line.
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      for (const m of line.text.matchAll(WIKI)) {
        if (!m[1]!.trim()) continue;
        const start = line.from + m.index!;
        const end = start + m[0].length;
        if (inCode(state, start)) continue;
        const target = m[1]!.trim();
        if (isActive(start)) {
          add(`w${start}`, Decoration.mark({ class: "cm-md-wikilink" }).range(start, end));
          continue;
        }
        const textFrom = m[2] !== undefined ? start + 2 + m[1]!.length + 1 : start + 2;
        replace(start, textFrom);
        replace(end - 2, end);
        if (textFrom < end - 2) add(`w${start}`, Decoration.mark({ class: "cm-md-wikilink", attributes: { "data-wiki": target, title: target } }).range(textFrom, end - 2));
      }
      pos = line.to + 1;
    }
  }
  return Decoration.set(out, true);
}

const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = buildDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

/* ───────── tables: shown as a grid, except while the cursor is inside one ───────── */

// Replacing several lines with a block widget is only allowed from a state field, so tables live outside the
// live-preview plugin. The field cannot see view.hasFocus, so focus changes are passed in as an effect.
const setFocused = StateEffect.define<boolean>();

const focused = StateField.define<boolean>({
  create: () => false,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setFocused)) v = e.value;
    return v;
  },
});

class TableWidget extends WidgetType {
  constructor(readonly source: string) {
    super();
  }
  eq(o: TableWidget) {
    return o.source === this.source;
  }
  toDOM() {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-tablewidget markdown";
    wrap.innerHTML = renderMarkdown(this.source);
    // Links become editor links, opened by the editor's own click handlers like links elsewhere in the note.
    for (const a of wrap.querySelectorAll("a")) {
      const raw = a.getAttribute("href") ?? "";
      a.removeAttribute("href");
      if (raw.startsWith("#wiki/")) {
        const target = decodeURIComponent(raw.slice(6));
        a.className = "cm-md-wikilink";
        a.dataset.wiki = target;
        a.title = target;
      } else {
        const href = toHref(raw);
        a.className = "cm-md-link";
        if (href) {
          a.dataset.href = href;
          a.title = href;
        }
      }
    }
    return wrap;
  }
  ignoreEvent() {
    return false;
  }
}

function tableDecorations(state: EditorState): DecorationSet {
  const doc = state.doc;
  const hasFocus = state.field(focused);
  const out: Range<Decoration>[] = [];
  // Top-level tables only: a table inside a list or quote shares its lines with their markers.
  for (let n = syntaxTree(state).topNode.firstChild; n; n = n.nextSibling) {
    if (n.name !== "Table") continue;
    const from = doc.lineAt(n.from).from;
    let last = doc.lineAt(n.to);
    if (last.from === n.to && n.to > n.from) last = doc.lineAt(n.to - 1);
    const to = last.to;
    if (hasFocus && state.selection.ranges.some((r) => r.to >= from && r.from <= to)) continue;
    out.push(Decoration.replace({ widget: new TableWidget(doc.sliceString(from, to)), block: true }).range(from, to));
  }
  return Decoration.set(out);
}

const tables = StateField.define<DecorationSet>({
  create: (state) => tableDecorations(state),
  update(deco, tr) {
    const refocused = tr.effects.some((e) => e.is(setFocused));
    if (tr.docChanged || tr.selection || refocused || syntaxTree(tr.startState) !== syntaxTree(tr.state)) return tableDecorations(tr.state);
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const tablePreview = [focused, tables, EditorView.focusChangeEffect.of((_state, focusing) => setFocused.of(focusing))];

function toggleTask(view: EditorView, el: Element) {
  const line = view.state.doc.lineAt(view.posAtDOM(el));
  const m = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])\]/.exec(line.text);
  if (!m) return;
  const at = line.from + m[1]!.length;
  view.dispatch({ changes: { from: at, to: at + 1, insert: m[2] === " " ? "x" : " " } });
}

function clickHandlers(opts: EditorOptions) {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      if (e.button !== 0) return false;
      const el = e.target as HTMLElement;
      if (el instanceof HTMLInputElement && el.classList.contains("cm-md-task")) {
        e.preventDefault();
        toggleTask(view, el);
        return true;
      }
      const wiki = el.closest?.("[data-wiki]");
      if (wiki) {
        e.preventDefault();
        opts.onWikiLink(wiki.getAttribute("data-wiki")!);
        return true;
      }
      // Rendered links open on a plain click; on the line being edited, Ctrl/Cmd-click opens them.
      let href = el.closest?.("[data-href]")?.getAttribute("data-href") ?? null;
      if (!href && (e.ctrlKey || e.metaKey)) {
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos !== null) href = hrefAt(view.state, pos);
      }
      if (href) {
        e.preventDefault();
        openExternal(href);
        return true;
      }
      return false;
    },
  });
}

/* ───────── Cmd/Ctrl-click: open a link in a background tab ───────── */

/*
 * Browsers bring tabs opened from script (window.open) to the front; only a trusted modifier-click on a real <a>
 * opens one in the background. Links in the editor are styled text inside contenteditable, where browsers do not
 * follow them. So while Cmd (Ctrl elsewhere) is held over a link, a small transparent <a> sits under the pointer,
 * and the click lands on it and gets the browser's own new-tab behaviour.
 */
function backgroundLinks(opts: EditorOptions) {
  return ViewPlugin.fromClass(
    class {
      anchor: HTMLAnchorElement;
      x = -1;
      y = -1;
      constructor(readonly view: EditorView) {
        const a = document.createElement("a");
        a.className = "cm-md-linkpad";
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.hidden = true;
        // Keep the editor focused (and its cursor where it was) while clicking through.
        a.addEventListener("mousedown", (e) => e.preventDefault());
        a.addEventListener("click", (e) => {
          // A plain click here (Cmd released mid-press) should not leave the app.
          if (!(e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            this.hide();
          }
        });
        document.body.append(a);
        this.anchor = a;
        window.addEventListener("mousemove", this.move, true);
        window.addEventListener("keydown", this.key, true);
        window.addEventListener("keyup", this.key, true);
        window.addEventListener("scroll", this.hide, true);
        window.addEventListener("blur", this.hide);
      }
      move = (e: MouseEvent) => {
        this.x = e.clientX;
        this.y = e.clientY;
        this.sync(e.metaKey || e.ctrlKey);
      };
      key = (e: KeyboardEvent) => {
        if (e.key === "Meta" || e.key === "Control") this.sync(e.type === "keydown");
      };
      hide = () => {
        this.anchor.hidden = true;
      };
      /** The link under the pointer, if it is in this editor. */
      hrefUnder(): string | null {
        const under = document.elementsFromPoint(this.x, this.y).find((el) => el !== this.anchor);
        if (!under || !this.view.dom.contains(under)) return null;
        const wiki = under.closest("[data-wiki]");
        if (wiki) return opts.wikiHref?.(wiki.getAttribute("data-wiki")!) ?? null;
        const href = under.closest("[data-href]")?.getAttribute("data-href");
        if (href) return href;
        // On the line being edited links show as raw markdown, so look the position up instead.
        const pos = this.view.posAtCoords({ x: this.x, y: this.y });
        return pos === null ? null : hrefAt(this.view.state, pos);
      }
      sync(modifier: boolean) {
        const href = modifier && this.x >= 0 && isDesktop() ? this.hrefUnder() : null;
        if (!href) return this.hide();
        this.anchor.href = href;
        this.anchor.title = href;
        this.anchor.style.left = `${this.x - 12}px`;
        this.anchor.style.top = `${this.y - 12}px`;
        this.anchor.hidden = false;
      }
      destroy() {
        window.removeEventListener("mousemove", this.move, true);
        window.removeEventListener("keydown", this.key, true);
        window.removeEventListener("keyup", this.key, true);
        window.removeEventListener("scroll", this.hide, true);
        window.removeEventListener("blur", this.hide);
        this.anchor.remove();
      }
    },
  );
}

/* ───────── Cmd/Ctrl+K: turn the selection into a link, then paste the address ───────── */

/** Keyboard-and-mouse computers only; phones and tablets keep their own editing gestures. */
export const isDesktop = () => matchMedia("(hover: hover) and (pointer: fine)").matches;

const setLinkSlot = StateEffect.define<number | null>();

/** Where the address of a link just made with Cmd+K goes (between its empty parentheses), while the cursor waits there. */
const linkSlot = StateField.define<number | null>({
  create: () => null,
  update(pos, tr) {
    for (const e of tr.effects) if (e.is(setLinkSlot)) return e.value;
    if (pos === null) return null;
    const mapped = tr.changes.mapPos(pos);
    const sel = tr.state.selection.main;
    return sel.empty && sel.head === mapped ? mapped : null;
  },
});

/** Wrap the selection (or the word at the cursor) as [text]() and put the cursor between the parentheses. */
export function makeLink(view: EditorView): boolean {
  if (view.state.readOnly || !isDesktop()) return false;
  const { state } = view;
  let { from, to } = state.selection.main;
  if (from === to) {
    const word = state.wordAt(from);
    if (word) ({ from, to } = word);
  }
  const text = state.sliceDoc(from, to);
  if (text.includes("\n")) return true;
  if (!text) {
    // Nothing to link: start an empty link and let the text be typed first.
    view.dispatch({ changes: { from, insert: "[]()" }, selection: { anchor: from + 1 }, userEvent: "input" });
    return true;
  }
  const slot = from + text.length + 3;
  view.dispatch({
    changes: { from, to, insert: `[${text}]()` },
    selection: { anchor: slot },
    effects: setLinkSlot.of(slot),
    userEvent: "input",
  });
  return true;
}

/** Pasting into the waiting link fills in the address and moves the cursor past it, so typing continues after the link. */
const linkPaste = EditorView.domEventHandlers({
  paste(e, view) {
    const slot = view.state.field(linkSlot, false);
    const sel = view.state.selection.main;
    if (slot == null || !sel.empty || sel.head !== slot) return false;
    const url = e.clipboardData?.getData("text/plain").trim().replace(/\s+/g, "");
    if (!url) return false;
    e.preventDefault();
    view.dispatch({
      changes: { from: slot, insert: url },
      selection: { anchor: slot + url.length + 1 },
      effects: setLinkSlot.of(null),
      userEvent: "input.paste",
    });
    return true;
  },
});

/** Open a URL outside the app: in a new tab, or the system's default browser when Recall runs as an installed app. */
export function openExternal(href: string) {
  window.open(href, "_blank", "noopener,noreferrer");
}

/* ───────── look ───────── */

// Colours come from the CSS custom properties in style.css, so light and dark mode both follow the page theme.
const theme = EditorView.theme({
  "&": { color: "var(--fg)", backgroundColor: "transparent", fontSize: "15.5px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--ui)", lineHeight: "1.65", overflow: "visible" },
  ".cm-content": { caretColor: "var(--blue)", padding: "0 0 120px" },
  ".cm-line": { padding: "0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--blue)", borderLeftWidth: "2px" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--select) !important",
  },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-gutters": { display: "none" },
  ".cm-placeholder": { color: "var(--bg3)" },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": { backgroundColor: "var(--bg1)", outline: "none" },
  ".cm-searchMatch": { backgroundColor: "var(--mark)" },
  ".cm-panels": { backgroundColor: "var(--bg0s)", color: "var(--fg)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--line)" },
  ".cm-tooltip": { backgroundColor: "var(--bg0h)", border: "1px solid var(--bg2)", borderRadius: "8px", color: "var(--fg)" },
  ".cm-tooltip.cm-tooltip-autocomplete": { padding: "4px", boxShadow: "var(--shadow)", borderRadius: "10px" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--ui)", fontSize: "13.5px", maxHeight: "16em", minWidth: "240px", maxWidth: "min(460px, 90vw)" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "5px 10px", borderRadius: "6px", lineHeight: "1.4", display: "flex", alignItems: "baseline", gap: "10px" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--blue) !important", color: "var(--on-accent) !important" },
  ".cm-tooltip-autocomplete .cm-completionIcon": { display: "none" },
  ".cm-tooltip-autocomplete .cm-completionLabel": { color: "inherit", fontWeight: "550" },
  ".cm-tooltip-autocomplete .cm-completionDetail": {
    marginLeft: "auto",
    fontStyle: "normal",
    fontSize: "12px",
    color: "var(--fg4)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".cm-tooltip-autocomplete li[aria-selected] .cm-completionDetail": { color: "var(--on-accent)", opacity: "0.8" },
  ".cm-tooltip-autocomplete .cm-completionMatchedText": { textDecoration: "none", color: "inherit" },

  ".cm-line.cm-md-h": { color: "var(--fg0)", fontWeight: "700", letterSpacing: "-0.01em", lineHeight: "1.3" },
  ".cm-line.cm-md-h1": { fontSize: "1.55em", paddingTop: "0.7em", paddingBottom: "0.15em", letterSpacing: "-0.018em" },
  ".cm-line.cm-md-h2": { fontSize: "1.23em", paddingTop: "0.9em", paddingBottom: "0.1em" },
  ".cm-line.cm-md-h3": { fontSize: "1.07em", paddingTop: "0.8em" },
  ".cm-line.cm-md-h4, .cm-line.cm-md-h5, .cm-line.cm-md-h6": { paddingTop: "0.6em" },
  ".cm-line.cm-md-quote": { borderLeft: "2px solid var(--bg3)", paddingLeft: "15px", color: "var(--fg3)", fontStyle: "italic" },
  ".cm-line.cm-md-codeblock": { backgroundColor: "var(--bg0s)", fontFamily: "var(--mono)", fontSize: "0.84em", lineHeight: "1.6", padding: "0 16px", color: "var(--fg2)" },
  ".cm-line.cm-md-codeblock-first": { paddingTop: "10px", borderTopLeftRadius: "8px", borderTopRightRadius: "8px" },
  ".cm-line.cm-md-codeblock-last": { paddingBottom: "10px", borderBottomLeftRadius: "8px", borderBottomRightRadius: "8px" },
  ".cm-line.cm-md-table": { fontFamily: "var(--mono)", fontSize: "0.84em" },
  ".cm-md-tablewidget": { padding: "4px 0", cursor: "text" },
  ".cm-md-tablewidget table": { margin: "0", lineHeight: "1.45" },
  ".cm-md-code": { fontFamily: "var(--mono)", fontSize: "0.84em", backgroundColor: "var(--bg1)", color: "var(--fg2)", padding: "1px 4px", borderRadius: "4px" },
  // About 1.4em per nesting level (two spaces), so sub-items and sub-tasks sit visibly under their parent.
  ".cm-md-indent": { letterSpacing: "0.45em", whiteSpace: "pre" },
  ".cm-md-bullet": { color: "var(--bg3)", display: "inline-block", width: "0.7em" },
  ".cm-md-hr": { display: "inline-block", width: "100%", height: "1px", verticalAlign: "middle", backgroundColor: "var(--bg2)" },
  ".cm-md-link, .cm-md-wikilink": {
    color: "var(--blue)",
    textDecoration: "underline",
    textDecorationColor: "var(--link-line)",
    textUnderlineOffset: "3px",
  },
  ".cm-md-link[data-href], .cm-md-wikilink[data-wiki]": { cursor: "pointer" },
  ".cm-md-link[data-href]:hover, .cm-md-wikilink[data-wiki]:hover": { textDecorationColor: "var(--blue)" },
  ".cm-md-task": {
    appearance: "none",
    WebkitAppearance: "none",
    width: "20px",
    height: "20px",
    margin: "0 6px 0 0",
    verticalAlign: "-4px",
    border: "1.75px solid var(--bg3)",
    borderRadius: "5px",
    display: "inline-grid",
    placeItems: "center",
    cursor: "pointer",
  },
  ".cm-md-task:checked": { backgroundColor: "var(--aqua)", borderColor: "var(--aqua)" },
  ".cm-md-task:checked::after": {
    content: '""',
    width: "10px",
    height: "5px",
    border: "2.25px solid var(--on-accent)",
    borderTop: "0",
    borderRight: "0",
    transform: "rotate(-45deg) translate(1px, -1px)",
  },
});

const highlight = HighlightStyle.define([
  { tag: t.heading, color: "var(--fg0)", fontWeight: "700" },
  { tag: t.strong, color: "var(--fg0)", fontWeight: "650" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through", color: "var(--gray)" },
  { tag: [t.link, t.url], color: "var(--blue)" },
  { tag: t.quote, color: "var(--fg3)", fontStyle: "italic" },
  { tag: t.monospace, fontFamily: "var(--mono)" },
  { tag: [t.processingInstruction, t.contentSeparator, t.meta, t.labelName], color: "var(--bg3)" },
  { tag: [t.keyword, t.operator], color: "var(--red)" },
  { tag: [t.string, t.special(t.string)], color: "var(--green)" },
  { tag: [t.number, t.bool, t.atom], color: "var(--purple)" },
  { tag: t.comment, color: "var(--gray)", fontStyle: "italic" },
]);

function editability(on: boolean) {
  return [EditorView.editable.of(on), EditorState.readOnly.of(!on)];
}

export function createEditor(parent: HTMLElement, doc: string, onChange: (text: string) => void, opts: EditorOptions): Editor {
  let silent = false;
  const mode = new Compartment();
  const view = new EditorView({
    doc,
    parent,
    extensions: [
      basicSetup,
      markdown({ base: markdownLanguage }),
      markdownLanguage.data.of({ autocomplete: linkCompletion(opts) }),
      theme,
      syntaxHighlighting(highlight),
      livePreview,
      tablePreview,
      clickHandlers(opts),
      backgroundLinks(opts),
      mode.of(editability(opts.editable ?? true)),
      // Tab / Shift-Tab nest list items and tasks (and shift plain lines). Press Escape first to Tab out of the editor.
      Prec.high(keymap.of([{ key: "Tab", run: indentLines, shift: outdentLines }, { key: "Mod-k", run: makeLink, preventDefault: true }])),
      linkSlot,
      linkPaste,
      placeholder(opts.placeholder ?? "Start writing…"),
      EditorView.lineWrapping,
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !silent) onChange(u.state.doc.toString());
      }),
    ],
  });
  return {
    get: () => view.state.doc.toString(),
    get composing() { return view.composing; },
    set(text) {
      const previous = view.state.doc.toString();
      if (previous === text) return;
      let from = 0;
      while (from < Math.min(previous.length, text.length) && previous[from] === text[from]) from++;
      let to = previous.length;
      let end = text.length;
      while (to > from && end > from && previous[to - 1] === text[end - 1]) {
        to--;
        end--;
      }
      silent = true;
      try {
        view.dispatch({ changes: { from, to, insert: text.slice(from, end) }, annotations: Transaction.addToHistory.of(false) });
      } finally {
        silent = false;
      }
    },
    focus: () => view.focus(),
    paste(text) {
      if (!text || view.state.readOnly) return;
      view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
      view.focus();
    },
    setEditable(on) {
      if (!on) view.contentDOM.blur();
      view.dispatch({ effects: mode.reconfigure(editability(on)) });
    },
    destroy: () => view.destroy(),
  };
}
