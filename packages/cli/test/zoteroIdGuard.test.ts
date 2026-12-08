// Zotero sync does not copy a DOI or arXiv id that already belongs to another record.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startZoteroStub, type StubLibrary } from "./helpers/zoteroStub.ts";

const dir = setupRepo();
const lib: StubLibrary = { userId: "4242", libraryVersion: 10, deleted: {}, items: [] };
const item = (key: string, data: Record<string, unknown>) => lib.items.push({ key, version: 10, data: { key, version: 10, tags: [], ...data } } as never);
item("ITEMG0GG", { itemType: "preprint", title: "The preprint", DOI: "10.1126/science.aec8352", url: "https://arxiv.org/abs/2510.01395", creators: [] });
item("ITEMH0HH", { itemType: "journalArticle", title: "A paper with its own ids", DOI: "10.5555/own.1", url: "https://arxiv.org/abs/2401.00001", creators: [] });
const stub = await startZoteroStub(lib);
process.env.ZOTERO_API_BASE = stub.url;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = lib.userId;
after(() => stub.close());

writePapers(dir, [
  paper("elephant2026", { title: "The preprint", zotero_item_key: "ITEMG0GG" }),
  paper("science2026", { title: "The published paper", doi: "10.1126/science.aec8352", arxiv_id: "2510.01395" }),
  paper("own2024", { title: "A paper with its own ids", zotero_item_key: "ITEMH0HH" }),
]);

const { runZoteroSync } = await import("../src/zotero.ts");
const { loadPapers } = await import("../src/store.ts");

test("a Zotero item's DOI or arXiv id held by another record is not copied; unclaimed ones are", async () => {
  await runZoteroSync({ screenMissing: false });
  const byId = new Map(loadPapers().map((p) => [p.id, p]));
  assert.equal(byId.get("elephant2026")!.doi, undefined);
  assert.equal(byId.get("elephant2026")!.arxiv_id, undefined);
  assert.equal(byId.get("science2026")!.doi, "10.1126/science.aec8352");
  assert.equal(byId.get("own2024")!.doi, "10.5555/own.1");
  assert.equal(byId.get("own2024")!.arxiv_id, "2401.00001");
});
