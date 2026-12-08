// End to end: `lit zotero sync` against a stub of the Zotero Web API (fixture JSON shaped like v3
// responses). No live Zotero calls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startZoteroStub, type StubLibrary } from "./helpers/zoteroStub.ts";

const dir = setupRepo();
const lib = fixture("library.json") as StubLibrary;
const stub = await startZoteroStub(lib);
process.env.ZOTERO_API_BASE = stub.url;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = lib.userId;
after(() => stub.close());

fs.mkdirSync(path.join(dir, "_markdown"));
fs.writeFileSync(
  path.join(dir, "_markdown/cover.md"),
  "<!-- page 1 -->\n\nThis article was downloaded from the repository.\n\n<!-- page 2 -->\n\n# Abstract only paper\n\n## Abstract\n\nWe study offloading.\n\n<!-- page 3 -->\n\nIntroduction"
);
writePapers(dir, [
  paper("deep2024", { title: "Deep paper on offloading", zotero_item_key: "ITEMAAAA", zotero_pdf_key: "PDFA0001", zotero_status: "in_zotero_pdf" }),
  paper("skim2023", { title: "Skimmed paper", zotero_item_key: "ITEMBBBB", zotero_pdf_key: "PDFB0001", zotero_status: "in_zotero_pdf" }),
  paper("abs2022", {
    title: "Abstract only paper with a cover page",
    zotero_item_key: "ITEMCCCC",
    zotero_pdf_key: "PDFC0001",
    zotero_status: "in_zotero_pdf",
    markdown_path: "_markdown/cover.md",
    read_depth: "human_skimmed",
  }),
  paper("epub2021", { title: "An EPUB book", work_type: "book", zotero_item_key: "ITEMDDDD", zotero_status: "in_zotero_no_pdf" }),
  paper("tagged2020", { title: "Tagged deep without annotations", zotero_item_key: "ITEMEEEE", zotero_status: "in_zotero_no_pdf" }),
  paper("manual2019", { title: "Manually marked paper", zotero_item_key: "ITEMFFFF", zotero_status: "in_zotero_no_pdf", read_depth: "human_skimmed", has_human_highlights: true }),
  paper("outside2018", { title: "A paper that is not in Zotero at all", read_depth: "human_read_deep" }),
]);

const { runZoteroSync } = await import("../src/zotero.ts");
const { loadAnnotations, loadNotes, loadReadingStates, READING_LIMITS } = await import("../src/zoteroReading.ts");
const { readZoteroAnnotationState } = await import("../src/zoteroSyncState.ts");
const { loadPapers } = await import("../src/store.ts");

const depthOf = (id: string) => loadReadingStates().find((s) => s.paper_id === id)?.read_depth;
const paperDepth = (id: string) => loadPapers().find((p) => p.id === id)?.read_depth;

test("without an annotation watermark an incremental sync leaves annotations and read depth alone", async () => {
  const res = await runZoteroSync({ screenMissing: false });
  assert.equal(res.reading && "mode" in res.reading ? res.reading.mode : "", "skipped");
  assert.equal(loadAnnotations().length, 0);
  assert.equal(paperDepth("manual2019"), "human_skimmed");
});

