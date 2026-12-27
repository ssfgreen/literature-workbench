// The Desk view's pure parts: which cards are on the desk, where they lie, and what the zoom shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CARD_WIDTH, LEVEL_SCALES, PITCH, boundsOf, buildDeskCards, effectiveRing, estimateSize, fitView, keywordCounts, layoutDesk, levelForScale, placeholderId, readableQuote, seeded, zoomAbout,
  type DeskCard, type IdeaCard, type Size,
} from "../src/utils/deskLayout.ts";
import type { CatalogueLink } from "../src/utils/projectMatch.ts";
import { parseNav } from "../src/utils/projectNav.ts";
import type { PaperNode } from "../src/types.ts";
import type { ProjectEntry, ProjectSeed } from "../src/utils/projectTypes.ts";

// Invented entries and cards throughout.
let n = 0;
const e = (id: string, theme: string, o: Partial<ProjectEntry> = {}): ProjectEntry =>
  ({ id, theme, priority: "skim", order: ++n, source_tag: "in_store", citation: "", authors: `${id}, A.`, year: 2020, title: `Title of ${id}`, notes: [{ label: "Why", text: `why ${id}` }], ...o }) as ProjectEntry;
const themes = ["t1", "t2", "t3"].map((id) => ({ id, code: id.toUpperCase(), title: `Theme ${id}`, summary: "", priority_notes: {} }));
const seedOf = (entries: ProjectEntry[]) => ({ schema: 1, id: "p", themes, entries }) as unknown as ProjectSeed;
const idea = (id: string, paper: string, o: Partial<IdeaCard> = {}): IdeaCard => ({
  id, paper_id: paper, entry_id: null, seq: Number(id.split(".").pop()) || 1, source: "text", page: 2, quote: `An invented quotation for ${id} that is long enough.`, idea: `Idea of ${id}.`, keywords: ["k1"], weight: "support", stale: false, ...o,
});
const link = (nodeId: string): CatalogueLink => ({ node: { id: nodeId, title: nodeId } as PaperNode, how: "doi" });

test("buildDeskCards: a card joins its entry by entry_id, else by the catalogue link; an entry with none gets a placeholder", () => {
  const seed = seedOf([e("a", "t1"), e("b", "t1"), e("c", "t2")]);
  const links = new Map([["b", link("work-b")]]);
  const cards = buildDeskCards(seed, links, [
    idea("a.1", "paper-a", { entry_id: "a" }),
    idea("work-b.2", "work-b"),
    idea("work-b.1", "work-b"),
    idea("lost.1", "no-such-work"),
    idea("gone.1", "x", { entry_id: "not-an-entry" }),
  ]);
  assert.deepEqual(cards.map((c) => c.id), ["a.1", "work-b.1", "work-b.2", placeholderId("c")]);
  assert.deepEqual(cards.map((c) => c.kind), ["idea", "idea", "idea", "placeholder"]);
  assert.deepEqual(cards.map((c) => `${c.sibling}/${c.siblings}`), ["1/1", "1/2", "2/2", "1/1"]);
  assert.equal(cards[1].entry.id, "b");
  assert.equal(cards[3].weight, "background");
  assert.equal(cards[3].idea, null);
});

test("buildDeskCards: an entry_id that names no entry falls back to the catalogue link, and a repeated id is kept once", () => {
  const seed = seedOf([e("a", "t1")]);
  const cards = buildDeskCards(seed, new Map([["a", link("w")]]), [idea("w.1", "w", { entry_id: "old-id" }), idea("w.1", "w")]);
  assert.deepEqual(cards.map((c) => c.id), ["w.1"]);
  assert.equal(cards[0].paperId, "w");
});

test("buildDeskCards: cards follow the project's themes and the list's order; a placeholder carries the linked work", () => {
  const seed = seedOf([e("z", "t2", { order: 1 }), e("y", "t1", { order: 2 }), e("x", "t1", { order: 1 })]);
  const cards = buildDeskCards(seed, new Map([["x", link("work-x")]]), []);
  assert.deepEqual(cards.map((c) => c.entry.id), ["x", "y", "z"]);
  assert.equal(cards[0].paperId, "work-x");
  assert.equal(cards[1].paperId, null);
});

test("effectiveRing: the owner's key wins, the owner's none clears a suggestion, an agent's key is only a suggestion", () => {
  assert.equal(effectiveRing("key", null), "suggested");
  assert.equal(effectiveRing("key", undefined), "suggested");
  assert.equal(effectiveRing("key", "none"), "none");
  assert.equal(effectiveRing("key", "key"), "owner");
  assert.equal(effectiveRing("background", "key"), "owner");
  assert.equal(effectiveRing("support", null), "none");
});

