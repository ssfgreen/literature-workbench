#!/usr/bin/env node
import { runPushHighlights } from "./zoteroHighlights.ts";
import { runPushNotes } from "./zoteroNotes.ts";
import { runStrays, undoStrayRun } from "./zoteroStrays.ts";
import fs from "node:fs";
import { format } from "node:util";
import path from "node:path";
import {
  loadAllCards,
  loadEdges,
  loadLenses,
  loadLineages,
  loadPapers,
  loadScreeningLog,
  readJsonl,
  rebuildSqliteIndex,
  savePapers,
  searchLocalFts,
} from "./store.ts";
import { runMigration } from "./migrate.ts";
import { runEnrich, runFetchAbstracts, runOpenAlexEnrich, runSemanticScholarEnrich } from "./enrich.ts";
import { runAcquireOa } from "./acquire.ts";
import { registerConvertedMarkdowns, runZoteroCheck, runZoteroPullPdfs, runZoteroSync } from "./zotero.ts";
import {
  backfillPrismaProvenance,
  backfillPrismaProvenanceDb,
  computePrismaSummary,
  exportPrismaReport,
  runCitationChainTrace,
  runLoggedExpand,
  runLoggedSearch,
  runPrismaProtocol,
  runPrismaSweep,
} from "./prisma.ts";
import { searchAcrossApis } from "./apis/clients.ts";
import {
  forecastFullTextPapers,
  forecastTask,
  loadCostPriors,
  logLedgerEntry,
  summarizeLedger,
} from "./budget.ts";
import { exportBibtex, exportFetchQueue, exportReadingList, exportUiGraph } from "./export.ts";
import { runLookup, runMetadataAudit, runSetDoi } from "./audit.ts";
import { runZoteroFix, runZoteroRestore } from "./zoteroFix.ts";
import { runImportList } from "./importList.ts";
import { PATHS, loadEnv } from "./config.ts";
import { reclassifyDisciplines } from "./discipline.ts";
import { applyCandidateDecisions, applyCandidateDecisionsDb, linkCandidates, linkCandidatesDb, listCandidates, readCandidateDecisions } from "./candidates.ts";
import type { CandidateDecision } from "./candidates.ts";
import { agentScreenStatus, importAgentScreens } from "./agentScreen.ts";
import { checkGraph, syncGraph, syncGraphDb } from "./graphSync.ts";
import { updateLeadAuthors } from "./leadAuthors.ts";
import { loadAdmissionConfig, summariseAdmission } from "./admission.ts";
import { hasUsableAbstract, isMissingAbstract } from "@lit-workbench/core/abstractPolicy";
import { openDb } from "./db.ts";
import { runConfigPush, runDbCommand, runProjectsPush } from "./dbSync.ts";
import { withDatabaseCorpus } from "./dbSession.ts";
import { extractMarkdownCitations } from "./localRefs.ts";
import { runReadingListCommand } from "./readingList.ts";
import { runWorksCommand } from "./workRepo.ts";
import { loadPaperRelevanceMap, tierFromScore } from "./relevance.ts";
import { findLitConfigPath, generateStarterConfig, loadLitConfig, resetLitConfigCache } from "./litConfig.ts";
import { effectivePalette } from "./zoteroReading.ts";
import type { BudgetMeasurement, Paper, ReadDepth, TaskType, WorkType } from "@lit-workbench/core/schema";

/** Exit code of `lit notes render` when it left hand-edited files alone (every other file was rendered). */
const NOTES_RENDER_REFUSED_EXIT = 3;

const BOOLEAN_FLAGS = new Set(["db"]);
/** `lit focus` switches, kept apart so they cannot swallow a paper id (see FOCUS_BOOLEAN_FLAGS in focus.ts). */
const FOCUS_BOOLEAN_FLAGS = new Set([...BOOLEAN_FLAGS, "estimate", "replace", "dry-run", "no-db", "text-only", "pending", "all"]);
/** `lit cards` switches, kept apart for the same reason (see CARDS_BOOLEAN_FLAGS in cards.ts). */
const CARDS_BOOLEAN_FLAGS = new Set([...BOOLEAN_FLAGS, "replace", "dry-run", "no-db"]);
/** `lit write` switches, for the same reason. */
const WRITE_BOOLEAN_FLAGS = new Set([...BOOLEAN_FLAGS, "steps", "dry-run"]);

function parseFlags(
  args: string[],
  booleans: ReadonlySet<string> = BOOLEAN_FLAGS
): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      // Switches that never take a value, so they cannot swallow the next argument.
      if (booleans.has(key)) {
        flags[key] = true;
        continue;
      }
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

/** `--screen-since YYYY-MM-DD`: the day, or an error for anything else. */
function screenSinceFlag(v: string | boolean | undefined): string | undefined {
  if (v === undefined || v === false) return undefined;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error("`--screen-since` takes a day as YYYY-MM-DD.");
  return v;
}

function bfsGraph(startId: string, direction: "ancestors" | "descendants", maxDepth: number) {
  const edges = loadEdges();
  const papers = new Map(loadPapers().map((p) => [p.id, p]));
  const visited = new Map<string, number>();
  const queue: Array<{ id: string; depth: number }> = [{ id: startId, depth: 0 }];
  const found: Array<{ id: string; depth: number; edge_type: string; title: string; year: number | null; discipline: string }> = [];

  while (queue.length) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    const neighbors =
      direction === "ancestors"
        ? edges.filter((e) => e.source_id === cur.id).map((e) => ({ id: e.target_id, type: e.edge_type }))
        : edges.filter((e) => e.target_id === cur.id).map((e) => ({ id: e.source_id, type: e.edge_type }));

    for (const n of neighbors) {
      if (n.id === startId || visited.has(n.id)) continue;
      visited.set(n.id, cur.depth + 1);
      const p = papers.get(n.id);
      if (p) {
        found.push({
          id: p.id,
          depth: cur.depth + 1,
          edge_type: n.type,
          title: p.title,
          year: p.year,
          discipline: p.discipline,
        });
      }
      queue.push({ id: n.id, depth: cur.depth + 1 });
    }
  }
  return found.sort((a, b) => a.depth - b.depth || (a.year ?? 0) - (b.year ?? 0));
}

