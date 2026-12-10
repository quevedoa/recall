# Recall

**A self-hosted Markdown notes app for capturing ideas, connecting knowledge, and finding it again.**

Recall brings a folder-based notebook, a quick-capture inbox, and search into one personal workspace. Optional AI features answer questions using your notes and suggest where new ideas belong. The app runs as a single Node.js process with a SQLite database, and its core note-taking features work without API keys.

![Recall showing a sample Markdown note, nested folders, wiki-links, task lists, and backlinks](docs/images/recall-cover.png)

*The running app with fictional demo notes. No personal notes are included.*

## Main features

- **Markdown editing:** CodeMirror editor with autosave, rendered Markdown, tables, and task lists. Version checks prevent a stale save from silently overwriting newer changes.
- **Folders and organization:** Nested folders with inline renaming, moves, and drag-and-drop organization.
- **Connected notes:** Link with `[[Title]]` or `[[Folder/Title]]`, view backlinks, and keep links updated when notes are renamed or moved.
- **Search and Ask:** Find notes with fuzzy title matching and ranked full-text snippets. With an Anthropic API key, ask questions and receive streamed answers with citations linking back to source notes.
- **Quick-capture inbox:** Capture text without choosing a title or folder. Optional AI triage suggests appending it to an existing note or creating a new one; filing stays under your control, with manual filing available too.
- **Tasks board:** A kanban board with Current, High, Medium, Low and Backlog columns. Add, edit, drag between columns, send to Done (and restore), or delete. On phones it shows one column at a time (or every column in one list) with tap actions for moving. Task titles can link to notes with `[[Title]]` and to web pages with URLs or `[label](https://…)`.
- **Portable data:** Keep notes in a local SQLite database, export and import Markdown folder trees, and create online database backups through the CLI.
- **Desktop and mobile interface:** Use the same browser app on a laptop or phone, with layouts and interactions adapted to each.

## Run locally

### Prerequisites

- Node.js **22 or newer** and npm.
- A local checkout of this repository.

From the repository root:

```sh
npm ci
cp .env.example .env
npm start
```

Open **[http://localhost:3000](http://localhost:3000)**. Startup builds the browser bundle and launches the server. The database is created automatically at `data/recall.db`.

The default configuration needs no external services: editing, folders, links, keyword search, and manual inbox filing work immediately. Ask and AI filing suggestions are disabled until an Anthropic API key is configured.

### Try the workflow

1. Create a folder and a note, then write some Markdown. Changes save automatically.
2. Create a second note and connect it with a `[[Title]]` link.
3. Use search to find a title or a phrase from a note.
4. Capture a quick note in the inbox, then file it manually or review an AI suggestion if enabled.
5. With AI configured, use Ask to query your notes and follow its source citations.

## Optional AI configuration

Edit `.env` to enable the features you want, then restart the server.

| Variable | Purpose | Default |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | Enables Ask and inbox triage | Disabled when missing or a placeholder |
| `ASK_MODEL` | Anthropic model used for answers | `claude-haiku-5-5` |
| `TRIAGE_MODEL` | Anthropic model used for filing suggestions | `claude-haiku-5-5` |
| `EMBEDDING_PROVIDER` | `local`, `voyage`, or `openai` | `local` in `.env.example` |
| `VOYAGE_API_KEY` | Required for Voyage embeddings | Unset |
| `OPENAI_API_KEY` | Required for OpenAI embeddings | Unset |
| `EMBEDDING_MODEL` | Overrides the selected provider's embedding model | Provider-specific |

The local embedder uses deterministic token hashing and requires no API calls. For semantic retrieval, select `voyage` or `openai` and supply the matching key. Their default models are `voyage-3.5-lite` and `text-embedding-3-small`, respectively. A missing provider key falls back to the local embedder; changing the embedding model automatically triggers reindexing.

AI requests send relevant note content to the configured providers. Core note storage and editing remain local to the server.

### Server settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `data/recall.db` | SQLite database location |
| `LOOP_INTERVAL_MS` | `2000` | Background indexing and triage interval |

## Engineering overview

Recall uses TypeScript across the browser and server, with a modular monolith architecture that keeps deployment simple.

| Layer | Technologies and responsibilities |
| --- | --- |
| Browser | TypeScript, CodeMirror 6, and CSS; bundled with esbuild |
| API | Hono on Node.js, with Zod request validation |
| Persistence | SQLite via `better-sqlite3`, with transactional writes and optimistic concurrency checks |
| Retrieval | SQLite FTS5 keyword search plus vector retrieval with `sqlite-vec` |
| Markdown | Shared remark/rehype pipeline for parsing and rendering, with sanitized HTML |
| AI | Anthropic for answers and triage; interchangeable local, Voyage, and OpenAI embedding providers |
| Verification | Vitest unit and integration tests, plus TypeScript checking |

For Ask, the server combines keyword and vector search, supplies relevant passages to the language model, and streams the answer and citations to the browser. A background loop indexes changed notes and generates inbox suggestions. Chunk hashes avoid re-embedding unchanged passages, and pending work is derived from database state so it can resume after a restart.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the design rationale, data model, API, and deployment approach.

```text
src/
  web/          Browser UI, editor, navigation, and API client
  server/       HTTP API, storage, search, indexing, triage, and CLI
    models/     Language model and embedding provider adapters
  shared/       Markdown, paths, and fuzzy matching
test/
  unit/         Focused module tests
  integration/  Notes, quick notes, search, and data transfer tests
public/         HTML, styles, and generated browser bundle
deploy/         Example systemd service
```

## Development

```sh
npm run dev        # Build the browser bundle and watch server code
npm run build:web  # Rebuild the browser bundle after frontend changes
npm run typecheck  # Check TypeScript
npm test           # Run unit and integration tests
npm run test:watch # Run tests in watch mode
```

`npm run dev` watches server code; frontend changes require a separate browser build and a page refresh.

## Backups and Markdown transfer

Run these commands from the repository root. The CLI uses the database configured in `.env`.

```sh
mkdir -p backups
npm run cli -- backup backups/recall-backup.db
npm run cli -- export ./export
npm run cli -- import ./export
```

Backup uses SQLite's online backup API, so it can run while the app is active. Markdown export preserves the folder hierarchy and places unfiled quick notes in `_inbox/`. Import creates notes from `.md` files and reports skipped entries, including title conflicts. Use the database backup when you need to preserve the full application state.

## Self-hosting

Recall is designed for one user with access through a private Tailscale network. Authentication relies on that network boundary; the app does not provide a login screen. Keep the server on loopback for local use or place it behind private access controls.

An example service is provided in [deploy/recall.service](deploy/recall.service). For an Ubuntu deployment, install dependencies and configure `.env`, then adapt the service's `User`, `WorkingDirectory`, and executable paths to your machine. Its `ExecStartPost` also requires Tailscale to be installed and configured for Serve.

```sh
sudo cp deploy/recall.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now recall
```

The service builds the browser app at startup and restarts the process on failure. After updating server code, restart it with `sudo systemctl restart recall`.
