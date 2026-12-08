// /api/projects: validation, the statements, and the handler run against a local libSQL file, so the
// notes_rev guard is checked on a real SQLite engine. The client's applyRequest must agree with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { MAX_NOTES, MAX_ROWS, MAX_UPDATES, cleanUpdates, createProjectsHandler, statementsFor } from "../api/_routes/projects.js";
import { applyRequest, type ProjectEntryState, type ProjectRequest } from "../src/utils/projectStore.ts";

type Answer = { status: number; body: Record<string, any> };

function localHandler(configured = true) {
  const dir = mkdtempSync(join(tmpdir(), "projects-api-"));
  const client = createClient({ url: `file:${join(dir, "state.db")}` });
  const handler = createProjectsHandler({
    dbConfigured: () => configured,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
    writeBatch: (statements: any[]) => client.batch(statements, "write"),
  });
  const call = (method: string, body?: unknown, query?: Record<string, string>, headers: Record<string, string> = {}): Promise<Answer> =>
    new Promise((resolve) => {
      const res = {
        setHeader() {},
        status(status: number) {
          return { json: (b: Record<string, any>) => resolve({ status, body: b }) };
        },
      };
      void handler({ method, body, query, headers }, res);
    });
  const cleanup = () => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { call, post: (update: unknown[]) => call("POST", { project: "example-project", update }), cleanup };
}

const withoutTime = (rows: ProjectEntryState[]) => rows.map(({ updated_at: _t, ...rest }) => rest);

test("cleanUpdates refuses bad ids, statuses, priorities, over long notes and a missing base_rev", () => {
  assert.deepEqual(cleanUpdates([{ entry_id: "biesta2015what", status: "done" }]), [{ entry_id: "biesta2015what", status: "done" }]);
  assert.deepEqual(cleanUpdates([{ entry_id: "a", status: null, priority: null }]), [{ entry_id: "a", status: null, priority: null }]);
  assert.deepEqual(cleanUpdates([{ entry_id: "a", notes: "", base_rev: 2 }]), [{ entry_id: "a", notes: null, base_rev: 2 }]);
  assert.equal(cleanUpdates([{ entry_id: "bad id with spaces", status: "done" }]), null);
  assert.equal(cleanUpdates([{ entry_id: "a", status: "finished" }]), null);
  assert.equal(cleanUpdates([{ entry_id: "a", priority: "must" }]), null);
  assert.equal(cleanUpdates([{ entry_id: "a", notes: "x".repeat(MAX_NOTES + 1), base_rev: 0 }]), null);
  assert.ok(cleanUpdates([{ entry_id: "a", notes: "x".repeat(MAX_NOTES), base_rev: 0 }]));
  assert.equal(cleanUpdates([{ entry_id: "a", notes: "x" }]), null, "notes need base_rev");
  assert.equal(cleanUpdates([{ entry_id: "a", notes: "x", base_rev: -1 }]), null);
  assert.equal(cleanUpdates([{ entry_id: "a", base_rev: 1 }]), null);
  assert.equal(cleanUpdates([{ entry_id: "a" }]), null, "an update must change something");
  assert.equal(cleanUpdates([]), null);
  assert.equal(cleanUpdates(Array.from({ length: MAX_UPDATES + 1 }, (_, i) => ({ entry_id: `e${i}`, status: "done" }))), null);
  // Two updates for one entry are merged, later fields winning.
  assert.deepEqual(cleanUpdates([{ entry_id: "a", status: "done" }, { entry_id: "a", status: "reading", priority: "skim" }]), [
    { entry_id: "a", status: "reading", priority: "skim" },
  ]);
});

test("the notes statement carries the notes_rev guard; status and priority do not", () => {
  const s = statementsFor("example-project", [
    { entry_id: "a", status: "done", notes: "n", base_rev: 3 },
    { entry_id: "b", notes: "first", base_rev: 0 },
  ], "now");
  assert.equal(s.length, 3);
  assert.doesNotMatch(s[0].sql, /notes_rev/);
  assert.match(s[1].sql, /^UPDATE project_entry_state SET notes = \?, notes_rev = notes_rev \+ 1/);
  assert.match(s[1].sql, /AND notes_rev = \?/);
  assert.deepEqual(s[1].args, ["n", "now", "example-project", "a", 3]);
  assert.equal(s[1].notes, true);
  assert.match(s[2].sql, /WHERE project_entry_state\.notes_rev = 0/);
  for (const st of s) assert.ok(!st.sql.includes("'"), "values go through args");
});

