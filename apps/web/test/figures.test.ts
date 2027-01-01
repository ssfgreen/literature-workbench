// A paper's figures and tables: what a page draws (src/utils/pageGraphics.ts), where that puts each of them
// (src/utils/learnText.ts), the mentions that open them, and the viewer's zoom (src/utils/figureZoom.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PdfTextItem } from "../src/utils/learnAnchors.ts";
import { dropRepeatedCaptions, figureMentions, pageBlocks, splitByMentions, type TextBlock } from "../src/utils/learnText.ts";
import { pageGraphics, type PageGraphic } from "../src/utils/pageGraphics.ts";
import { MAX_ZOOM, boundView, zoomAt } from "../src/utils/figureZoom.ts";

const H = 800;
const line = (str: string, y: number, o: { x?: number; size?: number; font?: string } = {}): PdfTextItem[] => [
  { str, transform: [o.size ?? 10, 0, 0, o.size ?? 10, o.x ?? 50, y], width: str.length * 5, height: o.size ?? 10, fontName: o.font ?? "body" },
  { str: "", transform: [1, 0, 0, 1, 50, y - 12], width: 0, height: 0, hasEOL: true, fontName: o.font ?? "body" },
];
const BODY = "This is a line of running text that is a full column wide, ok";
const prose = (from: number, n: number) => Array.from({ length: n }, (_, i) => line(BODY, from - i * 12)).flat();
const rule = (y: number, x = 50, w = 305): PageGraphic => ({ x, y, w, h: 0 });
const text = (b: TextBlock) => b.segments.map((s) => s.text).join("");
const figuresOf = (items: PdfTextItem[], graphics: PageGraphic[]) => {
  const blocks = pageBlocks(items, 2, H, [], graphics);
  return { blocks, figures: blocks.filter((b) => b.kind === "figure"), rest: blocks.filter((b) => b.kind !== "figure").map(text).join(" ") };
};

test("a table between rules is found though its cells read like headings, and ends at its last rule", () => {
  // As in a paper whose Table 1 was shown as a caption alone, its rows running on below as text.
  const { figures, rest } = figuresOf(
    [
      ...line("Table 1: Methodological Phases", 700, { font: "bold" }),
      ...line("Phase", 685),
      ...line("1. Use Case Selection", 665, { font: "bold" }),
      ...line("Identify a domain", 665, { x: 200 }),
      ...line("2. Exploratory Stage", 645, { font: "bold" }),
      ...line("Describe the practice", 645, { x: 200 }),
      ...prose(610, 6),
    ],
    [rule(695), rule(680), rule(635)],
  );
  assert.equal(figures.length, 1);
  const r = figures[0].region!;
  assert.ok(r && Math.abs(H - r.y - r.h - 633) < 2, `its foot is at ${H - r.y - r.h}`);
  assert.ok(!/Exploratory|Identify/.test(rest));
  assert.ok(rest.includes(BODY));
});

test("a table whose caption is under it, or in the margin beside it, is found too", () => {
  const under = figuresOf([...prose(760, 4), ...line("Model", 690), ...line("0.81", 690, { x: 250 }), ...line("Table 2: Scores.", 660, { font: "bold" }), ...prose(630, 6)], [rule(702), rule(680)]);
  assert.ok(Math.abs(under.figures[0].region!.y - (H - 704)) < 2);
  assert.ok(under.rest.startsWith(BODY) && !under.rest.includes("0.81"));
  const beside = figuresOf([...prose(760, 4), ...line("Table 3 Data sets", 690, { font: "bold", size: 8 }), ...line("Surveys of staff", 675, { x: 160 }), ...prose(600, 6)], [rule(698, 160, 195), rule(640, 160, 195)]);
  assert.equal(beside.figures[0].region!.x, 156);
});

