import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { folderPath, isValidName } from "../shared/paths";
import type { DB } from "./db";
import { AppError, type NoteRecord, type Storage } from "./storage";

export const INBOX_DIR = "_inbox";

export function exportMarkdown(storage: Storage, dir: string): number {
  const tree = storage.getTree();
  mkdirSync(dir, { recursive: true });
  for (const f of tree.folders) mkdirSync(join(dir, ...folderPath(tree, f.id).split("/")), { recursive: true });
  let count = 0;
  for (const n of tree.notes) {
    const rec = storage.getRecord(n.id)!;
    const folder = folderPath(tree, n.folderId);
    writeFileSync(join(dir, ...(folder ? folder.split("/") : []), `${n.title}.md`), rec.body_md);
    count++;
  }
  const inbox = storage.db.prepare("SELECT * FROM notes WHERE kind = 'quick' AND quick_status IN ('inbox', 'dismissed')").all() as NoteRecord[];
  if (inbox.length) mkdirSync(join(dir, INBOX_DIR), { recursive: true });
  for (const q of inbox) {
    writeFileSync(join(dir, INBOX_DIR, `quick-${q.id}.md`), q.body_md);
    count++;
  }
  return count;
}

export function importMarkdown(storage: Storage, dir: string): { imported: number; skipped: string[] } {
  const skipped: string[] = [];
  let imported = 0;
  const walk = (path: string, parentId: number | null, rel: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(path, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (parentId === null && entry.name === INBOX_DIR) {
          for (const q of readdirSync(full).filter((n) => n.endsWith(".md"))) {
            const text = readFileSync(join(full, q), "utf8");
            if (text.trim()) {
              storage.createQuickNote(text);
              imported++;
            }
          }
          continue;
        }
        if (!isValidName(entry.name)) {
          skipped.push(relPath);
          continue;
        }
        const existing = storage.getTree().folders.find((f) => f.parentId === parentId && f.name.toLowerCase() === entry.name.toLowerCase());
        walk(full, existing?.id ?? storage.createFolder({ name: entry.name, parentId }).id, relPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const title = entry.name.slice(0, -3);
        try {
          storage.createNote({ title, folderId: parentId, body: readFileSync(full, "utf8") });
          imported++;
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          skipped.push(relPath);
        }
      }
    }
  };
  walk(dir, null, "");
  return { imported, skipped };
}

export async function backup(db: DB, destination: string): Promise<void> {
  await db.backup(destination);
}
