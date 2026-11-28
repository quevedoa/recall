import { describe, expect, it } from "vitest";
import { fuzzyFilter, fuzzyScore } from "../../src/shared/fuzzy";
import { ftsQuery, reciprocalRankFusion } from "../../src/server/search";
import { HashEmbedder } from "../../src/server/models/local";
import { buildChunks } from "../../src/server/indexing";

describe("fuzzy", () => {
  it("matches subsequences and ranks prefixes first", () => {
    expect(fuzzyScore("xyz", "Recall")).toBeNull();
    expect(fuzzyFilter("pla", ["Pull data", "Explain", "Plan", "Other"], (s) => s)).toEqual(["Plan", "Explain", "Pull data"]);
  });
});

describe("ftsQuery", () => {
  it("quotes tokens and prefixes the last one", () => {
    expect(ftsQuery('foo "bar')).toBe('"foo" "bar"*');
    expect(ftsQuery("a b", "any")).toBe('"a" OR "b"');
    expect(ftsQuery("  ** ")).toBeNull();
  });
});

describe("reciprocalRankFusion", () => {
  it("favours items ranked well in several lists", () => {
    expect(reciprocalRankFusion([[1, 2], [2, 1], [2, 3]])).toEqual([2, 1, 3]);
  });
});

describe("HashEmbedder", () => {
  it("is deterministic, normalized, and similarity-aware", async () => {
    const e = new HashEmbedder(64);
    const [a, b, c] = await e.embed(["coffee beans grinder", "coffee grinder", "tax return deadline"]);
    const dot = (x: Float32Array, y: Float32Array) => x.reduce((s, v, i) => s + v * y[i]!, 0);
    expect(dot(a!, a!)).toBeCloseTo(1);
    expect(dot(a!, b!)).toBeGreaterThan(dot(a!, c!));
    expect((await e.embed(["coffee grinder"]))[0]).toEqual(b);
  });
});

describe("buildChunks", () => {
  it("prefixes chunks with path and heading and hashes them", () => {
    const [first, second] = buildChunks("Work/Plan", "intro\n# Goals\nship");
    expect(first!.text).toBe("Work/Plan\n\nintro");
    expect(second!.text).toBe("Work/Plan > Goals\n\n# Goals\nship");
    expect(first!.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
