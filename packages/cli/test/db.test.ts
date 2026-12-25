// The migration, `lit db push` / `lit db pull` of the new tables, and sealed artifacts, against an
// in-memory stand-in for Turso (test/helpers/fakeTurso.ts). Never the live database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const dir = setupRepo();
const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;
after(() => turso.close());

// The database as it is before this change: the schema up to the new migration block.
const schema = fs.readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
const marker = schema.indexOf("-- Migration 2026-12");
assert.ok(marker > 0);
turso.db.exec(schema.slice(0, schema.lastIndexOf("\n", marker)));

fs.mkdirSync(path.join(dir, "_markdown"));
fs.writeFileSync(
  path.join(dir, "_markdown/deep.md"),
  "<!-- page 1 -->\n\n# Deep\n\n## Abstract\n\nWe ran a study.\n\n<!-- page 2 -->\n\nTeachers offload lesson plan-\nning to the model when time is short.\n\n<!-- page 3 -->\n\nResults follow."
);
writePapers(dir, [
  paper("deep2024", { zotero_item_key: "ITEMAAAA", zotero_pdf_key: "PDFA", markdown_path: "_markdown/deep.md" }),
  paper("skim2023", { zotero_item_key: "ITEMBBBB", zotero_pdf_key: "PDFB" }),
]);
const ann = (key: string, paperId: string, att: string, page: number, comment: string | null = null) => ({
  key,
  paper_id: paperId,
  attachment_key: att,
  type: "highlight",
  text: `text ${key}`,
  comment,
  color: "#ffd400",
  colour_class: "yellow",
  page_index: page,
  page_label: String(page + 1),
  sort_index: `${String(page).padStart(5, "0")}|000000|00000`,
  date_modified: "2025-01-01T00:00:00Z",
  version: 5,
});
fs.writeFileSync(
  path.join(dir, "data/zotero_annotations.jsonl"),
  [ann("A1", "deep2024", "PDFA", 0, "c1"), ann("A2", "deep2024", "PDFA", 1, "c2"), ann("A3", "deep2024", "PDFA", 2, "c3"), ann("B1", "skim2023", "PDFB", 0), ann("B2", "skim2023", "PDFB", 3)]
    .map((r) => JSON.stringify(r))
    .join("\n") + "\n"
);

const { loadPapers, savePapers, loadScreeningLog, saveScreeningLog, loadSearchRunHits, saveSearchRunHits } = await import("../src/store.ts");
const { recomputeReadingStates, loadReadingStates, saveReadingStates } = await import("../src/zoteroReading.ts");
const { runDbPush, runDbPull, runDbMigrate, runDbStatus, runDbBackup, runDbMarkApplied } = await import("../src/dbSync.ts");
const { applyCandidateDecisions, readCandidateDecisions } = await import("../src/candidates.ts");
const { PATHS } = await import("../src/config.ts");
const { HttpDbClient } = await import("../src/db.ts");
const sealed = await import("../src/sealed.ts");
const { writeZoteroAnnotationState, readZoteroAnnotationState, clearZoteroAnnotationState } = await import("../src/zoteroSyncState.ts");

