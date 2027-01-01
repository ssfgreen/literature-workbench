import { classifyPaperVerification, type PrismaVerificationStatus } from "@lit-workbench/core/pipeline";
import type { Award, ReadDepth, ReadingGuide, ReadingTier } from "@lit-workbench/core/schema";
import type { RelevancePart, RelevanceScore } from "@lit-workbench/core/relevance";
import { buildLibraryDiscoveryUrl } from "./utils/viewerConfig.ts";

export type Discipline = "HCI" | "NLP" | "CogPsy" | "AIEd" | "Education" | "Philosophy" | "Multi" | "Other";
export type { Award, ReadDepth, ReadingGuide, ReadingTier };
export type EdgeType =
  | "cites"
  | "extends"
  | "critiques"
  | "contradicts"
  | "reframes"
  | "parallel_rediscovery"
  | "missing_bridge";

export interface StructuredCritique {
  methodological_and_measurement_limits: string;
  author_stated_vs_unstated_blind_spots: string;
  model_or_temporal_generalizability: string;
  transferability_to_teaching_relational_work: string;
  counter_evidence_or_thesis_tension: string;
}

export interface PaperCard {
  paper_id: string;
  provenance: "agent_draft" | "human_edited" | "human_verified";
  actor_role: string;
  task_epistemics: string;
  setting: string;
  time_horizon: string;
  intervention_locus: string;
  models_evaluated: string[];
  research_question: string;
  method_and_rigor: string;
  construct_measures: Array<{ construct: string; operationalization: string; page?: number }>;
  key_claims: Array<{ claim: string; evidence_type?: string; page?: number }>;
  verbatim_quotes: Array<{ quote: string; page?: number; verified?: boolean; context?: string }>;
  critique: StructuredCritique;
  relevance_to_thesis: string;
  updated_at: string;
}

export interface DiscoveryEvent {
  run_id: string;
  date: string;
  method:
    | "database_search"
    | "counter_hypothesis"
    | "citation_backward"
    | "citation_forward"
    | "hand_search"
    | "zotero_import"
    | "curated_map";
  source: string;
  query?: string;
  parent_paper_id?: string;
  note?: string;
}

export interface SearchRunHit {
  rank: number;
  /** "needs_abstract": no abstract could be found, so no relevance decision was made. */
  status: "in_corpus" | "candidate" | "rejected" | "needs_abstract";
  match_via?: string;
  paper_id?: string;
  screening_id?: string;
  source: string;
  title: string;
  authors: string[];
  year: number | null;
  venue?: string;
  doi?: string;
  openalex_id?: string;
  s2_id?: string;
  arxiv_id?: string;
  eric_id?: string;
  oa_pdf_url?: string;
  url?: string;
  citation_count?: number;
  abstract?: string;
  notes?: string;
  work_type?: string;
  matched_terms?: {
    context: string[];
    mechanism: string[];
  };
  reason?: string;
  rationale?: string;
}

export interface SearchRun {
  id: string;
  date: string;
  lens_id?: string;
  channel: "database_search" | "citation_snowball" | "counter_hypothesis" | "hand_import";
  source: string;
  query: string;
  /** Search settings for structured runs; `request` is the exact API call that reproduces the run. */
  filters?: Record<string, string>;
  records_returned: number;
  duplicates_removed: number;
  new_records_added: number;
  parent_paper_ids?: string[];
  notes?: string;
  hit_counts?: {
    in_corpus: number;
    candidate: number;
    rejected: number;
    needs_abstract?: number;
  };
  hits?: SearchRunHit[];
}

export interface PrismaPendingCandidate {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  venue?: string;
  doi?: string;
  arxiv_id?: string;
  url?: string;
  abstract?: string;
  source: string;
  query: string;
  lens_id?: string;
  run_id: string;
  hit_count: number;
  citation_count?: number;
  date: string;
}

