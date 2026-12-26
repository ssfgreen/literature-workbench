// What `lit zotero push-highlights` and `push-notes` leave out: highlights the owner's own Zotero
// highlight already covers, and planning notes.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
process.env.TURSO_DATABASE_URL = "file:.lit/lit.sqlite";
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = "4242";

// A small writable Zotero: one PDF, its annotations, and creation of more.
const own = (key: string, text: string, color: string, comment = "") => ({
  key,
  version: 1,
  data: { itemType: "annotation", annotationType: "highlight", annotationText: text, annotationComment: comment, annotationColor: color, annotationPageLabel: "1205", annotationPosition: '{"pageIndex":0,"rects":[]}', tags: [] as Array<{ tag: string }> },
});
let annotations = [own("OWNAAAA1", "We ran a study with 16 employees, and it went well", "#aaaaaa")];
const writes: string[] = [];
const server = http.createServer((req, res) => {
  const send = (body: unknown) => {
    res.writeHead(200, { "Content-Type": "application/json", "Last-Modified-Version": "5" });
    res.end(JSON.stringify(body));
  };
  const url = req.url ?? "";
  if (req.method !== "GET") writes.push(`${req.method} ${url}`);
  if (url.startsWith("/keys/")) return send({ userID: 4242, access: { user: { write: true } } });
  if (url.includes("/children")) return send(annotations);
  if (url.endsWith("/file")) return res.end("%PDF-" + " ".repeat(2000));
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const made = { key: `MADE000${annotations.length}`, version: 5, data: JSON.parse(body)[0] };
    annotations.push(made);
    send({ successful: { "0": made } });
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());
process.env.ZOTERO_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const locator = path.join(dir, "locator.mjs");
fs.writeFileSync(
  locator,
  `import fs from "node:fs"; const r = JSON.parse(fs.readFileSync(process.argv[2]));
   console.log(JSON.stringify(r.quotes.map((q) => ({ id: q.id, found: true, page_index: 0, page_label: "1", rects: [[0,0,1,1]], sort_index: "0" }))));`
);
process.env.LIT_QUOTE_LOCATOR = `node ${locator}`;
fs.mkdirSync(path.join(dir, ".lit"), { recursive: true });
writePapers(dir, [paper("a2024", { zotero_pdf_key: "PDFAAAA1" })]);

const { CREATE_TABLE, coveredBy, runPushHighlights } = await import("../src/zoteroHighlights.ts");
const { ownNote } = await import("../src/zoteroNotes.ts");
const { openDb } = await import("../src/db.ts");

test("a highlight is covered only by the owner's own, same colour, whole text and comment", () => {
  const r = { quote: "study with 16  employees", colour: "grey", comment: null };
  assert.equal(coveredBy(r, annotations)?.key, "OWNAAAA1");
  assert.equal(coveredBy({ ...r, colour: "green" }, annotations), null);
  assert.equal(coveredBy({ ...r, comment: "?!" }, annotations), null);
  assert.equal(coveredBy({ ...r, comment: "Small" }, [own("B", "study with 16 employees", "#aaaaaa", "Small ")])?.key, "B");
  assert.equal(coveredBy({ ...r, quote: "study with 16 employees and managers" }, annotations), null);
  assert.equal(coveredBy({ ...r, quote: "tudy with 16" }, annotations), null, "whole words only");
  const ours = own("C", "study with 16 employees", "#aaaaaa");
  ours.data.tags = [{ tag: "lit-abstract" }];
  assert.equal(coveredBy(r, [ours]), null, "a copy this command made is not the owner's");
});

test("covered highlights are left out, the rest are copied once, and one no longer covered is copied", async () => {
  const db = openDb();
  await db.execute(CREATE_TABLE);
  for (const [id, quote, colour] of [["covered-1", "study with 16 employees", "grey"], ["another-1", "it went well", "yellow"]]) {
    await db.execute(`INSERT INTO abstract_highlights (id, paper_id, start, "end", quote, colour, created_at, updated_at) VALUES (?, 'a2024', 0, 9, ?, ?, '2026-01-01', '2026-01-01')`, [id, quote, colour]);
  }
  const status = async () => (await db.execute("SELECT id, zotero_status, zotero_key FROM abstract_highlights ORDER BY id")).rows.map((r) => [...r].map(String));

  const first = await runPushHighlights();
  assert.equal(first.created, 1);
  assert.deepEqual(first.skipped, { covered: 1 });
  assert.deepEqual(await status(), [["another-1", "synced", "MADE0001"], ["covered-1", "covered", "null"]]);
  assert.equal((annotations[1].data as { annotationPageLabel: string }).annotationPageLabel, "1205", "labelled as Zotero labels the page");

  assert.equal((await runPushHighlights()).created, 0);
  assert.equal(writes.length, 1);

  annotations = annotations.filter((a) => a.key !== "OWNAAAA1");
  assert.equal((await runPushHighlights()).created, 1);
  assert.equal((await status())[1][1], "synced");
});

test("only what the owner wrote is taken from a Reading list note", () => {
  assert.equal(ownNote("[Thesis T4.1 · Read in full] A taxonomy."), "");
  assert.equal(ownNote("Step 3, reliance anchor (36). Explanations."), "");
  assert.equal(ownNote("[B1 · Skim] Overview.\n\nMy own thought.\n\nAnd more."), "My own thought.\n\nAnd more.");
  assert.equal(ownNote(" Citation for workload problem.\n\nGreat. "), "Citation for workload problem.\n\nGreat.");
  assert.equal(ownNote(null), "");
});
