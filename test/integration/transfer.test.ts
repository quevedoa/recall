import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { backup, exportMarkdown, importMarkdown } from "../../src/server/transfer";
import { setup } from "../helpers";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "recall-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("export and import", () => {
  it("round-trips folders, notes and the inbox through markdown files", async () => {
    const { ctx, call } = setup();
    const f = (await call("POST", "/api/folders", { name: "Work" })).json;
    const sub = (await call("POST", "/api/folders", { name: "Deep", parentId: f.id })).json;
    await call("POST", "/api/notes", { title: "Plan", folderId: sub.id, body: "# Plan\n[[Top]]" });
    await call("POST", "/api/notes", { title: "Top", body: "top" });
    await call("POST", "/api/quick-notes", { body: "loose thought" });

    const dir = tmp();
    expect(exportMarkdown(ctx.storage, dir)).toBe(3);
    expect(readFileSync(join(dir, "Work", "Deep", "Plan.md"), "utf8")).toBe("# Plan\n[[Top]]");

    const other = setup();
    expect(importMarkdown(other.ctx.storage, dir)).toEqual({ imported: 3, skipped: [] });
    const tree = other.ctx.storage.getTree();
    expect(tree.folders.map((x) => x.name).sort()).toEqual(["Deep", "Work"]);
    expect(other.ctx.storage.listInbox()[0]!.body).toBe("loose thought");
    const plan = tree.notes.find((n) => n.title === "Plan")!;
    const top = tree.notes.find((n) => n.title === "Top")!;
    expect(other.ctx.storage.getNote(top.id).backlinks.map((b) => b.id)).toEqual([plan.id]);
    expect(importMarkdown(other.ctx.storage, dir).skipped).toHaveLength(2);
  });
});

describe("backup", () => {
  it("writes a consistent copy of the database", async () => {
    const { ctx, call } = setup();
    await call("POST", "/api/notes", { title: "Keep", body: "safe" });
    const dest = join(tmp(), "backup.db");
    await backup(ctx.db, dest);
    const copy = new Database(dest, { readonly: true });
    expect(copy.prepare("SELECT title, body_md FROM notes").get()).toEqual({ title: "Keep", body_md: "safe" });
    copy.close();
  });
});
