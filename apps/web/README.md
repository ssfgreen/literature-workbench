# `@lit-workbench/web`

Interactive **TypeScript + React + D3.js** ancestry graph, screening queue, reading list, Zotero highlights, and progressive live Turso/Vercel viewer for Literature Workbench.

See the root [README.md](../../README.md) for architecture, quickstart, environment variables, and deployment instructions.

## Local Development

From the monorepo root:

```bash
npm install
npm run dev
```

Or inside `apps/web/`:

```bash
npm run dev
npm run typecheck
npm test
npm run build
npm -w apps/web run test:e2e   # browser smoke test against the build (needs a Playwright Chromium)
```

## Configuration

Viewer branding, institutional library discovery URL, EZproxy prefix, and default project tags are configured via `lit.config.yaml` (synced to the `documents` table as `lit_config` by `lit db push`) or environment variables:

- `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` — live Turso / libSQL database connection
- `VIEWER_PASSWORD` — password gate enforced by `middleware.js`
- `SYNC_PASSCODE`: optional write passcode for screening, reading list, highlights, and job triggers. The viewer asks for it once; the API then remembers it for that browser in an HttpOnly `lit_sync_auth` cookie (30 days, cleared at `/__logout`), so it is never stored in `localStorage`. Scripts can send it as an `x-sync-passcode` header on each call
- `GITHUB_DISPATCH_TOKEN`, `GITHUB_REPO_OWNER`, `GITHUB_CORPUS_REPO` — GitHub Actions workflow dispatch for search, Zotero sync, screening apply and "Sync reading lists" (the token needs Actions: read and write; the reading list sync also reads the corpus repo, so give it Contents: read to show which lists are waiting)
- `ZOTERO_API_KEY`, `ZOTERO_USER_ID` — Zotero Web API v3 access for `/api/zotero-resync`
- `ANTHROPIC_API_KEY`: turns on the note review in the Learn view (`/api/note-review`). Optional `REVIEW_MODEL` (default `claude-opus-5-5`) and `REVIEW_EFFORT` (`low`, the default, to `max`). Without the key the Learn view still works, with no review button
  - It also turns on the assistant in the Write tab (`/api/write-assist`). Optional `WRITE_MODEL` (default `claude-opus-5-6`, which needs 30-day data retention; use `claude-opus-5-5` under zero data retention) and `WRITE_EFFORT` (`low`, the default, to `max`). Without the key you can still write, and Claude in your project can still edit drafts with `lit write`
- `EZPROXY_PREFIX`, `LIBRARY_DISCOVERY_URL` — optional institutional proxy / library discovery templates

## Desk view

Read, then a project, then Desk, lays the project out as a desk of index cards to browse while writing: one card for each quotable idea (several for a paper that has several), and a plain card for every work that has none yet. Cards lie in one pile per section. The spec is [`docs/specs/idea-cards.md`](../../docs/specs/idea-cards.md).

- What a card shows follows the zoom, as a map does. From far off: its keywords in large type, with the author and year beneath. Nearer (from 42%): the keywords, the idea in one line, author, year and venue. Near (from 78%): the whole card, with the quotation, its page, the idea, the list's first note and the citation.
- Drag the desk to move it; zoom with the wheel, a pinch or the buttons; Whole desk fits everything. Drag a card to move it; Tidy up puts every card back in its pile. A keyword in the bar above the desk (most used first), or on a card, dims the cards that do not carry it. The sidebar's filters and Find dim the works they leave out, and a section picked in the sidebar shows only its pile.
- Cards of one paper share the colour of their left edge and a "2 of 3" tag, and light up together under the pointer.
- The cards are an agent draft, made with `lit cards put` and read from `/api/idea-cards`: the quotation is the paper's own words, and the keywords, the idea line and the weight are the agent's. A card the agent weighs as key has a dashed grey ring, which is only a suggestion. The solid red ring is the owner's: Key idea, Not key or As suggested in the card's drawer.
- Clicking a card (or Enter on it) opens a drawer with the passage in context, the list's notes, Open in full text and Open in Read view. Open in full text opens the paper's stored text at the passage: `?tab=paper&paper=<work id>&reader=1&at=<character offset>`.
- Where the cards lie and the rings are the owner's own state, kept in table `idea_card_state` through `/api/idea-cards` (writes need the sync passcode when one is set) and, with no database, in this browser only. The static export carries no idea cards, so there the desk shows the plain cards.

## Feed view

Read, then a project, then Feed, opens on My highlights: a set of 20 of your own highlights and notes for the day, each with its type, its paper and a line that says why it is there. Idea cards, beside it, is the feed of the project's idea cards described further down. How the set is chosen, and what is a guess in it, is in [docs/specs/own-feed.md](../../docs/specs/own-feed.md).