export interface PrismaSummary {
  generated_at: string;
  provenance_audit?: {
    total_papers: number;
    database_verified: number;
    citation_verified: number;
    unverified_curated_only: number;
    verified_pct: number;
  };
  flow: {
    databases: {
      runs: number;
      records_identified: number;
      duplicates_removed: number;
      new_records_added: number;
    };
    other_methods: {
      runs: number;
      citation_snowball_records: number;
      hand_and_curated_records: number;
      duplicates_removed: number;
    };
    screening: {
      records_screened_logged: number;
      records_excluded: number;
      records_included_ta: number;
      records_pending_human?: number;
      records_missing_abstract?: number;
      exclusions_by_reason: Record<string, number>;
    };
    retrieval: {
      reports_sought: number;
      reports_retrieved_fulltext: number;
      reports_not_retrieved_total: number;
      not_retrieved_in_zotero_cloud: number;
      not_retrieved_oa_available: number;
      not_retrieved_paywalled_or_unlinked: number;
    };
    synthesis: {
      full_text_ingested: number;
      sam_read_verified: number;
      agent_extracted_cards: number;
      full_text_unread: number;
    };
  };
  coverage_matrix: Array<{
    lens_id: string;
    lens_name: string;
    discipline: string;
    total_papers: number;
    full_text_papers: number;
    verified_db?: number;
    verified_citation?: number;
    unverified_curated?: number;
    recall_pct?: number;
    database_runs: number;
    citation_runs: number;
    counter_hypothesis_runs: number;
    databases_used: string[];
    last_searched?: string;
    gaps: string[];
  }>;
  pending_candidates?: PrismaPendingCandidate[];
  runs: SearchRun[];
}

export interface PaperNode {
  id: string;
  /** The paper's immutable work id, present when the site reads the unified works table. */
  work_id?: string;
  work_type: string;
  title: string;
  authors: string[];
  /** Joint first authors, where the paper marks equal contribution (lit authors leads). Absent: the first author leads. */
  lead_authors?: string[];
  year: number | null;
  venue?: string;
  doi?: string;
  arxiv_id?: string;
  eric_id?: string;
  zotero_key?: string;
  zotero_item_key?: string;
  /** When the owner added its Zotero item (Zotero's dateAdded, ISO). */
  zotero_added_at?: string;
  /** On a screening candidate: when its record entered the screening log (search run or Zotero import), YYYY-MM-DD. */
  imported_at?: string;
  zotero_pdf_key?: string;
  zotero_status?: "in_zotero_pdf" | "in_zotero_no_pdf" | "not_in_zotero";
  /** false while the PDF is attached in Zotero but its file has not reached Zotero's cloud storage. Absent otherwise. */
  zotero_pdf_synced?: boolean | null;
  /** The Zotero link is another record's of the same work (core inheritZoteroLinks), not this record's own. */
  zotero_link_inherited?: boolean;
  discipline: Discipline;
  version_status: string;
  read_depth: ReadDepth;
  reading_tier: ReadingTier;
  /**
   * Lenses the work is filed under. `source: "search_run"` means a lens search retrieved a work that was
   * already in the library. One with `inferred` was not found by any lens search: the export matched it
   * from the work's keywords and text (`method: "keywords"`) or fell back to its discipline (`"discipline"`).
   */
  lenses: Array<{
    lens_id: string;
    priority?: string;
    rationale?: string;
    phd_stage?: string;
    gap_link?: string;
    reliance_frame?: string;
    source?: "search_run";
    inferred?: boolean;
    method?: "keywords" | "discipline";
    confidence?: number;
  }>;
  groupings?: string[];
  tags: string[];
  abstract?: string;
  /** On a candidate whose text the owner supplied through Zotero: "pdf_excerpt" is the opening of the PDF, not an abstract. */
  abstract_source?: string;
  notes?: string;
  check_note?: string;
  oa_pdf_url?: string;
  proxy_url?: string;
  url?: string;
  markdown_path?: string;
  citation_count?: number;
  local_in_degree?: number;
  has_human_highlights?: boolean;
  discovery_events?: DiscoveryEvent[];
  card: PaperCard | null;
  /** Subject keywords assigned by OpenAlex. */
  keywords?: string[];
  /** Position on the single pipeline path: 2 filtered ... 7 synthesised (see PipelineStage). */
  stage?: number;
  /** Unified 0 to 100 relevance score (same formula across Screening, Triage & Fetch Queue, and the graph). */
  relevance?: RelevanceScore | null;
  /** Present only on stage 2 works: the screening signals computed by `lit candidates link`. */
  candidate?: CandidateInfo;
  /** Haiku agent screening score of a library work (stage 3+). Candidates carry theirs on `candidate`. */
  agent_screen?: AgentScreen | null;
  /** Venue awards (best paper, honourable mention, outstanding paper). */
  awards?: Award[];
  /** For a book or chapter: the chapters to get and the papers that can stand in for it. */
  reading_guide?: ReadingGuide;
}

