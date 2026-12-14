// One filter set for Library, Graph, Screening, Triage and the Reading List.
//
// Every view reads the same `UnifiedFilters` (shared, kept in this browser) and declares which
// sections it shows. A section a view does not show has no effect there, so nothing is ever
// filtered by a control you cannot see. Pure: no React, no browser, so it can be tested.

import type { Discipline, PaperNode, WorkKind } from "../types.ts";
import { DISCIPLINE_ORDER, agentScreenOf, relevanceOf } from "../types.ts";
import { CRITERIA, EMPTY_AGENT_FILTERS, KIND_ORDER, countAgentFilters, matchesAgentFilters, parseAgentFilters, type AgentFilters } from "./agentScore.ts";
import { matchesTierFilter, type TierKey } from "./venueTier.ts";

export type ViewId = "library" | "graph" | "screening" | "triage" | "reading";

export type SectionId =
  | "proximity"
  | "kind"
  | "tier"
  | "discipline"
  | "flags"
  | "criteria"
  | "relevance"
  | "lens"
  | "fullText"
  | "readingList"
  | "keywords";

/** Full text state: the graph's old "PDF & Ingestion" filter. */
export type FullTextFilter = "all" | "no_pdf" | "awaiting_ingest" | "not_ingested" | "ingested";
export const FULL_TEXT_OPTIONS: FullTextFilter[] = ["all", "no_pdf", "awaiting_ingest", "not_ingested", "ingested"];

export const PROXIMITY_CUTS = [0, 2, 4, 6, 8];
export const RELEVANCE_CUTS = [0, 30, 50, 70];
const TIER_KEYS: TierKey[] = ["1", "2", "3", "none"];

export interface UnifiedFilters {
  /** Proximity, criteria, kind of work, flags and Suggested only. */
  agent: AgentFilters;
  tiers: TierKey[];
  disciplines: Discipline[];
  /** 0 means any relevance score. */
  minRelevance: number;
  /** Works in any of these lenses; empty keeps all. */
  lenses: string[];
  /** Whether a lens the export inferred (not found by a lens search) counts. */
  includeInferredLens: boolean;
  fullText: FullTextFilter;
  onReadingList: boolean;
  /** Lower-cased reading list tags; a work passes when its reading list entry carries any of them. Empty keeps all. */
  readingListTags: string[];
  /** Lower-cased keywords; a work passes when it carries any of them. */
  keywords: string[];
}

export const EMPTY_UNIFIED_FILTERS: UnifiedFilters = {
  agent: EMPTY_AGENT_FILTERS,
  tiers: [],
  disciplines: [],
  minRelevance: 0,
  lenses: [],
  includeInferredLens: true,
  fullText: "all",
  onReadingList: false,
  readingListTags: [],
  keywords: [],
};

/** Sections in the order the sidebar shows them, and which start open. */
export const SECTION_ORDER: SectionId[] = [
  "proximity",
  "kind",
  "tier",
  "discipline",
  "flags",
  "criteria",
  "relevance",
  "lens",
  "fullText",
  "readingList",
  "keywords",
];

export const DEFAULT_OPEN: ReadonlySet<SectionId> = new Set<SectionId>(["proximity", "kind", "tier", "discipline", "flags"]);

/**
 * Sections per view. Screening and Triage leave out Full text: Screening candidates have none yet,
 * and Triage's header already chooses by full text state. The Reading List leaves out "on the reading list".
 */
export const VIEW_SECTIONS: Record<ViewId, SectionId[]> = {
  library: SECTION_ORDER,
  graph: SECTION_ORDER,
  screening: SECTION_ORDER.filter((s) => s !== "fullText"),
  triage: SECTION_ORDER.filter((s) => s !== "fullText"),
  reading: SECTION_ORDER.filter((s) => s !== "readingList"),
};

export interface FilterCtx {
  view: ViewId;
  readingListIds?: ReadonlySet<string>;
  /** Reading list tags by catalogue paper id, as written on the list (any case). */
  readingListTags?: ReadonlyMap<string, readonly string[]>;
  /** Sections to leave out of this test, e.g. ["proximity"] for the graph's histogram. */
  skip?: SectionId[];
}

