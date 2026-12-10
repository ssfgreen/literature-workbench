import { after, test } from "node:test";
import assert from "node:assert/strict";
import { setupRepo } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

setupRepo();
const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;
after(() => turso.close());

const { HttpDbClient } = await import("../src/db.ts");
const { runSchemaMigrations } = await import("../src/migrations.ts");
const { WorkRepository, runWorksCommand } = await import("../src/workRepo.ts");

const client = new HttpDbClient(turso.url);
await runSchemaMigrations(client);
const repo = new WorkRepository(client);

test("upsert, getById, getByCitekey, and findByIdentifier normalize identifiers and hydrate relations", async () => {
  const res1 = await repo.upsert(
    {
      citekey: "smith2024cognitive",
      legacy_paper_id: "smith2024cognitive",
      lifecycle_status: "included",
      title: "Cognitive Offloading in Practice",
      year: 2024,
      venue: "CHI",
      work_type: "paper",
      discipline: "HCI",
      reading_tier: "tier1",
      read_depth: "human_read_deep",
      data: {
        id: "smith2024cognitive",
        abstract:
          "We examine cognitive offloading and metacognitive monitoring in realistic human-AI collaborative workflows across two empirical field studies with university practitioners and evaluate calibration over repeated sessions.",
      },
    },
    [
      { scheme: "doi", value: "https://doi.org/10.1145/123456.789" },
      { scheme: "openalex", value: "https://openalex.org/W420001" },
      { scheme: "arxiv", value: "arXiv:2401.12345v2" },
    ]
  );

  assert.equal(res1.created, true);
  assert.equal(res1.identifiersInserted, 3);
  assert.deepEqual(res1.conflicts, []);
  assert.match(res1.work.work_id, /^wrk_[0-9a-f]{16}$/);
  assert.equal(res1.work.has_abstract, true);
  assert.equal(res1.work.citekey, "smith2024cognitive");

  const byId = await repo.getById(res1.work.work_id);
  assert.ok(byId);
  assert.equal(byId.title, "Cognitive Offloading in Practice");
  assert.deepEqual(byId.identifiers, [
    { scheme: "arxiv", value: "2401.12345" },
    { scheme: "doi", value: "10.1145/123456.789" },
    { scheme: "openalex", value: "W420001" },
  ]);

  const byCitekey = await repo.getByCitekey("smith2024cognitive");
  assert.ok(byCitekey);
  assert.equal(byCitekey.work_id, res1.work.work_id);

  const byDoi = await repo.findByIdentifier("DOI", "https://doi.org/10.1145/123456.789");
  assert.ok(byDoi);
  assert.equal(byDoi.work_id, res1.work.work_id);

  const byArxiv = await repo.findByIdentifier("arxiv", "2401.12345");
  assert.ok(byArxiv);
  assert.equal(byArxiv.work_id, res1.work.work_id);

  assert.equal(await repo.getById("wrk_missing"), null);
  assert.equal(await repo.getByCitekey("nonexistent"), null);
  assert.equal(await repo.findByIdentifier("doi", "10.9999/missing"), null);

  // Partial update preserves citekey and created_at
  const resUpdate = await repo.upsert({
    work_id: res1.work.work_id,
    lifecycle_status: "included",
    title: "Cognitive Offloading in Practice (Revised)",
    citation_count: 19,
  });
  assert.equal(resUpdate.created, false);
  assert.equal(resUpdate.work.citekey, "smith2024cognitive");
  assert.equal(resUpdate.work.created_at, res1.work.created_at);
  assert.equal(resUpdate.work.citation_count, 19);
});

