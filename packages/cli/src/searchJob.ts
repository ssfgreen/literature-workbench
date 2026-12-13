// `lit search-job <job_id>`: the worker side of "submit a query, the system searches and screens it".
//
// The site's POST /api/search inserts a row in the `jobs` table (type `search`, the request as its
// payload) and starts the corpus repository's search.yml with the job id. That workflow marks the job as
// running, pulls the database into the files, and runs this command, which works on the files:
//
//   1. asks each requested source for the query (free-text relevance search, up to `limit` records
//      per source, optionally from a given year), one source after another, and notes any source that
//      did not answer;
//   2. records the search as a PRISMA-S run (`data/search_runs.jsonl`, hits in
//      `data/search_run_hits.json`), exactly as `lit search-run` does: duplicates between the sources
//      are merged, records already in the catalogue or already screened are matched, and every new
//      record gets a screening record;
//   3. looks up the abstracts the search results lacked in the other sources (the scoped form of
//      `lit abstracts backfill`), and applies the abstract policy: a record is only pre-screened with
//      a usable abstract in hand, and the rest are `needs_abstract` (the viewer's Missing Abstract
//      fetch list);
//   4. writes the result JSON the job finishes with.
//
// The workflow then runs `candidates link`, `export`, `db push` and the snapshot commits.
//
// The screening here is the keyword pre-screen (`preScreenCandidate`), not a language model. The
// place for a language model step is marked below and is disabled.
//
// Idempotent: the run id is derived from the job id, so a rerun of the same job finds its run already
// recorded, does not search again, and only retries the abstract lookups and recomputes the result.
import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "./config.ts";
import { SEARCH_SOURCES, searchSource } from "./apis/clients.ts";
import type { ApiWork, SearchSource, SourceSearchResult } from "./apis/clients.ts";
import { sleep } from "./apis/http.ts";
import { hasUsableAbstract } from "@lit-workbench/core/abstractPolicy";
import { getJob, jobsDb, setJobProgress } from "./dbJobs.ts";
import { runLoggedSearch } from "./prisma.ts";
import { loadLenses, loadScreeningLog, loadSearchRunHits, loadSearchRuns, saveSearchRuns } from "./store.ts";
import type { ScreeningDecision, SearchChannel, SearchRun } from "@lit-workbench/core/schema";

export const SEARCH_JOB_TYPE = "search";

/**
 * Defaults and bounds of a submitted search. The defaults are what the PRISMA-S protocol uses for its
 * free-text searches (`research/prisma_protocol.json`: OpenAlex, Semantic Scholar and Crossref, 25
 * records per source). Keep in step with `api/search.js` in literature-review, which validates the
 * request before it is queued.
 */
export const SEARCH_JOB_DEFAULTS = {
  sources: ["openalex", "semantic-scholar", "crossref"] as SearchSource[],
  limit: 25,
  maxLimit: 100,
  minYear: 1900,
  maxQueryChars: 500,
  maxNoteChars: 500,
};

export interface SearchRequest {
  query: string;
  sources: SearchSource[];
  lens_id?: string;
  /** At most this many records from each source. */
  limit: number;
  from_year?: number;
  /** PRISMA-S channel: an ordinary database search, or a counter-hypothesis (steelman) search. */
  channel?: SearchChannel;
  note?: string;
}

export interface SearchJobResult {
  job_id: string;
  run_id: string;
  query: string;
  /** The sources that answered. */
  sources: string[];
  lens_id?: string;
  limit_per_source: number;
  from_year?: number;
  searched_on: string;
  per_source: Array<{ source: string; returned: number }>;
  /** Sources that were asked and did not answer (their records are missing from this run). */
  source_errors: Array<{ source: string; error: string }>;
  /** Records the sources returned, before duplicates between the sources were merged. */
  records_identified: number;
  duplicates_between_sources: number;
  /** Distinct records in the run. */
  records_returned: number;
  already_in_catalogue: number;
  /** Records an earlier search had already put in the screening log, by where they stand now. */
  already_screened: { total: number; candidate: number; excluded: number; needs_abstract: number; included: number };
  new_records: number;
  new_candidates: number;
  excluded: number;
  missing_abstract: number;
  /** New records whose abstract was not in the search results and was found in another source. */
  abstracts_backfilled: number;
  /** The new records on the Missing Abstract fetch list (at most 50 are listed). */
  missing_abstract_records: Array<{ id: string; title: string; year?: number | null; doi?: string }>;
  screening_method: "keyword_prescreen";
  llm_screening: "disabled";
  backfill_error?: string;
  /** The run was already recorded by an earlier attempt of this job: no source was asked again. */
  rerun: boolean;
}

