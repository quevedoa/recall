import type { Embedder } from "./types";

// OpenAI accepts up to 2048 inputs per request; smaller batches keep each request well under the token limit.
const BATCH_SIZE = 100;

export class OpenAIEmbedder implements Embedder {
  constructor(
    private apiKey: string,
    readonly model: string,
    private endpoint = "https://api.openai.com/v1/embeddings",
  ) {}

  async embed(texts: string[], _purpose: "document" | "query"): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      out.push(...(await this.batch(texts.slice(i, i + BATCH_SIZE))));
    }
    return out;
  }

  private async batch(texts: string[]): Promise<Float32Array[]> {
    if (!texts.length) return [];
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ input: texts, model: this.model }),
    });
    if (!res.ok) throw new Error(`Embedding request failed: ${res.status} ${await res.text()}`);
    const json = (await res.json()) as { data: { index: number; embedding: number[] }[] };
    return json.data.sort((a, b) => a.index - b.index).map((d) => Float32Array.from(d.embedding));
  }
}
