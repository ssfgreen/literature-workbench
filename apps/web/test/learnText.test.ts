// The Learn view's text mode (src/utils/learnText.ts): a PDF page's runs of text made into headings and
// paragraphs with the passages marked, and the condensed form that keeps only the passages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findRange, type PdfTextItem } from "../src/utils/learnAnchors.ts";
import { condense, condenseWithContext, pageBlocks, type TextBlock } from "../src/utils/learnText.ts";

const H = 800;
/** One line of text at (x, y); `size` is its type size and `font` its face. */
const line = (str: string, y: number, o: { x?: number; size?: number; font?: string } = {}): PdfTextItem[] => [
  { str, transform: [o.size ?? 10, 0, 0, o.size ?? 10, o.x ?? 50, y], width: str.length * 5, height: o.size ?? 10, fontName: o.font ?? "body" },
  { str: "", transform: [1, 0, 0, 1, 50, y - 12], width: 0, height: 0, hasEOL: true, fontName: o.font ?? "body" },
];
const page: PdfTextItem[] = [
  ...line("CHI '26, Barcelona, Spain", 760, { size: 7 }),
  ...line("3 Methods", 700, { size: 12, font: "bold" }),
  ...line("Our study was conducted in one large dis-", 680),
  ...line("trict. We interviewed 22 teachers.", 668),
  ...line("Recruitment went through the district office,", 656, { x: 60 }),
  ...line("which sent an email to all teachers.", 644),
  ...line("3.1 Semi-Structured Interviews and Their", 610, { font: "bold" }),
  ...line("Analysis", 598, { font: "bold" }),
  ...line("3.1.1 Participants. We recruited widely.", 580, { font: "italic" }),
  ...line("4", 30),
];
const text = (b: TextBlock) => b.segments.map((s) => s.text).join("");

test("lines become paragraphs and headings; running heads and page numbers are left out", () => {
  const blocks = pageBlocks(page, 4, H);
  assert.deepEqual(
    blocks.map((b) => [b.kind, text(b)]),
    [
      ["heading", "3 Methods"],
      ["paragraph", "Our study was conducted in one large district. We interviewed 22 teachers."],
      ["paragraph", "Recruitment went through the district office, which sent an email to all teachers."],
      ["heading", "3.1 Semi-Structured Interviews and Their Analysis"],
      ["paragraph", "3.1.1 Participants. We recruited widely."],
    ]
  );
  assert.equal(pageBlocks(page, 1, H)[0].segments[0].text, "CHI '26, Barcelona, Spain", "the top of page 1 is kept: it holds the title");
});

test("a passage is marked inside its paragraph, across the line break, and the block knows it starts there", () => {
  const range = findRange(page, { from: "one large district", to: "22 teachers." })!;
  const blocks = pageBlocks(page, 4, H, [{ id: "method-0", colour: "#f19837", range }]);
  const para = blocks[1];
  assert.deepEqual(para.segments, [
    { text: "Our study was conducted in ", marks: [] },
    { text: "one large district. We interviewed 22 teachers.", marks: ["method-0"] },
  ]);
  assert.deepEqual(para.starts, ["method-0"]);
  assert.deepEqual(blocks[2].starts, []);
});

test("condensed, only the passages stay, with the headings when they are kept", () => {
  const range = findRange(page, { from: "We interviewed", to: "22 teachers." })!;
  const blocks = pageBlocks(page, 4, H, [{ id: "method-0", colour: "#f19837", range }]);
  assert.deepEqual(
    condense(blocks, true).map((b) => [b.kind, text(b)]),
    [
      ["heading", "3 Methods"],
      ["paragraph", "… We interviewed 22 teachers."],
      ["heading", "3.1 Semi-Structured Interviews and Their Analysis"],
    ]
  );
  assert.deepEqual(condense(blocks, false).map(text), ["… We interviewed 22 teachers."]);
  assert.deepEqual(condense(pageBlocks(page, 4, H), false), [], "nothing marked, nothing kept");
});

test("context can be opened before and after a condensed passage, a paragraph at a time", () => {
  const range = findRange(page, { from: "Recruitment went", to: "district office," })!;
  const blocks = pageBlocks(page, 4, H, [{ id: "method-1", colour: "#f19837", range }]);
  const at = blocks.findIndex((b) => b.segments.some((s) => s.marks.length));
  const shown = (before: number, after: number) => condenseWithContext(blocks, false, new Map([[at, { before, after }]])).map((b) => [b.role, text(b)]);

  assert.deepEqual(shown(0, 0), [["passage", "Recruitment went through the district office, …"]]);
  assert.deepEqual(shown(1, 0), [
    ["context", "Our study was conducted in one large district. We interviewed 22 teachers."],
    ["passage", "Recruitment went through the district office, which sent an email to all teachers."],
  ]);
  assert.deepEqual(shown(0, 2).map(([role]) => role), ["passage", "heading", "context"], "a heading in the opened text shows as a heading");
  assert.equal(shown(9, 9).length, blocks.length, "opening stops at the ends of the text");
  // Context asked for on a block that holds no passage is ignored.
  assert.deepEqual(condenseWithContext(blocks, false, new Map([[0, { before: 0, after: 3 }]])).map((b) => b.role), ["passage"]);
  // Without any context it is condense() with each block's place added.
  assert.deepEqual(condenseWithContext(blocks, true, new Map()).map(text), condense(blocks, true).map(text));
});

test("a figure's caption becomes a figure block with the part of the page above it; its labels leave the text", () => {
  const body = "This is a line of running text that is a full column wide, ok";
  const items: PdfTextItem[] = [
    ...line(body, 700),
    ...line(body, 688),
    ...line("Axis label", 560, { size: 6, font: "sans" }),
    ...line("Figure 2: Scores by group.", 500, { size: 8, font: "sans" }),
    ...line(body, 470),
    ...line(body, 458),
  ];
  const blocks = pageBlocks(items, 2, H);
  assert.deepEqual(blocks.map((b) => b.kind), ["paragraph", "figure", "paragraph"]);
  const fig = blocks[1];
  assert.equal(fig.label, "Figure 2");
  assert.equal(text(fig), "Figure 2: Scores by group.");
  assert.ok(fig.region && fig.region.h > 100 && fig.region.h < 200, "from the caption up to the text above");
  assert.ok(!blocks.some((b) => text(b).includes("Axis label")));
  assert.equal(condense(blocks, true).length, 0, "with no passage in it, a figure goes when condensed");
});

test("a mention of a figure inside a paragraph is not a caption", () => {
  const blocks = pageBlocks([...line("as the scores rose over the weeks, which", 700), ...line("Figure 2 shows for both of the groups.", 688)], 2, H);
  assert.deepEqual(blocks.map((b) => b.kind), ["paragraph"]);
});