// ---------------------------------------------------------------------------------------------
// LLM HOOK POINT (disabled). A language model screening step goes here once an API key is
// available: after the keyword pre-screen and the abstract lookups, before the result is written.
// It would read the new records that have a usable abstract (never the `needs_abstract` ones: the
// abstract policy stands) and refine `maybe` / `exclude`. Nothing calls a language model today. To
// enable it, implement the body, set LLM_SCREENING_ENABLED, and add the key to the matching (also
// disabled) step in the corpus search.yml workflow.
// ---------------------------------------------------------------------------------------------
const LLM_SCREENING_ENABLED = false;
function llmScreeningHook(_runId: string, _newScreeningIds: string[]): void {
  if (!LLM_SCREENING_ENABLED) return;
  throw new Error("Language model screening is not implemented yet.");
}

/** The PRISMA-S run id of a search job. Deterministic, so that a rerun of the job finds its run. */
export function searchRunIdFor(jobId: string): string {
  return `run-${jobId.replace(/[^\w.-]+/g, "-")}`;
}

function isInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

/** Validate a request (a job payload, or the command's flags) and fill in the defaults. Throws on anything invalid. */
export function parseSearchRequest(raw: unknown): SearchRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The search request is not an object.");
  const r = raw as Record<string, unknown>;
  const D = SEARCH_JOB_DEFAULTS;
  const query = typeof r.query === "string" ? r.query.replace(/\s+/g, " ").trim() : "";
  if (query.length < 3 || query.length > D.maxQueryChars) throw new Error(`"query" must be a string of 3 to ${D.maxQueryChars} characters.`);
  let sources = D.sources;
  if (r.sources !== undefined && r.sources !== null) {
    if (!Array.isArray(r.sources) || r.sources.length === 0) throw new Error(`"sources" must be a non-empty list of: ${SEARCH_SOURCES.join(", ")}.`);
    const unknown = r.sources.filter((s) => !SEARCH_SOURCES.includes(s as SearchSource));
    if (unknown.length) throw new Error(`Unknown source(s): ${unknown.map(String).join(", ")}. Known: ${SEARCH_SOURCES.join(", ")}.`);
    // In the canonical order, without repeats.
    sources = SEARCH_SOURCES.filter((s) => (r.sources as unknown[]).includes(s));
  }
  let limit = D.limit;
  if (r.limit !== undefined && r.limit !== null) {
    if (!isInteger(r.limit) || r.limit < 1 || r.limit > D.maxLimit) throw new Error(`"limit" must be a whole number from 1 to ${D.maxLimit} (records per source).`);
    limit = r.limit;
  }
  const req: SearchRequest = { query, sources, limit };
  if (r.from_year !== undefined && r.from_year !== null) {
    const thisYear = new Date().getUTCFullYear();
    if (!isInteger(r.from_year) || r.from_year < D.minYear || r.from_year > thisYear) throw new Error(`"from_year" must be a year from ${D.minYear} to ${thisYear}.`);
    req.from_year = r.from_year;
  }
  if (r.lens_id !== undefined && r.lens_id !== null && r.lens_id !== "") {
    if (typeof r.lens_id !== "string" || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(r.lens_id)) throw new Error('"lens_id" is not a valid lens id.');
    req.lens_id = r.lens_id;
  }
  if (r.channel !== undefined && r.channel !== null && r.channel !== "") {
    if (r.channel !== "database_search" && r.channel !== "counter_hypothesis") throw new Error('"channel" must be database_search or counter_hypothesis.');
    req.channel = r.channel;
  }
  if (typeof r.note === "string" && r.note.trim()) req.note = r.note.replace(/\s+/g, " ").trim().slice(0, D.maxNoteChars);
  return req;
}

const perSourceText = (rows: Array<{ source: string; returned: number }>) => rows.map((r) => `${r.source} ${r.returned}`).join("; ");
const parsePerSource = (text?: string) =>
  (text ?? "")
    .split(";")
    .map((part) => part.trim().match(/^(\S+)\s+(\d+)$/))
    .filter((m): m is RegExpMatchArray => Boolean(m))
    .map((m) => ({ source: m[1], returned: Number(m[2]) }));
