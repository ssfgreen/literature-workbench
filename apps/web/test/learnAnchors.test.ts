// The Learn view's passage anchoring (src/utils/learnAnchors.ts) and the shape of the course it reads
// (public/learn/course.json). The passages themselves are checked against the PDFs by
// scripts/check-learn-anchors.mjs, which needs the papers and so is not run here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findRange, rangeRects, rangeText, squash, type PdfTextItem } from "../src/utils/learnAnchors.ts";

const item = (str: string, x: number, y: number, hasEOL = false): PdfTextItem => ({ str, transform: [10, 0, 0, 10, x, y], width: str.length * 5, height: 10, hasEOL });
// Two lines, the first ending in a word broken by a hyphen, with a ligature and curly quotes.
const page: PdfTextItem[] = [
  item("Our ﬁndings reveal the moti-", 50, 700, true),
  item("vations driving “adoption”,", 50, 688, true),
  item("and the factors underlying resistance.", 50, 676, true),
];

test("squash keeps letters and digits only, so ligatures, quotes, hyphens and case do not matter", () => {
  assert.equal(squash("Our ﬁndings: “Adoption” (n = 22)"), "ourfindingsadoptionn22");
});

test("a passage is found from its first words to its last, across line breaks and a broken word", () => {
  const range = findRange(page, { from: "findings reveal the motivations", to: "underlying resistance." });
  assert.ok(range);
  assert.equal(range.start.item, 0);
  assert.equal(range.end.item, 2);
  assert.equal(rangeText(page, range), "ﬁndings reveal the motivations driving “adoption”, and the factors underlying resistance.");
  assert.equal(findRange(page, { from: "driving adoption" })?.start.item, 1, "from alone marks just those words");
});

test("a few words (a heading) are found where they stand alone, not inside a word or the prose before", () => {
  const p = [
    item("Our methodology follows the method of earlier", 50, 700, true),
    item("work, which this section describes.", 50, 688, true),
    item("3 Method", 50, 660, true),
    item("We asked twelve invented teachers.", 50, 640, true),
  ];
  assert.equal(findRange(p, { from: "Method" })?.start.item, 2, "the heading, not methodology or the method");
  assert.equal(findRange(p, { from: "method of earlier" })?.start.item, 0, "words found once are found where they are");
});

test("a passage that is not on the page, or whose end comes before its start, is not found", () => {
  assert.equal(findRange(page, { from: "not in the text" }), null);
  assert.equal(findRange(page, { from: "factors underlying", to: "findings reveal" }), null);
  assert.equal(findRange(page, { from: "" }), null);
});

test("the highlight has one rectangle per line, cut to the passage at each end", () => {
  const range = findRange(page, { from: "reveal", to: "the factors" })!;
  const rects = rangeRects(page, range);
  assert.equal(rects.length, 3);
  assert.ok(rects[0].x > 50, "starts part way along the first line");
  assert.equal(rects[1].x, 50);
  assert.ok(rects[2].w < page[2].width, "stops part way along the last line");
  assert.ok(rects.every((r) => r.w > 0 && r.h > 0));
});

const course = JSON.parse(readFileSync(new URL("../public/learn/course.json", import.meta.url), "utf8"));

test("the course has two guided lessons then a solo one, and every step is a known move with passages to read", () => {
  assert.deepEqual(course.lessons.map((l: any) => l.mode), ["guided", "guided", "solo"]);
  const moves = new Set(course.method.map((m: any) => m.id));
  const lessonIds = new Set<string>();
  for (const lesson of course.lessons) {
    assert.match(lesson.id, /^[a-z0-9][a-z0-9-]{0,63}$/);
    assert.ok(!lessonIds.has(lesson.id));
    lessonIds.add(lesson.id);
    assert.ok(lesson.doi && lesson.title && lesson.citation);
    assert.deepEqual(lesson.steps.map((s: any) => s.id), course.method.map((m: any) => m.id), `${lesson.id} follows the moves in order`);
    for (const step of lesson.steps) {
      assert.ok(moves.has(step.id));
      assert.ok(step.write && step.key_points?.length, `${lesson.id}/${step.id} says what to write, and what a good note holds`);
      // The solo lesson gives the question only: where to read is for the reader to work out.
      assert.equal(Boolean(step.read && step.look_for?.length), lesson.mode === "guided", `${lesson.id}/${step.id} reading guidance`);
      for (const p of step.passages) {
        assert.ok(Number.isInteger(p.page) && p.page > 0 && p.label && squash(p.from).length >= 8, `${lesson.id}/${step.id} passage "${p.label}"`);
      }
      if (lesson.mode === "solo") assert.equal(step.example, undefined, "no worked example in the solo lesson");
    }
  }
});

test("worked examples fade: every step in the first lesson, fewer in the second", () => {
  const withExample = (i: number) => course.lessons[i].steps.filter((s: any) => s.example).length;
  assert.equal(withExample(0), course.lessons[0].steps.length);
  assert.ok(withExample(1) > 0 && withExample(1) < withExample(0));
});

test("the course's own prose has no dashes used as punctuation", () => {
  const strip = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => !["from", "to", "title", "venue"].includes(k)).map(([k, x]) => [k, strip(x)])) : v;
  assert.doesNotMatch(JSON.stringify(strip(course)), /[–—]|--/);
});
