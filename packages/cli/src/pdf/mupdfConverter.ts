import fs from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";
import type { ConvertPdfOptions, LocatedQuote, PdfConverter } from "./converter.ts";

// Silence MuPDF stderr/stdout repair/format noise so CLI JSON output and test logs stay clean.
mupdf.setLog({ error: () => {}, warning: () => {} });

interface STextFont {
  name?: string;
  family?: string;
  weight?: string;
  style?: string;
  size?: number;
}

interface STextBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface STextLine {
  wmode?: number;
  bbox: STextBBox;
  font?: STextFont;
  x?: number;
  y?: number;
  text?: string;
}

interface STextBlock {
  type: string;
  bbox: STextBBox;
  lines?: STextLine[];
}

interface STextPageJson {
  blocks?: STextBlock[];
}

interface NormalizedLine {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  fontSize: number;
  isBold: boolean;
}

interface LayoutBlock {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  lines: NormalizedLine[];
  fontSize: number;
  isBold: boolean;
}

interface PageBlocks {
  pageNumber: number; // 1-indexed
  pageX0: number;
  pageX1: number;
  blocks: LayoutBlock[];
}

function replaceLigatures(text: string): string {
  return text
    .replace(/\uFB00/g, "ff")
    .replace(/\uFB01/g, "fi")
    .replace(/\uFB02/g, "fl")
    .replace(/\uFB03/g, "ffi")
    .replace(/\uFB04/g, "ffl")
    .replace(/\u00AD/g, "");
}

function cleanLineText(text: string): string {
  return replaceLigatures(text).replace(/\s+/g, " ").trim();
}

function openPdfDocument(pdfPath: string): mupdf.Document | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(pdfPath);
  } catch {
    return null;
  }
  if (!bytes.length) return null;
  try {
    const doc = mupdf.Document.openDocument(bytes, "application/pdf");
    if (doc.needsPassword()) {
      doc.destroy();
      return null;
    }
    return doc;
  } catch {
    return null;
  }
}

/**
 * Count the pages of a PDF using MuPDF WASM in-process.
 * Returns `null` when the file is missing, unreadable, encrypted, or corrupt.
 */
export async function countPdfPagesMupdf(pdfPath: string): Promise<number | null> {
  const doc = openPdfDocument(pdfPath);
  if (!doc) return null;
  try {
    const count = doc.countPages();
    return Number.isFinite(count) && count >= 0 ? count : null;
  } catch {
    return null;
  } finally {
    doc.destroy();
  }
}

function weightedMedianFontSize(pages: PageBlocks[]): number {
  const samples: Array<{ size: number; weight: number }> = [];
  for (const p of pages) {
    for (const b of p.blocks) {
      for (const l of b.lines) {
        if (l.fontSize > 0 && l.text.length > 0) {
          samples.push({ size: l.fontSize, weight: l.text.length });
        }
      }
    }
  }
  if (!samples.length) return 10;
  samples.sort((a, b) => a.size - b.size);
  const totalWeight = samples.reduce((acc, s) => acc + s.weight, 0);
  let acc = 0;
  for (const s of samples) {
    acc += s.weight;
    if (acc >= totalWeight * 0.5) return s.size;
  }
  return samples[samples.length - 1].size;
}

function parsePageBlocks(page: mupdf.Page, pageNumber: number): PageBlocks {
  const bounds = page.getBounds();
  const pageX0 = bounds[0];
  const pageX1 = bounds[2];
  const stext = page.toStructuredText("preserve-whitespace");
  let rawJson: STextPageJson = {};
  try {
    rawJson = JSON.parse(stext.asJSON()) as STextPageJson;
  } finally {
    stext.destroy();
  }

  const blocks: LayoutBlock[] = [];
  for (const rawBlock of rawJson.blocks ?? []) {
    if (rawBlock.type !== "text" || !rawBlock.lines?.length) continue;

    // Skip vertical margin text strips (e.g. rotated arXiv sidebars).
    const verticalLines = rawBlock.lines.filter((l) => l.wmode === 1);
    if (verticalLines.length === rawBlock.lines.length) continue;

    const normLines: NormalizedLine[] = [];
    for (const l of rawBlock.lines) {
      const text = cleanLineText(l.text ?? "");
      if (!text) continue;
      const fontSize =
        typeof l.font?.size === "number" && l.font.size > 0
          ? l.font.size
          : Math.max(6, (l.bbox?.h ?? 10) * 0.8);
      const isBold =
        l.font?.weight === "bold" || /bold|black|heavy|demi/i.test(l.font?.name ?? "");
      normLines.push({
        text,
        x0: l.bbox.x,
        y0: l.bbox.y,
        x1: l.bbox.x + l.bbox.w,
        y1: l.bbox.y + l.bbox.h,
        fontSize,
        isBold,
      });
    }
    if (!normLines.length) continue;

    // Split a block if consecutive lines jump significantly in font size (e.g. inline heading + body).
    let current: NormalizedLine[] = [normLines[0]];
    const flushGroup = () => {
      if (!current.length) return;
      const x0 = Math.min(...current.map((l) => l.x0));
      const y0 = Math.min(...current.map((l) => l.y0));
      const x1 = Math.max(...current.map((l) => l.x1));
      const y1 = Math.max(...current.map((l) => l.y1));
      const totalChars = current.reduce((s, l) => s + l.text.length, 0) || 1;
      const fontSize =
        current.reduce((s, l) => s + l.fontSize * l.text.length, 0) / totalChars;
      const boldChars = current.filter((l) => l.isBold).reduce((s, l) => s + l.text.length, 0);
      blocks.push({
        x0,
        y0,
        x1,
        y1,
        lines: current,
        fontSize,
        isBold: boldChars >= totalChars * 0.6,
      });
      current = [];
    };

    for (let i = 1; i < normLines.length; i++) {
      const prev = current[current.length - 1];
      const next = normLines[i];
      const sizeRatio = Math.max(prev.fontSize, next.fontSize) / Math.max(1, Math.min(prev.fontSize, next.fontSize));
      if (current.length === 1 && sizeRatio >= 1.15) {
        flushGroup();
      }
      current.push(next);
    }
    flushGroup();
  }

  return { pageNumber, pageX0, pageX1, blocks };
}

