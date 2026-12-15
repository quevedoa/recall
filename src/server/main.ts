import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context } from "hono";
import { etag } from "hono/etag";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createContext } from "./context";
import { createEmbedder, createLanguageModel } from "./models";

try {
  process.loadEnvFile(".env");
} catch {}

const config = loadConfig();
const ctx = createContext({
  dbPath: config.dbPath,
  llm: createLanguageModel(config),
  embedder: createEmbedder(config),
  loopIntervalMs: config.loopIntervalMs,
  reminderTz: config.reminderTz,
});

const app = createApp(ctx);
// Without Cache-Control, browsers (phones especially) heuristically reuse an old app.js for a while
// after it is rebuilt, so a fresh build doesn't show up. Make them check on every load;
// the ETag turns an unchanged file into a quick 304.
const revalidate = (_path: string, c: Context) => c.header("Cache-Control", "no-cache");
app.use("/*", etag());
app.use("/*", serveStatic({ root: config.publicDir, onFound: revalidate }));
app.get("*", serveStatic({ path: `${config.publicDir}/index.html`, onFound: revalidate }));

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`recall listening on http://${info.address}:${info.port}`);
  console.log(`ask/triage: ${ctx.llm.available ? config.askModel : "disabled (no API key)"}; embeddings: ${ctx.embedder.model}`);
});

ctx.loop.start();

const shutdown = async () => {
  server.close();
  await ctx.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
