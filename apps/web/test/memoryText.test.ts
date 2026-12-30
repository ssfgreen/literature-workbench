// The words and sums of the Memory page (docs/specs/memory.md). Invented papers throughout.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HINT_LONG, HINT_VERBATIM, HINT_YES_NO, STARTERS, aboutMinutes, dayLabel, minutesFor, nextDue, paperLabel, passageTarget, promptHints, statusLabel, waitLabel, writtenToday,
} from "../src/utils/memoryText.ts";
import { cardKey, gradeCard, standing, startSession, type Session } from "../src/components/memory/session.ts";
import { gradeSchedule } from "@lit-workbench/core/memory";
import type { MemoryPrompt } from "../src/utils/memoryTypes.ts";

const prompt = (o: Partial<MemoryPrompt> = {}): MemoryPrompt => ({
  id: "prompt-one", paper_id: "p1", paper_label: "Okafor 2021", paper_title: "An invented paper", question: "Q", answer: "A",
  source_kind: "abstract", source_ref: null, quote: "", page: null, at: null, origin: "owner", state: "active",
  level: 0, due_on: "2027-01-05", anchor_on: "2027-01-04", reviews: 0, lapses: 0, created_at: "", updated_at: "", ...o,
});
const QUOTE = "Readers who offload their notes to a tool monitor the task less closely than those who do not.";

test("a yes or no question gets the first hint, whatever the answer", () => {
  for (const w of ["is", "Are", "was", "were", "do", "Does", "did", "can", "could", "should", "would", "will", "has", "have", "HAD"])
    assert.equal(promptHints(`${w} offloading helpful?`, "x".repeat(300), QUOTE), HINT_YES_NO, w);
  assert.equal(promptHints("  Does it?", "", ""), HINT_YES_NO);
  for (const q of ["What does it claim?", "Isolation: why?", "How do readers cope?", "Do", ""]) assert.equal(promptHints(q, "", ""), null, q);
});

test("a long answer gets the second hint, before the wording is looked at", () => {
  assert.equal(promptHints("Why?", "x".repeat(241), ""), HINT_LONG);
  assert.equal(promptHints("Why?", "x".repeat(240), ""), null);
  assert.equal(promptHints("Why?", "One thing. Another thing. A third thing.", ""), HINT_LONG);
  assert.equal(promptHints("Why?", "One thing. Another thing, as Okafor et al. 2021 say.", ""), null);
  const long = "Notes are kept. Tools are used. Readers monitor less.";
  assert.equal(promptHints("Why?", long, long), HINT_LONG);
});

test("the authors' own wording gets the third hint from 40 characters on", () => {
  assert.equal(promptHints("Why?", "offload their notes to a tool  monitor the task less closely.", QUOTE), HINT_VERBATIM);
  assert.equal(promptHints("Why?", "monitor the task less closely", QUOTE), null);
  assert.equal(promptHints("Why?", "They watch their own work less once a tool keeps the notes", QUOTE), null);
  assert.equal(promptHints("Why?", "offload their notes to a tool monitor the task less closely", ""), null);
});

test("the starters name the paper, and one puts the cursor inside", () => {
  assert.deepEqual(STARTERS.map((s) => s.stem("Okafor 2021")), [
    "What does Okafor 2021 claim about ", "Why, according to Okafor 2021, ", "How does  differ from ", "What follows from ",
  ]);
  const differ = STARTERS[2];
  assert.equal(differ.stem("").slice(0, differ.caret), "How does ");
});

test("a paper's short name", () => {
  const label = (authors: string[], year: number | null = 2021) => paperLabel({ authors, year, title: "An invented paper" });
  assert.equal(label(["Ada Okafor"]), "Okafor 2021");
  assert.equal(label(["Okafor, Ada", "Bo Lindqvist"]), "Okafor and Lindqvist 2021");
  assert.equal(label(["Okafor, A.", "Lindqvist, B.", "Cy Sample"]), "Okafor et al. 2021");
  assert.equal(label(["Ada Okafor"], null), "Okafor");
  assert.equal(label([]), "An invented paper");
  assert.ok(paperLabel({ authors: [], year: null, title: "long ".repeat(60) }).length <= 80);
});

test("waits and days in words", () => {
  assert.deepEqual([0, 1, 2, 5, 13, 14, 21, 30, 60, 120, 240, 365].map(waitLabel), [
    "today", "tomorrow", "in 2 days", "in 5 days", "in 13 days", "in 2 weeks", "in 3 weeks", "in 1 month", "in 2 months", "in 4 months", "in 8 months", "in 1 year",
  ]);
  assert.equal(dayLabel("2027-01-05", "2027-01-04"), "tomorrow");
  assert.equal(dayLabel("2027-01-08", "2027-01-04"), "on Friday 8 January");
  assert.equal(dayLabel("2027-01-04", "2026-12-30"), "on Monday 4 January");
  assert.equal(dayLabel("2028-01-04", "2027-01-04"), "on Tuesday 4 January 2028");
  assert.equal(dayLabel("2027-01-04", "2027-01-04"), "today");
});

test("status, the next day and what was written today", () => {
  const today = "2027-01-04";
  assert.equal(statusLabel(prompt({ due_on: "2027-01-01" }), today), "due today");
  assert.equal(statusLabel(prompt({ due_on: "2027-01-09" }), today), "in 5 days");
  assert.equal(statusLabel(prompt({ state: "paused" }), today), "paused");
  const list = [
    prompt({ id: "a", due_on: "2027-01-08" }), prompt({ id: "b", due_on: "2027-01-08" }), prompt({ id: "c", due_on: "2027-01-20" }),
    prompt({ id: "d", due_on: "2027-01-05", state: "paused" }), prompt({ id: "e", due_on: today }),
  ];
  assert.deepEqual(nextDue(list, today), { day: "2027-01-08", count: 2 });
  assert.equal(nextDue([], today), null);
  assert.equal(writtenToday(prompt(), today), true);
  assert.equal(writtenToday(prompt({ reviews: 1, lapses: 1 }), today), false);
  assert.equal(writtenToday(prompt({ state: "paused" }), today), false);
  assert.equal(writtenToday(prompt(), "2027-01-05"), false);
});