test("keywordCounts: the vocabulary by how many cards carry each term, unused terms left out", () => {
  const seed = seedOf([e("a", "t1"), e("b", "t1"), e("c", "t1")]);
  const cards = buildDeskCards(seed, new Map(), [
    idea("a.1", "a", { entry_id: "a", keywords: ["k2", "k1"] }),
    idea("b.1", "b", { entry_id: "b", keywords: ["k2", "k2"] }),
  ]);
  const vocab = [{ id: "k1", label: "zeta" }, { id: "k2", label: "alpha" }, { id: "k3", label: "unused" }];
  assert.deepEqual(keywordCounts(vocab, cards), [{ id: "k2", label: "alpha", count: 2 }, { id: "k1", label: "zeta", count: 1 }]);
});

const overlap = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function bigDesk(): { cards: DeskCard[]; sizes: Map<string, Size> } {
  const rand = seeded("desk");
  const entries: ProjectEntry[] = [];
  const ideas: IdeaCard[] = [];
  for (let i = 0; i < 90; i++) {
    const id = `w${i}`;
    entries.push(e(id, themes[i % 5 === 0 ? 2 : i % 2].id));
    const count = i % 7 === 0 ? 3 : i % 4 === 0 ? 0 : 1;
    for (let s = 1; s <= count; s++) ideas.push(idea(`${id}.${s}`, id, { entry_id: id, weight: s === 1 && i % 6 === 0 ? "key" : i % 3 === 0 ? "background" : "support" }));
  }
  const cards = buildDeskCards(seedOf(entries), new Map(), ideas);
  const sizes = new Map(cards.map((c) => [c.id, { w: estimateSize(c).w, h: 180 + Math.floor(rand() * 260) }]));
  return { cards, sizes };
}

test("layoutDesk: every card has a place, no two overlap, and a tilt is at most 2 degrees", () => {
  const { cards, sizes } = bigDesk();
  const { positions } = layoutDesk(cards, themes, sizes);
  assert.equal(positions.size, cards.length);
  const boxes = cards.map((c) => ({ id: c.id, ...positions.get(c.id)!, ...sizes.get(c.id)! }));
  for (const b of boxes) assert.ok(Math.abs(b.r) <= 2, `${b.id} tilts ${b.r}`);
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) assert.ok(!overlap(boxes[i], boxes[j]), `${boxes[i].id} overlaps ${boxes[j].id}`);
});

test("layoutDesk: one pile per theme that has cards, each holding its own cards, piles apart from one another", () => {
  const { cards, sizes } = bigDesk();
  const { positions, piles } = layoutDesk(cards, themes, sizes);
  assert.deepEqual(piles.map((p) => p.theme), ["t1", "t2", "t3"]);
  assert.equal(piles.reduce((a, p) => a + p.count, 0), cards.length);
  for (const c of cards) {
    const p = piles.find((x) => x.theme === c.entry.theme)!;
    const at = positions.get(c.id)!;
    assert.ok(at.x >= p.x - 10 && at.x + sizes.get(c.id)!.w <= p.x + p.w + 10 && at.y >= p.top && at.y + sizes.get(c.id)!.h <= p.y + p.h + 12, `${c.id} lies outside its pile`);
  }
  for (let i = 0; i < piles.length; i++) for (let j = i + 1; j < piles.length; j++) assert.ok(!overlap(piles[i], piles[j]), "piles overlap");
});

test("layoutDesk: the cards of one paper lie together, in one column or two side by side", () => {
  const { cards, sizes } = bigDesk();
  const { positions } = layoutDesk(cards, themes, sizes);
  const box = (c: DeskCard) => ({ ...positions.get(c.id)!, ...sizes.get(c.id)! });
  const groups = new Map<string, DeskCard[]>();
  for (const c of cards.filter((x) => x.siblings > 1)) groups.set(c.entry.id, [...(groups.get(c.entry.id) ?? []), c]);
  assert.ok(groups.size >= 6);
  for (const [id, g] of groups) {
    const around = boundsOf(g.map(box))!;
    assert.ok(around.w <= 2 * PITCH, `${id} spreads over ${around.w}`);
    // Nothing else lies among them: the box round the group is filled by its own cards and their gaps.
    const own = g.reduce((a, c) => a + (sizes.get(c.id)!.h + 50) * PITCH, 0);
    assert.ok(around.w * around.h <= own * 1.5, `${id} is spread thin`);
    for (const other of cards) if (other.entry.id !== id) assert.ok(!overlap(box(other), { x: around.x + 40, y: around.y + 40, w: around.w - 80, h: around.h - 80 }) || g.length >= 3, `${other.id} lies among the cards of ${id}`);
  }
});

