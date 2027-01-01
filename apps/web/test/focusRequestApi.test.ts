// /api/focus-request ("Request AI highlights") against a local libSQL file, with the worker faked, and
// what the paper page says for each state of a request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { MAX_ACTIVE, createFocusRequestHandler } from "../api/_routes/focus-request.js";
import { focusRequestView, type FocusRequestStatus } from "../src/utils/focusRequestView.ts";

type Answer = { status: number; body: any };
type Ctx = {
  client: ReturnType<typeof createClient>;
  call: (method: string, paperId?: unknown, headers?: Record<string, string>) => Promise<Answer>;
  started: Array<{ job_id: string; paper_id: string }>;
  worker: { error: string | null; can: boolean };
};

async function withApi(fn: (c: Ctx) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "focus-request-"));
  const client = createClient({ url: `file:${join(dir, "t.db")}` });
  await client.executeMultiple(`
    CREATE TABLE papers (id TEXT PRIMARY KEY, markdown_path TEXT);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL, payload TEXT, result TEXT, error TEXT, run_url TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
    CREATE TABLE paper_fulltext (paper_id TEXT PRIMARY KEY, sha256 TEXT);
    CREATE TABLE agent_highlight_sets (paper_id TEXT PRIMARY KEY, text_sha256 TEXT, kept INTEGER);
    INSERT INTO papers VALUES ('p1', '_markdown/p1.md'), ('notext', NULL), ('done', '_markdown/done.md'), ('moved', '_markdown/moved.md');
    INSERT INTO paper_fulltext VALUES ('done', 'a'), ('moved', 'new');
    INSERT INTO agent_highlight_sets VALUES ('done', 'a', 12), ('moved', 'old', 12);`);
  const started: Ctx["started"] = [];
  const worker = { error: null as string | null, can: true };
  const handler = createFocusRequestHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
    writeBatch: (s: any) => client.batch(s, "write"),
    canStart: () => worker.can,
    startWorker: async (inputs: any) => (started.push(inputs), worker.error),
  } as any);
  const call: Ctx["call"] = (method, paperId, headers = {}) =>
    new Promise((resolve) => {
      const res = { setHeader() {}, status: (status: number) => ({ json: (body: any) => resolve({ status, body }) }) };
      void handler({ method, headers, query: method === "GET" ? { paper_id: paperId } : {}, body: method === "POST" ? { paper_id: paperId } : undefined }, res);
    });
  const passcode = process.env.SYNC_PASSCODE;
  delete process.env.SYNC_PASSCODE;
  try {
    await fn({ client, call, started, worker });
  } finally {
    if (passcode !== undefined) process.env.SYNC_PASSCODE = passcode;
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a request queues one job and starts the worker for that paper; asking again joins it", async () => {
  await withApi(async ({ call, started }) => {
    assert.deepEqual((await call("GET", "p1")).body, { ok: true, configured: true, can_start: true, has_text: true, job: null });
    // Two taps at once.
    const both = await Promise.all([call("POST", "p1"), call("POST", "p1")]);
    assert.deepEqual(both.map((a) => a.status).sort(), [200, 202]);
    assert.equal(both[0].body.job.id, both[1].body.job.id);
    assert.deepEqual(started, [{ job_id: both[0].body.job.id, paper_id: "p1" }]);
    const now = await call("GET", "p1");
    assert.equal(now.body.job.status, "queued");
    assert.deepEqual(now.body.job.payload, { paper_id: "p1" });
  });
});

