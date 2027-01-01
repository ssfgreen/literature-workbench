import { CITED_RUN_PREFIX } from "@lit-workbench/core/citedWork";
import fs from "node:fs";
import { PATHS, normalizeDoi, slugifyCitekey } from "./config.ts";
import { disciplineFromVenue, reclassifyDisciplines } from "./discipline.ts";
import {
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
} from "./store.ts";
import { cachedFetchJson, sleep } from "./apis/http.ts";
import { loadEnv } from "./config.ts";
import { preScreenCandidate } from "./prisma.ts";
import { hasUsableAbstract, isMissingAbstract } from "@lit-workbench/core/abstractPolicy";
import { ZOTERO_SCREENING_RUN_ID, buildZoteroScreeningRunAndHits, writeZoteroScreeningRun } from "./zoteroScreening.ts";
import { RELEVANCE_WEIGHTS, scoreRelevance, tierFromScore, type RelevancePart, type RelevanceScore } from "./relevance.ts";
import type { DbClient, Statement } from "./db.ts";
import { backfillUnifiedWorks } from "./migrations.ts";
import { renameReadingListItems } from "./readingList.ts";
import { describeGuardedWrite, writeGuarded, type GuardedWrite } from "./guardedWrite.ts";
import type {
  Discipline,
  Edge,
  ExclusionReason,
  LensConfig,
  Paper,
  ReadingTier,
  ScreeningDecision,
  SearchRun,
  SearchRunHit,
} from "@lit-workbench/core/schema";

export { RELEVANCE_WEIGHTS, type RelevancePart, type RelevanceScore };

// ---------------------------------------------------------------------------
// Stage 2 -> 3 support: link and rank the screening candidates.
//
// A candidate is a record a protocol query returned that passed the automatic title/abstract
// pre-screen but is not in the catalogue yet (screening decision "maybe"). `linkCandidates` looks
// each one up in OpenAlex, reads its reference list, and works out how it connects to the included
// works; `applyCandidateDecisions` turns a human include/exclude decision into a catalogue record.
// ---------------------------------------------------------------------------

export interface CandidateLink {
  id: string;
  openalex_id?: string;
  /** Subject keywords OpenAlex assigns to the work. */
  keywords: string[];
  topic?: string;
  citation_count?: number;
  /** In-library ancestors: included works this candidate cites. */
  cites_included: string[];
  /** In-library descendants: included works that cite this candidate. */
  cited_by_included: string[];
  /** Other candidates this one cites (drawn in the graph, not scored). */
  cites_candidates: string[];
  /** The protocol queries that returned it, and which of their terms it matched. */
  found_by: Array<{ run_id: string; search_id: string; query: string; matched: string[] }>;
  matched_terms: { context: string[]; mechanism: string[] };
  relevance: RelevanceScore;
}

export interface CandidateLinksFile {
  generated_at: string;
  weights: typeof RELEVANCE_WEIGHTS;
  candidates: Record<string, CandidateLink>;
  /** OpenAlex subject keywords for the included works, so both stages can be filtered the same way. */
  paper_keywords?: Record<string, string[]>;
}

export function loadCandidateLinks(): CandidateLinksFile | null {
  if (!fs.existsSync(PATHS.candidateLinksJson)) return null;
  try {
    return JSON.parse(fs.readFileSync(PATHS.candidateLinksJson, "utf8")) as CandidateLinksFile;
  } catch {
    return null;
  }
}

interface OaRecord {
  id: string;
  doi?: string;
  cited_by_count?: number;
  referenced_works: string[];
  keywords: string[];
  topic?: string;
}

const OA_SELECT = "id,doi,cited_by_count,referenced_works,keywords,primary_topic";
const shortId = (u?: string) => (u ? u.replace("https://openalex.org/", "") : undefined);

async function fetchOpenAlexRecords(kind: "doi" | "openalex", values: string[]): Promise<OaRecord[]> {
  const { contactEmail } = loadEnv();
  const out: OaRecord[] = [];
  const chunkSize = 40;
  for (let i = 0; i < values.length; i += chunkSize) {
    const chunk = values.slice(i, i + chunkSize);
    const filter = kind === "doi" ? chunk.map((d) => `https://doi.org/${d}`).join("|") : chunk.join("|");
    const url = `https://api.openalex.org/works?filter=${kind}:${encodeURIComponent(filter)}&per-page=200&select=${OA_SELECT}&mailto=${encodeURIComponent(contactEmail)}`;
    const res = await cachedFetchJson<{
      results?: Array<{
        id?: string;
        doi?: string;
        cited_by_count?: number;
        referenced_works?: string[];
        keywords?: Array<{ display_name?: string }>;
        primary_topic?: { display_name?: string };
      }>;
    }>(url);
    for (const w of res.data?.results ?? []) {
      const id = shortId(w.id);
      if (!id) continue;
      out.push({
        id,
        doi: normalizeDoi(w.doi),
        cited_by_count: w.cited_by_count,
        referenced_works: (w.referenced_works ?? []).map((r) => shortId(r)!).filter(Boolean),
        keywords: (w.keywords ?? []).map((k) => k.display_name ?? "").filter(Boolean).slice(0, 6),
        topic: w.primary_topic?.display_name,
      });
    }
    if (!res.fromCache) await sleep(120);
  }
  return out;
}

const QUERY_STOP = new Set(["and", "or", "not", "the", "for", "with", "from", "into", "that", "this"]);
const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Which terms of a query the record actually matched: the "keywords that found it". */
export function matchedQueryTerms(run: SearchRun, title: string, abstract?: string): string[] {
  const isBoolean = Boolean(run.filters?.field);
  const hay = ` ${norm(isBoolean && run.filters?.field === "title" ? title : `${title} ${abstract ?? ""}`)} `;
  const terms: string[] = [];
  if (isBoolean) {
    for (const m of run.query.matchAll(/"([^"]+)"|([A-Za-z0-9][A-Za-z0-9'-]*)/g)) {
      const t = m[1] ?? m[2];
      if (!m[1] && QUERY_STOP.has(t.toLowerCase())) continue;
      terms.push(t);
    }
  } else {
    for (const t of run.query.split(/\s+/)) if (t.length >= 4 && !QUERY_STOP.has(t.toLowerCase())) terms.push(t);
  }
  const out = new Set<string>();
  for (const t of terms) {
    const n = norm(t);
    if (!n) continue;
    // Phrases must appear whole; single words match on their stem (OpenAlex stems its search too).
    const hit = n.includes(" ") ? hay.includes(` ${n}`) : hay.includes(` ${n.length > 5 ? n.slice(0, n.length - 2) : n}`);
    if (hit) out.add(t.toLowerCase());
  }
  return [...out].slice(0, 6);
}

