import { describe, expect, it, vi } from "vitest";
import { fileInRandomInfo } from "../../src/web/api";
import { FakeModel, setup } from "../helpers";

describe("quick notes", () => {
  it("captures into the inbox and is searchable before filing", async () => {
    const { ctx, call } = setup();
    const q = await call("POST", "/api/quick-notes", { body: "buy oat milk" });
    expect(q.status).toBe(201);
    expect(q.json).toMatchObject({ status: "inbox", suggestion: null });
    expect((await call("POST", "/api/quick-notes", { body: " " })).status).toBe(400);
    await ctx.loop.tick();
    expect((await call("GET", "/api/search?q=oat")).json.hits[0]).toMatchObject({ noteId: q.json.id, kind: "quick", path: "Inbox" });
    expect((await call("GET", "/api/tree")).json.notes).toEqual([]);
  });

  it("stores a validated suggestion from triage using nearby notes", async () => {
    const llm = new FakeModel((input) => ({ action: "append_to_note", noteId: input.candidates[0]!.noteId, folderId: null, title: null, reason: "groceries" }));
    const { ctx, call } = setup(llm);
    const list = (await call("POST", "/api/notes", { title: "Groceries", body: "- milk\n- bread" })).json;
    await call("POST", "/api/quick-notes", { body: "buy milk and bread" });
    await ctx.loop.tick();
    expect(llm.triageCalls[0]!.candidates.map((c) => c.noteId)).toContain(list.id);
    const [item] = (await call("GET", "/api/quick-notes")).json.items;
    expect(item.suggestion).toMatchObject({ action: "append_to_note", noteId: list.id, notePath: "Groceries", reason: "groceries" });
    await ctx.loop.tick();
    expect(llm.triageCalls).toHaveLength(1);
  });

  it("discards suggestions that point outside the candidates", async () => {
    const llm = new FakeModel(() => ({ action: "append_to_note", noteId: 9999, folderId: null, title: null, reason: "" }));
    const { ctx, call } = setup(llm);
    await call("POST", "/api/quick-notes", { body: "random thought" });
    await ctx.loop.tick();
    expect((await call("GET", "/api/quick-notes")).json.items[0].suggestion.action).toBe("none");
  });

  it("accepting an append moves the text and removes the quick note from the index", async () => {
    const llm = new FakeModel((input) => ({ action: "append_to_note", noteId: input.candidates[0]!.noteId, folderId: null, title: null, reason: "" }));
    const { ctx, call } = setup(llm);
    const target = (await call("POST", "/api/notes", { title: "Ideas", body: "first idea" })).json;
    const q = (await call("POST", "/api/quick-notes", { body: "second idea" })).json;
    await ctx.loop.tick();
    const res = await call("POST", `/api/quick-notes/${q.id}/accept`);
    expect(res.json.action).toBe("append_to_note");
    expect(res.json.note.body).toBe("first idea\n\nsecond idea");
    expect((await call("GET", "/api/quick-notes")).json.items).toEqual([]);
    expect(ctx.storage.getRecord(q.id)).toMatchObject({ quick_status: "filed", filed_into_note_id: target.id });
    await ctx.loop.tick();
    const hits = (await call("GET", "/api/search?q=second")).json.hits;
    expect(hits.map((h: any) => h.noteId)).toEqual([target.id]);
  });

  it("accepting a new note keeps the same id and gives it a folder and title", async () => {
    const llm = new FakeModel((input) => ({ action: "new_note", noteId: null, folderId: input.folders[0]!.folderId, title: "Trip", reason: "" }));
    const { ctx, call } = setup(llm);
    const f = (await call("POST", "/api/folders", { name: "Travel" })).json;
    const q = (await call("POST", "/api/quick-notes", { body: "book flights" })).json;
    await ctx.loop.tick();
    const res = await call("POST", `/api/quick-notes/${q.id}/accept`);
    expect(res.json.note).toMatchObject({ id: q.id, kind: "note", folderId: f.id, title: "Trip", path: "Travel/Trip" });
    expect((await call("GET", "/api/tree")).json.notes).toEqual([{ id: q.id, folderId: f.id, title: "Trip" }]);
  });

  it("files unclassified captures into Random Info with their original Markdown and unique titles", async () => {
    const { ctx, call } = setup();
    const body = "- [ ] Pool hours\n\nOpen daily from 7am to 8pm.";
    const first = (await call("POST", "/api/quick-notes", { body })).json;
    const second = (await call("POST", "/api/quick-notes", { body: "# Pool hours\n\nLast entry at 7:30pm." })).json;
    const target = { action: "random_info" };
    expect((await call("GET", "/api/tree")).json.folders).toEqual([]);
    await ctx.loop.tick();

    const saved = await call("POST", `/api/quick-notes/${first.id}/accept`, target);
    expect(saved.status).toBe(200);
    expect(saved.json.note).toMatchObject({ id: first.id, kind: "note", path: "Random Info/Pool hours", body });
    expect((await call("POST", `/api/quick-notes/${first.id}/accept`, target)).status).toBe(404);

    await call("POST", `/api/quick-notes/${second.id}/dismiss`);
    const another = await call("POST", `/api/quick-notes/${second.id}/accept`, target);
    expect(another.json.note).toMatchObject({ id: second.id, folderId: saved.json.note.folderId, path: "Random Info/Pool hours (2)" });
    expect((await call("GET", "/api/tree")).json.folders).toMatchObject([{ name: "Random Info", parentId: null }]);
    expect((await call("GET", "/api/quick-notes")).json.items).toEqual([]);
    await ctx.loop.tick();
    expect((await call("GET", "/api/search?q=daily")).json.hits[0]).toMatchObject({ noteId: first.id, kind: "note", path: "Random Info/Pool hours" });
  });

  it("files into Random Info when the running server rejects the new action", async () => {
    const { app, call } = setup();
    const first = (await call("POST", "/api/quick-notes", { body: "- [ ] Pool hours\n\nOpen from 7am." })).json;
    const second = (await call("POST", "/api/quick-notes", { body: "# Pool hours\n\nCloses at 8pm." })).json;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (path, init) => {
      if (typeof init?.body === "string" && JSON.parse(init.body).action === "random_info") {
        return Response.json({ error: "invalid_request", message: "Invalid discriminator value. Expected 'append_to_note' | 'new_note' | 'make_reminder'" }, { status: 400 });
      }
      return app.request(String(path), init);
    });

    try {
      const [saved, another] = await Promise.all([fileInRandomInfo(first), fileInRandomInfo(second)]);
      expect(saved).toMatchObject({ id: first.id, body: first.body });
      expect(another).toMatchObject({ id: second.id, body: second.body, folderId: saved?.folderId });
      expect([saved?.path, another?.path].sort()).toEqual(["Random Info/Pool hours", "Random Info/Pool hours (2)"]);
      expect((await call("GET", "/api/tree")).json.folders).toMatchObject([{ name: "Random Info", parentId: null }]);
      expect((await call("GET", "/api/quick-notes")).json.items).toEqual([]);
    } finally {
      fetch.mockRestore();
    }
  });

  it("re-checks the target on accept", async () => {
    const llm = new FakeModel((input) => ({ action: "append_to_note", noteId: input.candidates[0]!.noteId, folderId: null, title: null, reason: "" }));
    const { ctx, call } = setup(llm);
    const target = (await call("POST", "/api/notes", { title: "Soon gone", body: "note text" })).json;
    const q = (await call("POST", "/api/quick-notes", { body: "note text more" })).json;
    await ctx.loop.tick();
    await call("DELETE", `/api/notes/${target.id}`);
    expect((await call("POST", `/api/quick-notes/${q.id}/accept`)).json.error).toBe("target_gone");
  });

  it("dismisses and supports manual filing", async () => {
    const { call } = setup();
    const target = (await call("POST", "/api/notes", { title: "Log" })).json;
    const q = (await call("POST", "/api/quick-notes", { body: "entry" })).json;
    expect((await call("POST", `/api/quick-notes/${q.id}/accept`)).json.error).toBe("no_suggestion");
    expect((await call("POST", `/api/quick-notes/${q.id}/dismiss`)).json.status).toBe("dismissed");
    expect((await call("GET", "/api/quick-notes")).json.items).toHaveLength(1);
    const res = await call("POST", `/api/quick-notes/${q.id}/accept`, { action: "append_to_note", noteId: target.id });
    expect(res.json.note.body).toBe("entry");
    expect((await call("POST", `/api/quick-notes/${q.id}/dismiss`)).status).toBe(404);
  });
});