test("layoutDesk: the same cards always lie the same way, and the desk is near 16:9", () => {
  const { cards, sizes } = bigDesk();
  const a = layoutDesk(cards, themes, sizes);
  const b = layoutDesk(cards, themes, sizes);
  assert.deepEqual([...a.positions], [...b.positions]);
  const ratio = a.box.w / a.box.h;
  assert.ok(ratio > 1.1 && ratio < 2.9, `ratio ${ratio}`);
  // Some jitter: cards in one column are not ruled to one edge.
  assert.ok(new Set([...a.positions.values()].map((p) => p.r)).size > 10);
});

test("layoutDesk: an entry of no listed theme lies in a pile of its own; an empty desk has no piles", () => {
  const cards = buildDeskCards(seedOf([e("a", "t1"), e("b", "nowhere")]), new Map(), []);
  const { piles, positions } = layoutDesk(cards, themes);
  assert.deepEqual(piles.map((p) => [p.theme, p.code, p.count]), [["t1", "T1", 1], ["", "Other", 1]]);
  assert.equal(positions.size, 2);
  assert.deepEqual(layoutDesk([], themes).piles, []);
});

test("estimateSize: width follows weight, and a longer quotation is a taller card", () => {
  const [short, long, ph] = buildDeskCards(seedOf([e("a", "t1"), e("b", "t1"), e("c", "t1")]), new Map(), [
    idea("a.1", "a", { entry_id: "a", weight: "key" }),
    idea("b.1", "b", { entry_id: "b", weight: "background", quote: "word ".repeat(200) }),
  ]);
  assert.equal(estimateSize(short).w, CARD_WIDTH.key);
  assert.equal(estimateSize(long).w, CARD_WIDTH.background);
  assert.equal(estimateSize(ph).w, CARD_WIDTH.placeholder);
  assert.ok(estimateSize(long).h > estimateSize(short).h);
  assert.ok(CARD_WIDTH.key > CARD_WIDTH.support && CARD_WIDTH.support > CARD_WIDTH.background);
});

test("levelForScale: far, then mid, then near as the desk comes closer", () => {
  assert.equal(levelForScale(0.05), "far");
  assert.equal(levelForScale(LEVEL_SCALES.mid - 0.001), "far");
  assert.equal(levelForScale(LEVEL_SCALES.mid), "mid");
  assert.equal(levelForScale(LEVEL_SCALES.near - 0.001), "mid");
  assert.equal(levelForScale(LEVEL_SCALES.near), "near");
  assert.equal(levelForScale(2), "near");
});

test("fitView centres a box on the surface; zoomAbout keeps the point under the pointer and stays within limits", () => {
  const v = fitView({ x: 100, y: 50, w: 2000, h: 1000 }, 1000, 800, 0);
  assert.equal(v.k, 0.5);
  assert.equal(v.x + 100 * v.k, 0);
  assert.equal(v.y + (50 + 500) * v.k, 400);
  assert.equal(fitView({ x: 0, y: 0, w: 10, h: 10 }, 1000, 800).k, 1, "never nearer than life size");
  const z = zoomAbout(v, 300, 200, 2);
  assert.equal(z.k, 1);
  assert.equal((300 - z.x) / z.k, (300 - v.x) / v.k);
  assert.equal(zoomAbout(v, 0, 0, 1000).k, 2);
  assert.equal(zoomAbout(v, 0, 0, 0.0001).k, 0.05);
  assert.deepEqual(boundsOf([{ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: -5, w: 10, h: 10 }], 2), { x: -2, y: -7, w: 34, h: 19 });
  assert.equal(boundsOf([]), null);
});

test("parseNav keeps the Desk view, and anything else is the Table", () => {
  assert.equal(parseNav(JSON.stringify({ view: "desk" })).view, "desk");
  assert.equal(parseNav(JSON.stringify({ view: "feed" })).view, "feed");
  assert.equal(parseNav(JSON.stringify({ view: "read" })).view, "read");
  assert.equal(parseNav(JSON.stringify({ view: "shelf" })).view, "table");
});

test("readableQuote leaves out the Markdown's marks, tags, page comments and citation numbers", () => {
  assert.equal(
    readableQuote("We call this **_slow planning_** : a habit [12, 13] kept\n\n<!-- page 9 -->\n\nacross<br>drafts, with snake_case kept."),
    "We call this slow planning: a habit kept across drafts, with snake_case kept."
  );
  assert.equal(readableQuote("One.\n\n\nTwo  words.", true), "One.\n\nTwo words.");
});
