// The Feed view's pure parts: the shape a card takes, the order, and the pairs and threads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDeskCards, type IdeaCard } from "../src/utils/deskLayout.ts";
import { BLANK_CARD_STATE, type DeskCardState } from "../src/utils/deskStore.ts";
import {
  GROUP_EVERY, PAIR_MIN_GAP, THREAD_MAX, buildFeed, buildGroups, feedCards, mixShapes, feedCounts, filterFeed, foldAt, itemHas, memberIds, numberIn, shapeOf, shortAuthors, spreadPapers, tasteOf,
  type FeedCard,
} from "../src/utils/feedModel.ts";
import type { ProjectEntry, ProjectSeed } from "../src/utils/projectTypes.ts";

// Invented entries and cards throughout.
const themes = [{ id: "t1", code: "T1", title: "Theme", summary: "", priority_notes: {} }];
const entry = (id: string, year: number): ProjectEntry =>
  ({ id, theme: "t1", priority: "skim", order: 1, source_tag: "in_store", citation: "", authors: `${id}, A.`, year, title: `Title of ${id}`, notes: [] }) as unknown as ProjectEntry;
const idea = (paper: string, seq: number, o: Partial<IdeaCard> = {}): IdeaCard => ({
  id: `${paper}.${seq}`, paper_id: paper, entry_id: paper, seq, source: "text", page: 2,
  quote: `An invented quotation number ${seq} of ${paper}, long enough to pass as a sentence from a paper, and then a little longer still.`,
  idea: `Idea ${seq} of ${paper}.`, keywords: ["k1"], weight: "support", stale: false, ...o,
});
const st = (o: Partial<DeskCardState>): DeskCardState => ({ ...BLANK_CARD_STATE, ...o });
/** Papers p0..p(n-1), one a year from 2000, each with `per` cards. */
function deck(papers: number, per: number, o: (p: number, s: number) => Partial<IdeaCard> = () => ({})): FeedCard[] {
  const entries = Array.from({ length: papers }, (_, p) => entry(`p${p}`, 2000 + p));
  const cards = entries.flatMap((e, p) => Array.from({ length: per }, (_, s) => idea(e.id, s + 1, o(p, s + 1))));
  return feedCards(buildDeskCards({ entries, themes } as unknown as ProjectSeed, new Map(), cards), {});
}

test("shapeOf: a short quotation stands alone, a percentage leads, a long passage folds, the rest lead with the idea", () => {
  assert.deepEqual(shapeOf({ quote: "A short invented line." }), { shape: "quote", number: null });
  assert.deepEqual(shapeOf({ quote: "Participants agreed 86% of the time, against 50% by chance." }), { shape: "number", number: "86%" });
  assert.deepEqual(shapeOf({ quote: "x".repeat(200) }), { shape: "idea", number: null });
  assert.deepEqual(shapeOf({ quote: `${"Word ".repeat(90)}and 12 % more.` }), { shape: "long", number: null });
  // The length is the length as read: Markdown marks and page comments do not count.
  assert.equal(shapeOf({ quote: `**_${"y".repeat(100)}_**<!-- page 3 -->` }).shape, "quote");
});

test("numberIn finds a percentage as printed and nothing else", () => {
  assert.equal(numberIn("It fell by 15.5 % in the second wave."), "15.5%");
  assert.equal(numberIn("In 2021 we asked 22 teachers."), null);
  assert.equal(numberIn("Version v2.50% is not a figure."), null);
});

test("foldAt cuts a long passage at a sentence end, else at a space", () => {
  const two = `${"First sentence here. ".repeat(10)}`.trim();
  const cut = foldAt(two, 50);
  assert.equal(two.slice(0, cut), "First sentence here. First sentence here.");
  assert.equal(foldAt("short", 50), 5);
  const run = "word ".repeat(30).trim();
  assert.equal(run.slice(0, foldAt(run, 22)), "word word word word");
});

test("feedCards leaves out placeholders and what the owner hid", () => {
  const entries = [entry("a", 2001), entry("b", 2002)];
  const desk = buildDeskCards({ entries, themes } as unknown as ProjectSeed, new Map(), [idea("a", 1), idea("a", 2)]);
  assert.equal(desk.length, 3);
  assert.deepEqual(feedCards(desk, { "a.2": st({ hidden: true }) }).map((c) => c.id), ["a.1"]);
});

