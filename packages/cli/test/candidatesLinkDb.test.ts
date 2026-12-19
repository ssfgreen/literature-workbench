// `lit candidates link --db` reads the catalogue from the database and replaces candidate_links and
// paper_keywords there, with no corpus files and no scratch pull/push. OpenAlex is stubbed.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { paper, setupRepo } from "./helpers/repo.ts";

const dir = setupRepo();
const { readSchemaSql } = await import("../src/db.ts");
const { SqliteDbClient } = await import("../src/sqliteDb.ts");
const { linkCandidatesDb } = await import("../src/candidates.ts");

const db = new SqliteDbClient(path.join(dir, ".lit/link.sqlite"));
after(() => db.close());
await db.executeScript(readSchemaSql());

const included = paper("existing2023", { openalex_id: "W100", doi: "10.1145/100000" });
await db.execute("INSERT INTO papers (id, title, has_abstract, data, updated_at) VALUES (?, ?, 0, ?, ?)", [
  "existing2023",
  String(included.title),
  JSON.stringify(included),
  "2026-01-01T00:00:00.000Z",
]);
const run = { id: "R1", date: "2026-12-01", channel: "database_search", source: "OpenAlex", query: "metacognition offloading" };
await db.execute("INSERT INTO search_runs (id, date, channel, source, query, data) VALUES (?, ?, ?, ?, ?, ?)", [
  run.id, run.date, run.channel, run.source, run.query, JSON.stringify(run),
]);
const cand = {
  id: "cand-a",
  run_id: "R1",
  stage: "title_abstract",
  decision: "maybe",
  decided_by: "agent_draft",
  date: "2026-12-01",
  title: "Metacognition and offloading with AI",
  year: 2024,
  doi: "10.1145/200001",
  abstract: "A study of metacognition and cognitive offloading when students write with AI assistants in classrooms.",
};
await db.execute(
  "INSERT INTO screening_log (id, run_id, stage, decision, decided_by, date, title, doi, has_abstract, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
  [cand.id, cand.run_id, cand.stage, cand.decision, cand.decided_by, cand.date, cand.title, cand.doi, JSON.stringify(cand)]
);
const hit = { rank: 1, status: "candidate", screening_id: "cand-a", title: cand.title, doi: cand.doi };
await db.execute("INSERT INTO search_run_hits (run_id, rank, status, screening_id, title, data) VALUES ('R1', 1, 'candidate', 'cand-a', ?, ?)", [
  cand.title,
  JSON.stringify(hit),
]);
// A link left from an earlier run for a candidate that is no longer open.
await db.execute(
  "INSERT INTO candidate_links (id, relevance_score, data, updated_at) VALUES ('cand-gone', 1, '{\"id\":\"cand-gone\"}', '2026-01-01')"
);

const realFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = (async (input: any) => {
  calls++;
  const url = decodeURIComponent(String(input?.url ?? input));
  const results = url.includes("filter=openalex:")
    ? [{ id: "https://openalex.org/W100", doi: "https://doi.org/10.1145/100000", cited_by_count: 50, referenced_works: [], keywords: [{ display_name: "Metacognition" }] }]
    : [{ id: "https://openalex.org/W200", doi: "https://doi.org/10.1145/200001", cited_by_count: 7, referenced_works: ["https://openalex.org/W100"], keywords: [], primary_topic: { display_name: "AI in Education" } }];
  return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

test("candidates link --db writes the links and keywords to the database and drops stale rows", async () => {
  const res = await linkCandidatesDb(db);
  assert.ok(calls > 0);
  assert.equal(res.candidates, 1);
  assert.equal(res.links_to_included, 1);
  assert.deepEqual(res.written, { candidate_links: 1, paper_keywords: 1, deleted: 1 });

  const rows = (await db.execute("SELECT id, openalex_id, topic, citation_count, data FROM candidate_links")).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0][0], "cand-a");
  assert.equal(rows[0][1], "W200");
  assert.equal(rows[0][2], "AI in Education");
  assert.equal(rows[0][3], 7);
  assert.deepEqual(JSON.parse(String(rows[0][4])).cites_included, ["existing2023"]);
  const kw = (await db.execute("SELECT data FROM paper_keywords WHERE paper_id = 'existing2023'")).rows;
  assert.deepEqual(JSON.parse(String(kw[0][0])), ["Metacognition"]);
  const meta = (await db.execute("SELECT value FROM meta WHERE key = 'candidate_links_meta'")).rows;
  assert.ok(JSON.parse(String(meta[0][0])).generated_at);
  assert.equal(fs.existsSync(path.join(dir, "data/candidate_links.json")), false, "no corpus file is written");
});

test("a second run with nothing new rewrites no rows, and a dry run writes nothing", async () => {
  const again = await linkCandidatesDb(db);
  assert.deepEqual(again.written, { candidate_links: 0, paper_keywords: 0, deleted: 0 });
  await db.execute("DELETE FROM candidate_links");
  const dry = await linkCandidatesDb(db, { dryRun: true });
  assert.equal(dry.written.candidate_links, 1);
  assert.equal((await db.execute("SELECT count(*) FROM candidate_links")).rows[0][0], 0);
});
