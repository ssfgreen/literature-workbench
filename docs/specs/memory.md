# Memory: prompts written while reading, reviewed on a widening schedule

Status: spec for the first build (v1). Scope: `packages/core`, `apps/web`. No CLI, no skill, no migration.

A note on names. The feature is **Memory**. The stored unit is a **prompt**: a question and an answer in the owner's own words, attached to a paper and usually to a passage of it. A **review session** shows the prompts that are due, one at a time. Tab `memory` (the fourth place in the Read section, after List, Highlights and Learn), route `/api/memory`, core module `memory.ts`, tables `memory_prompts` and `memory_reviews`, components under `apps/web/src/components/memory/`, CSS prefix `mm-`. "Prompt" here never means a model prompt.

## 1. Goal

The owner reads papers on human and AI interaction, cognitive offloading and learning, and writes from them. Memory makes remembering a paper's claims a choice: while reading, the owner turns a passage that matters into a question in their own words; the workbench brings each question back just before it would be forgotten, for a few minutes a day, on a desk, an iPad or a phone.

The whole loop is: mark or select a passage, write a question and an answer, be called back, answer from memory, say whether it was remembered, and go back to the passage when it was not.

### Fixed decisions

1. **The unit is the owner's own question and answer.** The viewer never writes or pre-fills either field. v1 has no model in the loop at all, so it works with no `ANTHROPIC_API_KEY`.
2. **A prompt belongs to a paper and, where it has one, a passage.** The passage is kept as a verbatim quotation with its page or character offset, shown on the card after the answer, with a way back into the paper.
3. **Reading is never interrupted.** Nothing asks a question inside a text. Prompts of a paper sit in a collapsed list under its abstract. Questions are asked only in a review session the owner starts.
4. **Highlighting stays the light gesture.** A highlight commits to nothing. The Memory page lists the owner's recent highlights (on abstracts, in Zotero, on full texts) as material to write prompts from, later and at leisure.
5. **Two grades, a fixed ladder.** Remembered or Forgotten. Waits of 1 day, 5 days, 2 weeks, 1 month, 2 months, 4 months, 8 months, then 1 year. Forgetting drops one step and the prompt comes round again in the same session.
6. **Called back inside the app.** A count on the Read section's Memory pill, a line on the Read home page, the page title and, where the browser allows it, the installed app's badge. No email, no push.
7. **One deck.** No decks, tags or per-project sessions. The paper's short name stands above every question, so a question may say "the authors" and still be clear.

## 2. What the sources say and what v1 takes

Only what was read is stated here. What could not be read is listed at the end of this section.

### Michael Nielsen, "Augmenting Long-term Memory" (augmentingcognition.com/ltm.html)

| The source says | v1 |
|---|---|
| With a memory system, memory stops being "a haphazard event, to be left to chance": it becomes a choice. | The feature's goal, and the first line of the first-run page. |
| For a paper read lightly (10 to 60 minutes) he extracts about 5 to 20 questions; fewer than 5 is usually a mistake, and a paper that cannot give 5 good ones gets none. Never add one isolated question ("orphan"); add at least two, preferably three or more. | A count of prompts per paper is shown wherever prompts are written, with one quiet line while a paper has 1 to 4 (section 8.2). Nothing is blocked. |
| Frame a question as what the paper claims ("What does Jones 2011 claim...?"), because the reader has not verified the claim. | The paper's short name is always shown above the question in review, and the composer's first starter inserts "What does <paper> claim about ". |
| Make questions and answers atomic; a yes or no question is a "question smell". | Two of the composer's three hints (section 8.2). "Save and write another" keeps the passage, so one idea can be split into two prompts. |
| Make the cards yourself: writing them is part of understanding. | Fixed decision 1. No shared decks, no generated prompts. |
| One big deck; mixing unrelated topics does not seem to hurt. | Fixed decision 7. A session mixes papers. |
| Works best tied to a creative project one cares about; cards stockpiled "for later" went cold. Cards he no longer cared about he deleted. | Prompts are written from the reading lists the owner is already working from. Delete and Pause are one tap away in the session. |
| About 8 seconds a card; about 1 in 12 answered wrong; 15 to 20 minutes a day, and more than 20 means adding too fast. | The time estimate ("about 3 minutes") uses 10 seconds a prompt. A session is at most 20 prompts. The Memory page shows the share remembered over the last 30 days. |
| Anki resets a failed card almost to the start, which he calls too harsh. | A forgotten prompt drops one step only. |
| Anki has no catch-up for a backlog; he worked one off with daily quotas. | The session cap is the quota: the most overdue 20 first, then "Go on" for more. |

### Andy Matuschak and Michael Nielsen, "How can we develop transformative tools for thought?" (numinous.productions/ttft)

| The source says | v1 |
|---|---|
| In Quantum Country a question starts "in-text", then waits five days, two weeks, a month "and so on"; after five successful reviews the wait is four months. A question that is not remembered "drops down one level". | The ladder of section 6. The source does not print the step between one month and four; v1 uses two months. The source's in-text review is replaced by a first review the next day (see the 2022 note below). |
| A few days after reading, an email asks the reader into a review session. | The call back, without email (section 8.6). |
| An expert writes Quantum Country's cards, which the authors note goes against "make your own" and has "worked out adequately". | Not taken: here the reader is the expert on what they need, and there is no author. |
| "Do it poorly, and the mnemonic medium works poorly." Card writing is an open-ended skill. | The composer's starters and hints. |
| Reviewing a typical question takes a few seconds. Memory systems do not make it easy to decide what to memorise, and what is recalled in a test may not come to mind when needed. | The highlights the owner already makes decide what is offered. The second caution is not solved in v1 and is named in section 10. |

### Andy Matuschak, "How to write good prompts" (andymatuschak.org/prompts)

| The source says | v1 |
|---|---|
| A good prompt is focused, precise, consistent, tractable and effortful. Binary prompts can be answered without understanding. | The hints. |
| For conceptual knowledge, look through lenses: attributes and tendencies, similarities and differences, parts and wholes, causes and effects, significance and implications. | The composer's four starters (claim, cause, difference, implication). |
| Start with a small batch on the most important material; write more prompts than feels natural; come back in several passes. | The Memory page's "Write from your highlights" is the later pass. |
| Revise a prompt when it makes you sigh in review; if you no longer care about it, "the correct way to revise such prompts is to delete them". | Edit, Pause and Delete inside the session. |

### Andy Matuschak's working notes

| The source says | v1 |
|---|---|
| 2021 letter, "Architectures for a more flexible mnemonic medium": author and reader prompts should be the same kind of thing; readers should be able to write one whenever inspiration strikes; for reading that is not study, embedded review can feel misaligned, so default to a list, "a resource at the reader's disposal, rather than the demand of an insensitive instructor". | One kind of prompt. Fixed decision 3: a list under the abstract, never a test in the text. |
| 2022 letter, "Lessons from summer 2022's mnemonic medium prototype": prompt fronts that were always visible were read as summaries and read compulsively; collapsed markers led to healthier reading. Readers wanted to mark a passage as mattering without agreeing to be tested on it. Saving felt all or nothing. Answering straight after reading is likely much less effective because it is too soon. | The paper's prompts are collapsed by default. Fixed decision 4. A new prompt is first due the next day, and an answer given much too early is not counted (rule R4). |
| "Lessons learned from applying the mnemonic medium to non-technical texts": readers should control the prompts they collect; an author's wording choices slowed readers; some found prompts felt like homework. | Every word is the owner's. Nothing is collected for them. |

