// Verifies that `lit prisma run-protocol` resets only protocol-owned runs while preserving
// site-submitted `run-*` searches and any other non-protocol runs, hits, and screening records.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
const {
  loadPapers,
  loadScreeningLog,
  loadSearchRunHits,
  loadSearchRuns,
  saveScreeningLog,
  saveSearchRunHits,
  saveSearchRuns,
} = await import("../src/store.ts");
const { runPrismaProtocol } = await import("../src/prisma.ts");

test("runPrismaProtocol preserves site-submitted run-* searches, hits, screening_log, and discovery_events", async () => {
  writePapers(dir, [
    paper("sitepaper2025", {
      title: "Site Discovered Offloading Study",
      discovery_events: [
        {
          run_id: "run-search-20261202220710-3j5z6a",
          date: "2026-12-02",
          method: "database_search",
          source: "OPENALEX",
          query: "cognitive offloading",
        },
        {
          run_id: "S01-20261201",
          date: "2026-12-01",
          method: "database_search",
          source: "OPENALEX",
          query: "old protocol query",
        },
      ],
    }),
  ]);

  saveSearchRuns([
    {
      id: "S01-20261201",
      date: "2026-12-01",
      lens_id: "cogpsy-metacognition",
      channel: "database_search",
      source: "OPENALEX",
      query: "old protocol query",
      records_returned: 2,
      duplicates_removed: 1,
      new_records_added: 0,
    },
    {
      id: "OM4-expert-handsearch-20261201",
      date: "2026-12-01",
      channel: "hand_import",
      source: "Other Methods",
      query: "old OM4",
      records_returned: 1,
      duplicates_removed: 0,
      new_records_added: 1,
    },
    {
      id: "run-20261201-prisma-cite-hop1",
      date: "2026-12-01",
      channel: "citation_snowball",
      source: "Citation Graph",
      query: "old hop1",
      records_returned: 1,
      duplicates_removed: 1,
      new_records_added: 0,
    },
    {
      id: "run-search-20261202220710-3j5z6a",
      date: "2026-12-02",
      lens_id: "hci-offloading-reliance",
      channel: "database_search",
      source: "OPENALEX + CROSSREF",
      query: "site submitted query",
      records_returned: 1,
      duplicates_removed: 0,
      new_records_added: 0,
    },
    {
      id: "Z-zotero-library",
      date: "2026-12-02",
      channel: "hand_import",
      source: "ZOTERO",
      query: "Zotero library items",
      records_returned: 1,
      duplicates_removed: 0,
      new_records_added: 0,
    },
  ]);

  saveSearchRunHits({
    "S01-20261201": [
      {
        rank: 1,
        status: "candidate",
        screening_id: "scr-S01-20261201-1",
        source: "OPENALEX",
        title: "Old protocol candidate",
        authors: ["Alice"],
        year: 2024,
      },
    ],
    "run-search-20261202220710-3j5z6a": [
      {
        rank: 1,
        status: "candidate",
        screening_id: "scr-run-search-20261202220710-3j5z6a-1",
        source: "OPENALEX",
        title: "Site search candidate",
        authors: ["Bob"],
        year: 2025,
      },
    ],
    "Z-zotero-library": [
      {
        rank: 1,
        status: "candidate",
        screening_id: "scr-zotero-ITEM1",
        source: "ZOTERO",
        title: "Zotero pick",
        authors: ["Carol"],
        year: 2025,
      },
    ],
  });

  saveScreeningLog([
    {
      id: "scr-S01-20261201-1",
      title: "Old protocol candidate",
      run_id: "S01-20261201",
      stage: "title_abstract",
      decision: "maybe",
      decided_by: "agent_draft",
      date: "2026-12-01",
      abstract: "Cognitive offloading and metacognition in AI.",
    },
    {
      id: "scr-run-search-20261202220710-3j5z6a-1",
      title: "Site search candidate",
      run_id: "run-search-20261202220710-3j5z6a",
      stage: "title_abstract",
      decision: "maybe",
      decided_by: "agent_draft",
      date: "2026-12-02",
      abstract: "Cognitive offloading in teaching.",
    },
    {
      id: "scr-run-search-20261202220710-3j5z6a-2",
      title: "Site auto-excluded candidate",
      run_id: "run-search-20261202220710-3j5z6a",
      stage: "title_abstract",
      decision: "exclude",
      reason: "off_topic",
      decided_by: "agent_draft",
      date: "2026-12-02",
      abstract: "Unrelated topic.",
    },
    {
      id: "scr-zotero-ITEM1",
      title: "Zotero pick",
      run_id: "Z-zotero-library",
      stage: "title_abstract",
      decision: "maybe",
      decided_by: "agent_draft",
      date: "2026-12-02",
      abstract: "Metacognition study.",
      zotero_item_key: "ITEM1",
    },
  ]);

  const protocolPath = path.join(dir, "research/prisma_protocol.json");
  fs.mkdirSync(path.dirname(protocolPath), { recursive: true });
  fs.writeFileSync(
    protocolPath,
    JSON.stringify({
      protocol_version: "test-1",
      title: "Test Protocol",
      limit_per_source: 5,
      citation_snowball_hops: 1,
      searches: [
        {
          id: "S01",
          lens_id: "cogpsy-metacognition",
          channel: "database_search",
          sources: ["openalex"],
          query: "cognitive offloading",
          boolean: { field: "title", sort: "cited_by_count", limit: 5 },
        },
      ],
    })
  );

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  try {
    await runPrismaProtocol({ protocolPath, cleanReset: true });
  } finally {
    globalThis.fetch = origFetch;
  }

  const runsAfter = loadSearchRuns();
  const runIdsAfter = new Set(runsAfter.map((r) => r.id));
  const todayCompact = new Date().toISOString().slice(0, 10).replace(/-/g, "");

  // Site-submitted and non-protocol runs survive; old protocol-owned runs are replaced.
  assert.ok(runIdsAfter.has("run-search-20261202220710-3j5z6a"), "site-submitted run-* search preserved");
  assert.ok(runIdsAfter.has("Z-zotero-library"), "Zotero screening run preserved");
  assert.ok(runIdsAfter.has(`S01-${todayCompact}`), "new protocol run created");
  assert.ok(!runIdsAfter.has("S01-20261201"), "old protocol run cleared");
  assert.ok(!runIdsAfter.has("OM4-expert-handsearch-20261201"), "old OM4 run cleared");
  assert.ok(!runIdsAfter.has("run-20261201-prisma-cite-hop1"), "old prisma-cite-hop run cleared");

  const hitsAfter = loadSearchRunHits();
  assert.equal(hitsAfter["run-search-20261202220710-3j5z6a"]?.length, 1, "site-submitted search_run_hits preserved");
  assert.equal(hitsAfter["Z-zotero-library"]?.length, 1, "Zotero search_run_hits preserved");
  assert.equal(hitsAfter["S01-20261201"], undefined, "old protocol hits cleared");

  const screeningIds = new Set(loadScreeningLog().map((s) => s.id));
  assert.ok(screeningIds.has("scr-run-search-20261202220710-3j5z6a-1"), "site candidate screening_log entry preserved");
  assert.ok(screeningIds.has("scr-run-search-20261202220710-3j5z6a-2"), "site auto-excluded screening_log entry preserved");
  assert.ok(screeningIds.has("scr-zotero-ITEM1"), "Zotero screening_log entry preserved");
  assert.ok(!screeningIds.has("scr-S01-20261201-1"), "old protocol agent_draft screening_log entry cleared");

  const paperAfter = loadPapers().find((p) => p.id === "sitepaper2025")!;
  const eventRunIds = (paperAfter.discovery_events ?? []).map((e) => e.run_id);
  assert.ok(eventRunIds.includes("run-search-20261202220710-3j5z6a"), "site discovery_event preserved");
  assert.ok(!eventRunIds.includes("S01-20261201"), "old protocol discovery_event cleared");
});
