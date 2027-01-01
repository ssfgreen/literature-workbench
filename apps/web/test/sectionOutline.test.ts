// Tests for src/utils/sectionOutline.ts: a paper's headings as sections and subsections, and the place
// of a reader among them. Invented headings only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { placeIn, readingMinutes, sectionOutline, splitNumber } from "../src/utils/sectionOutline.ts";

const h = (text: string, level = 3) => ({ text, level });
const shape = (items: ReturnType<typeof sectionOutline>) => items.map((i) => `${"  ".repeat(i.depth - 1)}${i.number ? `${i.number} ` : ""}${i.title}`);

test("a heading's number is split from its title", () => {
  assert.deepEqual(splitNumber("3.2 Widgets First"), { number: "3.2", title: "Widgets First" });
  assert.deepEqual(splitNumber("4.3.3  Findings."), { number: "4.3.3", title: "Findings" });
  assert.deepEqual(splitNumber("A.1 A Template"), { number: "A.1", title: "A Template" });
  // Not numbers: a year, and the word "A".
  assert.deepEqual(splitNumber("2026 in Review"), { number: "", title: "2026 in Review" });
  assert.deepEqual(splitNumber("A Study of Widgets"), { number: "", title: "A Study of Widgets" });
});

test("numbers give the depth when every heading has the same level", () => {
  const outline = sectionOutline([
    h("A Study of Invented Widgets", 1),
    h("Ada Example", 2),
    h("Abstract"),
    h("1 Introduction"),
    h("CCS Concepts"),
    h("Keywords"),
    h("2 Related Work"),
    h("2.1 Widgets at Work"),
    h("2.2 Widgets at Home"),
    h("2.2.1 Kitchens", 4),
    h("An aside on kitchens", 4),
    h("3 Findings"),
    h("Acknowledgments"),
    h("References"),
    h("A Prompts"),
    h("A.1 A Template"),
  ]);
  assert.deepEqual(shape(outline), [
    "Abstract",
    "1 Introduction",
    "2 Related Work",
    "  2.1 Widgets at Work",
    "  2.2 Widgets at Home",
    "3 Findings",
    "Acknowledgments",
    "References",
    "A Prompts",
    "  A.1 A Template",
  ]);
  // Each subsection knows its section.
  assert.equal(outline[outline[4].section].title, "Related Work");
  assert.equal(outline[5].at, 11);
});

test("without numbers, Markdown levels place a heading by the one before it", () => {
  const outline = sectionOutline([h("The Paper", 1), h("Background", 2), h("Earlier tools", 3), h("A detail", 4), h("Method", 2), h("References", 2)]);
  assert.deepEqual(shape(outline), ["Background", "  Earlier tools", "Method", "References"]);
});

test("a closing part is a section even straight after a subsection of the same level", () => {
  const outline = sectionOutline([h("1 One"), h("1.1 Part"), h("2 Two"), h("2.1 Part"), h("Acknowledgements")]);
  assert.deepEqual(shape(outline).slice(-2), ["  2.1 Part", "Acknowledgements"]);
});

test("semantic levels: the title is left out, and a level is a depth", () => {
  const outline = sectionOutline([h("The Paper", 1), h("Introduction", 2), h("Method", 2), h("Participants", 3), h("Ages", 4), h("3.1 Numbered all the same", 2)], true);
  assert.deepEqual(shape(outline), ["Introduction", "Method", "  Participants", "  3.1 Numbered all the same"]);
});

test("semantic levels: section headings set as large as a title are kept", () => {
  const outline = sectionOutline([h("The Paper", 1), h("Introduction", 1), h("Methods", 1), h("Sampling", 3), h("Results", 1)], true);
  assert.deepEqual(shape(outline), ["Introduction", "Methods", "  Sampling", "Results"]);
});

test("where every heading has one level, a heading with no number after a deep one is still a place", () => {
  const outline = sectionOutline([h("1 One"), h("2 Two"), h("2.1 Part"), h("2.1.1 Deep"), h("A note on parts"), h("3 Three"), h("3.1 Part"), h("3.1.1 Deep"), h("Conclusion"), h("Disclosure statement")]);
  assert.deepEqual(shape(outline), ["1 One", "2 Two", "  2.1 Part", "  A note on parts", "3 Three", "  3.1 Part", "Conclusion", "Disclosure statement"]);
});

test("a numbered subsection belongs to the section of its number, whatever came between", () => {
  const outline = sectionOutline([h("1 One"), h("3 Method"), h("3.1 First"), h("NOTE TO READERS", 2), h("3.2 Second")]);
  assert.deepEqual(shape(outline), ["1 One", "3 Method", "  3.1 First", "NOTE TO READERS", "  3.2 Second"]);
  assert.equal(outline[outline[4].section].title, "Method");
});

test("a subsection with no section above it stands as a section", () => {
  assert.deepEqual(shape(sectionOutline([h("Participants", 3), h("Method", 2)], true)), ["Participants", "Method"]);
});

test("the place of a reader among the headings", () => {
  const outline = sectionOutline([h("1 One"), h("1.1 Part"), h("1.1.1 Deep", 4), h("2 Two"), h("2.1 Part")]);
  assert.deepEqual(placeIn(outline, 0), { section: -1, sub: -1 });
  assert.deepEqual(placeIn(outline, 1), { section: 0, sub: -1 });
  assert.deepEqual(placeIn(outline, 2), { section: 0, sub: 1 });
  // Past a heading too deep for the outline: still in the subsection above it.
  assert.deepEqual(placeIn(outline, 3), { section: 0, sub: 1 });
  assert.deepEqual(placeIn(outline, 4), { section: 2, sub: -1 });
  assert.deepEqual(placeIn(outline, 5), { section: 2, sub: 3 });
});

test("reading time is never under a minute", () => {
  assert.equal(readingMinutes(40), 1);
  assert.equal(readingMinutes(6 * 230 * 4), 4);
});
