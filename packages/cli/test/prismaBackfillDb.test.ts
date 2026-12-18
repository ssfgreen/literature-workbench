import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { hasUsableAbstract } from "@lit-workbench/core/abstractPolicy";
import type { DbClient, Statement } from "../src/db.ts";
import { paper, setupRepo } from "./helpers/repo.ts";

const dir = setupRepo();

const { readSchemaSql } = await import("../src/db.ts");
const { SqliteDbClient } = await import("../src/sqliteDb.ts");
const { backfillPrismaProvenanceDb } = await import("../src/prisma.ts");
const { backfillUnifiedWorks, runSchemaMigrations, verifyUnifiedWorks } = await import("../src/migrations.ts");

function writeLegacyRelatedWork(): void {
  const rwDir = path.join(dir, "_related_work");
  fs.mkdirSync(rwDir, { recursive: true });
  fs.writeFileSync(
    path.join(rwDir, "works.json"),
    JSON.stringify([
      { key: "rw_keep_001", ref: "Smith (2023). Metacognitive scaffolding in LLM classrooms." },
      { key: "rw_drop_002", ref: "Jones (2022). Unrelated hardware accelerator." },
    ]),
    "utf8"
  );
  fs.writeFileSync(
    path.join(rwDir, "screening.json"),
    JSON.stringify({
      rw_keep_001: {
        short: "Smith 2023. Metacognitive scaffolding in LLM classrooms",
        studies: ["metacognition"],
        why: "Directly studies metacognitive scaffolding.",
      },
      rw_drop_002: null,
    }),
    "utf8"
  );
}

function clearLegacyRelatedWork(): void {
  fs.rmSync(path.join(dir, "_related_work"), { recursive: true, force: true });
}

/** Record a push in meta, as `lit db push` does: the backfill refuses a database never loaded. */
async function markLoaded(db: DbClient): Promise<void> {
  await db.execute("INSERT INTO meta (key, value) VALUES ('last_push_at', '2026-01-01T00:00:00.000Z') ON CONFLICT (key) DO NOTHING");
}

