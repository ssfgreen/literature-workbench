// What `lit zotero push-highlights` does where the owner's own Zotero highlights overlap the viewer's (the
// most recent is kept), and what `push-notes` leaves out (planning notes).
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
  data: { dateModified: "2026-02-01T00:00:00Z", itemType: "annotation", annotationType: "highlight", annotationText: text, annotationComment: comment, annotationColor: color, annotationPageLabel: "1205", annotationPosition: '{"pageIndex":0,"rects":[[0,0,100,10]]}', tags: [] as Array<{ tag: string }> },
});
let annotations = [own("OWNAAAA1", "We ran a study with 16 employees, and it went well", "#aaaaaa")];
const writes: string[] = [];
let failDeletes = false;
/** Zotero does the delete, but the answer is lost. */
let loseDeletes = false;
const server = http.createServer((req, res) => {
  const send = (body: unknown) => {
    res.writeHead(200, { "Content-Type": "application/json", "Last-Modified-Version": "5" });
    res.end(JSON.stringify(body));
  };
  const url = req.url ?? "";
  if (req.method !== "GET") writes.push(`${req.method} ${url}`);
  if (url.startsWith("/keys/")) return send({ userID: 4242, access: { user: { write: true } } });
  if (url.includes("/children")) return send(annotations);
  if (url.includes("itemKey=")) return send([...annotations, { key: "PDFAAAA1", version: 1, data: {} }].filter((a) => url.includes(a.key)));
  if (url.endsWith("/file")) return res.end("%PDF-" + " ".repeat(2000));
  if (req.method === "DELETE" && loseDeletes) {
    annotations = annotations.filter((a) => !url.endsWith(a.key));
    return res.destroy();
  }
  if (req.method === "DELETE" && failDeletes) {
    res.writeHead(400);
    return res.end();
  }
  if (req.method === "DELETE") {
    annotations = annotations.filter((a) => !url.endsWith(a.key));
    res.writeHead(204, { "Last-Modified-Version": "6" });
    return res.end();
  }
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
   console.log(JSON.stringify(r.quotes.map((q) => ({ id: q.id, found: true, page_index: 0, page_label: "1", rects: [q.quote.includes("elsewhere") ? [0,50,60,60] : [0,0,60,10]], sort_index: "0" }))));`
);
process.env.LIT_QUOTE_LOCATOR = `node ${locator}`;
fs.mkdirSync(path.join(dir, ".lit"), { recursive: true });
writePapers(dir, [paper("a2024", { zotero_pdf_key: "PDFAAAA1" })]);
fs.writeFileSync(path.join(dir, "data/screening_log.jsonl"), JSON.stringify({ id: "scr-a", title: "Title of a2024", zotero_pdf_key: "PDFAAAA1" }) + "\n");

const { CREATE_TABLE, coveredBy, overlapOf, runPushHighlights } = await import("../src/zoteroHighlights.ts");
const { compileReadingNote, entryPapers, noteHtml, ownNote } = await import("../src/zoteroNotes.ts");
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
  for (const [id, quote, colour] of [["covered-1", "study with 16 employees", "grey"], ["another-1", "said elsewhere", "yellow"]]) {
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

test("where they overlap the most recent is kept, and an older one's comment moves to it", async () => {
  const db = openDb();
  const add = (id: string, quote: string, at: string) =>
    db.execute(`INSERT INTO abstract_highlights (id, paper_id, start, "end", quote, colour, comment, created_at, updated_at) VALUES (?, 'a2024', 0, 9, ?, 'green', 'New thought', ?, ?)`, [id, quote, at, at]);
  const reset = async () => {
    await db.execute("DELETE FROM abstract_highlights");
    annotations = [own("OWNBBBB1", "We ran a study with 16 employees", "#aaaaaa", "Old thought")];
  };

  await reset();
  await add("older-1", "study with 16 employees", "2026-01-01T00:00:00Z");
  const kept = await runPushHighlights();
  assert.deepEqual([kept.created, kept.replaced, kept.skipped.covered], [0, 0, 1]);
  assert.deepEqual(annotations.map((a) => a.key), ["OWNBBBB1"]);

  await reset();
  await add("newer-1", "study with 16 employees", "2026-03-01T00:00:00Z");
  assert.equal((await runPushHighlights({ dryRun: true })).replaced, 0);
  assert.equal(annotations.length, 1, "a dry run changes nothing");
  const out = await runPushHighlights();
  assert.deepEqual([out.created, out.replaced], [1, 1]);
  assert.deepEqual(annotations.map((a) => [a.data.annotationText, a.data.annotationComment]), [["study with 16 employees", "New thought\n\nOld thought"]]);
  const saved = (await db.execute("SELECT key, data FROM zotero_replaced")).rows;
  assert.equal(saved[0][0], "OWNBBBB1");
  assert.equal(JSON.parse(String(saved[0][1])).annotationComment, "Old thought");
  assert.equal((await runPushHighlights()).checked, 0);
});

test("a work highlighted on its screening record and again as a paper gets the most recent, with both comments", async () => {
  const db = openDb();
  await db.execute("DELETE FROM abstract_highlights");
  annotations = [];
  const add = (id: string, paperId: string, quote: string, comment: string, at: string) =>
    db.execute(`INSERT INTO abstract_highlights (id, paper_id, start, "end", quote, colour, comment, created_at, updated_at) VALUES (?, ?, 0, 9, ?, 'green', ?, ?, ?)`, [id, paperId, quote, comment, at, at]);
  await add("scr-one", "scr-a", "study with 16 employees", "What does this mean?", "2026-03-01T00:00:00.000Z");
  await add("scr-two", "scr-a", "said elsewhere", "Only here", "2026-03-01T00:00:00.000Z");
  await runPushHighlights();
  assert.equal(annotations.length, 2);
  await add("paper-one", "a2024", "study with 16 employees", "Sample", "2026-03-02T00:00:00.000Z");
  await runPushHighlights({ paper: "a2024" });
  assert.deepEqual(annotations.map((a) => a.data.annotationComment).sort(), ["Only here", "Sample\n\nWhat does this mean?"]);
  const before = writes.length;
  await runPushHighlights();
  assert.equal(writes.length, before, "a second run writes nothing");
  await db.execute("UPDATE abstract_highlights SET comment = 'Sample', updated_at = '2026-03-03T00:00:00.000Z' WHERE id = 'paper-one'");
  await runPushHighlights();
  assert.equal((await db.execute("SELECT comment FROM abstract_highlights WHERE id = 'paper-one'")).rows[0][0], "Sample", "a moved comment taken out stays out");
});

test("a replacement that could not be finished is finished by the next run", async () => {
  const db = openDb();
  await db.execute("DELETE FROM abstract_highlights");
  annotations = [own("OWNCCCC1", "We ran a study with 16 employees", "#aaaaaa")];
  await db.execute(`INSERT INTO abstract_highlights (id, paper_id, start, "end", quote, colour, created_at, updated_at) VALUES ('late-one', 'a2024', 0, 9, 'study with 16 employees', 'green', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`);
  failDeletes = true;
  const first = await runPushHighlights();
  failDeletes = false;
  assert.deepEqual([first.created, first.replaced, annotations.length], [1, 0, 2]);
  const second = await runPushHighlights();
  assert.deepEqual([second.created, second.updated, second.replaced, annotations.length], [0, 0, 1, 1]);
  assert.equal((await runPushHighlights()).checked, 0);
});

/** A run that made the newer highlight but could not remove the owner's older one. */
async function halfReplaced(comment = "") {
  const db = openDb();
  await db.execute("DELETE FROM abstract_highlights");
  await db.execute("DELETE FROM zotero_replaced");
  annotations = [own("OWNDDDD1", "We ran a study with 16 employees", "#aaaaaa", comment)];
  await db.execute(`INSERT INTO abstract_highlights (id, paper_id, start, "end", quote, colour, created_at, updated_at) VALUES ('new-one', 'a2024', 0, 9, 'study with 16 employees', 'green', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')`);
  failDeletes = true;
  await runPushHighlights();
  failDeletes = false;
  assert.equal(annotations.length, 2);
  return { db, saved: async () => (await db.execute("SELECT key, pending FROM zotero_replaced")).rows.map((r) => [String(r[0]), Number(r[1])]) };
}

test("the copy of a removed highlight is kept when the answer to its removal was lost", async () => {
  const { saved } = await halfReplaced();
  loseDeletes = true;
  await runPushHighlights();
  loseDeletes = false;
  assert.deepEqual([annotations.length, await saved()], [1, [["OWNDDDD1", 1]]]);
  await runPushHighlights();
  assert.deepEqual([annotations.length, await saved()], [1, [["OWNDDDD1", 0]]]);
});

test("the owner's highlight stays when the newer one was removed from Zotero, or lacks its comment there", async () => {
  await halfReplaced();
  annotations = annotations.filter((a) => a.key === "OWNDDDD1");
  assert.equal((await runPushHighlights()).replaced, 0);
  assert.equal(annotations.length, 1);

  await halfReplaced("Old thought");
  annotations[1].data.annotationComment = "Edited in Zotero";
  assert.equal((await runPushHighlights()).replaced, 0);
  assert.equal(annotations.length, 2);
});

test("the older record's copy is taken out by the next run when it could not be at first", async () => {
  const db = openDb();
  await db.execute("DELETE FROM abstract_highlights");
  annotations = [];
  const add = (id: string, paperId: string, at: string) =>
    db.execute(`INSERT INTO abstract_highlights (id, paper_id, start, "end", quote, colour, created_at, updated_at) VALUES (?, ?, 0, 9, 'study with 16 employees', 'green', ?, ?)`, [id, paperId, at, at]);
  await add("scr-old", "scr-a", "2026-03-01T00:00:00.000Z");
  await runPushHighlights();
  await add("paper-new", "a2024", "2026-03-02T00:00:00.000Z");
  failDeletes = true;
  await runPushHighlights();
  failDeletes = false;
  assert.equal(annotations.length, 2);
  await runPushHighlights();
  assert.equal(annotations.length, 1);
  const before = writes.length;
  await runPushHighlights();
  assert.equal(writes.length, before);
});

test("highlights that only touch do not overlap", () => {
  const at = (...rects: number[][]) => ({ pageIndex: 0, rects });
  assert.equal(overlapOf(at([0, 0, 50, 10]), at([52, 0, 90, 10])), 0);
  assert.equal(overlapOf(at([0, 0, 50, 10]), at([0, 9, 50, 19])), 0);
  assert.equal(overlapOf(at([0, 0, 50, 10]), at([40, 0, 90, 10])), 10);
});

test("only what the owner wrote is taken from a Reading list note", () => {
  assert.equal(ownNote("[Thesis T4.1 · Read in full] A taxonomy."), "");
  assert.equal(ownNote("\\[Discussion · Cite only\\] A taxonomy.\n\nMine."), "Mine.");
  assert.equal(ownNote("[T2A #17] Stand-in."), "");
  assert.equal(ownNote("[NEEDS ZOTERO PDF] NeurIPS."), "");
  assert.equal(ownNote("\\[p. 12\\] A good point."), "\\[p. 12\\] A good point.");
  assert.equal(ownNote("Step 3, reliance anchor (36). Explanations."), "");
  assert.equal(ownNote("[B1 · Skim] Overview.\n\nMy own thought.\n\nAnd more."), "My own thought.\n\nAnd more.");
  assert.equal(ownNote(" Citation for workload problem.\n\nGreat. "), "Citation for workload problem.\n\nGreat.");
  assert.equal(ownNote(null), "");
});

test("a paper's Reading list note and project notes make one note", () => {
  const dis = { project: "dis2027", note: "**Motivation** <u>key</u>" };
  assert.equal(compileReadingNote("", [dis]), dis.note);
  assert.equal(compileReadingNote("Mine", []), "Mine");
  assert.equal(compileReadingNote("Mine", [dis]), `## Reading list\n\nMine\n\n## DIS2027\n\n${dis.note}`);
  assert.equal(compileReadingNote("", []), "");
  assert.match(noteHtml(dis.note), /<strong>Motivation<\/strong> <u>key<\/u>/);
});

test("a project entry with its own id is matched to the paper by DOI, then by title", () => {
  const papers = [{ id: "a", title: "One title", doi: "10.1234/x1A" }, { id: "b", title: "Another: title" }];
  const got = entryPapers([{ id: "a" }, { id: "x", doi: "https://doi.org/10.1234/x1a" }, { id: "y", title: "Another title" }, { id: "z", title: "Review of Another title" }, { id: "n" }], papers);
  assert.deepEqual([...got], [["x", "a"], ["y", "b"]]);
});

test("a book held as two editions uses the Zotero item of the one that is linked", async () => {
  const { linkedEditions } = await import("../src/zotero.ts");
  const book = (id: string, title: string, author: string, key?: string) => paper(id, { title, authors: [author], zotero_item_key: key }) as never;
  const got = linkedEditions([
    book("first", "The Last Human Job: The Work of Connecting", "Allison J. Pugh"),
    book("second", "The Last Human Job: Seeing Each Other", "Allison J. Pugh", "ITEMBOOK"),
    book("review", "Review of The Last Human Job: The Work of Connecting", "Mary Blair-Loy"),
    book("other", "The Last Human Job: A Reply", "Ann Other"),
    book("plain", "The Last Human Job", "Allison J. Pugh"),
  ]);
  assert.deepEqual([...got].map(([id, p]) => [id, p.id]), [["first", "second"]]);
});
