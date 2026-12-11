// The site reads catalogue papers from the unified works table once the database is migrated and the
// live paper works match `papers`; the Zotero resync writes the same JSON to both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createGraphHandler } from "../api/_routes/graph.js";
import { workFromPaper, worksReadable, worksWritable } from "../api/_works.js";

const MIGRATIONS = join(import.meta.dirname, "../../../packages/cli/db/migrations");

function mockRes() {
  let statusCode = 200;
  let body: unknown;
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
  const dir = mkdtempSync(join(tmpdir(), "works-source-"));
  const client = createClient({ url: `file:${join(dir, "t.db")}` });
  const query = async (sql: string, args: unknown[] = []) =>
    (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r }));
  await client.batch(
    [
      `CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT NOT NULL, year INTEGER, venue TEXT, doi TEXT, arxiv_id TEXT, work_type TEXT, discipline TEXT, reading_tier TEXT, read_depth TEXT, zotero_status TEXT, zotero_item_key TEXT, zotero_pdf_key TEXT, markdown_path TEXT, citation_count INTEGER, has_abstract INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, edge_type TEXT NOT NULL, origin TEXT, data TEXT NOT NULL, PRIMARY KEY (source_id, target_id, edge_type))`,
      `CREATE TABLE search_runs (id TEXT PRIMARY KEY, date TEXT, channel TEXT, lens_id TEXT, source TEXT, query TEXT, data TEXT NOT NULL)`,
      `CREATE TABLE search_run_hits (run_id TEXT NOT NULL, rank INTEGER NOT NULL, status TEXT, paper_id TEXT, screening_id TEXT, title TEXT, data TEXT NOT NULL, PRIMARY KEY (run_id, rank))`,
      `CREATE TABLE screening_log (id TEXT PRIMARY KEY, paper_id TEXT, run_id TEXT, stage TEXT, decision TEXT, reason TEXT, decided_by TEXT, date TEXT, title TEXT, doi TEXT, has_abstract INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL)`,
      `CREATE TABLE documents (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    ],
    "write"
  );
  if (withWorks) {
    await client.executeMultiple(readFileSync(join(MIGRATIONS, "0002_unified_works.sql"), "utf8"));
    await client.executeMultiple(readFileSync(join(MIGRATIONS, "0004_works_retired_at.sql"), "utf8"));
  }
  const paper = (id: string, title: string) => ({ id, title, work_type: "paper", authors: [], year: 2024, reading_tier: "core" });
  const insertPaper = async (id: string, title: string, workId: string | null, retired = false) => {
    const data = JSON.stringify(paper(id, title));
    await client.execute({
      sql: "INSERT INTO papers (id, title, data, updated_at) VALUES (?, ?, ?, ?)",
      args: [id, title, data, "2026-12-11T00:00:00Z"],
    });
    if (workId) {
      await client.execute({
        sql: `INSERT INTO works (work_id, legacy_paper_id, lifecycle_status, title, data, created_at, updated_at, retired_at)
              VALUES (?, ?, 'included', ?, ?, ?, ?, ?)`,
        args: [workId, id, title, data, "2026-12-11T00:00:00Z", "2026-12-11T00:00:00Z", retired ? "2026-12-11T00:00:00Z" : null],
      });
    }
  };
  return { client, query, insertPaper, cleanup: () => (client.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("the graph reads live paper works, with their work_id, once works mirror papers", async () => {
  const { client, query, insertPaper, cleanup } = await setup(true);
  try {
    await insertPaper("p1", "Paper One", "wrk_p1");
    await insertPaper("p2", "Paper Two", "wrk_p2");
    // A deleted paper's retired work is not read.
    await client.execute({
      sql: `INSERT INTO works (work_id, legacy_paper_id, lifecycle_status, title, data, created_at, updated_at, retired_at)
            VALUES ('wrk_gone', 'gone', 'included', 'Gone', ?, 'x', 'x', '2026-12-11')`,
      args: [JSON.stringify({ id: "gone", title: "Gone", work_type: "paper", authors: [] })],
    });
    assert.equal(await worksReadable(query), true);
    const handler = createGraphHandler({ dbConfigured: () => true, query });
    for (const tier of ["core", undefined]) {
      const { res, out } = mockRes();
      await handler({ method: "GET", headers: {}, query: tier ? { tier } : {}, url: tier ? `/api/graph?tier=${tier}` : "/api/graph" }, res);
      assert.equal(out().statusCode, 200, JSON.stringify(out().body));
      assert.equal(out().headers.get("x-papers-source"), "works");
      const nodes = (out().body as { nodes: Array<{ id: string; work_id?: string; title: string }> }).nodes;
      const papers = nodes.filter((n) => n.id === "p1" || n.id === "p2" || n.id === "gone");
      assert.deepEqual(
        papers.map((n) => [n.id, n.work_id]).sort(),
        [
          ["p1", "wrk_p1"],
          ["p2", "wrk_p2"],
        ]
      );
    }
  } finally {
    cleanup();
  }
});

test("the graph falls back to papers when works are missing, unmigrated or out of step", async () => {
  const legacy = await setup(false);
  try {
    await legacy.insertPaper("p1", "Paper One", null);
    assert.equal(await worksWritable(legacy.query), false);
    assert.equal(await worksReadable(legacy.query), false);
    const handler = createGraphHandler({ dbConfigured: () => true, query: legacy.query });
    const { res, out } = mockRes();
    await handler({ method: "GET", headers: {}, query: {} }, res);
    assert.equal(out().statusCode, 200);
    assert.equal(out().headers.get("x-papers-source"), "papers");
    const node = (out().body as { nodes: Array<{ id: string; work_id?: string }> }).nodes.find((n) => n.id === "p1");
    assert.ok(node);
    assert.equal(node.work_id, undefined);
  } finally {
    legacy.cleanup();
  }

  const behind = await setup(true);
  try {
    await behind.insertPaper("p1", "Paper One", "wrk_p1");
    await behind.insertPaper("p2", "Paper Two", null); // pushed, but its works refresh never ran
    assert.equal(await worksWritable(behind.query), true);
    assert.equal(await worksReadable(behind.query), false);
  } finally {
    behind.cleanup();
  }
});

test("readiness needs an exact one-to-one match, not just equal counts", async () => {
  const { client, query, insertPaper, cleanup } = await setup(true);
  try {
    await insertPaper("p1", "Paper One", "wrk_p1");
    await insertPaper("p2", "Paper Two", "wrk_p2");
    assert.equal(await worksReadable(query), true);
    // A push updated p1 but its works refresh failed: same counts, stale work.
    await client.execute("UPDATE papers SET updated_at = '2026-12-12T00:00:00Z' WHERE id = 'p1'");
    assert.equal(await worksReadable(query), false);
    await client.execute("UPDATE papers SET updated_at = '2026-12-11T00:00:00Z' WHERE id = 'p1'");
    // p2 deleted and p3 inserted without a refresh: counts still match, sets do not.
    await client.execute("DELETE FROM papers WHERE id = 'p2'");
    await insertPaper("p3", "Paper Three", null);
    assert.equal(await worksReadable(query), false);
  } finally {
    cleanup();
  }
});

test("a paper update is copied onto its live work in the same batch", async () => {
  const { client, query, insertPaper, cleanup } = await setup(true);
  try {
    await insertPaper("p1", "Paper One", "wrk_p1");
    const [{ data: before }] = await query("SELECT data FROM papers WHERE id = 'p1'");
    const next = JSON.stringify({ ...JSON.parse(String(before)), zotero_item_key: "ABCD1234" });
    const update = (expected: string) => [
      {
        sql: "UPDATE papers SET data = ?, zotero_item_key = ?, updated_at = ? WHERE id = ? AND data = ?",
        args: [next, "ABCD1234", "2026-12-12T00:00:00Z", "p1", expected],
      },
      workFromPaper("p1"),
    ];

    // The paper changed in between: the paper is left alone and the work still mirrors it.
    const skipped = await client.batch(update("stale json"), "write");
    assert.equal(skipped[0].rowsAffected, 0);
    const [same] = await query("SELECT data, updated_at FROM works WHERE work_id = 'wrk_p1'");
    assert.equal(same.data, before);
    assert.equal(await worksReadable(query), true);

    const applied = await client.batch(update(String(before)), "write");
    assert.equal(applied[0].rowsAffected, 1);
    const [work] = await query("SELECT data, zotero_item_key, updated_at FROM works WHERE work_id = 'wrk_p1'");
    assert.equal(work.data, next);
    assert.equal(work.zotero_item_key, "ABCD1234");
    assert.equal(work.updated_at, "2026-12-12T00:00:00Z");
    assert.equal(await worksReadable(query), true);
  } finally {
    cleanup();
  }
});
