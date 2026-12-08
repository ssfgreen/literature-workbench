// Author identity: parsing name strings and resolving them into people (src/utils/authorIdentity.ts). No browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PaperNode } from "../src/types.ts";
import { authorIndexOf, parseAuthorName, resolveAuthorId } from "../src/utils/authorIdentity.ts";

let seq = 0;
export const work = (authors: string[], o: Partial<PaperNode> = {}): PaperNode =>
  ({
    id: `w${++seq}`,
    work_type: "article",
    title: `Work ${seq}`,
    authors,
    year: 2020,
    discipline: "HCI",
    version_status: "",
    read_depth: "abstract_only",
    reading_tier: "unscreened",
    lenses: [],
    tags: [],
    card: null,
    ...o,
  }) as PaperNode;

test("parseAuthorName handles accents, inverted names, suffixes and particles", () => {
  assert.deepEqual(parseAuthorName("Dragan Gašević"), { surname: "gasevic", first: "dragan", mids: [] });
  assert.deepEqual(parseAuthorName("Holmes, W.)"), { surname: "holmes", first: "w", mids: [] });
  assert.deepEqual(parseAuthorName("Martin Luther King Jr."), { surname: "king", first: "martin", mids: ["l"] });
  assert.deepEqual(parseAuthorName("Hewa Majeed Zangana, Editor"), { surname: "zangana", first: "hewa", mids: ["m"] });
  assert.deepEqual(parseAuthorName("Wil van der Aalst"), { surname: "van der aalst", first: "wil", mids: [] });
  assert.deepEqual(parseAuthorName("Gwo-Jen Hwang"), { surname: "hwang", first: "gwo", mids: ["j"] });
  assert.deepEqual(parseAuthorName("Jean-Paul Smith-Jones"), { surname: "smith jones", first: "jean", mids: ["p"] });
  assert.deepEqual(parseAuthorName("Weld"), { surname: "weld", first: "", mids: [] });
  assert.deepEqual(parseAuthorName("Søren Kierkegaard"), { surname: "kierkegaard", first: "soren", mids: [] });
  assert.deepEqual(parseAuthorName("Fabrizio Dell'Acqua"), { surname: "dellacqua", first: "fabrizio", mids: [] });
  assert.deepEqual(parseAuthorName("Alex Example"), { surname: "example", first: "alex", mids: [] });
  assert.deepEqual(parseAuthorName("Alex Example", { "example|alex": "alexander" }), {
    surname: "example",
    first: "alexander",
    mids: [],
  });
});

test("parseAuthorName returns null for non Latin names, lists and long strings", () => {
  assert.equal(parseAuthorName("Елена Викторовна Тихонова"), null);
  assert.equal(parseAuthorName("Yang, Wu, Blodgett, Madaio"), null);
  assert.equal(parseAuthorName("Akinul Islam Jony, Shakib Sadat Shanto, Zishan Ahmed, X"), null);
  assert.equal(parseAuthorName("O. P Rev. Fr. Joseph T. Ekong"), null);
  assert.equal(parseAuthorName(":"), null);
});

const fixture = (): PaperNode[] => [
  work(["Dragan Gašević", "Kai Shu"]),
  work(["D. Gašević", "K Shu", "M. Naaman"]),
  work(["Mor Naaman", "Gwo-Jen Hwang"]),
  work(["Gwo Jen Hwang", "G. Hwang"]),
  work(["Daniel Weld", "Weld"]),
  work(["Daniel Weld", "Daniel S. Weld"]),
  work(["D. Weld", "Wayne Holmes"]),
  work(["D. Weld", "Holmes, W.)", "Andrew Holmes"]),
  work(["D. Weld", "A. Example", "Alex Example"]),
  work(["Alexander R. Example", "Xin Li", "Xiang Li", "X. Li"]),
  work(["Sergey Levine", "Sydney Levine", "S. Levine"]),
  work(["Roger Mayer", "Richard Mayer", "R. E. Mayer"]),
  work(["Ji-Won Lee", "Ji-Hyun Lee", "J. Lee"]),
  work(["Pascal Vincent", "P. M. Vincent"]),
  work(["Bob Sample", "Robert L. Sample"]),
  work(["Kai Shu", "Kai Shu"]),
];

const TEST_ALIASES: Record<string, string> = {
  "example|alex": "alexander",
  "sample|bob": "robert",
};

