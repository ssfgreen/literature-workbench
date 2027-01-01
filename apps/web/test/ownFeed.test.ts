// The owner's feed: what it is made of, how each item is laid out, and its record (src/utils/ownFeed.ts,
// ownFeedStore.ts, findPassage.ts). Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { passagesIn } from "../src/utils/findPassage.ts";
import { layoutOf, noteSections, ownItems, placeOfItem, type FeedHighlight } from "../src/utils/ownFeed.ts";
import { applyFeedOps, nextFeedWrite, parseStoredFeed, queueFeedOp, type FeedEvent, type FeedOp } from "../src/utils/ownFeedStore.ts";
import { parseUrlState } from "../src/utils/urlRouter.ts";

const highlight = (more: Partial<FeedHighlight>): FeedHighlight => ({ kind: "text", ref: "m1", paper_id: "okafor2021", quote: "Recall fell once the gadget was removed.", comment: null, colour: "yellow", page: 4, when: "2026-02-02T10:00:00Z", made: "2026-02-01T10:00:00Z", ...more });
const entry = (id: string, theme: string, more = {}) => ({ id, theme, priority: "key", order: 1, source_tag: "in_library", citation: "", authors: "Okafor, A. and Lindqvist, B.", year: 2021, title: `About ${id}`, notes: [], ...more });
const seed = { id: "list-1", notes_from: "mother", title: "List", brief: "", themes: [], entries: [entry("e1", "t1"), entry("e2", "t2")] } as any;
const node = (id: string, title: string) => ({ id, title, authors: ["Cy Placeholder"], year: 2020 }) as any;
const nodes = new Map([["okafor2021", node("okafor2021", "Gadgets")], ["elsewhere", node("elsewhere", "Not on the list")]]);
const links = new Map([["e1", { node: nodes.get("okafor2021") }]]) as any;
const items = (hs: FeedHighlight[], notes: any[] = [], section: string | null = null) => ownItems(seed, links, nodes, hs, notes, section);

test("a highlight is an item with its type, paper and place, under either id of its work", () => {
  const [a, b] = items([highlight({ comment: " mine " }), highlight({ ref: "m2", paper_id: "e1", quote: "Another passage of the paper.", colour: "red", page: null })]);
  assert.deepEqual([a.id, a.type, a.comment, a.label, a.day, placeOfItem(a), a.entry?.id], ["text:m1", "yellow", "mine", "Okafor and Lindqvist 2021", "2026-02-01", "p. 4", "e1"]);
  assert.deepEqual([b.paperId, b.type, placeOfItem(b)], ["okafor2021", "red", "Full text"]);
});

test("a passage marked in two places comes once: the one with a comment", () => {
  const got = items([highlight({ kind: "zotero", ref: "A/K", quote: "Recall fell, once the gadget was  removed", made: "2026-03-01" }), highlight({ comment: "mine" })]);
  assert.deepEqual(got.map((i) => [i.id, i.also]), [["text:m1", ["zotero:A/K"]]]);
});

test("a comment from Zotero comes without its tags, and a paper without authors by its title alone", () => {
  const bare = new Map([["bare", { id: "bare", title: "No names", authors: [], year: 2020 } as any]]);
  const [a] = ownItems(seed, links, bare, [highlight({ kind: "zotero", paper_id: "bare", comment: "Mine: <b>a < b</b> <i>always</i>" })], []);
  assert.deepEqual([a.comment, a.label, a.title], ["Mine: a < b always", "2020", "No names"]);
});

test("papers off the list come with the whole list and not with a section; unknown ones never do", () => {
  const hs = [highlight({}), highlight({ ref: "m2", paper_id: "elsewhere" }), highlight({ ref: "m3", paper_id: "nowhere" })];
  assert.deepEqual(items(hs).map((i) => [i.ref, i.entry?.id ?? null]), [["m1", "e1"], ["m2", null]]);
  assert.deepEqual(items(hs, [], "t1").map((i) => i.ref), ["m1"]);
  assert.deepEqual(items(hs, [], "t2"), []);
});

