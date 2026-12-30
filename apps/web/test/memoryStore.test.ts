// The Memory store: its pure parts, then the store itself run over a stand-in for storage and for
// /api/memory (built on the same scheduler, applying saves, then grades, then removals, as the API does).
// Invented papers and text only.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { addDays, gradeSchedule, isReviewable, newSchedule, studyDay } from "@lit-workbench/core/memory";
import { MEMORY_HOLD_MS, MEMORY_KEY, applyOps, createMemoryStore, dueOf, nextMemoryWrite, parseStoredMemory } from "../src/utils/memoryStore.ts";
import type { MemoryOp, MemoryPrompt, PromptSource } from "../src/utils/memoryTypes.ts";

const prompt = (o: Partial<MemoryPrompt> = {}): MemoryPrompt => ({
  id: "prompt-one", paper_id: "okafor2021", paper_label: "Okafor 2021", paper_title: "An invented paper",
  question: "What does it claim?", answer: "That lists help.", source_kind: "abstract", source_ref: null, quote: "Lists help.",
  page: null, at: null, origin: "owner", state: "active", level: 1, due_on: "2027-01-10", anchor_on: "2027-01-05", reviews: 1, lapses: 0,
  created_at: "2027-01-04T10:00:00.000Z", updated_at: "2027-01-04T10:00:00.000Z", ...o,
});
const gradeOp = (o: Partial<Extract<MemoryOp, { op: "grade" }>> = {}): MemoryOp => ({ op: "grade", review_id: "review-one", id: "prompt-one", grade: "remembered", day: "2027-01-10", at: "2027-01-10T10:00:00.000Z", ...o });
const save = (p: MemoryPrompt, day = "2027-01-10"): MemoryOp => ({ op: "save", prompt: p, day });

test("parseStoredMemory tolerates anything stored", () => {
  const empty = { prompts: [], ops: [] };
  for (const raw of [null, "", "{not json", "null", "4", "[]", '{"prompts":5,"ops":{}}']) assert.deepEqual(parseStoredMemory(raw), empty);
  const good = { prompts: [prompt()], ops: [save(prompt()), gradeOp({ held: true, before: newSchedule("2027-01-05") }), { op: "remove", id: "prompt-two" }] };
  assert.deepEqual(parseStoredMemory(JSON.stringify(good)), good);
  const mended = parseStoredMemory(JSON.stringify({
    prompts: [null, 7, { id: "x" }, { ...prompt(), level: 99, due_on: "soon", page: "4", source_kind: "dream" }],
    ops: [null, { op: "save" }, { op: "grade", id: "a", review_id: "r", grade: "maybe", day: "2027-01-10" }, { op: "burn", id: "a" }],
  }));
  assert.deepEqual(mended.ops, []);
  // The owner's words are kept even when what surrounds them is damaged.
  assert.deepEqual(mended.prompts, [prompt({ level: 7, due_on: "2027-01-04", page: null, source_kind: "paper" })]);
});

test("applyOps: a save, a remove, a grade, and a held grade undone", () => {
  const base = [prompt()];
  const added = prompt({ id: "prompt-two" });
  assert.deepEqual(applyOps(base, [save(added)])[1], { ...added, ...newSchedule("2027-01-10") });
  // An edit changes the words and never the schedule.
  assert.deepEqual(applyOps(base, [save(prompt({ question: "Why?", state: "paused", level: 6, due_on: "2030-01-01" }))]), [prompt({ question: "Why?", state: "paused" })]);
  assert.deepEqual(applyOps(base, [{ op: "remove", id: "prompt-one" }]), []);
  const held = gradeOp({ held: true });
  const graded = applyOps(base, [held]);
  assert.deepEqual([graded[0].level, graded[0].due_on, graded[0].reviews], [2, "2027-01-24", 2]);
  assert.deepEqual(applyOps(base, []), base);
  // Laid over prompts that already hold them (an answer that was lost), changes alter nothing.
  assert.deepEqual(applyOps(graded, [held]), graded);
  // A paused or missing prompt is not graded.
  assert.deepEqual(applyOps([prompt({ state: "paused" })], [held]), [prompt({ state: "paused" })]);
  assert.deepEqual(applyOps([], [held]), []);
});

