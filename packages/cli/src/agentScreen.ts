// Agent screening scores: a language model's draft reading of each screening record (title and abstract)
// against the thesis brief. They are a reading aid for the owner, never a screening decision: importing
// them leaves `decision`, `decided_by`, `reason` and `rationale` untouched (provenance rule 3)
// and every score is stored as `provenance: "agent_draft"` (rule 4).
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "./config.ts";
import { loadPapers, loadScreeningLog, savePapers, saveScreeningLog } from "./store.ts";
import { admit, loadAdmissionConfig, type AdmissionConfig } from "./admission.ts";
import { hasUsableAbstract } from "@lit-workbench/core/abstractPolicy";
import { loadLitConfig, type LitConfig, type LitConfigRubricCriterion } from "./litConfig.ts";
import type { AgentScreen, Paper, ScreeningDecision } from "@lit-workbench/core/schema";

export interface AgentScreenRun {
  /** Names the scoring run, for example "haiku-v5-20261203". */
  run_id: string;
  model: string;
  /** Names the prompt the scores were made with, for example "v5". */
  prompt: string;
  /** YYYY-MM-DD of the scoring run. */
  date: string;
}

const DEFAULT_CRITERIA: LitConfigRubricCriterion[] = [
  { id: "human_thinking", required: true },
  { id: "model_behaviour", required: true },
  { id: "lineage_role", required: true },
  { id: "setting_closeness", required: true },
];
const FLAGS = ["counter_evidence", "different_sense", "cannot_judge"] as const;

function intIn(v: unknown, min: number, max: number): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** One line of a scores file, checked. Returns the reason it was refused as a string. */
export function parseAgentScreen(
  row: Record<string, unknown>,
  run: AgentScreenRun,
  config?: LitConfig
): AgentScreen | string {
  const cfg = config ?? loadLitConfig();
  const rubric = cfg.screening?.rubric;
  const [proxMin, proxMax] = rubric?.proximity_range ?? [0, 10];
  const defaultRange = rubric?.criterion_range ?? [0, 3];
  const criteriaList = rubric?.criteria !== undefined ? rubric.criteria : DEFAULT_CRITERIA;

  const proximity = intIn(row.proximity, proxMin, proxMax);
  if (proximity === null) return `proximity is not an integer from ${proxMin} to ${proxMax}`;
  const include = intIn(row.include, 0, 1);
  if (include === null) return "include is not 0 or 1";
  const out: Record<string, unknown> = { proximity, include };

  const nestedCriteria =
    row.criteria && typeof row.criteria === "object" && !Array.isArray(row.criteria)
      ? (row.criteria as Record<string, unknown>)
      : undefined;

  for (const c of criteriaList) {
    const [cMin, cMax] = c.range ?? defaultRange;
    const rawVal = row[c.id] !== undefined ? row[c.id] : nestedCriteria?.[c.id];
    if (rawVal === undefined || rawVal === null) {
      if (c.required !== false) return `${c.id} is not an integer from ${cMin} to ${cMax}`;
      continue;
    }
    const v = intIn(rawVal, cMin, cMax);
    if (v === null) return `${c.id} is not an integer from ${cMin} to ${cMax}`;
    out[c.id] = v;
  }

  if (!criteriaList.some((c) => c.id === "second_wave_alignment") && row.second_wave_alignment !== undefined && row.second_wave_alignment !== null) {
    const v = intIn(row.second_wave_alignment, defaultRange[0], defaultRange[1]);
    if (v === null) return `second_wave_alignment is not an integer from ${defaultRange[0]} to ${defaultRange[1]}`;
    out.second_wave_alignment = v;
  }
  if (row.base_proximity !== undefined && row.base_proximity !== null) {
    const v = intIn(row.base_proximity, proxMin, proxMax);
    if (v === null) return `base_proximity is not an integer from ${proxMin} to ${proxMax}`;
    out.base_proximity = v;
  }

  let effectiveProximity = proximity;
  for (const floor of rubric?.floors ?? []) {
    const critVal =
      typeof out[floor.criterion] === "number"
        ? (out[floor.criterion] as number)
        : typeof row[floor.criterion] === "number"
          ? (row[floor.criterion] as number)
          : undefined;
    if (critVal !== undefined && critVal >= floor.min_value && floor.min_proximity > effectiveProximity) {
      effectiveProximity = floor.min_proximity;
    }
  }
  if (effectiveProximity > proximity) {
    out.base_proximity = proximity;
    out.proximity = effectiveProximity;
  }

  if (typeof row.work_kind === "string" && row.work_kind.trim()) out.work_kind = row.work_kind.trim();
  const lenses = Array.isArray(row.lenses) ? row.lenses.filter((l): l is string => typeof l === "string" && l.trim() !== "") : [];
  if (lenses.length) out.lenses = lenses;
  for (const f of FLAGS) if (row[f] === true) out[f] = true;
  if (typeof row.about === "string" && row.about.trim()) out.about = row.about.trim();
  return {
    ...out,
    proximity: effectiveProximity,
    include: include as 0 | 1,
    provenance: "agent_draft",
    run_id: run.run_id,
    model: run.model,
    prompt: run.prompt,
    scored_at: run.date,
  };
}

