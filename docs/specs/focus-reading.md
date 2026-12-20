# Focus reading: agent-picked key passages over a paper's full text

Status: spec, not yet built. Scope: `packages/core`, `packages/cli`, `apps/web`, `skills/`.

A note on names. The viewer already has a "focus mode" (`FocusFrame`: one abstract and the notes on it). This feature is called **focus reading** throughout: CLI group `lit focus`, route `/api/focus-reading`, component prefix `FocusReading`, CSS prefix `fr-`. Do not rename the existing focus mode.

## 1. Goal and non-goals

### Goal

For each paper on a reading list that has page-anchored Markdown (`papers.jsonl` `markdown_path`), a Claude model picks the key passages and gives each one colour from the subset of the owner's highlight palette that describes the paper itself. The viewer shows the paper's full text with those passages at full strength and everything else dimmed, and a small coloured dot in the left margin beside the line where each passage starts. One toggle switches the dimming on and off.

### Fixed decisions

- Colours the agent may use: `purple` (Framing: section heading), `yellow` (Claim: important author claim), `orange` (Concept: definition), `blue` (Link: citation to other work). Never `green`, `red`, `magenta` (the owner's stance) or `grey`. Hex values and labels come from `effectivePalette()` in `packages/core/src/highlights.ts`.
- The reader renders the converted Markdown. A PDF view is a later, separate piece.
- Agent highlights are never pushed to Zotero, never stored with or merged into the owner's highlights (`zotero_annotations`, `abstract_highlights`, `notes/papers/`), and never read by anything that derives `read_depth`. They are always labelled `agent_draft`.

### Non-goals (v1)

- No direct Anthropic API call from the CLI (see 5.5).
- No editing, dismissing or adding of agent highlights in the viewer; the route is read-only.
- No overlay of the owner's own Zotero highlights on the full text.
- No full text or agent highlights in the static export, in `/api/graph`, in `lit export` or in `lit notes render`.
- No splitting of very long papers into several prompts.

## 2. Provenance rule chosen

Focus highlights are **reading aids under rule 1** of `CONTRIBUTING.md`, not sealed artifacts under rule 2. They are stored unsealed and served before the owner has read the paper, because their whole purpose is to guide a first reading. This is acceptable where an extraction is not, for three reasons, each of which the implementation must keep true:

1. A highlight is a verbatim span of the authors' own text. Nothing reaches the store unless it is verified as a substring of the paper (section 4.3).
2. The colour subset only describes the paper (heading, claim, definition, citation). It cannot express agreement, doubt or relevance to the thesis.
3. The only agent prose is the short rationale (`why`, at most 200 characters). The prompt requires it to say what role the passage plays in the paper, not whether it is right or useful. It is shown only on hover or tap.

Consequences to implement:

- `lit focus` never writes `papers.read_depth`, `paper_reading_state`, `sealed_artifacts`, `zotero_annotations` or `abstract_highlights`, and never calls anything in `zoteroReading.ts`, `zoteroHighlights.ts` or `notesRender.ts`. A paper with focus highlights is not thereby `agent_extracted`.
- The new tables are read only by `/api/focus-reading` and `lit focus`.
- Every stored set, every API payload and the reader's header carry `provenance: "agent_draft"` and the model name.
- Add one sentence to `CONTRIBUTING.md` rule 2 (work package E): "Focus reading highlights (`agent_highlights`) are verbatim reading aids under rule 1 and are not sealed; they must stay limited to the four descriptive colours and to quotes verified against the paper's text."

## 3. Data model

### 3.1 Reader text

The stored and rendered text is not the raw Markdown file but a deterministic projection of it, the **reader text**, produced by `toReaderText()` in core (4.2). All highlight offsets are UTF-16 code unit offsets into the reader text, `[start, end)`.

Reader text, format version 1:

- Line endings become `\n`. The YAML front matter block at the top is removed.
- `<!-- page N -->` and `<!-- page N | full-page OCR -->` markers are kept (the reader draws page dividers from them and the prompt uses them for page hints).
- Figure blocks written by `python/pdf_to_markdown.py` (`<!-- figure p.N | kind | source -->`, the bold caption line, a blank line, then the body) are handled by kind. `diagram` bodies (the fenced `text` layout block of OCR words) are dropped and replaced by the single line `*[Figure on p. N: text omitted]*`. `table` and `text` bodies are kept, with the marker comment, so the reader can draw them as figure blocks. A body ends at the closing fence, or at the first blank line when it is not fenced.
- Nothing else is changed.

Measured on a real corpus, dropping diagram bodies takes the average paper from about 115 KB to about 93 KB (roughly 23,000 tokens), and the largest paper on a typical list is about 320 KB. `lit focus` refuses a reader text above 2,000,000 characters (reported, not stored), which keeps one row well under Turso's and Vercel's (4.5 MB response) limits.

### 3.2 Files in the corpus repository

File first, database second, like the rest of the workbench. `lit focus put` writes one file per paper, `library/focus/<paper_id>.json` (new `PATHS.focusDir` in `packages/cli/src/config.ts`), and the database is a projection of these files plus the Markdown. This keeps the token spend reviewable and recoverable; the reader text itself is not written to a file because it is derived from `_markdown/`.

```json
{
  "paper_id": "smith2020example",
  "provenance": "agent_draft",
  "schema_version": 1,
  "prompt_version": 1,
  "model": "claude-...",
  "created_at": "2027-01-05T10:00:00.000Z",
  "reader_text_version": 1,
  "text_sha256": "<sha256 of the reader text the anchors refer to>",
  "proposed": 41,
  "coverage": 0.094,
  "passages": [
    { "seq": 0, "start": 1520, "end": 1688, "colour": "yellow", "quote": "<exact slice of the reader text>", "why": "States the main finding.", "page": 2 }
  ]
}
```

### 3.3 Database tables

New migration `packages/cli/db/migrations/0005_focus_reading.sql`, applied by `lit db migrate`. If `packages/cli/db/schema.sql` is expected to mirror the migrations (check `packages/cli/test/migrations.test.ts`), add the same tables there.

```sql
CREATE TABLE IF NOT EXISTS paper_fulltext (
  paper_id       TEXT PRIMARY KEY,
  format_version INTEGER NOT NULL,
  sha256         TEXT NOT NULL,
  source_sha256  TEXT NOT NULL,
  chars          INTEGER NOT NULL,
  pages          INTEGER,
  body           TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_highlight_sets (
  paper_id       TEXT PRIMARY KEY,
  provenance     TEXT NOT NULL DEFAULT 'agent_draft' CHECK (provenance = 'agent_draft'),
  schema_version INTEGER NOT NULL,
  prompt_version INTEGER,
  model          TEXT,
  text_sha256    TEXT NOT NULL,
  proposed       INTEGER NOT NULL,
  kept           INTEGER NOT NULL,
  coverage       REAL NOT NULL,
  created_at     TEXT NOT NULL,
  pushed_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_highlights (
  paper_id TEXT NOT NULL,
  seq      INTEGER NOT NULL,
  start    INTEGER NOT NULL,
  "end"    INTEGER NOT NULL,
  colour   TEXT NOT NULL CHECK (colour IN ('purple', 'yellow', 'orange', 'blue')),
  quote    TEXT NOT NULL,
  why      TEXT,
  page     INTEGER,
  PRIMARY KEY (paper_id, seq)
);
```

`sha256` is of `body`; `source_sha256` is of the Markdown file, so an unchanged file is skipped without recomputing. One live set per paper: a push deletes the paper's `agent_highlights` rows and writes the new set, the `agent_highlight_sets` row and (when changed) the `paper_fulltext` row in a single batch, so `agent_highlight_sets.text_sha256` always equals `paper_fulltext.sha256`. These tables are not part of the `lit db push` and `lit db pull` three-way plan in `dbSync.ts`; `lit db backup` picks them up through `sqlite_master`.

## 4. Core shared logic

New file `packages/core/src/focusReading.ts`, exported from `packages/core/src/index.ts`. Pure, no Node imports (the hash is computed by callers). The API imports it as `@lit-workbench/core/dist/focusReading.js`.

### 4.1 Constants and types

```ts
import type { ColourClass } from "./highlights.ts";

export const FOCUS_COLOURS = ["purple", "yellow", "orange", "blue"] as const satisfies readonly ColourClass[];
export type FocusColour = (typeof FOCUS_COLOURS)[number];
export const isFocusColour = (c: unknown): c is FocusColour;

export const READER_TEXT_VERSION = 1;
export const FOCUS_SCHEMA_VERSION = 1;
export const FOCUS_LIMITS = {
  maxPassages: 120,
  minQuote: 12,       // normalised characters; purple may be shorter, see 4.3
  maxQuote: 1200,     // source characters of the anchored span
  maxWhy: 200,
  maxTextChars: 2_000_000,
} as const;

export interface FocusPassageInput { quote: string; colour: string; why?: string; page?: number }
export interface FocusInput { schema_version: number; paper_id?: string; model?: string; passages: FocusPassageInput[] }
export interface AnchoredPassage { seq: number; start: number; end: number; colour: FocusColour; quote: string; why: string | null; page: number | null }
export type DropReason = "bad_colour" | "too_short" | "too_long" | "not_found" | "overlap" | "in_figure";
export interface AnchorResult {
  anchored: AnchoredPassage[];                                    // in document order, seq renumbered from 0
  dropped: Array<{ index: number; reason: DropReason; quote: string }>; // quote cut to 80 characters
  coverage: number;                                               // non-purple anchored characters / text length
}
```

### 4.2 Reader text and pages

```ts
export interface ReaderText { version: number; text: string; pages: number; figuresDropped: number }
export function toReaderText(markdown: string): ReaderText;

/** [start, end) of each page's text, from the page markers; empty when there are none. */
export function pageRanges(text: string): Array<{ page: number; start: number; end: number }>;
export function pageAt(text: string, offset: number): number | null;
/** [start, end) of each kept figure block (marker comment to end of body). */
export function figureRanges(text: string): Array<{ page: number | null; start: number; end: number }>;
```

`toReaderText` must be idempotent: `toReaderText(toReaderText(md).text).text` equals the first result.

### 4.3 Normalisation and anchoring

```ts
export interface NormalisedText {
  text: string;
  /** For normalised character i: the source offset where it starts, and where it ends. Length = text.length. */
  starts: Uint32Array;
  ends: Uint32Array;
}
export function normaliseWithMap(source: string): NormalisedText;
export function normaliseForQuote(s: string): string; // = normaliseWithMap(s).text

export function parseFocusInput(raw: unknown): { ok: true; input: FocusInput } | { ok: false; error: string };
export function anchorPassages(text: string, passages: FocusPassageInput[]): AnchorResult;
/** Re-anchor stored passages on a changed text, using each old start as the position hint. */
export function reanchorPassages(text: string, prior: AnchoredPassage[]): AnchorResult;
```

`normaliseForQuote` moves here from `packages/cli/src/sealed.ts`, which then imports it (work package B makes that one-line change; the existing sealed tests must pass unchanged). The rules are the existing ones, applied in one left-to-right pass so the map can be kept: NFKC per character (ligatures), HTML comments and tags become one space, curly quotes and all dashes fold to `'`, `"` and `-`, a hyphen followed by a line break between two word characters is removed, `*`, `_` and backticks are removed, lower case, whitespace runs collapse to one space, leading and trailing space trimmed. A core test asserts that the mapped version gives the same string as the old regular-expression version on a fixture set.

`anchorPassages`, for each passage in input order:

1. Reject `bad_colour` if the colour is not in `FOCUS_COLOURS`. Cut `why` to `maxWhy` characters; blank becomes null.
2. Normalise the quote. Reject `too_short` when under `minQuote`, unless the colour is purple, the quote has at least 3 normalised characters, and the match in step 3 covers a whole source line apart from leading `#` characters and whitespace (a heading line).
3. Find the quote in the normalised text. With a `page` hint and page markers present, search that page first, then that page joined with the one before and the one after, then the whole text. Among several matches take the first that does not overlap an already anchored passage. No match: `not_found`.
4. Map back to source offsets with `starts` and `ends`, then trim the span so it neither starts nor ends on whitespace, `*`, `_`, a backtick or inside an HTML tag or comment. Reject `too_long` above `maxQuote`, `in_figure` when the span intersects a `figureRanges` entry, `overlap` when it intersects an earlier accepted span.
5. Store `quote` as the exact source slice `text.slice(start, end)` and `page` as `pageAt(text, start)`.

`parseFocusInput` rejects an input with more than `maxPassages` passages outright, so no passage is dropped only for being over the limit. A passage may cross a paragraph break or a page marker; the viewer splits it per block.

## 5. CLI: `lit focus`

New file `packages/cli/src/focus.ts` exporting `runFocusCommand(positional, flags)`, wired as `case "focus"` in `packages/cli/src/index.ts` (with a help line). All output is JSON on stdout except `prompt`, which prints the prompt. Paper selection, shared by `status`, `push` and `prompt --estimate`: explicit ids, or `--list <manifest.json>` (a reading list manifest: `{ "items": [{ "item_id": "..." }] }`), or `--project <tag>` (rows of the `reading_list` table through `fetchReadingList`), or `--all` (every paper with a `markdown_path`).

### 5.1 `lit focus prompt <paper_id> [--out <file>] [--max-tokens N]`

Prints the full prompt for one paper: the instruction text of section 6.2, the JSON shape, then the reader text between `<paper>` tags, exactly as `toReaderText` gives it (so page markers are visible and quotes can be copied verbatim). Fails with a clear message when the paper is unknown, has no `markdown_path`, or the file is missing. Token estimate from `estimateTokensFromText` (`budget.ts`); above `--max-tokens` (default 120000) it prints nothing and exits 1 with the estimate. `--out` writes the prompt to a file, which must be outside the corpus repository (`isInsideRepo` from `sealed.ts`).

`lit focus prompt --estimate <selection>` prints `{ papers, without_markdown: [ids], est_input_tokens, largest: { paper_id, est_tokens } }` and no prompt. The skill uses it for the budget gate.

### 5.2 `lit focus put <paper_id> <file.json | -> [--model m] [--replace] [--min-kept 0.5] [--dry-run] [--no-db]`

1. Read and `parseFocusInput` the file (refused when inside the corpus repository; `-` is stdin). If the body names a `paper_id` it must match.
2. Build the reader text from the paper's Markdown and run `anchorPassages`.
3. If `kept / proposed` is below `--min-kept`, or nothing is kept, store nothing and exit 1 (the report is still printed). This catches a model that paraphrased.
4. Refuse to overwrite an existing `library/focus/<id>.json` without `--replace`.
5. Write the file of 3.2. Unless `--no-db`, or when no database is configured (then say so in the report), upsert the reader text and the set as in 3.3. A missing table gives "Run `lit db migrate` first."

Report:

```json
{ "paper_id": "smith2020example", "proposed": 41, "kept": 38, "coverage": 0.094,
  "by_colour": { "purple": 7, "yellow": 19, "orange": 4, "blue": 8 },
  "dropped": [{ "index": 12, "reason": "not_found", "quote": "first 80 characters" }],
  "warnings": ["coverage 0.031 is below the 0.05 target"],
  "file": "library/focus/smith2020example.json", "db": "written", "replaced": false }
```

Warnings (not errors): coverage outside 0.05 to 0.15, no purple passage, more than half the passages one colour other than yellow.

### 5.3 `lit focus push [<selection>] [--text-only] [--dry-run]`

Brings the database in step with the files. For each selected paper with Markdown: compute the reader text; upsert `paper_fulltext` when `source_sha256` or `format_version` differs. If `library/focus/<id>.json` exists and its `text_sha256` differs from the new reader text (the paper was reconverted), run `reanchorPassages`, rewrite the file with the new offsets and hash, and report what was dropped. Then replace the set in the database when it differs. `--text-only` uploads reader text for papers without a focus file too, so the plain full text can be read in the viewer; without it, only papers that have a focus file are sent. Writes go one paper per batch. Default selection: every paper with a focus file. Report: `{ text_written, text_unchanged, sets_written, sets_unchanged, reanchored: [{ paper_id, kept, dropped }], skipped: [{ paper_id, reason }] }`.

### 5.4 `lit focus status [<selection>] [--pending]` and `lit focus rm <paper_id>`

`status` lists, per paper: `has_markdown`, `has_file`, `kept`, `coverage`, `model`, `in_db`, `stale` (file hash differs from current reader text). `--pending` prints only the ids that have Markdown and no focus file, one JSON array, for the skill to iterate. `rm` deletes the file and the paper's rows in `agent_highlights` and `agent_highlight_sets` (the reader text stays).

### 5.5 Why no direct API path in v1

The repository has no Anthropic SDK, no key handling and no retry or cost accounting for model calls; all agent output arrives through Claude Code writing files that a `lit` command validates (`lit sealed put`). `prompt` and `put` follow that pattern and are the seam for a later `lit focus run` (one Messages API call per paper between the two). It is not trivial enough to include now: it adds a dependency, a secret and a second budget path for a job that a Claude Code session already does.

## 6. Skill: `skills/lit-focus-reading/SKILL.md`

### 6.1 Outline

Front matter `name: lit-focus-reading`, with a description that triggers on "focus reading", "AI highlights for the reading list", "pick key passages". Body:

1. **Rules.** Only the four colours. Quotes are copied verbatim from the prompt, never retyped from memory or tidied. Never write `read_depth`, never `lit mark-read`, never touch `notes/` or Zotero. Never commit the model's raw JSON; it lives in a temporary directory outside the corpus and is deleted after `put`.
2. **Budget gate.** Run `lit focus prompt --estimate --list <manifest>` and show the owner the paper count, the token estimate and the papers without Markdown. Wait for approval (lit-deep-research golden rule 2). A list of about 50 papers is on the order of one million input tokens.
3. **Loop.** `lit focus status --list <manifest> --pending` gives the ids. For each, start one subagent (one paper per subagent, so no paper's text stays in the driver's context; a few in parallel) with the task: run `lit focus prompt <id> --out <tmp>/<id>.prompt.md`, read that file, follow it, write `<tmp>/<id>.json`, run `lit focus put <id> <tmp>/<id>.json --model <model id>`, and return only the `put` report.
4. **Repair.** If `put` exits 1 or more than a fifth of the passages were dropped as `not_found`, the subagent re-reads the dropped quotes in the prompt file, corrects them to verbatim text and runs `put --replace` once. No third attempt; report the paper as failed.
5. **Finish.** `lit focus push --list <manifest>`, then `lit focus status --list <manifest>`, then `lit budget log --task focus_reading ...` with an honest `--measurement` (golden rule 3). Tell the owner which papers failed or had no Markdown, and that the focus files under `library/focus/` are ready to commit.

### 6.2 Instruction text (printed by `lit focus prompt`, `prompt_version` 1)

Kept as an exported constant `FOCUS_PROMPT_V1` in `packages/cli/src/focus.ts` and quoted in the skill for reference.

> You are preparing a reading aid for a researcher who has not yet read the paper below. Pick the passages a careful reader would highlight on a first pass, so that reading only those passages gives the paper's structure, its main claims, its key definitions and the prior work it leans on.
>
> Give each passage exactly one colour:
>
> - `purple`: a section heading. Quote the heading text itself. Mark every main section heading and those subsection headings that help navigation.
> - `yellow`: an important claim by the authors: a research question, hypothesis, contribution, main result, limitation they state, or conclusion.
> - `orange`: a definition: a sentence in which the authors define or operationalise a term, construct or measure they rely on.
> - `blue`: a citation to other work that matters for understanding this paper: the sentence or clause that says what the cited work found or argued, including the citation.
>
> Use no other colour. Do not mark what you find interesting, agreeable, doubtful or relevant to any project; describe the paper only.
>
> Rules for each passage:
>
> - `quote` must be copied character for character from the paper text, as one contiguous span. Do not paraphrase, correct, shorten with ellipses or join separate places.
> - A passage is usually one sentence. Use a clause when a sentence is long, and at most three sentences when they cannot be separated. Never a whole paragraph.
> - Passages must not overlap. If a sentence is both a claim and a definition, choose the better fit.
> - Take nothing from the reference list, figure or table text, author details, acknowledgements or page headers and footers.
> - `page` is the number in the nearest `<!-- page N -->` marker above the passage.
> - `why` is one short sentence (at most 150 characters) saying what the passage does in the paper, for example "States the second research question." or "Defines the dependent measure." Do not evaluate the claim or say why it matters to anyone.
>
> How much: aim for the yellow, orange and blue passages together to cover 5 to 15 percent of the body text, nearer 5 percent for a long paper. For a typical conference paper that is roughly 20 to 40 such passages, mostly yellow, plus the headings. Spread them through the paper in proportion to where the substance is; do not stop after the introduction. Never return more than 100 passages.
>
> Return only JSON of this shape, in document order:
>
> `{ "schema_version": 1, "paper_id": "<id>", "model": "<your model id>", "passages": [ { "quote": "...", "colour": "yellow", "page": 3, "why": "..." } ] }`

## 7. API: `GET /api/focus-reading`

New file `apps/web/api/_routes/focus-reading.js`, registered in `apps/web/api/router.js` (`"focus-reading": focusReading`), and so behind `middleware.js` like every route. Written as `createFocusReadingHandler(deps = { dbConfigured, query })` for tests. GET only (405 otherwise). It never creates tables; a "no such table" error is answered as an empty result with `migrated: false`.

- `GET /api/focus-reading` gives the index, without any text:
  `{ ok, configured, migrated, papers: [{ paper_id, chars, pages, kept, coverage, model, created_at }] }`. One row per `paper_fulltext` row, left-joined to `agent_highlight_sets` (`kept` is null when there is text but no set). `Cache-Control: private, no-cache` with an ETag over the rows.
- `GET /api/focus-reading?paper_id=<id>` (validated with `ID_PATTERN`) gives one paper:

```json
{ "ok": true, "paper_id": "smith2020example",
  "text": { "format_version": 1, "sha256": "...", "chars": 93000, "pages": 12, "body": "..." },
  "highlights": { "provenance": "agent_draft", "model": "claude-...", "prompt_version": 1, "created_at": "...",
                  "coverage": 0.094, "stale": false,
                  "items": [{ "seq": 0, "start": 1520, "end": 1688, "colour": "yellow", "quote": "...", "why": "...", "page": 2 }] } }
```

  404 `{ ok: false, error }` when there is no text for the paper. `highlights` is null when there is no set. If the set's `text_sha256` differs from the text's `sha256`, `stale` is true and `items` is empty. Items whose colour is not in `FOCUS_COLOURS`, or whose range is out of bounds, are left out. ETag is the text hash plus the set's `created_at`; answer 304 to a matching `If-None-Match`.

`apps/web/test/apiRouter.test.ts` lists the expected routes and their count (16); add `focus-reading` and make it 17.

## 8. Viewer

### 8.1 User flow

- **Reading list.** `ReadingListTable` loads the index once. A row whose paper has reader text shows a small "Full text" chip (with the four-dot glyph when it has agent highlights, title "AI focus highlights available"). Clicking the chip opens the focus reading page for that paper. Clicking the row still opens focus mode, as now.
- **Focus mode** (the reading list's and a project's, both through `FocusFrame`). When the current work has reader text, the footer bar shows a "Full text" button (key `f`). It swaps the abstract in the left pane for the reader; the notes pane, Next and Back stay as they are, so the owner reads the dimmed full text and writes the note beside it. `f` again, or "Abstract", goes back. The choice is kept while moving through the list (works without reader text show the abstract with the line "No full text loaded for this work").
- **Paper page.** `PaperPage` gets a "Read full text" button in its toolbar and a "Full text" entry in its section nav when the paper has reader text. It opens the focus reading page.
- **Focus reading page.** URL `?tab=paper&paper=<id>&reader=1` (new boolean `reader` in `UrlState`, parsed and written in `apps/web/src/utils/urlRouter.ts`). `App.tsx` renders `FocusReadingPage` instead of `PaperPage` when it is set. Back returns to the paper page or the tab it was opened from.
- The feature needs the live API. On a static data source (`isLiveDataSource()` false) no chip or button is shown.

### 8.2 Files

- `apps/web/src/utils/readerBlocks.ts` (pure): parse reader text into blocks and inline runs that keep source offsets, and cut runs by highlights.
- `apps/web/src/utils/focusReadingStore.ts`: `useFocusIndex()` (the index, fetched once and shared) and `useFocusPaper(paperId)` (`{ state: "loading" | "none" | "error" | "ok", text, highlights }`, cached per paper in memory), plus `loadFocusPrefs()` and `saveFocusPrefs()` (`localStorage` key `lit.focusReading.v1`: `{ dim: boolean, hidden: FocusColour[] }`).
- `apps/web/src/components/FocusReading.tsx`: `FocusReadingText` (the reader itself: toolbar, gutter, text, popover) and `FocusReadingPage` (title block, back button and `FocusReadingText` in the page shell).
- `apps/web/src/components/focusReading.css`, imported by `FocusReading.tsx`.
- Edits: `App.tsx`, `utils/urlRouter.ts`, `components/projects/FocusFrame.tsx`, `components/ReadingListTable.tsx`, `components/PaperPage.tsx`.

```ts
// readerBlocks.ts
export type Mark = "strong" | "em" | "code" | "sup" | "sub";
export interface Run { start: number; end: number; text: string; marks: Mark[]; href?: string }
export type Block =
  | { kind: "heading"; level: number; start: number; end: number; runs: Run[] }
  | { kind: "paragraph" | "quote" | "list_item"; start: number; end: number; runs: Run[]; ordered?: boolean }
  | { kind: "table"; start: number; end: number; rows: Run[][][] }          // rows, cells, runs
  | { kind: "code"; start: number; end: number; text: string }
  | { kind: "figure"; start: number; end: number; page: number | null; label: string; inner: Block[] }
  | { kind: "page"; start: number; end: number; page: number };
export function parseReaderBlocks(text: string): Block[];

export interface Piece { run: Run; text: string; hl: FocusHighlight | null; first: boolean } // first: first piece of that highlight
export function cutRuns(runs: Run[], highlights: FocusHighlight[]): Piece[];
```

### 8.3 Rendering

- **Markdown.** No Markdown library is added and no HTML string is ever injected: `parseReaderBlocks` returns data and React renders elements, as `utils/miniMarkdown.ts` does for notes. Each run's `start` and `end` are offsets in the reader text and `text` is what is displayed (markers removed, entities decoded). Supported: ATX headings, paragraphs (a single line break inside a paragraph is a space), bullet and numbered list items, pipe tables (in a horizontally scrolling wrapper), fenced code, block quotes, `**`, `*`, `_`, backticks, `<sup>`, `<sub>`, `<br>`, links (only `http`, `https`, `doi` and `mailto` become anchors), page markers and figure blocks. Converted PDFs are untidy, so the parser must never fail: an unmatched emphasis marker is dropped, an unknown tag is shown as text, any other HTML comment is skipped.
- **Highlights.** `cutRuns` splits runs at highlight boundaries. A highlighted piece is `<mark class="fr-hl fr-<colour>" data-seq="n" tabindex="0">`, with `--fr` set to the colour's hex from the palette (`COLOUR_BY_CLASS` in `utils/highlights.ts`) and background `color-mix(in srgb, var(--fr) 38%, transparent)`, the same tint as `.ah-mark`. No chip letter (that marks the owner's own highlights), which with the header label keeps the two visibly different. A passage that crosses blocks gives several marks with the same `data-seq`.
- **Dimming.** Opacity on a parent cannot be undone on a child, so every piece outside a visible highlight is wrapped in `<span class="fr-rest">`. With dimming on, the reader root has class `fr-dimmed` and `.fr-dimmed .fr-rest { opacity: var(--fr-dim, 0.32); }` with a 150 ms transition. Markdown headings are never dimmed (they keep the reader oriented). Page dividers and figure blocks are always faint. With dimming off everything is full strength and the tints and dots stay.
- **Margin dots.** The reader is a grid: a gutter (28 px, 18 px on a phone) and the text column (`max-width: 68ch`, the focus mode font and line height from `.proj-focus-abstract`). After layout, for each visible highlight take the first client rect of its first mark and place a dot in the gutter at that line's vertical centre (`position: absolute` inside the relatively positioned reader). Dots are 8 px circles filled with the colour's hex and a 1 px `var(--bg)` ring. Highlights that start on the same line (tops within 4 px) sit side by side, right-aligned against the text, up to three; beyond that a "+n" count. Positions are computed in one read pass then one write pass, in `useLayoutEffect`, and again from a `ResizeObserver` on the text column, on `document.fonts.ready`, and when the colour filter changes. Each dot is a `<button>` with `aria-label` "<Colour label>: <first 60 characters of the quote>".
- **Rationale.** Hovering or focusing a dot or a mark shows a small popover (`.fr-pop`, styled after `.ah-pop`): colour swatch and label (for example "Claim"), the rationale, "p. N", and the line "Picked by <model>. Agent draft, not your highlight." Clicking a dot scrolls its passage to the middle of the pane and flashes it for a second. Clicking a mark pins the popover; Esc or a click elsewhere closes it.
- **Toolbar** (sticky at the top of the reader pane): the provenance label "AI focus · agent draft" with the model and date in its title; the dim switch ("Dim the rest", `aria-pressed`, key `d`); the legend, which is also the filter: four chips (dot, label, count), each a toggle button, a hidden colour's passages being drawn as ordinary dimmed text with no dot; and "n passages, x% of the text". Labels: Heading, Claim, Definition, Citation (the `ABSTRACT_PALETTE` labels for those colours).
- **No highlights.** With text but no set, or a stale set, the full text is shown undimmed with the line "No AI focus highlights for this paper yet" and no toggle.
- **Keyboard.** `d` dim on or off; `]` and `[` next and previous visible passage (scrolls to it and opens its popover); `Esc` closes the popover, then leaves as before; `f` in focus mode switches abstract and full text. None of these fire while typing in the notes (`isTyping` in `FocusFrame`). They do not clash with focus mode's `j`, `k`, `n`, `o` and arrows, or with the abstract's `1` to `8`.
- **Mobile** (`max-width: 900px`): narrower gutter, 6 px dots, the toolbar's legend scrolls horizontally, there is no hover, and a tap on a mark or dot opens the popover as a bottom sheet (the `.ah-pop.ah-sheet` pattern). In focus mode on a phone the reader takes the paper pane; the notes stay below as now.
- **Consistency.** Use the existing variables (`--bg`, `--ink`, `--ink-faint`, `--accent`, `--font-sans`, `--focus-font`) and the quiet button style (`proj-focus-quiet`, `pp-chip`). No new colours apart from the palette hexes.
- **Performance.** A paper is a few hundred blocks; render it whole, memoise `parseReaderBlocks` per text hash and `cutRuns` per block, and do not virtualise.

