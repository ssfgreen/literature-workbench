import { test } from "node:test";
import assert from "node:assert/strict";
import { ZOTERO_LIBRARY_RUN_ID, importDateOf, runDatesOf } from "../src/importDate.ts";

test("a record's search run date wins over its own (moving) date", () => {
  const runs = runDatesOf([{ id: "S1-a", date: "2026-10-01" }, { id: ZOTERO_LIBRARY_RUN_ID, date: "2026-12-12" }]);
  assert.equal(importDateOf({ run_id: "S1-a", date: "2026-12-10" }, runs), "2026-10-01");
  // The Zotero library run is redated on every sync: keep the record's own date.
  assert.equal(importDateOf({ run_id: ZOTERO_LIBRARY_RUN_ID, date: "2026-11-03" }, runs), "2026-11-03");
  assert.equal(importDateOf({ run_id: "unknown", date: "2026-11-03" }, runs), "2026-11-03");
  assert.equal(importDateOf({}, runs), undefined);
});