### Orbit (github.com/andymatuschak/orbit, docs.withorbit.com)

Orbit describes itself as "an experimental platform for publishing and engaging with small tasks repeatedly over time". An author embeds `<orbit-prompt question answer>` elements inside an `<orbit-reviewarea>`; a reader's prompts from every site are gathered into one review interface, and an email tells them when prompts are ready. v1 takes the shape (prompts made where the reading happens, one review place for all of them) and none of the code.

### Left out of v1, and why

- **Prompts drafted by a model.** The sources agree that writing the prompt is where understanding is made, and that other people's wording gets in the way. The data model and the provenance rule already say how a draft would be held (section 3).
- **Markers in the margin of the text, and review inside the text.** The 2022 letter found collapsed markers the better form, but each of the three readers draws text differently; a collapsed list per paper gives the same restraint for a fraction of the work.
- **Cloze deletions, images, mathematics.** The non-technical note found cloze frustrating in prose.
- **Email or push notifications.** There is no mail or push infrastructure; the owner opens the workbench most days.
- **Decks, tags, filtered sessions, statistics pages, search.** One deck, one line of numbers.
- **An adaptive scheduler (ease factors, FSRS, jitter).** A fixed ladder can be read, tested and explained in one table.
- **Pushing prompts to Zotero, the static export, import from or export to Anki.**

### Not read

- `withorbit.com` returns only a "requires JavaScript" page, so Orbit is described from its README and documentation.
- Orbit's scheduler source (`packages/core/src/schedulers/spacedRepetitionScheduler.ts`) could not be fetched (the fetch service's limit on GitHub, three attempts). Nothing in this spec is attributed to it.
- The words on Quantum Country's two answer buttons appear only in a video on the essay's page. "Remembered" and "Forgotten" are this spec's own choice.
- The last 3,700 characters of Nielsen's essay were not read.

## 3. Provenance rule

Memory holds the owner's own writing, so it falls under rule 1 of `CONTRIBUTING.md` (human decisions are sovereign) from the other side: nothing automated may be passed off as the owner's.

1. `question` and `answer` are typed by the owner. The composer opens with both empty. It never copies in an idea card's idea line, a focus reading note, a model's text, or the quotation.
2. `quote` is the authors' words, verbatim: the owner's selection, the text of one of the owner's highlights, or an idea card's quotation (already verified by `lit cards put`). It cannot be edited in the composer. On screen it is set in the serif face with the "authors' words" icon, as in the Feed; the question and answer are in the sans face.
3. Every row carries `origin`. v1 writes only `owner`, and the API refuses anything else. The column, and this rule, exist so that a later agent path has no room to do the wrong thing: a row of origin `agent_draft` is created in state `draft`; a draft is never due, never counted and never shown in a session (`isReviewable` in core, and a table CHECK); it becomes reviewable only when the owner accepts it, which stamps `accepted_at`; and its origin stays on the row and on screen for good ("Drafted by an agent, accepted by you").
4. Memory writes nothing but its own two tables. It never writes `read_depth`, `paper_reading_state`, screening, `idea_card_state`, highlights or Zotero, and no other feature reads review results. The owner's feed (`own-feed.md`) may read that a highlight has an active prompt and the day it is due, and nothing else, so that it does not show a passage just before its review; the owner can switch that off.
5. An idea card's quotation was picked by an agent. A prompt made from one says so in its source line ("From an idea card, an agent's pick of the authors' words").
6. No corpus data in this repository: tests and fixtures use invented papers.

Add to rule 2 of `CONTRIBUTING.md`: "Memory prompts (`memory_prompts`) are the owner's own words: the viewer never fills in a question or an answer, a prompt of origin `agent_draft` cannot be reviewed until the owner has accepted it, and its origin stays shown."

## 4. Data model

Both tables are the owner's own state and are made on demand by the API (`CREATE TABLE IF NOT EXISTS` on first use), exactly as `paper_marks`, `abstract_highlights` and `learn_notes` are. Those tables have no numbered migration, and `packages/cli/test/migrations.test.ts` pins the list of migration files, so **v1 adds no migration file**. Nothing needs to be run against production for the feature to work after merge.

```sql
CREATE TABLE IF NOT EXISTS memory_prompts (
  id          TEXT PRIMARY KEY,
  paper_id    TEXT NOT NULL,
  paper_label TEXT NOT NULL DEFAULT '',
  paper_title TEXT NOT NULL DEFAULT '',
  question    TEXT NOT NULL,
  answer      TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('abstract', 'text', 'zotero', 'idea_card', 'paper')),
  source_ref  TEXT,
  quote       TEXT NOT NULL DEFAULT '',
  page        INTEGER,
  text_at     INTEGER,
  origin      TEXT NOT NULL DEFAULT 'owner' CHECK (origin IN ('owner', 'agent_draft')),
  accepted_at TEXT,
  state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'draft')),
  level       INTEGER NOT NULL DEFAULT 0,
  due_on      TEXT NOT NULL,
  anchor_on   TEXT NOT NULL,
  reviews     INTEGER NOT NULL DEFAULT 0,
  lapses      INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  CHECK (origin = 'owner' OR state = 'draft' OR accepted_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS memory_prompts_paper ON memory_prompts (paper_id);

CREATE TABLE IF NOT EXISTS memory_reviews (
  review_id    TEXT PRIMARY KEY,
  prompt_id    TEXT NOT NULL,
  grade        TEXT NOT NULL CHECK (grade IN ('remembered', 'forgotten')),
  day          TEXT NOT NULL,
  reviewed_at  TEXT NOT NULL,
  counted      INTEGER NOT NULL,
  level_before INTEGER NOT NULL,
  level_after  INTEGER NOT NULL,
  due_after    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_reviews_prompt ON memory_reviews (prompt_id);
```