test("backfill copies annotations of every attachment and child notes, and derives read depth", async () => {
  const res = await runZoteroSync({ screenMissing: false, annotationsBackfill: true });
  assert.ok(res.reading && "mode" in res.reading && res.reading.mode === "backfill");
  const anns = loadAnnotations();
  // 10 on deep2024 (both PDFs), 3 skim2023, 2 abs2022, 2 epub2021; the one on an item outside the catalogue is skipped.
  assert.equal(anns.length, 17);
  assert.ok(!anns.some((a) => a.key === "ANNZ0001"));
  assert.ok(anns.some((a) => a.key === "ANNA0007" && a.attachment_key === "PDFA0002" && a.paper_id === "deep2024"), "second PDF attachment");
  const ink = anns.find((a) => a.key === "ANNA0005")!;
  assert.equal(ink.type, "ink");
  assert.equal(ink.text, null);
  const epub = anns.find((a) => a.key === "ANND0002")!;
  assert.equal(epub.page_index, null);
  assert.equal(epub.colour_class, "blue", "unknown colour mapped to the nearest");
  assert.equal(anns.find((a) => a.key === "ANNA0008")!.colour_class, "red");

  const notes = loadNotes();
  assert.equal(notes.find((n) => n.key === "NOTEA002")!.is_generated_from_annotations, true);
  assert.equal(notes.find((n) => n.key === "NOTEB001")!.is_generated_from_annotations, true);
  assert.equal(notes.find((n) => n.key === "NOTEA001")!.is_generated_from_annotations, false);
  assert.match(notes.find((n) => n.key === "NOTEA001")!.markdown, /^# My take\n\nThe study uses a \*\*between-subjects\*\* design/);

  assert.equal(depthOf("deep2024"), "deep_read");
  assert.equal(depthOf("skim2023"), "skimmed", "a generated note is not an own note");
  assert.equal(depthOf("abs2022"), "abstract_read", "cover page: the abstract is on page 2");
  assert.equal(depthOf("epub2021"), "skimmed", "two EPUB sections");
  assert.equal(depthOf("tagged2020"), "deep_read", "#deep tag");
  assert.equal(loadReadingStates().find((s) => s.paper_id === "tagged2020")!.override_tag, "#deep");
  assert.equal(depthOf("manual2019"), "unread");

  assert.equal(paperDepth("deep2024"), "human_read_deep");
  assert.equal(paperDepth("skim2023"), "human_skimmed");
  assert.equal(paperDepth("abs2022"), "fulltext_unread", "manual human_skimmed reset");
  assert.equal(paperDepth("manual2019"), "abstract_only", "manual human_skimmed reset");
  assert.equal(paperDepth("outside2018"), "abstract_only", "a mark on a paper not in Zotero is reset too");
  assert.equal(loadPapers().find((p) => p.id === "manual2019")!.has_human_highlights, undefined);
  assert.equal(readZoteroAnnotationState()?.libraryVersion, 100);
  // The backfill reads override tags without regard to case (the fixture tags this item #Deep).
  assert.equal(loadReadingStates().find((s) => s.paper_id === "tagged2020")!.override_tag, "#deep");
});

test("an incremental sync reads only what changed, removes deletions and is not monotonic", async () => {
  const delta = fixture("delta.json");
  lib.items.push(...delta.add);
  Object.assign(lib.deleted, delta.deleted);
  lib.items = lib.items.filter((i) => !(i.key in delta.deleted));
  for (const i of lib.items) if (delta.trash.includes(i.key)) Object.assign(i, { version: 107, data: { ...i.data, deleted: 1 } });
  lib.libraryVersion = delta.libraryVersion;
  stub.requests.length = 0;

  const res = await runZoteroSync({ screenMissing: false });
  const reading = res.reading as { mode: string; annotations_deleted: number; notes_deleted: number };
  assert.equal(reading.mode, "incremental");
  assert.ok(stub.requests.some((r) => r.includes("itemType=annotation") && r.includes("since=100")));
  assert.ok(stub.requests.some((r) => r.startsWith(`/users/${lib.userId}/deleted?since=100`)));
  assert.equal(reading.annotations_deleted, 1);
  assert.equal(reading.notes_deleted, 1);
  assert.ok(!loadAnnotations().some((a) => a.key === "ANNA0002"));
  assert.ok(!loadNotes().some((n) => n.key === "NOTEA001"));
  assert.equal(depthOf("skim2023"), "deep_read", "own note added");
  assert.equal(depthOf("deep2024"), "deep_read");
  assert.equal(readZoteroAnnotationState()?.libraryVersion, 110);

  // Remove the owner's note and the new comment again: the paper goes back to skimmed.
  lib.items = lib.items.filter((i) => i.key !== "ANNB0004");
  lib.deleted.ANNB0004 = 111;
  for (const i of lib.items) if (i.key === "NOTEB002") Object.assign(i, { version: 112, data: { ...i.data, deleted: 1 } });
  lib.libraryVersion = 112;
  await runZoteroSync({ screenMissing: false });
  assert.equal(depthOf("skim2023"), "skimmed");
  assert.equal(paperDepth("skim2023"), "human_skimmed");
});

test("lit zotero reading-state re-derives from the local copy without the API", async () => {
  const { recomputeReadingStates } = await import("../src/zoteroReading.ts");
  const papers = loadPapers();
  const before = stub.requests.length;
  const res = recomputeReadingStates(papers, { dryRun: true });
  assert.equal(stub.requests.length, before);
  assert.equal(res.read_depth_changed.length, 0);
  assert.equal(res.by_depth.deep_read, 2);
});

test("an incremental sync picks up override tags added to or dropped from items", async () => {
  const bump = (key: string, version: number, tags: Array<{ tag: string }>) => {
    const it = lib.items.find((i) => i.key === key)!;
    Object.assign(it, { version, data: { ...it.data, tags } });
  };
  bump("ITEMBBBB", 120, [{ tag: "#unread" }]);
  bump("ITEMEEEE", 121, [{ tag: "offloading" }]);
  lib.libraryVersion = 121;
  await runZoteroSync({ screenMissing: false });
  const states = loadReadingStates();
  assert.equal(states.find((s) => s.paper_id === "skim2023")!.override_tag, "#unread");
  assert.equal(depthOf("skim2023"), "unread");
  assert.equal(states.find((s) => s.paper_id === "tagged2020")!.override_tag, null);
  assert.equal(depthOf("tagged2020"), "unread");
  assert.equal(paperDepth("tagged2020"), "abstract_only");
});

test("override tags are read from top items changed since the annotation watermark", () => {
  assert.ok(stub.requests.some((r) => r.startsWith(`/users/${lib.userId}/items/top`) && r.includes("since=112")));
});

test("a paper linked since the last sync has its old annotations read, though its item did not change", async () => {
  // An item and annotation older than the watermark, linked to the catalogue by another run (for example --full).
  const old = 5;
  lib.items.push(
    { key: "ITEMGGGG", version: old, data: { key: "ITEMGGGG", version: old, itemType: "journalArticle", title: "Linked late", tags: [{ tag: "#Unread" }] } },
    { key: "PDFG0001", version: old, data: { key: "PDFG0001", version: old, itemType: "attachment", parentItem: "ITEMGGGG", contentType: "application/pdf", tags: [] } },
    {
      key: "ANNG0001",
      version: old,
      data: {
        key: "ANNG0001", version: old, itemType: "annotation", parentItem: "PDFG0001", annotationType: "highlight",
        annotationText: "An old highlight", annotationComment: "", annotationColor: "#ffd400", annotationPageLabel: "3",
        annotationSortIndex: "00002|000010|00100", annotationPosition: '{"pageIndex": 2, "rects": []}', tags: [],
        dateAdded: "2024-01-01T00:00:00Z", dateModified: "2024-01-01T00:00:00Z",
      },
    }
  );
  const ps = loadPapers().map((p) => ({ ...p }));
  ps.push(paper("late2016", { title: "Linked late", zotero_item_key: "ITEMGGGG", zotero_pdf_key: "PDFG0001", zotero_status: "in_zotero_pdf" }) as never);
  writePapers(dir, ps as never);
  lib.libraryVersion = 130;

  await runZoteroSync({ screenMissing: false });
  assert.ok(loadAnnotations().some((a) => a.key === "ANNG0001"));
  const row = loadReadingStates().find((s) => s.paper_id === "late2016")!;
  assert.equal(row.zotero_item_key, "ITEMGGGG");
  // Its tag is older than the watermark too, and is still read: the highlight alone would say skimmed.
  assert.equal(row.override_tag, "#unread");
  assert.equal(row.read_depth, "unread");

  // The next sync does not read it again.
  stub.requests.length = 0;
  await runZoteroSync({ screenMissing: false });
  assert.ok(!stub.requests.some((r) => r.includes("/items/ITEMGGGG/children")), "not read again once its row records the key");
});

test("a linked item that Zotero deleted for good is read as empty and does not fail the sync", async () => {
  const ps = loadPapers();
  ps.push(paper("gone2015", { title: "Deleted from Zotero", zotero_item_key: "ITEMQ0QQ", zotero_status: "in_zotero_no_pdf", read_depth: "human_skimmed" }) as never);
  writePapers(dir, ps as never);
  lib.libraryVersion = 131;
  const res = await runZoteroSync({ screenMissing: false });
  const reading = res.reading as { items_missing: number; error?: string };
  assert.equal(reading.error, undefined);
  assert.equal(reading.items_missing, 1);
  assert.equal(loadReadingStates().find((s) => s.paper_id === "gone2015")!.zotero_item_key, "ITEMQ0QQ");
  assert.equal(readZoteroAnnotationState()?.libraryVersion, 131);
  stub.requests.length = 0;
  await runZoteroSync({ screenMissing: false });
  assert.ok(!stub.requests.some((r) => r.includes("ITEMQ0QQ")), "not asked again");
});

test("an item deleted between the key listing and its children (404) is read as empty", async () => {
  lib.items.push({ key: "ITEMR0RR", version: 5, data: { key: "ITEMR0RR", version: 5, itemType: "journalArticle", title: "Racing", tags: [] } });
  const ps = loadPapers();
  ps.push(paper("race2015", { title: "Racing deletion", zotero_item_key: "ITEMR0RR", zotero_status: "in_zotero_no_pdf" }) as never);
  writePapers(dir, ps as never);
  stub.onRequest = (p) => {
    if (p.includes("/items/ITEMR0RR/children")) lib.items = lib.items.filter((i) => i.key !== "ITEMR0RR");
  };
  try {
    const res = await runZoteroSync({ screenMissing: false });
    const reading = res.reading as { items_missing: number; error?: string };
    assert.equal(reading.error, undefined);
    assert.ok(stub.requests.some((r) => r.includes("/items/ITEMR0RR/children")), "the children were asked for");
    assert.equal(loadReadingStates().find((s) => s.paper_id === "race2015")!.zotero_item_key, "ITEMR0RR");
  } finally {
    stub.onRequest = undefined;
  }
});

test("papers left for a later full read keep their marks and start no deep_read streak", async () => {
  const add = (id: string, key: string) => {
    lib.items.push(
      { key, version: 5, data: { key, version: 5, itemType: "journalArticle", title: id, tags: [{ tag: "#deep" }] } }
    );
    return paper(id, { title: id, zotero_item_key: key, zotero_status: "in_zotero_no_pdf", read_depth: "human_skimmed" });
  };
  const ps = loadPapers();
  ps.push(add("first2014", "ITEMHHHH") as never, add("second2013", "ITEMIIII") as never);
  writePapers(dir, ps as never);
  READING_LIMITS.fullReadsPerSync = 1;
  try {
    const res = await runZoteroSync({ screenMissing: false });
    assert.equal((res.reading as { items_left_for_next_sync: number }).items_left_for_next_sync, 1);
    const states = loadReadingStates();
    const read = ["first2014", "second2013"].filter((id) => states.some((s) => s.paper_id === id));
    assert.equal(read.length, 1, "only one read in full");
    const waiting = read[0] === "first2014" ? "second2013" : "first2014";
    assert.equal(paperDepth(waiting), "human_skimmed", "mark untouched until its full read");
    assert.equal(paperDepth(read[0]), "human_read_deep");
    await runZoteroSync({ screenMissing: false });
    assert.equal(depthOf(waiting), "deep_read");
    assert.equal(loadReadingStates().find((s) => s.paper_id === waiting)!.deep_read_syncs, 1, "the streak starts with its full read");
  } finally {
    READING_LIMITS.fullReadsPerSync = 25;
  }
});

test("changed attachments beyond the cap queue their papers for a full read instead of being dropped", async () => {
  for (const key of ["PDFA0001", "PDFB0001"]) {
    const it = lib.items.find((i) => i.key === key)!;
    Object.assign(it, { version: 140, data: { ...it.data, version: 140, filename: "renamed.pdf" } });
  }
  lib.libraryVersion = 140;
  READING_LIMITS.attachmentReadsPerSync = 1;
  try {
    const before = new Map(loadReadingStates().map((s) => [s.paper_id, s.read_depth]));
    const res = await runZoteroSync({ screenMissing: false });
    assert.equal((res.reading as { papers_requeued: number }).papers_requeued, 1);
    const queued = loadReadingStates().filter((s) => s.zotero_item_key === null);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].read_depth, before.get(queued[0].paper_id), "kept as it was");
    stub.requests.length = 0;
    await runZoteroSync({ screenMissing: false });
    const key = loadPapers().find((p) => p.id === queued[0].paper_id)!.zotero_item_key!;
    assert.ok(stub.requests.some((r) => r.includes(`/items/${key}/children`)), "read in full next sync");
    assert.equal(loadReadingStates().find((s) => s.paper_id === queued[0].paper_id)!.zotero_item_key, key);
  } finally {
    READING_LIMITS.attachmentReadsPerSync = 50;
  }
});