const papers = loadPapers();
// Two syncs on which deep2024 is deep_read: its artifacts may be unsealed (UNSEAL_CONDITION).
// As a backfill would: every linked paper's children read in full.
const childrenRead = new Map(papers.filter((p) => p.zotero_item_key).map((p) => [p.id, p.zotero_item_key!]));
recomputeReadingStates(papers, { now: "2026-12-01T00:00:00.000Z", isSync: true, childrenRead });
recomputeReadingStates(papers, { now: "2026-12-01T00:00:00.000Z", isSync: true });
savePapers(papers);
const db = new HttpDbClient(turso.url);
const count = (table: string) => Number((turso.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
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

test("a push to a database that has not been migrated refuses rows it could not land, and works without them", async () => {
  writeZoteroAnnotationState({ userId: "1", libraryVersion: 42, syncedAt: "x" });
  await assert.rejects(quiet(() => runDbPush()), /lit db migrate/);
  assert.equal(count("papers"), 0, "nothing was written");
  // Without reading rows in the files (before the backfill) the push goes ahead and leaves the tables out.
  const files = ["zotero_annotations", "paper_reading_state"].map((t) => path.join(dir, `data/${t}.jsonl`));
  const saved = files.map((f) => fs.readFileSync(f, "utf8"));
  files.forEach((f) => fs.rmSync(f));
  await quiet(() => runDbPush());
  assert.equal(count("papers"), 2);
  assert.equal(turso.db.prepare("SELECT value FROM meta WHERE key = 'zotero_annotation_state'").get(), undefined);
  // `db status` gracefully skips site tables (like project_entry_state) that do not exist yet.
  await quiet(() => runDbStatus());
  files.forEach((f, i) => fs.writeFileSync(f, saved[i]));
});

test("the migration is additive and safe to repeat", async () => {
  turso.db.exec("INSERT INTO reading_list (item_id, added_at, position) VALUES ('deep2024', 'now', 1)");
  await quiet(() => runDbMigrate());
  await quiet(() => runDbMigrate());
  for (const t of ["zotero_annotations", "zotero_notes", "paper_reading_state", "sealed_artifacts"]) assert.equal(count(t), 0);
  assert.equal(count("reading_list"), 1, "existing rows are untouched");
  assert.equal(count("papers"), 2);
});

test("after the migration the reading tables and the annotation watermark are pushed", async () => {
  await quiet(() => runDbPush());
  assert.equal(count("zotero_annotations"), 5);
  assert.equal(count("paper_reading_state"), 2);
  const row = turso.db.prepare("SELECT read_depth, comment_count, pages_spanned FROM paper_reading_state WHERE paper_id = 'deep2024'").get() as Record<string, unknown>;
  assert.deepEqual({ ...row }, { read_depth: "deep_read", comment_count: 3, pages_spanned: 3 });
  const meta = turso.db.prepare("SELECT value FROM meta WHERE key = 'zotero_annotation_state'").get() as { value: string };
  assert.equal(JSON.parse(meta.value).libraryVersion, 42);
});

test("pull refuses to empty reading files from a database that never received them", async () => {
  const meta = turso.db.prepare("SELECT value FROM meta WHERE key = 'zotero_annotation_state'").get() as { value: string };
  const rows = turso.db.prepare("SELECT * FROM zotero_annotations").all() as Array<Record<string, unknown>>;
  turso.db.exec("DELETE FROM meta WHERE key = 'zotero_annotation_state'; DELETE FROM zotero_annotations; DELETE FROM paper_reading_state");
  // Any record of an earlier pull would refuse for its own reason; this is about a fresh checkout.
  fs.rmSync(path.join(dir, "data/.api_cache/db_sync"), { recursive: true, force: true });
  await assert.rejects(quiet(() => runDbPull()), /would empty them/);
  assert.ok(fs.readFileSync(path.join(dir, "data/zotero_annotations.jsonl"), "utf8").length > 0);
  // Put the database back as it was, and record a pull.
  turso.db.prepare("INSERT INTO meta (key, value) VALUES ('zotero_annotation_state', ?)").run(meta.value);
  for (const r of rows) {
    const cols = Object.keys(r);
    turso.db.prepare(`INSERT INTO zotero_annotations (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(cols.map((c) => r[c]) as never[]));
  }
  await quiet(() => runDbPush({ onConflict: "local" }));
});

test("pull brings the tables and the annotation watermark back into the files", async () => {
  const before = fs.readFileSync(path.join(dir, "data/zotero_annotations.jsonl"), "utf8");
  fs.rmSync(path.join(dir, "data/zotero_annotations.jsonl"));
  clearZoteroAnnotationState();
  await quiet(() => runDbPull({ force: true }));
  assert.equal(fs.readFileSync(path.join(dir, "data/zotero_annotations.jsonl"), "utf8"), before);
  assert.equal(readZoteroAnnotationState()?.libraryVersion, 42);
});

test("both watermarks are held back when some rows of a push did not land", async () => {
  // The same paper changed in both places: with --on-conflict remote its row does not land.
  turso.db.prepare("UPDATE papers SET data = json_set(data, '$.title', 'Changed in the database') WHERE id = 'skim2023'").run();
  const ps = loadPapers();
  ps.find((p) => p.id === "skim2023")!.title = "Changed in the files";
  savePapers(ps);
  writeZoteroAnnotationState({ userId: "1", libraryVersion: 50, syncedAt: "y" });
  await quiet(() => runDbPush({ onConflict: "remote" }));
  const meta = turso.db.prepare("SELECT value FROM meta WHERE key = 'zotero_annotation_state'").get() as { value: string };
  assert.equal(JSON.parse(meta.value).libraryVersion, 42, "not advanced past rows that are not in the database");
  await quiet(() => runDbPull({ force: true }));
  assert.equal(readZoteroAnnotationState()?.libraryVersion, 42);
});

test("quotes are verified verbatim against the converted full text and its pages", () => {
  const md = fs.readFileSync(path.join(dir, "_markdown/deep.md"), "utf8");
  const body = {
    claims: [
      { claim: "x", quote: "Teachers offload lesson planning to the model", page: 2 },
      { claim: "y", quote: "Teachers offload lesson planning", page: 3 },
      { claim: "z", quote: "This sentence is not in the paper" },
    ],
    definitions: [{ term: "t", quote: "we ran a “study”".replace(/[“”]/g, "") }],
  };
  assert.deepEqual(sealed.verifyQuotes(body, md), { passed: 3, failed: 1 });
  assert.deepEqual(sealed.verifyQuotes(body, null), { passed: 0, failed: 4 });
});

const SECRET = "SEALED-BODY-MUST-NOT-PRINT";
const artefact = path.join(dir, "..", `artefact-${process.pid}.json`);
fs.writeFileSync(artefact, JSON.stringify({ schema_version: "1", note: SECRET, claims: [{ quote: "Results follow.", page: 3 }] }));
after(() => fs.rmSync(artefact, { force: true }));

test("sealed put stores the body in the database only and reports counts", async () => {
  const res = await sealed.sealedPut(db, "skim2023", "extraction", artefact, { model: "test-model" });
  assert.equal(res.sealed, true);
  assert.equal(JSON.stringify(res).includes(SECRET), false);
  const row = turso.db.prepare("SELECT body, unsealed_at, model FROM sealed_artifacts WHERE paper_id = 'skim2023'").get() as Record<string, unknown>;
  assert.match(String(row.body), new RegExp(SECRET));
  assert.equal(row.unsealed_at, null);
  await assert.rejects(sealed.sealedPut(db, "skim2023", "extraction", artefact), /--replace/);
  await assert.rejects(sealed.sealedPut(db, "skim2023", "notes", artefact), /kind must be/);
  await assert.rejects(sealed.sealedPut(db, "nobody", "extraction", artefact), /No paper/);

  const deep = await sealed.sealedPut(db, "deep2024", "examiner_questions", artefact);
  assert.equal(deep.sealed, false, "already deep-read: stored unsealed");
  assert.equal(deep.quotes_passed, 1);

  const status = await sealed.sealedStatus(db);
  assert.deepEqual(status.by_kind.extraction, { sealed: 1, unsealed: 0, exported: 0 });
  assert.deepEqual(status.unsealed_not_exported, ["deep2024 (examiner_questions)"]);
  assert.equal(JSON.stringify(status).includes(SECRET), false);
});

test("a derived deep_read unseals only once it has held on two consecutive syncs", async () => {
  const states = loadReadingStates().map((s) =>
    s.paper_id === "skim2023" ? { ...s, read_depth: "deep_read" as const, derived_from: "zotero_activity" as const, deep_read_syncs: 1 } : s
  );
  saveReadingStates(states);
  await quiet(() => runDbPush());
  assert.equal(await sealed.unsealDeepRead(db), 0, "one sync is not enough");
  saveReadingStates(states.map((s) => (s.paper_id === "skim2023" ? { ...s, read_depth: "skimmed" as const, deep_read_syncs: 0 } : s)));
  await quiet(() => runDbPush());
});

test("reaching deep_read unseals on push; export writes once and never rewrites", async () => {
  assert.deepEqual((await sealed.exportUnsealed(db)).written, ["deep2024.examiner_questions.json"]);
  assert.ok(!fs.existsSync(path.join(dir, "library/extractions/skim2023.extraction.json")), "sealed: not exported");

  const states = loadReadingStates().map((s) => (s.paper_id === "skim2023" ? { ...s, read_depth: "deep_read" as const, override_tag: "#deep", derived_from: "override_tag" as const } : s));
  saveReadingStates(states);
  await quiet(() => runDbPush());
  const row = turso.db.prepare("SELECT unsealed_at FROM sealed_artifacts WHERE paper_id = 'skim2023'").get() as { unsealed_at: string | null };
  assert.ok(row.unsealed_at);

  const out = path.join(dir, "library/extractions/skim2023.extraction.json");
  assert.deepEqual((await sealed.exportUnsealed(db)).written, ["skim2023.extraction.json"]);
  const written = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(written.provenance, "agent_draft");
  assert.equal(written.body.note, SECRET);
  fs.writeFileSync(out, '{"edited": true}\n');
  const again = await sealed.exportUnsealed(db);
  assert.deepEqual(again, { written: [], already: 2 });
  assert.equal(fs.readFileSync(out, "utf8"), '{"edited": true}\n');

  await assert.rejects(sealed.sealedPut(db, "skim2023", "extraction", artefact, { replace: true }), /already unsealed/);

  // Not monotonic: the paper drops back to skimmed in Zotero, but an unsealed artifact stays unsealed.
  saveReadingStates(loadReadingStates().map((s) => (s.paper_id === "skim2023" ? { ...s, read_depth: "skimmed" as const } : s)));
  await quiet(() => runDbPush());
  assert.ok((turso.db.prepare("SELECT unsealed_at FROM sealed_artifacts WHERE paper_id = 'skim2023'").get() as { unsealed_at: string | null }).unsealed_at);
});

test("db status counts thesis_idea_versions and project_entry_state and db backup dumps every table losslessly", async () => {
  turso.db
    .prepare("INSERT INTO thesis_idea_versions (version, text, saved_at, source) VALUES (?, ?, ?, ?)")
    .run(1, "# Thesis idea", "2026-12-01T00:00:00Z", "seed");
  turso.db
    .prepare(
      "INSERT INTO project_entry_state (project_id, entry_id, status, priority, notes, notes_rev, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run("example-project", "deep2024", "reading", "full", "Core framing paper", 1, "2026-12-01T00:00:00Z");
  turso.db
    .prepare("INSERT INTO jobs (id, type, status, payload, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("job-1", "search", "succeeded", '{"query":"offloading"}', "2026-12-01T00:00:00Z");
  turso.db
    .prepare("INSERT INTO documents (key, data, updated_at) VALUES (?, ?, ?)")
    .run("lineages", "[]", "2026-12-01T00:00:00Z");

  const printedTables: Array<Record<string, Record<string, unknown>>> = [];
  const origTable = console.table;
  const origLog = console.log;
  console.table = (t: Record<string, Record<string, unknown>>) => {
    printedTables.push(t);
  };
  console.log = () => {};
  try {
    await runDbStatus();
  } finally {
    console.table = origTable;
    console.log = origLog;
  }
  assert.equal(printedTables[0]?.thesis_idea_versions?.database, 1);
  assert.equal(printedTables[0]?.thesis_idea_versions?.owner, "site");
  assert.equal(printedTables[0]?.project_entry_state?.database, 1);
  assert.equal(printedTables[0]?.project_entry_state?.owner, "site");

  const backupDir = path.join(dir, "backup-out");
  // zotero_annotations has 5 rows, so pageSize: 2 exercises multi-page pagination.
  const manifest = await runDbBackup(backupDir, { pageSize: 2 });
  assert.ok(manifest.backed_up_at);

  const expectedTables = [
    "agent_highlight_sets",
    "agent_highlights",
    "candidate_links",
    "documents",
    "edges",
    "idea_card_sets",
    "idea_card_state",
    "idea_cards",
    "jobs",
    "meta",
    "paper_fulltext",
    "paper_keywords",
    "paper_reading_state",
    "papers",
    "project_entry_state",
    "reading_list",
    "screening_decisions",
    "screening_log",
    "sealed_artifacts",
    "search_run_hits",
    "search_runs",
    "thesis_idea_versions",
    "zotero_annotations",
    "zotero_notes",
  ];
  assert.deepEqual(
    manifest.tables.map((t) => t.name),
    expectedTables
  );

  const schemaDump = fs.readFileSync(path.join(backupDir, "schema_dump.sql"), "utf8");
  for (const t of expectedTables) {
    assert.match(schemaDump, new RegExp(`CREATE TABLE ${t}\\b`));
  }

  const diskManifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8"));
  assert.deepEqual(diskManifest, manifest);

  for (const entry of manifest.tables) {
    const filePath = path.join(backupDir, `${entry.name}.jsonl`);
    assert.ok(fs.existsSync(filePath), `${entry.name}.jsonl exists`);
    const buf = fs.readFileSync(filePath);
    const actualSha = createHash("sha256").update(buf).digest("hex");
    assert.equal(actualSha, entry.sha256, `sha256 matches for ${entry.name}`);
    const lines = buf.toString("utf8").split("\n").filter(Boolean);
    assert.equal(lines.length, entry.rows, `row count matches for ${entry.name}`);
    for (const line of lines) JSON.parse(line);
  }

  const annEntry = manifest.tables.find((t) => t.name === "zotero_annotations")!;
  assert.equal(annEntry.rows, 5);
  const projRows = fs
    .readFileSync(path.join(backupDir, "project_entry_state.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(projRows.length, 1);
  assert.equal(projRows[0].project_id, "example-project");
  assert.equal(projRows[0].notes, "Core framing paper");
  const sealedRows = fs
    .readFileSync(path.join(backupDir, "sealed_artifacts.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(sealedRows.length, 2);
});

test("revised screening decisions (exclude -> include and include -> exclude) survive db pull, apply, push, and mark-applied", async () => {
  // Clean up documents row inserted in backup test so db push stays in sync with local files.
  turso.db.exec("DELETE FROM documents");

  const candId = "scr-run-search-1-1";
  saveScreeningLog([
    {
      id: candId,
      title: "Metacognitive Friction in AI Tools",
      authors: ["Jane Doe"],
      year: 2025,
      venue: "CHI",
      doi: "10.1145/999999",
      abstract: "We study cognitive offloading and metacognitive friction in AI assistants.",
      source: "OPENALEX",
      query: "metacognitive friction",
      hit_count: 1,
      run_id: "run-search-1",
      stage: "title_abstract",
      decision: "maybe",
      rationale: "Passed pre-screen.",
      decided_by: "agent_draft",
      date: "2026-12-01",
      lens_id: "hci-offloading-reliance",
    },
  ]);
  saveSearchRunHits({
    "run-search-1": [
      {
        rank: 1,
        status: "candidate",
        screening_id: candId,
        source: "OPENALEX",
        title: "Metacognitive Friction in AI Tools",
        authors: ["Jane Doe"],
        year: 2025,
        doi: "10.1145/999999",
      },
    ],
  });
  await quiet(() => runDbPush());

  // 1) Initial human decision: exclude
  turso.db
    .prepare("INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES (?, ?, ?, ?, NULL)")
    .run(candId, "exclude", "Initial exclude", "2026-12-02T10:00:00.000Z");
  await quiet(() => runDbPull());
  const firstDecisions = readCandidateDecisions(PATHS.screeningDecisionsJsonl);
  assert.equal(firstDecisions.length, 1);
  assert.equal(firstDecisions[0].decision, "exclude");

  const apply1 = applyCandidateDecisions(firstDecisions);
  assert.equal(apply1.excluded, 1);
  assert.equal(loadScreeningLog().find((s) => s.id === candId)!.decision, "exclude");
  assert.ok(!loadPapers().some((p) => p.doi === "10.1145/999999"));
  await quiet(() => runDbPush());
  await quiet(() => runDbMarkApplied());
  const rowAfter1 = turso.db.prepare("SELECT applied_at FROM screening_decisions WHERE id = ?").get(candId) as { applied_at: string | null };
  assert.ok(rowAfter1.applied_at, "initial exclude marked applied");

  // 2) Owner revises decision in Turso: exclude -> include (decided_at > applied_at)
  await new Promise((r) => setTimeout(r, 5));
  const rev1At = new Date().toISOString();
  turso.db
    .prepare("UPDATE screening_decisions SET decision = ?, note = ?, decided_at = ? WHERE id = ?")
    .run("include", "Revised to include", rev1At, candId);

  await quiet(() => runDbPull());
  const rev1Decisions = readCandidateDecisions(PATHS.screeningDecisionsJsonl);
  assert.equal(rev1Decisions.length, 1, "db pull surfaces exclude -> include revision");
  assert.equal(rev1Decisions[0].decision, "include");

  const apply2 = applyCandidateDecisions(rev1Decisions);
  assert.equal(apply2.included.length, 1);
  assert.equal(apply2.skipped.length, 0);
  const promotedId = apply2.included[0];
  const promoted = loadPapers().find((p) => p.id === promotedId)!;
  assert.ok(promoted, "candidate promoted to papers.jsonl");
  assert.equal(promoted.reading_tier, "tier3");
  const scrAfterInclude = loadScreeningLog().find((s) => s.id === candId)!;
  assert.equal(scrAfterInclude.decision, "include");
  assert.equal(scrAfterInclude.decided_by, "human_verified");
  assert.equal(scrAfterInclude.reason, undefined);
  assert.equal(loadSearchRunHits()["run-search-1"][0].status, "in_corpus");
  assert.equal(loadSearchRunHits()["run-search-1"][0].paper_id, promotedId);

  await quiet(() => runDbPush());
  await new Promise((r) => setTimeout(r, 5));
  await quiet(() => runDbMarkApplied());
  assert.equal(fs.existsSync(PATHS.screeningDecisionsJsonl), false, "decision marked applied and cleared from pending file");

  // 3) Owner revises decision again: include -> exclude (non-destructive)
  await new Promise((r) => setTimeout(r, 5));
  const rev2At = new Date().toISOString();
  turso.db
    .prepare("UPDATE screening_decisions SET decision = ?, note = ?, decided_at = ? WHERE id = ?")
    .run("exclude", "Revised to exclude", rev2At, candId);

  await quiet(() => runDbPull());
  const rev2Decisions = readCandidateDecisions(PATHS.screeningDecisionsJsonl);
  assert.equal(rev2Decisions.length, 1, "db pull surfaces include -> exclude revision");
  assert.equal(rev2Decisions[0].decision, "exclude");

  const paperCountBefore = loadPapers().length;
  const apply3 = applyCandidateDecisions(rev2Decisions);
  assert.equal(apply3.excluded, 1);
  assert.equal(apply3.skipped.length, 0);
  assert.equal(loadPapers().length, paperCountBefore, "paper row is never deleted");
  const excludedPaper = loadPapers().find((p) => p.id === promotedId)!;
  assert.equal(excludedPaper.reading_tier, "excluded");
  const scrAfterExclude = loadScreeningLog().find((s) => s.id === candId)!;
  assert.equal(scrAfterExclude.decision, "exclude");
  assert.equal(scrAfterExclude.decided_by, "human_verified");
  assert.equal(loadSearchRunHits()["run-search-1"][0].status, "rejected");
  assert.equal(loadSearchRunHits()["run-search-1"][0].paper_id, undefined);

  await quiet(() => runDbPush());
  await new Promise((r) => setTimeout(r, 5));
  await quiet(() => runDbMarkApplied());
  assert.equal(fs.existsSync(PATHS.screeningDecisionsJsonl), false, "second revision marked applied");

  // 4) Re-including the previously excluded paper un-excludes it without creating a duplicate row
  await new Promise((r) => setTimeout(r, 5));
  const rev3At = new Date().toISOString();
  turso.db
    .prepare("UPDATE screening_decisions SET decision = ?, note = ?, decided_at = ? WHERE id = ?")
    .run("include", "Back in", rev3At, candId);
  await quiet(() => runDbPull());
  const apply4 = applyCandidateDecisions(readCandidateDecisions(PATHS.screeningDecisionsJsonl));
  assert.deepEqual(apply4.included, [promotedId]);
  assert.equal(loadPapers().length, paperCountBefore, "no duplicate paper row created");
  assert.equal(loadPapers().find((p) => p.id === promotedId)!.reading_tier, "tier3");
});
