import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir } from "./config.ts";
import { appendJsonl, loadPapers, readJsonl } from "./store.ts";
import type { BudgetMeasurement, CostPriors, LedgerEntry, TaskType } from "./schema.ts";

const DEFAULT_PRIORS: CostPriors = {
  ewma_alpha: 0.3,
  pricing_per_million_usd: {
    haiku: { input: 0.8, output: 4.0, cached_input: 0.08 },
    sonnet: { input: 3.0, output: 15.0, cached_input: 0.3 },
    opus: { input: 15.0, output: 75.0, cached_input: 1.5 },
    flash: { input: 0.15, output: 0.6, cached_input: 0.0375 },
    pro: { input: 1.25, output: 10.0, cached_input: 0.31 },
  },
  tasks: {
    abstract_screen: {
      samples: 0,
      avg_input_per_unit: 380,
      avg_output_per_unit: 75,
      updated_at: new Date().toISOString(),
    },
    full_text_card: {
      samples: 0,
      avg_input_per_unit: 16500,
      avg_output_per_unit: 1800,
      source_multiplier: 1.25,
      updated_at: new Date().toISOString(),
    },
    lineage_synthesis: {
      samples: 0,
      avg_input_per_unit: 3200,
      avg_output_per_unit: 900,
      updated_at: new Date().toISOString(),
    },
    deep_search_round: {
      samples: 0,
      avg_input_per_unit: 18000,
      avg_output_per_unit: 2500,
      updated_at: new Date().toISOString(),
    },
    query_expansion: {
      samples: 0,
      avg_input_per_unit: 1500,
      avg_output_per_unit: 400,
      updated_at: new Date().toISOString(),
    },
  },
};

export function loadCostPriors(): CostPriors {
  if (!fs.existsSync(PATHS.costPriorsJson)) {
    ensureDir(PATHS.dataDir);
    fs.writeFileSync(PATHS.costPriorsJson, JSON.stringify(DEFAULT_PRIORS, null, 2) + "\n", "utf8");
    return structuredClone(DEFAULT_PRIORS);
  }
  return JSON.parse(fs.readFileSync(PATHS.costPriorsJson, "utf8")) as CostPriors;
}

/** The cost priors without writing anything: the defaults when data/cost_priors.json does not exist yet. */
export function readCostPriors(): CostPriors {
  if (!fs.existsSync(PATHS.costPriorsJson)) return structuredClone(DEFAULT_PRIORS);
  return JSON.parse(fs.readFileSync(PATHS.costPriorsJson, "utf8")) as CostPriors;
}

export function saveCostPriors(priors: CostPriors): void {
  ensureDir(PATHS.dataDir);
  fs.writeFileSync(PATHS.costPriorsJson, JSON.stringify(priors, null, 2) + "\n", "utf8");
}

export function estimateTokensFromText(text: string): number {
  // Reliable English academic markdown heuristic (~3.8 chars/token)
  return Math.ceil(text.length / 3.8);
}

export function estimateFileTokens(relPath: string): number {
  const full = path.isAbsolute(relPath) ? relPath : path.join(PATHS.repoRoot, relPath);
  if (!fs.existsSync(full)) return 0;
  const stats = fs.statSync(full);
  return Math.ceil(stats.size / 3.8);
}

export function computeUsd(
  priors: CostPriors,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0
): number {
  const key = model.toLowerCase();
  const rate =
    priors.pricing_per_million_usd[key] ||
    Object.entries(priors.pricing_per_million_usd).find(([k]) => key.includes(k))?.[1] ||
    priors.pricing_per_million_usd.sonnet;
  const uncachedInput = Math.max(0, inputTokens - cachedTokens);
  return (
    (uncachedInput * rate.input + cachedTokens * rate.cached_input + outputTokens * rate.output) /
    1_000_000
  );
}

