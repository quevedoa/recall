import { isValidTimeZone, serverTimeZone } from "./time";

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  publicDir: string;
  loopIntervalMs: number;
  llmProvider: "anthropic";
  anthropicApiKey: string | null;
  askModel: string;
  triageModel: string;
  embeddingProvider: "voyage" | "openai" | "local";
  voyageApiKey: string | null;
  openaiApiKey: string | null;
  embeddingModel: string;
  /** Time zone for reminders created without one (the browser normally sends its own). */
  reminderTz: string;
}

const secret = (v: string | undefined) => (v && v.trim() && !/^placeholder/i.test(v.trim()) ? v.trim() : null);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const voyageApiKey = secret(env.VOYAGE_API_KEY);
  const openaiApiKey = secret(env.OPENAI_API_KEY);
  const embeddingProvider: Config["embeddingProvider"] =
    env.EMBEDDING_PROVIDER === "voyage" || env.EMBEDDING_PROVIDER === "openai"
      ? env.EMBEDDING_PROVIDER
      : !env.EMBEDDING_PROVIDER && voyageApiKey
        ? "voyage"
        : "local";
  const defaultEmbeddingModel = { voyage: "voyage-3.5-lite", openai: "text-embedding-3-small", local: "local-hash-256" }[embeddingProvider];
  return {
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 3000),
    dbPath: env.DB_PATH ?? "data/recall.db",
    publicDir: env.PUBLIC_DIR ?? "public",
    loopIntervalMs: Number(env.LOOP_INTERVAL_MS ?? 2000),
    llmProvider: "anthropic",
    anthropicApiKey: secret(env.ANTHROPIC_API_KEY),
    askModel: env.ASK_MODEL ?? "claude-haiku-5-5",
    triageModel: env.TRIAGE_MODEL ?? "claude-haiku-5-5",
    embeddingProvider,
    voyageApiKey,
    openaiApiKey,
    embeddingModel: env.EMBEDDING_MODEL ?? defaultEmbeddingModel,
    reminderTz: env.REMINDER_TZ && isValidTimeZone(env.REMINDER_TZ) ? env.REMINDER_TZ : serverTimeZone(),
  };
}
