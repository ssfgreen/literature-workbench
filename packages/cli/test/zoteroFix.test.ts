// Verifies that zoteroFix respects ZOTERO_API_BASE via zoteroApiBase() rather than calling api.zotero.org.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import path from "node:path";
import { setupRepo } from "./helpers/repo.ts";

const dir = setupRepo();
const requests: Array<{ method: string; url: string }> = [];

const server = http.createServer((req, res) => {
  requests.push({ method: req.method ?? "", url: req.url ?? "" });
  if (req.method === "GET" && req.url === "/users/999/items/ITEM1") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ key: "ITEM1", version: 7, data: { key: "ITEM1", itemType: "journalArticle" } }));
    return;
  }
  if (req.method === "POST" && req.url === "/users/999/items") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const batch = JSON.parse(body) as Array<{ key: string; version: number }>;
      assert.equal(batch.length, 1);
      assert.equal(batch[0].version, 7);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ successful: { "0": {} } }));
    });
    return;
  }
  res.writeHead(404).end();
});

await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address() as AddressInfo;
process.env.ZOTERO_API_BASE = `http://127.0.0.1:${port}`;
process.env.ZOTERO_API_KEY = "test-key";

const { runZoteroRestore } = await import("../src/zoteroFix.ts");

test("runZoteroRestore uses zoteroApiBase() instead of hardcoded api.zotero.org", async () => {
  const backupFile = path.join(dir, "backup.json");
  fs.writeFileSync(
    backupFile,
    JSON.stringify({
      user_id: "999",
      items: [{ key: "ITEM1", version: 5, data: { key: "ITEM1", itemType: "preprint", title: "Draft" } }],
    })
  );
  try {
    const res = (await runZoteroRestore(backupFile)) as { restored: number; failed: unknown[] };
    assert.equal(res.restored, 1);
    assert.deepEqual(res.failed, []);
    assert.deepEqual(requests, [
      { method: "GET", url: "/users/999/items/ITEM1" },
      { method: "POST", url: "/users/999/items" },
    ]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
