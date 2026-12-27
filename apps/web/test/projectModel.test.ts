// The project model: order, effective values, filters, progress, next up.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  projectQueue, nextUp, stepTarget, focusStep, themeProgress, effectivePriority, effectiveStatus, NO_FILTERS,
  type EntryState, type ListStatuses, type StateMap, type Status, type Filters,
} from "../src/utils/projectModel.ts";
import type { CatalogueLink } from "../src/utils/projectMatch.ts";
import type { PaperNode } from "../src/types.ts";
import type { Priority, ProjectEntry, ProjectSeed } from "../src/utils/projectTypes.ts";

let n = 0;
const e = (id: string, theme: string, priority: Priority, o: Partial<ProjectEntry> = {}): ProjectEntry =>
  ({ id, theme, priority, order: ++n, source_tag: "in_store", citation: "", authors: `${id}, A.`, year: 2020, title: `Title of ${id}`, notes: [{ label: "Why", text: `why ${id}` }], ...o }) as ProjectEntry;

// Theme t1 in list order: f1 (full), f2 (full, read first), f3 (full, read first), s1 (skim), c1 (cite).
// Theme t2: f4, s2, c2. Theme t3 (set aside): a1.
const seed = {
  schema: 1, id: "p", reading_order: "Start with f3 and then f2.",
  themes: ["t1", "t2", "t3"].map((id) => ({ id, code: id, title: id, summary: "", priority_notes: {} })),
  entries: [
    e("f1", "t1", "full", { number: 1 }), e("f2", "t1", "full", { number: 2, read_first: true }), e("f3", "t1", "full", { number: 3, read_first: true }),
    e("s1", "t1", "skim"), e("c1", "t1", "cite"),
    e("f4", "t2", "full", { number: 1 }), e("s2", "t2", "skim"), e("c2", "t2", "cite"),
    e("a1", "t3", "aside"),
  ],
} as unknown as ProjectSeed;

const state = (o: Record<string, EntryState> = {}): StateMap => new Map(Object.entries(o));
const ids = (q: Array<{ entry: ProjectEntry }>) => q.map((x) => x.entry.id);
const queue = (s: StateMap = state(), f: Partial<Filters> = {}, order: "list" | "deepest" | "ranked" = "list", ls?: ListStatuses) =>
  projectQueue(seed, s, new Map(), { ...NO_FILTERS, ...f }, order, ls);

test("list order: themes in seed order, read first works named first, then priority, then the list's order", () => {
  assert.deepEqual(ids(queue()), ["f3", "f2", "f1", "s1", "c1", "f4", "s2", "c2", "a1"]);
});

test("deepest first: every Read in full, then Skim, then Cite only, then Set aside", () => {
  assert.deepEqual(ids(queue(state(), {}, "deepest")), ["f3", "f2", "f1", "f4", "s1", "s2", "c1", "c2", "a1"]);
});

test("ranked: read-first globally first, then priority, then theme order", () => {
  const crossThemeSeed = {
    ...seed,
    reading_order: "Start with f4 then f2.",
    entries: seed.entries.map((x) =>
      x.id === "f4" ? { ...x, read_first: true } : x.id === "f3" ? { ...x, read_first: false } : x
    ),
  } as ProjectSeed;
  const rankedIds = ids(projectQueue(crossThemeSeed, state(), new Map(), NO_FILTERS, "ranked"));
  assert.deepEqual(rankedIds, ["f4", "f2", "f1", "f3", "s1", "s2", "c1", "c2", "a1"]);
});

test("an overridden priority sorts with its new group, after the list's own works of that priority", () => {
  const s = state({ c1: { priority: "full" }, f1: { priority: "aside" } });
  assert.deepEqual(ids(queue(s)), ["f3", "f2", "c1", "s1", "f1", "f4", "s2", "c2", "a1"]);
  assert.equal(effectivePriority(seed.entries[0], s), "aside");
  const q = queue(s);
  assert.equal(q.find((x) => x.entry.id === "f1")!.changed, true);
  assert.equal(q.find((x) => x.entry.id === "f2")!.changed, false);
  // A set aside work promoted to Skim stays in its theme, after that theme's other skims (there are none) and ahead of cite.
  assert.deepEqual(ids(queue(state({ a1: { priority: "skim" } }), {}, "deepest")).slice(4, 7), ["s1", "s2", "a1"]);
});

test("a read first work that is no longer Read in full loses its place at the head", () => {
  assert.deepEqual(ids(queue(state({ f3: { priority: "cite" } }))).slice(0, 3), ["f2", "f1", "s1"]);
});

test("filters: each group is multi choice, an empty group means all, find searches the list's and owner's notes", () => {
  assert.deepEqual(ids(queue(state(), { priorities: ["skim", "cite"] })), ["s1", "c1", "s2", "c2"]);
  const s = state({ f1: { status: "done" }, s1: { status: "reading" } });
  assert.deepEqual(ids(queue(s, { statuses: ["done", "reading"] })), ["f1", "s1"]);
  assert.deepEqual(ids(queue(s, { statuses: ["to_read"], priorities: ["full"] })), ["f3", "f2", "f4"]);
  assert.deepEqual(ids(queue(state(), { find: "WHY f4" })), ["f4"]);
  assert.deepEqual(ids(queue(state({ c2: { notes: "Remember the Zürich talk" } }), { find: "zurich" })), ["c2"]);
  assert.deepEqual(ids(queue(state(), { find: "nothing like this" })), []);
});

