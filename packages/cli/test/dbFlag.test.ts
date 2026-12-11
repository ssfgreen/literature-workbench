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

test("prisma backfill --db runs against the database: JSON on stdout, the files unchanged", () => {
  const r = lit("prisma", "backfill", "--db");
  assert.equal(r.status, 0, r.stderr);
  JSON.parse(r.stdout); // stdout carries the command's JSON only; the pull and push report on stderr
  assert.match(r.stderr, /Reading the database/);
  assert.equal(fs.readFileSync(papersFile, "utf8"), before);
  const db = new DatabaseSync(path.join(dir, ".lit/lit.sqlite"));
  try {
    // The backfill's PRISMA runs reached the database.
    assert.ok((db.prepare("SELECT count(*) AS n FROM search_runs").get() as { n: number }).n > 0);
  } finally {
    db.close();
  }
  // --db is a switch: it may come before the subcommand without swallowing it.
  const again = lit("prisma", "--db", "backfill");
  assert.equal(again.status, 0, again.stderr);
  JSON.parse(again.stdout);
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
