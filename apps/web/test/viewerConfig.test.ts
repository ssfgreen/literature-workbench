// Tests for api/_routes/config.js, src/utils/viewerConfig.ts, and src/types.ts uoeDiscoveryUrl alias.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createConfigHandler, defaultConfig, normalizeConfig } from "../api/_routes/config.js";
import {
  DEFAULT_VIEWER_CONFIG,
  buildEzproxyUrl,
  buildLibraryDiscoveryUrl,
  formatOwnerReadLabel,
  getViewerConfig,
  loadViewerConfig,
  setViewerConfig,
} from "../src/utils/viewerConfig.ts";
import { uoeDiscoveryUrl } from "../src/types.ts";

function makeMockRes() {
  let statusCode = 200;
  let body: Record<string, unknown> | null = null;
  const headers = new Map<string, string>();
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
    },
    status(code: number) {
      statusCode = code;
      return {
        json(b: Record<string, unknown>) {
          body = b;
          return res;
        },
      };
    },
  };
  return { res, result: () => ({ statusCode, body, headers }) };
}

test("viewerConfig defaults use generic open-source settings and disable discovery/proxy until configured", () => {
  setViewerConfig(null);
  const cfg = getViewerConfig();
  assert.deepEqual(cfg, DEFAULT_VIEWER_CONFIG);
  assert.equal(cfg.projectName, "Literature Workbench");
  assert.equal(cfg.ownerLabel, "Owner");
  assert.equal(cfg.libraryDiscoveryUrl, "");
  assert.equal(cfg.ezproxyPrefix, "");
  assert.deepEqual(cfg.defaultProjectTags, ["reading", "core"]);

  assert.equal(formatOwnerReadLabel("human_read_deep"), "Owner-Read (Deep)");
  assert.equal(formatOwnerReadLabel("human_read_deep", true), "Owner-Deep");
  assert.equal(formatOwnerReadLabel("human_skimmed"), "Owner-Skimmed / Highlighted");
  assert.equal(formatOwnerReadLabel("human_skimmed", true), "Owner-Skim");
  assert.equal(formatOwnerReadLabel("agent_extracted"), "Agent-Extracted (Verify!)");
  assert.equal(formatOwnerReadLabel("fulltext_unread", true), "PDF Unread");
  assert.equal(formatOwnerReadLabel("abstract_only"), "Abstract / Candidate Only");
});

test("setViewerConfig customizes ownerLabel, discovery URL template, ezproxy, and resets cleanly", () => {
  try {
    setViewerConfig({
      projectName: "Reading Lab",
      ownerLabel: "Alex",
      libraryDiscoveryUrl: "https://lib.example.edu/search?q={query}&lang=en",
      ezproxyPrefix: "https://proxy.example.edu/login?url=",
      defaultProjectTags: ["study1"],
    });
    const cfg = getViewerConfig();
    assert.equal(cfg.projectName, "Reading Lab");
    assert.equal(cfg.ownerLabel, "Alex");
    assert.equal(formatOwnerReadLabel("human_read_deep"), "Alex-Read (Deep)");
    assert.equal(formatOwnerReadLabel("human_read_deep", true), "Alex-Deep");
    assert.equal(formatOwnerReadLabel("human_skimmed"), "Alex-Skimmed / Highlighted");
    assert.equal(formatOwnerReadLabel("human_skimmed", true), "Alex-Skim");

    const paper = { title: "AI, Trust, and Learning", authors: ["Smith, Alice"] };
    const customUrl = buildLibraryDiscoveryUrl(paper);
    assert.equal(
      customUrl,
      "https://lib.example.edu/search?q=AI%20Trust%20and%20Learning%20Smith&lang=en"
    );
    // uoeDiscoveryUrl delegates to buildLibraryDiscoveryUrl
    assert.equal(uoeDiscoveryUrl(paper), customUrl);
    assert.equal(
      buildEzproxyUrl({ doi: "10.1000/abc" }),
      "https://proxy.example.edu/login?url=https%3A%2F%2Fdoi.org%2F10.1000%2Fabc"
    );

    // Empty libraryDiscoveryUrl and ezproxyPrefix disable both links
    setViewerConfig({ libraryDiscoveryUrl: "", ezproxyPrefix: "" });
    assert.equal(buildLibraryDiscoveryUrl(paper), "");
    assert.equal(uoeDiscoveryUrl(paper), "");
    assert.equal(buildEzproxyUrl({ doi: "10.1000/abc" }), "");
  } finally {
    setViewerConfig(null);
  }
});

