import { describe, expect, it } from "vitest";
import { validateSuggestion } from "../../src/server/triage";
import type { TriageInput } from "../../src/server/models";
import type { Tree } from "../../src/shared/paths";

const tree: Tree = {
  folders: [{ id: 1, parentId: null, name: "Work", position: 0 }],
  notes: [{ id: 5, folderId: 1, title: "Meetings" }],
};
const input: TriageInput = {
  text: "x",
  candidates: [{ noteId: 5, path: "Work/Meetings", excerpt: "" }],
  folders: [{ folderId: 1, path: "Work" }],
};
const s = (over: object) => ({ action: "none" as const, noteId: null, folderId: null, title: null, reason: "r", ...over });

describe("validateSuggestion", () => {
  it("accepts valid appends and new notes", () => {
    expect(validateSuggestion(s({ action: "append_to_note", noteId: 5 }), input, tree).action).toBe("append_to_note");
    expect(validateSuggestion(s({ action: "new_note", folderId: 1, title: "Ideas" }), input, tree)).toMatchObject({ action: "new_note", folderId: 1, title: "Ideas" });
  });

  it("rejects targets the model was not shown", () => {
    expect(validateSuggestion(s({ action: "append_to_note", noteId: 99 }), input, tree).action).toBe("none");
    expect(validateSuggestion(s({ action: "new_note", folderId: 42, title: "X" }), input, tree).action).toBe("none");
  });

  it("rejects invalid or taken titles", () => {
    expect(validateSuggestion(s({ action: "new_note", folderId: 1, title: "a/b" }), input, tree).action).toBe("none");
    expect(validateSuggestion(s({ action: "new_note", folderId: 1, title: "meetings" }), input, tree).action).toBe("none");
  });
});
