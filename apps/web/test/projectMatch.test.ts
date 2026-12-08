// Linking project entries to catalogue works: each rule in order, ties, and the real data regression.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolveEntries, resolveCompanion, availabilityOf, normaliseTitle, normaliseDoi, normaliseArxiv } from "../src/utils/projectMatch.ts";
import type { PaperNode } from "../src/types.ts";
import type { ProjectEntry, ProjectSeed } from "../src/utils/projectTypes.ts";

const node = (id: string, o: Partial<PaperNode> = {}): PaperNode => ({ id, title: id, authors: [], year: 2020, stage: 5, ...o }) as unknown as PaperNode;
const entry = (id: string, o: Partial<ProjectEntry> = {}): ProjectEntry =>
  ({ id, theme: "b1", priority: "full", order: 1, source_tag: "in_store", citation: "", authors: "Smith, A.", year: 2020, title: "A title", notes: [], ...o }) as ProjectEntry;
const seedOf = (...entries: ProjectEntry[]): ProjectSeed => ({ schema: 1, id: "t", entries, themes: [] }) as unknown as ProjectSeed;
const run = (entries: ProjectEntry[], nodes: PaperNode[]) => resolveEntries(seedOf(...entries), nodes);

test("normalisers", () => {
  assert.equal(normaliseTitle("  Reducing teachers’ workload — or deskilling?  "), "reducing teachers workload or deskilling");
  assert.equal(normaliseTitle("Höök: Strong Concepts"), "hook strong concepts");
  assert.equal(normaliseDoi("https://doi.org/10.1145/ABC.1."), "10.1145/abc.1");
  assert.equal(normaliseArxiv("arXiv:1902.03245v2"), "1902.03245");
});

test("rules apply in order: override, DOI, arXiv, title", () => {
  const nodes = [
    node("ovr"),
    node("byDoi", { doi: "10.1/X" }),
    node("byArxiv", { arxiv_id: "1902.03245v1" }),
    node("byTitle", { title: "The Exact Title!", authors: ["Anna Smith"], year: 2021 }),
  ];
  const e = [
    entry("e1", { match: { catalogue_id: "ovr" }, doi: "10.1/x" }),
    entry("e2", { doi: "https://doi.org/10.1/x", arxiv: "1902.03245" }),
    entry("e3", { arxiv: "1902.03245" }),
    entry("e4", { title: "The exact title" }),
    entry("e5", { title: "Nothing like it" }),
  ];
  const r = run(e, nodes);
  assert.deepEqual(
    ["e1", "e2", "e3", "e4", "e5"].map((id) => r.get(id) && [r.get(id)!.node.id, r.get(id)!.how]),
    [["ovr", "override"], ["byDoi", "doi"], ["byArxiv", "arxiv"], ["byTitle", "title"], undefined],
  );
});

test("an override naming a node that is absent falls through to the other rules", () => {
  const r = run([entry("e1", { match: { catalogue_id: "gone" }, doi: "10.1/x" })], [node("a", { doi: "10.1/x" })]);
  assert.equal(r.get("e1")?.how, "doi");
});

test("an arXiv DOI on the node counts as an arXiv id", () => {
  const r = run([entry("e1", { arxiv: "1902.03245" })], [node("n", { doi: "10.48550/arXiv.1902.03245" })]);
  assert.deepEqual([r.get("e1")?.node.id, r.get("e1")?.how], ["n", "arxiv"]);
});

test("several nodes: the equal title, then the highest stage, then the lowest id", () => {
  const e = entry("e1", { doi: "10.1/x", title: "My Exact Title" });
  const t = (nodes: PaperNode[]) => run([e], nodes).get("e1")!.node.id;
  assert.equal(t([node("a", { doi: "10.1/x", title: "Other", stage: 5 }), node("b", { doi: "10.1/x", title: "my exact title", stage: 2 })]), "b");
  assert.equal(t([node("a", { doi: "10.1/x", stage: 2 }), node("b", { doi: "10.1/x", stage: 5 })]), "b");
  assert.equal(t([node("z", { doi: "10.1/x", stage: 2 }), node("m", { doi: "10.1/x", stage: 2 })]), "m");
});

test("two entries sharing a DOI and an arXiv id are told apart by title", () => {
  const shared = { doi: "10.1126/science.aec8352", arxiv_id: "2505.13995" };
  const nodes = [node("elephant", { ...shared, title: "ELEPHANT: Measuring social sycophancy" }), node("syco", { ...shared, title: "Sycophantic AI decreases prosocial intentions" })];
  const r = run(
    [entry("a", { doi: shared.doi, arxiv: "2505.13995", title: "ELEPHANT: Measuring social sycophancy" }), entry("b", { doi: shared.doi, title: "Sycophantic AI decreases prosocial intentions" })],
    nodes,
  );
  assert.equal(r.get("a")!.node.id, "elephant");
  assert.equal(r.get("b")!.node.id, "syco");
  // A node title with a suffix still beats an unrelated title.
  const suffixed = [node("elephant", { ...shared, title: "ELEPHANT: Measuring social sycophancy" }), node("syco", { ...shared, title: "Sycophantic AI decreases prosocial intentions (Science)" })];
  assert.equal(run([entry("b", { doi: shared.doi, title: "Sycophantic AI decreases prosocial intentions" })], suffixed).get("b")!.node.id, "syco");
});

test("a title match is refused when the year or the surname differs", () => {
  const n = node("n", { title: "Same title", authors: ["Anna Smith"], year: 2020 });
  const t = (o: Partial<ProjectEntry>) => run([entry("e", { title: "Same title", ...o })], [n]).has("e");
  assert.equal(t({}), true);
  assert.equal(t({ year: 2021 }), true, "one year apart is allowed");
  assert.equal(t({ year: 2022 }), false);
  assert.equal(t({ authors: "Jones, B." }), false);
  assert.equal(t({ authors: "Smithson, B." }), false, "a surname must be a whole word of the author");
  assert.equal(t({ authors: "Scottish Government" }), false);
});

test("a companion is matched the same way, for a link only", () => {
  const c = { citation: "", authors: "Inman, S., and Ribes, D.", year: 2019, title: "Beautiful seams", doi: "10.1145/3290605.3300508" };
  assert.equal(resolveCompanion(c, [node("n", { doi: "10.1145/3290605.3300508" })])?.node.id, "n");
  assert.equal(resolveCompanion(c, [node("x")]), null);
});

test("availability follows the stage of the linked node", () => {
  assert.equal(availabilityOf(undefined), "none");
  assert.equal(availabilityOf({ node: node("a", { stage: 2 }), how: "doi" }), "candidate");
  assert.equal(availabilityOf({ node: node("a", { stage: 3 }), how: "doi" }), "library");
  assert.equal(availabilityOf({ node: node("a", { stage: undefined }), how: "doi" }), "library");
});

test("resolveEntries is memoised per nodes array and seed", () => {
  const nodes = [node("a", { doi: "10.1/x" })];
  const s = seedOf(entry("e", { doi: "10.1/x" }));
  assert.equal(resolveEntries(s, nodes), resolveEntries(s, nodes));
  assert.notEqual(resolveEntries(s, nodes), resolveEntries(s, [...nodes]));
});
