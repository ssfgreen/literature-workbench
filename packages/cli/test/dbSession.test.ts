// Running a command against the database (src/dbSession.ts): it reads and writes the database
// through a scratch copy of the corpus, and the repository's own files are never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
process.env.TURSO_DATABASE_URL = "file:.lit/lit.sqlite";

const { PATHS } = await import("../src/config.ts");
const { runDbMigrate, runDbMigrateWorks, runDbPush } = await import("../src/dbSync.ts");
const { withDatabaseCorpus } = await import("../src/dbSession.ts");
const { loadPapers, savePapers } = await import("../src/store.ts");
const { applyCandidateDecisions, readCandidateDecisions } = await import("../src/candidates.ts");

const dbFile = path.join(dir, ".lit/lit.sqlite");
const papersFile = path.join(dir, "data/papers.jsonl");
const quiet = async <T>(fn: () => Promise<T>) => {
  const log = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
  }
};
const title = (id: string) => {
  const db = new DatabaseSync(dbFile);
  try {
    return (db.prepare("SELECT title FROM papers WHERE id = ?").get(id) as { title: string } | undefined)?.title;
  } finally {
    db.close();
  }
};

writePapers(dir, [paper("alpha2024"), paper("beta2024")]);
const candidate = (id: string, title: string) => ({
  id,
  run_id: "R1",
  stage: "title_abstract",
  decision: "maybe",
  decided_by: "agent_draft",
  date: "2026-12-01",
  title,
  authors: ["Zed Zee"],
  year: 2023,
  abstract: "An abstract long enough to be a real abstract for the purposes of this test of screening.",
});
fs.writeFileSync(
  path.join(dir, "data/screening_log.jsonl"),
  [candidate("cand1", "A Candidate Without Identifiers"), candidate("cand2", "Another Candidate")].map((r) => JSON.stringify(r)).join("\n") + "\n"
);
// A real watermark in the repository, which a session must neither read nor change.
const realWatermark = JSON.stringify({ userId: "u1", libraryVersion: 12, syncedAt: "2026-12-01" });
fs.mkdirSync(path.join(dir, "data/.api_cache"), { recursive: true });
fs.writeFileSync(path.join(dir, "data/.api_cache/zotero_sync_state.json"), realWatermark);
await quiet(() => runDbMigrate());
await quiet(() => runDbPush());
await quiet(() => runDbMigrateWorks({ quiet: true }));
const filesBefore = fs.readFileSync(papersFile, "utf8");
const pathsBefore = JSON.stringify(PATHS);

test("a session writes what the command changed to the database, and leaves the repository's files alone", async () => {
  const seen = await withDatabaseCorpus(() => {
    assert.notEqual(PATHS.papersJsonl, papersFile, "the command reads a scratch copy");
    const papers = loadPapers();
    papers.find((p) => p.id === "alpha2024")!.title = "Alpha, revised";
    savePapers(papers);
    return papers.length;
  });
  assert.equal(seen, 2);
  assert.equal(title("alpha2024"), "Alpha, revised");
  assert.equal(fs.readFileSync(papersFile, "utf8"), filesBefore);
  assert.equal(JSON.stringify(PATHS), pathsBefore);
  const db = new DatabaseSync(dbFile);
  try {
    const work = db.prepare("SELECT title FROM works WHERE legacy_paper_id = 'alpha2024'").get() as { title: string };
    assert.equal(work.title, "Alpha, revised", "the push keeps works in step");
  } finally {
    db.close();
  }
});

test("a dry run writes nothing", async () => {
  await withDatabaseCorpus(
    () => {
      const papers = loadPapers();
      papers.find((p) => p.id === "beta2024")!.title = "Beta, not written";
      savePapers(papers);
    },
    { dryRun: true }
  );
  assert.equal(title("beta2024"), "Title of beta2024");
});

test("a row changed in the database while the command ran stops the push, and nothing is written", async () => {
  await assert.rejects(
    withDatabaseCorpus(() => {
      const papers = loadPapers();
      papers.find((p) => p.id === "beta2024")!.title = "Beta from the command";
      papers.find((p) => p.id === "alpha2024")!.title = "Alpha from the command";
      savePapers(papers);
      // Someone else (the site, another run) writes beta meanwhile.
      const db = new DatabaseSync(dbFile);
      const data = JSON.stringify({ ...paper("beta2024"), title: "Beta from elsewhere" });
      db.prepare("UPDATE papers SET title = ?, data = ? WHERE id = 'beta2024'").run("Beta from elsewhere", data);
      db.close();
    })
  );
  assert.equal(title("beta2024"), "Beta from elsewhere");
  assert.equal(title("alpha2024"), "Alpha, revised");
  assert.equal(JSON.stringify(PATHS), pathsBefore);
  assert.equal(fs.readFileSync(papersFile, "utf8"), filesBefore);
});

