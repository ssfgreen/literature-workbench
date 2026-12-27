# Idea cards and the Desk view

Status: spec for the first build. Scope: `packages/core`, `packages/cli`, `apps/web`, `skills/`.

A note on names. The Reading List tab already has a **Table** view (rows) and a **Read** view. This feature adds a third view called **Desk**: a large surface the owner pans and zooms, with one index card per quotable idea. CLI group `lit cards`, route `/api/idea-cards`, core module `ideaCards.ts`, component prefix `Desk`, CSS prefix `dk-`. The stored unit is an **idea card**.

## 1. Goal

While writing an introduction, a literature review or a discussion, the owner browses a reading list as a field of ideas, not as a list of papers. Each project (reading list) has its own desk. The desk goes from abstract to concrete as the owner zooms in, the way a map shows more detail:

| Level | Shown when | A card shows |
|---|---|---|
| `far` | the whole desk or a whole theme fits the screen | its keywords in large type, author and year small beneath |
| `mid` | a few dozen cards fit | keywords, the one-line idea, author, year, venue |
| `near` | text is readable | the full card: quote, page, the idea, the entry's purpose note, citation |

Clicking a card opens the passage in context in a drawer beside the desk, with a button into the full-text reader at that passage.

- **The unit is an idea, not a paper.** A paper may have several cards. Cards of one paper are siblings: laid out next to each other, marked as one paper, and lit together on hover.
- **Every entry appears.** An entry of the project with no card is drawn as a *placeholder card* (title, author, year, no quote), so a desk works for any reading list before any cards exist.
- **Keywords come from one vocabulary per project** (at most 60 terms), so they recur. Picking a keyword dims every card that does not carry it.
- **Importance.** A card has a `weight`: `key`, `support` or `background`. Key cards are larger and ringed; background cards are smaller and paler.

## 2. Provenance rule

Idea cards are reading aids under rule 1 of `CONTRIBUTING.md`, like focus reading highlights, with one difference that the implementation must keep visible.

1. The quote is a verbatim span of the paper. Nothing reaches the store unless `lit cards put` anchors it in the paper's reader text (or, for `source: "abstract"`, in the catalogue abstract).
2. `keywords` and `idea` describe what the passage says. The prompt and the skill require them to be descriptive, not evaluative. `idea` is at most 160 characters.
3. `weight` **is** a judgement of relevance, which focus reading does not allow an agent. So an agent's `weight: "key"` is only ever drawn as a *suggestion* (a dashed grey ring, labelled "suggested" in the card's tooltip and in the drawer). The solid red ring is the owner's: it is drawn only where the owner has set `ring: "key"` in their saved state. The owner can also set `ring: "none"` to dismiss a suggestion. Agent weight never writes to, and is never read from, anything that holds the owner's decisions (`paper_reading_state`, screening, `read_depth`, Zotero).
4. Every set, API payload and the drawer carry `provenance: "agent_draft"` and the model name.
5. No corpus data in this repository: fixtures and examples use invented papers.

## 3. Data model

### 3.1 File in the corpus repository

`library/idea-cards/<project_id>.json` (new `PATHS.ideaCardsDir`; `library/cards/` already holds the per-paper cards). File first, database second.

```json
{
  "schema_version": 1,
  "project_id": "example",
  "provenance": "agent_draft",
  "model": "claude-...",
  "created_at": "2027-01-05T10:00:00.000Z",
  "proposed": 3,
  "vocabulary": [{ "id": "verification-cost", "label": "verification cost" }],
  "cards": [
    {
      "id": "smith2020example.1",
      "paper_id": "smith2020example",
      "entry_id": "smith2020example",
      "seq": 1,
      "source": "text",
      "quote": "<exact slice of the reader text>",
      "start": 1520,
      "end": 1688,
      "page": 2,
      "text_sha256": "<sha256 of the reader text the anchor refers to>",
      "idea": "Checking generated plans can cost more time than writing them.",
      "keywords": ["verification-cost"],
      "weight": "key"
    }
  ]
}
```

