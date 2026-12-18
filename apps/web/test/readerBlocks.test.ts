// Tests for src/utils/readerBlocks.ts: the reader text of a paper parsed into blocks and runs that keep
// their offsets, and runs cut at the agent's highlights. Invented text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cutRuns, parseReaderBlocks, runsOf, safeHref, type Block, type FocusHighlight, type Run } from "../src/utils/readerBlocks.ts";

const TEXT = [
  "<!-- page 1 -->",
  "# A Study of Invented Widgets",
  "",
  "We ask whether **widgets help** people *remember* things. Our main",
  "claim is that they do, at least `sometimes`.",
  "",
  "## 1 Background",
  "",
  "- Widgets were first described by Example & Sample (2001).",
  "- A second item with H<sub>2</sub>O and x<sup>2</sup>.",
  "1. A numbered item.",
  "",
  "> A quoted line that",
  "> goes on to a second line.",
  "",
  "<!-- page 2 -->",
  "",
  "| Group | Score |",
  "|---|---|",
  "| A | 1.5 |",
  "| B | 2.0 |",
  "",
  "<!-- figure p.2 | table | ocr -->",
  "**[Figure content p. 2: Table 1, invented scores]**",
  "",
  "Row one 12",
  "",
  "*[Figure on p. 2: text omitted]*",
  "",
  "An unmatched *star and a snake_case_name stay readable. See [the site](https://example.org) and [bad](javascript:alert(1)).",
  "",
  "```",
  "code line",
  "```",
].join("\n");

const blocks = parseReaderBlocks(TEXT);
const kinds = (bs: Block[]) => bs.map((b) => b.kind);
const shown = (runs: Run[]) => runs.map((r) => r.text).join("");

test("parses each block kind", () => {
  assert.deepEqual(kinds(blocks), [
    "page",
    "heading",
    "paragraph",
    "heading",
    "list_item",
    "list_item",
    "list_item",
    "quote",
    "page",
    "table",
    "figure",
    "figure",
    "paragraph",
    "code",
  ]);
  const h1 = blocks[1] as Extract<Block, { kind: "heading" }>;
  assert.equal(h1.level, 1);
  assert.equal(shown(h1.runs), "A Study of Invented Widgets");
  assert.equal((blocks[0] as Extract<Block, { kind: "page" }>).page, 1);
  assert.equal((blocks[6] as Extract<Block, { kind: "list_item" }>).ordered, true);
  assert.equal((blocks[4] as Extract<Block, { kind: "list_item" }>).ordered, false);
});

test("inline marks are taken out of the shown text and a line break is a space", () => {
  const p = blocks[2] as Extract<Block, { kind: "paragraph" }>;
  assert.equal(shown(p.runs), "We ask whether widgets help people remember things. Our main claim is that they do, at least sometimes.");
  assert.deepEqual(p.runs.find((r) => r.text === "widgets help")?.marks, ["strong"]);
  assert.deepEqual(p.runs.find((r) => r.text === "remember")?.marks, ["em"]);
  assert.deepEqual(p.runs.find((r) => r.text === "sometimes")?.marks, ["code"]);
  const item = blocks[5] as Extract<Block, { kind: "list_item" }>;
  assert.deepEqual(item.runs.find((r) => r.text === "2" && r.marks.includes("sub"))?.marks, ["sub"]);
  assert.deepEqual(item.runs.find((r) => r.text === "2" && r.marks.includes("sup"))?.marks, ["sup"]);
});

test("run offsets slice back to the shown text", () => {
  for (const b of blocks) {
    for (const r of runsOf(b)) {
      if (r.text.length !== r.end - r.start) continue; // an entity or a line gap
      assert.equal(TEXT.slice(r.start, r.end).replace(/\n/g, " "), r.text, `run ${JSON.stringify(r)}`);
    }
  }
});

test("the quote block joins its lines without the markers", () => {
  const q = blocks[7] as Extract<Block, { kind: "quote" }>;
  assert.equal(shown(q.runs), "A quoted line that goes on to a second line.");
});