## 9. Tests (generic fixtures only, invented text, no corpus data)

- `packages/core/test/focusReading.test.ts`: `toReaderText` (front matter, diagram body dropped, table kept, idempotent, page count); `normaliseWithMap` equals the old `normaliseForQuote` on a fixture set and its offsets slice back to the right source; anchoring across a line-end hyphen, a ligature, curly quotes, emphasis markers, a page marker in mid-sentence; the page hint choosing between two occurrences; each drop reason; short purple heading accepted only on a heading line; overlap; `reanchorPassages` after an insertion earlier in the text; coverage.
- `packages/cli/test/focus.test.ts` (with `helpers/repo.ts` and a local `file:` database): `prompt` contains the reader text and refuses a paper without Markdown; `prompt --estimate`; `put` writes the file and the three tables, reports dropped quotes, refuses below `--min-kept`, refuses a file inside the repo, needs `--replace`; `push` skips unchanged rows, re-anchors after the Markdown changes, `--text-only`; `status --pending`; `rm`. Provenance guard: after `put` and `push`, `data/papers.jsonl` is byte-identical and `paper_reading_state`, `sealed_artifacts`, `zotero_annotations` and `abstract_highlights` are untouched; and a source check that `zoteroReading.ts`, `zoteroHighlights.ts`, `notesRender.ts` and `export.ts` do not mention `agent_highlight`.
- `packages/cli/test/migrations.test.ts`: migration 0005 applies on a fresh and on an existing database; the colour CHECK rejects `green`.
- `apps/web/test/focusReadingApi.test.ts`: index and paper shapes, 404, missing tables, stale set gives no items, a bad colour row is left out, ETag and 304, non-GET gives 405. `apps/web/test/apiRouter.test.ts`: route list updated.
- `apps/web/test/readerBlocks.test.ts`: block kinds, run offsets slice back to the displayed text, unmatched markers, tables, figure and page blocks, `cutRuns` over nested emphasis and over a block boundary, no highlight inside a hidden colour.
- `apps/web/test/urlRouter.test.ts`: `reader=1` round trip.
- `apps/web/e2e/` (optional, if the existing harness makes it cheap): the dim switch changes the opacity of `.fr-rest`, and there is one dot per visible passage.

