import { loadEdges, loadPapers, loadSearchRunHits, loadSearchRuns } from "./store.ts";
import { preScreenCandidate } from "./prisma.ts";
import type { Edge, Paper, ReadingTier, SearchRunHit } from "./schema.ts";

// ---------------------------------------------------------------------------
// Unified relevance score (0 to 100) used across Screening, Missing Abstract,
// Triage & Fetch Queue, the ancestry graph, and CLI acquisition queues.
// ---------------------------------------------------------------------------

export type RelevancePart = "cited_by_included" | "cites_included" | "queries" | "terms" | "citations";

export interface RelevanceScore {
  score: number;
  parts: Record<RelevancePart, number>;
}

/** Points each signal can contribute to the 0 to 100 relevance score, and the value at which it saturates. */
export const RELEVANCE_WEIGHTS: Record<RelevancePart, { points: number; saturates_at: string }> = {
  cited_by_included: { points: 35, saturates_at: "5 included works cite it" },
  cites_included: { points: 25, saturates_at: "it cites 8 included works" },
  queries: { points: 15, saturates_at: "3 protocol queries returned it" },
  terms: { points: 15, saturates_at: "8 distinct domain and mechanism terms in title/abstract" },
  citations: { points: 10, saturates_at: "100 citations per year" },
};

export interface RelevanceSignals {
  cited_by_included: number;
  cites_included: number;
  queries: number;
  terms: number;
  citation_count?: number;
  year?: number | null;
}

export function scoreRelevance(sig: RelevanceSignals): RelevanceScore {
  const sat = (v: number, at: number) => Math.min(1, Math.max(0, v) / at);
  const thisYear = new Date().getFullYear();
  const age = Math.max(1, thisYear - (sig.year ?? thisYear) + 1);
  const perYear = (sig.citation_count ?? 0) / age;
  const w = RELEVANCE_WEIGHTS;
  const parts: Record<RelevancePart, number> = {
    cited_by_included: w.cited_by_included.points * sat(sig.cited_by_included, 5),
    cites_included: w.cites_included.points * sat(sig.cites_included, 8),
    queries: w.queries.points * sat(sig.queries, 3),
    terms: w.terms.points * sat(sig.terms, 8),
    citations: w.citations.points * Math.min(1, Math.log10(1 + Math.max(0, perYear)) / 2),
  };
  for (const k of Object.keys(parts) as RelevancePart[]) parts[k] = Math.round(parts[k] * 10) / 10;
  const score = Math.round(Object.values(parts).reduce((s, v) => s + v, 0));
  return { score, parts };
}

/** Score-band tier mapping for CLI `--tier` filters and newly promoted catalogue records. */
export function tierFromScore(score: number): ReadingTier {
  if (score >= 60) return "tier1";
  if (score >= 30) return "tier2";
  return "tier3";
}

export interface ScoredPaperMeta {
  relevance: RelevanceScore;
  cited_by_included: number;
  cites_included: number;
}

/**
 * Compute the unified relevance score for every catalogued paper using the live citation graph,
 * protocol search hits, pre-screen term matching, and citation velocity.
 */
export function scorePapers(
  papers: Paper[],
  edges: Edge[],
  hitsByRun: Record<string, SearchRunHit[]>,
  knownRunIds: Set<string>
): Map<string, ScoredPaperMeta> {
  const paperIds = new Set(papers.map((p) => p.id));
  const citedBy = new Map<string, Set<string>>();
  const cites = new Map<string, Set<string>>();

  for (const e of edges) {
    if (e.source_id === e.target_id || !paperIds.has(e.source_id) || !paperIds.has(e.target_id)) continue;
    let out = cites.get(e.source_id);
    if (!out) cites.set(e.source_id, (out = new Set()));
    out.add(e.target_id);
    let inc = citedBy.get(e.target_id);
    if (!inc) citedBy.set(e.target_id, (inc = new Set()));
    inc.add(e.source_id);
  }

  const queriesByPaper = new Map<string, Set<string>>();
  for (const [runId, hits] of Object.entries(hitsByRun)) {
    if (knownRunIds.size > 0 && !knownRunIds.has(runId)) continue;
    for (const h of hits) {
      if (!h.paper_id || !paperIds.has(h.paper_id)) continue;
      let q = queriesByPaper.get(h.paper_id);
      if (!q) queriesByPaper.set(h.paper_id, (q = new Set()));
      q.add(runId);
    }
  }

  const out = new Map<string, ScoredPaperMeta>();
  for (const p of papers) {
    const cb = citedBy.get(p.id)?.size ?? 0;
    const ci = cites.get(p.id)?.size ?? 0;
    const qSet = new Set(queriesByPaper.get(p.id) ?? []);
    for (const ev of p.discovery_events ?? []) {
      if ((ev.method === "database_search" || ev.method === "counter_hypothesis") && ev.run_id) {
        qSet.add(ev.run_id);
      }
    }
    const pre = preScreenCandidate(p.title, p.abstract);
    const terms = pre.matched_terms.context.length + pre.matched_terms.mechanism.length;
    const relevance = scoreRelevance({
      cited_by_included: cb,
      cites_included: ci,
      queries: qSet.size,
      terms,
      citation_count: p.citation_count,
      year: p.year,
    });
    out.set(p.id, { relevance, cited_by_included: cb, cites_included: ci });
  }
  return out;
}

/** Convenience wrapper that loads store inputs once and returns the relevance map for all papers. */
export function loadPaperRelevanceMap(papers: Paper[] = loadPapers()): Map<string, ScoredPaperMeta> {
  const edges = loadEdges();
  const hitsByRun = loadSearchRunHits();
  const knownRuns = new Set(loadSearchRuns().map((r) => r.id));
  return scorePapers(papers, edges, hitsByRun, knownRuns);
}
