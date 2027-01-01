// Write: who wrote what, what a step changed, and getting any of it back. Invented text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCheck, applyOps, assistantMarks, blockPrint, blocksAfter, blockText, cleanBlocks, cleanStep, diffBlocks, diffWords, draftForAssistant, fromMarkdown, mergeBlocks,
  parseInline, percents, rebaseSteps, restoreRemoved, revertChanged, sameBlock, shareOf, stepSize, toMarkdown, undoStep,
  type WriteAuthor, type WriteBlock, type WriteStep,
} from "../src/write.ts";

const ids = () => {
  let n = 0;
  return () => `new${++n}`;
};
const block = (id: string, text: string, by: WriteAuthor = "you", k: WriteBlock["k"] = "p"): WriteBlock => ({ id, k, runs: [{ t: text, by }] });
const step = (id: string, seq: number, by: WriteAuthor, prev: WriteBlock[], next: WriteBlock[]): WriteStep => {
  const { order, changes } = diffBlocks(prev, next);
  return { id, seq, by, at: "2027-01-01T10:00:00Z", order, changes };
};
const texts = (blocks: WriteBlock[]) => blocks.map(blockText);

test("Markdown goes in and comes out the same", () => {
  const md = "# Kites\n\nA **bold** claim and *one* more, with `code`, ~~not~~ and <u>this</u>.\n\n- one\n  - inner\n- two\n\n1. first\n2. second\n\n> Said once.\n\nSee [the list](https://example.org/a_(b)) and snake_case, 2 * 3.\n";
  const blocks = fromMarkdown(md, "you");
  assert.deepEqual(blocks.map((b) => b.k), ["h1", "p", "ul", "ul", "ul", "ol", "ol", "quote", "p"]);
  const again = toMarkdown(blocks);
  assert.equal(toMarkdown(fromMarkdown(again, "you")), again);
  assert.equal(again.replace("2 \\* 3", "2 * 3"), md);
});

test("plain lines are paragraphs; wrapped lines are joined; a line that looks like a list stays one", () => {
  assert.deepEqual(texts(fromMarkdown("One.\nTwo.", "src")), ["One.", "Two."]);
  assert.deepEqual(texts(fromMarkdown("One\nline.\n\nTwo.", "src")), ["One line.", "Two."]);
  const odd = [block("aaaa", "1. Not a list"), block("bbbb", "# not a heading"), block("cccc", "- nor this"), block("dddd", "a *star* and _under_")];
  const back = fromMarkdown(toMarkdown(odd), "you");
  assert.deepEqual(back.map((b) => [b.k, blockText(b)]), odd.map((b) => ["p", blockText(b)]));
});

test("only safe links become links", () => {
  assert.deepEqual(parseInline("[x](javascript:alert(1))"), [{ t: "[x](javascript:alert(1))" }]);
  assert.equal(parseInline("[x](https://example.org)")[0]!.href, "https://example.org");
});

test("diffWords: both texts can be read back from it, and a stray shared word does not split a rewrite", () => {
  const a = "We flew the red kite on the hill because of the wind.";
  const b = "We launched a large blue lantern near the harbour for tourists to see.";
  const d = diffWords(a, b);
  assert.equal(d.filter((p) => p.op !== "+").map((p) => p.t).join(""), a);
  assert.equal(d.filter((p) => p.op !== "-").map((p) => p.t).join(""), b);
  assert.equal(d.filter((p) => p.op === "+").length, 1);
  assert.deepEqual(diffWords("The red kite.", "The blue kite."), [{ op: "=", t: "The " }, { op: "-", t: "red" }, { op: "+", t: "blue" }, { op: "=", t: " kite." }]);
});

test("replace: kept words keep their author, new ones are the assistant's, and bolding takes nothing over", () => {
  const draft = [block("aaaa", "The red kite flew well.")];
  const one = applyOps(draft, [{ op: "replace", id: "aaaa", text: "The blue kite flew **well**.", why: "colour" }], { step: "step1" });
  assert.deepEqual(one.blocks[0]!.runs, [
    { t: "The ", by: "you" }, { t: "blue", by: "ai", s: "step1" }, { t: " kite flew ", by: "you" }, { t: "well", by: "you", f: "b" }, { t: ".", by: "you" },
  ]);
  assert.equal(one.why.get("aaaa"), "colour");
});