test("authorIndexOf merges spellings of one person and nothing else", () => {
  const idx = authorIndexOf(fixture(), TEST_ALIASES);
  const id = (raw: string) => idx.idOfRaw.get(raw);
  const same = (a: string, b: string) => assert.equal(id(a), id(b), `${a} = ${b}`);
  const apart = (a: string, b: string) => assert.notEqual(id(a), id(b), `${a} != ${b}`);
  same("D. Gašević", "Dragan Gašević");
  same("K Shu", "Kai Shu");
  assert.equal(id("Kai Shu"), "shu|kai|");
  same("M. Naaman", "Mor Naaman");
  same("Gwo-Jen Hwang", "Gwo Jen Hwang");
  same("G. Hwang", "Gwo-Jen Hwang");
  same("Weld", "Daniel Weld");
  same("Daniel S. Weld", "Daniel Weld");
  same("D. Weld", "Daniel Weld");
  assert.equal(id("Weld"), "weld|daniel|s");
  same("Holmes, W.)", "Wayne Holmes");
  apart("Wayne Holmes", "Andrew Holmes");
  same("A. Example", "Alex Example");
  same("Alexander R. Example", "Alex Example");
  same("Bob Sample", "Robert L. Sample");
  apart("Roger Mayer", "Richard Mayer");
  // X. Li and S. Levine have two candidates each: alone and ambiguous.
  for (const raw of ["X. Li", "S. Levine", "J. Lee"]) {
    apart(raw, raw === "X. Li" ? "Xin Li" : raw === "S. Levine" ? "Sergey Levine" : "Ji-Won Lee");
    assert.equal(idx.authors.get(id(raw)!)!.ambiguous, true, raw);
  }
  apart("X. Li", "Xiang Li");
  apart("S. Levine", "Sydney Levine");
  apart("Ji-Won Lee", "Ji-Hyun Lee");
  // An initial only name may not carry middle initials a full name lacks.
  apart("P. M. Vincent", "Pascal Vincent");
  apart("R. E. Mayer", "Richard Mayer");
});

test("display name is the most frequent full spelling", () => {
  const idx = authorIndexOf(fixture());
  assert.equal(idx.authors.get("weld|daniel|s")!.name, "Daniel Weld");
  assert.deepEqual(new Set(idx.authors.get("weld|daniel|s")!.variants), new Set(["Daniel Weld", "Weld", "Daniel S. Weld", "D. Weld"]));
  assert.equal(idx.authors.get(idx.idOfRaw.get("X. Li")!)!.name, "X. Li");
});

test("a duplicate author on one work is listed once", () => {
  const nodes = fixture();
  const idx = authorIndexOf(nodes);
  assert.deepEqual(idx.byWork.get(nodes[nodes.length - 1].id), ["shu|kai|"]);
  assert.deepEqual(idx.byWork.get(nodes[1].id), ["gasevic|dragan|", "shu|kai|", "naaman|mor|"]);
});

test("common surname guard: an initial only name stays apart when the surname has 8 full first names", () => {
  const firsts = ["Wei", "Xiaoming", "Yu", "Jun", "Lei", "Hao", "Fang", "Min"];
  const guarded = authorIndexOf([work(firsts.map((f) => `${f} Wang`)), work(["X. Wang", "Q. Wang"])]);
  const xw = guarded.idOfRaw.get("X. Wang")!;
  assert.notEqual(xw, guarded.idOfRaw.get("Xiaoming Wang"));
  assert.equal(guarded.authors.get(xw)!.ambiguous, true);
  // Q. Wang has no candidate at all: its own identity, not ambiguous.
  assert.equal(guarded.authors.get(guarded.idOfRaw.get("Q. Wang")!)!.ambiguous, false);
  // With 7 full first names the single candidate is taken.
  const open = authorIndexOf([work(firsts.slice(0, 7).map((f) => `${f} Wang`)), work(["X. Wang"])]);
  assert.equal(open.idOfRaw.get("X. Wang"), open.idOfRaw.get("Xiaoming Wang"));
});

test("surname only names merge only with a single unambiguous identity", () => {
  const idx = authorIndexOf([work(["Daniel Weld", "Weld"]), work(["Andrew Holmes", "Wayne Holmes", "Holmes"]), work(["NFER"])]);
  assert.equal(idx.idOfRaw.get("Weld"), "weld|daniel|");
  assert.equal(idx.idOfRaw.get("Holmes"), "holmes||");
  assert.equal(idx.authors.get("holmes||")!.ambiguous, true);
  assert.equal(idx.idOfRaw.get("NFER"), "nfer||");
  assert.equal(idx.authors.get("nfer||")!.ambiguous, false);
});

test("unparseable strings are their own identity", () => {
  const idx = authorIndexOf([work(["Елена Тихонова", "Yang, Wu, Blodgett, Madaio"])]);
  assert.equal(idx.idOfRaw.get("Yang, Wu, Blodgett, Madaio"), "raw:yang, wu, blodgett, madaio");
  assert.equal(idx.idOfRaw.get("Елена Тихонова"), "raw:елена тихонова");
});

test("identity ids do not depend on the order of the works", () => {
  const nodes = fixture();
  const a = authorIndexOf(nodes);
  const b = authorIndexOf([...nodes].reverse().map((n) => ({ ...n, authors: [...n.authors].reverse() })));
  for (const [raw, id] of a.idOfRaw) assert.equal(b.idOfRaw.get(raw), id, raw);
  for (const [id, ident] of a.authors) assert.equal(b.authors.get(id)!.name, ident.name);
});

test("resolveAuthorId finds the single compatible identity for a stale id", () => {
  const idx = authorIndexOf(fixture());
  assert.equal(resolveAuthorId(idx, "weld|daniel|s"), "weld|daniel|s");
  assert.equal(resolveAuthorId(idx, "weld|daniel|"), "weld|daniel|s");
  assert.equal(resolveAuthorId(idx, "naaman|m|"), "naaman|mor|");
  assert.equal(resolveAuthorId(idx, "li|x|q"), null);
  assert.equal(resolveAuthorId(idx, "nobody|at|all"), null);
  assert.equal(resolveAuthorId(idx, "raw:gone"), null);
});
