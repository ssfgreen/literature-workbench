import fs from "node:fs";
import path from "node:path";
import {
  PATHS,
  ensureDir,
  normalizeAuthors,
  normalizeDoi,
  normalizeTitle,
  slugifyCitekey,
} from "./config.ts";
import {
  appendSearchRun,
  loadEdges,
  loadLenses,
  loadPapers,
  loadScreeningLog,
  loadSearchRunHits,
  loadSearchRuns,
  rebuildSqliteIndex,
  saveEdges,
  savePapers,
  saveScreeningLog,
  saveSearchRunHits,
  saveSearchRuns,
} from "./store.ts";
import {
  crossrefByDoi,
  openCitationsBackward,
  openAlexBooleanSearch,
  openAlexBooleanUrl,
  openCitationsForward,
  searchAcrossApis,
} from "./apis/clients.ts";
import type { ApiWork, OpenAlexBooleanOptions } from "./apis/clients.ts";
import { sleep } from "./apis/http.ts";
import { MISSING_ABSTRACT_RATIONALE, cleanAbstract, extendsAbstract, hasUsableAbstract, hitStatusFor, storedAbstract } from "@lit-workbench/core/abstractPolicy";
import type {
  Discipline,
  DiscoveryEvent,
  Edge,
  ExclusionReason,
  Paper,
  ScreeningDecision,
  SearchChannel,
  SearchRun,
  SearchRunHit,
} from "@lit-workbench/core/schema";
import { disciplineFromVenue } from "./discipline.ts";
import { ZOTERO_PICK_RATIONALE, isZoteroPick } from "./zoteroScreening.ts";
import { loadLitConfig, type LitConfig } from "./litConfig.ts";
import * as corePreScreen from "@lit-workbench/core/preScreen";
import { classifyPaperVerification } from "@lit-workbench/core/pipeline";
import type { DbClient, SqlValue, Statement } from "./db.ts";
import { backfillUnifiedWorks } from "./migrations.ts";

export { classifyPaperVerification } from "@lit-workbench/core/pipeline";
import type { PreScreenVerdict, ScreenVerdict } from "@lit-workbench/core/preScreen";

function makeRunId(prefix: string): string {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = Math.random().toString(36).slice(2, 6);
  return `run-${d}-${prefix}-${suffix}`;
}

export interface LegacyRelatedWorkInput {
  works: Array<{ key: string; ref: string }>;
  screen: Record<string, { short?: string; studies?: string[]; priority?: string; why?: string } | null>;
}

export interface PrismaBackfillState {
  papers: Paper[];
  edges: Edge[];
  runs: SearchRun[];
  screening: ScreeningDecision[];
  /** Override for `_related_work/{works,screening}.json` (by default read from disk when present). */
  legacyRelatedWork?: LegacyRelatedWorkInput | null;
}

export interface PrismaBackfillResult {
  runsCreated: number;
  papersStamped: number;
  screeningImported: number;
}

export interface PrismaBackfillInMemoryResult extends PrismaBackfillResult {
  changedPapers: Paper[];
  changedRuns: SearchRun[];
  changedScreening: ScreeningDecision[];
}

export function backfillPrismaProvenanceInMemory(state: PrismaBackfillState): PrismaBackfillInMemoryResult {
  const existingRuns = state.runs;
  const runIds = new Set(existingRuns.map((r) => r.id));
  const papers = state.papers;
  const edges = state.edges;
  const screening = state.screening;
  const existingScreenIds = new Set(screening.map((s) => s.id));
  const changedPapers: Paper[] = [];
  const changedRuns: SearchRun[] = [];
  const changedScreening: ScreeningDecision[] = [];

  // Build lookup of citing papers (for backward-snowballed provenance!)
  const citedByMap = new Map<string, string[]>();
  for (const e of edges) {
    if (e.edge_type === "cites") {
      const arr = citedByMap.get(e.target_id) || [];
      arr.push(e.source_id);
      citedByMap.set(e.target_id, arr);
    }
  }

  let runsCreated = 0;
  const addRun = (run: SearchRun) => {
    if (!runIds.has(run.id)) {
      existingRuns.push(run);
      runIds.add(run.id);
      changedRuns.push(run);
      runsCreated++;
    }
  };

  const sourcesOf = (p: Paper): string[] => (Array.isArray(p.sources) ? p.sources : []);
  const mdCount = papers.filter((p) => {
    const sources = sourcesOf(p);
    return sources.includes("_markdown") || sources.includes("thesis/_markdown");
  }).length;
  const coreCount = papers.filter((p) => sourcesOf(p).includes("core_literature_map.csv")).length;
  const disCount = papers.filter((p) => sourcesOf(p).includes("dis_citations.csv")).length;
  const combCount = papers.filter((p) => sourcesOf(p).includes("combined_literature_map.xlsx")).length;

  // Read historical _related_work/ backward-citation screening audit if present
  let rwWorks: LegacyRelatedWorkInput["works"] | undefined;
  let rwScreen: LegacyRelatedWorkInput["screen"] | undefined;
  if (state.legacyRelatedWork !== undefined) {
    if (state.legacyRelatedWork) {
      rwWorks = state.legacyRelatedWork.works;
      rwScreen = state.legacyRelatedWork.screen;
    }
  } else {
    const rwWorksPath = path.join(PATHS.legacyRelatedWorkDir, "works.json");
    const rwScreenPath = path.join(PATHS.legacyRelatedWorkDir, "screening.json");
    if (fs.existsSync(rwWorksPath) && fs.existsSync(rwScreenPath)) {
      rwWorks = JSON.parse(fs.readFileSync(rwWorksPath, "utf8")) as LegacyRelatedWorkInput["works"];
      rwScreen = JSON.parse(fs.readFileSync(rwScreenPath, "utf8")) as LegacyRelatedWorkInput["screen"];
    }
  }

  let rwTotalWorks = 0;
  let rwKept = 0;
  let screeningImported = 0;

  if (rwWorks && rwScreen) {
    rwTotalWorks = rwWorks.length;

    const seenKeys = new Set<string>();
    for (const w of rwWorks) {
      if (seenKeys.has(w.key)) continue;
      seenKeys.add(w.key);
      const decId = `rw-${w.key.slice(0, 24)}`;
      if (existingScreenIds.has(decId)) continue;
      const scr = rwScreen[w.key];
      const yearMatch = w.ref.match(/\b(19\d{2}|20\d{2})\b/);
      const title =
        scr?.short?.replace(/^[^.]+\.\s*/, "").trim() ||
        w.ref.replace(/^[^(]+\(\d{4}\)\.\s*/, "").split(".")[0].trim().slice(0, 140);
      if (scr) {
        rwKept++;
        const entry: ScreeningDecision = {
          id: decId,
          title,
          year: yearMatch ? Number(yearMatch[1]) : null,
          run_id: "run-20261119-snowball-relatedwork",
          stage: "title_abstract",
          decision: "include",
          rationale: scr.why,
          decided_by: "agent_draft",
          date: "2026-11-19",
          lens_id: scr.studies?.[0]?.toLowerCase().includes("meta") || scr.studies?.[0]?.toLowerCase().includes("offload")
            ? "cogpsy-metacognition"
            : "hci-offloading-reliance",
        };
        screening.push(entry);
        changedScreening.push(entry);
      } else if (w.key in rwScreen) {
        const entry: ScreeningDecision = {
          id: decId,
          title,
          year: yearMatch ? Number(yearMatch[1]) : null,
          run_id: "run-20261119-snowball-relatedwork",
          stage: "title_abstract",
          decision: "exclude",
          reason: "off_topic",
          rationale: "Screened out against 4-theme offloading/metacognition/reliance/interventions brief.",
          decided_by: "agent_draft",
          date: "2026-11-19",
        };
        screening.push(entry);
        changedScreening.push(entry);
      }
      existingScreenIds.add(decId);
      screeningImported++;
    }
  }

  // Register truthful historical runs (PRISMA-S audit baseline)
  addRun({
    id: "run-20261106-seed-library",
    date: "2026-11-06",
    lens_id: "hci-offloading-reliance",
    channel: "hand_import",
    source: "Initial Seed PDF Library & PhD Theses",
    query: "Manual seed collection (offloading, metacognition, appropriate reliance, theses)",
    records_returned: mdCount,
    duplicates_removed: 0,
    new_records_added: mdCount,
    notes: "Original 56 papers + 5 PhD theses converted via pdf_to_markdown.py.",
  });

  if (rwTotalWorks > 0) {
    addRun({
      id: "run-20261119-snowball-relatedwork",
      date: "2026-11-19",
      lens_id: "cogpsy-metacognition",
      channel: "citation_snowball",
      source: "Backward Citation Extraction (56 Seed PDFs)",
      query: "Intro & Related-Work reference extraction + 4-theme LLM batch screening",
      records_returned: rwTotalWorks,
      duplicates_removed: 0,
      new_records_added: rwKept,
      notes: "Extracted 1,801 cited works from library intros/related-work; 337 kept, remainder logged as excluded.",
    });
  }

  addRun({
    id: "run-20261123-curated-nlp-core",
    date: "2026-11-23",
    lens_id: "nlp-behavior-alignment",
    channel: "hand_import",
    source: "Curated NLP & HCI+NLP Bridge Map (core_literature_map.csv)",
    query: "Pragmatics, underspecification, abstention, sycophancy, steering, BiAlign",
    records_returned: coreCount,
    duplicates_removed: 0,
    new_records_added: coreCount,
    notes: "Curated NLP foundational + cutting-edge + HCI/NLP bridge literature list.",
  });

  addRun({
    id: "run-20261123-curated-dis-chi",
    date: "2026-11-23",
    lens_id: "hci-offloading-reliance",
    channel: "hand_import",
    source: "CHI '24-'26 & DIS '24-'26 Targeted Proceedings (dis_citations.csv)",
    query: "Co-design instruments, metacognitive friction, delegation archetypes, school governance",
    records_returned: disCount,
    duplicates_removed: 0,
    new_records_added: disCount,
    notes: "Targeted CHI/DIS proceedings citations compiled for DIS '27 / TOCHI framing.",
  });

  addRun({
    id: "run-20261129-combined-teacher-offloading",
    date: "2026-11-29",
    lens_id: "aied-teaching-relational",
    channel: "hand_import",
    source: "Updated Combined Literature Map (Src Teacher AI + Src Offloading + Zotero)",
    query: "Merged 372 unique works including 151 teacher-AI offloading & 58 cognitive offloading references",
    records_returned: 372,
    duplicates_removed: Math.max(0, 372 - combCount),
    new_records_added: combCount,
    notes: "Consolidated workbook merging literature_map, Core NLP, DIS, cognitive_offloading_references, and teacher_ai_offloading_literature.",
  });

  // Stamp discovery_events onto every paper that doesn't have one yet
  let papersStamped = 0;
  for (const p of papers) {
    if (p.discovery_events && p.discovery_events.length > 0) continue;
    const sources = sourcesOf(p);
    const events: DiscoveryEvent[] = [];

    if (sources.includes("_markdown") || sources.includes("thesis/_markdown")) {
      events.push({
        run_id: "run-20261106-seed-library",
        date: "2026-11-06",
        method: "hand_search",
        source: "Initial Seed PDF Library",
        note: "Present in initial converted Markdown library.",
      });
    }
    if (sources.includes("_related_work")) {
      const parents = citedByMap.get(p.id) || [];
      events.push({
        run_id: "run-20261119-snowball-relatedwork",
        date: "2026-11-19",
        method: "citation_backward",
        source: "Backward Citation Extraction (Seed PDFs)",
        parent_paper_id: parents[0],
        note:
          parents.length > 1
            ? `Cited in intro/related-work of ${parents.length} seed papers (e.g., ${parents.slice(0, 3).join(", ")}).`
            : parents[0]
              ? `Cited in intro/related-work of ${parents[0]}.`
              : "Discovered via backward citation extraction from seed PDFs.",
      });
    }
    if (sources.includes("core_literature_map.csv")) {
      events.push({
        run_id: "run-20261123-curated-nlp-core",
        date: "2026-11-23",
        method: "curated_map",
        source: "core_literature_map.csv (NLP & Bridge)",
        note: "Curated for Phase 2 NLP behavior / HCI+NLP bridge.",
      });
    }
    if (sources.includes("dis_citations.csv")) {
      events.push({
        run_id: "run-20261123-curated-dis-chi",
        date: "2026-11-23",
        method: "curated_map",
        source: "dis_citations.csv (CHI/DIS Proceedings)",
        note: "Targeted CHI/DIS proceedings addition.",
      });
    }
    if (sources.includes("combined_literature_map.xlsx") && events.length === 0) {
      events.push({
        run_id: "run-20261129-combined-teacher-offloading",
        date: "2026-11-29",
        method: p.zotero_status === "in_zotero_pdf" ? "zotero_import" : "curated_map",
        source: "combined_literature_map.xlsx (Teacher AI & Offloading merge)",
        note: p.groupings?.slice(0, 2).join(" · ") || "Merged from updated combined literature workbook.",
      });
    }
    if (events.length === 0) {
      events.push({
        run_id: "run-20261129-combined-teacher-offloading",
        date: "2026-11-29",
        method: "curated_map",
        source: sources[0] || "literature_map.md",
      });
    }

    p.discovery_events = events;
    changedPapers.push(p);
    papersStamped++;
  }

  return { runsCreated, papersStamped, screeningImported, changedPapers, changedRuns, changedScreening };
}

export function backfillPrismaProvenance(): PrismaBackfillResult {
  const existingRuns = loadSearchRuns();
  const papers = loadPapers();
  const edges = loadEdges();
  const screening = loadScreeningLog();

  const { runsCreated, papersStamped, screeningImported } = backfillPrismaProvenanceInMemory({
    papers,
    edges,
    runs: existingRuns,
    screening,
  });

  saveSearchRuns(existingRuns);
  saveScreeningLog(screening);
  savePapers(papers);
  rebuildSqliteIndex();

  return { runsCreated, papersStamped, screeningImported };
}

const dbStr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const dbInt = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);
const dbHasAbstract = (v: unknown): number => (typeof v === "string" && hasUsableAbstract(v) ? 1 : 0);

