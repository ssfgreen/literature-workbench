// Which reading list manifests "Sync reading lists" applies: new or changed since last marked synced.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  SYNC_STATE_FILE,
  findReadingListManifests,
  gitBlobSha,
  manifestSyncOptions,
  markReadingListsSynced,
  pendingReadingLists,
} from "../src/readingListSync.ts";

function repo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rl-sync-"));
  fs.mkdirSync(path.join(root, "research/sub"), { recursive: true });
  return root;
}
const write = (root: string, rel: string, body: unknown) =>
  fs.writeFileSync(path.join(root, rel), typeof body === "string" ? body : JSON.stringify(body));

test("gitBlobSha matches git hash-object", () => {
  const root = repo();
  write(root, "research/a_reading_list.json", '{"items":[]}\n');
  let expected: string;
  try {
    expected = execFileSync("git", ["hash-object", path.join(root, "research/a_reading_list.json")], { encoding: "utf8" }).trim();
  } catch {
    return; // no git here
  }
  assert.equal(gitBlobSha('{"items":[]}\n'), expected);
});

test("finds manifests under research/ only, skipping the state file and other JSON", () => {
  const root = repo();
  write(root, "research/a_reading_list.json", { items: [] });
  write(root, "research/sub/b_reading_list_v2.json", { items: [] });
  write(root, "research/prisma_protocol.json", {});
  write(root, "research/reading_list.md", "x");
  write(root, SYNC_STATE_FILE, { files: {} });
  fs.mkdirSync(path.join(root, "data"));
  write(root, "data/c_reading_list.json", { items: [] });
  assert.deepEqual(findReadingListManifests(root), ["research/a_reading_list.json", "research/sub/b_reading_list_v2.json"]);
});

test("new, then synced, then changed", () => {
  const root = repo();
  write(root, "research/a_reading_list.json", { items: ["x"] });
  write(root, "research/b_reading_list.json", { items: ["y"], sync: { remove_projects: ["Old"], update_notes: true } });
  let pending = pendingReadingLists(root);
  assert.deepEqual(pending.map((p) => [p.path, p.reason]), [["research/a_reading_list.json", "new"], ["research/b_reading_list.json", "new"]]);
  assert.deepEqual(pending[1].sync, { remove_projects: ["Old"], update_notes: true });

  markReadingListsSynced(root, ["research/a_reading_list.json", "research/b_reading_list.json"], "T");
  assert.deepEqual(pendingReadingLists(root), []);
  const state = JSON.parse(fs.readFileSync(path.join(root, SYNC_STATE_FILE), "utf8"));
  assert.equal(state.files["research/a_reading_list.json"].synced_at, "T");

  write(root, "research/a_reading_list.json", { items: ["x", "z"] });
  pending = pendingReadingLists(root);
  assert.deepEqual(pending.map((p) => [p.path, p.reason]), [["research/a_reading_list.json", "changed"]]);
});

test("a bad sync block or missing CSV is reported, not thrown", () => {
  const root = repo();
  write(root, "research/a_reading_list.json", { items: [], sync: { import_csv: "research/missing.csv" } });
  write(root, "research/b_reading_list.json", "{ not json");
  const pending = pendingReadingLists(root);
  assert.match(pending[0].error ?? "", /does not exist/);
  assert.ok(pending[1].error);
});

test("sync options are validated", () => {
  assert.deepEqual(manifestSyncOptions([]), {});
  assert.deepEqual(manifestSyncOptions({ items: [] }), {});
  assert.deepEqual(manifestSyncOptions({ sync: { remove_projects: "Old", sync_project: "", import_csv: "" } }), { remove_projects: ["Old"] });
  assert.throws(() => manifestSyncOptions({ sync: { import_csv: "../etc/passwd" } }));
  assert.throws(() => manifestSyncOptions({ sync: { remove_projects: ["bad;tag$"] } }));
  assert.throws(() => manifestSyncOptions({ sync: { import_csv: "/abs.csv" } }));
});

test("mark-synced refuses files that are not manifests", () => {
  const root = repo();
  write(root, "research/prisma_protocol.json", {});
  assert.throws(() => markReadingListsSynced(root, ["research/prisma_protocol.json"]));
});