async function seedPapersAndEdges(db: DbClient, opts: { withEdges?: boolean } = {}): Promise<void> {
  await markLoaded(db);
  const usableAbstract =
    "We investigate cognitive offloading and metacognitive monitoring in human-AI collaborative writing across two controlled laboratory experiments with university students and experienced educators.";
  const seedPaper = paper("seed2023", {
    title: "Seed PDF Paper",
    sources: ["_markdown"],
    abstract: usableAbstract,
  });
  const snowballPaper = paper("snowball2022", {
    title: "Backward Snowballed Paper",
    sources: ["_related_work"],
    abstract: "Short.",
  });
  const edge = {
    source_id: "seed2023",
    target_id: "snowball2022",
    edge_type: "cites",
    origin: "extracted_from_markdown",
  };
  const insertPaperSql = `INSERT INTO papers (
    id, title, year, venue, doi, arxiv_id, work_type, discipline,
    reading_tier, read_depth, zotero_status, zotero_item_key, zotero_pdf_key,
    markdown_path, citation_count, has_abstract, data, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  const stmts: Statement[] = [];
  for (const p of [seedPaper, snowballPaper] as Array<Record<string, unknown>>) {
    stmts.push({
      sql: insertPaperSql,
      args: [
        String(p.id),
        String(p.title),
        Number(p.year),
        null,
        null,
        null,
        String(p.work_type),
        String(p.discipline),
        String(p.reading_tier),
        String(p.read_depth),
        null,
        null,
        null,
        null,
        null,
        hasUsableAbstract(typeof p.abstract === "string" ? p.abstract : undefined) ? 1 : 0,
        JSON.stringify(p),
        "2026-01-01T00:00:00.000Z",
      ],
    });
  }
  if (opts.withEdges !== false) {
    stmts.push({
      sql: "INSERT INTO edges (source_id, target_id, edge_type, origin, data) VALUES (?, ?, ?, ?, ?)",
      args: [edge.source_id, edge.target_id, edge.edge_type, edge.origin, JSON.stringify(edge)],
    });
  }
  await db.writeChunked(stmts);
}

test("backfillPrismaProvenanceDb backfills search_runs, papers discovery_events, screening_log, and is idempotent", async () => {
  writeLegacyRelatedWork();
  const db = new SqliteDbClient(path.join(dir, ".lit/direct-backfill.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await seedPapersAndEdges(db);

    const first = await backfillPrismaProvenanceDb(db);
    assert.deepEqual(first, {
      runsCreated: 5,
      papersStamped: 2,
      screeningImported: 2,
    });

    // search_runs created directly in SQLite
    const runs = await db.selectAll("search_runs", ["id", "channel", "data"]);
    assert.equal(runs.length, 5);
    const rwRun = runs.find((r) => r.id === "run-20261119-snowball-relatedwork");
    assert.ok(rwRun);
    assert.equal(rwRun.channel, "citation_snowball");
    assert.equal((JSON.parse(String(rwRun.data)) as { new_records_added: number }).new_records_added, 1);

    // papers stamped with discovery_events (including backward citation parent_paper_id from edges)
    const paperRows = await db.selectAll("papers", ["id", "has_abstract", "data", "updated_at"]);
    const byId = new Map(paperRows.map((r) => [String(r.id), r]));
    const seedStored = JSON.parse(String(byId.get("seed2023")!.data)) as {
      discovery_events?: Array<{ run_id: string; method: string }>;
    };
    assert.equal(byId.get("seed2023")!.has_abstract, 1);
    assert.equal(seedStored.discovery_events?.[0]?.run_id, "run-20261106-seed-library");
    assert.equal(seedStored.discovery_events?.[0]?.method, "hand_search");

    const snowballStored = JSON.parse(String(byId.get("snowball2022")!.data)) as {
      discovery_events?: Array<{ run_id: string; method: string; parent_paper_id?: string }>;
    };
    assert.equal(byId.get("snowball2022")!.has_abstract, 0);
    assert.equal(snowballStored.discovery_events?.[0]?.run_id, "run-20261119-snowball-relatedwork");
    assert.equal(snowballStored.discovery_events?.[0]?.method, "citation_backward");
    assert.equal(snowballStored.discovery_events?.[0]?.parent_paper_id, "seed2023");

    // screening_log rows imported directly in SQLite
    const screeningRows = await db.selectAll("screening_log", ["id", "run_id", "decision", "has_abstract", "data"]);
    assert.equal(screeningRows.length, 2);
    const kept = screeningRows.find((s) => s.id === "rw-rw_keep_001");
    const dropped = screeningRows.find((s) => s.id === "rw-rw_drop_002");
    assert.equal(kept?.decision, "include");
    assert.equal(kept?.run_id, "run-20261119-snowball-relatedwork");
    assert.equal(kept?.has_abstract, 0);
    assert.equal(dropped?.decision, "exclude");

    // Idempotency: second run produces 0 changes and writes nothing
    const updatedBefore = new Map(paperRows.map((r) => [String(r.id), String(r.updated_at)]));
    let writeCalls = 0;
    const origWriteChunked = db.writeChunked.bind(db);
    const spyDb: DbClient = {
      url: db.url,
      execute: db.execute.bind(db),
      executeScript: db.executeScript.bind(db),
      transaction: db.transaction.bind(db),
      selectAll: db.selectAll.bind(db),
      writeChunked: async (stmts, onProgress) => {
        writeCalls++;
        return origWriteChunked(stmts, onProgress);
      },
    };

    const second = await backfillPrismaProvenanceDb(spyDb);
    assert.deepEqual(second, {
      runsCreated: 0,
      papersStamped: 0,
      screeningImported: 0,
    });
    assert.equal(writeCalls, 0, "second run must not call writeChunked");

    const paperRowsAfter = await db.selectAll("papers", ["id", "updated_at"]);
    for (const r of paperRowsAfter) {
      assert.equal(String(r.updated_at), updatedBefore.get(String(r.id)));
    }

    // No corpus files were created by the DB-direct backfill
    assert.equal(fs.existsSync(path.join(dir, "data/papers.jsonl")), false);
    assert.equal(fs.existsSync(path.join(dir, "data/search_runs.jsonl")), false);
    assert.equal(fs.existsSync(path.join(dir, "data/screening_log.jsonl")), false);
  } finally {
    clearLegacyRelatedWork();
    db.close();
  }
});

test("backfillPrismaProvenanceDb updates unified works and screening_events when works tables exist", async () => {
  writeLegacyRelatedWork();
  const db = new SqliteDbClient(path.join(dir, ".lit/unified-works.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await runSchemaMigrations(db);
    await seedPapersAndEdges(db);
    // Initial projection before PRISMA backfill
    await backfillUnifiedWorks(db);

    const res = await backfillPrismaProvenanceDb(db);
    assert.deepEqual(res, {
      runsCreated: 5,
      papersStamped: 2,
      screeningImported: 2,
    });

    // Existing paper works now have discovery_events projected into works.data
    const workRows = await db.selectAll("works", ["work_id", "legacy_paper_id", "legacy_screening_id", "data"]);
    const seedWork = workRows.find((w) => w.legacy_paper_id === "seed2023");
    assert.ok(seedWork);
    const seedWorkData = JSON.parse(String(seedWork.data)) as { discovery_events?: Array<{ run_id: string }> };
    assert.equal(seedWorkData.discovery_events?.[0]?.run_id, "run-20261106-seed-library");

    // Newly imported screening_log rows are projected into works and screening_events
    const rwWork = workRows.find((w) => w.legacy_screening_id === "rw-rw_keep_001");
    assert.ok(rwWork);
    const events = await db.selectAll("screening_events", ["id", "work_id", "run_id", "decision"]);
    const rwEvent = events.find((e) => e.id === "scr:rw-rw_keep_001");
    assert.ok(rwEvent);
    assert.equal(rwEvent.work_id, rwWork.work_id);
    assert.equal(rwEvent.run_id, "run-20261119-snowball-relatedwork");
    assert.equal(rwEvent.decision, "include");

    const fkCheck = await db.execute("PRAGMA foreign_key_check");
    assert.equal(fkCheck.rows.length, 0);

    const verify = await verifyUnifiedWorks(db);
    assert.equal(verify.ok, true, JSON.stringify(verify));
  } finally {
    clearLegacyRelatedWork();
    db.close();
  }
});

test("backfillPrismaProvenanceDb succeeds cleanly on an unmigrated database without works tables", async () => {
  writeLegacyRelatedWork();
  const db = new SqliteDbClient(path.join(dir, ".lit/unmigrated.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await seedPapersAndEdges(db);

    const worksCheck = await db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'works'");
    assert.equal(worksCheck.rows.length, 0);

    const res = await backfillPrismaProvenanceDb(db);
    assert.deepEqual(res, {
      runsCreated: 5,
      papersStamped: 2,
      screeningImported: 2,
    });
  } finally {
    clearLegacyRelatedWork();
    db.close();
  }
});

test("backfillPrismaProvenanceDb handles empty edges and empty screening_log without _related_work", async () => {
  clearLegacyRelatedWork();
  const db = new SqliteDbClient(path.join(dir, ".lit/empty-edges-screening.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await seedPapersAndEdges(db, { withEdges: false });

    const res = await backfillPrismaProvenanceDb(db);
    assert.deepEqual(res, {
      runsCreated: 4,
      papersStamped: 2,
      screeningImported: 0,
    });

    const runs = await db.selectAll("search_runs", ["id"]);
    assert.equal(runs.length, 4);
    assert.equal(runs.some((r) => r.id === "run-20261119-snowball-relatedwork"), false);
    const screeningRows = await db.selectAll("screening_log", ["id"]);
    assert.equal(screeningRows.length, 0);
  } finally {
    db.close();
  }
});

test("backfillPrismaProvenanceDb throws a contextualized error for malformed or null JSON in papers.data", async () => {
  clearLegacyRelatedWork();
  const db = new SqliteDbClient(path.join(dir, ".lit/malformed-json.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await markLoaded(db);
    await db.execute(
      `INSERT INTO papers (id, title, has_abstract, data, updated_at) VALUES (?, ?, ?, ?, ?)`,
      ["badjson1", "Broken JSON Paper", 0, "{not-valid-json", "2026-01-01T00:00:00.000Z"]
    );

    await assert.rejects(
      () => backfillPrismaProvenanceDb(db),
      (err: unknown) => err instanceof Error && /papers/.test(err.message) && /badjson1/.test(err.message)
    );

    await db.execute(`UPDATE papers SET data = 'null' WHERE id = ?`, ["badjson1"]);
    await assert.rejects(
      () => backfillPrismaProvenanceDb(db),
      (err: unknown) => err instanceof Error && /papers/.test(err.message) && /badjson1/.test(err.message)
    );
  } finally {
    db.close();
  }
});

test("backfillPrismaProvenanceDb projects landed rows into works even when writeChunked fails partway", async () => {
  clearLegacyRelatedWork();
  const db = new SqliteDbClient(path.join(dir, ".lit/partial-write.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await runSchemaMigrations(db);
    await seedPapersAndEdges(db);
    await backfillUnifiedWorks(db);

    const partialDb: DbClient = {
      url: db.url,
      execute: db.execute.bind(db),
      executeScript: db.executeScript.bind(db),
      transaction: db.transaction.bind(db),
      selectAll: db.selectAll.bind(db),
      writeChunked: async (stmts) => {
        // Land only the first paper update, then fail mid-batch before the rest finish.
        await db.transaction(stmts.slice(0, 1));
        throw new Error("simulated chunk write failure");
      },
    };

    await assert.rejects(() => backfillPrismaProvenanceDb(partialDb), /simulated chunk write failure/);

    const workRows = await db.selectAll("works", ["legacy_paper_id", "data"]);
    const seedWork = workRows.find((w) => w.legacy_paper_id === "seed2023");
    assert.ok(seedWork);
    const seedWorkData = JSON.parse(String(seedWork.data)) as { discovery_events?: Array<{ run_id: string }> };
    assert.equal(seedWorkData.discovery_events?.[0]?.run_id, "run-20261106-seed-library");
  } finally {
    db.close();
  }
});

test("backfillPrismaProvenanceDb refuses a database that was never loaded and writes nothing", async () => {
  clearLegacyRelatedWork();
  const db = new SqliteDbClient(path.join(dir, ".lit/never-loaded.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await assert.rejects(() => backfillPrismaProvenanceDb(db), /never been loaded[\s\S]*lit db push/);
    assert.equal((await db.selectAll("search_runs", ["id"])).length, 0);
  } finally {
    db.close();
  }
});

test("backfillPrismaProvenanceDb never overwrites a paper another writer changed during the run", async () => {
  clearLegacyRelatedWork();
  const db = new SqliteDbClient(path.join(dir, ".lit/race.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await seedPapersAndEdges(db);

    // Another writer (a push, the site's Zotero sync) changes seed2023 after the backfill read it.
    const racingDb: DbClient = {
      url: db.url,
      execute: db.execute.bind(db),
      executeScript: db.executeScript.bind(db),
      transaction: db.transaction.bind(db),
      selectAll: db.selectAll.bind(db),
      writeChunked: async (stmts, onProgress) => {
        await db.execute(
          "UPDATE papers SET zotero_status = 'linked', data = json_set(data, '$.zotero_status', 'linked') WHERE id = 'seed2023'"
        );
        return db.writeChunked(stmts, onProgress);
      },
    };
    await assert.rejects(() => backfillPrismaProvenanceDb(racingDb), /changed in the database[\s\S]*papers seed2023/);

    const seed = JSON.parse(String((await db.execute("SELECT data FROM papers WHERE id = 'seed2023'")).rows[0][0]));
    assert.equal(seed.zotero_status, "linked", "the other writer's change is kept");
    assert.equal(seed.discovery_events, undefined);
    const snowball = JSON.parse(String((await db.execute("SELECT data FROM papers WHERE id = 'snowball2022'")).rows[0][0]));
    assert.ok(snowball.discovery_events?.length, "rows that did not race still landed");

    // A re-run stamps the paper on top of the other writer's change.
    const again = await backfillPrismaProvenanceDb(db);
    assert.equal(again.papersStamped, 1);
    const after = JSON.parse(String((await db.execute("SELECT data FROM papers WHERE id = 'seed2023'")).rows[0][0]));
    assert.equal(after.zotero_status, "linked");
    assert.ok(after.discovery_events?.length);
  } finally {
    db.close();
  }
});
