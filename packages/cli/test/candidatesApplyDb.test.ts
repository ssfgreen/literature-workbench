import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
const dbRelPath = ".lit/lit.sqlite";
const dbFile = path.join(dir, dbRelPath);
process.env.TURSO_DATABASE_URL = `file:${dbRelPath}`;

const { readSchemaSql } = await import("../src/db.ts");
const { SqliteDbClient } = await import("../src/sqliteDb.ts");
const { ensureReadingListColumns } = await import("../src/readingList.ts");
const { backfillUnifiedWorks, runSchemaMigrations } = await import("../src/migrations.ts");
const { applyCandidateDecisionsDb } = await import("../src/candidates.ts");

const papersFile = path.join(dir, "data/papers.jsonl");
writePapers(dir, [paper("existing2023", { doi: "10.1145/100000", openalex_id: "W100" })]);
const filesBefore = fs.readFileSync(papersFile, "utf8");

const db = new SqliteDbClient(dbFile);
after(() => db.close());

await db.executeScript(readSchemaSql());
await ensureReadingListColumns(db);
await runSchemaMigrations(db);

// Seed baseline corpus directly in the DB: one existing paper, one search run, three candidates,
// candidate_links, lenses document, and a reading_list item pointing at a candidate id.
const existingPaper = paper("existing2023", { doi: "10.1145/100000", openalex_id: "W100" });
await db.execute(
  `INSERT INTO papers (id, title, year, discipline, reading_tier, read_depth, doi, has_abstract, data, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [
    "existing2023",
    String(existingPaper.title),
    2023,
    "HCI",
    "tier1",
    "abstract_only",
    "10.1145/100000",
    0,
    JSON.stringify(existingPaper),
    "2026-01-01T00:00:00.000Z",
  ]
);

const runR1 = {
  id: "R1",
  date: "2026-12-01",
  channel: "database_search",
  lens_id: "lens-aied",
  source: "OpenAlex",
  query: "metacognition",
  records_returned: 4,
  duplicates_removed: 0,
  new_records_added: 4,
};
await db.execute(
  "INSERT INTO search_runs (id, date, channel, lens_id, source, query, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
  [runR1.id, runR1.date, runR1.channel, runR1.lens_id, runR1.source, runR1.query, JSON.stringify(runR1)]
);

await db.execute(
  "INSERT INTO documents (key, data, updated_at) VALUES (?, ?, ?)",
  [
    "lenses",
    JSON.stringify([{ id: "lens-aied", name: "AIEd", discipline: "AIEd", description: "AI in education" }]),
    "2026-12-01T00:00:00.000Z",
  ]
);

const makeCandidate = (id: string, title: string, doi: string) => ({
  id,
  run_id: "R1",
  stage: "title_abstract",
  decision: "maybe",
  decided_by: "agent_draft",
  date: "2026-12-01",
  lens_id: "lens-aied",
  title,
  authors: ["Ada Lovelace", "Charles Babbage"],
  year: 2024,
  doi,
  abstract:
    "An empirical study of human-AI cognitive offloading and metacognitive monitoring in educational settings across multiple controlled classroom experiments with students and teachers.",
  citation_count: 14,
});

const candidates = [
  makeCandidate("cand-inc", "Metacognitive Scaffolding in AI Tutors", "10.1145/200001"),
  makeCandidate("cand-dry", "Dry Run Candidate Paper", "10.1145/200002"),
  makeCandidate("cand-exc", "Off Topic Candidate Paper", "10.1145/200003"),
  makeCandidate("cand-idem", "Idempotent Candidate Paper", "10.1145/200004"),
  makeCandidate("cand-cli", "CLI Direct DB Candidate Paper", "10.1145/200005"),
];

for (let i = 0; i < candidates.length; i++) {
  const c = candidates[i];
  await db.execute(
    `INSERT INTO screening_log (id, paper_id, run_id, stage, decision, decided_by, date, title, doi, has_abstract, data)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    [c.id, c.run_id, c.stage, c.decision, c.decided_by, c.date, c.title, c.doi, JSON.stringify(c)]
  );
  const hit = {
    rank: i + 1,
    status: "candidate",
    screening_id: c.id,
    source: "OpenAlex",
    title: c.title,
    authors: c.authors,
    year: c.year,
    doi: c.doi,
  };
  await db.execute(
    "INSERT INTO search_run_hits (run_id, rank, status, paper_id, screening_id, title, data) VALUES (?, ?, ?, NULL, ?, ?, ?)",
    ["R1", i + 1, "candidate", c.id, c.title, JSON.stringify(hit)]
  );
}

