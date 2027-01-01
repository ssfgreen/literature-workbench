// How the owner's feed chooses (src/utils/feedRank.ts): the worked examples of docs/specs/own-feed.md, and
// the rules a day's set keeps. Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays } from "@lit-workbench/core/memory";
import { FEED_DEFAULTS, contentWords, historyOf, rankFeed, underOneId, type FeedConfig, type FeedPick, type FeedProject } from "../src/utils/feedRank.ts";
import { layoutOf, type OwnItem } from "../src/utils/ownFeed.ts";
import type { FeedEvent } from "../src/utils/ownFeedStore.ts";
import type { ProjectEntry } from "../src/utils/projectTypes.ts";

const TODAY = "2027-03-10";
const ago = (n: number) => addDays(TODAY, -n);
/** Return days without the spread, so that sums can be checked. */
const EXACT: FeedConfig = { ...FEED_DEFAULTS, jitter: 0 };

/** Words have no digits: a name of letters only for each number. */
const letters = (s: string) => s.replace(/\d/g, (d) => "abcdefghij"[Number(d)]);

const entry = (id: string, more: Partial<ProjectEntry> = {}): ProjectEntry =>
  ({ id, theme: "t1", priority: "key", order: 1, source_tag: "in_library", citation: id, authors: "A. Okafor", year: 2021, title: id, notes: [], ...more }) as ProjectEntry;
const item = (id: string, more: Partial<OwnItem> = {}): OwnItem => ({
  id: `text:${id}`, kind: "text", ref: id, paperId: `paper-${id}`, inCatalogue: true, entry: entry(`paper-${id}`), label: "Okafor 2021", title: "Gadgets", type: "green",
  quote: letters(`w${id}ord q${id}uote l${id}antern`), comment: "", heading: "", page: 1, day: ago(200), ...more,
});
const PROJECT: FeedProject = { id: "p", title: "Planning Is Not a Document", thesis: "", priorityOf: () => undefined, themes: new Map([["t1", "Tools"]]), keywordsOf: () => [] };
const rank = (items: OwnItem[], events: FeedEvent[] = [], more: { project?: Partial<FeedProject>; config?: Partial<FeedConfig>; today?: string; batches?: number } = {}): FeedPick[][] =>
  rankFeed(items, events, { ...PROJECT, ...more.project }, more.today ?? TODAY, more.batches ?? 1, { ...EXACT, ...more.config });
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.0015, `${a} is not ${b}`);
/** The score with taste and chance at a half, as in the examples. */
const scoreOf = (p: FeedPick) => p.score - FEED_DEFAULTS.weights.chance * (p.parts.chance - 0.5);
const many = (n: number, make: (i: number) => Partial<OwnItem> = () => ({})) => Array.from({ length: n }, (_, i) => item(`n${String(i).padStart(3, "0")}`, make(i)));

test("A: fresh, important and commented on comes high, and says why", () => {
  const e = entry("paper-a", { notes: [{ label: "For this paper", text: "lantern harbour compass" }] });
  const [[a]] = rank([item("a", { entry: e, quote: "The lantern near a harbour", comment: "compass", day: ago(2) })]);
  near(a.parts.relevance, 0.925);
  near(a.parts.timing, 0.892);
  near(scoreOf(a), 0.866);
  assert.equal(a.why, "New: highlighted 2 days ago. Key for Planning Is Not a Document: you marked it Use.");
});

test("B: old and peripheral scores low", () => {
  const [[b]] = rank([item("b", { entry: entry("paper-b", { priority: "skim" }), type: "grey" })]);
  near(scoreOf(b), 0.509);
});

test("C: due back, but like something seen this fortnight", () => {
  const e = entry("paper-c", { notes: [{ label: "Why", text: "alpine bronze" }] });
  const c = item("c", { entry: e, type: "yellow", quote: "alpine bronze cedar delta ember flint grove" });
  const other = item("o", { quote: "alpine bronze cedar delta quartz raven sable" }); // 4 of 10 words in common
  const got = rank([c, other], [["text:c", "seen", ago(10)], ["text:o", "seen", ago(5)]]).flat();
  assert.deepEqual(got.map((p) => p.item.id), ["text:c"], "the other is not due");
  near(got[0].parts.relevance, 0.71);
  near(got[0].parts.timing, 0.771);
  near(got[0].parts.novelty, 0.6);
  near(scoreOf(got[0]), 0.675);
  assert.match(got[0].why, /^Back after 10 days, second time\./);
});

test("D: what is not due yet stays away", () => {
  assert.deepEqual(rank([item("d")], [["text:d", "seen", ago(3)]]), []);
});

test("E: a highlight whose Memory prompt is near waits, when the feed may read that", () => {
  const due = (...days: number[]) => ({ project: { memory: new Map([["text:e", days.map((d) => addDays(TODAY, d))]]) } });
  assert.deepEqual(rank([item("e")], [], due(2)), []);
  assert.deepEqual(rank([item("e")], [], due(-9)), [], "overdue: it is still to be answered");
  assert.deepEqual(rank([item("e")], [], due(1, 60)), [], "whichever of its prompts it is");
  assert.equal(rank([item("e")], [], due(40)).flat().length, 1);
  assert.equal(rank([item("e")]).flat().length, 1, "without leave, prompts change nothing");
});

