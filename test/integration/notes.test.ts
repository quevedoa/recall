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

  it("lists versions in the tree when asked", async () => {
    const { call } = setup();
    const n = (await call("POST", "/api/notes", { title: "V" })).json;
    await call("PUT", `/api/notes/${n.id}`, { version: 1, body: "one" });
    const tree = (await call("GET", "/api/tree?versions=1")).json;
    expect(tree.notes).toEqual([{ id: n.id, folderId: null, title: "V", version: 2, updatedAt: expect.any(Number) }]);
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

  describe("append", () => {
    const append = (call: ReturnType<typeof setup>["call"], id: number, payload: unknown) => call("POST", `/api/notes/${id}/append`, payload);

    it("appends to an empty note without a separator", async () => {
      const { call } = setup();
      const n = (await call("POST", "/api/notes", { title: "Empty" })).json;
      const res = await append(call, n.id, { text: "first line" });
      expect(res.status).toBe(200);
      expect(res.json).toEqual((await call("GET", `/api/notes/${n.id}`)).json);
      expect(res.json).toMatchObject({ id: n.id, body: "first line", version: 2 });
    });

    it("adds one newline after a trailing newline and a blank line otherwise", async () => {
      const { call } = setup();
      const nl = (await call("POST", "/api/notes", { title: "NL", body: "one\n" })).json;
      expect((await append(call, nl.id, { text: "two" })).json.body).toBe("one\n\ntwo");
      const bare = (await call("POST", "/api/notes", { title: "Bare", body: "one" })).json;
      expect((await append(call, bare.id, { text: "two" })).json.body).toBe("one\n\ntwo");
      expect((await append(call, bare.id, { text: " three", separator: "none" })).json.body).toBe("one\n\ntwo three");
    });

    it("bumps the version and updated_at so a stale save conflicts and the note is reindexed", async () => {
      const { ctx, call } = setup();
      const n = (await call("POST", "/api/notes", { title: "V", body: "start" })).json;
      await ctx.loop.tick();
      const res = (await append(call, n.id, { text: "zebracorn" })).json;
      expect(res.version).toBe(2);
      expect(res.updatedAt).toBeGreaterThan(n.updatedAt);
      expect((await append(call, n.id, { text: "more" })).json.version).toBe(3);
      expect((await call("PUT", `/api/notes/${n.id}`, { version: 1, body: "x" })).status).toBe(409);
      await ctx.loop.tick();
      expect((await call("GET", "/api/search?q=zebracorn")).json.hits[0]).toMatchObject({ noteId: n.id });
    });

    it("turns links in the appended text into backlinks", async () => {
      const { call } = setup();
      const a = (await call("POST", "/api/notes", { title: "A", body: "intro" })).json;
      const b = (await call("POST", "/api/notes", { title: "B" })).json;
      expect((await call("GET", `/api/notes/${b.id}`)).json.backlinks).toEqual([]);
      await append(call, a.id, { text: "see [[B]]" });
      expect((await call("GET", `/api/notes/${b.id}`)).json.backlinks).toEqual([{ id: a.id, kind: "note", title: "A", path: "A" }]);
    });

    it("404s for a missing note or a quick note and 400s for blank text", async () => {
      const { call } = setup();
      const q = (await call("POST", "/api/quick-notes", { body: "captured" })).json;
      const res = await append(call, q.id, { text: "more" });
      expect(res.status).toBe(404);
      expect(res.json.error).toBe("note_not_found");
      expect((await call("GET", `/api/quick-notes`)).json.items[0].body).toBe("captured");
      expect((await append(call, 999, { text: "more" })).status).toBe(404);
      const n = (await call("POST", "/api/notes", { title: "N" })).json;
      expect((await append(call, n.id, { text: "  \n " })).status).toBe(400);
      expect((await append(call, n.id, {})).status).toBe(400);
      expect((await append(call, n.id, { text: "x", separator: "comma" })).status).toBe(400);
      expect((await call("GET", `/api/notes/${n.id}`)).json.version).toBe(1);
    });
  });

  it("validates input and ids", async () => {
    const { call } = setup();
    expect((await call("GET", "/api/notes/abc")).status).toBe(400);
    expect((await call("GET", "/api/notes/999")).status).toBe(404);
    expect((await call("PUT", "/api/notes/1", { body: "x" })).status).toBe(400);
    expect((await call("GET", "/api/nope")).status).toBe(404);
  });
});