const candIncLink = {
  id: "cand-inc",
  openalex_id: "W999",
  keywords: ["metacognition", "tutoring"],
  topic: "Artificial Intelligence in Education",
  citation_count: 25,
  cites_included: ["existing2023"],
  cited_by_included: [],
  cites_candidates: [],
  found_by: [{ run_id: "R1", search_id: "R1", query: "metacognition", matched: ["metacognition"] }],
  matched_terms: { context: ["ai"], mechanism: ["metacognition"] },
  relevance: { score: 85, parts: [] },
};
await db.execute(
  `INSERT INTO candidate_links (id, openalex_id, topic, citation_count, relevance_score, data, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
  [candIncLink.id, candIncLink.openalex_id, candIncLink.topic, candIncLink.citation_count, 85, JSON.stringify(candIncLink), "2026-12-01T00:00:00.000Z"]
);

await db.execute(
  "INSERT INTO reading_list (item_id, added_at, position, status, note, projects) VALUES (?, ?, ?, ?, ?, ?)",
  ["cand-inc", "2026-12-02T00:00:00.000Z", 1, "to_read", "Check this", '["core"]']
);

await backfillUnifiedWorks(db);

const queryAll = (sql: string, ...args: Array<string | number | null>) => {
  const raw = new DatabaseSync(dbFile);
  try {
    return raw.prepare(sql).all(...args) as Array<Record<string, unknown>>;
  } finally {
    raw.close();
  }
};

const assertForeignKeysOk = () => {
  const fk = queryAll("PRAGMA foreign_key_check");
  assert.equal(fk.length, 0, `expected 0 foreign key violations, got ${JSON.stringify(fk)}`);
};

test("returns immediately with empty summary when no open screening_decisions exist", async () => {
  const res = await applyCandidateDecisionsDb(db);
  assert.deepEqual(res, {
    database: true,
    dry_run: false,
    decisions: 0,
    included: [],
    excluded: 0,
    skipped: [],
    marked_applied: 0,
    reading_list_renamed: [],
  });
});

test("include decision inserts paper, updates screening_log & search_run_hits, adds OpenAlex edges, projects works, marks applied, renames reading_list", async () => {
  await db.execute(
    "INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES (?, 'include', ?, ?, NULL)",
    ["cand-inc", "Strong fit", "2026-12-10T10:00:00.000Z"]
  );

  const res = await applyCandidateDecisionsDb(db);
  assert.equal(res.database, true);
  assert.equal(res.dry_run, false);
  assert.equal(res.decisions, 1);
  assert.equal(res.included.length, 1);
  assert.equal(res.excluded, 0);
  assert.deepEqual(res.skipped, []);
  assert.equal(res.marked_applied, 1);

  const paperId = res.included[0];
  assert.deepEqual(res.reading_list_renamed, [{ from: "cand-inc", to: paperId, merged: false }]);

  const paperRow = queryAll("SELECT id, title, discipline, doi, has_abstract, data FROM papers WHERE id = ?", paperId);
  assert.equal(paperRow.length, 1);
  assert.equal(paperRow[0].title, "Metacognitive Scaffolding in AI Tutors");
  assert.equal(paperRow[0].discipline, "AIEd");
  assert.equal(paperRow[0].doi, "10.1145/200001");
  assert.equal(paperRow[0].has_abstract, 1);
  const paperJson = JSON.parse(String(paperRow[0].data)) as Record<string, unknown>;
  assert.equal(paperJson.openalex_id, "W999");
  assert.equal(paperJson.notes, "Strong fit");

  const scrRow = queryAll("SELECT decision, paper_id, decided_by, data FROM screening_log WHERE id = 'cand-inc'");
  assert.equal(scrRow[0].decision, "include");
  assert.equal(scrRow[0].paper_id, paperId);
  assert.equal(scrRow[0].decided_by, "human_verified");

  const hitRow = queryAll("SELECT status, paper_id, data FROM search_run_hits WHERE screening_id = 'cand-inc'");
  assert.equal(hitRow[0].status, "in_corpus");
  assert.equal(hitRow[0].paper_id, paperId);

  const edgeRow = queryAll(
    "SELECT source_id, target_id, edge_type, origin FROM edges WHERE source_id = ? AND target_id = 'existing2023'",
    paperId
  );
  assert.equal(edgeRow.length, 1);
  assert.equal(edgeRow[0].edge_type, "cites");
  assert.equal(edgeRow[0].origin, "openalex");

  const workRow = queryAll("SELECT work_id, lifecycle_status, legacy_screening_id, retired_at FROM works WHERE legacy_paper_id = ?", paperId);
  assert.equal(workRow.length, 1);
  assert.equal(workRow[0].lifecycle_status, "included");
  assert.equal(workRow[0].legacy_screening_id, "cand-inc");
  assert.equal(workRow[0].retired_at, null);

  const workId = String(workRow[0].work_id);
  const idRows = queryAll("SELECT scheme, value FROM work_identifiers WHERE work_id = ? ORDER BY scheme", workId);
  assert.deepEqual(
    idRows.map((r) => [r.scheme, r.value]),
    [
      ["doi", "10.1145/200001"],
      ["openalex", "W999"],
    ]
  );

  const eventRows = queryAll("SELECT id, decision FROM screening_events WHERE work_id = ? ORDER BY id", workId);
  assert.ok(eventRows.some((e) => e.id === "scr:cand-inc" && e.decision === "include"));
  assert.ok(eventRows.some((e) => String(e.id).startsWith("dec:cand-inc:") && e.decision === "include"));

  const decRow = queryAll("SELECT applied_at FROM screening_decisions WHERE id = 'cand-inc'");
  assert.ok(decRow[0].applied_at);

  const rlOld = queryAll("SELECT item_id FROM reading_list WHERE item_id = 'cand-inc'");
  const rlNew = queryAll("SELECT item_id, note, projects FROM reading_list WHERE item_id = ?", paperId);
  assert.equal(rlOld.length, 0);
  assert.equal(rlNew.length, 1);
  assert.equal(rlNew[0].note, "Check this");

  assertForeignKeysOk();
  assert.equal(fs.readFileSync(papersFile, "utf8"), filesBefore);
});

test("dryRun: true makes zero DB writes", async () => {
  await db.execute(
    "INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('cand-dry', 'include', NULL, '2026-12-10T11:00:00.000Z', NULL)"
  );
  const papersBefore = queryAll("SELECT count(*) AS n FROM papers")[0].n;
  const worksBefore = queryAll("SELECT count(*) AS n FROM works")[0].n;

  const res = await applyCandidateDecisionsDb(db, { dryRun: true });
  assert.equal(res.database, true);
  assert.equal(res.dry_run, true);
  assert.equal(res.decisions, 1);
  assert.equal(res.included.length, 1);
  assert.equal(res.marked_applied, 0);
  assert.deepEqual(res.reading_list_renamed, []);

  assert.equal(queryAll("SELECT count(*) AS n FROM papers")[0].n, papersBefore);
  assert.equal(queryAll("SELECT count(*) AS n FROM works")[0].n, worksBefore);
  assert.equal(queryAll("SELECT decision, paper_id FROM screening_log WHERE id = 'cand-dry'")[0].decision, "maybe");
  assert.equal(queryAll("SELECT status FROM search_run_hits WHERE screening_id = 'cand-dry'")[0].status, "candidate");
  assert.equal(queryAll("SELECT applied_at FROM screening_decisions WHERE id = 'cand-dry'")[0].applied_at, null);

  // Clean up pending cand-dry decision so later tests see a clean slate.
  await db.execute("DELETE FROM screening_decisions WHERE id = 'cand-dry'");
});

test("exclude decision and revisions (include -> exclude non-destructive, exclude -> include)", async () => {
  // 1. Exclude cand-exc
  await db.execute(
    "INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('cand-exc', 'exclude', 'Not about AI', '2026-12-10T12:00:00.000Z', NULL)"
  );
  const excRes = await applyCandidateDecisionsDb(db);
  assert.equal(excRes.excluded, 1);
  assert.equal(excRes.marked_applied, 1);
  assert.equal(queryAll("SELECT decision FROM screening_log WHERE id = 'cand-exc'")[0].decision, "exclude");
  assert.equal(queryAll("SELECT status FROM search_run_hits WHERE screening_id = 'cand-exc'")[0].status, "rejected");
  assert.equal(queryAll("SELECT lifecycle_status FROM works WHERE legacy_screening_id = 'cand-exc'")[0].lifecycle_status, "excluded");
  assertForeignKeysOk();

  // 2. Revise cand-inc: include -> exclude (non-destructive)
  const incPaperId = String(queryAll("SELECT paper_id FROM screening_log WHERE id = 'cand-inc'")[0].paper_id);
  await new Promise((r) => setTimeout(r, 5));
  const rev1At = new Date().toISOString();
  await db.execute(
    "UPDATE screening_decisions SET decision = 'exclude', note = 'Reconsidered', decided_at = ? WHERE id = 'cand-inc'",
    [rev1At]
  );
  const revExc = await applyCandidateDecisionsDb(db);
  assert.equal(revExc.excluded, 1);
  assert.equal(revExc.marked_applied, 1);
  assert.equal(queryAll("SELECT reading_tier FROM papers WHERE id = ?", incPaperId)[0].reading_tier, "excluded");
  assert.equal(queryAll("SELECT decision FROM screening_log WHERE id = 'cand-inc'")[0].decision, "exclude");
  assert.equal(queryAll("SELECT status, paper_id FROM search_run_hits WHERE screening_id = 'cand-inc'")[0].status, "rejected");
  assert.equal(queryAll("SELECT status, paper_id FROM search_run_hits WHERE screening_id = 'cand-inc'")[0].paper_id, null);
  assert.equal(queryAll("SELECT lifecycle_status FROM works WHERE legacy_paper_id = ?", incPaperId)[0].lifecycle_status, "excluded");
  assertForeignKeysOk();

  // 3. Revise cand-inc back: exclude -> include
  await new Promise((r) => setTimeout(r, 5));
  const rev2At = new Date().toISOString();
  await db.execute(
    "UPDATE screening_decisions SET decision = 'include', note = 'Keep after all', decided_at = ? WHERE id = 'cand-inc'",
    [rev2At]
  );
  const revInc = await applyCandidateDecisionsDb(db);
  assert.deepEqual(revInc.included, [incPaperId]);
  assert.equal(revInc.marked_applied, 1);
  assert.notEqual(queryAll("SELECT reading_tier FROM papers WHERE id = ?", incPaperId)[0].reading_tier, "excluded");
  assert.equal(queryAll("SELECT decision, paper_id FROM screening_log WHERE id = 'cand-inc'")[0].decision, "include");
  assert.equal(queryAll("SELECT status, paper_id FROM search_run_hits WHERE screening_id = 'cand-inc'")[0].status, "in_corpus");
  assert.equal(queryAll("SELECT status, paper_id FROM search_run_hits WHERE screening_id = 'cand-inc'")[0].paper_id, incPaperId);
  assert.equal(queryAll("SELECT lifecycle_status FROM works WHERE legacy_paper_id = ?", incPaperId)[0].lifecycle_status, "included");
  assertForeignKeysOk();
});

test("idempotency: re-running after a partial write (paper already exists, screening_log not updated) does not duplicate paper", async () => {
  await db.execute(
    "INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('cand-idem', 'include', NULL, '2026-12-10T15:00:00.000Z', NULL)"
  );
  const first = await applyCandidateDecisionsDb(db);
  assert.equal(first.included.length, 1);
  const createdId = first.included[0];

  // Roll back screening_log, search_run_hits, and screening_decisions.applied_at to simulate a crash after papers wrote.
  await db.execute(
    "UPDATE screening_log SET decision = 'maybe', paper_id = NULL, data = json_set(json_remove(data, '$.paper_id'), '$.decision', 'maybe') WHERE id = 'cand-idem'"
  );
  await db.execute(
    "UPDATE search_run_hits SET status = 'candidate', paper_id = NULL, data = json_set(json_remove(data, '$.paper_id'), '$.status', 'candidate') WHERE screening_id = 'cand-idem'"
  );
  await db.execute("UPDATE screening_decisions SET applied_at = NULL WHERE id = 'cand-idem'");

  const second = await applyCandidateDecisionsDb(db);
  assert.deepEqual(second.included, [createdId]);
  assert.equal(second.marked_applied, 1);
  assert.equal(queryAll("SELECT id FROM papers WHERE title = 'Idempotent Candidate Paper'").length, 1);
  assert.equal(queryAll("SELECT decision, paper_id FROM screening_log WHERE id = 'cand-idem'")[0].paper_id, createdId);
  assert.ok(queryAll("SELECT applied_at FROM screening_decisions WHERE id = 'cand-idem'")[0].applied_at);
  assertForeignKeysOk();
});

test("CLI `lit candidates apply --db` invokes direct DB path and rejects file arguments", async () => {
  await db.execute(
    "INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('cand-cli', 'include', NULL, '2026-12-10T16:00:00.000Z', NULL)"
  );
  const cli = path.join(import.meta.dirname, "../src/index.ts");
  const lit = (...args: string[]) =>
    spawnSync(process.execPath, ["--no-warnings", cli, ...args], {
      cwd: dir,
      env: { ...process.env, LIT_REPO_DIR: dir, TURSO_DATABASE_URL: `file:${dbRelPath}` },
      encoding: "utf8",
    });

  const bad = lit("candidates", "apply", "decisions.json", "--db");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /takes no file/);

  const ok = lit("candidates", "apply", "--db");
  assert.equal(ok.status, 0, ok.stderr);
  const out = JSON.parse(ok.stdout) as { database: boolean; decisions: number; included: string[]; marked_applied: number };
  assert.equal(out.database, true);
  assert.equal(out.decisions, 1);
  assert.equal(out.included.length, 1);
  assert.equal(out.marked_applied, 1);
  assert.ok(queryAll("SELECT applied_at FROM screening_decisions WHERE id = 'cand-cli'")[0].applied_at);
  assertForeignKeysOk();
});

test("partial-failure recovery after writeStmts repairs stale works, renames reading_list, and marks applied", async () => {
  const recCand = makeCandidate("cand-recover", "Recovered After Crash Paper", "10.1145/200006");
  const recPaper = paper("recovered2024", {
    title: recCand.title,
    doi: recCand.doi,
    sources: ["screening:R1"],
  });
  // Initial candidate state in screening_log & works before the crashed run.
  await db.execute(
    `INSERT INTO screening_log (id, paper_id, run_id, stage, decision, decided_by, date, title, doi, has_abstract, data)
     VALUES (?, NULL, ?, ?, 'maybe', 'agent_draft', ?, ?, ?, 1, ?)`,
    [recCand.id, recCand.run_id, recCand.stage, recCand.date, recCand.title, recCand.doi, JSON.stringify(recCand)]
  );
  await backfillUnifiedWorks(db, { screeningIds: ["cand-recover"] });
  assert.equal(queryAll("SELECT lifecycle_status FROM works WHERE legacy_screening_id = 'cand-recover'")[0].lifecycle_status, "candidate");

  // Simulate crash right after writeStmts: papers + screening_log already updated, but works is still stale,
  // reading_list is still under cand-recover, and screening_decisions.applied_at is still NULL.
  await db.execute(
    `INSERT INTO papers (id, title, year, discipline, reading_tier, read_depth, doi, has_abstract, data, updated_at)
     VALUES (?, ?, 2024, 'HCI', 'tier2', 'abstract_only', ?, 1, ?, '2026-12-10T17:00:00.000Z')`,
    ["recovered2024", recCand.title, recCand.doi, JSON.stringify(recPaper)]
  );
  const updatedScr = { ...recCand, decision: "include", paper_id: "recovered2024", decided_by: "human_verified" };
  await db.execute(
    "UPDATE screening_log SET decision = 'include', paper_id = 'recovered2024', decided_by = 'human_verified', data = ? WHERE id = 'cand-recover'",
    [JSON.stringify(updatedScr)]
  );
  await db.execute(
    "INSERT INTO reading_list (item_id, added_at, position, status, note, projects) VALUES ('cand-recover', '2026-12-10T17:00:00.000Z', 2, 'to_read', 'Recover me', '[\"core\"]')"
  );
  await db.execute(
    "INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('cand-recover', 'include', NULL, '2026-12-10T17:05:00.000Z', NULL)"
  );

  const res = await applyCandidateDecisionsDb(db);
  assert.equal(res.marked_applied, 1);
  assert.deepEqual(res.skipped, []);
  assert.deepEqual(res.reading_list_renamed, [{ from: "cand-recover", to: "recovered2024", merged: false }]);

  const workRow = queryAll(
    "SELECT lifecycle_status, legacy_paper_id, legacy_screening_id, retired_at FROM works WHERE legacy_paper_id = 'recovered2024'"
  );
  assert.equal(workRow.length, 1);
  assert.equal(workRow[0].lifecycle_status, "included");
  assert.equal(workRow[0].legacy_screening_id, "cand-recover");
  assert.equal(workRow[0].retired_at, null);
  assert.equal(queryAll("SELECT count(*) AS n FROM reading_list WHERE item_id = 'cand-recover'")[0].n, 0);
  assert.equal(queryAll("SELECT count(*) AS n FROM reading_list WHERE item_id = 'recovered2024'")[0].n, 1);
  assert.ok(queryAll("SELECT applied_at FROM screening_decisions WHERE id = 'cand-recover'")[0].applied_at);
  assertForeignKeysOk();
});

test("Z-zotero-library candidate include updates search_runs, syncs search_run_hits (deleting stale ranks), and orders changedScreening last", async () => {
  const { ZOTERO_SCREENING_RUN_ID } = await import("../src/zoteroScreening.ts");
  const z1 = {
    ...makeCandidate("scr-zotero-Z1", "Zotero Pick Included Work", "10.1145/300001"),
    run_id: ZOTERO_SCREENING_RUN_ID,
    source: "ZOTERO",
    zotero_item_key: "Z1",
  };
  const z2 = {
    ...makeCandidate("scr-zotero-Z2", "Zotero Pick Still Maybe Work", "10.1145/300002"),
    run_id: ZOTERO_SCREENING_RUN_ID,
    source: "ZOTERO",
    zotero_item_key: "Z2",
  };
  for (const s of [z1, z2]) {
    await db.execute(
      `INSERT INTO screening_log (id, paper_id, run_id, stage, decision, decided_by, date, title, doi, has_abstract, data)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [s.id, s.run_id, s.stage, s.decision, s.decided_by, s.date, s.title, s.doi, JSON.stringify(s)]
    );
  }
  const staleRun = {
    id: ZOTERO_SCREENING_RUN_ID,
    date: "2026-12-01",
    channel: "hand_import",
    source: "Zotero library",
    query: "Works in the owner's Zotero library that were not in the catalogue",
    records_returned: 3,
    duplicates_removed: 0,
    new_records_added: 0,
  };
  await db.execute(
    "INSERT INTO search_runs (id, date, channel, lens_id, source, query, data) VALUES (?, ?, ?, NULL, ?, ?, ?)",
    [staleRun.id, staleRun.date, staleRun.channel, staleRun.source, staleRun.query, JSON.stringify(staleRun)]
  );
  // Seed 3 hits (including a stale rank 3 that should be deleted when syncing 2 Zotero records).
  for (let rank = 1; rank <= 3; rank++) {
    const sid = rank <= 2 ? `scr-zotero-Z${rank}` : "scr-zotero-STALE";
    await db.execute(
      "INSERT INTO search_run_hits (run_id, rank, status, paper_id, screening_id, title, data) VALUES (?, ?, 'candidate', NULL, ?, ?, ?)",
      [ZOTERO_SCREENING_RUN_ID, rank, sid, `Hit ${rank}`, JSON.stringify({ rank, status: "candidate", screening_id: sid, source: "ZOTERO", title: `Hit ${rank}`, authors: [], year: 2024 })]
    );
  }

  // Also test malformed documents.lenses falls back gracefully without throwing.
  await db.execute("UPDATE documents SET data = '{malformed json' WHERE key = 'lenses'");
  await db.execute(
    "INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('scr-zotero-Z1', 'include', NULL, '2026-12-10T18:00:00.000Z', NULL)"
  );

  // Spy on writeChunked to verify entity write order: papers -> hits -> edges -> screening_log -> search_runs.
  const originalWrite = db.writeChunked.bind(db);
  const entitySql: string[] = [];
  db.writeChunked = async (stmts, onProgress) => {
    for (const st of stmts) entitySql.push(st.sql.replace(/\s+/g, " ").trim());
    return originalWrite(stmts, onProgress);
  };
  let res;
  try {
    res = await applyCandidateDecisionsDb(db);
  } finally {
    db.writeChunked = originalWrite;
  }

  assert.equal(res.included.length, 1);
  assert.equal(res.marked_applied, 1);
  const zPaperId = res.included[0];

  // Rows that existed are updated (conditionally on what was read), new ones inserted.
  const writeOf = (table: string) => (s: string) => s.startsWith(`INSERT INTO ${table} `) || s.startsWith(`UPDATE ${table} `);
  const paperWriteIdx = entitySql.findIndex(writeOf("papers"));
  const hitsWriteIdx = entitySql.findIndex(writeOf("search_run_hits"));
  const scrWriteIdx = entitySql.findIndex(writeOf("screening_log"));
  const runWriteIdx = entitySql.findIndex(writeOf("search_runs"));
  assert.ok(paperWriteIdx >= 0 && hitsWriteIdx > paperWriteIdx && scrWriteIdx > hitsWriteIdx && runWriteIdx > scrWriteIdx, entitySql.join(" | "));

  const runRows = queryAll("SELECT data FROM search_runs WHERE id = ?", ZOTERO_SCREENING_RUN_ID);
  assert.equal(runRows.length, 1);
  const runJson = JSON.parse(String(runRows[0].data)) as { records_returned: number; new_records_added: number; notes: string };
  assert.equal(runJson.records_returned, 2);
  assert.equal(runJson.new_records_added, 1);
  assert.match(runJson.notes, /1 included, 1 awaiting a decision/);

  const hitRows = queryAll("SELECT rank, status, paper_id, screening_id FROM search_run_hits WHERE run_id = ? ORDER BY rank", ZOTERO_SCREENING_RUN_ID);
  assert.equal(hitRows.length, 2, "stale rank 3 deleted");
  assert.equal(hitRows[0].rank, 1);
  assert.equal(hitRows[0].screening_id, "scr-zotero-Z1");
  assert.equal(hitRows[0].status, "in_corpus");
  assert.equal(hitRows[0].paper_id, zPaperId);
  assert.equal(hitRows[1].rank, 2);
  assert.equal(hitRows[1].screening_id, "scr-zotero-Z2");
  assert.equal(hitRows[1].status, "candidate");
  assertForeignKeysOk();
});

