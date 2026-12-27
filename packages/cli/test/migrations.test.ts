import { after, test } from "node:test";
import assert from "node:assert/strict";
import { setupRepo } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

setupRepo();
const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;
after(() => turso.close());

const { HttpDbClient } = await import("../src/db.ts");
const { backfillUnifiedWorks, deterministicWorkId, runSchemaMigrations, verifyUnifiedWorks } = await import(
  "../src/migrations.ts"
);
const { runDbMigrateWorks } = await import("../src/dbSync.ts");

const client = new HttpDbClient(turso.url);

test("runSchemaMigrations applies numbered migrations in order and is idempotent", async () => {
  const first = await runSchemaMigrations(client);
  assert.deepEqual(first.applied, ["0001_baseline.sql", "0002_unified_works.sql", "0003_screening_log_paper_index.sql", "0004_works_retired_at.sql", "0005_focus_reading.sql", "0006_work_id_references.sql", "0007_idea_cards.sql", "0008_idea_card_feed.sql"]);
  assert.deepEqual(first.alreadyApplied, []);

  const migRows = turso.db
    .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
    .all() as Array<{ version: number; name: string }>;
  assert.equal(migRows.length, 8);
  assert.equal(migRows[0].version, 1);
  assert.equal(migRows[0].name, "0001_baseline.sql");
  assert.equal(migRows[1].version, 2);
  assert.equal(migRows[1].name, "0002_unified_works.sql");
  assert.equal(migRows[2].name, "0003_screening_log_paper_index.sql");
  assert.equal(migRows[3].name, "0004_works_retired_at.sql");
  assert.equal(migRows[4].name, "0005_focus_reading.sql");
  assert.equal(migRows[5].name, "0006_work_id_references.sql");
  assert.equal(migRows[6].name, "0007_idea_cards.sql");
  assert.equal(migRows[7].name, "0008_idea_card_feed.sql");
  // 0008 gives the owner's card state the Feed view's columns.
  const stateCols = (turso.db.prepare("PRAGMA table_info(idea_card_state)").all() as Array<{ name: string }>).map((c) => c.name);
  for (const col of ["liked", "saved", "comment"]) assert.ok(stateCols.includes(col), `expected idea_card_state.${col}`);

  const tables = new Set(
    (
      turso.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)
  );
  for (const t of [
    "papers",
    "screening_log",
    "screening_decisions",
    "schema_migrations",
    "works",
    "work_identifiers",
    "work_identifier_conflicts",
    "screening_events",
    "paper_fulltext",
    "agent_highlight_sets",
    "agent_highlights",
    "idea_card_sets",
    "idea_cards",
    "idea_card_state",
  ]) {
    assert.ok(tables.has(t), `expected table ${t} to exist`);
  }

  // Second run applies nothing
  const second = await runSchemaMigrations(client);
  assert.deepEqual(second.applied, []);
  assert.deepEqual(second.alreadyApplied, ["0001_baseline.sql", "0002_unified_works.sql", "0003_screening_log_paper_index.sql", "0004_works_retired_at.sql", "0005_focus_reading.sql", "0006_work_id_references.sql", "0007_idea_cards.sql", "0008_idea_card_feed.sql"]);
});

