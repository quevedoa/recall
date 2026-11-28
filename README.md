# Recall

Single-user markdown notes app. See `ARCHITECTURE.md` for the design.

## Run

```sh
npm install
cp .env.example .env
npm start
npm test
```

## Models

All model access goes through `src/server/models/types.ts` (`LanguageModel`, `Embedder`). Providers are chosen in `src/server/models/index.ts`.

| Setting | Default | Effect when unset or `PLACEHOLDER…` |
|---|---|---|
| `ANTHROPIC_API_KEY` | placeholder | Ask and triage are disabled; everything else works |
| `ASK_MODEL`, `TRIAGE_MODEL` | `claude-haiku-5-5` | |
| `EMBEDDING_PROVIDER` | `local` | `voyage` uses `VOYAGE_API_KEY`; `openai` uses `OPENAI_API_KEY` (default model `text-embedding-3-small`). `EMBEDDING_MODEL` overrides the model. Falls back to `local` if the key is missing |

Switching embedding model re-embeds every chunk automatically.

## Deploy

```sh
sudo cp deploy/recall.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now recall
```

## Data

```sh
npm run cli -- backup backups/recall-$(date +%F).db
npm run cli -- export ./export
npm run cli -- import ./export
```