function parseDbDataRows<T>(table: string, rows: Array<Record<string, SqlValue>>): T[] {
  return rows.map((r, index) => {
    const rowLabel = r.id !== undefined && r.id !== null ? `id "${String(r.id)}"` : `row ${index}`;
    if (typeof r.data !== "string") {
      throw new Error(`${table} (${rowLabel}): expected data to be a JSON string.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.data);
    } catch (err) {
      throw new Error(
        `${table} (${rowLabel}): invalid JSON in data column (${err instanceof Error ? err.message : String(err)}).`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${table} (${rowLabel}): expected data JSON to be an object.`);
    }
    return parsed as T;
  });
}

async function refreshWorksForBackfill(db: DbClient, changedPapers: Paper[], changedScreening: ScreeningDecision[]): Promise<void> {
  if (changedPapers.length === 0 && changedScreening.length === 0) return;
  const worksTable = await db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'works'");
  if (worksTable.rows.length === 0) return;
  await backfillUnifiedWorks(db, {
    paperIds: changedPapers.map((p) => p.id),
    screeningIds: changedScreening.map((s) => s.id),
  });
}

export async function backfillPrismaProvenanceDb(db: DbClient): Promise<PrismaBackfillResult> {
  const [paperRows, edgeRows, runRows, screeningRows] = await Promise.all([
    db.selectAll("papers", ["id", "data"], 150),
    db.selectAll("edges", ["data"], 2000),
    db.selectAll("search_runs", ["id", "data"], 500),
    db.selectAll("screening_log", ["id", "data"], 500),
  ]);

  const papers = parseDbDataRows<Paper>("papers", paperRows);
  const edges = parseDbDataRows<Edge>("edges", edgeRows);
  const runs = parseDbDataRows<SearchRun>("search_runs", runRows);
  const screening = parseDbDataRows<ScreeningDecision>("screening_log", screeningRows);

  const { runsCreated, papersStamped, screeningImported, changedPapers, changedRuns, changedScreening } =
    backfillPrismaProvenanceInMemory({ papers, edges, runs, screening });

  const now = new Date().toISOString();
  const statements: Statement[] = [];

  // Order writes so search_runs lands after its papers and screening_log rows (matching dbSync.ts).
  for (const p of changedPapers) {
    statements.push({
      sql: `INSERT INTO papers (
        id, title, year, venue, doi, arxiv_id, work_type, discipline,
        reading_tier, read_depth, zotero_status, zotero_item_key, zotero_pdf_key,
        markdown_path, citation_count, has_abstract, data, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        year = excluded.year,
        venue = excluded.venue,
        doi = excluded.doi,
        arxiv_id = excluded.arxiv_id,
        work_type = excluded.work_type,
        discipline = excluded.discipline,
        reading_tier = excluded.reading_tier,
        read_depth = excluded.read_depth,
        zotero_status = excluded.zotero_status,
        zotero_item_key = excluded.zotero_item_key,
        zotero_pdf_key = excluded.zotero_pdf_key,
        markdown_path = excluded.markdown_path,
        citation_count = excluded.citation_count,
        has_abstract = excluded.has_abstract,
        data = excluded.data,
        updated_at = excluded.updated_at`,
      args: [
        p.id,
        typeof p.title === "string" ? p.title : "",
        dbInt(p.year),
        dbStr(p.venue),
        dbStr(p.doi),
        dbStr(p.arxiv_id),
        dbStr(p.work_type),
        dbStr(p.discipline),
        dbStr(p.reading_tier),
        dbStr(p.read_depth),
        dbStr(p.zotero_status),
        dbStr(p.zotero_item_key),
        dbStr(p.zotero_pdf_key),
        dbStr(p.markdown_path),
        dbInt(p.citation_count),
        dbHasAbstract(p.abstract),
        JSON.stringify(p),
        now,
      ],
    });
  }

  for (const s of changedScreening) {
    statements.push({
      sql: `INSERT INTO screening_log (
        id, paper_id, run_id, stage, decision, reason, decided_by, date, title, doi, has_abstract, data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        paper_id = excluded.paper_id,
        run_id = excluded.run_id,
        stage = excluded.stage,
        decision = excluded.decision,
        reason = excluded.reason,
        decided_by = excluded.decided_by,
        date = excluded.date,
        title = excluded.title,
        doi = excluded.doi,
        has_abstract = excluded.has_abstract,
        data = excluded.data`,
      args: [
        s.id,
        dbStr(s.paper_id),
        dbStr(s.run_id),
        dbStr(s.stage),
        dbStr(s.decision),
        dbStr(s.reason),
        dbStr(s.decided_by),
        dbStr(s.date),
        dbStr(s.title),
        dbStr(s.doi),
        dbHasAbstract(s.abstract),
        JSON.stringify(s),
      ],
    });
  }

  for (const r of changedRuns) {
    statements.push({
      sql: `INSERT INTO search_runs (id, date, channel, lens_id, source, query, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        date = excluded.date,
        channel = excluded.channel,
        lens_id = excluded.lens_id,
        source = excluded.source,
        query = excluded.query,
        data = excluded.data`,
      args: [
        r.id,
        dbStr(r.date),
        dbStr(r.channel),
        dbStr(r.lens_id),
        dbStr(r.source),
        dbStr(r.query),
        JSON.stringify(r),
      ],
    });
  }

  if (statements.length > 0) {
    try {
      await db.writeChunked(statements);
    } catch (err) {
      try {
        await refreshWorksForBackfill(db, changedPapers, changedScreening);
      } catch {
        // Keep the original write error as the reported failure.
      }
      throw err;
    }
  }

  try {
    await refreshWorksForBackfill(db, changedPapers, changedScreening);
  } catch (err) {
    process.stderr.write(
      `Warning: the backfill landed, but updating the works tables failed: ${err instanceof Error ? err.message : String(err)}. ` +
        "Run `lit db migrate-works` to bring them up to date.\n"
    );
  }

  return { runsCreated, papersStamped, screeningImported };
}

type SearchSourceName = "crossref" | "eric" | "arxiv" | "openalex" | "semantic-scholar";

/**
 * A structured Boolean search of OpenAlex: the expression defines the matching set exactly, and the
 * run keeps its top `limit` records in the stated order. Used for concept-block queries, where the
 * free-text relevance search buries the foundational works of a tradition.
 */
export interface BooleanStrategy extends OpenAlexBooleanOptions {
  limit?: number;
}

