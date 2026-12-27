// The Desk view's store, its pure parts: reading what was kept or sent, merging the browser's unsent
// changes over the database's rows, and what the next write holds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DESK_SAVE_LIMIT, DESK_STATE_KEY, asCardSet, asCardState, asIdeaCard, mergeDeskState, nextDeskWrite, parseStoredDesk, type DeskCardState, type StoredDesk } from "../src/utils/deskStore.ts";

const row = (o: Partial<DeskCardState> = {}): DeskCardState => ({ x: null, y: null, ring: null, hidden: false, liked: false, saved: false, comment: null, ...o });

test("asCardState and asIdeaCard tolerate anything", () => {
  assert.deepEqual(asCardState({ x: 4, y: "5", ring: "key", hidden: 1 }), { x: 4, y: null, ring: "key", hidden: true, liked: false, saved: false, comment: null });
  assert.deepEqual(asCardState(null), row());
  assert.deepEqual(asCardState({ ring: "maybe" }), row());
  assert.equal(asIdeaCard({ id: "a.1" }), null);
  const c = asIdeaCard({ id: "a.1", paper_id: "a", quote: "An invented quotation.", weight: "huge", keywords: ["k", 3], seq: 2, stale: true });
  assert.deepEqual(c, { id: "a.1", paper_id: "a", entry_id: null, seq: 2, source: "text", page: null, quote: "An invented quotation.", idea: "", keywords: ["k"], weight: "support", stale: true });
  assert.deepEqual(asCardSet({ model: "m", vocabulary: [{ id: "k", label: "K" }, { id: "j" }, 4] }), { provenance: "agent_draft", model: "m", created_at: null, vocabulary: [{ id: "k", label: "K" }, { id: "j", label: "j" }] });
  assert.equal(asCardSet(null), null);
});

test("parseStoredDesk reads the browser's copy and drops what it cannot use", () => {
  assert.deepEqual(parseStoredDesk(null), { state: {}, dirty: [], clear: false });
  assert.deepEqual(parseStoredDesk("{not json"), { state: {}, dirty: [], clear: false });
  const s = parseStoredDesk(JSON.stringify({ state: { "a.1": { x: 1, y: 2 } }, dirty: ["a.1", "gone", 7], clear: true }));
  assert.deepEqual(s, { state: { "a.1": row({ x: 1, y: 2 }) }, dirty: ["a.1"], clear: true });
  assert.equal(DESK_STATE_KEY("proj"), "lit_desk_state_v1:proj");
});

test("mergeDeskState: unsent rows replace the database's, the rest is the database's", () => {
  const server = { "a.1": row({ x: 10, y: 10 }), "b.1": row({ ring: "key" }), "c.1": row({ x: 1, y: 1 }) };
  const local: StoredDesk = { state: { "a.1": row({ x: 50, y: 60 }), "c.1": row({ x: 9, y: 9 }), "entry:d": row({ ring: "none" }) }, dirty: ["a.1", "entry:d"], clear: false };
  assert.deepEqual(mergeDeskState(server, local), {
    "a.1": row({ x: 50, y: 60 }),
    "b.1": row({ ring: "key" }),
    "c.1": row({ x: 1, y: 1 }),
    "entry:d": row({ ring: "none" }),
  });
});

test("mergeDeskState: a Tidy up not yet sent clears the database's positions and keeps its rings", () => {
  const server = { "a.1": row({ x: 10, y: 10 }), "b.1": row({ x: 5, y: 5, ring: "key" }) };
  assert.deepEqual(mergeDeskState(server, { state: {}, dirty: [], clear: true }), { "b.1": row({ ring: "key" }) });
});

test("nextDeskWrite: a Tidy up goes first and alone, then the changed rows, at most 2,000 at a time", () => {
  assert.equal(nextDeskWrite("p", { state: {}, dirty: [], clear: false }), null);
  const local: StoredDesk = { state: { "a.1": row({ x: 1, y: 2, ring: "key" }) }, dirty: ["a.1"], clear: true };
  assert.deepEqual(nextDeskWrite("p", local), { body: { project: "p", clear: true }, ids: [], clear: true });
  assert.deepEqual(nextDeskWrite("p", { ...local, clear: false }), {
    body: { project: "p", save: [{ card_id: "a.1", x: 1, y: 2, ring: "key", hidden: false, liked: false, saved: false, comment: null }] },
    ids: ["a.1"],
    clear: false,
  });
  const many: StoredDesk = { state: {}, dirty: [], clear: false };
  for (let i = 0; i < DESK_SAVE_LIMIT + 5; i++) {
    many.state[`c.${i}`] = row({ x: i, y: i });
    many.dirty.push(`c.${i}`);
  }
  assert.equal(nextDeskWrite("p", many)!.ids.length, DESK_SAVE_LIMIT);
});

test("normaliseSeed maps an unknown priority to one the views know", async () => {
  const { normaliseSeed } = await import("../src/utils/projectLoad.ts");
  const seed = { entries: [{ id: "a", priority: "set-aside" }, { id: "b", priority: "full" }, { id: "c", priority: "later" }] } as never;
  assert.deepEqual(normaliseSeed(seed).entries.map((e: { priority: string }) => e.priority), ["aside", "full", "cite"]);
});

test("only the changed fields are sent and laid over the database's row", () => {
  const local: StoredDesk = { state: { a: row({ x: 5, y: 6 }), b: row({ liked: true }) }, dirty: ["a", "b"], clear: false, fields: { a: ["x", "y"] } };
  // A comment made in another browser survives a move here.
  const server = { a: row({ x: 1, y: 1, comment: "Written elsewhere.", saved: true }) };
  assert.deepEqual(mergeDeskState(server, local).a, row({ x: 5, y: 6, comment: "Written elsewhere.", saved: true }));
  const write = nextDeskWrite("p", local)!;
  assert.deepEqual(write.body.save, [{ card_id: "a", x: 5, y: 6 }, { card_id: "b", ...row({ liked: true }) }]);
  // The browser's copy keeps the list of fields, and drops what it cannot use.
  const kept = parseStoredDesk(JSON.stringify({ ...local, fields: { a: ["x", "y", "nonsense"], gone: ["x"], b: "liked" } }))!;
  assert.deepEqual(kept.fields, { a: ["x", "y"] });
});

test("an unlike not yet sent is kept until it is, though its row says nothing", () => {
  const local: StoredDesk = { state: { a: row() }, dirty: ["a"], clear: false, fields: { a: ["liked"] } };
  const merged = mergeDeskState({ a: row({ liked: true }), b: row() }, local);
  assert.deepEqual(merged, { a: row() });
  assert.deepEqual(nextDeskWrite("p", { ...local, state: merged })!.body.save, [{ card_id: "a", liked: false }]);
});
