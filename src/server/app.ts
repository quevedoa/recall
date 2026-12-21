import { Hono, type Context } from "hono";
import { stream } from "hono/streaming";
import { z } from "zod";
import { authMiddleware, tailnetOnly, type AuthPolicy } from "./auth";
import type { AppContext } from "./context";
import { ModelUnavailableError } from "./models";
import { AppError } from "./storage";
import { COLUMNS } from "./tasks";

const Id = z.coerce.number().int().positive();
const NullableId = Id.nullable();

const CreateNote = z.object({ title: z.string(), folderId: NullableId.default(null), body: z.string().default("") });
const SaveNote = z.object({ version: z.number().int(), title: z.string().optional(), folderId: NullableId.optional(), body: z.string().optional() });
const AppendNote = z.object({
  text: z.string().refine((s) => s.trim() !== "", "text must not be empty"),
  separator: z.enum(["auto", "none"]).default("auto"),
});
const CreateFolder = z.object({ name: z.string(), parentId: NullableId.default(null), position: z.number().int().optional() });
const UpdateFolder = z.object({ name: z.string().optional(), parentId: NullableId.optional(), position: z.number().int().optional() });
const Ask = z.object({ question: z.string().trim().min(1) });
const Capture = z.object({ body: z.string() });
const Accept = z
  .discriminatedUnion("action", [
    z.object({ action: z.literal("append_to_note"), noteId: Id }),
    z.object({ action: z.literal("new_note"), folderId: NullableId.default(null), title: z.string() }),
    z.object({ action: z.literal("random_info") }),
    z.object({ action: z.literal("make_reminder"), tz: z.string().optional() }),
  ])
  .optional();
const Time = z.number().int().positive();
const Urgency = z.enum(["gentle", "normal", "urgent"]);
const CreateReminder = z.object({ text: z.string(), tz: z.string().optional() });
const UpdateReminder = z.object({ text: z.string().optional(), tz: z.string().optional(), answer: z.string().optional(), done: z.boolean().optional() });
const CreateAlert = z.object({ fireAt: Time, message: z.string().optional(), urgency: Urgency.optional() });
const UpdateAlert = z.object({ fireAt: Time.optional(), message: z.string().optional(), urgency: Urgency.optional(), status: z.enum(["seen", "dismissed"]).optional() });
const SearchQuery = z.object({
  q: z.string().default(""),
  mode: z.enum(["keyword", "hybrid"]).default("keyword"),
  limit: z.coerce.number().int().min(1).max(30).optional(),
});
const NoteIds = z.object({
  ids: z
    .string()
    .transform((s) => s.split(",").filter((x) => x.trim()).map(Number))
    .pipe(z.array(z.number().int().positive()).min(1).max(20)),
});
const TaskColumn = z.enum(COLUMNS);
const CreateTask = z.object({ title: z.string(), column: TaskColumn.default("current"), index: z.number().int().min(0).optional() });
const UpdateTask = z.object({ title: z.string().optional(), column: TaskColumn.optional(), index: z.number().int().min(0).optional(), done: z.boolean().optional() });

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const text = await c.req.text();
  let json: unknown = undefined;
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new AppError(400, "invalid_json", "Request body is not valid JSON");
    }
  }
  const parsed = schema.safeParse(json ?? (schema instanceof z.ZodOptional ? undefined : {}));
  if (!parsed.success) throw new AppError(400, "invalid_request", z.prettifyError(parsed.error));
  return parsed.data;
}

function query<T extends z.ZodType>(c: Context, schema: T): z.infer<T> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw new AppError(400, "invalid_request", z.prettifyError(parsed.error));
  return parsed.data;
}

const param = (c: Context, name = "id") => {
  const parsed = Id.safeParse(c.req.param(name));
  if (!parsed.success) throw new AppError(400, "invalid_id", "Invalid id");
  return parsed.data;
};

