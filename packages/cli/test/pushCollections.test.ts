// End to end: `lit zotero push-collections` against the in-memory Turso stand-in and a small stub of
// Zotero's collections and items API. No live Zotero calls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setupRepo } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const dir = setupRepo();
const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;

const items = new Map<string, { version: number; data: Record<string, any> }>();
const cols = new Map<string, { version: number; data: { key: string; name: string; parentCollection: string | false } }>();
const calls: string[] = [];
let version = 100;
let made = 0;
/** Item keys someone else edits just before the next write, so that write answers 412 for them. */
const raced = new Set<string>();
const zotero = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    calls.push(`${req.method} ${url.pathname}`);
    const send = (status: number, json?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Last-Modified-Version": String(version) });
      res.end(json === undefined ? "" : JSON.stringify(json));
    };
    const out = (key: string, it: { version: number; data: unknown }) => ({ key, version: it.version, data: it.data });
    if (url.pathname === "/keys/current") return send(200, { userID: 1, access: { user: { library: true, write: true } } });
    const inside = url.pathname.match(/^\/users\/1\/collections\/(\w+)\/items\/top$/);
    if (inside) return send(200, [...items].filter(([, it]) => it.data.collections.includes(inside[1])).map(([k, it]) => out(k, it)));
    const one = url.pathname.match(/^\/users\/1\/collections\/(\w+)$/);
    if (one && req.method === "DELETE") {
      cols.delete(one[1]);
      for (const it of items.values()) it.data.collections = it.data.collections.filter((c: string) => c !== one[1]);
      version++;
      return send(204);
    }
    if (url.pathname === "/users/1/collections" && req.method === "GET") return send(200, [...cols].map(([k, c]) => out(k, c)));
    if (url.pathname === "/users/1/collections" && req.method === "POST") {
      const [c] = JSON.parse(body);
      const key = `COLL${String(++made).padStart(4, "0")}`;
      cols.set(key, { version: ++version, data: { key, ...c } });
      return send(200, { successful: { "0": out(key, cols.get(key)!) }, failed: {} });
    }
    if (url.pathname === "/users/1/items" && req.method === "GET") {
      const keys = (url.searchParams.get("itemKey") ?? "").split(",");
      return send(200, keys.filter((k) => items.has(k)).map((k) => out(k, items.get(k)!)));
    }
    if (url.pathname === "/users/1/items" && req.method === "POST") {
      const failed: Record<string, unknown> = {};
      version++;
      (JSON.parse(body) as Array<{ key: string; version: number; collections: string[] }>).forEach((w, i) => {
        const it = items.get(w.key)!;
        if (raced.delete(w.key)) it.version = version;
        if (it.version !== w.version) failed[String(i)] = { key: w.key, code: 412, message: "Item has been modified" };
        else {
          assert.deepEqual(Object.keys(w).sort(), ["collections", "key", "version"], "only the collections are written");
          it.data.collections = w.collections;
          it.version = version;
        }
      });
      return send(200, { successful: {}, failed });
    }
    send(404);
  });
});
await new Promise<void>((r) => zotero.listen(0, "127.0.0.1", r));
process.env.ZOTERO_API_BASE = `http://127.0.0.1:${(zotero.address() as { port: number }).port}`;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = "1";
after(async () => {
  zotero.close();
  await turso.close();
});

const { planCollections, runPushCollections } = await import("../src/zoteroCollections.ts");
const { noteSection, readListSections } = await import("../src/listSections.ts");
turso.db.exec(`CREATE TABLE reading_list (item_id TEXT PRIMARY KEY, position REAL NOT NULL, projects TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE papers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE screening_log (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE documents (key TEXT PRIMARY KEY, data TEXT NOT NULL);
  INSERT INTO documents VALUES ('project_seed:thesis', '{"reading_list_tag":"Thesis"}');`);
