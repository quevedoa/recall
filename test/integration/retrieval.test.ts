import { describe, expect, it, vi } from "vitest";
import { HashEmbedder } from "../../src/server/models/local";
import { setup } from "../helpers";

/** The local embedder, with a switch to make query embedding fail like an unreachable provider. */
class FlakyEmbedder extends HashEmbedder {
  down = false;
  override async embed(texts: string[]): Promise<Float32Array[]> {
    if (this.down) throw new Error("embedding provider unreachable");
    return super.embed(texts);
  }
}

describe("hybrid search", () => {
  it("returns chunks with folder path, title, heading and section text from the Ask retrieval", async () => {
    const { ctx, call } = setup();
    const kitchen = (await call("POST", "/api/folders", { name: "Kitchen" })).json;
    const gear = (await call("POST", "/api/folders", { name: "Gear", parentId: kitchen.id })).json;
    const coffee = (await call("POST", "/api/notes", { title: "Coffee", folderId: gear.id, body: "# Brewing\nUse a burr grinder for espresso." })).json;
    const top = (await call("POST", "/api/notes", { title: "Shopping", body: "Buy espresso beans." })).json;
    const quick = (await call("POST", "/api/quick-notes", { body: "espresso machine descaling on friday" })).json;
    await call("POST", "/api/notes", { title: "Taxes", body: "File before April." });
    await ctx.loop.tick();

    const res = await call("GET", "/api/search?q=espresso&mode=hybrid");
    expect(res.status).toBe(200);
    expect(res.json.mode).toBe("hybrid");
    const byNote = new Map(res.json.hits.map((h: any) => [h.noteId, h]));
    expect(byNote.get(coffee.id)).toEqual({
      noteId: coffee.id,
      kind: "note",
      folderPath: "Kitchen/Gear",
      title: "Coffee",
      heading: "Brewing",
      text: "# Brewing\nUse a burr grinder for espresso.",
    });
    expect(byNote.get(top.id)).toMatchObject({ kind: "note", folderPath: "", title: "Shopping", heading: "", text: "Buy espresso beans." });
    expect(byNote.get(quick.id)).toMatchObject({ kind: "quick", folderPath: null, title: null, text: "espresso machine descaling on friday" });
    // The vector leg has no relevance cutoff, so an unrelated note can fill a spare slot, but only after the matches.
    expect(res.json.hits.slice(0, 3).map((h: any) => h.noteId).sort()).toEqual([coffee.id, top.id, quick.id].sort());

    expect((await call("GET", "/api/search?q=&mode=hybrid")).json).toEqual({ mode: "hybrid", hits: [] });
  });

  it("keeps at most two chunks per note and honours the limit", async () => {
    const { ctx, call } = setup();
    const sections = ["One", "Two", "Three", "Four", "Five"].map((h) => `# ${h}\nespresso notes, part ${h}`).join("\n");
    const big = (await call("POST", "/api/notes", { title: "Big", body: sections })).json;
    const small = (await call("POST", "/api/notes", { title: "Small", body: "espresso once" })).json;
    const other = (await call("POST", "/api/notes", { title: "Other", body: "more espresso" })).json;
    await ctx.loop.tick();

    const hits = (await call("GET", "/api/search?q=espresso&mode=hybrid")).json.hits as any[];
    expect(hits.filter((h) => h.noteId === big.id)).toHaveLength(2);
    expect(hits.map((h) => h.noteId)).toEqual(expect.arrayContaining([small.id, other.id]));
    expect(hits).toHaveLength(4);

    expect((await call("GET", "/api/search?q=espresso&mode=hybrid&limit=1")).json.hits).toHaveLength(1);
    expect((await call("GET", "/api/search?q=espresso&mode=hybrid&limit=31")).status).toBe(400);
    expect((await call("GET", "/api/search?q=espresso&mode=hybrid&limit=0")).status).toBe(400);
    expect((await call("GET", "/api/search?q=espresso&mode=semantic")).status).toBe(400);
  });

  it("falls back to full-text ranking when the embedder fails", async () => {
    const embedder = new FlakyEmbedder();
    const { ctx, call } = setup(undefined, embedder);
    const n = (await call("POST", "/api/notes", { title: "Pool", body: "# Hours\nOpen daily from 7am.\n# Rules\nNo diving, open water rules." })).json;
    await call("POST", "/api/notes", { title: "Taxes", body: "File before April." });
    await ctx.loop.tick();

    embedder.down = true;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await call("GET", "/api/search?q=when%20is%20it%20open&mode=hybrid");
      expect(res.status).toBe(200);
      expect(res.json.mode).toBe("keyword");
      expect(res.json.hits).toHaveLength(2);
      expect(res.json.hits.map((h: any) => [h.noteId, h.heading]).sort()).toEqual([
        [n.id, "Hours"],
        [n.id, "Rules"],
      ]);
      expect(res.json.hits[0]).toHaveProperty("text");
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("leaves the default keyword search unchanged", async () => {
    const { ctx, call } = setup();
    await call("POST", "/api/notes", { title: "Coffee", body: "espresso" });
    await ctx.loop.tick();
    const res = (await call("GET", "/api/search?q=espresso")).json;
    expect(Object.keys(res)).toEqual(["hits"]);
    expect(res.hits[0]).toHaveProperty("snippetHtml");
  });
});

describe("batch note read", () => {
  it("returns notes in the requested order with link-style folder paths, skipping missing ids", async () => {
    const { ctx, call } = setup();
    const work = (await call("POST", "/api/folders", { name: "Work" })).json;
    const sub = (await call("POST", "/api/folders", { name: "Sub", parentId: work.id })).json;
    const a = (await call("POST", "/api/notes", { title: "A", folderId: sub.id, body: "alpha" })).json;
    const b = (await call("POST", "/api/notes", { title: "B", body: "beta" })).json;
    const q = (await call("POST", "/api/quick-notes", { body: "captured" })).json;
    const filed = (await call("POST", "/api/quick-notes", { body: "gone into B" })).json;
    await ctx.loop.tick();
    await call("POST", `/api/quick-notes/${filed.id}/accept`, { action: "append_to_note", noteId: b.id });
    const bNow = (await call("GET", `/api/notes/${b.id}`)).json;

    const res = await call("GET", `/api/notes?ids=${b.id},999,${a.id},${filed.id},${q.id},${a.id}`);
    expect(res.status).toBe(200);
    expect(res.json).toEqual([
      { id: b.id, kind: "note", title: "B", folderPath: "", body: "beta\n\ngone into B", updatedAt: bNow.updatedAt },
      { id: a.id, kind: "note", title: "A", folderPath: "Work/Sub", body: "alpha", updatedAt: a.updatedAt },
      { id: q.id, kind: "quick", title: null, folderPath: null, body: "captured", updatedAt: q.updatedAt },
    ]);
    expect((await call("GET", "/api/notes?ids=998,999")).json).toEqual([]);
  });

  it("validates the id list", async () => {
    const { call } = setup();
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1).join(",");
    expect((await call("GET", `/api/notes?ids=${ids(20)}`)).status).toBe(200);
    expect((await call("GET", `/api/notes?ids=${ids(21)}`)).status).toBe(400);
    expect((await call("GET", "/api/notes")).status).toBe(400);
    expect((await call("GET", "/api/notes?ids=")).status).toBe(400);
    expect((await call("GET", "/api/notes?ids=1,x")).status).toBe(400);
    expect((await call("GET", "/api/notes?ids=1,-2")).status).toBe(400);
  });
});
