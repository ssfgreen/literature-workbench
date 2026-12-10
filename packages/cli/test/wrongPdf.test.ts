import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
const { hasWrongPdf } = await import("@lit-workbench/core/schema");
const { exportFetchQueue } = await import("../src/export.ts");
const { registerConvertedMarkdowns } = await import("../src/zotero.ts");
const { loadPapers } = await import("../src/store.ts");

const marker = { zotero_pdf_key: "BADPDF01", reason: "attachment is the ELEPHANT preprint", at: "2026-12-03" };
const science = paper("cheng2026sycophantic", {
  title: "Sycophantic AI decreases prosocial intentions and promotes dependence",
  zotero_status: "in_zotero_pdf",
  zotero_pdf_key: "BADPDF01",
  pdf_filename: "Cheng - 2026 - Sycophantic AI decreases prosocial intentions.pdf",
  wrong_pdf: marker,
});
const other = paper("other2024", { zotero_status: "in_zotero_pdf", zotero_pdf_key: "GOOD0001" });

test("the marker applies only while it names the current attachment", () => {
  assert.equal(hasWrongPdf({ wrong_pdf: marker, zotero_pdf_key: "BADPDF01" }), true);
  assert.equal(hasWrongPdf({ wrong_pdf: marker, zotero_pdf_key: "NEWPDF02" }), false);
  assert.equal(hasWrongPdf({ zotero_pdf_key: "BADPDF01" }), false);
});

test("the fetch queue lists a wrong attachment under to-fetch with the reason, not under export from Zotero", () => {
  writePapers(dir, [science, other]);
  const r = exportFetchQueue();
  assert.equal(r.in_zotero_export, 1);
  const md = fs.readFileSync(path.join(dir, "research/fetch_queue.md"), "utf8");
  const [exportPart, fetchPart] = md.split("## 2.");
  assert.doesNotMatch(exportPart, /Sycophantic AI/);
  assert.match(fetchPart, /Sycophantic AI .*Zotero PDF BADPDF01 is a different work: attachment is the ELEPHANT preprint/);
});

test("a converted file is not attached to a paper whose attachment is marked wrong", () => {
  writePapers(dir, [science]);
  fs.mkdirSync(path.join(dir, "_markdown"), { recursive: true });
  fs.writeFileSync(path.join(dir, "_markdown/Cheng - 2026 - Sycophantic AI decreases prosocial intentions.md"), "# x\n");
  assert.equal(registerConvertedMarkdowns().linked, 0);
  writePapers(dir, [{ ...science, zotero_pdf_key: "NEWPDF02" }]);
  assert.deepEqual(registerConvertedMarkdowns().linkedIds, ["cheng2026sycophantic"]);
  assert.equal(loadPapers()[0].markdown_path, "_markdown/Cheng - 2026 - Sycophantic AI decreases prosocial intentions.md");
});