export function logLedgerEntry(entry: Omit<LedgerEntry, "timestamp" | "estimated_usd"> & { estimated_usd?: number }): LedgerEntry {
  const priors = loadCostPriors();
  const usd =
    entry.estimated_usd ??
    computeUsd(priors, entry.model, entry.input_tokens, entry.output_tokens, entry.cached_tokens ?? 0);
  const full: LedgerEntry = {
    ...entry,
    timestamp: new Date().toISOString(),
    estimated_usd: Number(usd.toFixed(4)),
  };
  appendJsonl(PATHS.ledgerJsonl, full);

  // Update EWMA prior for this task_type
  const stat = priors.tasks[entry.task_type];
  if (stat && entry.unit_count > 0) {
    const obsIn = entry.input_tokens / entry.unit_count;
    const obsOut = entry.output_tokens / entry.unit_count;
    const alpha = stat.samples === 0 ? 1.0 : priors.ewma_alpha;
    stat.avg_input_per_unit = Math.round((1 - alpha) * stat.avg_input_per_unit + alpha * obsIn);
    stat.avg_output_per_unit = Math.round((1 - alpha) * stat.avg_output_per_unit + alpha * obsOut);
    if (entry.source_tokens && entry.source_tokens > 0 && stat.source_multiplier !== undefined) {
      const obsMult = entry.input_tokens / entry.source_tokens;
      stat.source_multiplier = Number(((1 - alpha) * stat.source_multiplier + alpha * obsMult).toFixed(2));
    }
    stat.samples += 1;
    stat.updated_at = full.timestamp;
    saveCostPriors(priors);
  }
  return full;
}

export interface BudgetForecast {
  task_type: TaskType;
  unit_count: number;
  source_tokens?: number;
  estimated_input_tokens: number;
  estimated_output_tokens: number;
  prior_samples: number;
  cost_by_model_usd: Record<string, number>;
  gate_triggered: boolean;
  paper_breakdown?: Array<{ id: string; tokens: number; markdown_path?: string }>;
}

export function forecastFullTextPapers(paperIds: string[], priors: CostPriors = loadCostPriors()): BudgetForecast {
  const stat = priors.tasks.full_text_card;
  const all = new Map(loadPapers().map((p) => [p.id, p]));

  const breakdown: Array<{ id: string; tokens: number; markdown_path?: string }> = [];
  let sourceTokens = 0;

  for (const id of paperIds) {
    const p = all.get(id);
    if (!p) continue;
    const tok = p.markdown_path ? estimateFileTokens(p.markdown_path) : stat.avg_input_per_unit;
    sourceTokens += tok;
    breakdown.push({ id, tokens: tok, markdown_path: p.markdown_path });
  }

  const mult = stat.source_multiplier ?? 1.25;
  const estIn = Math.round(sourceTokens * mult);
  const estOut = Math.round(breakdown.length * stat.avg_output_per_unit);
  const costByModel: Record<string, number> = {};
  for (const m of Object.keys(priors.pricing_per_million_usd)) {
    costByModel[m] = Number(computeUsd(priors, m, estIn, estOut).toFixed(4));
  }

  return {
    task_type: "full_text_card",
    unit_count: breakdown.length,
    source_tokens: sourceTokens,
    estimated_input_tokens: estIn,
    estimated_output_tokens: estOut,
    prior_samples: stat.samples,
    cost_by_model_usd: costByModel,
    gate_triggered: estIn >= 50_000 || breakdown.length >= 2,
    paper_breakdown: breakdown,
  };
}

export function forecastTask(taskType: TaskType, unitCount: number, priors: CostPriors = loadCostPriors()): BudgetForecast {
  const stat = priors.tasks[taskType];
  const estIn = Math.round(stat.avg_input_per_unit * unitCount);
  const estOut = Math.round(stat.avg_output_per_unit * unitCount);
  const costByModel: Record<string, number> = {};
  for (const m of Object.keys(priors.pricing_per_million_usd)) {
    costByModel[m] = Number(computeUsd(priors, m, estIn, estOut).toFixed(4));
  }
  return {
    task_type: taskType,
    unit_count: unitCount,
    estimated_input_tokens: estIn,
    estimated_output_tokens: estOut,
    prior_samples: stat.samples,
    cost_by_model_usd: costByModel,
    gate_triggered: estIn >= 50_000 || (costByModel.sonnet ?? 0) >= 0.5,
  };
}

export function summarizeLedger(): {
  total_runs: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_usd: number;
  by_measurement: Record<BudgetMeasurement, number>;
  by_task: Record<string, { runs: number; usd: number; input: number; output: number }>;
} {
  const rows = readJsonl<LedgerEntry>(PATHS.ledgerJsonl);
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
    totalIn += r.input_tokens;
    totalOut += r.output_tokens;
    totalUsd += r.estimated_usd;
    byMeasurement[r.measurement] = (byMeasurement[r.measurement] || 0) + 1;
    const t = (byTask[r.task_type] ||= { runs: 0, usd: 0, input: 0, output: 0 });
    t.runs += 1;
    t.usd = Number((t.usd + r.estimated_usd).toFixed(4));
    t.input += r.input_tokens;
    t.output += r.output_tokens;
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
