import { describe, expect, it } from "vitest";
import { findFolderByPath, isValidName, isWithin, linkTextFor, notePath, resolveLink, type Tree } from "../../src/shared/paths";

const tree: Tree = {
  folders: [
    { id: 1, parentId: null, name: "Work", position: 0 },
    { id: 2, parentId: 1, name: "Projects", position: 0 },
    { id: 3, parentId: null, name: "Home", position: 1 },
  ],
  notes: [
    { id: 10, folderId: 2, title: "Plan" },
    { id: 11, folderId: 3, title: "Plan" },
    { id: 12, folderId: null, title: "Unique" },
    { id: 13, folderId: null, title: "Plan" },
  ],
};

describe("paths", () => {
  it("builds note paths and finds folders", () => {
    expect(notePath(tree, tree.notes[0]!)).toBe("Work/Projects/Plan");
    expect(findFolderByPath(tree, "work/projects")).toBe(2);
    expect(findFolderByPath(tree, "")).toBeNull();
    expect(findFolderByPath(tree, "Nope")).toBeUndefined();
  });

  it("resolves bare, path, and rooted links", () => {
    expect(resolveLink(tree, "unique", 3)?.id).toBe(12);
    expect(resolveLink(tree, "Plan", 3)?.id).toBe(11);
    expect(resolveLink(tree, "Plan", 1)).toBeNull();
    expect(resolveLink(tree, "Work/Projects/Plan", null)?.id).toBe(10);
    expect(resolveLink(tree, "/Plan", 2)?.id).toBe(13);
    expect(resolveLink(tree, "Missing", null)).toBeNull();
  });

  it("chooses the shortest unambiguous link text", () => {
    expect(linkTextFor(tree, tree.notes[2]!, 1)).toBe("Unique");
    expect(linkTextFor(tree, tree.notes[0]!, 2)).toBe("Plan");
    expect(linkTextFor(tree, tree.notes[0]!, 3)).toBe("Work/Projects/Plan");
    expect(linkTextFor(tree, tree.notes[3]!, 3)).toBe("/Plan");
  });

  it("validates names and ancestry", () => {
    expect(isValidName("ok name")).toBe(true);
    expect(isValidName("a/b")).toBe(false);
    expect(isValidName("  ")).toBe(false);
    expect(isWithin(tree, 2, 1)).toBe(true);
    expect(isWithin(tree, 3, 1)).toBe(false);
  });
});
