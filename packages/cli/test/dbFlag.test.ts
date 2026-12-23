// `--db` on the command line: the listed commands run inside a database session, the others refuse
// the flag instead of quietly working on the files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
writePapers(dir, [paper("alpha2024")]);
const cli = path.join(import.meta.dirname, "../src/index.ts");
const lit = (...args: string[]) =>
  spawnSync(process.execPath, ["--no-warnings", cli, ...args], {
    cwd: dir,
    env: { ...process.env, LIT_REPO_DIR: dir, TURSO_DATABASE_URL: "file:.lit/lit.sqlite" },
    encoding: "utf8",
  });

for (const step of [["db", "migrate"], ["db", "push"]]) {
  const r = lit(...step);
  assert.equal(r.status, 0, r.stderr);
}
const papersFile = path.join(dir, "data/papers.jsonl");
const before = fs.readFileSync(papersFile, "utf8");

test("prisma backfill --db runs directly against the database: JSON on stdout, the files unchanged", () => {
  const r = lit("prisma", "backfill", "--db");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { runsCreated: number; papersStamped: number; screeningImported: number };
  assert.ok(out.runsCreated > 0);
  assert.equal(out.papersStamped, 1);
  assert.equal(r.stderr, ""); // runs directly against SQLite without dbSession pull/push
  assert.equal(fs.readFileSync(papersFile, "utf8"), before);
  const db = new DatabaseSync(path.join(dir, ".lit/lit.sqlite"));
  try {
    // The backfill's PRISMA runs and paper discovery_events reached the database directly.
    assert.ok((db.prepare("SELECT count(*) AS n FROM search_runs").get() as { n: number }).n > 0);
    const row = db.prepare("SELECT data FROM papers WHERE id = 'alpha2024'").get() as { data: string };
    const stored = JSON.parse(row.data) as { discovery_events?: unknown[] };
    assert.ok(Array.isArray(stored.discovery_events) && stored.discovery_events.length > 0);
  } finally {
    db.close();
  }
  // --db is a switch: it may come before the subcommand without swallowing it.
  const again = lit("prisma", "--db", "backfill");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stderr, "");
  assert.deepEqual(JSON.parse(again.stdout), { runsCreated: 0, papersStamped: 0, screeningImported: 0 });
  assert.equal(fs.readFileSync(papersFile, "utf8"), before);
});

test("a command that cannot run against the database refuses --db", () => {
  for (const args of [["prisma", "sweep", "--db"], ["prisma", "run-entries", "S1", "--db"], ["zotero", "ingest", "--db"]]) {
    const r = lit(...args);
    assert.notEqual(r.status, 0, args.join(" "));
    assert.match(r.stderr, /does not run against the database yet/);
    assert.equal(r.stdout, "");
  }
  assert.equal(fs.readFileSync(papersFile, "utf8"), before);
});
