// Tests for Phase 1 live DB read routes:
//   - api/_routes/graph.js (buildGraphPayload, ETag / If-None-Match -> 304, optional tables)
//   - api/_routes/screening-scores.js (buildScreeningScoresPayload, grouping, sorting, filters)
//   - api/_routes/search-run-hits.js (per-run, summary, ?all=1, paper enrichment & synthesis)
//   - src/utils/dataSource.ts (isLiveDataSource)
//   - scripts/verify-live-parity.mjs (compareParity)

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import {
  buildGraphPayload,
  createGraphHandler,
  mergeCandidateTier as mergeCandidateTierApi,
} from "../api/_routes/graph.js";
import { buildScreeningScoresPayload, createScreeningScoresHandler } from "../api/_routes/screening-scores.js";
import {
  buildAllSearchRunHitsPayload,
  createSearchRunHitsHandler,
  formatSearchRunHitsResponse,
} from "../api/_routes/search-run-hits.js";
import { isLiveDataSource } from "../src/utils/dataSource.ts";
import { mergeCandidateTier } from "../src/utils/graphMerge.ts";
import { readCachedGraph, writeCachedGraph } from "../src/utils/graphCache.ts";
import { compareParity } from "../scripts/verify-live-parity.mjs";
import type { CandidateTierPayload, GraphPayload } from "../src/types.ts";

const LONG_ABSTRACT =
  "This empirical user study investigates how generative AI conversational assistants affect cognitive offloading, " +
  "metacognitive monitoring accuracy, and critical reflection among teachers preparing instructional materials in secondary schools.";

function makeMockRes() {
  let statusCode = 200;
  let body: unknown = undefined;
  let ended = false;
  const headers = new Map<string, string>();
  const res = {
    setHeader(k: string, v: string) {
      headers.set(k.toLowerCase(), String(v));
    },
    status(code: number) {
      statusCode = code;
      return {
        json(b: unknown) {
          body = b;
          return res;
        },
        end() {
          ended = true;
          return res;
        },
      };
    },
    end() {
      ended = true;
      return res;
    },
  };
  return {
    res,
    result: () => ({ statusCode, body, ended, headers }),
  };
}