test("backfillUnifiedWorks migrates papers + screening_log + screening_decisions idempotently and logs DOI conflicts", async () => {
  const usableAbstract =
    "We investigate cognitive offloading and metacognitive monitoring in human-AI collaborative decision-making across two controlled experiments.";

  const paperA = {
    id: "paperA2024",
    work_type: "paper",
    title: "Cognitive Offloading in Human-AI Decision Making",
    authors: ["Ada Lovelace"],
    year: 2024,
    venue: "CHI",
    doi: "10.1145/111111",
    arxiv_id: "2401.00001",
    openalex_id: "https://openalex.org/W100",
    s2_id: "s2deadbeef100",
    eric_id: "ED100",
    zotero_item_key: "ZOTITEM1",
    zotero_pdf_key: "ZOTPDF1",
    discipline: "HCI",
    version_status: "published_fulltext",
    read_depth: "human_read_deep",
    reading_tier: "tier1",
    lenses: [],
    tags: ["offloading"],
    abstract: usableAbstract,
    citation_count: 42,
    sources: ["test"],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
  };

  // Duplicate DOI with paperA, marked excluded
  const paperB = {
    id: "paperB2025",
    work_type: "paper",
    title: "Duplicate DOI Companion Record",
    authors: ["Grace Hopper"],
    year: 2025,
    venue: "NeurIPS",
    doi: "10.1145/111111",
    zotero_item_key: "ZOTITEM2",
    discipline: "NLP",
    version_status: "abstract_only",
    read_depth: "abstract_only",
    reading_tier: "excluded",
    lenses: [],
    tags: [],
    abstract: usableAbstract,
    citation_count: 5,
    sources: ["test"],
    created_at: "2026-02-01T00:00:00.000Z",
    updated_at: "2026-02-02T00:00:00.000Z",
  };

  for (const p of [paperA, paperB]) {
    turso.db
      .prepare(
        `INSERT INTO papers (id, title, year, venue, doi, arxiv_id, work_type, discipline, reading_tier, read_depth, zotero_item_key, zotero_pdf_key, citation_count, has_abstract, data, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        p.id,
        p.title,
        p.year,
        p.venue,
        p.doi,
        (p as { arxiv_id?: string }).arxiv_id ?? null,
        p.work_type,
        p.discipline,
        p.reading_tier,
        p.read_depth,
        p.zotero_item_key,
        (p as { zotero_pdf_key?: string }).zotero_pdf_key ?? null,
        p.citation_count,
        1,
        JSON.stringify(p),
        p.updated_at
      );
  }

  const screeningRows = [
    {
      id: "scr-linked-1",
      paper_id: "paperA2024",
      run_id: "run-1",
      stage: "title_abstract",
      decision: "include",
      decided_by: "human_verified",
      date: "2026-01-01",
      title: paperA.title,
      doi: paperA.doi,
      abstract: usableAbstract,
      rationale: "Included at title/abstract.",
    },
    {
      id: "scr-cand-2",
      run_id: "run-1",
      stage: "title_abstract",
      decision: "maybe",
      decided_by: "agent_draft",
      date: "2026-03-01",
      title: "Metacognitive Scaffolding in Tutors",
      year: 2025,
      doi: "10.1000/cand2",
      arxiv_id: "2502.00002",
      eric_id: "EJ200",
      abstract: usableAbstract,
      rationale: "Passed keyword pre-screen.",
    },
    {
      id: "scr-na-3",
      run_id: "run-2",
      stage: "title_abstract",
      decision: "needs_abstract",
      decided_by: "agent_draft",
      date: "2026-03-02",
      title: "Paper Without Abstract",
      doi: "10.1000/na3",
    },
    {
      id: "scr-exc-4",
      run_id: "run-2",
      stage: "title_abstract",
      decision: "exclude",
      reason: "off_topic",
      decided_by: "agent_draft",
      date: "2026-03-03",
      title: "Unrelated Benchmark Paper",
      doi: "10.1000/exc4",
      abstract: "Unrelated benchmark abstract without target terms. ".repeat(4),
    },
  ];

  for (const s of screeningRows) {
    turso.db
      .prepare(
        `INSERT INTO screening_log (id, paper_id, run_id, stage, decision, reason, decided_by, date, title, doi, has_abstract, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        s.id,
        (s as { paper_id?: string }).paper_id ?? null,
        s.run_id,
        s.stage,
        s.decision,
        (s as { reason?: string }).reason ?? null,
        s.decided_by,
        s.date,
        s.title,
        s.doi ?? null,
        s.abstract ? 1 : 0,
        JSON.stringify(s)
      );
  }

  turso.db
    .prepare("INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES (?, ?, ?, ?, ?)")
    .run("scr-linked-1", "include", "Confirmed core paper", "2026-01-01T12:00:00.000Z", "2026-01-01T13:00:00.000Z");
  turso.db
    .prepare("INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES (?, ?, ?, ?, NULL)")
    .run("scr-cand-2", "include", "Promote candidate", "2026-03-05T10:00:00.000Z");

  // 1st backfill + verify
  const bf1 = await backfillUnifiedWorks(client);
  assert.equal(bf1.worksUpserted, 5);
  assert.equal(bf1.conflictsRecorded, 1);
  assert.equal(bf1.screeningEventsUpserted, 6);

  const verify1 = await verifyUnifiedWorks(client);
  assert.equal(verify1.ok, true);
  assert.equal(verify1.papersCount, 2);
  assert.equal(verify1.screeningCount, 4);
  assert.equal(verify1.worksCount, 5);
  assert.equal(verify1.conflictsCount, 1);
  assert.equal(verify1.fkViolations, 0);

  // Verify deterministic wrk_<sha256-16> surrogate IDs and both duplicate-DOI works preserved
  const expectedIdA = deterministicWorkId("paper", "paperA2024");
  const expectedIdB = deterministicWorkId("paper", "paperB2025");
  assert.match(expectedIdA, /^wrk_[0-9a-f]{16}$/);
  assert.match(expectedIdB, /^wrk_[0-9a-f]{16}$/);

  const workA = turso.db.prepare("SELECT * FROM works WHERE legacy_paper_id = 'paperA2024'").get() as Record<string, unknown>;
  const workB = turso.db.prepare("SELECT * FROM works WHERE legacy_paper_id = 'paperB2025'").get() as Record<string, unknown>;
  assert.equal(workA.work_id, expectedIdA);
  assert.equal(workA.lifecycle_status, "included");
  assert.equal(workA.legacy_screening_id, "scr-linked-1");
  assert.equal(workB.work_id, expectedIdB);
  assert.equal(workB.lifecycle_status, "excluded");

  // Verify lifecycle statuses of standalone screening works
  const candWork = turso.db.prepare("SELECT lifecycle_status FROM works WHERE legacy_screening_id = 'scr-cand-2'").get() as {
    lifecycle_status: string;
  };
  const naWork = turso.db.prepare("SELECT lifecycle_status FROM works WHERE legacy_screening_id = 'scr-na-3'").get() as {
    lifecycle_status: string;
  };
  const excWork = turso.db.prepare("SELECT lifecycle_status FROM works WHERE legacy_screening_id = 'scr-exc-4'").get() as {
    lifecycle_status: string;
  };
  assert.equal(candWork.lifecycle_status, "candidate");
  assert.equal(naWork.lifecycle_status, "needs_abstract");
  assert.equal(excWork.lifecycle_status, "excluded");

  // Verify all 6 identifier schemes populated
  const schemes = new Set(
    (turso.db.prepare("SELECT DISTINCT scheme FROM work_identifiers").all() as Array<{ scheme: string }>).map(
      (r) => r.scheme
    )
  );
  for (const scheme of ["doi", "arxiv", "openalex", "s2", "eric", "zotero_item"]) {
    assert.ok(schemes.has(scheme), `expected identifier scheme ${scheme}`);
  }

  // Verify duplicate DOI conflict logged without overwriting paperA's claim
  const doiOwner = turso.db
    .prepare("SELECT work_id FROM work_identifiers WHERE scheme = 'doi' AND value = '10.1145/111111'")
    .get() as { work_id: string };
  assert.equal(doiOwner.work_id, expectedIdA);

  const conflict = turso.db
    .prepare("SELECT scheme, value, existing_work_id, incoming_legacy_id FROM work_identifier_conflicts")
    .get() as Record<string, unknown>;
  assert.deepEqual(
    { ...conflict },
    {
      scheme: "doi",
      value: "10.1145/111111",
      existing_work_id: expectedIdA,
      incoming_legacy_id: "paperB2025",
    }
  );

  // 2nd backfill + CLI wrapper lit db migrate-works --verify must be 100% idempotent
  const bf2 = await backfillUnifiedWorks(client);
  assert.equal(bf2.identifiersInserted, 0);
  assert.equal(bf2.conflictsRecorded, 0);

  const cliSummary = await runDbMigrateWorks({ verify: true, quiet: true });
  assert.deepEqual(cliSummary.migrations.applied, []);
  assert.equal(cliSummary.verify?.ok, true);
  assert.equal(cliSummary.verify?.worksCount, 5);
  assert.equal(cliSummary.verify?.conflictsCount, 1);
  assert.equal(cliSummary.verify?.fkViolations, 0);
  assert.equal(cliSummary.verify?.identifiersCount, verify1.identifiersCount);

  // Legacy tables remain completely intact
  const legacyPapersCount = Number((turso.db.prepare("SELECT count(*) AS n FROM papers").get() as { n: number }).n);
  const legacyScreeningCount = Number(
    (turso.db.prepare("SELECT count(*) AS n FROM screening_log").get() as { n: number }).n
  );
  assert.equal(legacyPapersCount, 2);
  assert.equal(legacyScreeningCount, 4);
});

test("a scoped refresh projects only the named rows, and matches what a full backfill writes", async () => {
  turso.db.prepare("UPDATE papers SET title = ? WHERE id = ?").run("Cognitive Offloading, Revised", "paperA2024");
  turso.db
    .prepare("UPDATE screening_log SET decision = 'exclude', data = json_set(data, '$.decision', 'exclude') WHERE id = ?")
    .run("scr-cand-2");
  const snapshot = () =>
    JSON.stringify([
      turso.db.prepare("SELECT * FROM works ORDER BY work_id").all(),
      turso.db.prepare("SELECT * FROM work_identifiers ORDER BY scheme, value").all(),
      turso.db.prepare("SELECT * FROM screening_events ORDER BY id").all(),
    ]);

  const scoped = await backfillUnifiedWorks(client, { paperIds: ["paperA2024"], screeningIds: ["scr-cand-2"] });
  // paperA's work, plus the standalone candidate's work; nothing else is rewritten.
  assert.equal(scoped.worksUpserted, 2);
  assert.equal(scoped.identifiersInserted, 0);
  const workA = turso.db.prepare("SELECT title FROM works WHERE legacy_paper_id = 'paperA2024'").get() as { title: string };
  assert.equal(workA.title, "Cognitive Offloading, Revised");
  const cand = turso.db.prepare("SELECT lifecycle_status FROM works WHERE legacy_screening_id = 'scr-cand-2'").get() as { lifecycle_status: string };
  assert.equal(cand.lifecycle_status, "excluded");

  const afterScoped = snapshot();
  await backfillUnifiedWorks(client);
  assert.equal(snapshot(), afterScoped, "a full backfill changes nothing after the scoped refresh");

  // A screening record linked to a paper brings that paper into scope.
  const linked = await backfillUnifiedWorks(client, { screeningIds: ["scr-linked-1"] });
  assert.equal(linked.worksUpserted, 1);
  assert.equal(snapshot(), afterScoped);
  assert.equal((await backfillUnifiedWorks(client, { paperIds: [], screeningIds: [] })).worksUpserted, 0);
});

test("a scoped refresh after a screening record is unlinked or deleted matches a full backfill", async () => {
  const snapshot = () =>
    JSON.stringify([
      turso.db.prepare("SELECT * FROM works ORDER BY work_id").all(),
      turso.db.prepare("SELECT * FROM work_identifiers ORDER BY scheme, value").all(),
      turso.db.prepare("SELECT * FROM screening_events ORDER BY id").all(),
    ]);
  const workIdA = deterministicWorkId("paper", "paperA2024");

  // Unlinked: the record gets a work of its own, and paperA keeps its work (it is not taken over).
  turso.db
    .prepare("UPDATE screening_log SET paper_id = NULL, data = json_remove(data, '$.paper_id') WHERE id = ?")
    .run("scr-linked-1");
  await backfillUnifiedWorks(client, { screeningIds: ["scr-linked-1"] });
  const workA = turso.db.prepare("SELECT work_id FROM works WHERE legacy_paper_id = 'paperA2024'").get() as { work_id: string };
  assert.equal(workA.work_id, workIdA);
  const own = turso.db.prepare("SELECT work_id FROM works WHERE legacy_screening_id = 'scr-linked-1'").get() as { work_id: string };
  assert.equal(own.work_id, deterministicWorkId("screening", "scr-linked-1"));
  const afterUnlink = snapshot();
  await backfillUnifiedWorks(client);
  assert.equal(snapshot(), afterUnlink, "a full backfill changes nothing after the scoped refresh of an unlink");

  // Relinked, then deleted: the paper whose record it was is projected again.
  turso.db.prepare("UPDATE screening_log SET paper_id = 'paperA2024', data = json_set(data, '$.paper_id', 'paperA2024') WHERE id = ?").run("scr-linked-1");
  await backfillUnifiedWorks(client, { screeningIds: ["scr-linked-1"] });
  const afterRelink = snapshot();
  await backfillUnifiedWorks(client);
  assert.equal(snapshot(), afterRelink, "a full backfill changes nothing after the scoped refresh of a relink");
  // The record's own work from the unlink is retired, not deleted.
  const ownAfterRelink = turso.db
    .prepare("SELECT retired_at FROM works WHERE work_id = ?")
    .get(deterministicWorkId("screening", "scr-linked-1")) as { retired_at: string | null };
  assert.ok(ownAfterRelink.retired_at);
  assert.equal((await verifyUnifiedWorks(client)).staleWorks, 0);

  turso.db.prepare("DELETE FROM screening_decisions WHERE id = ?").run("scr-linked-1");
  turso.db.prepare("DELETE FROM screening_log WHERE id = ?").run("scr-linked-1");
  await backfillUnifiedWorks(client, { screeningIds: ["scr-linked-1"] });
  const afterDelete = snapshot();
  await backfillUnifiedWorks(client);
  assert.equal(snapshot(), afterDelete, "a full backfill changes nothing after the scoped refresh of a delete");
  assert.equal((await verifyUnifiedWorks(client)).ok, true);

  // A deleted paper's work is retired; a scoped refresh of its id is enough.
  turso.db.prepare("DELETE FROM papers WHERE id = ?").run("paperB2025");
  const retired = await backfillUnifiedWorks(client, { paperIds: ["paperB2025"] });
  assert.equal(retired.worksRetired, 1);
  const afterPaperDelete = snapshot();
  await backfillUnifiedWorks(client);
  assert.equal(snapshot(), afterPaperDelete, "a full backfill changes nothing after the scoped refresh of a paper delete");
  assert.equal((await verifyUnifiedWorks(client)).staleWorks, 0);
});

test("a record promoted into a paper and then unlinked, or moved to a new paper, leaves the paper its work", async () => {
  const snapshot = () =>
    JSON.stringify([
      turso.db.prepare("SELECT * FROM works ORDER BY work_id").all(),
      turso.db.prepare("SELECT * FROM work_identifiers ORDER BY scheme, value").all(),
      turso.db.prepare("SELECT * FROM work_identifier_conflicts ORDER BY scheme, value, existing_work_id, incoming_legacy_id").all(),
      turso.db.prepare("SELECT * FROM screening_events ORDER BY id").all(),
    ]);
  const paperWork = (id: string) =>
    (turso.db.prepare("SELECT work_id FROM works WHERE legacy_paper_id = ?").get(id) as { work_id: string } | undefined)?.work_id;
  const insertPaper = (id: string, title: string) =>
    turso.db
      .prepare("INSERT INTO papers (id, title, data, updated_at) VALUES (?, ?, ?, ?)")
      .run(id, title, JSON.stringify({ id, title }), "2026-12-11T00:00:00.000Z");
  const link = (screeningId: string, paperId: string | null) =>
    turso.db
      .prepare(
        "UPDATE screening_log SET paper_id = ?, data = CASE WHEN ? IS NULL THEN json_remove(data, '$.paper_id') ELSE json_set(data, '$.paper_id', ?) END WHERE id = ?"
      )
      .run(paperId, paperId, paperId, screeningId);
  const scopedThenFull = async (scope: { paperIds?: string[]; screeningIds?: string[] }, label: string) => {
    await backfillUnifiedWorks(client, scope);
    const after = snapshot();
    await backfillUnifiedWorks(client);
    assert.equal(snapshot(), after, `a full backfill changes nothing after the scoped refresh (${label})`);
    assert.equal((await verifyUnifiedWorks(client)).ok, true, label);
  };

  // Promote: a new paper takes over the standalone record's work.
  const candWork = deterministicWorkId("screening", "scr-cand-2");
  insertPaper("paperPromoted", "Promoted candidate");
  link("scr-cand-2", "paperPromoted");
  await scopedThenFull({ paperIds: ["paperPromoted"], screeningIds: ["scr-cand-2"] }, "promote");
  assert.equal(paperWork("paperPromoted"), candWork);

  // Unlink: the paper keeps that work, and the record gets a new one.
  link("scr-cand-2", null);
  await scopedThenFull({ screeningIds: ["scr-cand-2"] }, "unlink after promote");
  assert.equal(paperWork("paperPromoted"), candWork);
  const own = turso.db.prepare("SELECT work_id FROM works WHERE legacy_screening_id = 'scr-cand-2' AND legacy_paper_id IS NULL").get() as { work_id: string };
  assert.equal(own.work_id, deterministicWorkId("screening", "scr-cand-2#unlinked"));

  // Move a paper's primary record to a new paper: the old paper keeps its work.
  link("scr-cand-2", "paperPromoted");
  await scopedThenFull({ screeningIds: ["scr-cand-2"] }, "relink");
  insertPaper("paperNew", "New home");
  link("scr-cand-2", "paperNew");
  await scopedThenFull({ paperIds: ["paperNew"], screeningIds: ["scr-cand-2"] }, "move to a new paper");
  assert.equal(paperWork("paperPromoted"), candWork);
  // The new paper takes over the record's own (unowned) work from the unlink, not the old paper's.
  assert.equal(paperWork("paperNew"), deterministicWorkId("screening", "scr-cand-2#unlinked"));

  // Unlinked again: both papers keep their works, and the record gets a third.
  link("scr-cand-2", null);
  await scopedThenFull({ screeningIds: ["scr-cand-2"] }, "unlink from the new paper");
  assert.equal(paperWork("paperPromoted"), candWork);
  assert.equal(paperWork("paperNew"), deterministicWorkId("screening", "scr-cand-2#unlinked"));
  const third = turso.db.prepare("SELECT work_id FROM works WHERE legacy_screening_id = 'scr-cand-2' AND legacy_paper_id IS NULL").get() as { work_id: string };
  assert.equal(third.work_id, deterministicWorkId("screening", "scr-cand-2#unlinked2"));
});

test("a scoped refresh never retires the work of a paper that is not in scope", async () => {
  // A record moved between papers without a works refresh (the refresh failed, or an older CLI
  // pushed it); a later push touches only the new paper. The old paper keeps its live work.
  turso.db.prepare("INSERT INTO papers (id, title, data, updated_at) VALUES (?, ?, ?, ?)").run("paperOld", "Old", JSON.stringify({ id: "paperOld" }), "2026-12-11");
  turso.db.prepare("INSERT INTO papers (id, title, data, updated_at) VALUES (?, ?, ?, ?)").run("paperNext", "Next", JSON.stringify({ id: "paperNext" }), "2026-12-11");
  turso.db
    .prepare("INSERT INTO screening_log (id, paper_id, decision, title, date, has_abstract, data) VALUES (?, ?, ?, ?, ?, 0, ?)")
    .run("scr-moved", "paperOld", "include", "Moved", "2026-12-11", JSON.stringify({ id: "scr-moved", paper_id: "paperOld", decision: "include" }));
  await backfillUnifiedWorks(client);
  turso.db.prepare("UPDATE screening_log SET paper_id = 'paperNext', data = json_set(data, '$.paper_id', 'paperNext') WHERE id = 'scr-moved'").run();
  turso.db.prepare("UPDATE papers SET title = 'Next, revised' WHERE id = 'paperNext'").run();
  await backfillUnifiedWorks(client, { paperIds: ["paperNext"] });
  const old = turso.db.prepare("SELECT retired_at FROM works WHERE legacy_paper_id = 'paperOld'").get() as { retired_at: string | null };
  assert.equal(old.retired_at, null);
  assert.equal((await verifyUnifiedWorks(client)).ok, true);
});

test("verify counts only live works: a retired-only paper is missing, two live works are a duplicate", async () => {
  const before = await verifyUnifiedWorks(client);
  assert.equal(before.ok, true);
  turso.db.prepare("UPDATE works SET retired_at = '2026-12-11' WHERE legacy_paper_id = 'paperOld'").run();
  const retired = await verifyUnifiedWorks(client);
  assert.equal(retired.ok, false);
  turso.db.prepare("UPDATE works SET retired_at = NULL WHERE legacy_paper_id = 'paperOld'").run();
  turso.db
    .prepare("INSERT INTO works (work_id, legacy_paper_id, lifecycle_status, title, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("wrk_duplicate", "paperOld", "included", "Old", "{}", "2026-12-11", "2026-12-11");
  const dup = await verifyUnifiedWorks(client);
  assert.equal(dup.duplicateLiveWorks, 1);
  assert.equal(dup.ok, false);
  turso.db.prepare("DELETE FROM works WHERE work_id = 'wrk_duplicate'").run();
});

test("migration 0005 applies on a database that already has the schema, and its CHECKs refuse other colours and provenances", async () => {
  const { SqliteDbClient } = await import("../src/sqliteDb.ts");
  const { readSchemaSql } = await import("../src/db.ts");
  const os = await import("node:os");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const existing = new SqliteDbClient(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lit-mig-")), "x.sqlite"));
  await existing.executeScript(readSchemaSql());
  const res = await runSchemaMigrations(existing);
  assert.ok(res.applied.includes("0005_focus_reading.sql"));
  await existing.execute(`INSERT INTO agent_highlights (paper_id, seq, start, "end", colour, quote) VALUES ('p', 0, 0, 4, 'blue', 'abcd')`);
  await assert.rejects(() =>
    existing.execute(`INSERT INTO agent_highlights (paper_id, seq, start, "end", colour, quote) VALUES ('p', 1, 0, 4, 'green', 'abcd')`)
  );
  await assert.rejects(() =>
    existing.execute(
      `INSERT INTO agent_highlight_sets (paper_id, provenance, schema_version, text_sha256, proposed, kept, coverage, created_at, pushed_at)
       VALUES ('p', 'human', 1, 'x', 1, 1, 0.1, 't', 't')`
    )
  );
  // On the fresh fake Turso database too.
  await assert.rejects(() =>
    client.execute(`INSERT INTO agent_highlights (paper_id, seq, start, "end", colour, quote) VALUES ('p', 1, 0, 4, 'green', 'abcd')`)
  );
});

test("migration 0007 applies on a database that already has the schema, and its CHECKs refuse other weights, sources, rings and provenances", async () => {
  const { SqliteDbClient } = await import("../src/sqliteDb.ts");
  const { readSchemaSql } = await import("../src/db.ts");
  const os = await import("node:os");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const existing = new SqliteDbClient(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lit-mig-")), "x.sqlite"));
  await existing.executeScript(readSchemaSql());
  const res = await runSchemaMigrations(existing);
  assert.ok(res.applied.includes("0007_idea_cards.sql"));
  const card = (id: string, source: string, weight: string) =>
    `INSERT INTO idea_cards (project_id, card_id, paper_id, seq, source, quote, idea, keywords, weight) VALUES ('p', '${id}', 'w', 1, '${source}', 'q', 'i', '[]', '${weight}')`;
  for (const db of [existing, client]) {
    await db.execute(card("w.1", "abstract", "key"));
    await assert.rejects(() => db.execute(card("w.2", "abstract", "vital")));
    await assert.rejects(() => db.execute(card("w.3", "notes", "key")));
    await assert.rejects(() => db.execute(card("w.1", "abstract", "support")));
    await db.execute("INSERT INTO idea_card_state (project_id, card_id, ring, updated_at) VALUES ('p', 'w.1', 'key', 't')");
    await assert.rejects(() => db.execute("INSERT INTO idea_card_state (project_id, card_id, ring, updated_at) VALUES ('p', 'w.2', 'suggested', 't')"));
    await assert.rejects(() =>
      db.execute(
        "INSERT INTO idea_card_sets (project_id, provenance, schema_version, vocabulary, proposed, kept, created_at, pushed_at) VALUES ('p', 'human', 1, '[]', 1, 1, 't', 't')"
      )
    );
    await db.execute("DELETE FROM idea_cards WHERE project_id = 'p'");
    await db.execute("DELETE FROM idea_card_state WHERE project_id = 'p'");
  }
});

test("migration 0006 adds and backfills work_id on reading_list and screening_decisions with zero FK violations", async () => {
  const { SqliteDbClient } = await import("../src/sqliteDb.ts");
  const { readSchemaSql } = await import("../src/db.ts");
  const os = await import("node:os");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-mig6-"));
  const db = new SqliteDbClient(path.join(dir, "x.sqlite"));
  try {
    await db.executeScript(readSchemaSql());
    await db.execute(
      "INSERT INTO papers (id, title, data, updated_at) VALUES ('p1', 'Paper One', ?, '2026-12-18')",
      [JSON.stringify({ id: "p1", title: "Paper One" })]
    );
    await db.execute(
      "INSERT INTO screening_log (id, decision, title, date, has_abstract, data) VALUES ('scr1', 'candidate', 'Cand One', '2026-12-18', 1, ?)",
      [JSON.stringify({ id: "scr1", title: "Cand One", decision: "candidate" })]
    );
    await db.execute(
      "INSERT INTO reading_list (item_id, added_at, position, status, projects) VALUES ('p1', '2026-12-18', 1, 'to_read', '[]')"
    );
    await db.execute(
      "INSERT INTO screening_decisions (id, decision, decided_at) VALUES ('scr1', 'include', '2026-12-18')"
    );

    const mig = await runSchemaMigrations(db);
    assert.ok(mig.applied.includes("0006_work_id_references.sql"));

    await backfillUnifiedWorks(db);
    const rl = await db.execute("SELECT item_id, work_id FROM reading_list WHERE item_id = 'p1'");
    const sd = await db.execute("SELECT id, work_id FROM screening_decisions WHERE id = 'scr1'");
    assert.ok(typeof rl.rows[0]?.[1] === "string" && String(rl.rows[0][1]).startsWith("wrk_"));
    assert.ok(typeof sd.rows[0]?.[1] === "string" && String(sd.rows[0][1]).startsWith("wrk_"));

    const fk = await db.execute("PRAGMA foreign_key_check");
    assert.equal(fk.rows.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