/**
 * The proximity floor the second-wave alignment criterion sets (prompt v7): a source or defining framework
 * for a second-wave alignment strand (criterion 3) is at least 7, a work that applies or measures a strand
 * (criterion 2) at least 6. Without the criterion, or below 2, there is no floor.
 */
export function alignmentFloor(secondWaveAlignment: number | undefined): number {
  if (secondWaveAlignment === 3) return 7;
  if (secondWaveAlignment === 2) return 6;
  return 0;
}

export interface ImportAgentScreensResult {
  file: string;
  rows: number;
  written: number;
  unchanged: number;
  /** Records that already carried a score from an earlier run and now carry this one. */
  replaced: number;
  /** Of `written`, how many were catalogue works (data/papers.jsonl) rather than screening records. */
  papers_written: number;
  unknown_ids: string[];
  invalid: Array<{ id: string; why: string }>;
  dry_run: boolean;
}

/**
 * Merge a JSONL file of scores (one object per line, keyed by the screening record `id` or by a catalogue
 * work's `id`) into data/screening_log.jsonl or data/papers.jsonl as `agent_screen`. A screening record
 * id wins when both match. Nothing else on the record changes. A later line for the same id wins, and a
 * record scored before takes the new score.
 */
export function importAgentScreens(file: string, run: AgentScreenRun, opts: { dryRun?: boolean; config?: LitConfig } = {}): ImportAgentScreensResult {
  const cfg = opts.config ?? loadLitConfig();
  const lines = fs.readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  const log = loadScreeningLog();
  const byId = new Map<string, ScreeningDecision | Paper>(log.map((s) => [s.id, s]));
  const papers = loadPapers();
  const paperIds = new Set<string>();
  for (const p of papers) {
    if (byId.has(p.id)) continue;
    byId.set(p.id, p);
    paperIds.add(p.id);
  }
  const result: ImportAgentScreensResult = { file, rows: lines.length, written: 0, unchanged: 0, replaced: 0, papers_written: 0, unknown_ids: [], invalid: [], dry_run: Boolean(opts.dryRun) };
  const scores = new Map<string, AgentScreen>();
  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      result.invalid.push({ id: "", why: "not JSON" });
      continue;
    }
    const id = typeof row.id === "string" ? row.id : "";
    if (!id) {
      result.invalid.push({ id, why: "no id" });
      continue;
    }
    if (!byId.has(id)) {
      result.unknown_ids.push(id);
      continue;
    }
    const parsed = parseAgentScreen(row, run, cfg);
    if (typeof parsed === "string") result.invalid.push({ id, why: parsed });
    else scores.set(id, parsed);
  }
  for (const [id, score] of scores) {
    const rec = byId.get(id)!;
    if (rec.agent_screen && JSON.stringify(rec.agent_screen) === JSON.stringify(score)) {
      result.unchanged++;
      continue;
    }
    if (rec.agent_screen) result.replaced++;
    rec.agent_screen = score;
    result.written++;
    if (paperIds.has(id)) result.papers_written++;
  }
  if (!opts.dryRun && result.written > result.papers_written) saveScreeningLog(log);
  if (!opts.dryRun && result.papers_written) savePapers(papers);
  return result;
}

