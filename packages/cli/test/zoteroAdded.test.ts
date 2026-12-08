import { test } from "node:test";
import assert from "node:assert/strict";
import { setupRepo } from "./helpers/repo.ts";

setupRepo();
const { saveScreeningLog, loadScreeningLog } = await import("../src/store.ts");
const { stampScreeningZoteroAdded, queueZoteroItemsForScreening } = await import("../src/zoteroScreening.ts");

const item = (key: string, dateAdded: string, extra: Record<string, unknown> = {}) =>
  ({ key, version: 1, data: { key, itemType: "journalArticle", title: `Paper ${key}`, dateAdded, abstractNote: "A long enough abstract about teachers and generative AI tools in planning work, with enough words to count as usable here.", ...extra } }) as never;

test("a new Zotero screening record carries the date it was added to Zotero", () => {
  saveScreeningLog([]);
  queueZoteroItemsForScreening([item("NEW00001", "2026-12-07T10:12:00Z")], () => undefined);
  const rec = loadScreeningLog().find((s) => s.zotero_item_key === "NEW00001");
  assert.equal(rec?.zotero_added_at, "2026-12-07T10:12:00Z");
});

test("older records tied to a Zotero item get its date added; others are left alone", () => {
  saveScreeningLog([
    { id: "scr-a", title: "A", run_id: "Z-zotero-library", stage: "title_abstract", decision: "maybe", decided_by: "agent_draft", date: "2026-12-01", zotero_item_key: "OLD00001" },
    { id: "scr-b", title: "B", run_id: "S1", stage: "title_abstract", decision: "maybe", decided_by: "agent_draft", date: "2026-12-01" },
  ] as never);
  assert.equal(stampScreeningZoteroAdded([item("OLD00001", "2025-03-01T09:00:00Z")]), 1);
  assert.equal(stampScreeningZoteroAdded([item("OLD00001", "2025-03-01T09:00:00Z")]), 0);
  const log = loadScreeningLog();
  assert.equal(log.find((s) => s.id === "scr-a")?.zotero_added_at, "2025-03-01T09:00:00Z");
  assert.equal(log.find((s) => s.id === "scr-b")?.zotero_added_at, undefined);
});
