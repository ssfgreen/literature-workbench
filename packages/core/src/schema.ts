export type WorkType = "paper" | "book" | "chapter" | "thesis" | "tech_report" | "policy";

export type KnownDiscipline = "HCI" | "NLP" | "CogPsy" | "AIEd" | "Education" | "Philosophy" | "Multi" | "Other";

export type Discipline = KnownDiscipline | (string & {});

export type VersionStatus =
  | "published_fulltext"
  | "preprint_fulltext_published_meta"
  | "preprint_only"
  | "abstract_only"
  | "paywalled"
  | "book_ref";

export type ReadDepth =
  | "abstract_only"
  | "fulltext_unread"
  | "agent_extracted"
  | "human_skimmed"
  | "human_read_deep";

export type ReadingTier = "tier1" | "tier2" | "tier3" | "unscreened" | "excluded";

export type Provenance = "agent_draft" | "human_edited" | "human_verified";

export type EdgeType =
  | "cites"
  | "extends"
  | "critiques"
  | "contradicts"
  | "reframes"
  | "parallel_rediscovery"
  | "missing_bridge";

export type EdgeOrigin =
  | "openalex"
  | "s2"
  | "opencitations"
  | "crossref"
  | "pdf_extracted"
  | "agent_draft"
  | "human_verified";

export interface LensAssignment {
  lens_id: string;
  priority?: "high" | "medium" | "low";
  rationale?: string;
  phd_stage?: string;
  gap_link?: string;
  reliance_frame?: string;
}

export type DiscoveryMethod =
  | "database_search"
  | "counter_hypothesis"
  | "citation_backward"
  | "citation_forward"
  | "hand_search"
  | "zotero_import"
  | "curated_map";

export interface DiscoveryEvent {
  run_id: string;
  date: string;
  method: DiscoveryMethod;
  source: string;
  query?: string;
  parent_paper_id?: string;
  note?: string;
}

export type SearchChannel =
  | "database_search"
  | "citation_snowball"
  | "counter_hypothesis"
  | "hand_import";

export interface SearchRunHit {
  rank: number;
  /** "needs_abstract": no abstract could be found, so no relevance decision was made (see abstractPolicy.ts). */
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
  /** Set when the abstract was backfilled after the search: the API that supplied it. */
  abstract_source?: AbstractSource;
  notes?: string;
  work_type?: WorkType;
  matched_terms?: {
    context: string[];
    mechanism: string[];
  };
  reason?: ExclusionReason;
  rationale?: string;
}

/** Where a backfilled abstract came from (`lit abstracts backfill`). */
/**
 * Where an abstract came from. The first five are the APIs `lit abstracts backfill` asks. The rest are
 * set by `lit zotero ingest` for a record the owner fetched into Zotero: "zotero" is the item's own
 * abstract field, "pdf" an abstract extracted with confidence from the converted PDF, and
 * "pdf_excerpt" the opening of the PDF's body text, used when no abstract could be picked out.
 */
export type AbstractSource = "openalex" | "semantic-scholar" | "crossref" | "arxiv" | "eric" | "zotero" | "pdf" | "pdf_excerpt";
/** How the record was matched to the source's record. */
export type AbstractMatch = "doi" | "arxiv" | "openalex_id" | "s2_id" | "eric_id" | "title" | "title_prefix" | "zotero";