function printHelp(): void {
  console.log(`
lit — Deep-Research Literature CLI

--db (on candidates apply, candidates link, graph sync, zotero sync, search-job and prisma backfill) reads and writes the database instead of the corpus files: no corpus file changes, the
works tables stay in step, and \`lit db pull\` exports the result to files.

Commands:
  migrate                                 Import existing _markdown/, theses, CSV maps & _related_work/
  reindex                                 Rebuild local SQLite + FTS5 index from data/*.jsonl
  stats                                   Show corpus statistics (disciplines, read_depth, edges)
  notes clear [--apply]                   Remove the stacked reading list notes from every work (dry run without --apply)
  notes render [--dry-run] [--force]      Write notes/papers/<paper_id>.md from the owner's Zotero highlights and child notes
                                          (deterministic; leaves a file edited by hand alone unless --force, exit code 3)
  notes check [--fresh]                   Fail when a notes/papers/ file was edited by hand (--fresh: or is stale / missing)
  sealed put <paper_id> <kind> <file>     Store an agent artifact sealed in the database (kind: extraction|relevance|
         [--model m] [--schema-version v] examiner_questions); prints counts only, never the body. [--replace] a sealed one
  sealed status                           Sealed / unsealed / exported counts per kind
  sealed export                           Write unsealed artifacts once to library/extractions/ (also part of lit export)
  focus prompt <paper_id> [--out f]       Print the focus reading prompt (instructions and reader text) for one paper;
         [--max-tokens N]                 prompt --estimate <selection> gives the token estimate for a list instead
  focus put <paper_id> <file.json|->      Anchor a model's key passages on the paper and write library/focus/<id>.json and
         [--model m] [--replace]          the database (agent_draft reading aids); [--min-kept 0.5] [--dry-run] [--no-db]
  focus push [<selection>] [--text-only]  Bring the database in step with library/focus/ and the Markdown (re-anchors
                                          after a reconversion); [--dry-run]
  focus status [<selection>] [--pending]  Focus reading state per paper; --pending: ids with Markdown and no focus file
  focus read <paper_id> [--model m] [--replace] [--job id] [--result-file f]
                                          Have Claude Code pick the passages of one paper and write its focus file (then
                                          commit it and run focus push)
  focus rm <paper_id>                     Delete a paper's focus file and highlights (the reader text stays)
                                          (selection: ids, --list <manifest.json>, --project <tag> or --all)
  cards put <project_id> <file.json|->    Anchor a model's idea cards (verbatim quotes, keywords, a one-line idea, a suggested
         [--model m] [--replace]          weight) on their papers and write library/idea-cards/<project_id>.json and the
                                          database (agent_draft reading aids for the Desk view); exits 1 when nothing
                                          was kept; [--dry-run] [--no-db]
  cards push [<project_id>] [--dry-run]   Bring the database in step with library/idea-cards/ (re-anchors cards whose
                                          paper's text changed, and sends the reader text of each card's paper)
  cards status [<project_id>]             Per project: cards, papers with cards, entries without a card, stale anchors
  cards rm <project_id>                   Delete a project's cards file and rows (never the owner's rings and positions)
  write list                              The drafts of the Write tab (database only): id, title, who wrote how much
  write show <doc> [--steps]              A draft, one block a line as [id~print]; --step <id> prints what a second reader
                                          needs to check that step against its request
  write new <file.md|-> --by you|ai|src   Start a draft from Markdown, saying who wrote it; [--title t] [--request r]
  write edit <doc> <edits.json|->         Change a draft as the assistant: [{op: replace|insert|delete, id|after, text, why}];
         --request "..." [--reply r]      refuses locked blocks, removals the owner switched off and stale ids (exits 1
         [--model m] [--dry-run]          when any edit was refused); recorded as one step the owner can see and undo
  write check <doc> <step> <file|->       Put a second reader's answer on a step: which changes were not asked for
  disciplines [--apply]                   List works whose discipline their venue corrects (an ACL paper found by the
                                          AIEd lens is NLP); --apply saves them. Every corpus save applies the same rule
  search <query> [--limit N]              Zero-token local FTS5 search over papers & critiques
  search-api <query> [--source all|crossref|eric|arxiv|openalex|semantic-scholar] [--limit N]
                                          Zero-token ad-hoc search across open academic APIs
  search-run <query> --source <src> [--lens <id>] [--channel database_search|counter_hypothesis] [--ingest] [--limit N]
                                          PRISMA-S logged database search (records run + discovery provenance)
  search-job <job_id> [--result-file F] [--query "..." --sources a,b --limit N --from-year YYYY --lens <id> --note "..."]
                                          The search worker (corpus search.yml): runs the search a row of the
                                          jobs table asks for (or the one in the flags), records it as a PRISMA-S run,
                                          looks up missing abstracts in the other sources and pre-screens the records
                                          that have one; the rest are "needs_abstract". Idempotent per job id
  expand <paper_id> [--direction forward|backward|both] [--lens <id>] [--ingest] [--limit N]
                                          PRISMA logged citation snowballing (stamps parent_paper_id + run_id)
  prisma <run-protocol|summary|report>    Run reproducible PRISMA-S protocol, compute PRISMA 2020 flow & coverage gaps
  prisma run-entries <S78> [S79 ...]      Run only the named protocol entries (no reset); an entry with openalex_ids
                                          fetches those works exactly (known items). Then run abstracts backfill.
  refs from-markdown [--types thesis,book] [--all] [--paper <id>] [--dry-run]
                                          Citation edges from the reference list in each work's own Markdown, for works
                                          the citation indexes hold no references for (theses, books, reports). By default
                                          reads every work with Markdown and no outgoing citation edge
  graph sync [--offline] [--db]           Fetch citation edges for every catalogue work (OpenAlex + Markdown reference lists);
                                          with --db, reads and writes the database (Markdown still from the corpus)
  authors leads [--dry-run] [--paper <id>] [--verbose]  Find joint first authors from equal-contribution marks in the full texts
  graph check                             Report drift between the catalogue and graph.json (changes nothing)
  screening scores import|status          Agent screening scores (agent_draft) on screening records and catalogue works
  screening admission                     Which open candidates the admission rule shows in Screening (research/screening_admission.json)
  candidates link                         Look up every screening candidate in OpenAlex: citation links to and from
                                          included works, subject keywords, the query terms that found it, and a
                                          0 to 100 relevance score (writes data/candidate_links.json; with --db,
                                          the candidate_links and paper_keywords tables)
  candidates list [--top N] [--lens <id>] Show the highest-ranked candidates awaiting title/abstract screening
  candidates apply [decisions.json] [--dry-run]
                                          Apply include/exclude decisions made in the viewer's Screening tab (by default
                                          the ones it saved to data/screening_decisions.jsonl): included candidates
                                          become catalogue records with their citation links
  candidates apply --db [--dry-run]       The same, straight against the database: reads the viewer's decisions there,
                                          applies them, writes the result back (works included) and marks them applied.
                                          No corpus file changes; \`lit db pull\` exports the result
  abstracts backfill [--limit N] [--sources openalex,semantic-scholar,crossref,arxiv,eric] [--no-title] [--title-sources a,b] [--refresh] [--dry-run]
                                          Find the abstract of every record that lacks one (screening log, search hits and
                                          catalogue) by DOI, arXiv id, then exact title and year, and apply the abstract
                                          policy: relevance is only judged with an abstract; the rest are "needs_abstract"
  abstracts untruncate [same flags as backfill]
                                          Look up again the abstracts an earlier version stored cut short (at 600, 900
                                          or 1800 characters) and store them whole; reopens keyword exclusions the
                                          whole abstract now passes
  abstracts rescreen [--dry-run]          Apply the abstract policy to the screening log without any lookups
  abstracts status                        Records with and without a usable abstract, by screening outcome
  enrich [--limit N] [--citations] [--only-unenriched] [--tier tier1]
                                          Promote arXiv -> published DOI, fetch OA PDF URLs & citation edges
  openalex-enrich                         Batch + title enrich abstracts, DOIs, OA PDFs & citation edges via OpenAlex
  semantic-scholar-enrich                 Batch + title enrich abstracts, TLDRs, OA PDFs & citation edges via Semantic Scholar (1 req/s)
  acquire-oa [--limit N] [--tier tier1] [--include-zotero] [--dry-run]
                                          Download verified legal OA PDFs (Unpaywall/arXiv) into pdf/
  zotero check                            Verify ZOTERO_API_KEY, resolve userID & list collections
  zotero push-highlights [--paper <id>] [--time-budget-min N] [--dry-run] [--result-file F]
                                          Copy the highlights made on abstracts in the viewer into Zotero, as
                                          highlight annotations placed on each paper's PDF (tag lit-abstract).
                                          Where one overlaps your own Zotero highlight the most recent is kept
                                          (an older one in Zotero is removed; table zotero_replaced keeps a copy).
                                          Brings in first what you changed or deleted in Zotero on the copies
                                          (the most recent edit wins; table zotero_overwritten keeps the other).
                                          Needs a Zotero key with write access.
  zotero push-notes [--item <id>] [--force] [--dry-run] [--result-file F]
                                          Copy the owner's note on each Reading list paper into Zotero, as one
                                          with your notes on it from project pages
                                          (planning notes such as "[Thesis T4.1 · Skim] ..." are left out)
                                          child note on the paper's item (tag lit-reading-note). A note edited in
                                          Zotero comes back into the viewer first (the most recent edit wins, part by
                                          part; --force: overwrite it). The Learn view's notes go too, as
                                          one "Critical reading notes" note per lesson (tag lit-learning-note).
                                          Needs write access.
  zotero strays [--dry-run] [--file-sure] [--only <attachmentKey>] | --undo <attachmentKey>
                                          PDFs in Zotero with no parent item: work out what paper each is (arXiv id or DOI
                                          on it, then title and authors; scans by OCR) and list them for the site
                                          (table zotero_strays). --file-sure, or the site's own setting, files the sure
                                          ones under their entry, or a new one; highlights stay on the PDF. --dry-run
                                          writes nothing, here or in Zotero
  zotero sync [--full [--screen-all | --screen-since YYYY-MM-DD]] [--collection <name>] [--import-missing] [--no-screening] [--result-file F] [--db]
                                          Live-sync Zotero items & PDF attachments via Zotero Web API v3;
                                          items not in the catalogue go to Screening (--no-screening: don't).
                                          Reads only what changed since the last sync (watermark kept in the
                                          database's meta table); --full reads and re-matches the whole library
                                          but sends to Screening only items newer than the watermark (none
                                          without one); --screen-all (implies --full; local use only) sends
                                          every unmatched historical item to Screening; --screen-since (implies
                                          --full) also sends unmatched items added to Zotero on or after that day
                                          Also copies the owner's annotations (every attachment) and child notes
                                          since the annotation watermark and derives read depth from them
                                          (resets manual marks Zotero does not back). --annotations-backfill:
                                          read all annotations and notes once (first run; local). --skip-reading
                                          --db: read and write the database (papers, screening, annotations,
                                          watermarks) instead of the corpus files; no corpus file changes
  zotero reading-state [--dry-run]        (Skipped until the annotation backfill has run) Re-derive read depth from the local copy of annotations and notes (no API)
  zotero fix [--dry-run] [--only <itemKey>] [--min-score 0.9]
                                          Rewrite preprint / DOI-less Zotero items as the official published record
                                          (type, DOI, venue, date, pages) from Crossref; backs up every item first
  zotero restore <backup.json> [--only <itemKey>]
                                          Put original Zotero items back from a zotero fix backup
  zotero ingest [--job <id>] [--paper <id>] [--limit N] [--batch-size 8] [--push] [--git-commit] [--result-file F] [--dry-run] [--full-match]
                [--papers-first | --screening-first] [--max-pdf-pages N] [--max-pdf-mb M] [--no-batch-push]
                [--convert-timeout-min N] [--time-budget-min M] [--local [<zotero data dir>]] [--workers N]
                                          The import worker: pull and convert the PDFs of catalogue papers, and for missing
                                          abstract records now in Zotero recover the abstract (Zotero item or PDF) and re-screen.
                                          Works in batches; --push / --git-commit save each batch to the database / git.
                                          Fetches only the Zotero items it needs by key; --full-match reads the whole
                                          library and matches unlinked missing abstract records against it.
                                          Catalogue papers (job payload papers first) run before missing abstract records
                                          unless --screening-first. A PDF over --max-pdf-pages (full conversions only) or
                                          --max-pdf-mb is left for a local run (result.deferred_local), not failed.
                                          --convert-timeout-min N: one PDF per converter process; a PDF still converting
                                          after N minutes is left for a local run too. --time-budget-min M: start no new
                                          item after M minutes; the rest waits for the next run. A deferral is recorded on
                                          the item (ingest_deferred), and while any of these four caps is given, items
                                          deferred for the same PDF are skipped before --limit. A run without them
                                          converts deferred items and clears the marker.
                                          --no-batch-push: a one-batch run skips its own --push / --git-commit
                                          PDFs are copied from local Zotero storage (ZOTERO_DATA_DIR, else ~/Zotero) when
                                          they are there, and downloaded otherwise. --local: a run on your own machine (no
                                          PDF caps unless given, 4 converter workers); --workers N converts N PDFs at a time
  queue [--kind pdf|llm|all] [--limit N] [--json]
                                          Read-only list of the local work waiting: PDFs to convert (with local Zotero
                                          copies) and converted papers that need tags or a fact card, with token estimates.
                                          Tagging covers only "converted and has no tags": there is no structured
                                          summary or discipline field yet.
  zotero pull-pdfs [--tier tier1] [--limit N] [--dry-run]
                                          Download synced PDFs directly from Zotero Cloud Storage into pdf/
  lookup --title "<t>" [--author <surname>] [--year Y]
                                          Author+title lookup on Crossref (published vs preprint DOIs) + corpus/Zotero presence
  import-list <citations.csv> [--label "<name>"] [--dry-run]
                                          PRISMA-logged known-item import of a curated citation list: resolves each row
                                          (DOI/arXiv/PMC/title) via Crossref, OpenAlex, Semantic Scholar and arXiv,
                                          upgrades preprints to published versions, matches the corpus, ingests the rest
  set-doi <paper_id> <doi>                Set a paper's DOI by hand and pull its official title, authors, venue and year
  audit-dois [--source corpus|zotero|both] [--author X] [--title T] [--only id] [--deep] [--apply] [--zotero-write]
                                          Flag arXiv/preprint DOIs with published versions, missing/wrong DOIs, shorthand
                                          authors/titles, arXiv PDFs on published items, and unlinked Zotero copies.
                                          --apply fixes corpus records; --zotero-write only tags Zotero items for review
  paper <id>                              Inspect full metadata, card, critique, ancestors & descendants
  ancestors <id> [--depth 2]              Traverse upstream cited works
  descendants <id> [--depth 2]            Traverse downstream citing works
  bridges                                 List cross-disciplinary conceptual bridges & high-in-degree gaps
  mark-read <id> <read_depth>             (Overwritten by the next Zotero sync: read depth follows Zotero) Set read_depth (abstract_only|fulltext_unread|agent_extracted|human_skimmed|human_read_deep)
  budget estimate --papers id1,id2 | --tier tier1 | --task abstract_screen --units 50
                                          Pre-flight token & USD estimate using adaptive EWMA priors
  budget log --task <type> --model <m> --units <n> --in <tok> --out <tok> [--measurement exact_api|session_log|estimated_local]
                                          Record run to data/ledger.jsonl & update cost priors
  budget status                           Show cumulative token spend & current EWMA priors
  lenses                                  List configured disciplinary research lenses
  export                                  Regenerate library.bib, fetch_queue.md, reading_list.md & viewer graph.json, and
                                          write unsealed agent artifacts once to library/extractions/ (needs TURSO_DATABASE_URL)
  db migrate                              Apply db/schema.sql to the Turso database (safe to repeat)
  db migrate-works [--verify]             Run numbered SQL migrations & backfill unified works tables non-destructively
  db pull [--force]                       Database to files: rewrite data/*.jsonl and the JSON documents from the database,
                                          and write the unapplied screening decisions to data/screening_decisions.jsonl
  db push [--dry-run] [--on-conflict fail|local|remote]
                                          Files to database: insert, update and delete only the rows that changed
  db status [--check]                     Row counts per table and whether files and database are in sync
  db backup <outDir>                      Lossless dump of every table and schema from Turso into <outDir>
  db mark-applied [--dry-run]             Mark the pulled screening decisions as applied (after candidates apply + db push)
  db verify-candidate-links               Verify data/candidate_links.json matches Turso candidate_links and paper_keywords
  db job start <id> [--run-url URL] [--create [--type T] [--payload JSON]] | progress <id> "text" | finish <id> [--result-file F] | fail <id> [--error "text"] | show <id>
                                          Report a worker run on its row of the jobs table (the viewer shows it)
  reading-list list [--project <tag>] [--depth <depth>]
                                          List the reading list in Turso (optionally filtered by project tag or depth)
  reading-list add <id...> [--project t1,t2] [--note "..."] [--status to_read|reading|done] [--depth <depth>]
                                          Add paper(s) to the Turso reading list (merges project tags if already present)
  reading-list depth <depth|none> <id...> Set how deeply to read entries: full_read, structured_skim or abstract
  reading-list tag <id...> [--project t1,t2] [--remove t1,t2]
                                          Add or remove project tags on reading list entries
  reading-list import <file.json> [--project tag] [--update-notes] [--update-depth] [--reorder] [--sync-project tag] [--dry-run]
                                          Batch-add/tag/prioritise reading list entries from a JSON manifest
  reading-list pending [--out file.json]  Reading list manifests under research/ that are new or changed since last applied
  reading-list mark-synced <file.json...> Record manifests as applied (research/.reading-list-sync.json)
  config show                             Print the effective resolved lit.config.yaml + env configuration as JSON
  config init [--preset generic|cs-hci-ai] [--force]
                                          Write a starter lit.config.yaml into the corpus repository root
  config push [--dry-run]                 Sync non-sensitive viewer settings from lit.config.yaml to Turso (documents.lit_config)
  projects push [--dry-run]               Sync projects/*.json seed files to Turso (documents.project_seed:<id>)
  works list [--status S] [--discipline D] [--search Q] [--limit N] [--json]
                                          List works directly from the unified Turso works table
  works get <work_id|citekey>             Inspect a unified work, its identifiers, and screening events from Turso
  works rename-citekey <work_id> <new_citekey>
                                          Update a work's mutable citekey in Turso without touching foreign keys
`);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const filteredArgs: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === "--repo" && rawArgs[i + 1]) {
      i++;
      continue;
    }
    filteredArgs.push(rawArgs[i]);
  }
  const [cmd, ...rest] = filteredArgs;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  const { positional, flags } = parseFlags(rest, cmd === "focus" ? FOCUS_BOOLEAN_FLAGS : cmd === "cards" ? CARDS_BOOLEAN_FLAGS : cmd === "write" ? WRITE_BOOLEAN_FLAGS : BOOLEAN_FLAGS);
  // "s2" is the old name for Semantic Scholar; keep accepting it.
  if (typeof flags.source === "string") {
    flags.source = flags.source.replace(/\b(s2|semanticscholar|semantic_scholar)\b/gi, "semantic-scholar");
  }

  // --db: run the command against the database instead of the corpus files (dbSession.ts). The
  // commands listed here are safe to run again after a push that stopped partway; `candidates apply`,
  // `candidates link`, `graph sync`, `zotero sync` and `prisma backfill` handle --db themselves.
  const sessionKey = ["prisma", "candidates", "zotero"].includes(cmd) ? `${cmd} ${positional[0] ?? ""}`.trim() : cmd;
  if (flags.db && DATABASE_SESSION_COMMANDS.has(sessionKey)) {
    // The command's report is held back until the push has landed, so a failed push never leaves a
    // success report on stdout.
    const report: string[] = [];
    await withDatabaseCorpus(async () => {
      const log = console.log;
      console.log = (...args: unknown[]) => report.push(format(...args));
      try {
        await dispatch(cmd, positional, flags);
      } finally {
        console.log = log;
      }
    });
    for (const line of report) console.log(line);
    return;
  }
  if (flags.db && !["candidates apply", "candidates link", "zotero sync", "prisma backfill"].includes(sessionKey) && !(cmd === "graph" && positional[0] === "sync")) {
    throw new Error(`\`lit ${sessionKey}\` does not run against the database yet: leave out --db (or run \`lit db pull\`, the command, then \`lit db push\`).`);
  }
  return dispatch(cmd, positional, flags);
}

