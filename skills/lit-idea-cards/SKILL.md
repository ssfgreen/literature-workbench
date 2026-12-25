---
name: lit-idea-cards
description: Write idea cards for a Literature Workbench project (reading list), so the viewer's Desk view can show the list as a field of quotable ideas that goes from keywords to quotes as the owner zooms in. Use when asked for "idea cards", "cards for the desk", "quote cards", "quotable passages for the literature review", or to refresh a project's cards after papers were added or reconverted. Works through `lit cards put`, `lit cards push`, `lit cards status` and `lit cards rm`.
---

# Idea cards (`lit cards`)

An idea card is one quotable idea of one paper: a verbatim quote, a one-line description of what it says, one to three keywords from a vocabulary shared by the whole project, and a suggested weight. A paper may have several cards. The owner browses them on the project's Desk while writing an introduction, a literature review or a discussion: zoomed out they see keywords, closer the one-line idea, closest the quote. `lit cards put` checks every quote against the paper and stores only verbatim spans. The design is in `docs/specs/idea-cards.md`.

Run every command from the corpus directory, or pass `--repo <corpus-dir>`.

## 1. Rules (non-negotiable)

- **Verbatim quotes.** Copy each quote character for character from the paper's converted Markdown (or, for `source: "abstract"`, from the catalogue abstract), as one contiguous span. Never retype from memory, tidy, correct, join two places or shorten with ellipses. A quote that does not match is dropped by `put`.
- **Describe, do not evaluate.** `idea` (at most 160 characters) and `keywords` say what the passage says ("Checking generated plans can cost more time than writing them."), never whether it is right, novel, weak or useful to the owner's argument.
- **One vocabulary per project.** Every keyword is an id from the input's `vocabulary` (at most 60 terms). Keywords must recur across papers: that is what lets the owner follow one idea across the desk. Do not coin a term for a single card when an existing one fits.
- **`weight` is only a suggestion.** It is the one judgement you make, and the viewer draws your `key` as a dashed grey ring labelled "suggested". The solid ring that marks a key idea is the owner's alone. Never write `idea_card_state`, and never present your weights to the owner as their decisions.
- **Reading aids, not reading.** Never write `read_depth`, never run `lit mark-read`, never touch `notes/`, screening decisions or Zotero. Cards are always `agent_draft` and do not make a paper `agent_extracted`.
- **No raw model output in the corpus.** The input JSON lives in a temporary directory outside the corpus repository (`put` refuses a file inside it) and is deleted after `put`. Only `library/idea-cards/<project_id>.json`, which `put` writes, is committed.

## 2. What to read

The project is `projects/<project_id>.json` in the corpus repository: its `themes` and its `entries` (each with an `id`, a citation, and notes saying why the entry is on the list). An entry's paper in the catalogue (`data/papers.jsonl`) is the one named by the entry's `match.catalogue_id`, or else the paper with the same DOI or title. `paper_id` in a card is that catalogue id; put the entry's own id in `entry_id` so the viewer need not guess the link.

For each paper, in order of preference:

1. **Its focus reading file**, `library/focus/<paper_id>.json`, when there is one: the `yellow` (claim) and `orange` (definition) passages are already verified verbatim quotes, so cards can be chosen from them without reading the paper again.
2. **Its converted Markdown** (`markdown_path` of the paper's record). Take nothing from the reference list, figure or table text, author details or page furniture.
3. **Its abstract** (the `abstract` of the paper's record), with `"source": "abstract"`, when there is no Markdown. An entry with no paper in the catalogue gets no card; the Desk shows it as a placeholder card.

Before reading full texts, estimate the tokens (`npm run lit -- focus prompt --estimate <paper ids>` gives the size of the reader texts), show the owner the paper count and the estimate, and wait for approval (golden rule 2 of `lit-deep-research`).

## 3. Loop

1. **Draft the vocabulary first**, from the project's themes, the entries' notes and the abstracts: 15 to 40 terms is usual, each an `id` (lower case letters, digits and hyphens, at most 40 characters) and a short `label` (at most 40 characters). Name ideas, constructs, methods and findings the papers share ("verification cost", "think-aloud protocol"), not papers or authors.
2. **One subagent per paper** (so no paper's text stays in the driver's context; a few may run in parallel). Give it the vocabulary, the entry's id and notes, and the paper's file. It returns JSON cards for that paper only, and may propose at most two new vocabulary terms with a reason.
3. **Merge in the driver**: reconcile proposed terms (prefer an existing term), concatenate the cards into one input file outside the corpus repository, and run `put` once for the project.

How many: one to four cards for most papers, at most eight (`put` drops the rest as `too_many`). A card is one idea that could be quoted in a sentence of the owner's own text: a claim, a definition, a finding, a limitation the authors state, a way of framing the problem. A quote is one sentence, or two or three that cannot be separated (20 to 1,200 characters). Two cards of one paper must not quote the same passage.

Weights:

- `key`: the passage is the paper's central contribution to the project's question, the one a reader of the review would expect to see cited from it. At most one or two per paper, and only for papers the entry notes treat as central.
- `support`: a quotable idea that backs up or qualifies a point. The default.
- `background`: context, a definition or a framing that is useful to have on the desk but would rarely be quoted.

## 4. Input and `put`

```json
{
  "schema_version": 1,
  "project_id": "example",
  "model": "<your model id>",
  "vocabulary": [{ "id": "verification-cost", "label": "verification cost" }],
  "cards": [
    {
      "paper_id": "smith2020example",
      "entry_id": "smith-2020",
      "quote": "<copied character for character>",
      "idea": "Checking generated plans can cost more time than writing them.",
      "keywords": ["verification-cost"],
      "weight": "support"
    },
    { "paper_id": "jones2019sample", "source": "abstract", "quote": "...", "idea": "...", "keywords": ["verification-cost"], "weight": "background" }
  ]
}
```

`source` is `"text"` when left out. Ids, sequence numbers, offsets and pages are computed by `put`; do not write them.

```bash
npm run lit -- cards put <project_id> <tmp>/<project_id>.cards.json --model <model id> --dry-run   # report only
npm run lit -- cards put <project_id> <tmp>/<project_id>.cards.json --model <model id> [--replace]
```

`put` prints a report like:

```json
{ "project_id": "example", "proposed": 64, "kept": 61, "papers": 23,
  "by_weight": { "key": 9, "support": 41, "background": 11 }, "by_source": { "text": 55, "abstract": 6 },
  "dropped": [{ "index": 12, "paper_id": "smith2020example", "reason": "not_found", "quote": "first 80 characters" }],
  "without_text": [], "file": "library/idea-cards/example.json", "db": "written", "replaced": false }
```

Drop reasons: `not_found` (the quote is not in the paper), `no_text` (the paper has no Markdown, or no abstract for an abstract card), `too_short`, `too_long`, `too_many` (more than eight for the paper), `in_figure`, `duplicate` (the passage already has a card). `put` exits 1 when nothing was kept, and refuses the whole file when a card has a keyword outside the vocabulary, an `idea` over 160 characters or an unknown `weight`: fix the input and run it again.

`--replace` replaces the project's whole set, so the input must hold every card the project should have. A card that stays on the same passage keeps its id, so the owner's rings and the places they dragged cards to stay with their ideas.

## 5. Repair and finish

For each `not_found`, re-read the passage in the paper, correct the quote to the verbatim text and run `put --replace` once more with the full, corrected input. No third attempt: report those cards as failed.

```bash
npm run lit -- cards status <project_id>   # cards, papers_with_cards, entries_without, stale, in_db
npm run lit -- cards push [<project_id>]   # database in step with the files; re-anchors cards of reconverted papers
npm run lit -- budget log --task idea_cards --model <model> --units <papers> --in <input tokens> --out <output tokens> --measurement <exact_api|session_log|estimated_local>
```

Use an honest `--measurement` (golden rule 3 of `lit-deep-research`). Delete the temporary directory. Tell the owner how many cards were kept and dropped, which entries have no card (`entries_without`) and why, that weights are suggestions for them to confirm or dismiss on the Desk, and that `library/idea-cards/<project_id>.json` is ready to commit.

`lit cards status` lists under `stale` the cards whose paper's text changed since they were anchored; `lit cards push` moves them to the new text and drops those whose quote is gone. `lit cards rm <project_id>` deletes a project's cards (file and database rows); the owner's rings and positions are kept.