const addItem = (key: string, data: Record<string, unknown>, version = 200) =>
  lib.items.push({ key, version, data: { key, version, ...data } } as never);
const addAnn = (key: string, parent: string, text: string) =>
  addItem(key, { itemType: "annotation", parentItem: parent, annotationType: "highlight", annotationText: text, annotationComment: "", annotationColor: "#ffd400", annotationPageLabel: "1", annotationSortIndex: "00001|000010|00100", annotationPosition: "{\"pageIndex\": 0, \"rects\": [[1, 2, 3, 4]]}", tags: [], relations: {}, dateAdded: "2025-02-01T00:00:00Z", dateModified: "2025-02-01T00:00:00Z" });
const addPaper = (id: string, key: string) => {
  const ps = loadPapers();
  ps.push(paper(id, { title: id, zotero_item_key: key, zotero_status: "in_zotero_pdf" }) as never);
  writePapers(dir, ps as never);
};
let nextVersion = 300;
const bump = () => (lib.libraryVersion = ++nextVersion);

test("a 404 on one attachment skips only that attachment, not the whole paper", async () => {
  addItem("ITEMT0TT", { itemType: "journalArticle", title: "Two PDFs", tags: [] });
  addItem("PDFT0001", { itemType: "attachment", parentItem: "ITEMT0TT", linkMode: "imported_file", contentType: "application/pdf", filename: "a.pdf", tags: [] });
  addItem("PDFT0002", { itemType: "attachment", parentItem: "ITEMT0TT", linkMode: "imported_file", contentType: "application/pdf", filename: "b.pdf", tags: [] });
  addItem("NOTET001", { itemType: "note", parentItem: "ITEMT0TT", note: "<p>My own thought</p>", tags: [] });
  addAnn("ANNT0001", "PDFT0001", "gone with its attachment");
  addAnn("ANNT0002", "PDFT0002", "kept");
  addPaper("twopdf2014", "ITEMT0TT");
  bump();
  stub.onRequest = (p) => {
    if (p.includes("/items/PDFT0001/children")) lib.items = lib.items.filter((i) => i.key !== "PDFT0001" && i.data.parentItem !== "PDFT0001");
  };
  try {
    const res = await runZoteroSync({ screenMissing: false });
    const reading = res.reading as { items_missing: number; items_failed: number; error?: string };
    assert.equal(reading.error, undefined);
    assert.equal(reading.items_missing, 0, "the paper is not missing");
    assert.equal(reading.items_failed, 0);
    assert.ok(loadAnnotations().some((a) => a.key === "ANNT0002"), "the other attachment's annotation is kept");
    assert.ok(loadNotes().some((n) => n.key === "NOTET001"), "its note is kept");
    assert.equal(loadReadingStates().find((s) => s.paper_id === "twopdf2014")!.zotero_item_key, "ITEMT0TT");
  } finally {
    stub.onRequest = undefined;
  }
});