const has = (view: ViewId, s: SectionId, skip?: SectionId[]) => VIEW_SECTIONS[view].includes(s) && !(skip ?? []).includes(s);

/** The agent filters a view applies: those of the sections it shows. */
export function agentFiltersFor(f: AgentFilters, view: ViewId, skip?: SectionId[]): AgentFilters {
  const on = (s: SectionId) => has(view, s, skip);
  return {
    minProximity: on("proximity") ? f.minProximity : 0,
    crit: on("criteria") ? f.crit : EMPTY_AGENT_FILTERS.crit,
    kinds: on("kind") ? f.kinds : [],
    ceOnly: on("flags") && f.ceOnly,
    hideDifferentSense: on("flags") && f.hideDifferentSense,
    hideCannotJudge: on("flags") && f.hideCannotJudge,
    suggestedOnly: on("flags") && f.suggestedOnly,
    foundationsOnly: on("flags") && f.foundationsOnly,
  };
}

export function matchesFullText(n: Pick<PaperNode, "markdown_path" | "zotero_status">, filter: FullTextFilter): boolean {
  if (filter === "all") return true;
  const ingested = Boolean(n.markdown_path);
  if (filter === "ingested") return ingested;
  if (filter === "not_ingested") return !ingested;
  if (filter === "awaiting_ingest") return !ingested && n.zotero_status === "in_zotero_pdf";
  return !ingested && n.zotero_status !== "in_zotero_pdf";
}

/** Whether a work passes every filter the view shows. A missing work (a reading list entry with no catalogue record) passes only when none is set. */
export function matchesUnifiedFilters(n: PaperNode | null | undefined, f: UnifiedFilters, ctx: FilterCtx): boolean {
  const { view, skip } = ctx;
  const on = (s: SectionId) => has(view, s, skip);
  if (!n) return countUnifiedFilters({ ...f, onReadingList: false, readingListTags: [] }, view, skip) === 0;
  const agent = agentFiltersFor(f.agent, view, skip);
  if (countAgentFilters(agent) > 0 && !matchesAgentFilters(agentScreenOf(n), agent)) return false;
  if (on("tier") && f.tiers.length > 0 && !matchesTierFilter(n.venue, new Set(f.tiers))) return false;
  if (on("discipline") && f.disciplines.length > 0 && !f.disciplines.includes(n.discipline)) return false;
  if (on("relevance") && f.minRelevance > 0 && (relevanceOf(n)?.score ?? 0) < f.minRelevance) return false;
  if (on("lens") && f.lenses.length > 0 && !(n.lenses ?? []).some((l) => f.lenses.includes(l.lens_id) && (f.includeInferredLens || !l.inferred))) return false;
  if (on("fullText") && !matchesFullText(n, f.fullText)) return false;
  if (on("readingList") && f.onReadingList && !ctx.readingListIds?.has(n.id)) return false;
  if (on("readingList") && f.readingListTags.length > 0 && !(ctx.readingListTags?.get(n.id) ?? []).some((t) => f.readingListTags.includes(t.toLowerCase()))) return false;
  if (on("keywords") && f.keywords.length > 0 && !keywordsOfWork(n).some((k) => f.keywords.includes(k.trim().toLowerCase()))) return false;
  return true;
}

/** How many filters the view applies, for the Filters button and "Clear N". One per criterion and per flag; one per other section. */
export function countUnifiedFilters(f: UnifiedFilters, view: ViewId, skip?: SectionId[]): number {
  const on = (s: SectionId) => has(view, s, skip);
  return (
    countAgentFilters(agentFiltersFor(f.agent, view, skip)) +
    (on("tier") && f.tiers.length > 0 ? 1 : 0) +
    (on("discipline") && f.disciplines.length > 0 ? 1 : 0) +
    (on("relevance") && f.minRelevance > 0 ? 1 : 0) +
    (on("lens") && f.lenses.length > 0 ? 1 : 0) +
    (on("fullText") && f.fullText !== "all" ? 1 : 0) +
    (on("readingList") && f.onReadingList ? 1 : 0) +
    (on("readingList") && f.readingListTags.length > 0 ? 1 : 0) +
    (on("keywords") && f.keywords.length > 0 ? 1 : 0)
  );
}

