import { createApp } from "../src/server/app";
import { createContext } from "../src/server/context";
import { HashEmbedder, UnavailableModel } from "../src/server/models/local";
import type { AskDocument, AskEvent, LanguageModel, TriageInput, TriageSuggestion } from "../src/server/models";

export class FakeModel implements LanguageModel {
  readonly available = true;
  triageCalls: TriageInput[] = [];
  askCalls: { question: string; documents: AskDocument[] }[] = [];

  constructor(public suggest: (input: TriageInput) => TriageSuggestion = () => ({ action: "none", noteId: null, folderId: null, title: null, reason: "" })) {}

  async *ask(question: string, documents: AskDocument[]): AsyncIterable<AskEvent> {
    this.askCalls.push({ question, documents });
    yield { type: "text", text: "Answer " };
    yield { type: "citation", documentIndex: 0, citedText: documents[0]!.text.slice(0, 10) };
    yield { type: "text", text: "done." };
  }

  async triage(input: TriageInput): Promise<TriageSuggestion> {
    this.triageCalls.push(input);
    return this.suggest(input);
  }
}

export function setup(llm: LanguageModel = new UnavailableModel()) {
  const ctx = createContext({ dbPath: ":memory:", llm, embedder: new HashEmbedder() });
  const app = createApp(ctx);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json, text };
  };
  return { ctx, app, call };
}
