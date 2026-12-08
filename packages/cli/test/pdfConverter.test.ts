import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as mupdf from "mupdf";
import { setupRepo } from "./helpers/repo.ts";

const repoDir = setupRepo();
const {
  getPdfConverter,
  MupdfConverter,
  ExternalConverter,
} = await import("../src/pdf/converter.ts");
const {
  countPdfPagesMupdf,
  convertPdfToMarkdownMupdf,
  locateQuotesMupdf,
} = await import("../src/pdf/mupdfConverter.ts");
const { verifyQuotes } = await import("../src/sealed.ts");
const { extractAbstractFromMarkdown } = await import("../src/abstractExtract.ts");
const { paper, writePapers } = await import("./helpers/repo.ts");
const { startZoteroStub } = await import("./helpers/zoteroStub.ts");
const { runZoteroIngest } = await import("../src/zoteroIngest.ts");
const { loadPapers } = await import("../src/store.ts");

function buildTwoPageTestPdf(destPath: string): void {
  const doc = new mupdf.PDFDocument();
  const regular = doc.addSimpleFont(new mupdf.Font("Helvetica"), "Latin");
  const bold = doc.addSimpleFont(new mupdf.Font("Helvetica-Bold"), "Latin");
  const resources = doc.newDictionary();
  const fontDict = doc.newDictionary();
  fontDict.put("F1", regular);
  fontDict.put("F2", bold);
  resources.put("Font", fontDict);

  // Page 1: spanning 18pt heading + two-column 10pt body with a line-break hyphenated word
  const page1Stream = [
    "BT /F2 18 Tf 72 740 Td (1. Cognitive Offloading Study) Tj ET",
    "BT /F1 10 Tf 72 690 Td (Left column opening sentence with) Tj 0 -14 Td (a line-break hyphenated word hy-) Tj 0 -14 Td (phenation inside the paragraph.) Tj ET",
    "BT /F1 10 Tf 72 620 Td (Left column final paragraph here.) Tj ET",
    "BT /F1 10 Tf 320 690 Td (Right column opening sentence.) Tj 0 -14 Td (Right column second line with a) Tj 0 -14 Td (verbatim target quote for search.) Tj ET",
  ].join("\n");
  const p1 = doc.addPage([0, 0, 612, 792], 0, resources, page1Stream);
  doc.insertPage(-1, p1);

  // Page 2: 13pt subheading + 10pt body
  const page2Stream = [
    "BT /F2 13 Tf 72 730 Td (2. Experimental Results) Tj ET",
    "BT /F1 10 Tf 72 695 Td (Second page conclusion text appears clearly after the heading.) Tj ET",
  ].join("\n");
  const p2 = doc.addPage([0, 0, 612, 792], 0, resources, page2Stream);
  doc.insertPage(-1, p2);

  doc.setMetaData("info:Title", "Test Two-Column Paper");
  doc.setMetaData("info:Author", "Ada Lovelace");
  const bytes = doc.saveToBuffer("").asUint8Array();
  fs.writeFileSync(destPath, bytes);
  doc.destroy();
}

function buildOnePageAbstractPdf(destPath: string): void {
  const doc = new mupdf.PDFDocument();
  const regular = doc.addSimpleFont(new mupdf.Font("Helvetica"), "Latin");
  const bold = doc.addSimpleFont(new mupdf.Font("Helvetica-Bold"), "Latin");
  const resources = doc.newDictionary();
  const fontDict = doc.newDictionary();
  fontDict.put("F1", regular);
  fontDict.put("F2", bold);
  resources.put("Font", fontDict);

  const stream = [
    "BT /F2 16 Tf 72 730 Td (Human-AI Metacognition in Practice) Tj ET",
    "BT /F2 12 Tf 72 690 Td (Abstract) Tj ET",
    "BT /F1 10 Tf 72 670 Td (We investigate how university students calibrate reliance on large language models) Tj 0 -14 Td (during complex problem solving tasks across three longitudinal classroom sessions.) Tj 0 -14 Td (Empirical results show structured metacognitive prompts significantly reduce) Tj 0 -14 Td (uncalibrated cognitive offloading while preserving analytical reasoning accuracy) Tj 0 -14 Td (and independent critical reflection across diverse academic writing assignments.) Tj ET",
    "BT /F2 12 Tf 72 560 Td (1. Introduction) Tj ET",
    "BT /F1 10 Tf 72 540 Td (Generative AI systems increasingly mediate academic writing and reasoning.) Tj ET",
  ].join("\n");
  const p1 = doc.addPage([0, 0, 612, 792], 0, resources, stream);
  doc.insertPage(-1, p1);
  const bytes = doc.saveToBuffer("").asUint8Array();
  fs.writeFileSync(destPath, bytes);
  doc.destroy();
}

