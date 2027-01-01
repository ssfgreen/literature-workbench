// /api/zotero-strays: the list, filing, undoing and the setting, against a database in memory and a small
// stand-in for Zotero. No live calls.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFakeTurso } from "../../../packages/cli/test/helpers/fakeTurso.ts";
import { CREATE_STRAYS_TABLE } from "@lit-workbench/core/zoteroStray";
import { byline, parseAuthors, typedAuthors } from "../src/utils/strayPdfs.ts";

const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = "1";
process.env.ZOTERO_API_BASE = "https://zotero.example";
delete process.env.SYNC_PASSCODE;
const { default: handler } = await import("../api/_routes/zotero-strays.js");

const items = new Map<string, { version: number; data: Record<string, any> }>();
let writes: string[] = [];
let searchDown = false;
const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (url.hostname === "api.crossref.org") return new Response(JSON.stringify({ message: { items: [{ DOI: "10.1234/notes.1", type: "book", title: ["Notes"] }] } }));
    if (url.hostname !== "zotero.example") return realFetch(input as RequestInfo, init);
    const json = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
    const method = init?.method ?? "GET";
    const [, key, sub] = url.pathname.match(/^\/users\/1\/items(?:\/(\w+))?(?:\/(\w+))?$/) ?? [];
    if (method !== "GET") writes.push(`${method} ${url.pathname}`);
    if (method === "POST") {
      items.set("MADE0001", { version: 50, data: JSON.parse(String(init!.body))[0] });
      return json({ successful: { "0": { key: "MADE0001", version: 50 } } });
    }
    if (key === "top") return searchDown ? json({}, 500) : json([...items].filter(([, i]) => !i.data.parentItem && !i.data.deleted).map(([k, i]) => ({ key: k, ...i })));
    if (sub === "children") return json([...items].filter(([, i]) => i.data.parentItem === key).map(([k, i]) => ({ key: k, ...i })));
    const keys = url.searchParams.get("itemKey")?.split(",");
    if (keys) return json(keys.filter((k) => items.has(k)).map((k) => ({ key: k, ...items.get(k)! })));
    if (sub === "file") return new Response(null, { status: 302 });
    const it = items.get(key);
    if (!it) return json({}, 404);
    if (method === "GET") return json({ key, ...it });
    Object.assign(it.data, JSON.parse(String(init!.body)));
    it.version++;
    return json(null, 204);
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  await turso.close();
});

async function ask(body?: unknown): Promise<{ status: number; body: any }> {
  const out = { status: 0, body: null as any };
  const res = { setHeader() {}, getHeader() {}, status: (code: number) => ((out.status = code), { json: (b: unknown) => ((out.body = b), undefined) }) };
  await handler({ method: body ? "POST" : "GET", body, headers: {}, query: {} } as never, res as never);
  return out;
}
const ITEM = { itemType: "journalArticle", title: "Why readers keep notes in the margin", DOI: "10.1234/notes.1", date: "2019", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }] };
function reset(proposal: Record<string, unknown> = { action: "create", sure: true, reasons: [], item: ITEM, options: [] }) {
  items.clear();
  writes = [];
  searchDown = false;
  items.set("STRAY001", { version: 5, data: { itemType: "attachment", contentType: "application/pdf", filename: "x.pdf", md5: "aaa", collections: ["COLL0001"] } });
  turso.db.exec(`DROP TABLE IF EXISTS zotero_strays; ${CREATE_STRAYS_TABLE}; CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT); DELETE FROM meta;`);
  const now = new Date().toISOString();
  turso.db
    .prepare("INSERT INTO zotero_strays VALUES ('STRAY001', 'open', 'x.pdf', ?, '{}', ?, NULL, NULL, ?, ?)")
    .run(JSON.stringify({ pages: ["Why readers keep notes\nAda Example"], pageCount: 9 }), JSON.stringify(proposal), now, now);
}
const first = async () => (await ask()).body.strays[0];

