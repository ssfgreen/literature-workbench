import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startZoteroStub, type StubLibrary } from "./helpers/zoteroStub.ts";

const dir = setupRepo();
const lib = fixture("library.json") as StubLibrary;
const stub = await startZoteroStub(lib);
process.env.ZOTERO_API_BASE = stub.url;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = lib.userId;
after(() => stub.close());
writePapers(dir, [
  paper("deep2024", { title: "Deep paper on offloading", zotero_key: "author2024deep", zotero_item_key: "ITEMAAAA", zotero_pdf_key: "PDFA0001" }),
  paper("skim2023", { title: "Skimmed paper", zotero_item_key: "ITEMBBBB", zotero_pdf_key: "PDFB0001" }),
  paper("tagged2020", { title: "Tagged deep without annotations", zotero_item_key: "ITEMEEEE" }),
]);

const { runZoteroSync } = await import("../src/zotero.ts");
const notes = await import("../src/notesRender.ts");

await runZoteroSync({ screenMissing: false, annotationsBackfill: true });
const file = path.join(dir, "notes/papers/deep2024.md");

test("render writes one file per paper with Zotero activity, in a fixed layout", () => {
  const res = notes.runNotesRender();
  assert.equal(res.written, 2);
  assert.ok(!fs.existsSync(path.join(dir, "notes/papers/tagged2020.md")), "no annotations or notes: no file");
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /^---\npaper_id: "deep2024"\ncitekey: "author2024deep"\ntitle: "Deep paper on offloading"\nread_depth: deep_read\nzotero_item_key: "ITEMAAAA"\ncolours:\n  purple: 1\n  yellow: 2\n  green: 2\n  red: 1\n  blue: 1\n  magenta: 1\n  orange: 1\n  grey: 1\ngenerated_sha256: [0-9a-f]{64}\n---\n/);
  assert.doesNotMatch(text, /20\d\d-\d\d-\d\dT/, "no timestamps");
  assert.match(text, /> Generated from Zotero: edit there, not here\./);
  assert.match(text, /## My notes\n\n### My take\n\nThe study uses/);
  assert.doesNotMatch(text, /Annotations\s*\(02\/12\/2026/, "generated note left out");
  assert.match(text, /- \*\*Open questions \(Magenta\)\*\*: 1 · \[p\. 4\]\(#ann-ANNA0004\)/);
  assert.match(text, /- \*\*Follow-ups \(Blue\)\*\*: 1 · \[p\. 3\]\(#ann-ANNA0003\)/);
  assert.match(text, /- \*\*Quotables \(Green\)\*\*: 2/);
  assert.match(text, /- \*\*Definitions \(Orange\)\*\*: 1/);
  assert.match(text, /- \*\*Disagreements \(Red\)\*\*: 1/);
  assert.match(text, /<a id="ann-ANNA0001"><\/a>\n## 1 Introduction \(p\. 2\)\n/);
  // Document order: the heading comes before the highlights that follow it, the supplement PDF last.
  const order = ["ANNA0001", "ANNA0002", "ANNA0003", "ANNA0009", "ANNA0010", "ANNA0004", "ANNA0005", "ANNA0006", "ANNA0008", "ANNA0007"].map((k) => text.indexOf(`id="ann-${k}"`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(text, /> \[!blue\] Blue · citation to other work · p\. 3\n> as shown by Smith \(2020\)\n>\n> \*\*Comment:\*\* Follow up Smith 2020/);
  assert.match(text, /> \[!grey\] Grey · other · p\. 4\n> \*\[ink annotation\]\*/);
  assert.match(text, /> \[!yellow\] Yellow · important author claim · p\. 3\n> Margin text box/);
  assert.equal(notes.verifyGeneratedFile(text), "ok");
});

test("unchanged input gives byte-identical output", () => {
  const before = fs.readFileSync(file);
  const res = notes.runNotesRender();
  assert.equal(res.written, 0);
  assert.equal(res.unchanged, 2);
  assert.ok(before.equals(fs.readFileSync(file)));
  assert.equal(notes.renderAll().get("deep2024.md"), before.toString("utf8"));
});

test("hand edits are detected and never overwritten without --force", () => {
  fs.appendFileSync(file, "\nMy own thought typed here.\n");
  assert.equal(notes.verifyGeneratedFile(fs.readFileSync(file, "utf8")), "edited");
  const check = notes.runNotesCheck();
  assert.deepEqual(check.edited, ["deep2024.md"]);
  fs.writeFileSync(path.join(dir, "notes/papers/handwritten.md"), "# Notes I wrote\n");
  assert.deepEqual(notes.runNotesCheck().foreign, ["handwritten.md"]);
  const res = notes.runNotesRender();
  assert.equal(res.refused.length, 2);
  assert.match(fs.readFileSync(file, "utf8"), /My own thought/, "the edit is kept");
  fs.rmSync(path.join(dir, "notes/papers/handwritten.md"));
  const forced = notes.runNotesRender({ force: true });
  assert.equal(forced.written, 1);
  assert.deepEqual(notes.runNotesCheck({ fresh: true }), { files: 2, edited: [], foreign: [], stale: [], missing: [] });
});

test("check --fresh reports files that no longer match the data", () => {
  const p = path.join(dir, "data/zotero_annotations.jsonl");
  const lines = fs.readFileSync(p, "utf8").trim().split("\n").filter((l) => !l.includes('"ANNA0004"'));
  fs.writeFileSync(p, lines.join("\n") + "\n");
  assert.deepEqual(notes.runNotesCheck({ fresh: true }).stale, ["deep2024.md"]);
  assert.deepEqual(notes.runNotesCheck().edited, [], "a stale file is still an untouched generated file");
});

test("render writes nothing without the annotation watermark", async () => {
  const { clearZoteroAnnotationState } = await import("../src/zoteroSyncState.ts");
  const before = fs.readFileSync(file, "utf8");
  clearZoteroAnnotationState();
  const res = notes.runNotesRender();
  assert.match(res.skipped ?? "", /annotations-backfill/);
  assert.equal(res.written + res.removed, 0);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});