test("availability filter uses the link's stage", () => {
  const link = (stage: number): CatalogueLink => ({ node: { id: "x", stage } as unknown as PaperNode, how: "doi" });
  const links = new Map([["f1", link(5)], ["f2", link(2)]]);
  const q = (a: Array<"library" | "candidate" | "none">) => ids(projectQueue(seed, state(), links, { ...NO_FILTERS, availability: a }, "list"));
  assert.deepEqual(q(["library"]), ["f1"]);
  assert.deepEqual(q(["candidate"]), ["f2"]);
  assert.equal(q(["none"]).length, 7);
});

test("effective status: owner's own, else the reading list row of the linked work, else to read", () => {
  const entry = seed.entries[0];
  const link = { node: { id: "node1" } as unknown as PaperNode, how: "doi" } as CatalogueLink;
  const list: ListStatuses = new Map<string, Status>([["node1", "reading"]]);
  assert.equal(effectiveStatus(entry, state(), link, list), "reading");
  assert.equal(effectiveStatus(entry, state({ f1: { status: "done" } }), link, list), "done");
  assert.equal(effectiveStatus(entry, state(), undefined, list), "to_read");
  assert.equal(effectiveStatus(entry, state(), link, new Map()), "to_read");
  assert.equal(effectiveStatus(entry, state({ f1: { status: null } }), link, list), "reading", "a cleared status falls back");
});

test("themeProgress counts by effective priority and counts done works", () => {
  const s = state({ f1: { status: "done" }, f2: { status: "done" }, s1: { status: "done" }, c1: { priority: "full", status: "done" } });
  const t1 = themeProgress(seed, s, new Map(), "t1");
  assert.equal(t1.total, 5);
  assert.equal(t1.done, 4);
  assert.deepEqual(t1.byPriority.full, { total: 4, done: 3 });
  assert.deepEqual(t1.byPriority.skim, { total: 1, done: 1 });
  assert.deepEqual(t1.byPriority.cite, { total: 0, done: 0 });
  const all = themeProgress(seed, s, new Map());
  assert.equal(all.total, 9);
  assert.deepEqual(all.byPriority.full, { total: 5, done: 3 });
});

test("nextUp skips done works and says null when everything shown is done", () => {
  const s = state({ f3: { status: "done" }, f2: { status: "done" } });
  assert.equal(nextUp(queue(s))!.entry.id, "f1");
  assert.equal(nextUp(queue(s, { priorities: ["aside"] }))!.entry.id, "a1");
  const allDone = state(Object.fromEntries(seed.entries.map((x) => [x.id, { status: "done" as const }])));
  assert.equal(nextUp(queue(allDone)), null);
  assert.equal(nextUp([]), null);
});

test("stepTarget: neighbours in the queue; from a work that left the queue, the nearest one in it", () => {
  const all = queue();
  // f1 is now Reading, so a "To read" filter drops it; Next goes to the work after it, not the start.
  const s = state({ f1: { status: "reading" } });
  const toRead = queue(s, { statuses: ["to_read"] });
  const allNow = projectQueue(seed, s, new Map(), NO_FILTERS, "list");
  assert.deepEqual(ids(all).slice(0, 4), ["f3", "f2", "f1", "s1"]);
  assert.ok(!ids(toRead).includes("f1"));
  assert.equal(stepTarget(allNow, toRead, "f1", 1)?.entry.id, "s1");
  assert.equal(stepTarget(allNow, toRead, "f1", -1)?.entry.id, "f2");
  // Inside the queue: plain neighbours, and nothing past either end.
  assert.equal(stepTarget(allNow, toRead, "f2", 1)?.entry.id, "s1");
  assert.equal(stepTarget(allNow, toRead, "f3", -1), undefined);
  assert.equal(stepTarget(allNow, toRead, "a1", 1), undefined);
  // The last work, out of the queue: nothing follows.
  const s2 = state({ a1: { status: "reading" } });
  assert.equal(stepTarget(projectQueue(seed, s2, new Map(), NO_FILTERS, "list"), queue(s2, { statuses: ["to_read"] }), "a1", 1), undefined);
  // Unknown work: the ends of the queue.
  assert.equal(stepTarget(allNow, toRead, "zz", 1)?.entry.id, "f3");
});

test("focusStep: priority order, passing over works marked done going forward, plain neighbour going back", () => {
  const s = state({ f4: { status: "done" }, s1: { status: "done" } });
  const all = projectQueue(seed, s, new Map(), NO_FILTERS, "deepest");
  // Deepest first: f3 f2 f1 f4 s1 s2 c1 c2 a1. From f1, f4 and s1 are done: Next is s2.
  assert.equal(focusStep(all, all, "f1", 1)?.entry.id, "s2");
  assert.equal(focusStep(all, all, "s2", -1)?.entry.id, "s1");
  // Nothing after the last work.
  assert.equal(focusStep(all, all, "a1", 1), undefined);
  // Everything ahead done (as under a Done filter): the plain neighbour, so Next still moves.
  const late = state({ c2: { status: "done" }, a1: { status: "done" } });
  const allLate = projectQueue(seed, late, new Map(), NO_FILTERS, "deepest");
  assert.equal(focusStep(allLate, allLate, "c1", 1)?.entry.id, "c2");
  const doneOnly = projectQueue(seed, late, new Map(), { ...NO_FILTERS, statuses: ["done"] }, "deepest");
  assert.equal(focusStep(allLate, doneOnly, "c2", 1)?.entry.id, "a1");
});

test("key works come before the other full reads, and count apart from them", () => {
  const s = state({ s1: { priority: "key", status: "done" } });
  assert.deepEqual(ids(queue(s, {}, "deepest")).slice(0, 2), ["s1", "f3"]);
  assert.deepEqual(themeProgress(seed, s, new Map(), "t1").byPriority.key, { total: 1, done: 1 });
  assert.deepEqual(themeProgress(seed, s, new Map(), "t1").byPriority.full, { total: 3, done: 0 });
});
