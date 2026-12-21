export interface TreeFolder {
  id: number;
  parentId: number | null;
  name: string;
  position: number;
}

export interface TreeNote {
  id: number;
  folderId: number | null;
  title: string;
  /** Only in `/api/tree?versions=1`. */
  version?: number;
  updatedAt?: number;
}

export interface Tree {
  folders: TreeFolder[];
  notes: TreeNote[];
}

const INVALID_NAME = /[\/\[\]|\n\r]/;

export const RANDOM_INFO_FOLDER = "Random Info";

export function randomInfoTitle(body: string): string {
  const firstLine = body.trim().split(/\r?\n/, 1)[0]!;
  const preview = firstLine
    .replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)(?:\[[ xX]\]\s+)?/, "")
    .replace(/[\p{Cc}/\[\]|`*_]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return preview.match(/^.{1,80}/u)?.[0]?.trimEnd() || "Quick note";
}

export const norm = (s: string) => s.trim().toLowerCase();

export function isValidName(name: string): boolean {
  const t = name.trim();
  return t.length > 0 && t.length <= 200 && !INVALID_NAME.test(t);
}

export function folderChain(tree: Tree, folderId: number | null): TreeFolder[] {
  const byId = new Map(tree.folders.map((f) => [f.id, f]));
  const chain: TreeFolder[] = [];
  const seen = new Set<number>();
  let cur = folderId;
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const f = byId.get(cur);
    if (!f) break;
    chain.unshift(f);
    cur = f.parentId;
  }
  return chain;
}

export function folderPath(tree: Tree, folderId: number | null): string {
  return folderChain(tree, folderId)
    .map((f) => f.name)
    .join("/");
}

export function notePath(tree: Tree, note: TreeNote): string {
  const p = folderPath(tree, note.folderId);
  return p ? `${p}/${note.title}` : note.title;
}

export function findFolderByPath(tree: Tree, path: string): number | null | undefined {
  const parts = path
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  let parent: number | null = null;
  for (const part of parts) {
    const f = tree.folders.find((x) => x.parentId === parent && norm(x.name) === norm(part));
    if (!f) return undefined;
    parent = f.id;
  }
  return parent;
}

export function isWithin(tree: Tree, folderId: number, ancestorId: number): boolean {
  return folderChain(tree, folderId).some((f) => f.id === ancestorId);
}

export function resolveLink(tree: Tree, target: string, sourceFolderId: number | null): TreeNote | null {
  const raw = target.trim();
  const rooted = raw.startsWith("/");
  const parts = raw
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const last = parts.pop();
  if (!last) return null;
  const title = norm(last);
  if (rooted || parts.length) {
    const folderId = findFolderByPath(tree, parts.join("/"));
    if (folderId === undefined) return null;
    return tree.notes.find((n) => n.folderId === folderId && norm(n.title) === title) ?? null;
  }
  const matches = tree.notes.filter((n) => norm(n.title) === title);
  return matches.find((n) => n.folderId === sourceFolderId) ?? (matches.length === 1 ? matches[0]! : null);
}

export function linkTextFor(tree: Tree, note: TreeNote, sourceFolderId: number | null): string {
  if (resolveLink(tree, note.title, sourceFolderId)?.id === note.id) return note.title;
  return note.folderId === null ? `/${note.title}` : notePath(tree, note);
}

export function splitNotePath(path: string): { folderPath: string; title: string } {
  const parts = path
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const title = parts.pop() ?? "";
  return { folderPath: parts.join("/"), title };
}
