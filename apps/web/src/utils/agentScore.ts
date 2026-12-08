// Haiku agent screening scores: constants, words, sort and filter logic shared by every view.
// Pure functions only, so they can be unit tested without a browser.
import type { AgentScreen, WorkKind } from "../types.ts";

/** Ink ramp for proximity 0 to 10. Colour carries magnitude only. */
export const PROXIMITY_RAMP = [
  "#f5f5f4",
  "#ecebe8",
  "#e0deda",
  "#cfccc6",
  "#b5b0a8",
  "#948e85",
  "#736d65",
  "#57534e",
  "#3f3b37",
  "#292524",
  "#1c1917",
];

const PROXIMITY_ANCHORS: Record<number, string> = {
  10: "direct competitor",
  8: "does a planned contribution",
  6: "direct evidence or method",
  4: "foundation the thesis builds on",
  2: "background",
  0: "no proximity",
};

/** Anchor words for a proximity value; odd values sit between two anchors. */
export function proximityAnchor(p: number): string {
  const v = Math.max(0, Math.min(10, Math.round(p)));
  return PROXIMITY_ANCHORS[v] ?? `between ${PROXIMITY_ANCHORS[v - 1]} and ${PROXIMITY_ANCHORS[v + 1]}`;
}

export type CriterionField = "human_thinking" | "model_behaviour" | "lineage_role" | "setting_closeness";
export type CriterionLetter = "H" | "M" | "L" | "S";

export const CRITERIA: Array<{ letter: CriterionLetter; field: CriterionField; label: string; anchors: [string, string, string, string] }> = [
  { letter: "H", field: "human_thinking", label: "Human thinking", anchors: ["none", "people only as users", "named process, one part", "named process, main subject"] },
  { letter: "M", field: "model_behaviour", label: "Model behaviour", anchors: ["no AI system", "AI as tool or other aim", "named behaviour, one part", "named behaviour, main subject"] },
  { letter: "L", field: "lineage_role", label: "Lineage role", anchors: ["no named lineage", "applies a named idea", "established antecedent", "source text"] },
  { letter: "S", field: "setting_closeness", label: "Setting", anchors: ["no human setting", "other professional or lab", "education or parallel domain", "school teachers"] },
];

export const KIND_ORDER: WorkKind[] = [
  "empirical_study",
  "theory_or_framework",
  "system_or_design",
  "review_or_synthesis",
  "benchmark_or_measure",
  "methods_reference",
  "policy_or_commentary",
  "other",
];

export const KIND_LABELS: Record<WorkKind, string> = {
  empirical_study: "Empirical study",
  theory_or_framework: "Theory or framework",
  system_or_design: "System or design",
  review_or_synthesis: "Review or synthesis",
  benchmark_or_measure: "Benchmark or measure",
  methods_reference: "Methods reference",
  policy_or_commentary: "Policy or commentary",
  other: "Other",
};

export type FlagField = "counter_evidence" | "different_sense" | "cannot_judge";
export const FLAGS: Array<{ field: FlagField; cls: string; glyph: string; name: string; title: string }> = [
  { field: "counter_evidence", cls: "ce", glyph: "⇄", name: "Counter evidence", title: "Counter evidence: reports a finding against the thesis's assumptions" },
  { field: "different_sense", cls: "ds", glyph: "≈", name: "Different sense", title: "Different sense: uses a thesis term in another meaning" },
  { field: "cannot_judge", cls: "cj", glyph: "?", name: "Cannot judge", title: "Cannot judge: scored from the title alone" },
];

const clampLevel = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(3, Math.round(n))) : 0;
};
export const levelOf = (s: AgentScreen, f: CriterionField): number => clampLevel(s[f]);

/**
 * A foundation is a source text: lineage role 3, the work that introduced or named a construct the
 * thesis builds on. It is a must read whatever its proximity (the prompt caps a foundation at 4).
 */
export const isFoundation = (s: AgentScreen | null | undefined): boolean => !!s && levelOf(s, "lineage_role") === 3;
export const FOUNDATION_TITLE = "Foundation, must read: a source text that introduced or named an idea the thesis builds on (lineage role 3). Proximity does not measure this.";