test("ten seconds a prompt, in whole minutes and never none", () => {
  assert.deepEqual([0, 1, 6, 7, 12, 13, 20].map(minutesFor), [1, 1, 1, 2, 2, 3, 4]);
  assert.equal(aboutMinutes(2), "about 1 minute");
  assert.equal(aboutMinutes(12), "about 2 minutes");
});

test("the way back to the passage, for every kind of source", () => {
  const page = { reader: false, at: null, zotero: null };
  assert.deepEqual(passageTarget(prompt({ source_kind: "abstract", source_ref: "h1" })), page);
  assert.deepEqual(passageTarget(prompt({ source_kind: "paper" })), page);
  assert.deepEqual(passageTarget(prompt({ source_kind: "idea_card", source_ref: "project/card.1" })), page);
  assert.deepEqual(passageTarget(prompt({ source_kind: "idea_card", at: 0 })), { reader: true, at: 0, zotero: null });
  assert.deepEqual(passageTarget(prompt({ source_kind: "text", page: 4 })), { reader: true, at: null, zotero: null });
  assert.deepEqual(passageTarget(prompt({ source_kind: "text", at: 1200 })), { reader: true, at: 1200, zotero: null });
  assert.deepEqual(passageTarget(prompt({ source_kind: "zotero", source_ref: "ATTACH01/ANNOT001", page: 4 })), {
    reader: false, at: null, zotero: "zotero://open-pdf/library/items/ATTACH01?page=4&annotation=ANNOT001",
  });
  assert.equal(passageTarget(prompt({ source_kind: "zotero", source_ref: "ATTACH01/ANNOT001" })).zotero, "zotero://open-pdf/library/items/ATTACH01?annotation=ANNOT001");
  assert.equal(passageTarget(prompt({ source_kind: "zotero", source_ref: "damaged" })).zotero, null);
});

// ---- The session (components/memory/session.ts) ----

const TODAY = "2027-02-01";
const deck = (n: number, o: Partial<MemoryPrompt> = {}) =>
  Array.from({ length: n }, (_, i) => prompt({ id: `prompt-${i}`, due_on: `2027-01-1${i}`, anchor_on: "2027-01-01", level: 1, ...o }));
/** Grades the current card as the page does: the prompt's schedule moves, then the session. */
function answer(s: Session, list: MemoryPrompt[], grade: "remembered" | "forgotten"): [Session, MemoryPrompt[]] {
  const { left } = standing(s, list, TODAY);
  const { next } = gradeSchedule(left[0], grade, TODAY);
  return [gradeCard(s, left, grade, ""), list.map((p) => (p.id === left[0].id ? { ...p, ...next } : p))];
}
const ids = (s: Session, list: MemoryPrompt[]) => standing(s, list, TODAY).left.map((p) => p.id.slice(-1)).join("");

test("a forgotten prompt comes round three places later, and undo takes its repeat away too", () => {
  const before = deck(5);
  const s = startSession(before, TODAY);
  assert.equal(ids(s, before), "01234");
  const [after, list] = answer(s, before, "forgotten");
  assert.equal(ids(after, list), "12304");
  assert.equal(after.last?.kind, "grade");
  const undone = after.last?.kind === "grade" ? after.last.before : after;
  assert.equal(ids(undone, before), "01234");
  assert.deepEqual(undone.first, {});
});

test("the last prompt, forgotten, comes straight round as a new card and is counted once", () => {
  let list = deck(1);
  let s = startSession(list, TODAY);
  const first = cardKey(s, list[0].id);
  [s, list] = answer(s, list, "forgotten");
  assert.equal(ids(s, list), "0");
  assert.notEqual(cardKey(s, list[0].id), first);
  [s, list] = answer(s, list, "remembered");
  assert.deepEqual([ids(s, list), s.first], ["", { "prompt-0": "forgotten" }]);
});

test("prompts deleted, paused or graded elsewhere drop out, and the count follows", () => {
  let list = deck(5);
  let s = startSession(list, TODAY);
  [s, list] = answer(s, list, "remembered");
  assert.deepEqual([standing(s, list, TODAY).place, standing(s, list, TODAY).total], [2, 5]);
  const changed = list.filter((p) => p.id !== "prompt-1").map((p) => (p.id === "prompt-2" ? { ...p, state: "paused" as const } : p.id === "prompt-3" ? { ...p, due_on: "2027-03-01" } : p));
  assert.equal(ids(s, changed), "4");
  assert.deepEqual([standing(s, changed, TODAY).place, standing(s, changed, TODAY).total], [2, 2]);
  // Resumed before the next grade, it is back in its place.
  assert.equal(ids(s, list), "1234");
});

test("a session looks ahead only when nothing is due, and takes twenty at most", () => {
  const list = [...deck(2), prompt({ id: "prompt-9", due_on: "2027-02-09" })];
  assert.deepEqual([startSession(list, TODAY).ahead, startSession(list, TODAY).queue.length], [false, 2]);
  const ahead = startSession(list.slice(2), TODAY);
  assert.deepEqual([ahead.ahead, ids(ahead, list)], [true, "9"]);
  const many = Array.from({ length: 30 }, (_, i) => prompt({ id: `many-prompt-${i}`, due_on: "2027-01-10" }));
  assert.equal(startSession(many, TODAY).queue.length, 20);
});
