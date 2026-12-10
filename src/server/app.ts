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
const CreateFolder = z.object({ name: z.string(), parentId: NullableId.default(null), position: z.number().int().optional() });
const UpdateFolder = z.object({ name: z.string().optional(), parentId: NullableId.optional(), position: z.number().int().optional() });
const Ask = z.object({ question: z.string().trim().min(1) });
const Capture = z.object({ body: z.string() });
const Accept = z
  .discriminatedUnion("action", [
    z.object({ action: z.literal("append_to_note"), noteId: Id }),
    z.object({ action: z.literal("new_note"), folderId: NullableId.default(null), title: z.string() }),
  ])
  .optional();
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

const param = (c: Context, name = "id") => {
  const parsed = Id.safeParse(c.req.param(name));
  if (!parsed.success) throw new AppError(400, "invalid_id", "Invalid id");
  return parsed.data;
};

export function createApp(ctx: AppContext, auth: AuthPolicy = tailnetOnly): Hono {
  const { storage, search, llm, tasks } = ctx;
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof AppError) return c.json({ error: err.code, message: err.message, details: err.details }, err.status);
    console.error(err);
    return c.json({ error: "internal", message: "Internal server error" }, 500);
  });

  app.use("/api/*", authMiddleware(auth));

  app.get("/api/status", (c) => c.json({ ask: llm.available, triage: llm.available, embeddingModel: ctx.embedder.model }));

  app.get("/api/tree", (c) => c.json(storage.getTree()));

  app.post("/api/notes", async (c) => c.json(storage.createNote(await body(c, CreateNote)), 201));
  app.get("/api/notes/:id", (c) => c.json(storage.getNote(param(c))));
  app.put("/api/notes/:id", async (c) => c.json(storage.saveNote(param(c), await body(c, SaveNote))));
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

  app.get("/api/search", (c) => c.json({ hits: search.keyword(c.req.query("q") ?? "") }));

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
  app.post("/api/quick-notes/:id/accept", async (c) => c.json(storage.acceptQuickNote(param(c), await body(c, Accept))));
  app.post("/api/quick-notes/:id/dismiss", (c) => c.json(storage.dismissQuickNote(param(c))));

  app.get("/api/tasks", (c) => c.json({ tasks: tasks.list() }));
  app.post("/api/tasks", async (c) => c.json(tasks.create(await body(c, CreateTask)), 201));
  app.patch("/api/tasks/:id", async (c) => c.json(tasks.update(param(c), await body(c, UpdateTask))));
  app.delete("/api/tasks/:id", (c) => {
    tasks.delete(param(c));
    return c.body(null, 204);
  });

  app.all("/api/*", (c) => c.json({ error: "not_found", message: "No such endpoint" }, 404));

  return app;
}