export interface AgentScreenStatus {
  /** Catalogue works, and how many of them carry a score. */
  papers: { total: number; scored: number };
  records: number;
  scored: number;
  unscored: number;
  by_run: Record<string, number>;
  include: number;
  proximity: Record<string, number>;
  /** Scored records by the automatic or human outcome they carry, and how many of each the model would look at. */
  by_decision: Record<string, { scored: number; include: number }>;
}

export function agentScreenStatus(log: ScreeningDecision[] = loadScreeningLog(), papers: Paper[] = loadPapers()): AgentScreenStatus {
  const st: AgentScreenStatus = { papers: { total: papers.length, scored: papers.filter((p) => p.agent_screen).length }, records: log.length, scored: 0, unscored: 0, by_run: {}, include: 0, proximity: {}, by_decision: {} };
  for (const s of log) {
    const a = s.agent_screen;
    if (!a) {
      st.unscored++;
      continue;
    }
    st.scored++;
    st.by_run[a.run_id] = (st.by_run[a.run_id] ?? 0) + 1;
    st.include += a.include;
    st.proximity[String(a.proximity)] = (st.proximity[String(a.proximity)] ?? 0) + 1;
    const d = (st.by_decision[s.decision] ??= { scored: 0, include: 0 });
    d.scored++;
    d.include += a.include;
  }
  return st;
}

/**
 * One row per scored screening record, for the viewer's screening table: the scores next to what the
 * pipeline and the owner have decided so far. The file covers every scored record, not only open
 * candidates, so it is kept small: no abstracts or queries (the viewer has them in graph.json for
 * candidates and in the database for the rest), a `url` only where there is no DOI, and what is the same
 * for a whole scoring run (model, prompt, date, provenance) once under `runs` rather than on every row.
 */
export function buildScreeningScores(log: ScreeningDecision[] = loadScreeningLog(), admission: AdmissionConfig = loadAdmissionConfig()): {
  generated_at: string;
  note: string;
  count: number;
  runs: Record<string, { provenance: "agent_draft"; model: string; prompt: string; scored_at: string; count: number }>;
  rows: Array<Record<string, unknown>>;
} {
  const runs: Record<string, { provenance: "agent_draft"; model: string; prompt: string; scored_at: string; count: number }> = {};
  const rows = log
    .filter((s) => s.agent_screen)
    .map((s) => {
      const { provenance, model, prompt, scored_at, ...score } = s.agent_screen!;
      const run = (runs[score.run_id] ??= { provenance, model, prompt, scored_at, count: 0 });
      run.count++;
      return {
        id: s.id,
        paper_id: s.paper_id,
        title: s.title,
        authors: (s.authors ?? []).slice(0, 3),
        year: s.year ?? null,
        venue: s.venue,
        doi: s.doi,
        url: s.doi ? undefined : s.url,
        source: s.source,
        run_id: s.run_id,
        citation_count: s.citation_count,
        has_abstract: Boolean(s.abstract && s.abstract.trim()),
        decision: s.decision,
        decided_by: s.decided_by,
        reason: s.reason,
        // Only open candidates (as drawn in graph.json) are admitted or held back.
        admission: s.decision === "maybe" && hasUsableAbstract(s.abstract) ? admit(s, admission) : undefined,
        agent_screen: score,
      };
    })
    .sort((x, y) => y.agent_screen.proximity - x.agent_screen.proximity || y.agent_screen.include - x.agent_screen.include || (y.agent_screen.lineage_role ?? 0) - (x.agent_screen.lineage_role ?? 0) || x.id.localeCompare(y.id));
  return {
    generated_at: new Date().toISOString(),
    note: "Agent draft scores (provenance agent_draft, see runs). A reading aid, not a screening decision: `decision` and `decided_by` are the pipeline's and the owner's.",
    count: rows.length,
    runs,
    rows,
  };
}

/** Written by `lit export` next to the viewer's graph.json. */
export function writeScreeningScores(): { file: string; count: number } {
  const payload = buildScreeningScores();
  const file = path.join(path.dirname(PATHS.viewerGraphJson), "screening_scores.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(payload), "utf8");
  return { file, count: payload.count };
}