- `id` and `review_id` are made by the viewer (random), pattern `^[a-z0-9][a-z0-9-]{7,39}$`, so a prompt shows and a grade counts before the server has it, and a grade sent twice is applied once.
- `paper_id` is the id the viewer uses for the paper everywhere else: the `paper_id` of `abstract_highlights` and `zotero_annotations`, the `work_id` of `paper_marks`. Pattern `ID_PATTERN` of `api/_db.js`. It is not always a `works.work_id`, so the server does not look titles up.
- `paper_label` ("Okafor and Lindqvist 2021") and `paper_title` are a copy taken when the prompt is written, so a session can be run before the graph has loaded and a prompt still names its paper if the paper later leaves the catalogue.
- `source_kind` and `source_ref` say where the passage came from: `abstract` (ref: an `abstract_highlights.id`, or null for a bare selection), `text` (a selection or a `paper_marks.id` in the stored text or the PDF's text view), `zotero` (ref `<attachment_key>/<annotation key>`), `idea_card` (ref `<project_id>/<card_id>`), `paper` (no passage: a prompt about the paper as a whole; `quote` is empty).
- `page` is the page of the paper (1 based) when known. `text_at` is a character offset of the stored reader text, the same offset `?tab=paper&reader=1&at=` takes; it is sent and received as `at`.
- `level`, `due_on`, `anchor_on`, `reviews`, `lapses` are the schedule (section 6). `due_on` and `anchor_on` are study days, `YYYY-MM-DD`.
- `day` in `memory_reviews` is the study day the grade was given on; `counted` is 0 for a grade that did not move the schedule.
- Limits (`MEMORY_LIMITS` in core): 5,000 prompts, question 600 characters, answer 1,200, quote 4,000, label 120, title 300, ref 200, 200 changes per request.
- Removing a prompt deletes its row and its `memory_reviews` rows.

## 5. API: `/api/memory` (`apps/web/api/_routes/memory.js`)

Modelled on `paper-marks.js`: a handler factory `createMemoryHandler(deps = { dbConfigured, query, writeBatch })` with the default export `createMemoryHandler()`, `ensureTables()` run once per instance before any read or write, `Cache-Control: no-store`, `405` with `Allow: GET, POST` for other methods, `{ ok: true, configured: false }` with no database, reads open, writes behind `passcodeOk(req, res, "save your prompts")`. It imports the scheduler from `@lit-workbench/core/dist/memory.js`. Register it in `api/router.js` as `memory` and add it to the list in `test/apiRouter.test.ts`.

```
GET
  -> { ok, configured: true,
       prompts: [Prompt],                       every row, ordered by created_at, id
       stats: { counted_30, remembered_30 } }   counted reviews with day in the last 30 days, and how many
                                                of them were "remembered"

Prompt = { id, paper_id, paper_label, paper_title, question, answer,
           source_kind, source_ref, quote, page, at,
           origin, state, level, due_on, anchor_on, reviews, lapses, created_at, updated_at }

GET ?highlights=1
  -> { ok, configured: true, highlights: [Highlight] }      newest first, at most 600
Highlight = { kind: "abstract" | "zotero" | "text", ref, paper_id, quote, comment, colour, page, when }

POST { save?: [SaveItem], grade?: [GradeItem], remove?: [id] }
  -> { ok, configured: true, prompts, stats, graded: [{ review_id, counted, reason }] }

SaveItem  = { id, paper_id, paper_label, paper_title?, question, answer,
              source_kind, source_ref?, quote?, page?, at?, state?, day? }
GradeItem = { review_id, id, grade: "remembered" | "forgotten", day, at }
```

Rules.

- **Save** is an upsert by `id`. A new row gets `origin: "owner"`, `state` (`active` unless `paused` is sent) and `newSchedule(day)`, where `day` is the item's study day, or the server's UTC date when it is missing. An existing row takes the content fields and `state` only: its schedule, `origin` and `created_at` are never changed by a save. `question` and `answer` are trimmed and must not be empty. A body that sends `origin`, `level`, `due_on`, `anchor_on`, `reviews`, `lapses` or state `draft` is refused (`400`, "Bad prompt."). A save that would pass 5,000 prompts is refused.
- **Grade.** Grades are applied after the saves, in order of `at`. For each: a `review_id` already in `memory_reviews` is skipped and answered `{ counted: false, reason: "duplicate" }`; a prompt that is missing is answered `reason: "gone"`; one that is not reviewable (paused, draft) `reason: "paused"`; otherwise `gradeSchedule(row, grade, day)` from core decides, the row is updated when `counted`, and a `memory_reviews` row is written either way (`reason` `graded` or `too_soon`). None of these is an error, so a queue of grades made offline always drains. A `day` that is not a date, or is later than the server's UTC date plus one day, is refused (`400`, "This device's date looks wrong."): no time zone is more than a day ahead of UTC.
- **Remove** runs last.
- The reads for grading, then every write, go in one `writeBatch`. An empty body is `400`, "Nothing to save.".
- `at` in a GradeItem is the instant of the grade (ISO 8601), kept as `reviewed_at`.

**Highlights** (`?highlights=1`) reads the owner's highlights for the Memory page. Three queries; a missing table or column makes that kind empty, never an error.

- `abstract`: `abstract_highlights` where `deleted_at IS NULL`, newest `updated_at` first, at most 200. `ref` is the row's `id`, `colour` its `colour`, `page` null.
- `zotero`: `zotero_annotations` where `type IN ('highlight', 'underline')` and `text` is at least 12 characters, newest `date_modified` first, at most 300. `ref` is `<attachment_key>/<key>`, `quote` is `text`, `colour` is `colour_class`, `page` is `page_index + 1`.
- `text`: `paper_marks`, newest `updated_at` first, at most 100. `ref` is `id`, `paper_id` is `work_id`, `colour` is `color`.

`when` is the time used for the order. The three lists are merged newest first.

## 6. The scheduler (`packages/core/src/memory.ts`)

Pure, no Node imports, exported from `packages/core/src/index.ts`. The viewer imports `@lit-workbench/core/memory` (for the optimistic result) and the API imports the compiled `dist/memory.js` (the result that is kept). The full signatures are in section 11.

**The study day.** A day is a calendar date, not an instant. `studyDay(now, offsetMinutes)` is the device's local date four hours ago, so a session after midnight still belongs to the evening before, and the day turns at 04:00 local time. `offsetMinutes` is `Date.prototype.getTimezoneOffset()` at that instant, so daylight saving needs no special case. The viewer works the day out and sends it with every grade; the server never guesses the owner's time zone.

**The ladder.** `MEMORY_LADDER_DAYS = [1, 5, 14, 30, 60, 120, 240, 365]`. A prompt at `level` L is waiting `MEMORY_LADDER_DAYS[L]` days. A new prompt is at level 0, with `anchor_on` the day it was written and `due_on` the next day. A prompt is **due** when it is reviewable (state `active`; a row of origin `agent_draft` also needs `accepted_at`) and `due_on <= today`.

**Grading.** `gradeSchedule(s, grade, today)`, with `elapsed = daysBetween(s.anchor_on, today)` and `wait = MEMORY_LADDER_DAYS[s.level]`:

| Rule | When | Result |
|---|---|---|
| R1 | `today <= s.anchor_on` | Nothing changes. `counted: false`, `reason: "too_soon"`. |
| R2 | `grade` is `forgotten` | `level` becomes `max(0, level - 1)`, `lapses + 1`. |
| R3 | `grade` is `remembered` and (`today >= s.due_on` or `2 * elapsed >= wait`) | `level` becomes `min(7, level + 1)`. |
| R4 | `grade` is `remembered`, otherwise | Nothing changes. `counted: false`, `reason: "too_soon"`. |

After R2 or R3: `anchor_on = today`, `due_on = addDays(today, MEMORY_LADDER_DAYS[new level])`, `reviews + 1`, `counted: true`, `reason: "graded"`.

What the rules settle:

- **A second grade on the same day never counts** (R1: the first one set `anchor_on` to today). That covers a double tap, the same prompt graded on two devices, and the repeat inside a session.
- **Repeat in the session.** A forgotten prompt is put back three places later in the session's queue (at the end when fewer are left) and shown again until it is answered Remembered once. The schedule was already moved by the first grade (R2); the repeats fall under R1.
- **Late reviews.** No bonus and no penalty: one step up or down, and the next wait is counted from the day of the review, not the day it was due.
- **Early reviews** ("Review ahead"). Forgetting counts. Remembering counts only when at least half the wait has passed.
- **A prompt written today** cannot be moved today (R1), so trying the session out straight after writing prompts changes nothing.
- **Clocks.** A device whose date is behind `anchor_on` falls under R1. A date more than a day ahead of UTC is refused by the API.
- **Top and bottom.** Level 7 stays at 7 (a year at a time). Forgetting at level 0 stays at 0 (tomorrow).
- **Pause and edit.** Neither touches the schedule. A prompt resumed after its `due_on` is simply due.

**Worked table.** One prompt, written on Monday 4 January 2027.

| Study day | Before | Grade | Rule | After | Counted |
|---|---|---|---|---|---|
| 2027-01-04 (written; tried at once) | level 0, due 01-05 | remembered | R1 | unchanged | no |
| 2027-01-05 | level 0, due 01-05 | remembered | R3 | level 1, due 01-10 | yes |
| 2027-01-10 | level 1, due 01-10 | remembered | R3 | level 2, due 01-24 | yes |
| 2027-01-27 (three days late) | level 2, due 01-24 | remembered | R3 | level 3, due 02-26 | yes |
| 2027-02-26 | level 3, due 02-26 | forgotten | R2 | level 2, due 03-12 | yes |
| 2027-02-26 (again, same session) | level 2, due 03-12 | remembered | R1 | unchanged | no |
| 2027-03-02 (ahead: 4 of 14 days) | level 2, due 03-12 | remembered | R4 | unchanged | no |
| 2027-03-06 (ahead: 8 of 14 days) | level 2, due 03-12 | remembered | R3 | level 3, due 04-05 | yes |
| 2027-03-08 (ahead: 2 of 30 days) | level 3, due 04-05 | forgotten | R2 | level 2, due 03-22 | yes |

Study day examples: 03:59 on 5 January local time is `2027-01-04`; 04:00 is `2027-01-05`.

**Session order.** `sessionOrder(prompts, today, { limit, ahead })`: the due prompts, most overdue first (`due_on` ascending), ties broken by a hash of `id + today` so the order is steady within a day and mixes papers; the first `limit` (default `MEMORY_SESSION_SIZE`, 20). With `ahead: true` it takes instead the reviewable prompts that are not yet due, soonest first.

## 7. The viewer's store (`apps/web/src/utils/memoryStore.ts`)

One store for the whole app (a module singleton read through `useSyncExternalStore`), because the count, the composer, the page and the per-paper lists all read it. It follows `paperMarks.ts` and `deskStore.ts`: optimistic, a copy in `localStorage`, a passcode state.

- `localStorage` key `lit_memory_v1` holds `{ prompts, ops }`: the last known prompts and the changes not yet in the database (`MemoryOp`, section 11). It is read before every write so two tabs do not lose each other's changes.
- On start, and when the page becomes visible again (at most once a minute), it reads `GET /api/memory`. With `configured: true` the server's prompts are taken and the pending ops are laid over them (`applyOps`); `saved` becomes `database` and the ops are sent. Any other answer (no database, the static export, a 503) leaves the browser's copy as it is: `saved` stays `browser` and everything still works in this browser.
- A write sends every pending op in one POST (`save`, `grade`, `remove`). `401` sets `saved` to `passcode` (the ops wait; `submitPasscode` sends them with `syncPasscodeHeaders`); another failure sets `error`; success replaces the prompts with the server's and drops the ops that were sent.
- `grade(id, grade)` applies `gradeSchedule` at once and queues the op **held**: it is not sent until the next grade is given, `flush()` is called, ten seconds pass or the page is hidden (`visibilitychange`, `pagehide`). `undoGrade()` takes a held grade back and restores the prompt as it was. So Undo reaches the last grade only, with no server support.
- `today` is `studyDay(new Date())`, worked out again on every read after the page becomes visible, so the count turns over at 04:00.
- `compose(source)` and `edit(id)` set `composer`; `MemoryHost` (mounted once in `App.tsx`) draws the composer. `composePrompt(source)` is the same call for code outside React.
- Pure parts, exported for tests: `parseStoredMemory`, `applyOps`, `nextMemoryWrite`, `dueOf`.

## 8. The viewer

House rules for every surface: the app has one theme (light); use the tokens of `styles.css` (`var(--bg)`, `--panel`, `--panel-alt`, `--ink`, `--ink-muted`, `--ink-faint`, `--border`, `--accent`, `--danger`, `--font-serif`, `--font-sans`) and no hard-coded colours, so a dark theme can be added in one place later. Buttons are `.tab-btn` (primary: `.tab-btn.active`). New rules go in `components/memory/memory.css` with the prefix `mm-`. Every control is a real `button`, `a`, `textarea` or `details`; focus is visible (`outline: 2px solid var(--accent)`); nothing is told by colour alone; on a coarse pointer every target is at least 44px high; inputs are 16px on a phone so iOS does not zoom (as `.ah-sheet` does); motion respects `prefers-reduced-motion`. Everything must work at 390px wide with no sideways scroll. British English, and no dashes used as punctuation in any copy.

### 8.1 Making a prompt: where

| Surface | Gesture | Source |
|---|---|---|
| Any abstract (`HighlightableAbstract`), desk or touch | Select words. The colour bar (`Toolbar`) has a new last button, **Prompt** (key `P`). On a phone it is in the same docked bar. | `abstract`, the selected words, no ref. No highlight is made. |
| The stored full text (`FocusReading.tsx`) and the PDF's text view (`learn/PdfPane.tsx`), through `useOwnMarks` | The same bar, the same button. | `text`, the words, `page`, and `at` when the stored text gives one. |
| The editor of an existing highlight (`HighlightEditor`: abstract highlights and paper marks) | A button **Write a prompt** in `.ah-editor-foot`, between Remove and Done. | `abstract` or `text` with the highlight's id as ref, its quotation, and its comment as `note`. |
| Under an abstract shown with `showList` (the paper page and the project reader) | `PaperPrompts`: the paper's prompts, collapsed, and **Write a prompt** (section 8.3). | `paper`, no passage. |
| A Feed card (`FeedView.tsx`, `.fd-acts`) | A new icon button, label and title "Write a prompt about this idea". | `idea_card`, the card's quotation, `page`, `at` (the card's `start`) when the card's source is `text`. |
| The Memory page, "Write from your highlights" | **Write a prompt** on any recent highlight (section 8.4). | `abstract`, `zotero` or `text` with its ref and comment. |

