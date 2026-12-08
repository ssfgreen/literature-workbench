#!/usr/bin/env node
// Parity verification script comparing live Turso-backed API endpoints (/api/graph,
// /api/screening-scores, /api/search-run-hits?all=1) against static snapshots in public/*.json.
//
// Usage:
//   node scripts/verify-live-parity.mjs --base-url https://example.vercel.app [--password <pw>]
//   node scripts/verify-live-parity.mjs --live-dir /path/to/live-json-dir
//   node scripts/verify-live-parity.mjs --from-store ../my-corpus
//
// Optional flags:
//   --static-dir <dir>   Directory holding graph.json, screening_scores.json, search_run_hits.json (default: public)
//   --password <pw>      Bearer password for middleware.js (falls back to VIEWER_PASSWORD env var)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATIC_DIR = path.resolve(__dirname, "../public");

function parseArgs(argv) {
  const args = {
    baseUrl: null,
    password: process.env.VIEWER_PASSWORD || null,
    liveDir: null,
    fromStore: null,
    staticDir: DEFAULT_STATIC_DIR,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base-url" && argv[i + 1]) args.baseUrl = argv[++i].replace(/\/+$/, "");
    else if (a === "--password" && argv[i + 1]) args.password = argv[++i];
    else if (a === "--live-dir" && argv[i + 1]) args.liveDir = path.resolve(argv[++i]);
    else if (a === "--from-store" && argv[i + 1]) args.fromStore = path.resolve(argv[++i]);
    else if (a === "--static-dir" && argv[i + 1]) args.staticDir = path.resolve(argv[++i]);
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/verify-live-parity.mjs (--base-url <url> [--password <pw>] | --live-dir <dir> | --from-store <dir>) [--static-dir public]"
      );
      process.exit(0);
    }
  }
  return args;
}

function diffSets(liveSet, staticSet) {
  const missing = [];
  const extra = [];
  for (const x of staticSet) if (!liveSet.has(x)) missing.push(x);
  for (const x of liveSet) if (!staticSet.has(x)) extra.push(x);
  return {
    match: missing.length === 0 && extra.length === 0,
    live_count: liveSet.size,
    static_count: staticSet.size,
    missing_count: missing.length,
    extra_count: extra.length,
    missing_sample: missing.slice(0, 10),
    extra_sample: extra.slice(0, 10),
  };
}

