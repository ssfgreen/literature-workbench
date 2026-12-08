// Types and pure helpers for a v3 agent extraction (schema 3.0), as /api/extractions
// returns it in `body`. Every value is an unreviewed agent draft. The page shows the typed rows as they
// are; nothing here judges a paper.

export type Direction = "positive" | "negative" | "null" | "na";

export interface Ref {
  type: "construct" | "measure" | "condition" | "condition_group" | "population" | "free" | string;
  id: string | null;
  text: string | null;
}

export interface Quote {
  qid: string;
  page: number | null;
  region?: string;
  text: string;
  verified?: boolean;
  match?: number;
}

export interface Claim {
  cid: string;
  study_id?: string | null;
  kind: string;
  subject: Ref | null;
  relation: string;
  object: Ref | null;
  comparator?: Ref | null;
  moderator?: Ref | null;
  condition_subset?: string | null;
  direction?: string | null;
  evidence_type?: string;
  evidence_status?: string;
  basis?: string;
  author_hedged?: boolean;
  label?: string;
  qid?: string | null;
}

export interface Effect {
  eid: string;
  cid: string;
  measure_id?: string | null;
  subset?: string | null;
  group_a?: string | null;
  value_a?: number | null;
  group_b?: string | null;
  value_b?: number | null;
  estimate_type?: string | null;
  estimate?: number | null;
  stat_type?: string | null;
  stat_value?: number | null;
  p_op?: string | null;
  p?: number | null;
  n?: number | null;
  locator?: string | null;
}

export interface Measure {
  measure_id: string;
  study_id?: string;
  construct_id?: string | null;
  label: string;
  outcome_role?: string;
  type?: string;
  self_report?: boolean;
  qid?: string | null;
}

export interface Condition {
  cond_id: string;
  label: string;
  role?: string;
  n?: number | null;
  qid?: string | null;
}

export interface ConditionGroup {
  group_id: string;
  label: string;
  members: string[];
}

export interface Study {
  study_id: string;
  label?: string | null;
  design?: string;
  assignment?: string | null;
  baseline_type?: string | null;
  n_recruited?: number | null;
  n_analysed?: number | null;
  exclusions?: Array<{ reason: string; n: number | null }>;
  power_analysis_reported?: boolean;
  intervention_locus?: Array<{ locus: string; status: string }>;
  conditions?: Condition[];
  condition_groups?: ConditionGroup[];
}

export interface Lineage {
  bid: string;
  ref_number?: number | null;
  first_author?: string | null;
  year?: number | null;
  target_kind?: string;
  relationship?: string;
  role?: string | null;
  in_store?: boolean;
  target_key?: string | null;
  qid?: string | null;
}

export interface Limitation {
  lim_id: string;
  category: string;
  about?: string;
  label: string;
  qid?: string | null;
}

export interface Definition {
  did: string;
  construct_id?: string | null;
  term_as_written: string;
  definition_kind?: string;
  definition_origin?: string;
  discipline_lens?: string;
  def_qid?: string | null;
}

export interface Locator {
  lid: string;
  page: number | null;
  label: string;
}

export interface Extraction {
  paper_id?: string;
  schema_version?: string;
  facets?: Record<string, unknown> & {
    study_design?: string;
    setting?: string;
    task_epistemics?: string;
    time_horizon?: string;
    actor_role?: string;
    domain?: string;
    topic_label?: string | null;
    participant_domain_expertise?: string;
    unaided_post_ai_transfer_tested?: string;
    session_minutes_typical?: number | null;
    countries?: string[];
    education_phase?: string[];
    analysis_tags?: string[];
    task?: { type?: string; ai_role?: string; n_items?: number | null };
    participants?: { role?: string; recruitment_source?: string };
    intervention_locus?: Array<{ locus: string; status: string }>;
    open_materials?: { preregistered?: string; data_shared?: string; materials_shared?: string };
  };
  studies?: Study[];
  measures?: Measure[];
  quotes?: Quote[];
  locators?: Locator[];
  claims?: Claim[];
  effects?: Effect[];
  lineage?: Lineage[];
  limitations?: Limitation[];
  definitions?: Definition[];
}

/** A body is shown as v3 only when it has the arrays the page renders; anything else falls back to raw JSON. */
export function asExtraction(body: unknown): Extraction | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Extraction;
  return Array.isArray(b.claims) && Array.isArray(b.quotes) ? b : null;
}

/** Direction for display: a null finding or a "no difference" relation counts as null, whatever the row says. */
export function directionOf(c: Pick<Claim, "kind" | "relation" | "direction">): Direction {
  if (c.kind === "null_finding" || c.relation === "no_difference") return "null";
  return c.direction === "positive" || c.direction === "negative" || c.direction === "null" ? c.direction : "na";
}

export const RELATION_TEXT: Record<string, string> = {
  increases: "↑ increases",
  decreases: "↓ decreases",
  associated_positive: "+ associated",
  associated_negative: "− associated",
  no_difference: "= no difference",
  requires: "requires",
  prevalence_of: "% prevalence",
  reported_by_participants: "reported",
};

export const humanise = (s: string | null | undefined): string => (s ?? "").replace(/_/g, " ");

/** The readable name of a claim's subject or object: a measure's label, a condition's label, or the text. */
export function refLabel(x: Extraction, r: Ref | null | undefined): string {
  if (!r) return "";
  if (r.type === "measure") return x.measures?.find((m) => m.measure_id === r.id)?.label ?? r.id ?? "";
  if (r.type === "condition_group") {
    for (const s of x.studies ?? []) for (const g of s.condition_groups ?? []) if (g.group_id === r.id) return g.label;
  }
  if (r.type === "condition") {
    for (const s of x.studies ?? []) for (const c of s.conditions ?? []) if (c.cond_id === r.id) return c.label;
  }
  if (r.type === "construct" && r.id) return humanise(r.id);
  return r.text ?? r.id ?? "";
}

/** Claims grouped by kind, in reading order: findings, nulls, themes, arguments, proposals, then the rest. */
export function claimsByKind(claims: Claim[]): Array<{ kind: string; claims: Claim[] }> {
  const order = ["finding", "null_finding", "theme", "argument", "proposal", "prediction"];
  const rank = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
  const groups = new Map<string, Claim[]>();
  for (const c of claims) groups.set(c.kind, [...(groups.get(c.kind) ?? []), c]);
  return [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0])).map(([kind, cs]) => ({ kind, claims: cs }));
}

export function directionCounts(claims: Claim[]): Record<Direction, number> {
  const out: Record<Direction, number> = { positive: 0, null: 0, negative: 0, na: 0 };
  for (const c of claims) out[directionOf(c)] += 1;
  return out;
}

/** Library tags split by kind for the paper page: method-, rqN, list:, a few status tags, and the rest as topics. */
export function groupTags(tags: string[]): Array<{ label: string; tags: string[] }> {
  const groups: Record<string, string[]> = { Topic: [], Method: [], "Research questions": [], Lists: [], Status: [] };
  const status = new Set(["correction-needed", "preprint", "dis-target", "needs-check"]);
  for (const t of tags) {
    if (t.startsWith("method-")) groups.Method.push(t.slice(7));
    else if (/^rq\d/i.test(t)) groups["Research questions"].push(t.toUpperCase());
    else if (t.startsWith("list:")) groups.Lists.push(t.slice(5));
    else if (status.has(t)) groups.Status.push(t);
    else groups.Topic.push(t);
  }
  return Object.entries(groups)
    .filter(([, ts]) => ts.length > 0)
    .map(([label, ts]) => ({ label, tags: ts }));
}
