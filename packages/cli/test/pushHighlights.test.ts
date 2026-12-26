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
/** Runs once, just before the next PATCH is answered. */
let beforePatch: (() => void) | null = null;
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
    if (req.method === "GET" && !key) {
      const want = (url.searchParams.get("itemKey") ?? "").split(",");
      return send(200, want.filter((k) => items.has(k)).map((k) => ({ key: k, version: items.get(k)!.version, data: items.get(k)!.data })), { "Total-Results": String(want.length) });
    }
    const it = key ? items.get(key) : undefined;
    if (!it) return send(404);
    const want = Number(req.headers["if-unmodified-since-version"]);
    if (req.method === "GET") return send(200, { key, version: it.version, data: it.data }, { "Last-Modified-Version": String(it.version) });
    if (req.method === "PATCH" && beforePatch) {
      beforePatch();
      beforePatch = null;
    }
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

/** An edit the owner makes in Zotero. */
const editInZotero = (id: string, change: Record<string, unknown>, at: string) => {
  const it = items.get(row(id)!.zotero_key)!;
  it.version = ++libraryVersion;
  Object.assign(it.data, change, { dateModified: at });
};
const editHere = (id: string, sets: string, at: string) => turso.db.prepare(`UPDATE abstract_highlights SET ${sets}, updated_at = ? WHERE id = ?`).run(at, id);
const kept = (id: string) =>
  (turso.db.prepare("SELECT side, data FROM zotero_overwritten WHERE item_id = ? ORDER BY id").all(id) as Array<{ side: string; data: string }>).map((r) => [r.side, JSON.parse(r.data)] as const);

test("a comment or colour changed in Zotero comes into the viewer, and what it replaces is kept", async () => {
  editInZotero("h-claim-0001", { annotationComment: "Said in Zotero", annotationColor: "#ff6666" }, "2026-12-12T10:00:00Z");
  calls.length = 0;
  assert.equal((await runPushHighlights({ dryRun: true })).pulled, 1);
  assert.notEqual(row("h-claim-0001")!.comment, "Said in Zotero", "a dry run changes nothing");
  const res = await runPushHighlights();
  assert.deepEqual([res.pulled, res.updated], [1, 0]);
  const r = row("h-claim-0001")!;
  assert.deepEqual([r.comment, r.colour, r.updated_at, r.zotero_status, r.zotero_synced_at], ["Said in Zotero", "red", "2026-12-12T10:00:00.000Z", "synced", r.updated_at]);
  assert.deepEqual(kept("h-claim-0001").map(([side]) => side), ["zotero", "viewer"], "what came in is kept too");
  assert.equal((await runPushHighlights()).pulled, 0);
  assert.deepEqual(calls.filter((c) => !c.startsWith("GET")), []);
});

test("changed on both sides: different fields are both kept, and for one field the later edit wins", async () => {
  editInZotero("h-claim-0001", { annotationColor: "#5fb236" }, "2026-12-13T10:00:00Z");
  editHere("h-claim-0001", "comment = 'Said here'", "2026-12-13T09:00:00.000Z");
  await runPushHighlights();
  const both = () => {
    const r = row("h-claim-0001")!;
    const d = items.get(r.zotero_key)!.data;
    return [r.colour, r.comment, d.annotationColor, d.annotationComment];
  };
  assert.deepEqual(both(), ["green", "Said here", "#5fb236", "Said here"]);

  editInZotero("h-claim-0001", { annotationComment: "Earlier, in Zotero" }, "2026-12-14T10:00:00Z");
  editHere("h-claim-0001", "comment = 'Later, here'", "2026-12-14T11:00:00.000Z");
  await runPushHighlights();
  assert.deepEqual(both().slice(1), ["Later, here", "#5fb236", "Later, here"]);
  assert.equal(kept("h-claim-0001").at(-1)![1].annotationComment, "Earlier, in Zotero");

  editHere("h-claim-0001", "comment = 'Earlier, here'", "2026-12-15T10:00:00.000Z");
  editInZotero("h-claim-0001", { annotationComment: "Later, in Zotero" }, "2026-12-15T11:00:00Z");
  await runPushHighlights();
  assert.deepEqual(both().slice(1), ["Later, in Zotero", "#5fb236", "Later, in Zotero"]);
  assert.equal(kept("h-claim-0001").at(-1)![1].comment, "Earlier, here");
});

