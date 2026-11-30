# Argus

One search across everything you've written and saved, spread over many apps and
folders, and a short brief built from what it finds.

Your thinking ends up in a dozen places: a notes vault, a to-do app's idea list, a mind
map, saved highlights, drafts. Argus reads them all, **read-only**, into one local index.
It finds every passage about a topic, by keyword and by meaning. Then, if you want, it
turns the best of them into a 1,300–2,000-word study brief: your position, your
recurring themes, where you contradict yourself, and your own vocabulary, each backed by
quotes in your own words.

![Search across sources](docs/screenshots/search.jpg)

![A quotes-only document](docs/screenshots/quotes.jpg)

## What it does

- **Pluggable sources.** You list what to read in `argus.sources.json`:
  - any of the built-in adapters for the companion apps,
  - a Markdown folder (an Obsidian vault, say),
  - any SQLite database, with queries written in the config,
  - or an adapter module you write yourself.
- **Voices kept apart.** Every passage is labelled as *your own words*, *condensed*
  (written by an AI from your material) or *reading* (other people's words you saved).
  Searches rank within each voice, so your loose spoken thoughts aren't buried under dense
  quotations, and the brief treats each kind differently.
- **Keyword and meaning search.** A stemmed full-text index (SQLite FTS5) is combined with
  local embeddings (`bge-small-en-v1.5`), so passages turn up even when they never use the
  topic's words.
- **AI-planned search** (optional). It turns your topic into core, related and loose
  terms, plus first-person "probe" sentences for meaning search. It sees only the topic, the
  names of your collections and a few snippets, never the whole archive. You can edit the
  terms and search again with no further AI calls.
- **The brief** (optional). An AI model reads *all* of your own-words passages that matched and
  a spread-out sample of the rest, within a character budget you can see before you
  start. The result is saved as Markdown in `dossiers/`. **Best quotes only** makes a
  document with no AI call at all.
- **Private terms.** Mark phrases as not for forward-facing use (`privateTerms` in
  `data/config.json`) and passages containing them are flagged, with an option to leave
  them out.
- **Incremental and safe.** Each source is re-read only when its file or folder changes.
  Source databases are opened read-only, and Argus never writes to them.

## Sources

Copy `argus.sources.example.json` to `argus.sources.json` (gitignored) and edit it. Paths
are relative to the file. Sources that don't exist are shown as *not found* and skipped.

```json
{
  "sources": [
    { "id": "notes", "label": "My vault", "adapter": "markdown", "dir": "~/Documents/Vault", "skip": ["Templates"] },
    { "id": "pocket", "adapter": "pocket", "file": "../pocket/data/pocket.db" },
    { "id": "highlights", "label": "Book highlights", "adapter": "sql", "file": "~/highlights.db",
      "items": [{ "kind": "highlight", "voice": "reading",
                  "sql": "SELECT id AS ref, text, book AS title, author, created_at AS date FROM highlights" }] },
    { "id": "mine", "adapter": "./adapters/example-adapter.js", "file": "~/my-app.db" }
  ]
}
```

- **`markdown`**: every `.md`, `.markdown` and `.txt` file under `dir`, skipping hidden
  folders and anything in `skip`. Front matter `title`, `author`, `date`/`created` and
  `voice` are used if present. Top-level subfolders become collections.
- **`sql`**: each entry in `items` is one query whose columns are named after item
  fields. `ref` and `text` are required; `title`, `author`, `date`, `place` and `extra` are
  optional.
- **Your own adapter**: a module exporting `{ label, read(q, has) }` for SQLite (`q` runs a
  read-only query, `has` checks a table exists) or `{ label, readFolder(dir) }` for
  anything else. See `adapters/example-adapter.js` and the field list at the top of
  `src/sources.js`.
- **Built-in adapters** for the companion apps, which expect each one cloned next to this
  repo:
  - [pocket](https://github.com/cognitiveecologies/pocket)
  - [connections](https://github.com/cognitiveecologies/connections)
  - [porch](https://github.com/cognitiveecologies/porch)
  - [resurface](https://github.com/cognitiveecologies/resurface)
  - [mindgarden](https://github.com/cognitiveecologies/mindgarden)
  - [worldbuilder](https://github.com/cognitiveecologies/worldbuilder)
  - [tracks](https://github.com/cognitiveecologies/tracks)
  - [appception](https://github.com/cognitiveecologies/appception)
  - [portfolio](https://github.com/cognitiveecologies/portfolio)

The example file also indexes `examples/notes/`, a few invented notes, so Argus has
something to search straight away.

## Run it

Requires **Node 22.5+** (for `node:sqlite`). Argus has **no dependencies and no build
step**.

```bash
node src/cli.js index              # build or refresh the index (add --force to re-read everything)
node src/cli.js search "attention" # keyword search in the terminal, no AI
node src/cli.js serve              # the web UI at http://localhost:6579 (--port to change)
```

**Meaning search** needs `@huggingface/transformers`. Either run
`npm install @huggingface/transformers` here (the model, about 130 MB, downloads into
`data/models/` on first use), or clone a sibling app that has it (Pocket, Resurface, Mind
Garden or Worldbuilder) next to this one, and Argus borrows its library and model
read-only. Without it, keyword search still works.

**AI features** (key terms and the brief) run through the
[Claude Code](https://claude.com/claude-code) CLI (`claude -p`) with no tools and no
project files, so each call costs only what it reads and writes. Install it and sign in,
or set `CLAUDE_BIN` to its path. Models and effort levels are chosen in the UI and stored
in `data/config.json`.

## How it works

- `src/sources.js`: adapters, and the loader for `argus.sources.json`.
- `src/indexer.js`: re-reads changed sources into `data/argus.db` (items, collections,
  links, FTS5).
- `src/meaning.js`: local embeddings and similarity.
- `src/search.js`: runs a plan of core, related and broad terms plus probes, and ranks
  within each voice.
- `src/planner.js` and `src/dossier.js`: the two AI calls.
- `src/server.js` and `public/index.html`: a small HTTP server and a single-file UI.

## Tests

```bash
npm test
```

## License

MIT. See [LICENSE](LICENSE).
