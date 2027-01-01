// Tests for api/router.js: route resolution, 404 handling, query param propagation, and Vercel Hobby ceiling guardrail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import handler, { ROUTES, populateQuery, resolveRoute } from "../api/router.js";

const EXPECTED_ROUTES = [
  "abstract-highlights",
  "annotations",
      "cited-paper",
  "config",
  "extractions",
  "focus-reading",
  "focus-request",
  "graph",
  "idea-cards",
  "jobs",
  "learn-notes",
  "memory",
  "note-review",
  "own-feed",
  "paper-marks",
  "paper-notes",
  "projects",
  "reading-list",
  "reading-list-sync",
  "screening",
  "screening-scores",
  "search",
  "search-run-hits",
  "thesis-idea",
  "write",
  "write-assist",
  "zotero-pdf",
  "zotero-resync",
  "zotero-state",
  "zotero-strays",
];

function mockRes() {
  let statusCode = 200;
  let payload: Record<string, unknown> | null = null;
  const headers = new Map<string, string>();
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
    status(code: number) {
      statusCode = code;
      return {
        json(body: Record<string, unknown>) {
          payload = body;
          return res;
        },
      };
    },
  };
  return { res, result: () => ({ statusCode, payload, headers }) };
}

test("resolveRoute resolves all 30 routes across plain, query-string, and trailing-slash URLs", () => {
  assert.equal(EXPECTED_ROUTES.length, 30);
  assert.deepEqual(Object.keys(ROUTES).sort(), [...EXPECTED_ROUTES].sort());

  for (const route of EXPECTED_ROUTES) {
    assert.equal(resolveRoute({ url: `/api/${route}` }), route);
    assert.equal(resolveRoute({ url: `/api/${route}?foo=bar&baz=1` }), route);
    assert.equal(resolveRoute({ url: `/api/${route}/` }), route);
    assert.equal(resolveRoute({ url: `/api/${route}/?foo=bar` }), route);
    assert.equal(resolveRoute({ url: "/api/router", query: { __route: route } }), route);
    assert.equal(resolveRoute({ url: `/api/router?__route=${route}` }), route);
    assert.equal(resolveRoute({ url: `/api/router?__route=${route}/` }), route);
    assert.equal(resolveRoute({ url: "/api/router", query: { route } }), route);
    assert.equal(resolveRoute({ url: `/api/router?route=${route}` }), route);
  }

  assert.equal(resolveRoute({ url: "/api/does-not-exist" }), null);
  assert.equal(resolveRoute({ url: "/api/router?__route=does-not-exist" }), null);
  assert.equal(resolveRoute({ url: "/api/toString" }), null);
  assert.equal(resolveRoute({ url: "/api/" }), null);
  assert.equal(resolveRoute({ url: "/projects" }), null);
  assert.equal(resolveRoute({ url: "/api/projects/extra" }), null);
  assert.equal(resolveRoute(undefined), null);
});

test("handler returns 404 JSON for unknown routes", async () => {
  const m = mockRes();
  await handler({ method: "GET", url: "/api/does-not-exist" }, m.res);
  assert.equal(m.result().statusCode, 404);
  assert.deepEqual(m.result().payload, { ok: false, error: "Not found" });
});

test("handler populates req.query from req.url for rewritten requests", async () => {
  const savedDbUrl = process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_DATABASE_URL;
  try {
    const req: { method: string; url: string; query?: Record<string, string | string[]> } = {
      method: "GET",
      url: "/api/zotero-state?since=2026-01-01",
    };
    const m = mockRes();
    await handler(req, m.res);

    assert.equal(m.result().statusCode, 200);
    assert.deepEqual(m.result().payload, {
      ok: true,
      configured: false,
      since: "2026-01-01",
      papers: [],
    });
    assert.equal(m.result().headers.get("cache-control"), "no-store");
    assert.deepEqual(req.query, { since: "2026-01-01" });
  } finally {
    if (savedDbUrl === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = savedDbUrl;
  }
});

test("handler handles Vercel /api/router?__route=... rewrite and strips internal __route param", async () => {
  const savedDbUrl = process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_DATABASE_URL;
  try {
    const req: { method: string; url: string; query?: Record<string, string | string[]> } = {
      method: "GET",
      url: "/api/router?__route=zotero-state&since=2026-01-01",
    };
    assert.equal(resolveRoute(req), "zotero-state");

    const m = mockRes();
    await handler(req, m.res);

    assert.equal(m.result().statusCode, 200);
    assert.deepEqual(m.result().payload, {
      ok: true,
      configured: false,
      since: "2026-01-01",
      papers: [],
    });
    assert.equal(m.result().headers.get("cache-control"), "no-store");
    assert.equal(req.query?.since, "2026-01-01");
    assert.equal(Object.hasOwn(req.query ?? {}, "__route"), false);
    assert.deepEqual(req.query, { since: "2026-01-01" });
  } finally {
    if (savedDbUrl === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = savedDbUrl;
  }
});

test("populateQuery preserves non-empty existing keys and supports repeated params", () => {
  const req: { url: string; query: Record<string, unknown> } = {
    url: "/api/annotations?paper_id=from-url&tag=a&tag=b&empty=filled",
    query: { paper_id: "existing-id", empty: "" },
  };
  populateQuery(req);
  assert.deepEqual(req.query, {
    paper_id: "existing-id",
    tag: ["a", "b"],
    empty: "filled",
  });
});

test("Vercel Hobby ceiling guardrail: only api/router.js is a top-level non-underscore serverless function", () => {
  const apiDir = fileURLToPath(new URL("../api", import.meta.url));
  const entrypoints = readdirSync(apiDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(js|ts|mjs|cjs)$/.test(entry.name) && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();

  assert.deepEqual(entrypoints, ["router.js"]);
  assert.equal(entrypoints.length, 1);
});

test("handler dispatches /api/config and returns defaults when unconfigured", async () => {
  const savedDbUrl = process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_DATABASE_URL;
  try {
    const req = { method: "GET", url: "/api/config" };
    const m = mockRes();
    await handler(req, m.res);
    assert.equal(m.result().statusCode, 200);
    assert.equal(m.result().headers.get("cache-control"), "no-store");
    assert.equal(m.result().payload?.ok, true);
    assert.equal(m.result().payload?.configured, false);
    assert.equal((m.result().payload?.config as { ownerLabel?: string })?.ownerLabel, "Owner");
  } finally {
    if (savedDbUrl === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = savedDbUrl;
  }
});
