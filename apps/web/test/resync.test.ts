// Pure helpers of the resync endpoint and the browser timeout fallback. No database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { itemsChangedSince } from "../api/_routes/zotero-resync.js";
import { timeoutSignal } from "../src/utils/timeoutSignal.ts";
import { bestZoteroMatch } from "../api/_zotero.js";

test("only items modified since the annotation watermark are compared for override tags", () => {
  const items = [
    { key: "OLD1", version: 90, data: { tags: [] } },
    { key: "EDGE", version: 100, data: { tags: [] } },
    { key: "NEW1", version: 101, data: { tags: [{ tag: "#deep" }] } },
    { key: "NEW2", data: { version: 150, tags: [] } },
  ];
  assert.deepEqual(itemsChangedSince(items, 100).map((i) => i.key), ["NEW1", "NEW2"]);
});

test("timeoutSignal works with and without AbortSignal.timeout", async () => {
  assert.ok(timeoutSignal(1000) instanceof AbortSignal);
  const original = AbortSignal.timeout;
  // @ts-expect-error simulating Safari before 16
  AbortSignal.timeout = undefined;
  try {
    const signal = timeoutSignal(10);
    assert.equal(signal.aborted, false);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(signal.aborted, true);
  } finally {
    AbortSignal.timeout = original;
  }
});

test("a paper's own Zotero record beats a saved web page of it with the same DOI", () => {
  const rec = { title: "Emotions and the Systematization of Connective Labor", authors: ["Allison J. Pugh"], year: 2021, doi: "10.1177/02632764211049475" };
  const web = { key: "WEB1", data: { itemType: "webpage", title: rec.title, url: "https://journals.sagepub.com/doi/epub/10.1177/02632764211049475" } };
  const article = { key: "ART1", data: { itemType: "journalArticle", title: rec.title, DOI: rec.doi, creators: [{ firstName: "Allison J.", lastName: "Pugh" }], date: "2021" } };
  assert.equal(bestZoteroMatch(rec, [web, article])?.item.key, "ART1");
  assert.equal(bestZoteroMatch(rec, [web])?.item.key, "WEB1");
  // A saved arXiv abstract page does not beat the preprint record either.
  const arxivRec = { title: "Sycophancy in Large Language Models: Causes and Mitigations", authors: [], year: 2024, arxiv_id: "2411.15287" };
  const abs = { key: "WEB2", data: { itemType: "webpage", title: arxivRec.title, url: "https://arxiv.org/abs/2411.15287v1" } };
  const pre = { key: "PRE1", data: { itemType: "preprint", title: arxivRec.title, url: "http://arxiv.org/abs/2411.15287" } };
  assert.equal(bestZoteroMatch(arxivRec, [abs, pre])?.item.key, "PRE1");
});