function scoreCandidate(c: Omit<CandidateLink, "relevance">, year?: number | null): RelevanceScore {
  return scoreRelevance({
    cited_by_included: c.cited_by_included.length,
    cites_included: c.cites_included.length,
    queries: c.found_by.length,
    terms: c.matched_terms.context.length + c.matched_terms.mechanism.length,
    citation_count: c.citation_count,
    year,
  });
}

export const isOpenCandidate = (s: ScreeningDecision) => s.decision === "maybe";

export interface LinkCandidatesSummary {
  candidates: number;
  missing_abstract: number;
  matched_in_openalex: number;
  with_in_library_link: number;
  links_to_included: number;
  links_from_included: number;
  links_between_candidates: number;
}

export interface LinkCandidatesInput {
  papers: Paper[];
  screening: ScreeningDecision[];
  runs: Map<string, SearchRun>;
  hitsByRun: Record<string, SearchRunHit[]>;
}

/** Look every open candidate up in OpenAlex and score it: the candidate links, whatever stores them. */
export async function computeCandidateLinks(
  state: LinkCandidatesInput
): Promise<{ file: CandidateLinksFile; summary: LinkCandidatesSummary }> {
  const { papers, screening, runs, hitsByRun } = state;
  // Records with no abstract are linked too: their citation links and query counts order the fetch list.
  const candidates = screening.filter((s) => isOpenCandidate(s) || isMissingAbstract(s));

  // Every query that returned each candidate, and the OpenAlex ID a hit may already carry.
  const foundBy = new Map<string, Set<string>>();
  const hitOaId = new Map<string, string>();
  for (const [runId, hits] of Object.entries(hitsByRun)) {
    for (const h of hits) {
      if (!h.screening_id) continue;
      if (!foundBy.has(h.screening_id)) foundBy.set(h.screening_id, new Set());
      foundBy.get(h.screening_id)!.add(runId);
      if (h.openalex_id && !hitOaId.has(h.screening_id)) hitOaId.set(h.screening_id, h.openalex_id);
    }
  }

  const usableDoi = (d?: string) => {
    const n = normalizeDoi(d);
    return n && !/[|,]/.test(n) ? n : undefined;
  };
  const oaIds = new Set<string>();
  const dois = new Set<string>();
  for (const p of papers) {
    if (p.openalex_id) oaIds.add(p.openalex_id);
    else if (usableDoi(p.doi)) dois.add(usableDoi(p.doi)!);
  }
  for (const c of candidates) {
    const oa = hitOaId.get(c.id);
    if (oa) oaIds.add(oa);
    else if (usableDoi(c.doi)) dois.add(usableDoi(c.doi)!);
  }

  process.stderr.write(`Looking up ${oaIds.size + dois.size} works in OpenAlex (${candidates.length} candidates, ${papers.length} included)...\n`);
  const records = [...(await fetchOpenAlexRecords("openalex", [...oaIds])), ...(await fetchOpenAlexRecords("doi", [...dois]))];
  const recById = new Map(records.map((r) => [r.id, r]));
  const recByDoi = new Map(records.filter((r) => r.doi).map((r) => [r.doi!, r]));
  const recordFor = (oa?: string, doi?: string) => (oa && recById.get(oa)) || (usableDoi(doi) && recByDoi.get(usableDoi(doi)!)) || undefined;

  type Entity = { kind: "paper" | "cand"; id: string };
  const entityByOa = new Map<string, Entity>();
  const recOfEntity = new Map<string, OaRecord>();
  for (const p of papers) {
    const r = recordFor(p.openalex_id, p.doi);
    if (!r) continue;
    entityByOa.set(r.id, { kind: "paper", id: p.id });
    recOfEntity.set(`paper:${p.id}`, r);
  }
  for (const c of candidates) {
    const r = recordFor(hitOaId.get(c.id), c.doi);
    if (!r || entityByOa.has(r.id)) continue;
    entityByOa.set(r.id, { kind: "cand", id: c.id });
    recOfEntity.set(`cand:${c.id}`, r);
  }

  const citesIncluded = new Map<string, Set<string>>();
  const citedByIncluded = new Map<string, Set<string>>();
  const citesCandidates = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, v: string) => {
    if (!m.has(k)) m.set(k, new Set());
    m.get(k)!.add(v);
  };
  for (const [oaId, from] of entityByOa) {
    for (const ref of recById.get(oaId)?.referenced_works ?? []) {
      const to = entityByOa.get(ref);
      if (!to || (to.kind === from.kind && to.id === from.id)) continue;
      if (from.kind === "cand" && to.kind === "paper") add(citesIncluded, from.id, to.id);
      else if (from.kind === "paper" && to.kind === "cand") add(citedByIncluded, to.id, from.id);
      else if (from.kind === "cand" && to.kind === "cand") add(citesCandidates, from.id, to.id);
    }
  }

  const out: Record<string, CandidateLink> = {};
  for (const c of candidates) {
    const rec = recOfEntity.get(`cand:${c.id}`);
    const pre = preScreenCandidate(c.title, c.abstract);
    const base: Omit<CandidateLink, "relevance"> = {
      id: c.id,
      openalex_id: rec?.id,
      keywords: rec?.keywords ?? [],
      topic: rec?.topic,
      citation_count: rec?.cited_by_count ?? c.citation_count,
      cites_included: [...(citesIncluded.get(c.id) ?? [])].sort(),
      cited_by_included: [...(citedByIncluded.get(c.id) ?? [])].sort(),
      cites_candidates: [...(citesCandidates.get(c.id) ?? [])].sort(),
      found_by: [...(foundBy.get(c.id) ?? [c.run_id])]
        .sort()
        .map((runId) => {
          const run = runs.get(runId);
          return {
            run_id: runId,
            search_id: runId.split("-")[0],
            query: run?.query ?? c.query ?? "",
            matched: run ? matchedQueryTerms(run, c.title, c.abstract) : [],
          };
        }),
      matched_terms: pre.matched_terms,
    };
    out[c.id] = { ...base, relevance: scoreCandidate(base, c.year) };
  }

  const paperKeywords: Record<string, string[]> = {};
  for (const p of papers) {
    const rec = recOfEntity.get(`paper:${p.id}`);
    if (rec?.keywords.length) paperKeywords[p.id] = rec.keywords;
  }
  const file: CandidateLinksFile = {
    generated_at: new Date().toISOString(),
    weights: RELEVANCE_WEIGHTS,
    candidates: out,
    paper_keywords: paperKeywords,
  };

  const all = Object.values(out);
  const summary: LinkCandidatesSummary = {
    candidates: candidates.filter(isOpenCandidate).length,
    missing_abstract: candidates.filter(isMissingAbstract).length,
    matched_in_openalex: all.filter((c) => c.openalex_id).length,
    with_in_library_link: all.filter((c) => c.cites_included.length + c.cited_by_included.length > 0).length,
    links_to_included: all.reduce((s, c) => s + c.cites_included.length, 0),
    links_from_included: all.reduce((s, c) => s + c.cited_by_included.length, 0),
    links_between_candidates: all.reduce((s, c) => s + c.cites_candidates.length, 0),
  };
  return { file, summary };
}

