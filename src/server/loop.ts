import type { Indexer } from "./indexing";
import type { Triager } from "./triage";

export class BackgroundLoop {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private embedFailedAt = 0;

  constructor(
    private indexer: Indexer,
    private triager: Triager,
    private intervalMs = 2000,
    private embedRetryMs = 30_000,
  ) {}

  async tick(): Promise<void> {
    while (this.indexer.reindexPending() > 0);
    if (Date.now() - this.embedFailedAt >= this.embedRetryMs) {
      try {
        while ((await this.indexer.embedPending()) > 0);
        this.embedFailedAt = 0;
      } catch (e) {
        this.embedFailedAt = Date.now();
        console.error("embedding failed:", (e as Error).message);
      }
    }
    await this.triager.triagePending();
  }

  start(): void {
    const run = () => {
      this.running = this.tick()
        .catch((e) => console.error("background loop error:", e))
        .finally(() => {
          this.running = null;
          if (this.timer) this.timer = setTimeout(run, this.intervalMs);
        });
    };
    this.timer = setTimeout(run, 0);
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }
}