export interface SearchRun {
  id: string;
  date: string;
  lens_id?: string;
  channel: SearchChannel;
  source: string;
  query: string;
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

export type KnownExclusionReason =
  | "duplicate"
  | "wrong_population"
  | "off_topic"
  | "no_metacognition_offloading"
  | "non_empirical"
  | "not_retrievable"
  | "superseded_by_published"
  | "other";

export type ExclusionReason = KnownExclusionReason | (string & {});

/**
 * Set by hand when a paper's Zotero PDF attachment is a different work (for example a preprint of a
 * related paper filed under the published one). While it names the paper's current attachment,
 * `zotero ingest`, `zotero pull-pdfs` and markdown registration skip the paper, and the fetch queue lists
 * it under "to fetch" with the reason instead of "already in Zotero". Replacing the attachment in Zotero
 * changes `zotero_pdf_key`, so the marker stops applying without being removed.
 */
export interface WrongPdf {
  zotero_pdf_key: string;
  reason: string;
  at: string;
}

/** True when `p.wrong_pdf` names the paper's current Zotero PDF attachment. */
export function hasWrongPdf(p: { wrong_pdf?: WrongPdf; zotero_pdf_key?: string }): boolean {
  return Boolean(p.wrong_pdf && p.zotero_pdf_key && p.wrong_pdf.zotero_pdf_key === p.zotero_pdf_key);
}

/**
 * Set by `lit zotero ingest` when a capped (cloud) run left this item's PDF for a local run: over the page
 * or size cap, or a conversion that ran past --convert-timeout-min. While it names the item's current PDF
 * attachment, capped runs skip the item; a run without caps converts it and removes the field.
 */
export interface IngestDeferral {
  reason: string;
  pages?: number;
  size_mb?: number;
  /** The Zotero attachment the deferral is about: a different PDF later is tried again. */
  zotero_pdf_key: string;
  at: string;
}

/**
 * A language model's draft reading of one screening record against the thesis brief (agentScreen.ts).
 * A reading aid for the owner: it never sets `decision`, and it stays `agent_draft`.
 */
export interface AgentScreen {
  /** 0 (nothing to do with the thesis plan) to 10 (a direct competitor or exact match). */
  proximity: number;
  /** Original proximity before a configured rubric floor (or alignmentFloor) raised `proximity`. */
  base_proximity?: number;
  /** The model's suggestion to look at the record (1) or not (0). A suggestion, not a decision. */
  include: 0 | 1;
  /** Default four criteria scored independently (0 to 3); custom rubrics may configure different criteria. */
  human_thinking?: number;
  model_behaviour?: number;
  lineage_role?: number;
  setting_closeness?: number;
  /**
   * Since prompt v7: does the work set out, measure or build towards a second-wave alignment strand
   * (role-based and normative, pluralistic, interactive and bidirectional, socioaffective, positive), 0 to 3.
   */
  second_wave_alignment?: number;
  /** Optional map of rubric criterion scores. */
  criteria?: Record<string, number>;
  work_kind?: string;
  lenses?: string[];
  /** The record reports evidence against the thesis's direction. */
  counter_evidence?: true;
  /** The record uses the thesis's terms in another sense. */
  different_sense?: true;
  /** Too little text to judge (usually a title without an abstract). */
  cannot_judge?: true;
  /** One sentence on what the record is about, in the model's words. */
  about?: string;
  provenance: "agent_draft";
  run_id: string;
  model: string;
  prompt: string;
  scored_at: string;
  /** Additional custom rubric dimensions configured via lit.config.yaml. */
  [criterion: string]: unknown;
}

export interface ScreeningDecision {
  id: string;
  paper_id?: string;
  title: string;
  authors?: string[];
  year?: number | null;
  venue?: string;
  doi?: string;
  arxiv_id?: string;
  eric_id?: string;
  url?: string;
  abstract?: string;
  /** Set when the abstract was backfilled after the search: the API that supplied it, and how it was matched. */
  abstract_source?: AbstractSource;
  abstract_match?: AbstractMatch;
  /** The owner's Zotero item for this record (and its PDF attachment), set by `lit zotero ingest`. */
  zotero_item_key?: string;
  zotero_pdf_key?: string;
  /** When the owner added that item to Zotero (Zotero's dateAdded, ISO). Screening lists Zotero picks newest first. */
  zotero_added_at?: string;
  /** false while that PDF's file is not yet in Zotero's cloud storage. Absent otherwise. */
  zotero_pdf_synced?: boolean;
  /** A capped run left this record's PDF for a local run (see IngestDeferral). */
  ingest_deferred?: IngestDeferral;
  source?: string;
  query?: string;
  hit_count?: number;
  citation_count?: number;
  run_id: string;
  stage: "title_abstract" | "full_text";
  /**
   * "maybe": passed the automatic pre-screen on title and abstract, awaiting the owner's decision.
   * "needs_abstract": no usable abstract could be found, so no relevance decision was made.
   */
  decision: "include" | "exclude" | "maybe" | "needs_abstract";
  reason?: ExclusionReason;
  rationale?: string;
  decided_by: "agent_draft" | "human_verified";
  date: string;
  lens_id?: string;
  /** Draft scores from a language model run; see AgentScreen. Never read as a decision. */
  agent_screen?: AgentScreen;
}

/**
 * An award a work received at its venue (best paper, honourable mention, outstanding paper). `tier`
 * "top" is the venue's highest paper award, "mention" a runner-up or honourable mention.
 */
export interface Award {
  name: string;
  tier: "top" | "mention";
  venue: string;
  year?: number;
  /** Where the award was read from. */
  source?: string;
}

/** One part of a book worth getting on its own, through the library or the chapter's DOI. */
export interface GuideChapter {
  /** "Ch. 4", "Introduction", "pp. 1-32". */
  label: string;
  title: string;
  pages?: string;
  /** The chapter's own DOI, when the publisher gives it one (most university presses do). */
  doi?: string;
  /** What this chapter gives the thesis, in a sentence. */
  why: string;
  /** "core" chapters are the minimum read; "optional" ones only if there is time. */
  priority?: "core" | "optional";
}

/** A paper that stands in for a book: a summary of the same argument by the author or a close reading of it. */
export interface GuideProxy {
  title: string;
  authors: string[];
  year: number | null;
  venue?: string;
  doi?: string;
  url?: string;
  why: string;
  /** The library work, when the proxy is already in the catalogue. */
  item_id?: string;
}

/**
 * How to read a book (or an edited volume's chapter) without reading all of it: the chapters to get,
 * and papers that can stand in for it. An agent draft until the owner edits it.
 */
export interface ReadingGuide {
  /** One line: what to read and why, e.g. "Read ch. 4 and 6, or Collins 2007 as a proxy". */
  summary: string;
  chapters?: GuideChapter[];
  proxies?: GuideProxy[];
  provenance: Provenance;
  /** Where the table of contents came from (for example "Crossref chapter records"). */
  toc_source?: string;
  updated_at: string;
}

export interface Paper {
  id: string;
  work_type: WorkType;
  title: string;
  authors: string[];
  /** Equal-contribution group read from the full text's title page (lit authors leads), names as in authors. */
  equal_contribution?: string[];
  /** Joint first authors: the equal-contribution group when it starts with the first author. Absent: the first author leads. */
  lead_authors?: string[];
  /** The footnote the two fields above rest on. */
  lead_authors_evidence?: string;
  year: number | null;
  venue?: string;
  doi?: string;
  openalex_id?: string;
  s2_id?: string;
  arxiv_id?: string;
  eric_id?: string;
  isbn?: string;
  zotero_key?: string;
  zotero_item_key?: string;
  zotero_pdf_key?: string;
  zotero_status?: "in_zotero_pdf" | "in_zotero_no_pdf" | "not_in_zotero";
  /** Kept in line with the venue on every save (see discipline.ts); set `discipline_override` to pin it by hand. */
  discipline: Discipline;
  /** Hand correction of `discipline`; wins over the venue and the intake label. */
  discipline_override?: Discipline;
  version_status: VersionStatus;
  read_depth: ReadDepth;
  reading_tier: ReadingTier;
  lenses: LensAssignment[];
  groupings?: string[];
  tags: string[];
  abstract?: string;
  /** Set when the abstract was backfilled by `lit abstracts backfill`: the API that supplied it. */
  abstract_source?: AbstractSource;
  notes?: string;
  check_note?: string;
  oa_pdf_url?: string;
  url?: string;
  markdown_path?: string;
  pdf_filename?: string;
  /** When the owner added its Zotero item (Zotero's dateAdded, ISO). */
  zotero_added_at?: string;
  /** false while the PDF attachment exists in Zotero but its file is not yet in Zotero's cloud storage. Absent otherwise. */
  zotero_pdf_synced?: boolean;
  /** A capped run left this paper's PDF for a local run (see IngestDeferral). */
  ingest_deferred?: IngestDeferral;
  /** The current Zotero PDF attachment is known to be a different work (see WrongPdf). */
  wrong_pdf?: WrongPdf;
  citation_count?: number;
  local_in_degree?: number;
  has_human_highlights?: boolean;
  sources: string[];
  discovery_events?: DiscoveryEvent[];
  enriched_at?: string;
  /** Draft scores from a language model run, as on screening records (AgentScreen). Never a decision. */
  agent_screen?: AgentScreen;
  /** Venue awards: best paper, honourable mention, outstanding paper. */
  awards?: Award[];
  /** For a book or chapter: which chapters to get and which papers can stand in for it. */
  reading_guide?: ReadingGuide;
  created_at: string;
  updated_at: string;
}

export interface Edge {
  source_id: string;
  target_id: string;
  edge_type: EdgeType;
  origin: EdgeOrigin;
  context_sentence?: string;
  note?: string;
}

export interface ConstructMeasure {
  construct: string;
  operationalization: string;
  page?: number;
}

export interface AnchoredClaim {
  claim: string;
  evidence_type?: "empirical_rct" | "empirical_user_study" | "qualitative" | "survey" | "review" | "theoretical" | "benchmark";
  page?: number;
}

export interface VerbatimQuote {
  quote: string;
  page?: number;
  verified?: boolean;
  context?: string;
}

export interface StructuredCritique {
  methodological_and_measurement_limits: string;
  author_stated_vs_unstated_blind_spots: string;
  model_or_temporal_generalizability: string;
  transferability_to_teaching_relational_work: string;
  counter_evidence_or_thesis_tension: string;
}

export interface PaperCard {
  paper_id: string;
  provenance: Provenance;
  actor_role: "teacher" | "student" | "knowledge_worker" | "clinician" | "general" | "mixed";
  task_epistemics: "ground_truth" | "open_ended_relational" | "mixed";
  setting: "lab" | "crowdsourced" | "classroom_insitu" | "workplace_insitu" | "conceptual" | "mixed";
  time_horizon: "single_session" | "multi_session" | "longitudinal" | "na";
  intervention_locus: "none" | "ui_friction" | "agent_harness" | "prompt_spec" | "model_training" | "pedagogy" | "mixed";
  models_evaluated: string[];
  research_question: string;
  method_and_rigor: string;
  construct_measures: ConstructMeasure[];
  key_claims: AnchoredClaim[];
  verbatim_quotes: VerbatimQuote[];
  critique: StructuredCritique;
  relevance_to_thesis: string;
  updated_at: string;
}

export interface Idea {
  id: string;
  name: string;
  discipline: Discipline;
  summary: string;
  paper_ids: string[];
  provenance: Provenance;
}

export interface LineageStep {
  paper_id: string;
  role: string;
  transformation_note: string;
  bridge_type?: EdgeType;
}

export interface Lineage {
  id: string;
  name: string;
  provenance: Provenance;
  thesis_phase: "Phase 1" | "Phase 2" | "Phase 3" | "Cross-Cutting";
  narrative_summary: string;
  steps: LineageStep[];
}

export type TaskType =
  | "abstract_screen"
  | "full_text_card"
  | "lineage_synthesis"
  | "deep_search_round"
  | "query_expansion";

export type BudgetMeasurement = "exact_api" | "session_log" | "estimated_local";

export interface LedgerEntry {
  timestamp: string;
  task_type: TaskType;
  model: string;
  unit_count: number;
  source_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens?: number;
  estimated_usd: number;
  measurement: BudgetMeasurement;
  lens?: string;
  note?: string;
}

export interface PriorStat {
  samples: number;
  avg_input_per_unit: number;
  avg_output_per_unit: number;
  source_multiplier?: number;
  updated_at: string;
}

export interface CostPriors {
  ewma_alpha: number;
  pricing_per_million_usd: Record<string, { input: number; output: number; cached_input: number }>;
  tasks: Record<TaskType, PriorStat>;
}

export interface LensConfig {
  id: string;
  name: string;
  discipline: Discipline;
  thesis_phases: string[];
  target_depth: string;
  description: string;
  venue_targets: string[];
  seed_queries: string[];
  counter_hypothesis_queries: string[];
  inclusion: string[];
  exclusion: string[];
}