function countBy(items, keyFn) {
  const out = {};
  for (const it of items) {
    const k = String(keyFn(it));
    out[k] = (out[k] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function compareParity({ liveGraph, staticGraph, liveScores, staticScores, liveHits, staticHits }) {
  const liveNodeIds = new Set((liveGraph.nodes ?? []).map((n) => n.id));
  const staticNodeIds = new Set((staticGraph.nodes ?? []).map((n) => n.id));
  const nodes = diffSets(liveNodeIds, staticNodeIds);

  const edgeKey = (e) => `${e.source_id}::${e.target_id}::${e.edge_type}`;
  const liveEdgeTriples = new Set((liveGraph.edges ?? []).map(edgeKey));
  const staticEdgeTriples = new Set((staticGraph.edges ?? []).map(edgeKey));
  const edges = {
    ...diffSets(liveEdgeTriples, staticEdgeTriples),
    live_raw_length: (liveGraph.edges ?? []).length,
    static_raw_length: (staticGraph.edges ?? []).length,
    raw_length_match: (liveGraph.edges ?? []).length === (staticGraph.edges ?? []).length,
  };

  const liveStageCounts = countBy(liveGraph.nodes ?? [], (n) => n.stage ?? 3);
  const staticStageCounts = countBy(staticGraph.nodes ?? [], (n) => n.stage ?? 3);
  const stageCounts = {
    match: deepEqual(liveStageCounts, staticStageCounts),
    live: liveStageCounts,
    static: staticStageCounts,
  };

  const liveDisciplineCounts = countBy(liveGraph.nodes ?? [], (n) => n.discipline ?? "Other");
  const staticDisciplineCounts = countBy(staticGraph.nodes ?? [], (n) => n.discipline ?? "Other");
  const disciplineCounts = {
    match: deepEqual(liveDisciplineCounts, staticDisciplineCounts),
    live: liveDisciplineCounts,
    static: staticDisciplineCounts,
  };

  const liveFlow = liveGraph.prisma?.flow ?? null;
  const staticFlow = staticGraph.prisma?.flow ?? null;
  const liveAudit = liveGraph.prisma?.provenance_audit ?? null;
  const staticAudit = staticGraph.prisma?.provenance_audit ?? null;
  const livePipeline = liveGraph.pipeline ?? null;
  const staticPipeline = staticGraph.pipeline ?? null;
  const prismaCounts = {
    match:
      deepEqual(liveFlow, staticFlow) &&
      deepEqual(liveAudit, staticAudit) &&
      deepEqual(livePipeline, staticPipeline) &&
      (liveGraph.prisma?.runs?.length ?? 0) === (staticGraph.prisma?.runs?.length ?? 0),
    flow_match: deepEqual(liveFlow, staticFlow),
    provenance_audit_match: deepEqual(liveAudit, staticAudit),
    pipeline_match: deepEqual(livePipeline, staticPipeline),
    runs_count: {
      live: liveGraph.prisma?.runs?.length ?? 0,
      static: staticGraph.prisma?.runs?.length ?? 0,
    },
    live_flow: liveFlow,
    static_flow: staticFlow,
  };

  const missingAbstractIds = diffSets(
    new Set((liveGraph.missing_abstracts ?? []).map((m) => m.id)),
    new Set((staticGraph.missing_abstracts ?? []).map((m) => m.id))
  );

  const liveScoreRowIds = new Set((liveScores.rows ?? []).map((r) => r.id));
  const staticScoreRowIds = new Set((staticScores.rows ?? []).map((r) => r.id));
  const liveScoreRuns = Object.fromEntries(
    Object.entries(liveScores.runs ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, v.count])
  );
  const staticScoreRuns = Object.fromEntries(
    Object.entries(staticScores.runs ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, v.count])
  );
  const screeningScores = {
    match:
      (liveScores.count ?? 0) === (staticScores.count ?? 0) &&
      deepEqual(liveScoreRuns, staticScoreRuns) &&
      diffSets(liveScoreRowIds, staticScoreRowIds).match,
    live_count: liveScores.count ?? 0,
    static_count: staticScores.count ?? 0,
    runs_match: deepEqual(liveScoreRuns, staticScoreRuns),
    row_ids: diffSets(liveScoreRowIds, staticScoreRowIds),
  };

  const liveRunCounts = Object.fromEntries(
    Object.entries(liveHits ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, list]) => [k, Array.isArray(list) ? list.length : 0])
  );
  const staticRunCounts = Object.fromEntries(
    Object.entries(staticHits ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, list]) => [k, Array.isArray(list) ? list.length : 0])
  );
  const runHitDiffs = [];
  for (const runId of new Set([...Object.keys(liveRunCounts), ...Object.keys(staticRunCounts)])) {
    if (liveRunCounts[runId] !== staticRunCounts[runId]) {
      runHitDiffs.push({ run_id: runId, live: liveRunCounts[runId] ?? null, static: staticRunCounts[runId] ?? null });
    }
  }
  const searchRunHits = {
    match: runHitDiffs.length === 0,
    live_runs: Object.keys(liveRunCounts).length,
    static_runs: Object.keys(staticRunCounts).length,
    live_total_hits: Object.values(liveRunCounts).reduce((a, b) => a + b, 0),
    static_total_hits: Object.values(staticRunCounts).reduce((a, b) => a + b, 0),
    mismatched_runs: runHitDiffs.slice(0, 20),
  };

  const ok =
    nodes.match &&
    edges.match &&
    edges.raw_length_match &&
    stageCounts.match &&
    disciplineCounts.match &&
    prismaCounts.match &&
    missingAbstractIds.match &&
    screeningScores.match &&
    searchRunHits.match;

  return {
    ok,
    checks: {
      nodes,
      edges,
      stage_counts: stageCounts,
      discipline_counts: disciplineCounts,
      prisma_counts: prismaCounts,
      missing_abstracts: missingAbstractIds,
      screening_scores: screeningScores,
      search_run_hits: searchRunHits,
    },
  };
}

