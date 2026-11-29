import { EditorSelection, EditorState, type ChangeSpec, type StateCommand } from "@codemirror/state";

/* ───────── Tab / Shift-Tab: nest and un-nest bullets, numbered items and tasks; plain lines shift by two spaces ───────── */

const PLAIN_STEP = 2;

// Leading whitespace, then the list marker and the space after it ("- ", "* ", "1. ", "2) ").
const LIST_ITEM = /^([ \t]*)((?:[-*+]|\d+[.)])[ \t]+)/;

interface Item {
  indent: number;
  /** Width of the marker plus its space: how far a child must be indented to nest under this item. */
  marker: number;
}

function columns(ws: string): number {
  let n = 0;
  for (const ch of ws) n = ch === "\t" ? n + 4 - (n % 4) : n + 1;
  return n;
}

function listItem(text: string): Item | null {
  const m = LIST_ITEM.exec(text);
  return m ? { indent: columns(m[1]!), marker: m[2]!.length } : null;
}

const indentOf = (text: string) => columns(/^[ \t]*/.exec(text)![0]);

/**
 * The nearest list item above `lineNo` whose indent is at most `indent` (or below `indent` when `strict`),
 * skipping deeper items and their continuation lines. Stops at the start of the list.
 */
function itemAbove(state: EditorState, lineNo: number, indent: number, strict: boolean): Item | null {
  for (let l = lineNo - 1; l >= 1; l--) {
    const text = state.doc.line(l).text;
    if (!text.trim()) continue;
    const item = listItem(text);
    if (item) {
      if (strict ? item.indent < indent : item.indent <= indent) return item;
      continue;
    }
    // A non-list line that is not indented ends the list.
    if (indentOf(text) === 0) return null;
  }
  return null;
}

/** Shift the lines of each selection in or out one level. List items nest under their previous sibling and carry their sub-items along. */
function shiftLines(dir: 1 | -1): StateCommand {
  return ({ state, dispatch }) => {
    const deltas = new Map<number, number>();
    for (const range of state.selection.ranges) {
      const first = state.doc.lineAt(range.from);
      let last = state.doc.lineAt(range.to).number;
      const item = listItem(first.text);
      let delta: number;
      if (item) {
        let target: number;
        if (dir === 1) {
          // Nest under the previous sibling; the first item of a list (or of a sub-list) has nothing to nest under.
          const prev = itemAbove(state, first.number, item.indent, false);
          if (!prev || prev.indent < item.indent) continue;
          target = prev.indent + prev.marker;
        } else {
          if (item.indent === 0) continue;
          target = itemAbove(state, first.number, item.indent, true)?.indent ?? 0;
        }
        delta = target - item.indent;
        // Take along the deeper lines that belong to the last selected line (its sub-items and wrapped text).
        const base = indentOf(state.doc.line(last).text);
        for (let l = last + 1; l <= state.doc.lines; l++) {
          const text = state.doc.line(l).text;
          if (!text.trim()) continue;
          if (indentOf(text) <= base) break;
          last = l;
        }
      } else {
        delta = dir * PLAIN_STEP;
      }
      for (let l = first.number; l <= last; l++) if (!deltas.has(l)) deltas.set(l, delta);
    }
    const changes: ChangeSpec[] = [];
    for (const [l, delta] of deltas) {
      const line = state.doc.line(l);
      const ws = /^[ \t]*/.exec(line.text)![0];
      // Skip blank lines inside a selection, but not the line the cursor is on.
      if (!line.text.trim() && deltas.size > 1) continue;
      const next = Math.max(0, columns(ws) + delta);
      if (next !== columns(ws) || ws.includes("\t")) changes.push({ from: line.from, to: line.from + ws.length, insert: " ".repeat(next) });
    }
    if (changes.length) {
      const set = state.changes(changes);
      dispatch(
        state.update({
          changes: set,
          selection: EditorSelection.create(
            state.selection.ranges.map((r) => EditorSelection.range(set.mapPos(r.anchor, 1), set.mapPos(r.head, 1))),
            state.selection.mainIndex,
          ),
          scrollIntoView: true,
          userEvent: dir === 1 ? "input.indent" : "delete.dedent",
        }),
      );
    }
    // Tab always belongs to the text, even when there is nothing to do, so focus never jumps to a browser button.
    return true;
  };
}

export const indentLines = shiftLines(1);
export const outdentLines = shiftLines(-1);

/** The same commands for a plain <textarea>: returns the new value and selection. */
export function shiftText(text: string, from: number, to: number, dir: 1 | -1): { text: string; from: number; to: number } {
  let state = EditorState.create({ doc: text, selection: EditorSelection.range(from, to) });
  shiftLines(dir)({ state, dispatch: (tr) => (state = tr.state) });
  const sel = state.selection.main;
  return { text: state.doc.toString(), from: sel.from, to: sel.to };
}