test("a trashed newly linked item is found (not missing) and its children are not read", async () => {
  addItem("ITEMU0UU", { itemType: "journalArticle", title: "Trashed", tags: [], deleted: 1 });
  addItem("PDFU0001", { itemType: "attachment", parentItem: "ITEMU0UU", linkMode: "imported_file", contentType: "application/pdf", filename: "a.pdf", tags: [] });
  addAnn("ANNU0001", "PDFU0001", "in a trashed item");
  addPaper("trashed2013", "ITEMU0UU");
  bump();
  stub.requests.length = 0;
  const res = await runZoteroSync({ screenMissing: false });
  const reading = res.reading as { items_missing: number; error?: string };
  assert.equal(reading.error, undefined);
  assert.equal(reading.items_missing, 0, "found in the trash, not missing");
  assert.ok(stub.requests.some((r) => r.includes("itemKey=") && r.includes("ITEMU0UU") && r.includes("includeTrashed=1")));
  assert.ok(!stub.requests.some((r) => r.includes("/items/ITEMU0UU/children")), "children of a trashed item are not read");
  assert.ok(!loadAnnotations().some((a) => a.key === "ANNU0001"));
});

test("papers that keep failing do not block later newly linked papers", async () => {
  addItem("ITEMF0F1", { itemType: "journalArticle", title: "Failing", tags: [{ tag: "#skimmed" }] });
  addPaper("failing1", "ITEMF0F1");
  addItem("ITEMW0WW", { itemType: "journalArticle", title: "Waiting", tags: [{ tag: "#skimmed" }] });
  addPaper("waiting2012", "ITEMW0WW");
  bump();
  // Children of the failing item answer with an error that is not a 404.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (/\/items\/ITEMF0F\d\/children/.test(url)) return new Response("boom", { status: 403 });
    return realFetch(input, init);
  }) as typeof fetch;
  READING_LIMITS.fullReadsPerSync = 1;
  try {
    const res = await runZoteroSync({ screenMissing: false });
    assert.ok((res.reading as { items_failed: number }).items_failed >= 1);
    assert.equal(loadReadingStates().find((s) => s.paper_id === "waiting2012")?.zotero_item_key, "ITEMW0WW", "read despite the failures ahead of it");
    assert.equal(loadReadingStates().find((s) => s.paper_id === "failing1")?.zotero_item_key ?? null, null, "the failing one stays pending");
  } finally {
    globalThis.fetch = realFetch;
    READING_LIMITS.fullReadsPerSync = 25;
  }
});

