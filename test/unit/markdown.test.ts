import { describe, expect, it } from "vitest";
import { extractLinks, renderMarkdown, rewriteLinks, splitSections } from "../../src/shared/markdown";

describe("extractLinks", () => {
  it("finds wiki links with paths and labels, ignoring code", () => {
    const links = extractLinks("See [[Foo]], [[A/Bar|bar]] and `[[Code]]`\n\n```\n[[Fenced]]\n```");
    expect(links.map((l) => [l.target, l.label])).toEqual([
      ["Foo", null],
      ["A/Bar", "bar"],
    ]);
  });

  it("records source offsets", () => {
    const md = "x **[[Foo]]**";
    const [link] = extractLinks(md);
    expect(md.slice(link!.start, link!.end)).toBe("[[Foo]]");
  });
});

describe("rewriteLinks", () => {
  it("replaces matching targets and keeps labels", () => {
    expect(rewriteLinks("[[Old]] [[Old|label]] [[Other]]", (t) => (t === "Old" ? "New" : null))).toBe("[[New]] [[New|label]] [[Other]]");
  });
});

describe("renderMarkdown", () => {
  it("renders wiki links, GFM tables and task lists", () => {
    const html = renderMarkdown("[[A/B|bee]]\n\n- [x] done\n\n| a |\n|---|\n| 1 |");
    expect(html).toContain('<a href="#wiki/A%2FB">bee</a>');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("<table>");
  });

  it("sanitizes html", () => {
    const html = renderMarkdown('<script>alert(1)</script><img src=x onerror="alert(1)">[x](javascript:alert(1))');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
  });
});

describe("splitSections", () => {
  it("splits by heading", () => {
    expect(splitSections("intro\n# One\na\n## Two\nb")).toEqual([
      { heading: "", text: "intro" },
      { heading: "One", text: "# One\na" },
      { heading: "Two", text: "## Two\nb" },
    ]);
  });

  it("splits long sections and keeps empty notes as one chunk", () => {
    expect(splitSections("a".repeat(50) + "\n\n" + "b".repeat(50), 60)).toHaveLength(2);
    expect(splitSections("")).toEqual([{ heading: "", text: "" }]);
  });
});