const parseFailed = (text?: string) =>
  (text ?? "")
    .split(" | ")
    .map((part) => part.match(/^([^:]+): (.+)$/))
    .filter((m): m is RegExpMatchArray => Boolean(m))
    .map((m) => ({ source: m[1], error: m[2] }));

/** The job's result, read back from the files (so it is computed the same way on a first run and on a rerun). */
export function summariseSearchRun(jobId: string, runId: string, extra: { backfillError?: string; rerun?: boolean } = {}): SearchJobResult {
  const run = loadSearchRuns().find((r) => r.id === runId);
  if (!run) throw new Error(`Search run ${runId} is not in data/search_runs.jsonl.`);
  const hits = loadSearchRunHits()[runId] ?? [];
  const screening = new Map<string, ScreeningDecision>(loadScreeningLog().map((s) => [s.id, s]));
  const f = run.filters ?? {};
  const ownPrefix = `scr-${runId}-`;

  const result: SearchJobResult = {
    job_id: jobId,
    run_id: runId,
    query: run.query,
    sources: (f.sources ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    lens_id: run.lens_id,
    limit_per_source: Number(f.limit_per_source) || 0,
    from_year: f.from_year ? Number(f.from_year) : undefined,
    searched_on: run.date,
    per_source: parsePerSource(f.returned_per_source),
    source_errors: parseFailed(f.sources_failed),
    records_identified: Number(f.records_identified) || hits.length,
    duplicates_between_sources: Number(f.duplicates_between_sources) || 0,
    records_returned: hits.length,
    already_in_catalogue: 0,
    already_screened: { total: 0, candidate: 0, excluded: 0, needs_abstract: 0, included: 0 },
    new_records: 0,
    new_candidates: 0,
    excluded: 0,
    missing_abstract: 0,
    abstracts_backfilled: 0,
    missing_abstract_records: [],
    screening_method: "keyword_prescreen",
    llm_screening: "disabled",
    rerun: Boolean(extra.rerun),
  };
  if (extra.backfillError) result.backfill_error = extra.backfillError;

  for (const h of hits) {
    const s = h.screening_id ? screening.get(h.screening_id) : undefined;
    if (!s) {
      // A catalogue match (or, defensively, a hit whose screening record is gone: counted by its own status).
      if (h.status === "in_corpus") result.already_in_catalogue++;
      continue;
    }
    if (!s.id.startsWith(ownPrefix)) {
      const a = result.already_screened;
      a.total++;
      if (s.decision === "maybe") a.candidate++;
      else if (s.decision === "exclude") a.excluded++;
      else if (s.decision === "needs_abstract") a.needs_abstract++;
      else a.included++;
      continue;
    }
    result.new_records++;
    if (s.abstract_source) result.abstracts_backfilled++;
    if (s.decision === "maybe") result.new_candidates++;
    else if (s.decision === "exclude") result.excluded++;
    else if (s.decision === "needs_abstract") {
      result.missing_abstract++;
      if (result.missing_abstract_records.length < 50) result.missing_abstract_records.push({ id: s.id, title: s.title, year: s.year, doi: s.doi });
    }
  }
  return result;
}

/** The run's note in the Log: what was asked, of whom, and what came of it. */
function runNotes(req: SearchRequest, r: SearchJobResult): string {
  const known = r.already_in_catalogue + r.already_screened.total;
  const parts = [
    `Submitted through the search API (job ${r.job_id}): free-text relevance search, up to ${r.limit_per_source} per source${r.from_year ? `, published ${r.from_year} or later` : ""}.`,
    `Returned ${perSourceText(r.per_source)}; ${r.duplicates_between_sources} duplicates between sources merged, ${r.records_returned} distinct records.`,
    `${r.already_in_catalogue} already in the catalogue, ${r.already_screened.total} already screened by an earlier search${known ? "" : " (none known before)"}; of the ${r.new_records} new: ${r.new_candidates} candidates for screening, ${r.excluded} excluded by the keyword pre-screen, ${r.missing_abstract} without an abstract in any source (not screened, on the fetch list).`,
  ];
  if (r.source_errors.length) parts.push(`Did not answer: ${r.source_errors.map((e) => `${e.source} (${e.error})`).join("; ")}.`);
  if (req.note) parts.push(`Note: ${req.note}`);
  return parts.join(" ");
}

export interface SearchJobOptions {
  jobId: string;
  /** The request, when it does not come from the job's payload (a run started by hand). */
  request?: unknown;
  /** The result is written here, for `lit db job finish|fail --result-file`. */
  resultFile?: string;
}

export async function runSearchJob(opts: SearchJobOptions): Promise<SearchJobResult> {
  const db = jobsDb();
  const progress = async (text: string, counts: { done?: number; total?: number } = {}) => {
    process.stderr.write(`[search-job] ${text}\n`);
    if (!db) return;
    try {
      await setJobProgress(db, opts.jobId, text, counts);
    } catch (err) {
      process.stderr.write(`[search-job] could not update the job's progress: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  };

  let raw = opts.request;
  if (raw === undefined) {
    if (!db) throw new Error("No request given and TURSO_DATABASE_URL is not set: pass --query (and --sources, --limit, --from-year, --lens, --note).");
    const job = await getJob(db, opts.jobId);
    if (!job) throw new Error(`No job with id ${opts.jobId} in the database.`);
    if (job.type !== SEARCH_JOB_TYPE) throw new Error(`Job ${opts.jobId} is a ${job.type} job, not a search.`);
    raw = job.payload;
  }
  const req = parseSearchRequest(raw);
  if (req.lens_id && !loadLenses().some((l) => l.id === req.lens_id)) {
    throw new Error(`Unknown lens "${req.lens_id}". Known lenses: ${loadLenses().map((l) => l.id).join(", ")}.`);
  }

  const runId = searchRunIdFor(opts.jobId);
  const writeResult = (result: SearchJobResult) => {
    if (!opts.resultFile) return;
    ensureDir(path.dirname(path.resolve(opts.resultFile)));
    fs.writeFileSync(opts.resultFile, JSON.stringify(result, null, 2), "utf8");
  };

  const rerun = loadSearchRuns().some((r) => r.id === runId);
  if (rerun) {
    if (!loadSearchRunHits()[runId]) throw new Error(`Search run ${runId} is recorded without its hits: the earlier attempt left the files in a state this command will not guess at.`);
    await progress(`Search run ${runId} is already recorded by an earlier attempt: not searching again`);
  } else {
    // ---- 1. ask the sources, one after another
    const answers: SourceSearchResult[] = [];
    for (const [i, source] of req.sources.entries()) {
      await progress(`Searching ${source} (${i + 1} of ${req.sources.length}) for "${req.query.slice(0, 80)}"`, { done: i, total: req.sources.length + 2 });
      const answer = await searchSource(source, req.query, req.limit, { fromYear: req.from_year });
      process.stderr.write(`[search-job] ${source}: ${answer.ok ? `${answer.works.length} records` : `failed, ${answer.error}`}\n`);
      answers.push(answer);
      await sleep(250);
    }
    const answered = answers.filter((a) => a.ok);
    const failed = answers.filter((a) => !a.ok);
    if (!answered.length) {
      throw new Error(`No source answered the search: ${failed.map((a) => `${a.source} (${a.error})`).join("; ")}. Nothing was recorded.`);
    }

    // ---- 2. record the run (dedup, match against the catalogue and earlier records, screening records)
    const perSource = answered.map((a) => ({ source: a.source as string, returned: a.works.length }));
    const identified = perSource.reduce((n, s) => n + s.returned, 0);
    const prefetched: ApiWork[][] = answered.map((a) => a.works);
    const filters: Record<string, string> = {
      submitted_via: "search API",
      job_id: opts.jobId,
      sources: answered.map((a) => a.source).join(", "),
      limit_per_source: String(req.limit),
      ...(req.from_year ? { from_year: String(req.from_year) } : {}),
      returned_per_source: perSourceText(perSource),
      records_identified: String(identified),
      ...(failed.length ? { sources_failed: failed.map((a) => `${a.source}: ${a.error}`).join(" | ") } : {}),
    };
    for (const a of answered) filters[a.source === "openalex" ? "request" : `request_${a.source.replace(/-/g, "_")}`] = a.request;
    await progress(`Recording ${identified} records as search run ${runId}: removing duplicates and matching the catalogue`, { done: req.sources.length, total: req.sources.length + 2 });
    const logged = await runLoggedSearch({
      query: req.query,
      source: answered.map((a) => a.source),
      lensId: req.lens_id,
      channel: req.channel ?? "database_search",
      limit: req.limit,
      ingest: false,
      runId,
      prefetched,
      filters,
      notes: "Recorded; counts follow once the abstract lookups have run.",
    });
    // Known only now: how many records the sources had in common.
    const runs = loadSearchRuns();
    const run = runs.find((r) => r.id === runId) as SearchRun;
    run.filters = { ...run.filters, duplicates_between_sources: String(identified - logged.returned) };
    saveSearchRuns(runs);
  }

  // ---- 3. abstracts the search results lacked, from the other sources; then the abstract policy
  const hits = loadSearchRunHits()[runId] ?? [];
  const byId = new Map(loadScreeningLog().map((s) => [s.id, s]));
  const lacking = new Set(
    hits
      .map((h) => h.screening_id)
      .filter((id): id is string => Boolean(id))
      .filter((id) => {
        const s = byId.get(id);
        return Boolean(s) && !hasUsableAbstract(s!.abstract);
      })
  );
  let backfillError: string | undefined;
  if (lacking.size) {
    await progress(`Looking up the abstracts of ${lacking.size} records in the other sources`, { done: req.sources.length + 1, total: req.sources.length + 2 });
    try {
      const { runAbstractBackfill } = await import("./abstracts.ts");
      const filled = await runAbstractBackfill({ onlyScreeningIds: lacking });
      process.stderr.write(
        `[search-job] abstracts: ${filled.recovered.screening_records} of ${filled.targets.screening_records} found (${JSON.stringify(filled.recovered.by_source)}); policy transitions ${JSON.stringify(filled.policy.transitions)}\n`
      );
    } catch (err) {
      // The records stay "needs_abstract" (no decision was made on a title alone); `lit abstracts backfill` retries.
      backfillError = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[search-job] abstract lookups failed: ${backfillError}\n`);
    }
  }

  const newIds = hits.map((h) => h.screening_id).filter((id): id is string => Boolean(id) && id!.startsWith(`scr-${runId}-`));
  llmScreeningHook(runId, newIds);

  // ---- 4. the result, and the run's note with the final counts
  const result = summariseSearchRun(opts.jobId, runId, { backfillError, rerun });
  const runs = loadSearchRuns();
  const run = runs.find((r) => r.id === runId) as SearchRun;
  const notes = runNotes(req, result);
  if (run.notes !== notes) {
    run.notes = notes;
    saveSearchRuns(runs);
  }
  writeResult(result);
  await progress(
    `Search recorded: ${result.records_returned} records, ${result.new_candidates} new candidates, ${result.missing_abstract} without an abstract, ${result.excluded} excluded`,
    { done: req.sources.length + 2, total: req.sources.length + 2 }
  );
  return result;
}

export const SEARCH_JOB_USAGE =
  'Usage: lit search-job <job_id> [--result-file F] [--query "..." [--sources openalex,semantic-scholar,crossref,arxiv,eric] [--limit N] [--from-year YYYY] [--lens <id>] [--channel database_search|counter_hypothesis] [--note "..."]]';

/** `lit search-job`: the request comes from the job row, or from the flags when --query is given. */
export async function runSearchJobCommand(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const jobId = positional[0];
  if (!jobId) throw new Error(SEARCH_JOB_USAGE);
  let request: Record<string, unknown> | undefined;
  if (typeof flags.query === "string" && flags.query.trim()) {
    const num = (v: string | boolean | undefined) => (typeof v === "string" && v.trim() ? Number(v) : undefined);
    request = {
      query: flags.query,
      sources: typeof flags.sources === "string" && flags.sources.trim() ? flags.sources.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      limit: num(flags.limit),
      from_year: num(flags["from-year"]),
      lens_id: typeof flags.lens === "string" ? flags.lens : undefined,
      channel: typeof flags.channel === "string" ? flags.channel : undefined,
      note: typeof flags.note === "string" ? flags.note : undefined,
    };
  }
  const result = await runSearchJob({
    jobId,
    request,
    resultFile: typeof flags["result-file"] === "string" ? flags["result-file"] : undefined,
  });
  console.log(JSON.stringify(result, null, 2));
}
