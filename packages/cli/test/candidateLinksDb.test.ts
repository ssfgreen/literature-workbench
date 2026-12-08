import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const dir = setupRepo();
const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;
after(() => turso.close());

// Pre-candidate-links schema (everything before the candidate_links / paper_keywords block).
const schema = fs.readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
const marker = schema.indexOf("-- OpenAlex candidate-to-library citation links");
assert.ok(marker > 0);
turso.db.exec(schema.slice(0, schema.lastIndexOf("\n", marker)));

writePapers(dir, [
  paper("paper2024", { title: "Scaffolding Metacognition" }),
  paper("paper2025", { title: "Measuring Sycophancy" }),
]);

const { RELEVANCE_WEIGHTS } = await import("../src/relevance.ts");
const { PATHS } = await import("../src/config.ts");
const {
  runDbCommand,
  runDbMigrate,
  runDbPull,
  runDbPush,
  runDbStatus,
  runDbVerifyCandidateLinks,
} = await import("../src/dbSync.ts");
import type { CandidateLinksFile } from "../src/candidates.ts";

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const log = console.log;
  const table = console.table;
  console.log = () => {};
  console.table = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.table = table;
  }
};

const sampleCandidateLinksFile = (): CandidateLinksFile => ({
  generated_at: "2026-12-07T11:12:28.480Z",
  weights: RELEVANCE_WEIGHTS,
  candidates: {
    "cand-rich-1": {
      id: "cand-rich-1",
      openalex_id: "W4414566366",
      keywords: ["ChatGPT", "large language models in education", "metacognition"],
      topic: "Intelligent Tutoring Systems and Adaptive Learning",
      citation_count: 57,
      cites_included: ["paper2024", "paper2025"],
      cited_by_included: ["paper2025"],
      cites_candidates: ["cand-minimal-2"],
      found_by: [
        {
          run_id: "run-S1-20261201-oa-1",
          search_id: "run",
          query: '"cognitive offloading" AND education',
          matched: ["cognitive offloading", "education"],
        },
        {
          run_id: "run-S2-20261202-s2-1",
          search_id: "run",
          query: "metacognitive friction",
          matched: ["metacognitive"],
        },
      ],
      matched_terms: {
        context: ["chatgpt", "llm", "ai"],
        mechanism: ["learning", "scaffolding"],
      },
      relevance: {
        score: 49,
        parts: {
          cited_by_included: 7,
          cites_included: 6.3,
          queries: 10,
          terms: 9.4,
          citations: 7.3,
        },
      },
    },
    "cand-minimal-2": {
      id: "cand-minimal-2",
      keywords: [],
      cites_included: [],
      cited_by_included: [],
      cites_candidates: [],
      found_by: [
        {
          run_id: "run-20261119-snowball-relatedwork",
          search_id: "run",
          query: "",
          matched: [],
        },
      ],
      matched_terms: {
        context: [],
        mechanism: [],
      },
      relevance: {
        score: 5,
        parts: {
          cited_by_included: 0,
          cites_included: 0,
          queries: 5,
          terms: 0,
          citations: 0,
        },
      },
    },
    "cand-float-3": {
      id: "cand-float-3",
      openalex_id: "W1234567890",
      keywords: ["generative ai", "self-regulated learning"],
      topic: "Educational Technology",
      citation_count: 12,
      cites_included: ["paper2024"],
      cited_by_included: [],
      cites_candidates: ["cand-rich-1", "cand-minimal-2"],
      found_by: [
        {
          run_id: "run-S3-20261203-oa-2",
          search_id: "run",
          query: "self-regulated learning AI",
          matched: ["learning", "ai"],
        },
      ],
      matched_terms: {
        context: ["ai"],
        mechanism: ["learning"],
      },
      relevance: {
        score: 18,
        parts: {
          cited_by_included: 0,
          cites_included: 3.1,
          queries: 5,
          terms: 3.8,
          citations: 6.1,
        },
      },
    },
  },
  paper_keywords: {
    paper2024: ["scaffolding", "metacognition", "ai in education"],
    paper2025: ["sycophancy", "large language models", "reasoning models"],
  },
});

