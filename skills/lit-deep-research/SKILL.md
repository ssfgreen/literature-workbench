---
name: lit-deep-research
description: Drive token-conscious, cross-disciplinary academic deep research for a Literature Workbench corpus using epistemic provenance, sealed extractions, Zotero sync, PRISMA-S search protocols, and the D3 ancestry viewer. Use when searching for literature, expanding backward/forward citations, screening abstracts, estimating token budgets before full-text reading, writing structured 5-axis paper cards/critiques, updating idea lineages, or refreshing BibTeX, fetch queues, and viewer data.
---

# Deep-Research Literature Workflow (`lit`)

This skill governs agentic literature discovery, screening, critique extraction, and lineage mapping using `@lit-workbench/cli` (`lit`) and your `lit.config.yaml` corpus configuration.

## Golden Rules (Non-Negotiable)

1. **Zero-token work first.** Always run `npm run lit -- ...` for local search, graph traversal, API discovery, published-DOI promotion, OA URL checks, and exports before spending LLM tokens reading prose.
2. **Hard human budget gate before full-text reads.** Before reading `_markdown/*.md` files to write paper cards or run multi-paper synthesis, you MUST run:
   ```bash
   npm run lit -- budget estimate --papers <id1,id2,...>
   ```
   Show the user the forecasted token count, USD estimate across models, and cheaper subset options (e.g., top-5 by centrality) and wait for approval if `gate_triggered: true` (or before bulk reading).
3. **Log every LLM task to the ledger.** After screening batches, extracting cards, or synthesizing lineages, run `npm run lit -- budget log ...` with honest `--measurement` (`exact_api`, `session_log`, or `estimated_local`) so `data/cost_priors.json` calibrates via EWMA.
4. **Practice epistemic provenance.** Every `library/cards/<id>.json` and `data/lineages.json` entry written by an agent MUST set `"provenance": "agent_draft"`. Never set `read_depth` to `human_skimmed` or `human_read_deep` unless the user explicitly tells you they read it (use `agent_extracted` when only the agent read the full text).
5. **Never write under `notes/`, and keep per-paper extractions sealed.** `notes/papers/` is generated from the owner's Zotero highlights by `lit notes render` and must not be edited. Read depth follows Zotero (the next `lit zotero sync` overwrites any `read_depth` an agent sets). A per-paper extraction, relevance note, or set of critical questions goes into the database with `lit sealed put <paper_id> <kind> <file.json>` (then delete the file), never into git; it is unsealed and exported to `library/extractions/` only once the owner has deep-read the paper in Zotero. Never print or quote a sealed body.
6. **Anti-sycophancy & 3-channel discovery.** Every search sweep for a lens (`research/lenses/*.yaml`) MUST include:
   - **Channel A:** Backward + forward citation expansion (`lit ancestors`, `lit descendants`, `lit enrich --citations`).
   - **Channel B:** Discipline/venue-targeted API search (`lit search-api "<query>" --source all` — includes Crossref, ERIC, arXiv, OpenAlex, and Semantic Scholar).
   - **Channel C:** Explicit **counter-hypothesis / steelman queries** from the lens YAML.

## Core CLI Commands

Run from your corpus directory (or pass `--repo <corpus-dir>`):