function describeBooleanStrategy(b: BooleanStrategy): string {
  const field = b.field === "title_and_abstract" ? "title/abstract" : "title";
  const order = b.sort === "relevance" ? "most relevant" : "most cited";
  return `OPENALEX (Boolean ${field} search, top ${b.limit ?? 200} ${order}${b.fromDate ? `, from ${b.fromDate}` : ""})`;
}

function titleJaccard(a: string, b: string): number {
  const stop = new Set(["the", "a", "an", "of", "in", "on", "to", "for", "and", "with", "from", "by", "as", "at", "is", "are"]);
  const tok = (s: string) =>
    new Set(
      normalizeTitle(s)
        .split(" ")
        .filter((w) => w.length >= 3 && !stop.has(w))
    );
  const sa = tok(a);
  const sb = tok(b);
  if (sa.size < 3 || sb.size < 3) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function matchPaperInCorpus(
  w: { doi?: string; s2_id?: string; arxiv_id?: string; eric_id?: string; title: string; year?: number | null },
  maps: {
    byDoi: Map<string, Paper>;
    byS2: Map<string, Paper>;
    byArxiv: Map<string, Paper>;
    byEric: Map<string, Paper>;
    byTitle: Map<string, Paper>;
    papers: Paper[];
  }
): { paper: Paper; via: string } | undefined {
  if (w.doi) {
    const hit = maps.byDoi.get(w.doi.toLowerCase());
    if (hit) return { paper: hit, via: `DOI (${w.doi})` };
  }
  if (w.s2_id) {
    const hit = maps.byS2.get(w.s2_id);
    if (hit) return { paper: hit, via: `Semantic Scholar (${w.s2_id.slice(0, 10)})` };
  }
  if (w.arxiv_id) {
    const hit = maps.byArxiv.get(w.arxiv_id.toLowerCase());
    if (hit) return { paper: hit, via: `arXiv (${w.arxiv_id})` };
  }
  if (w.eric_id) {
    const hit = maps.byEric.get(w.eric_id.toLowerCase());
    if (hit) return { paper: hit, via: `ERIC (${w.eric_id})` };
  }
  const nt = normalizeTitle(w.title);
  if (nt) {
    const hit = maps.byTitle.get(nt);
    if (hit) return { paper: hit, via: "Normalized Title" };
  }
  let best: Paper | undefined;
  let bestScore = 0;
  for (const p of maps.papers) {
    if (w.year && p.year && Math.abs(w.year - p.year) > 2) continue;
    const score = titleJaccard(w.title, p.title);
    if (score >= 0.85 && score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best ? { paper: best, via: `Title Jaccard (${bestScore.toFixed(2)})` } : undefined;
}

/** The keyword pre-screen (@lit-workbench/core/preScreen) with the corpus's lit.config.yaml applied. */
export function preScreenCandidate(title: string, abstract?: string, config: LitConfig = loadLitConfig()): PreScreenVerdict {
  return corePreScreen.preScreenCandidate(title, abstract, config);
}

/**
 * The screening outcome for a newly identified record. Relevance is only judged with an abstract in
 * hand: without one the record is "needs_abstract" (no decision) until `lit abstracts backfill`
 * finds its abstract or the owner fetches the full text.
 */
export function screenRecord(title: string, abstract?: string, config: LitConfig = loadLitConfig()): ScreenVerdict {
  return corePreScreen.screenRecord(title, abstract, config);
}

export async function runLoggedSearch(opts: {
  query: string;
  source: "all" | SearchSourceName | SearchSourceName[];
  lensId?: string;
  channel?: SearchChannel;
  limit?: number;
  ingest?: boolean;
  notes?: string;
  skipRebuild?: boolean;
  runId?: string;
  boolean?: BooleanStrategy;
  /**
   * Records already retrieved, one list per entry of `source` (see `lit search-job`, which asks each
   * source itself so that it can report a source that did not answer). No request is made here then.
   */
  prefetched?: ApiWork[][];
  /** Recorded on the run as its `filters` (free-text runs have none otherwise). */
  filters?: Record<string, string>;
}): Promise<{
  run: SearchRun;
  returned: number;
  duplicates: number;
  matchedIds: string[];
  addedIds: string[];
  queuedForScreening: number;
  autoExcluded: number;
  missingAbstract: number;
}> {
  const sourcesList: SearchSourceName[] = opts.boolean
    ? ["openalex"]
    : Array.isArray(opts.source)
      ? opts.source
      : opts.source === "all"
        ? ["crossref", "eric", "arxiv", "openalex", "semantic-scholar"]
        : [opts.source];

  const batches = opts.prefetched
    ? opts.prefetched
    : opts.boolean
    ? [await openAlexBooleanSearch(opts.query, opts.boolean.limit ?? 200, opts.boolean)]
    : await Promise.all(sourcesList.map((src) => searchAcrossApis(opts.query, src, opts.limit ?? 10)));
  const dedup = new Map<string, (typeof batches)[number][number]>();
  for (const w of batches.flat()) {
    const key = w.doi
      ? `doi:${w.doi.toLowerCase()}`
      : w.arxiv_id
        ? `arxiv:${w.arxiv_id.toLowerCase()}`
        : `title:${normalizeTitle(w.title)}`;
    const prev = dedup.get(key);
    if (!prev) {
      dedup.set(key, w);
    } else {
      dedup.set(key, {
        ...prev,
        doi: prev.doi && !prev.doi.startsWith("10.48550/") ? prev.doi : w.doi ?? prev.doi,
        openalex_id: prev.openalex_id ?? w.openalex_id,
        s2_id: prev.s2_id ?? w.s2_id,
        arxiv_id: prev.arxiv_id ?? w.arxiv_id,
        eric_id: prev.eric_id ?? w.eric_id,
        abstract: (prev.abstract?.length ?? 0) >= (w.abstract?.length ?? 0) ? prev.abstract : w.abstract,
        oa_pdf_url: prev.oa_pdf_url ?? w.oa_pdf_url,
        citation_count: Math.max(prev.citation_count ?? 0, w.citation_count ?? 0) || undefined,
      });
    }
  }
  const results = [...dedup.values()];

  const papers = loadPapers();
  const byDoi = new Map<string, Paper>();
  const byS2 = new Map<string, Paper>();
  const byArxiv = new Map<string, Paper>();
  const byEric = new Map<string, Paper>();
  const byTitle = new Map<string, Paper>();
  const existingIds = new Set<string>();
  for (const p of papers) {
    existingIds.add(p.id);
    if (p.doi) byDoi.set(p.doi.toLowerCase(), p);
    if (p.s2_id) byS2.set(p.s2_id, p);
    if (p.arxiv_id) byArxiv.set(p.arxiv_id.toLowerCase(), p);
    if (p.eric_id) byEric.set(p.eric_id.toLowerCase(), p);
    byTitle.set(normalizeTitle(p.title), p);
  }

  const screening = loadScreeningLog();
  const screenByKey = new Map<string, ScreeningDecision>();
  for (const s of screening) {
    const k = s.doi ? `doi:${s.doi.toLowerCase()}` : `title:${normalizeTitle(s.title)}`;
    screenByKey.set(k, s);
  }

  const lenses = loadLenses();
  const lensObj = lenses.find((l) => l.id === opts.lensId);
  const discipline: Discipline = lensObj?.discipline ?? (sourcesList.includes("eric") ? "AIEd" : "HCI");
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const sourceLabel = opts.boolean
    ? describeBooleanStrategy(opts.boolean)
    : Array.isArray(opts.source)
      ? opts.source.join(" + ").toUpperCase()
      : opts.source.toUpperCase();
  const runPrefix = opts.boolean ? "openalex-boolean" : Array.isArray(opts.source) ? opts.source.join("-") : opts.source;
  const runId = opts.runId || makeRunId(runPrefix);
  const eventMethod: DiscoveryEvent["method"] =
    opts.channel === "counter_hypothesis" ? "counter_hypothesis" : "database_search";

  let duplicates = 0;
  let queuedForScreening = 0;
  let autoExcluded = 0;
  let missingAbstract = 0;
  let screeningDirty = false;
  const matchedIds: string[] = [];
  const addedIds: string[] = [];
  const runHits: SearchRunHit[] = [];

  for (let idx = 0; idx < results.length; idx++) {
    const w = results[idx];
    const matchRes = matchPaperInCorpus(w, { byDoi, byS2, byArxiv, byEric, byTitle, papers });
    if (matchRes) {
      const match = matchRes.paper;
      duplicates++;
      matchedIds.push(match.id);
      match.discovery_events = match.discovery_events || [];
      if (!match.discovery_events.some((e) => e.run_id === runId)) {
        match.discovery_events.push({
          run_id: runId,
          date: today,
          method: eventMethod,
          source: w.source.toUpperCase(),
          query: opts.query,
          note: `Retrieved at rank #${idx + 1} (${opts.lensId ?? "general"})${opts.channel === "counter_hypothesis" ? " [counter-hypothesis]" : ""}.`,
        });
      }
      if (!match.abstract && w.abstract && w.abstract.length > 40) match.abstract = w.abstract;
      if (!match.oa_pdf_url && w.oa_pdf_url) match.oa_pdf_url = w.oa_pdf_url;
      if (!match.s2_id && w.s2_id) {
        match.s2_id = w.s2_id;
        byS2.set(w.s2_id, match);
      }
      if (!match.arxiv_id && w.arxiv_id) {
        match.arxiv_id = w.arxiv_id;
        byArxiv.set(w.arxiv_id.toLowerCase(), match);
      }
      if (!match.eric_id && w.eric_id) {
        match.eric_id = w.eric_id;
        byEric.set(w.eric_id.toLowerCase(), match);
      }
      match.updated_at = now;

      runHits.push({
        rank: idx + 1,
        status: "in_corpus",
        match_via: matchRes.via,
        paper_id: match.id,
        source: w.source.toUpperCase(),
        title: w.title,
        authors: w.authors.slice(0, 8),
        year: w.year,
        venue: w.venue || match.venue,
        doi: w.doi || match.doi,
        openalex_id: w.openalex_id || match.openalex_id,
        s2_id: w.s2_id || match.s2_id,
        arxiv_id: w.arxiv_id || match.arxiv_id,
        eric_id: w.eric_id || match.eric_id,
        oa_pdf_url: w.oa_pdf_url || match.oa_pdf_url,
        url: w.url || match.url,
        citation_count: w.citation_count ?? match.citation_count,
        abstract: storedAbstract(w.abstract || match.abstract),
        rationale: `Matched existing corpus work '${match.id}' via ${matchRes.via}.`,
      });
      continue;
    }

    if (opts.ingest) {
      let id = slugifyCitekey(w.authors, w.year, w.title);
      let n = 2;
      while (existingIds.has(id)) id = `${slugifyCitekey(w.authors, w.year, w.title)}_${n++}`;
      existingIds.add(id);

      const newPaper: Paper = {
        id,
        work_type: "paper",
        title: w.title,
        authors: w.authors,
        year: w.year,
        venue: w.venue,
        doi: w.doi,
        openalex_id: w.openalex_id,
        s2_id: w.s2_id,
        arxiv_id: w.arxiv_id,
        eric_id: w.eric_id,
        discipline: disciplineFromVenue(w) ?? discipline,
        version_status: w.doi && !w.doi.startsWith("10.48550/") ? "paywalled" : w.arxiv_id ? "preprint_only" : "abstract_only",
        read_depth: "abstract_only",
        reading_tier: "unscreened",
        lenses: opts.lensId ? [{ lens_id: opts.lensId }] : [],
        tags: [
          `run-${runPrefix}`,
          ...(opts.channel === "counter_hypothesis" ? ["counter-hypothesis"] : []),
        ],
        abstract: w.abstract,
        oa_pdf_url: w.oa_pdf_url,
        url: w.url,
        citation_count: w.citation_count,
        sources: [`api:${w.source}`],
        discovery_events: [
          {
            run_id: runId,
            date: today,
            method: eventMethod,
            source: w.source.toUpperCase(),
            query: opts.query,
            note: opts.channel === "counter_hypothesis" ? "Counter-hypothesis / steelman search." : undefined,
          },
        ],
        created_at: now,
        updated_at: now,
      };
      papers.push(newPaper);
      if (newPaper.doi) byDoi.set(newPaper.doi.toLowerCase(), newPaper);
      if (newPaper.s2_id) byS2.set(newPaper.s2_id, newPaper);
      if (newPaper.arxiv_id) byArxiv.set(newPaper.arxiv_id.toLowerCase(), newPaper);
      byTitle.set(normalizeTitle(newPaper.title), newPaper);
      addedIds.push(id);

      runHits.push({
        rank: idx + 1,
        status: "in_corpus",
        match_via: "Newly Ingested",
        paper_id: id,
        source: w.source.toUpperCase(),
        title: w.title,
        authors: w.authors.slice(0, 8),
        year: w.year,
        venue: w.venue,
        doi: w.doi,
        openalex_id: w.openalex_id,
        s2_id: w.s2_id,
        arxiv_id: w.arxiv_id,
        eric_id: w.eric_id,
        oa_pdf_url: w.oa_pdf_url,
        url: w.url,
        citation_count: w.citation_count,
        abstract: storedAbstract(w.abstract),
        rationale: "Ingested directly into corpus as unscreened paper.",
      });
    } else {
      const wAbstract = cleanAbstract(w.abstract);
      const verdict = screenRecord(w.title, wAbstract);
      const candKey = w.doi ? `doi:${w.doi.toLowerCase()}` : `title:${normalizeTitle(w.title)}`;
      let screeningId: string;
      const existingScreen = screenByKey.get(candKey);
      if (existingScreen) {
        screeningId = existingScreen.id;
        existingScreen.hit_count = (existingScreen.hit_count ?? 1) + 1;
        const hadAbstract = hasUsableAbstract(existingScreen.abstract);
        if (!hadAbstract && hasUsableAbstract(wAbstract)) existingScreen.abstract = storedAbstract(wAbstract);
        // A fuller copy of an abstract stored cut short (see LEGACY_ABSTRACT_CUTS) replaces it.
        else if (hadAbstract && extendsAbstract(existingScreen.abstract, wAbstract)) existingScreen.abstract = storedAbstract(wAbstract);
        if (!existingScreen.doi && w.doi) existingScreen.doi = w.doi;
        if (!existingScreen.citation_count && w.citation_count) existingScreen.citation_count = w.citation_count;
        // Upgrade exclude -> maybe if this API returned an abstract that matched mechanism terms!
        // (never for a human decision: those stand until a person changes them)
        if (existingScreen.decision === "exclude" && verdict.decision === "maybe" && existingScreen.decided_by !== "human_verified") {
          existingScreen.decision = "maybe";
          existingScreen.reason = undefined;
          existingScreen.rationale = verdict.rationale;
          queuedForScreening++;
        } else if (existingScreen.decision === "needs_abstract" && verdict.decision !== "needs_abstract" && existingScreen.decided_by !== "human_verified") {
          // This API returned the abstract an earlier one omitted: the record can now be screened.
          // One the owner keeps in Zotero is theirs to decide, whatever the keywords say.
          const pick = isZoteroPick(existingScreen);
          existingScreen.decision = pick ? "maybe" : verdict.decision;
          existingScreen.reason = pick ? undefined : verdict.reason;
          existingScreen.rationale = pick ? ZOTERO_PICK_RATIONALE : verdict.rationale;
          if (existingScreen.decision === "maybe") queuedForScreening++;
          else autoExcluded++;
        }
        screeningDirty = true;
      } else {
        screeningId = `scr-${runId}-${idx + 1}`;
        const rec: ScreeningDecision = {
          id: screeningId,
          title: w.title,
          authors: w.authors.slice(0, 6),
          year: w.year,
          venue: w.venue,
          doi: w.doi,
          arxiv_id: w.arxiv_id,
          eric_id: w.eric_id,
          url: w.url,
          abstract: storedAbstract(wAbstract),
          source: w.source.toUpperCase(),
          query: opts.query,
          hit_count: 1,
          citation_count: w.citation_count,
          run_id: runId,
          stage: "title_abstract",
          decision: verdict.decision,
          reason: verdict.reason,
          rationale: verdict.rationale,
          decided_by: "agent_draft",
          date: today,
          lens_id: opts.lensId,
        };
        screening.push(rec);
        screenByKey.set(candKey, rec);
        screeningDirty = true;
        if (verdict.decision === "maybe") queuedForScreening++;
        else if (verdict.decision === "needs_abstract") missingAbstract++;
        else autoExcluded++;
      }

      const finalDecision = existingScreen ? existingScreen.decision : verdict.decision;
      runHits.push({
        rank: idx + 1,
        status: hitStatusFor(finalDecision),
        screening_id: screeningId,
        source: w.source.toUpperCase(),
        title: w.title,
        authors: w.authors.slice(0, 8),
        year: w.year,
        venue: w.venue,
        doi: w.doi,
        openalex_id: w.openalex_id,
        s2_id: w.s2_id,
        arxiv_id: w.arxiv_id,
        eric_id: w.eric_id,
        oa_pdf_url: w.oa_pdf_url,
        url: w.url,
        citation_count: w.citation_count,
        abstract: storedAbstract(wAbstract),
        matched_terms: verdict.matched_terms,
        reason: finalDecision === "exclude" ? (existingScreen?.reason ?? verdict.reason) : undefined,
        rationale: existingScreen?.rationale ?? verdict.rationale,
      });
    }
  }

  const run: SearchRun = {
    id: runId,
    date: today,
    lens_id: opts.lensId,
    channel: opts.channel ?? "database_search",
    source: sourceLabel,
    query: opts.query,
    filters: opts.boolean
      ? {
          field: opts.boolean.field ?? "title",
          sort: opts.boolean.sort ?? "cited_by_count",
          limit: String(opts.boolean.limit ?? 200),
          ...(opts.boolean.fromDate ? { from_date: opts.boolean.fromDate } : {}),
          request: openAlexBooleanUrl(opts.query, opts.boolean.limit ?? 200, opts.boolean),
        }
      : opts.filters,
    records_returned: results.length,
    duplicates_removed: duplicates,
    new_records_added: addedIds.length,
    notes:
      opts.notes ??
      `Matched ${duplicates} existing corpus works; ${queuedForScreening} new candidates queued for T/A screening, ${autoExcluded} auto-excluded, ${missingAbstract} without an abstract (not screened).`,
  };

  appendSearchRun(run);
  const allHits = loadSearchRunHits();
  allHits[runId] = runHits;
  saveSearchRunHits(allHits);
  if (screeningDirty) saveScreeningLog(screening);
  if (opts.ingest || duplicates > 0) {
    savePapers(papers);
    if (!opts.skipRebuild) rebuildSqliteIndex();
  }

  return { run, returned: results.length, duplicates, matchedIds, addedIds, queuedForScreening, autoExcluded, missingAbstract };
}

export async function runLoggedExpand(opts: {
  paperId: string;
  direction: "forward" | "backward" | "both";
  lensId?: string;
  limit?: number;
  ingest?: boolean;
}): Promise<{
  run: SearchRun;
  returnedDois: number;
  duplicates: number;
  addedIds: string[];
}> {
  const papers = loadPapers();
  const seed = papers.find((p) => p.id === opts.paperId);
  if (!seed) throw new Error(`Seed paper not found: ${opts.paperId}`);
  if (!seed.doi || seed.doi.startsWith("10.48550/")) {
    throw new Error(`Seed paper ${opts.paperId} needs a published DOI for OpenCitations expansion.`);
  }

  const limit = opts.limit ?? 15;
  const targetList: Array<{ doi: string; dir: "forward" | "backward" }> = [];
  if (opts.direction === "forward" || opts.direction === "both") {
    const fwd = await openCitationsForward(seed.doi, limit);
    for (const d of fwd) targetList.push({ doi: d, dir: "forward" });
  }
  if (opts.direction === "backward" || opts.direction === "both") {
    const bwd = await openCitationsBackward(seed.doi, limit);
    for (const d of bwd) targetList.push({ doi: d, dir: "backward" });
  }

  const byDoi = new Map<string, Paper>();
  const existingIds = new Set<string>();
  for (const p of papers) {
    existingIds.add(p.id);
    if (p.doi) byDoi.set(p.doi.toLowerCase(), p);
  }
  const edges = loadEdges();
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const runId = makeRunId(`cite-${opts.direction}`);

  let duplicates = 0;
  const addedIds: string[] = [];

  for (const item of targetList) {
    const cleanDoi = normalizeDoi(item.doi);
    if (!cleanDoi) continue;
    let target = byDoi.get(cleanDoi);
    if (target) {
      duplicates++;
      target.discovery_events = target.discovery_events || [];
      if (!target.discovery_events.some((e) => e.run_id === runId)) {
        target.discovery_events.push({
          run_id: runId,
          date: today,
          method: item.dir === "forward" ? "citation_forward" : "citation_backward",
          source: "OpenCitations",
          parent_paper_id: seed.id,
          note: `${item.dir === "forward" ? "Cites" : "Cited by"} ${seed.id} (verified via OpenCitations).`,
        });
      }
    } else if (opts.ingest) {
      const meta = await crossrefByDoi(cleanDoi);
      await sleep(100);
      if (!meta) continue;
      let id = slugifyCitekey(meta.authors, meta.year, meta.title);
      let n = 2;
      while (existingIds.has(id)) id = `${slugifyCitekey(meta.authors, meta.year, meta.title)}_${n++}`;
      existingIds.add(id);

      target = {
        id,
        work_type: "paper",
        title: meta.title,
        authors: meta.authors,
        year: meta.year,
        venue: meta.venue,
        doi: cleanDoi,
        discipline: seed.discipline,
        version_status: "paywalled",
        read_depth: "abstract_only",
        reading_tier: "unscreened",
        lenses: opts.lensId ? [{ lens_id: opts.lensId }] : seed.lenses.slice(0, 1),
        tags: [`snowballed-${item.dir}`],
        abstract: meta.abstract,
        url: meta.url,
        citation_count: meta.citation_count,
        sources: [`opencitations:${item.dir}`],
        discovery_events: [
          {
            run_id: runId,
            date: today,
            method: item.dir === "forward" ? "citation_forward" : "citation_backward",
            source: "OpenCitations + Crossref",
            parent_paper_id: seed.id,
            note: `${item.dir === "forward" ? "Descendant citing" : "Ancestor cited by"} ${seed.authors[0] ?? seed.id} (${seed.year ?? ""}).`,
          },
        ],
        created_at: now,
        updated_at: now,
      };
      papers.push(target);
      byDoi.set(cleanDoi, target);
      addedIds.push(id);
    }

    if (target && target.id !== seed.id) {
      const edge: Edge =
        item.dir === "forward"
          ? { source_id: target.id, target_id: seed.id, edge_type: "cites", origin: "opencitations" }
          : { source_id: seed.id, target_id: target.id, edge_type: "cites", origin: "opencitations" };
      if (!edges.some((e) => e.source_id === edge.source_id && e.target_id === edge.target_id && e.edge_type === edge.edge_type)) {
        edges.push(edge);
      }
    }
  }

  const run: SearchRun = {
    id: runId,
    date: today,
    lens_id: opts.lensId ?? seed.lenses[0]?.lens_id,
    channel: "citation_snowball",
    source: "OpenCitations + Crossref",
    query: `${opts.direction} citation expansion from ${seed.id} (doi:${seed.doi})`,
    records_returned: targetList.length,
    duplicates_removed: duplicates,
    new_records_added: addedIds.length,
    parent_paper_ids: [seed.id],
  };

  appendSearchRun(run);
  savePapers(papers);
  saveEdges(edges);
  rebuildSqliteIndex();

  return { run, returnedDois: targetList.length, duplicates, addedIds };
}

export function runCitationChainTrace(maxHops = 2): {
  dbSeeds: number;
  hop1Verified: number;
  hop2Verified: number;
  runsCreated: string[];
} {
  const papers = loadPapers();
  const edges = loadEdges().filter(
    (e) =>
      e.edge_type === "cites" &&
      (e.origin === "pdf_extracted" ||
        e.origin === "crossref" ||
        e.origin === "opencitations" ||
        e.origin === "openalex" ||
        e.origin === "s2")
  );
  const byId = new Map(papers.map((p) => [p.id, p]));
  const today = new Date().toISOString().slice(0, 10);
  const runsCreated: string[] = [];

  const isDbVerified = (p: Paper) =>
    (p.discovery_events ?? []).some((e) => e.method === "database_search" || e.method === "counter_hypothesis");

  let frontier = new Set<string>(papers.filter(isDbVerified).map((p) => p.id));
  const dbSeeds = frontier.size;
  const visited = new Set<string>(frontier);
  const counts: number[] = [];

  for (let hop = 1; hop <= maxHops; hop++) {
    const runId = `run-${today.replace(/-/g, "")}-prisma-cite-hop${hop}`;
    const nextFrontier = new Set<string>();
    const parentsUsed = new Set<string>();
    let edgesTraversed = 0;

    for (const e of edges) {
      if (frontier.has(e.source_id) && !visited.has(e.target_id)) {
        const target = byId.get(e.target_id);
        if (target) {
          edgesTraversed++;
          target.discovery_events = target.discovery_events || [];
          if (!target.discovery_events.some((ev) => ev.run_id === runId && ev.parent_paper_id === e.source_id)) {
            target.discovery_events.push({
              run_id: runId,
              date: today,
              method: "citation_backward",
              source: `Citation Graph (${e.origin})`,
              parent_paper_id: e.source_id,
              note: `Hop-${hop} backward citation from PRISMA-verified work ${e.source_id}.`,
            });
          }
          parentsUsed.add(e.source_id);
          nextFrontier.add(e.target_id);
        }
      }
      if (frontier.has(e.target_id) && !visited.has(e.source_id)) {
        const source = byId.get(e.source_id);
        if (source) {
          edgesTraversed++;
          source.discovery_events = source.discovery_events || [];
          if (!source.discovery_events.some((ev) => ev.run_id === runId && ev.parent_paper_id === e.target_id)) {
            source.discovery_events.push({
              run_id: runId,
              date: today,
              method: "citation_forward",
              source: `Citation Graph (${e.origin})`,
              parent_paper_id: e.target_id,
              note: `Hop-${hop} forward citation of PRISMA-verified work ${e.target_id}.`,
            });
          }
          parentsUsed.add(e.target_id);
          nextFrontier.add(e.source_id);
        }
      }
    }

    counts.push(nextFrontier.size);
    if (nextFrontier.size > 0) {
      const existingRuns = loadSearchRuns();
      const runObj: SearchRun = {
        id: runId,
        date: today,
        channel: "citation_snowball",
        source: "Verified Citation Graph (Crossref + OpenCitations + PDF refs)",
        query: `Hop-${hop} forward/backward citation trace from ${parentsUsed.size} PRISMA-verified seed papers`,
        records_returned: edgesTraversed,
        duplicates_removed: nextFrontier.size,
        new_records_added: 0,
        parent_paper_ids: [...parentsUsed].slice(0, 30),
        notes: `Traced ${nextFrontier.size} corpus works via hop-${hop} verifiable citation edges from DB-verified seeds.`,
      };
      const filtered = existingRuns.filter((r) => r.id !== runId);
      filtered.push(runObj);
      saveSearchRuns(filtered);
      runsCreated.push(runId);
    }

    for (const id of nextFrontier) visited.add(id);
    frontier = nextFrontier;
  }

  savePapers(papers);
  rebuildSqliteIndex();
  return {
    dbSeeds,
    hop1Verified: counts[0] ?? 0,
    hop2Verified: counts[1] ?? 0,
    runsCreated,
  };
}

export async function runPrismaSweep(opts: {
  lensId?: string;
  limitPerQuery?: number;
  sourceOverride?: SearchSourceName[];
}): Promise<{
  queriesExecuted: number;
  totalReturned: number;
  uniqueCorpusVerifiedByDb: number;
  newCandidatesQueued: number;
  autoExcluded: number;
  citationTrace: ReturnType<typeof runCitationChainTrace>;
  summary: PrismaSummary["provenance_audit"];
}> {
  const lenses = loadLenses().filter((l) => !opts.lensId || l.id === opts.lensId);
  const limit = opts.limitPerQuery ?? 15;
  const sourcesByLens: Record<string, SearchSourceName[]> = {
    "aied-teaching-relational": ["eric", "crossref"],
    "cogpsy-metacognition": ["crossref", "arxiv"],
    "hci-offloading-reliance": ["crossref", "arxiv"],
    "nlp-behavior-alignment": ["arxiv", "crossref"],
  };

  let queriesExecuted = 0;
  let totalReturned = 0;
  let newCandidatesQueued = 0;
  let autoExcluded = 0;
  const matchedSet = new Set<string>();

  for (const lens of lenses) {
    const sources = opts.sourceOverride?.length ? opts.sourceOverride : sourcesByLens[lens.id] ?? ["crossref", "arxiv"];
    const jobs: Array<{ query: string; channel: SearchChannel }> = [
      ...lens.seed_queries.map((q) => ({ query: q, channel: "database_search" as const })),
      ...lens.counter_hypothesis_queries.map((q) => ({ query: q, channel: "counter_hypothesis" as const })),
    ];

    for (const job of jobs) {
      queriesExecuted++;
      const res = await runLoggedSearch({
        query: job.query,
        source: sources,
        lensId: lens.id,
        channel: job.channel,
        limit,
        ingest: false,
        skipRebuild: true,
      });
      totalReturned += res.returned;
      newCandidatesQueued += res.queuedForScreening;
      autoExcluded += res.autoExcluded;
      for (const id of res.matchedIds) matchedSet.add(id);
      process.stderr.write(
        `[prisma-sweep ${queriesExecuted}] ${lens.id} (${job.channel}) "${job.query.slice(0, 42)}..." -> ret:${res.returned} matched:${res.duplicates} maybe:+${res.queuedForScreening}\n`
      );
      await sleep(250);
    }
  }

  // Before anything is counted: look up the abstracts the search APIs omitted, so that records are
  // screened on title + abstract and only the truly abstract-less ones stay "needs_abstract".
  try {
    const { runAbstractBackfill } = await import("./abstracts.ts");
    const filled = await runAbstractBackfill();
    process.stderr.write(`[abstracts] recovered ${filled.recovered.screening_records} abstracts; outcomes now ${JSON.stringify(filled.policy.outcomes)}\n`);
  } catch (err) {
    process.stderr.write(`[abstracts] backfill failed (${err instanceof Error ? err.message : String(err)}); run 'lit abstracts backfill' to retry\n`);
  }

  const citationTrace = runCitationChainTrace(2);
  const summary = computePrismaSummary().provenance_audit;

  return {
    queriesExecuted,
    totalReturned,
    uniqueCorpusVerifiedByDb: matchedSet.size,
    newCandidatesQueued,
    autoExcluded,
    citationTrace,
    summary,
  };
}

export interface PrismaProtocolFile {
  protocol_version: string;
  title: string;
  limit_per_source?: number;
  citation_snowball_hops?: number;
  searches: Array<{
    id: string;
    lens_id: string;
    channel: "database_search" | "counter_hypothesis";
    sources: SearchSourceName[];
    query: string;
    rationale?: string;
    /** When set, the query is a Boolean expression run against OpenAlex alone (see BooleanStrategy). */
    boolean?: { field?: "title" | "title_and_abstract"; sort?: "cited_by_count" | "relevance"; limit?: number; from_date?: string };
    /**
     * Known-item lookup: these OpenAlex work ids are fetched exactly (no query is run), for example the
     * recent works of authors already in the catalogue (author snowballing). `query` then describes how
     * the list was built, and the exact request is stored on the run.
     */
    openalex_ids?: string[];
  }>;
}

type ProtocolSearch = PrismaProtocolFile["searches"][number];

/** Run one protocol entry as a logged search (shared by run-protocol and run-entries). */
async function runProtocolEntry(s: ProtocolSearch, runId: string, limit: number) {
  if (s.openalex_ids?.length) {
    const { openAlexBatchById } = await import("./apis/clients.ts");
    const works = await openAlexBatchById(s.openalex_ids);
    return runLoggedSearch({
      runId,
      query: s.query,
      source: "openalex",
      prefetched: [works],
      lensId: s.lens_id,
      channel: s.channel,
      limit: s.openalex_ids.length,
      ingest: false,
      notes: s.rationale,
      skipRebuild: true,
      filters: { known_items: "openalex_ids", count: String(s.openalex_ids.length), request: `https://api.openalex.org/works?filter=openalex_id:${s.openalex_ids.join("|")}` },
    });
  }
  return runLoggedSearch({
    runId,
    query: s.query,
    // "s2" is the old name for Semantic Scholar; older protocol files still use it.
    source: s.sources.map((x) => ((x as string) === "s2" ? "semantic-scholar" : x)),
    boolean: s.boolean ? { field: s.boolean.field, sort: s.boolean.sort, limit: s.boolean.limit, fromDate: s.boolean.from_date } : undefined,
    lensId: s.lens_id,
    channel: s.channel,
    limit,
    ingest: false,
    notes: s.rationale,
    skipRebuild: true,
  });
}

/**
 * Run only the named protocol entries (for example newly added S78 to S83), without the reset, the
 * citation trace or the Other Methods pass of run-protocol. Run `lit abstracts backfill` afterwards.
 */
export async function runProtocolEntries(ids: string[], opts: { protocolPath?: string } = {}) {
  const protocolPath = opts.protocolPath || path.join(PATHS.researchDir, "prisma_protocol.json");
  const protocol = JSON.parse(fs.readFileSync(protocolPath, "utf8")) as PrismaProtocolFile;
  const dateCompact = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const limit = protocol.limit_per_source ?? 25;
  const out: Array<{ id: string; run_id: string; returned: number; duplicates: number; queued: number; auto_excluded: number; missing_abstract: number }> = [];
  for (const id of ids) {
    const s = protocol.searches.find((x) => x.id === id);
    if (!s) throw new Error(`${id} is not in ${protocolPath}`);
    const runId = `${s.id}-${dateCompact}`;
    const res = await runProtocolEntry(s, runId, limit);
    out.push({ id, run_id: runId, returned: res.returned, duplicates: res.duplicates, queued: res.queuedForScreening, auto_excluded: res.autoExcluded, missing_abstract: res.missingAbstract });
    process.stderr.write(`[prisma-entry ${id}] -> ret:${res.returned} matched:${res.duplicates} maybe:+${res.queuedForScreening}\n`);
    await sleep(180);
  }
  rebuildSqliteIndex();
  return out;
}

function isProtocolOwnedRunId(runId: string, protocolSearchIds: Set<string>): boolean {
  if (/^OM[1-4]-/.test(runId)) return true;
  if (/^run-\d{8}-prisma-cite-hop\d+$/.test(runId)) return true;
  for (const id of protocolSearchIds) {
    if (runId === id || runId.startsWith(`${id}-`)) return true;
  }
  return false;
}

export async function runPrismaProtocol(opts: { protocolPath?: string; cleanReset?: boolean } = {}): Promise<{
  protocolVersion: string;
  queriesExecuted: number;
  totalReturned: number;
  uniqueCorpusVerifiedByDb: number;
  newCandidatesQueued: number;
  autoExcluded: number;
  citationTrace: ReturnType<typeof runCitationChainTrace>;
  summary: PrismaSummary["provenance_audit"];
  lensRecall: Array<{ lens_id: string; recall_pct: number; verified_db: number; verified_citation: number; unverified: number }>;
}> {
  const protocolPath = opts.protocolPath || path.join(PATHS.researchDir, "prisma_protocol.json");
  if (!fs.existsSync(protocolPath)) {
    throw new Error(`PRISMA-S protocol file not found: ${protocolPath}`);
  }
  const protocol = JSON.parse(fs.readFileSync(protocolPath, "utf8")) as PrismaProtocolFile;
  const today = new Date().toISOString().slice(0, 10);
  const dateCompact = today.replace(/-/g, "");
  const limit = protocol.limit_per_source ?? 25;

  if (opts.cleanReset !== false) {
    // Reset only the runs owned by the protocol entries being re-run (plus citation hops and
    // Other-Methods buckets regenerated below). Site-submitted `run-*` searches and any other runs
    // not owned by the protocol entries — along with their hits, screening records, and discovery
    // events — are strictly preserved.
    const protocolIds = new Set(protocol.searches.map((s) => s.id));
    const isResetRun = (runId: string) => isProtocolOwnedRunId(runId, protocolIds);

    const papers = loadPapers();
    for (const p of papers) {
      p.discovery_events = (p.discovery_events ?? []).filter((ev) => !isResetRun(ev.run_id));
    }
    savePapers(papers);
    saveSearchRuns(loadSearchRuns().filter((r) => !isResetRun(r.id)));
    const keptHits: Record<string, SearchRunHit[]> = {};
    for (const [runId, hits] of Object.entries(loadSearchRunHits())) {
      if (!isResetRun(runId)) keptHits[runId] = hits;
    }
    saveSearchRunHits(keptHits);
    const keptScreeningIds = new Set<string>();
    for (const hits of Object.values(keptHits)) {
      for (const h of hits) if (h.screening_id) keptScreeningIds.add(h.screening_id);
    }
    // Keep historical related-work screening, human decisions, and records belonging to preserved runs.
    const existingScreening = loadScreeningLog().filter(
      (s) => s.decided_by === "human_verified" || !isResetRun(s.run_id) || keptScreeningIds.has(s.id)
    );
    saveScreeningLog(existingScreening);
  }

  let queriesExecuted = 0;
  let totalReturned = 0;
  let newCandidatesQueued = 0;
  let autoExcluded = 0;
  const matchedSet = new Set<string>();

  for (const s of protocol.searches) {
    queriesExecuted++;
    const runId = `${s.id}-${dateCompact}`;
    const res = await runProtocolEntry(s, runId, limit);
    totalReturned += res.returned;
    newCandidatesQueued += res.queuedForScreening;
    autoExcluded += res.autoExcluded;
    for (const id of res.matchedIds) matchedSet.add(id);
    process.stderr.write(
      `[prisma-protocol ${s.id}/${protocol.searches.length}] ${s.lens_id} (${s.boolean ? "openalex boolean" : s.sources.join("+")}) "${s.query}" -> ret:${res.returned} matched:${res.duplicates} maybe:+${res.queuedForScreening}\n`
    );
    await sleep(180);
  }

  // Before anything is counted: look up the abstracts the search APIs omitted, so that records are
  // screened on title + abstract and only the truly abstract-less ones stay "needs_abstract".
  try {
    const { runAbstractBackfill } = await import("./abstracts.ts");
    const filled = await runAbstractBackfill();
    process.stderr.write(`[abstracts] recovered ${filled.recovered.screening_records} abstracts; outcomes now ${JSON.stringify(filled.policy.outcomes)}\n`);
  } catch (err) {
    process.stderr.write(`[abstracts] backfill failed (${err instanceof Error ? err.message : String(err)}); run 'lit abstracts backfill' to retry\n`);
  }

  // Theses, books and reports have no reference list in the citation indexes: read it from their
  // own Markdown first, so they have edges for the trace to follow.
  try {
    const { extractMarkdownCitations } = await import("./localRefs.ts");
    const local = extractMarkdownCitations();
    process.stderr.write(`[refs] ${local.works_read} works read from Markdown, ${local.edges_added} new citation edges\n`);
  } catch (err) {
    process.stderr.write(`[refs] reference extraction failed (${err instanceof Error ? err.message : String(err)}); run 'lit refs from-markdown' to retry\n`);
  }

  // Run verifiable 1..N hop citation chasing strictly from DB-verified seeds
  const citationTrace = runCitationChainTrace(protocol.citation_snowball_hops ?? 2);

  // Honestly classify any remaining unreached corpus works under PRISMA 2020 "Other Methods"
  // (split by concrete reason: foundational books/theses, grey lit/policy, unindexed 2026 preprints, or expert hand-search)
  const papers = loadPapers();
  const runs = loadSearchRuns();
  const otherBuckets: Record<
    string,
    { id: string; source: string; query: string; notes: string; count: number }
  > = {
    books_theses: {
      id: `OM1-books-theses-${dateCompact}`,
      source: "Other Methods: Foundational Books & PhD Theses",
      query: "Monographs, foundational books & doctoral theses outside journal/proceedings APIs",
      notes: "PRISMA 2020 right-hand column: foundational theory monographs and dissertations.",
      count: 0,
    },
    grey_lit: {
      id: `OM2-grey-policy-${dateCompact}`,
      source: "Other Methods: Grey Literature, Lab Reports & Policy",
      query: "Industry lab reports (Anthropic/DeepMind/OpenAI), UNESCO/EEF policy briefs & legal cases",
      notes: "PRISMA 2020 right-hand column: non-indexed grey literature and policy documents.",
      count: 0,
    },
    recent_preprints: {
      id: `OM3-recent-2026-${dateCompact}`,
      source: "Other Methods: 2026 Preprints & Emerging Work (Pre-Indexing)",
      query: "Recent 2025-2026 preprints/working papers not yet indexed or cited in OpenAlex/Crossref",
      notes: "PRISMA 2020 right-hand column: emerging 2026 work tracked prior to database indexing.",
      count: 0,
    },
    expert_hand: {
      id: `OM4-expert-handsearch-${dateCompact}`,
      source: "Other Methods: Known Items Not Retrieved by a Protocol Query",
      query: `Indexed papers and chapters not retrieved by S01–S${String(protocol.searches.length).padStart(2, "0")} or C1–C2 (added by hand from curated lists)`,
      notes: "Audit gap: works outside the cut-off of every protocol query and without a citation link to a retrieved work.",
      count: 0,
    },
  };

  for (const p of papers) {
    if ((p.discovery_events ?? []).length > 0) continue;
    let bucketKey: keyof typeof otherBuckets = "expert_hand";
    if (p.work_type === "book" || p.work_type === "thesis") {
      bucketKey = "books_theses";
    } else if (
      p.work_type === "tech_report" ||
      p.work_type === "policy" ||
      /anthropic|deepmind|openai|unesco|eef|gallup|court|policy|report/i.test(p.venue || "")
    ) {
      bucketKey = "grey_lit";
    } else if ((p.year && p.year >= 2026) || (!p.doi && !p.openalex_id && p.year === 2025)) {
      bucketKey = "recent_preprints";
    }
    const b = otherBuckets[bucketKey];
    b.count++;
    p.discovery_events = [
      {
        run_id: b.id,
        date: today,
        method: "hand_search",
        source: b.source,
        note: b.notes,
      },
    ];
  }

  for (const b of Object.values(otherBuckets)) {
    if (b.count > 0) {
      runs.push({
        id: b.id,
        date: today,
        channel: "hand_import",
        source: b.source,
        query: b.query,
        records_returned: b.count,
        duplicates_removed: 0,
        new_records_added: b.count,
        notes: b.notes,
      });
    }
  }

  savePapers(papers);
  saveSearchRuns(runs);
  rebuildSqliteIndex();
  const fullSummary = exportPrismaReport();

  return {
    protocolVersion: protocol.protocol_version,
    queriesExecuted,
    totalReturned,
    uniqueCorpusVerifiedByDb: matchedSet.size,
    newCandidatesQueued,
    autoExcluded,
    citationTrace,
    summary: fullSummary.provenance_audit,
    lensRecall: fullSummary.coverage_matrix.map((c) => ({
      lens_id: c.lens_id,
      recall_pct: c.recall_pct,
      verified_db: c.verified_db,
      verified_citation: c.verified_citation,
      unverified: c.unverified_curated,
    })),
  };
}

export interface PrismaPendingCandidate {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  venue?: string;
  doi?: string;
  arxiv_id?: string;
  url?: string;
  abstract?: string;
  source: string;
  query: string;
  lens_id?: string;
  run_id: string;
  hit_count: number;
  citation_count?: number;
  date: string;
}

export interface PrismaSummary {
  generated_at: string;
  provenance_audit: {
    total_papers: number;
    database_verified: number;
    citation_verified: number;
    unverified_curated_only: number;
    verified_pct: number;
  };
  flow: {
    databases: {
      runs: number;
      records_identified: number;
      duplicates_removed: number;
      new_records_added: number;
    };
    other_methods: {
      runs: number;
      citation_snowball_records: number;
      hand_and_curated_records: number;
      duplicates_removed: number;
    };
    screening: {
      records_screened_logged: number;
      records_excluded: number;
      records_included_ta: number;
      records_pending_human: number;
      /** No usable abstract could be found, so no relevance decision was made (the owner's fetch list). */
      records_missing_abstract: number;
      exclusions_by_reason: Record<string, number>;
    };
    retrieval: {
      reports_sought: number;
      reports_retrieved_fulltext: number;
      reports_not_retrieved_total: number;
      not_retrieved_in_zotero_cloud: number;
      not_retrieved_oa_available: number;
      not_retrieved_paywalled_or_unlinked: number;
    };
    synthesis: {
      full_text_ingested: number;
      sam_read_verified: number;
      agent_extracted_cards: number;
      full_text_unread: number;
    };
  };
  coverage_matrix: Array<{
    lens_id: string;
    lens_name: string;
    discipline: string;
    total_papers: number;
    full_text_papers: number;
    verified_db: number;
    verified_citation: number;
    unverified_curated: number;
    recall_pct: number;
    database_runs: number;
    citation_runs: number;
    counter_hypothesis_runs: number;
    databases_used: string[];
    last_searched?: string;
    gaps: string[];
  }>;
  pending_candidates: PrismaPendingCandidate[];
  runs: SearchRun[];
}

export function computePrismaSummary(): PrismaSummary {
  const papers = loadPapers();
  const runs = loadSearchRuns();
  const screening = loadScreeningLog();
  const lenses = loadLenses();

  const dbRuns = runs.filter((r) => r.channel === "database_search" || r.channel === "counter_hypothesis");
  const citeRuns = runs.filter((r) => r.channel === "citation_snowball");
  const handRuns = runs.filter((r) => r.channel === "hand_import");

  const exclByReason: Record<string, number> = {};
  let excludedCount = 0;
  let includedTa = 0;
  let pendingHuman = 0;
  let missingAbstractCount = 0;
  const pendingList: PrismaPendingCandidate[] = [];

  for (const s of screening) {
    if (s.decision === "exclude") {
      excludedCount++;
      const r: ExclusionReason = s.reason || "other";
      exclByReason[r] = (exclByReason[r] || 0) + 1;
    } else if (s.decision === "include") {
      includedTa++;
    } else if (s.decision === "needs_abstract") {
      missingAbstractCount++;
    } else if (s.decision === "maybe") {
      pendingHuman++;
      pendingList.push({
        id: s.id,
        title: s.title,
        authors: s.authors ?? [],
        year: s.year ?? null,
        venue: s.venue,
        doi: s.doi,
        arxiv_id: s.arxiv_id,
        url: s.url,
        abstract: s.abstract,
        source: s.source ?? "API",
        query: s.query ?? "",
        lens_id: s.lens_id,
        run_id: s.run_id,
        hit_count: s.hit_count ?? 1,
        citation_count: s.citation_count,
        date: s.date,
      });
    }
  }

  pendingList.sort(
    (a, b) =>
      b.hit_count - a.hit_count ||
      (b.citation_count ?? 0) - (a.citation_count ?? 0) ||
      (b.year ?? 0) - (a.year ?? 0)
  );

  let dbVerified = 0;
  let citeVerified = 0;
  let unverifiedCurated = 0;
  for (const p of papers) {
    const cls = classifyPaperVerification(p);
    if (cls === "database_verified") dbVerified++;
    else if (cls === "citation_verified") citeVerified++;
    else unverifiedCurated++;
  }
  const verifiedPct = papers.length > 0 ? Math.round(((dbVerified + citeVerified) / papers.length) * 100) : 0;

  const nonBooks = papers.filter((p) => p.work_type !== "book" && p.reading_tier !== "excluded");
  const retrieved = nonBooks.filter((p) => Boolean(p.markdown_path));
  const notRetrieved = nonBooks.filter((p) => !p.markdown_path);
  const inZoteroCloud = notRetrieved.filter((p) => p.zotero_status === "in_zotero_pdf").length;
  const oaAvailable = notRetrieved.filter(
    (p) => p.zotero_status !== "in_zotero_pdf" && Boolean(p.oa_pdf_url || p.arxiv_id)
  ).length;
  const paywalledOther = notRetrieved.length - inZoteroCloud - oaAvailable;

  const samRead = papers.filter((p) => p.read_depth === "human_read_deep" || p.read_depth === "human_skimmed").length;
  const fullTextUnread = papers.filter((p) => p.read_depth === "fulltext_unread").length;
  const cardFiles = fs.existsSync(PATHS.cardsDir)
    ? fs.readdirSync(PATHS.cardsDir).filter((f) => f.endsWith(".json")).length
    : 0;

  const coverage_matrix = lenses.map((lens) => {
    const lp = papers.filter((p) => p.lenses.some((l) => l.lens_id === lens.id));
    const lRuns = runs.filter((r) => r.lens_id === lens.id);
    const dbCount = lRuns.filter((r) => r.channel === "database_search").length;
    const citeCount = lRuns.filter((r) => r.channel === "citation_snowball").length;
    const counterCount = lRuns.filter((r) => r.channel === "counter_hypothesis").length;
    const dbs = [...new Set(lRuns.filter((r) => r.channel !== "hand_import").map((r) => r.source))];
    const last = lRuns.map((r) => r.date).sort().pop();

    let vDb = 0;
    let vCite = 0;
    let vUnv = 0;
    for (const p of lp) {
      const cls = classifyPaperVerification(p);
      if (cls === "database_verified") vDb++;
      else if (cls === "citation_verified") vCite++;
      else vUnv++;
    }
    const recallPct = lp.length > 0 ? Math.round(((vDb + vCite) / lp.length) * 100) : 0;

    const gaps: string[] = [];
    if (dbCount === 0) gaps.push("No formal database search logged yet");
    if (citeCount === 0 && vCite === 0) gaps.push("No logged forward/backward citation snowball run");
    if (counterCount === 0) gaps.push("No counter-hypothesis / steelman search run");
    if (lens.id === "aied-teaching-relational" && !dbs.some((d) => /eric/i.test(d))) {
      gaps.push("ERIC Education database not yet queried");
    }
    if (vUnv > 0 && recallPct < 60) {
      gaps.push(`${vUnv} works still unverified (${recallPct}% PRISMA recall) — refine queries or add OpenAlex`);
    }
    return {
      lens_id: lens.id,
      lens_name: lens.name,
      discipline: lens.discipline,
      total_papers: lp.length,
      full_text_papers: lp.filter((p) => Boolean(p.markdown_path)).length,
      verified_db: vDb,
      verified_citation: vCite,
      unverified_curated: vUnv,
      recall_pct: recallPct,
      database_runs: dbCount,
      citation_runs: citeCount,
      counter_hypothesis_runs: counterCount,
      databases_used: dbs,
      last_searched: last,
      gaps,
    };
  });

  const allRunHits = buildAllSearchRunHits();
  const enrichedRuns: SearchRun[] = [...runs]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => {
      const h = allRunHits[r.id] ?? [];
      return {
        ...r,
        hit_counts: {
          in_corpus: h.filter((x) => x.status === "in_corpus").length,
          candidate: h.filter((x) => x.status === "candidate").length,
          rejected: h.filter((x) => x.status === "rejected").length,
          needs_abstract: h.filter((x) => x.status === "needs_abstract").length,
        },
      };
    });

  return {
    generated_at: new Date().toISOString(),
    provenance_audit: {
      total_papers: papers.length,
      database_verified: dbVerified,
      citation_verified: citeVerified,
      unverified_curated_only: unverifiedCurated,
      verified_pct: verifiedPct,
    },
    flow: {
      databases: {
        runs: dbRuns.length,
        records_identified: dbRuns.reduce((s, r) => s + r.records_returned, 0),
        duplicates_removed: dbRuns.reduce((s, r) => s + r.duplicates_removed, 0),
        new_records_added: dbRuns.reduce((s, r) => s + r.new_records_added, 0),
      },
      other_methods: {
        runs: citeRuns.length + handRuns.length,
        citation_snowball_records: citeRuns.reduce((s, r) => s + r.records_returned, 0),
        hand_and_curated_records: handRuns.reduce((s, r) => s + r.records_returned, 0),
        duplicates_removed: [...citeRuns, ...handRuns].reduce((s, r) => s + r.duplicates_removed, 0),
      },
      screening: {
        records_screened_logged: screening.length,
        records_excluded: excludedCount,
        records_included_ta: includedTa,
        records_pending_human: pendingHuman,
        records_missing_abstract: missingAbstractCount,
        exclusions_by_reason: exclByReason,
      },
      retrieval: {
        reports_sought: nonBooks.length,
        reports_retrieved_fulltext: retrieved.length,
        reports_not_retrieved_total: notRetrieved.length,
        not_retrieved_in_zotero_cloud: inZoteroCloud,
        not_retrieved_oa_available: oaAvailable,
        not_retrieved_paywalled_or_unlinked: paywalledOther,
      },
      synthesis: {
        full_text_ingested: papers.filter((p) => Boolean(p.markdown_path)).length,
        sam_read_verified: samRead,
        agent_extracted_cards: cardFiles,
        full_text_unread: fullTextUnread,
      },
    },
    coverage_matrix,
    pending_candidates: pendingList.slice(0, 60),
    runs: enrichedRuns,
  };
}

export function buildAllSearchRunHits(): Record<string, SearchRunHit[]> {
  const papers = loadPapers();
  const byId = new Map(papers.map((p) => [p.id, p]));
  const runs = loadSearchRuns();
  const hitsMap = loadSearchRunHits();
  const out: Record<string, SearchRunHit[]> = {};

  for (const r of runs) {
    if (hitsMap[r.id]?.length) {
      out[r.id] = hitsMap[r.id].map((h) => {
        const p = h.paper_id ? byId.get(h.paper_id) : undefined;
        const authors = normalizeAuthors(h.authors);
        if (!p) return { ...h, authors };
        return {
          ...h,
          authors,
          abstract: h.abstract && !extendsAbstract(h.abstract, p.abstract) ? h.abstract : storedAbstract(p.abstract),
          notes: h.notes || p.notes?.slice(0, 900),
          work_type: h.work_type || p.work_type,
          doi: h.doi || p.doi,
          openalex_id: h.openalex_id || p.openalex_id,
          s2_id: h.s2_id || p.s2_id,
          arxiv_id: h.arxiv_id || p.arxiv_id,
          oa_pdf_url: h.oa_pdf_url || p.oa_pdf_url,
          citation_count: h.citation_count ?? p.citation_count,
        };
      });
      continue;
    }
    const linkedPapers = papers.filter((p) => (p.discovery_events ?? []).some((e) => e.run_id === r.id));
    out[r.id] = linkedPapers.map((p, idx) => {
      const ev = (p.discovery_events ?? []).find((e) => e.run_id === r.id);
      return {
        rank: idx + 1,
        status: "in_corpus",
        match_via: ev?.parent_paper_id ? `Citation from ${ev.parent_paper_id}` : ev?.method ?? "corpus",
        paper_id: p.id,
        source: ev?.source ?? r.source,
        title: p.title,
        authors: p.authors.slice(0, 8),
        year: p.year,
        venue: p.venue,
        doi: p.doi,
        openalex_id: p.openalex_id,
        s2_id: p.s2_id,
        arxiv_id: p.arxiv_id,
        eric_id: p.eric_id,
        oa_pdf_url: p.oa_pdf_url,
        url: p.url,
        citation_count: p.citation_count,
        abstract: storedAbstract(p.abstract),
        notes: p.notes?.slice(0, 900),
        work_type: p.work_type,
        rationale: ev?.note ?? r.notes,
      };
    });
  }
  return out;
}

export function exportPrismaReport(): PrismaSummary {
  const summary = computePrismaSummary();
  ensureDir(PATHS.researchDir);
  const f = summary.flow;
  const pa = summary.provenance_audit;

  const lines: string[] = [
    "# PRISMA 2020 & PRISMA-S Search Audit Report",
    "",
    `Generated: ${summary.generated_at.slice(0, 10)}`,
    "",
    "## 1. Corpus Provenance Verification (Gold-Standard Recall Audit)",
    "",
    "| Verification Status | Count | Share |",
    "| :--- | :---: | :---: |",
    `| **PRISMA Database-Search Verified** (retrieved by live PRISMA-S query) | ${pa.database_verified} | ${Math.round((pa.database_verified / Math.max(1, pa.total_papers)) * 100)}% |`,
    `| **PRISMA Citation-Chain Verified** (1–2 hop citation trace from DB-verified seeds) | ${pa.citation_verified} | ${Math.round((pa.citation_verified / Math.max(1, pa.total_papers)) * 100)}% |`,
    `| **Unverified (Curated / Hand-Import Only)** (not yet matched by formal search) | ${pa.unverified_curated_only} | ${Math.round((pa.unverified_curated_only / Math.max(1, pa.total_papers)) * 100)}% |`,
    `| **Total Tracked Corpus** | ${pa.total_papers} | **${pa.verified_pct}% verified** |`,
    "",
    "## 2. PRISMA 2020 Flow Summary",
    "",
    "| Stage | Metric | Count |",
    "| :--- | :--- | :---: |",
    `| **Identification (Databases)** | Formal database / counter-hypothesis runs | ${f.databases.runs} |`,
    `| | Records identified via database APIs | ${f.databases.records_identified} |`,
    `| | Corpus papers independently rediscovered (recall hits) | ${f.databases.duplicates_removed} |`,
    `| **Identification (Other Methods)** | Citation snowballing records (backward + forward) | ${f.other_methods.citation_snowball_records} |`,
    `| | Seed library, Zotero & curated map records | ${f.other_methods.hand_and_curated_records} |`,
    `| **Screening (Title & Abstract)** | Total logged screening decisions | ${f.screening.records_screened_logged} |`,
    `| | New candidates pending human T/A review | ${f.screening.records_pending_human} |`,
    `| | Records excluded at title/abstract (abstract in hand) | ${f.screening.records_excluded} |`,
    `| | Records with no abstract found: not screened, on the fetch list | ${f.screening.records_missing_abstract} |`,
    `| **Retrieval** | Reports sought for full-text retrieval (non-books) | ${f.retrieval.reports_sought} |`,
    `| | Reports retrieved & converted to Markdown | ${f.retrieval.reports_retrieved_fulltext} |`,
    `| | Not yet retrieved — **In Zotero Cloud (ready to pull)** | ${f.retrieval.not_retrieved_in_zotero_cloud} |`,
    `| | Not yet retrieved — **OA / arXiv available** | ${f.retrieval.not_retrieved_oa_available} |`,
    `| | Not yet retrieved — **Paywalled / search queue** | ${f.retrieval.not_retrieved_paywalled_or_unlinked} |`,
    `| **Synthesis & Provenance** | Read / Highlighted (human_skimmed + human_read_deep) | ${f.synthesis.sam_read_verified} |`,
    `| | Structured 5-Axis PaperCards extracted | ${f.synthesis.agent_extracted_cards} |`,
    "",
    "## 3. Lens × Channel Coverage & Recall Matrix",
    "",
    "| Lens | Papers (Full Text) | DB Verified | Cite Verified | Unverified | Recall | DB Runs | Counter-Hyp Runs | Missing / Gaps |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |",
  ];

  for (const c of summary.coverage_matrix) {
    lines.push(
      `| **${c.lens_id}** | ${c.total_papers} (${c.full_text_papers}) | ${c.verified_db} | ${c.verified_citation} | ${c.unverified_curated} | ${c.recall_pct}% | ${c.database_runs} | ${c.counter_hypothesis_runs} | ${c.gaps.length ? c.gaps.join("; ") : "✓ Verified"} |`
    );
  }

  if (summary.pending_candidates.length > 0) {
    lines.push(
      "",
      "## 4. Top New Candidates Discovered (Pending Human T/A Screening)",
      "",
      "| Hits | Year | Title | Source | Lens | DOI / Link |",
      "| :---: | :---: | :--- | :--- | :--- | :--- |"
    );
    for (const cand of summary.pending_candidates.slice(0, 30)) {
      const link = cand.doi ? `https://doi.org/${cand.doi}` : cand.url || "—";
      lines.push(
        `| ${cand.hit_count} | ${cand.year ?? "—"} | ${cand.title.replace(/\|/g, "/")} | ${cand.source} | ${cand.lens_id ?? "—"} | ${link} |`
      );
    }
  }

  lines.push(
    "",
    "## 5. PRISMA-S Search Run Log",
    "",
    "| Run ID | Date | Channel | Source | Lens | Query / Scope | Returned | Matched | Added |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :---: | :---: | :---: |"
  );

  for (const r of summary.runs) {
    lines.push(
      `| \`${r.id}\` | ${r.date} | \`${r.channel}\` | ${r.source} | ${r.lens_id ?? "—"} | ${r.query.replace(/\|/g, "/")} | ${r.records_returned} | ${r.duplicates_removed} | ${r.new_records_added} |`
    );
  }

  fs.writeFileSync(PATHS.prismaReportMd, lines.join("\n") + "\n", "utf8");
  return summary;
}