test("nothing is queued without text, with highlights already, for an unknown paper or without the passcode", async () => {
  await withApi(async ({ client, call, started }) => {
    assert.equal((await call("GET", "notext")).body.has_text, false);
    assert.equal((await call("POST", "notext")).status, 409);
    assert.equal((await call("POST", "done")).status, 409);
    assert.equal((await call("POST", "nobody")).status, 404);
    assert.equal((await call("POST", "bad id!")).status, 400);
    assert.equal((await call("POST")).status, 400);
    assert.equal((await call("DELETE", "p1")).status, 405);
    process.env.SYNC_PASSCODE = "secret";
    const locked = await call("POST", "p1");
    assert.equal(locked.status, 401);
    assert.equal(locked.body.passcodeRequired, true);
    assert.equal(Number((await client.execute("SELECT COUNT(*) AS n FROM jobs")).rows[0].n), 0);
    assert.equal(started.length, 0);
    assert.equal((await call("POST", "p1", { "x-sync-passcode": "secret" })).status, 202);
    // Highlights made for an older version of the text do not count: they are not shown.
    assert.equal((await call("POST", "moved", { "x-sync-passcode": "secret" })).status, 202);
  });
});

test("a worker that cannot start leaves a failed job, so the paper can be requested again", async () => {
  await withApi(async ({ call, worker }) => {
    worker.error = "The reading could not be started (GitHub answered HTTP 404).";
    const a = await call("POST", "p1");
    assert.equal(a.status, 502);
    assert.equal(a.body.job.status, "failed");
    assert.equal(a.body.job.error, worker.error);
    worker.error = null;
    assert.equal((await call("POST", "p1")).status, 202);
    worker.can = false;
    assert.equal((await call("POST", "moved")).status, 503);
  });
});

test("only so many readings at once, and abandoned ones do not count", async () => {
  await withApi(async ({ client, call }) => {
    const add = (id: string, paper: string, status: string, at: number) =>
      client.execute({
        sql: "INSERT INTO jobs (id, type, status, payload, created_at, started_at) VALUES (?, 'focus_reading', ?, ?, ?, ?)",
        args: [id, status, JSON.stringify({ paper_id: paper }), new Date(at).toISOString(), status === "running" ? new Date(at).toISOString() : null],
      });
    for (let i = 0; i < MAX_ACTIVE; i++) await add(`j${i}`, `other${i}`, "running", Date.now());
    assert.equal((await call("POST", "p1")).status, 429);
    await client.execute("DELETE FROM jobs");
    // Running for over an hour: past the workflow's own limit, so it is dead.
    await add("old", "p1", "running", Date.now() - 61 * 60 * 1000);
    assert.equal((await call("GET", "p1")).body.job.stale, true);
    const again = await call("POST", "p1");
    assert.equal(again.status, 202);
    assert.notEqual(again.body.job.id, "old");
    assert.equal((await client.execute("SELECT status FROM jobs WHERE id = 'old'")).rows[0].status, "failed");
  });
});

test("the paper page's words for each state", () => {
  const base: FocusRequestStatus = { configured: true, can_start: true, has_text: true, job: null };
  const job = (status: string, extra = {}) => ({ id: "j", status, result: null, error: null, run_url: null, created_at: "2027-01-01T00:00:00Z", ...extra }) as FocusRequestStatus["job"];
  assert.deepEqual(focusRequestView(null, base, true), { kind: "ask", label: "Request AI highlights" });
  assert.deepEqual(focusRequestView(30, null, true), { kind: "ready", kept: 30 });
  assert.equal(focusRequestView(null, null, true).kind, "hidden");
  assert.equal(focusRequestView(null, { ...base, configured: false }, true).kind, "hidden");
  assert.equal(focusRequestView(null, { ...base, can_start: false }, true).kind, "hidden");
  assert.match((focusRequestView(null, { ...base, has_text: false }, true) as any).text, /has not been converted yet/);
  assert.match((focusRequestView(null, { ...base, has_text: false }, false) as any).text, /Add its PDF in Zotero/);
  assert.match((focusRequestView(null, { ...base, job: job("queued") }, true) as any).text, /Waiting to start/);
  assert.equal((focusRequestView(null, { ...base, job: job("running", { result: { progress: { text: "Reading the paper" } } }) }, true) as any).text, "Reading the paper…");
  assert.deepEqual(focusRequestView(null, { ...base, job: job("failed", { error: "Why." }) }, true), { kind: "ask", label: "Request again", problem: "Why." });
  assert.equal(focusRequestView(null, { ...base, job: job("running", { stale: true }) }, true).kind, "ask");
});
