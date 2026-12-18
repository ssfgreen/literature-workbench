// Focus reading in the PDF reader: agent passages (quoted from the reader text) placed on a PDF's text
// items as PdfPane highlights (src/utils/agentPassages.ts). Invented text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentId,
  anchorsFor,
  dropLeadingAbstract,
  pageOrder,
  passagePieces,
  placePassages,
  plainQuote,
  seqOfAgentId,
} from "../src/utils/agentPassages.ts";
import type { PdfTextItem } from "../src/utils/learnAnchors.ts";
import type { FocusHighlight } from "../src/utils/readerBlocks.ts";

const item = (str: string, y: number): PdfTextItem => ({ str, transform: [10, 0, 0, 10, 50, y], width: str.length * 5, height: 10, hasEOL: true });
const lines = (...l: string[]) => l.map((s, i) => item(s, 700 - i * 12));

const passage = (seq: number, quote: string, page: number | null, colour: FocusHighlight["colour"] = "yellow"): FocusHighlight => ({
  seq,
  start: seq * 100,
  end: seq * 100 + quote.length,
  colour,
  quote,
  why: "States a claim.",
  page,
});

const colourOf = (h: FocusHighlight) => `#${h.colour}`;

// Three invented pages.
const pages: PdfTextItem[][] = [
  lines("1 Introduction", "Paper gardens are a small cooperative game for two play-", "ers, invented for this test."),
  lines("2 Method", "We define a sprout as any tile placed next to a pond.", "Turns alternate until the board is full."),
  lines("3 Results", "Players who placed ponds early won more often than", "those who waited, across every board size we tried.", "Smith (2020) reported a similar effect for card games."),
];

test("reader text markup is not part of a passage's words", () => {
  assert.equal(plainQuote("A **bold** claim<sup>3</sup> about [ponds](https://example.org/x) <!-- figure p.2 | table | ocr -->here"), "A **bold** claim 3 about [ponds] here");
});

test("a passage is cut at the page markers inside it, each piece with its page", () => {
  const h = passage(0, "players, invented for this test.\n\n<!-- page 2 -->\n\n## 2 Method", 1);
  assert.deepEqual(passagePieces(h), [
    { page: 1, text: "players, invented for this test." },
    { page: 2, text: "## 2 Method" },
  ]);
});

test("a passage without a page takes it from the reader text's page markers", () => {
  const body = "<!-- page 1 -->\nIntro text.\n<!-- page 2 -->\nWe define a sprout as any tile placed next to a pond.";
  const quote = "We define a sprout as any tile placed next to a pond.";
  const h = { quote, page: null, start: body.indexOf(quote) };
  assert.equal(passagePieces(h, body)[0].page, 2);
});

test("long passages are also tried by their first and last words, then their first words", () => {
  assert.deepEqual(anchorsFor("short quote"), [{ from: "short quote" }]);
  const long = "Players who placed ponds early won more often than those who waited, across every board size we tried in the study.";
  const tries = anchorsFor(long);
  assert.equal(tries.length, 3);
  assert.equal(tries[0].from, long);
  assert.ok(long.startsWith(tries[1].from) && tries[1].to && long.endsWith(tries[1].to));
  assert.equal(tries[2].from, tries[1].from);
  assert.equal(tries[2].to, undefined);
});

test("pages are tried from the hint outwards, then all of them", () => {
  assert.deepEqual(pageOrder(3, 5), [3, 2, 4, 1, 5]);
  assert.deepEqual(pageOrder(1, 3), [1, 2, 3]);
  assert.deepEqual(pageOrder(null, 3), [1, 2, 3]);
  assert.deepEqual(pageOrder(9, 2), [1, 2]);
  assert.deepEqual(pageOrder(3, 5, true), [3, 2, 4]);
});

test("a short passage is looked for only on its page and the ones beside it", () => {
  // "Results" is on page 3; a heading said to be on page 1 is not taken from two pages away.
  const far = placePassages([passage(0, "## 3 Results", 1, "purple")], pages, { colourOf });
  assert.equal(far.placed, 0);
  const near = placePassages([passage(0, "## 3 Results", 2, "purple")], pages, { colourOf });
  assert.deepEqual(near.highlights.map((h) => h.page), [3]);
});

test("a long passage across a page break the reader text did not have is placed on both pages", () => {
  const split = [
    lines("Intro.", "Players who placed ponds early in the game won more often than"),
    lines("those who waited for sprouts, across every board size that we tried.", "Next part."),
  ];
  const q = "Players who placed ponds early in the game won more often than those who waited for sprouts, across every board size that we tried.";
  const got = placePassages([passage(3, q, 1)], split, { colourOf });
  assert.deepEqual(
    got.highlights.map((h) => [h.id, h.page]),
    [
      ["agent:3", 1],
      ["agent:3:1", 2],
    ],
  );
  assert.equal(got.placed, 1);
});

test("a passage on its page is placed there, across a hyphenated line break", () => {
  const got = placePassages([passage(4, "Paper gardens are a small cooperative game for two players, invented for this test.", 1)], pages, { colourOf });
  assert.equal(got.placed, 1);
  assert.equal(got.total, 1);
  assert.deepEqual(got.highlights[0], {
    id: "agent:4",
    page: 1,
    from: "Paper gardens are a small cooperative game for two players, invented for this test.",
    colour: "#yellow",
    label: undefined,
  });
});

