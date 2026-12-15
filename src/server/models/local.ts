import type { AskDocument, AskEvent, Embedder, LanguageModel, ReminderPlanDraft, ReminderPlanInput, TriageInput, TriageSuggestion } from "./types";
import { ModelUnavailableError } from "./types";

function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export class HashEmbedder implements Embedder {
  readonly model: string;

  constructor(private dim = 256) {
    this.model = `local-hash-${dim}`;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.vector(t));
  }

  private vector(text: string): Float32Array {
    const v = new Float32Array(this.dim);
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    words.forEach((w, i) => {
      v[fnv(w) % this.dim]! += 1;
      if (i > 0) v[fnv(`${words[i - 1]} ${w}`) % this.dim]! += 0.5;
    });
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  }
}

export class UnavailableModel implements LanguageModel {
  readonly available = false;

  async *ask(_q: string, _d: AskDocument[], _s: AbortSignal): AsyncIterable<AskEvent> {
    throw new ModelUnavailableError("Ask");
  }

  async triage(_input: TriageInput): Promise<TriageSuggestion> {
    throw new ModelUnavailableError("Triage");
  }

  async planReminder(_input: ReminderPlanInput): Promise<ReminderPlanDraft | null> {
    throw new ModelUnavailableError("Reminder planning");
  }
}
