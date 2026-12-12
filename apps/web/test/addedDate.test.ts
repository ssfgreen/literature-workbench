import { test } from "node:test";
import assert from "node:assert/strict";
import { addedOf, shortAddedLabel } from "../src/utils/addedDate.ts";

test("Zotero's dateAdded wins over the import date", () => {
  const a = addedOf({ zotero_added_at: "2026-12-07T10:12:00Z", imported_at: "2026-01-02" });
  assert.equal(a?.from, "zotero");
  assert.equal(a?.time, Date.parse("2026-12-07T10:12:00Z"));
});

test("falls back to the import date, and to nothing", () => {
  assert.equal(addedOf({ imported_at: "2026-03-04" })?.from, "imported");
  assert.equal(addedOf({ zotero_added_at: "not a date", imported_at: "2026-03-04" })?.from, "imported");
  assert.equal(addedOf({}), null);
});

test("the label drops the year only in the current year", () => {
  const now = new Date("2026-12-12T12:00:00Z");
  assert.equal(shortAddedLabel(new Date("2026-12-07T12:00:00Z"), now), "7 Dec");
  assert.equal(shortAddedLabel(new Date("2025-03-01T12:00:00Z"), now), "1 Mar 2025");
});
