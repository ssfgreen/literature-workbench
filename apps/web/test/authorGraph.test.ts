// Author citation graph: counting, selection and backbone (src/utils/authorGraph.ts). No browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { stageOf, type GraphEdge, type GraphPayload, type PaperNode } from "../src/types.ts";
import { authorIndexOf } from "../src/utils/authorIdentity.ts";
import { DEFAULT_AUTHOR_OPTIONS, withCredit, authorDetail, authorStats, buildAuthorGraph, pairsBetween } from "../src/utils/authorGraph.ts";

const work = (id: string, authors: string[], o: Partial<PaperNode> = {}): PaperNode =>
  ({
    id,
    work_type: "article",
    title: id,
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
const cites = (s: string, t: string, edge_type: GraphEdge["edge_type"] = "cites"): GraphEdge => ({ source_id: s, target_id: t, edge_type, origin: "test" });

const A = "Ann Able";
const B = "Ben Baker";
const C = "Cat Cole";
const D = "Dan Dunn";
const E = "Eve East";
const F = "Fay Ford";
const G = "Gil Gray";
const [a, b, c, d, e, f, g] = ["able|ann|", "baker|ben|", "cole|cat|", "dunn|dan|", "east|eve|", "ford|fay|", "gray|gil|"];

const all = [
  work("P1", [A, B]),
  work("P2", [A]),
  work("P3", [E], { discipline: "NLP" }),
  work("P4", [E], { discipline: "NLP" }),
  work("P5", [E]),
  work("Q1", [C, D], { local_in_degree: 3 }),
  work("Q2", [A, C]),
  work("Q3", [C]),
  work("Q5", [F]),
  work("Q6", [G]),
  work("O1", [F]),
];
const works = all.filter((w) => w.id !== "O1");
const edges = [
  cites("P1", "Q1"),
  cites("P2", "Q2"),
  cites("P3", "Q1"),
  cites("P4", "Q3"),
  cites("Q3", "Q1"),
  cites("P5", "Q5"),
  cites("P5", "Q6"),
  cites("O1", "Q1"),
  cites("P3", "Q2", "missing_bridge"),
];
const index = authorIndexOf(all);
const stats = authorStats(works, edges, index);
const opts = (o: Partial<typeof DEFAULT_AUTHOR_OPTIONS> & { extra?: string[] }) => ({ ...DEFAULT_AUTHOR_OPTIONS, ...o });
const weightOf = (links: Array<{ source: string; target: string; weight: number }>, s: string, t: string) =>
  links.find((l) => l.source === s && l.target === t)?.weight ?? 0;

test("whole counting: every author of the citing paper cites every author of the cited one", () => {
  const p1 = authorIndexOf([work("P1", [A, B]), work("Q1", [C, D])]);
  const w = [work("P1", [A, B]), work("Q1", [C, D])];
  const st = authorStats(w, [cites("P1", "Q1")], p1);
  const gr = buildAuthorGraph(st, w, [cites("P1", "Q1")], p1, opts({ minPapers: 1, extra: [a, b] }));
  assert.equal(gr.allLinks.length, 4);
  for (const s of [a, b]) for (const t of [c, d]) assert.equal(weightOf(gr.allLinks, s, t), 1);
  assert.equal(st.get(c)!.cited, 1);
  assert.equal(st.get(d)!.cited, 1);
  assert.equal(st.get(a)!.citing, 1);
});

test("split credit shares each citation among the cited paper's authors", () => {
  const w = [work("P1", [A]), work("P2", [B]), work("Q1", [C, D, E, F]), work("Q2", [G])];
  const idx = authorIndexOf(w);
  const ed = [cites("P1", "Q1"), cites("P2", "Q1"), cites("P1", "Q2")];
  const st = authorStats(w, ed, idx);
  assert.equal(st.get(c)!.cited, 2);
  assert.equal(st.get(c)!.citedSplit, 0.5);
  assert.equal(st.get(g)!.citedSplit, 1);
  assert.equal(withCredit(st, "full"), st);
  const split = withCredit(st, "split");
  assert.equal(split.get(c)!.cited, 0.5);
  assert.equal(split.get(g)!.cited, 1);
  assert.equal(withCredit(st, "split"), split, "cached per stats map");
  // The single-author paper now outranks the four-author one.
  const gr = buildAuthorGraph(split, w, ed, idx, opts({ minPapers: 1 }));
  assert.equal(gr.shown[0].id, g);
});

test("lead credit goes to the first author, or to the joint first authors a paper marks", () => {
  const w = [work("P1", [A]), work("Q1", [C, D, E]), work("Q2", [F, G], { lead_authors: [F, G] })];
  const idx = authorIndexOf(w);
  const ed = [cites("P1", "Q1"), cites("P1", "Q2")];
  const st = authorStats(w, ed, idx);
  assert.equal(st.get(c)!.citedLead, 1);
  assert.equal(st.get(d)!.citedLead, 0);
  assert.equal(st.get(f)!.citedLead, 1);
  assert.equal(st.get(g)!.citedLead, 1);
  const lead = withCredit(st, "lead");
  assert.equal(lead.get(d)!.cited, 0);
  assert.equal(lead.get(g)!.cited, 1);
  assert.notEqual(withCredit(st, "split"), lead, "each credit has its own cache entry");
});

test("self citation makes no link and no size, but co-authors still get credit", () => {
  const sa = stats.get(a)!;
  assert.equal(sa.selfCited, 1);
  assert.equal(sa.cited, 0);
  assert.equal(sa.citing, 1);
  const gr = buildAuthorGraph(stats, works, edges, index, opts({ minPapers: 1, linksPerAuthor: Infinity, minWeight: 1, extra: [a] }));
  assert.equal(weightOf(gr.allLinks, a, a), 0);
  assert.equal(weightOf(gr.allLinks, a, c), 2);
  const sc = stats.get(c)!;
  assert.equal(sc.cited, 4);
  assert.equal(sc.selfCited, 1);
  assert.equal(sc.papers, 3);
  assert.equal(stats.get(d)!.cited, 3);
});

test("scope: edges with an end outside the works, and missing_bridge edges, count nothing", () => {
  assert.equal(stats.has(f), true);
  assert.equal(stats.get(f)!.papers, 1); // Q5 only; O1 is out of scope
  assert.equal(stats.get(d)!.cited, 3); // O1 → Q1 not counted
  assert.equal(stats.get(e)!.citing, 4); // P3→Q1 (C, D credited once as one pair), P4, P5×2; not the missing_bridge
  assert.equal(stats.get(e)!.discipline, "NLP");
});

test("selection: minPapers, topN, tie order by id, citedFloor and eligible", () => {
  const g1 = buildAuthorGraph(stats, works, edges, index, opts({ minPapers: 1, topN: 3 }));
  assert.deepEqual(g1.shown.map((s) => s.id), [c, d, f]);
  assert.equal(g1.eligible, 4);
  assert.equal(g1.citedFloor, 1);
  const g2 = buildAuthorGraph(stats, works, edges, index, opts({ minPapers: 2, topN: 3 }));
  assert.deepEqual(g2.shown.map((s) => s.id), [c]);
  assert.equal(g2.eligible, 1);
  assert.equal(g2.citedFloor, 4);
  const g3 = buildAuthorGraph(stats, works, edges, index, opts({ minPapers: 1, topN: 1, extra: [g] }));
  assert.deepEqual(g3.shown.map((s) => s.id), [c, g]);
  assert.equal(g3.citedFloor, 4);
});

test("backbone: strongest outgoing links per author, with ties by target cited then id", () => {
  const base = { minPapers: 1, topN: 100, extra: [a, e] };
  const one = buildAuthorGraph(stats, works, edges, index, opts({ ...base, linksPerAuthor: 1, minWeight: 1 }));
  assert.deepEqual(
    one.links.map((l) => `${l.source}>${l.target}`).sort(),
    [`${a}>${c}`, `${c}>${d}`, `${e}>${c}`].sort(),
  );
  const three = buildAuthorGraph(stats, works, edges, index, opts({ ...base, linksPerAuthor: 3, minWeight: 1 }));
  assert.deepEqual(three.links.filter((l) => l.source === e).map((l) => l.target), [c, d, f]);
  const strong = buildAuthorGraph(stats, works, edges, index, opts({ ...base, linksPerAuthor: Infinity, minWeight: 2 }));
  assert.deepEqual(strong.links.map((l) => `${l.source}>${l.target}`).sort(), [`${a}>${c}`, `${e}>${c}`].sort());
  assert.deepEqual(one.allLinks, strong.allLinks);
  assert.equal(one.allLinks.length, 7);
});

test("authorDetail and pairsBetween agree with the link weights", () => {
  const gr = buildAuthorGraph(stats, works, edges, index, opts({ minPapers: 1, topN: 100, extra: [a, b, e] }));
  for (const l of gr.allLinks) assert.equal(pairsBetween(l.source, l.target, works, edges, index).length, l.weight, `${l.source}>${l.target}`);
  const detC = authorDetail(c, works, edges, index);
  assert.deepEqual(detC.cites, [{ id: d, name: D, weight: 1 }]);
  assert.deepEqual(detC.citedBy.map((r) => [r.id, r.weight]), [[a, 2], [e, 2], [b, 1]]);
  for (const r of detC.citedBy) assert.equal(weightOf(gr.allLinks, r.id, c), r.weight);
  assert.deepEqual(pairsBetween(a, c, works, edges, index), [
    { citing: "P1", cited: "Q1" },
    { citing: "P2", cited: "Q2" },
  ]);
});

test("truncated candidate author lists are counted", () => {
  const six = ["A1 One", "B1 Two", "C1 Three", "D1 Four", "E1 Five", "F1 Six"].map((n) => n.replace(/\d/, "x"));
  const w = [work("S1", six, { stage: 2 }), work("S2", six.slice(0, 5), { stage: 2 }), work("L1", six, { stage: 3 })];
  const idx = authorIndexOf(w);
  const gr = buildAuthorGraph(authorStats(w, [], idx), w, [], idx, opts({}));
  assert.equal(gr.truncatedWorks, 1);
  assert.equal(gr.shown.length, 0);
});

test("works without authors give an empty graph and do not throw", () => {
  const w = [work("N1", []), work("N2", [])];
  const idx = authorIndexOf(w);
  const gr = buildAuthorGraph(authorStats(w, [cites("N1", "N2")], idx), w, [cites("N1", "N2")], idx, opts({}));
  assert.equal(gr.shown.length, 0);
  assert.equal(gr.links.length, 0);
});

const GRAPH = new URL("../public/graph.json", import.meta.url);
// The snapshot is refreshed by every sync run, so this checks what must hold for any snapshot rather
// than counts that change with the data.
test("regression on the real snapshot: default scope and options", { skip: !existsSync(GRAPH) && "public/graph.json is absent" }, () => {
  const data = JSON.parse(readFileSync(GRAPH, "utf8")) as GraphPayload;
  const idx = authorIndexOf(data.nodes);
  assert.ok(idx.authors.size > 0, "author index should not be empty");
  const scope = data.nodes.filter((n) => stageOf(n) >= 3);
  const st = authorStats(scope, data.edges, idx);
  assert.ok(st.size > 0 && st.size <= idx.authors.size, "author stats should be non-empty and within index");
  const o = DEFAULT_AUTHOR_OPTIONS;
  const gr = buildAuthorGraph(st, scope, data.edges, idx, o);
  assert.equal(gr.shown.length, Math.min(o.topN, gr.eligible));
  assert.ok(gr.eligible <= st.size, "eligible <= stats size");
  if (gr.shown.length) assert.ok(gr.citedFloor >= 1, "citedFloor >= 1");
  const shownIds = new Set(gr.shown.map((s) => s.id));
  for (const s of gr.shown) {
    assert.ok(s.papers >= o.minPapers, `${s.id} meets minPapers`);
    assert.ok(s.cited >= gr.citedFloor, `${s.id} meets citedFloor`);
  }
  for (const l of gr.links) {
    assert.ok(shownIds.has(l.source), `link source ${l.source} in shown`);
    assert.ok(shownIds.has(l.target), `link target ${l.target} in shown`);
    assert.notEqual(l.source, l.target, "no self-links");
    assert.ok(l.weight >= o.minWeight, "backbone link meets minWeight");
  }
  for (const l of gr.allLinks) {
    assert.ok(shownIds.has(l.source), `allLinks source ${l.source} in shown`);
    assert.ok(shownIds.has(l.target), `allLinks target ${l.target} in shown`);
    assert.notEqual(l.source, l.target, "no self-links in allLinks");
  }
  assert.ok(gr.allLinks.length >= gr.links.length, "allLinks >= backbone links");
});

test("global citations: an author's global count adds up citation_count over their works in scope", async () => {
  const { sizeValueOf } = await import("../src/utils/authorGraph.ts");
  const works = [
    { id: "w1", authors: ["Ada Lovelace", "Alan Turing"], citation_count: 100, discipline: "HCI", stage: 3 },
    { id: "w2", authors: ["Ada Lovelace"], citation_count: 20, discipline: "HCI", stage: 3 },
    { id: "w3", authors: ["Grace Hopper"], discipline: "HCI", stage: 3 },
  ] as any[];
  const edges = [{ source_id: "w3", target_id: "w1", edge_type: "cites" }] as any[];
  const index = authorIndexOf(works);
  const stats = authorStats(works, edges, index);
  const byName = (n: string) => [...stats.values()].find((s) => s.name === n)!;
  assert.equal(byName("Ada Lovelace").globalCited, 120);
  assert.equal(byName("Alan Turing").globalCited, 100);
  assert.equal(byName("Grace Hopper").globalCited, 0);
  assert.equal(sizeValueOf(byName("Ada Lovelace"), "local"), 1);
  assert.equal(sizeValueOf(byName("Ada Lovelace"), "global"), 120);
});

test("global citations: the same paper under two ids counts once, at its higher count", () => {
  const works = [
    work("lib1", ["Virginia Braun"], { citation_count: 300, doi: "10.1/abc", stage: 3 }),
    work("scr1", ["Virginia Braun"], { citation_count: 310, doi: "https://doi.org/10.1/ABC", stage: 2 }),
    work("other", ["Virginia Braun"], { citation_count: 5, stage: 3 }),
  ];
  const stats = authorStats(works, [], authorIndexOf(works));
  assert.equal([...stats.values()][0].globalCited, 315);
});