test("F: one paper does not take the day, and notes do not either", () => {
  const same = { paperId: "one", entry: entry("one"), comment: "mine", day: TODAY };
  const flood = [...many(5, () => same), ...many(8, (i) => ({ id: `text:z${i}`, entry: entry(`z${i}`, { priority: "cite" }) }))];
  assert.equal(rank(flood).flat().filter((p) => p.item.paperId === "one").length, 3);

  const notes = many(15, (i) => ({ id: `note:p:n${i}:use`, kind: "note", quote: "", comment: letters(`t${i}hought w${i}ritten d${i}own`), heading: "Use", paperId: `np${i >> 1}`, day: TODAY }));
  const day = rank([...notes, ...many(30)]).flat();
  const shown = day.filter((p) => p.item.kind === "note");
  assert.equal(day.length, 20);
  assert.equal(shown.length, FEED_DEFAULTS.maxNotes);
  assert.equal(new Set(shown.map((p) => p.item.paperId)).size, shown.length, "one from a paper's note in a day");
});

test("G: each answer sets when an item comes back", () => {
  const first: FeedEvent[] = [["text:g", "seen", ago(8)]];
  const next = (...kinds: string[]) => {
    const h = historyOf([...first, ["text:g", "seen", ago(1)], ...kinds.map((k): FeedEvent => ["text:g", k, ago(1)])], TODAY, EXACT).get("text:g")!;
    return [h.level, h.nextDue];
  };
  const in_ = (days: number) => addDays(ago(1), days);
  assert.deepEqual(next(), [2, in_(21)]);
  assert.deepEqual(next("more"), [1, in_(7)]);
  assert.deepEqual(next("open"), [1, in_(7)]);
  assert.deepEqual(next("less"), [3, in_(60)]);
  assert.deepEqual(next("prompt"), [4, in_(180)]);
  assert.deepEqual(next("forgot"), [0, in_(2)]);
  const spread = historyOf(first, TODAY).get("text:g")!.nextDue;
  assert.ok(spread >= addDays(ago(8), 6) && spread <= addDays(ago(8), 8));
});

test("H: a day's set is the same however often it is asked for, whatever is answered today", () => {
  const items = many(60, (i) => ({ comment: i % 3 ? "" : letters(`r${i}emark`) }));
  const ids = (events: FeedEvent[], today = TODAY) => rank(items, events, { today }).flat().map((p) => p.item.id);
  const a = ids([]);
  assert.deepEqual(ids([]), a);
  assert.deepEqual(ids(a.slice(0, 9).flatMap((id): FeedEvent[] => [[id, "seen", TODAY], [id, "less", TODAY]])), a);
  assert.notDeepEqual(ids([], addDays(TODAY, 1)), a, "another day, another order");
  assert.ok(!ids([[a[0], "hide", TODAY]]).includes(a[0]), "except for what is hidden, which goes at once");
});

test("more batches add to the day and never change or repeat what came before", () => {
  const items = many(70);
  const [one] = rank(items);
  const three = rank(items, [], { batches: 3 });
  assert.deepEqual(three[0], one);
  assert.deepEqual(three.map((b) => b.length), [20, 10, 10]);
  assert.equal(new Set(three.flat().map((p) => p.item.id)).size, 40);
  assert.equal(rank(many(5), [], { batches: 3 }).flat().length, 5, "and it ends");
});

test("a day has some new, some returning and some from less important papers", () => {
  const fresh = many(40, () => ({ day: TODAY, comment: "mine" }));
  const back = many(20, (i) => ({ id: `text:b${i}`, paperId: `b${i}`, entry: entry(`b${i}`, { priority: "aside" }), type: "grey" }));
  const day = rank([...fresh, ...back], back.map((b): FeedEvent => [b.id, "seen", ago(8)])).flat();
  assert.ok(day.filter((p) => p.history).length >= FEED_DEFAULTS.minReturning);
  assert.ok(day.filter((p) => !p.history).length >= FEED_DEFAULTS.minNew);
  const only = rank([...fresh, ...many(6, (i) => ({ id: `text:w${i}`, paperId: `w${i}`, entry: entry(`w${i}`, { priority: "cite" }), type: "grey" }))]).flat();
  assert.ok(only.filter((p) => p.item.entry?.priority === "cite").length >= FEED_DEFAULTS.wildcards);
});

test("More and Less on an item count for others of its theme and keywords", () => {
  const items = [item("x", { entry: entry("paper-x", { theme: "t2" }) }), item("y", { entry: entry("paper-y", { theme: "t2", priority: "skim" }) }), item("z")];
  const taste = (kind: string) => new Map(rank(items, [["text:x", kind, ago(1)]]).flat().map((p) => [p.item.ref, p.parts.taste]));
  assert.equal(taste("more").get("y"), 0.75);
  assert.equal(taste("less").get("y"), 0.25);
  assert.equal(taste("more").get("z"), 0.5);
});