test("locks, the switch for removing and stale readings are refused, and the rest applies", () => {
  const draft = [{ ...block("aaaa", "Mine."), locked: true }, block("bbbb", "Two."), block("cccc", "Three.")];
  const r = applyOps(draft, [{ op: "replace", id: "aaaa", text: "Yours." }, { op: "delete", id: "bbbb" }, { op: "insert", after: "cccc", text: "Four.\n\nFive." }, { op: "replace", id: "zzzz", text: "x" }], { step: "s1", canDelete: false, newId: ids() });
  assert.deepEqual(r.results.map((x) => x.ok), [false, false, true, false]);
  assert.deepEqual(texts(r.blocks), ["Mine.", "Two.", "Three.", "Four.", "Five."]);
  const print = blockPrint(draft[1]!);
  const stale = applyOps([draft[0]!, block("bbbb", "Two, changed.")], [{ op: "delete", id: `bbbb~${print}` }], { step: "s1", needPrints: true });
  assert.match(stale.results[0]!.message, /changed since/);
  assert.equal(applyOps(draft, [{ op: "delete", id: `bbbb~${print}` }], { step: "s1", needPrints: true }).results[0]!.ok, true);
  assert.match(draftForAssistant(draft, { prints: true }), /^\[aaaa~\w{4}\] \(locked\) Mine\.\n\[bbbb/);
});

test("every earlier state can be read back from the steps", () => {
  const s0: WriteBlock[] = [];
  const s1 = [block("aaaa", "One."), block("bbbb", "Two."), block("cccc", "Three.")];
  const s2 = applyOps(s1, [{ op: "delete", id: "bbbb" }, { op: "replace", id: "cccc", text: "Three and more." }, { op: "insert", after: "start", text: "Zero." }], { step: "s2", newId: ids() }).blocks;
  const s3 = [s2[2]!, s2[0]!, { ...s2[1]!, runs: [{ t: "One!", by: "you" as const }] }];
  const steps = [step("st1", 1, "you", s0, s1), step("st2", 2, "ai", s1, s2), step("st3", 3, "you", s2, s3)];
  assert.deepEqual(blocksAfter(s3, steps, 1), s2);
  assert.deepEqual(blocksAfter(s3, steps, 0), s1);
  assert.deepEqual(blocksAfter(s3, steps, -1), s0);
  assert.equal(diffBlocks(s2, [...s2]).empty, true);
  assert.equal(diffBlocks(s1, [s1[1]!, s1[0]!, s1[2]!]).empty, false);
  assert.deepEqual(stepSize(steps[1]!), { added: 3, removed: 1 });
});

test("marks: what was changed, by whom, and what is missing, until it is put back or kept", () => {
  const s1 = [block("aaaa", "One."), block("bbbb", "Two."), block("dddd", "Two b."), block("cccc", "Three is here.")];
  const s2 = applyOps(s1, [{ op: "delete", id: "bbbb" }, { op: "delete", id: "dddd" }, { op: "replace", id: "cccc", text: "Three was here." }, { op: "insert", after: "end", text: "All new." }], { step: "ai1", newId: ids() }).blocks;
  const ai = applyCheck(step("ai1", 2, "ai", s1, s2), { changes: [{ id: "bbbb", asked: false, note: "Nobody asked." }, { id: "cccc", asked: true }], flags: [{ title: "Two lines went", detail: "d", why: "w", ids: ["bbbb", "nope"] }, { title: "About nothing", detail: "", why: "", ids: ["nope"] }] });
  assert.deepEqual(ai.flags!.map((f) => f.ids), [["bbbb"]]);
  const marks = assistantMarks(s2, [step("st1", 1, "you", [], s1), ai]);
  assert.deepEqual(marks.changed.map((m) => [m.id, m.who, m.unasked]), [["cccc", "both", false], ["new2", "ai", false]]);
  assert.deepEqual(marks.removed.map((m) => [m.after, m.blocks.map((b) => b.id), m.unasked]), [["aaaa", ["bbbb", "dddd"], true]]);
  const back = restoreRemoved(s2, marks.removed[0]!);
  assert.deepEqual(texts(back), ["One.", "Two.", "Two b.", "Three was here.", "All new."]);
  assert.deepEqual(back[1]!.runs, s1[1]!.runs);
  assert.equal(assistantMarks(back, [ai]).removed.length, 0);
  const reverted = revertChanged(revertChanged(back, marks.changed[0]!), marks.changed[1]!);
  assert.deepEqual(reverted, s1);
  assert.equal(assistantMarks(reverted, [ai]).changed.length, 0);
  const kept = { ...ai, changes: ai.changes.map((c) => ({ ...c, kept: true })) };
  const after = assistantMarks(s2, [kept]);
  assert.equal(after.removed.length, 0);
  assert.ok(after.changed.every((m) => m.kept));
  // Your own removals are not marked, and your later edit is noted.
  const mine = [s2[0]!, { ...s2[1]!, runs: [...s2[1]!.runs, { t: " Yes.", by: "you" as const }] }];
  const later = assistantMarks(mine, [ai, step("st3", 3, "you", s2, mine)]);
  assert.deepEqual(later.changed.map((m) => [m.id, m.thenYou]), [["cccc", true]]);
});

test("merge: both sides' work stays, and a clash keeps mine and says so", () => {
  const base = [block("aaaa", "One."), block("bbbb", "Two."), block("cccc", "Three.")];
  const mine = [block("aaaa", "One, mine."), block("bbbb", "Two."), block("mmmm", "My new one."), block("cccc", "Three, mine.")];
  const theirs = [block("aaaa", "One."), block("cccc", "Three, theirs."), block("tttt", "Their new one.")];
  const m = mergeBlocks(base, mine, theirs);
  assert.deepEqual(texts(m.blocks), ["One, mine.", "My new one.", "Three, mine.", "Their new one."]);
  assert.deepEqual(m.clashes, ["cccc"]);
  // Text I changed is not lost to their removal of it.
  assert.deepEqual(texts(mergeBlocks(base, [base[0]!, block("bbbb", "Two, mine."), base[2]!], [base[0]!, base[2]!]).blocks), ["One.", "Two, mine.", "Three."]);
});

test("unsaved steps are made again on top of a draft saved elsewhere", () => {
  const base = [block("aaaa", "One."), block("bbbb", "Two.")];
  const m1 = [block("aaaa", "One, mine."), base[1]!];
  const m2 = [...m1, block("eeee", "End.")];
  const theirs = [base[0]!, block("bbbb", "Two, theirs.")];
  const r = rebaseSteps(m2, [step("st2", 2, "you", base, m1), step("st3", 3, "you", m1, m2)], theirs, 2);
  assert.deepEqual(texts(r.blocks), ["One, mine.", "Two, theirs.", "End."]);
  assert.deepEqual(r.steps.map((s) => s.seq), [3, 4]);
  assert.deepEqual(undoStep(undoStep(r.blocks, r.steps[1]!), r.steps[0]!), theirs);
  assert.deepEqual(r.clashes, []);
});

test("shares count letters, not spaces, and the percentages add up", () => {
  const s = shareOf([{ id: "aaaa", k: "p", runs: [{ t: "ab c", by: "you" }, { t: " def", by: "ai" }, { t: "ghi", by: "src" }] }]);
  assert.deepEqual(s, { you: 3, ai: 3, src: 3, words: 3 });
  const p = percents(s);
  assert.equal(p.you + p.ai + p.src, 100);
  assert.deepEqual(percents(shareOf([])), { you: 0, ai: 0, src: 0 });
});

test("only well-formed drafts and steps are let in", () => {
  const good = [block("aaaa", "One.")];
  assert.deepEqual(cleanBlocks(good), good);
  assert.equal(cleanBlocks([...good, ...good]), null);
  assert.equal(cleanBlocks([{ id: "aaaa", k: "p", runs: [{ t: "x", by: "someone" }] }]), null);
  assert.equal(cleanBlocks([{ id: "aaaa", k: "p", runs: [{ t: "x", by: "you", href: "javascript:x" }] }])![0]!.runs[0]!.href, undefined);
  const s = step("st01", 1, "ai", [], good);
  assert.ok(sameBlock(cleanStep(JSON.parse(JSON.stringify(s)))!.changes[0]!.after, good[0]));
  assert.equal(cleanStep({ ...s, changes: [{ id: "aaaa", before: null, after: null }] }), null);
});
