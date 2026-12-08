// The project state store's pure parts: requests, local application, queue collapsing and drafts.
// No database, no network, no React.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyRequest,
  cleanRows,
  collapseQueue,
  reconcile,
  resendable,
  requestFor,
  type NoteDraft,
  type ProjectEntryState,
  type ProjectUpdate,
} from "../src/utils/projectStore.ts";

const NOW = "2026-12-06T12:00:00.000Z";
const row = (entry_id: string, extra: Partial<ProjectEntryState> = {}): ProjectEntryState => ({
  entry_id,
  notes_rev: 0,
  updated_at: "2026-12-01T00:00:00.000Z",
  ...extra,
});

test("requestFor: status and priority set and clear, and nothing for no change", () => {
  const rows = [row("a", { status: "reading", priority: "skim" })];
  assert.deepEqual(requestFor(rows, { type: "status", id: "a", status: "done" }), { update: [{ entry_id: "a", status: "done" }] });
  assert.equal(requestFor(rows, { type: "status", id: "a", status: "reading" }), null);
  assert.deepEqual(requestFor(rows, { type: "priority", id: "a", priority: null }), { update: [{ entry_id: "a", priority: null }] });
  assert.equal(requestFor(rows, { type: "priority", id: "b", priority: null }), null, "no row and no override is no change");
  assert.deepEqual(requestFor([], { type: "status", id: "b", status: "to_read" }), { update: [{ entry_id: "b", status: "to_read" }] });
});

test("requestFor: notes carry the revision they were typed against", () => {
  const rows = [row("a", { notes: "old", notes_rev: 3 })];
  assert.deepEqual(requestFor(rows, { type: "notes", id: "a", notes: "new", base_rev: 3 }), {
    update: [{ entry_id: "a", notes: "new", base_rev: 3 }],
  });
  assert.equal(requestFor(rows, { type: "notes", id: "a", notes: "old", base_rev: 3 }), null);
  assert.deepEqual(requestFor([], { type: "notes", id: "z", notes: "first", base_rev: 0 }), {
    update: [{ entry_id: "z", notes: "first", base_rev: 0 }],
  });
});

test("applyRequest: last write wins for status and priority, null clears, rows are created as needed", () => {
  const { rows, conflicts } = applyRequest(
    [row("a", { status: "reading", priority: "full" })],
    { update: [{ entry_id: "a", status: null, priority: "cite" }, { entry_id: "b", status: "done" }] },
    NOW
  );
  assert.deepEqual(conflicts, []);
  assert.deepEqual(rows, [
    { entry_id: "a", priority: "cite", notes_rev: 0, updated_at: NOW },
    { entry_id: "b", status: "done", notes_rev: 0, updated_at: NOW },
  ]);
});

test("applyRequest: the notes_rev guard, as on the server", () => {
  const start = [row("a", { notes: "v1", notes_rev: 1 }), row("s", { status: "reading" })];
  // At the right revision: written, revision moves on.
  let r = applyRequest(start, { update: [{ entry_id: "a", notes: "v2", base_rev: 1 }] }, NOW);
  assert.deepEqual(r.conflicts, []);
  assert.equal(r.rows[0].notes, "v2");
  assert.equal(r.rows[0].notes_rev, 2);
  // A stale revision is refused and the text is untouched; status in the same update still applies.
  r = applyRequest(start, { update: [{ entry_id: "a", notes: "stale", base_rev: 0, status: "done" }] }, NOW);
  assert.deepEqual(r.conflicts, ["a"]);
  assert.equal(r.rows[0].notes, "v1");
  assert.equal(r.rows[0].status, "done");
  // A row that exists only for its status takes its first notes at base 0.
  r = applyRequest(start, { update: [{ entry_id: "s", notes: "first", base_rev: 0 }] }, NOW);
  assert.deepEqual(r.conflicts, []);
  assert.equal(r.rows[1].notes_rev, 1);
  // No row and a base above 0: a conflict, and no row appears.
  r = applyRequest(start, { update: [{ entry_id: "x", notes: "?", base_rev: 4 }] }, NOW);
  assert.deepEqual(r.conflicts, ["x"]);
  assert.equal(r.rows.length, 2);
  // Clearing notes is a guarded write too, and leaves no notes field.
  r = applyRequest(start, { update: [{ entry_id: "a", notes: "", base_rev: 1 }] }, NOW);
  assert.equal(r.rows[0].notes, undefined);
  assert.equal(r.rows[0].notes_rev, 2);
});