test("a row the site changes during the run is not overwritten, and nothing is marked applied", async () => {
  const race = makeCandidate("cand-race", "Racing Candidate Paper", "10.1145/100000");
  await db.execute(
    `INSERT INTO screening_log (id, paper_id, run_id, stage, decision, decided_by, date, title, doi, has_abstract, data)
     VALUES (?, NULL, ?, ?, 'maybe', 'agent_draft', ?, ?, ?, 1, ?)`,
    [race.id, race.run_id, race.stage, race.date, race.title, race.doi, JSON.stringify(race)]
  );
  await db.execute(
    "INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('cand-race', 'include', 'dup of existing', '2026-12-10T19:00:00.000Z', NULL)"
  );

  // The site links the paper to Zotero after the command has read it, before it writes.
  const originalWrite = db.writeChunked.bind(db);
  let interfered = false;
  db.writeChunked = async (stmts, onProgress) => {
    if (!interfered) {
      interfered = true;
      await db.execute(
        "UPDATE papers SET zotero_item_key = 'SITEKEY', data = json_set(data, '$.zotero_item_key', 'SITEKEY') WHERE id = 'existing2023'"
      );
    }
    return originalWrite(stmts, onProgress);
  };
  try {
    await assert.rejects(applyCandidateDecisionsDb(db), /changed in the database[\s\S]*papers existing2023/);
  } finally {
    db.writeChunked = originalWrite;
  }
  const row = queryAll("SELECT zotero_item_key, data FROM papers WHERE id = 'existing2023'")[0];
  assert.equal(row.zotero_item_key, "SITEKEY");
  assert.equal(JSON.parse(String(row.data)).zotero_item_key, "SITEKEY");
  assert.equal(queryAll("SELECT decision FROM screening_log WHERE id = 'cand-race'")[0].decision, "maybe");
  assert.equal(queryAll("SELECT applied_at FROM screening_decisions WHERE id = 'cand-race'")[0].applied_at, null);

  // A re-run applies the decision to what the database holds now, keeping the site's change.
  const res = await applyCandidateDecisionsDb(db);
  assert.deepEqual(res.included, ["existing2023"]);
  assert.equal(res.marked_applied, 1);
  assert.equal(JSON.parse(String(queryAll("SELECT data FROM papers WHERE id = 'existing2023'")[0].data)).zotero_item_key, "SITEKEY");
  assertForeignKeysOk();
});