function isSpanningBlock(b: LayoutBlock, pageMidX: number, pageWidth: number): boolean {
  const gutterTol = Math.max(4, pageWidth * 0.01);
  if (b.x0 < pageMidX - gutterTol && b.x1 > pageMidX + gutterTol) return true;
  // Also catch narrow centered headings/titles straddling the page midpoint.
  const center = (b.x0 + b.x1) / 2;
  if (b.x0 < pageMidX && b.x1 > pageMidX && Math.abs(center - pageMidX) < pageWidth * 0.08) {
    return true;
  }
  return false;
}

function orderTwoColumnSegment(segment: LayoutBlock[], pageMidX: number, pageWidth: number): LayoutBlock[] {
  if (segment.length <= 1) return segment;
  const gutterTol = Math.max(6, pageWidth * 0.02);
  const left: LayoutBlock[] = [];
  const right: LayoutBlock[] = [];

  for (const b of segment) {
    const center = (b.x0 + b.x1) / 2;
    if (center < pageMidX) left.push(b);
    else right.push(b);
  }

  // Only treat as two-column if both sides exist, stay on their sides of the gutter,
  // overlap vertically, and neither side is just a trivial margin stamp.
  if (!left.length || !right.length) {
    return [...segment].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  }

  const leftClean = left.every((b) => b.x1 <= pageMidX + gutterTol);
  const rightClean = right.every((b) => b.x0 >= pageMidX - gutterTol);
  const leftMinY = Math.min(...left.map((b) => b.y0));
  const leftMaxY = Math.max(...left.map((b) => b.y1));
  const rightMinY = Math.min(...right.map((b) => b.y0));
  const rightMaxY = Math.max(...right.map((b) => b.y1));
  const verticalOverlap = Math.min(leftMaxY, rightMaxY) > Math.max(leftMinY, rightMinY);

  const leftChars = left.reduce((s, b) => s + b.lines.reduce((ls, l) => ls + l.text.length, 0), 0);
  const rightChars = right.reduce((s, b) => s + b.lines.reduce((ls, l) => ls + l.text.length, 0), 0);

  if (leftClean && rightClean && verticalOverlap && leftChars >= 10 && rightChars >= 10) {
    left.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    right.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    return [...left, ...right];
  }

  return [...segment].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

/**
 * Order blocks on a page in reading order: spanning blocks remain in vertical position,
 * while two-column segments between spanning blocks emit left column top-to-bottom then
 * right column top-to-bottom.
 */
function orderPageBlocks(page: PageBlocks): LayoutBlock[] {
  const { blocks, pageX0, pageX1 } = page;
  if (blocks.length <= 1) return blocks;

  const pageWidth = Math.max(1, pageX1 - pageX0);
  const pageMidX = pageX0 + pageWidth / 2;
  const sorted = [...blocks].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);

  const ordered: LayoutBlock[] = [];
  let segment: LayoutBlock[] = [];
  for (const b of sorted) {
    if (isSpanningBlock(b, pageMidX, pageWidth)) {
      if (segment.length) {
        ordered.push(...orderTwoColumnSegment(segment, pageMidX, pageWidth));
        segment = [];
      }
      ordered.push(b);
    } else {
      segment.push(b);
    }
  }
  if (segment.length) {
    ordered.push(...orderTwoColumnSegment(segment, pageMidX, pageWidth));
  }
  return ordered;
}