test("the list says what each PDF is thought to be; before the worker's first run it is empty", async () => {
  reset();
  const s = await first();
  assert.deepEqual([s.key, s.state, s.action, s.pages, s.opening], ["STRAY001", "open", "create", 9, "Why readers keep notes Ada Example"]);
  turso.db.exec("DROP TABLE zotero_strays");
  assert.deepEqual((await ask()).body, { ok: true, configured: true, auto: false, strays: [] });
});

test("made, then undone: the PDF is back where it stood and is left alone", async () => {
  reset();
  assert.deepEqual((await ask({ do: "create", key: "STRAY001", item: ITEM })).body, { ok: true, state: "filed", under: ITEM.title, existing: false });
  assert.equal(items.get("STRAY001")!.data.parentItem, "MADE0001");
  const s = await first();
  assert.deepEqual([s.state, s.under, s.decided_by], ["filed", ITEM.title, "owner"]);
  // Pressed twice: the second does nothing.
  assert.equal((await ask({ do: "create", key: "STRAY001", item: ITEM })).status, 409);

  assert.equal((await ask({ do: "undo", key: "STRAY001" })).body.ok, true);
  assert.deepEqual(items.get("STRAY001")!.data.collections, ["COLL0001"]);
  assert.equal(items.get("MADE0001")!.data.deleted, 1);
  assert.equal((await first()).state, "left");
  assert.equal((await ask({ do: "reopen", key: "STRAY001" })).body.ok, true);
  assert.equal((await first()).state, "open");
});

test("an entry Zotero has for the paper is used, never a second one; a search that fails makes none", async () => {
  reset();
  items.set("ENTRY001", { version: 1, data: { ...ITEM } });
  assert.deepEqual((await ask({ do: "create", key: "STRAY001", item: ITEM })).body, { ok: true, state: "filed", under: ITEM.title, existing: true });
  assert.equal(items.get("STRAY001")!.data.parentItem, "ENTRY001");
  assert.ok(!writes.some((w) => w.startsWith("POST")));

  reset();
  searchDown = true;
  assert.equal((await ask({ do: "create", key: "STRAY001", item: ITEM })).status, 502);
  assert.deepEqual(writes, []);
});

test("a PDF with the paper's own title is not taken for its entry", async () => {
  reset();
  items.get("STRAY001")!.data.title = ITEM.title;
  assert.equal((await ask({ do: "create", key: "STRAY001", item: ITEM })).body.ok, true);
  assert.equal(items.get("STRAY001")!.data.parentItem, "MADE0001");
});

test("the owner's choice stands over an entry that is only like it", async () => {
  reset();
  items.set("ENTRY001", { version: 1, data: { ...ITEM, DOI: "10.1234/old.1" } });
  const chosen = { ...ITEM, title: `${ITEM.title}: ten years on`, DOI: "10.1234/new.1" };
  assert.equal((await ask({ do: "create", key: "STRAY001", item: chosen })).body.existing, false);
  assert.equal(items.get("STRAY001")!.data.parentItem, "MADE0001");
});

test("a chapter called what another author's is called gets an entry of its own", async () => {
  reset();
  items.set("ENTRY001", { version: 1, data: { itemType: "bookSection", title: "Introduction", date: "2019", creators: [{ creatorType: "author", firstName: "Cy", lastName: "Placeholder" }] } });
  const mine = { itemType: "bookSection", title: "Introduction", date: "2019", creators: ITEM.creators };
  assert.equal((await ask({ do: "create", key: "STRAY001", item: mine })).body.existing, false);
});

test("it files only under the entry that was shown", async () => {
  reset({ action: "attach", sure: false, reasons: [], target: { key: "ENTRY001", title: "Notes", authors: [] }, options: [] });
  items.set("ENTRY001", { version: 1, data: { itemType: "book", title: "Notes" } });
  assert.equal((await ask({ do: "attach", key: "STRAY001", target: "ENTRY002" })).status, 409);
  assert.deepEqual(writes, []);
  assert.equal((await ask({ do: "attach", key: "STRAY001", target: "ENTRY001" })).body.under, "Notes");
});