test("a passage with the wrong page is found on a neighbouring page, then anywhere", () => {
  const got = placePassages(
    [passage(0, "We define a sprout as any tile placed next to a pond.", 1, "orange"), passage(1, "Smith (2020) reported a similar effect for card games.", 1, "blue")],
    pages,
    { colourOf, labelOf: (h) => h.colour },
  );
  assert.deepEqual(
    got.highlights.map((h) => [h.id, h.page, h.label]),
    [
      ["agent:0", 2, "orange"],
      ["agent:1", 3, "blue"],
    ],
  );
  assert.equal(got.placed, 2);
});

test("a long passage changed in the middle is placed by its first and last words", () => {
  // The PDF has a running head inside the sentence that the reader text does not.
  const pdf = [lines("Players who placed ponds early won more often than", "PAPER GARDENS 3", "those who waited, across every board size we tried.")];
  const q = "Players who placed ponds early won more often than those who waited, across every board size we tried.";
  const got = placePassages([passage(2, q, 1)], pdf, { colourOf });
  assert.equal(got.placed, 1);
  assert.ok(got.highlights[0].to, "placed by its ends");
});

test("a passage split by a page marker gives one highlight per page", () => {
  const q = "players, invented for this test.\n\n<!-- page 2 -->\n\n## 2 Method";
  const got = placePassages([passage(7, q, 1, "purple")], pages, { colourOf });
  assert.deepEqual(
    got.highlights.map((h) => [h.id, h.page]),
    [
      ["agent:7", 1],
      ["agent:7:1", 2],
    ],
  );
  assert.equal(got.placed, 1);
  assert.equal(seqOfAgentId("agent:7:1"), 7);
  assert.equal(seqOfAgentId(agentId(7)), 7);
  assert.equal(seqOfAgentId("mark-1"), null);
});

test("passages not in the PDF are counted as missing, and pages not read yet are skipped", () => {
  const got = placePassages(
    [passage(0, "A sentence that this paper does not contain anywhere.", 2), passage(1, "Turns alternate until the board is full.", 2)],
    [pages[0], undefined, pages[2]],
    { colourOf },
  );
  assert.equal(got.placed, 0);
  assert.deepEqual(got.missing, [0, 1]);
  const all = placePassages([passage(1, "Turns alternate until the board is full.", 2)], pages, { colourOf });
  assert.deepEqual(all.missing, []);
});

const block = (kind: "heading" | "paragraph" | "figure", page: number, text: string) => ({ kind, page, segments: [{ text, marks: [] }], starts: [] });
const ABSTRACT = "Paper gardens are a small cooperative game. We report how forty invented players placed ponds and sprouts, and find that early ponds win more often.";

test("the text's own abstract is left out when the owner's abstract is shown above it", () => {
  const blocks = [
    block("heading", 1, "Paper Gardens"),
    block("heading", 1, "Abstract"),
    block("paragraph", 1, "Paper gardens are a small cooperative game. We report how forty invented players placed ponds and sprouts,"),
    block("paragraph", 1, "and find that early ponds win more often."),
    block("heading", 1, "1 Introduction"),
    block("paragraph", 1, "Games about gardens are common."),
  ];
  assert.deepEqual(
    dropLeadingAbstract(blocks, ABSTRACT).map((b) => b.segments[0].text),
    ["Paper Gardens", "1 Introduction", "Games about gardens are common."],
  );
});

test("an abstract run into its heading word is left out too", () => {
  const blocks = [block("paragraph", 1, `Abstract. ${ABSTRACT}`), block("paragraph", 1, "Games about gardens are common.")];
  assert.deepEqual(dropLeadingAbstract(blocks, ABSTRACT).map((b) => b.segments[0].text), ["Games about gardens are common."]);
});

test("text run into the end of the abstract's paragraph is kept", () => {
  const blocks = [
    block("paragraph", 1, `Abstract ${ABSTRACT} Keywords: games, gardens.`),
    block("paragraph", 1, "Games about gardens are common."),
  ];
  assert.deepEqual(dropLeadingAbstract(blocks, ABSTRACT).map((b) => b.segments.map((s) => s.text).join("")), [
    "Keywords: games, gardens.",
    "Games about gardens are common.",
  ]);
});

test("the text is kept whole when it does not clearly start with the abstract", () => {
  const blocks = [block("heading", 1, "Abstract"), block("paragraph", 1, "A different summary of some other paper about card games and their rules."), block("paragraph", 1, "Games about gardens are common.")];
  assert.equal(dropLeadingAbstract(blocks, ABSTRACT), blocks);
  // Only a sentence of the abstract appears: not enough to call it the abstract.
  const part = [block("paragraph", 1, "Paper gardens are a small cooperative game."), block("paragraph", 1, "Games about gardens are common.")];
  assert.equal(dropLeadingAbstract(part, ABSTRACT), part);
  // Past the second page nothing is dropped.
  const late = [block("paragraph", 3, ABSTRACT)];
  assert.equal(dropLeadingAbstract(late, ABSTRACT), late);
  assert.equal(dropLeadingAbstract(blocks, "Too short."), blocks);
});