## 10. Work packages

All five can start at once: the interfaces between them are sections 3.3 (tables), 4 (core signatures) and 7 (API payload), which are fixed here. A is small and should land first; B, C and D import from it and can stub until it does.

| WP | What | Owns (no other package edits these) | Depends on |
|---|---|---|---|
| A | Core logic | `packages/core/src/focusReading.ts`, `packages/core/src/index.ts` (one export line), `packages/core/test/focusReading.test.ts` | none |
| B | CLI and storage | `packages/cli/src/focus.ts`, `packages/cli/db/migrations/0005_focus_reading.sql`, `packages/cli/db/schema.sql` (if mirrored), `packages/cli/src/index.ts` (the `focus` case and help), `packages/cli/src/config.ts` (`focusDir`), `packages/cli/src/sealed.ts` (import `normaliseForQuote` from core), `packages/cli/test/focus.test.ts`, `packages/cli/test/migrations.test.ts` | A (section 4), tables (3.3) |
| C | API route | `apps/web/api/_routes/focus-reading.js`, `apps/web/api/router.js`, `apps/web/test/focusReadingApi.test.ts`, `apps/web/test/apiRouter.test.ts` | tables (3.3), `FOCUS_COLOURS` from A |
| D | Viewer | `apps/web/src/utils/readerBlocks.ts`, `apps/web/src/utils/focusReadingStore.ts`, `apps/web/src/components/FocusReading.tsx`, `apps/web/src/components/focusReading.css`, edits to `App.tsx`, `utils/urlRouter.ts`, `components/projects/FocusFrame.tsx`, `components/ReadingListTable.tsx`, `components/PaperPage.tsx`, `apps/web/test/readerBlocks.test.ts`, `apps/web/test/urlRouter.test.ts` | API payload (7); develops against a fixture payload |
| E | Skill and docs | `skills/lit-focus-reading/SKILL.md`, `README.md` (one capability bullet and the `lit focus` commands), `CONTRIBUTING.md` (the sentence in section 2), `apps/web/README.md` if it lists routes | CLI flags (5), prompt text (6.2) |

