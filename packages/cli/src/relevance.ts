// The unified relevance score lives in @lit-workbench/core/relevance; this module applies the
// corpus's lit.config.yaml and loads the store's inputs.
import * as core from "@lit-workbench/core/relevance";
import type { ScoredPaperMeta } from "@lit-workbench/core/relevance";
import type { Edge, Paper, SearchRunHit } from "@lit-workbench/core/schema";
import { loadLitConfig } from "./litConfig.ts";
import { loadEdges, loadPapers, loadSearchRunHits, loadSearchRuns } from "./store.ts";

export {
  RELEVANCE_WEIGHTS,
  scoreRelevance,
  tierFromScore,
  type RelevancePart,
  type RelevanceScore,
  type RelevanceSignals,
  type ScoredPaperMeta,
} from "@lit-workbench/core/relevance";

/** `scorePapers` from core, with the pre-screen terms from lit.config.yaml. */
export function scorePapers(
  papers: Paper[],
  edges: Edge[],
  hitsByRun: Record<string, SearchRunHit[]>,
  knownRunIds: Set<string>
): Map<string, ScoredPaperMeta> {
  return core.scorePapers(papers, edges, hitsByRun, knownRunIds, { config: loadLitConfig() });
}

/** Convenience wrapper that loads store inputs once and returns the relevance map for all papers. */
export function loadPaperRelevanceMap(papers: Paper[] = loadPapers()): Map<string, ScoredPaperMeta> {
  const edges = loadEdges();
  const hitsByRun = loadSearchRunHits();
  const knownRuns = new Set(loadSearchRuns().map((r) => r.id));
  return scorePapers(papers, edges, hitsByRun, knownRuns);
}