test("relinking a paper to a different item restarts its deep_read streak", async () => {
  const { saveReadingStates } = await import("../src/zoteroReading.ts");
  addItem("ITEMV0VV", { itemType: "journalArticle", title: "Streaker", tags: [{ tag: "#deep" }] });
  addPaper("streak2011", "ITEMV0VV");
  bump();
  await runZoteroSync({ screenMissing: false });
  saveReadingStates(loadReadingStates().map((s) => (s.paper_id === "streak2011" ? { ...s, deep_read_syncs: 2 } : s)));
  assert.equal(loadReadingStates().find((s) => s.paper_id === "streak2011")!.deep_read_syncs, 2);
  addItem("ITEMV0V2", { itemType: "journalArticle", title: "Streaker, other item", tags: [{ tag: "#deep" }] });
  writePapers(dir, loadPapers().map((p) => (p.id === "streak2011" ? { ...p, zotero_item_key: "ITEMV0V2" } : p)) as never);
  bump();
  await runZoteroSync({ screenMissing: false });
  const row = loadReadingStates().find((s) => s.paper_id === "streak2011")!;
  assert.equal(row.zotero_item_key, "ITEMV0V2");
  assert.equal(row.deep_read_syncs, 1, "the streak starts again with the new item's full read");
});

test("a newly linked item restored from the trash has its children read, though only its own version changed", async () => {
  addItem("ITEMR0RR", { itemType: "journalArticle", title: "Trashed then restored", tags: [], deleted: 1 }, 1);
  addItem("PDFR0001", { itemType: "attachment", parentItem: "ITEMR0RR", linkMode: "imported_file", contentType: "application/pdf", filename: "a.pdf", tags: [] }, 1);
  addAnn("ANNR0001", "PDFR0001", "kept after the restore");
  lib.items.find((i) => i.key === "ANNR0001")!.version = 1;
  addPaper("restored2010", "ITEMR0RR");
  bump();
  await runZoteroSync({ screenMissing: false });
  assert.equal(loadReadingStates().find((s) => s.paper_id === "restored2010"), undefined, "still pending while trashed");
  assert.ok(!loadAnnotations().some((a) => a.key === "ANNR0001"));
  // Restoring bumps only the parent's version: the attachment and the annotation keep theirs.
  const parent = lib.items.find((i) => i.key === "ITEMR0RR")!;
  delete (parent.data as Record<string, unknown>).deleted;
  parent.version = bump();
  await runZoteroSync({ screenMissing: false });
  assert.equal(loadReadingStates().find((s) => s.paper_id === "restored2010")!.zotero_item_key, "ITEMR0RR");
  assert.ok(loadAnnotations().some((a) => a.key === "ANNR0001"), "its annotation is read at last");
});

test("many papers that keep failing do not block newly linked papers behind them", async () => {
  for (const n of [1, 2, 3]) {
    addItem(`ITEMX0X${n}`, { itemType: "journalArticle", title: `Failing ${n}`, tags: [{ tag: "#skimmed" }] });
    addPaper(`xfail${n}`, `ITEMX0X${n}`);
  }
  addItem("ITEMY0YY", { itemType: "journalArticle", title: "Behind the failures", tags: [{ tag: "#skimmed" }] });
  addPaper("behind2009", "ITEMY0YY");
  bump();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (/\/items\/ITEMX0X\d\/children/.test(url)) return new Response("boom", { status: 403 });
    return realFetch(input, init);
  }) as typeof fetch;
  READING_LIMITS.fullReadsPerSync = 1;
  try {
    const res = await runZoteroSync({ screenMissing: false });
    assert.equal((res.reading as { items_failed: number }).items_failed, 3);
    assert.equal(loadReadingStates().find((s) => s.paper_id === "behind2009")?.zotero_item_key, "ITEMY0YY");
  } finally {
    globalThis.fetch = realFetch;
    READING_LIMITS.fullReadsPerSync = 25;
  }
});

