// Screening admission: which open candidates the Screening tab shows by default.
//
// The keyword pre-screen leaves thousands of records at "maybe". The admission rule reads each one's
// agent screening scores (agentScreen.ts) and admits the ones worth the owner's time; the rest are held
// back. Holding back is a view, not a decision: the record keeps its `decision` ("maybe"), stays in the
// store, the database and graph.json, and the viewer shows it under "see excluded". Changing the rule
// (research/screening_admission.json in the corpus repo) and re-running `lit export` moves records in
// or out; nothing is deleted and no human decision is touched (provenance rule 3).
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "./config.ts";
import type { ScreeningDecision } from "./schema.ts";

export interface AdmissionConfig {
  /** Short id the viewer shows, for example "v5-proximity-ge-4". Derived from the settings when absent. */
  id?: string;
  label?: string;
  description?: string;
  /** false admits every open candidate (the rule is switched off). */
  enabled: boolean;
  /** Admit a scored candidate whose proximity is at least this (0 to 10). */
  min_proximity: number;
  /** Also admit foundations: include suggestion 1 and lineage_role at least this. null switches it off. */
  foundation_min_lineage: number | null;
  /** Always admit an item from the owner's Zotero library. */
  keep_zotero_picks: boolean;
  /** Admit a candidate no scoring run has read yet, so new search results are not hidden unseen. */
  admit_unscored: boolean;
}

export const DEFAULT_ADMISSION: AdmissionConfig = {
  enabled: true,
  min_proximity: 4,
  foundation_min_lineage: 2,
  keep_zotero_picks: true,
  admit_unscored: true,
};

export interface Admission {
  admitted: boolean;
  /** The rule id. */
  rule: string;
  /** Why: for a held back record, what it fell short of; for an admitted one, the clause that admitted it. */
  reason?: string;
}

export function admissionConfigPath(): string {
  return path.join(PATHS.researchDir, "screening_admission.json");
}

export function ruleId(c: AdmissionConfig): string {
  if (c.id) return c.id;
  if (!c.enabled) return "all-open-candidates";
  return `v5-proximity-ge-${c.min_proximity}`;
}

/** The rule in the corpus repo, over the defaults. A missing file means the defaults. */
export function loadAdmissionConfig(file = admissionConfigPath()): AdmissionConfig {
  if (!fs.existsSync(file)) return { ...DEFAULT_ADMISSION };
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AdmissionConfig>;
  const c: AdmissionConfig = { ...DEFAULT_ADMISSION, ...raw };
  if (!Number.isInteger(c.min_proximity) || c.min_proximity < 0 || c.min_proximity > 10) {
    throw new Error(`${file}: min_proximity must be an integer from 0 to 10`);
  }
  if (c.foundation_min_lineage !== null && (!Number.isInteger(c.foundation_min_lineage) || c.foundation_min_lineage < 0 || c.foundation_min_lineage > 3)) {
    throw new Error(`${file}: foundation_min_lineage must be an integer from 0 to 3, or null`);
  }
  return c;
}

export function describeRule(c: AdmissionConfig): string {
  if (!c.enabled) return "Every open candidate is admitted (the admission rule is off).";
  const parts = [
    "a human has decided on it",
    ...(c.keep_zotero_picks ? ["it is in your Zotero library"] : []),
    ...(c.admit_unscored ? ["no agent scoring run has read it yet"] : []),
    `its agent proximity is ${c.min_proximity} or above`,
    ...(c.foundation_min_lineage !== null ? [`the agent suggests including it and its lineage role is ${c.foundation_min_lineage} or above (a foundation)`] : []),
  ];
  return `An open candidate is admitted to Screening when ${parts.slice(0, -1).join(", ")} or ${parts[parts.length - 1]}. The rest are held back: kept, not decided, and shown under "see excluded". Agent scores are drafts; the rule only orders what you see first.`;
}

export function admit(s: ScreeningDecision, c: AdmissionConfig): Admission {
  const rule = ruleId(c);
  if (!c.enabled) return { admitted: true, rule };
  if (s.decided_by === "human_verified") return { admitted: true, rule, reason: "human decision" };
  if (c.keep_zotero_picks && s.zotero_item_key) return { admitted: true, rule, reason: "Zotero pick" };
  const a = s.agent_screen;
  if (!a) return c.admit_unscored ? { admitted: true, rule, reason: "not scored yet" } : { admitted: false, rule, reason: "not scored yet" };
  if (a.proximity >= c.min_proximity) return { admitted: true, rule, reason: `proximity ${a.proximity}` };
  if (c.foundation_min_lineage !== null && a.include === 1 && (a.lineage_role ?? 0) >= c.foundation_min_lineage) {
    return { admitted: true, rule, reason: `foundation (lineage ${a.lineage_role ?? 0})` };
  }
  return { admitted: false, rule, reason: `proximity ${a.proximity} below ${c.min_proximity}` };
}

export interface AdmissionSummary {
  id: string;
  label: string;
  description: string;
  config: AdmissionConfig;
  counts: { admitted: number; held_back: number; excluded: number; needs_abstract: number };
  /** Admitted candidates by the clause that admitted them. */
  admitted_by: Record<string, number>;
}

export function summariseAdmission(
  candidates: ScreeningDecision[],
  c: AdmissionConfig,
  other: { excluded: number; needs_abstract: number }
): AdmissionSummary {
  const counts = { admitted: 0, held_back: 0, excluded: other.excluded, needs_abstract: other.needs_abstract };
  const admittedBy: Record<string, number> = {};
  for (const s of candidates) {
    const a = admit(s, c);
    if (a.admitted) {
      counts.admitted++;
      const key = (a.reason ?? "rule off").replace(/^proximity \d+$/, "proximity").replace(/^foundation .*$/, "foundation");
      admittedBy[key] = (admittedBy[key] ?? 0) + 1;
    } else counts.held_back++;
  }
  return {
    id: ruleId(c),
    label: c.label ?? (c.enabled ? `Agent proximity ${c.min_proximity}+ or foundations, plus Zotero picks` : "All open candidates"),
    description: c.description ?? describeRule(c),
    config: c,
    counts,
    admitted_by: admittedBy,
  };
}