export async function linkCandidates(): Promise<LinkCandidatesSummary> {
  const { file, summary } = await computeCandidateLinks({
    papers: loadPapers(),
    screening: loadScreeningLog(),
    runs: new Map(loadSearchRuns().map((r) => [r.id, r])),
    hitsByRun: loadSearchRunHits(),
  });
  fs.writeFileSync(PATHS.candidateLinksJson, JSON.stringify(file, null, 1) + "\n", "utf8");
  return summary;
}

/** The meta row `lit db push` keeps beside candidate_links: when the links were made, and the weights. */
const CANDIDATE_LINKS_META_KEY = "candidate_links_meta";

/** Read the catalogue state the link step and the apply step need from the database. */
async function readLinkState(db: DbClient): Promise<LinkCandidatesInput> {
  const [paperRows, screeningRows, runRows, hitRows] = await Promise.all([
    db.selectAll("papers", ["data"], 150),
    db.selectAll("screening_log", ["data"], 500),
    db.selectAll("search_runs", ["data"], 500),
    db.selectAll("search_run_hits", ["run_id", "rank", "data"], 400),
  ]);
  const hitsGrouped = new Map<string, Array<{ rank: number; hit: SearchRunHit }>>();
  for (const r of hitRows) {
    const runId = String(r.run_id);
    if (!hitsGrouped.has(runId)) hitsGrouped.set(runId, []);
    hitsGrouped.get(runId)!.push({ rank: Number(r.rank), hit: JSON.parse(String(r.data)) as SearchRunHit });
  }
  const hitsByRun: Record<string, SearchRunHit[]> = {};
  for (const [runId, list] of hitsGrouped) hitsByRun[runId] = list.sort((a, b) => a.rank - b.rank).map((x) => x.hit);
  return {
    papers: paperRows.map((r) => JSON.parse(String(r.data)) as Paper),
    screening: screeningRows.map((r) => JSON.parse(String(r.data)) as ScreeningDecision),
    runs: new Map(
      runRows.map((r) => {
        const run = JSON.parse(String(r.data)) as SearchRun;
        return [run.id, run] as [string, SearchRun];
      })
    ),
    hitsByRun,
  };
}

/**
 * `lit candidates link --db`: read the catalogue from the database, look the candidates up in OpenAlex,
 * and replace `candidate_links` and `paper_keywords` with the result, as a push of the links file would:
 * changed rows are written, rows no longer produced are deleted, and the meta row is kept in step.
 * Both tables belong to this command alone, so it writes them outright.
 */
export async function linkCandidatesDb(db: DbClient, opts: { dryRun?: boolean } = {}): Promise<
  LinkCandidatesSummary & { database: true; dry_run: boolean; written: { candidate_links: number; paper_keywords: number; deleted: number } }
