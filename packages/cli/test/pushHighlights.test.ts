// End to end: `lit zotero push-highlights` against the in-memory Turso stand-in and a small stub of
// Zotero's write API. The PDF locator is replaced (LIT_QUOTE_LOCATOR) by a stub that places every quote
// on page 2 unless it contains "absent", so no Python is needed. No live Zotero calls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const dir = setupRepo();
const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;

// Zotero: a library of items, writes recorded.
const items = new Map<string, { version: number; data: Record<string, any> }>();
const calls: string[] = [];
let libraryVersion = 100;
let readOnly = false;
let keyAccess: unknown = null;
const zotero = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    calls.push(`${req.method} ${url.pathname}`);
    const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(json === undefined ? "" : JSON.stringify(json));
    };
    if (url.pathname === "/keys/current") return send(200, { userID: 1, username: "sam", ...(keyAccess ? { access: keyAccess } : {}) });
    const kids = url.pathname.match(/^\/users\/1\/items\/(\w+)\/children$/);
    if (kids) {
      const tag = url.searchParams.get("tag");
      return send(
        200,
        [...items].filter(([, it]) => it.data.parentItem === kids[1] && (!tag || it.data.tags?.some((t: any) => t.tag === tag))).map(([key, it]) => ({ key, version: it.version, data: it.data }))
      );
    }
    if (url.pathname.endsWith("/file")) {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      return res.end(Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(2048, 32)]));
    }
    if (readOnly && req.method !== "GET") return send(403, "Write access denied");
    const m = url.pathname.match(/^\/users\/1\/items(?:\/(\w+))?$/);
    if (!m) return send(404);
    const key = m[1];
    if (req.method === "POST" && !key) {
      const [item] = JSON.parse(body);
      const k = `ANN${String(items.size + 1).padStart(5, "0")}`;
      libraryVersion++;
      items.set(k, { version: libraryVersion, data: item });
      return send(200, { successful: { "0": { key: k, version: libraryVersion } }, success: { "0": k }, failed: {} }, { "Last-Modified-Version": String(libraryVersion) });
    }
    const it = key ? items.get(key) : undefined;
    if (!it) return send(404);
    const want = Number(req.headers["if-unmodified-since-version"]);
    if (req.method === "GET") return send(200, { key, version: it.version, data: it.data }, { "Last-Modified-Version": String(it.version) });
    if (want && want !== it.version) return send(412);
    libraryVersion++;
    if (req.method === "PATCH") {
      Object.assign(it.data, JSON.parse(body));
      it.version = libraryVersion;
      return send(204, undefined, { "Last-Modified-Version": String(libraryVersion) });
    }
    if (req.method === "DELETE") {
      items.delete(key!);
      return send(204, undefined, { "Last-Modified-Version": String(libraryVersion) });
    }
    send(405);
  });
});
await new Promise<void>((r) => zotero.listen(0, "127.0.0.1", r));
const port = (zotero.address() as { port: number }).port;
process.env.ZOTERO_API_BASE = `http://127.0.0.1:${port}`;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = "1";
process.env.ZOTERO_DATA_DIR = path.join(dir, "no-zotero-here");

const stub = path.join(dir, "locator.mjs");
fs.writeFileSync(
  stub,
  `import fs from "node:fs";
const req = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
console.log(JSON.stringify(req.quotes.map((q) => q.quote.includes("absent")
  ? { id: q.id, found: false, reason: "not_found" }
  : { id: q.id, found: true, page_index: 1, page_label: "2", rects: [[72, 700, 300, 712]], sort_index: "00001|000010|00090", score: 1 })));`
);
process.env.LIT_QUOTE_LOCATOR = `${process.execPath} ${stub}`;
after(async () => {
  zotero.close();
  await turso.close();
});

writePapers(dir, [paper("withpdf2024", { zotero_item_key: "ITEM0001", zotero_pdf_key: "PDF00001" }), paper("nopdf2023")]);
fs.writeFileSync(path.join(dir, "data/screening_log.jsonl"), JSON.stringify({ id: "scr-abc", title: "A record", zotero_pdf_key: "PDF00002" }) + "\n");

const { runPushHighlights, CREATE_TABLE } = await import("../src/zoteroHighlights.ts");
turso.db.exec(CREATE_TABLE);
const insert = (id: string, paperId: string, quote: string, colour = "yellow", comment: string | null = null, at = "2026-12-07T10:00:00.000Z") =>
  turso.db
    .prepare(`INSERT INTO abstract_highlights (id, paper_id, start, "end", quote, colour, comment, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)`)
    .run(id, paperId, quote.length, quote, colour, comment, at, at);
const row = (id: string) => turso.db.prepare("SELECT * FROM abstract_highlights WHERE id = ?").get(id) as Record<string, any> | undefined;