test("collapseQueue keeps only the newest note per entry and keeps the order otherwise", () => {
  const queue: ProjectUpdate[] = [
    { entry_id: "a", notes: "a1", base_rev: 0 },
    { entry_id: "b", status: "reading" },
    { entry_id: "a", notes: "a2", base_rev: 0 },
    { entry_id: "c", notes: "c1", base_rev: 2 },
    { entry_id: "a", notes: "a3", base_rev: 0, priority: "skim" },
    { entry_id: "b", priority: "full" },
  ];
  assert.deepEqual(collapseQueue(queue), [
    { entry_id: "b", status: "reading" },
    { entry_id: "c", notes: "c1", base_rev: 2 },
    { entry_id: "a", notes: "a3", base_rev: 0, priority: "skim" },
    { entry_id: "b", priority: "full" },
  ]);
  // An older note update that also carried a status keeps the status.
  assert.deepEqual(
    collapseQueue([
      { entry_id: "a", notes: "x", base_rev: 0, status: "done" },
      { entry_id: "a", notes: "y", base_rev: 0 },
    ]),
    [{ entry_id: "a", status: "done" }, { entry_id: "a", notes: "y", base_rev: 0 }]
  );
});

test("reconcile keeps a draft over an older server text, settles a confirmed one, flags a moved revision", () => {
  const confirmed = [
    row("same", { notes: "typed", notes_rev: 2 }),
    row("ahead", { notes: "server text", notes_rev: 1 }),
    row("moved", { notes: "other device", notes_rev: 5 }),
    row("untouched", { notes: "kept", notes_rev: 1 }),
  ];
  const drafts: Record<string, NoteDraft> = {
    same: { text: "typed", base_rev: 1, saved_at: NOW },
    ahead: { text: "server text and more", base_rev: 1, saved_at: NOW },
    moved: { text: "mine", base_rev: 4, saved_at: NOW },
    fresh: { text: "a note on a work with no row", base_rev: 0, saved_at: NOW },
  };
  const r = reconcile(confirmed, drafts);
  assert.deepEqual(r.settled, ["same"]);
  assert.deepEqual(r.unsaved, ["ahead", "fresh"]);
  assert.deepEqual(r.conflicts, { moved: { theirs: "other device", theirs_rev: 5 } });
  const byId = new Map(r.rows.map((x) => [x.entry_id, x]));
  assert.equal(byId.get("ahead")?.notes, "server text and more", "the draft is shown, not the server's text");
  assert.equal(byId.get("moved")?.notes, "mine", "a conflict keeps the owner's text on screen");
  assert.equal(byId.get("fresh")?.notes, "a note on a work with no row");
  assert.equal(byId.get("untouched")?.notes, "kept");
});

test("a failed save leaves note text in place: shown rows come from the drafts, not the confirmed rows", () => {
  // What the hook does on a refused request: drop the queue and show reconcile(confirmed, drafts).
  const confirmed = [row("a", { notes: "saved", notes_rev: 1, status: "to_read" })];
  const drafts: Record<string, NoteDraft> = { a: { text: "saved, then an evening of typing", base_rev: 1, saved_at: NOW } };
  const pendingStatus: ProjectUpdate = { entry_id: "a", status: "done" };
  const optimistic = applyRequest(reconcile(confirmed, drafts).rows, { update: [pendingStatus] }, NOW).rows;
  assert.equal(optimistic[0].status, "done");
  // The save fails: the status goes back, the text stays and is still unsaved.
  const after = reconcile(confirmed, drafts);
  assert.equal(after.rows[0].status, "to_read");
  assert.equal(after.rows[0].notes, "saved, then an evening of typing");
  assert.deepEqual(after.unsaved, ["a"]);
});