test("gracefully skips missing optional candidate_links and paper_keywords tables on unmigrated DB", async () => {
  // Without candidate_links.json locally, push/status/pull succeed cleanly on unmigrated DB.
  await quiet(() => runDbStatus());
  await quiet(() => runDbPush());
  await quiet(() => runDbPull());
  assert.equal(fs.existsSync(PATHS.candidateLinksJson), false);

  // With candidate_links.json locally on an unmigrated DB, status still works, push refuses with migrate hint,
  // and verify reports missing tables cleanly.
  const clFile = sampleCandidateLinksFile();
  fs.writeFileSync(PATHS.candidateLinksJson, JSON.stringify(clFile, null, 1) + "\n", "utf8");
  await quiet(() => runDbStatus());
  await assert.rejects(quiet(() => runDbPush()), /lit db migrate/);

  const prevExit = process.exitCode;
  const verifyUnmigrated = await runDbVerifyCandidateLinks({ quiet: true });
  assert.equal(verifyUnmigrated.ok, false);
  assert.deepEqual(verifyUnmigrated.missing_tables, ["candidate_links", "paper_keywords"]);
  assert.equal(process.exitCode, 1);
  process.exitCode = prevExit ?? 0;
});

test("lossless round-trip of candidate_links and paper_keywords via migrate -> push -> delete -> pull", async () => {
  const original = sampleCandidateLinksFile();
  fs.writeFileSync(PATHS.candidateLinksJson, JSON.stringify(original, null, 1) + "\n", "utf8");

  await quiet(() => runDbMigrate());
  await quiet(() => runDbPush());

  // Verify mirror columns and envelope meta landed in SQLite/Turso.
  const richRow = turso.db
    .prepare("SELECT openalex_id, topic, citation_count, relevance_score FROM candidate_links WHERE id = ?")
    .get("cand-rich-1") as Record<string, unknown>;
  assert.deepEqual(
    { ...richRow },
    {
      openalex_id: "W4414566366",
      topic: "Intelligent Tutoring Systems and Adaptive Learning",
      citation_count: 57,
      relevance_score: 49,
    }
  );
  const minRow = turso.db
    .prepare("SELECT openalex_id, topic, citation_count, relevance_score FROM candidate_links WHERE id = ?")
    .get("cand-minimal-2") as Record<string, unknown>;
  assert.deepEqual(
    { ...minRow },
    { openalex_id: null, topic: null, citation_count: null, relevance_score: 5 }
  );
  const metaRow = turso.db.prepare("SELECT value FROM meta WHERE key = 'candidate_links_meta'").get() as { value: string };
  assert.equal(JSON.parse(metaRow.value).generated_at, original.generated_at);

  // Delete local candidate_links.json and pull back with --force.
  fs.rmSync(PATHS.candidateLinksJson);
  assert.equal(fs.existsSync(PATHS.candidateLinksJson), false);
  await quiet(() => runDbPull({ force: true }));

  assert.equal(fs.existsSync(PATHS.candidateLinksJson), true);
  const pulled = JSON.parse(fs.readFileSync(PATHS.candidateLinksJson, "utf8")) as CandidateLinksFile;
  assert.deepStrictEqual(pulled.candidates, original.candidates);
  assert.deepStrictEqual(pulled.paper_keywords, original.paper_keywords);
  assert.strictEqual(pulled.generated_at, original.generated_at);
  assert.deepStrictEqual(pulled.weights, original.weights);

  // Simulate fresh checkout (no db_sync base cache, no candidate_links.json) and pull without --force.
  fs.rmSync(PATHS.candidateLinksJson);
  fs.rmSync(path.join(dir, "data/.api_cache/db_sync"), { recursive: true, force: true });
  await quiet(() => runDbPull());

  const freshPulled = JSON.parse(fs.readFileSync(PATHS.candidateLinksJson, "utf8")) as CandidateLinksFile;
  assert.deepStrictEqual(freshPulled.candidates, original.candidates);
  assert.deepStrictEqual(freshPulled.paper_keywords, original.paper_keywords);
  assert.strictEqual(freshPulled.generated_at, original.generated_at);
  assert.deepStrictEqual(freshPulled.weights, original.weights);

  // If candidate_links_meta is absent in meta, pull falls back to RELEVANCE_WEIGHTS.
  turso.db.exec("DELETE FROM meta WHERE key = 'candidate_links_meta'");
  fs.rmSync(PATHS.candidateLinksJson);
  await quiet(() => runDbPull({ force: true }));
  const fallbackPulled = JSON.parse(fs.readFileSync(PATHS.candidateLinksJson, "utf8")) as CandidateLinksFile;
  assert.deepStrictEqual(fallbackPulled.weights, RELEVANCE_WEIGHTS);
  assert.ok(fallbackPulled.generated_at.length > 0);
  assert.deepStrictEqual(fallbackPulled.candidates, original.candidates);
  assert.deepStrictEqual(fallbackPulled.paper_keywords, original.paper_keywords);

  // Restore original envelope and push cleanly.
  fs.writeFileSync(PATHS.candidateLinksJson, JSON.stringify(original, null, 1) + "\n", "utf8");
  await quiet(() => runDbPush());
});