test("buildFeed is steady for a seed, changes with it, and holds every card once", () => {
  const cards = deck(12, 3, (p) => ({ keywords: [`k${p % 4}`] }));
  const a = buildFeed(cards, {}, { seed: "p:1" });
  const b = buildFeed(cards, {}, { seed: "p:1" });
  const c = buildFeed(cards, {}, { seed: "p:2" });
  const ids = (items: typeof a) => items.flatMap(memberIds);
  assert.deepEqual(ids(a), ids(b));
  assert.notDeepEqual(ids(a), ids(c));
  assert.deepEqual([...ids(a)].sort(), cards.map((x) => x.id).sort());
  // Some of it is brought together, and no more than one item in GROUP_EVERY.
  const groups = a.filter((i) => i.kind !== "single");
  assert.ok(groups.length >= 1);
  assert.ok(groups.length <= Math.ceil(a.length / GROUP_EVERY));
});

test("the order leans towards the owner's key ring and what they liked, and marks unread papers", () => {
  const cards = deck(30, 1, (p) => ({ keywords: [p === 7 ? "rare" : `k${p}`] }));
  const state = { "p7.1": st({ ring: "key", liked: true }) };
  assert.deepEqual([...tasteOf(cards, state)], [["rare", 1]]);
  let first = 0;
  for (let day = 0; day < 40; day++) if (memberIds(buildFeed(cards, state, { seed: `d${day}` })[0])[0] === "p7.1") first++;
  let plain = 0;
  for (let day = 0; day < 40; day++) if (memberIds(buildFeed(cards, {}, { seed: `d${day}` })[0])[0] === "p7.1") plain++;
  assert.ok(first > plain + 5, `${first} against ${plain}`);

  const feed = buildFeed(cards, {}, { seed: "x", readDepth: new Map([["p1", "fulltext_unread"], ["p2", "human_read_deep"]]) });
  const single = (id: string) => feed.find((i) => i.kind === "single" && i.id === id) as { unread: boolean };
  assert.equal(single("p1.1").unread, true);
  assert.equal(single("p2.1").unread, false);
  assert.equal(single("p3.1").unread, false);
});

test("a keyword filter keeps only its cards and makes no pairs or threads", () => {
  const cards = deck(12, 2, (p) => ({ keywords: [p % 2 ? "odd" : "even"] }));
  const feed = buildFeed(cards, {}, { seed: "s", keyword: "odd" });
  assert.equal(feed.length, 12);
  assert.ok(feed.every((i) => i.kind === "single" && i.card.idea.keywords.includes("odd")));
});

test("spreadPapers keeps two cards of one paper apart where it can", () => {
  const p = (paperId: string, n: number) => ({ paperId, n });
  const out = spreadPapers([p("a", 1), p("a", 2), p("a", 3), p("b", 1), p("c", 1), p("b", 2)]);
  for (let i = 1; i < out.length - 1; i++) assert.notEqual(out[i].paperId, out[i - 1].paperId);
  assert.equal(out.length, 6);
  // Nothing else to put between them: they still all come out.
  assert.deepEqual(spreadPapers([p("a", 1), p("a", 2)]).map((x) => x.n), [1, 2]);
});

test("mixShapes brings another shape forward after two of a kind, without putting one paper's cards together", () => {
  const it = (shape: string, paperId: string) => ({ shape, card: { paperId } });
  const out = mixShapes([it("idea", "a"), it("idea", "b"), it("idea", "c"), it("idea", "d"), it("quote", "b"), it("number", "e"), it("idea", "f")]);
  // The quotation is of paper b, which has just been: the number comes forward first.
  assert.deepEqual(out.map((x) => `${x.shape}:${x.card.paperId}`), ["idea:a", "idea:b", "number:e", "idea:c", "idea:d", "quote:b", "idea:f"]);
  assert.equal(mixShapes([it("idea", "a"), it("idea", "b"), it("idea", "c")]).length, 3);
});

test("buildGroups: a thread is one short quotation a paper, oldest first; a pair is the oldest and newest, years apart", () => {
  const cards = deck(6, 2, () => ({ keywords: ["shared"] }));
  const [thread] = buildGroups(cards, 1, () => 0.5);
  assert.equal(thread.kind, "thread");
  assert.equal(thread.id, "thread:shared");
  assert.equal(thread.cards.length, THREAD_MAX);
  assert.equal(new Set(thread.cards.map((c) => c.paperId)).size, THREAD_MAX);
  assert.deepEqual(thread.cards.map((c) => c.entry.year), [...thread.cards.map((c) => c.entry.year)].sort());
  assert.equal(thread.cards[0].paperId, "p0");
  assert.equal(thread.cards[THREAD_MAX - 1].paperId, "p5");
  assert.equal(thread.span, 5);

  // Two papers on a keyword, far enough apart: a pair. Too close: nothing.
  const far = deck(PAIR_MIN_GAP + 1, 1, (p) => ({ keywords: [p === 0 || p === PAIR_MIN_GAP ? "old-new" : `k${p}`] }));
  const pair = buildGroups(far, 3, () => 0.5).find((g) => g.keyword === "old-new");
  assert.equal(pair?.kind, "pair");
  assert.deepEqual(pair?.cards.map((c) => c.paperId), ["p0", `p${PAIR_MIN_GAP}`]);
  assert.equal(pair?.span, PAIR_MIN_GAP);
  assert.deepEqual(buildGroups(deck(2, 1, () => ({ keywords: ["near"] })), 3, () => 0.5), []);
  // No card is in two groups, and a long quotation is not threaded.
  const many = buildGroups(deck(8, 1, () => ({ keywords: ["a", "b"] })), 4, () => 0.5);
  const used = many.flatMap((g) => g.cards.map((c) => c.id));
  assert.equal(new Set(used).size, used.length);
  assert.deepEqual(buildGroups(deck(5, 1, () => ({ keywords: ["long"], quote: "z".repeat(400) })), 2, () => 0.5), []);
});

