// /api/memory against a local libSQL file. Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { addDays } from "@lit-workbench/core/memory";
import { createMemoryHandler } from "../api/_routes/memory.js";

type Client = ReturnType<typeof createClient>;
type Answer = { status: number; body: Record<string, any>; headers: Map<string, string> };
type Call = (method: string, body?: unknown, query?: Record<string, string>, headers?: Record<string, string>) => Promise<Answer>;

function makeCall(handler: (req: any, res: any) => Promise<unknown>): Call {
  return (method, body = undefined, query = {}, headers = {}) =>
    new Promise((resolve) => {
      const h = new Map<string, string>();
      const res = {
        setHeader: (k: string, v: string) => h.set(k.toLowerCase(), v),
        status: (status: number) => ({ json: (b: Record<string, any>) => resolve({ status, body: b, headers: h }) }),
      };
      void handler({ method, query, headers, body }, res);
    });
}

async function withDb(fn: (client: Client, call: Call) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "memory-"));
  const client = createClient({ url: `file:${join(dir, "state.db")}` });
  const handler = createMemoryHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
    writeBatch: async (statements: { sql: string; args: unknown[] }[]) => client.batch(statements as any, "write"),
  });
  const passcode = process.env.SYNC_PASSCODE;
  delete process.env.SYNC_PASSCODE;
  try {
    await fn(client, makeCall(handler));
  } finally {
    if (passcode !== undefined) process.env.SYNC_PASSCODE = passcode;
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const TODAY = new Date().toISOString().slice(0, 10);
const ago = (days: number) => addDays(TODAY, -days);

const item = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  paper_id: "okafor2021gadgets",
  paper_label: "Okafor and Lindqvist 2021",
  paper_title: "An Invented Study of Gadgets",
  question: "What do the authors claim gadgets do to recall?",
  answer: "They lower it when the gadget is taken away.",
  source_kind: "text",
  source_ref: "mark-1",
  quote: "Recall fell once the gadget was removed.",
  page: 4,
  at: 1200,
  day: ago(100),
  ...more,
});
let serial = 0;
const grade = (id: string, day: string, value = "remembered", more: Record<string, unknown> = {}) => ({
  review_id: `review-${++serial}`,
  id,
  grade: value,
  day,
  at: `${day}T10:00:00.000Z`,
  ...more,
});
const count = async (client: Client, table: string) => Number((await client.execute(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]!.n);

test("no database answers configured: false, and other methods are refused", async () => {
  const off = makeCall(createMemoryHandler({ dbConfigured: () => false, query: async () => [], writeBatch: async () => undefined as any }));
  assert.deepEqual((await off("GET")).body, { ok: true, configured: false });
  assert.deepEqual((await off("GET", undefined, { highlights: "1" })).body, { ok: true, configured: false });
  assert.deepEqual((await off("POST", { save: [item("prompt-a1")] })).body, { ok: true, configured: false });
  const refused = await off("DELETE");
  assert.equal(refused.status, 405);
  assert.equal(refused.headers.get("allow"), "GET, POST");
  assert.equal(refused.headers.get("cache-control"), "no-store");
});

test("the first GET makes both tables", async () => {
  await withDb(async (client, call) => {
    const a = await call("GET");
    assert.equal(a.status, 200);
    assert.equal(a.headers.get("cache-control"), "no-store");
    assert.deepEqual(a.body, { ok: true, configured: true, prompts: [], stats: { counted_30: 0, remembered_30: 0 } });
    const tables = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
    assert.deepEqual(tables.rows.map((r) => r.name), ["memory_prompts", "memory_reviews"]);
  });
});

test("a save makes a prompt due the day after its day; a second save changes the words, not the schedule", async () => {
  await withDb(async (client, call) => {
    const a = await call("POST", { save: [item("prompt-a1", { question: "  What do the authors claim gadgets do to recall?\n" })] });
    assert.equal(a.status, 200);
    assert.deepEqual(a.body.graded, []);
    const { day: _day, ...content } = item("prompt-a1");
    const { created_at, updated_at, ...row } = a.body.prompts[0];
    assert.deepEqual(row, { ...content, origin: "owner", state: "active", level: 0, due_on: ago(99), anchor_on: ago(100), reviews: 0, lapses: 0 });
    assert.equal(created_at, updated_at);

    await call("POST", { grade: [grade("prompt-a1", ago(99))] });
    await client.execute("UPDATE memory_prompts SET created_at = '2026-01-01T00:00:00.000Z'");
    const b = await call("POST", { save: [item("prompt-a1", { answer: "Recall drops without the gadget.", state: "paused", day: TODAY })] });
    const p = b.body.prompts[0];
    assert.deepEqual([p.answer, p.state], ["Recall drops without the gadget.", "paused"]);
    assert.deepEqual([p.level, p.due_on, p.anchor_on, p.reviews, p.created_at], [1, ago(94), ago(99), 1, "2026-01-01T00:00:00.000Z"]);
    assert.deepEqual((await call("GET")).body.prompts, b.body.prompts);

    // Without a passage and without a day: about the paper as a whole, from the server's date.
    const c = await call("POST", { save: [{ id: "prompt-b1", paper_id: "p:2", paper_label: "Sato 2020", question: "Why?", answer: "Because.", source_kind: "paper" }] });
    const whole = c.body.prompts.find((x: any) => x.id === "prompt-b1");
    assert.deepEqual([whole.quote, whole.source_ref, whole.page, whole.at, whole.paper_title, whole.anchor_on], ["", null, null, null, "", TODAY]);
  });
});

test("a draft is never reviewed, and a save cannot turn it into a prompt", async () => {
  await withDb(async (client, call) => {
    await call("POST", { save: [item("prompt-a1")] });
    await client.execute("UPDATE memory_prompts SET origin = 'agent_draft', state = 'draft'");
    await assert.rejects(client.execute("UPDATE memory_prompts SET state = 'active'"), /CHECK/);
    const a = await call("POST", { save: [item("prompt-a1", { state: "active" })], grade: [grade("prompt-a1", ago(90))] });
    assert.equal(a.status, 200);
    assert.deepEqual([a.body.prompts[0].origin, a.body.prompts[0].state], ["agent_draft", "draft"]);
    assert.equal(a.body.graded[0].reason, "paused");
  });
});

test("bad input is refused with a plain message and nothing is written", async () => {
  await withDb(async (client, call) => {
    await call("GET");
    const ok = item("prompt-a1");
    const g = grade("prompt-a1", ago(1));
    const bad: [body: unknown, error: string][] = [
      ["{not json", "Body must be JSON."],
      [{}, "Nothing to save."],
      [{ save: [], grade: [], remove: [] }, "Nothing to save."],
      [{ save: "all" }, "save, grade and remove must be lists."],
      [{ remove: ["Bad Id"] }, "Bad prompt id."],
      [{ save: Array.from({ length: 201 }, (_, i) => item(`prompt-${1000 + i}`)) }, "At most 200 changes at a time."],
      ...[
        null,
        item("short"),
        { ...ok, origin: "owner" },
        { ...ok, origin: "agent_draft" },
        { ...ok, level: 3 },
        { ...ok, due_on: TODAY },
        { ...ok, anchor_on: TODAY },
        { ...ok, reviews: 0 },
        { ...ok, lapses: 0 },
        { ...ok, state: "draft" },
        { ...ok, question: "  \n" },
        { ...ok, answer: "" },
        { ...ok, question: "q".repeat(601) },
        { ...ok, answer: "a".repeat(1201) },
        { ...ok, quote: "q".repeat(4001) },
        { ...ok, paper_label: 7 },
        { ...ok, paper_id: "bad id!" },
        { ...ok, source_kind: "dream" },
        { ...ok, source_kind: "paper" },
        { ...ok, page: 0 },
        { ...ok, page: 1.5 },
        { ...ok, at: -1 },
      ].map((s): [unknown, string] => [{ save: [s] }, "Bad prompt."]),
      ...[null, { ...g, review_id: "x" }, { ...g, grade: "maybe" }, { ...g, at: "yesterday" }, { ...g, at: undefined }].map((x): [unknown, string] => [{ save: [ok], grade: [x] }, "Bad grade."]),
      ...[addDays(TODAY, 3), "2026-02-30", undefined].map((day): [unknown, string] => [{ save: [ok], grade: [{ ...g, day }] }, "This device's date looks wrong."]),
      [{ save: [{ ...ok, day: addDays(TODAY, 3) }] }, "This device's date looks wrong."],
    ];
    for (const [body, error] of bad) {
      const a = await call("POST", body);
      assert.deepEqual([a.status, a.body], [400, { ok: false, error }], JSON.stringify(body).slice(0, 200));
    }
    assert.equal(await count(client, "memory_prompts"), 0);
    assert.equal(await count(client, "memory_reviews"), 0);
  });
});

test("a day two days ahead of UTC is refused, one day ahead is not", async () => {
  await withDb(async (_client, call) => {
    // The date is read again here, in case midnight passed since the file was loaded.
    const today = new Date().toISOString().slice(0, 10);
    await call("POST", { save: [item("prompt-a1")] });
    assert.equal((await call("POST", { grade: [grade("prompt-a1", addDays(today, 2))] })).status, 400);
    const a = await call("POST", { grade: [grade("prompt-a1", addDays(today, 1))] });
    assert.equal(a.status, 200);
    assert.equal(a.body.graded[0].counted, true);
  });
});

test("no more than 5,000 prompts are kept; the ones there can still be changed", async () => {
  await withDb(async (client, call) => {
    await call("POST", { save: [item("prompt-a1")] });
    await client.execute(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
      INSERT INTO memory_prompts (id, paper_id, question, answer, source_kind, due_on, anchor_on, created_at, updated_at)
      SELECT 'filler-' || i, 'p', 'q', 'a', 'paper', '2027-01-02', '2027-01-01', 't', 't' FROM n`);
    const refused = await call("POST", { save: [item("prompt-b1")] });
    assert.equal(refused.status, 400);
    assert.equal((await call("POST", { save: [item("prompt-a1", { answer: "Changed." })] })).status, 200);
    assert.equal(await count(client, "memory_prompts"), 5000);
  });
});

test("grades walk the ladder as the worked table does", async () => {
  await withDb(async (client, call) => {
    // The table's days, counted from the day the prompt was written.
    const rows: [day: number, grade: string, level: number, due: number, counted: boolean][] = [
      [0, "remembered", 0, 1, false],
      [1, "remembered", 1, 6, true],
      [6, "remembered", 2, 20, true],
      [23, "remembered", 3, 53, true],
      [53, "forgotten", 2, 67, true],
      [53, "remembered", 2, 67, false],
      [57, "remembered", 2, 67, false],
      [61, "remembered", 3, 91, true],
      [63, "forgotten", 2, 77, true],
    ];
    const start = ago(100);
    await call("POST", { save: [item("prompt-a1", { day: start })] });
    for (const [day, value, level, due, counted] of rows) {
      const g = grade("prompt-a1", addDays(start, day), value);
      const a = await call("POST", { grade: [g] });
      assert.deepEqual(a.body.graded, [{ review_id: g.review_id, counted, reason: counted ? "graded" : "too_soon" }]);
      assert.deepEqual([a.body.prompts[0].level, a.body.prompts[0].due_on], [level, addDays(start, due)], `day ${day}`);
    }
    // Every grade is kept, the ones that did not count too.
    const log = (await client.execute("SELECT counted, level_before, level_after, due_after FROM memory_reviews ORDER BY reviewed_at, rowid")).rows;
    assert.deepEqual(log.map((r) => Number(r.counted)), rows.map((r) => (r[4] ? 1 : 0)));
    assert.deepEqual({ ...log[4] }, { counted: 1, level_before: 3, level_after: 2, due_after: addDays(start, 67) });
  });
});

test("the same grade twice is applied once, in one request or in two", async () => {
  await withDb(async (client, call) => {
    const g = grade("prompt-a1", ago(90));
    const a = await call("POST", { save: [item("prompt-a1")], grade: [g, g] });
    assert.deepEqual(a.body.graded.map((x: any) => [x.counted, x.reason]), [[true, "graded"], [false, "duplicate"]]);
    const b = await call("POST", { grade: [g] });
    assert.deepEqual(b.body.graded, [{ review_id: g.review_id, counted: false, reason: "duplicate" }]);
    assert.deepEqual(b.body.prompts, a.body.prompts);
    assert.equal(b.body.prompts[0].reviews, 1);
    assert.equal(await count(client, "memory_reviews"), 1);
  });
});

test("grades in one request are applied in the order they were given", async () => {
  await withDb(async (_client, call) => {
    // Out of order, and with the offsets making the text order wrong too.
    const late = grade("prompt-a1", ago(94), "forgotten", { at: `${ago(94)}T08:00:00Z` });
    const early = grade("prompt-a1", ago(99), "remembered", { at: `${ago(99)}T23:30:00-05:00` });
    const a = await call("POST", { save: [item("prompt-a1")], grade: [late, early] });
    assert.deepEqual(a.body.graded.map((x: any) => x.review_id), [early.review_id, late.review_id]);
    const p = a.body.prompts[0];
    assert.deepEqual([p.level, p.reviews, p.lapses, p.anchor_on], [0, 2, 1, ago(94)]);
  });
});

test("a grade for a paused or missing prompt is answered, and the rest still count", async () => {
  await withDb(async (client, call) => {
    await call("POST", { save: [item("prompt-a1", { state: "paused" }), item("prompt-b1")] });
    const a = await call("POST", { grade: [grade("prompt-a1", ago(90)), grade("prompt-zz", ago(90)), grade("prompt-b1", ago(90))] });
    assert.equal(a.status, 200);
    assert.deepEqual(a.body.graded.map((x: any) => [x.counted, x.reason]), [[false, "paused"], [false, "gone"], [true, "graded"]]);
    assert.equal(await count(client, "memory_reviews"), 1);
    // Nothing to write at all is no error either.
    assert.equal((await call("POST", { grade: [grade("prompt-zz", ago(90))] })).status, 200);
  });
});

test("remove deletes the prompt and its reviews, after everything else in the request", async () => {
  await withDb(async (client, call) => {
    await call("POST", { save: [item("prompt-a1"), item("prompt-b1")], grade: [grade("prompt-a1", ago(90)), grade("prompt-b1", ago(90))] });
    const a = await call("POST", { remove: ["prompt-a1", "prompt-unknown"], grade: [grade("prompt-a1", ago(80))] });
    assert.deepEqual(a.body.prompts.map((p: any) => p.id), ["prompt-b1"]);
    assert.deepEqual((await client.execute("SELECT DISTINCT prompt_id FROM memory_reviews")).rows.map((r) => r.prompt_id), ["prompt-b1"]);
  });
});

test("stats count the counted reviews of the last 30 days", async () => {
  await withDb(async (_client, call) => {
    await call("POST", { save: ["prompt-a1", "prompt-b1", "prompt-c1"].map((id) => item(id)) });
    const a = await call("POST", {
      grade: [
        grade("prompt-a1", ago(40)), // too long ago
        grade("prompt-a1", ago(10)),
        grade("prompt-b1", ago(9), "forgotten"),
        grade("prompt-b1", ago(9), "remembered", { at: `${ago(9)}T11:00:00Z` }), // not counted
        grade("prompt-c1", ago(2)),
      ],
    });
    assert.deepEqual(a.body.stats, { counted_30: 3, remembered_30: 2 });
    assert.deepEqual((await call("GET")).body.stats, a.body.stats);
  });
});

test("a write needs the passcode when one is set; reads stay open", async () => {
  await withDb(async (client, call) => {
    process.env.SYNC_PASSCODE = "invented-passcode";
    try {
      const body = { save: [item("prompt-a1")] };
      const refused = await call("POST", body);
      assert.equal(refused.status, 401);
      assert.equal(refused.body.passcodeRequired, true);
      assert.equal(refused.body.error, "Passcode required to save your prompts.");
      assert.equal((await call("GET")).status, 200);
      assert.equal(await count(client, "memory_prompts"), 0);
      assert.equal((await call("POST", body, {}, { "x-sync-passcode": "invented-passcode" })).status, 200);
    } finally {
      delete process.env.SYNC_PASSCODE;
    }
  });
});

test("highlights: none without their tables, and all three kinds merged newest first", async () => {
  await withDb(async (client, call) => {
    const none = await call("GET", undefined, { highlights: "1" });
    assert.deepEqual(none.body, { ok: true, configured: true, highlights: [] });

    // Only the columns the route reads. A table without one of them counts as empty.
    await client.executeMultiple(`
      CREATE TABLE abstract_highlights (id TEXT, paper_id TEXT, quote TEXT, colour TEXT, comment TEXT, updated_at TEXT);
      CREATE TABLE zotero_annotations (key TEXT, paper_id TEXT, attachment_key TEXT, type TEXT, text TEXT, comment TEXT, colour_class TEXT, page_index INTEGER, date_modified TEXT);
      CREATE TABLE paper_marks (work_id TEXT, id TEXT, page INTEGER, quote TEXT, color TEXT, comment TEXT, updated_at TEXT);
      INSERT INTO abstract_highlights VALUES ('abs-00001', 'okafor2021gadgets', 'Gadgets helped a little.', 'yellow', NULL, '2027-01-03T10:00:00.000Z');
      INSERT INTO zotero_annotations VALUES
        ('KEY1', 'okafor2021gadgets', 'ATT1', 'highlight', 'Recall fell once it was gone.', 'Compare Sato', 'red', 3, '2027-01-04T10:00:00Z'),
        ('KEY2', 'sato2020widgets', 'ATT2', 'underline', 'Widgets were used every day.', '', 'blue', NULL, '2027-01-01T10:00:00Z'),
        ('KEY3', 'sato2020widgets', 'ATT2', 'highlight', 'too short', NULL, 'blue', 0, '2027-01-05T10:00:00Z'),
        ('KEY4', 'sato2020widgets', 'ATT2', 'image', NULL, NULL, 'blue', 0, '2027-01-05T10:00:00Z'),
        ('KEY5', 'sato2020widgets', 'ATT2', 'note', 'A note is not a highlight.', NULL, 'blue', 0, '2027-01-05T10:00:00Z');
      INSERT INTO paper_marks VALUES ('sato2020widgets', 'mark-1', 7, 'They forgot the widget.', 'green', '', '2027-01-02T10:00:00.000Z');
    `);
    const refs = async () => (await call("GET", undefined, { highlights: "1" })).body.highlights.map((h: any) => h.ref);
    assert.deepEqual(await refs(), ["ATT1/KEY1", "mark-1", "ATT2/KEY2"]);

    await client.execute("ALTER TABLE abstract_highlights ADD COLUMN deleted_at TEXT");
    await client.execute("INSERT INTO abstract_highlights VALUES ('abs-00002', 'p', 'Deleted by the owner.', 'red', NULL, '2027-01-09T10:00:00.000Z', '2027-01-09T10:00:00.000Z')");
    assert.deepEqual((await call("GET", undefined, { highlights: "1" })).body.highlights, [
      { kind: "zotero", ref: "ATT1/KEY1", paper_id: "okafor2021gadgets", quote: "Recall fell once it was gone.", comment: "Compare Sato", colour: "red", page: 4, when: "2027-01-04T10:00:00Z" },
      { kind: "abstract", ref: "abs-00001", paper_id: "okafor2021gadgets", quote: "Gadgets helped a little.", comment: null, colour: "yellow", page: null, when: "2027-01-03T10:00:00.000Z" },
      { kind: "text", ref: "mark-1", paper_id: "sato2020widgets", quote: "They forgot the widget.", comment: null, colour: "green", page: 7, when: "2027-01-02T10:00:00.000Z" },
      { kind: "zotero", ref: "ATT2/KEY2", paper_id: "sato2020widgets", quote: "Widgets were used every day.", comment: null, colour: "blue", page: null, when: "2027-01-01T10:00:00Z" },
    ]);

    // An abstract highlight pushed to Zotero comes back from there: it is listed once, as the abstract's.
    await client.execute("ALTER TABLE abstract_highlights ADD COLUMN zotero_key TEXT");
    await client.execute("UPDATE abstract_highlights SET zotero_key = 'KEY1' WHERE id = 'abs-00001'");
    assert.deepEqual(await refs(), ["abs-00001", "mark-1", "ATT2/KEY2"]);
    await client.execute("CREATE TABLE screening_log (id TEXT, title TEXT)");
    await client.execute("INSERT INTO screening_log VALUES ('sato2020widgets', 'Widgets at work')");
    const titles = (await call("GET", undefined, { highlights: "1" })).body.highlights.map((h: any) => h.title);
    assert.deepEqual(titles, [undefined, "Widgets at work", "Widgets at work"]);
    await client.execute("DROP TABLE abstract_highlights");
    assert.deepEqual(await refs(), ["ATT1/KEY1", "mark-1", "ATT2/KEY2"]);
  });
});

test("an edit changes a prompt that exists and never makes one", async () => {
  await withDb(async (_client, call) => {
    assert.deepEqual((await call("POST", { save: [item("prompt-a1", { edit: true })] })).body.prompts, []);
    await call("POST", { save: [item("prompt-a1")] });
    const b = await call("POST", { save: [item("prompt-a1", { edit: true, answer: "Sharper words." })] });
    assert.deepEqual(b.body.prompts.map((p: any) => p.answer), ["Sharper words."]);
  });
});
