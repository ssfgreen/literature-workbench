// The work pipeline (stages 1 to 7), PRISMA verification classes and the token ledger summary,
// shared by `lit export` and the viewer's live graph endpoint.
import type { BudgetMeasurement, LedgerEntry, Paper } from "./schema.ts";

/**
 * The single linear path every work follows. A work is at exactly one stage, and each stage is a
 * subset of the one before it:
 *   1 identified  -> 2 filtered -> 3 included -> 4 full text held -> 5 ingested -> 6 read -> 7 synthesised
 */
export const PIPELINE_STAGES = [
  { stage: 1, key: "identified", label: "Identified", description: "Returned by a database query, a citation chain or a hand addition" },
  { stage: 2, key: "filtered", label: "Filtered", description: "Has an abstract and passed the automatic title/abstract pre-screen; awaiting your decision" },
  { stage: 3, key: "included", label: "Included", description: "Accepted into the catalogue" },
  { stage: 4, key: "fulltext", label: "Full text held", description: "PDF in Zotero or the library" },
  { stage: 5, key: "ingested", label: "Ingested", description: "Converted to Markdown in the store" },
  { stage: 6, key: "read", label: "Read", description: "Read or skimmed by you" },
  { stage: 7, key: "synthesised", label: "Synthesised", description: "Paper card written" },
] as const;

/** Stage of a catalogued work (3 to 7). Later stages require the earlier ones. */
export function paperStage(p: Pick<Paper, "markdown_path" | "zotero_status" | "read_depth">, hasCard: boolean): number {
  if (!p.markdown_path) return p.zotero_status === "in_zotero_pdf" ? 4 : 3;
  const read = p.read_depth === "human_skimmed" || p.read_depth === "human_read_deep";
  if (!read) return 5;
  return hasCard ? 7 : 6;
}

export type PrismaVerificationStatus = "database_verified" | "citation_verified" | "unverified_curated";

/** How a catalogued work entered: by a protocol database query, a citation chain, or by hand. */
export function classifyPaperVerification(p: { discovery_events?: Array<{ method: string }> | null }): PrismaVerificationStatus {
  const evs = p.discovery_events ?? [];
  if (evs.some((e) => e.method === "database_search" || e.method === "counter_hypothesis")) {
    return "database_verified";
  }
  if (evs.some((e) => e.method === "citation_backward" || e.method === "citation_forward")) {
    return "citation_verified";
  }
  return "unverified_curated";
}

export interface LedgerSummary {
  total_runs: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_usd: number;
  by_measurement: Record<BudgetMeasurement, number>;
  by_task: Record<string, { runs: number; usd: number; input: number; output: number }>;
}

/** Totals of token ledger rows. Rows read from the database may lack fields, so each one is optional. */
export function summarizeLedgerRows(rows: Array<Partial<LedgerEntry>> = []): LedgerSummary {
  const byMeasurement: Record<BudgetMeasurement, number> = {
    exact_api: 0,
    session_log: 0,
    estimated_local: 0,
  };
  const byTask: Record<string, { runs: number; usd: number; input: number; output: number }> = {};
  let totalIn = 0;
  let totalOut = 0;
  let totalUsd = 0;

  for (const r of rows) {
    totalIn += r.input_tokens ?? 0;
    totalOut += r.output_tokens ?? 0;
    totalUsd += r.estimated_usd ?? 0;
    if (r.measurement) byMeasurement[r.measurement] = (byMeasurement[r.measurement] || 0) + 1;
    if (r.task_type) {
      const t = (byTask[r.task_type] ||= { runs: 0, usd: 0, input: 0, output: 0 });
      t.runs += 1;
      t.usd = Number((t.usd + (r.estimated_usd ?? 0)).toFixed(4));
      t.input += r.input_tokens ?? 0;
      t.output += r.output_tokens ?? 0;
    }
  }

  return {
    total_runs: rows.length,
    total_input_tokens: totalIn,
    total_output_tokens: totalOut,
    total_usd: Number(totalUsd.toFixed(4)),
    by_measurement: byMeasurement,
    by_task: byTask,
  };
}
