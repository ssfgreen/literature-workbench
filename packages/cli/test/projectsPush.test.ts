// Tests for `lit projects push` (`runProjectsPush`) and `dbSync` ignoring `project_seed:*` keys.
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

writePapers(dir, [paper("alpha2024")]);

const { PROJECT_SEED_PREFIX, runDbMigrate, runDbPull, runDbPush, runDbStatus, runProjectsPush } = await import("../src/dbSync.ts");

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

test("runProjectsPush exits cleanly with count 0 when projects/ is absent or has only index.json", async () => {
  await quiet(() => runDbMigrate());

  const missingDirRes = await runProjectsPush({ quiet: true });
  assert.deepEqual(missingDirRes, { ok: true, count: 0, ids: [], dry_run: false });

  fs.mkdirSync(path.join(dir, "projects"), { recursive: true });
  fs.writeFileSync(path.join(dir, "projects/index.json"), JSON.stringify({ projects: [] }), "utf8");

  const indexOnlyRes = await runProjectsPush({ quiet: true });
  assert.deepEqual(indexOnlyRes, { ok: true, count: 0, ids: [], dry_run: false });
});

test("runProjectsPush validates seed JSON files and rejects invalid id/title/duplicates", async () => {
  const projectsDir = path.join(dir, "projects");
  fs.mkdirSync(projectsDir, { recursive: true });

  fs.writeFileSync(path.join(projectsDir, "bad-id.json"), JSON.stringify({ id: "Bad ID!", title: "Valid" }), "utf8");
  await assert.rejects(runProjectsPush({ dryRun: true, quiet: true }), /id must be a string/);
  fs.rmSync(path.join(projectsDir, "bad-id.json"));

  fs.writeFileSync(path.join(projectsDir, "bad-title.json"), JSON.stringify({ id: "valid-id", title: "  " }), "utf8");
  await assert.rejects(runProjectsPush({ dryRun: true, quiet: true }), /title must be a non-empty string/);
  fs.rmSync(path.join(projectsDir, "bad-title.json"));

  fs.writeFileSync(path.join(projectsDir, "a.json"), JSON.stringify({ id: "dup-id", title: "First" }), "utf8");
  fs.writeFileSync(path.join(projectsDir, "b.json"), JSON.stringify({ id: "dup-id", title: "Second" }), "utf8");
  await assert.rejects(runProjectsPush({ dryRun: true, quiet: true }), /Duplicate project seed id/);
  fs.rmSync(path.join(projectsDir, "a.json"));
  fs.rmSync(path.join(projectsDir, "b.json"));
});

test("runProjectsPush upserts project_seed:<id> rows and db push/pull/status leave them untouched", async () => {
  const projectsDir = path.join(dir, "projects");
  fs.mkdirSync(projectsDir, { recursive: true });

  const seedAlpha = {
    schema: 1,
    id: "example-alpha",
    title: "Example Alpha Project",
    reading_list_tag: "alpha-tag",
    entries: [{ id: "alpha2024", title: "Alpha Work" }],
  };
  const seedBeta = {
    schema: 1,
    id: "example-beta",
    title: "Example Beta Project",
    reading_list_tag: "beta-tag",
    entries: [],
  };

  fs.writeFileSync(path.join(projectsDir, "index.json"), JSON.stringify({ projects: [{ id: "ignored" }] }), "utf8");
  fs.writeFileSync(path.join(projectsDir, "example-alpha.json"), JSON.stringify(seedAlpha, null, 2), "utf8");
  fs.writeFileSync(path.join(projectsDir, "example-beta.json"), JSON.stringify(seedBeta, null, 2), "utf8");

  // Dry run validates and prints summary without writing to Turso.
  const dryRes = await runProjectsPush({ dryRun: true, quiet: true });
  assert.deepEqual(dryRes, {
    ok: true,
    count: 2,
    ids: ["example-alpha", "example-beta"],
    dry_run: true,
  });
  assert.equal(turso.db.prepare("SELECT key FROM documents WHERE key LIKE 'project_seed:%'").all().length, 0);

  // Real push upserts both seeds.
  const pushRes = await runProjectsPush({ quiet: true });
  assert.deepEqual(pushRes, {
    ok: true,
    count: 2,
    ids: ["example-alpha", "example-beta"],
    dry_run: false,
  });

  const rows = turso.db
    .prepare("SELECT key, data, updated_at FROM documents WHERE key LIKE 'project_seed:%' ORDER BY key")
    .all() as Array<{ key: string; data: string; updated_at: string }>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].key, `${PROJECT_SEED_PREFIX}example-alpha`);
  assert.deepEqual(JSON.parse(rows[0].data), seedAlpha);
  assert.ok(rows[0].updated_at);
  assert.equal(rows[1].key, `${PROJECT_SEED_PREFIX}example-beta`);
  assert.deepEqual(JSON.parse(rows[1].data), seedBeta);

  // Re-running updates existing row cleanly via ON CONFLICT(key) DO UPDATE.
  const updatedAlpha = { ...seedAlpha, title: "Example Alpha Project v2" };
  fs.writeFileSync(path.join(projectsDir, "example-alpha.json"), JSON.stringify(updatedAlpha), "utf8");
  await runProjectsPush({ quiet: true });
  const updatedRow = turso.db
    .prepare("SELECT data FROM documents WHERE key = 'project_seed:example-alpha'")
    .get() as { data: string };
  assert.equal(JSON.parse(updatedRow.data).title, "Example Alpha Project v2");

  // Subsequent `lit db push`, `lit db status --check`, and `lit db pull` ignore `project_seed:*` keys.
  await quiet(() => runDbPush());
  process.exitCode = 0;
  await quiet(() => runDbStatus({ check: true }));
  assert.equal(process.exitCode, 0);
  await quiet(() => runDbPull({ force: true }));

  const remaining = turso.db
    .prepare("SELECT key, data FROM documents WHERE key LIKE 'project_seed:%' ORDER BY key")
    .all() as Array<{ key: string; data: string }>;
  assert.equal(remaining.length, 2);
  assert.equal(JSON.parse(remaining[0].data).title, "Example Alpha Project v2");
});