async function fetchJson(url, password) {
  const headers = { Accept: "application/json" };
  if (password) headers.Authorization = `Bearer ${password}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GET ${url} failed with HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return { data: await res.json(), etag: res.headers.get("etag") };
}

async function loadFromStore(storeDir, staticDir) {
  const { buildGraphPayload } = await import("../api/_routes/graph.js");
  const { buildScreeningScoresPayload } = await import("../api/_routes/screening-scores.js");
  const { buildAllSearchRunHitsPayload } = await import("../api/_routes/search-run-hits.js");

  const readJsonl = (p) =>
    fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];

  const papers = readJsonl(path.join(storeDir, "data/papers.jsonl"));
  const edges = readJsonl(path.join(storeDir, "data/citations.jsonl"));
  const searchRuns = readJsonl(path.join(storeDir, "data/search_runs.jsonl"));
  const screeningLog = readJsonl(path.join(storeDir, "data/screening_log.jsonl"));
  const searchRunHits = JSON.parse(fs.readFileSync(path.join(storeDir, "data/search_run_hits.json"), "utf8"));
  const clFile = JSON.parse(fs.readFileSync(path.join(storeDir, "data/candidate_links.json"), "utf8"));
  const lineages = JSON.parse(fs.readFileSync(path.join(storeDir, "data/lineages.json"), "utf8"));
  const ledger = readJsonl(path.join(storeDir, "data/ledger.jsonl"));
  const readingState = readJsonl(path.join(storeDir, "data/paper_reading_state.jsonl"));

  const cards = new Map();
  const cardsDir = path.join(storeDir, "library/cards");
  if (fs.existsSync(cardsDir)) {
    for (const f of fs.readdirSync(cardsDir)) {
      if (f.endsWith(".json")) {
        const c = JSON.parse(fs.readFileSync(path.join(cardsDir, f), "utf8"));
        cards.set(c.paper_id, c);
      }
    }
  }
  if (cards.size === 0 && fs.existsSync(path.join(staticDir, "graph.json"))) {
    const sg = JSON.parse(fs.readFileSync(path.join(staticDir, "graph.json"), "utf8"));
    for (const n of sg.nodes ?? []) if (n.card) cards.set(n.id, n.card);
  }

  const liveGraph = buildGraphPayload({
    papers,
    edges,
    searchRuns,
    searchRunHits,
    screeningLog,
    candidateLinks: clFile.candidates,
    paperKeywords: clFile.paper_keywords,
    paperReadingState: readingState,
    documents: { lineages, ledger, cards },
  });
  const liveScores = buildScreeningScoresPayload(screeningLog);
  const hitsRows = [];
  for (const [run_id, list] of Object.entries(searchRunHits)) {
    list.forEach((h, i) => hitsRows.push({ run_id, rank: i + 1, data: JSON.stringify(h) }));
  }
  const liveHits = buildAllSearchRunHitsPayload({ runs: searchRuns, hitsRows, papers });
  return { liveGraph, liveScores, liveHits };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.baseUrl && !args.liveDir && !args.fromStore) {
    console.error("Error: pass --base-url <url>, --live-dir <dir>, or --from-store <dir>.");
    process.exit(2);
  }

  const staticGraph = JSON.parse(fs.readFileSync(path.join(args.staticDir, "graph.json"), "utf8"));
  const staticScores = JSON.parse(fs.readFileSync(path.join(args.staticDir, "screening_scores.json"), "utf8"));
  const staticHits = JSON.parse(fs.readFileSync(path.join(args.staticDir, "search_run_hits.json"), "utf8"));

  let liveGraph;
  let liveScores;
  let liveHits;
  let etag304 = null;

  if (args.baseUrl) {
    const [gRes, sRes, hRes] = await Promise.all([
      fetchJson(`${args.baseUrl}/api/graph`, args.password),
      fetchJson(`${args.baseUrl}/api/screening-scores`, args.password),
      fetchJson(`${args.baseUrl}/api/search-run-hits?all=1`, args.password),
    ]);
    liveGraph = gRes.data;
    liveScores = sRes.data;
    liveHits = hRes.data;

    if (gRes.etag) {
      const headers = { "If-None-Match": gRes.etag };
      if (args.password) headers.Authorization = `Bearer ${args.password}`;
      const recheck = await fetch(`${args.baseUrl}/api/graph`, { headers });
      etag304 = recheck.status === 304;
    }
  } else if (args.liveDir) {
    liveGraph = JSON.parse(fs.readFileSync(path.join(args.liveDir, "graph.json"), "utf8"));
    liveScores = JSON.parse(fs.readFileSync(path.join(args.liveDir, "screening_scores.json"), "utf8"));
    liveHits = JSON.parse(fs.readFileSync(path.join(args.liveDir, "search_run_hits.json"), "utf8"));
  } else {
    ({ liveGraph, liveScores, liveHits } = await loadFromStore(args.fromStore, args.staticDir));
  }

  const report = compareParity({ liveGraph, staticGraph, liveScores, staticScores, liveHits, staticHits });
  if (etag304 !== null) {
    report.etag_304_ok = etag304;
    if (!etag304) report.ok = false;
  }

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2));
    process.exit(1);
  });
}