test("a note comes in its sections, and keeps its identity when a list shares notes", () => {
  const notes = [{ entry: "e1", updated_at: "2026-04-01T00:00:00Z", notes: "## Use to me\nBuild on this for the second study.\n\n**Method:** a survey of forty invented teachers\n\n---\n## Empty\n\n**Limits**\nshort" }];
  const got = items([], notes);
  assert.deepEqual(got.map((i) => [i.id, i.heading]), [["note:mother:e1:use-to-me", "Use to me"], ["note:mother:e1:method", "Method"]]);
  assert.equal(got[1].comment, "a survey of forty invented teachers");
  assert.deepEqual(noteSections("Just some words that were typed in a row."), [{ heading: "", text: "Just some words that were typed in a row." }]);
});

test("the layout comes from how long the quotation and the comment are", () => {
  const of = (q: number, c: number, kind: "text" | "note" = "text") => layoutOf({ kind, quote: "q".repeat(q), comment: "c".repeat(c) });
  assert.equal(of(20, 0), "term");
  assert.equal(of(100, 0), "pull");
  assert.equal(of(100, 30), "reply");
  assert.equal(of(200, 0), "plain");
  assert.equal(of(200, 30), "margin");
  assert.equal(of(200, 150), "thought");
  assert.equal(of(50, 70), "thought", "a comment longer than its quotation leads");
  assert.equal(of(500, 0), "passage");
  assert.equal(of(500, 30), "passage");
  assert.equal(of(0, 60, "note"), "note");
});

test("changes lie over the record, and the last one on a thing wins", () => {
  const base: FeedEvent[] = [["text:a", "seen", "2026-01-01"], ["text:a", "hide", "2026-01-01"]];
  const ops = ([{ op: "add", item: "text:a", kind: "more", day: "2026-01-02" }, { op: "remove", item: "text:a", kind: "hide" }] as FeedOp[]).reduce(queueFeedOp, [] as FeedOp[]);
  assert.deepEqual(applyFeedOps(base, ops), [["text:a", "seen", "2026-01-01"], ["text:a", "more", "2026-01-02"]]);
  const undone = queueFeedOp(ops, { op: "remove", item: "text:a", kind: "more", day: "2026-01-02" });
  assert.equal(undone.filter((o) => o.kind === "more").length, 1);
  assert.deepEqual(applyFeedOps(base, undone), [["text:a", "seen", "2026-01-01"]]);
  const write = nextFeedWrite(ops)!;
  assert.deepEqual(write.body, { add: [{ item: "text:a", kind: "more", day: "2026-01-02" }], remove: [{ item: "text:a", kind: "hide" }] });
  assert.equal(nextFeedWrite(ops, 1)!.sent.length, 1);
  assert.equal(nextFeedWrite([]), null);
});

test("what the browser kept is read whatever it holds", () => {
  for (const raw of [null, "", "{", "3", '{"events":4,"ops":[null,{"op":"add"}]}']) assert.deepEqual(parseStoredFeed(raw), { events: [], ops: [] });
  assert.deepEqual(parseStoredFeed('{"events":[["text:a","seen","2026-01-01"],["x"]],"ops":[{"op":"remove","item":"text:a","kind":"hide"}]}'), { events: [["text:a", "seen", "2026-01-01"]], ops: [{ op: "remove", item: "text:a", kind: "hide" }] });
});

test("a quotation is found in text read by another program", () => {
  const text = "One. The ﬁrst gad-\nget  lowers \u201crecall\u201d by half. Two.";
  const [f] = passagesIn(text, 'first gadget lowers "recall"');
  assert.equal(text.slice(f.from, f.to), "ﬁrst gad-\nget  lowers \u201crecall");
  assert.deepEqual(passagesIn(text, "nowhere to be seen"), []);
  assert.deepEqual(passagesIn(text, "One"), [], "too short to tell");
  assert.equal(passagesIn("again and again and again", "again and").length, 2);
  const long = "the opening words of a passage that goes on for quite some time in the text";
  assert.equal(passagesIn(`x ${long}`, `${long} and then differs altogether`).length, 1, "its first words will do");
});

test("the address of a Zotero highlight's passage is read", () => {
  assert.equal(parseUrlState("?tab=paper&paper=p&reader=1&mark=zotero%3AAB12%2FCD34").mark, "zotero:AB12/CD34");
  assert.equal(parseUrlState("?tab=paper&paper=p&mark=zotero%3AAB12").mark, undefined);
});