test("nextMemoryWrite leaves held grades out, and what follows them for the same prompt", () => {
  const other = save(prompt({ id: "prompt-two" }));
  const ops = [gradeOp({ held: true }), save(prompt({ state: "paused" })), other];
  assert.deepEqual(nextMemoryWrite({ prompts: [], ops })?.sent, [other]);
  assert.equal(nextMemoryWrite({ prompts: [], ops: ops.slice(0, 2) }), null);
  assert.equal(nextMemoryWrite({ prompts: [], ops: [] }), null);
});

test("nextMemoryWrite: a pause after a grade goes in the request after it", () => {
  const ops = [save(prompt()), gradeOp(), save(prompt({ state: "paused" })), { op: "remove", id: "prompt-two" } as MemoryOp];
  const first = nextMemoryWrite({ prompts: [], ops })!;
  assert.deepEqual(first.sent, [ops[0], ops[1], ops[3]]);
  assert.deepEqual(first.body.remove, ["prompt-two"]);
  assert.deepEqual(first.body.grade, [{ review_id: "review-one", id: "prompt-one", grade: "remembered", day: "2027-01-10", at: "2027-01-10T10:00:00.000Z" }]);
  // Nothing the API refuses is sent.
  const row = (first.body.save as Record<string, unknown>[])[0];
  for (const k of ["origin", "level", "due_on", "anchor_on", "reviews", "lapses", "created_at"]) assert.equal(k in row, false, k);
  const many = Array.from({ length: 250 }, (_, i) => save(prompt({ id: `prompt-${i}` })));
  assert.equal(nextMemoryWrite({ prompts: [], ops: many })!.sent.length, 200);
});

test("dueOf: every due prompt, most overdue first, and none that is paused or a draft", () => {
  const many = Array.from({ length: 30 }, (_, i) => prompt({ id: `prompt-${i}` }));
  assert.equal(dueOf(many, "2027-01-10").length, 30);
  const mixed = [prompt(), prompt({ id: "late", due_on: "2027-01-02" }), prompt({ id: "paused", state: "paused" }), prompt({ id: "draft", state: "draft", origin: "agent_draft" }), prompt({ id: "later", due_on: "2027-01-11" })];
  assert.deepEqual(dueOf(mixed, "2027-01-10").map((p) => p.id), ["late", "prompt-one"]);
});

// ---------------------------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------------------------

const NOW = Date.parse("2027-01-10T12:00:00Z");
const SOURCE: PromptSource = { kind: "text", paper_id: "okafor2021", quote: "Lists help.", page: 4, paper_label: "Okafor 2021" };
const settle = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

interface Body { save?: (Partial<MemoryPrompt> & { id: string; day: string; edit?: true })[]; grade?: { review_id: string; id: string; grade: "remembered" | "forgotten"; day: string; at: string }[]; remove?: string[] }

