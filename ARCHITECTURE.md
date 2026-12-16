#Notes App — Architecture

A single-user, markdown notes app. It starts as a website served from a personal Ubuntu server and reached from a laptop and phone over Tailscale.

## Requirements

1. Notes live in nested folders. A folder can hold folders and notes.
2. Notes can link to other notes.
3. Every note is markdown, parsed and rendered properly.
4. One search bar searches note titles and note text, and can also answer a question using the notes as context.
5. There are two kinds of note: a normal note, and a quick note that is captured with no title or location. A background job suggests where a quick note belongs.

## Status of decisions

**Decided**

- Single user. No sharing or live collaboration.
- Real folders. A note cannot contain other notes.
- The quick-note job only suggests. It never files a note on its own.
- Runs on a personal Ubuntu server, reached over Tailscale.
- One monolith. No microservices.
- The editor autosaves, a save never silently overwrites a newer version, and the app refetches rather than using a live connection.
- A cheap model for the AI features and embeddings, lets start with API calls to Anthropics cheapest models, make them easy to exchange.

**Proposed defaults**

- SQLite as the source of truth, with markdown stored as text in a row (rather than `.md` files on disk).
- TypeScript for both the web app and the server.
- CodeMirror 6 as the editor, working directly on the markdown text.
- `[[Title]]` wiki-links.
- `claude-haiku-5-5` for both triage and Ask.
- When deleting a non-empty folder refuse and ask for confirmation.

## Shape

One process on the server does everything:

- serves the web app's files
- handles the API
- owns the SQLite file, including the full-text and vector indexes
- runs the background loop (reindexing and quick-note triage)
- makes outbound calls to the Claude API and the embedding provider

The only things outside the process are those two external APIs. Editing, folders, links, title search and keyword search never depend on them, so the app keeps working when one is down.

Inside the process the code is split into modules, not services:

| Module | Responsibility |
|---|---|
| API handlers | HTTP routes, request validation, the Ask stream |
| Storage | Reads and writes to SQLite; the version check on save; folder moves |
| Indexing | Parses markdown, extracts links, splits notes into chunks, embeds changed chunks |
| Search | Keyword search, vector search, and merging the two for Ask |
| Model calls | Claude requests for Ask and triage; embedding requests |
| Background loop | Finds notes that need reindexing and quick notes that need a suggestion |

## Deployment

- One process on the Ubuntu server, run as a system service.
- Reachable only over Tailscale. Tailnet membership is the only login in v1.
- Tailscale's `serve` feature provides HTTPS on the server's tailnet name. Phone browsers need a secure origin for things like installing the app to the home screen, and a later iOS app needs HTTPS by default.
- Authentication is kept as a single layer in the server, so a real login can be added later if the app is ever reached without Tailscale.
- Backups copy the one SQLite file using SQLite's online backup, not a plain file copy while the server is running.
- A rebuilt web app (`npm run build:web`) is served straight from `public/`, but server code only changes when the service restarts (`sudo systemctl restart recall`). Static files are sent with `Cache-Control: no-cache`, so phones pick up a new build on their next load; a home-screen web app left suspended can keep running an old one until it is closed and reopened.
- Debugging on a phone: the web app keeps a navigation log (page loads with their build stamp, history calls, back/forward events, link clicks) in localStorage. Open `<app>/#/debug` to read, copy or clear it. A home-screen web app has its own storage, so its log is only readable from inside it.

## Data model

`openDb` runs small migrations before creating the schema. The only one so far rebuilds an existing `notes` table once, because SQLite can't widen a `CHECK` constraint in place (`make_reminder` was added to `suggested_action`).

Seven tables in one SQLite file: five hold real data, two are indexes that can be deleted and rebuilt from `notes`.

### `folders` (data)

| Column | Notes |
|---|---|
| `id` | |
| `parent_id` | Null for a top-level folder |
| `name` | Unique among siblings |
| `position` | Sort order within the parent |

### `notes` (data)

Holds both normal notes and quick notes.