All of them call `composePrompt(source)`. None of them needs the paper's title: `MemoryHost` fills in `paper_label` and `paper_title` from the graph's nodes when the source carries none.

On a phone the least effort is: highlight now (one tap, as today), write later from the Memory page.

### 8.2 The composer (`PromptComposer.tsx`, drawn by `MemoryHost.tsx`)

A dialog (`role="dialog"`, `aria-modal="true"`, labelled by its heading), portalled to `document.body`. On a wide screen: centred, 560px at most, over a dimmed page. At 760px and under (`PHONE_QUERY`): a sheet fixed to the bottom, full width, at most 92dvh, scrolling inside, its foot above the keyboard (`env(safe-area-inset-bottom)`). Focus goes to the question, is kept inside the dialog, and returns to the opener on close.

Top to bottom:

1. Heading "New prompt" (or "Edit prompt"), and the paper's short name beside it.
2. The passage, when there is one: the authors' words icon, the quotation in serif, clamped to four lines with "Show all"; under it "p. 4" when known. For an idea card: "From an idea card, an agent's pick of the authors' words". For a highlight with a comment: "Your comment: ..." in the sans face. For `paper`: the paper's title instead.
3. **Question** (`textarea`, label "Question", 2 rows growing to 6, `maxLength` 600). Placeholder: "Ask what you want to be able to say from memory".
4. Starters, a row of four small buttons labelled "Start with:" that put a stem in an empty question (or at the cursor) and keep focus in it:
   - "What does ... claim" inserts `What does <paper label> claim about `
   - "Why" inserts `Why, according to <paper label>, `
   - "How does it differ" inserts `How does  differ from ` with the cursor after "does "
   - "What follows" inserts `What follows from `