/** Per section counts, for the badge on a folded section. */
export function sectionCount(f: UnifiedFilters, s: SectionId): number {
  switch (s) {
    case "proximity":
      return f.agent.minProximity > 0 ? 1 : 0;
    case "kind":
      return f.agent.kinds.length;
    case "tier":
      return f.tiers.length;
    case "discipline":
      return f.disciplines.length;
    case "flags":
      return [f.agent.ceOnly, f.agent.hideDifferentSense, f.agent.hideCannotJudge, f.agent.suggestedOnly, f.agent.foundationsOnly].filter(Boolean).length;
    case "criteria":
      return CRITERIA.filter((c) => f.agent.crit[c.letter] > 0).length;
    case "relevance":
      return f.minRelevance > 0 ? 1 : 0;
    case "lens":
      return f.lenses.length;
    case "fullText":
      return f.fullText !== "all" ? 1 : 0;
    case "readingList":
      return (f.onReadingList ? 1 : 0) + f.readingListTags.length;
    case "keywords":
      return f.keywords.length;
  }
}

/** Clears what the view shows and keeps the rest (a filter only another view shows stays set there). */
export function clearUnifiedFilters(f: UnifiedFilters, view: ViewId): UnifiedFilters {
  const on = (s: SectionId) => has(view, s);
  const a = f.agent;
  return {
    agent: {
      minProximity: on("proximity") ? 0 : a.minProximity,
      crit: on("criteria") ? EMPTY_AGENT_FILTERS.crit : a.crit,
      kinds: on("kind") ? [] : a.kinds,
      ceOnly: on("flags") ? false : a.ceOnly,
      hideDifferentSense: on("flags") ? false : a.hideDifferentSense,
      hideCannotJudge: on("flags") ? false : a.hideCannotJudge,
      suggestedOnly: on("flags") ? false : a.suggestedOnly,
      foundationsOnly: on("flags") ? false : a.foundationsOnly,
    },
    tiers: on("tier") ? [] : f.tiers,
    disciplines: on("discipline") ? [] : f.disciplines,
    minRelevance: on("relevance") ? 0 : f.minRelevance,
    lenses: on("lens") ? [] : f.lenses,
    includeInferredLens: f.includeInferredLens,
    fullText: on("fullText") ? "all" : f.fullText,
    onReadingList: on("readingList") ? false : f.onReadingList,
    readingListTags: on("readingList") ? [] : f.readingListTags,
    keywords: on("keywords") ? [] : f.keywords,
  };
}

/** Restore filters saved by an earlier version, ignoring anything malformed. */
export function parseUnifiedFilters(raw: unknown): UnifiedFilters {
  const o = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof UnifiedFilters, unknown>>;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const rel = Number(o.minRelevance);
  return {
    agent: parseAgentFilters(o.agent),
    tiers: strings(o.tiers).filter((t): t is TierKey => (TIER_KEYS as string[]).includes(t)),
    disciplines: strings(o.disciplines).filter((d): d is Discipline => (DISCIPLINE_ORDER as string[]).includes(d)),
    minRelevance: Number.isFinite(rel) ? Math.max(0, Math.min(100, Math.round(rel))) : 0,
    lenses: strings(o.lenses),
    includeInferredLens: o.includeInferredLens !== false,
    fullText: FULL_TEXT_OPTIONS.includes(o.fullText as FullTextFilter) ? (o.fullText as FullTextFilter) : "all",
    onReadingList: o.onReadingList === true,
    readingListTags: [...new Set(strings(o.readingListTags).map((t) => t.trim().toLowerCase()).filter(Boolean))],
    keywords: strings(o.keywords).map((k) => k.trim().toLowerCase()).filter(Boolean),
  };
}

/** A work's keywords; a screening candidate may carry them only on its candidate record. */
export const keywordsOfWork = (n: PaperNode): string[] =>
  n.keywords && n.keywords.length > 0 ? n.keywords : (n.candidate?.keywords ?? []);

export const isKind = (k: string): k is WorkKind => (KIND_ORDER as string[]).includes(k);

