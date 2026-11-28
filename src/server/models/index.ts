import type { Config } from "../config";
import { AnthropicModel } from "./anthropic";
import { HashEmbedder, UnavailableModel } from "./local";
import { OpenAIEmbedder } from "./openai";
import type { Embedder, LanguageModel } from "./types";
import { VoyageEmbedder } from "./voyage";

export * from "./types";

export function createLanguageModel(config: Config): LanguageModel {
  if (config.llmProvider === "anthropic" && config.anthropicApiKey) {
    return new AnthropicModel(config.anthropicApiKey, config.askModel, config.triageModel);
  }
  return new UnavailableModel();
}

export function createEmbedder(config: Config): Embedder {
  if (config.embeddingProvider === "voyage" && config.voyageApiKey) {
    return new VoyageEmbedder(config.voyageApiKey, config.embeddingModel);
  }
  if (config.embeddingProvider === "openai" && config.openaiApiKey) {
    return new OpenAIEmbedder(config.openaiApiKey, config.embeddingModel);
  }
  return new HashEmbedder();
}