5. **Answer** (`textarea`, label "Answer", 2 rows growing to 8, `maxLength` 1,200). Placeholder: "In your own words, as short as it can be".
6. One hint line (`role="status"`, `.mm-hint`, faint), the first that applies, from `promptHints(question, answer, quote)`:
   - the question starts with is, are, was, were, do, does, did, can, could, should, would, will, has, have or had: "A yes or no question can be answered without remembering. Try what, why or how."
   - the answer is over 240 characters, or has three or more sentences: "A long answer is hard to check. Could this be two prompts?"
   - the answer, 40 characters or more, is found word for word in the quotation: "That is the authors' wording. Your own words stick better."
   Hints never block saving.
7. The count line, only while this paper has 1 to 4 prompts after a save: "2 prompts from this paper. A paper worth remembering usually gives five or more."
8. Foot: **Cancel** (Escape), **Save and write another**, **Save** (primary; Ctrl or Cmd with Enter). Save is disabled until both fields have text. Under the foot, faint: "First review tomorrow." for a new prompt, and the saved-where line when `saved` is not `database`: "Kept in this browser only.", "Kept in this browser: the database could not be reached.", or the passcode form ("Kept in this browser until the sync passcode is entered.", a password input, Save), as `SavedWhere` in `TextMarks.tsx` has it.

Behaviour. Save closes the dialog and shows nothing else. Save and write another saves, empties both fields, keeps the passage and returns focus to the question. Cancel or Escape with nothing typed closes at once; with text typed it shows, in the foot, "Discard this prompt?" with **Discard** and **Keep writing**. Editing an existing prompt opens the same dialog filled in, without "Save and write another" and with "First review tomorrow." replaced by when it is next due.

### 8.3 Reading with prompts (`PaperPrompts.tsx`)

Nothing is drawn inside a text, and no question is asked while reading. Where an abstract is shown with its list of highlights (`showList`), `HighlightableAbstract` draws `<PaperPrompts paperId={paperId} />` after that list:

- With no prompts: one quiet button, "Write a prompt about this paper".
- With prompts: a `details` element, closed by default, summary "Prompts from this paper" and the count. Open, it lists each question as a button that shows or hides its answer (`aria-expanded`), a faint status ("due today", "in 5 days", "paused") and Edit; then "Write a prompt".

Closed by default is the point: the 2022 prototype found visible prompts were read instead of the text.

### 8.4 The Memory page (`MemoryView.tsx`, `?tab=memory`)

One column, 720px at most, inside `ReadLayout`. Three parts.

**Today** (`.mm-today`), by state:

| State | Shown |
|---|---|
| Loading | "Loading your prompts..." |
| No prompts yet | The first run (below). |
| Some due | "12 to review" in large type, "about 2 minutes" beside it (10 seconds a prompt, rounded up to a whole minute, "about 1 minute" at least), and **Review** (primary). When more than 20 are due: "The 20 that have waited longest come first." |
| None due, some written today | "5 prompts written today. They come up for the first time tomorrow." and **Try them now** (starts a session ahead). |
| None due otherwise | "Nothing to review today." then "Next: 3 on Friday 8 January." and **Review ahead**. |

Under it, one faint line once there are prompts: "48 prompts from 9 papers. 11 of 12 remembered in the last 30 days." (the second sentence only when `stats` has at least one counted review), and the saved-where line as in the composer.

**First run.** Heading: "Remember what you read". Text:

> Turn a passage that matters into a question, in your own words, with your own answer. It comes back tomorrow, then after 5 days, 2 weeks, a month and so on, each time a little before you would have forgotten it. A few minutes a day keeps a paper's claims to hand when you write.
>
> Select words in any abstract or paper and choose Prompt. Or start from something you have already marked:

and then, straight away, "Write from your highlights" with the owner's own latest highlights, so the first prompt is one tap and two sentences away. With a database but no highlights, or with no database: "Nothing marked yet. Select words in any abstract or paper and choose Prompt."

**Write from your highlights** (`.mm-inbox`). Reads `GET /api/memory?highlights=1` once per visit. Highlights are grouped by paper, papers in order of their newest highlight. Five papers are shown, then **More papers** (five more each time). A paper shows its short name, its title (from `nodes`; the `paper_id` when the graph does not have it), "3 prompts" when it has some, **Open the paper** (`onOpenPage`), and up to four highlights (the ones with a comment first, then newest), then "Show all 11". A highlight shows its colour chip and letter (`paletteOf`, so colour is not the only cue), the quotation in serif clamped to three lines, the owner's comment, where it is from ("Abstract", "Zotero, p. 4", "Full text, p. 4"), and **Write a prompt**; a highlight that already has prompts (same `source_kind` and `source_ref`) shows "1 prompt" beside the button. This is a resource, not a list of things to do: nothing is counted as outstanding and nothing can be dismissed. Loading: "Loading your highlights...". Failure: "Your highlights could not be loaded." with **Try again**.

**Your prompts** (`.mm-all`), once there are any. Grouped by paper (most recently written first), each paper a closed `details` with its short name and count. A prompt shows the question, the answer on a tap, its status ("due today", "in 5 days", "in 3 weeks", "paused"), and **Edit**, **Pause** or **Resume**, **Delete** (asks in place: "Delete this prompt for good?" **Delete** / **Keep**), **Open the passage**.

### 8.5 The review session (`MemoryReview.tsx`, `?tab=memory&review=1`)

Drawn by `MemoryView` in place of the page when `review` is true. The queue is `sessionOrder(prompts, today)` taken once when the session opens (or the ahead queue when nothing is due). One column, 640px at most.

**Top row**: **← Memory** (leaves; grades already given stay), "4 of 12" with a thin progress bar (`role="progressbar"`), and a **More** menu (Edit, Pause, Delete). In a session ahead, a faint line under it: "Reviewing ahead. An answer given much too early is not counted."

**The card** (`.mm-card`, `var(--panel)`, 1px border, 14px radius, as `.fd-card`):

1. The paper's short name, small and muted. It is part of the question's context.
2. The question, 19px, sans.
3. Before the answer: **Show answer** (primary, full width on a phone).
4. After: the answer (16px), then the passage when there is one: the authors' words icon, the quotation in serif (14.5px, clamped to six lines, "Show all"), "p. 4" and **Open the passage**.

**The grade bar**, shown once the answer is: two buttons of equal width, **Forgotten** on the left (outlined) and **Remembered** on the right (filled, `.tab-btn.active`). On a phone the bar is fixed to the bottom of the screen with `env(safe-area-inset-bottom)`, each button 52px high, within reach of a thumb. The words carry the meaning; no red or green.

**After a grade** the next card shows at once, with one line above the card (`role="status"`, polite) until the next grade:

- "Remembered. Next in 5 days." (or "in 2 weeks", "in 1 month", "in 2 months", "in 4 months", "in 8 months", "in 1 year")
- "Forgotten. It comes round again in a moment, then tomorrow." (the second half names the new wait: "then in 5 days", and so on)
- "Too soon to count. Still due tomorrow." (R1 and R4, outside a repeat)
- and **Undo**, which takes the last grade back and returns to that card with its answer shown.

**Keys** (ignored while typing or with a modifier held; listed in a faint line under the card on a fine pointer only): Space or Enter shows the answer; `1` or `F` Forgotten; `2` or `R` Remembered; `Z` Undo; `E` Edit; `O` Open the passage; Escape leaves. Space does not grade, so a double press cannot mark a prompt remembered unread. Touch: taps only, no swipes.

**Edit, Pause, Delete in the flow.** Edit opens the composer on the prompt; saving returns to the same card. Pause takes the card out of the session ("Paused. Resume it from the Memory page." with Undo). Delete asks in the card ("Delete this prompt for good?" **Delete** / **Keep**) and then moves on.