/** The whole score in words, for one aria-label. */
export function describeScore(s: AgentScreen | null): string {
  if (!s) return "Not scored yet";
  const parts = [
    `Proximity ${s.proximity} of 10`,
    s.include ? "suggested look" : "suggested skip",
    ...(isFoundation(s) ? ["foundation, must read"] : []),
    `human thinking ${levelOf(s, "human_thinking")}`,
    `model behaviour ${levelOf(s, "model_behaviour")}`,
    `lineage ${levelOf(s, "lineage_role")}`,
    `setting ${levelOf(s, "setting_closeness")}`,
    (KIND_LABELS[s.work_kind] ?? "Other").toLowerCase(),
    ...FLAGS.filter((f) => s[f.field]).map((f) => f.name.toLowerCase()),
  ];
  return parts.join(", ");
}

export function proximityTitle(s: AgentScreen): string {
  return `Proximity ${s.proximity} of 10: ${proximityAnchor(s.proximity)}. Haiku suggests ${s.include ? "a look" : "skipping"}.`;
}

export function criteriaTitle(s: AgentScreen): string {
  return CRITERIA.map((c) => `${c.label} ${levelOf(s, c.field)}/3`).join(" · ");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "haiku-v5-20261203" → "Haiku, prompt v5, scored 3 Dec 2026". */
export function provenanceOf(s: AgentScreen): string {
  const m = /^([a-z]+)-(v\d+[a-z]?)-(\d{4})(\d{2})(\d{2})$/i.exec(s.run_id ?? "");
  const model = m ? m[1][0].toUpperCase() + m[1].slice(1) : "Haiku";
  const prompt = s.prompt ?? (m ? m[2] : null);
  let date: string | null = null;
  if (m) date = `${Number(m[5])} ${MONTHS[Number(m[4]) - 1] ?? m[4]} ${m[3]}`;
  else if (s.scored_at && /^\d{4}-\d{2}-\d{2}/.test(s.scored_at)) {
    const [y, mo, d] = s.scored_at.slice(0, 10).split("-");
    date = `${Number(d)} ${MONTHS[Number(mo) - 1]} ${y}`;
  }
  const from = s.cannot_judge ? "from the title alone" : "from title and abstract";
  return [model, prompt ? `prompt ${prompt}` : null, date ? `scored ${date} ${from}` : `scored ${from}`].filter(Boolean).join(", ") + ".";
}

// ---------------------------------------------------------------------------------------------
// Sort

export type AgentKey = "P" | "H" | "M" | "L" | "S";
export const AGENT_KEYS: AgentKey[] = ["P", "H", "M", "L", "S"];
export const AGENT_KEY_LABELS: Record<AgentKey, string> = {
  P: "Proximity",
  H: "Human thinking",
  M: "Model behaviour",
  L: "Lineage role",
  S: "Setting closeness",
};
const KEY_FIELD: Record<Exclude<AgentKey, "P">, CriterionField> = {
  H: "human_thinking",
  M: "model_behaviour",
  L: "lineage_role",
  S: "setting_closeness",
};
export const isAgentKey = (k: unknown): k is AgentKey => typeof k === "string" && (AGENT_KEYS as string[]).includes(k);

export interface Scored {
  score: AgentScreen | null;
  /** Relevance score 0 to 100, the tie break; -1 when there is none. */
  relevance: number;
}

/**
 * Sort comparator, high to low. P ties fall back to relevance; H, M, L, S ties to proximity, then
 * relevance. Unscored works sort after every scored work.
 */
export function compareByAgentKey(a: Scored, b: Scored, key: AgentKey): number {
  if (!a.score || !b.score) {
    if (a.score) return -1;
    if (b.score) return 1;
    return b.relevance - a.relevance;
  }
  if (key !== "P") {
    const f = KEY_FIELD[key];
    const d = levelOf(b.score, f) - levelOf(a.score, f);
    if (d) return d;
  }
  return b.score.proximity - a.score.proximity || b.relevance - a.relevance;
}

// ---------------------------------------------------------------------------------------------
// Filters

export interface AgentFilters {
  /** Minimum proximity; 0 means All (unscored works pass only then). */
  minProximity: number;
  /** Minimum level per criterion, 0 meaning any. */
  crit: Record<CriterionLetter, number>;
  /** Kinds to keep; empty keeps all. */
  kinds: WorkKind[];
  ceOnly: boolean;
  hideDifferentSense: boolean;
  hideCannotJudge: boolean;
  suggestedOnly: boolean;
  /** Only source texts (lineage role 3). While set, the proximity minimum is ignored. */
  foundationsOnly: boolean;
}

export const EMPTY_AGENT_FILTERS: AgentFilters = {
  minProximity: 0,
  crit: { H: 0, M: 0, L: 0, S: 0 },
  kinds: [],
  ceOnly: false,
  hideDifferentSense: false,
  hideCannotJudge: false,
  suggestedOnly: false,
  foundationsOnly: false,
};

/** Number of agent filters that are set (for "Clear N filters" and the phone Filters pill). */
export function countAgentFilters(f: AgentFilters): number {
  return (
    (f.minProximity > 0 ? 1 : 0) +
    CRITERIA.filter((c) => (f.crit[c.letter] ?? 0) > 0).length +
    (f.kinds.length > 0 ? 1 : 0) +
    (f.ceOnly ? 1 : 0) +
    (f.hideDifferentSense ? 1 : 0) +
    (f.hideCannotJudge ? 1 : 0) +
    (f.suggestedOnly ? 1 : 0) +
    (f.foundationsOnly ? 1 : 0)
  );
}

/** All filters combine with AND. Unscored works pass only when no agent filter is set. */
export function matchesAgentFilters(s: AgentScreen | null, f: AgentFilters): boolean {
  if (!s) return countAgentFilters(f) === 0;
  if (f.foundationsOnly) {
    if (!isFoundation(s)) return false;
  } else if (f.minProximity > 0 && s.proximity < f.minProximity) return false;
  for (const c of CRITERIA) {
    const min = f.crit[c.letter] ?? 0;
    if (min > 0 && levelOf(s, c.field) < min) return false;
  }
  if (f.kinds.length > 0 && !f.kinds.includes(s.work_kind)) return false;
  if (f.ceOnly && !s.counter_evidence) return false;
  if (f.hideDifferentSense && s.different_sense) return false;
  if (f.hideCannotJudge && s.cannot_judge) return false;
  if (f.suggestedOnly && s.include !== 1) return false;
  return true;
}

/** any → ≥ 1 → ≥ 2 → 3 → any */
export const nextCriterionLevel = (v: number): number => (v >= 3 ? 0 : v + 1);

/** Restore filters saved by an earlier version, ignoring anything malformed. */
export function parseAgentFilters(raw: unknown): AgentFilters {
  const o = (raw && typeof raw === "object" ? raw : {}) as Partial<AgentFilters>;
  const crit = { ...EMPTY_AGENT_FILTERS.crit };
  for (const c of CRITERIA) crit[c.letter] = clampLevel(o.crit?.[c.letter]);
  return {
    minProximity: Math.max(0, Math.min(10, Number(o.minProximity) || 0)),
    crit,
    kinds: Array.isArray(o.kinds) ? o.kinds.filter((k): k is WorkKind => KIND_ORDER.includes(k as WorkKind)) : [],
    ceOnly: o.ceOnly === true,
    hideDifferentSense: o.hideDifferentSense === true,
    hideCannotJudge: o.hideCannotJudge === true,
    suggestedOnly: o.suggestedOnly === true,
    foundationsOnly: o.foundationsOnly === true,
  };
}

/** Works per proximity value 0 to 10, and how many are unscored. */
export function proximityHistogram(scores: Iterable<AgentScreen | null>): { bins: number[]; unscored: number } {
  const bins = new Array(11).fill(0);
  let unscored = 0;
  for (const s of scores) {
    if (!s) unscored++;
    else bins[Math.max(0, Math.min(10, Math.round(s.proximity)))]++;
  }
  return { bins, unscored };
}

/** Map proximity 0 to 10 onto the graph's ten size tiers (0 to 9); unscored uses the smallest. */
export const proximityTier = (s: AgentScreen | null): number => (s ? Math.min(9, Math.round((Math.max(0, Math.min(10, s.proximity)) * 9) / 10)) : 0);
