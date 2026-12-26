// The reading list's depth: how deeply the owner means to read an entry (full_read, structured_skim,
// abstract). Fake Turso only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const turso = await startFakeTurso();
after(() => turso.close());

const { HttpDbClient } = await import("../src/db.ts");
const { ensureReadingListColumns, fetchReadingList, parseDepth, upsertReadingListItems } = await import("../src/readingList.ts");
const db = new HttpDbClient(turso.url);
const depthOf = (id: string) => (turso.db.prepare("SELECT depth FROM reading_list WHERE item_id = ?").get(id) as { depth: string | null }).depth;

test("a table made before depth existed gains the column, once", async () => {
  turso.db.exec(`CREATE TABLE reading_list (item_id TEXT PRIMARY KEY, added_at TEXT NOT NULL, position REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'to_read', note TEXT)`);
  assert.deepEqual(await ensureReadingListColumns(db), ["projects", "depth", "work_id", "note_updated_at"]);
  assert.deepEqual(await ensureReadingListColumns(db), []);
  turso.db.exec("DROP TABLE reading_list");
  turso.db.exec(fs.readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
  assert.deepEqual(await ensureReadingListColumns(db), [], "schema.sql already has it");
});

test("depth spellings people write map to the stored values", () => {
  assert.equal(parseDepth("full_read"), "full_read");
  assert.equal(parseDepth("Full read"), "full_read");
  assert.equal(parseDepth("structured-skim"), "structured_skim");
  assert.equal(parseDepth("skim"), "structured_skim");
  assert.equal(parseDepth("cite only"), "abstract");
  assert.equal(parseDepth("deep"), undefined);
});

test("a manifest's depth fills an empty one, and overwrites only with updateDepth", async () => {
  turso.db.exec("DELETE FROM reading_list");
  await upsertReadingListItems(db, [{ item_id: "a2020", depth: "full read" }, { item_id: "b2021" }]);
  assert.equal(depthOf("a2020"), "full_read");
  assert.equal(depthOf("b2021"), null);

  const filled = await upsertReadingListItems(db, [{ item_id: "a2020", depth: "abstract" }, { item_id: "b2021", depth: "skim" }]);
  assert.equal(filled.updated, 1);
  assert.equal(depthOf("a2020"), "full_read", "a depth already set is kept");
  assert.equal(depthOf("b2021"), "structured_skim");

  await upsertReadingListItems(db, [{ item_id: "a2020", depth: "abstract" }], { updateDepth: true });
  assert.equal(depthOf("a2020"), "abstract");
  const rows = await fetchReadingList(db);
  assert.deepEqual(rows.map((r) => [r.item_id, r.depth]), [["a2020", "abstract"], ["b2021", "structured_skim"]]);

  await assert.rejects(upsertReadingListItems(db, [{ item_id: "c2022", depth: "deep" }]), /Invalid reading list depth/);
});

test("the database refuses a depth outside the three", () => {
  assert.throws(() => turso.db.exec("UPDATE reading_list SET depth = 'deep' WHERE item_id = 'a2020'"), /CHECK/);
});
