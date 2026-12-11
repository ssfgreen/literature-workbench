// A small synthetic corpus for the browser smoke test. Every title, author and id is made up.

const card = null;
const paper = (id, title, extra = {}) => ({
  id,
  work_type: "journal_article",
  title,
  authors: ["Ada Example", "Ben Sample"],
  year: 2021,
  venue: "Journal of Synthetic Studies",
  discipline: "HCI",
  version_status: "published",
  read_depth: "abstract",
  reading_tier: "core",
  lenses: [{ lens_id: "L1" }],
  tags: [],
  abstract: `An abstract for ${title}.`,
  card,
  stage: 4,
  ...extra,
});

export const CORE_NODES = [
  paper("smoke-paper-one", "Smoke Test Paper One"),
  paper("smoke-paper-two", "Smoke Test Paper Two", { year: 2019 }),
];

export const CANDIDATE_NODES = [
  paper("cand-smoke-one", "Smoke Candidate One", {
    stage: 2,
    read_depth: "none",
    reading_tier: "candidate",
    candidate: {
      relevance: null,
      keywords: [],
      cites_included: ["smoke-paper-one"],
      cited_by_included: [],
      found_by: [{ run_id: "R-SMOKE-1", search_id: "S1", query: "synthetic query", matched: [] }],
      matched_terms: { context: [], mechanism: [] },
    },
  }),
];

const HITS = [
  {
    rank: 1,
    title: "Smoke Test Paper One",
    authors: ["Ada Example"],
    year: 2021,
    venue: "Journal of Synthetic Studies",
    source: "openalex",
    status: "in_corpus",
    paper_id: "smoke-paper-one",
  },
  { rank: 2, title: "Smoke Candidate One", authors: ["Cy Placeholder"], year: 2023, source: "openalex", status: "candidate" },
  { rank: 3, title: "Off Topic Record", authors: [], year: 2010, source: "openalex", status: "rejected", reason: "Off topic" },
];

export const RUN_HITS = { "R-SMOKE-1": HITS };

const zeroFlow = {
  databases: { runs: 1, records_identified: 3, duplicates_removed: 0, new_records_added: 1 },
  other_methods: { runs: 0, citation_snowball_records: 0, hand_and_curated_records: 0, duplicates_removed: 0 },
  screening: { records_screened_logged: 3, records_excluded: 1, records_included_ta: 1, exclusions_by_reason: {} },
  retrieval: {
    reports_sought: 2,
    reports_retrieved_fulltext: 0,
    reports_not_retrieved_total: 2,
    not_retrieved_in_zotero_cloud: 0,
    not_retrieved_oa_available: 0,
    not_retrieved_paywalled_or_unlinked: 2,
  },
  synthesis: { full_text_ingested: 0, sam_read_verified: 0, agent_extracted_cards: 0, full_text_unread: 2 },
};

export const CORE_PAYLOAD = {
  generated_at: "2026-01-01T00:00:00Z",
  partial: "core",
  pending_candidates_count: 1,
  stats: {
    total_papers: 2,
    total_edges: 0,
    total_cards: 0,
    budget: { total_runs: 0, total_input_tokens: 0, total_output_tokens: 0, total_usd: 0 },
  },
  prisma: {
    generated_at: "2026-01-01T00:00:00Z",
    provenance_audit: { total_papers: 2, database_verified: 1, citation_verified: 0, unverified_curated_only: 1, verified_pct: 50 },
    flow: zeroFlow,
    coverage_matrix: [
      {
        lens_id: "L1",
        lens_name: "Synthetic lens",
        discipline: "HCI",
        total_papers: 2,
        full_text_papers: 0,
        database_runs: 1,
        citation_runs: 0,
        counter_hypothesis_runs: 0,
        databases_used: ["openalex"],
        gaps: [],
      },
    ],
    runs: [
      {
        id: "R-SMOKE-1",
        date: "2026-01-01",
        lens_id: "L1",
        channel: "database_search",
        source: "openalex",
        query: "synthetic query",
        records_returned: 3,
        duplicates_removed: 0,
        new_records_added: 1,
        hit_counts: { in_corpus: 1, candidate: 1, rejected: 1 },
      },
    ],
  },
  pipeline: [
    { stage: 1, label: "Identified", count: 3, in_graph: 0, description: "Every record returned", dropped: 1, dropped_label: "rejected" },
    { stage: 2, label: "Screening", count: 1, in_graph: 1, description: "Awaiting a decision", dropped: 0, dropped_label: "" },
  ],
  lenses: [{ id: "L1", name: "Synthetic lens", discipline: "HCI" }],
  nodes: CORE_NODES,
  edges: [],
};

export const CANDIDATE_PAYLOAD = {
  ok: true,
  tier: "candidates",
  generated_at: "2026-01-01T00:00:00Z",
  nodes: CANDIDATE_NODES,
  edges: [],
  missing_abstracts: [],
};

export const VIEWER_CONFIG = {
  evidenceFacets: [
    { key: "design", label: "Study design", path: "study_design", values: ["rct", "survey"] },
    { key: "minutes", label: "Session length", path: "session_minutes_typical" },
  ],
};

export const EVIDENCE = {
  rows: [
    { paper_id: "smoke-paper-one", sealed: false, provenance: "agent_draft", quotes_passed: 3, quotes_failed: 1, facets: { study_design: "rct", session_minutes_typical: 40 } },
    { paper_id: "smoke-paper-two", sealed: false, provenance: "agent_draft", quotes_passed: 0, quotes_failed: 0, facets: { study_design: "survey" } },
  ],
  sealed_count: 1,
};
