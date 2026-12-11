// Reading list rows saved against a screening candidate's id move to its catalogue id once the
// candidate is included (renameReadingListItems, run by `lit db mark-applied`). Fake Turso only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const turso = await startFakeTurso();
after(() => turso.close());
turso.db.exec(fs.readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));

const { HttpDbClient } = await import("../src/db.ts");
const { renameReadingListItems } = await import("../src/readingList.ts");
const db = new HttpDbClient(turso.url);
const rows = () =>
  (turso.db.prepare("SELECT item_id, added_at, position, status, note, projects FROM reading_list ORDER BY position").all() as Array<Record<string, unknown>>).map((r) => ({ ...r }));

test("a candidate's row takes its catalogue id; a row already there is merged, not duplicated", async () => {
  turso.db.exec(`
    INSERT INTO reading_list (item_id, added_at, position, status, note, projects) VALUES
      ('scr-zotero-AAAA', 't1', 1, 'to_read', NULL, '["reading"]'),
      ('keep2024', 't2', 2, 'reading', NULL, '[]'),
      ('rw-bbbb', 't3', 3, 'reading', 'mine', '["thesis"]'),
      ('bee2025thing', 't0', 4, 'to_read', 'theirs', '["reading"]');
  `);
  const renames = new Map([
    ["scr-zotero-AAAA", "ay2026helping"],
    ["rw-bbbb", "bee2025thing"],
    ["rw-not-on-list", "zed2020"],
  ]);
  const dry = await renameReadingListItems(db, renames, { dryRun: true });
  assert.equal(dry.length, 2);
  assert.equal(rows()[0].item_id, "scr-zotero-AAAA", "a dry run writes nothing");

  const moved = await renameReadingListItems(db, renames);
  assert.deepEqual(moved, [
    { from: "scr-zotero-AAAA", to: "ay2026helping", merged: false },
    { from: "rw-bbbb", to: "bee2025thing", merged: true },
  ]);
  assert.deepEqual(rows(), [
    { item_id: "ay2026helping", added_at: "t1", position: 1, status: "to_read", note: null, projects: '["reading"]' },
    { item_id: "keep2024", added_at: "t2", position: 2, status: "reading", note: null, projects: "[]" },
    { item_id: "bee2025thing", added_at: "t3", position: 3, status: "reading", note: "theirs\n\nmine", projects: '["reading","thesis"]' },
  ]);
  assert.deepEqual(await renameReadingListItems(db, renames), [], "safe to repeat");
});

test("two candidates that became the same catalogue work end as one row", async () => {
  turso.db.exec("DELETE FROM reading_list");
  turso.db.exec(`
    INSERT INTO reading_list (item_id, added_at, position, status, note, projects) VALUES
      ('rw-one', 'a', 1, 'to_read', NULL, '["thesis"]'),
      ('rw-two', 'b', 2, 'done', NULL, '["reading"]');
  `);
  const moved = await renameReadingListItems(db, new Map([["rw-one", "engelbart1962"], ["rw-two", "engelbart1962"]]));
  assert.equal(moved.length, 2);
  assert.deepEqual(rows(), [{ item_id: "engelbart1962", added_at: "a", position: 1, status: "done", note: null, projects: '["thesis","reading"]' }]);
});