test("reading-list rows under an included candidate's id move even when no decision is open, and a failed move is retried", async () => {
  assert.equal(queryAll("SELECT count(*) AS n FROM screening_decisions WHERE applied_at IS NULL")[0].n, 0);
  const incPaperId = String(queryAll("SELECT paper_id FROM screening_log WHERE id = 'cand-inc'")[0].paper_id);
  await db.execute("DELETE FROM reading_list WHERE item_id = ?", [incPaperId]);
  await db.execute(
    "INSERT INTO reading_list (item_id, added_at, position, status, note, projects) VALUES ('cand-inc', '2026-12-11T00:00:00.000Z', 9, 'to_read', NULL, '[]')"
  );

  const originalTx = db.transaction.bind(db);
  db.transaction = async () => {
    throw new Error("network hiccup");
  };
  let failed;
  try {
    failed = await applyCandidateDecisionsDb(db);
  } finally {
    db.transaction = originalTx;
  }
  assert.deepEqual(failed.reading_list_renamed, { error: "network hiccup" });
  assert.equal(queryAll("SELECT count(*) AS n FROM reading_list WHERE item_id = 'cand-inc'")[0].n, 1);

  const retried = await applyCandidateDecisionsDb(db);
  assert.deepEqual(retried.reading_list_renamed, [{ from: "cand-inc", to: incPaperId, merged: false }]);
  assert.equal(queryAll("SELECT count(*) AS n FROM reading_list WHERE item_id = 'cand-inc'")[0].n, 0);
});

