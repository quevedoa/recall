import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import rehypeSanitize from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import { visit, SKIP } from "unist-util-visit";
import type { Heading, PhrasingContent, Root, Text } from "mdast";
import type { Node } from "unist";

export interface WikiLinkNode extends Node {
  type: "wikiLink";
  target: string;
  label: string | null;
  start: number;
  end: number;
}

declare module "mdast" {
  interface PhrasingContentMap {
    wikiLink: WikiLinkNode;
  }
  interface RootContentMap {
    wikiLink: WikiLinkNode;
  }
}

export interface WikiLink {
  target: string;
  label: string | null;
  start: number;
  end: number;
}

export interface Section {
  heading: string;
  text: string;
}

const WIKI = /\[\[([^\[\]|\n]+?)(?:\|([^\[\]\n]*?))?\]\]/g;

export function remarkWikiLinks() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value ?? "");
    visit(tree, "text", (node: Text, index, parent) => {
      if (!parent || index === undefined) return;
      const value = node.value;
      const matches = [...value.matchAll(WIKI)].filter((m) => m[1]!.trim());
      if (!matches.length) return;
      const s = node.position?.start.offset;
      const e = node.position?.end.offset;
      const base = s !== undefined && e !== undefined && source.slice(s, e) === value ? s : -1;
      const parts: PhrasingContent[] = [];
      let last = 0;
      for (const m of matches) {
        const i = m.index!;
        if (i > last) parts.push({ type: "text", value: value.slice(last, i) });
        parts.push({
          type: "wikiLink",
          target: m[1]!.trim(),
          label: m[2]?.trim() || null,
          start: base < 0 ? -1 : base + i,
          end: base < 0 ? -1 : base + i + m[0].length,
        });
        last = i + m[0].length;
      }
      if (last < value.length) parts.push({ type: "text", value: value.slice(last) });
      (parent.children as PhrasingContent[]).splice(index, 1, ...parts);
      return [SKIP, index + parts.length];
    });
  };
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkWikiLinks);

const renderer = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkWikiLinks)
  .use(remarkRehype, {
    handlers: {
      wikiLink: (_state: unknown, node: WikiLinkNode) => ({
        type: "element",
        tagName: "a",
        properties: { href: `#wiki/${encodeURIComponent(node.target)}` },
        children: [{ type: "text", value: node.label ?? node.target }],
      }),
    } as never,
  })
  .use(rehypeSanitize)
  .use(rehypeStringify);

export function parseMarkdown(md: string): Root {
  return parser.runSync(parser.parse(md), md) as Root;
}

export function renderMarkdown(md: string): string {
  return String(renderer.processSync(md));
}

export function extractLinks(md: string): WikiLink[] {
  const links: WikiLink[] = [];
  visit(parseMarkdown(md), "wikiLink", (node: WikiLinkNode) => {
    links.push({ target: node.target, label: node.label, start: node.start, end: node.end });
  });
  return links;
}

export function rewriteLinks(md: string, replace: (target: string) => string | null): string {
  const links = extractLinks(md)
    .filter((l) => l.start >= 0)
    .sort((a, b) => b.start - a.start);
  let out = md;
  for (const l of links) {
    const next = replace(l.target);
    if (next === null || next === l.target) continue;
    const text = l.label ? `[[${next}|${l.label}]]` : `[[${next}]]`;
    out = out.slice(0, l.start) + text + out.slice(l.end);
  }
  return out;
}

function plainText(node: unknown): string {
  const n = node as { type?: string; value?: string; children?: unknown[]; target?: string; label?: string | null };
  if (n.type === "wikiLink") return n.label ?? n.target ?? "";
  if (typeof n.value === "string") return n.value;
  return (n.children ?? []).map(plainText).join("");
}

function splitLong(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let cur = "";
  for (const para of text.split(/\n\s*\n/)) {
    const pieces = para.length > max ? para.match(new RegExp(`[\\s\\S]{1,${max}}`, "g"))! : [para];
    for (const piece of pieces) {
      if (cur && cur.length + piece.length + 2 > max) {
        out.push(cur);
        cur = "";
      }
      cur = cur ? `${cur}\n\n${piece}` : piece;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function splitSections(md: string, max = 1500): Section[] {
  const heads = parseMarkdown(md).children.filter((n): n is Heading => n.type === "heading");
  const sections: Section[] = [];
  const push = (text: string, heading: string) => {
    const t = text.trim();
    if (t) for (const piece of splitLong(t, max)) sections.push({ heading, text: piece });
  };
  let start = 0;
  let heading = "";
  for (const h of heads) {
    const off = h.position?.start.offset ?? 0;
    push(md.slice(start, off), heading);
    heading = plainText(h).trim();
    start = off;
  }
  push(md.slice(start), heading);
  return sections.length ? sections : [{ heading: "", text: "" }];
}