test("the guard on a real database: a stale write is refused and the newer text survives", async () => {
  const { post, call, cleanup } = localHandler();
  try {
    let a = await post([{ entry_id: "grant2025making", notes: "device A", base_rev: 0 }]);
    assert.equal(a.status, 200);
    assert.deepEqual(a.body.conflicts, []);
    assert.equal(a.body.rows[0].notes_rev, 1);

    // Device B typed against revision 0 as well: refused, but its status still applies.
    const b = await post([{ entry_id: "grant2025making", notes: "device B", base_rev: 0, status: "reading" }]);
    assert.equal(b.status, 200);
    assert.deepEqual(b.body.conflicts, ["grant2025making"]);
    assert.equal(b.body.rows[0].notes, "device A");
    assert.equal(b.body.rows[0].status, "reading");

    a = await post([{ entry_id: "grant2025making", notes: "device A, later", base_rev: 1 }]);
    assert.deepEqual(a.body.conflicts, []);
    const stale = await post([{ entry_id: "grant2025making", notes: "device B again", base_rev: 1 }]);
    assert.deepEqual(stale.body.conflicts, ["grant2025making"]);

    const got = await call("GET", undefined, { project: "example-project" });
    assert.equal(got.body.configured, true);
    assert.equal(got.body.rows[0].notes, "device A, later");
    assert.equal(got.body.rows[0].notes_rev, 2);

    // Another project's rows are its own.
    const other = await call("GET", undefined, { project: "other" });
    assert.deepEqual(other.body.rows, []);
  } finally {
    cleanup();
  }
});

test("applyRequest agrees with the server, step by step", async () => {
  const { post, cleanup } = localHandler();
  const steps: ProjectRequest[] = [
    { update: [{ entry_id: "a", status: "reading" }] },
    { update: [{ entry_id: "a", notes: "first", base_rev: 0 }, { entry_id: "b", priority: "skim" }] },
    { update: [{ entry_id: "a", notes: "stale", base_rev: 0 }] },
    { update: [{ entry_id: "b", notes: "on a priority row", base_rev: 0, status: "done" }] },
    { update: [{ entry_id: "a", notes: "", base_rev: 1 }, { entry_id: "b", priority: null }] },
    { update: [{ entry_id: "c", notes: "no such row", base_rev: 2 }] },
    { update: [{ entry_id: "a", notes: "after clearing", base_rev: 2, status: null }] },
  ];
  try {
    let local: ProjectEntryState[] = [];
    for (const body of steps) {
      const server = await post(body.update);
      assert.equal(server.status, 200, JSON.stringify(server.body));
      const mine = applyRequest(local, body, "t");
      assert.deepEqual(mine.conflicts, server.body.conflicts, JSON.stringify(body));
      assert.deepEqual(withoutTime(mine.rows), withoutTime(server.body.rows), JSON.stringify(body));
      local = mine.rows;
    }
  } finally {
    cleanup();
  }
});

test("passcode, configuration and input checks", async () => {
  const saved = process.env.SYNC_PASSCODE;
  process.env.SYNC_PASSCODE = "secret";
  const { call, cleanup } = localHandler();
  const off = localHandler(false);
  try {
    const refused = await call("POST", { project: "example-project", update: [{ entry_id: "a", status: "done" }] });
    assert.equal(refused.status, 401);
    assert.equal(refused.body.passcodeRequired, true);
    const ok = await call("POST", { project: "example-project", update: [{ entry_id: "a", status: "done" }] }, undefined, { "x-sync-passcode": "secret" });
    assert.equal(ok.status, 200);
    const read = await call("GET", undefined, { project: "example-project" });
    assert.equal(read.status, 200, "reads are open");
    assert.equal(read.body.passcodeRequired, true);

    const badProject = await call("POST", { project: "Invalid Project Name", update: [{ entry_id: "a", status: "done" }] }, undefined, { "x-sync-passcode": "secret" });
    assert.equal(badProject.status, 400);
    const badGet = await call("GET", undefined, {});
    assert.equal(badGet.status, 400);
    assert.equal((await call("DELETE")).status, 405);

    const unconfigured = await off.call("GET", undefined, { project: "example-project" });
    assert.deepEqual(unconfigured.body, { ok: true, configured: false, passcodeRequired: true, rows: [] });
    const noDb = await off.call("POST", { project: "example-project", update: [{ entry_id: "a", status: "done" }] }, undefined, { "x-sync-passcode": "secret" });
    assert.equal(noDb.status, 503);
  } finally {
    if (saved === undefined) delete process.env.SYNC_PASSCODE;
    else process.env.SYNC_PASSCODE = saved;
    cleanup();
    off.cleanup();
  }
});

test(`a project holds at most ${MAX_ROWS} rows`, async () => {
  const { post, cleanup } = localHandler();
  try {
    for (let i = 0; i < MAX_ROWS; i += MAX_UPDATES) {
      const r = await post(Array.from({ length: MAX_UPDATES }, (_, j) => ({ entry_id: `e${i + j}`, status: "to_read" })));
      assert.equal(r.status, 200);
    }
    const over = await post([{ entry_id: "one-more", status: "done" }]);
    assert.equal(over.status, 400);
    const existing = await post([{ entry_id: "e0", status: "done" }]);
    assert.equal(existing.status, 200, "changing an existing row is still allowed");
  } finally {
    cleanup();
  }
});
