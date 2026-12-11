// `lit zotero sync --db`: the sync reads and writes the database through a session (dbSession.ts),
// keeps the watermark there, and is safe to run again.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startZoteroStub, type StubLibrary } from "./helpers/zoteroStub.ts";

const dir = setupRepo();
process.env.TURSO_DATABASE_URL = "file:.lit/lit.sqlite";
const lib: StubLibrary = { userId: "4242", libraryVersion: 10, deleted: {}, items: [] };
const item = (key: string, data: Record<string, unknown>) =>
  lib.items.push({ key, version: 10, data: { key, version: 10, tags: [], ...data } } as never);
item("ITEMA0AA", { itemType: "journalArticle", title: "A catalogue paper", DOI: "10.5555/cat.1", creators: [] });
const stub = await startZoteroStub(lib);
process.env.ZOTERO_API_BASE = stub.url;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = lib.userId;
after(() => stub.close());

writePapers(dir, [paper("cat2024", { title: "A catalogue paper", doi: "10.5555/cat.1" })]);

const { runDbMigrate, runDbMigrateWorks, runDbPush } = await import("../src/dbSync.ts");
const { withDatabaseCorpus } = await import("../src/dbSession.ts");
const { runZoteroSync } = await import("../src/zotero.ts");
const { SqliteDbClient } = await import("../src/sqliteDb.ts");

const dbFile = path.join(dir, ".lit/lit.sqlite");
const quiet = async <T>(fn: () => Promise<T>) => {
  const log = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
  }
};
const sql = (statement: string, ...args: string[]) => {
  const db = new DatabaseSync(dbFile);
  try {
    return db.prepare(statement).all(...args) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
};
const snapshotFiles = () =>
  fs
    .readdirSync(path.join(dir, "data"), { recursive: true })
    .map(String)
    .sort()
    .map((f) => {
      const full = path.join(dir, "data", f);
      return fs.statSync(full).isFile() ? `${f}:${fs.readFileSync(full, "utf8")}` : f;
    })
    .join("\n");

await quiet(() => runDbMigrate());
await quiet(() => runDbPush());
await quiet(() => runDbMigrateWorks({ quiet: true }));
const filesBefore = snapshotFiles();

test("a sync against the database links the paper, queues a newly saved item and records the watermark there", async () => {
  await quiet(() => withDatabaseCorpus(() => runZoteroSync({})));
  const cat = JSON.parse(String(sql("SELECT data FROM papers WHERE id = 'cat2024'")[0].data));
  assert.equal(cat.zotero_item_key, "ITEMA0AA");

  // The owner saves a new item; the next sync reads only that change and sends it to Screening.
  lib.libraryVersion = 11;
  lib.items.push({
    key: "ITEMB0BB",
    version: 11,
    data: {
      key: "ITEMB0BB",
      version: 11,
      tags: [],
      itemType: "journalArticle",
      title: "Something the owner saved",
      DOI: "10.5555/new.2",
      dateAdded: "2026-12-11T10:00:00Z",
      abstractNote: "An abstract long enough to count as a usable abstract for screening in this small test of the sync.",
      creators: [{ creatorType: "author", firstName: "Zed", lastName: "Zee" }],
    },
  } as never);
  await quiet(() => withDatabaseCorpus(() => runZoteroSync({})));
  const queued = sql("SELECT id, decision FROM screening_log WHERE id = 'scr-zotero-ITEMB0BB'");
  assert.equal(queued.length, 1);
  const watermark = JSON.parse(String(sql("SELECT value FROM meta WHERE key = 'zotero_sync_state'")[0].value));
  assert.equal(watermark.libraryVersion, 11);
  assert.equal(sql("SELECT count(*) AS n FROM works WHERE legacy_screening_id = 'scr-zotero-ITEMB0BB' AND retired_at IS NULL")[0].n, 1);
  assert.equal(snapshotFiles(), filesBefore, "no corpus file, sync base or watermark file changes");
});

test("running the sync again (a full re-read) changes nothing", async () => {
  const before = JSON.stringify([sql("SELECT id, data FROM papers ORDER BY id"), sql("SELECT id, data FROM screening_log ORDER BY id")]);
  await quiet(() => withDatabaseCorpus(() => runZoteroSync({ full: true })));
  const afterRun = JSON.stringify([sql("SELECT id, data FROM papers ORDER BY id"), sql("SELECT id, data FROM screening_log ORDER BY id")]);
  assert.equal(afterRun.replace(/"(synced_at|date|updated_at|zotero_synced_at)":"[^"]*"/g, ""), before.replace(/"(synced_at|date|updated_at|zotero_synced_at)":"[^"]*"/g, ""));
  assert.equal(snapshotFiles(), filesBefore);
});

test("a push that fails after its rows landed still projects them into works, and a re-run finishes the job", async () => {
  lib.libraryVersion = 12;
  lib.items.push({
    key: "ITEMC0CC",
    version: 12,
    data: {
      key: "ITEMC0CC",
      version: 12,
      tags: [],
      itemType: "journalArticle",
      title: "A third saved item",
      DOI: "10.5555/new.3",
      dateAdded: "2026-12-11T11:00:00Z",
      abstractNote: "Another abstract long enough to count as a usable abstract for screening in this small test of the sync.",
      creators: [{ creatorType: "author", firstName: "Ada", lastName: "Bee" }],
    },
  } as never);
  // The connection drops after the rows' write and before the watermark's.
  const original = SqliteDbClient.prototype.writeChunked;
  let calls = 0;
  SqliteDbClient.prototype.writeChunked = async function (this: InstanceType<typeof SqliteDbClient>, ...args: Parameters<typeof original>) {
    calls++;
    if (calls === 2) throw new Error("injected: the connection dropped");
    return original.apply(this, args);
  };
  try {
    await assert.rejects(quiet(() => withDatabaseCorpus(() => runZoteroSync({}))), /connection dropped/);
  } finally {
    SqliteDbClient.prototype.writeChunked = original;
  }
  assert.equal(sql("SELECT id FROM screening_log WHERE id = 'scr-zotero-ITEMC0CC'").length, 1);
  assert.equal(JSON.parse(String(sql("SELECT value FROM meta WHERE key = 'zotero_sync_state'")[0].value)).libraryVersion, 11);
  assert.equal(sql("SELECT count(*) AS n FROM works WHERE legacy_screening_id = 'scr-zotero-ITEMC0CC' AND retired_at IS NULL")[0].n, 1);

  await quiet(() => withDatabaseCorpus(() => runZoteroSync({})));
  assert.equal(sql("SELECT id FROM screening_log WHERE id = 'scr-zotero-ITEMC0CC'").length, 1);
  assert.equal(JSON.parse(String(sql("SELECT value FROM meta WHERE key = 'zotero_sync_state'")[0].value)).libraryVersion, 12);
  assert.equal(snapshotFiles(), filesBefore);
});
