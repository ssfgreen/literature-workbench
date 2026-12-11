import type { GraphEdge } from "../types";

export interface GraphIndex {
  /** edge indices by source_id (the works a paper cites) */
  out: Map<string, number[]>;
  /** edge indices by target_id (the works that cite a paper) */
  inc: Map<string, number[]>;
}

const cache = new WeakMap<GraphEdge[], GraphIndex>();

/** Builds the adjacency index once per edges array, O(E). */
export function graphIndexOf(edges: GraphEdge[]): GraphIndex {
  const hit = cache.get(edges);
  if (hit) return hit;
  const out = new Map<string, number[]>();
  const inc = new Map<string, number[]>();
  edges.forEach((e, i) => {
    let o = out.get(e.source_id);
    if (!o) out.set(e.source_id, (o = []));
    o.push(i);
    let n = inc.get(e.target_id);
    if (!n) inc.set(e.target_id, (n = []));
    n.push(i);
  });
  const index = { out, inc };
  cache.set(edges, index);
  return index;
}

export interface FocusSets {
  ancestors: Set<string>;
  descendants: Set<string>;
}

const walk = (
  start: string,
  adj: Map<string, number[]>,
  edges: GraphEdge[],
  next: (e: GraphEdge) => string,
  depth: number,
): Set<string> => {
  const seen = new Set<string>();
  let frontier = [start];
  for (let d = 0; d < depth && frontier.length; d++) {
    const nextFrontier: string[] = [];
    for (const id of frontier) {
      for (const i of adj.get(id) ?? []) {
        const other = next(edges[i]);
        if (other === start || seen.has(other)) continue;
        seen.add(other);
        nextFrontier.push(other);
      }
    }
    frontier = nextFrontier;
  }
  return seen;
};

/** Breadth first. Ancestors follow `out` to target_id, descendants follow `inc` to source_id. Never adds `id` itself. */
export function focusSetsOf(index: GraphIndex, edges: GraphEdge[], id: string | null, depth = 2): FocusSets {
  if (!id) return { ancestors: new Set(), descendants: new Set() };
  return {
    ancestors: walk(id, index.out, edges, (e) => e.target_id, depth),
    descendants: walk(id, index.inc, edges, (e) => e.source_id, depth),
  };
}

/** Which citations of a selected work the graph shows: its own (direct) and one hop further (follow-on). */
export interface CitationLayers {
  direct: boolean;
  followOn: boolean;
}

export const DEFAULT_CITATION_LAYERS: CitationLayers = { direct: true, followOn: false };

const unionSize = (a: Set<string>, b: Set<string>): number => {
  let n = a.size;
  for (const id of b) if (!a.has(id)) n++;
  return n;
};

/** Works one hop from the selection, and works two hops away that are not also one hop away. */
export function citationLayerCounts(direct: FocusSets, full: FocusSets): { direct: number; followOn: number } {
  const d = unionSize(direct.ancestors, direct.descendants);
  return { direct: d, followOn: unionSize(full.ancestors, full.descendants) - d };
}

/**
 * The works to highlight for the chosen layers. With only Follow-on on, the direct works are left out,
 * so the canvas shows just the works one hop further away.
 */
export function visibleFocusOf(direct: FocusSets, full: FocusSets, layers: CitationLayers): FocusSets {
  if (layers.direct && layers.followOn) return full;
  if (layers.direct) return direct;
  if (!layers.followOn) return { ancestors: new Set(), descendants: new Set() };
  const near = (id: string) => direct.ancestors.has(id) || direct.descendants.has(id);
  const far = (set: Set<string>) => new Set([...set].filter((id) => !near(id)));
  return { ancestors: far(full.ancestors), descendants: far(full.descendants) };
}

/**
 * Which layer a citation belongs to: direct when both ends are the selection or its direct works,
 * follow-on when exactly one end is, and neither (null) when it runs between two further works.
 */
export function citationLayerOf(
  sourceId: string,
  targetId: string,
  selectedId: string,
  direct: FocusSets,
): keyof CitationLayers | null {
  const near = (id: string) => id === selectedId || direct.ancestors.has(id) || direct.descendants.has(id);
  const n = Number(near(sourceId)) + Number(near(targetId));
  return n === 2 ? "direct" : n === 1 ? "followOn" : null;
}
