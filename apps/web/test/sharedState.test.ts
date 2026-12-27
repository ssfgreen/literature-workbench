// Lists split from one share notes and statuses, and keep their own priorities.
import { test } from "node:test";
import assert from "node:assert/strict";
import { priorityRowId, rowsForList, stateForList, stateIdOf } from "../src/utils/sharedState.ts";
import type { ProjectEntryState, ProjectState } from "../src/utils/projectStore.ts";
import { ID_PATTERN } from "../api/_db.js";

const row = (entry_id: string, o: Partial<ProjectEntryState> = {}): [string, ProjectEntryState] => [entry_id, { entry_id, notes_rev: 0, updated_at: "t", ...o }];
const rows = new Map([
  row("a", { notes: "shared note", notes_rev: 3, status: "reading", priority: "full" }),
  row("list:p1:a", { priority: "key" }),
  row("list:p2:a", { priority: "cite" }),
  row("list:p2:b", { priority: "skim" }),
]);

test("a list sees the shared notes and statuses with its own priorities only", () => {
  const p1 = rowsForList(rows, "p1");
  assert.deepEqual([...p1.keys()], ["a"]);
  assert.deepEqual(p1.get("a"), { entry_id: "a", notes_rev: 3, updated_at: "t", notes: "shared note", status: "reading", priority: "key" });
  const p2 = rowsForList(rows, "p2");
  assert.equal(p2.get("a")?.priority, "cite");
  assert.equal(p2.get("b")?.priority, "skim");
  // A priority set on the original list does not decide the split lists'.
  assert.equal(rowsForList(rows, "p3").get("a")?.priority, undefined);
});

test("setting a priority writes the list's own row, and a list that shares nothing is unchanged", () => {
  const calls: unknown[] = [];
  const shared = { projectId: "old", rows, setPriority: (...a: unknown[]) => calls.push(a) } as unknown as ProjectState;
  assert.equal(stateIdOf({ id: "p1", notes_from: "old" }), "old");
  stateForList(shared, { id: "p1", notes_from: "old" }).setPriority("a", "full");
  assert.deepEqual(calls, [["list:p1:a", "full"]]);
  assert.match(priorityRowId("dis2027-p1", "a"), ID_PATTERN);
  assert.equal(stateIdOf({ id: "old" }), "old");
  assert.equal(stateForList(shared, { id: "old" }), shared);
});