test("a change in Zotero to something else (a tag) does not undo an edit made here before it", async () => {
  editHere("h-claim-0001", "comment = 'Mine'", "2026-12-16T10:00:00.000Z");
  editInZotero("h-claim-0001", { tags: [{ tag: "lit-abstract" }, { tag: "x" }] }, "2026-12-16T11:00:00Z");
  const res = await runPushHighlights();
  assert.deepEqual([res.pulled, res.updated], [0, 1]);
  assert.equal(items.get(row("h-claim-0001")!.zotero_key)!.data.annotationComment, "Mine");
});

test("copied before the common state was kept: a quiet run records it, and without it an empty comment in Zotero takes nothing away", async () => {
  turso.db.exec("UPDATE abstract_highlights SET zotero_pushed = NULL");
  await runPushHighlights();
  assert.deepEqual(JSON.parse(row("h-claim-0001")!.zotero_pushed), { colour: "green", comment: "Mine" });

  editHere("h-link-00001", "comment = 'Typed here', zotero_pushed = NULL", "2026-12-16T10:00:00.000Z");
  editInZotero("h-link-00001", { annotationComment: "", annotationColor: "#5fb236" }, "2026-12-16T11:00:00Z");
  await runPushHighlights();
  assert.deepEqual([row("h-link-00001")!.comment, row("h-link-00001")!.colour], ["Typed here", "green"]);
  assert.equal(items.get(row("h-link-00001")!.zotero_key)!.data.annotationComment, "Typed here");

  // Left as changed_in_zotero by an earlier version, with the later edit here.
  editHere("h-link-00001", "comment = 'Later here', zotero_pushed = NULL, zotero_status = 'changed_in_zotero', zotero_synced_at = '2026-12-17T11:00:00.000Z'", "2026-12-17T11:00:00.000Z");
  editInZotero("h-link-00001", { annotationComment: "Earlier there" }, "2026-12-17T10:00:00Z");
  await runPushHighlights();
  assert.equal(row("h-link-00001")!.comment, "Later here");
  assert.equal(items.get(row("h-link-00001")!.zotero_key)!.data.annotationComment, "Later here");
});

test("removed here after an edit in Zotero that never came in: removed, with that edit kept", async () => {
  insert("h-lost-00001", "withpdf2024", "Removed later.", "yellow");
  await runPushHighlights();
  editInZotero("h-lost-00001", { annotationComment: "Never seen here" }, "2026-12-18T10:00:00Z");
  editHere("h-lost-00001", "deleted_at = '2026-12-18T11:00:00.000Z'", "2026-12-18T11:00:00.000Z");
  await runPushHighlights();
  assert.equal(row("h-lost-00001"), undefined);
  assert.equal(kept("h-lost-00001").at(-1)![1].annotationComment, "Never seen here");
});

test("an edit from a computer whose clock is ahead does not hide later edits made here", async () => {
  editInZotero("h-link-00001", { annotationComment: "From the future" }, "2036-01-01T00:00:00Z");
  await runPushHighlights();
  assert.equal(row("h-link-00001")!.comment, "From the future");
  assert.ok(Date.parse(row("h-link-00001")!.updated_at) <= Date.now());
});

test("an annotation gone from a PDF the paper no longer has is made again on the new one, not deleted here", async () => {
  items.set("PDF00001", { version: 1, data: {} });
  insert("h-move-00001", "withpdf2024", "Moved with the paper.", "yellow");
  await runPushHighlights();
  items.delete(row("h-move-00001")!.zotero_key);
  writePapers(dir, [paper("withpdf2024", { zotero_item_key: "ITEM0001", zotero_pdf_key: "PDF00009" }), paper("nopdf2023")]);
  await runPushHighlights();
  assert.equal(items.get(row("h-move-00001")!.zotero_key)!.data.parentItem, "PDF00009");
  writePapers(dir, [paper("withpdf2024", { zotero_item_key: "ITEM0001", zotero_pdf_key: "PDF00001" }), paper("nopdf2023")]);
  await runPushHighlights();
  turso.db.exec("DELETE FROM abstract_highlights WHERE id = 'h-move-00001'");
});

