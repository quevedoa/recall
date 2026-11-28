import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/server/config";
import { createEmbedder, createLanguageModel } from "../../src/server/models";

describe("config", () => {
  it("treats missing or placeholder keys as unset and falls back locally", () => {
    const config = loadConfig({ ANTHROPIC_API_KEY: "PLACEHOLDER_ANTHROPIC_KEY", VOYAGE_API_KEY: "" });
    expect(config.anthropicApiKey).toBeNull();
    expect(config.askModel).toBe("claude-haiku-5-5");
    expect(createLanguageModel(config).available).toBe(false);
    expect(createEmbedder(config).model).toBe("local-hash-256");
  });

  it("selects real providers when keys are present", () => {
    const config = loadConfig({ ANTHROPIC_API_KEY: "sk-test", VOYAGE_API_KEY: "pa-test", ASK_MODEL: "claude-sonnet-5-5" });
    expect(config.askModel).toBe("claude-sonnet-5-5");
    expect(createLanguageModel(config).available).toBe(true);
    expect(createEmbedder(config).model).toBe("voyage-3.5-lite");
  });

  it("selects OpenAI embeddings when asked", () => {
    const config = loadConfig({ EMBEDDING_PROVIDER: "openai", OPENAI_API_KEY: "sk-test" });
    expect(config.embeddingModel).toBe("text-embedding-3-small");
    expect(createEmbedder(config).model).toBe("text-embedding-3-small");
  });

  it("falls back to local embeddings when the OpenAI key is a placeholder", () => {
    const config = loadConfig({ EMBEDDING_PROVIDER: "openai", OPENAI_API_KEY: "PLACEHOLDER_OPENAI_API_KEY" });
    expect(config.openaiApiKey).toBeNull();
    expect(createEmbedder(config).model).toBe("local-hash-256");
  });
});
