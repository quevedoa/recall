import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { AskDocument, AskEvent, LanguageModel, TriageInput, TriageSuggestion } from "./types";

const ASK_SYSTEM =
  "You answer questions using only the user's personal notes, provided as documents. Cite the passages you rely on. If the notes do not contain the answer, say so briefly. Answer concisely in markdown.";

const TRIAGE_SYSTEM =
  "You file quick notes into a personal notes app. Given a quick note, candidate existing notes, and the folder outline, choose one action: append_to_note (the quick note clearly belongs in one candidate note; set note_id), new_note (it deserves its own note; set folder_id from the outline, or null for top level, and a short title without slashes or brackets), or none (no confident placement). Only use ids that appear in the input. Give a one-sentence reason.";

const TriageSchema = z.object({
  action: z.enum(["append_to_note", "new_note", "none"]),
  note_id: z.number().int().nullable(),
  folder_id: z.number().int().nullable(),
  title: z.string().nullable(),
  reason: z.string(),
});

export class AnthropicModel implements LanguageModel {
  readonly available = true;
  private client: Anthropic;

  constructor(
    apiKey: string,
    private askModel: string,
    private triageModel: string,
  ) {
    this.client = new Anthropic({ apiKey });
  }

  async *ask(question: string, documents: AskDocument[], signal: AbortSignal): AsyncIterable<AskEvent> {
    const stream = this.client.messages.stream(
      {
        model: this.askModel,
        max_tokens: 16000,
        system: ASK_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              ...documents.map((d) => ({
                type: "document" as const,
                source: { type: "text" as const, media_type: "text/plain" as const, data: d.text },
                title: d.title,
                citations: { enabled: true },
              })),
              { type: "text" as const, text: question },
            ],
          },
        ],
      },
      { signal },
    );
    for await (const event of stream) {
      if (event.type !== "content_block_delta") continue;
      if (event.delta.type === "text_delta") yield { type: "text", text: event.delta.text };
      else if (event.delta.type === "citations_delta" && event.delta.citation.type === "char_location") {
        yield { type: "citation", documentIndex: event.delta.citation.document_index, citedText: event.delta.citation.cited_text };
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") yield { type: "text", text: "\n\n_The model declined to answer._" };
  }

  async triage(input: TriageInput, signal?: AbortSignal): Promise<TriageSuggestion> {
    const response = await this.client.messages.parse(
      {
        model: this.triageModel,
        max_tokens: 16000,
        system: TRIAGE_SYSTEM,
        output_config: { format: zodOutputFormat(TriageSchema), effort: "low" },
        messages: [{ role: "user", content: JSON.stringify(input, null, 2) }],
      },
      { signal },
    );
    const out = response.parsed_output;
    if (response.stop_reason === "refusal" || !out) {
      return { action: "none", noteId: null, folderId: null, title: null, reason: "No suggestion" };
    }
    return { action: out.action, noteId: out.note_id, folderId: out.folder_id, title: out.title, reason: out.reason };
  }
}