test("upsert captures identifier conflicts into work_identifier_conflicts without silently overwriting", async () => {
  const existing = await repo.getByCitekey("smith2024cognitive");
  assert.ok(existing);

  const res2 = await repo.upsert(
    {
      work_id: "wrk_candidate_dup",
      legacy_screening_id: "scr-dup-1",
      lifecycle_status: "candidate",
      title: "Duplicate DOI Preprint",
      year: 2024,
      venue: "arXiv",
      discipline: "AIEd",
    },
    [
      { scheme: "doi", value: "10.1145/123456.789" },
      { scheme: "s2", value: "s2-unique-99" },
    ]
  );

  assert.equal(res2.created, true);
  assert.equal(res2.identifiersInserted, 1);
  assert.equal(res2.conflicts.length, 1);
  assert.equal(res2.conflicts[0].scheme, "doi");
  assert.equal(res2.conflicts[0].value, "10.1145/123456.789");
  assert.equal(res2.conflicts[0].existing_work_id, existing.work_id);
  assert.equal(res2.conflicts[0].incoming_legacy_id, "scr-dup-1");

  // Original owner of the DOI is untouched; second work still keeps its unique s2 identifier
  const doiOwner = await repo.findByIdentifier("doi", "10.1145/123456.789");
  assert.equal(doiOwner?.work_id, existing.work_id);
  const s2Owner = await repo.findByIdentifier("s2", "s2-unique-99");
  assert.equal(s2Owner?.work_id, "wrk_candidate_dup");

  const conflictRows = turso.db
    .prepare("SELECT scheme, value, existing_work_id, incoming_legacy_id FROM work_identifier_conflicts")
    .all() as Array<Record<string, unknown>>;
  assert.equal(conflictRows.length, 1);
  assert.equal(conflictRows[0].existing_work_id, existing.work_id);
  assert.equal(conflictRows[0].incoming_legacy_id, "scr-dup-1");
});

test("list supports status, discipline, search, limit, and offset", async () => {
  await repo.upsert({
    work_id: "wrk_excluded_1",
    citekey: "jones2023benchmark",
    lifecycle_status: "excluded",
    title: "Unrelated Compiler Benchmark",
    year: 2023,
    venue: "PLDI",
    discipline: "NLP",
  });
  await repo.upsert({
    work_id: "wrk_needs_abs_1",
    lifecycle_status: "needs_abstract",
    title: "Teacher Metacognition Survey",
    year: 2025,
    venue: "BJET",
    discipline: "AIEd",
  });

  const all = await repo.list();
  assert.equal(all.length, 4);

  const candidates = await repo.list({ status: "candidate" });
  assert.deepEqual(
    candidates.map((w) => w.work_id),
    ["wrk_candidate_dup"]
  );

  const multiStatus = await repo.list({ status: ["excluded", "needs_abstract"] });
  assert.equal(multiStatus.length, 2);

  const aied = await repo.list({ discipline: "aied" });
  assert.equal(aied.length, 2);

  const searched = await repo.list({ search: "Metacognition" });
  assert.deepEqual(
    searched.map((w) => w.work_id),
    ["wrk_needs_abs_1"]
  );

  const page1 = await repo.list({ limit: 2, offset: 0 });
  const page2 = await repo.list({ limit: 2, offset: 2 });
  assert.equal(page1.length, 2);
  assert.equal(page2.length, 2);
  assert.equal(new Set([...page1, ...page2].map((w) => w.work_id)).size, 4);
});

test("transitionStatus appends screening_events and updates lifecycle_status atomically", async () => {
  const transitioned = await repo.transitionStatus("wrk_candidate_dup", "included", {
    id: "evt_promote_1",
    run_id: "run-42",
    stage: "title_abstract",
    decision: "include",
    decided_by: "human_verified",
    note: "Verified relevant to teacher metacognition",
    occurred_at: "2026-12-08T10:00:00.000Z",
  });

  assert.equal(transitioned.previousStatus, "candidate");
  assert.equal(transitioned.work.lifecycle_status, "included");
  assert.equal(transitioned.event.id, "evt_promote_1");
  assert.equal(transitioned.work.screening_events.length, 1);
  assert.equal(transitioned.work.screening_events[0].decision, "include");
  assert.equal(transitioned.work.screening_events[0].note, "Verified relevant to teacher metacognition");

  // Duplicate event id causes transaction rollback, leaving lifecycle_status unchanged
  await assert.rejects(
    repo.transitionStatus("wrk_candidate_dup", "excluded", {
      id: "evt_promote_1",
      stage: "title_abstract",
      decision: "exclude",
      decided_by: "human_verified",
    })
  );
  const afterRollback = await repo.getById("wrk_candidate_dup");
  assert.equal(afterRollback?.lifecycle_status, "included");
  assert.equal(afterRollback?.screening_events.length, 1);
});

