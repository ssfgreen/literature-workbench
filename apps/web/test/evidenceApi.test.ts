// /api/extractions?facets=1 (the Evidence Table) and the evidence facets in /api/config, against SQLite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createExtractionsHandler } from "../api/_routes/extractions.js";
import { normalizeConfig } from "../api/_routes/config.js";
import { normalizeViewerConfig } from "../src/utils/viewerConfig.ts";

function mockRes() {
  let statusCode = 200;
  let payload: any = null;
  const res = {
    setHeader() {},
    status(code: number) {
      statusCode = code;
      return { json: (body: unknown) => ((payload = body), res) };
    },
  };
  return { res, result: () => ({ statusCode, payload }) };
}

test("facets mode returns facet values only, and sealed extractions only when revealed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-"));
  const client = createClient({ url: `file:${join(dir, "t.db")}` });
  const query = async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r }));
  try {
    await client.execute(
      `CREATE TABLE sealed_artifacts (paper_id TEXT NOT NULL, kind TEXT NOT NULL, schema_version TEXT, model TEXT, body TEXT NOT NULL,
        quotes_passed INTEGER NOT NULL DEFAULT 0, quotes_failed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, unsealed_at TEXT,
        PRIMARY KEY (paper_id, kind))`
    );
    const body = (design: string) => JSON.stringify({ facets: { study_design: design }, claims: [{ label: "NARRATIVE SECRET" }], quotes: [] });
    const rows: Array<[string, string, string, string | null]> = [
      ["p-open", "extraction", body("rct"), "2026-12-01"],
      ["p-sealed", "extraction", body("survey"), null],
      ["p-broken", "extraction", "{not json", "2026-12-02"],
      ["p-open", "relevance", JSON.stringify({ facets: { study_design: "nope" } }), "2026-12-01"],
    ];
    for (const [id, kind, b, unsealed] of rows) {
      await client.execute({
        sql: "INSERT INTO sealed_artifacts (paper_id, kind, body, quotes_passed, created_at, unsealed_at) VALUES (?, ?, ?, 2, '2026-11-30', ?)",
        args: [id, kind, b, unsealed],
      });
    }
    const handler = createExtractionsHandler({ dbConfigured: () => true, query });

    const plain = mockRes();
    await handler({ method: "GET", query: { facets: "1" }, headers: {} }, plain.res);
    const p = plain.result().payload;
    assert.equal(plain.result().statusCode, 200);
    assert.equal(p.sealed_count, 1);
    assert.deepEqual(
      p.rows.map((r: any) => [r.paper_id, r.sealed, r.facets]),
      [
        ["p-broken", false, null],
        ["p-open", false, { study_design: "rct" }],
      ]
    );
    assert.equal(p.rows[1].provenance, "agent_draft");
    assert.equal(p.rows[1].quotes_passed, 2);
    assert.equal(JSON.stringify(p).includes("NARRATIVE SECRET"), false);
    assert.equal(JSON.stringify(p).includes("survey"), false);

    const revealed = mockRes();
    await handler({ method: "GET", query: { facets: "1", reveal: "1" }, headers: {} }, revealed.res);
    const r = revealed.result().payload;
    assert.deepEqual(
      r.rows.map((x: any) => [x.paper_id, x.sealed, x.facets?.study_design ?? null]),
      [
        ["p-broken", false, null],
        ["p-open", false, "rct"],
        ["p-sealed", true, "survey"],
      ]
    );
    assert.equal(JSON.stringify(r).includes("NARRATIVE SECRET"), false);

    // The single paper mode is unchanged.
    const single = mockRes();
    await handler({ method: "GET", query: { paper_id: "p-sealed" }, headers: {} }, single.res);
    assert.deepEqual(single.result().payload.artifacts, [{ kind: "extraction", sealed: true }]);

    const missing = mockRes();
    await createExtractionsHandler({ dbConfigured: () => true, query: async () => [] })({ method: "GET", query: { facets: "1" }, headers: {} }, missing.res);
    assert.deepEqual(missing.result().payload, { ok: true, configured: true, migrated: false, rows: [], sealed_count: 0 });
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evidence facets pass through /api/config and the viewer config, cleaned", () => {
  const raw = { evidenceFacets: [{ key: "design", label: "Design", path: "study_design", values: ["rct"] }, { key: "bad key" }] };
  const expected = [{ key: "design", label: "Design", path: "study_design", values: ["rct"] }];
  assert.deepEqual(normalizeConfig(raw).evidenceFacets, expected);
  assert.deepEqual(normalizeConfig({}).evidenceFacets, []);
  const viewer = normalizeViewerConfig(raw);
  assert.deepEqual(viewer.evidenceFacets, expected);
  // Merging the config again (as setViewerConfig does) keeps the paths.
  assert.deepEqual(normalizeViewerConfig({ ...viewer }).evidenceFacets, expected);
});
