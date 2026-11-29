import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type StateCommand } from "@codemirror/state";
import { indentListItem, outdentListItem } from "../../src/web/lists";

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
    expect(run(indentListItem, "- [ ] buy food\n- [ ] |")).toBe("- [ ] buy food\n  - [ ] |");
  });

  it("nests bullets and numbered items by the parent's marker width", () => {
    expect(run(indentListItem, "- a\n- b|")).toBe("- a\n  - b|");
    expect(run(indentListItem, "1. a\n2. b|")).toBe("1. a\n   2. b|");
  });

  it("does nothing (but keeps the key) for the first item or one already nested", () => {
    expect(run(indentListItem, "- [ ] |only")).toBe("- [ ] |only");
    expect(run(indentListItem, "- a\n  - b|")).toBe("- a\n  - b|");
  });

  it("can nest a second sub-item deeper under the first", () => {
    expect(run(indentListItem, "- a\n  - b\n  - c|")).toBe("- a\n  - b\n    - c|");
  });

  it("moves sub-items along with their parent", () => {
    expect(run(indentListItem, "- a\n- |b\n  - c\n- d")).toBe("- a\n  - |b\n    - c\n- d");
    expect(run(outdentListItem, "- a\n  - |b\n    - c\n- d")).toBe("- a\n- |b\n  - c\n- d");
  });

  it("un-nests one level with Shift-Tab", () => {
    expect(run(outdentListItem, "- a\n  - b\n    - [ ] c|")).toBe("- a\n  - b\n  - [ ] c|");
    expect(run(outdentListItem, "- a\n  - [ ] |")).toBe("- a\n- [ ] |");
  });

  it("leaves Tab alone outside lists", () => {
    expect(run(indentListItem, "plain text|")).toBeNull();
    expect(run(outdentListItem, "plain text|")).toBeNull();
  });
});
