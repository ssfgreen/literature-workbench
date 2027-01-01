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

/** Without the clock: that a note has its own time still counts. */
const withoutTime = (rows: ProjectEntryState[]) => rows.map(({ updated_at: _t, notes_updated_at, ...rest }) => ({ ...rest, dated: notes_updated_at !== undefined }));

test("cleanUpdates takes the key priority on a list's own row", () => {
  const own = [{ entry_id: "list:dis2027-p1:a", priority: "key" }];
  assert.deepEqual(cleanUpdates(own), own);
});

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
  assert.deepEqual(s[1].args, ["n", "now", "now", "example-project", "a", 3]);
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

test("a change of status leaves the time of the note as it was", async () => {
  const { post, cleanup } = localHandler();
  try {
    const noted = (await post([{ entry_id: "a", notes: "first", base_rev: 0 }])).body.rows[0];
    await new Promise((r) => setTimeout(r, 5));
    const done = (await post([{ entry_id: "a", status: "done" }])).body.rows[0];
    assert.equal(done.notes_updated_at, noted.notes_updated_at);
    assert.notEqual(done.updated_at, noted.updated_at);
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

test("GET /api/projects?index=1 and ?seed=<id> serve synced project seeds from Turso documents", async () => {
  const { call, cleanup } = localHandler();
  const off = localHandler(false);
  try {
    // Unconfigured DB: ?index=1 returns empty list gracefully; ?seed=<id> returns 503.
    const unconfIdx = await off.call("GET", undefined, { index: "1" });
    assert.equal(unconfIdx.status, 200);
    assert.deepEqual(unconfIdx.body, { ok: true, configured: false, projects: [] });

    const unconfSeed = await off.call("GET", undefined, { seed: "example-project" });
    assert.equal(unconfSeed.status, 503);
    assert.equal(unconfSeed.body.configured, false);

    // Configured DB without `documents` table yet: ?index=1 returns [], ?seed=<id> returns 404.
    const noTableIdx = await call("GET", undefined, { index: "true" });
    assert.equal(noTableIdx.status, 200);
    assert.deepEqual(noTableIdx.body, { ok: true, configured: true, projects: [] });

    const noTableSeed = await call("GET", undefined, { seed: "example-project" });
    assert.equal(noTableSeed.status, 404);
    assert.deepEqual(noTableSeed.body, { ok: false, error: "Project seed not found" });
  } finally {
    cleanup();
    off.cleanup();
  }

  // With `documents` table populated.
  const dir = mkdtempSync(join(tmpdir(), "projects-seed-api-"));
  const client = createClient({ url: `file:${join(dir, "state.db")}` });
  const handler = createProjectsHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
    writeBatch: (statements: any[]) => client.batch(statements, "write"),
  });
  const callSeed = (query?: Record<string, string>): Promise<Answer> =>
    new Promise((resolve) => {
      const res = {
        setHeader() {},
        status(status: number) {
          return { json: (b: Record<string, any>) => resolve({ status, body: b }) };
        },
      };
      void handler({ method: "GET", query, headers: {} }, res);
    });

  try {
    await client.execute("CREATE TABLE documents (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)");
    await client.execute({
      sql: "INSERT INTO documents (key, data, updated_at) VALUES (?, ?, ?)",
      args: ["lit_config", JSON.stringify({ projectName: "Ignored" }), "2026-12-01T00:00:00Z"],
    });
    const seedA = {
      schema: 1,
      id: "alpha-proj",
      title: "Alpha Project",
      reading_list_tag: "alpha",
      archived: true,
      entries: [{ id: "w1" }, { id: "w2" }],
    };
    const seedB = {
      schema: 1,
      id: "beta-proj",
      title: "Beta Project",
      reading_list_tag: "beta",
      notes_from: "alpha-proj",
      entries: [{ id: "w3" }],
    };
    await client.execute({
      sql: "INSERT INTO documents (key, data, updated_at) VALUES (?, ?, ?)",
      args: ["project_seed:alpha-proj", JSON.stringify(seedA), "2026-12-01T00:00:00Z"],
    });
    await client.execute({
      sql: "INSERT INTO documents (key, data, updated_at) VALUES (?, ?, ?)",
      args: ["project_seed:beta-proj", JSON.stringify(seedB), "2026-12-01T00:00:00Z"],
    });

    const idxRes = await callSeed({ index: "1" });
    assert.equal(idxRes.status, 200);
    assert.deepEqual(idxRes.body, {
      ok: true,
      configured: true,
      projects: [
        { id: "beta-proj", title: "Beta Project", file: "beta-proj.json", reading_list_tag: "beta", works: 1, notes_from: "alpha-proj" },
        { id: "alpha-proj", title: "Alpha Project", file: "alpha-proj.json", reading_list_tag: "alpha", works: 2, archived: true },
      ],
    });

    const foundSeed = await callSeed({ seed: "alpha-proj" });
    assert.equal(foundSeed.status, 200);
    assert.deepEqual(foundSeed.body, seedA);

    const missingSeed = await callSeed({ seed: "nonexistent" });
    assert.equal(missingSeed.status, 404);
    assert.deepEqual(missingSeed.body, { ok: false, error: "Project seed not found" });

    const invalidSeed = await callSeed({ seed: "Bad Seed!" });
    assert.equal(invalidSeed.status, 400);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("projectLoad tries /api/projects?index=1 and ?seed=<id> first, falling back cleanly to /projects/", async () => {
  const { loadProjectIndex, loadProjectSeed, resetProjectLoadCache } = await import("../src/utils/projectLoad.ts");
  const origFetch = globalThis.fetch;

  try {
    // 1) API returns non-empty projects list and seed.
    resetProjectLoadCache();
    const apiItem = { id: "api-proj", title: "API Project", file: "api-proj.json", reading_list_tag: "api", works: 1 };
    const apiSeed = { schema: 1, id: "api-proj", title: "API Project", reading_list_tag: "api", entries: [] };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "/api/projects?index=1") {
        return new Response(JSON.stringify({ ok: true, projects: [apiItem] }), { status: 200 });
      }
      if (url === "/api/projects?seed=api-proj") {
        return new Response(JSON.stringify(apiSeed), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const idx1 = await loadProjectIndex();
    assert.deepEqual(idx1, [apiItem]);
    const seed1 = await loadProjectSeed(apiItem);
    assert.equal(seed1.id, "api-proj");

    // 2) API returns empty projects list -> falls back to /projects/index.json; seed returns 404 -> falls back to /projects/<file>.
    resetProjectLoadCache();
    const staticItem = { id: "static-proj", title: "Static Project", file: "static-proj.json", reading_list_tag: "static", works: 2 };
    const staticSeed = { schema: 1, id: "static-proj", title: "Static Project", reading_list_tag: "static", entries: [] };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "/api/projects?index=1") {
        return new Response(JSON.stringify({ ok: true, projects: [] }), { status: 200 });
      }
      if (url === "/projects/index.json") {
        return new Response(JSON.stringify({ projects: [staticItem] }), { status: 200 });
      }
      if (url === "/api/projects?seed=static-proj") {
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }
      if (url === "/projects/static-proj.json") {
        return new Response(JSON.stringify(staticSeed), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const idx2 = await loadProjectIndex();
    assert.deepEqual(idx2, [staticItem]);
    const seed2 = await loadProjectSeed(staticItem);
    assert.equal(seed2.id, "static-proj");
  } finally {
    resetProjectLoadCache();
    globalThis.fetch = origFetch;
  }
});