test("countPdfPagesMupdf returns exact page count and null on invalid/missing PDFs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-pdf-test-"));
  try {
    const pdfPath = path.join(tmpDir, "two-page.pdf");
    buildTwoPageTestPdf(pdfPath);

    assert.equal(await countPdfPagesMupdf(pdfPath), 2);

    const invalidPath = path.join(tmpDir, "corrupt.pdf");
    fs.writeFileSync(invalidPath, "this is definitely not a PDF file", "utf8");
    assert.equal(await countPdfPagesMupdf(invalidPath), null);

    const emptyPath = path.join(tmpDir, "empty.pdf");
    fs.writeFileSync(emptyPath, "");
    assert.equal(await countPdfPagesMupdf(emptyPath), null);

    assert.equal(await countPdfPagesMupdf(path.join(tmpDir, "does-not-exist.pdf")), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("convertPdfToMarkdownMupdf emits page anchors, two-column order, headings, dehyphenation, and maxPages", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-pdf-md-"));
  try {
    const pdfPath = path.join(tmpDir, "two-page.pdf");
    buildTwoPageTestPdf(pdfPath);

    const fullMd = await convertPdfToMarkdownMupdf(pdfPath);
    assert.match(fullMd, /<!-- page 1 -->/);
    assert.match(fullMd, /<!-- page 2 -->/);
    assert.match(fullMd, /^## 1\. Cognitive Offloading Study$/m);
    assert.match(fullMd, /^### 2\. Experimental Results$/m);

    // Dehyphenation: "hy-" + "phenation" joined cleanly
    assert.ok(fullMd.includes("hyphenation inside the paragraph"), `Expected dehyphenated word in:\n${fullMd}`);
    assert.ok(!fullMd.includes("hy- phenation"));

    // Two-column reading order: all left column text precedes right column text on page 1
    const leftFinalIdx = fullMd.indexOf("Left column final paragraph here.");
    const rightStartIdx = fullMd.indexOf("Right column opening sentence.");
    assert.ok(leftFinalIdx > 0 && rightStartIdx > leftFinalIdx, "Left column must precede right column");

    // Page 2 text present
    assert.ok(fullMd.includes("Second page conclusion text appears clearly after the heading."));

    // Interoperability with src/sealed.ts quote verification
    const qCheck = verifyQuotes(
      {
        claims: [
          { quote: "a line-break hyphenated word hyphenation inside the paragraph.", page: 1 },
          { quote: "Second page conclusion text appears clearly after the heading.", page: 2 },
        ],
      },
      fullMd
    );
    assert.deepEqual(qCheck, { passed: 2, failed: 0 });

    // maxPages: 1 stops after page 1
    const firstPageOnly = await convertPdfToMarkdownMupdf(pdfPath, { maxPages: 1 });
    assert.match(firstPageOnly, /<!-- page 1 -->/);
    assert.doesNotMatch(firstPageOnly, /<!-- page 2 -->/);
    assert.ok(!firstPageOnly.includes("Second page conclusion text"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("locateQuotesMupdf locates quotes in PDF bottom-left coordinates and returns null for absent quotes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-pdf-quote-"));
  try {
    const pdfPath = path.join(tmpDir, "two-page.pdf");
    buildTwoPageTestPdf(pdfPath);

    const multiLineQuote = "Right column second line with a\n  verbatim target quote for search.";
    const page2Quote = "Second page conclusion text";
    const absentQuote = "This sentence does not exist anywhere in the PDF.";

    const located = await locateQuotesMupdf(pdfPath, [multiLineQuote, page2Quote, absentQuote]);
    assert.equal(located.length, 3);

    const first = located[0];
    assert.ok(first !== null, "Expected multi-line quote on page 1 to be located");
    assert.equal(first.quote, multiLineQuote);
    assert.equal(first.pageIndex, 0);
    assert.ok(first.rects.length >= 1);
    for (const r of first.rects) {
      assert.equal(r.length, 4);
      const [x1, y1, x2, y2] = r;
      assert.ok(x1 >= 300 && x2 <= 612 && x1 < x2, `Expected right-column x bounds, got [${r.join(", ")}]`);
      // Drawn at y=676 and y=662 in bottom-left PDF coordinates (690 - 14 and 690 - 28)
      assert.ok(y1 >= 650 && y2 <= 695 && y1 < y2, `Expected bottom-left y bounds ~660..690, got [${r.join(", ")}]`);
    }

    const second = located[1];
    assert.ok(second !== null, "Expected quote on page 2 to be located");
    assert.equal(second.pageIndex, 1);
    assert.ok(second.rects.length >= 1);
    for (const r of second.rects) {
      const [x1, y1, x2, y2] = r;
      assert.ok(x1 >= 0 && x2 <= 612 && x1 < x2);
      assert.ok(y1 >= 680 && y2 <= 715 && y1 < y2, `Expected y around 695, got [${r.join(", ")}]`);
    }

    assert.equal(located[2], null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("getPdfConverter selects builtin-ts, pymupdf4llm, and command adapters cleanly from LitConfig", async () => {
  const defaultConv = getPdfConverter({});
  assert.ok(defaultConv instanceof MupdfConverter);
  assert.equal(defaultConv.name, "builtin-ts");
  assert.equal(typeof defaultConv.locateQuotes, "function");

  const builtinConv = getPdfConverter({ pdf: { converter: "builtin-ts" } });
  assert.ok(builtinConv instanceof MupdfConverter);
  assert.equal(builtinConv.name, "builtin-ts");

  const pyConv = getPdfConverter({ pdf: { converter: "pymupdf4llm" } });
  assert.ok(pyConv instanceof ExternalConverter);
  assert.equal(pyConv.name, "pymupdf4llm");
  const pyTokens = (pyConv as InstanceType<typeof ExternalConverter>).getCommandTokens();
  assert.equal(pyTokens[0], "uv");
  assert.equal(pyTokens[1], "run");
  assert.ok(pyTokens[2].endsWith(path.join("python", "pdf_to_markdown.py")));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-pdf-ext-test-"));
  try {
    const pdfPath = path.join(tmpDir, "sample.pdf");
    buildTwoPageTestPdf(pdfPath);

    const mockScript = path.join(tmpDir, "mock-conv.mjs");
    fs.writeFileSync(
      mockScript,
      [
        'import fs from "node:fs";',
        'const [input, output] = process.argv.slice(2);',
        'fs.writeFileSync(output, `<!-- page 1 -->\\n\\nConverted ${input}\\n`, "utf8");',
      ].join("\n"),
      "utf8"
    );

    const cmdConv = getPdfConverter({
      pdf: { converter: "command", command: `node ${JSON.stringify(mockScript)} {input} {output}` },
    });
    assert.ok(cmdConv instanceof ExternalConverter);
    assert.equal(cmdConv.name, "command");
    assert.equal(await cmdConv.countPages(pdfPath), 2);
    const outMd = await cmdConv.convertToMarkdown(pdfPath);
    assert.match(outMd, /<!-- page 1 -->/);
    assert.ok(outMd.includes("Converted "));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.throws(() => getPdfConverter({ pdf: { converter: "command" } }), /pdf\.command is not configured/);
});

test("convertPdfToMarkdownMupdf output integrates with abstractExtract", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-pdf-abs-"));
  try {
    const pdfPath = path.join(tmpDir, "abstract.pdf");
    buildOnePageAbstractPdf(pdfPath);

    const md = await convertPdfToMarkdownMupdf(pdfPath, { maxPages: 5, noFigureOcr: true });
    const extracted = extractAbstractFromMarkdown(md);
    assert.ok(extracted !== null);
    assert.equal(extracted.source, "pdf");
    assert.equal(extracted.method, "abstract_heading");
    assert.ok(extracted.text.includes("calibrate reliance on large language models"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runZoteroIngest uses builtin-ts converter and countPdfPagesMupdf without Python", async () => {
  const zoteroDataDir = path.join(repoDir, "zotero-storage-mock");
  fs.mkdirSync(path.join(zoteroDataDir, "storage", "PDFONE01"), { recursive: true });
  fs.mkdirSync(path.join(zoteroDataDir, "storage", "PDFTWO02"), { recursive: true });
  const { default: crypto } = await import("node:crypto");
  const onePdfPath = path.join(zoteroDataDir, "storage", "PDFONE01", "one.pdf");
  const twoPdfPath = path.join(zoteroDataDir, "storage", "PDFTWO02", "two.pdf");
  buildOnePageAbstractPdf(onePdfPath);
  buildTwoPageTestPdf(twoPdfPath);
  const oneMd5 = crypto.createHash("md5").update(fs.readFileSync(onePdfPath)).digest("hex");
  const twoMd5 = crypto.createHash("md5").update(fs.readFileSync(twoPdfPath)).digest("hex");

  writePapers(repoDir, [
    paper("onepage2025", {
      title: "Human-AI Metacognition in Practice",
      zotero_item_key: "ITEMONE1",
      zotero_pdf_key: "PDFONE01",
      zotero_status: "in_zotero_pdf",
    }),
    paper("twopage2025", {
      title: "Test Two-Column Paper",
      zotero_item_key: "ITEMTWO2",
      zotero_pdf_key: "PDFTWO02",
      zotero_status: "in_zotero_pdf",
    }),
  ]);

  const stub = await startZoteroStub({
    userId: "99999",
    libraryVersion: 1,
    items: [
      { key: "ITEMONE1", version: 1, data: { key: "ITEMONE1", itemType: "journalArticle", title: "One", tags: [] } },
      { key: "PDFONE01", version: 1, data: { key: "PDFONE01", itemType: "attachment", parentItem: "ITEMONE1", contentType: "application/pdf", md5: oneMd5, tags: [] } },
      { key: "ITEMTWO2", version: 1, data: { key: "ITEMTWO2", itemType: "journalArticle", title: "Two", tags: [] } },
      { key: "PDFTWO02", version: 1, data: { key: "PDFTWO02", itemType: "attachment", parentItem: "ITEMTWO2", contentType: "application/pdf", md5: twoMd5, tags: [] } },
    ],
    deleted: {},
  });

  const prevBase = process.env.ZOTERO_API_BASE;
  const prevKey = process.env.ZOTERO_API_KEY;
  const prevUser = process.env.ZOTERO_USER_ID;
  const prevConv = process.env.LIT_PDF_CONVERTER;
  process.env.ZOTERO_API_BASE = stub.url;
  process.env.ZOTERO_API_KEY = "test-key";
  process.env.ZOTERO_USER_ID = "99999";
  delete process.env.LIT_PDF_CONVERTER;

  try {
    const res = await runZoteroIngest({ zoteroDataDir, maxPdfPages: 1 });
    assert.equal(res.pdfs_converted, 1);
    assert.deepEqual(res.papers_converted, ["onepage2025"]);
    assert.equal(res.deferred_local.length, 1);
    assert.equal(res.deferred_local[0].id, "twopage2025");
    assert.equal(res.deferred_local[0].pages, 2);

    const updated = loadPapers();
    const p1 = updated.find((p) => p.id === "onepage2025")!;
    assert.ok(p1.markdown_path);
    const mdText = fs.readFileSync(path.join(repoDir, p1.markdown_path), "utf8");
    assert.match(mdText, /<!-- page 1 -->/);
    assert.ok(mdText.includes("calibrate reliance on large language models"));
  } finally {
    await stub.close();
    if (prevBase === undefined) delete process.env.ZOTERO_API_BASE;
    else process.env.ZOTERO_API_BASE = prevBase;
    if (prevKey === undefined) delete process.env.ZOTERO_API_KEY;
    else process.env.ZOTERO_API_KEY = prevKey;
    if (prevUser === undefined) delete process.env.ZOTERO_USER_ID;
    else process.env.ZOTERO_USER_ID = prevUser;
    if (prevConv !== undefined) process.env.LIT_PDF_CONVERTER = prevConv;
  }
});
