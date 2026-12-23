// Reading-list rows written from the CLI are linked to their live work as they are written, and a row
// moved from a candidate's id to its catalogue id takes the catalogue paper's work. Fake Turso only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const turso = await startFakeTurso();
after(() => turso.close());
turso.db.exec(fs.readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
for (const m of ["0002_unified_works.sql", "0004_works_retired_at.sql"]) {
  turso.db.exec(fs.readFileSync(new URL(`../db/migrations/${m}`, import.meta.url), "utf8"));
}
turso.db.exec(`
  INSERT INTO works (work_id, citekey, legacy_paper_id, lifecycle_status, title, data, created_at, updated_at)
    VALUES ('wrk_p1', 'alpha2024', 'alpha2024', 'included', 'Alpha', '{}', 't', 't');
  INSERT INTO works (work_id, legacy_screening_id, lifecycle_status, title, data, created_at, updated_at)
    VALUES ('wrk_cand1', 'cand-1', 'candidate', 'Candidate', '{}', 't', 't');
`);

const { HttpDbClient } = await import("../src/db.ts");
const { renameReadingListItems, upsertReadingListItems } = await import("../src/readingList.ts");
const db = new HttpDbClient(turso.url);
const workOf = (id: string) =>
  (turso.db.prepare("SELECT work_id FROM reading_list WHERE item_id = ?").get(id) as { work_id: string | null } | undefined)?.work_id;

test("an item added from the CLI gets its work_id, and an unlinked row is linked when touched", async () => {
  turso.db.exec("DELETE FROM reading_list");
  turso.db.exec("INSERT INTO reading_list (item_id, added_at, position, status, projects) VALUES ('cand-1', 't0', 1, 'to_read', '[]')");
  await upsertReadingListItems(db, [{ item_id: "alpha2024" }, { item_id: "cand-1" }, { item_id: "unknown2020" }]);
  assert.equal(workOf("alpha2024"), "wrk_p1");
  assert.equal(workOf("cand-1"), "wrk_cand1");
  assert.equal(workOf("unknown2020"), null);
});

test("a candidate's row moved to its catalogue id takes the catalogue paper's work", async () => {
  turso.db.exec("DELETE FROM reading_list");
  turso.db.exec("INSERT INTO reading_list (item_id, work_id, added_at, position, status, projects) VALUES ('cand-1', 'wrk_cand1', 't0', 1, 'to_read', '[]')");
  await renameReadingListItems(db, new Map([["cand-1", "alpha2024"]]));
  assert.equal(workOf("alpha2024"), "wrk_p1");
  assert.equal(workOf("cand-1"), undefined);
});

test("when merging into a row already there, the candidate's work never wins", async () => {
  turso.db.exec("DELETE FROM reading_list");
  turso.db.exec(`INSERT INTO reading_list (item_id, work_id, added_at, position, status, projects) VALUES
    ('cand-1', 'wrk_cand1', 't0', 1, 'to_read', '[]'),
    ('alpha2024', NULL, 't1', 2, 'to_read', '[]')`);
  await renameReadingListItems(db, new Map([["cand-1", "alpha2024"]]));
  assert.equal(workOf("alpha2024"), "wrk_p1");
});
