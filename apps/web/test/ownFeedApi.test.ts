// /api/own-feed against a local libSQL file. Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { addDays } from "@lit-workbench/core/memory";
import { createOwnFeedHandler, withinSize } from "../api/_routes/own-feed.js";

type Client = ReturnType<typeof createClient>;
type Call = (method: string, body?: unknown, query?: Record<string, string>) => Promise<{ status: number; body: Record<string, any> }>;
async function withDb(fn: (client: Client, call: Call) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "own-feed-"));
  const client = createClient({ url: `file:${join(dir, "state.db")}` });
  const handler = createOwnFeedHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
    writeBatch: async (statements: { sql: string; args: unknown[] }[]) => client.batch(statements as any, "write"),
  } as any);
  const call: Call = (method, body, query = {}) =>
    new Promise((resolve) => void handler({ method, query, headers: {}, body } as any, { setHeader() {}, status: (status: number) => ({ json: (b: any) => resolve({ status, body: b }) }) } as any));
  const passcode = process.env.SYNC_PASSCODE;
  delete process.env.SYNC_PASSCODE;
  try {
    await fn(client, call);
  } finally {
    if (passcode !== undefined) process.env.SYNC_PASSCODE = passcode;
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const TODAY = new Date().toISOString().slice(0, 10);
const A = "zotero:ATT1/KEY1";

test("empty until something is written, then the record in the order of its days", () =>
  withDb(async (client, call) => {
    assert.deepEqual((await call("GET")).body, { ok: true, configured: true, highlights: [], events: [] });
    assert.equal((await client.execute("SELECT name FROM sqlite_master")).rows.length, 0, "reading makes no table");
    const seen = { item: A, kind: "seen", day: TODAY };
    const before = { item: "note:list:e1:use-to-me", kind: "seen", day: addDays(TODAY, -3) };
    assert.equal((await call("POST", { add: [seen, seen, before, { ...seen, kind: "hide" }] })).status, 200);
    assert.deepEqual((await call("GET", undefined, { events: "1" })).body.events, [[before.item, "seen", before.day], [A, "hide", TODAY], [A, "seen", TODAY]]);
    await call("POST", { remove: [{ item: A, kind: "hide" }] });
    assert.deepEqual((await call("GET")).body.events.length, 2);
  }));

test("a bad event is refused and nothing of its request is kept", () =>
  withDb(async (_client, call) => {
    const ok = { item: A, kind: "seen", day: TODAY };
    for (const bad of [{ ...ok, item: "card:1" }, { ...ok, item: "text:a b" }, { ...ok, kind: "Seen!" }, { ...ok, day: "2026-02-31" }, { ...ok, day: addDays(TODAY, 3) }, { item: A, kind: "seen" }, null])
      assert.equal((await call("POST", { add: [ok, bad] })).status, 400, JSON.stringify(bad));
    for (const body of [{}, { add: "x" }, { remove: [{ item: A, kind: "seen", day: "soon" }] }, "{", { add: Array(501).fill(ok) }]) assert.equal((await call("POST", body)).status, 400);
    assert.equal((await call("DELETE")).status, 405);
    assert.deepEqual((await call("GET")).body.events, []);
  }));

test("highlights come from every place, each with when it was made", () =>
  withDb(async (client, call) => {
    await client.executeMultiple(`
      CREATE TABLE abstract_highlights (id TEXT, paper_id TEXT, quote TEXT, comment TEXT, colour TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT, zotero_key TEXT);
      INSERT INTO abstract_highlights VALUES ('h1','p1','A passage of an abstract.','mine','green','2026-01-01','2026-01-05',NULL,'PUSHED'), ('h2','p1','Taken away again.',NULL,'green','2026-01-01','2026-01-05','2026-01-06',NULL);
      CREATE TABLE zotero_annotations (key TEXT, attachment_key TEXT, paper_id TEXT, type TEXT, text TEXT, comment TEXT, colour_class TEXT, page_index INTEGER, date_modified TEXT);
      INSERT INTO zotero_annotations VALUES ('K1','A1','p2','highlight','A passage marked in Zotero.','','yellow',3,'2026-01-03'), ('PUSHED','A1','p1','highlight','A passage of an abstract.','','green',0,'2026-01-05');
      CREATE TABLE paper_marks (id TEXT, work_id TEXT, quote TEXT, comment TEXT, color TEXT, page INTEGER, created_at TEXT, updated_at TEXT);
      INSERT INTO paper_marks VALUES ('m1','p3','A passage of a full text.','also mine','red',7,'2026-01-02','2026-01-04');`);
    const { highlights } = (await call("GET")).body;
    assert.deepEqual(highlights.map((h: any) => [h.kind, h.ref, h.comment, h.page, h.made]), [["abstract", "h1", "mine", null, "2026-01-01"], ["text", "m1", "also mine", 7, "2026-01-02"], ["zotero", "A1/K1", null, 4, "2026-01-03"]]);
  }));

test("a mark under a screening record comes under its paper, and an answer keeps to the size the host allows", () =>
  withDb(async (client, call) => {
    await client.executeMultiple(`
      CREATE TABLE paper_marks (id TEXT, work_id TEXT, quote TEXT, comment TEXT, color TEXT, page INTEGER, created_at TEXT, updated_at TEXT);
      INSERT INTO paper_marks VALUES ('m1','scr-1','A passage of a full text.','','red',7,'2026-01-02','2026-01-04'), ('m2','scr-2','Another passage of one.','','red',7,'2026-01-02','2026-01-03');
      CREATE TABLE screening_log (id TEXT, title TEXT, decision TEXT, paper_id TEXT);
      INSERT INTO screening_log VALUES ('scr-1','T','include','okafor2021');
      CREATE TABLE papers (id TEXT);
      INSERT INTO papers VALUES ('okafor2021');`);
    assert.deepEqual((await call("GET")).body.highlights.map((h: any) => h.paper_id), ["okafor2021", "scr-2"]);
    assert.deepEqual(withinSize([{ a: "xxxx" }, { a: "yyyy" }, { a: "zzzz" }], 28), [{ a: "xxxx" }, { a: "yyyy" }]);
  }));