let position = 0;
const add = (id: string, tags: string[], itemKey?: string, table = "papers") => {
  turso.db.prepare("INSERT INTO reading_list VALUES (?, ?, ?)").run(id, ++position, JSON.stringify(tags));
  turso.db.prepare(`INSERT INTO ${table} VALUES (?, ?)`).run(id, JSON.stringify({ id, zotero_item_key: itemKey }));
  if (itemKey) items.set(itemKey, { version: 1, data: { key: itemKey, title: id, collections: ["OWNERS01"] } });
};
const retag = (id: string, tags: string[]) => turso.db.prepare("UPDATE reading_list SET projects = ? WHERE item_id = ?").run(JSON.stringify(tags), id);
const writes = () => calls.filter((c) => /^(POST|PATCH|DELETE)/.test(c));
/** Collection paths such as "Reading lists/Thesis/model behaviour", each with its item keys. */
const shown = () => {
  const pathOf = (k: string): string => {
    const c = cols.get(k)!.data;
    return c.parentCollection ? `${pathOf(c.parentCollection)}/${c.name}` : c.name;
  };
  return Object.fromEntries([...cols.keys()].map((k) => [pathOf(k), [...items].filter(([, it]) => it.data.collections.includes(k)).map(([i]) => i)]).sort());
};
const keyAt = (name: string) => [...cols].find(([, c]) => c.data.name === name)![0];

test("projects, their tags and untagged papers become collections", () => {
  const plan = planCollections([
    { item_id: "a", projects: ["METR", "METR: uplift"] },
    { item_id: "b", projects: ["METR: uplift"] },
    { item_id: "c", projects: [] },
  ]);
  assert.deepEqual(
    plan.map((p) => [p.path, p.parent, p.name, p.items]),
    [
      ["(root)", null, "Reading lists", []],
      ["metr", "(root)", "METR", ["a", "b"]],
      ["metr > metr: uplift", "metr", "uplift", ["a", "b"]],
      ["(untagged)", "(root)", "Untagged", ["c"]],
    ]
  );
});

test("a project with no tags inside has its sections; one with tags keeps to them", () => {
  const sections = new Map([
    ["dis", [{ code: "b1", name: "B1 Planning", items: ["a", "offlist"] }]],
    ["metr", [{ code: "m1", name: "M1", items: ["b"] }]],
  ]);
  const plan = planCollections([{ item_id: "a", projects: ["DIS"] }, { item_id: "b", projects: ["METR: uplift"] }], [], sections);
  assert.deepEqual(
    plan.slice(1).map((p) => [p.path, p.name, p.items]),
    [
      ["dis", "DIS", ["a", "offlist"]],
      ["dis > [b1]", "B1 Planning", ["a", "offlist"]],
      ["metr", "METR", ["b"]],
      ["metr > metr: uplift", "uplift", ["b"]],
    ]
  );
});

test("sections come from the project seed, then from the manifest's notes; set aside works have none", () => {
  assert.equal(noteSection("[Method · Skim] x"), "Method");
  assert.equal(noteSection("[SCREENING CANDIDATE] [T4 Differentiation #78] x"), "T4 Differentiation");
  assert.equal(noteSection("[NEEDS ZOTERO PDF] x [T1 #1]"), null);
  fs.mkdirSync(path.join(dir, "research"), { recursive: true });
  const manifest = path.join(dir, "research/dis_reading_list.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({ projects: ["DIS"], items: [{ item_id: "w1", note: "[Method · Skim]" }, { doi: "10.1234/TWO2", note: "[Method · Skim]" }, { item_id: "w3", note: "[Method · Skim]" }] })
  );
  const seed = {
    reading_list_tag: "DIS",
    themes: [{ id: "b1", code: "B1", title: "Planning" }, { id: "x", code: "Set aside", title: "Set aside" }],
    entries: [{ theme: "b1", priority: "full", title: "A long enough title", year: 2020 }, { theme: "x", priority: "aside", title: "Three", match: { catalogue_id: "w3" } }],
  };
  const works = [{ id: "w1", title: "A Long Enough Title", year: 2021 }, { id: "w2", title: "Two", doi: "10.1234/two2" }, { id: "w3", title: "Three" }];
  assert.deepEqual(readListSections(dir, [seed], works).get("dis"), [
    { code: "b1", name: "B1 Planning", items: ["w1"] },
    { code: "method", name: "Method", items: ["w2"] },
  ]);
  fs.rmSync(manifest);
});

