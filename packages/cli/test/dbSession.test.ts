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