> {
  const present = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r[0])));
  const missing = ["candidate_links", "paper_keywords"].filter((t) => !present.has(t));
  if (missing.length) {
    throw new Error(`The database has no ${missing.join(" or ")} table yet. Run \`lit db migrate\` first. Nothing was written.`);
  }
  const { file, summary } = await computeCandidateLinks(await readLinkState(db));

  const [linkRows, keywordRows] = await Promise.all([
    db.selectAll("candidate_links", ["id", "data"], 400),
    db.selectAll("paper_keywords", ["paper_id", "data"], 500),
  ]);
  const storedLinks = new Map(linkRows.map((r) => [String(r.id), String(r.data)]));
  const storedKeywords = new Map(keywordRows.map((r) => [String(r.paper_id), String(r.data)]));
  const now = new Date().toISOString();
  const statements: Statement[] = [];
  let linksWritten = 0;
  let keywordsWritten = 0;
  let deleted = 0;

  for (const [id, link] of Object.entries(file.candidates)) {
    const data = JSON.stringify(link);
    if (storedLinks.get(id) === data) continue;
    const score = typeof link.relevance?.score === "number" && Number.isFinite(link.relevance.score) ? link.relevance.score : 0;
    statements.push({
      sql: `INSERT INTO candidate_links (id, openalex_id, topic, citation_count, relevance_score, data, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET openalex_id = excluded.openalex_id, topic = excluded.topic,
              citation_count = excluded.citation_count, relevance_score = excluded.relevance_score,
              data = excluded.data, updated_at = excluded.updated_at`,
      args: [id, link.openalex_id ?? null, link.topic ?? null, dbInt(link.citation_count), score, data, now],
    });
    linksWritten++;
  }
  for (const id of storedLinks.keys()) {
    if (id in file.candidates) continue;
    statements.push({ sql: "DELETE FROM candidate_links WHERE id = ?", args: [id] });
    deleted++;
  }
  const keywords = file.paper_keywords ?? {};
  for (const [paperId, list] of Object.entries(keywords)) {
    const data = JSON.stringify(list);
    if (storedKeywords.get(paperId) === data) continue;
    statements.push({
      sql: `INSERT INTO paper_keywords (paper_id, data, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(paper_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      args: [paperId, data, now],
    });
    keywordsWritten++;
  }
  for (const paperId of storedKeywords.keys()) {
    if (paperId in keywords) continue;
    statements.push({ sql: "DELETE FROM paper_keywords WHERE paper_id = ?", args: [paperId] });
    deleted++;
  }
  statements.push({
    sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    args: [CANDIDATE_LINKS_META_KEY, JSON.stringify({ generated_at: file.generated_at, weights: file.weights })],
  });

  if (!opts.dryRun) await db.writeChunked(statements);
  return {
    database: true,
    dry_run: Boolean(opts.dryRun),
    ...summary,
    written: { candidate_links: linksWritten, paper_keywords: keywordsWritten, deleted },
  };
}

export function listCandidates(opts: { top?: number; lensId?: string } = {}): Array<Record<string, unknown>> {
  const links = loadCandidateLinks()?.candidates ?? {};
  return loadScreeningLog()
    .filter(isOpenCandidate)
    .filter((s) => !opts.lensId || s.lens_id === opts.lensId)
    .map((s) => ({ s, l: links[s.id] }))
    .sort((a, b) => (b.l?.relevance.score ?? 0) - (a.l?.relevance.score ?? 0))
    .slice(0, opts.top ?? 25)
    .map(({ s, l }) => ({
      id: s.id,
      score: l?.relevance.score ?? null,
      title: s.title,
      year: s.year,
      lens: s.lens_id,
      citations: l?.citation_count ?? s.citation_count,
      cites_included: l?.cites_included.length ?? 0,
      cited_by_included: l?.cited_by_included.length ?? 0,
      found_by: l?.found_by.map((f) => `${f.search_id}${f.matched.length ? ` (${f.matched.join(", ")})` : ""}`),
      keywords: l?.keywords,
    }));
}

/**
 * Read a decisions file. Two shapes are accepted: the JSON array (or id-keyed object) the viewer can
 * download, and the append-only `data/screening_decisions.jsonl` the viewer saves to the store, where
 * the last line for an id wins and "clear" withdraws an earlier decision.
 */
export function readCandidateDecisions(filePath: string): CandidateDecision[] {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, "utf8").trim();
  if (!text) return [];
  type Row = Omit<CandidateDecision, "decision"> & { decision: "include" | "exclude" | "clear" };
  let rows: Row[];
  if (text.startsWith("[")) rows = JSON.parse(text) as Row[];
  else if (filePath.endsWith(".jsonl")) rows = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as Row);
  else rows = Object.entries(JSON.parse(text) as Record<string, Omit<Row, "id">>).map(([id, d]) => ({ id, ...d }));
  const latest = new Map<string, Row>();
  for (const r of rows) if (r && r.id) latest.set(r.id, r);
  return [...latest.values()].filter((r): r is CandidateDecision => r.decision === "include" || r.decision === "exclude");
}

export interface CandidateDecision {
  id: string;
  decision: "include" | "exclude";
  reason?: ExclusionReason;
  tier?: ReadingTier;
  note?: string;
}

/** Apply human screening decisions (exported from the viewer's Screening tab) to the store. */
const normaliseTitleKey = (title: unknown): string =>
  typeof title === "string" ? title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() : "";

export interface ApplyCandidateDecisionsInput {
  papers: Paper[];
  screening: ScreeningDecision[];
  links: Record<string, CandidateLink>;
  runs: Map<string, SearchRun>;
  lenses: Map<string, LensConfig>;
  hitsByRun: Record<string, SearchRunHit[]>;
  edges: Edge[];
}

export interface ChangedHit {
  runId: string;
  index: number;
  hit: SearchRunHit;
}

export interface ApplyCandidateDecisionsInMemoryResult {
  included: string[];
  excluded: number;
  skipped: Array<{ id: string; why: string }>;
  changedPapers: Paper[];
  changedScreening: ScreeningDecision[];
  changedHits: ChangedHit[];
  addedEdges: Edge[];
  renames: Map<string, string>;
}

export function applyCandidateDecisionsInMemory(
  state: ApplyCandidateDecisionsInput,
  decisions: CandidateDecision[]
): ApplyCandidateDecisionsInMemoryResult {
  const { papers, screening, links, runs, lenses, hitsByRun, edges } = state;
  const papersById = new Map(papers.map((p) => [p.id, p]));
  const byId = new Map(screening.map((s) => [s.id, s]));
  const existingIds = new Set(papers.map((p) => p.id));
  const edgeKeys = new Set(edges.map((e) => `${e.source_id}\0${e.target_id}\0${e.edge_type}`));
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();

  const included: string[] = [];
  const includedByScreeningId = new Map<string, string>();
  const skipped: Array<{ id: string; why: string }> = [];
  const changedPapersMap = new Map<string, Paper>();
  const changedScreeningMap = new Map<string, ScreeningDecision>();
  const changedHitsMap = new Map<string, ChangedHit>();
  const addedEdgesMap = new Map<string, Edge>();
  let excluded = 0;

  const setHits = (screeningId: string, patch: (h: SearchRunHit) => void) => {
    for (const [runId, hits] of Object.entries(hitsByRun)) {
      for (let i = 0; i < hits.length; i++) {
        const h = hits[i];
        if (h.screening_id === screeningId) {
          patch(h);
          changedHitsMap.set(`${runId}\0${i}`, { runId, index: i, hit: h });
        }
      }
    }
  };
  const addEdge = (e: Edge) => {
    const key = `${e.source_id}\0${e.target_id}\0${e.edge_type}`;
    if (!edgeKeys.has(key)) {
      edgeKeys.add(key);
      edges.push(e);
      addedEdgesMap.set(key, e);
    }
  };
  const findLinkedPaper = (s: ScreeningDecision, allowIdentityMatch = false): Paper | undefined => {
    if (s.paper_id) {
      const p = papersById.get(s.paper_id);
      if (p) return p;
    }
    for (const hits of Object.values(hitsByRun)) {
      for (const h of hits) {
        if (h.screening_id === s.id && h.paper_id) {
          const p = papersById.get(h.paper_id);
          if (p) return p;
        }
      }
    }
    if (allowIdentityMatch) {
      // A paper an earlier run of this command created from the record (its push failed before the
      // record was written back): same screening source, title and year.
      const titleKey = normaliseTitleKey(s.title);
      if (titleKey) {
        const p = papers.find(
          (x) =>
            (x.sources ?? []).includes(`screening:${s.run_id}`) &&
            normaliseTitleKey(x.title) === titleKey &&
            (x.year ?? null) === (s.year ?? null)
        );
        if (p) return p;
      }
      if (s.zotero_item_key) {
        const p = papers.find((x) => x.zotero_item_key === s.zotero_item_key);
        if (p) return p;
      }
      const doi = normalizeDoi(s.doi);
      if (doi) {
        const p = papers.find((x) => normalizeDoi(x.doi) === doi);
        if (p) return p;
      }
    }
    return undefined;
  };

  for (const d of decisions) {
    const s = byId.get(d.id);
    if (!s) {
      skipped.push({ id: d.id, why: "no such screening record" });
      continue;
    }
    const isRevision =
      (s.decision === "exclude" && d.decision === "include") ||
      (s.decision === "include" && d.decision === "exclude");
    if (s.decision !== "maybe" && !isRevision) {
      skipped.push({ id: d.id, why: `already decided (${s.decision})` });
      continue;
    }
    s.decided_by = "human_verified";
    s.date = today;
    if (d.note) s.rationale = d.note;
    changedScreeningMap.set(s.id, s);

    if (d.decision === "exclude") {
      s.decision = "exclude";
      s.reason = d.reason ?? "off_topic";
      if (!d.note) s.rationale = "Excluded at title/abstract by human screening.";
      const linked = findLinkedPaper(s);
      if (linked) {
        // Non-destructive revision (include -> exclude): keep the paper row and mark it excluded.
        linked.reading_tier = "excluded";
        linked.updated_at = now;
        changedPapersMap.set(linked.id, linked);
      }
      setHits(s.id, (h) => {
        h.status = "rejected";
        h.reason = s.reason;
        h.rationale = s.rationale;
        delete h.paper_id;
        delete h.match_via;
      });
      excluded++;
      continue;
    }

    const link = links[s.id];
    const existingPaper = findLinkedPaper(s, true);
    if (existingPaper) {
      if (d.tier || existingPaper.reading_tier === "excluded" || existingPaper.reading_tier === "unscreened") {
        existingPaper.reading_tier = d.tier ?? (link?.relevance ? tierFromScore(link.relevance.score) : "tier3");
      }
      if (d.note) existingPaper.notes = d.note;
      existingPaper.updated_at = now;
      changedPapersMap.set(existingPaper.id, existingPaper);
      included.push(existingPaper.id);
      includedByScreeningId.set(s.id, existingPaper.id);

      s.decision = "include";
      delete s.reason;
      s.paper_id = existingPaper.id;
      if (!d.note) s.rationale = "Included at title/abstract by human screening.";
      setHits(s.id, (h) => {
        h.status = "in_corpus";
        h.paper_id = existingPaper.id;
        h.match_via = "Screened in";
        delete h.reason;
        h.rationale = s.rationale;
      });
      for (const t of link?.cites_included ?? []) addEdge({ source_id: existingPaper.id, target_id: t, edge_type: "cites", origin: "openalex" });
      for (const src of link?.cited_by_included ?? []) addEdge({ source_id: src, target_id: existingPaper.id, edge_type: "cites", origin: "openalex" });
      continue;
    }

    const authors = s.authors ?? [];
    let id = slugifyCitekey(authors, s.year ?? null, s.title);
    for (let n = 2; existingIds.has(id); n++) id = `${slugifyCitekey(authors, s.year ?? null, s.title)}_${n}`;
    existingIds.add(id);
    const lens = s.lens_id ? lenses.get(s.lens_id) : undefined;
    const discipline: Discipline = disciplineFromVenue(s) ?? lens?.discipline ?? "HCI";
    const foundBy = link?.found_by.length ? link.found_by.map((f) => f.run_id) : [s.run_id];

    const paper: Paper = {
      id,
      work_type: "paper",
      title: s.title,
      authors,
      year: s.year ?? null,
      venue: s.venue,
      doi: s.doi,
      arxiv_id: s.arxiv_id,
      eric_id: s.eric_id,
      openalex_id: link?.openalex_id,
      discipline,
      version_status: s.doi && !s.doi.startsWith("10.48550/") ? "paywalled" : s.arxiv_id ? "preprint_only" : "abstract_only",
      read_depth: "abstract_only",
      reading_tier: d.tier ?? (link?.relevance ? tierFromScore(link.relevance.score) : "tier3"),
      lenses: s.lens_id ? [{ lens_id: s.lens_id }] : [],
      tags: s.zotero_item_key ? ["screened-in", "zotero-pick"] : ["screened-in"],
      abstract: s.abstract,
      notes: d.note,
      url: s.url,
      citation_count: link?.citation_count ?? s.citation_count,
      local_in_degree: link?.cited_by_included.length ?? 0,
      sources: [`screening:${s.run_id}`],
      // The record's agent scores travel with it, so the library shows them too (still agent_draft).
      ...(s.agent_screen ? { agent_screen: s.agent_screen } : {}),
      // Already in the owner's Zotero library: linked now, so the next Zotero sync converts its PDF.
      ...(s.zotero_item_key
        ? {
            zotero_item_key: s.zotero_item_key,
            zotero_status: s.zotero_pdf_key ? ("in_zotero_pdf" as const) : ("in_zotero_no_pdf" as const),
            ...(s.zotero_pdf_key ? { zotero_pdf_key: s.zotero_pdf_key } : {}),
            ...(s.zotero_pdf_synced === false ? { zotero_pdf_synced: false } : {}),
          }
        : {}),
      discovery_events: foundBy.map((runId) => {
        const run = runs.get(runId);
        return {
          run_id: runId,
          date: run?.date ?? today,
          method:
            runId === ZOTERO_SCREENING_RUN_ID
              ? ("zotero_import" as const)
              : runId.startsWith(CITED_RUN_PREFIX)
                ? ("citation_backward" as const)
              : run?.channel === "counter_hypothesis"
                ? ("counter_hypothesis" as const)
                : ("database_search" as const),
          source: run?.source ?? s.source ?? "API",
          query: run?.query ?? s.query,
          note: "Screened in at title/abstract by human review.",
        };
      }),
      created_at: now,
      updated_at: now,
    };
    reclassifyDisciplines([paper]);
    papers.push(paper);
    papersById.set(id, paper);
    changedPapersMap.set(id, paper);
    included.push(id);
    includedByScreeningId.set(s.id, id);

    s.decision = "include";
    delete s.reason;
    s.paper_id = id;
    if (!d.note) s.rationale = "Included at title/abstract by human screening.";
    setHits(s.id, (h) => {
      h.status = "in_corpus";
      h.paper_id = id;
      h.match_via = "Screened in";
      delete h.reason;
      h.rationale = s.rationale;
    });

    for (const t of link?.cites_included ?? []) addEdge({ source_id: id, target_id: t, edge_type: "cites", origin: "openalex" });
    for (const src of link?.cited_by_included ?? []) addEdge({ source_id: src, target_id: id, edge_type: "cites", origin: "openalex" });
  }

  // Links between two candidates that were both included in this batch.
  for (const [sid, pid] of includedByScreeningId) {
    for (const other of links[sid]?.cites_candidates ?? []) {
      const otherPid = includedByScreeningId.get(other);
      if (otherPid) {
        addEdge({ source_id: pid, target_id: otherPid, edge_type: "cites", origin: "openalex" });
      }
    }
  }

  return {
    included,
    excluded,
    skipped,
    changedPapers: [...changedPapersMap.values()],
    changedScreening: [...changedScreeningMap.values()],
    changedHits: [...changedHitsMap.values()],
    addedEdges: [...addedEdgesMap.values()],
    renames: includedByScreeningId,
  };
}

export function applyCandidateDecisions(
  decisions: CandidateDecision[],
  opts: { dryRun?: boolean } = {}
): { included: string[]; excluded: number; skipped: Array<{ id: string; why: string }> } {
  const papers = loadPapers();
  const screening = loadScreeningLog();
  const links = loadCandidateLinks()?.candidates ?? {};
  const runs = new Map(loadSearchRuns().map((r) => [r.id, r]));
  const lenses = new Map(loadLenses().map((l) => [l.id, l]));
  const hitsByRun = loadSearchRunHits();
  const edges = loadEdges();

  const { included, excluded, skipped } = applyCandidateDecisionsInMemory(
    { papers, screening, links, runs, lenses, hitsByRun, edges },
    decisions
  );

  if (!opts.dryRun) {
    savePapers(papers);
    saveScreeningLog(screening);
    saveSearchRunHits(hitsByRun);
    writeZoteroScreeningRun(screening);
    saveEdges(edges);
    rebuildSqliteIndex();
  }
  return { included, excluded, skipped };
}

const dbStr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const dbInt = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);
const dbHasAbstract = (v: unknown): number => (typeof v === "string" && hasUsableAbstract(v) ? 1 : 0);

/** A guarded write of a whole `papers` row, mirrored columns included (shared with `lit graph sync --db`). */
export function paperWrite(p: Paper, fallbackNow: string, prior: string | null, opts: { touch?: boolean } = {}): GuardedWrite {
  return {
    table: "papers",
    key: [["id", p.id]],
    cols: [
      ["title", typeof p.title === "string" ? p.title : ""],
      ["year", dbInt(p.year)],
      ["venue", dbStr(p.venue)],
      ["doi", dbStr(p.doi)],
      ["arxiv_id", dbStr(p.arxiv_id)],
      ["work_type", dbStr(p.work_type)],
      ["discipline", dbStr(p.discipline)],
      ["reading_tier", dbStr(p.reading_tier)],
      ["read_depth", dbStr(p.read_depth)],
      ["zotero_status", dbStr(p.zotero_status)],
      ["zotero_item_key", dbStr(p.zotero_item_key)],
      ["zotero_pdf_key", dbStr(p.zotero_pdf_key)],
      ["markdown_path", dbStr(p.markdown_path)],
      ["citation_count", dbInt(p.citation_count)],
      ["has_abstract", dbHasAbstract(p.abstract)],
      ["updated_at", opts.touch ? fallbackNow : dbStr(p.updated_at) ?? fallbackNow],
    ],
    data: JSON.stringify(p),
    prior,
  };
}

function screeningWrite(s: ScreeningDecision, prior: string | null): GuardedWrite {
  return {
    table: "screening_log",
    key: [["id", s.id]],
    cols: [
      ["paper_id", dbStr(s.paper_id)],
      ["run_id", dbStr(s.run_id)],
      ["stage", dbStr(s.stage)],
      ["decision", dbStr(s.decision)],
      ["reason", dbStr(s.reason)],
      ["decided_by", dbStr(s.decided_by)],
      ["date", dbStr(s.date)],
      ["title", dbStr(s.title)],
      ["doi", dbStr(s.doi)],
      ["has_abstract", dbHasAbstract(s.abstract)],
    ],
    data: JSON.stringify(s),
    prior,
  };
}

function searchRunHitWrite(runId: string, rank: number, h: SearchRunHit, prior: string | null): GuardedWrite {
  return {
    table: "search_run_hits",
    key: [
      ["run_id", runId],
      ["rank", rank],
    ],
    cols: [
      ["status", dbStr(h.status)],
      ["paper_id", dbStr(h.paper_id)],
      ["screening_id", dbStr(h.screening_id)],
      ["title", dbStr(h.title)],
    ],
    data: JSON.stringify(h),
    prior,
  };
}

function searchRunWrite(r: SearchRun, prior: string | null): GuardedWrite {
  return {
    table: "search_runs",
    key: [["id", r.id]],
    cols: [
      ["date", dbStr(r.date)],
      ["channel", dbStr(r.channel)],
      ["lens_id", dbStr(r.lens_id)],
      ["source", dbStr(r.source)],
      ["query", dbStr(r.query)],
    ],
    data: JSON.stringify(r),
    prior,
  };
}

function edgeInsertStatement(e: Edge): Statement {
  return {
    sql: `
      INSERT INTO edges (source_id, target_id, edge_type, origin, data)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_id, target_id, edge_type) DO NOTHING
    `,
    args: [e.source_id, e.target_id, e.edge_type, dbStr(e.origin), JSON.stringify(e)],
  };
}

export interface ApplyCandidateDecisionsDbResult {
  database: true;
  dry_run: boolean;
  decisions: number;
  included: string[];
  excluded: number;
  skipped: Array<{ id: string; why: string }>;
  marked_applied: number;
  /** Rows moved from a candidate's id to its catalogue id, or the error that stopped the move (retried next run). */
  reading_list_renamed: Array<{ from: string; to: string; merged: boolean }> | { error: string };
  /** Screening records that changed in the database during the run: left unapplied for the next run. */
  not_written?: string[];
}

/**
 * Move reading-list rows saved under a candidate's id to the id its included record got. Runs on every
 * apply, including one with nothing open, so a row a failed run left behind (or one the site added
 * under a candidate id after it was included) moves on the next run. Safe to repeat; a failure is
 * reported rather than thrown, as `lit db mark-applied` did.
 */
async function renameIncludedReadingListItems(
  db: DbClient,
  dryRun: boolean
): Promise<Array<{ from: string; to: string; merged: boolean }> | { error: string }> {
  try {
    const res = await db.execute(
      "SELECT id, paper_id FROM screening_log WHERE decision = 'include' AND paper_id IS NOT NULL AND paper_id != ''"
    );
    const renames = new Map(res.rows.map((r) => [String(r[0]), String(r[1])]));
    return await renameReadingListItems(db, renames, { dryRun });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Warning: moving reading-list rows to their catalogue ids failed (${error}); the next run retries it.\n`);
    return { error };
  }
}