| Column | Notes |
|---|---|
| `id` | Stable for the life of the note, including when a quick note becomes a normal note |
| `kind` | `note` or `quick` |
| `folder_id` | Null for a note at the top level, and for every quick note |
| `title` | Unique within its folder; null for a quick note |
| `body_md` | The markdown text |
| `version` | Integer, incremented on every save |
| `created_at`, `updated_at` | |
| `indexed_at` | When the note was last chunked and embedded |
| `quick_status` | For quick notes: `inbox`, `filed` or `dismissed` |
| `suggested_action` | `append_to_note`, `new_note`, `make_reminder`, or `none` |
| `suggested_note_id`, `suggested_folder_id`, `suggested_title`, `suggestion_reason` | The current suggestion |
| `filed_into_note_id` | Where the text went, if it was appended to another note |

### `tasks` (data)

The Tasks board. Separate from notes: tasks are not indexed or searched, and don't appear in backlinks. A title can hold `[[links]]`, resolved from the top level like a note with no folder; renaming or moving a note or folder rewrites them in the same transaction, as it does for notes.

| Column | Notes |
|---|---|
| `id` | |
| `title` | Plain text with `[[links]]`, URLs and `[label](url)` links |
| `column_key` | `current`, `high`, `medium`, `low` or `backlog` |
| `position` | Sort order among the open tasks in the column, renumbered on every move |
| `done_at` | Null while open. Done is a state, not a column, so a restored task returns to its column |
| `created_at`, `updated_at` | |

### `reminders` (data)

Something to be reminded of, in the person's own words. A model plans the alerts; see "6. Reminders".

| Column | Notes |
|---|---|
| `id` | |
| `source_text` | What was typed, e.g. "order Ana's gift so it arrives by 1/20" |
| `answers` | Earlier follow-up questions and answers, sent back to the planner |
| `tz` | IANA time zone the request was made in (sent by the browser) |
| `title` | Short label from the planner; null until planned |
| `event_at`, `event_all_day`, `event_note` | The event it hinges on (the birthday, the departure), if any |
| `status` | `parsing` (waiting for a plan), `needs_input` (the planner asked `question`), `active`, `done` |
| `question`, `plan_reason` | The planner's question, and its one-line explanation of the plan |
| `source_note_id` | The quick note it came from, if any |
| `created_at`, `updated_at`, `done_at` | |

### `reminder_alerts` (data)

| Column | Notes |
|---|---|
| `id`, `reminder_id` | Deleted with the reminder |
| `fire_at` | UTC milliseconds |
| `message` | One sentence about what to do now |
| `urgency` | `gentle`, `normal` or `urgent` |
| `status` | `scheduled`, then `due` once its time comes, then `seen` or `dismissed`. Moving an alert (snooze) makes it `scheduled` again |

### `links` (rebuildable index)

| Column | Notes |
|---|---|
| `source_note_id` | The note containing the link |
| `target_note_id` | Null if the linked note does not exist yet |
| `target_text` | The text inside `[[...]]` |

### `chunks` (rebuildable index)

| Column | Notes |
|---|---|
| `id` | |
| `note_id` | A normal note or a quick note |
| `heading` | The heading the passage sits under |
| `text` | The passage, prefixed with the note's path and title |
| `hash` | Used to skip re-embedding unchanged passages |
| `embedding` | The vector, searched with the `sqlite-vec` extension |
| `embedding_model` | Which model produced the vector |

Chunk text and note titles are also held in SQLite's built-in full-text index (FTS5).

## How each requirement is met

### 1. Folders

- Folder names are unique among siblings and note titles are unique within a folder, so every note has one unambiguous path.
- Moving a note or folder is a one-row update, with a check that a folder is not moved into its own descendant.
- The browser loads the whole tree (folder names and note titles, no bodies) in one request.

### 2. Links

- A link is written `[[Title]]`, or `[[Folder/Title]]` when two notes share a title.
- On save, the server parses the body and rewrites that note's rows in `links`.
- Backlinks are a query on `links` by target.
- Renaming or moving a note rewrites the link text in the notes that point to it, in the same transaction.
- A link to a note that does not exist yet is allowed.

### 3. Markdown

