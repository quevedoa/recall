import { describe, expect, it } from "vitest";
import { mergeNoteBody } from "../../src/web/note-merge";

describe("mergeNoteBody", () => {
  it("refreshes a clean draft after any server edit", () => {
    expect(mergeNoteBody("old body", "old body", "rewritten body")).toBe("rewritten body");
  });

  it("applies all local edits and retains the exact appended suffix", () => {
    expect(mergeNoteBody("One\n\nTwo", "Revised two\n\nMy addition", "One\n\nTwo\n\nServer addition\n"))
      .toBe("Revised two\n\nMy addition\n\nServer addition\n");
  });

  it("handles an empty base, a fully deleted local body, and a separator-free append", () => {
    expect(mergeNoteBody("", "mine", "theirs")).toBe("minetheirs");
    expect(mergeNoteBody("base", "", "base! ")).toBe("! ");
    expect(mergeNoteBody("base", "new base", "base!")).toBe("new base!");
  });

  it("retains local edits when the server body is unchanged", () => {
    expect(mergeNoteBody("base", "my rewrite", "base")).toBe("my rewrite");
  });

  it("recognizes edits already saved on the server", () => {
    expect(mergeNoteBody("base", "base + edit", "base + edit")).toBe("base + edit");
  });

  it("reports a conflict if the server rewrote or removed existing text", () => {
    expect(mergeNoteBody("base", "my rewrite", "server rewrite")).toBeNull();
    expect(mergeNoteBody("base", "base + edit", "bas")).toBeNull();
  });
});
