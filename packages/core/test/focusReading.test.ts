import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FOCUS_LIMITS,
  anchorPassages,
  figureRanges,
  isFocusColour,
  normaliseForQuote,
  normaliseWithMap,
  pageAt,
  pageRanges,
  parseFocusInput,
  reanchorPassages,
  toReaderText,
  type FocusPassageInput,
} from "../src/focusReading.ts";

// Invented text throughout: no real paper.

/** The regular expression version that lived in packages/cli/src/sealed.ts before it moved here. */
function oldNormaliseForQuote(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/(\w)-\s*\n\s*(\w)/g, "$1$2")
    .replace(/[*_`]/g, "")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const MD = `---
title: 'Example Paper'
pages: 3
---

<!-- page 1 -->

# A Study of Widget Recall

## 1 Introduction

People often store reminders in **external** devices. We define *widget recall* as the share of widgets named after a delay.
Our main finding is that ofﬂoading reduces recall when the device is re-
moved without warning.

<!-- figure p.1 | diagram | PDF text layer -->
**[Figure content, p. 1 (diagram, PDF text layer)]**

\`\`\`text
BOX    ARROW    BOX
label  label    label
\`\`\`

<!-- page 2 -->

## 2 Method

Earlier work found that “saving” a list lowers effort (Smith et al., 2019). We ran a study with forty
<!-- page 3 -->
participants who sorted cards.

<!-- figure p.3 | table | OCR -->
**[Figure content, p. 3 (table, OCR)]**

| Group | Recall |
|---|---|
| Device kept | 0.82 |

Our main finding is that ofﬂoading reduces recall when the device is removed without warning.
`;

const reader = toReaderText(MD);
const T = reader.text;

test("toReaderText drops the front matter and diagram bodies, keeps tables, counts pages and is idempotent", () => {
  assert.ok(!T.includes("title: 'Example Paper'"));
  assert.ok(T.startsWith("<!-- page 1 -->"));
  assert.ok(!T.includes("BOX    ARROW"));
  assert.ok(T.includes("*[Figure on p. 1: text omitted]*"));
  assert.ok(T.includes("<!-- figure p.3 | table | OCR -->"));
  assert.ok(T.includes("| Device kept | 0.82 |"));
  assert.equal(reader.pages, 3);
  assert.equal(reader.figuresDropped, 1);
  assert.deepEqual(toReaderText(T), { ...reader, figuresDropped: 0 });
  assert.equal(toReaderText("a\r\nb\rc").text, "a\nb\nc");
});

test("pageRanges, pageAt and figureRanges", () => {
  const pages = pageRanges(T);
  assert.deepEqual(pages.map((p) => p.page), [1, 2, 3]);
  assert.equal(pages[0].start, 0);
  assert.equal(pages[2].end, T.length);
  assert.equal(pageAt(T, T.indexOf("Method")), 2);
  assert.equal(pageAt(T, T.indexOf("participants")), 3);
  assert.equal(pageAt("no markers", 3), null);
  const figs = figureRanges(T);
  assert.equal(figs.length, 1);
  assert.equal(figs[0].page, 3);
  assert.ok(T.slice(figs[0].start, figs[0].end).startsWith("<!-- figure p.3"));
  assert.ok(T.slice(figs[0].start, figs[0].end).endsWith("| Device kept | 0.82 |"));
});

test("normaliseWithMap gives the old regular expression result, and its offsets slice back to the source", () => {
  const fixtures = [
    MD,
    T,
    "Plain words.",
    "  Leading and trailing   space\t\n",
    "The ﬁrst “quoted” and ‘single’ — dashes – and − minus",
    "A hyphen-\n  ated word and a dash -\n not joined",
    "a-\nb-\nc chained",
    "**bold** _under_ `code` <sup>1</sup> <br/> tags",
    "Comment <!-- page 4 --> in the middle",
    "co-\n<br>op and co-\n*op*",
    "Ｆｕｌｌ ｗｉｄｔｈ and e\u0301 combining",
    "Unclosed <!-- comment and < not a tag",
    "",
  ];
  for (const f of fixtures) {
    const n = normaliseWithMap(f);
    assert.equal(n.text, oldNormaliseForQuote(f), JSON.stringify(f));
    assert.equal(normaliseForQuote(f), n.text);
    assert.equal(n.starts.length, n.text.length);
    assert.equal(n.ends.length, n.text.length);
    for (let i = 0; i < n.text.length; i++) {
      assert.ok(n.starts[i] < n.ends[i] && n.ends[i] <= f.length);
      if (i) assert.ok(n.starts[i] >= n.starts[i - 1]);
    }
  }
  const src = "Some **Bold** words";
  const n = normaliseWithMap(src);
  const at = n.text.indexOf("bold");
  assert.equal(src.slice(n.starts[at], n.ends[at + 3]), "Bold");
});

const P = (quote: string, colour = "yellow", extra: Partial<FocusPassageInput> = {}): FocusPassageInput => ({ quote, colour, ...extra });

test("anchoring across a line-end hyphen, a ligature, curly quotes, emphasis and a page marker", () => {
  const r = anchorPassages(T, [
    P("offloading reduces recall when the device is removed", "yellow", { page: 1 }),
    P("We define widget recall as the share of widgets named after a delay.", "orange"),
    P(`Earlier work found that "saving" a list lowers effort (Smith et al., 2019).`, "blue"),
    P("We ran a study with forty participants who sorted cards.", "yellow"),
  ]);
  assert.deepEqual(r.dropped, []);
  assert.equal(r.anchored.length, 4);
  for (const a of r.anchored) assert.equal(T.slice(a.start, a.end), a.quote);
  assert.deepEqual(r.anchored.map((a) => a.seq), [0, 1, 2, 3]);
  const [def, claim, cite, method] = r.anchored;
  assert.equal(def.colour, "orange");
  assert.ok(def.quote.startsWith("We define *widget recall*"));
  assert.ok(claim.quote.includes("re-\nmoved"));
  assert.equal(claim.page, 1);
  assert.ok(cite.quote.includes("“saving”"));
  assert.ok(method.quote.includes("<!-- page 3 -->"));
  assert.equal(method.page, 2);
});

test("the page hint chooses between two occurrences", () => {
  const q = "Our main finding is that offloading reduces recall";
  const on3 = anchorPassages(T, [P(q, "yellow", { page: 3 })]).anchored[0];
  const on1 = anchorPassages(T, [P(q, "yellow", { page: 1 })]).anchored[0];
  assert.equal(on3.page, 3);
  assert.equal(on1.page, 1);
  assert.ok(on3.start > on1.start);
  const none = anchorPassages(T, [P(q)]).anchored[0];
  assert.equal(none.start, on1.start);
});

test("each drop reason", () => {
  const r = anchorPassages(T, [
    P("We define widget recall as the share", "green"),
    P("short one"),
    P("This sentence is nowhere in the paper at all."),
    P("We define widget recall as the share of widgets", "orange"),
    P("widget recall as the share of widgets named", "yellow"),
    P("Device kept | 0.82", "yellow"),
    P("x".repeat(20)),
  ]);
  assert.deepEqual(
    r.dropped.map((d) => [d.index, d.reason]),
    [
      [0, "bad_colour"],
      [1, "too_short"],
      [2, "not_found"],
      [4, "overlap"],
      [5, "in_figure"],
      [6, "not_found"],
    ]
  );
  const long = "word ".repeat(300).trim() + ".";
  const r2 = anchorPassages(`<!-- page 1 -->\n\n${long}\n`, [P(long)]);
  assert.deepEqual(r2.dropped.map((d) => d.reason), ["too_long"]);
  assert.ok(r.dropped.every((d) => d.quote.length <= 80));
});

test("a short purple quote is accepted only on a heading line", () => {
  const r = anchorPassages(T, [P("2 Method", "purple")]);
  assert.equal(r.anchored.length, 1);
  assert.equal(r.anchored[0].quote, "2 Method");
  // The heading text without its section number is a heading line too.
  const bare = anchorPassages("Prose first.\n\n## **3.1 Results**\n\nMore prose.\n", [P("Results", "purple")]);
  assert.equal(bare.anchored.length, 1);
  assert.equal(bare.anchored[0].quote, "Results");
  const body = anchorPassages("Some text about a Method here.\n", [P("Method", "purple")]);
  assert.deepEqual(body.dropped.map((d) => d.reason), ["too_short"]);
  const yellow = anchorPassages(T, [P("2 Method", "yellow")]);
  assert.deepEqual(yellow.dropped.map((d) => d.reason), ["too_short"]);
});

test("a purple quote prefers the heading line to the same words earlier in the prose", () => {
  const text = "<!-- page 1 -->\n\nIn this introduction we set out the problem.\n\n## Introduction\n\nBody text.\n";
  const r = anchorPassages(text, [P("Introduction", "purple", { page: 1 })]);
  assert.equal(r.anchored.length, 1);
  assert.equal(r.anchored[0].start, text.indexOf("## Introduction") + 3);
});

test("a stray < in the text does not swallow the text up to the next >", () => {
  const text = "We keep trials where n<k holds.\n\nParticipants completed twelve sessions over four weeks.\n\nThe effect held (p > .05 was not seen).\n";
  assert.ok(normaliseForQuote(text).includes("participants completed twelve sessions"));
  const r = anchorPassages(text, [P("Participants completed twelve sessions over four weeks.", "yellow")]);
  assert.equal(r.anchored.length, 1);
  assert.equal(r.anchored[0].quote, "Participants completed twelve sessions over four weeks.");
  // Real tags still count as markup.
  assert.equal(normaliseForQuote("x<sup>2</sup> and <a href=\"https://example.org\">a link</a>"), "x 2 and a link");
});

test("why is cut and blank why becomes null; coverage counts only non-purple passages", () => {
  const r = anchorPassages(T, [
    P("A Study of Widget Recall", "purple", { why: "   " }),
    P("People often store reminders in external devices.", "yellow", { why: "w".repeat(300) }),
  ]);
  assert.equal(r.anchored[0].why, null);
  assert.equal(r.anchored[1].why?.length, FOCUS_LIMITS.maxWhy);
  assert.equal(r.anchored[1].quote, "People often store reminders in **external** devices.");
  assert.equal(r.coverage, r.anchored[1].quote.length / T.length);
});

test("reanchorPassages keeps passages after an insertion earlier in the text and drops lost ones", () => {
  const first = anchorPassages(T, [
    P("Our main finding is that offloading reduces recall", "yellow", { page: 3 }),
    P("We ran a study with forty participants", "yellow"),
  ]).anchored;
  const changed = T.replace("## 1 Introduction", "## 1 Introduction\n\nAn inserted paragraph.").replace("We ran a study", "We ran an experiment");
  const r = reanchorPassages(changed, first);
  assert.equal(r.anchored.length, 1);
  assert.equal(r.anchored[0].page, 3);
  const finding = first.find((a) => a.page === 3)!;
  assert.equal(r.anchored[0].start, finding.start + "\n\nAn inserted paragraph.".length + "an experiment".length - "a study".length);
  assert.equal(changed.slice(r.anchored[0].start, r.anchored[0].end), r.anchored[0].quote);
  assert.deepEqual(r.dropped.map((d) => [d.index, d.reason]), [[0, "not_found"]]);
});

test("parseFocusInput", () => {
  assert.equal(parseFocusInput([]).ok, false);
  assert.equal(parseFocusInput({ schema_version: 2, passages: [] }).ok, false);
  assert.equal(parseFocusInput({ schema_version: 1, passages: [{ quote: 3, colour: "yellow" }] }).ok, false);
  const tooMany = Array.from({ length: FOCUS_LIMITS.maxPassages + 1 }, () => ({ quote: "a quote of some length", colour: "yellow" }));
  assert.equal(parseFocusInput({ schema_version: 1, passages: tooMany }).ok, false);
  const ok = parseFocusInput({ schema_version: 1, paper_id: "p1", model: "m", passages: [{ quote: "q", colour: "pink", page: 2.5, why: "w" }] });
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual(ok.input.passages, [{ quote: "q", colour: "pink", why: "w" }]);
  assert.ok(isFocusColour("blue"));
  assert.ok(!isFocusColour("green"));
});