/** Join lines in a block while dehyphenating line-break hyphenated words (`word-\nnext` -> `wordnext`). */
function joinAndDehyphenateLines(lines: NormalizedLine[]): string {
  let out = "";
  for (const l of lines) {
    const line = l.text.trim();
    if (!line) continue;
    if (!out) {
      out = line;
      continue;
    }
    if (/[A-Za-z0-9]-$/.test(out) && /^\p{Ll}/u.test(line)) {
      out = out.slice(0, -1) + line;
    } else {
      out = `${out} ${line}`;
    }
  }
  return out.replace(/(\w)-\s*\n\s*(\p{Ll})/gu, "$1$2").trim();
}

function formatBlock(block: LayoutBlock, bodyMedianSize: number): string {
  const text = joinAndDehyphenateLines(block.lines);
  if (!text) return "";

  const isShortSingleLine = block.lines.length === 1 && text.length <= 160;
  const notBareNumber = !/^\d+$/.test(text);
  const ratio = block.fontSize / Math.max(1, bodyMedianSize);
  const notSentenceEnd = !/[,;]$/.test(text) && (!/\.$/.test(text) || ratio >= 1.3);

  if (isShortSingleLine && notBareNumber && notSentenceEnd) {
    if (ratio >= 1.35 || block.fontSize >= bodyMedianSize + 3.5) {
      return `## ${text}`;
    }
    if (ratio >= 1.15 || (block.isBold && ratio >= 1.08)) {
      return `### ${text}`;
    }
  }
  return text;
}

function cleanMarkdown(md: string): string {
  return (
    md
      .replace(/(\w)-\s*\n\s*(\p{Ll})/gu, "$1$2")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim() + "\n"
  );
}

/**
 * Convert a PDF file to Markdown using MuPDF WASM in pure TypeScript.
 * Emits `<!-- page N -->` anchors (1-indexed), handles two-column layouts, infers headings,
 * and dehyphenates line-break hyphenated words.
 */
export async function convertPdfToMarkdownMupdf(
  pdfPath: string,
  opts: ConvertPdfOptions = {}
): Promise<string> {
  const bytes = fs.readFileSync(pdfPath);
  if (!bytes.length) {
    throw new Error(`Empty PDF file: ${pdfPath}`);
  }

  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    if (doc.needsPassword()) {
      throw new Error(`PDF is password-protected: ${pdfPath}`);
    }
    const totalPages = doc.countPages();
    const pageLimit =
      opts.maxPages !== undefined && opts.maxPages > 0
        ? Math.min(totalPages, Math.floor(opts.maxPages))
        : totalPages;

    const parsedPages: PageBlocks[] = [];
    for (let i = 0; i < pageLimit; i++) {
      const page = doc.loadPage(i);
      try {
        parsedPages.push(parsePageBlocks(page, i + 1));
      } finally {
        page.destroy();
      }
    }

    const bodyMedian = weightedMedianFontSize(parsedPages);
    const metaTitle = opts.title || doc.getMetaData("info:Title")?.trim() || path.basename(pdfPath, path.extname(pdfPath));
    const metaAuthors = doc.getMetaData("info:Author")?.trim() || "";
    const frontMatter = [
      "---",
      `title: ${JSON.stringify(metaTitle)}`,
      `authors: ${JSON.stringify(metaAuthors)}`,
      `source_pdf: ${JSON.stringify(path.basename(pdfPath))}`,
      `pages: ${totalPages}`,
      `converted: ${JSON.stringify(new Date().toISOString().slice(0, 10))}`,
      `converter: ${JSON.stringify("mupdf (builtin-ts)")}`,
      "---",
      "",
    ].join("\n");

    const sections: string[] = [frontMatter];
    for (const p of parsedPages) {
      const ordered = orderPageBlocks(p);
      const renderedBlocks = ordered
        .map((b) => formatBlock(b, bodyMedian))
        .filter((s) => s.length > 0);
      sections.push(`\n<!-- page ${p.pageNumber} -->\n\n${renderedBlocks.join("\n\n")}\n`);
    }

    return cleanMarkdown(sections.join("\n"));
  } finally {
    doc.destroy();
  }
}