test("a work added from a reference list becomes a paper found by backward citation, and keeps the ids its highlights are found by", async () => {
  // As /api/cited-paper writes it: a record with no lens, no hit in its run and no candidate link.
  const id = "scr-doi:10.1145:200099.7";
  const rec = { id, title: "Notes in the Margin", authors: ["Cy Placeholder"], year: 2019, venue: "Journal of Synthetic Studies", doi: "10.1145/200099.7", source: "CITED", run_id: "run-cited-20270101", stage: "title_abstract", decision: "maybe", decided_by: "agent_draft", date: "2027-01-01" };
  const run = { id: rec.run_id, date: rec.date, channel: "citation_snowball", source: "Reference lists", query: "Works added one at a time", records_returned: 1, duplicates_removed: 0, new_records_added: 1 };
  await db.execute("INSERT INTO search_runs (id, date, channel, source, query, data) VALUES (?, ?, ?, ?, ?, ?)", [run.id, run.date, run.channel, run.source, run.query, JSON.stringify(run)]);
  await db.execute(
    "INSERT INTO screening_log (id, run_id, stage, decision, decided_by, date, title, doi, has_abstract, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
    [id, rec.run_id, rec.stage, rec.decision, rec.decided_by, rec.date, rec.title, rec.doi, JSON.stringify(rec)]
  );
  await db.execute("INSERT INTO screening_decisions (id, decision, decided_at) VALUES (?, 'include', '2027-01-01T10:00:00.000Z')", [id]);

  const res = await applyCandidateDecisionsDb(db);
  assert.deepEqual([res.included.length, res.marked_applied, res.skipped.length], [1, 1, 0]);
  const made = JSON.parse(String(queryAll("SELECT data FROM papers WHERE id = ?", res.included[0])[0].data));
  assert.equal(made.title, rec.title);
  assert.equal(made.discovery_events[0].method, "citation_backward");
  const [work] = queryAll("SELECT w.legacy_paper_id, w.legacy_screening_id FROM works w JOIN work_identifiers i ON i.work_id = w.work_id WHERE i.scheme = 'doi' AND i.value = ?", rec.doi);
  assert.deepEqual({ ...work }, { legacy_paper_id: made.id, legacy_screening_id: id });
  assertForeignKeysOk();
});
