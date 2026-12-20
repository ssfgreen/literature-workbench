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

test("a paper saved as a web page with a DOI in its publisher link goes to Screening; a plain web page does not", () => {
  saveScreeningLog([]);
  const res = queueZoteroItemsForScreening(
    [
      item("WEB00001", "2026-12-18T15:04:46Z", {
        itemType: "webpage",
        title: "Emotions and the Systematization of Connective Labor",
        url: "https://journals.sagepub.com/doi/epub/10.1177/02632764211049475",
      }),
      item("WEB00002", "2026-12-18T15:05:00Z", { itemType: "webpage", title: "A blog post", url: "https://example.org/post" }),
      item("WEB00003", "2026-12-18T15:06:00Z", { itemType: "webpage", title: "An arXiv abstract page", url: "https://arxiv.org/abs/2411.15287v1" }),
      item("DAT00001", "2026-12-18T15:07:00Z", { itemType: "dataset", title: "A trial registration", DOI: "10.1186/ISRCTN13420346" }),
    ],
    () => undefined
  );
  assert.equal(res.skipped, 2);
  const log = loadScreeningLog();
  assert.equal(log.find((s) => s.zotero_item_key === "WEB00001")?.doi, "10.1177/02632764211049475");
  assert.equal(log.find((s) => s.zotero_item_key === "WEB00003")?.arxiv_id, "2411.15287");
  assert.equal(log.find((s) => s.zotero_item_key === "WEB00002"), undefined);
  assert.equal(log.find((s) => s.zotero_item_key === "DAT00001"), undefined);
});

test("a web page's title loses the site name the page added", async () => {
  const { webPageTitle } = await import("../src/zoteroScreening.ts");
  assert.equal(webPageTitle("Undesigning technology | Proceedings of the SIGCHI Conference on Human Factors"), "Undesigning technology");
  assert.equal(webPageTitle("The Last Human Job: Seeing Each Other in an Age of Automation on JSTOR"), "The Last Human Job: Seeing Each Other in an Age of Automation");
  assert.equal(webPageTitle("Short | Site"), "Short | Site");
});

test("a web page whose title carries the site name still finds the search record for its work", () => {
  saveScreeningLog([{ id: "scr-search-1", title: "Undesigning technology: considering the negation of design", authors: [], year: 2012, decision: "maybe", run_id: "r1", stage: "title_abstract", decided_by: "agent_draft", date: "2026-12-01" } as never]);
  const res = queueZoteroItemsForScreening(
    [item("WEB00009", "2026-12-07T10:07:36Z", { itemType: "webpage", title: "Undesigning technology: considering the negation of design | Proceedings of the SIGCHI Conference", url: "https://dl.acm.org/doi/10.1145/2207676.2208540" })],
    () => undefined
  );
  assert.equal(res.linked_existing, 1);
  assert.equal(loadScreeningLog().length, 1);
});
