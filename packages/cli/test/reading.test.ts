import { test } from "node:test";
import assert from "node:assert/strict";
import { setupRepo } from "./helpers/repo.ts";

setupRepo();
const r = await import("../src/zoteroReading.ts");
const { htmlToMarkdown } = await import("../src/htmlToMarkdown.ts");

const ann = (over: Partial<import("../src/zoteroReading.ts").ZoteroAnnotation>): import("../src/zoteroReading.ts").ZoteroAnnotation => ({
  key: "K",
  paper_id: "p",
  attachment_key: "ATT",
  type: "highlight",
  text: "t",
  comment: null,
  color: "#ffd400",
  colour_class: "yellow",
  page_index: 0,
  page_label: "1",
  sort_index: "00000|000000|00000",
  date_modified: null,
  version: 1,
  ...over,
});

test("palette colours map to themselves and unknown colours to the nearest", () => {
  assert.equal(r.colourClassOf("#a28ae5"), "purple");
  assert.equal(r.colourClassOf("#FFD400"), "yellow");
  assert.equal(r.colourClassOf("#ff0000"), "red");
  assert.equal(r.colourClassOf("#123456"), "blue");
  assert.equal(r.colourClassOf("#f0f"), "magenta");
  assert.equal(r.colourClassOf("#ffa500"), "orange");
  assert.equal(r.colourClassOf("not a colour"), "grey");
  assert.equal(r.colourClassOf(null), "grey");
});

test("page index comes from annotationPosition, and is null for EPUB, snapshot and broken positions", () => {
  assert.equal(r.pageIndexOf('{"pageIndex":3,"rects":[]}'), 3);
  assert.equal(r.pageIndexOf({ pageIndex: 0 }), 0);
  assert.equal(r.pageIndexOf('{"type":"FragmentSelector","value":"epubcfi(/6/4)"}'), null);
  assert.equal(r.pageIndexOf("{not json"), null);
});

test("page keys count EPUB sections and snapshot slices when there is no page", () => {
  assert.equal(r.pageKeyOf(ann({ page_index: 2 })), "ATT:p2");
  assert.equal(r.pageKeyOf(ann({ page_index: null, sort_index: "00003|00000010" })), "ATT:s3");
  assert.equal(r.pageKeyOf(ann({ page_index: null, sort_index: "00012345" })), "ATT:c2");
});

test("HTML notes convert to Markdown deterministically", () => {
  const html =
    '<div data-schema-version="9"><h1>My take</h1><p>The <strong>design</strong> is <em>weak</em> &amp; small.<br>Next line</p><ul><li>one</li><li>two <a href="https://x.org/a">link</a></li></ul><blockquote><p>quoted</p></blockquote></div>';
  const md = htmlToMarkdown(html);
  assert.equal(md, "# My take\n\nThe **design** is *weak* & small.  \nNext line\n\n- one\n- two [link](https://x.org/a)\n\n> quoted");
  assert.equal(htmlToMarkdown(html), md);
});

test("generated 'Add Note from Annotations' notes are told apart from the owner's own notes", () => {
  const gen =
    '<div data-citation-items="%5B%5D"><h1>Annotations<br>(02/12/2026)</h1><p><span class="highlight" data-annotation="%7B%7D">“A claim”</span> <span class="citation" data-citation="%7B%7D">(<span class="citation-item">Author, 2024, p. 3</span>)</span> my comment</p><p><img data-attachment-key="X" data-annotation="%7B%7D"> <span class="citation" data-citation="%7B%7D">(Author, 2024, p. 5)</span></p></div>';
  assert.equal(r.isGeneratedAnnotationNote(gen, ["My comment"]), true, "comment text copied in by Zotero is not the owner's own writing");
  assert.equal(r.isGeneratedAnnotationNote(gen, []), true, "the copied comment may since have been edited or its annotation deleted");
  const edited = gen.replace("</div>", "<p>I think this is wrong because of X.</p></div>");
  assert.equal(r.isGeneratedAnnotationNote(edited, ["my comment"]), false, "a paragraph of the owner's own");
  const before = gen.replace('<p><span class="highlight"', '<p>Key point: <span class="highlight"');
  assert.equal(r.isGeneratedAnnotationNote(before, []), false, "text before a highlight is the owner's");
  const multiLine = gen.replace("</div>", "<p>second line of the comment</p></div>");
  assert.equal(r.isGeneratedAnnotationNote(multiLine, ["my comment\nsecond line of the comment"]), true, "a comment line set as its own paragraph");
  assert.equal(r.isGeneratedAnnotationNote("<p>Just my thoughts.</p>"), false);
  assert.equal(r.isOwnNote({ is_generated_from_annotations: false, markdown: "" }), false, "an empty note is nobody's note");
  assert.equal(r.isOwnNote({ is_generated_from_annotations: false, markdown: htmlToMarkdown("<div><p></p><p> </p></div>") }), false);
  assert.equal(r.isOwnNote({ is_generated_from_annotations: false, markdown: "A thought." }), true);
});