/**
 * Commands that run unchanged inside a database session when given --db: each is safe to run again on
 * top of a push that stopped partway. search-job derives its run id from the job id, and a push writes a
 * run's row after its hits and screening records, so a recorded run is a complete one. Commands that
 * append or reset on every run (prisma sweep, run-protocol, run-entries) are left to the file workflow for now.
 */
const DATABASE_SESSION_COMMANDS = new Set(["search-job"]);

async function dispatch(cmd: string, positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  switch (cmd) {
    case "migrate": {
      const res = runMigration();
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "reindex": {
      const res = rebuildSqliteIndex();
      console.log("Rebuilt SQLite/FTS5 index:", res);
      return;
    }

    case "stats": {
      const papers = loadPapers();
      const edges = loadEdges();
      const cards = loadAllCards();
      const lineages = loadLineages();
      const countBy = (fn: (p: (typeof papers)[number]) => string) => {
        const out: Record<string, number> = {};
        for (const p of papers) {
          const k = fn(p);
          out[k] = (out[k] || 0) + 1;
        }
        return out;
      };
      console.log(
        JSON.stringify(
          {
            papers: papers.length,
            with_markdown: papers.filter((p) => p.markdown_path).length,
            with_published_doi: papers.filter((p) => p.doi && !p.doi.startsWith("10.48550/")).length,
            with_oa_pdf: papers.filter((p) => p.oa_pdf_url).length,
            edges: edges.length,
            cards: cards.size,
            lineages: lineages.length,
            by_discipline: countBy((p) => p.discipline),
            by_read_depth: countBy((p) => p.read_depth),
            by_tier: countBy((p) => p.reading_tier),
            by_work_type: countBy((p) => p.work_type),
          },
          null,
          2
        )
      );
      return;
    }

    case "disciplines": {
      // Report (and with --apply, save) the works whose discipline the venue rule changes.
      const raw = readJsonl<Paper>(PATHS.papersJsonl);
      const changes = reclassifyDisciplines(raw);
      const byMove: Record<string, number> = {};
      for (const c of changes) byMove[`${c.from} -> ${c.to}`] = (byMove[`${c.from} -> ${c.to}`] ?? 0) + 1;
      console.log(JSON.stringify({ papers: raw.length, changed: changes.length, by_move: byMove }, null, 2));
      for (const c of changes) console.log(`${c.id}\t${c.from} -> ${c.to}\t${c.venue ?? ""}`);
      if (flags.apply) {
        savePapers(raw);
        console.log(`Saved ${changes.length} discipline change(s) to ${PATHS.papersJsonl}.`);
      } else if (changes.length) {
        console.log("Dry run: pass --apply to save (any command that saves the corpus applies them too).");
      }
      return;
    }

    case "notes": {
      if (positional[0] === "render") {
        const { runNotesRender } = await import("./notesRender.ts");
        const res = runNotesRender({ dryRun: Boolean(flags["dry-run"]), force: Boolean(flags.force) });
        console.log(JSON.stringify(res, null, 2));
        if (res.refused.length) {
          // A distinct exit code (3), so that the sync workflow can tolerate this outcome alone.
          console.error(
            `${res.refused.length} file(s) in notes/papers/ were not overwritten because they are not what the last render wrote. ` +
              "Move what you wrote into Zotero (a child note or a comment), then run `lit notes render --force`."
          );
          process.exitCode = NOTES_RENDER_REFUSED_EXIT;
        }
        return;
      }
      if (positional[0] === "check") {
        const { runNotesCheck } = await import("./notesRender.ts");
        const res = runNotesCheck({ fresh: Boolean(flags.fresh) });
        console.log(JSON.stringify(res, null, 2));
        const bad = res.edited.length + res.foreign.length + res.stale.length + res.missing.length;
        if (bad) {
          throw new Error(
            "notes/papers/ is generated from Zotero by `lit notes render` and must not be edited by hand. " +
              "Edit the highlights or notes in Zotero instead (the next sync regenerates the file), or restore the file from git."
          );
        }
        return;
      }
      // Works' `notes` held the stacked notes of the earlier reading list spreadsheets (list labels,
      // citation checks, manuscript edits), shown in the viewer as if they were synthesis. the owner asked
      // for them to be deleted; git history of data/papers.jsonl keeps the old text.
      if (positional[0] !== "clear") throw new Error("Usage: lit notes <clear [--apply] | render [--dry-run] [--force] | check [--fresh]>");
      const raw = readJsonl<Paper>(PATHS.papersJsonl);
      const withNotes = raw.filter((p) => p.notes !== undefined && p.notes !== null);
      console.log(JSON.stringify({ papers: raw.length, with_notes: withNotes.length }, null, 2));
      if (flags.apply) {
        for (const p of withNotes) delete p.notes;
        savePapers(raw);
        console.log(`Removed notes from ${withNotes.length} work(s) in ${PATHS.papersJsonl}.`);
      } else if (withNotes.length) {
        console.log("Dry run: pass --apply to remove them.");
      }
      return;
    }

    case "search": {
      const q = positional.join(" ");
      if (!q) throw new Error("Provide a search query: lit search <query>");
      const limit = Number(flags.limit || 20);
      const rows = searchLocalFts(q, limit);
      console.log(JSON.stringify(rows, null, 2));
      return;
    }

    case "search-api": {
      const q = positional.join(" ");
      if (!q) throw new Error("Provide a query: lit search-api <query>");
      const source = (flags.source as "all" | "crossref" | "eric" | "arxiv" | "openalex" | "semantic-scholar") || "all";
      const limit = Number(flags.limit || 6);
      const results = await searchAcrossApis(q, source, limit);
      console.log(JSON.stringify(results, null, 2));
      return;
    }

    case "search-run": {
      const q = positional.join(" ");
      if (!q) throw new Error("Provide a query: lit search-run <query> --source eric|crossref|arxiv|all");
      const source = (flags.source as "all" | "crossref" | "eric" | "arxiv" | "openalex" | "semantic-scholar") || "all";
      const channel = (flags.channel as import("@lit-workbench/core/schema").SearchChannel) || "database_search";
      const res = await runLoggedSearch({
        query: q,
        source,
        lensId: typeof flags.lens === "string" ? flags.lens : undefined,
        channel,
        limit: Number(flags.limit || 10),
        ingest: Boolean(flags.ingest),
        notes: typeof flags.notes === "string" ? flags.notes : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "search-job": {
      // Loaded on demand so the other commands do not pay for it.
      const { runSearchJobCommand } = await import("./searchJob.ts");
      await runSearchJobCommand(positional, flags);
      return;
    }

    case "expand": {
      const paperId = positional[0];
      if (!paperId) throw new Error("Provide a seed paper ID: lit expand <paper_id> [--direction forward|backward|both]");
      const direction = (flags.direction as "forward" | "backward" | "both") || "forward";
      const res = await runLoggedExpand({
        paperId,
        direction,
        lensId: typeof flags.lens === "string" ? flags.lens : undefined,
        limit: Number(flags.limit || 15),
        ingest: Boolean(flags.ingest),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "prisma": {
      const sub = positional[0] || "summary";
      if (sub === "backfill") {
        if (flags.db) {
          if (typeof flags.db === "string") throw new Error("`--db` takes no value.");
          console.log(JSON.stringify(await backfillPrismaProvenanceDb(openDb()), null, 2));
          return;
        }
        console.log(JSON.stringify(backfillPrismaProvenance(), null, 2));
        return;
      }
      if (sub === "sweep") {
        const srcList =
          typeof flags.source === "string"
            ? (flags.source.split(",").map((s) => s.trim()).filter(Boolean) as Array<"crossref" | "eric" | "arxiv" | "openalex" | "semantic-scholar">)
            : undefined;
        const res = await runPrismaSweep({
          lensId: typeof flags.lens === "string" ? flags.lens : undefined,
          limitPerQuery: flags.limit ? Number(flags.limit) : 15,
          sourceOverride: srcList,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "run-protocol") {
        const res = await runPrismaProtocol({
          protocolPath: typeof flags.file === "string" ? flags.file : undefined,
          cleanReset: !Boolean(flags["no-reset"]),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "run-entries") {
        const ids = positional.slice(1);
        if (!ids.length) throw new Error("Usage: lit prisma run-entries <S78> [S79 ...] [--file protocol.json]");
        const { runProtocolEntries } = await import("./prisma.ts");
        console.log(JSON.stringify(await runProtocolEntries(ids, { protocolPath: typeof flags.file === "string" ? flags.file : undefined }), null, 2));
        return;
      }
      if (sub === "trace-citations") {
        const hops = flags.hops ? Number(flags.hops) : 2;
        console.log(JSON.stringify(runCitationChainTrace(hops), null, 2));
        return;
      }
      if (sub === "report") {
        console.log(JSON.stringify(exportPrismaReport(), null, 2));
        return;
      }
      console.log(JSON.stringify(computePrismaSummary(), null, 2));
      return;
    }

    case "enrich": {
      const res = await runEnrich({
        limit: flags.limit ? Number(flags.limit) : undefined,
        withCitations: Boolean(flags.citations),
        onlyUnenriched: Boolean(flags["only-unenriched"]),
        filterTier: typeof flags.tier === "string" ? flags.tier : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "abstracts": {
      // Loaded on demand so the other commands do not pay for it.
      const abstracts = await import("./abstracts.ts");
      const sub = positional[0] || "status";
      if (sub === "backfill") {
        const res = await abstracts.runAbstractBackfill({
          limit: flags.limit ? Number(flags.limit) : undefined,
          sources: typeof flags.sources === "string" ? (flags.sources.split(",").map((x) => x.trim()) as import("@lit-workbench/core/schema").AbstractSource[]) : undefined,
          noTitle: Boolean(flags["no-title"]),
          titleSources: typeof flags["title-sources"] === "string" ? (flags["title-sources"].split(",").map((x) => x.trim()) as import("@lit-workbench/core/schema").AbstractSource[]) : undefined,
          dryRun: Boolean(flags["dry-run"]),
          refresh: Boolean(flags.refresh),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "untruncate") {
        const res = await abstracts.runAbstractBackfill({
          truncated: true,
          limit: flags.limit ? Number(flags.limit) : undefined,
          sources: typeof flags.sources === "string" ? (flags.sources.split(",").map((x) => x.trim()) as import("@lit-workbench/core/schema").AbstractSource[]) : undefined,
          noTitle: Boolean(flags["no-title"]),
          titleSources: typeof flags["title-sources"] === "string" ? (flags["title-sources"].split(",").map((x) => x.trim()) as import("@lit-workbench/core/schema").AbstractSource[]) : undefined,
          dryRun: Boolean(flags["dry-run"]),
          refresh: Boolean(flags.refresh),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "rescreen") {
        console.log(JSON.stringify(abstracts.runAbstractRescreen({ dryRun: Boolean(flags["dry-run"]) }), null, 2));
        return;
      }
      if (sub === "status") {
        console.log(JSON.stringify(abstracts.abstractStatus(), null, 2));
        return;
      }
      throw new Error("Usage: lit abstracts <backfill|untruncate|rescreen|status>");
    }

    case "fetch-abstracts": {
      console.log(JSON.stringify(await runFetchAbstracts(), null, 2));
      return;
    }

    case "openalex-enrich": {
      console.log(JSON.stringify(await runOpenAlexEnrich(), null, 2));
      return;
    }

    case "semantic-scholar-enrich":
    case "s2-enrich": {
      console.log(JSON.stringify(await runSemanticScholarEnrich(), null, 2));
      return;
    }

    case "acquire-oa": {
      const res = await runAcquireOa({
        limit: flags.limit ? Number(flags.limit) : undefined,
        tier: typeof flags.tier === "string" ? flags.tier : undefined,
        includeZotero: Boolean(flags["include-zotero"]),
        dryRun: Boolean(flags["dry-run"]),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "zotero": {
      const sub = positional[0];
      if (sub === "check") {
        console.log(JSON.stringify(await runZoteroCheck(), null, 2));
        return;
      }
      if (sub === "push-highlights") {
        const budget = Number(flags["time-budget-min"]);
        const res = await runPushHighlights({
          dryRun: Boolean(flags["dry-run"]),
          paper: typeof flags.paper === "string" ? flags.paper : undefined,
          timeBudgetMin: Number.isFinite(budget) && budget > 0 ? budget : undefined,
        });
        if (typeof flags["result-file"] === "string") {
          fs.mkdirSync(path.dirname(path.resolve(flags["result-file"])), { recursive: true });
          fs.writeFileSync(flags["result-file"], JSON.stringify(res, null, 2), "utf8");
        }
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "strays") {
        if (flags.undo !== undefined) {
          if (typeof flags.undo !== "string") throw new Error("Usage: lit zotero strays --undo <attachmentKey>");
          console.log(JSON.stringify(await undoStrayRun(flags.undo), null, 2));
          return;
        }
        const res = await runStrays({
          dryRun: Boolean(flags["dry-run"]),
          fileSure: Boolean(flags["file-sure"]),
          only: typeof flags.only === "string" ? flags.only : undefined,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "push-notes") {
        const res = await runPushNotes({
          dryRun: Boolean(flags["dry-run"]),
          force: Boolean(flags.force),
          item: typeof flags.item === "string" ? flags.item : undefined,
        });
        if (typeof flags["result-file"] === "string") {
          fs.mkdirSync(path.dirname(path.resolve(flags["result-file"])), { recursive: true });
          fs.writeFileSync(flags["result-file"], JSON.stringify(res, null, 2), "utf8");
        }
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "sync") {
        // --db: read and write the database instead of the corpus files (see dbSession.ts). Safe to
        // run again after a push that stopped partway: records and papers are keyed by Zotero item.
        const sync = () => runZoteroSync({
          collection: typeof flags.collection === "string" ? flags.collection : undefined,
          importMissing: Boolean(flags["import-missing"]),
          screenMissing: !flags["no-screening"],
          // --screen-all implies --full: sending the historical library needs the whole library read.
          full: Boolean(flags.full || flags["screen-all"] || flags["screen-since"]),
          screenAll: Boolean(flags["screen-all"]),
          screenSince: screenSinceFlag(flags["screen-since"]),
          annotationsBackfill: Boolean(flags["annotations-backfill"]),
          skipReading: Boolean(flags["skip-reading"]),
        });
        if (typeof flags.db === "string") throw new Error("`--db` takes no value.");
        const res = flags.db ? await withDatabaseCorpus(sync) : await sync();
        // For the Zotero import worker: `lit zotero ingest --result-file` keeps what is written here.
        if (typeof flags["result-file"] === "string") {
          fs.mkdirSync(path.dirname(path.resolve(flags["result-file"])), { recursive: true });
          fs.writeFileSync(flags["result-file"], JSON.stringify({ zotero_screening: res.zoteroScreening ?? null }, null, 2), "utf8");
        }
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "reading-state") {
        // Re-derive read depth from the local copy of the Zotero annotations and notes (no API calls).
        const { recomputeReadingStates } = await import("./zoteroReading.ts");
        const { readZoteroAnnotationState } = await import("./zoteroSyncState.ts");
        // Without the backfill the local copy is empty, and deriving from it would reset every mark.
        if (!readZoteroAnnotationState() && !flags.force) {
          console.log(JSON.stringify({ skipped: "No annotation watermark: run `lit zotero sync --annotations-backfill` first (or pass --force)." }, null, 2));
          return;
        }
        const papers = loadPapers();
        const dryRun = Boolean(flags["dry-run"]);
        const res = recomputeReadingStates(papers, { dryRun });
        if (!dryRun) {
          savePapers(papers);
          rebuildSqliteIndex();
        }
        console.log(JSON.stringify({ dry_run: dryRun, ...res }, null, 2));
        return;
      }
      if (sub === "pull-pdfs") {
        const res = await runZoteroPullPdfs({
          tier: typeof flags.tier === "string" ? flags.tier : undefined,
          paperId: typeof flags.paper === "string" ? flags.paper : undefined,
          limit: flags.limit ? Number(flags.limit) : undefined,
          dryRun: Boolean(flags["dry-run"]),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "fix") {
        const res = await runZoteroFix({
          dryRun: Boolean(flags["dry-run"]),
          only: typeof flags.only === "string" ? flags.only : undefined,
          limit: flags.limit ? Number(flags.limit) : undefined,
          minScore: flags["min-score"] ? Number(flags["min-score"]) : undefined,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "restore") {
        if (!positional[1]) throw new Error("Usage: lit zotero restore <backup.json> [--only <itemKey>]");
        console.log(JSON.stringify(await runZoteroRestore(positional[1], typeof flags.only === "string" ? flags.only : undefined), null, 2));
        return;
      }
      if (sub === "ingest") {
        const { runZoteroIngest } = await import("./zoteroIngest.ts");
        const res = await runZoteroIngest({
          jobId: typeof flags.job === "string" ? flags.job : undefined,
          only: typeof flags.paper === "string" ? flags.paper : undefined,
          limit: flags.limit && flags.limit !== true ? Number(flags.limit) : undefined,
          batchSize: flags["batch-size"] && flags["batch-size"] !== true ? Number(flags["batch-size"]) : undefined,
          push: Boolean(flags.push),
          gitCommit: Boolean(flags["git-commit"]),
          resultFile: typeof flags["result-file"] === "string" ? flags["result-file"] : undefined,
          dryRun: Boolean(flags["dry-run"]),
          fullMatch: Boolean(flags["full-match"]),
          papersFirst: !flags["screening-first"],
          maxPdfPages: flags["max-pdf-pages"] && flags["max-pdf-pages"] !== true ? Number(flags["max-pdf-pages"]) : undefined,
          maxPdfMb: flags["max-pdf-mb"] && flags["max-pdf-mb"] !== true ? Number(flags["max-pdf-mb"]) : undefined,
          noBatchPush: Boolean(flags["no-batch-push"]),
          convertTimeoutMin:
            flags["convert-timeout-min"] && flags["convert-timeout-min"] !== true ? Number(flags["convert-timeout-min"]) : undefined,
          timeBudgetMin: flags["time-budget-min"] && flags["time-budget-min"] !== true ? Number(flags["time-budget-min"]) : undefined,
          local: Boolean(flags.local),
          zoteroDataDir: typeof flags.local === "string" ? path.resolve(flags.local) : loadEnv().zoteroDataDir,
          workers: flags.workers && flags.workers !== true ? Number(flags.workers) : undefined,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === "link-markdown") {
        console.log(JSON.stringify(registerConvertedMarkdowns(), null, 2));
        return;
      }
      throw new Error("Usage: lit zotero <check|strays|sync|fix|restore|pull-pdfs|ingest|link-markdown>");
    }

    case "audit-dois": {
      const src = typeof flags.source === "string" ? flags.source : "both";
      if (!["corpus", "zotero", "both"].includes(src)) throw new Error("--source must be corpus|zotero|both");
      const res = await runMetadataAudit({
        source: src as "corpus" | "zotero" | "both",
        author: typeof flags.author === "string" ? flags.author : undefined,
        title: typeof flags.title === "string" ? flags.title : undefined,
        only: typeof flags.only === "string" ? flags.only : undefined,
        limit: flags.limit ? Number(flags.limit) : undefined,
        deep: Boolean(flags.deep),
        apply: Boolean(flags.apply),
        zoteroWrite: Boolean(flags["zotero-write"]),
      });
      const { findings, ...summary } = res;
      const verbose = Boolean(flags.json) || findings.length <= 25;
      console.log(JSON.stringify(verbose ? res : { ...summary, sample: findings.filter((f) => f.action === "fix").slice(0, 10) }, null, 2));
      return;
    }

    case "import-list": {
      if (!positional[0]) throw new Error('Usage: lit import-list <citations.csv> [--label "<name>"] [--dry-run]');
      const res = await runImportList({
        file: positional[0],
        label: typeof flags.label === "string" ? flags.label : undefined,
        dryRun: Boolean(flags["dry-run"]),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "set-doi": {
      if (!positional[0] || !positional[1]) throw new Error("Usage: lit set-doi <paper_id> <doi>");
      console.log(JSON.stringify(await runSetDoi(positional[0], positional[1]), null, 2));
      return;
    }

    case "lookup": {
      const title = typeof flags.title === "string" ? flags.title : positional.join(" ");
      if (!title) throw new Error('Usage: lit lookup --title "<title>" [--author <surname>] [--year YYYY]');
      const res = await runLookup({
        title,
        author: typeof flags.author === "string" ? flags.author : undefined,
        year: flags.year ? Number(flags.year) : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "paper": {
      const id = positional[0];
      if (!id) throw new Error("Provide a paper ID: lit paper <id>");
      const paper = loadPapers().find((p) => p.id === id);
      if (!paper) throw new Error(`Paper not found: ${id}`);
      const card = loadAllCards().get(id) ?? null;
      const ancestors = bfsGraph(id, "ancestors", 1);
      const descendants = bfsGraph(id, "descendants", 1);
      console.log(JSON.stringify({ paper, card, ancestors, descendants }, null, 2));
      return;
    }

    case "ancestors":
    case "descendants": {
      const id = positional[0];
      if (!id) throw new Error(`Provide a paper ID: lit ${cmd} <id>`);
      const depth = Number(flags.depth || 2);
      console.log(JSON.stringify(bfsGraph(id, cmd, depth), null, 2));
      return;
    }

    case "bridges": {
      const papers = new Map(loadPapers().map((p) => [p.id, p]));
      const edges = loadEdges();
      const nonCitation = edges.filter((e) => e.edge_type !== "cites");
      const missingHighCentrality = [...papers.values()]
        .filter((p) => !p.markdown_path && (p.local_in_degree ?? 0) >= 2)
        .sort((a, b) => (b.local_in_degree ?? 0) - (a.local_in_degree ?? 0))
        .slice(0, 20)
        .map((p) => ({
          id: p.id,
          title: p.title,
          year: p.year,
          discipline: p.discipline,
          local_in_degree: p.local_in_degree,
          doi: p.doi,
        }));
      console.log(JSON.stringify({ conceptual_bridges: nonCitation, missing_high_centrality: missingHighCentrality }, null, 2));
      return;
    }

    case "mark-read": {
      const [id, depth] = positional;
      const valid: ReadDepth[] = ["abstract_only", "fulltext_unread", "agent_extracted", "human_skimmed", "human_read_deep"];
      if (!id || !valid.includes(depth as ReadDepth)) {
        throw new Error(`Usage: lit mark-read <id> <${valid.join("|")}>`);
      }
      const papers = loadPapers();
      const target = papers.find((p) => p.id === id);
      if (!target) throw new Error(`Paper not found: ${id}`);
      target.read_depth = depth as ReadDepth;
      target.updated_at = new Date().toISOString();
      savePapers(papers);
      rebuildSqliteIndex();
      console.log(`Updated ${id} -> read_depth=${depth}`);
      return;
    }

    case "budget": {
      const sub = positional[0];
      if (sub === "status") {
        console.log(JSON.stringify({ summary: summarizeLedger(), priors: loadCostPriors() }, null, 2));
        return;
      }
      if (sub === "estimate") {
        if (typeof flags.papers === "string") {
          const ids = flags.papers.split(",").map((s) => s.trim()).filter(Boolean);
          console.log(JSON.stringify(forecastFullTextPapers(ids), null, 2));
          return;
        }
        if (typeof flags.tier === "string") {
          const allPapers = loadPapers();
          const relMap = loadPaperRelevanceMap(allPapers);
          const ids = allPapers
            .filter((p) => tierFromScore(relMap.get(p.id)?.relevance.score ?? 0) === flags.tier && p.markdown_path)
            .map((p) => p.id);
          console.log(JSON.stringify(forecastFullTextPapers(ids), null, 2));
          return;
        }
        const task = (flags.task as TaskType) || "abstract_screen";
        const units = Number(flags.units || 30);
        console.log(JSON.stringify(forecastTask(task, units), null, 2));
        return;
      }
      if (sub === "log") {
        const entry = logLedgerEntry({
          task_type: (flags.task as TaskType) || "abstract_screen",
          model: String(flags.model || "sonnet"),
          unit_count: Number(flags.units || 1),
          source_tokens: flags["source-tokens"] ? Number(flags["source-tokens"]) : undefined,
          input_tokens: Number(flags.in || 0),
          output_tokens: Number(flags.out || 0),
          cached_tokens: flags.cached ? Number(flags.cached) : 0,
          measurement: (flags.measurement as BudgetMeasurement) || "estimated_local",
          lens: typeof flags.lens === "string" ? flags.lens : undefined,
          note: typeof flags.note === "string" ? flags.note : undefined,
        });
        console.log(JSON.stringify(entry, null, 2));
        return;
      }
      throw new Error("Usage: lit budget <status|estimate|log>");
    }

    case "lenses": {
      console.log(JSON.stringify(loadLenses(), null, 2));
      return;
    }

    case "candidates": {
      const sub = positional[0] || "list";
      if (sub === "link") {
        if (flags.db) {
          if (typeof flags.db === "string") throw new Error("`--db` takes no value.");
          console.log(JSON.stringify(await linkCandidatesDb(openDb(), { dryRun: Boolean(flags["dry-run"]) }), null, 2));
          return;
        }
        console.log(JSON.stringify(await linkCandidates(), null, 2));
        return;
      }
      if (sub === "apply" && flags.db) {
        // The whole loop against the database: read the decisions the viewer saved, apply them, write
        // the result back (works included) and mark the decisions applied. No corpus file changes.
        if (positional[1] || typeof flags.db === "string") {
          throw new Error("`lit candidates apply --db` reads the decisions from the database; it takes no file.");
        }
        const dryRun = Boolean(flags["dry-run"]);
        const out = await applyCandidateDecisionsDb(openDb(), { dryRun });
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      if (sub === "apply") {
        // With no file, apply the decisions the viewer saved to the store.
        const file = positional[1] ? path.resolve(positional[1]) : PATHS.screeningDecisionsJsonl;
        const decisions: CandidateDecision[] = readCandidateDecisions(file);
        const result = applyCandidateDecisions(decisions, { dryRun: Boolean(flags["dry-run"]) });
        // Decisions already applied on an earlier run are expected in the saved log; do not list them.
        const skipped = result.skipped.filter((s) => !s.why.startsWith("already decided"));
        console.log(JSON.stringify({ file, decisions: decisions.length, ...result, skipped }, null, 2));
        return;
      }
      console.table(
        listCandidates({ top: flags.top ? Number(flags.top) : 25, lensId: typeof flags.lens === "string" ? flags.lens : undefined })
      );
      return;
    }

    case "screening": {
      const usage = "Usage: lit screening scores <import <file.jsonl> --run-id ID --model NAME --prompt NAME [--date YYYY-MM-DD] [--dry-run] | status> | lit screening admission";
      if (positional[0] === "admission") {
        const log = loadScreeningLog();
        const open = log.filter((s) => s.decision === "maybe" && hasUsableAbstract(s.abstract));
        const missing = log.filter((s) => isMissingAbstract(s) || (s.decision === "maybe" && !hasUsableAbstract(s.abstract))).length;
        console.log(JSON.stringify(summariseAdmission(open, loadAdmissionConfig(), { excluded: log.filter((s) => s.decision === "exclude").length, needs_abstract: missing }), null, 2));
        return;
      }
      if (positional[0] !== "scores") throw new Error(usage);
      if (positional[1] === "status") {
        console.log(JSON.stringify(agentScreenStatus(), null, 2));
        return;
      }
      if (positional[1] === "import" && positional[2]) {
        for (const f of ["run-id", "model", "prompt"]) if (typeof flags[f] !== "string" || !flags[f]) throw new Error(`--${f} is required. ${usage}`);
        const date = typeof flags.date === "string" ? flags.date : new Date().toISOString().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("--date must be YYYY-MM-DD");
        const result = importAgentScreens(
          path.resolve(positional[2]),
          { run_id: String(flags["run-id"]), model: String(flags.model), prompt: String(flags.prompt), date },
          { dryRun: Boolean(flags["dry-run"]) }
        );
        console.log(JSON.stringify({ ...result, unknown_ids: result.unknown_ids.slice(0, 20), unknown: result.unknown_ids.length, invalid: result.invalid.slice(0, 20), invalid_count: result.invalid.length }, null, 2));
        return;
      }
      throw new Error(usage);
    }

    case "graph": {
      if (positional[0] === "check") {
        const c = checkGraph();
        console.log(JSON.stringify({ ...c, missing_from_graph: c.missing_from_graph.slice(0, 50), missing_from_viewer: c.missing_from_viewer.slice(0, 50) }, null, 2));
        return;
      }
      if (positional[0] === "sync") {
        if (flags.db) {
          if (typeof flags.db === "string") throw new Error("`--db` takes no value.");
          console.log(JSON.stringify(await syncGraphDb(openDb(), { offline: Boolean(flags.offline) }), null, 2));
          return;
        }
        const r = await syncGraph({ offline: Boolean(flags.offline) });
        console.log(JSON.stringify({ ...r, check: { ...r.check, missing_from_graph: r.check.missing_from_graph.length, missing_from_viewer: r.check.missing_from_viewer.length } }, null, 2));
        return;
      }
      throw new Error("Usage: lit graph <sync [--offline] | check>");
    }

    case "authors": {
      if (positional[0] !== "leads") throw new Error("Usage: lit authors leads [--dry-run] [--paper <id>] [--verbose]");
      const r = updateLeadAuthors({ dryRun: Boolean(flags["dry-run"]), paperId: typeof flags.paper === "string" ? flags.paper : undefined });
      console.log(JSON.stringify(flags.verbose ? r : { ...r, papers: r.papers.length }, null, 2));
      return;
    }

    case "refs": {
      const sub = positional[0] || "from-markdown";
      if (sub !== "from-markdown") throw new Error(`Unknown refs subcommand: ${sub}`);
      const res = extractMarkdownCitations({
        types: typeof flags.types === "string" ? (flags.types.split(",").map((t) => t.trim()) as WorkType[]) : undefined,
        all: Boolean(flags.all),
        paperId: typeof flags.paper === "string" ? flags.paper : undefined,
        dryRun: Boolean(flags["dry-run"]),
      });
      const verbose = Boolean(flags.verbose);
      console.log(
        JSON.stringify(
          {
            ...res,
            works: res.works.map((w) => ({
              id: w.id,
              work_type: w.work_type,
              reference_section_found: w.reference_section_found,
              references_parsed: w.references_parsed,
              matched: verbose ? w.matched : w.matched.map((m) => `${m.target_id} (${m.by})`),
              unmatched_with_doi: verbose ? w.unmatched_with_doi : w.unmatched_with_doi.length,
            })),
          },
          null,
          2
        )
      );
      return;
    }

    case "queue": {
      const { buildQueue, formatQueue } = await import("./queue.ts");
      const kind = typeof flags.kind === "string" ? flags.kind : "all";
      if (!["pdf", "llm", "all"].includes(kind)) throw new Error("--kind must be pdf|llm|all");
      const report = await buildQueue({
        kind: kind as "pdf" | "llm" | "all",
        // The text view shows the first 25 per list; --json lists everything unless --limit is given.
        limit: flags.limit && flags.limit !== true ? Number(flags.limit) : flags.json ? 0 : 25,
      });
      console.log(flags.json ? JSON.stringify(report, null, 2) : formatQueue(report));
      return;
    }

    case "db": {
      await runDbCommand(positional, flags);
      return;
    }

    case "reading-list": {
      await runReadingListCommand(positional, flags);
      return;
    }

    case "works": {
      await runWorksCommand(positional, flags);
      return;
    }

    case "sealed": {
      const { runSealedCommand } = await import("./sealed.ts");
      return runSealedCommand(positional, flags);
    }

    case "focus": {
      const { runFocusCommand } = await import("./focus.ts");
      return runFocusCommand(positional, flags);
    }

    case "cards": {
      const { runCardsCommand } = await import("./cards.ts");
      return runCardsCommand(positional, flags);
    }

    case "write": {
      const { runWriteCommand } = await import("./write.ts");
      return runWriteCommand(positional, flags);
    }

    case "export": {
      const bib = exportBibtex();
      const queue = exportFetchQueue();
      const reading = exportReadingList();
      const ui = exportUiGraph();
      // Unsealed agent artifacts, written once (sealed.ts). They live in the database, so only with one.
      let extractions: { written: number; already_exported: number } | string = "skipped: TURSO_DATABASE_URL is not set";
      if (loadEnv().tursoDatabaseUrl) {
        // The rest of the export is local: an unreachable database (or a refused token) skips this part only.
        try {
          const { openDb } = await import("./db.ts");
          const { exportUnsealed } = await import("./sealed.ts");
          const r = await exportUnsealed(openDb());
          extractions = { written: r.written.length, already_exported: r.already };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`Warning: unsealed agent artifacts were not exported (database not reachable): ${msg}\n`);
          extractions = `skipped: database not reachable (${msg})`;
        }
      }
      console.log(JSON.stringify({ bibtex_entries: bib, fetch_queue: queue, reading_list: reading, ui, extractions }, null, 2));
      return;
    }

    case "config": {
      const sub = positional[0] || "show";
      if (sub === "show") {
        const cfg = loadLitConfig(PATHS.repoRoot);
        const env = loadEnv();
        const effective = {
          config_file: findLitConfigPath(PATHS.repoRoot),
          project: {
            name: cfg.project?.name ?? null,
            owner_label: cfg.project?.owner_label ?? null,
            contact_email: env.contactEmail,
            ezproxy_prefix: env.uoeProxyPrefix,
            library_discovery_url: cfg.project?.library_discovery_url ?? null,
            default_project_tags: cfg.project?.default_project_tags ?? null,
          },
          disciplines: cfg.disciplines ?? "default",
          screening: {
            pre_screen: {
              context_terms: cfg.screening?.pre_screen?.context_terms ?? "default",
              mechanism_terms: cfg.screening?.pre_screen?.mechanism_terms ?? "default",
              exclusion_reason: cfg.screening?.pre_screen?.exclusion_reason ?? "no_metacognition_offloading",
            },
            rubric: {
              proximity_range: cfg.screening?.rubric?.proximity_range ?? [0, 10],
              criterion_range: cfg.screening?.rubric?.criterion_range ?? [0, 3],
              criteria: cfg.screening?.rubric?.criteria ?? [
                { id: "human_thinking", required: true },
                { id: "model_behaviour", required: true },
                { id: "lineage_role", required: true },
                { id: "setting_closeness", required: true },
              ],
              floors: cfg.screening?.rubric?.floors ?? [],
            },
          },
          zotero: {
            highlight_palette: effectivePalette(cfg),
          },
          pdf: {
            converter: process.env.LIT_PDF_CONVERTER ? "command" : (cfg.pdf?.converter ?? "builtin-ts"),
            command: process.env.LIT_PDF_CONVERTER ?? cfg.pdf?.command ?? null,
          },
        };
        console.log(JSON.stringify(effective, null, 2));
        return;
      }
      if (sub === "init") {
        const presetRaw = typeof flags.preset === "string" ? flags.preset : "generic";
        if (presetRaw !== "generic" && presetRaw !== "cs-hci-ai") {
          throw new Error(`Unknown --preset ${JSON.stringify(presetRaw)}. Expected "generic" or "cs-hci-ai".`);
        }
        const target = path.join(PATHS.repoRoot, "lit.config.yaml");
        const existed = fs.existsSync(target);
        if (existed && !flags.force) {
          throw new Error(`${target} already exists. Pass --force to overwrite.`);
        }
        fs.writeFileSync(target, generateStarterConfig(presetRaw), "utf8");
        resetLitConfigCache();
        console.log(JSON.stringify({ file: target, preset: presetRaw, overwritten: existed }, null, 2));
        return;
      }
      if (sub === "push") {
        const res = await runConfigPush({ dryRun: Boolean(flags["dry-run"]) });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error("Usage: lit config <show | init [--preset generic|cs-hci-ai] [--force] | push [--dry-run]>");
    }

    case "projects": {
      const sub = positional[0];
      if (sub === "push") {
        await runProjectsPush({ dryRun: Boolean(flags["dry-run"]) });
        return;
      }
      throw new Error("Usage: lit projects push [--dry-run]");
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run 'lit help' for usage.`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