D is the largest and can be split in two if wanted: D1 `readerBlocks.ts`, `FocusReading.tsx`, the CSS and their tests against a fixture; D2 the store and the five entry-point edits. The prompt constant `FOCUS_PROMPT_V1` belongs to B; E quotes it.

## 11. Acceptance criteria

1. `npm run typecheck`, `npm test` and `npm run build` pass for all three packages.
2. On a corpus with a reading list manifest, the skill run ends with a focus file for every listed paper that has Markdown (or a named failure), and `lit focus status` shows them in the database.
3. Every stored passage satisfies `readerText.slice(start, end) === quote`, has one of the four colours, and no two passages of a paper overlap. A quote the model altered is dropped and named in the `put` report.
4. In the deployed viewer, behind the password, a listed paper opens in focus reading from the Reading list chip, from focus mode (`f`) and from the paper page; key passages are at full strength, the rest at about one third opacity, and each passage has a dot of its colour in the left margin beside its first line.
5. The dim switch and `d` turn the dimming off and on without reloading; the choice and the colour filter survive a reload.
6. Hover or tap on a dot or passage shows the rationale and the agent draft label with the model.
7. After generating and pushing highlights, `papers.jsonl`, every paper's `read_depth`, `paper_reading_state`, the Zotero library and `notes/papers/` are unchanged, and `/api/annotations`, `/api/abstract-highlights`, `/api/graph` and the static export contain no agent highlight.
8. A reconverted paper keeps the highlights whose quotes still occur after `lit focus push`, and reports the rest.
9. No file added to this repository contains text from a real corpus.

