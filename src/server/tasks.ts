import type { DB } from "./db";
import { AppError } from "./storage";

/** The board's columns, in display order. Done is a state of a task, not a column, so a restored task returns where it was. */
export const COLUMNS = ["current", "high", "medium", "low", "backlog"] as const;
export type Column = (typeof COLUMNS)[number];

export interface Task {
  id: number;
  title: string;
  column: Column;
  position: number;
  done: boolean;
  createdAt: number;
  updatedAt: number;
  doneAt: number | null;
}

interface TaskRow {
  id: number;
  title: string;
  column_key: Column;
  position: number;
  done_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface TaskUpdate {
  title?: string;
  column?: Column;
  /** Where to put the task among the open tasks of its (new) column; the end when left out. */
  index?: number;
  done?: boolean;
}

const MAX_TITLE = 2000;

function toTask(r: TaskRow): Task {
  return {
    id: r.id,
    title: r.title,
    column: r.column_key,
    position: r.position,
    done: r.done_at !== null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    doneAt: r.done_at,
  };
}

function cleanTitle(title: string): string {
  const t = title.trim();
  if (!t) throw new AppError(400, "invalid_title", "A task needs a title");
  if (t.length > MAX_TITLE) throw new AppError(400, "invalid_title", `A task title can be at most ${MAX_TITLE} characters`);
  return t;
}

export class Tasks {
  constructor(readonly db: DB) {}

  /** Open tasks by column and position, then done tasks, most recently finished first. */
  list(): Task[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks ORDER BY done_at IS NOT NULL, done_at DESC,
           CASE column_key ${COLUMNS.map((c, i) => `WHEN '${c}' THEN ${i}`).join(" ")} END, position, id`,
      )
      .all() as TaskRow[];
    return rows.map(toTask);
  }

  get(id: number): Task {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    if (!row) throw new AppError(404, "task_not_found", `Task ${id} not found`);
    return toTask(row);
  }

  create(input: { title: string; column: Column; index?: number }): Task {
    const title = cleanTitle(input.title);
    return this.db.transaction(() => {
      const now = Date.now();
      const info = this.db
        .prepare("INSERT INTO tasks (title, column_key, position, created_at, updated_at) VALUES (?, ?, 0, ?, ?)")
        .run(title, input.column, now, now);
      const id = Number(info.lastInsertRowid);
      this.place(id, input.column, input.index);
      return this.get(id);
    })();
  }

  update(id: number, input: TaskUpdate): Task {
    return this.db.transaction(() => {
      const task = this.get(id);
      const now = Date.now();
      if (input.title !== undefined) this.db.prepare("UPDATE tasks SET title = ? WHERE id = ?").run(cleanTitle(input.title), id);
      const done = input.done ?? task.done;
      if (done !== task.done) this.db.prepare("UPDATE tasks SET done_at = ? WHERE id = ?").run(done ? now : null, id);
      const column = input.column ?? task.column;
      if (!done && (task.done || column !== task.column || input.index !== undefined)) this.place(id, column, input.index);
      else if (column !== task.column) this.db.prepare("UPDATE tasks SET column_key = ? WHERE id = ?").run(column, id);
      this.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, id);
      return this.get(id);
    })();
  }

  delete(id: number): void {
    this.get(id);
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  }

  /** Moves open task `id` into `column` at `index` (clamped; the end when undefined) and renumbers that column. */
  private place(id: number, column: Column, index?: number) {
    const others = (
      this.db.prepare("SELECT id FROM tasks WHERE column_key = ? AND done_at IS NULL AND id != ? ORDER BY position, id").all(column, id) as { id: number }[]
    ).map((r) => r.id);
    const at = index === undefined ? others.length : Math.max(0, Math.min(index, others.length));
    others.splice(at, 0, id);
    const set = this.db.prepare("UPDATE tasks SET column_key = ?, position = ? WHERE id = ?");
    others.forEach((taskId, i) => set.run(column, i, taskId));
  }
}
