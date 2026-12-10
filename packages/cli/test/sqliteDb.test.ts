// The local SQLite database (src/sqliteDb.ts): the same DbClient interface as Turso, so migrations,
// WorkRepository and the `lit db` commands run offline against a file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setupRepo } from "./helpers/repo.ts";

const dir = setupRepo();
process.env.TURSO_DATABASE_URL = "file:data/lit.sqlite";

const { DbError, openDb } = await import("../src/db.ts");
const { SqliteDbClient, resolveFileUrl } = await import("../src/sqliteDb.ts");
const { runSchemaMigrations } = await import("../src/migrations.ts");
const { WorkRepository } = await import("../src/workRepo.ts");

const dbFile = path.join(dir, "data/lit.sqlite");
const client = openDb();
const repo = new WorkRepository(client);

test("openDb opens a file: URL as a local SQLite database under the corpus repo", async () => {
  assert.ok(client instanceof SqliteDbClient);
  assert.equal(client.url, `file:${dbFile}`);
  assert.equal(resolveFileUrl("file:///tmp/x.sqlite"), "/tmp/x.sqlite");
  assert.throws(() => resolveFileUrl("file:data/lit.db"), DbError, "the rebuilt query index is refused");
  assert.ok(fs.existsSync(dbFile));
});

test("schema migrations apply once and are recorded", async () => {
  const first = await runSchemaMigrations(client);
  assert.ok(first.applied.length >= 2);
  const second = await runSchemaMigrations(client);
  assert.equal(second.applied.length, 0);
  assert.deepEqual(second.alreadyApplied, first.applied);
});

test("WorkRepository upserts, finds, renames, transitions and lists works on the local file", async () => {
  const { work, created, identifiersInserted } = await repo.upsert(
    { citekey: "smith2024cognitive", lifecycle_status: "candidate", title: "Cognitive Offloading in Practice", year: 2024, discipline: "HCI" },
    [
      { scheme: "doi", value: "https://doi.org/10.1145/123456.789" },
      { scheme: "arxiv", value: "arXiv:2401.12345v2" },
    ]
  );
  assert.equal(created, true);
  assert.equal(identifiersInserted, 2);
  assert.equal((await repo.findByIdentifier("doi", "10.1145/123456.789"))?.work_id, work.work_id);

  const dup = await repo.upsert({ work_id: "wrk_dup", lifecycle_status: "candidate", title: "Preprint copy" }, [{ scheme: "doi", value: "10.1145/123456.789" }]);
  assert.equal(dup.conflicts.length, 1);

  const renamed = await repo.renameCitekey(work.work_id, "smith2024offloading");
  assert.equal(renamed.previousCitekey, "smith2024cognitive");
  assert.equal((await repo.getByCitekey("smith2024offloading"))?.work_id, work.work_id);

  const moved = await repo.transitionStatus(work.work_id, "included", { decision: "include", decided_by: "human_verified", stage: "title_abstract" });
  assert.equal(moved.previousStatus, "candidate");
  assert.equal(moved.work.lifecycle_status, "included");
  assert.equal(moved.work.screening_events.length, 1);

  const included = await repo.list({ status: "included" });
  assert.deepEqual(included.map((w) => w.work_id), [work.work_id]);

  // Another process sees the committed rows, with no foreign key violations.
  const raw = new DatabaseSync(dbFile, { readOnly: true });
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM works").get() as { n: number }).n, 2);
  assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
  raw.close();
});

test("a failed transaction rolls back every statement", async () => {
  await client.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)");
  await assert.rejects(
    client.transaction([
      { sql: "INSERT INTO t (id, v) VALUES (?, ?)", args: [1, "a"] },
      { sql: "INSERT INTO t (id, v) VALUES (?, ?)", args: [2, null] },
    ]),
    /rolled back/
  );
  assert.equal((await client.execute("SELECT COUNT(*) FROM t")).rows[0][0], 0);
  const res = await client.transaction([{ sql: "INSERT INTO t (id, v) VALUES (?, ?)", args: [1, "a"] }]);
  assert.equal(res[0].affected, 1);
});

test("results are positional, so duplicate column names survive; selectAll pages through a table", async () => {
  const r = await client.execute("SELECT 1 AS a, 2 AS a, NULL AS b, 1.5 AS c");
  assert.deepEqual(r.columns, ["a", "a", "b", "c"]);
  assert.deepEqual(r.rows, [[1, 2, null, 1.5]]);
  await client.writeChunked(Array.from({ length: 30 }, (_, i) => ({ sql: "INSERT OR REPLACE INTO t (id, v) VALUES (?, ?)", args: [i + 10, `v${i}`] })));
  const all = await client.selectAll("t", ["id", "v"], 7);
  assert.equal(all.length, 31);
  assert.deepEqual(all[1], { id: 10, v: "v0" });
});
