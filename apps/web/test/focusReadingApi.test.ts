// /api/focus-reading against a local libSQL file. Invented text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { cleanItems, createFocusReadingHandler } from "../api/_routes/focus-reading.js";

const MIGRATION = readFileSync(new URL("../../../packages/cli/db/migrations/0005_focus_reading.sql", import.meta.url), "utf8");
const BODY = "<!-- page 1 -->\n\n# Invented Title\n\nWe define a gadget as a small device. The main result is that gadgets help.\n";

type Answer = { status: number; body: Record<string, any> | undefined; headers: Map<string, string> };

function makeCall(handler: (req: any, res: any) => Promise<unknown>) {
  return (method: string, query: Record<string, string> = {}, headers: Record<string, string> = {}): Promise<Answer> =>
    new Promise((resolve) => {
      const h = new Map<string, string>();
      const res = {
        setHeader: (k: string, v: string) => h.set(k.toLowerCase(), v),
        status: (status: number) => ({
          json: (b: Record<string, any> | undefined) => resolve({ status, body: b, headers: h }),
          end: () => resolve({ status, body: undefined, headers: h }),
        }),
      };
      void handler({ method, query, headers }, res);
    });
}

async function withDb(fn: (client: ReturnType<typeof createClient>, call: ReturnType<typeof makeCall>) => Promise<void>, migrate = true) {
  const dir = mkdtempSync(join(tmpdir(), "focus-reading-"));
  const client = createClient({ url: `file:${join(dir, "state.db")}` });
  if (migrate) await client.executeMultiple(MIGRATION);
  const handler = createFocusReadingHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
  });
  try {
    await fn(client, makeCall(handler));
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seed(client: ReturnType<typeof createClient>, opts: { setSha?: string } = {}) {
  await client.execute({
    sql: "INSERT INTO paper_fulltext VALUES ('p1', 1, 'sha-1', 'src-1', ?, 1, ?, 't')",
    args: [BODY.length, BODY],
  });
  await client.execute("INSERT INTO paper_fulltext VALUES ('p2', 1, 'sha-2', 'src-2', 10, NULL, 'plain text', 't')");
  await client.execute({
    sql: "INSERT INTO agent_highlight_sets VALUES ('p1', 'agent_draft', 1, 1, 'test-model', ?, 3, 2, 0.4, '2027-01-01T00:00:00.000Z', 't')",
    args: [opts.setSha ?? "sha-1"],
  });
  const def = BODY.indexOf("We define");
  const res = BODY.indexOf("The main result");
  await client.execute({ sql: "INSERT INTO agent_highlights VALUES ('p1', 0, ?, ?, 'orange', 'We define a gadget as a small device.', 'Defines the term.', 1)", args: [def, def + 37] });
  await client.execute({ sql: "INSERT INTO agent_highlights VALUES ('p1', 1, ?, ?, 'yellow', 'x', NULL, 1)", args: [res, BODY.length + 50] });
}

test("the index lists every paper with text, with its set when there is one, and answers 304 to its ETag", async () => {
  await withDb(async (client, call) => {
    await seed(client);
    const a = await call("GET");
    assert.equal(a.status, 200);
    assert.equal(a.headers.get("cache-control"), "private, no-cache");
    assert.deepEqual(a.body, {
      ok: true,
      configured: true,
      migrated: true,
      papers: [
        { paper_id: "p1", chars: BODY.length, pages: 1, kept: 2, coverage: 0.4, model: "test-model", created_at: "2027-01-01T00:00:00.000Z" },
        { paper_id: "p2", chars: 10, pages: null, kept: null, coverage: null, model: null, created_at: null },
      ],
    });
    const etag = a.headers.get("etag")!;
    assert.ok(etag);
    assert.equal((await call("GET", {}, { "if-none-match": etag })).status, 304);
  });
});

test("one paper: text and highlights, bad rows left out, 404 without text, 304 on a matching ETag", async () => {
  await withDb(async (client, call) => {
    await seed(client);
    await client.execute("INSERT INTO agent_highlights VALUES ('p1', 2, 0, 4, 'yellow', 'x', NULL, 1)");
    const a = await call("GET", { paper_id: "p1" });
    assert.equal(a.status, 200);
    assert.equal(a.body?.text.body, BODY);
    assert.equal(a.body?.text.sha256, "sha-1");
    assert.equal(a.body?.highlights.provenance, "agent_draft");
    assert.equal(a.body?.highlights.model, "test-model");
    assert.equal(a.body?.highlights.stale, false);
    // The out of range row (seq 1) is left out.
    assert.deepEqual(a.body?.highlights.items.map((i: any) => i.seq), [2, 0]);
    assert.equal(a.body?.highlights.items[1].why, "Defines the term.");
    assert.equal((await call("GET", { paper_id: "p1" }, { "if-none-match": a.headers.get("etag")! })).status, 304);

    const plain = await call("GET", { paper_id: "p2" });
    assert.equal(plain.body?.highlights, null);
    assert.equal((await call("GET", { paper_id: "nope" })).status, 404);
    assert.equal((await call("GET", { paper_id: "bad id!" })).status, 400);
  });
});

test("a stale set gives no items, and the index lists no set for it", async () => {
  await withDb(async (client, call) => {
    await seed(client, { setSha: "older-text" });
    const a = await call("GET", { paper_id: "p1" });
    assert.equal(a.body?.highlights.stale, true);
    assert.deepEqual(a.body?.highlights.items, []);
    // The index does not offer it as a paper with highlights either.
    const index = await call("GET");
    assert.equal(index.body?.papers.find((p: any) => p.paper_id === "p1").kept, null);
  });
});

test("a row with a colour outside the four is left out", () => {
  const rows = [
    { seq: 0, start: 0, end: 4, colour: "green", quote: "abcd", why: null, page: 1 },
    { seq: 1, start: 0, end: 4, colour: "blue", quote: "abcd", why: null, page: null },
  ];
  assert.deepEqual(cleanItems(rows, 10).map((i) => i.seq), [1]);
});

test("missing tables answer an empty, unmigrated result; non-GET is 405; no database is configured: false", async () => {
  await withDb(async (_client, call) => {
    const a = await call("GET");
    assert.deepEqual(a.body, { ok: true, configured: true, migrated: false, papers: [] });
    assert.equal((await call("GET", { paper_id: "p1" })).status, 404);
    assert.equal((await call("POST")).status, 405);
  }, false);
  const off = makeCall(createFocusReadingHandler({ dbConfigured: () => false, query: async () => [] }));
  assert.deepEqual((await off("GET")).body, { ok: true, configured: false, migrated: false, papers: [] });
});