test("a figure's parts have captions of their own inside it, and a sentence about a figure is not one", () => {
  const bars = (y: number) => [0, 1, 2].map((i) => ({ x: 60 + i * 80, y, w: 40, h: 60 }));
  const { figures, rest } = figuresOf(
    [
      ...prose(760, 3),
      ...line("(a) Scores by group, in the same type as the text and as wide", 620),
      ...line("(b) Scores by week, in the same type as the text and as wide.", 530),
      ...line("Figure 4: Scores.", 510, { font: "bold" }),
      ...line("Figure 4 shows the scores of each group and of each week too", 480, { font: "bold" }),
      ...prose(460, 4),
    ],
    [...bars(640), ...bars(550)],
  );
  assert.equal(figures.length, 1);
  const r = figures[0].region!;
  assert.ok(H - r.y > 695 && H - r.y < 735, `its top is at ${H - r.y}: both parts are in it`);
  assert.ok(rest.includes("Figure 4 shows the scores"));
});

test("text between a table and the next thing with rules stays text", () => {
  const { figures, rest } = figuresOf(
    [
      ...line("Table 1: Scores", 700, { font: "bold" }),
      ...line("Model", 685),
      ...line("0.81", 665),
      ...prose(640, 15),
      ...line("Algorithm 1", 425, { font: "bold" }),
      ...line("repeat until done", 400, { font: "mono" }),
      ...prose(360, 6),
    ],
    [rule(695), rule(680), rule(655), rule(435), rule(415), rule(385)],
  );
  const r = figures[0].region!;
  assert.ok(Math.abs(H - r.y - r.h - 653) < 2, `its foot is at ${H - r.y - r.h}`);
  assert.equal(rest.split(BODY).length - 1, 21);
});

test("a lettered list above a figure is not one of its parts", () => {
  const { figures, rest } = figuresOf(
    [...line("(a) the first of the things that we asked of everyone here,", 730), ...prose(718, 10), ...line("Figure 2: Scores.", 500, { font: "bold" }), ...prose(470, 6)],
    [0, 1, 2].map((i) => ({ x: 60 + i * 80, y: 515, w: 40, h: 70 })),
  );
  assert.ok(figures[0].region!.h < 110, `${figures[0].region!.h} high`);
  assert.ok(rest.includes("(a) the first"));
  assert.equal(rest.split(BODY).length - 1, 16);
});

test("captions that open with a part or in lower case, or have a label just above them, are captions", () => {
  const bars = [0, 1, 2].map((i) => ({ x: 60 + i * 80, y: 620, w: 40, h: 60 }));
  for (const caption of ["Fig. 2 (a) Accuracy by group. (b) Loss", "Fig. 2 a Overview of the study", "Fig. 2 overview of the study"]) {
    const { figures } = figuresOf([...prose(760, 4), ...line(caption, 600, { font: "bold", size: 8 }), ...prose(570, 6)], bars);
    assert.ok(figures[0]?.region, caption);
  }
  const { figures } = figuresOf([...prose(760, 4), ...line("Control", 611, { font: "label", size: 8 }), ...line("Fig. 2: Accuracy by group", 600, { font: "bold", size: 8 }), ...prose(570, 6)], bars);
  assert.ok(figures[0]?.region, "under a label");
  assert.equal(text(figures[0]), "Fig. 2: Accuracy by group");
});

test("a caption found twice, once with nothing to show, goes back to being text", () => {
  const block = (label: string, region: TextBlock["region"], t: string): TextBlock => ({ kind: "figure", label, region, page: 1, segments: [{ text: t, marks: [] }], starts: [] });
  const at = { x: 0, y: 0, w: 10, h: 10 };
  assert.deepEqual(
    dropRepeatedCaptions([block("Table 8", at, "Table 8: Scores"), block("Table 8", null, "Table 8. It shows"), block("Table 9", null, "Table 9: Only this")]).map((b) => b.kind),
    ["figure", "paragraph", "figure"],
    "one that is found nowhere stays, and is shown with its whole page",
  );
});