test("a stale tab's draft against a later answer becomes a conflict, never a silent overwrite", () => {
  // Device B typed against revision 1; device A's save took the row to revision 2 first.
  const drafts: Record<string, NoteDraft> = { a: { text: "B's notes", base_rev: 1, saved_at: NOW } };
  const server = applyRequest([row("a", { notes: "v1", notes_rev: 1 })], { update: [{ entry_id: "a", notes: "A's notes", base_rev: 1 }] }, NOW);
  const sent = applyRequest(server.rows, { update: [{ entry_id: "a", notes: drafts.a.text, base_rev: drafts.a.base_rev }] }, NOW);
  assert.deepEqual(sent.conflicts, ["a"]);
  assert.equal(sent.rows[0].notes, "A's notes");
  const r = reconcile(sent.rows, drafts);
  assert.deepEqual(r.conflicts, { a: { theirs: "A's notes", theirs_rev: 2 } });
  // "Keep mine": the draft moves to the server's revision and the write goes through.
  const kept = applyRequest(sent.rows, { update: [{ entry_id: "a", notes: drafts.a.text, base_rev: 2 }] }, NOW);
  assert.deepEqual(kept.conflicts, []);
  assert.equal(kept.rows[0].notes, "B's notes");
});

test("cleanRows drops malformed rows and unknown values", () => {
  assert.deepEqual(
    cleanRows([
      { entry_id: "b", status: "nope", priority: "full", notes: "", notes_rev: "2", updated_at: NOW },
      { entry_id: 3 },
      null,
      { entry_id: "a", status: "done" },
    ]),
    [
      { entry_id: "a", status: "done", notes_rev: 0, updated_at: "" },
      { entry_id: "b", priority: "full", notes_rev: 2, updated_at: NOW },
    ]
  );
  assert.deepEqual(cleanRows("not a list"), []);
});

test("reconcile without comparing (the rows failed to load): drafts shown, none in conflict or settled", () => {
  const drafts: Record<string, NoteDraft> = {
    a: { text: "typed on rev 4", base_rev: 4, saved_at: NOW },
    b: { text: "", base_rev: 2, saved_at: NOW },
  };
  const r = reconcile([], drafts, false);
  assert.deepEqual(r.conflicts, {}, "no fake conflict against empty rows");
  assert.deepEqual(r.settled, [], "nothing is deleted");
  assert.deepEqual(r.unsaved, ["a", "b"]);
  assert.equal(r.rows.find((x) => x.entry_id === "a")?.notes, "typed on rev 4");
  // Compared, the same drafts would be in conflict: what the error mode used to show.
  assert.deepEqual(Object.keys(reconcile([], drafts).conflicts), ["a"]);
});

test("resendable: unsaved drafts go again, not ones in conflict, settled, or skipped", () => {
  const confirmed = [row("a", { notes: "old", notes_rev: 1 }), row("b", { notes: "moved", notes_rev: 3 }), row("c", { notes: "same", notes_rev: 2 })];
  const drafts: Record<string, NoteDraft> = {
    a: { text: "failed to save", base_rev: 1, saved_at: NOW },
    b: { text: "typed on rev 2", base_rev: 2, saved_at: NOW },
    c: { text: "same", base_rev: 1, saved_at: NOW },
    d: { text: "restored on load", base_rev: 0, saved_at: NOW },
    e: { text: "still typing", base_rev: 0, saved_at: NOW },
  };
  assert.deepEqual(resendable(confirmed, drafts, (id) => id === "e"), ["a", "d"]);
  assert.deepEqual(resendable(confirmed, drafts, () => true), []);
});