test("an empty list changes nothing", async () => {
  const res = await runPushCollections();
  assert.match(res.stopped!, /empty/);
  assert.deepEqual(writes(), []);
});

test("a dry run writes nothing; a first run files each paper and keeps its own collections", async () => {
  add("one2024", ["Thesis", "model behaviour"], "ITEM0001");
  add("two2024", ["Thesis"], "ITEM0002");
  add("scr-three", [], "ITEM0003", "screening_log");
  add("absent2024", ["Thesis"]);
  const dry = await runPushCollections({ dryRun: true });
  assert.equal(dry.collections_created, 4);
  assert.equal(dry.items_updated, 3);
  assert.deepEqual(writes(), []);

  const res = await runPushCollections();
  assert.deepEqual(res.not_in_zotero, ["absent2024"]);
  assert.equal(res.items_updated, 3);
  assert.deepEqual(shown(), {
    "Reading lists": [],
    "Reading lists/Thesis": ["ITEM0001", "ITEM0002"],
    "Reading lists/Thesis/model behaviour": ["ITEM0001"],
    "Reading lists/Untagged": ["ITEM0003"],
  });
  for (const it of items.values()) assert.ok(it.data.collections.includes("OWNERS01"));
});

test("a second run writes nothing, and a renamed collection is still the same one", async () => {
  cols.get(keyAt("Thesis"))!.data.name = "My thesis";
  calls.length = 0;
  await runPushCollections();
  assert.deepEqual(writes(), []);
  cols.get(keyAt("My thesis"))!.data.name = "Thesis";
});

test("a paper that leaves a list leaves the collection; one the owner filed there stays", async () => {
  const thesis = keyAt("Thesis");
  items.set("OWNITEM1", { version: 1, data: { key: "OWNITEM1", collections: [thesis] } });
  turso.db.exec("DELETE FROM reading_list WHERE item_id = 'two2024'");
  await runPushCollections();
  assert.deepEqual(shown()["Reading lists/Thesis"], ["ITEM0001", "OWNITEM1"]);
  assert.deepEqual(items.get("ITEM0002")!.data.collections, ["OWNERS01"]);
});

test("an item changed meanwhile is read again and written once more", async () => {
  raced.add("ITEM0003");
  retag("scr-three", ["Thesis"]);
  const res = await runPushCollections();
  assert.deepEqual(res.failed, []);
  assert.ok(shown()["Reading lists/Thesis"].includes("ITEM0003"));
  // Nothing is untagged any more, so that collection is gone; its paper is not.
  assert.equal(shown()["Reading lists/Untagged"], undefined);
});

test("a collection whose tag is gone is kept while it holds something of the owner's", async () => {
  items.get("OWNITEM1")!.data.collections.push(keyAt("model behaviour"));
  retag("one2024", ["Thesis"]);
  const res = await runPushCollections();
  assert.deepEqual(res.collections_kept, ["model behaviour"]);
  assert.deepEqual(shown()["Reading lists/Thesis/model behaviour"], ["OWNITEM1"]);
});

test("collections made by a run whose record was lost are taken over, not made twice", async () => {
  turso.db.exec("DELETE FROM zotero_collection_sync");
  calls.length = 0;
  const res = await runPushCollections();
  assert.equal(res.collections_created, 0);
  assert.deepEqual(writes(), []);
});