**The way back to the passage.** The quotation is on the card, so most of the time the passage has already come back. **Open the passage** goes to the best place the workbench has: with `at`, the stored text at that offset (`onOpenReader(paper_id, at)`); a `text` prompt without `at`, the paper's full text (`onOpenReader(paper_id)`); otherwise the paper page with its abstract (`onOpenPage(paper_id)`). A `zotero` prompt has a second link, "Open in Zotero" (`zotero://open-pdf/library/items/<attachment_key>?page=<page>&annotation=<key>`). The paper page's Back button returns to Memory, and the session takes up again with what is still due.

**Length and the end.** A session is at most 20 prompts, plus the repeats of those forgotten. It ends when the queue is empty:

- Heading "Done for today." (or "Done." after a session ahead).
- "12 reviewed: 10 remembered, 2 forgotten." (first grades only, repeats not counted).
- When any were forgotten: "Worth another look:" and each one's question, paper and **Read the passage again**.
- "Next: 3 on Friday 8 January." or, when more are due now, **Go on: 17 more due**.
- **Back to Memory**.

Leaving early shows no summary. Whatever was not graded stays due. A session with one prompt works the same way.

### 8.6 Being called back

There is no email. The owner opens the workbench to read, and the Read section is its home page, so the call is made there.

1. **The Memory pill** in `ReadSwitch`: "Memory" and, when any are due, the count in a small pill (`.mm-count`), `aria-label` "Memory, 12 to review".
2. **The Read button** in the top bar: its `title` gains "12 prompts to review", and a 6px dot (`.mm-dot`, `var(--accent)`) sits after the word when any are due. The same button is the Read entry of the phone's burger menu, so the dot shows there too.
3. **A line on the Read home page** (`MemoryDueBar`, shown when `tab === "reading"` and any are due): "12 prompts to review, about 2 minutes." with **Review** (straight into the session) and **Not today** (hides the line until the next study day; `localStorage` `lit_memory_quiet_v1` holds that day). One slim row in `var(--panel-alt)`, full width on a phone, 44px targets.
4. **The page title**: "(12) " before the title while any are due.
5. **The installed app's badge**, best effort: `navigator.setAppBadge?.(n)` and `clearAppBadge?.()`, errors ignored. On an iPhone this shows only if notifications have been allowed for the Home Screen app; nothing asks for that permission in v1.

The count is `due.length`, worked out again when the page becomes visible, so a tab left open overnight is right in the morning.

### 8.7 Navigation (`urlRouter.ts`, `App.tsx`, `ReadSwitch.tsx`)

- `Tab` gains `"memory"`: add it to `VALID_TABS`, `NAV_OF` (`read`), `TAB_LABELS` ("Memory") and the type guard `isReadTab`.
- `UrlState` gains `review?: boolean`, read from `review=1` and written only with `tab=memory`. A change of `review` pushes a history entry (it is part of `navKeyOf`), so Back leaves a session.
- `ReadSwitch` gains the fourth pill, title "Prompts from your reading, and today's review".
- `App.tsx`: lazy `MemoryView` inside `ReadLayout` for `tab === "memory"`, with `nodes={allNodesMap}`, `review`, `onReview`, `onOpenPage={openPaperPage}`, `onOpenReader={openReader}`; `<MemoryHost nodes={allNodesMap} />` once at the root; `<MemoryDueBar />` on the reading tab; the title, the dot and the badge.

## 9. Tests required

Generic fixtures only: invented papers and invented text.

**Core** (`packages/core/test/memory.test.ts`): every row of the worked table; R1 to R4 one by one; level 7 stays 7 and level 0 stays 0; `studyDay` at 03:59 and 04:00, at offsets of -780, 0 and 480 minutes, and across a daylight saving change; `addDays` across a month end, a year end and 29 February 2028; `daysBetween` negative when the clock goes back; `newSchedule`; `isReviewable` (paused, draft, an unaccepted and an accepted agent draft); `sessionOrder` (most overdue first, steady within a day, different on another day, the limit, `ahead`).

**API** (`apps/web/test/memoryApi.test.ts`, against a local libSQL file, in the style of `ideaCardsApi.test.ts`): no database answers `configured: false`; the first GET makes both tables; a save makes a row with level 0 due the day after `day`; a second save changes the words and not the schedule; `origin`, `level` or state `draft` in a save is refused; an empty question is refused; grades walk the ladder; the same `review_id` twice is applied once; a second grade on the same day is logged and not counted; a grade for a paused or missing prompt is answered, not failed; a `day` two days ahead is refused; grades in one request are applied in order of `at`; remove deletes the prompt and its reviews; `stats` counts only counted reviews of the last 30 days; with `SYNC_PASSCODE` set a POST without it is `401` with `passcodeRequired` and a GET is open; `?highlights=1` with none of the three tables answers an empty list, and with all three answers them merged newest first with the right `ref`, `page` and `colour`; over 200 changes is refused. Add `memory` to `test/apiRouter.test.ts`.

**Viewer units** (`apps/web/test/memoryStore.test.ts`, `memoryText.test.ts`, and additions to `urlRouter.test.ts`): `parseStoredMemory` on damaged input; `applyOps` (a save, a remove, a grade, a held grade undone); `nextMemoryWrite` leaves held grades out; `dueOf`; `promptHints` (each hint, their order, none); `paperLabel` (one, two and three authors, "Surname, Given" and "Given Surname", no authors); `waitLabel` and `dayLabel`; `minutesFor`; `passageTarget` for every source kind; `?tab=memory&review=1` round trips and `review` is dropped on other tabs.

**End to end** (added to `apps/web/e2e/smoke.test.mjs`, where every unknown `/api` route answers 503, so these run in browser-only mode):

1. First run: the Memory pill opens the page; "Remember what you read" shows; with `/api/memory?highlights=1` answered from a fixture, a highlight's **Write a prompt** opens the composer with its quotation; typing a yes or no question shows the hint; Save; the page says "1 prompt written today"; **Try them now** opens the session; Show answer, Remembered; "Too soon to count" shows; the summary shows. No page errors. The prompt is still there after a reload.
2. With `localStorage` seeded with two due prompts: the Read home page shows "2 prompts to review"; **Review** opens the session; the first is graded Forgotten with the keyboard (`Space`, `1`) and comes back after the second; `Z` undoes a grade; the summary reads "2 reviewed: 1 remembered, 1 forgotten." and lists the forgotten one.
3. The same session at 390 by 844 with touch: the grade bar is inside the viewport, each button at least 44px high, and the page has no sideways scroll.
4. On a paper page, selecting words in the abstract and pressing `P` opens the composer with those words; after saving, "Prompts from this paper" shows 1.

## 10. Out of v1, and open risks

Out: everything listed under "Left out" in section 2, and also a numbered migration and any `lit` command; prompts in the static export; a prompt without a paper; moving a prompt to another paper; undo beyond the last grade; a skip button; changing the ladder in settings.

Risks to watch once it is in use:

- **Recall in a test is not recall when writing.** The sources say so and v1 does not answer it. The first thing to try next is showing a project's due prompts beside its notes.
- **`paper_label` is a copy.** If a paper's authors are corrected later, old prompts keep the old name until edited.
- **Zotero's `open-pdf` link** is expected to work in the desktop app; on iOS it may only open Zotero. The in-app link is always there as well.
- **`at` from the stored text** depends on `FocusReading.tsx` knowing the offset of the paragraph a selection is in. Where it cannot, the prompt is saved without `at` and opens the full text at its start.
- **The app badge** will usually not show on iOS without notification permission. The other four signals do not depend on it.