test("a highlight deleted in Zotero is deleted here, unless its PDF went too or it was edited here since", async () => {
  items.set("PDF00001", { version: 1, data: {} });
  insert("h-gone-00001", "withpdf2024", "Taken out in Zotero.", "yellow", "A thought");
  await runPushHighlights();
  const take = () => items.delete(row("h-gone-00001")!.zotero_key);

  items.get("PDF00001")!.data.deleted = 1;
  const saved = items.get(row("h-gone-00001")!.zotero_key)!;
  take();
  await runPushHighlights();
  assert.ok(row("h-gone-00001"), "the PDF is in the bin: kept here");
  delete items.get("PDF00001")!.data.deleted;

  items.set(row("h-gone-00001")!.zotero_key, saved);
  take();
  editHere("h-gone-00001", "comment = 'A second thought'", "2026-12-17T10:00:00.000Z");
  assert.equal((await runPushHighlights()).created, 1);
  assert.equal(items.get(row("h-gone-00001")!.zotero_key)!.data.annotationComment, "A second thought", "edited here: made again");

  items.get(row("h-gone-00001")!.zotero_key)!.data.deleted = 1;
  const res = await runPushHighlights();
  assert.deepEqual([res.pulled, res.created], [1, 0]);
  assert.equal(row("h-gone-00001"), undefined);
  assert.equal(kept("h-gone-00001").at(-1)![1].comment, "A second thought");
});

test("a great many gone from Zotero at once are not taken as deleted", async () => {
  for (let i = 10; i < 40; i++) insert(`h-many-000${i}`, "withpdf2024", `Sentence number ${i}.`);
  await runPushHighlights();
  const keys = Array.from({ length: 30 }, (_, i) => row(`h-many-000${i + 10}`)!.zotero_key);
  const held = keys.map((k) => [k, items.get(k)!] as const);
  for (const k of keys) items.delete(k);
  const res = await runPushHighlights();
  assert.equal(res.pulled, 0);
  assert.match(res.details[0].outcome, /30 of 33 copied highlights are gone/);
  assert.ok(row("h-many-00010"));
  for (const [k, it] of held) items.set(k, it);
  turso.db.exec("DELETE FROM abstract_highlights WHERE id LIKE 'h-many-%'");
});

test("removed here, then edited in Zotero after that: it comes back with the edit", async () => {
  insert("h-back-00001", "withpdf2024", "Brought back.", "yellow");
  await runPushHighlights();
  editHere("h-back-00001", "deleted_at = '2026-12-18T10:00:00.000Z'", "2026-12-18T10:00:00.000Z");
  editInZotero("h-back-00001", { annotationComment: "Worth keeping" }, "2026-12-18T11:00:00Z");
  await runPushHighlights();
  assert.deepEqual([row("h-back-00001")!.deleted_at, row("h-back-00001")!.comment], [null, "Worth keeping"]);
  turso.db.exec("DELETE FROM abstract_highlights WHERE id = 'h-back-00001'");
});

test("an annotation changed in Zotero between the reading and the write is left alone, and settled by the next run", async () => {
  editHere("h-claim-0001", "comment = 'Here, first'", "2026-12-19T10:00:00.000Z");
  beforePatch = () => editInZotero("h-claim-0001", { annotationComment: "In Zotero, second" }, "2026-12-19T11:00:00Z");
  assert.equal((await runPushHighlights()).skipped.changed_in_zotero, 1);
  assert.equal(row("h-claim-0001")!.zotero_status, "changed_in_zotero");
  await runPushHighlights();
  assert.deepEqual([row("h-claim-0001")!.comment, row("h-claim-0001")!.zotero_status], ["In Zotero, second", "synced"]);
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