export function createApp(ctx: AppContext, auth: AuthPolicy = tailnetOnly): Hono {
  const { storage, search, llm, tasks, reminders } = ctx;
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof AppError) return c.json({ error: err.code, message: err.message, details: err.details }, err.status);
    console.error(err);
    return c.json({ error: "internal", message: "Internal server error" }, 500);
  });

  app.use("/api/*", authMiddleware(auth));

  app.get("/api/status", (c) => c.json({ ask: llm.available, triage: llm.available, reminders: llm.available, embeddingModel: ctx.embedder.model }));

  app.get("/api/tree", (c) => c.json(c.req.query("versions") ? storage.getVersionedTree() : storage.getTree()));

  app.get("/api/notes", (c) => c.json(storage.getNotes(query(c, NoteIds).ids)));
  app.post("/api/notes", async (c) => c.json(storage.createNote(await body(c, CreateNote)), 201));
  app.get("/api/notes/:id", (c) => c.json(storage.getNote(param(c))));
  app.put("/api/notes/:id", async (c) => c.json(storage.saveNote(param(c), await body(c, SaveNote))));
  app.post("/api/notes/:id/append", async (c) => {
    const id = param(c);
    const { text, separator } = await body(c, AppendNote);
    return c.json(storage.appendToNote(id, text, separator));
  });
  app.delete("/api/notes/:id", (c) => {
    storage.deleteNote(param(c));
    return c.body(null, 204);
  });

  app.post("/api/folders", async (c) => c.json(storage.createFolder(await body(c, CreateFolder)), 201));
  app.patch("/api/folders/:id", async (c) => c.json(storage.updateFolder(param(c), await body(c, UpdateFolder))));
  app.delete("/api/folders/:id", (c) => {
    storage.deleteFolder(param(c), c.req.query("confirm") === "true");
    return c.body(null, 204);
  });

  app.get("/api/search", async (c) => {
    const { q, mode, limit } = query(c, SearchQuery);
    if (mode === "hybrid") return c.json(await search.hybrid(q, limit ?? 8));
    return c.json({ hits: search.keyword(q, limit) });
  });

  app.post("/api/ask", async (c) => {
    const { question } = await body(c, Ask);
    if (!llm.available) throw new AppError(503, "ask_unavailable", "Ask is not configured: set an API key for the language model");
    const chunks = await search.retrieve(question);
    const controller = new AbortController();
    c.req.raw.signal.addEventListener("abort", () => controller.abort());
    c.header("Content-Type", "application/x-ndjson");
    c.header("Cache-Control", "no-cache");
    return stream(c, async (s) => {
      s.onAbort(() => controller.abort());
      const send = (event: unknown) => s.write(`${JSON.stringify(event)}\n`);
      const sources = chunks.map((ch, index) => ({ index, noteId: ch.noteId, kind: ch.kind, title: ch.title, path: ch.path, heading: ch.heading }));
      await send({ type: "sources", sources });
      if (!chunks.length) {
        await send({ type: "text", text: "No notes matched this question." });
        await send({ type: "done" });
        return;
      }
      try {
        const docs = chunks.map((ch) => ({ title: ch.heading ? `${ch.path} > ${ch.heading}` : ch.path, text: ch.text }));
        for await (const event of llm.ask(question, docs, controller.signal)) {
          if (controller.signal.aborted) break;
          if (event.type === "text") await send(event);
          else await send({ type: "citation", index: event.documentIndex, noteId: chunks[event.documentIndex]?.noteId ?? null, citedText: event.citedText });
        }
        await send({ type: "done" });
      } catch (e) {
        if (controller.signal.aborted) return;
        const message = e instanceof ModelUnavailableError ? e.message : "The answer could not be generated";
        console.error("ask failed:", (e as Error).message);
        await send({ type: "error", message });
      }
    });
  });

  app.post("/api/quick-notes", async (c) => c.json(storage.createQuickNote((await body(c, Capture)).body), 201));
  app.get("/api/quick-notes", (c) => c.json({ items: storage.listInbox() }));
  app.post("/api/quick-notes/:id/accept", async (c) => {
    const id = param(c);
    const target = await body(c, Accept);
    if (target?.action === "make_reminder" || (!target && storage.getRecord(id)?.suggested_action === "make_reminder")) {
      const tz = target?.action === "make_reminder" ? target.tz : undefined;
      return c.json({ action: "make_reminder", reminder: reminders.fromQuickNote(storage, id, tz) });
    }
    return c.json(storage.acceptQuickNote(id, target));
  });
  app.post("/api/quick-notes/:id/dismiss", (c) => c.json(storage.dismissQuickNote(param(c))));

  app.get("/api/tasks", (c) => c.json({ tasks: tasks.list() }));
  app.post("/api/tasks", async (c) => c.json(tasks.create(await body(c, CreateTask)), 201));
  app.patch("/api/tasks/:id", async (c) => c.json(tasks.update(param(c), await body(c, UpdateTask))));
  app.delete("/api/tasks/:id", (c) => {
    tasks.delete(param(c));
    return c.body(null, 204);
  });

  app.get("/api/reminders", (c) => c.json({ reminders: reminders.list(), now: Date.now() }));
  app.post("/api/reminders", async (c) => c.json(reminders.create(await body(c, CreateReminder)), 201));
  // For the iOS shell: the alerts to book as local notifications.
  app.get("/api/reminders/upcoming", (c) => {
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit")) || 60));
    return c.json({ alerts: reminders.upcoming(Date.now(), limit), now: Date.now() });
  });
  app.get("/api/reminders/:id", (c) => c.json(reminders.get(param(c))));
  app.patch("/api/reminders/:id", async (c) => c.json(reminders.update(param(c), await body(c, UpdateReminder))));
  app.delete("/api/reminders/:id", (c) => {
    reminders.delete(param(c));
    return c.body(null, 204);
  });
  app.post("/api/reminders/:id/alerts", async (c) => c.json(reminders.addAlert(param(c), await body(c, CreateAlert)), 201));
  app.patch("/api/reminder-alerts/:id", async (c) => c.json(reminders.updateAlert(param(c), await body(c, UpdateAlert))));
  app.delete("/api/reminder-alerts/:id", (c) => c.json(reminders.deleteAlert(param(c))));

  app.all("/api/*", (c) => c.json({ error: "not_found", message: "No such endpoint" }, 404));

  return app;
}
