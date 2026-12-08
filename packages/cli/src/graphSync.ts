// Keeps the citation graph in step with the catalogue (the library).
//
// Every catalogue work is a node of graph.json (`lit export` writes all of data/papers.jsonl), but a work
// only joins the graph's structure through its citation edges, and those were fetched only when someone
// ran `lit openalex-enrich` or `lit refs from-markdown` by hand. A work added later by Screening, a curated
// list or Zotero therefore sat in the library with no edges, and its neighbours' edges to it were never
// added. `lit graph sync` runs both edge sources over the whole catalogue (OpenAlex reference lists for
// every work it can identify, without touching their metadata, and the reference lists in every converted Markdown file), so a new work
// gains its outgoing edges and the edges of the works that cite it. It is idempotent: edges are only
// added, never duplicated or removed. The workflows that add catalogue works run it before `lit export`.
//
// `lit graph check` reports drift without changing anything.
import fs from "node:fs";
import { PATHS } from "./config.ts";
import { loadEdges, loadPapers } from "./store.ts";
import { runOpenAlexEnrich } from "./enrich.ts";
import { extractMarkdownCitations } from "./localRefs.ts";

export interface GraphCheck {
  papers: number;
  edges: number;
  /** Catalogue works missing from data/graph.json, and from the viewer's copy. */
  missing_from_graph: string[];
  missing_from_viewer: string[];
  /** Catalogue edges (both ends in the catalogue) missing from data/graph.json. */
  edges_missing_from_graph: number;
  /** Works with no citation edge at all, in or out. */
  without_edges: number;
  /** Works OpenAlex has not identified, so the reference lists of other works cannot point at them. */
  without_openalex_id: number;
  /** The graph's "Included" count (pipeline stage 3, in_graph) differs from the number of catalogue works. */
  included_count_behind: number;
  /** Works with converted Markdown but no outgoing edge. */
  markdown_without_outgoing: number;
  in_sync: boolean;
}

function readGraph(file: string): { nodes: Array<{ id: string }>; pipeline?: Array<{ stage: number; in_graph: number }>; edges: Array<{ source_id: string; target_id: string; edge_type: string }> } | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function checkGraph(): GraphCheck {
  const papers = loadPapers();
  const ids = new Set(papers.map((p) => p.id));
  const edges = loadEdges().filter((e) => ids.has(e.source_id) && ids.has(e.target_id));
  const graph = readGraph(PATHS.graphJson);
  const viewer = readGraph(PATHS.viewerGraphJson);
  const nodeIds = new Set(graph?.nodes.map((n) => n.id) ?? []);
  const viewerIds = new Set(viewer?.nodes.map((n) => n.id) ?? []);
  const graphEdgeKeys = new Set((graph?.edges ?? []).map((e) => `${e.source_id}->${e.target_id}:${e.edge_type}`));
  const touched = new Set(edges.flatMap((e) => [e.source_id, e.target_id]));
  const outgoing = new Set(edges.filter((e) => e.edge_type === "cites").map((e) => e.source_id));
  const missingFromGraph = papers.filter((p) => !nodeIds.has(p.id)).map((p) => p.id);
  const missingFromViewer = viewer ? papers.filter((p) => !viewerIds.has(p.id)).map((p) => p.id) : [];
  const stage3 = graph?.pipeline?.find((p) => p.stage === 3);
  const includedBehind = stage3 ? papers.length - stage3.in_graph : 0;
  const edgesMissing = edges.filter((e) => !graphEdgeKeys.has(`${e.source_id}->${e.target_id}:${e.edge_type}`)).length;
  return {
    papers: papers.length,
    edges: edges.length,
    missing_from_graph: missingFromGraph,
    missing_from_viewer: missingFromViewer,
    edges_missing_from_graph: edgesMissing,
    without_edges: papers.filter((p) => !touched.has(p.id)).length,
    without_openalex_id: papers.filter((p) => !p.openalex_id).length,
    included_count_behind: includedBehind,
    markdown_without_outgoing: papers.filter((p) => p.markdown_path && !outgoing.has(p.id)).length,
    in_sync: missingFromGraph.length === 0 && missingFromViewer.length === 0 && edgesMissing === 0 && includedBehind === 0,
  };
}

export interface GraphSyncResult {
  edges_before: number;
  edges_after: number;
  openalex: Awaited<ReturnType<typeof runOpenAlexEnrich>> | { skipped: string };
  markdown: { works_read: number; edges_added: number };
  /** The drift left for `lit export` to close (graph.json is rewritten by export, not here). */
  check: GraphCheck;
}

/** Fetch citation edges for the whole catalogue. Network: OpenAlex only (no key needed). */
export async function syncGraph(opts: { offline?: boolean } = {}): Promise<GraphSyncResult> {
  const before = loadEdges().length;
  let openalex: GraphSyncResult["openalex"] = { skipped: "offline" };
  if (!opts.offline) {
    try {
      openalex = await runOpenAlexEnrich({ edgesOnly: true });
    } catch (err) {
      // A network failure must not stop the workflow that adds the works: the next run retries.
      openalex = { skipped: `OpenAlex failed: ${(err as Error).message}` };
      process.stderr.write(`[graph sync] ${openalex.skipped}\n`);
    }
  }
  // Every work with Markdown, so a new work also gains the edges of works whose reference lists name it.
  const md = extractMarkdownCitations({ all: true });
  return {
    edges_before: before,
    edges_after: loadEdges().length,
    openalex,
    markdown: { works_read: md.works_read, edges_added: md.edges_added },
    check: checkGraph(),
  };
}