## 12. Open risks

- **Conversion quality.** Two-column PDFs, running headers, broken emphasis and split words in the Markdown make some passages unquotable and some rendering ugly. Mitigation: normalised matching, a tolerant renderer, the drop report. A paper with poor Markdown will have thin highlights; `lit focus status` shows coverage so these are visible.
- **Paraphrase and repeated phrases.** Models tidy quotes. The `--min-kept` gate and one repair pass bound this. A short phrase that occurs several times may anchor to the wrong occurrence when the page hint is wrong; the 12 character minimum and page-first search limit it.
- **Reading bias.** Dimming steers attention, so the agent's choice shapes a first reading even without any stance colour. That is the accepted purpose of the feature; the toggle, the agent label and the rule in section 2 are the safeguards. If the owner later wants these sealed for some papers, a per-paper switch would be a small addition.
- **Focus files in git.** `library/focus/*.json` holds verbatim spans of published papers in the corpus repository (already the case for `_markdown/`). If the owner prefers database only, `put --no-db` has an obvious counterpart to add, but file first is the default here because the generation cost is otherwise unrecoverable.
- **Stale offsets.** Offsets depend on `toReaderText`. Any change to it must raise `READER_TEXT_VERSION`; `lit focus push` then rebuilds text and re-anchors everything.
- **Margin dot measurement.** Client rect measurement can drift when fonts load late or the pane resizes during the focus mode keyboard fit on phones. The `ResizeObserver` and fonts hooks cover the known cases; verify on a phone.
- **Payload size.** A 300 KB paper is fetched whole. Acceptable with ETag caching; if lists grow to book-length texts, page-wise loading would be the next step.
- **Token cost.** About one million input tokens for a list of fifty papers. The budget gate shows this before anything is spent.

