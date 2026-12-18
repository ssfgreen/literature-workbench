// /api/reading-list and /api/screening resolve, store, and return immutable works.work_id
// when the unified works table is present, while staying compatible with unmigrated databases.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createReadingListHandler } from "../api/_routes/reading-list.js";
import { createScreeningHandler } from "../api/_routes/screening.js";

const MIGRATIONS = join(import.meta.dirname, "../../../packages/cli/db/migrations");

function mockRes() {
  let statusCode = 200;
  let body: any;
  const headers = new Map<string, string>();
  const res = {
    setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), String(v)),
    status(code: number) {
      statusCode = code;
      return { json: (b: unknown) => ((body = b), res), end: () => res };
    },
    end: () => res,
  };
  return { res, out: () => ({ statusCode, body, headers }) };
}

async function setup(withWorks: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "work-id-routes-"));
  const client = createClient({ url: `file:${join(dir, "t.db")}` });
  const query = async (sql: string, args: unknown[] = []) =>
    (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r }));
  const writeBatch = async (statements: Array<{ sql: string; args?: unknown[] }>) => {
    await client.batch(
      statements.map((s) => ({ sql: s.sql, args: (s.args ?? []) as any })),
      "write"
    );
  };
  await client.batch(
    [
      `CREATE TABLE reading_list (item_id TEXT PRIMARY KEY, added_at TEXT NOT NULL, position REAL NOT NULL, status TEXT NOT NULL DEFAULT 'to_read', note TEXT, projects TEXT NOT NULL DEFAULT '[]', depth TEXT)`,
      `CREATE TABLE screening_decisions (id TEXT PRIMARY KEY, decision TEXT NOT NULL CHECK (decision IN ('include','exclude')), note TEXT, decided_at TEXT NOT NULL, applied_at TEXT)`,
    ],
    "write"
  );
  if (withWorks) {
    await client.executeMultiple(readFileSync(join(MIGRATIONS, "0002_unified_works.sql"), "utf8"));
    await client.executeMultiple(readFileSync(join(MIGRATIONS, "0004_works_retired_at.sql"), "utf8"));
    await client.executeMultiple(readFileSync(join(MIGRATIONS, "0006_work_id_references.sql"), "utf8"));
    await client.batch(
      [
        {
          sql: `INSERT INTO works (work_id, citekey, legacy_paper_id, lifecycle_status, title, data, created_at, updated_at)
                VALUES ('wrk_p1', 'alpha2024', 'alpha2024', 'included', 'Alpha Paper', '{}', '2026-12-18', '2026-12-18')`,
          args: [],
        },
        {
          sql: `INSERT INTO works (work_id, legacy_screening_id, lifecycle_status, title, data, created_at, updated_at)
                VALUES ('wrk_cand1', 'cand-1', 'candidate', 'Candidate One', '{}', '2026-12-18', '2026-12-18')`,
          args: [],
        },
        {
          sql: `INSERT INTO works (work_id, legacy_screening_id, lifecycle_status, title, data, created_at, updated_at, retired_at)
                VALUES ('wrk_retired', 'cand-1', 'candidate', 'Retired Dup', '{}', '2026-12-18', '2026-12-18', '2026-12-18')`,
          args: [],
        },
      ],
      "write"
    );
  }
  return {
    client,
    query,
    writeBatch,
    cleanup: () => {
      client.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("reading-list resolves work_id on add, updates by work_id, and removes by work_id", async () => {
  const db = await setup(true);
  try {
    const handler = createReadingListHandler({
      dbConfigured: () => true,
      query: db.query,
      writeBatch: db.writeBatch,
      passcodeOk: () => true,
    });

    // Add both a catalogue paper and an unscreened candidate; work_id is resolved automatically.
    const addCall = mockRes();
    await handler(
      { method: "POST", headers: {}, body: { add: [{ item_id: "alpha2024", projects: ["core"] }, "cand-1"] } },
      addCall.res
    );
    assert.equal(addCall.out().statusCode, 200, JSON.stringify(addCall.out().body));
    assert.deepEqual(
      addCall.out().body.items.map((i: any) => [i.item_id, i.work_id]),
      [
        ["alpha2024", "wrk_p1"],
        ["cand-1", "wrk_cand1"],
      ]
    );

    // Update by immutable work_id alone (without item_id).
    const updCall = mockRes();
    await handler(
      { method: "POST", headers: {}, body: { update: [{ work_id: "wrk_p1", status: "reading", note: "key paper" }] } },
      updCall.res
    );
    assert.equal(updCall.out().statusCode, 200, JSON.stringify(updCall.out().body));
    const p1 = updCall.out().body.items.find((i: any) => i.work_id === "wrk_p1");
    assert.equal(p1.status, "reading");
    assert.equal(p1.note, "key paper");

    // Remove candidate by its immutable work_id.
    const remCall = mockRes();
    await handler({ method: "POST", headers: {}, body: { remove: ["wrk_cand1"] } }, remCall.res);
    assert.equal(remCall.out().statusCode, 200, JSON.stringify(remCall.out().body));
    assert.deepEqual(
      remCall.out().body.items.map((i: any) => i.item_id),
      ["alpha2024"]
    );
  } finally {
    db.cleanup();
  }
});

test("screening resolves live work_id on save, ignores retired works, and clears cleanly", async () => {
  const db = await setup(true);
  try {
    const handler = createScreeningHandler({
      dbConfigured: () => true,
      query: db.query,
      writeBatch: db.writeBatch,
      passcodeOk: () => true,
      latestApplyRun: async () => null,
    });

    const saveCall = mockRes();
    await handler(
      {
        method: "POST",
        headers: {},
        body: { decisions: [{ id: "cand-1", decision: "include", note: "strong fit" }] },
      },
      saveCall.res
    );
    assert.equal(saveCall.out().statusCode, 200, JSON.stringify(saveCall.out().body));
    assert.equal(saveCall.out().body.decisions["cand-1"].decision, "include");
    assert.equal(saveCall.out().body.decisions["cand-1"].work_id, "wrk_cand1");

    const getCall = mockRes();
    await handler({ method: "GET", headers: {} }, getCall.res);
    assert.equal(getCall.out().statusCode, 200);
    assert.equal(getCall.out().body.decisions["cand-1"].work_id, "wrk_cand1");

    const clearCall = mockRes();
    await handler(
      { method: "POST", headers: {}, body: { decisions: [{ id: "cand-1", decision: "clear" }] } },
      clearCall.res
    );
    assert.equal(clearCall.out().statusCode, 200);
    assert.deepEqual(clearCall.out().body.decisions, {});
  } finally {
    db.cleanup();
  }
});

test("reading-list and screening still work on unmigrated databases without a works table", async () => {
  const db = await setup(false);
  try {
    const rl = createReadingListHandler({
      dbConfigured: () => true,
      query: db.query,
      writeBatch: db.writeBatch,
      passcodeOk: () => true,
    });
    const rlRes = mockRes();
    await rl({ method: "POST", headers: {}, body: { add: ["legacy2020"] } }, rlRes.res);
    assert.equal(rlRes.out().statusCode, 200, JSON.stringify(rlRes.out().body));
    assert.equal(rlRes.out().body.items[0].item_id, "legacy2020");
    assert.equal(rlRes.out().body.items[0].work_id, undefined);

    const sc = createScreeningHandler({
      dbConfigured: () => true,
      query: db.query,
      writeBatch: db.writeBatch,
      passcodeOk: () => true,
      latestApplyRun: async () => null,
    });
    const scRes = mockRes();
    await sc({ method: "POST", headers: {}, body: { decisions: [{ id: "old-cand", decision: "exclude" }] } }, scRes.res);
    assert.equal(scRes.out().statusCode, 200, JSON.stringify(scRes.out().body));
    assert.equal(scRes.out().body.decisions["old-cand"].decision, "exclude");
    assert.equal(scRes.out().body.decisions["old-cand"].work_id, undefined);
  } finally {
    db.cleanup();
  }
});

function readingListHandler(db: Awaited<ReturnType<typeof setup>>) {
  return createReadingListHandler({ dbConfigured: () => true, query: db.query, writeBatch: db.writeBatch, passcodeOk: () => true });
}

async function post(handler: any, body: unknown) {
  const call = mockRes();
  await handler({ method: "POST", headers: {}, body }, call.res);
  return call.out();
}

test("reading-list ignores a client work_id that names no live work", async () => {
  const db = await setup(true);
  try {
    await db.client.execute("PRAGMA foreign_keys = ON");
    const rl = readingListHandler(db);
    const added = await post(rl, { add: [{ item_id: "alpha2024", work_id: "wrk_typo" }, { item_id: "cand-1", work_id: "wrk_retired" }] });
    assert.equal(added.statusCode, 200, JSON.stringify(added.body));
    assert.deepEqual(added.body.items.map((i: any) => [i.item_id, i.work_id]), [["alpha2024", "wrk_p1"], ["cand-1", "wrk_cand1"]]);
    const updated = await post(rl, { update: [{ item_id: "alpha2024", work_id: "wrk_typo", status: "done" }] });
    assert.equal(updated.statusCode, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.items[0].work_id, "wrk_p1");
  } finally {
    db.cleanup();
  }
});

test("reading-list adds a work already listed under another id to that row", async () => {
  const db = await setup(true);
  try {
    const rl = readingListHandler(db);
    await post(rl, { add: [{ item_id: "alpha2024", projects: ["core"] }] });
    const again = await post(rl, { add: [{ item_id: "wrk_p1", projects: ["extra"] }] });
    assert.equal(again.statusCode, 200, JSON.stringify(again.body));
    assert.deepEqual(again.body.items.map((i: any) => [i.item_id, i.work_id, i.projects]), [["alpha2024", "wrk_p1", ["core", "extra"]]]);
  } finally {
    db.cleanup();
  }
});

test("reading-list remove by work_id then re-add starts from fresh projects", async () => {
  const db = await setup(true);
  try {
    const rl = readingListHandler(db);
    await post(rl, { add: [{ item_id: "alpha2024", projects: ["core"] }] });
    const out = await post(rl, { remove: ["wrk_p1"], add: [{ item_id: "alpha2024", projects: ["new"] }] });
    assert.equal(out.statusCode, 200, JSON.stringify(out.body));
    assert.deepEqual(out.body.items.map((i: any) => [i.item_id, i.projects]), [["alpha2024", ["new"]]]);
  } finally {
    db.cleanup();
  }
});

test("reading-list update and remove by work_id reach rows not linked yet", async () => {
  const db = await setup(true);
  try {
    await db.client.execute(
      "INSERT INTO reading_list (item_id, work_id, added_at, position, status, projects) VALUES ('alpha2024', NULL, 't', 1, 'to_read', '[]'), ('cand-1', NULL, 't', 2, 'to_read', '[]')"
    );
    const rl = readingListHandler(db);
    const upd = await post(rl, { update: [{ work_id: "wrk_p1", status: "done" }] });
    assert.equal(upd.statusCode, 200, JSON.stringify(upd.body));
    const alpha = upd.body.items.find((i: any) => i.item_id === "alpha2024");
    assert.equal(alpha.status, "done");
    assert.equal(alpha.work_id, "wrk_p1");
    const rem = await post(rl, { remove: ["wrk_cand1"] });
    assert.deepEqual(rem.body.items.map((i: any) => i.item_id), ["alpha2024"]);
  } finally {
    db.cleanup();
  }
});

test("screening clear by a legacy id leaves the work's other decisions alone", async () => {
  const db = await setup(true);
  try {
    await db.client.execute(
      "INSERT INTO screening_decisions (id, work_id, decision, decided_at, applied_at) VALUES ('alpha2024', 'wrk_cand1', 'include', 't', 't2'), ('other', 'wrk_cand1', 'include', 't', NULL)"
    );
    const sc = createScreeningHandler({
      dbConfigured: () => true,
      query: db.query,
      writeBatch: db.writeBatch,
      passcodeOk: () => true,
      latestApplyRun: async () => null,
    });
    await post(sc, { decisions: [{ id: "cand-1", decision: "include", work_id: "wrk_typo" }] });
    const saved = await db.query("SELECT work_id FROM screening_decisions WHERE id = 'cand-1'");
    assert.equal(saved[0].work_id, "wrk_cand1", "an unknown client work_id is dropped");
    await post(sc, { decisions: [{ id: "cand-1", decision: "clear" }] });
    const left = await db.query("SELECT id FROM screening_decisions ORDER BY id");
    assert.deepEqual(left.map((r: any) => r.id), ["alpha2024", "other"]);
    // Clearing by the work's own id removes its open decisions, never an applied one.
    await post(sc, { decisions: [{ id: "wrk_cand1", decision: "clear" }] });
    const after = await db.query("SELECT id FROM screening_decisions ORDER BY id");
    assert.deepEqual(after.map((r: any) => r.id), ["alpha2024"]);
  } finally {
    db.cleanup();
  }
});