test("a paper queued for a full read while relinked keeps its old key, so that the relink resets its streak", async () => {
  const { saveReadingStates, recomputeReadingStates } = await import("../src/zoteroReading.ts");
  addItem("ITEMZ0Z1", { itemType: "journalArticle", title: "Relinked and requeued", tags: [{ tag: "#deep" }] });
  addPaper("requeue2008", "ITEMZ0Z1");
  bump();
  await runZoteroSync({ screenMissing: false });
  saveReadingStates(loadReadingStates().map((s) => (s.paper_id === "requeue2008" ? { ...s, deep_read_syncs: 2 } : s)));
  const relinked = loadPapers().map((p) => (p.id === "requeue2008" ? { ...p, zotero_item_key: "ITEMZ0Z2" } : p));
  // Queued before its full read (its new item's attachments changed past the cap).
  recomputeReadingStates(relinked, { isSync: true, requeue: new Set(["requeue2008"]), now: "2026-12-03T00:00:00.000Z" });
  const queued = loadReadingStates().find((s) => s.paper_id === "requeue2008")!;
  assert.equal(queued.zotero_item_key, "ITEMZ0Z1", "the old key is kept");
  recomputeReadingStates(relinked, { isSync: true, overrides: new Map([["requeue2008", "#deep"]]), childrenRead: new Map([["requeue2008", "ITEMZ0Z2"]]), now: "2026-12-03T00:00:00.000Z" });
  const row = loadReadingStates().find((s) => s.paper_id === "requeue2008")!;
  assert.equal(row.zotero_item_key, "ITEMZ0Z2");
  assert.equal(row.deep_read_syncs, 1, "the old item's streak did not carry over");
});

test("a requeue restarts the streak: relinking before the full read does not carry it over", async () => {
  const { saveReadingStates, recomputeReadingStates } = await import("../src/zoteroReading.ts");
  addItem("ITEMS0S1", { itemType: "journalArticle", title: "Streak on A", tags: [{ tag: "#deep" }] });
  addPaper("streakreq2007", "ITEMS0S1");
  bump();
  await runZoteroSync({ screenMissing: false });
  assert.equal(loadReadingStates().find((s) => s.paper_id === "streakreq2007")!.deep_read_syncs, 1);
  const now = "2026-12-03T00:00:00.000Z";
  const same = loadPapers();
  // Requeued on its current key, so its row goes pending (null key) and its streak restarts.
  recomputeReadingStates(same, { isSync: true, requeue: new Set(["streakreq2007"]), now });
  assert.equal(loadReadingStates().find((s) => s.paper_id === "streakreq2007")!.zotero_item_key, null);
  // Relinked to B before the full read, then read in full: one sync, not two.
  const relinked = same.map((p) => (p.id === "streakreq2007" ? { ...p, zotero_item_key: "ITEMS0S2" } : p));
  recomputeReadingStates(relinked, { isSync: true, overrides: new Map([["streakreq2007", "#deep"]]), childrenRead: new Map([["streakreq2007", "ITEMS0S2"]]), now });
  assert.equal(loadReadingStates().find((s) => s.paper_id === "streakreq2007")!.deep_read_syncs, 1);
  saveReadingStates(loadReadingStates());
});

test("failed reads have their own cap per sync, and the paper behind them stays pending", async () => {
  for (const n of [1, 2, 3]) {
    addItem(`ITEMK0K${n}`, { itemType: "journalArticle", title: `Capped ${n}`, tags: [{ tag: "#skimmed" }] });
    addPaper(`kfail${n}`, `ITEMK0K${n}`);
  }
  addItem("ITEMK0KB", { itemType: "journalArticle", title: "Behind the cap", tags: [{ tag: "#skimmed" }] });
  addPaper("kbehind2006", "ITEMK0KB");
  bump();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (/\/items\/ITEMK0K\d\/children/.test(String(input?.url ?? input))) return new Response("no", { status: 403 });
    return realFetch(input, init);
  }) as typeof fetch;
  READING_LIMITS.failedReadsPerSync = 2;
  try {
    const res = await runZoteroSync({ screenMissing: false });
    assert.equal((res.reading as { items_failed: number }).items_failed, 2);
    assert.equal(loadReadingStates().find((s) => s.paper_id === "kbehind2006"), undefined, "still pending");
  } finally {
    globalThis.fetch = realFetch;
    READING_LIMITS.failedReadsPerSync = 25;
  }
});