function world(t: { after: (fn: () => void) => void }, seed: MemoryPrompt[] = []) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  t.after(() => mock.timers.reset());
  const kept = new Map<string, string>();
  const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  const w = {
    kept,
    rows: new Map(seed.map((p) => [p.id, p])),
    reviews: new Set<string>(),
    posts: [] as Body[],
    passcodes: [] as (string | undefined)[],
    configured: true,
    status: 200,
    readStatus: 200,
    bad: (_: Body): boolean => false,
    /** When set, a request is answered only once its gate opens. */
    gate: null as Promise<void> | null,
    /** What the server does with a request happens before the wait; this loses the answer after it. */
    drop: false,
  };
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const state = () => ({ ok: true, configured: true, prompts: [...w.rows.values()], stats: { counted_30: w.reviews.size, remembered_30: 0 } });
  const server = async (_url: string, init?: RequestInit): Promise<Response> => {
    const gate = w.gate;
    const serve = (): Response => {
      if (!w.configured) return answer(200, { ok: true, configured: false });
      if (!init?.method) return w.readStatus === 200 ? answer(200, state()) : answer(w.readStatus, { ok: false });
      const body = JSON.parse(String(init.body)) as Body;
      w.posts.push(body);
      w.passcodes.push((init.headers as Record<string, string>)["x-sync-passcode"]);
      if (w.status !== 200) return answer(w.status, { ok: false });
      if (w.bad(body)) return answer(400, { ok: false, error: "Bad prompt." });
      for (const s of body.save ?? []) {
        const { day, edit, ...words } = s;
        const old = w.rows.get(s.id);
        if (!old && edit) continue;
        w.rows.set(s.id, old ? { ...old, ...words } : prompt({ ...words, ...newSchedule(day) }));
      }
      for (const g of body.grade ?? []) {
        const p = w.rows.get(g.id);
        if (w.reviews.has(g.review_id) || !p || !isReviewable(p)) continue;
        w.reviews.add(g.review_id);
        w.rows.set(p.id, { ...p, ...gradeSchedule(p, g.grade, g.day).next });
      }
      for (const id of body.remove ?? []) w.rows.delete(id);
      return answer(200, state());
    };
    const res = serve();
    if (gate) await gate;
    if (w.drop) throw new TypeError("network");
    return res;
  };
  const open = async () => {
    const on = { hide: () => {}, show: () => {}, stored: () => {}, tick: () => {} };
    const store = createMemoryStore({ storage: () => storage, fetch: server, now: () => new Date(), live: () => true, watch: (cb) => void Object.assign(on, cb) });
    store.subscribe(() => {});
    await settle();
    return { get: store.get, on };
  };
  const hold = () => {
    let release = () => {};
    w.gate = new Promise<void>((r) => (release = r));
    return async () => {
      w.gate = null;
      release();
      await settle();
    };
  };
  return { ...w, w, open, hold, ops: () => parseStoredMemory(kept.get(MEMORY_KEY) ?? null).ops };
}

const today = () => studyDay(new Date(NOW));
const due = (o: Partial<MemoryPrompt> = {}) => prompt({ level: 0, due_on: today(), anchor_on: addDays(today(), -1), reviews: 0, ...o });

test("with no database everything works in the browser, and is sent when there is one", async (t) => {
  const { w, open, ops } = world(t);
  w.configured = false;
  const a = await open();
  assert.deepEqual([a.get().ready, a.get().saved], [true, "browser"]);
  const id = a.get().add(SOURCE, " What helps? ", "Lists");
  assert.match(id, /^[a-z0-9][a-z0-9-]{7,39}$/);
  assert.equal(a.get().add(SOURCE, "  ", "x"), "");
  await settle();
  assert.equal(w.posts.length, 0);
  assert.equal(a.get().byPaper("okafor2021")[0].question, "What helps?");
  assert.equal(a.get().due.length, 0);
  w.configured = true;
  const b = await open();
  assert.equal(b.get().saved, "database");
  assert.deepEqual([w.rows.get(id)?.question, w.rows.get(id)?.due_on], ["What helps?", addDays(today(), 1)]);
  assert.deepEqual(ops(), []);
});

test("an edit made while its save is on the way is sent after it", async (t) => {
  const { w, open, hold, ops } = world(t);
  const a = await open();
  const go = hold();
  const id = a.get().add(SOURCE, "First words?", "One");
  a.get().update(id, { question: "Second words?" });
  a.get().update(id, { answer: "Two" });
  assert.equal(w.posts.length, 1);
  await go();
  assert.equal(w.posts.length, 2);
  assert.deepEqual([w.rows.get(id)?.question, w.rows.get(id)?.answer], ["Second words?", "Two"]);
  assert.equal(a.get().prompts[0].question, "Second words?");
  assert.deepEqual(ops(), []);
});

test("a prompt removed while its save is on the way stays removed", async (t) => {
  const { w, open, hold } = world(t);
  const a = await open();
  const go = hold();
  const id = a.get().add(SOURCE, "What?", "That");
  a.get().remove(id);
  await go();
  assert.equal(w.rows.size, 0);
  assert.equal(a.get().prompts.length, 0);
});

test("a read begun before a write and answered after it does not bring the old prompts back", async (t) => {
  const { w, open, hold } = world(t, [prompt()]);
  const a = await open();
  mock.timers.tick(61_000);
  const go = hold();
  a.on.show();
  w.gate = null;
  a.get().update("prompt-one", { question: "New?" });
  await settle();
  assert.equal(w.rows.get("prompt-one")?.question, "New?");
  await go();
  assert.equal(a.get().prompts[0].question, "New?");
});

