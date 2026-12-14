#!/usr/bin/env node
// Checks that every passage a Learn course points at can be found in the paper's PDF.
//
//   node scripts/check-learn-anchors.mjs <folder of PDFs> [course.json] [--text]
//
// The folder holds one PDF per lesson, named <lesson id>.pdf. PDFs are not kept in this repo (they are
// the publishers'), so this is run by hand when a lesson is written or changed. With --text, the text
// of each passage is printed too, to read what a step will highlight.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { findRange, rangeRects, rangeText } from "../src/utils/learnAnchors.ts";

const args = process.argv.slice(2);
const showText = args.includes("--text");
const [dir, coursePath = fileURLToPath(new URL("../public/learn/course.json", import.meta.url))] = args.filter((a) => !a.startsWith("--"));
if (!dir) {
  console.error("Usage: node scripts/check-learn-anchors.mjs <folder of PDFs> [course.json] [--text]");
  process.exit(2);
}
const course = JSON.parse(readFileSync(coursePath, "utf8"));
let bad = 0;
let total = 0;
for (const lesson of course.lessons) {
  const file = join(dir, `${lesson.id}.pdf`);
  if (!existsSync(file)) {
    console.log(`${lesson.id}: no ${file}, skipped`);
    continue;
  }
  const doc = await getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0 }).promise;
  const pages = new Map();
  for (const step of lesson.steps) {
    for (const anchor of step.passages ?? []) {
      total++;
      if (!pages.has(anchor.page)) {
        const page = anchor.page >= 1 && anchor.page <= doc.numPages ? await doc.getPage(anchor.page) : null;
        pages.set(anchor.page, page ? (await page.getTextContent()).items.filter((it) => "str" in it) : []);
      }
      const items = pages.get(anchor.page);
      const range = findRange(items, anchor);
      const where = `${lesson.id} / ${step.id} / p${anchor.page} "${anchor.label ?? anchor.from.slice(0, 40)}"`;
      if (!range) {
        bad++;
        console.log(`NOT FOUND  ${where}\n           from: ${anchor.from}\n           to:   ${anchor.to ?? ""}`);
        continue;
      }
      const text = rangeText(items, range);
      const rects = rangeRects(items, range);
      console.log(`ok  ${where}  (${text.length} characters, ${rects.length} lines)`);
      if (showText) console.log(`    ${text}\n`);
    }
  }
}
console.log(`${total - bad} of ${total} passages found.`);
process.exit(bad ? 1 : 0);