## 11. Build plan

Four packages, working at once in one checkout. No file is edited by two packages. Each package runs `npm run typecheck` and `npm test` for what it owns; the whole tree only typechecks once all four are in, so the coordinator runs `npm run typecheck`, `npm test`, `npm run build` and `npm -w apps/web run test:e2e` at the end. Nobody commits or pushes.

The two blocks below are the shared contract. Package A writes the first to `packages/core/src/memory.ts` and package B writes the second to `apps/web/src/utils/memoryTypes.ts`, each as its first act and exactly as given. Everyone else codes against the text here and does not edit those files.

### 11.1 Shared contract: `packages/core/src/memory.ts` (signatures)

```ts
export const MEMORY_LADDER_DAYS = [1, 5, 14, 30, 60, 120, 240, 365] as const;
export const MEMORY_MAX_LEVEL = 7;
export const MEMORY_DAY_START_HOUR = 4;
export const MEMORY_SESSION_SIZE = 20;
export const MEMORY_LIMITS = { prompts: 5000, question: 600, answer: 1200, quote: 4000, label: 120, title: 300, ref: 200, changes: 200 } as const;
export const MEMORY_ID = /^[a-z0-9][a-z0-9-]{7,39}$/;
export const MEMORY_SOURCE_KINDS = ["abstract", "text", "zotero", "idea_card", "paper"] as const;

export type MemorySourceKind = (typeof MEMORY_SOURCE_KINDS)[number];
/** A study day, "YYYY-MM-DD". */
export type MemoryDay = string;
export type MemoryGrade = "remembered" | "forgotten";
export type MemoryState = "active" | "paused" | "draft";
export type MemoryOrigin = "owner" | "agent_draft";

export interface MemorySchedule {
  level: number;
  due_on: MemoryDay;
  anchor_on: MemoryDay;
  reviews: number;
  lapses: number;
}
export interface GradeOutcome {
  next: MemorySchedule;
  counted: boolean;
  reason: "graded" | "too_soon";
}

export function isMemoryDay(value: unknown): value is MemoryDay;
/** The local date four hours ago. offsetMinutes is Date#getTimezoneOffset() at that instant. */
export function studyDay(now: Date, offsetMinutes?: number): MemoryDay;
export function addDays(day: MemoryDay, days: number): MemoryDay;
/** Whole days from `from` to `to`; negative when `to` is earlier. */
export function daysBetween(from: MemoryDay, to: MemoryDay): number;
export function newSchedule(today: MemoryDay): MemorySchedule;
export function gradeSchedule(s: MemorySchedule, grade: MemoryGrade, today: MemoryDay): GradeOutcome;
export function isReviewable(p: { state: MemoryState; origin: MemoryOrigin; accepted_at?: string | null }): boolean;
export function isDue(p: MemorySchedule & { state: MemoryState; origin: MemoryOrigin; accepted_at?: string | null }, today: MemoryDay): boolean;
export function sessionOrder<T extends MemorySchedule & { id: string; state: MemoryState; origin: MemoryOrigin; accepted_at?: string | null }>(
  prompts: readonly T[],
  today: MemoryDay,
  opts?: { limit?: number; ahead?: boolean },
): T[];
```

### 11.2 Shared contract: `apps/web/src/utils/memoryTypes.ts` (the whole file)

```ts
// Memory (docs/specs/memory.md): the shapes shared by the store, the Memory page and the places a
// prompt is made from. Types only.
import type { MemoryDay, MemoryGrade, MemoryOrigin, MemorySchedule, MemorySourceKind, MemoryState, GradeOutcome } from "@lit-workbench/core/memory";

/** Where a prompt comes from: what a reading surface hands to composePrompt(). */
export interface PromptSource {
  kind: MemorySourceKind;
  paper_id: string;
  /** A highlight's id, "<attachment_key>/<annotation key>", "<project_id>/<card_id>", or nothing. */
  ref?: string | null;
  /** The authors' words, verbatim. Empty for kind "paper". */
  quote?: string;
  page?: number | null;
  /** A character offset of the stored reader text (the reader's &at=). */
  at?: number | null;
  /** Filled in by MemoryHost from the graph when missing. */
  paper_label?: string;
  paper_title?: string;
  /** The owner's own comment on the highlight, shown in the composer and not saved with the prompt. */
  note?: string;
}

/** A prompt as /api/memory gives it and as the browser keeps it. */
export interface MemoryPrompt extends MemorySchedule {
  id: string;
  paper_id: string;
  paper_label: string;
  paper_title: string;
  question: string;
  answer: string;
  source_kind: MemorySourceKind;
  source_ref: string | null;
  quote: string;
  page: number | null;
  at: number | null;
  origin: MemoryOrigin;
  state: MemoryState;
  created_at: string;
  updated_at: string;
}

/** One of the owner's highlights, from GET /api/memory?highlights=1. */
export interface MemoryHighlight {
  kind: "abstract" | "zotero" | "text";
  ref: string;
  paper_id: string;
  quote: string;
  comment: string | null;
  colour: string;
  page: number | null;
  when: string;
}

export interface MemoryStats {
  counted_30: number;
  remembered_30: number;
}

/** A change not yet in the database. A held grade can still be undone and is not sent. */
export type MemoryOp =
  | { op: "save"; prompt: MemoryPrompt; day: MemoryDay }
  | { op: "remove"; id: string }
  | { op: "grade"; review_id: string; id: string; grade: MemoryGrade; day: MemoryDay; at: string; held?: boolean; before?: MemorySchedule };

export interface StoredMemory {
  prompts: MemoryPrompt[];
  ops: MemoryOp[];
}

/** Where the prompts are kept: "passcode" when the database wants the sync passcode first. */
export type MemorySaved = "browser" | "database" | "passcode" | "error";

export interface ComposerRequest {
  source: PromptSource;
  /** The prompt being edited; null for a new one. */
  editId: string | null;
}

export interface Memory {
  /** False until the first read (this browser's copy, then the database) is done. */
  ready: boolean;
  saved: MemorySaved;
  today: MemoryDay;
  prompts: readonly MemoryPrompt[];
  /** Reviewable and due today, in session order, not cut to the session size. */
  due: readonly MemoryPrompt[];
  stats: MemoryStats | null;
  byPaper: (paperId: string) => readonly MemoryPrompt[];
  /** A new prompt (active, first due tomorrow). Returns its id. */
  add: (source: PromptSource, question: string, answer: string) => string;
  update: (id: string, patch: { question?: string; answer?: string; state?: "active" | "paused" }) => void;
  remove: (id: string) => void;
  /** Applies the grade at once and holds it for Undo. */
  grade: (id: string, grade: MemoryGrade) => GradeOutcome;
  /** Takes the held grade back. False when there is none. */
  undoGrade: () => boolean;
  /** Sends anything held or waiting. */
  flush: () => void;
  submitPasscode: (passcode: string) => void;
  composer: ComposerRequest | null;
  compose: (source: PromptSource) => void;
  edit: (id: string) => void;
  closeComposer: () => void;
}
```

`apps/web/src/utils/memoryStore.ts` exports `useMemory(): Memory`, `composePrompt(source: PromptSource): void`, and the pure `parseStoredMemory(raw: string | null): StoredMemory`, `applyOps(prompts: readonly MemoryPrompt[], ops: readonly MemoryOp[]): MemoryPrompt[]`, `nextMemoryWrite(local: StoredMemory): { body: Record<string, unknown>; sent: MemoryOp[] } | null`, `dueOf(prompts: readonly MemoryPrompt[], today: MemoryDay): MemoryPrompt[]`.