## Implementation notes (work packages A, B, C, E)

- Core also exports `coverageOf(text, passages)`; all section 4 names and signatures are as written.
- `lit db migrate` applies `db/schema.sql`, not the numbered migrations, so the three tables are in both `schema.sql` and `0005_focus_reading.sql` (`packages/cli/test/db.test.ts` lists them in the backup).
- `lit focus prompt <id> --out <file>` prints a JSON summary (`paper_id`, `out`, `chars`, `est_tokens`, `pages`, `figures_dropped`); without `--out` the prompt goes to stdout and the estimate to stderr. The JSON shape line of 6.2 has `<id>` filled in with the paper id.
- The `lit focus` switches (`--estimate`, `--replace`, `--dry-run`, `--no-db`, `--text-only`, `--pending`, `--all`) never take a value, so they cannot swallow a paper id (`parseFlags` in `packages/cli/src/index.ts`).
- `lit focus put` checks the database tables before writing the file, so a missing migration leaves no file the database lacks.
- `/api/focus-reading?paper_id=` with an id that fails `ID_PATTERN` answers 400.
- On the owner's corpus the reader text averages about 107,000 characters (the Markdown about 116,000); every diagram body is dropped.
- Review fixes. A short purple quote also counts as a heading line when only a section number ("2 ", "3.1 ") stands before it, and any purple quote prefers a heading line to the same words in the prose. The normaliser and the anchoring take a tag to be a tag name with at most 200 characters of attributes on one line, so a stray "<" in a formula no longer hides the text up to the next ">". `lit focus push --text-only` with no selection takes every paper with Markdown, and `push` re-anchors a focus file whose passages do not slice back to their quotes. The paper ETag also covers the set's `text_sha256` and `pushed_at`, and the index ETag covers the whole answer.
