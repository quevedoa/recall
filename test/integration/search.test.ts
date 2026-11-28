import { describe, expect, it } from "vitest";
import { FakeModel, setup } from "../helpers";

describe("keyword search", () => {
  it("finds titles and text after indexing, with escaped highlighted snippets", async () => {
    const { ctx, call } = setup();
    const f = (await call("POST", "/api/folders", { name: "Kitchen" })).json;
    const n = (await call("POST", "/api/notes", { title: "Coffee", folderId: f.id, body: "# Brewing\nUse a <b>burr</b> grinder for espresso." })).json;
    await call("POST", "/api/notes", { title: "Taxes", body: "File before April." });
    await ctx.loop.tick();

    const hits = (await call("GET", "/api/search?q=grind")).json.hits;
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ noteId: n.id, path: "Kitchen/Coffee", heading: "Brewing" });
    expect(hits[0].snippetHtml).toContain("<mark>grinder</mark>");
    expect(hits[0].snippetHtml).toContain("&#60;b&#62;");
    expect((await call("GET", "/api/search?q=coffee")).json.hits[0].noteId).toBe(n.id);
    expect((await call("GET", "/api/search?q=")).json.hits).toEqual([]);
  });

  it("reindexes only changed notes and keeps unchanged embeddings", async () => {
    const { ctx, call } = setup();
    const n = (await call("POST", "/api/notes", { title: "N", body: "# One\nalpha\n# Two\nbeta" })).json;
    await ctx.loop.tick();
    const before = ctx.db.prepare("SELECT hash, embedding FROM chunks WHERE note_id = ? ORDER BY position").all(n.id) as any[];
    await call("PUT", `/api/notes/${n.id}`, { version: 1, body: "# One\nalpha\n# Two\ngamma" });
    expect(ctx.indexer.reindexPending()).toBe(1);
    expect(ctx.indexer.reindexPending()).toBe(0);
    const after = ctx.db.prepare("SELECT hash, embedding FROM chunks WHERE note_id = ? ORDER BY position").all(n.id) as any[];
    expect(after[0].embedding).toEqual(before[0].embedding);
    expect(after[1].embedding).toBeNull();
    expect((await call("GET", "/api/search?q=gamma")).json.hits).toHaveLength(1);
    expect((await call("GET", "/api/search?q=beta")).json.hits).toHaveLength(0);
  });

  it("drops index rows when notes are deleted", async () => {
    const { ctx, call } = setup();
    const n = (await call("POST", "/api/notes", { title: "Gone", body: "zebra" })).json;
    await ctx.loop.tick();
    await call("DELETE", `/api/notes/${n.id}`);
    expect((await call("GET", "/api/search?q=zebra")).json.hits).toEqual([]);
    expect(ctx.db.prepare("SELECT count(*) AS c FROM chunks_fts").get()).toEqual({ c: 0 });
  });
});

describe("ask", () => {
  const events = (text: string) =>
    text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  it("returns 503 when no model is configured", async () => {
    const { call } = setup();
    const res = await call("POST", "/api/ask", { question: "anything?" });
    expect(res.status).toBe(503);
    expect(res.json.error).toBe("ask_unavailable");
  });

  it("streams sources, text, citations and done using retrieved chunks", async () => {
    const llm = new FakeModel();
    const { ctx, call } = setup(llm);
    const n = (await call("POST", "/api/notes", { title: "Espresso", body: "Grind fine and pull for 25 seconds." })).json;
    await call("POST", "/api/notes", { title: "Garden", body: "Water tomatoes daily." });
    await ctx.loop.tick();

    const res = await call("POST", "/api/ask", { question: "How long do I pull espresso?" });
    expect(res.status).toBe(200);
    const evs = events(res.text);
    expect(evs.map((e) => e.type)).toEqual(["sources", "text", "citation", "text", "done"]);
    expect(evs[0].sources[0]).toMatchObject({ index: 0, noteId: n.id, path: "Espresso" });
    expect(evs[2]).toMatchObject({ index: 0, noteId: n.id });
    expect(llm.askCalls[0]!.documents[0]!.text).toContain("25 seconds");
  });

  it("rejects an empty question", async () => {
    const { call } = setup(new FakeModel());
    expect((await call("POST", "/api/ask", { question: "  " })).status).toBe(400);
  });
});