test("renameCitekey updates mutable citekey while preserving work_id and foreign-keyed rows", async () => {
  const work = await repo.getByCitekey("smith2024cognitive");
  assert.ok(work);
  await repo.transitionStatus(work.work_id, "included", {
    id: "evt_keep_fk_1",
    stage: "full_text",
    decision: "include",
    decided_by: "human_verified",
  });

  const renamed = await repo.renameCitekey(work.work_id, "smith2024offloading");
  assert.equal(renamed.previousCitekey, "smith2024cognitive");
  assert.equal(renamed.citekey, "smith2024offloading");
  assert.equal(renamed.work.work_id, work.work_id);
  assert.equal(renamed.work.citekey, "smith2024offloading");

  // Old citekey is gone; new citekey resolves to the exact same work_id and all FK children
  assert.equal(await repo.getByCitekey("smith2024cognitive"), null);
  const reloaded = await repo.getByCitekey("smith2024offloading");
  assert.ok(reloaded);
  assert.equal(reloaded.work_id, work.work_id);
  assert.equal(reloaded.identifiers.length, 3);
  assert.equal(reloaded.screening_events.length, 1);
  assert.equal(reloaded.screening_events[0].id, "evt_keep_fk_1");

  const fkViolations = turso.db.prepare("PRAGMA foreign_key_check").all();
  assert.equal(fkViolations.length, 0);

  // Rejects colliding or invalid citekeys
  await assert.rejects(repo.renameCitekey(work.work_id, "jones2023benchmark"), /already assigned/);
  await assert.rejects(repo.renameCitekey(work.work_id, "bad citekey"), /Invalid citekey/);
  await assert.rejects(repo.renameCitekey("wrk_missing", "newkey"), /Work not found/);
});

test("CLI runWorksCommand supports list --json, get by work_id or citekey, and rename-citekey", async () => {
  const capture = async (fn: () => Promise<void>): Promise<string> => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    try {
      await fn();
    } finally {
      console.log = origLog;
    }
    return lines.join("\n");
  };

  const listJson = JSON.parse(
    await capture(() => runWorksCommand(["list"], { status: "included", discipline: "HCI", json: true }))
  ) as { count: number; works: Array<{ work_id: string; citekey: string | null }> };
  assert.equal(listJson.count, 1);
  const workId = listJson.works[0].work_id;
  assert.equal(listJson.works[0].citekey, "smith2024offloading");

  const byCitekeyJson = JSON.parse(
    await capture(() => runWorksCommand(["get", "smith2024offloading"], {}))
  ) as { work_id: string; identifiers: unknown[] };
  assert.equal(byCitekeyJson.work_id, workId);
  assert.equal(byCitekeyJson.identifiers.length, 3);

  const renameJson = JSON.parse(
    await capture(() => runWorksCommand(["rename-citekey", workId, "smith2024renamed"], {}))
  ) as { work_id: string; previous_citekey: string; citekey: string };
  assert.equal(renameJson.work_id, workId);
  assert.equal(renameJson.previous_citekey, "smith2024offloading");
  assert.equal(renameJson.citekey, "smith2024renamed");

  const byIdJson = JSON.parse(
    await capture(() => runWorksCommand(["get", workId], {}))
  ) as { citekey: string };
  assert.equal(byIdJson.citekey, "smith2024renamed");
});