test("the Saved and Liked tabs, and their counts, follow the owner's state; a group counts when all of it does", () => {
  const cards = deck(6, 2, () => ({ keywords: ["shared"] }));
  const feed = buildFeed(cards, {}, { seed: "s" });
  const group = feed.find((i) => i.kind !== "single")!;
  const state: Record<string, DeskCardState> = { "p0.1": st({ saved: true }), "p1.2": st({ liked: true, saved: true }) };
  assert.deepEqual(feedCounts(cards, state), { saved: 2, liked: 1 });
  assert.equal(filterFeed(feed, state, "all").length, feed.length);
  assert.equal(itemHas(group, state, "saved"), false);
  for (const id of memberIds(group)) state[id] = st({ saved: true });
  assert.equal(itemHas(group, state, "saved"), true);
  assert.ok(filterFeed(feed, state, "saved").some((i) => i.id === group.id));
  assert.ok(filterFeed(feed, state, "liked").every((i) => i.kind === "single"));
});

test("shortAuthors reads the family names of an entry's authors line", () => {
  assert.equal(shortAuthors("Example, A., and Sample, B."), "Example and Sample");
  assert.equal(shortAuthors("Example, A., Sample, B. C., Third, D., and Fourth, E."), "Example et al.");
  assert.equal(shortAuthors("Example, A."), "Example");
  assert.equal(shortAuthors("An Invented Institute"), "An Invented Institute");
  assert.equal(shortAuthors("Example, A.-B. & Sample, C."), "Example and Sample");
});

test("a kept card is never missing from its tab: part of a pair or thread shows alone", () => {
  const cards = deck(12, 3, () => ({ quote: "A short invented quotation that could sit in a thread of several papers." }));
  const feed = buildFeed(cards, {}, { seed: "p:1" });
  const group = feed.find((i) => i.kind !== "single")!;
  const [one, two] = memberIds(group);
  const kept = filterFeed(feed, { [one]: st({ saved: true }), [two]: st({ liked: true }) }, "saved");
  assert.deepEqual(kept.map((i) => [i.kind, i.id]), [["single", one]]);
  // Every card saved alone, on every day of a month, is in the Saved tab.
  for (let d = 1; d <= 30; d++) {
    const day = buildFeed(cards, {}, { seed: `p:${d}` });
    for (const c of cards) assert.equal(filterFeed(day, { [c.id]: st({ saved: true }) }, "saved").length, 1, `${c.id} on day ${d}`);
  }
});

test("a card the owner commented on stands alone, never inside a pair or thread", () => {
  const cards = deck(12, 3, () => ({ quote: "A short invented quotation that could sit in a thread of several papers." }));
  const plain = buildFeed(cards, {}, { seed: "p:1" });
  const state = Object.fromEntries(plain.filter((i) => i.kind !== "single").flatMap(memberIds).map((id) => [id, st({ comment: "A note." })]));
  assert.ok(Object.keys(state).length > 0);
  const feed = buildFeed(cards, state, { seed: "p:1" });
  for (const id of Object.keys(state)) assert.ok(feed.some((i) => i.kind === "single" && i.id === id), id);
  assert.equal(feed.flatMap(memberIds).length, cards.length);
});

test("numberIn passes over a confidence level, the end of a range and a negative figure", () => {
  assert.equal(numberIn("The estimate held (95% CI 1 to 2) in an invented sample."), null);
  assert.equal(numberIn("At a 95% confidence level, 40% of the invented sample agreed."), "40%");
  assert.equal(numberIn("Between 10-20% of the invented sample."), null);
  assert.equal(numberIn("It fell by -5% in the invented sample."), null);
  assert.equal(numberIn("It fell by \u22125% and then rose 12 %."), "12%");
});