const sql = (statement: string, ...args: Array<string | null>) => {
  const db = new DatabaseSync(dbFile);
  try {
    return db.prepare(statement).all(...args) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
};
const applyFromDatabase = () =>
  withDatabaseCorpus(() => applyCandidateDecisions(readCandidateDecisions(PATHS.screeningDecisionsJsonl)), {
    afterPush: async () => {
      const { runDbMarkApplied } = await import("../src/dbSync.ts");
      await runDbMarkApplied();
    },
  });

test("candidates apply against the database: a decision becomes a paper, and the decision is marked applied", async () => {
  sql("INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('cand1', 'include', NULL, '2026-12-11T10:00:00.000Z', NULL)");
  const result = await applyFromDatabase();
  assert.equal(result.included.length, 1);
  const paperId = result.included[0];
  assert.equal(sql("SELECT paper_id FROM screening_log WHERE id = 'cand1'")[0].paper_id, paperId);
  assert.ok(sql("SELECT applied_at FROM screening_decisions WHERE id = 'cand1'")[0].applied_at);
  assert.equal(sql("SELECT lifecycle_status FROM works WHERE legacy_paper_id = ?", paperId)[0].lifecycle_status, "included");
  assert.equal(fs.readFileSync(papersFile, "utf8"), filesBefore);
  assert.equal(fs.readFileSync(path.join(dir, "data/.api_cache/zotero_sync_state.json"), "utf8"), realWatermark);
});

test("running apply again after a push that stopped partway does not create the paper twice", async () => {
  // The state a push leaves when its papers chunk landed and its screening_log chunk did not: the new
  // paper exists, the record is still undecided and the decision still pending.
  sql("INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES ('cand2', 'include', NULL, '2026-12-11T11:00:00.000Z', NULL)");
  await withDatabaseCorpus(() => applyCandidateDecisions(readCandidateDecisions(PATHS.screeningDecisionsJsonl)));
  const created = sql("SELECT id FROM papers WHERE title = 'Another Candidate'");
  assert.equal(created.length, 1);
  sql("UPDATE screening_log SET decision = 'maybe', paper_id = NULL, data = json_set(json_remove(data, '$.paper_id'), '$.decision', 'maybe') WHERE id = 'cand2'");
  sql("UPDATE screening_decisions SET applied_at = NULL WHERE id = 'cand2'");

  const again = await applyFromDatabase();
  assert.deepEqual(again.included, [created[0].id]);
  assert.equal(sql("SELECT id FROM papers WHERE title = 'Another Candidate'").length, 1);
  assert.equal(sql("SELECT paper_id FROM screening_log WHERE id = 'cand2'")[0].paper_id, created[0].id);
});

test("a push writes a search run's row after its hits and screening records", async () => {
  const { SqliteDbClient } = await import("../src/sqliteDb.ts");
  const { loadScreeningLog, saveScreeningLog, loadSearchRuns, saveSearchRuns, loadSearchRunHits, saveSearchRunHits } = await import("../src/store.ts");
  const original = SqliteDbClient.prototype.writeChunked;
  const written: string[] = [];
  SqliteDbClient.prototype.writeChunked = async function (this: InstanceType<typeof SqliteDbClient>, ...args: Parameters<typeof original>) {
    for (const st of args[0]) written.push(st.sql.trim().split(/\s+/).slice(0, 3).join(" "));
    return original.apply(this, args);
  };
  try {
    await withDatabaseCorpus(() => {
      saveSearchRuns([...loadSearchRuns(), { id: "R-order", date: "2026-12-11", channel: "database_search", source: "OpenAlex", query: "q", records_returned: 1, duplicates_removed: 0, new_records_added: 1 } as never]);
      saveSearchRunHits({ ...loadSearchRunHits(), "R-order": [{ rank: 1, status: "candidate", screening_id: "cand-order", title: "Ordered" } as never] });
      saveScreeningLog([...loadScreeningLog(), { ...candidate("cand-order", "Ordered"), run_id: "R-order" } as never]);
    });
  } finally {
    SqliteDbClient.prototype.writeChunked = original;
  }
  const at = (prefix: string) => written.findIndex((w) => w.startsWith(prefix));
  assert.ok(at("INSERT INTO search_runs") > at("INSERT INTO search_run_hits"), written.join("; "));
  assert.ok(at("INSERT INTO search_runs") > at("INSERT INTO screening_log"), written.join("; "));
});
