// Highlights on abstracts: re-anchoring, segments, the client's change queue, and /api/abstract-highlights
// run against a local libSQL file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { anchor, segments, toMarkdown, trimRange, type AbstractHighlight } from "../src/utils/abstractHighlights.ts";
import { applyChanges, mergePending, requestFor, type HighlightChange } from "../src/utils/abstractHighlightStore.ts";
import { MAX_CHANGES, cleanChanges, createAbstractHighlightsHandler, plausibleTime } from "../api/_routes/abstract-highlights.js";

const TEXT = "Offloading helps. We ran a study (n = 40). Offloading helps memory less than expected.";

const h = (id: string, start: number, end: number, over: Partial<AbstractHighlight> = {}): AbstractHighlight => ({
  id,
  paper_id: "p1",
  start,
  end,
  quote: TEXT.slice(start, end),
  colour: "yellow",
  created_at: `2026-12-07T10:00:0${id.length % 10}Z`,
  updated_at: "2026-12-07T10:00:00Z",
  ...over,
});

test("a highlight whose quote moved is re-anchored at the nearest occurrence; a lost quote is detached", () => {
  const moved = h("aaaaaaaa", 0, 10); // "Offloading"
  const edited = "Note: " + TEXT;
  const { anchored, detached } = anchor(edited, [moved, { ...h("bbbbbbbb", 18, 24), quote: "We ran a survey" }]);
  assert.deepEqual(anchored.map((a) => [a.start, a.end]), [[6, 16]]);
  assert.deepEqual(detached.map((d) => d.id), ["bbbbbbbb"]);
});

test("segments draw the newest overlapping highlight on top and put each chip on its first stretch", () => {
  const older = h("old-0001", 0, 17, { created_at: "2026-12-07T09:00:00Z" });
  const newer = h("new-0001", 11, 30, { colour: "red", created_at: "2026-12-07T11:00:00Z" });
  const segs = segments(TEXT, anchor(TEXT, [older, newer]).anchored);
  assert.deepEqual(
    segs.map((s) => [s.start, s.end, s.top?.id ?? null, s.first]),
    [
      [0, 11, "old-0001", true],
      [11, 17, "new-0001", true],
      [17, 30, "new-0001", false],
      [30, TEXT.length, null, false],
    ]
  );
  assert.equal(segs.map((s) => s.text).join(""), TEXT);
  assert.deepEqual(segs[1].covering.map((x) => x.id), ["old-0001", "new-0001"]);
});

test("trimRange drops white space at either end and refuses an empty selection", () => {
  assert.deepEqual(trimRange("  ab  ", 0, 6), { start: 2, end: 4 });
  assert.deepEqual(trimRange("abc", 3, 1), { start: 1, end: 3 });
  assert.equal(trimRange("a   b", 1, 4), null);
});

test("the change queue keeps the last change per id and keeps created_at on a re-save", () => {
  const a = h("aaaaaaaa", 0, 10);
  const shown = applyChanges([a], [{ upsert: { ...a, colour: "green", created_at: "later" } }, { upsert: h("cccccccc", 18, 24) }, { delete: "cccccccc" }]);
  assert.deepEqual(shown.map((r) => [r.id, r.colour, r.created_at]), [["aaaaaaaa", "green", a.created_at]]);
  const body = requestFor([{ upsert: a }, { delete: "aaaaaaaa" }, { upsert: h("cccccccc", 18, 24, { comment: "see Risko" }) }]);
  assert.deepEqual(body.delete, ["aaaaaaaa"]);
  assert.equal(body.upsert.length, 1);
  assert.equal(body.upsert[0].comment, "see Risko");
});

test("toMarkdown lists labels, quotes and comments in abstract order", () => {
  const md = toMarkdown(TEXT, [h("bbbbbbbb", 18, 41, { colour: "grey" }), h("aaaaaaaa", 0, 17, { comment: "check" })]);
  assert.equal(md, '- **Claim**: "Offloading helps."\n  - check\n- **Methods**: "We ran a study (n = 40)"');
});

test("cleanChanges refuses bad ids, ranges, colours and over long comments, and drops an empty comment", () => {
  const ok = { id: "abcd-1234", paper_id: "smith2024x", start: 0, end: 4, quote: "Offl", colour: "red" };
  assert.equal(cleanChanges({ upsert: [{ ...ok, comment: "  " }] })?.upsert[0].comment, null);
  assert.equal(cleanChanges({ upsert: [{ ...ok, id: "BAD ID" }] }), null);
  assert.equal(cleanChanges({ upsert: [{ ...ok, end: 0 }] }), null);
  assert.equal(cleanChanges({ upsert: [{ ...ok, colour: "pink" }] }), null);
  assert.equal(cleanChanges({ upsert: [{ ...ok, comment: "x".repeat(4001) }] }), null);
  assert.equal(cleanChanges({}), null);
  assert.equal(cleanChanges({ delete: Array.from({ length: MAX_CHANGES + 1 }, (_, i) => `id-${String(i).padStart(6, "0")}`) }), null);
  assert.deepEqual(cleanChanges({ upsert: [ok], delete: ["abcd-1234"] }), { upsert: [], delete: ["abcd-1234"] });
});

type Answer = { status: number; body: Record<string, any> };