test("the owner's own priority counts, and words in common with the paper being written", () => {
  const relevance = (more: Partial<FeedProject>) => rank([item("a", { quote: "the lantern of planning" })], [], { project: { title: "P", ...more } })[0][0].parts.relevance;
  assert.ok(relevance({ priorityOf: () => "aside" }) < relevance({}));
  assert.ok(relevance({ thesis: "A lantern for planning" }) > relevance({}));
  assert.deepEqual([...contentWords("The teachers' plans, and WITH plans: what they planned")], ["teacher", "plan", "planned"]);
});

test("nearly the same passage of one paper comes once in a day", () => {
  const quote = "alpine bronze cedar delta ember flint grove harbour indigo";
  const same = { paperId: "one", entry: entry("one") };
  assert.equal(rank([item("a", { ...same, quote }), item("b", { ...same, quote: `${quote} jasper` })]).flat().length, 1);
});

test("a comment is hidden behind a tap once its highlight has come back a few times", () => {
  const seen: FeedEvent[] = [["text:r", "seen", ago(40)], ["text:r", "seen", ago(30)]];
  const how = (more: Partial<OwnItem>, config: Partial<FeedConfig> = {}) => rank([item("r", more)], seen, { config })[0][0].presentation;
  assert.equal(how({ comment: "mine" }), "reveal");
  assert.equal(how({}), "plain", "nothing to recall without a comment");
  assert.equal(how({ comment: "mine" }, { revealFromLevel: null }), "plain", "switched off");
  assert.equal(rank([item("r", { comment: "mine" })])[0][0].presentation, "plain");
});

test("two papers on one thing stand side by side", () => {
  const extend = (id: string, relation: "extends" | "against") => item(id, { entry: entry(`paper-${id}`, { relation }), quote: `lantern harbour compass ${id}only` });
  const day = rank([extend("a", "extends"), ...many(6), extend("b", "against")]).flat();
  const at = day.findIndex((p) => p.pair);
  assert.deepEqual([day[at].item.ref, day[at + 1].item.ref].sort(), ["a", "b"]);
  assert.equal(day[at].pair!.with, day[at + 1].item.id);
  assert.equal(day[at].pair!.on, "One you build on, one you argue with");
  assert.equal(day.filter((p) => p.pair).length, 2);
});

test("neighbours differ in paper and in layout where they can", () => {
  const long = (i: number) => letters(`p${i}assage `).repeat(18).trim();
  const day = rank(many(20, (i) => ({ paperId: `q${i % 8}`, entry: entry(`q${i % 8}`), quote: i % 2 ? long(i) : letters(`s${i}hort w${i}ords`), comment: i % 4 ? "" : letters(`r${i}emark`) })), [], { config: { maxPairs: 0 } }).flat();
  const next = day.slice(1).map((p, i) => [p, day[i]] as const);
  assert.ok(next.every(([a, b]) => a.item.paperId !== b.item.paperId));
  const repeats = next.filter(([a, b]) => layoutOf(a.item) === layoutOf(b.item)).length;
  assert.ok(repeats <= 4, `${repeats} neighbours with one layout`);
});

test("after some are hidden, asking for more gives those not shown yet", () => {
  const items = many(25);
  const [first] = rank(items);
  const ids = first.map((p) => p.item.id);
  const hides = ids.slice(0, 5).map((id): FeedEvent => [id, "hide", TODAY]);
  const [next, ...none] = rankFeed(items, hides, PROJECT, TODAY, 2, EXACT, [ids]);
  assert.equal(none.length, 0);
  assert.deepEqual(next.map((p) => p.item.id).sort(), items.map((i) => i.id).filter((id) => !ids.includes(id)).sort());
});

test("a passage on the page that goes by another id since does not come again", () => {
  const items = [item("m", { id: "text:new", also: ["zotero:A/K"] }), ...many(3)];
  assert.ok(!rankFeed(items, [], PROJECT, TODAY, 2, EXACT, [["zotero:A/K"]]).flat().some((p) => p.item.id === "text:new"));
});

test("only the share of each weight counts", () => {
  const w = FEED_DEFAULTS.weights;
  const doubled = Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v * 2])) as typeof w;
  near(rank([item("a")], [], { config: { weights: doubled } })[0][0].score, rank([item("a")])[0][0].score);
});

test("a passage marked twice has one history, whichever mark it goes by now", () => {
  const one = item("m", { id: "zotero:A/K", also: ["text:m1"] });
  assert.deepEqual(underOneId([one], [["text:m1", "seen", ago(1)]]), [["zotero:A/K", "seen", ago(1)]]);
  assert.deepEqual(rank([one], [["text:m1", "hide", ago(9)]]), []);
  assert.deepEqual(rank([one], [], { project: { memory: new Map([["text:m1", [TODAY]]]) } }), []);
});