function normalizeSearchNeedle(s: string): string {
  return replaceLigatures(s)
    .normalize("NFKC")
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeForVerify(s: string): string {
  return normalizeSearchNeedle(s).toLowerCase().replace(/(\w)- (\p{Ll})/gu, "$1$2");
}

function roundCoord(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function quadToPdfRect(
  quad: mupdf.Quad,
  invMatrix: mupdf.Matrix | null,
  pageHeight: number
): number[] {
  const mx0 = Math.min(quad[0], quad[2], quad[4], quad[6]);
  const my0 = Math.min(quad[1], quad[3], quad[5], quad[7]);
  const mx1 = Math.max(quad[0], quad[2], quad[4], quad[6]);
  const my1 = Math.max(quad[1], quad[3], quad[5], quad[7]);

  if (invMatrix) {
    const [x1, y1, x2, y2] = mupdf.Rect.transform([mx0, my0, mx1, my1], invMatrix);
    return [
      roundCoord(Math.min(x1, x2)),
      roundCoord(Math.min(y1, y2)),
      roundCoord(Math.max(x1, x2)),
      roundCoord(Math.max(y1, y2)),
    ];
  }

  return [
    roundCoord(mx0),
    roundCoord(pageHeight - my1),
    roundCoord(mx1),
    roundCoord(pageHeight - my0),
  ];
}

function searchPageForQuote(page: mupdf.Page, rawQuote: string): mupdf.Quad[] | null {
  const trimmed = rawQuote.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const normalized = normalizeSearchNeedle(trimmed);
  if (normalized && normalized !== trimmed) candidates.push(normalized);

  for (const needle of candidates) {
    const hits = page.search(needle, "");
    if (hits.length > 0 && hits[0].length > 0) {
      return hits[0];
    }
  }

  // Fallback: whitespace/punctuation-normalized substring search across multi-line / ligature differences.
  const words = normalized.split(" ").filter(Boolean);
  if (words.length >= 4) {
    const stext = page.toStructuredText("");
    let pageNorm = "";
    try {
      pageNorm = normalizeForVerify(stext.asText());
    } finally {
      stext.destroy();
    }
    const quoteNorm = normalizeForVerify(normalized);
    // Require a solid match on the page (full normalized quote, or at least half of its words contiguous)
    // before collecting substring hit quads so short common phrases don't false-match.
    const pageContainsFull = pageNorm.includes(quoteNorm);
    const chunkSize = Math.min(6, Math.max(4, Math.floor(words.length / 2)));
    const chunks: string[] = [];
    for (let i = 0; i < words.length; i += chunkSize) {
      const slice = words.slice(i, i + chunkSize);
      if (slice.length < 3 && chunks.length > 0) break;
      chunks.push(slice.join(" "));
    }

    const collected: mupdf.Quad[] = [];
    let matchedChunks = 0;
    for (const chunk of chunks) {
      if (chunk.length < 10) continue;
      const hits = page.search(chunk, "");
      if (hits.length > 0 && hits[0].length > 0) {
        matchedChunks++;
        collected.push(...hits[0]);
      }
    }
    if (collected.length > 0 && (pageContainsFull || matchedChunks >= Math.min(2, chunks.length))) {
      return collected;
    }
  }

  return null;
}

/**
 * Locate exact quotes in a PDF using MuPDF `page.search()` (with whitespace-normalized substring
 * fallback) and convert MuPDF top-left quads into PDF bottom-left-origin `[x1, y1, x2, y2]` rects
 * compatible with Zotero PDF annotations.
 */
export async function locateQuotesMupdf(
  pdfPath: string,
  quotes: string[]
): Promise<Array<LocatedQuote | null>> {
  const results: Array<LocatedQuote | null> = quotes.map(() => null);
  if (!quotes.length) return results;

  const doc = openPdfDocument(pdfPath);
  if (!doc) return results;

  try {
    const totalPages = doc.countPages();
    const pending = new Set<number>(quotes.map((q, idx) => (q.trim() ? idx : -1)).filter((i) => i >= 0));

    for (let pageIndex = 0; pageIndex < totalPages && pending.size > 0; pageIndex++) {
      const page = doc.loadPage(pageIndex);
      try {
        const bounds = page.getBounds();
        const pageHeight = bounds[3] - bounds[1];
        const invMatrix = page.isPDF()
          ? mupdf.Matrix.invert((page as mupdf.PDFPage).getTransform())
          : null;

        for (const qIdx of [...pending]) {
          const quads = searchPageForQuote(page, quotes[qIdx]);
          if (quads && quads.length > 0) {
            const rects = quads.map((q) => quadToPdfRect(q, invMatrix, pageHeight));
            results[qIdx] = {
              quote: quotes[qIdx],
              pageIndex,
              rects,
            };
            pending.delete(qIdx);
          }
        }
      } finally {
        page.destroy();
      }
    }
    return results;
  } finally {
    doc.destroy();
  }
}

export class MupdfConverter implements PdfConverter {
  readonly name = "builtin-ts";

  async countPages(pdfPath: string): Promise<number | null> {
    return countPdfPagesMupdf(pdfPath);
  }

  async convertToMarkdown(pdfPath: string, opts?: ConvertPdfOptions): Promise<string> {
    return convertPdfToMarkdownMupdf(pdfPath, opts);
  }

  async locateQuotes(pdfPath: string, quotes: string[]): Promise<Array<LocatedQuote | null>> {
    return locateQuotesMupdf(pdfPath, quotes);
  }
}
