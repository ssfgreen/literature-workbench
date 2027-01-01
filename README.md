# Literature Workbench

An open-source, epistemic-provenance literature review workbench: a token-conscious research CLI (`@lit-workbench/cli`), a Zotero reading loop, and a progressive live Turso/Vercel ancestry viewer (`@lit-workbench/web`).

## Key Capabilities

- **Epistemic Provenance & Anti-Sycophancy:** Distinguishes `human_read_deep` / `human_skimmed` / `agent_extracted` / `fulltext_unread` / `abstract_only` across every graph node, paper card, and PRISMA summary. Automated screening never replaces human inclusion decisions, and 3-channel discovery pairs database queries and citation snowballing with explicit counter-hypothesis sweeps.
- **Sealed Extractions:** Agent-drafted extractions, relevance rationales, and critical questions are stored sealed in SQLite/Turso (`lit sealed put`) and remain hidden from git and the viewer until the owner has deep-read the paper in Zotero (`lit db push` + `lit sealed export`).
- **Focus Reading:** An agent picks each listed paper's key passages (section headings, author claims, definitions and citations, in four of the palette colours) and `lit focus put` keeps only quotes verified verbatim against the paper's converted Markdown. The viewer shows the full text with those passages at full strength and the rest dimmed, with a coloured dot in the margin beside each one. Focus highlights are reading aids labelled `agent_draft`: they are never mixed with your own highlights, pushed to Zotero or used for read depth (skill: `skills/lit-focus-reading`).
- **Idea Cards & the Desk:** For a project's reading list, an agent writes index cards, one per quotable idea (a paper may have several): a verbatim quote that `lit cards put` verifies against the paper's text or abstract, a one-line description and keywords from one vocabulary per project. The Reading List's Desk view lays them out as a surface you pan and zoom, from keywords when zoomed out to the quote in context when zoomed in. The Feed view shows the same cards as one column to scroll on a desk or a phone, in shapes that follow each quotation, with an icon on every block of text for whose words they are (the authors', the agent's summary, yours), and your own likes, saves and comments. An agent may suggest which ideas are key, but the ring that marks one is yours alone (skill: `skills/lit-idea-cards`).
- **Memory:** Turn a passage you want to keep into a question and an answer in your own words, from any abstract, full text, highlight or Feed card. The viewer brings each one back on a widening schedule, from the next day out to a year, in a review session of a few minutes. The words are always yours: nothing is written or filled in by a model, and a prompt of agent origin could not be reviewed until you had accepted it.
- **Write:** A tab for your own drafts with an assistant beside them, in the page (with an Anthropic API key) or through Claude in your project (`lit write`, skill: `skills/lit-write`). Every word keeps its author: yours, AI or brought in. What the assistant changed or removed is marked in the margin with your request and its reason, a second model call says which changes you did not ask for, and each can be put back on its own. The history shows the draft after any step. See `docs/specs/write.md`.
- **Zotero Reading Loop:** Incremental sync (`lit zotero sync`, `lit zotero ingest`) pulls PDFs, converts them to page-anchored Markdown, syncs your highlights and child notes back to `notes/papers/` (`lit notes render`), derives read depth from your Zotero highlights and `#deep`/`#skimmed`/`#unread` tags, and pushes abstract highlights from the viewer back to Zotero PDFs (`lit zotero push-highlights`, keeping the most recent where one overlaps your own Zotero highlight) and the notes you wrote yourself on the Reading list and on project pages, not planning notes, back as child notes on each paper (`lit zotero push-notes`). Edits you make in Zotero to those copies come back into the viewer first; where both sides changed, the most recent edit wins and the other is kept in table `zotero_overwritten`.
- **Learn View (guided critical reading):** A three lesson course in the viewer (two walkthroughs, then solo practice) that marks what to read on the paper's own PDF from Zotero, takes a note for each reading move, has a model check the notes against the paper, and sends them to Zotero with the other notes. See `apps/web/README.md`.
- **2-Tier Progressive Live Turso Viewer:** Vercel serverless router (`apps/web/api/router.js`) backed by Turso (libSQL) streams Tier 1 core papers immediately and Tier 2 screening candidates progressively, with ETag caching, password middleware, optional sync passcode, and live Zotero/search job panels.
- **Pure-TS `mupdf` WASM PDF Converter + Optional `pymupdf4llm` Adapter:** Converts PDFs out of the box in Node 22 via `mupdf` WASM (`pdf.converter: "builtin-ts"`), or delegates to `python/pdf_to_markdown.py` (`pymupdf4llm` + Tesseract OCR) or any custom `command` template.
- **Declarative Domain Configuration (`lit.config.yaml`):** Configure project branding, institutional proxy/discovery URLs, discipline rules, keyword pre-screening terms, scoring rubrics, Zotero highlight palettes, and PDF conversion in a single YAML file (`lit config init`, `lit config show`).
- **Evidence Table:** Define your own comparison columns under `extraction.facets` in `lit.config.yaml` (key, label, path into an extraction's facets, allowed values) and push them with `lit config push`. The viewer's Evidence tab then lists every library paper's extraction facets side by side, with sorting, value filters, CSV and Markdown export, and `agent_draft` provenance badges. Only facet values are read: claims, quotes and other narrative stay sealed until a deep read, and sealed extractions appear only when you tick "Include sealed extractions".

## Architecture Overview

```
literature-workbench/
├── packages/
│   ├── core/                # @lit-workbench/core (pure shared logic: matching, abstract policy, discipline,
│   │                        #   pre-screen, relevance, admission, lens inference, palette, record schema)
│   └── cli/                 # @lit-workbench/cli (`lit` CLI, PRISMA-S, Zotero, Turso sync, mupdf WASM)
├── apps/
│   └── web/                 # @lit-workbench/web (React + Vite + D3 ancestry viewer + Vercel /api/router)
├── python/                  # Optional pymupdf4llm OCR converter (pdf_to_markdown.py) & quote locator
├── skills/                  # Agent skills (lit-deep-research, lit-focus-reading, lit-idea-cards, lit-write, pdf-to-markdown)
├── templates/
│   └── corpus/              # Starter corpus repo template (lit.config.yaml, charter, lens, workflows)
└── .github/workflows/       # CI + reusable GitHub Actions workflows for corpus repos
```

`@lit-workbench/core` holds the logic the CLI and the viewer must agree on, so `lit export` and the live
`/api/graph` endpoint compute the same thing. The CLI and the React viewer import it from source
(`@lit-workbench/core/match`); the Vercel API under `apps/web/api/` imports the compiled copy
(`@lit-workbench/core/dist/match.js`), which `npm run build` and `npm test` in `apps/web` build first.

## 2-Minute Quickstart

### 1. Install & Verify Locally

Requires **Node.js >= 22**.

```bash
git clone https://github.com/ssfgreen/literature-workbench.git
cd literature-workbench
npm install
npm run typecheck
npm test
npm run build
```

### 2. Initialize a Corpus Directory

Create a separate corpus repository (or directory) from `templates/corpus/` and initialize `lit.config.yaml`:

```bash
mkdir my-corpus && cd my-corpus
cp -r ../literature-workbench/templates/corpus/. .
cp .env.example .env.local

# Or generate lit.config.yaml directly via the CLI:
npm --prefix ../literature-workbench run lit -- --repo . config init --preset generic
npm --prefix ../literature-workbench run lit -- --repo . config show
```

Run zero-key academic API searches or local SQLite indexing right away:

```bash
npm --prefix ../literature-workbench run lit -- --repo . search-api "cognitive offloading" --source openalex
npm --prefix ../literature-workbench run lit -- --repo . export
```

### 3. A database without Turso (offline)

Every `lit db` and `lit works` command also runs against a local SQLite file. Set the database URL to a
`file:` path (relative to the corpus repo) instead of a Turso URL; no token is needed:

```bash
TURSO_DATABASE_URL=file:.lit/lit.sqlite npm --prefix ../literature-workbench run lit -- --repo . db migrate-works --verify
```

Add `.lit/` to the corpus repo's `.gitignore`: a database (and its `-wal`/`-shm` files) is not a
reviewable file. Paths under `data/` are refused, because CLI commands commit that folder. The viewer's
live API still needs Turso.

### 4. Live Viewer with Turso + Vercel

1. **Create a Turso database** and add `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` to `.env.local`.
2. **Migrate and push your corpus state:**
   ```bash
   npm --prefix ../literature-workbench run lit -- --repo . db migrate
   npm --prefix ../literature-workbench run lit -- --repo . db push
   ```
3. **Apply screening decisions straight to the database.** `lit candidates apply --db` reads the decisions
   saved in the viewer, applies them, writes the result back (keeping the works tables in step) and marks
   them applied, in one step and without changing the corpus files. `lit db pull` exports the result to
   files when you want them.
4. **Run the viewer locally** (`npm run dev` from the monorepo root) or **deploy `apps/web` to Vercel**:
   - Set Root Directory to `apps/web`.
   - Configure environment variables: `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `VIEWER_PASSWORD`, optional `SYNC_PASSCODE`, and for GitHub Actions triggers: `GITHUB_DISPATCH_TOKEN`, `GITHUB_REPO_OWNER`, `GITHUB_CORPUS_REPO`, `ZOTERO_API_KEY`, `ZOTERO_USER_ID`.

### Focus reading highlights

`lit focus` prepares a prompt per paper, stores a model's key passages after checking every quote, and
keeps the database in step (run `lit db migrate` first). The `lit-focus-reading` skill drives the loop for
a whole reading list:

```bash
lit focus prompt --estimate --list <manifest.json>        # papers, without_markdown, est_input_tokens
lit focus status --list <manifest.json> --pending         # ids with Markdown and no focus file
lit focus prompt <paper_id> --out /tmp/<paper_id>.prompt.md
lit focus put <paper_id> /tmp/<paper_id>.json --model <model id> [--replace] [--min-kept 0.5] [--dry-run] [--no-db]
lit focus push [--list <manifest.json>] [--text-only] [--dry-run]
lit focus status [--list <manifest.json>]
lit focus read <paper_id> [--model m] [--replace]          # one paper from start to finish with Claude Code; file only
lit focus rm <paper_id>
```

`put` writes `library/focus/<paper_id>.json` (commit it) and the tables `paper_fulltext`,
`agent_highlight_sets` and `agent_highlights`, which the viewer reads through `/api/focus-reading`.

**From the viewer.** A paper's page has a **Request AI highlights** button (`/api/focus-request`). It queues a
`focus_reading` job and starts the corpus repo's `focus-reading.yml`, which reads the paper with Claude Code
(no tools, and none of the run's other credentials), commits the focus file and pushes it to the database. The
corpus repo needs one secret: `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, uses a Claude subscription)
or `ANTHROPIC_API_KEY` (billed by use). Without either, the request fails and says so on the page.

### 4. Reusable GitHub Actions Workflows

Copy `templates/corpus/.github/workflows/` into your corpus repository so Zotero sync, search jobs, screening application, and Turso migrations run via thin callers referencing `ssfgreen/literature-workbench/.github/workflows/reusable-*.yml@main`:

- `reusable-zotero-sync.yml`
- `reusable-search.yml`
- `reusable-screening-apply.yml`
- `reusable-db-migrate.yml`
- `reusable-focus-reading.yml`

## License

MIT — see [LICENSE](LICENSE).