test("a first run creates placed annotations and records what it could not place", async () => {
  insert("h-claim-0001", "withpdf2024", "Offloading helps.", "yellow");
  insert("h-link-00001", "withpdf2024", "As Risko argues.", "blue", "Risko & Gilbert 2016");
  insert("h-absent-001", "withpdf2024", "An absent sentence.", "red");
  insert("h-nopdf-0001", "nopdf2023", "No PDF here.", "grey");
  insert("h-screen-001", "scr-abc", "A screening record.", "orange");

  const res = await runPushHighlights();
  assert.equal(res.created, 3);
  assert.deepEqual(res.skipped, { not_found: 1, no_pdf: 1 });
  const link = row("h-link-00001")!;
  assert.equal(link.zotero_status, "synced");
  assert.equal(link.zotero_synced_at, link.updated_at);
  const made = items.get(link.zotero_key)!.data;
  assert.equal(made.parentItem, "PDF00001");
  assert.equal(made.annotationColor, "#2ea8e5");
  assert.equal(made.annotationComment, "Risko & Gilbert 2016");
  assert.equal(made.annotationPageLabel, "2");
  assert.deepEqual(JSON.parse(made.annotationPosition), { pageIndex: 1, rects: [[72, 700, 300, 712]] });
  assert.deepEqual(made.tags, [{ tag: "lit-abstract" }]);
  assert.equal(items.get(row("h-screen-001")!.zotero_key)!.data.parentItem, "PDF00002");
  assert.equal(row("h-absent-001")!.zotero_status, "not_found");
  assert.equal(row("h-nopdf-0001")!.zotero_status, "no_pdf");
  assert.equal(row("h-nopdf-0001")!.zotero_synced_at, null, "a paper with no PDF is tried again");
});

test("a second run with nothing changed writes nothing; a recolour or comment is patched without reading the PDF", async () => {
  calls.length = 0;
  const quiet = await runPushHighlights();
  assert.equal(quiet.created + quiet.updated, 0);
  assert.ok(!calls.some((c) => c.startsWith("POST") || c.startsWith("PATCH") || c.endsWith("/file")));

  turso.db.prepare("UPDATE abstract_highlights SET colour = 'green', comment = 'quotable', updated_at = '2026-12-07T11:00:00.000Z' WHERE id = 'h-claim-0001'").run();
  calls.length = 0;
  const res = await runPushHighlights();
  assert.equal(res.updated, 1);
  assert.ok(!calls.some((c) => c.endsWith("/file")), "no PDF download for a colour change");
  const r = row("h-claim-0001")!;
  assert.equal(items.get(r.zotero_key)!.data.annotationColor, "#5fb236");
  assert.equal(items.get(r.zotero_key)!.data.annotationComment, "quotable");
  assert.equal(r.zotero_synced_at, "2026-12-07T11:00:00.000Z");
});

test("an annotation changed in Zotero is left alone and reported", async () => {
  const r = row("h-claim-0001")!;
  items.get(r.zotero_key)!.version = 999;
  turso.db.prepare("UPDATE abstract_highlights SET colour = 'red', updated_at = '2026-12-07T12:00:00.000Z' WHERE id = 'h-claim-0001'").run();
  const res = await runPushHighlights();
  assert.deepEqual(res.skipped.changed_in_zotero, 1);
  assert.equal(items.get(r.zotero_key)!.data.annotationColor, "#5fb236");
  assert.equal(row("h-claim-0001")!.zotero_status, "changed_in_zotero");
});

test("a highlight removed in the viewer is deleted from Zotero and then from the table", async () => {
  const key = row("h-link-00001")!.zotero_key;
  turso.db.prepare("UPDATE abstract_highlights SET deleted_at = '2026-12-07T12:30:00.000Z' WHERE id = 'h-link-00001'").run();
  const res = await runPushHighlights();
  assert.equal(res.deleted, 1);
  assert.equal(items.has(key), false);
  assert.equal(row("h-link-00001"), undefined);
});

test("a read-only key stops the run and changes nothing", async () => {
  insert("h-new-000001", "withpdf2024", "Another claim.", "yellow", null, "2026-12-07T13:00:00.000Z");
  readOnly = true;
  const res = await runPushHighlights();
  readOnly = false;
  assert.match(res.stopped ?? "", /write access/);
  assert.equal(row("h-new-000001")!.zotero_key, null);
});

test("--dry-run reports what it would do and writes nothing", async () => {
  calls.length = 0;
  const res = await runPushHighlights({ dryRun: true });
  assert.ok(res.details.some((d) => d.id === "h-new-000001" && d.outcome === "would_create"));
  assert.ok(!calls.some((c) => c.startsWith("POST") || c.startsWith("PATCH") || c.startsWith("DELETE")));
  assert.equal(row("h-new-000001")!.zotero_key, null);
});

test("an annotation an earlier run made but never recorded is taken over, not made twice", async () => {
  // As if a run created it in Zotero and then lost the answer.
  items.set("ANNLOST1", { version: 500, data: { itemType: "annotation", parentItem: "PDF00001", annotationText: "Lost answer.", tags: [{ tag: "lit-abstract" }] } });
  insert("h-lost-00001", "withpdf2024", "Lost answer.", "magenta", null, "2026-12-07T14:00:00.000Z");
  const res = await runPushHighlights({ paper: "withpdf2024" });
  assert.ok(res.details.some((d) => d.id === "h-lost-00001" && d.outcome === "found_again"));
  assert.equal([...items.values()].filter((it) => it.data.annotationText === "Lost answer.").length, 1, "not made twice");
  assert.equal(row("h-lost-00001")!.zotero_key, "ANNLOST1");
  assert.equal(items.get("ANNLOST1")!.data.annotationColor, "#e56eee");
});

test("a key without write access is found out before any PDF is read", async () => {
  insert("h-late-00001", "withpdf2024", "Late claim.", "yellow", null, "2026-12-07T15:00:00.000Z");
  keyAccess = { user: { library: true, write: false } };
  calls.length = 0;
  const res = await runPushHighlights();
  keyAccess = null;
  assert.match(res.stopped ?? "", /write access/);
  assert.ok(!calls.some((c) => c.endsWith("/file")));
});