```bash
# Inspect configuration, corpus status & lenses (0 tokens)
npm run lit -- config show
npm run lit -- stats
npm run lit -- lenses
npm run lit -- bridges

# Zero-token local full-text search across papers, tags, abstracts & critiques
npm run lit -- search "your query"
npm run lit -- paper <paper_id>
npm run lit -- ancestors <paper_id> --depth 2
npm run lit -- descendants <paper_id> --depth 2

# Zero-token PRISMA-S logged database search & citation chasing
npm run lit -- search-run "your query" --source openalex --lens <lens_id> --ingest
npm run lit -- search-run "counter hypothesis query" --source openalex --lens <lens_id> --channel counter_hypothesis --ingest
npm run lit -- expand <paper_id> --direction forward --lens <lens_id> --ingest
npm run lit -- prisma report

# Zero-token canonical published-DOI resolution, Unpaywall OA & OpenCitations graph
npm run lit -- enrich --only-unenriched --limit 30 --citations

# Zero-token download of legal OA PDFs (Unpaywall/arXiv) into pdf/ (skips papers already in Zotero)
npm run lit -- acquire-oa --tier tier1 --dry-run
npm run lit -- acquire-oa --tier tier1 --limit 15

# Zero-token live Zotero Web API v3 sync & Cloud Storage PDF pull (requires ZOTERO_API_KEY in .env.local)
npm run lit -- zotero check
npm run lit -- zotero sync
npm run lit -- zotero pull-pdfs --tier tier1 --dry-run

# Zero-token PRISMA-logged import of a curated citation list (always --dry-run first; then zotero sync)
npm run lit -- import-list _literature_sources/<list>.csv --label "<list name>" --dry-run
npm run lit -- import-list _literature_sources/<list>.csv --label "<list name>"
npm run lit -- prisma run-protocol

# Abstract policy: relevance is only judged with an abstract in hand.
npm run lit -- abstracts backfill
npm run lit -- abstracts status

# Zero-token screening support (stage 2 Filtered -> stage 3 Included)
npm run lit -- candidates link
npm run lit -- candidates list --top 25
npm run lit -- candidates apply <screening-decisions.json> --dry-run

# Zero-token author+title lookup & metadata audit
npm run lit -- lookup --author Surname --title "Paper title"
npm run lit -- audit-dois
npm run lit -- audit-dois --apply
npm run lit -- set-doi <paper_id> <doi>

# Rewrite Zotero preprint / DOI-less items as the official published record (ONLY with explicit user approval)
npm run lit -- zotero fix --dry-run
npm run lit -- zotero fix
npm run lit -- zotero restore data/zotero_backups/<backup>.json [--only <itemKey>]

# Token-spend estimation & logging
npm run lit -- budget status
npm run lit -- budget estimate --tier tier1
npm run lit -- budget estimate --task abstract_screen --units 40
npm run lit -- budget log --task full_text_card --model sonnet --units 3 --in 52000 --out 5100 --measurement estimated_local --lens <lens_id>

# Human read tracking (only when user confirms)
npm run lit -- mark-read <paper_id> human_read_deep

# Regenerate BibTeX (published DOIs), Institutional Proxy fetch queue, reading list & viewer graph
npm run lit -- export
```

## Writing Structured Paper Cards (`library/cards/<id>.json`)

Only extract full `PaperCard` JSONs for **Tier 1–2** papers after budget approval. Follow the exact `PaperCard` schema in `packages/cli/src/schema.ts`:
- Populate disciplinary facets (`actor_role`, `task_epistemics`, `setting`, `time_horizon`, `intervention_locus`, `models_evaluated`) and `construct_measures` (`{construct, operationalization, page}`).
- Inspect the paper's **Limitations** and **Appendix** sections, not just Abstract/Intro.
- Anchor every claim and verbatim quote to `<!-- page N -->` markers in `_markdown/<file>.md`.
- Complete all **5 axes of `critique`** specifically and non-generically:
  1. `methodological_and_measurement_limits`
  2. `author_stated_vs_unstated_blind_spots`
  3. `model_or_temporal_generalizability`
  4. `transferability_to_target_domain`
  5. `counter_evidence_or_thesis_tension`
- Set `provenance: "agent_draft"` and update the paper's `read_depth` to `"agent_extracted"` (unless already `human_skimmed` or `human_read_deep`).
- Run `npm run lit -- reindex && npm run lit -- export` so FTS5 and the viewer update immediately.

## Updating Non-Citation Bridges & Idea Lineages

When you spot two disciplinary traditions addressing the same phenomenon without citing each other:
- Add a non-citation edge to `data/citations.jsonl` with `edge_type: "missing_bridge" | "parallel_rediscovery" | "contradicts" | "reframes"` and `origin: "agent_draft"`.
- Update `data/lineages.json` (`provenance: "agent_draft"`) and run `npm run lit -- export` so the lineage lights up in the viewer.