export type WorkKind =
  | "empirical_study"
  | "theory_or_framework"
  | "system_or_design"
  | "review_or_synthesis"
  | "benchmark_or_measure"
  | "methods_reference"
  | "policy_or_commentary"
  | "other";

/** An agent draft score (Haiku, prompt v5): a reading aid, not a screening decision. */
export interface AgentScreen {
  proximity: number;
  include: 0 | 1;
  human_thinking: number;
  model_behaviour: number;
  lineage_role: number;
  setting_closeness: number;
  work_kind: WorkKind;
  lenses?: string[];
  about: string;
  counter_evidence?: boolean;
  different_sense?: boolean;
  cannot_judge?: boolean;
  run_id?: string;
  scored_at?: string;
  prompt?: string;
}

/** Whether the screening admission rule lets a candidate into Screening. */
export interface Admission {
  admitted: boolean;
  rule: string;
  reason?: string;
}

export interface AdmissionRule {
  id: string;
  label: string;
  description: string;
  counts?: { admitted?: number; held_back?: number; excluded?: number; needs_abstract?: number };
}

export const agentScreenOf = (n: { agent_screen?: AgentScreen | null; candidate?: { agent_screen?: AgentScreen | null } }): AgentScreen | null =>
  n.agent_screen ?? n.candidate?.agent_screen ?? null;

/** Missing admission means admitted, so the viewer works on a snapshot from before the rule. */
export const isAdmitted = (n: { candidate?: { admission?: Admission | null } }): boolean => n.candidate?.admission?.admitted ?? true;

export type { RelevancePart, RelevanceScore } from "@lit-workbench/core/relevance";

export interface CandidateInfo {
  relevance: RelevanceScore | null;
  keywords: string[];
  topic?: string;
  /** In-library ancestors: included works this candidate cites. */
  cites_included: string[];
  /** In-library descendants: included works that cite this candidate. */
  cited_by_included: string[];
  found_by: Array<{ run_id: string; search_id: string; query: string; matched: string[] }>;
  matched_terms: { context: string[]; mechanism: string[] };
  pre_screen?: string;
  agent_screen?: AgentScreen | null;
  admission?: Admission | null;
}

export interface PipelineStage {
  stage: number;
  key: string;
  label: string;
  description: string;
  /** Works that have reached at least this stage. */
  count: number;
  /** Of those, the ones drawn in the graph (they have an abstract). */
  in_graph: number;
  /** Works that stop at this stage, and why. */
  dropped: number;
  dropped_label: string;
  /** Further ways out of this stage, each with its own count (stage 1: records with no abstract). */
  also_dropped?: Array<{ key: string; count: number; label: string }>;
}

/**
 * A record no source has an abstract for. It is not screened for relevance and not drawn in the
 * graph: it waits on the fetch list (Triage & Fetch Queue, "Missing Abstract") for its full text.
 */
export interface MissingAbstractRecord {
  id: string;
  title: string;
  authors?: string[];
  year: number | null;
  venue?: string;
  doi?: string;
  arxiv_id?: string;
  url?: string;
  lens_id?: string;
  /** Protocol searches that returned it (S33, S41 ...). */
  searches?: string[];
  /** Included works that cite it, and included works it cites. */
  cited_by_included?: number;
  cites_included?: number;
  citation_count?: number;
  /** Set once the import worker has found the record in Zotero but could not use it yet. */
  zotero_item_key?: string;
  zotero_state?: "no_pdf" | "pdf_not_uploaded" | "pdf";
  /** 0 to 100 unified relevance score (kept as `priority` for compatibility). */
  priority: number;
  /** Unified 0 to 100 relevance score breakdown. */
  relevance?: RelevanceScore | null;
}

export interface ScreeningChoice {
  decision: "include" | "exclude";
  note?: string;
}

export const RELEVANCE_PART_LABELS: Record<RelevancePart, string> = {
  cited_by_included: "Cited by included works",
  cites_included: "Cites included works",
  queries: "Found by several queries",
  terms: "Domain and mechanism terms",
  citations: "Citations per year",
};

export const relevanceOf = (n: Pick<PaperNode, "relevance" | "candidate">): RelevanceScore | null =>
  n.relevance ?? n.candidate?.relevance ?? null;

export const hasAbstract = (n: Pick<PaperNode, "abstract">): boolean => Boolean(n.abstract && n.abstract.trim().length > 40);
export const stageOf = (n: Pick<PaperNode, "stage">): number => n.stage ?? 3;

