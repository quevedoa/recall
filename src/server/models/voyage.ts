import type { Embedder } from "./types";

export class VoyageEmbedder implements Embedder {
  constructor(
    private apiKey: string,
    readonly model: string,
    private endpoint = "https://api.voyageai.com/v1/embeddings",
  ) {}

  async embed(texts: string[], purpose: "document" | "query"): Promise<Float32Array[]> {
    if (!texts.length) return [];
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ input: texts, model: this.model, input_type: purpose }),
    });
    if (!res.ok) throw new Error(`Embedding request failed: ${res.status} ${await res.text()}`);
    const json = (await res.json()) as { data: { index: number; embedding: number[] }[] };
    return json.data.sort((a, b) => a.index - b.index).map((d) => Float32Array.from(d.embedding));
  }
}
