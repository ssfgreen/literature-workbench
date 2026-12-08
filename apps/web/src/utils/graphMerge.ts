import type { CandidateTierPayload, GraphEdge, GraphPayload, PaperNode, PipelineStage, PrismaSummary } from "../types.ts";

/**
 * Pure helper that merges the `?tier=candidates` response cleanly into a `?tier=core`
 * `GraphPayload`, deduplicating nodes by `id`, deduplicating edges by `source|target|edge_type`,
 * replacing `missing_abstracts`, updating `prisma` / `pipeline` / `admission_rule`, and
 * clearing `partial`.
 */
export function mergeCandidateTier(
  corePayload: GraphPayload,
  candidatePayload: CandidateTierPayload
): GraphPayload {
  const nodeMap = new Map<string, PaperNode>();
  for (const n of corePayload.nodes ?? []) {
    nodeMap.set(n.id, n);
  }
  for (const n of candidatePayload.nodes ?? []) {
    if (!nodeMap.has(n.id)) {
      nodeMap.set(n.id, n);
    }
  }

  const edgeKeys = new Set<string>();
  const mergedEdges: GraphEdge[] = [];
  const pushEdge = (e: GraphEdge) => {
    const key = `${e.source_id}|${e.target_id}|${e.edge_type}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    mergedEdges.push(e);
  };
  for (const e of corePayload.edges ?? []) pushEdge(e);
  for (const e of candidatePayload.edges ?? []) pushEdge(e);

  const missingAbstracts = Array.isArray(candidatePayload.missing_abstracts)
    ? candidatePayload.missing_abstracts
    : corePayload.missing_abstracts ?? [];

  let nextPrisma: PrismaSummary | undefined = corePayload.prisma;
  if (corePayload.prisma && candidatePayload.prisma_summary) {
    nextPrisma = {
      ...corePayload.prisma,
      flow: {
        ...corePayload.prisma.flow,
        screening: candidatePayload.prisma_summary.screening
          ? { ...candidatePayload.prisma_summary.screening }
          : corePayload.prisma.flow.screening,
      },
      pending_candidates:
        candidatePayload.prisma_summary.pending_candidates ?? corePayload.prisma.pending_candidates,
    };
  }

  let nextPipeline: PipelineStage[] | undefined = corePayload.pipeline;
  if (corePayload.pipeline) {
    const patch = candidatePayload.pipeline_patch;
    const openCount = patch?.open_candidates_count ?? (candidatePayload.nodes?.length ?? 0);
    const drawnCount = patch?.drawn_candidates_count ?? (candidatePayload.nodes?.length ?? 0);
    const missingCount = patch?.missing_abstract_count ?? missingAbstracts.length;
    const excludedCount =
      patch?.excluded_count ??
      candidatePayload.prisma_summary?.screening?.records_excluded ??
      corePayload.prisma?.flow.screening.records_excluded ??
      0;
    const papersCount = corePayload.stats.total_papers;
    const stage3Count = corePayload.pipeline.find((st) => st.stage === 3)?.count ?? papersCount;

    nextPipeline = corePayload.pipeline.map((st) => {
      if (st.stage === 1) {
        return {
          ...st,
          count: papersCount + openCount + missingCount + excludedCount,
          dropped: excludedCount,
          also_dropped: [
            {
              key: "missing_abstract",
              count: missingCount,
              label: "have no abstract, so no relevance decision was made: on your fetch list",
            },
          ],
        };
      }
      if (st.stage === 2) {
        return {
          ...st,
          count: papersCount + openCount,
          in_graph: stage3Count + drawnCount,
          dropped: openCount,
        };
      }
      return st;
    });
  }

  const merged: GraphPayload = {
    ...corePayload,
    nodes: [...nodeMap.values()],
    edges: mergedEdges,
    missing_abstracts: missingAbstracts,
    prisma: nextPrisma,
    pipeline: nextPipeline,
    admission_rule:
      candidatePayload.admission_rule !== undefined ? candidatePayload.admission_rule : corePayload.admission_rule,
  };
  delete merged.partial;
  delete merged.pending_candidates_count;
  return merged;
}