test("buildGraphPayload constructs papers, candidates, candidate_links edges, keywords, reading state, missing_abstracts, lineages, and stats", () => {
  const papers = [
    {
      id: "smith2024offloading",
      work_type: "paper",
      title: "Cognitive Offloading in AI Teaching",
      authors: ["Smith, Alice", "Bob Jones"],
      year: 2024,
      venue: "Proceedings of the CHI Conference on Human Factors in Computing Systems",
      doi: "10.1145/1234567",
      discipline: "AIEd",
      version_status: "published_fulltext",
      read_depth: "fulltext_unread",
      reading_tier: "tier2",
      lenses: [{ lens_id: "hci-offloading-reliance" }],
      tags: ["offloading"],
      abstract: LONG_ABSTRACT,
      markdown_path: "library/md/smith2024offloading.md",
      zotero_status: "in_zotero_pdf",
      citation_count: 42,
      sources: ["openalex"],
      discovery_events: [{ run_id: "S01-20261201", date: "2026-12-01", method: "database_search", source: "OpenAlex" }],
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
    {
      id: "doe2025bridge",
      work_type: "paper",
      title: "Clarifying Questions in LLM Tutoring",
      authors: ["Jane Doe"],
      year: 2025,
      venue: "EMNLP",
      discipline: "NLP",
      version_status: "published_fulltext",
      read_depth: "fulltext_unread",
      reading_tier: "tier2",
      lenses: [],
      tags: [],
      abstract: LONG_ABSTRACT,
      markdown_path: "library/md/doe2025bridge.md",
      zotero_status: "in_zotero_pdf",
      sources: ["curated"],
      discovery_events: [{ run_id: "S01-20261201", date: "2026-12-01", method: "database_search", source: "OpenAlex" }],
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];

  const edges = [
    { source_id: "doe2025bridge", target_id: "smith2024offloading", edge_type: "cites", origin: "openalex" },
    { source_id: "dangling", target_id: "smith2024offloading", edge_type: "cites", origin: "openalex" },
  ];

  const searchRuns = [
    {
      id: "S01-20261201",
      date: "2026-12-01",
      lens_id: "hci-offloading-reliance",
      channel: "database_search",
      source: "OpenAlex",
      query: "cognitive offloading AI",
      records_returned: 3,
      duplicates_removed: 1,
      new_records_added: 2,
    },
  ];

  const searchRunHits = [
    { run_id: "S01-20261201", status: "in_corpus", paper_id: "smith2024offloading" },
    { run_id: "S01-20261201", status: "candidate", paper_id: null },
    { run_id: "S01-20261201", status: "needs_abstract", paper_id: null },
  ];

  const screeningLog = [
    {
      id: "cand-open-1",
      title: "Metacognitive Scaffolding in Generative AI Systems",
      authors: ["Lee, Ada"],
      year: 2025,
      venue: "CHI",
      doi: "10.1145/7654321",
      abstract: LONG_ABSTRACT,
      run_id: "S01-20261201",
      stage: "title_abstract",
      decision: "maybe",
      rationale: "Passed pre-screen",
      decided_by: "agent_draft",
      date: "2026-12-01",
      lens_id: "hci-offloading-reliance",
      citation_count: 15,
      agent_screen: {
        proximity: 8,
        include: 1,
        human_thinking: 3,
        model_behaviour: 2,
        lineage_role: 2,
        setting_closeness: 2,
        work_kind: "empirical_study",
        about: "Empirical study of metacognitive scaffolding.",
        provenance: "agent_draft",
        run_id: "haiku-v6",
        model: "haiku",
        prompt: "v6",
        scored_at: "2026-12-04",
      },
    },
    {
      id: "cand-open-2",
      title: "Second Open Candidate",
      authors: ["Alan Turing"],
      year: 2024,
      abstract: LONG_ABSTRACT,
      run_id: "S01-20261201",
      stage: "title_abstract",
      decision: "maybe",
      decided_by: "agent_draft",
      date: "2026-12-01",
      lens_id: "hci-offloading-reliance",
    },
    {
      id: "cand-missing-1",
      title: "Cognitive Offloading and Metacognitive Monitoring Without Abstract",
      authors: ["Risko, Evan"],
      year: 2020,
      doi: "10.1000/missing",
      run_id: "S01-20261201",
      stage: "title_abstract",
      decision: "needs_abstract",
      decided_by: "agent_draft",
      date: "2026-12-01",
      lens_id: "cogpsy-metacognition",
      zotero_item_key: "ZKEY1",
      zotero_pdf_key: "ZPDF1",
      zotero_pdf_synced: false,
    },
  ];

  const screeningCounts = [{ decision: "exclude", reason: "off_topic", n: 4 }];

  const candidateLinks = [
    {
      id: "cand-open-1",
      data: JSON.stringify({
        id: "cand-open-1",
        openalex_id: "W123",
        keywords: ["metacognition", "generative ai"],
        topic: "Human-AI Interaction",
        citation_count: 18,
        cites_included: ["smith2024offloading"],
        cited_by_included: ["doe2025bridge"],
        cites_candidates: ["cand-open-2"],
        found_by: [{ run_id: "S01-20261201", search_id: "S01", query: "cognitive offloading AI", matched: ["offloading"] }],
        matched_terms: { context: ["ai"], mechanism: ["metacognitive", "offloading"] },
        relevance: {
          score: 52,
          parts: { cited_by_included: 7, cites_included: 3.1, queries: 5, terms: 3.8, citations: 1.5 },
        },
      }),
    },
  ];

  const paperKeywords = [
    { paper_id: "smith2024offloading", data: JSON.stringify(["cognitive offloading", "human-ai"]) },
  ];

  const paperReadingState = [
    {
      paper_id: "smith2024offloading",
      read_depth: "deep_read",
      derived_from: "zotero_activity",
      annotation_count: 12,
      data: JSON.stringify({ paper_id: "smith2024offloading", read_depth: "deep_read", annotation_count: 12 }),
    },
  ];

  const lineages = [
    {
      id: "lin-1",
      name: "Test Lineage",
      provenance: "agent_draft",
      thesis_phase: "Phase 1",
      narrative_summary: "Summary",
      steps: [{ paper_id: "smith2024offloading", role: "Anchor", transformation_note: "Note" }],
    },
  ];

  const documents = [
    { key: "lineages", data: JSON.stringify(lineages) },
    {
      key: "ledger",
      data: JSON.stringify([{ task_type: "abstract_screen", measurement: "exact_api", input_tokens: 1000, output_tokens: 200, estimated_usd: 0.05 }]),
    },
    {
      key: "card:smith2024offloading",
      data: JSON.stringify({ paper_id: "smith2024offloading", provenance: "human_verified" }),
    },
  ];

  const payload = buildGraphPayload(
    {
      papers,
      edges,
      searchRuns,
      searchRunHits,
      screeningLog,
      screeningCounts,
      candidateLinks,
      paperKeywords,
      paperReadingState,
      documents,
    },
    { now: "2026-12-07T12:00:00.000Z" }
  );

  assert.equal(payload.generated_at, "2026-12-07T12:00:00.000Z");
  assert.equal(payload.stats.total_papers, 2);
  assert.equal(payload.stats.total_edges, 1);
  assert.equal(payload.stats.total_cards, 1);
  assert.equal(payload.stats.total_lineages, 1);
  assert.equal(payload.stats.budget.total_runs, 1);
  assert.equal(payload.stats.budget.total_usd, 0.05);
  assert.equal(payload.lineages.length, 1);

  // Check paper node transformations: reading state -> deep_read -> stage 7 (has card), normalized authors, venue discipline, keywords
  const smith = payload.nodes.find((n) => n.id === "smith2024offloading");
  assert.ok(smith);
  assert.equal(smith.read_depth, "human_read_deep");
  assert.equal(smith.has_human_highlights, true);
  assert.equal(smith.stage, 7);
  assert.equal(smith.discipline, "HCI");
  assert.deepEqual(smith.authors, ["Alice Smith", "Bob Jones"]);
  assert.deepEqual(smith.keywords, ["cognitive offloading", "human-ai"]);
  assert.ok(smith.card);

  // doe2025bridge had empty lenses and was found by S01 (hci-offloading-reliance)
  const doe = payload.nodes.find((n) => n.id === "doe2025bridge");
  assert.ok(doe);
  assert.equal(doe.lenses[0]?.lens_id, "hci-offloading-reliance");
  assert.equal(doe.lenses[0]?.source, "search_run");

  // Candidate node & edges from candidate_links
  const cand1 = payload.nodes.find((n) => n.id === "cand-open-1");
  assert.ok(cand1);
  assert.equal(cand1.stage, 2);
  assert.equal(cand1.reading_tier, "tier2");
  assert.deepEqual(cand1.authors, ["Ada Lee"]);
  assert.deepEqual(cand1.keywords, ["metacognition", "generative ai"]);
  assert.equal(cand1.candidate?.admission?.admitted, true);
  assert.equal(cand1.candidate?.topic, "Human-AI Interaction");

  // Edges: 1 valid paper edge + 3 candidate_links edges (cites_included, cited_by_included, cites_candidates)
  assert.equal(payload.edges.length, 4);
  assert.ok(payload.edges.some((e) => e.source_id === "cand-open-1" && e.target_id === "smith2024offloading"));
  assert.ok(payload.edges.some((e) => e.source_id === "doe2025bridge" && e.target_id === "cand-open-1"));
  assert.ok(payload.edges.some((e) => e.source_id === "cand-open-1" && e.target_id === "cand-open-2"));

  // Missing abstracts
  assert.equal(payload.missing_abstracts.length, 1);
  assert.equal(payload.missing_abstracts[0].id, "cand-missing-1");
  assert.deepEqual(payload.missing_abstracts[0].authors, ["Evan Risko"]);
  assert.equal(payload.missing_abstracts[0].zotero_state, "pdf_not_uploaded");
  assert.deepEqual(payload.missing_abstracts[0].searches, ["S01"]);

  // PRISMA & pipeline
  assert.equal(payload.prisma.flow.screening.records_excluded, 4);
  assert.equal(payload.prisma.flow.screening.records_pending_human, 2);
  assert.equal(payload.prisma.flow.screening.records_missing_abstract, 1);
  assert.equal(payload.prisma.flow.screening.records_screened_logged, 7);
  assert.equal(payload.prisma.runs[0].hit_counts?.in_corpus, 1);
  assert.equal(payload.prisma.runs[0].hit_counts?.candidate, 1);
  assert.equal(payload.prisma.runs[0].hit_counts?.needs_abstract, 1);
  assert.ok(payload.relevance_weights);
});

test("buildScreeningScoresPayload groups runs, strips run metadata from rows, and sorts by proximity", () => {
  const rows = [
    {
      id: "rec-low",
      title: "Low Score",
      authors: ["A", "B", "C", "D"],
      year: 2023,
      doi: "10.1000/low",
      url: "https://example.com/low",
      abstract: LONG_ABSTRACT,
      decision: "maybe",
      decided_by: "agent_draft",
      agent_screen: {
        proximity: 2,
        include: 0,
        human_thinking: 1,
        model_behaviour: 0,
        lineage_role: 0,
        setting_closeness: 1,
        work_kind: "other",
        about: "Low relevance.",
        provenance: "agent_draft",
        run_id: "run-a",
        model: "haiku",
        prompt: "v6",
        scored_at: "2026-12-04",
      },
    },
    {
      id: "rec-high",
      title: "High Score",
      authors: ["E"],
      year: 2025,
      url: "https://example.com/high",
      abstract: LONG_ABSTRACT,
      decision: "maybe",
      decided_by: "agent_draft",
      agent_screen: {
        proximity: 9,
        include: 1,
        human_thinking: 3,
        model_behaviour: 3,
        lineage_role: 2,
        setting_closeness: 2,
        work_kind: "empirical_study",
        about: "High relevance.",
        provenance: "agent_draft",
        run_id: "run-b",
        model: "haiku",
        prompt: "v6",
        scored_at: "2026-12-05",
      },
    },
    {
      id: "rec-unscored",
      title: "Unscored",
      decision: "exclude",
      decided_by: "agent_draft",
    },
  ];

  const payload = buildScreeningScoresPayload(rows, { now: "2026-12-07T00:00:00Z" });
  assert.equal(payload.count, 2);
  assert.deepEqual(
    payload.rows.map((r) => r.id),
    ["rec-high", "rec-low"]
  );
  assert.equal(payload.runs["run-a"]?.count, 1);
  assert.equal(payload.runs["run-b"]?.count, 1);
  assert.equal(payload.runs["run-b"]?.model, "haiku");
  // Authors sliced to 3; url omitted when doi is present; run provenance stripped from row agent_screen
  assert.equal(payload.rows[1].authors.length, 3);
  assert.equal(payload.rows[1].url, undefined);
  assert.equal(payload.rows[0].url, "https://example.com/high");
  assert.equal("model" in payload.rows[0].agent_screen, false);
  assert.equal(payload.rows[0].admission?.admitted, true);
  assert.equal(payload.rows[1].admission?.admitted, false);

  // Filters & pagination
  const filtered = buildScreeningScoresPayload(rows, { minProximity: 5, decision: "maybe", limit: 1, offset: 0 });
  assert.equal(filtered.count, 1);
  assert.equal(filtered.rows.length, 1);
  assert.equal(filtered.rows[0].id, "rec-high");
});

test("search-run-hits formatting enriches DB hits with paper fields and synthesizes discovery_events fallback", () => {
  const papers = [
    {
      id: "p1",
      work_type: "paper",
      title: "Paper One",
      authors: ["Smith, Jane"],
      year: 2024,
      doi: "10.1000/p1",
      abstract: LONG_ABSTRACT,
      notes: "Important note",
      citation_count: 50,
      discovery_events: [{ run_id: "OM1-hand", method: "hand_search", source: "Hand", note: "Seed book" }],
    },
  ];
  const papersById = new Map(papers.map((p) => [p.id, p]));
  const hitRows = [
    {
      rank: 2,
      data: JSON.stringify({
        rank: 2,
        status: "candidate",
        source: "OpenAlex",
        title: "Candidate Two",
        authors: ["Doe, John"],
        year: 2025,
      }),
    },
    {
      rank: 1,
      data: JSON.stringify({
        rank: 1,
        status: "in_corpus",
        paper_id: "p1",
        source: "OpenAlex",
        title: "Paper One",
        authors: ["Smith, Jane"],
        year: 2024,
        abstract: LONG_ABSTRACT.slice(0, 60),
      }),
    },
  ];

  const enriched = formatSearchRunHitsResponse("S01", hitRows, papersById);
  assert.equal(enriched.length, 2);
  assert.equal(enriched[0].rank, 1);
  assert.deepEqual(enriched[0].authors, ["Jane Smith"]);
  assert.equal(enriched[0].doi, "10.1000/p1");
  assert.equal(enriched[0].notes, "Important note");
  assert.equal(enriched[0].abstract, LONG_ABSTRACT);
  assert.deepEqual(enriched[1].authors, ["John Doe"]);

  const allPayload = buildAllSearchRunHitsPayload({
    runs: [
      { id: "S01", source: "OpenAlex" },
      { id: "OM1-hand", source: "Hand", notes: "Hand import" },
    ],
    hitsRows: hitRows.map((r) => ({ run_id: "S01", ...r })),
    papers,
  });
  assert.equal(allPayload["S01"].length, 2);
  assert.equal(allPayload["OM1-hand"].length, 1);
  assert.equal(allPayload["OM1-hand"][0].paper_id, "p1");
  assert.equal(allPayload["OM1-hand"][0].status, "in_corpus");
});

test("live read handlers execute against SQLite, support ETag 304, and handle missing optional tables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "live-reads-"));
  const client = createClient({ url: `file:${join(dir, "test.db")}` });
  const query = async (sql: string, args: unknown[] = []) =>
    (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r }));

  try {
    await client.batch(
      [
        `CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT NOT NULL, year INTEGER, venue TEXT, doi TEXT, arxiv_id TEXT, work_type TEXT, discipline TEXT, reading_tier TEXT, read_depth TEXT, zotero_status TEXT, zotero_item_key TEXT, zotero_pdf_key TEXT, markdown_path TEXT, citation_count INTEGER, has_abstract INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, updated_at TEXT NOT NULL)`,
        `CREATE TABLE edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, edge_type TEXT NOT NULL, origin TEXT, data TEXT NOT NULL, PRIMARY KEY (source_id, target_id, edge_type))`,
        `CREATE TABLE search_runs (id TEXT PRIMARY KEY, date TEXT, channel TEXT, lens_id TEXT, source TEXT, query TEXT, data TEXT NOT NULL)`,
        `CREATE TABLE search_run_hits (run_id TEXT NOT NULL, rank INTEGER NOT NULL, status TEXT, paper_id TEXT, screening_id TEXT, title TEXT, data TEXT NOT NULL, PRIMARY KEY (run_id, rank))`,
        `CREATE TABLE screening_log (id TEXT PRIMARY KEY, paper_id TEXT, run_id TEXT, stage TEXT, decision TEXT, reason TEXT, decided_by TEXT, date TEXT, title TEXT, doi TEXT, has_abstract INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL)`,
        `CREATE TABLE documents (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      ],
      "write"
    );

    const paper = {
      id: "p1",
      work_type: "paper",
      title: "Paper One",
      authors: ["Alice Smith"],
      year: 2024,
      discipline: "HCI",
      version_status: "published_fulltext",
      read_depth: "fulltext_unread",
      reading_tier: "tier2",
      lenses: [{ lens_id: "hci-offloading-reliance" }],
      tags: [],
      abstract: LONG_ABSTRACT,
      sources: ["openalex"],
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    };
    const scr = {
      id: "s1",
      title: "Candidate One",
      authors: ["Bob Jones"],
      year: 2025,
      abstract: LONG_ABSTRACT,
      run_id: "R1",
      stage: "title_abstract",
      decision: "maybe",
      decided_by: "agent_draft",
      date: "2026-12-01",
      agent_screen: {
        proximity: 7,
        include: 1,
        human_thinking: 2,
        model_behaviour: 2,
        lineage_role: 1,
        setting_closeness: 2,
        work_kind: "empirical_study",
        about: "About candidate one.",
        provenance: "agent_draft",
        run_id: "run-x",
        model: "haiku",
        prompt: "v6",
        scored_at: "2026-12-05",
      },
    };
    const run = {
      id: "R1",
      date: "2026-12-01",
      channel: "database_search",
      source: "OpenAlex",
      query: "test",
      records_returned: 1,
      duplicates_removed: 0,
      new_records_added: 1,
    };
    const hit = {
      rank: 1,
      status: "in_corpus",
      paper_id: "p1",
      source: "OpenAlex",
      title: "Paper One",
      authors: ["Smith, Alice"],
      year: 2024,
    };

    await client.batch(
      [
        {
          sql: "INSERT INTO papers (id, title, discipline, has_abstract, data, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
          args: ["p1", paper.title, "HCI", JSON.stringify(paper), "2026-12-01T00:00:00Z"],
        },
        {
          sql: "INSERT INTO search_runs (id, date, channel, source, query, data) VALUES (?, ?, ?, ?, ?, ?)",
          args: ["R1", run.date, run.channel, run.source, run.query, JSON.stringify(run)],
        },
        {
          sql: "INSERT INTO search_run_hits (run_id, rank, status, paper_id, title, data) VALUES (?, ?, ?, ?, ?, ?)",
          args: ["R1", 1, "in_corpus", "p1", hit.title, JSON.stringify(hit)],
        },
        {
          sql: "INSERT INTO screening_log (id, run_id, stage, decision, decided_by, date, title, has_abstract, data) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)",
          args: ["s1", "R1", "title_abstract", "maybe", "agent_draft", "2026-12-01", scr.title, JSON.stringify(scr)],
        },
        {
          sql: "INSERT INTO documents (key, data, updated_at) VALUES ('lineages', '[]', '2026-12-01T00:00:00Z')",
          args: [],
        },
      ],
      "write"
    );

    // 1. /api/graph works without optional tables and returns ETag + Cache-Control; If-None-Match -> 304
    const graphHandler = createGraphHandler({ dbConfigured: () => true, query });
    const g1 = makeMockRes();
    await graphHandler({ method: "GET", headers: {} }, g1.res);
    assert.equal(g1.result().statusCode, 200);
    assert.equal(g1.result().headers.get("cache-control"), "private, max-age=30");
    const etag = g1.result().headers.get("etag");
    assert.ok(etag && etag.startsWith('"'));
    assert.equal((g1.result().body as { nodes: unknown[] }).nodes.length, 2);

    const g304 = makeMockRes();
    await graphHandler({ method: "GET", headers: { "if-none-match": etag } }, g304.res);
    assert.equal(g304.result().statusCode, 304);
    assert.equal(g304.result().ended, true);

    // 2. /api/search-run-hits: per-run, summary, and ?all=1
    const hitsHandler = createSearchRunHitsHandler({ dbConfigured: () => true, query });
    const hRun = makeMockRes();
    await hitsHandler({ method: "GET", query: { run_id: "R1" }, headers: {} }, hRun.res);
    assert.equal(hRun.result().statusCode, 200);
    assert.equal((hRun.result().body as { hits: Array<{ authors: string[] }> }).hits.length, 1);
    assert.deepEqual((hRun.result().body as { hits: Array<{ authors: string[] }> }).hits[0].authors, ["Alice Smith"]);

    const hSummary = makeMockRes();
    await hitsHandler({ method: "GET", query: {}, headers: {} }, hSummary.res);
    assert.deepEqual((hSummary.result().body as { runs: Record<string, number> }).runs, { R1: 1 });

    const hAll = makeMockRes();
    await hitsHandler({ method: "GET", query: { all: "1" }, headers: {} }, hAll.res);
    assert.equal((hAll.result().body as Record<string, unknown[]>)["R1"].length, 1);

    // 3. /api/screening-scores
    const scoresHandler = createScreeningScoresHandler({ dbConfigured: () => true, query });
    const sRes = makeMockRes();
    await scoresHandler({ method: "GET", query: {}, headers: {} }, sRes.res);
    assert.equal(sRes.result().statusCode, 200);
    assert.equal((sRes.result().body as { count: number }).count, 1);
    assert.equal((sRes.result().body as { rows: Array<{ id: string }> }).rows[0].id, "s1");
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isLiveDataSource defaults to true with ?source=static opt-out and compareParity detects exact matches vs diffs", () => {
  assert.equal(isLiveDataSource(), true);
  const origWin = (globalThis as { window?: unknown }).window;
  try {
    (globalThis as { window?: unknown }).window = { location: { search: "?tab=prisma" } };
    assert.equal(isLiveDataSource(), true);
    (globalThis as { window?: unknown }).window = { location: { search: "?tab=prisma&source=live" } };
    assert.equal(isLiveDataSource(), true);
    (globalThis as { window?: unknown }).window = { location: { search: "?tab=prisma&source=static" } };
    assert.equal(isLiveDataSource(), false);
  } finally {
    if (origWin === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWin;
  }

  const baseGraph = {
    nodes: [{ id: "p1", stage: 5, discipline: "HCI" }],
    edges: [{ source_id: "p1", target_id: "p2", edge_type: "cites" }],
    missing_abstracts: [{ id: "m1" }],
    pipeline: [{ stage: 1, count: 1 }],
    prisma: { flow: { screening: { records_excluded: 0 } }, provenance_audit: { total_papers: 1 }, runs: [{ id: "R1" }] },
  };
  const baseScores = { count: 1, runs: { R1: { count: 1 } }, rows: [{ id: "s1" }] };
  const baseHits = { R1: [{ rank: 1 }] };

  const selfReport = compareParity({
    liveGraph: baseGraph,
    staticGraph: baseGraph,
    liveScores: baseScores,
    staticScores: baseScores,
    liveHits: baseHits,
    staticHits: baseHits,
  });
  assert.equal(selfReport.ok, true);

  const diffReport = compareParity({
    liveGraph: { ...baseGraph, nodes: [] },
    staticGraph: baseGraph,
    liveScores: baseScores,
    staticScores: baseScores,
    liveHits: baseHits,
    staticHits: baseHits,
  });
  assert.equal(diffReport.ok, false);
});

test("GET /api/graph?tier=core & ?tier=candidates & mergeCandidateTier match tier=all exactly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graph-tiers-"));
  const client = createClient({ url: `file:${join(dir, "tiers.db")}` });
  const query = async (sql: string, args: unknown[] = []) =>
    (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r }));

  try {
    await client.batch(
      [
        `CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT NOT NULL, year INTEGER, venue TEXT, doi TEXT, arxiv_id TEXT, work_type TEXT, discipline TEXT, reading_tier TEXT, read_depth TEXT, zotero_status TEXT, zotero_item_key TEXT, zotero_pdf_key TEXT, markdown_path TEXT, citation_count INTEGER, has_abstract INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, updated_at TEXT NOT NULL)`,
        `CREATE TABLE edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, edge_type TEXT NOT NULL, origin TEXT, data TEXT NOT NULL, PRIMARY KEY (source_id, target_id, edge_type))`,
        `CREATE TABLE search_runs (id TEXT PRIMARY KEY, date TEXT, channel TEXT, lens_id TEXT, source TEXT, query TEXT, data TEXT NOT NULL)`,
        `CREATE TABLE search_run_hits (run_id TEXT NOT NULL, rank INTEGER NOT NULL, status TEXT, paper_id TEXT, screening_id TEXT, title TEXT, data TEXT NOT NULL, PRIMARY KEY (run_id, rank))`,
        `CREATE TABLE screening_log (id TEXT PRIMARY KEY, paper_id TEXT, run_id TEXT, stage TEXT, decision TEXT, reason TEXT, decided_by TEXT, date TEXT, title TEXT, doi TEXT, has_abstract INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL)`,
        `CREATE TABLE documents (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)`,
        `CREATE TABLE candidate_links (id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
        `CREATE TABLE paper_keywords (paper_id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
        `CREATE TABLE paper_reading_state (paper_id TEXT PRIMARY KEY, read_depth TEXT, derived_from TEXT, annotation_count INTEGER, data TEXT NOT NULL)`,
      ],
      "write"
    );

    const p1 = {
      id: "lib-1",
      work_type: "paper",
      title: "Library Paper One",
      authors: ["Alice Smith"],
      year: 2024,
      doi: "10.1000/lib1",
      discipline: "HCI",
      version_status: "published_fulltext",
      read_depth: "fulltext_unread",
      reading_tier: "tier1",
      lenses: [{ lens_id: "hci-offloading-reliance" }],
      tags: [],
      abstract: LONG_ABSTRACT,
      markdown_path: "library/md/lib1.md",
      sources: ["openalex"],
      discovery_events: [{ run_id: "S01", date: "2026-12-01", method: "database_search", source: "OpenAlex" }],
    };
    const p2 = {
      id: "lib-2",
      work_type: "paper",
      title: "Library Paper Two",
      authors: ["Bob Jones"],
      year: 2023,
      doi: "10.1000/lib2",
      discipline: "AIEd",
      version_status: "published_fulltext",
      read_depth: "abstract_only",
      reading_tier: "tier2",
      lenses: [{ lens_id: "aied-teaching-relational" }],
      tags: [],
      abstract: LONG_ABSTRACT,
      sources: ["openalex"],
    };

    const cand1 = {
      id: "cand-1",
      title: "Open Candidate One",
      authors: ["Carol Lee"],
      year: 2025,
      doi: "10.1000/cand1",
      abstract: LONG_ABSTRACT,
      run_id: "S01",
      stage: "title_abstract",
      decision: "maybe",
      decided_by: "agent_draft",
      date: "2026-12-01",
      lens_id: "hci-offloading-reliance",
      citation_count: 10,
    };
    const cand2 = {
      id: "cand-2",
      title: "Open Candidate Two",
      authors: ["Dan Kim"],
      year: 2025,
      abstract: LONG_ABSTRACT,
      run_id: "S01",
      stage: "title_abstract",
      decision: "maybe",
      decided_by: "agent_draft",
      date: "2026-12-01",
      lens_id: "hci-offloading-reliance",
    };
    const missing1 = {
      id: "miss-1",
      title: "Missing Abstract Work",
      authors: ["Eve Park"],
      year: 2022,
      doi: "10.1000/miss1",
      run_id: "S01",
      stage: "title_abstract",
      decision: "needs_abstract",
      decided_by: "agent_draft",
      date: "2026-12-01",
      lens_id: "hci-offloading-reliance",
    };
    const excl1 = {
      id: "excl-1",
      title: "Excluded Work",
      decision: "exclude",
      reason: "off_topic",
      run_id: "S01",
    };

    const cand1Links = {
      id: "cand-1",
      keywords: ["offloading"],
      cites_included: ["lib-1"],
      cited_by_included: ["lib-2"],
      cites_candidates: ["cand-2"],
      found_by: [{ run_id: "S01", search_id: "S01", query: "test", matched: ["offloading"] }],
      matched_terms: { context: ["ai"], mechanism: ["offloading"] },
      relevance: { score: 45, parts: { cited_by_included: 7, cites_included: 3.1, queries: 5, terms: 2.5, citations: 1 } },
    };

    const run1 = {
      id: "S01",
      date: "2026-12-01",
      lens_id: "hci-offloading-reliance",
      channel: "database_search",
      source: "OpenAlex",
      query: "cognitive offloading",
      records_returned: 4,
      duplicates_removed: 0,
      new_records_added: 4,
    };

    await client.batch(
      [
        {
          sql: "INSERT INTO papers (id, title, doi, discipline, has_abstract, data, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
          args: [p1.id, p1.title, p1.doi, p1.discipline, JSON.stringify(p1), "2026-12-01T00:00:00Z"],
        },
        {
          sql: "INSERT INTO papers (id, title, doi, discipline, has_abstract, data, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
          args: [p2.id, p2.title, p2.doi, p2.discipline, JSON.stringify(p2), "2026-12-01T00:00:00Z"],
        },
        {
          sql: "INSERT INTO edges (source_id, target_id, edge_type, origin, data) VALUES (?, ?, ?, ?, ?)",
          args: ["lib-2", "lib-1", "cites", "openalex", JSON.stringify({ source_id: "lib-2", target_id: "lib-1", edge_type: "cites", origin: "openalex" })],
        },
        {
          sql: "INSERT INTO search_runs (id, date, channel, lens_id, source, query, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
          args: [run1.id, run1.date, run1.channel, run1.lens_id, run1.source, run1.query, JSON.stringify(run1)],
        },
        {
          sql: "INSERT INTO search_run_hits (run_id, rank, status, paper_id, title, data) VALUES (?, ?, ?, ?, ?, ?)",
          args: ["S01", 1, "in_corpus", "lib-1", p1.title, JSON.stringify({ rank: 1, status: "in_corpus", paper_id: "lib-1" })],
        },
        {
          sql: "INSERT INTO search_run_hits (run_id, rank, status, paper_id, title, data) VALUES (?, ?, ?, ?, ?, ?)",
          args: ["S01", 2, "candidate", null, cand1.title, JSON.stringify({ rank: 2, status: "candidate" })],
        },
        {
          sql: "INSERT INTO screening_log (id, run_id, stage, decision, reason, decided_by, date, title, doi, has_abstract, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [cand1.id, "S01", "title_abstract", "maybe", null, "agent_draft", "2026-12-01", cand1.title, cand1.doi, 1, JSON.stringify(cand1)],
        },
        {
          sql: "INSERT INTO screening_log (id, run_id, stage, decision, reason, decided_by, date, title, doi, has_abstract, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [cand2.id, "S01", "title_abstract", "maybe", null, "agent_draft", "2026-12-01", cand2.title, null, 1, JSON.stringify(cand2)],
        },
        {
          sql: "INSERT INTO screening_log (id, run_id, stage, decision, reason, decided_by, date, title, doi, has_abstract, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [missing1.id, "S01", "title_abstract", "needs_abstract", null, "agent_draft", "2026-12-01", missing1.title, missing1.doi, 0, JSON.stringify(missing1)],
        },
        {
          sql: "INSERT INTO screening_log (id, run_id, stage, decision, reason, decided_by, date, title, doi, has_abstract, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [excl1.id, "S01", "title_abstract", "exclude", "off_topic", "agent_draft", "2026-12-01", excl1.title, null, 1, JSON.stringify(excl1)],
        },
        {
          sql: "INSERT INTO candidate_links (id, data) VALUES (?, ?)",
          args: [cand1.id, JSON.stringify(cand1Links)],
        },
        {
          sql: "INSERT INTO paper_keywords (paper_id, data) VALUES (?, ?)",
          args: ["lib-1", JSON.stringify(["cognitive offloading"])],
        },
        {
          sql: "INSERT INTO documents (key, data, updated_at) VALUES ('lineages', '[]', '2026-12-01T00:00:00Z')",
          args: [],
        },
      ],
      "write"
    );

    const graphHandler = createGraphHandler({ dbConfigured: () => true, query });

    // 1. tier=core
    const resCore = makeMockRes();
    await graphHandler({ method: "GET", url: "/api/graph?tier=core", query: { tier: "core" }, headers: {} }, resCore.res);
    assert.equal(resCore.result().statusCode, 200);
    const core = resCore.result().body as GraphPayload;
    assert.equal(core.partial, "core");
    assert.equal(core.pending_candidates_count, 2);
    assert.deepEqual(core.missing_abstracts, []);
    assert.deepEqual(
      core.nodes.map((n) => n.id).sort(),
      ["lib-1", "lib-2"]
    );
    assert.equal(core.nodes.filter((n) => n.stage === 2).length, 0);
    assert.equal(core.edges.length, 1);
    assert.equal(core.edges[0].source_id, "lib-2");
    assert.equal(core.edges[0].target_id, "lib-1");
    assert.equal(core.stats.total_papers, 2);
    assert.equal(core.stats.total_edges, 1);

    // 2. tier=candidates
    const resCand = makeMockRes();
    await graphHandler(
      { method: "GET", url: "/api/graph?tier=candidates", query: { tier: "candidates" }, headers: {} },
      resCand.res
    );
    assert.equal(resCand.result().statusCode, 200);
    const cand = resCand.result().body as CandidateTierPayload;
    assert.equal(cand.ok, true);
    assert.equal(cand.tier, "candidates");
    assert.deepEqual(
      cand.nodes.map((n) => n.id).sort(),
      ["cand-1", "cand-2"]
    );
    assert.equal(cand.edges.length, 3);
    assert.deepEqual(
      cand.missing_abstracts.map((m) => m.id),
      ["miss-1"]
    );

    // 3. tier=all
    const resAll = makeMockRes();
    await graphHandler({ method: "GET", url: "/api/graph", query: {}, headers: {} }, resAll.res);
    assert.equal(resAll.result().statusCode, 200);
    const all = resAll.result().body as GraphPayload;

    // 4. mergeCandidateTier(core, cand) matches tier=all exactly on nodes, edges, missing_abstracts, and counts
    const mergedTs = mergeCandidateTier(core, cand);
    const mergedApi = mergeCandidateTierApi(core, cand) as GraphPayload;

    for (const merged of [mergedTs, mergedApi]) {
      assert.equal(merged.partial, undefined);
      assert.equal(merged.pending_candidates_count, undefined);
      assert.deepEqual(
        merged.nodes.map((n) => n.id).sort(),
        all.nodes.map((n) => n.id).sort()
      );
      const edgeTriple = (e: { source_id: string; target_id: string; edge_type: string }) =>
        `${e.source_id}|${e.target_id}|${e.edge_type}`;
      assert.deepEqual(merged.edges.map(edgeTriple).sort(), all.edges.map(edgeTriple).sort());
      assert.deepEqual(
        (merged.missing_abstracts ?? []).map((m) => m.id),
        (all.missing_abstracts ?? []).map((m) => m.id)
      );
      assert.deepEqual(merged.stats, all.stats);
      assert.deepEqual(merged.prisma?.flow, all.prisma?.flow);
      assert.deepEqual(merged.pipeline, all.pipeline);
      assert.deepEqual(merged.admission_rule, all.admission_rule);
    }
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("graphCache readCachedGraph/writeCachedGraph no-op gracefully when indexedDB is absent", async () => {
  assert.equal(await readCachedGraph(), null);
  await writeCachedGraph({
    generated_at: "2026-12-08T00:00:00Z",
    stats: {
      total_papers: 0,
      total_edges: 0,
      total_cards: 0,
      budget: { total_runs: 0, total_input_tokens: 0, total_output_tokens: 0, total_usd: 0 },
    },
    lenses: [],
    nodes: [],
    edges: [],
  });
  assert.equal(await readCachedGraph(), null);
});