- `id` is `<paper_id>.<seq>`, `seq` from 1 in document order within the paper. Pattern `^[a-z0-9][a-z0-9_.:-]{0,119}$`.
- `paper_id` is the catalogue work id (the id `paper_fulltext` uses). `entry_id` is the project entry's id; it may differ from `paper_id`. `entry_id` is optional in the input: when missing, `lit cards put` leaves it null and the viewer links the card to an entry through the project's catalogue links.
- `source`: `text` (anchored in the reader text; `start`, `end`, `text_sha256` set) or `abstract` (verified as a normalised substring of the work's abstract; `start`, `end`, `page`, `text_sha256` null).
- `keywords`: 1 to 3 vocabulary ids. Vocabulary id pattern `^[a-z0-9][a-z0-9-]{0,39}$`, label at most 40 characters.
- Limits (`IDEA_CARD_LIMITS` in core): 2,000 cards per project, 8 cards per paper, 60 vocabulary terms, quote 20 to 1,200 characters, idea 160 characters.

**Input** to `lit cards put` is the same object without `start`, `end`, `page`, `text_sha256`, `seq`, `id`, `proposed`, `created_at` (all computed). Input cards carry `paper_id`, `quote`, `idea`, `keywords`, `weight`, and optionally `entry_id` and `source`.

### 3.2 Database tables

Migration `packages/cli/db/migrations/0007_idea_cards.sql` (mirror in `schema.sql` if the migrations test expects it).

```sql
CREATE TABLE IF NOT EXISTS idea_card_sets (
  project_id     TEXT PRIMARY KEY,
  provenance     TEXT NOT NULL DEFAULT 'agent_draft' CHECK (provenance = 'agent_draft'),
  schema_version INTEGER NOT NULL,
  model          TEXT,
  vocabulary     TEXT NOT NULL,          -- JSON array of { id, label }
  proposed       INTEGER NOT NULL,
  kept           INTEGER NOT NULL,
  created_at     TEXT NOT NULL,
  pushed_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idea_cards (
  project_id  TEXT NOT NULL,
  card_id     TEXT NOT NULL,
  paper_id    TEXT NOT NULL,
  entry_id    TEXT,
  seq         INTEGER NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('text', 'abstract')),
  start       INTEGER,
  "end"       INTEGER,
  page        INTEGER,
  quote       TEXT NOT NULL,
  idea        TEXT NOT NULL,
  keywords    TEXT NOT NULL,             -- JSON array of vocabulary ids
  weight      TEXT NOT NULL CHECK (weight IN ('key', 'support', 'background')),
  text_sha256 TEXT,
  PRIMARY KEY (project_id, card_id)
);
CREATE INDEX IF NOT EXISTS idea_cards_paper ON idea_cards (paper_id);

-- The owner's own arrangement and rings. Never written by `lit cards`.
CREATE TABLE IF NOT EXISTS idea_card_state (
  project_id TEXT NOT NULL,
  card_id    TEXT NOT NULL,              -- a card id, or 'entry:<entry_id>' for a placeholder card
  x          REAL,
  y          REAL,
  ring       TEXT CHECK (ring IN ('key', 'none')),
  hidden     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  liked      INTEGER NOT NULL DEFAULT 0,
  saved      INTEGER NOT NULL DEFAULT 0,
  comment    TEXT,
  PRIMARY KEY (project_id, card_id)
);
```

`lit cards push` replaces a project's rows in `idea_card_sets` and `idea_cards` in one batch. It never touches `idea_card_state`: state rows whose card no longer exists are simply ignored by the viewer.

## 4. Core (`packages/core/src/ideaCards.ts`)

Pure, no Node imports. Reuses `normaliseWithMap`, `normaliseForQuote`, `pageAt`, `figureRanges` from `focusReading.ts` (export a small single-quote anchoring helper from there if `anchorPassages` cannot be reused directly; do not copy the matching code).

- `IDEA_CARD_SCHEMA_VERSION = 1`, `IDEA_CARD_LIMITS`, `IDEA_WEIGHTS`, types `IdeaCardInput`, `IdeaCardsInput`, `IdeaCard`, `IdeaCardsFile`, `IdeaVocabularyTerm`.
- `parseIdeaCardsInput(raw)`: `{ ok: true, input } | { ok: false, error }`. Checks shapes, limits, that every keyword is in the vocabulary, and that vocabulary ids are unique.
- `anchorIdeaCards(input, texts, abstracts)`: `texts` maps `paper_id` to `{ text, sha256 }`, `abstracts` maps `paper_id` to the abstract string. Returns `{ cards: IdeaCard[], dropped: [{ index, paper_id, reason, quote }] }` with reasons `not_found | no_text | too_short | too_long | too_many | in_figure | duplicate`. Assigns `seq` and `id` per paper in document order (abstract cards after text cards). A quote that anchors where an earlier card of the same paper already sits is `duplicate`.
- `reanchorIdeaCards(cards, texts, abstracts)`: for `lit cards push` when a paper's text changed.
- `effectiveRing(weight, ownerRing)`: `"owner" | "suggested" | "none"` (owner `key` wins; owner `none` clears a suggestion; no owner value and weight `key` is `suggested`).

Tests in `packages/core/test/ideaCards.test.ts`.

## 5. CLI (`lit cards`, `packages/cli/src/cards.ts`)

Modelled on `lit focus` (`packages/cli/src/focus.ts`): same flag parsing, same way of finding a paper's Markdown and building its reader text, same `--db` handling.

```
cards put <project_id> <file.json|->   Anchor the cards' quotes and write library/idea-cards/<project_id>.json (and the
                                       database when one is configured). Prints kept and dropped counts; exits 1
                                       when nothing was kept. --dry-run writes nothing.
cards push [<project_id>]              Bring the database in step with library/idea-cards/ (re-anchors cards whose paper's
                                       reader text changed; also makes sure each card's paper has its paper_fulltext row).
cards status [<project_id>]            Per project: cards, papers with cards, entries without, stale anchors.
cards rm <project_id>                  Delete the file and the project's rows (never idea_card_state).
```

`lit cards` never writes `read_depth`, `paper_reading_state`, `sealed_artifacts`, Zotero tables or `idea_card_state`. Add a help block in `index.ts`, tests in `packages/cli/test/`, and a skill `skills/lit-idea-cards/SKILL.md` that tells an agent how to write the input (verbatim quotes only, descriptive `idea`, a shared vocabulary, what `weight` means and that it is only a suggestion).

Add to rule 2 of `CONTRIBUTING.md`: "Idea cards (`idea_cards`) are likewise verbatim reading aids; an agent's `weight` is shown only as a suggestion and the ring that marks a key idea is the owner's (`idea_card_state`)."

## 6. API (`/api/idea-cards`, `apps/web/api/_routes/idea-cards.js`)

Modelled on `focus-reading.js` (reads, ETag, missing tables answered as empty with `migrated: false`) and `paper-marks.js` (writes gated by `passcodeOk`, handler factory with injected `deps` for tests).

```
GET ?project=<id>
  -> { ok, configured, migrated,
       set: { provenance: "agent_draft", model, created_at, vocabulary: [{ id, label }] } | null,
       cards: [{ id, paper_id, entry_id, seq, source, page, quote, idea, keywords, weight, stale }],
       state: { "<card_id>": { x, y, ring, hidden, liked, saved, comment } } }
     `stale` is true when a text card's text_sha256 differs from paper_fulltext.sha256 (or the row is gone).
     start/end are not sent in the list.

GET ?project=<id>&card=<card_id>
  -> { ok, card: { ...as above, start, end },
       context: { before, quote, after, page } | null }
     For a text card that is not stale: `quote` is body.slice(start, end), `before` and `after` are up to
     900 characters each side, cut at a paragraph break or sentence end. null for abstract or stale cards.

POST { project, save?: [{ card_id, x?, y?, ring?, hidden?, liked?, saved?, comment? }], clear?: true }
  -> upserts the owner's state (ring: "key" | "none" | null). `clear: true` deletes the project's positions
     (x, y set to null) but keeps rings and hidden. Answers { ok, state } as GET gives it.
     liked, saved (true or false) and comment (text of at most 4,000 characters, or null) are the Feed
     view's (migration 0008). A table made before them gets the columns on the first write.
     At most 2,000 rows per request. Creates idea_card_state on demand (CREATE TABLE IF NOT EXISTS), like paper_marks.
```

Register in `api/router.js`. Tests in `apps/web/test/ideaCardsApi.test.ts` against a local libSQL file, in the style of `focusReadingApi.test.ts`.

## 7. Viewer

- `ProjectNav.view` gains `"desk"` (`parseNav` accepts it; the header's view switch offers Table, Read, Desk).
- `utils/deskStore.ts`: loads `/api/idea-cards?project=`, keeps the owner's state optimistically, saves moves debounced (one POST per second at most), and falls back to `localStorage` (`lit_desk_state_v1:<project>`) when there is no database or the write is refused.
- `utils/deskLayout.ts` (pure, tested): `buildDeskCards(seed, links, cards)` merges idea cards with placeholder cards for entries without one; `layoutDesk(cards, themes, sizes)` gives home positions (one pile per theme in a grid of piles, masonry columns, siblings adjacent, a small seeded jitter and rotation); `levelForScale(k)` returns `far | mid | near`.
- `components/projects/DeskView.tsx` and `desk.css`: pan (drag the surface), zoom (wheel, pinch, buttons, "Whole desk"), "Rearrange" (a mode: while it is on, a drag on a card moves the card; off, a drag pans the desk wherever it starts, so the desk can be moved about by touch), "Tidy up" to clear positions. Honours `ctx.section` (only that theme's pile) and dims cards outside `ctx.queue` (the sidebar filters and Find). A keyword bar lists the vocabulary by frequency; picking one dims the rest. Key rings as in section 2. Uses the app's existing theme tokens and works in its dark theme if it has one. Keyboard: cards are focusable, Enter opens the drawer, Escape closes it.
- The drawer shows the passage in context (from `?card=`), the idea, keywords, the entry's notes, the provenance line, a ring control (Key idea / Not key / as suggested), and "Open in full text", which opens the existing focus reading reader for `paper_id` scrolled to the card's `start` (add an offset parameter to the reader's URL if it has none). Placeholder cards open the entry in the Read view instead.
- The static export carries no cards (as with focus reading): without a database the desk shows placeholder cards only.

## 8. Not in the first build

- Owner-written sticky notes and threads between cards.
- Making a card from the owner's own Zotero highlight, or editing a card's keywords in the viewer.
- Cards in the static export.

## Addendum: what the build settled

- The corpus file is `library/idea-cards/<project_id>.json`, because `library/cards/` already holds the
  per-paper cards.
- A quote that the exact search misses is looked for once more by its letters and digits alone
  (`QuoteMatcher.findLoose`), so a sentence quoted without the source's emphasis marks, citation numbers
  or line-break hyphens still anchors. A paraphrase still does not.
- The stored quote is the exact slice of the paper's text. The Desk shows it through `readableQuote`,
  which leaves out Markdown marks, tags, page comments and citation numbers.
- Card ids survive `lit cards put --replace`, so the owner's rings and positions stay with their idea.

## Addendum: the Feed view

The Feed (`apps/web/src/components/projects/FeedView.tsx`, pure parts in `src/utils/feedModel.ts`) is a second view of the same cards: one column to scroll, for getting to grips with a list quickly. It writes nothing but the owner's `liked`, `saved` and `comment` in `idea_card_state`, and it shows nothing that is not on a card.

- Shape comes from the quotation alone: at most 120 characters stands alone, a percentage leads with the figure, 380 characters or more is folded, the rest lead with the idea line. Pairs (two papers on a keyword, ten or more years apart) and threads (three or four papers on a keyword, by year) are made from cards that share a keyword, one in about five items.
- The provenance rule holds on screen: the quotation, the idea line and the owner's comment each carry their own icon, and the idea line is named an agent draft.
- Not built: kinds that need an agent's judgement on the card itself (a method, a definition, a limitation, two cards that disagree, a question to the owner), a figure from the PDF, and the owner's own Zotero highlights in the run. Each needs a field or a table the cards do not have yet.
