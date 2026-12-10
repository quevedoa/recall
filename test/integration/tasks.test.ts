import { describe, expect, it } from "vitest";
import { setup } from "../helpers";

const open = (tasks: any[], column: string) => tasks.filter((t) => !t.done && t.column === column).map((t) => t.title);

describe("tasks", () => {
  it("adds tasks to the end of a column, or at an index", async () => {
    const { call } = setup();
    expect((await call("POST", "/api/tasks", { title: " Write report " })).json).toMatchObject({ title: "Write report", column: "current", done: false });
    await call("POST", "/api/tasks", { title: "Call bank", column: "current" });
    await call("POST", "/api/tasks", { title: "First", column: "current", index: 0 });
    await call("POST", "/api/tasks", { title: "Someday", column: "backlog" });
    const { tasks } = (await call("GET", "/api/tasks")).json;
    expect(open(tasks, "current")).toEqual(["First", "Write report", "Call bank"]);
    expect(open(tasks, "backlog")).toEqual(["Someday"]);
  });

  it("rejects empty titles and unknown columns", async () => {
    const { call } = setup();
    expect((await call("POST", "/api/tasks", { title: "  " })).status).toBe(400);
    expect((await call("POST", "/api/tasks", { title: "x", column: "urgent" })).status).toBe(400);
    expect((await call("PATCH", "/api/tasks/99", { title: "x" })).status).toBe(404);
  });

  it("moves tasks between columns and reorders within one", async () => {
    const { call } = setup();
    const a = (await call("POST", "/api/tasks", { title: "A", column: "high" })).json;
    const b = (await call("POST", "/api/tasks", { title: "B", column: "high" })).json;
    const c = (await call("POST", "/api/tasks", { title: "C", column: "low" })).json;
    await call("PATCH", `/api/tasks/${b.id}`, { index: 0 });
    await call("PATCH", `/api/tasks/${c.id}`, { column: "high", index: 1 });
    await call("PATCH", `/api/tasks/${a.id}`, { column: "medium" });
    const { tasks } = (await call("GET", "/api/tasks")).json;
    expect(open(tasks, "high")).toEqual(["B", "C"]);
    expect(open(tasks, "medium")).toEqual(["A"]);
    expect(open(tasks, "low")).toEqual([]);
  });

  it("sends tasks to done and restores them to the end of their column", async () => {
    const { call } = setup();
    const a = (await call("POST", "/api/tasks", { title: "A", column: "medium" })).json;
    await call("POST", "/api/tasks", { title: "B", column: "medium" });
    const done = (await call("PATCH", `/api/tasks/${a.id}`, { done: true })).json;
    expect(done).toMatchObject({ done: true, column: "medium" });
    expect(done.doneAt).toEqual(expect.any(Number));
    let { tasks } = (await call("GET", "/api/tasks")).json;
    expect(open(tasks, "medium")).toEqual(["B"]);
    expect(tasks.at(-1)).toMatchObject({ id: a.id, done: true });
    await call("PATCH", `/api/tasks/${a.id}`, { done: false });
    ({ tasks } = (await call("GET", "/api/tasks")).json);
    expect(open(tasks, "medium")).toEqual(["B", "A"]);
    expect(tasks.find((t: any) => t.id === a.id).doneAt).toBeNull();
  });

  it("renames and deletes tasks", async () => {
    const { call } = setup();
    const a = (await call("POST", "/api/tasks", { title: "Draft" })).json;
    expect((await call("PATCH", `/api/tasks/${a.id}`, { title: "Final" })).json.title).toBe("Final");
    expect((await call("DELETE", `/api/tasks/${a.id}`)).status).toBe(204);
    expect((await call("GET", "/api/tasks")).json.tasks).toEqual([]);
    expect((await call("DELETE", `/api/tasks/${a.id}`)).status).toBe(404);
  });
});

describe("links in tasks", () => {
  it("keeps [[links]] in task titles pointing at a note after it is renamed or moved", async () => {
    const { call } = setup();
    const note = (await call("POST", "/api/notes", { title: "Plan" })).json;
    await call("POST", "/api/notes", { title: "Other" });
    await call("POST", "/api/tasks", { title: "Read [[Plan]] and [[plan|the plan]], not [[Other]] or [[Nowhere]]" });
    await call("PUT", `/api/notes/${note.id}`, { version: note.version, title: "Roadmap" });
    const title = (await call("GET", "/api/tasks")).json.tasks[0].title;
    expect(title).toBe("Read [[Roadmap]] and [[Roadmap|the plan]], not [[Other]] or [[Nowhere]]");
    const folder = (await call("POST", "/api/folders", { name: "Work" })).json;
    const moved = (await call("GET", `/api/notes/${note.id}`)).json;
    await call("PUT", `/api/notes/${note.id}`, { version: moved.version, folderId: folder.id });
    // A unique title still resolves from anywhere, so the link text stays short.
    expect((await call("GET", "/api/tasks")).json.tasks[0].title).toBe(title);
  });

  it("rewrites a folder-qualified link when the folder is renamed", async () => {
    const { call } = setup();
    const work = (await call("POST", "/api/folders", { name: "Work" })).json;
    const home = (await call("POST", "/api/folders", { name: "Home" })).json;
    await call("POST", "/api/notes", { title: "Plan", folderId: work.id });
    await call("POST", "/api/notes", { title: "Plan", folderId: home.id });
    await call("POST", "/api/tasks", { title: "See [[Work/Plan]]" });
    await call("PATCH", `/api/folders/${work.id}`, { name: "Job" });
    expect((await call("GET", "/api/tasks")).json.tasks[0].title).toBe("See [[Job/Plan]]");
  });
});
