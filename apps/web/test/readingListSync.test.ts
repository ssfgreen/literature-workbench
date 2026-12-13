// The "Sync reading lists" endpoint: which manifests are waiting, and the dispatch. GitHub is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import handler, { isManifestPath, pendingFromTree } from "../api/_routes/reading-list-sync.js";

function fakeRes() {
  const out: { status: number; body: any } = { status: 0, body: null };
  const res = {
    setHeader() {},
    status(code: number) {
      out.status = code;
      return { json: (b: unknown) => ((out.body = b), res) };
    },
  };
  return { res, out };
}

test("manifest paths follow the CLI's rule", () => {
  assert.equal(isManifestPath("dis2027_reading_list.json"), true);
  assert.equal(isManifestPath("sub/x_reading_list_v2.json"), true);
  assert.equal(isManifestPath(".reading-list-sync.json"), false);
  assert.equal(isManifestPath("reading_list.md"), false);
  assert.equal(isManifestPath("prisma_protocol.json"), false);
});

test("pending compares blob shas with the recorded state", () => {
  const tree = [
    { path: "a_reading_list.json", type: "blob", sha: "111" },
    { path: "b_reading_list.json", type: "blob", sha: "222" },
    { path: "c_reading_list.json", type: "blob", sha: "333" },
    { path: "lenses", type: "tree", sha: "999" },
  ];
  const state = { files: { "research/a_reading_list.json": { sha: "111" }, "research/b_reading_list.json": { sha: "old" } } };
  assert.deepEqual(pendingFromTree(tree, state), [
    { path: "research/b_reading_list.json", reason: "changed" },
    { path: "research/c_reading_list.json", reason: "new" },
  ]);
  assert.equal(pendingFromTree(tree, null).length, 3);
});

test("GET reads GitHub; POST dispatches with no inputs", async () => {
  const env = { ...process.env };
  const origFetch = globalThis.fetch;
  process.env.GITHUB_DISPATCH_TOKEN = "t";
  process.env.GITHUB_REPO_OWNER = "o";
  process.env.GITHUB_CORPUS_REPO = "r";
  delete process.env.SYNC_PASSCODE;
  delete process.env.GITHUB_API_BASE;
  const calls: Array<{ url: string; body?: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body as string | undefined });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.endsWith("/repos/o/r/git/trees/main")) return json({ tree: [{ path: "research", type: "tree", sha: "R" }] });
    if (url.endsWith("/repos/o/r/git/trees/R?recursive=1")) return json({ tree: [{ path: "x_reading_list.json", type: "blob", sha: "S" }] });
    if (url.includes("/contents/research/.reading-list-sync.json")) return new Response("not found", { status: 404 });
    if (url.includes("/runs?per_page=1")) return json({ workflow_runs: [{ status: "completed", conclusion: "success", created_at: "T", html_url: "H", id: 1 }] });
    if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    let { res, out } = fakeRes();
    await handler({ method: "GET", headers: {} }, res);
    assert.equal(out.status, 200);
    assert.deepEqual(out.body.pending, [{ path: "research/x_reading_list.json", reason: "new" }]);
    assert.deepEqual(out.body.run, { status: "completed", conclusion: "success", created_at: "T", html_url: "H" });

    ({ res, out } = fakeRes());
    await handler({ method: "POST", headers: {}, body: {} }, res);
    assert.equal(out.status, 202);
    const dispatch = calls.find((c) => c.url.endsWith("/dispatches"));
    assert.ok(dispatch?.url.includes("/actions/workflows/reading-list-sync.yml/dispatches"));
    assert.deepEqual(JSON.parse(dispatch!.body!), { ref: "main" });

    process.env.SYNC_PASSCODE = "secret";
    ({ res, out } = fakeRes());
    await handler({ method: "POST", headers: {}, body: {} }, res);
    assert.equal(out.status, 401);
    assert.equal(out.body.passcodeRequired, true);
  } finally {
    globalThis.fetch = origFetch;
    process.env = env;
  }
});

test("the viewer follows only the run its click started", async () => {
  const { runFor, describePending } = await import("../src/utils/readingListSyncView.ts");
  const run = { status: "queued", conclusion: null, created_at: "2026-12-13T11:00:05Z", html_url: "H" };
  assert.equal(runFor(run, "2026-12-13T11:00:00Z"), run);
  assert.equal(runFor(run, "2026-12-13T11:05:00Z"), null, "an older run is not this click's");
  assert.equal(runFor(null, "2026-12-13T11:00:00Z"), null);
  assert.equal(describePending([]), "Every reading list in the repository is synced.");
  assert.equal(describePending([{ path: "research/a_reading_list.json", reason: "new" }]), "Waiting to sync: a_reading_list.json (new)");
});