test("buildLibraryDiscoveryUrl formats Primo-style templates and returns empty string when unconfigured", () => {
  setViewerConfig(null);
  const sample = {
    title: "Cognitive Offloading, AI, and Memory",
    authors: ["Risko, Evan F.", "Gilbert, Sam J."],
  };
  assert.equal(buildLibraryDiscoveryUrl(sample), "");
  assert.equal(uoeDiscoveryUrl(sample), "");

  try {
    setViewerConfig({
      libraryDiscoveryUrl:
        "https://primo.example.edu/discovery/search?query=any,contains,{query}&lang=en",
    });
    const url = buildLibraryDiscoveryUrl(sample);
    assert.equal(
      url,
      "https://primo.example.edu/discovery/search?query=any,contains,Cognitive%20Offloading%20AI%20and%20Memory%20Risko&lang=en"
    );
    assert.equal(uoeDiscoveryUrl(sample), url);
  } finally {
    setViewerConfig(null);
  }
});

test("loadViewerConfig updates state from /api/config and falls back gracefully on 404/network error", async () => {
  try {
    setViewerConfig(null);
    await loadViewerConfig((async () =>
      new Response(JSON.stringify({ ok: true, config: { ownerLabel: "Taylor", projectName: "Custom Lit" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch);
    assert.equal(getViewerConfig().ownerLabel, "Taylor");
    assert.equal(getViewerConfig().projectName, "Custom Lit");

    // Failing fetch preserves existing/default config without throwing
    await loadViewerConfig((async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch);
    assert.equal(getViewerConfig().ownerLabel, "Taylor");
  } finally {
    setViewerConfig(null);
  }
});

test("api/_routes/config.js returns defaults when unconfigured or row/table absent, and reads lit_config from SQLite", async () => {
  const unconf = createConfigHandler({ dbConfigured: () => false, query: async () => [] });
  const r1 = makeMockRes();
  await unconf({ method: "GET" }, r1.res);
  assert.equal(r1.result().statusCode, 200);
  assert.equal(r1.result().headers.get("cache-control"), "no-store");
  assert.deepEqual(r1.result().body, {
    ok: true,
    configured: false,
    config: defaultConfig(),
  });

  const postRes = makeMockRes();
  await unconf({ method: "POST" }, postRes.res);
  assert.equal(postRes.result().statusCode, 405);

  const dir = mkdtempSync(join(tmpdir(), "lit-config-"));
  const client = createClient({ url: `file:${join(dir, "test.db")}` });
  const query = async (sql: string, args: unknown[] = []) =>
    (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r }));

  try {
    const handler = createConfigHandler({ dbConfigured: () => true, query });

    // Even before documents table exists, returns defaults gracefully
    const noTableRes = makeMockRes();
    await handler({ method: "GET" }, noTableRes.res);
    assert.equal(noTableRes.result().statusCode, 200);
    assert.deepEqual(noTableRes.result().body, {
      ok: true,
      configured: true,
      config: defaultConfig(),
    });

    await client.execute("CREATE TABLE documents (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)");

    // Table exists, row absent -> defaults
    const noRowRes = makeMockRes();
    await handler({ method: "GET" }, noRowRes.res);
    assert.equal(noRowRes.result().statusCode, 200);
    assert.deepEqual(noRowRes.result().body, {
      ok: true,
      configured: true,
      config: defaultConfig(),
    });

    // Row present -> overrides merged onto defaults
    await client.execute({
      sql: "INSERT INTO documents (key, data, updated_at) VALUES ('lit_config', ?, '2026-12-08T00:00:00Z')",
      args: [
        JSON.stringify({
          projectName: "Open Lit Review",
          ownerLabel: "Jordan",
          libraryDiscoveryUrl: "https://lib.example.edu/?q={query}",
          defaultProjectTags: ["paper-a", "paper-b"],
        }),
      ],
    });
    const rowRes = makeMockRes();
    await handler({ method: "GET" }, rowRes.res);
    assert.equal(rowRes.result().statusCode, 200);
    assert.deepEqual(rowRes.result().body, {
      ok: true,
      configured: true,
      config: normalizeConfig({
        projectName: "Open Lit Review",
        ownerLabel: "Jordan",
        libraryDiscoveryUrl: "https://lib.example.edu/?q={query}",
        defaultProjectTags: ["paper-a", "paper-b"],
      }),
    });
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