export async function applyCandidateDecisionsDb(
  db: DbClient,
  opts: { dryRun?: boolean } = {}
): Promise<ApplyCandidateDecisionsDbResult> {
  const dryRun = Boolean(opts.dryRun);
  const openRes = await db.execute(
    "SELECT id, decision, note, decided_at FROM screening_decisions WHERE applied_at IS NULL OR decided_at > applied_at ORDER BY decided_at, id"
  );
  if (openRes.rows.length === 0) {
    return {
      database: true,
      dry_run: dryRun,
      decisions: 0,
      included: [],
      excluded: 0,
      skipped: [],
      marked_applied: 0,
      reading_list_renamed: await renameIncludedReadingListItems(db, dryRun),
    };
  }

  const decisions: Array<CandidateDecision & { decided_at: string }> = openRes.rows.map((r) => {
    const note = typeof r[2] === "string" && r[2] !== "" ? r[2] : undefined;
    return {
      id: String(r[0]),
      decision: String(r[1]) as "include" | "exclude",
      ...(note !== undefined ? { note } : {}),
      decided_at: String(r[3]),
    };
  });

  const presentRes = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'");
  const presentTables = new Set(presentRes.rows.map((r) => String(r[0])));

  const [paperRows, screeningRows, runRows, hitRows, edgeRows, lensesDocRes] = await Promise.all([
    db.selectAll("papers", ["data"], 150),
    db.selectAll("screening_log", ["data"], 500),
    db.selectAll("search_runs", ["data"], 500),
    db.selectAll("search_run_hits", ["run_id", "rank", "data"], 400),
    db.selectAll("edges", ["data"], 2000),
    db.execute("SELECT data FROM documents WHERE key = 'lenses'"),
  ]);

  // The raw `data` of every row read: each write below applies only while the row still holds it.
  const paperRaw = new Map<string, string>();
  const papers: Paper[] = paperRows.map((r) => {
    const p = JSON.parse(String(r.data)) as Paper;
    paperRaw.set(p.id, String(r.data));
    return p;
  });
  const screeningRaw = new Map<string, string>();
  const screening: ScreeningDecision[] = screeningRows.map((r) => {
    const s = JSON.parse(String(r.data)) as ScreeningDecision;
    screeningRaw.set(s.id, String(r.data));
    return s;
  });
  const runRaw = new Map<string, string>();
  const runs = new Map<string, SearchRun>(
    runRows.map((r) => {
      const run = JSON.parse(String(r.data)) as SearchRun;
      runRaw.set(run.id, String(r.data));
      return [run.id, run];
    })
  );

  const hitsGrouped = new Map<string, Array<{ rank: number; hit: SearchRunHit }>>();
  const hitKeyByObj = new WeakMap<SearchRunHit, { runId: string; rank: number }>();
  const hitRaw = new Map<string, string>();
  const hitKey = (runId: string, rank: number) => `${runId}\0${rank}`;
  for (const r of hitRows) {
    const runId = String(r.run_id);
    const rank = Number(r.rank);
    const hit = JSON.parse(String(r.data)) as SearchRunHit;
    hitKeyByObj.set(hit, { runId, rank });
    hitRaw.set(hitKey(runId, rank), String(r.data));
    let list = hitsGrouped.get(runId);
    if (!list) {
      list = [];
      hitsGrouped.set(runId, list);
    }
    list.push({ rank, hit });
  }
  const hitsByRun: Record<string, SearchRunHit[]> = {};
  for (const [runId, list] of hitsGrouped) {
    list.sort((a, b) => a.rank - b.rank);
    hitsByRun[runId] = list.map((x) => x.hit);
  }

  const edges: Edge[] = edgeRows.map((r) => JSON.parse(String(r.data)) as Edge);

  const links: Record<string, CandidateLink> = {};
  if (presentTables.has("candidate_links")) {
    const linkRows = await db.selectAll("candidate_links", ["id", "data"], 400);
    for (const r of linkRows) {
      links[String(r.id)] = JSON.parse(String(r.data)) as CandidateLink;
    }
  }
  if (Object.keys(links).length === 0) {
    process.stderr.write(
      "Warning: the database has no candidate links (run `lit candidates link`), so included candidates get no OpenAlex citation edges and tier3.\n"
    );
  }

  const lenses = new Map<string, LensConfig>();
  let loadedLensesFromDb = false;
  if (lensesDocRes.rows.length > 0 && typeof lensesDocRes.rows[0][0] === "string" && lensesDocRes.rows[0][0].trim() !== "") {
    try {
      const parsed = JSON.parse(lensesDocRes.rows[0][0]) as unknown;
      const list = Array.isArray(parsed)
        ? (parsed as LensConfig[])
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { lenses?: unknown }).lenses)
          ? (parsed as { lenses: LensConfig[] }).lenses
          : parsed && typeof parsed === "object"
            ? (Object.values(parsed) as LensConfig[])
            : [];
      for (const l of list) {
        if (l && typeof l.id === "string") lenses.set(l.id, l);
      }
      loadedLensesFromDb = true;
    } catch {
      // Fall back to local lens definitions on malformed JSON.
    }
  }
  if (!loadedLensesFromDb) {
    for (const l of loadLenses()) lenses.set(l.id, l);
  }

  const result = applyCandidateDecisionsInMemory(
    { papers, screening, links, runs, lenses, hitsByRun, edges },
    decisions
  );
  const filteredSkipped = result.skipped.filter((s) => !s.why.startsWith("already decided"));

  let markedApplied = 0;
  let readingListRenamed: ApplyCandidateDecisionsDbResult["reading_list_renamed"] = [];
  let notWritten: string[] = [];

  if (!dryRun) {
    const now = new Date().toISOString();
    const screeningById = new Map(screening.map((s) => [s.id, s]));
    const zoteroTouched =
      result.changedScreening.some((s) => s.run_id === ZOTERO_SCREENING_RUN_ID) ||
      decisions.some((d) => {
        const s = screeningById.get(d.id);
        return s?.run_id === ZOTERO_SCREENING_RUN_ID && s.decision === d.decision;
      });
    const zoteroBuilt = zoteroTouched ? buildZoteroScreeningRunAndHits(screening, runs.values()) : null;
    const zoteroHitDeleteStmts: Statement[] = zoteroBuilt
      ? [
          {
            sql: "DELETE FROM search_run_hits WHERE run_id = ? AND rank > ?",
            args: [ZOTERO_SCREENING_RUN_ID, zoteroBuilt.hits.length],
          },
        ]
      : [];
    const zoteroHitWrites: GuardedWrite[] = zoteroBuilt
      ? zoteroBuilt.hits.map((h) =>
          searchRunHitWrite(ZOTERO_SCREENING_RUN_ID, h.rank, h, hitRaw.get(hitKey(ZOTERO_SCREENING_RUN_ID, h.rank)) ?? null)
        )
      : [];
    const nonZoteroChangedHits = zoteroBuilt
      ? result.changedHits.filter((h) => (hitKeyByObj.get(h.hit)?.runId ?? h.runId) !== ZOTERO_SCREENING_RUN_ID)
      : result.changedHits;

    // First the papers, hits and edges the decisions change. If any of those rows changed in the
    // database since it was read, stop before the screening records and the marks: the decisions stay
    // open, and a re-run applies them to what the database holds now (it finds papers it made).
    const raced = await writeGuarded(
      db,
      [
        ...result.changedPapers.map((p) => paperWrite(p, now, paperRaw.get(p.id) ?? null)),
        ...nonZoteroChangedHits.map((h) => {
          const key = hitKeyByObj.get(h.hit);
          const runId = key?.runId ?? h.runId;
          const rank = key?.rank ?? h.hit.rank ?? h.index + 1;
          return searchRunHitWrite(runId, rank, h.hit, hitRaw.get(hitKey(runId, rank)) ?? null);
        }),
        ...zoteroHitWrites,
      ],
      [...zoteroHitDeleteStmts, ...result.addedEdges.map((e) => edgeInsertStatement(e))]
    );
    if (raced.length > 0) {
      throw new Error(
        `These rows changed in the database while the decisions were being applied, so they were not overwritten: ${raced
          .map(describeGuardedWrite)
          .join(", ")}. No decision was marked applied. Run \`lit candidates apply --db\` again.`
      );
    }

    // Then the screening records, which say a decision has been applied, and the Zotero run derived
    // from them. A record that changed meanwhile is not written, so its decision is not marked below.
    const racedScreening = await writeGuarded(db, [
      ...result.changedScreening.map((sc) => screeningWrite(sc, screeningRaw.get(sc.id) ?? null)),
      ...(zoteroBuilt ? [searchRunWrite(zoteroBuilt.run, runRaw.get(zoteroBuilt.run.id) ?? null)] : []),
    ]);
    notWritten = racedScreening.map(describeGuardedWrite);
    if (notWritten.length > 0) {
      process.stderr.write(
        `Warning: these rows changed in the database during the run and were not overwritten: ${notWritten.join(", ")}. Their decisions stay open for the next run.\n`
      );
    }

    const worksPaperIds = new Set(result.changedPapers.map((p) => p.id));
    const worksScreeningIds = new Set(result.changedScreening.map((s) => s.id));
    for (const d of decisions) {
      const s = screeningById.get(d.id);
      if (s && s.decision === d.decision) {
        worksScreeningIds.add(s.id);
        if (s.paper_id) worksPaperIds.add(s.paper_id);
      }
    }
    if (presentTables.has("works") && (worksPaperIds.size > 0 || worksScreeningIds.size > 0)) {
      await backfillUnifiedWorks(db, {
        paperIds: [...worksPaperIds],
        screeningIds: [...worksScreeningIds],
      });
    }

    const markStmts: Statement[] = decisions.map((d) => ({
      sql:
        "UPDATE screening_decisions SET applied_at = ? " +
        "WHERE id = ? AND decided_at = ? AND (applied_at IS NULL OR decided_at > applied_at) " +
        "AND EXISTS (SELECT 1 FROM screening_log s WHERE s.id = screening_decisions.id AND s.decision = screening_decisions.decision)",
      args: [now, d.id, d.decided_at],
    }));
    const markResults = await db.writeChunked(markStmts);
    markedApplied = markResults.reduce((n, r) => n + (r.affected > 0 ? 1 : 0), 0);
  }
  // Also in a dry run, which then reports the moves it would make.
  readingListRenamed = await renameIncludedReadingListItems(db, dryRun);

  return {
    database: true,
    dry_run: dryRun,
    decisions: decisions.length,
    included: result.included,
    excluded: result.excluded,
    skipped: filteredSkipped,
    marked_applied: markedApplied,
    reading_list_renamed: readingListRenamed,
    ...(notWritten.length > 0 ? { not_written: notWritten } : {}),
  };
}