- The markdown string is the stored document. Export is a dump of it into a folder of `.md` files; import reads one back.
- One parser (remark, with CommonMark, GFM tables, task lists and a wiki-link plugin) is shared by the browser renderer and the server indexer, so they cannot disagree on what a link is.
- Rendered HTML is sanitized.

### 4. Search

One search bar, three behaviours:

| Behaviour | When | How |
|---|---|---|
| Titles | As you type | Fuzzy match in the browser over the loaded tree |
| Keyword | As you type | Full-text search over chunks, with ranked snippets |
| Ask | Only on an explicit trigger | Retrieval plus a Claude answer, streamed |

Ask works like this:

1. The question is embedded.
2. Vector search and full-text search both run over `chunks`, and their results are merged.
3. The top chunks go to Claude as documents with the API's citations feature on, so each claim is tied to its source passage.
4. The answer and its citations stream back to the browser.

At personal scale (thousands of notes, tens of thousands of chunks) the vector search is a full scan, which is exact and fast enough. Because `chunks` is rebuildable, moving to another vector engine later is a rebuild, not a migration.

### 5. Quick notes

- **Capture:** one insert into `notes` with `kind = 'quick'`. The text is indexed so it is searchable while still in the Inbox.
- **Triage:** the background loop finds the nearest notes by vector, adds the folder outline, and asks Claude for a structured suggestion: append to a note, create a new note in a folder, turn it into a reminder, or no suggestion. The server checks the target against the candidates Claude was shown, then stores the suggestion on the row.
- **Accept, append:** the text is appended to the target note, and the quick note is marked `filed` with `filed_into_note_id` set and removed from the index.
- **Accept, new note:** the same row changes to `kind = 'note'` and gets the folder and title.
- **Accept, reminder:** a reminder is created from the text (`source_note_id` set), and the quick note is marked `filed` and removed from the index. Any quick note can be made a reminder by hand.
- **Dismiss:** the quick note stays in the Inbox for manual filing.

The target is re-checked when a suggestion is accepted, in case it was deleted or moved since.

### 6. Reminders

- **Capture:** the Reminder button (sidebar bottom bar, home page, Reminders page) takes free text and the browser's time zone. One insert with `status = 'parsing'`.
- **Planning:** the background loop sends the text to the triage model with the current local date and time and a calendar of the next 60 days with weekdays, so the model reads "Friday" or "1/20" off a list instead of doing date arithmetic. It returns, as structured output, a title, the event, 1-6 alerts in local wall time with an urgency each, and a reason. The prompt carries lead-time guidelines (shipping: about two weeks, 10 days, a week as the urgent last call, a few days; packing: the evening before and the morning of; "after" an event: about an hour after it starts).
- **Validation:** the server converts local times to UTC in the request's zone (DST-aware), drops invalid, past or far-off (over 400 days) alerts, sends untimed alerts at 09:00 (an untimed one for today, asked for after 09:00, goes now), merges alerts under 45 minutes apart, and caps them at 8. If nothing can be placed it stores the model's question (`needs_input`); the answer is appended to `answers` and planning runs again. A plan with neither alerts nor a question gets one alert now, so a request is never silently dropped. A plan is discarded if the reminder was edited while the model was working.
- **Live at once:** there is no approval step. The plan shows on the reminder, where each alert can be moved, reworded or removed, and alerts can be added by hand (which also answers a pending question). Editing the text plans it again from scratch.
- **Due:** the loop flips alerts to `due` when their time comes. Due alerts are listed at the top of the Reminders page and counted in the sidebar until handled: Done finishes the reminder and dismisses its later alerts, Snooze moves the alert, Got it marks it `seen`. A due alert that appears while the app is open also shows a notice.
- **Phone notifications:** the iOS shell books upcoming alerts as local notifications (`GET /api/reminders/upcoming`). The page tells the shell when the set of upcoming alerts changes, through a `recall` script message handler that does nothing in a normal browser.

## API

Plain HTTP with JSON, served from the same origin as the web app.