test("runDbVerifyCandidateLinks passes when synced and detects missing, extra, and mismatched records", async () => {
  // 1) Synced state passes (ok: true), both direct call and CLI subcommand.
  process.exitCode = 0;
  const okRes = await runDbVerifyCandidateLinks({ quiet: true });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.candidates, { local: 3, remote: 3, missing: 0, extra: 0, mismatched: 0 });
  assert.deepEqual(okRes.paper_keywords, { local: 2, remote: 2, missing: 0, extra: 0, mismatched: 0 });
  assert.equal(process.exitCode, 0);

  let printed = "";
  const origLog = console.log;
  console.log = (msg?: unknown) => {
    printed += String(msg ?? "");
  };
  try {
    await runDbCommand(["verify-candidate-links"], {});
  } finally {
    console.log = origLog;
  }
  const cliParsed = JSON.parse(printed);
  assert.equal(cliParsed.ok, true);
  assert.equal(process.exitCode, 0);

  // 2) Local has records missing from remote.
  const baseline = sampleCandidateLinksFile();
  const withLocalExtra: CandidateLinksFile = {
    ...baseline,
    candidates: {
      ...baseline.candidates,
      "cand-local-only": { ...baseline.candidates["cand-minimal-2"], id: "cand-local-only" },
    },
    paper_keywords: {
      ...baseline.paper_keywords,
      paperLocalOnly: ["local-only-kw"],
    },
  };
  fs.writeFileSync(PATHS.candidateLinksJson, JSON.stringify(withLocalExtra, null, 1) + "\n", "utf8");
  const missingRes = await runDbVerifyCandidateLinks({ quiet: true });
  assert.equal(missingRes.ok, false);
  assert.deepEqual(missingRes.candidates, { local: 4, remote: 3, missing: 1, extra: 0, mismatched: 0 });
  assert.deepEqual(missingRes.paper_keywords, { local: 3, remote: 2, missing: 1, extra: 0, mismatched: 0 });
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;

  // 3) Restore local file; insert extra rows in remote.
  fs.writeFileSync(PATHS.candidateLinksJson, JSON.stringify(baseline, null, 1) + "\n", "utf8");
  turso.db
    .prepare("INSERT INTO candidate_links (id, openalex_id, topic, citation_count, relevance_score, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("cand-remote-only", null, null, null, 0, JSON.stringify({ ...baseline.candidates["cand-minimal-2"], id: "cand-remote-only" }), "2026-12-07T00:00:00Z");
  turso.db
    .prepare("INSERT INTO paper_keywords (paper_id, data, updated_at) VALUES (?, ?, ?)")
    .run("paperRemoteOnly", JSON.stringify(["remote-only-kw"]), "2026-12-07T00:00:00Z");

  const extraRes = await runDbVerifyCandidateLinks({ quiet: true });
  assert.equal(extraRes.ok, false);
  assert.deepEqual(extraRes.candidates, { local: 3, remote: 4, missing: 0, extra: 1, mismatched: 0 });
  assert.deepEqual(extraRes.paper_keywords, { local: 2, remote: 3, missing: 0, extra: 1, mismatched: 0 });
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;

  // 4) Remove remote extras; mutate a candidate record and a paper_keywords row in remote.
  turso.db.prepare("DELETE FROM candidate_links WHERE id = 'cand-remote-only'").run();
  turso.db.prepare("DELETE FROM paper_keywords WHERE paper_id = 'paperRemoteOnly'").run();

  const mutatedCand = { ...baseline.candidates["cand-rich-1"], cites_included: ["paper2024"] };
  turso.db.prepare("UPDATE candidate_links SET data = ? WHERE id = 'cand-rich-1'").run(JSON.stringify(mutatedCand));
  turso.db.prepare("UPDATE paper_keywords SET data = ? WHERE paper_id = 'paper2024'").run(JSON.stringify(["different"]));

  const mismatchRes = await runDbVerifyCandidateLinks({ quiet: true });
  assert.equal(mismatchRes.ok, false);
  assert.deepEqual(mismatchRes.candidates, { local: 3, remote: 3, missing: 0, extra: 0, mismatched: 1 });
  assert.deepEqual(mismatchRes.paper_keywords, { local: 2, remote: 2, missing: 0, extra: 0, mismatched: 1 });
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
});