- Each card is laid out by how long its quotation and its comment are: a few words as a term, a short quotation large, a comment that answers it or leads it, a margin note, a folded long passage, a section of a note, or two papers side by side.
- Tap the line under a card to see its score in parts. How these are chosen, at the top, has a slider for each part and turns off the hiding of comments on highlights that come back.
- The arrows ask for more or less like it, the question mark writes a Memory prompt from it, and the cross hides it (with Undo). The paper's title opens the passage in the abstract or the full text, and Back returns to the same place in the feed.
- It reads and writes `/api/own-feed`. What was shown and answered is kept in the table `own_feed_events`; highlights and notes are never changed.

### Idea cards

The second tab shows the same idea cards as one column to scroll: a quick way to get to grips with a list, on a desk or a phone. It reads `/api/idea-cards` like the Desk and adds nothing to a card.

- A card takes its shape from its own quotation: a short one stands alone in large type, one that gives a percentage leads with the figure, a long passage is folded with "Read the whole passage", and the rest lead with the idea line. Where a keyword runs through several papers, some of its cards are brought together: a thread of three or four quotations in order of year, or two takes from papers ten or more years apart.
- Whose words are which is marked on every block of text with a small icon: the authors' words (the verbatim quotation, always in the serif face), the AI summary (the card's idea line, an agent draft) and your own comment.
- The row of buttons under a card: (i) shows where it was published (title, venue, year, page, DOI), + shows the quotation among the sentences around it, then comment, like, save, Write a prompt about this idea (see Memory, below) and Open this passage in the paper. What a button opens appears below the row, so the button stays under the pointer. A keyword on a card limits the feed to that keyword.
- The order changes each day and is steady within it. It leans towards cards marked key and towards the keywords of what you liked, saved or ringed, keeps two cards of one paper apart, and leaves out the cards hidden on the Desk. The Saved and Liked tabs show what you kept. A card from a paper in the library that has not been opened says so, with Start reading.
- Likes, saves and comments are the owner's own state, kept beside the Desk's in table `idea_card_state` (columns `liked`, `saved`, `comment`, migration 0008) through `/api/idea-cards`, and in this browser only when there is no database. A comment stays with its card: it is not pushed to Zotero.

## Whether a paper is in Zotero

Every view answers this the same way, from `packages/core/src/zoteroLink.ts` and `src/utils/zoteroLink.ts`:

1. The record's own Zotero item (`zotero_item_key`, written by `lit zotero sync` and by Resync Zotero).
2. Else the item of another record of the same work, by DOI or arXiv id (`inheritZoteroLinks`, applied once to the whole list of works in `App.tsx`). The database holds more than one record of some works, and the sync links one of them.
3. Else, in a view of one work (the reference card, a project's focus mode, the PDF reader), Zotero itself, asked there and then through `/api/zotero-pdf` (`useZoteroLink`, `askZotero`). The server looks by DOI and arXiv id first, then by words, and decides with `zoteroMatchStrength`, the same rule the sync uses.

Not in Zotero is only said when Zotero answered that it has no such item (or, in a long list, of what the last sync found). When Zotero or the database could not be asked, the view says Zotero not checked and offers to ask again. No component builds a `zotero://` link or asks `/api/zotero-pdf` where a paper is by itself: `test/zoteroLink.test.ts` fails if one does. In the library and in Zotero are two separate facts, shown separately.

## PDFs with no entry in Zotero

A PDF dropped into Zotero, or saved from its own page, can stay without a parent item, and nothing that starts from the entry then sees it. `lit zotero strays` (a step of the Zotero worker, before the sync) finds these PDFs, works out what paper each is from the arXiv id or DOI printed on it, else its title and authors (a scan is read by OCR), and lists them in table `zotero_strays`. The rules are in `packages/core/src/zoteroStray.ts`.

- Discover and the library show the list (`StrayPdfs.tsx`, `/api/zotero-strays`): confirm the paper, choose another, enter the details, or leave the PDF as it is.
- A match is certain only when the PDF's own first pages name the paper, and nothing is left to choose (an entry that has a PDF already, a second published version, a book). Certain ones are filed without asking only when the owner has ticked that on the list (`meta.zotero_stray_filing`).
- Filing changes the attachment's parent and nothing else, so its key and highlights stay. Everything done can be undone from the list for 30 days, or with `lit zotero strays --undo <key>`.
- A second PDF filed under an entry does not replace the one a paper was converted from.

## Memory

Read, then Memory, keeps what you want to remember from your reading. A prompt is a question and an answer you write yourself, attached to a paper and usually to a passage of it. The page shows how many are due, starts a review session, offers your recent highlights as material for new prompts and lists the prompts you have. The spec is [`docs/specs/memory.md`](../../docs/specs/memory.md).

- A new prompt first comes up the next day. Each time it is remembered the wait grows (1 day, 5 days, 2 weeks, 1 month, 2 months, 4 months, 8 months, then a year at a time), and forgetting it drops it one step.
- To write one while reading, select words in an abstract or a full text and choose Prompt in the colour bar, or press `P`; this makes no highlight. Write a prompt in a highlight's editor starts from that highlight, the question mark button under a Feed card starts from its quotation, and Write a prompt about this paper, under the abstract on the paper page and in a project's Read view, needs no passage. The Memory page does the same for recent highlights, those made in Zotero included.
- The composer shows the authors' words and leaves the question and the answer empty: both are the owner's own words, and no model is involved. A paper's prompts stay folded under its abstract, and nothing is asked in the middle of a text.
- Prompts are kept in table `memory_prompts`, and the answers given in `memory_reviews`, through `/api/memory`, which makes both tables on first use. Writes need the sync passcode when one is set. With no database everything works in this browser only.

## Write

Your own drafts, with an assistant beside them and a mark on everything it changed or removed. How it works, what it stores and what it sends is in [docs/specs/write.md](../../docs/specs/write.md). It reads and writes `/api/write` (tables `write_docs` and `write_steps`, made on first use).

## Learn view

Read, then Learn, is a short course in reading a paper critically: seven moves (orient, gap and question, what it builds on, method, evidence, claims and limits, use), each with the passages to read marked on the paper's own PDF, a note to write, and a review of that note by a model. The first two lessons are walked through, with worked example notes that thin out; the third is solo, with the passages hidden unless asked for and the review held until the end.

- The PDF opens in Focus: the passages for the move stay as plain text, the rest of the page is faded, and a dot in the margin in the move's colour marks where each passage starts. Highlight colours the passages in instead, and All moves shows every move's passages at once (in solo practice, only those that were asked for). The Fade slider sets how far the rest is faded. Text shows the paper's text set in the page instead of the PDF (made in the browser from the PDF's own text, so headings and paragraphs are a best effort; figures and tables are cut out of the page as pictures and shown at their captions, and the Figures tab lists them all. where one cannot be told from the text around it, its whole page is shown); there, Condense leaves only the passages, with the paper's headings between them while Headings is ticked. Each condensed passage has plus buttons in the right margin that open the paragraph before or after it (again for more, minus to close). These choices are remembered in the browser. The page being read shows at the bottom right. Any paper with a PDF in Zotero opens in the same reader at `?tab=learn&lesson=paper:<work id>` (no passages, since it has no lesson). In a project's focus mode, beside Open in Zotero, Continue in focus swaps the abstract for the paper's text and Open goes to that reader page; both show only when the work has a PDF in Zotero. In that reader's text, and in focus mode, select some words to highlight them in one of the abstract highlights' colours or to comment on them; click a highlight to change its colour, edit its comment or remove it. These marks are kept in the browser and, with the database set up, in the `paper_marks` table through `/api/paper-marks` (writes need the sync passcode when one is set). They are the workbench's own: they are not written to Zotero, and they show in the text view, not on the PDF's pages.
- To open faster, where a lesson's PDF is in Zotero is remembered in the browser after the first visit, the function reuses Zotero's storage address for the byte ranges of one file, and only the first page is measured before the paper is shown.
- The course is `public/learn/course.json`. A lesson names its paper by DOI and each passage by its page and its first and last words, so no text of the paper is kept in this repository. After editing it, or to add a paper, check every passage against the PDFs with `node scripts/check-learn-anchors.mjs <folder holding <lesson id>.pdf> [--text]`.
- A project's Read view has Figures and tables beside Abstract and Full text, and so does focus mode. While reading, the way to the other two stays at the top, in the row of the page number and the section being read; the text stays on the page behind the abstract and the figures, so going back is to the same line (`src/components/projects/TextViews.tsx`). A tap on a figure or table, there or in the text, or on a mention such as `Table 1` in a sentence, opens it over the whole screen (`src/components/learn/FigureViewer.tsx`): pinch, double tap, scroll or + and - to zoom, drag to move, Prev and Next for the others, and Whole page for what the picture leaves out. Where each one is on its page comes from what the page draws (its pictures, shapes and a table's rules, `src/utils/pageGraphics.ts`) together with the caption and the text around it (`src/utils/learnText.ts`). Only papers with a PDF in Zotero have this. `e2e/figures.test.mjs` covers the taps and the zoom.
- While the full text scrolls, a handle comes up at its right edge, and fades when the scrolling stops (`src/components/ScrubHandle.tsx`). Dragged, it goes through the whole paper, with the section and page it is at beside it and the sections' names along the edge. It stays away while words are selected or the outline is open, and a text shorter than two screens has none. `e2e/sections.test.mjs` covers it, with real touches at a phone's size.
- Highlights with a comment are listed at the end of the paper's note, under Highlights, with a heading per type (Framing, Claim, ...) in the palette's order. It covers the abstract's and the full text's, wherever the note shows: the paper page, the graph's side panel, a project's Read view and focus mode. A paper that is not on the reading list has the list on its page without a note. Clicking a quotation goes to its passage (`&mark=<highlight id>` on the paper page). The list is worked out from the highlights each time (`src/utils/highlightNotes.ts`) and is never written into the note's own text, so it follows edits and removals, and the note copied to Zotero does not hold it; Copy as Markdown gives it as text, links included. A project may know a paper by an id of its own: the paper's full text highlights are read under all of them (`src/utils/paperWorks.ts`). `e2e/highlightNotes.test.mjs` covers it.
- A paper's page has an AI highlights row. Where the paper has converted text and no highlights yet, Request AI highlights asks for them through `/api/focus-request`: a `focus_reading` job and the corpus repo's `focus-reading.yml` (root README, "Focus reading highlights"). It uses the same `GITHUB_DISPATCH_TOKEN`, `GITHUB_REPO_OWNER` and `GITHUB_CORPUS_REPO` as imports, and asks for the sync passcode when one is set. The row follows the reading, then opens it, or says why it failed. `e2e/focusRequest.test.mjs` covers it.
- In the full text (from the PDF or from the stored Markdown), a citation such as `[62, 64]` or `(Example & Sample, 2016)` has a dotted underline. A tap on it opens the cited paper's title, authors, venue, date and abstract over the text; the other papers of the same bracket are a tap away, and Close, a tap beside it or Escape closes it. Open paper shows the cited paper in full over the text, in the library or not: its details, its abstract and the text of its PDF in Zotero (or the stored text of a library paper), which take highlights; Back, the phone's back swipe or Escape returns to the same place, and nothing is added by opening it. The card and the opened paper also take a note on the work, in the library or not (`/api/paper-notes`, `src/components/PaperNote.tsx`): it is saved as it is typed, shows wherever the work is cited and on its own page, and moves to the paper when the work joins the library. A paper on the reading list shows its reading note there instead. Highlights lists these notes under Links, above the follow-ups (`src/components/CitedNotesList.tsx`). They are not copied to Zotero. While a paper is being added, the card looks again every ten seconds and says when it is in the library. The entry is read from the paper's own reference list (`src/utils/citations.ts`) and looked up through `/api/cited-paper`: the owner's records first, then Crossref, OpenAlex, arXiv and Semantic Scholar (optional `SEMANTIC_SCHOLAR_API_KEY`), to which only the entry's own text is sent. A record that does not match the printed entry is not shown. Superscript citation numbers are not recognised. `e2e/citations.test.mjs` covers the taps.
  - The abstract there takes highlights, comments and prompts like any other. For a paper outside the library they are kept under an id made from its DOI or title (`packages/core/src/citedWork.ts`) and move to the paper by themselves once the database has it, whether it was added here or came through Zotero (a work without a DOI or arXiv id only when it was added here). Highlights made on a screening record move the same way when it is included.
  - Add to library saves a screening record with your Include on it and starts the apply workflow (which also applies any other open screening decisions). The paper is in the library once that run has finished, usually within a few minutes; after 15 the card offers to try again. Works added this way are in the search runs named `run-cited-<day>`.
  - Open in Zotero shows when the paper is in Zotero: the card goes by the record's own Zotero item, and where there is none it asks Zotero itself (Checking Zotero… while it does). Only when Zotero answers that it has no such item does a greyed Not in Zotero button show, which opens the links to find it: DiscoverEd (when library discovery is configured), the DOI and Google. When Zotero could not be asked the button says Zotero not checked, and pressing it asks again. See Whether a paper is in Zotero, below.
- The PDF is the paper's attachment in the owner's Zotero library, passed through `/api/zotero-pdf` (Zotero's file storage cannot be read from a browser directly). It needs `ZOTERO_API_KEY`, and the paper in Zotero with its PDF synced to Zotero's storage.
- Notes are saved as they are typed to table `learn_notes` (in this browser only when there is no database), and `lit zotero push-notes` copies each lesson's notes to Zotero as one child note of the paper, "Critical reading notes" (tag `lit-learning-note`), at the next Zotero sync.
- The review sends the note, the marked passages and the course's own reading of them to the Anthropic API. It is asked to check the note against the paper's words, to say what was misread or missed, and to say how to make the note one that can be written from later; it does not rewrite the note.
