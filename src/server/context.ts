import { openDb, type DB } from "./db";
import { Indexer } from "./indexing";
import { BackgroundLoop } from "./loop";
import type { Embedder, LanguageModel } from "./models";
import { Search } from "./search";
import { Storage } from "./storage";
import { Tasks } from "./tasks";
import { Triager } from "./triage";

export interface AppContext {
  db: DB;
  storage: Storage;
  tasks: Tasks;
  indexer: Indexer;
  search: Search;
  triager: Triager;
  loop: BackgroundLoop;
  llm: LanguageModel;
  embedder: Embedder;
  close(): Promise<void>;
}

export function createContext(opts: { dbPath: string; llm: LanguageModel; embedder: Embedder; loopIntervalMs?: number }): AppContext {
  const { db, vec } = openDb(opts.dbPath);
  const storage = new Storage(db);
  const indexer = new Indexer(storage, opts.embedder);
  const search = new Search(db, opts.embedder, vec, () => storage.getTree());
  const triager = new Triager(storage, search, opts.llm);
  const loop = new BackgroundLoop(indexer, triager, opts.loopIntervalMs);
  return {
    db,
    storage,
    tasks: new Tasks(db),
    indexer,
    search,
    triager,
    loop,
    llm: opts.llm,
    embedder: opts.embedder,
    async close() {
      await loop.stop();
      db.close();
    },
  };
}