test("the handler stores, replaces and deletes highlights on a real SQLite engine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "abstract-highlights-"));
  const client = createClient({ url: `file:${join(dir, "state.db")}` });
  const handler = createAbstractHighlightsHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
    writeBatch: (statements: any[]) => client.batch(statements, "write"),
  });
  const call = (method: string, body?: unknown): Promise<Answer> =>
    new Promise((resolve) => {
      const res = { setHeader() {}, status: (status: number) => ({ json: (b: Record<string, any>) => resolve({ status, body: b }) }) };
      void handler({ method, body, query: {}, headers: {} }, res);
    });
  try {
    assert.deepEqual((await call("GET")).body.rows, []);
    const up = { id: "abcd-1234", paper_id: "smith2024x", start: 0, end: 10, quote: "Offloading", colour: "blue", comment: "Risko & Gilbert 2016" };
    const first = await call("POST", { upsert: [up] });
    assert.equal(first.status, 200);
    assert.equal(first.body.rows[0].comment, "Risko & Gilbert 2016");
    const created = first.body.rows[0].created_at;
    const second = await call("POST", { upsert: [{ ...up, colour: "yellow", comment: "", created_at: "2020-01-01T00:00:00.000Z" }] });
    assert.equal(second.body.rows.length, 1);
    assert.equal(second.body.rows[0].colour, "yellow");
    assert.equal(second.body.rows[0].comment, undefined);
    assert.equal(second.body.rows[0].created_at, created);
    assert.equal((await call("POST", { upsert: [{ ...up, colour: "pink" }] })).status, 400);
    assert.deepEqual((await call("POST", { delete: ["abcd-1234", "never-made"] })).body.rows, []);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a database GET answers configured: false and POST refuses", async () => {
  const handler = createAbstractHighlightsHandler({ dbConfigured: () => false, query: async () => [], writeBatch: async () => [] });
  const call = (method: string, body?: unknown): Promise<Answer> =>
    new Promise((resolve) => {
      const res = { setHeader() {}, status: (status: number) => ({ json: (b: Record<string, any>) => resolve({ status, body: b }) }) };
      void handler({ method, body, query: {}, headers: {} }, res);
    });
  assert.equal((await call("GET")).body.configured, false);
  assert.equal((await call("POST", { delete: ["abcd-1234"] })).status, 503);
});

test("a merged queue keeps every tab's changes once and drops the confirmed ones", () => {
  const c = (uid: string, id: string): HighlightChange => ({ uid, delete: id });
  const merged = mergePending([c("u1", "a"), c("u2", "b")], [c("u2", "b"), c("u3", "c")], new Set(["u1"]));
  assert.deepEqual(merged.map((x) => x.uid), ["u2", "u3"]);
});

test("plausibleTime keeps a recent client time and refuses the future, the distant past and junk", () => {
  const now = "2026-12-07T10:00:00.000Z";
  assert.equal(plausibleTime("2026-12-06T09:00:00.000Z", now), "2026-12-06T09:00:00.000Z");
  assert.equal(plausibleTime("2027-01-01T00:00:00.000Z", now), null);
  assert.equal(plausibleTime("2020-01-01T00:00:00.000Z", now), null);
  assert.equal(plausibleTime("yesterday", now), null);
});

test("a highlight already in Zotero is kept as a tombstone on delete, hidden from GET, and revived by an upsert", async () => {
  const dir = mkdtempSync(join(tmpdir(), "abstract-highlights-"));
  const client = createClient({ url: `file:${join(dir, "state.db")}` });
  const handler = createAbstractHighlightsHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
    writeBatch: (statements: any[]) => client.batch(statements, "write"),
  });
  const call = (method: string, body?: unknown): Promise<Answer> =>
    new Promise((resolve) => {
      const res = { setHeader() {}, status: (status: number) => ({ json: (b: Record<string, any>) => resolve({ status, body: b }) }) };
      void handler({ method, body, query: {}, headers: {} }, res);
    });
  try {
    const up = { id: "abcd-1234", paper_id: "smith2024x", start: 0, end: 10, quote: "Offloading", colour: "blue" };
    const first = await call("POST", { upsert: [up, { ...up, id: "efgh-5678" }] });
    assert.deepEqual(first.body.rows[0].zotero, { state: "pending" });
    // What `lit zotero push-highlights` writes back.
    const at = first.body.rows[0].updated_at;
    await client.execute({
      sql: `UPDATE abstract_highlights SET zotero_key = 'ANN1', zotero_status = 'synced', zotero_synced_at = ?, zotero_position = '{"pageIndex":1,"rects":[]}' WHERE id = 'abcd-1234'`,
      args: [at],
    });
    assert.deepEqual((await call("GET")).body.rows.find((r: any) => r.id === "abcd-1234").zotero, { state: "synced", page: 2 });
    const after = await call("POST", { delete: ["abcd-1234", "efgh-5678"] });
    assert.deepEqual(after.body.rows, []);
    const kept = (await client.execute("SELECT id, deleted_at FROM abstract_highlights")).rows;
    assert.equal(kept.length, 1, "only the one in Zotero is kept");
    assert.equal(kept[0].id, "abcd-1234");
    assert.ok(kept[0].deleted_at);
    const back = await call("POST", { upsert: [up] });
    assert.equal(back.body.rows.length, 1);
    assert.deepEqual(back.body.rows[0].zotero, { state: "pending" });
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