test("tables keep their rows and cells, without the separator row", () => {
  const t = blocks[9] as Extract<Block, { kind: "table" }>;
  assert.equal(t.rows.length, 3);
  assert.deepEqual(
    t.rows.map((row) => row.map(shown)),
    [
      ["Group", "Score"],
      ["A", "1.5"],
      ["B", "2.0"],
    ]
  );
});

test("figure blocks carry their caption, page and body; an omitted figure is a figure with no body", () => {
  const f = blocks[10] as Extract<Block, { kind: "figure" }>;
  assert.equal(f.page, 2);
  assert.match(f.label, /Table 1, invented scores/);
  assert.deepEqual(kinds(f.inner), ["paragraph"]);
  assert.equal(TEXT.slice(f.start, f.end).split("\n").pop(), "Row one 12");
  const o = blocks[11] as Extract<Block, { kind: "figure" }>;
  assert.equal(o.page, 2);
  assert.deepEqual(o.inner, []);
});

test("unmatched markers are dropped, words with underscores and unsafe links stay text", () => {
  const p = blocks[12] as Extract<Block, { kind: "paragraph" }>;
  assert.equal(shown(p.runs), "An unmatched star and a snake_case_name stay readable. See the site and bad.");
  assert.equal(p.runs.find((r) => r.text === "the site")?.href, "https://example.org");
  assert.equal(p.runs.find((r) => r.text === "bad")?.href, undefined);
  assert.equal(safeHref("doi:10.1234/abc"), "https://doi.org/10.1234/abc");
  assert.equal(safeHref("mailto:someone@example.org"), "mailto:someone@example.org");
  assert.equal(safeHref("javascript:alert(1)"), null);
});

test("entities are decoded, unknown tags are text, other comments are skipped", () => {
  const bs = parseReaderBlocks("Fish &amp; chips <span>raw</span> <!-- a note --> end.");
  const p = bs[0] as Extract<Block, { kind: "paragraph" }>;
  assert.equal(shown(p.runs), "Fish & chips <span>raw</span>  end.");
});

test("odd input never throws", () => {
  for (const s of ["", "\n\n", "**", "| one row", "```\nunclosed", "<!-- figure p.1 | table | x -->", "> ", "# ", "[x](", "&#xFFFFFFF;", "<sup>"]) {
    assert.doesNotThrow(() => parseReaderBlocks(s), s);
  }
});

const hl = (seq: number, start: number, end: number, colour: FocusHighlight["colour"] = "yellow"): FocusHighlight => ({
  seq,
  start,
  end,
  colour,
  quote: TEXT.slice(start, end),
  why: null,
  page: 1,
});

test("cutRuns splits at highlight boundaries across nested emphasis", () => {
  const p = blocks[2] as Extract<Block, { kind: "paragraph" }>;
  // From inside "widgets help" (strong) to the end of "remember" (em).
  const start = TEXT.indexOf("help");
  const end = TEXT.indexOf("remember") + "remember".length;
  const pieces = cutRuns(p.runs, [hl(0, start, end)]);
  const inside = pieces.filter((x) => x.hl).map((x) => x.text).join("");
  assert.equal(inside, "help people remember");
  assert.equal(pieces.filter((x) => x.first).length, 1);
  assert.equal(pieces.find((x) => x.first)?.text, "help");
  assert.equal(pieces.map((x) => x.text).join(""), shown(p.runs));
});

test("cutRuns over a block boundary: the passage starts in one block and goes on in the next", () => {
  const start = TEXT.indexOf("Our main");
  const end = TEXT.indexOf("Background") + "Background".length;
  const h = hl(3, start, end);
  const a = cutRuns((blocks[2] as Extract<Block, { kind: "paragraph" }>).runs, [h]);
  const b = cutRuns((blocks[3] as Extract<Block, { kind: "heading" }>).runs, [h]);
  assert.equal(a.filter((x) => x.first).length, 1);
  assert.equal(b.filter((x) => x.first).length, 0);
  assert.equal(b.every((x) => x.hl?.seq === 3), true);
});

test("no highlight inside a hidden colour", () => {
  const p = blocks[2] as Extract<Block, { kind: "paragraph" }>;
  const start = TEXT.indexOf("We ask");
  const pieces = cutRuns(p.runs, [hl(0, start, start + 6, "blue")], new Set(["blue"]));
  assert.equal(pieces.some((x) => x.hl), false);
});