test("mentions of the paper's own figures are found, and cut out of the text around them", () => {
  const labels = new Set(["Figure 1", "Figure 2", "Table 1", "Table A1"]);
  const s = "See Table 1, Fig. 2b and Figs. 1 and 2, Table A1, but not Figure 9 or the Configure 1 step.";
  const found = figureMentions(s, labels);
  assert.deepEqual(found.map((m) => [s.slice(m.start, m.end), m.label]), [["Table 1", "Table 1"], ["Fig. 2b", "Figure 2"], ["Figs. 1", "Figure 1"], ["Table A1", "Table A1"]]);
  const cut = s.indexOf("Fig. 2b");
  const pieces = splitByMentions([{ text: s.slice(0, 7) }, { text: s.slice(7, cut) }, { text: s.slice(cut, cut + 7), cite: 0 }, { text: s.slice(cut + 7) }], found);
  assert.equal(pieces.map((p) => p.text).join(""), s, "no words are lost");
  assert.deepEqual(pieces.filter((p) => p.figure).map((p) => p.text), ["Tab", "le 1", "Figs. 1", "Table A1"], "a mention set in two styles is two pieces");
  assert.ok(pieces.every((p) => p.cite === undefined || p.figure === undefined), "a citation keeps its own tap");
});

test("what a page draws: moved and clipped boxes, pictures, and no white shapes or backgrounds", () => {
  const ops = { save: 1, restore: 2, transform: 3, constructPath: 4, fill: 5, stroke: 6, clip: 7, endPath: 8, setFillRGBColor: 9, paintImageXObject: 10, paintFormXObjectBegin: 11, paintFormXObjectEnd: 12, beginGroup: 13, endGroup: 14 };
  const list: Array<[number, unknown]> = [
    [ops.setFillRGBColor, ["#eeeeee"]],
    [ops.constructPath, [ops.fill, [], [0, 0, 620, 800]]], // the page's background
    [ops.save, null],
    [ops.transform, [2, 0, 0, 2, 10, 10]],
    [ops.constructPath, [ops.stroke, [], [0, 50, 100, 50]]],
    [ops.restore, null],
    [ops.setFillRGBColor, ["#ffffff"]],
    [ops.constructPath, [ops.fill, [], [20, 20, 80, 80]]],
    [ops.save, null],
    [ops.clip, null],
    [ops.constructPath, [ops.endPath, [], [100, 100, 200, 200]]],
    [ops.transform, [400, 0, 0, 400, 50, 50]],
    [ops.paintImageXObject, ["img"]],
    [ops.restore, null],
    // A figure cropped by its box, which for a transparency group comes before the form.
    [ops.beginGroup, [{ matrix: [1, 0, 0, 1, 300, 300], bbox: [0, 0, 100, 50] }]],
    [ops.paintFormXObjectBegin, [[1, 0, 0, 1, 300, 300], null]],
    [ops.constructPath, [ops.stroke, [], [-100, -100, 250, 250]]],
    [ops.paintFormXObjectEnd, []],
    [ops.endGroup, [{}]],
    [ops.constructPath, [ops.stroke, [], [20, 500, 60, 500]]],
  ];
  const got = pageGraphics({ fnArray: list.map((l) => l[0]), argsArray: list.map((l) => l[1]) }, ops, [5, 5, 605, 795]);
  assert.deepEqual(got, [
    { x: 5, y: 105, w: 200, h: 0 },
    { x: 95, y: 95, w: 100, h: 100, image: true },
    { x: 295, y: 295, w: 100, h: 50 },
    { x: 15, y: 495, w: 40, h: 0 },
  ]);
});

test("the viewer zooms about the fingers, keeps the picture on the screen and stops at its limits", () => {
  const picture = { w: 300, h: 100 };
  const room = { w: 320, h: 600 };
  const v = zoomAt({ zoom: 1, x: 0, y: 0 }, 3, 100, 0);
  assert.deepEqual(v, { zoom: 3, x: -200, y: 0 }, "what was under the point still is");
  assert.deepEqual(boundView({ zoom: 3, x: -5000, y: 90 }, picture, room), { zoom: 3, x: -298, y: 0 }, "to its edge and no further; a side that fits is centred");
  assert.equal(zoomAt(v, 99, 0, 0).zoom, MAX_ZOOM);
  assert.equal(zoomAt(v, 0.1, 0, 0).zoom, 1);
});
