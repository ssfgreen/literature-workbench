import { stageOf, type GraphEdge, type PaperNode } from "../types";
import { keywordsOfWork } from "./unifiedFilters";

export interface LibraryLinkCounts {
  /** Included (stage >= 3) library works this work cites. */
  ancestors: string[];
  /** Included (stage >= 3) library works that cite this work. */
  descendants: string[];
}

/**
 * Compute in-library ancestor and descendant IDs for every node.
 * For stage 2 candidates, also unions `candidate.cites_included` / `candidate.cited_by_included`.
 */
export function buildLibraryLinks(
  nodes: PaperNode[],
  edges: GraphEdge[]
): Map<string, LibraryLinkCounts> {
  const includedIds = new Set<string>();
  for (const n of nodes) {
    if (stageOf(n) >= 3) includedIds.add(n.id);
  }

  const ancSets = new Map<string, Set<string>>();
  const descSets = new Map<string, Set<string>>();

  const add = (map: Map<string, Set<string>>, key: string, val: string) => {
    let s = map.get(key);
    if (!s) {
      s = new Set<string>();
      map.set(key, s);
    }
    s.add(val);
  };

  for (const e of edges) {
    if (includedIds.has(e.target_id)) add(ancSets, e.source_id, e.target_id);
    if (includedIds.has(e.source_id)) add(descSets, e.target_id, e.source_id);
  }

  const result = new Map<string, LibraryLinkCounts>();
  for (const n of nodes) {
    const aSet = ancSets.get(n.id) ?? new Set<string>();
    const dSet = descSets.get(n.id) ?? new Set<string>();
    if (n.candidate) {
      for (const id of n.candidate.cites_included) aSet.add(id);
      for (const id of n.candidate.cited_by_included) dSet.add(id);
    }
    result.set(n.id, {
      ancestors: [...aSet],
      descendants: [...dSet],
    });
  }
  return result;
}

/** A work's keywords, falling back to its candidate record's (one helper, shared with the filters). */
export const keywordsOf = keywordsOfWork;

export function shortRef(n?: PaperNode, fallback = ""): string {
  return n ? `${n.authors[0]?.split(" ").pop() ?? n.id} ${n.year ?? ""}`.trim() : fallback;
}
