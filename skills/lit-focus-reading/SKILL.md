---
name: lit-focus-reading
description: Generate focus reading highlights for a Literature Workbench reading list, so the viewer can show each paper's full text with its key passages at full strength and the rest dimmed. Use when asked for "focus reading", "AI highlights for the reading list", to "pick key passages" in papers, or to refresh focus highlights after papers were reconverted. Works through `lit focus prompt`, `lit focus put`, `lit focus push` and `lit focus status`.
---

# Focus reading (`lit focus`)

For each paper on a reading list that has converted Markdown, a model picks the passages a careful first reader would highlight and gives each one of four descriptive colours. `lit focus put` checks every quote against the paper's text and stores only verbatim spans; the viewer then shows the full text with those passages at full strength and the rest dimmed. The design is in `docs/specs/focus-reading.md`.

Run every command from the corpus directory, or pass `--repo <corpus-dir>`.

## 1. Rules (non-negotiable)

- **Four colours only:** `purple` (Framing: section heading), `yellow` (Claim: important author claim), `orange` (Concept: definition), `blue` (Link: citation to other work). Never `green`, `red`, `magenta` or `grey`: those are the owner's stance colours.
- **Verbatim quotes.** Copy each quote from the prompt file character for character. Never retype a quote from memory, tidy it, correct it or shorten it with ellipses. A quote that does not match the paper is dropped by `put`.
- **Describe the paper only.** A rationale (`why`) says what the passage does in the paper ("States the second research question."), never whether it is right, interesting or useful.
- **Reading aids, not reading.** Never write `read_depth`, never run `lit mark-read`, never touch `notes/` or Zotero. Focus highlights are always `agent_draft` and do not make a paper `agent_extracted`.
- **No raw model output in the corpus.** The model's JSON lives in a temporary directory outside the corpus repository (`put` refuses a file inside it) and is deleted after `put`. Only `library/focus/<paper_id>.json`, which `put` writes, is committed.

## 2. Budget gate

Before spending any tokens, estimate the whole list:

```bash
npm run lit -- focus prompt --estimate --list <manifest.json>
# or: --project <tag>, --all, or explicit paper ids
```

It prints `{ papers, without_markdown, est_input_tokens, largest }`. Show the owner the paper count, the token estimate and the papers without Markdown, and wait for approval (golden rule 2 of `lit-deep-research`). A list of about 50 papers is on the order of one million input tokens.

## 3. Loop

Get the papers still to do:

```bash
npm run lit -- focus status --list <manifest.json> --pending
```

This prints a JSON array of ids that have Markdown and no focus file. For each id, start one subagent (one paper per subagent, so no paper's text stays in the driver's context; a few may run in parallel) with this task:

1. `npm run lit -- focus prompt <id> --out <tmp>/<id>.prompt.md` (`<tmp>` is outside the corpus repository).
2. Read that file and follow its instructions.
3. Write the JSON answer to `<tmp>/<id>.json`.
4. `npm run lit -- focus put <id> <tmp>/<id>.json --model <model id>`.
5. Return only the `put` report.

`put` prints a report like:

```json
{ "paper_id": "smith2020example", "proposed": 41, "kept": 38, "coverage": 0.094,
  "by_colour": { "purple": 7, "yellow": 19, "orange": 4, "blue": 8 },
  "dropped": [{ "index": 12, "reason": "not_found", "quote": "first 80 characters" }],
  "warnings": [], "file": "library/focus/smith2020example.json", "db": "written", "replaced": false }
```

Warnings (coverage outside 0.05 to 0.15, no heading, one colour other than yellow dominating) are advice, not failures.

## 4. Repair

If `put` exits 1 (too few passages kept, below `--min-kept`, default 0.5) or more than a fifth of the passages were dropped as `not_found`, the subagent re-reads the dropped quotes in the prompt file, corrects them to the verbatim text and runs `put` once more with `--replace` (or without it if nothing was stored). No third attempt: report the paper as failed.

## 5. Finish

```bash
npm run lit -- focus push --list <manifest.json>     # database in step with the files (and re-anchors reconverted papers)
npm run lit -- focus status --list <manifest.json>   # has_file, kept, coverage, in_db, stale per paper
npm run lit -- budget log --task focus_reading --model <model> --units <papers> --in <input tokens> --out <output tokens> --measurement <exact_api|session_log|estimated_local>
```

Use an honest `--measurement` (golden rule 3 of `lit-deep-research`). Delete the temporary directory. Tell the owner which papers failed or had no Markdown, and that the focus files under `library/focus/` are ready to commit.

`lit focus push --text-only` also uploads the plain reader text of papers without focus highlights, so their full text can be read in the viewer. `lit focus rm <id>` deletes one paper's highlights (file and database rows; the reader text stays).

## Reference: the instruction text (`prompt_version` 1)

`lit focus prompt` prints this text (the constant `FOCUS_PROMPT_V1` in `packages/cli/src/focus.ts`), then the paper's reader text between `<paper>` tags:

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
