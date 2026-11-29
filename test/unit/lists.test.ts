import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type StateCommand } from "@codemirror/state";
import { indentLines, outdentLines, shiftText } from "../../src/web/lists";

/** Run a command on `doc` with the cursor at `|`; returns the new text with the cursor marked, or null if not handled. */
function run(cmd: StateCommand, doc: string): string | null {
  const at = doc.indexOf("|");
  let state = EditorState.create({ doc: doc.replace("|", ""), selection: EditorSelection.cursor(at) });
  const ok = cmd({ state, dispatch: (tr) => (state = tr.state) });
  if (!ok) return null;
  const text = state.doc.toString();
  const pos = state.selection.main.head;
  return text.slice(0, pos) + "|" + text.slice(pos);
}

describe("list indentation", () => {
  it("nests a task under the one above", () => {
    expect(run(indentLines, "- [ ] buy food\n- [ ] |")).toBe("- [ ] buy food\n  - [ ] |");
  });

  it("nests bullets and numbered items by the parent's marker width", () => {
    expect(run(indentLines, "- a\n- b|")).toBe("- a\n  - b|");
    expect(run(indentLines, "1. a\n2. b|")).toBe("1. a\n   2. b|");
  });

  it("does nothing (but keeps the key) for the first item or one already nested", () => {
    expect(run(indentLines, "- [ ] |only")).toBe("- [ ] |only");
    expect(run(indentLines, "- a\n  - b|")).toBe("- a\n  - b|");
  });

  it("can nest a second sub-item deeper under the first", () => {
    expect(run(indentLines, "- a\n  - b\n  - c|")).toBe("- a\n  - b\n    - c|");
  });

  it("moves sub-items along with their parent", () => {
    expect(run(indentLines, "- a\n- |b\n  - c\n- d")).toBe("- a\n  - |b\n    - c\n- d");
    expect(run(outdentLines, "- a\n  - |b\n    - c\n- d")).toBe("- a\n- |b\n  - c\n- d");
  });

  it("un-nests one level with Shift-Tab", () => {
    expect(run(outdentLines, "- a\n  - b\n    - [ ] c|")).toBe("- a\n  - b\n  - [ ] c|");
    expect(run(outdentLines, "- a\n  - [ ] |")).toBe("- a\n- [ ] |");
  });

  it("shifts plain lines by two spaces instead of letting Tab leave the editor", () => {
    expect(run(indentLines, "plain text|")).toBe("  plain text|");
    expect(run(outdentLines, "   plain text|")).toBe(" plain text|");
    expect(run(outdentLines, "plain text|")).toBe("plain text|");
  });

  it("works on plain textarea text too", () => {
    const text = "- [ ] a\n- [ ] b";
    expect(shiftText(text, text.length, text.length, 1)).toEqual({ text: "- [ ] a\n  - [ ] b", from: text.length + 2, to: text.length + 2 });
  });
});