export interface GraphEdge {
  source_id: string;
  target_id: string;
  edge_type: EdgeType;
  origin: string;
  context_sentence?: string;
  note?: string;
}

/** A research lens from research/lenses/*.yaml: a disciplinary angle the search is run through. */
export interface Lens {
  id: string;
  name: string;
  discipline: Discipline;
  thesis_phases?: string[];
  target_depth?: string;
  description?: string;
  venue_targets?: string[];
  seed_queries?: string[];
  counter_hypothesis_queries?: string[];
  inclusion?: string[];
  exclusion?: string[];
}

export interface GraphPayload {
  generated_at: string;
  partial?: "core";
  pending_candidates_count?: number;
  stats: {
    total_papers: number;
    total_edges: number;
    total_cards: number;
    total_lineages?: number;
    budget: {
      total_runs: number;
      total_input_tokens: number;
      total_output_tokens: number;
      total_usd: number;
    };
  };
  prisma?: PrismaSummary;
  pipeline?: PipelineStage[];
  relevance_weights?: Record<RelevancePart, { points: number; saturates_at: string }> | null;
  missing_abstracts?: MissingAbstractRecord[];
  fetch_priority_weights?: Record<string, { points: number; saturates_at: string }>;
  lenses: Lens[];
  /** The rule that decides which candidates Screening shows. */
  admission_rule?: AdmissionRule | null;
  nodes: PaperNode[];
  edges: GraphEdge[];
}

export interface CandidateTierPayload {
  ok?: boolean;
  tier: "candidates";
  generated_at: string;
  nodes: PaperNode[];
  edges: GraphEdge[];
  missing_abstracts: MissingAbstractRecord[];
  stats_patch?: {
    pending_candidates_count?: number;
    drawn_candidates_count?: number;
    candidate_edges_count?: number;
    missing_abstracts_count?: number;
  };
  prisma_summary?: {
    screening?: PrismaSummary["flow"]["screening"];
    pending_candidates?: PrismaPendingCandidate[];
  };
  admission_rule?: AdmissionRule | null;
  pipeline_patch?: {
    open_candidates_count: number;
    drawn_candidates_count: number;
    missing_abstract_count: number;
    excluded_count: number;
  };
}

export const DISCIPLINE_COLORS: Record<Discipline, string> = {
  HCI: "#2563eb",
  NLP: "#7c3aed",
  CogPsy: "#059669",
  AIEd: "#d97706",
  Education: "#65a30d",
  Philosophy: "#db2777",
  Multi: "#0891b2",
  Other: "#64748b",
};

export const DISCIPLINE_ORDER: Discipline[] = ["CogPsy", "Philosophy", "HCI", "Education", "AIEd", "NLP", "Multi", "Other"];

export const READ_DEPTH_LABELS: Record<ReadDepth, { label: string; short: string }> = {
  human_read_deep: { label: "Read (Deep)", short: "Deep" },
  human_skimmed: { label: "Skimmed / Highlighted", short: "Skim" },
  agent_extracted: { label: "Agent-Extracted (Verify!)", short: "Agent-Read" },
  fulltext_unread: { label: "PDF Ingested (Unread)", short: "PDF Unread" },
  abstract_only: { label: "Abstract / Candidate Only", short: "Abstract" },
};

export function formatSearchableRef(paper: Pick<PaperNode, "authors" | "year" | "title">): string {
  const authorStr =
    paper.authors.length === 0
      ? ""
      : paper.authors.length <= 2
        ? paper.authors.join(" & ")
        : `${paper.authors[0]} et al.`;
  const yearStr = paper.year ? `(${paper.year})` : "";
  return [authorStr, yearStr, paper.title].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

export function googleSearchUrl(paper: Pick<PaperNode, "authors" | "year" | "title">): string {
  return `https://www.google.com/search?q=${encodeURIComponent(formatSearchableRef(paper))}`;
}

export function uoeDiscoveryUrl(paper: Pick<PaperNode, "authors" | "title">): string {
  return buildLibraryDiscoveryUrl(paper);
}

export type { PrismaVerificationStatus };

/** How a catalogued work entered: by a protocol database query, a citation chain, or by hand (as `lit export` classifies it). */
export function getPrismaVerification(paper: Pick<PaperNode, "discovery_events">): PrismaVerificationStatus {
  return classifyPaperVerification(paper);
}