test("throttling or server errors that outlast the retries stop the loop and mark nothing read", async () => {
  // The papers from the cap test are still pending; add two more behind them.
  for (const n of [1, 2]) {
    addItem(`ITEMQ0Q${n}`, { itemType: "journalArticle", title: `Throttled ${n}`, tags: [{ tag: "#skimmed" }] });
    addPaper(`qthrottled${n}`, `ITEMQ0Q${n}`);
  }
  bump();
  const realFetch = globalThis.fetch;
  const childCalls: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (/\/items\/ITEM[A-Z0-9]+\/children/.test(url)) {
      childCalls.push(url);
      return new Response("slow down", { status: 503, headers: { "Retry-After": "0" } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  const before = loadReadingStates().length;
  try {
    const res = await runZoteroSync({ screenMissing: false });
    assert.equal((res.reading as { items_failed: number }).items_failed, 1, "stopped at the first");
    assert.equal(new Set(childCalls.map((u) => u.match(/items\/(\w+)\/children/)![1])).size, 1, "no other paper was tried");
    assert.equal(loadReadingStates().length, before, "nothing marked read");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("once Zotero is unavailable, the remaining changed attachments are queued without being fetched", async () => {
  bump();
  for (const key of ["PDFA0001", "PDFB0001"]) {
    const it = lib.items.find((i) => i.key === key)!;
    Object.assign(it, { version: lib.libraryVersion, data: { ...it.data, version: lib.libraryVersion, filename: `again-${key}.pdf` } });
  }
  const realFetch = globalThis.fetch;
  const attachmentCalls: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (/\/items\/PDF[A-Z0-9]+\/children/.test(url)) {
      attachmentCalls.push(url);
      return new Response("slow down", { status: 503, headers: { "Retry-After": "0" } });
    }
    if (/\/items\/ITEM[A-Z0-9]+\/children/.test(url)) return new Response("slow down", { status: 503, headers: { "Retry-After": "0" } });
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const res = await runZoteroSync({ screenMissing: false });
    const reading = res.reading as { papers_requeued: number };
    assert.equal(new Set(attachmentCalls.map((u) => u.match(/items\/(\w+)\/children/)![1])).size, 0, "nothing fetched after the full-read loop halted");
    assert.equal(reading.papers_requeued, 2, "both papers queued for a full read");
    for (const id of ["deep2024", "skim2023"]) assert.equal(loadReadingStates().find((s) => s.paper_id === id)!.zotero_item_key, null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an attachment read that hits an unavailable Zotero stops further attachment reads and queues the rest", async () => {
  // Read the two queued papers in full first, so that only their changed attachments are left to read.
  await runZoteroSync({ screenMissing: false });
  bump();
  for (const key of ["PDFA0001", "PDFB0001"]) {
    const it = lib.items.find((i) => i.key === key)!;
    Object.assign(it, { version: lib.libraryVersion, data: { ...it.data, version: lib.libraryVersion, filename: `third-${key}.pdf` } });
  }
  const pending = (await import("../src/zoteroReading.ts")).loadReadingStates().filter((s) => s.zotero_item_key === null).length;
  const realFetch = globalThis.fetch;
  const attachmentCalls: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (/\/items\/PDF[A-Z0-9]+\/children/.test(url)) {
      attachmentCalls.push(url);
      return new Response("slow down", { status: 503, headers: { "Retry-After": "0" } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const res = await runZoteroSync({ screenMissing: false });
    assert.equal(pending, 0, "no full reads were left before this sync");
    assert.equal(new Set(attachmentCalls.map((u) => u.match(/items\/(\w+)\/children/)![1])).size, 1, "stopped after the first");
    assert.equal((res.reading as { papers_requeued: number }).papers_requeued, 2, "the unread one is queued too");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a backfill leaves a paper whose item is in the trash pending instead of marking it read", async () => {
  const res = await runZoteroSync({ screenMissing: false, annotationsBackfill: true });
  const reading = res.reading as { error?: string; items_left_for_next_sync: number };
  assert.equal(reading.error, undefined);
  assert.ok(reading.items_left_for_next_sync >= 1);
  assert.notEqual(loadReadingStates().find((s) => s.paper_id === "trashed2013")?.zotero_item_key, "ITEMU0UU", "still pending");
  assert.equal(loadReadingStates().find((s) => s.paper_id === "deep2024")!.zotero_item_key, "ITEMAAAA", "a live item is read");
});

test("annotations on an attachment marked wrong_pdf are not stored and are not read", async () => {
  addItem("ITEMM0MM", { itemType: "journalArticle", title: "Misfiled PDF", tags: [] });
  addItem("PDFM0001", { itemType: "attachment", parentItem: "ITEMM0MM", linkMode: "imported_file", contentType: "application/pdf", filename: "other-paper.pdf", tags: [] });
  for (let i = 1; i <= 3; i++) addAnn(`ANNM000${i}`, "PDFM0001", `on the wrong paper ${i}`);
  const ps = loadPapers();
  ps.push(paper("wrong2012", { title: "wrong2012", zotero_item_key: "ITEMM0MM", zotero_pdf_key: "PDFM0001", zotero_status: "in_zotero_pdf", wrong_pdf: { zotero_pdf_key: "PDFM0001", reason: "another paper", at: "2026-12-03" } }) as never);
  writePapers(dir, ps as never);
  bump();
  stub.requests.length = 0;
  const res = await runZoteroSync({ screenMissing: false });
  assert.equal((res.reading as { error?: string }).error, undefined);
  assert.ok(!loadAnnotations().some((a) => a.attachment_key === "PDFM0001"), "nothing from the misfiled PDF is stored");
  assert.ok(!stub.requests.some((r) => r.includes("/items/PDFM0001/children")), "the misfiled PDF's annotations are not fetched");
  const state = loadReadingStates().find((s) => s.paper_id === "wrong2012")!;
  assert.equal(state.zotero_item_key, "ITEMM0MM", "the paper itself is read");
  assert.equal(state.annotation_count, 0);
  assert.equal(state.read_depth, "unread");
});

test("a wrong_pdf attachment moved to the item it belongs to counts for that item's paper, not the marked one", async () => {
  addItem("ITEMN0NN", { itemType: "preprint", title: "The work the PDF really is", tags: [] });
  addPaper("rightful2013", "ITEMN0NN");
  bump();
  await runZoteroSync({ screenMissing: false });
  assert.equal(loadReadingStates().find((s) => s.paper_id === "rightful2013")!.annotation_count, 0);
  // Moved in Zotero, keeping its key: only the attachment's own version changes.
  const att = lib.items.find((i) => i.key === "PDFM0001")!;
  Object.assign(att, { version: bump(), data: { ...att.data, parentItem: "ITEMN0NN" } });
  const res = await runZoteroSync({ screenMissing: false });
  assert.equal((res.reading as { error?: string }).error, undefined);
  const stored = loadAnnotations().filter((a) => a.attachment_key === "PDFM0001");
  assert.equal(stored.length, 3, "its annotations are stored");
  assert.ok(stored.every((a) => a.paper_id === "rightful2013"));
  assert.equal(loadReadingStates().find((s) => s.paper_id === "rightful2013")!.annotation_count, 3);
  assert.equal(loadReadingStates().find((s) => s.paper_id === "wrong2012")!.annotation_count, 0);
});

test("annotations made after a move go to the attachment's real parent, though the marked paper still has its key and sorts first", async () => {
  addItem("ITEMO0OO", { itemType: "journalArticle", title: "Marked item", tags: [] });
  addItem("ITEMP0PP", { itemType: "preprint", title: "Owner item", tags: [] });
  addItem("PDFO0001", { itemType: "attachment", parentItem: "ITEMO0OO", linkMode: "imported_file", contentType: "application/pdf", filename: "o.pdf", tags: [] });
  const ps = loadPapers();
  const marker = { zotero_pdf_key: "PDFO0001", reason: "the owner's PDF", at: "2026-12-03" };
  ps.push(paper("aaamarked2014", { title: "aaamarked2014", zotero_item_key: "ITEMO0OO", zotero_pdf_key: "PDFO0001", zotero_status: "in_zotero_pdf", wrong_pdf: marker }) as never);
  ps.push(paper("zzzowner2014", { title: "zzzowner2014", zotero_item_key: "ITEMP0PP", zotero_status: "in_zotero_no_pdf" }) as never);
  writePapers(dir, ps as never);
  bump();
  await runZoteroSync({ screenMissing: false });
  const att = lib.items.find((i) => i.key === "PDFO0001")!;
  Object.assign(att, { version: bump(), data: { ...att.data, parentItem: "ITEMP0PP" } });
  await runZoteroSync({ screenMissing: false });
  // Both papers now carry the key, as Zotero sync can leave it on the item the attachment left.
  const again = loadPapers().map((p) => (p.id === "aaamarked2014" || p.id === "zzzowner2014" ? { ...p, zotero_pdf_key: "PDFO0001" } : p));
  writePapers(dir, again as never);
  const v = bump();
  for (let i = 1; i <= 2; i++) {
    addAnn(`ANNO000${i}`, "PDFO0001", `after the move ${i}`);
    Object.assign(lib.items[lib.items.length - 1], { version: v });
  }
  await runZoteroSync({ screenMissing: false });
  const stored = loadAnnotations().filter((a) => a.attachment_key === "PDFO0001");
  assert.equal(stored.length, 2, "stored");
  assert.ok(stored.every((a) => a.paper_id === "zzzowner2014"));
  assert.equal(loadReadingStates().find((s) => s.paper_id === "aaamarked2014")!.annotation_count, 0);
});

test("a backfill keeps a trashed paper that was already read: not re-read, override kept, not pending", async () => {
  addItem("ITEMX0XX", { itemType: "journalArticle", title: "Read, then trashed", tags: [{ tag: "#skimmed" }] });
  addItem("PDFX0001", { itemType: "attachment", parentItem: "ITEMX0XX", linkMode: "imported_file", contentType: "application/pdf", filename: "v.pdf", tags: [] });
  addAnn("ANNX0001", "PDFX0001", "read before the trash");
  addPaper("readtrashed2009", "ITEMX0XX");
  bump();
  await runZoteroSync({ screenMissing: false });
  const before = loadReadingStates().find((s) => s.paper_id === "readtrashed2009")!;
  assert.equal(before.zotero_item_key, "ITEMX0XX");
  assert.equal(before.override_tag, "#skimmed");
  const it = lib.items.find((i) => i.key === "ITEMX0XX")!;
  Object.assign(it, { version: bump(), data: { ...it.data, deleted: 1 } });
  stub.requests.length = 0;
  const res = await runZoteroSync({ screenMissing: false, annotationsBackfill: true });
  const reading = res.reading as { error?: string; items_left_for_next_sync: number };
  assert.equal(reading.error, undefined);
  const after = loadReadingStates().find((s) => s.paper_id === "readtrashed2009")!;
  assert.equal(after.zotero_item_key, "ITEMX0XX", "not pending");
  assert.equal(after.override_tag, "#skimmed", "override tag kept");
  assert.equal(after.read_depth, before.read_depth);
  assert.ok(loadAnnotations().some((a) => a.key === "ANNX0001"), "its stored annotation is kept");
  assert.ok(!stub.requests.some((r) => r.includes("/items/ITEMX0XX/children")), "not read again");
  // Only the never-read trashed paper (trashed2013) is left for the next sync.
  assert.equal(reading.items_left_for_next_sync, 1);
});