// Lower-cased search text per work, built once. The same fields in every view's search box.
const searchTextCache = new WeakMap<PaperNode, string>();
export const searchTextOf = (n: PaperNode): string => {
  let hay = searchTextCache.get(n);
  if (hay === undefined) {
    hay = [
      n.id,
      n.title,
      n.authors.join(" "),
      n.venue ?? "",
      (n.tags ?? []).join(" "),
      keywordsOfWork(n).join(" "),
      n.abstract ?? "",
      n.notes ?? "",
      n.card?.research_question ?? "",
      n.card?.critique.counter_evidence_or_thesis_tension ?? "",
    ]
      .join(" ")
      .toLowerCase();
    searchTextCache.set(n, hay);
  }
  return hay;
};

export const SEARCH_PLACEHOLDER = "Search title, author, venue, keyword…";

// ---------------------------------------------------------------------------------------------
// URL: the graph's links carry the filters, so a shared link or Back restores them.

const FILTER_PARAMS = ["disc", "vtier", "minrel", "tier12", "ingest", "lens", "noinf", "minprox", "kinds", "ce", "ds", "cj", "sg", "fnd", "crit", "kw", "rl", "rlt"];

/** Writes the filters that are set into `sp`. */
export function filtersToParams(f: UnifiedFilters, sp: URLSearchParams): void {
  const a = f.agent;
  if (f.disciplines.length) sp.set("disc", [...f.disciplines].sort().join(","));
  if (f.tiers.length) sp.set("vtier", [...f.tiers].sort().join(","));
  if (f.minRelevance > 0) sp.set("minrel", String(f.minRelevance));
  if (f.fullText !== "all") sp.set("ingest", f.fullText);
  if (f.lenses.length) sp.set("lens", [...f.lenses].sort().join(","));
  if (!f.includeInferredLens) sp.set("noinf", "1");
  if (a.minProximity > 0) sp.set("minprox", String(a.minProximity));
  if (a.kinds.length) sp.set("kinds", [...a.kinds].sort().join(","));
  if (a.ceOnly) sp.set("ce", "1");
  if (a.hideDifferentSense) sp.set("ds", "1");
  if (a.hideCannotJudge) sp.set("cj", "1");
  if (a.suggestedOnly) sp.set("sg", "1");
  if (a.foundationsOnly) sp.set("fnd", "1");
  const crit = CRITERIA.filter((c) => a.crit[c.letter] > 0).map((c) => `${c.letter}${a.crit[c.letter]}`);
  if (crit.length) sp.set("crit", crit.join(","));
  if (f.keywords.length) sp.set("kw", [...f.keywords].sort().join("|"));
  if (f.onReadingList) sp.set("rl", "1");
  if (f.readingListTags.length) sp.set("rlt", [...f.readingListTags].sort().join("|"));
}

/** The filters in a URL, or null when it carries none (then the saved filters stand). */
export function filtersFromParams(sp: URLSearchParams): UnifiedFilters | null {
  if (!FILTER_PARAMS.some((k) => sp.has(k))) return null;
  const list = (k: string, sep = ",") => (sp.get(k) || "").split(sep).map((x) => x.trim()).filter(Boolean);
  const crit: Record<string, number> = {};
  for (const part of list("crit")) crit[part[0]] = Number(part.slice(1));
  const minrel = Number(sp.get("minrel"));
  return parseUnifiedFilters({
    agent: {
      minProximity: Number(sp.get("minprox")) || 0,
      crit,
      kinds: list("kinds"),
      ceOnly: sp.get("ce") === "1",
      hideDifferentSense: sp.get("ds") === "1",
      hideCannotJudge: sp.get("cj") === "1",
      suggestedOnly: sp.get("sg") === "1",
      foundationsOnly: sp.get("fnd") === "1",
    },
    tiers: list("vtier"),
    disciplines: list("disc"),
    minRelevance: Number.isFinite(minrel) && minrel > 0 ? minrel : sp.get("tier12") === "1" ? 30 : 0,
    lenses: list("lens"),
    includeInferredLens: sp.get("noinf") !== "1",
    fullText: sp.get("ingest") ?? "all",
    onReadingList: sp.get("rl") === "1",
    readingListTags: list("rlt", "|"),
    keywords: list("kw", "|"),
  });
}