test("a grade shows at once, is held, and is sent after ten seconds", async (t) => {
  const { w, open } = world(t, [due()]);
  const a = await open();
  assert.equal(a.get().due.length, 1);
  assert.deepEqual([a.get().grade("prompt-one", "remembered").counted, a.get().due.length], [true, 0]);
  await settle();
  assert.equal(w.posts.length, 0);
  mock.timers.tick(MEMORY_HOLD_MS);
  await settle();
  assert.equal(w.posts.length, 1);
  assert.equal(w.rows.get("prompt-one")?.level, 1);
  assert.equal(a.get().undoGrade(), false);
});

test("undo puts the prompt back as it was, and reaches the last grade only", async (t) => {
  const { w, open, ops } = world(t, [due(), due({ id: "prompt-two" })]);
  const a = await open();
  a.get().grade("prompt-one", "forgotten");
  a.get().grade("prompt-two", "remembered");
  await settle();
  assert.deepEqual(w.posts.map((p) => p.grade?.map((g) => g.id)), [["prompt-one"]]);
  assert.equal(a.get().undoGrade(), true);
  assert.equal(a.get().undoGrade(), false);
  assert.deepEqual(a.get().due.map((p) => p.id), ["prompt-two"]);
  assert.deepEqual(a.get().prompts.find((p) => p.id === "prompt-two"), due({ id: "prompt-two" }));
  mock.timers.tick(MEMORY_HOLD_MS);
  await settle();
  assert.equal(w.posts.length, 1);
  assert.deepEqual(ops(), []);
});

test("a held grade is sent when the page is hidden, and kept if that request is lost", async (t) => {
  const { w, open, ops } = world(t, [due()]);
  const a = await open();
  a.get().grade("prompt-one", "remembered");
  // The server takes the grade but the page never hears of it.
  w.drop = true;
  a.on.hide();
  await settle();
  assert.equal(w.rows.get("prompt-one")?.level, 1);
  assert.deepEqual(ops().map((o) => o.op === "grade" && !o.held), [true]);
  w.drop = false;
  const b = await open();
  assert.equal(w.posts.length, 2);
  assert.deepEqual([w.reviews.size, w.rows.get("prompt-one")?.level, b.get().prompts[0].level], [1, 1, 1]);
  assert.deepEqual(ops(), []);
});

test("a grade left held by a page that died is sent on the next visit", async (t) => {
  const { w, open } = world(t, [due()]);
  const a = await open();
  w.kept.set(MEMORY_KEY, JSON.stringify({ prompts: [due()], ops: [gradeOp({ held: true, day: today(), at: new Date(NOW - 60_000).toISOString() })] }));
  void a;
  await open();
  assert.equal(w.rows.get("prompt-one")?.level, 1);
});

test("graded, then paused: both reach the database, in that order", async (t) => {
  const { w, open } = world(t, [due()]);
  const a = await open();
  a.get().grade("prompt-one", "remembered");
  a.get().update("prompt-one", { state: "paused" });
  await settle();
  assert.equal(w.posts.length, 0);
  a.get().flush();
  await settle();
  assert.deepEqual([w.rows.get("prompt-one")?.level, w.rows.get("prompt-one")?.state], [1, "paused"]);
});

test("two tabs keep each other's changes and never send at once", async (t) => {
  const { w, open, hold, ops } = world(t);
  const a = await open();
  const b = await open();
  const go = hold();
  const one = a.get().add(SOURCE, "From a?", "A");
  const two = b.get().add(SOURCE, "From b?", "B");
  b.get().update(one, { question: "From a, edited in b?" });
  await settle();
  assert.equal(w.posts.length, 1);
  await go();
  assert.equal(w.rows.get(one)?.question, "From a, edited in b?");
  assert.equal(w.rows.get(two)?.question, "From b?");
  assert.deepEqual(ops(), []);
  b.on.stored();
  assert.equal(b.get().prompts.length, 2);
});

test("a tab that closed while sending holds the others up only for a while", async (t) => {
  const { w, open, hold } = world(t);
  const a = await open();
  const b = await open();
  hold();
  a.get().add(SOURCE, "From a?", "A");
  w.gate = null;
  b.get().add(SOURCE, "From b?", "B");
  await settle();
  assert.equal(w.posts.length, 1);
  mock.timers.tick(17_000);
  await settle();
  assert.equal(w.rows.size, 2);
});