Component props, also fixed:

```ts
// components/memory/MemoryView.tsx, default export, lazy loaded by App.tsx
export interface MemoryViewProps {
  nodes: ReadonlyMap<string, PaperNode>;
  review: boolean;
  onReview: (on: boolean) => void;
  onOpenPage: (paperId: string) => void;
  onOpenReader: (paperId: string, at?: number | null) => void;
}
// components/memory/MemoryHost.tsx
export const MemoryHost: React.FC<{ nodes: ReadonlyMap<string, PaperNode> }>;
// components/memory/MemoryDueBar.tsx
export const MemoryDueBar: React.FC<{ onReview: () => void }>;
// components/memory/PaperPrompts.tsx
export const PaperPrompts: React.FC<{ paperId: string }>;
```

### 11.3 Package A: scheduler and API

Owns: `packages/core/src/memory.ts`, `packages/core/src/index.ts` (one export line), `packages/core/test/memory.test.ts`, `apps/web/api/_routes/memory.js`, `apps/web/api/router.js`, `apps/web/test/memoryApi.test.ts`, `apps/web/test/apiRouter.test.ts`.

Does: sections 4, 5 and 6, and their tests in section 9.

### 11.4 Package B: store and shell

Owns: `apps/web/src/utils/memoryTypes.ts`, `apps/web/src/utils/memoryStore.ts`, `apps/web/test/memoryStore.test.ts`, `apps/web/src/utils/urlRouter.ts`, `apps/web/test/urlRouter.test.ts`, `apps/web/src/components/ReadSwitch.tsx`, `apps/web/src/App.tsx`.

Does: section 7, section 8.7, and of section 8.6 the pill, the Read button's title and dot, the page title and the badge. Imports `MemoryView`, `MemoryHost` and `MemoryDueBar` from package C by the names above. The `.mm-count` and `.mm-dot` rules are package C's; B only uses the class names.

### 11.5 Package C: the Memory page, the session and the composer

Owns: everything under `apps/web/src/components/memory/` (`MemoryView.tsx`, `MemoryReview.tsx`, `PromptComposer.tsx`, `MemoryHost.tsx`, `MemoryDueBar.tsx`, `PaperPrompts.tsx`, `memory.css`), `apps/web/src/utils/memoryText.ts`, `apps/web/test/memoryText.test.ts`, `apps/web/e2e/smoke.test.mjs`, `apps/web/e2e/fixtures.mjs`.

Does: sections 8.2 to 8.5, `MemoryDueBar` of 8.6, and the end to end tests. `memoryText.ts` is pure: `promptHints(question, answer, quote): string | null`, `STARTERS`, `paperLabel(node: Pick<PaperNode, "authors" | "year" | "title">): string`, `waitLabel(days: number): string` ("tomorrow", "in 5 days", "in 2 weeks", "in 1 month" and so on), `dayLabel(day: MemoryDay, today: MemoryDay): string` ("tomorrow", "on Friday 8 January"), `minutesFor(n: number): number`, `passageTarget(p: MemoryPrompt): { reader: boolean; at: number | null; zotero: string | null }`. Every component file imports `./memory.css`. The authors' words icon is drawn here (a small copy of the Feed's quote mark, class `mm-voice`); `FeedView.tsx` is not touched by this package.

### 11.6 Package D: the reading surfaces, and the documents

Owns: `apps/web/src/components/HighlightableAbstract.tsx`, `apps/web/src/components/TextMarks.tsx`, `apps/web/src/utils/paperMarks.ts`, `apps/web/src/components/FocusReading.tsx`, `apps/web/src/components/learn/PdfPane.tsx`, `apps/web/src/components/projects/FeedView.tsx`, `apps/web/src/styles.css`, `apps/web/src/components/projects/feed.css`, `README.md`, `apps/web/README.md`, `CONTRIBUTING.md`.

Does: section 8.1, by calling `composePrompt` from `utils/memoryStore.ts` and drawing `PaperPrompts` from package C.

- `Toolbar` in `HighlightableAbstract.tsx` gains `onPrompt?: () => void`: when given, a last button (`.ah-colour.ah-prompt`, text "Prompt", `<kbd>P</kbd>`, title "Write a prompt about these words (P)") and the key `p` in the same key handler as `1` to `8`. Both of the bar's users pass it: the abstract (source from `paperId` and the selected slice of `text`) and `useOwnMarks` in `TextMarks.tsx` (source from the offer's `pick`). The selection is cleared and the bar closed once the composer is asked for.
- `HighlightEditor` gains `onPrompt?: () => void` and the button "Write a prompt" in `.ah-editor-foot`. The abstract's `Editor` and `MarkEditor` pass it with the highlight's id, quotation and comment; the editor closes first.
- `PaperMarks` in `paperMarks.ts` gains `work: string | null`, so `useOwnMarks` knows the paper. `PickedText` in `TextMarks.tsx` gains `at?: number`; the `read` callback in `FocusReading.tsx` sets it to the start offset, in the reader text, of the paragraph the selection is in (the offsets `scrollTo` already uses). `PdfPane.tsx` needs a change only if its `read` callback must pass anything new; it gives no `at`.
- `Highlightable` draws `{showList && <PaperPrompts paperId={paperId} />}` after the highlight list, whether or not there are highlights.
- `FeedView.tsx`: one more `.fd-act` button before "Open this passage in the paper".
- The documents: a "Memory" bullet in the root `README.md`; a "Memory" section in `apps/web/README.md` (what it is, the ladder in one sentence, where prompts are made, that they are the owner's own words kept in `memory_prompts` through `/api/memory`, in this browser only without a database, writes behind the sync passcode); the sentence of section 3 in `CONTRIBUTING.md`.

### 11.7 Acceptance

- With the two tables absent from the database, opening the site after merge works: the first GET makes them.
- With no database at all, the whole loop works in one browser.
- A prompt can be written from an abstract selection, a full text selection, an existing highlight, a Zotero highlight on the Memory page, a Feed card and a paper as a whole, on a desk and at 390px.
- No question or answer field is ever filled in by the viewer, apart from a starter the owner taps.
- A session can be run by keyboard alone and by touch alone, and read by a screen reader (the status lines are announced).
- Every row of the worked table passes in core, and the API gives the same results.
- `npm run typecheck`, `npm test`, `npm run build` and the end to end tests pass.

## Addendum: what the review settled

- **Highlights are listed once.** One made on an abstract and pushed to Zotero comes back as a Zotero row; the Zotero query leaves out rows whose `key` is a live abstract highlight's `zotero_key`.
- **Works not in the graph.** A highlight may be on a work that was set aside in screening. The highlights answer carries its `title` from `screening_log`, and the page leaves out "Open the paper".
- **Paper ids.** Marks made on a full text inside a project are kept under the project entry's id. `components/memory/entryPapers.ts` turns an id the catalogue does not know into the catalogue's, or into the list's own name for the work, on the Memory page and in `MemoryHost`.
- **A failed first read is not an empty deck.** `Memory` gains `unread`, `retry` and `problem`. While the database has not answered, the page says so instead of showing the first run, and the read is tried again every minute and when the browser comes back online.
- **Edits.** A `SaveItem` may carry `edit: true`; it changes a prompt that exists and never makes one, so an old edit does not bring back a prompt deleted elsewhere.
- **Undo** lasts ten seconds, because the grade is sent after that.