test("only a second copy can go to the bin", async () => {
  reset();
  assert.equal((await ask({ do: "bin", key: "STRAY001" })).status, 400);
  assert.deepEqual(writes, []);
  reset({ action: "duplicate", sure: false, reasons: [], target: { key: "ENTRY001", title: "Notes", authors: [] }, copyOf: "OTHERPDF", options: [] });
  items.set("OTHERPDF", { version: 1, data: { itemType: "attachment", parentItem: "ENTRY001", md5: "aaa" } });
  assert.equal((await ask({ do: "bin", key: "STRAY001", target: "ENTRY001" })).body.state, "binned");
  assert.equal(items.get("STRAY001")!.data.deleted, 1);
});

test("a PDF filed by hand in Zotero meanwhile leaves the list", async () => {
  reset();
  items.get("STRAY001")!.data.parentItem = "ENTRY009";
  const r = await ask({ do: "create", key: "STRAY001", item: ITEM });
  assert.deepEqual([r.status, r.body.gone], [409, true]);
  assert.equal((await ask()).body.strays.length, 0);
});

test("the setting is off until the owner turns it on; writes need the passcode; bad input is refused", async () => {
  reset();
  assert.equal((await ask()).body.auto, false);
  await ask({ do: "auto", on: true });
  assert.equal((await ask()).body.auto, true);
  assert.equal((await ask({ do: "find", text: "notes" })).body.records[0].title, "Notes");
  for (const body of [{ do: "auto" }, { do: "create", key: "../x", item: ITEM }, { do: "create", key: "STRAY001", item: { itemType: "attachment", title: "x" } }, { do: "delete", key: "STRAY001" }]) {
    assert.equal((await ask(body)).status, 400, JSON.stringify(body));
  }
  process.env.SYNC_PASSCODE = "secret";
  try {
    const r = await ask({ do: "create", key: "STRAY001", item: ITEM });
    assert.deepEqual([r.status, r.body.passcodeRequired], [401, true]);
    assert.deepEqual(writes, []);
  } finally {
    delete process.env.SYNC_PASSCODE;
  }
});

test("authors as typed", () => {
  const two = parseAuthors("Ada B. Example; Sample, Ben");
  assert.deepEqual(two.map((c) => c.lastName), ["Example", "Sample"]);
  assert.equal(typedAuthors(two), "Ada B. Example; Ben Sample");
  assert.equal(byline(["A", "B", "C"], 2019), "A et al., 2019");
});

test("checking one paper keeps the PDF it was converted from, when a second is filed under its entry", async () => {
  const { default: resync } = await import("../api/_routes/zotero-resync.js");
  reset();
  items.set("ENTRY001", { version: 1, data: { ...ITEM } });
  items.get("STRAY001")!.data.parentItem = "ENTRY001";
  items.set("INUSE001", { version: 1, data: { itemType: "attachment", contentType: "application/pdf", parentItem: "ENTRY001", md5: "bbb" } });
  const rec = { id: "used2019", title: ITEM.title, zotero_item_key: "ENTRY001", zotero_pdf_key: "INUSE001", zotero_pdf_synced: true, zotero_status: "in_zotero_pdf", markdown_path: "_markdown/used.md" };
  turso.db.exec("DROP TABLE IF EXISTS papers; CREATE TABLE papers (id TEXT PRIMARY KEY, data TEXT, zotero_status TEXT, zotero_item_key TEXT, zotero_pdf_key TEXT, updated_at TEXT)");
  turso.db.prepare("INSERT INTO papers (id, data) VALUES (?, ?)").run(rec.id, JSON.stringify(rec));
  const out = { status: 0, body: null as any };
  const res = { setHeader() {}, getHeader() {}, status: (code: number) => ((out.status = code), { json: (b: unknown) => ((out.body = b), undefined) }) };
  await resync({ method: "POST", body: { paperId: rec.id, title: ITEM.title, zoteroItemKey: "ENTRY001" }, headers: {}, query: {} } as never, res as never);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.zotero.zoteroPdfKey, "INUSE001");
  assert.equal(JSON.parse(String(turso.db.prepare("SELECT data FROM papers").get()!.data)).zotero_pdf_key, "INUSE001");
});