test("read depth rules", () => {
  const derive = (anns: ReturnType<typeof ann>[], ownNoteCount = 0, overrideTag: string | null = null, abstractPageIndex = 0) =>
    r.deriveReadingState({ annotations: anns, ownNoteCount, overrideTag, abstractPageIndex }).read_depth;
  assert.equal(derive([]), "unread");
  assert.equal(derive([ann({ page_index: 0 }), ann({ key: "b", page_index: 0 })]), "abstract_read");
  assert.equal(derive([ann({ page_index: 1 })], 0, null, 1), "abstract_read", "cover page: abstract on page 2");
  assert.equal(derive([ann({ page_index: 1 })], 0, null, 0), "skimmed", "one body page is more than the abstract");
  assert.equal(derive([ann({ page_index: 0 }), ann({ key: "b", page_index: 4 })]), "skimmed");
  assert.equal(derive([ann({ page_index: 0 }), ann({ key: "b", page_index: 4, comment: "a", colour_class: "yellow" }), ann({ key: "c", page_index: 4, comment: "b" })]), "skimmed");
  assert.equal(
    derive([ann({ page_index: 0, comment: "1" }), ann({ key: "b", page_index: 4, comment: "2" }), ann({ key: "c", page_index: 4, comment: "3" })]),
    "deep_read",
    "3 comments"
  );
  assert.equal(derive([ann({ page_index: 0 }), ann({ key: "b", page_index: 4 })], 1), "deep_read", "own child note");
  assert.equal(derive([ann({ page_index: 0 }), ann({ key: "b", page_index: 4, comment: "?", colour_class: "magenta" })]), "deep_read", "commented magenta on a body page");
  assert.equal(
    derive([ann({ page_index: 0, comment: "?", colour_class: "magenta" }), ann({ key: "b", page_index: 4 })]),
    "skimmed",
    "a commented magenta on the abstract page does not count"
  );
  assert.equal(derive([], 1), "skimmed", "an own note without highlights");
  assert.equal(derive([], 0, "#deep"), "deep_read");
  assert.equal(derive([ann({ page_index: 0 }), ann({ key: "b", page_index: 4 })], 1, "#skimmed"), "skimmed");
  assert.equal(r.overrideTagOf([{ tag: "#Skimmed" }, { tag: "other" }]), "#skimmed");
  assert.equal(r.overrideTagOf([{ tag: "deep" }]), null);
});

test("the abstract page is found from the converted Markdown (cover pages)", () => {
  const cover = "<!-- page 1 -->\n\nDownloaded from the repository. Terms of use.\n\n<!-- page 2 -->\n\n# A title\n\n**Abstract**\n\nWe study.\n\n<!-- page 3 -->\n\nIntro";
  assert.equal(r.abstractPageIndex(cover), 1);
  const plain = "<!-- page 1 -->\n\n# Title\n\n### ABSTRACT\n\ntext\n\n<!-- page 2 -->\n\nmore";
  assert.equal(r.abstractPageIndex(plain), 0);
  const noHeading = "<!-- page 1 -->\n\nCover sheet\n\n<!-- page 2 -->\n\nTeachers increasingly offload planning to language models, and we ask what they keep.";
  assert.equal(r.abstractPageIndex(noHeading, "Teachers increasingly offload planning to language models, and we ask what they keep."), 1);
  assert.equal(r.abstractPageIndex(null), 0);
  assert.equal(r.abstractPageIndex("no markers at all"), 0);
});