| Call | Purpose |
|---|---|
| `GET /api/tree` | All folders and note titles, no bodies |
| `GET / PUT / DELETE /api/notes/:id`, `POST /api/notes` | Read, save, delete, create; the read includes backlinks |
| `GET /api/notes?ids=1,2,3` | Up to 20 notes in the order asked: `id`, `kind`, `title`, `folderPath`, `body`, `updatedAt`. Missing ids are skipped. `folderPath` is `Folder/Sub` as in `[[links]]`, `""` at the top level, null for a quick note |
| `POST /api/notes/:id/append` | Append `text` to a note without a version check (for scripts and assistants); `separator` `auto` (default: nothing for an empty note, else a blank line) or `none`. Bumps the version and returns the note as the read does; 404 for a quick note |
| `POST / PATCH / DELETE /api/folders` | Create, rename or move, delete |
| `GET /api/search?q=` | Keyword hits with snippets, one per note (`limit`, default 20) |
| `GET /api/search?q=&mode=hybrid&limit=` | Ask's retrieval (vector + full text, merged with RRF) without the model call: chunks with `noteId`, `kind`, `folderPath`, `title`, `heading` and the section `text`, at most 2 per note; `limit` 1–30, default 8. Returns `mode: "keyword"` when the embedder failed and only full-text ranking was used. There is no relevance cutoff, so the tail can be loosely related |
| `POST /api/ask` | Streamed answer with citations |
| `POST /api/quick-notes`, `GET /api/quick-notes` | Capture; list the Inbox with suggestions |
| `POST /api/quick-notes/:id/accept`, `/dismiss` | Act on a suggestion |
| `GET / POST /api/tasks`, `PATCH / DELETE /api/tasks/:id` | List and add tasks; rename, move (`column` + `index`), mark done or restore (`done`), delete |
| `GET / POST /api/reminders`, `GET / PATCH / DELETE /api/reminders/:id` | List (open, plus the last 20 done) and create (`text`, `tz`); read; change the text (re-plans), answer the planner's question (`answer`), finish or reopen (`done`); delete |
| `POST /api/reminders/:id/alerts`, `PATCH / DELETE /api/reminder-alerts/:id` | Add an alert; move or snooze (`fireAt`), reword, mark `seen` or `dismissed`; remove |
| `GET /api/reminders/upcoming?limit=` | The next scheduled alerts of live reminders, for the phone to book as notifications |

Behaviours:

- **Autosave:** the editor saves about a second after typing stops, sending the whole body.
- **Version check:** each save includes the `version` the client loaded. If the note has changed since, the server rejects the save and the client reloads.
- **Refetching:** the app refetches the tree, Inbox, tasks and reminders when the tab regains focus, polls the Inbox while a quick note is waiting for a suggestion, and polls reminders every few seconds while one is being planned (every 30 seconds otherwise, so due alerts appear).
- **Ask stream:** the browser sends a `POST` and reads the response as a stream of events (text, citations, done). Closing the search bar aborts the request and the server cancels the Claude call.

## Background loop

There is no job queue. A loop inside the server process finds its own work:

- **Reindex:** notes whose `updated_at` is later than `indexed_at`. Each is split by heading, and only chunks whose hash changed are re-embedded.
- **Triage:** quick notes in the Inbox with no suggestion yet.
- **Reminders:** reminders in `parsing` are planned, and `scheduled` alerts whose time has come become `due`.

All are safe to repeat and are retried on failure. Nothing is lost on a restart, because the work is derived from the state of the rows.

## Models

- **Triage:** `claude-haiku-5-5`, with a structured output for the suggestion.
- **Reminder planning:** the triage model, with a structured output for the plan.
- **Ask:** `claude-haiku-5-5` to start, set in config. Move to `claude-sonnet-5-5` if answers are weak.
- **Embeddings:** a separate provider behind one small interface. The model name is stored with each vector, so switching provider means re-embedding everything, which is cheap at this size.

## UI
- Keep UI simple and minimal enough to interact with all the features, I will iterate on design at a later stage

## Later, not in v1

- An iOS app. It would use the same API over Tailscale, installed on a personal device.
- Offline capture of quick notes on the phone, sent when the connection is back.
- A real login, if the app is ever reached without Tailscale.
- Letting the triage job file a quick note on its own when it is confident.
