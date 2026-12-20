// The sidebar tree: scoping the queue to a section, the section id in saved navigation, and the arrow keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scopeToSection, treeMove, isTypingTarget, type TreeRow } from "../src/utils/projectTree.ts";
import { activeFilterCount, parseNav, resolveSection } from "../src/utils/projectNav.ts";

const q = (theme: string, id: string) => ({ entry: { theme, id } });
const queue = [q("b1", "x1"), q("b1", "x2"), q("b2", "y1"), q("disc", "z1"), q("b1", "x3")];

test("no section keeps the whole queue, in order", () => {
  assert.deepEqual(scopeToSection(queue, null).map((i) => i.entry.id), ["x1", "x2", "y1", "z1", "x3"]);
});

test("a section keeps only that theme's works, in queue order", () => {
  assert.deepEqual(scopeToSection(queue, "b1").map((i) => i.entry.id), ["x1", "x2", "x3"]);
  assert.deepEqual(scopeToSection(queue, "none"), []);
});

test("Next and Prev inside a section never leave it", () => {
  const scoped = scopeToSection(queue, "b1");
  const ids = scoped.map((i) => i.entry.id);
  assert.equal(ids[ids.indexOf("x3") + 1], undefined);
  assert.equal(ids[ids.indexOf("x1") - 1], undefined);
});

test("parseNav reads the section and tolerates junk", () => {
  assert.equal(parseNav(JSON.stringify({ project: "p", section: "b2" })).section, "b2");
  assert.equal(parseNav(JSON.stringify({ section: 5 })).section, null);
  assert.equal(parseNav(JSON.stringify({ section: "" })).section, null);
  assert.equal(parseNav("not json").section, null);
  assert.deepEqual(parseNav(JSON.stringify({ treeFolded: { p: true, q: "no" } })).treeFolded, { p: true });
});

test("an unknown section id falls back to the whole project", () => {
  assert.equal(resolveSection("b2", ["b1", "b2"]), "b2");
  assert.equal(resolveSection("gone", ["b1", "b2"]), null);
  assert.equal(resolveSection(null, ["b1"]), null);
});

const rows: TreeRow[] = [
  { id: "list", parent: null },
  { id: "p", parent: null, expanded: true },
  { id: "p/b1", parent: "p" },
  { id: "p/b2", parent: "p", expanded: true },
  { id: "w1", parent: "p/b2" },
  { id: "q", parent: null, expanded: false },
];

test("Up and Down move through the visible nodes and stop at the ends", () => {
  assert.deepEqual(treeMove(rows, "list", "ArrowDown"), { focus: "p" });
  assert.deepEqual(treeMove(rows, "p", "ArrowUp"), { focus: "list" });
  assert.equal(treeMove(rows, "list", "ArrowUp"), null);
  assert.equal(treeMove(rows, "q", "ArrowDown"), null);
  assert.deepEqual(treeMove(rows, "p/b1", "End"), { focus: "q" });
  assert.deepEqual(treeMove(rows, "q", "Home"), { focus: "list" });
});

test("Right opens a closed node, then enters it; a leaf does nothing", () => {
  assert.deepEqual(treeMove(rows, "q", "ArrowRight"), { expand: "q" });
  assert.deepEqual(treeMove(rows, "p", "ArrowRight"), { focus: "p/b1" });
  assert.deepEqual(treeMove(rows, "p/b2", "ArrowRight"), { focus: "w1" });
  assert.equal(treeMove(rows, "p/b1", "ArrowRight"), null);
});

test("Left closes an open node, else goes to the parent", () => {
  assert.deepEqual(treeMove(rows, "p", "ArrowLeft"), { collapse: "p" });
  assert.deepEqual(treeMove(rows, "p/b1", "ArrowLeft"), { focus: "p" });
  assert.deepEqual(treeMove(rows, "w1", "ArrowLeft"), { focus: "p/b2" });
  assert.equal(treeMove(rows, "list", "ArrowLeft"), null);
  assert.equal(treeMove(rows, "q", "ArrowLeft"), null);
});

test("Enter selects; other keys and unknown nodes are not handled", () => {
  assert.deepEqual(treeMove(rows, "p/b1", "Enter"), { select: "p/b1" });
  assert.equal(treeMove(rows, "p/b1", "a"), null);
  assert.equal(treeMove(rows, "missing", "ArrowDown"), null);
});

test("typing targets are recognised", () => {
  assert.ok(isTypingTarget({ tagName: "TEXTAREA" }));
  assert.ok(isTypingTarget({ tagName: "INPUT" }));
  assert.ok(isTypingTarget({ tagName: "DIV", isContentEditable: true }));
  assert.ok(!isTypingTarget({ tagName: "BUTTON" }));
  assert.ok(!isTypingTarget(null));
});

import { currentItem } from "../src/utils/projectTree.ts";
const w = (theme: string, id: string, status = "to_read") => ({ entry: { theme, id }, status });
const all = [w("b1", "x1", "done"), w("b1", "x2"), w("b2", "y1")];

test("currentItem keeps the saved work when it is in the section", () => {
  assert.equal(currentItem(all, all, "y1", null)?.entry.id, "y1");
  assert.equal(currentItem(all, all.slice(1), "x2", "b1")?.entry.id, "x2");
});

test("currentItem leaves a saved work outside the section for the section's next unread work", () => {
  const inB2 = all.filter((i) => i.entry.theme === "b2");
  assert.equal(currentItem(all, inB2, "x2", "b2")?.entry.id, "y1");
  assert.equal(currentItem(all, all.filter((i) => i.entry.theme === "b1"), null, "b1")?.entry.id, "x2");
});

test("currentItem falls back to the section's first work when the queue is empty", () => {
  assert.equal(currentItem(all, [], "y1", "b1")?.entry.id, "x1");
});

test("parseNav keeps the hide-books choice and defaults it off", () => {
  assert.equal(parseNav(JSON.stringify({ hideBooks: true })).hideBooks, true);
  assert.equal(parseNav(JSON.stringify({ hideBooks: "yes" })).hideBooks, false);
  assert.equal(parseNav(null).hideBooks, false);
});

test("parseNav keeps the sidebar's closed state and the folded filter block, off by default", () => {
  assert.equal(parseNav(JSON.stringify({ sideClosed: true })).sideClosed, true);
  assert.equal(parseNav(JSON.stringify({ sideClosed: "1" })).sideClosed, false);
  assert.equal(parseNav(null).sideClosed, false);
  assert.equal(parseNav(JSON.stringify({ filterFolded: true })).filterFolded, true);
  assert.equal(parseNav(null).filterFolded, false);
});

test("activeFilterCount counts each set filter and the Find text, not the order", () => {
  const none = { priorities: [], statuses: [], availability: [], find: "" };
  assert.equal(activeFilterCount(none), 0);
  assert.equal(activeFilterCount({ ...none, find: "  " }), 0);
  assert.equal(activeFilterCount({ priorities: ["full", "skim"], statuses: ["done"], availability: [], find: "biesta" }), 4);
});
