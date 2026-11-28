import { describe, expect, it } from "vitest";
import { setup } from "../helpers";

describe("folders", () => {
  it("creates nested folders and enforces sibling-unique names", async () => {
    const { call } = setup();
    const work = (await call("POST", "/api/folders", { name: "Work" })).json;
    expect((await call("POST", "/api/folders", { name: "work" })).status).toBe(409);
    const sub = await call("POST", "/api/folders", { name: "Work", parentId: work.id });
    expect(sub.status).toBe(201);
    const tree = (await call("GET", "/api/tree")).json;
    expect(tree.folders).toHaveLength(2);
  });

  it("refuses to move a folder into its own descendant", async () => {
    const { call } = setup();
    const a = (await call("POST", "/api/folders", { name: "A" })).json;
    const b = (await call("POST", "/api/folders", { name: "B", parentId: a.id })).json;
    expect((await call("PATCH", `/api/folders/${a.id}`, { parentId: b.id })).json.error).toBe("invalid_move");
    expect((await call("PATCH", `/api/folders/${b.id}`, { parentId: null })).status).toBe(200);
  });

  it("asks for confirmation before deleting a non-empty folder", async () => {
    const { call } = setup();
    const f = (await call("POST", "/api/folders", { name: "F" })).json;
    const n = (await call("POST", "/api/notes", { title: "N", folderId: f.id })).json;
    const refused = await call("DELETE", `/api/folders/${f.id}`);
    expect(refused.status).toBe(409);
    expect(refused.json.details).toEqual({ folders: 0, notes: 1 });
    expect((await call("DELETE", `/api/folders/${f.id}?confirm=true`)).status).toBe(204);
    expect((await call("GET", `/api/notes/${n.id}`)).status).toBe(404);
  });
});

describe("notes", () => {
  it("creates, reads and lists notes without bodies in the tree", async () => {
    const { call } = setup();
    const created = await call("POST", "/api/notes", { title: "Hello", body: "# Hi" });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ title: "Hello", body: "# Hi", version: 1, path: "Hello" });
    const tree = (await call("GET", "/api/tree")).json;
    expect(tree.notes).toEqual([{ id: created.json.id, folderId: null, title: "Hello" }]);
    expect((await call("POST", "/api/notes", { title: "hello" })).status).toBe(409);
    expect((await call("POST", "/api/notes", { title: "bad/title" })).status).toBe(400);
  });

  it("rejects a save based on a stale version", async () => {
    const { call } = setup();
    const n = (await call("POST", "/api/notes", { title: "V" })).json;
    const first = await call("PUT", `/api/notes/${n.id}`, { version: 1, body: "one" });
    expect(first.json.version).toBe(2);
    const stale = await call("PUT", `/api/notes/${n.id}`, { version: 1, body: "two" });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("version_conflict");
    expect(stale.json.details.note.body).toBe("one");
  });

  it("tracks backlinks and resolves links to notes created later", async () => {
    const { call } = setup();
    const a = (await call("POST", "/api/notes", { title: "A", body: "see [[B]]" })).json;
    const b = (await call("POST", "/api/notes", { title: "B" })).json;
    const got = (await call("GET", `/api/notes/${b.id}`)).json;
    expect(got.backlinks).toEqual([{ id: a.id, kind: "note", title: "A", path: "A" }]);
  });

  it("rewrites incoming links when a note is renamed or moved", async () => {
    const { call } = setup();
    const target = (await call("POST", "/api/notes", { title: "Target" })).json;
    const src = (await call("POST", "/api/notes", { title: "Src", body: "a [[Target]] b [[target|label]]" })).json;
    await call("PUT", `/api/notes/${target.id}`, { version: 1, title: "Renamed" });
    let body = (await call("GET", `/api/notes/${src.id}`)).json;
    expect(body.body).toBe("a [[Renamed]] b [[Renamed|label]]");
    expect(body.version).toBe(2);

    const folder = (await call("POST", "/api/folders", { name: "Box" })).json;
    await call("POST", "/api/notes", { title: "Renamed", folderId: null, body: "" }).then((r) => expect(r.status).toBe(409));
    await call("POST", "/api/notes", { title: "Renamed", folderId: folder.id });
    const t = (await call("GET", `/api/notes/${target.id}`)).json;
    await call("PUT", `/api/notes/${target.id}`, { version: t.version, folderId: folder.id }).then((r) => expect(r.status).toBe(409));

    const other = (await call("POST", "/api/folders", { name: "Other" })).json;
    await call("PUT", `/api/notes/${target.id}`, { version: t.version, folderId: other.id });
    body = (await call("GET", `/api/notes/${src.id}`)).json;
    expect(body.body).toBe("a [[Other/Renamed]] b [[Other/Renamed|label]]");

    await call("PATCH", `/api/folders/${other.id}`, { name: "Elsewhere" });
    body = (await call("GET", `/api/notes/${src.id}`)).json;
    expect(body.body).toBe("a [[Elsewhere/Renamed]] b [[Elsewhere/Renamed|label]]");
    expect((await call("GET", `/api/notes/${target.id}`)).json.backlinks).toHaveLength(1);
  });

  it("deletes notes and leaves dangling links in place", async () => {
    const { call } = setup();
    const a = (await call("POST", "/api/notes", { title: "A" })).json;
    const b = (await call("POST", "/api/notes", { title: "B", body: "[[A]]" })).json;
    expect((await call("DELETE", `/api/notes/${a.id}`)).status).toBe(204);
    expect((await call("GET", `/api/notes/${b.id}`)).json.body).toBe("[[A]]");
    const again = (await call("POST", "/api/notes", { title: "A" })).json;
    expect((await call("GET", `/api/notes/${again.id}`)).json.backlinks).toHaveLength(1);
  });

  it("validates input and ids", async () => {
    const { call } = setup();
    expect((await call("GET", "/api/notes/abc")).status).toBe(400);
    expect((await call("GET", "/api/notes/999")).status).toBe(404);
    expect((await call("PUT", "/api/notes/1", { body: "x" })).status).toBe(400);
    expect((await call("GET", "/api/nope")).status).toBe(404);
  });
});