test("one change the server refuses does not hold up the rest, and is kept", async (t) => {
  const { w, open, ops } = world(t, [due()]);
  w.configured = false;
  const a = await open();
  const ids = ["One?", "Two?", "Bad?", "Four?", "Five?"].map((q) => a.get().add(SOURCE, q, "x"));
  w.configured = true;
  w.bad = (body) => !!body.save?.some((s) => s.question === "Bad?");
  const b = await open();
  await settle();
  assert.deepEqual(ids.map((id) => w.rows.has(id)), [true, true, false, true, true]);
  assert.equal(b.get().saved, "error");
  assert.equal(ops().length, 1);
  assert.ok(b.get().prompts.some((p) => p.question === "Bad?"));
  const before = w.posts.length;
  b.get().grade("prompt-one", "remembered");
  b.get().flush();
  await settle();
  assert.equal(w.posts.length, before + 1);
  assert.equal(w.rows.get("prompt-one")?.level, 1);
  // Put right by the owner, it goes.
  b.get().update(ids[2], { question: "Good?" });
  await settle();
  assert.equal(w.rows.get(ids[2])?.question, "Good?");
  assert.deepEqual([b.get().saved, ops().length], ["database", 0]);
});

test("the passcode: changes wait for it, and it is sent once", async (t) => {
  const { w, open } = world(t);
  const a = await open();
  w.status = 401;
  const id = a.get().add(SOURCE, "What?", "That");
  await settle();
  assert.equal(a.get().saved, "passcode");
  assert.equal(a.get().prompts.length, 1);
  w.status = 200;
  a.get().submitPasscode("open");
  await settle();
  assert.equal(a.get().saved, "database");
  assert.ok(w.rows.has(id));
  a.get().update(id, { answer: "This" });
  await settle();
  assert.deepEqual(w.passcodes, [undefined, "open", undefined]);
});

test("the count turns over with the study day", async (t) => {
  const { open } = world(t, [prompt({ due_on: addDays("2027-01-10", 1) })]);
  const a = await open();
  assert.equal(a.get().due.length, 0);
  mock.timers.tick(24 * 3600_000);
  a.on.tick();
  assert.equal(a.get().due.length, 1);
});

test("the composer: asked for on a passage, or on a prompt already written", async (t) => {
  const { open } = world(t, [prompt()]);
  const a = await open();
  a.get().compose(SOURCE);
  assert.deepEqual(a.get().composer, { source: SOURCE, editId: null });
  a.get().edit("prompt-one");
  assert.equal(a.get().composer?.editId, "prompt-one");
  assert.equal(a.get().composer?.source.quote, "Lists help.");
  a.get().closeComposer();
  assert.equal(a.get().composer, null);
});

test("a first read that fails is told apart from no database, and is tried again", async (t) => {
  const { w, open } = world(t, [prompt()]);
  w.readStatus = 500;
  const a = await open();
  await settle();
  assert.deepEqual([a.get().ready, a.get().unread, a.get().saved, a.get().prompts.length], [true, true, "error", 0]);
  a.get().add(SOURCE, "Written offline?", "Yes, and kept.");
  await settle();
  assert.equal(w.posts.length, 0);
  w.readStatus = 200;
  a.on.tick();
  await settle();
  assert.deepEqual([a.get().unread, a.get().saved, a.get().prompts.length, w.rows.size], [false, "database", 2, 2]);
});

test("an edit does not bring back a prompt deleted on another device", async (t) => {
  const { w, open } = world(t, [prompt()]);
  const a = await open();
  await settle();
  w.rows.clear();
  a.get().update("prompt-one", { answer: "An older edit." });
  await settle();
  assert.deepEqual([w.rows.size, a.get().prompts.length], [0, 0]);
  assert.deepEqual(w.posts.map((b) => b.save?.[0].edit), [true]);
});

test("a refused change says why", async (t) => {
  const { w, open } = world(t);
  w.bad = () => true;
  const a = await open();
  await settle();
  a.get().add(SOURCE, "Why?", "Because.");
  await settle();
  assert.deepEqual([a.get().saved, a.get().problem], ["error", "Bad prompt."]);
});