test("Zotero depth maps onto papers.read_depth, resetting marks Zotero does not back", () => {
  assert.equal(r.paperReadDepthFor({ read_depth: "abstract_only" }, "deep_read"), "human_read_deep");
  assert.equal(r.paperReadDepthFor({ read_depth: "fulltext_unread" }, "skimmed"), "human_skimmed");
  assert.equal(r.paperReadDepthFor({ read_depth: "human_skimmed", markdown_path: "_markdown/x.md" }, "unread"), "fulltext_unread");
  assert.equal(r.paperReadDepthFor({ read_depth: "human_read_deep" }, "abstract_read"), "abstract_only");
  assert.equal(r.paperReadDepthFor({ read_depth: "agent_extracted" }, "unread"), "agent_extracted");
  assert.equal(r.paperReadDepthFor({ read_depth: "human_read_deep" }, "skimmed"), "human_skimmed", "not monotonic");
  assert.equal(r.paperReadDepthFor({ read_depth: "human_skimmed", markdown_path: "x" }, "unread", "agent_extracted"), "agent_extracted", "prior agent extraction restored");
  assert.equal(r.paperReadDepthFor({ read_depth: "human_skimmed", markdown_path: "x" }, "unread", null, true), "agent_extracted", "older mark with an agent card on disk");
  assert.equal(r.paperReadDepthFor({ read_depth: "human_skimmed", markdown_path: "x" }, "unread", "fulltext_unread", true), "fulltext_unread", "a recorded prior value wins");
});

test("highlights made on the abstract in the viewer count as abstract reading, wherever they were placed", async () => {
  const { deriveReadingState } = await import("../src/zoteroReading.ts");
  const ann = (key: string, page: number, over: Record<string, unknown> = {}) => ({
    key, paper_id: "p", attachment_key: "PDF", type: "highlight", text: "t", comment: null, color: "#ffd400", colour_class: "yellow" as const,
    page_index: page, page_label: String(page + 1), sort_index: `${String(page).padStart(5, "0")}|000001|00010`, date_modified: null, version: 1, ...over,
  });
  // Three commented abstract highlights (one placed on page 3) and one plain body highlight: skimmed, not deep.
  const anns = [
    ann("A1", 0, { from_abstract: true, comment: "x", colour_class: "blue" }),
    ann("A2", 0, { from_abstract: true, comment: "y" }),
    ann("A3", 2, { from_abstract: true, comment: "z", colour_class: "red" }),
    ann("B1", 4),
  ];
  assert.equal(deriveReadingState({ annotations: anns as any, ownNoteCount: 0, overrideTag: null, abstractPageIndex: 0 }).read_depth, "skimmed");
  // Only abstract highlights: the abstract was read.
  assert.equal(deriveReadingState({ annotations: anns.slice(0, 3) as any, ownNoteCount: 0, overrideTag: null, abstractPageIndex: 0 }).read_depth, "abstract_read");
});

test("a note copied from the Reading list counts as reading the abstract, not as an own note", () => {
  const { deriveReadingState, noteFromItem } = r;
  assert.equal(deriveReadingState({ annotations: [], ownNoteCount: 0, abstractNoteCount: 1, overrideTag: null, abstractPageIndex: 0 }).read_depth, "abstract_read");
  assert.equal(deriveReadingState({ annotations: [], ownNoteCount: 0, overrideTag: null, abstractPageIndex: 0 }).read_depth, "unread");
  const item = { key: "N1", version: 3, data: { itemType: "note", note: "<h1>Reading note</h1><p>Gap.</p>", tags: [{ tag: "lit-reading-note" }] } };
  assert.equal(noteFromItem(item as any, "p", []).from_reading_list, true);
  assert.equal(noteFromItem({ ...item, data: { ...item.data, tags: [] } } as any, "p", []).from_reading_list, undefined);
});
