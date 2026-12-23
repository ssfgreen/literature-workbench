// `lit graph sync --db` adds citation edges to the database from the Markdown reference lists in the
// corpus checkout (and OpenAlex, skipped here with offline), with no scratch pull/push, and never
// overwrites a paper another writer changed meanwhile.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DbClient } from "../src/db.ts";
import { paper, setupRepo } from "./helpers/repo.ts";

const dir = setupRepo();
const { readSchemaSql } = await import("../src/db.ts");
const { SqliteDbClient } = await import("../src/sqliteDb.ts");
const { syncGraphDb } = await import("../src/graphSync.ts");

const db = new SqliteDbClient(path.join(dir, ".lit/graph.sqlite"));
after(() => db.close());
await db.executeScript(readSchemaSql());

fs.mkdirSync(path.join(dir, "research/markdown"), { recursive: true });
fs.writeFileSync(
  path.join(dir, "research/markdown/citer2024.md"),
  "# Citer\n\nBody.\n\n## References\n\n- Cited, A. (2020). The cited work. Journal. https://doi.org/10.1145/300000\n"
);
const citer = paper("citer2024", { markdown_path: "research/markdown/citer2024.md" });
const cited = paper("cited2020", { doi: "10.1145/300000", title: "The cited work", year: 2020 });
for (const p of [citer, cited]) {
  await db.execute("INSERT INTO papers (id, title, has_abstract, data, updated_at) VALUES (?, ?, 0, ?, ?)", [
    String(p.id),
    String(p.title),
    JSON.stringify(p),
    "2026-01-01T00:00:00.000Z",
  ]);
}
const edgeCount = async () => Number((await db.execute("SELECT count(*) FROM edges")).rows[0][0]);
const dataOf = async (id: string) => JSON.parse(String((await db.execute("SELECT data FROM papers WHERE id = ?", [id])).rows[0][0]));

test("graph sync --db inserts the Markdown citation edge and updates the cited paper's in-degree", async () => {
  const res = await syncGraphDb(db, { offline: true });
  assert.equal(res.markdown.edges_added, 1);
  assert.equal(res.edges_before, 0);
  assert.equal(res.edges_after, 1);
  assert.equal(await edgeCount(), 1);
  const edge = (await db.execute("SELECT source_id, target_id, edge_type, origin FROM edges")).rows[0];
  assert.deepEqual([...edge], ["citer2024", "cited2020", "cites", "pdf_extracted"]);
  assert.equal((await dataOf("cited2020")).local_in_degree, 1);
  assert.equal(fs.existsSync(path.join(dir, "data/edges.jsonl")), false, "no corpus data file is written");

  const again = await syncGraphDb(db, { offline: true });
  assert.equal(again.markdown.edges_added, 0);
  assert.equal(again.papers_updated, 0);
  assert.equal(await edgeCount(), 1);
});

test("a paper changed by another writer during the sync is kept, and the edges still land", async () => {
  await db.execute("DELETE FROM edges");
  await db.execute("UPDATE papers SET data = json_remove(data, '$.local_in_degree') WHERE id = 'cited2020'");
  const racing: DbClient = {
    url: db.url,
    execute: db.execute.bind(db),
    executeScript: db.executeScript.bind(db),
    transaction: db.transaction.bind(db),
    selectAll: db.selectAll.bind(db),
    writeChunked: async (stmts, onProgress) => {
      await db.execute("UPDATE papers SET data = json_set(data, '$.zotero_status', 'linked') WHERE id = 'cited2020'");
      return db.writeChunked(stmts, onProgress);
    },
  };
  await assert.rejects(() => syncGraphDb(racing, { offline: true }), /papers cited2020/);
  assert.equal(await edgeCount(), 1);
  assert.equal((await dataOf("cited2020")).zotero_status, "linked");

  await syncGraphDb(db, { offline: true });
  const after = await dataOf("cited2020");
  assert.equal(after.zotero_status, "linked");
  assert.equal(after.local_in_degree, 1);
});
